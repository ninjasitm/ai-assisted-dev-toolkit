package engine

// Moving and deleting a job's folders. Nothing in the repository is removed
// recursively or because of its name: a folder is listed entry by entry, the
// list is compared with the previewed one, saved in the private journal, and
// only entries that still match it are removed, one at a time.

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"unicode/utf8"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const maxJournalBytes = 64 << 20

// entry is one thing in a job folder, by its path below it.
type entry struct {
	Path string `json:"path"`
	Kind string `json:"kind"` // dir, file or link
	Sum  string `json:"sum,omitempty"`
}

// refusal is why something is left where it is, and which thing.
type refusal struct{ reason, path string }

func (r *refusal) Error() string { return "cleanup: " + r.reason + ": " + r.path }

func folderKey(dir *os.Root) (string, error) {
	id, err := state.FolderID(dir)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x:%x", id[0], id[1]), nil
}

func folderKeyAt(top, path string) (key string, err error) {
	err = state.InFolder(top, filepath.Join(path, "x"), false, func(dir *os.Root, _ string) error {
		key, err = folderKey(dir)
		return err
	})
	return key, err
}

// scan lists dir without following links. It refuses a Git checkout at any
// depth, anything that is not a file, directory or link, and what it cannot
// read.
func scan(dir string) ([]entry, error) {
	var out []entry
	device, err := deviceOf(dir)
	if err != nil {
		return nil, &refusal{skipUnreadable, ""}
	}
	err = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		rel, relErr := filepath.Rel(dir, p)
		if err != nil || relErr != nil {
			return &refusal{skipUnreadable, filepath.ToSlash(rel)}
		}
		if rel == "." {
			if !d.IsDir() {
				return &refusal{skipMismatch, ""}
			}
			return nil
		}
		e := entry{Path: filepath.ToSlash(rel), Kind: "dir"}
		switch {
		// The journal keeps names as text: one that is not UTF-8 would be
		// saved as another name.
		case !utf8.ValidString(d.Name()):
			return &refusal{skipUnreadable, e.Path}
		case strings.EqualFold(d.Name(), ".git"):
			return &refusal{skipCheckout, e.Path}
		case d.IsDir():
			if at, err := deviceOf(p); err != nil || at != device {
				return &refusal{skipMount, e.Path}
			}
			if e.Sum, err = folderKeyAt(dir, p); err != nil {
				return &refusal{skipChanged, e.Path}
			}
		case d.Type()&fs.ModeSymlink != 0:
			e.Kind = "link"
			if e.Sum, err = os.Readlink(p); err != nil || !utf8.ValidString(e.Sum) {
				return &refusal{skipUnreadable, e.Path}
			}
		case d.Type().IsRegular():
			e.Kind = "file"
			if e.Sum, err = fileSum(p); err != nil {
				return &refusal{skipUnreadable, e.Path}
			}
		default:
			return &refusal{skipUnreadable, e.Path}
		}
		out = append(out, e)
		return nil
	})
	return out, err
}

func fileSum(p string) (string, error) {
	// A pipe put in the file's place is not waited for.
	f, err := os.OpenFile(p, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		return "", state.ErrNotSmallFile
	}
	return sumFile(f)
}

func sumFile(f *os.File) (string, error) {
	h := sha256.New()
	_, err := io.Copy(h, f)
	return fmt.Sprintf("%x", h.Sum(nil)), err
}

func listDigest(list []entry) string {
	data, _ := json.Marshal(list)
	return contract.Digest(data)
}

// journal is what a prune saved before it moved one of a job's folders.
type journal struct {
	ID          string  `json:"id"`
	Incarnation string  `json:"incarnation"`
	Root        string  `json:"root"`
	Entries     []entry `json:"entries"`
	Removed     bool    `json:"removed,omitempty"` // the private record directory was unlinked
}

// journalFits reports that both journals of a folder stay readable: the list,
// and the record of removals at its largest, two bytes an entry.
func journalFits(list []entry) bool {
	data, err := json.Marshal(journal{ID: strings.Repeat("x", 256), Incarnation: strings.Repeat("x", 32), Root: strings.Repeat("x", 33), Entries: list})
	return err == nil && len(data) <= maxJournalBytes && 2*len(list) <= maxJournalBytes
}

// The record of removals holds "p" before an unlink, then "c" once it was made,
// or "u" once the user accepted that it cannot be known. So it reads as pairs,
// with at most one "p" left open.
const (
	removalPending     = 'p'
	removalDone        = 'c'
	removalUnconfirmed = 'u'
)

// readRemovals returns how each finished removal ended and whether one is open.
func (f *factoryRun) readRemovals(path string) (ended []byte, pending bool, err error) {
	data, err := readPrivate(f.stateDir, path, maxJournalBytes)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, &refusal{skipUnreadable, path}
	}
	for i := 0; i < len(data); i += 2 {
		switch {
		case data[i] != removalPending:
			return nil, false, &refusal{skipUnreadable, path}
		case i+1 == len(data):
			return ended, true, nil
		case data[i+1] != removalDone && data[i+1] != removalUnconfirmed:
			return nil, false, &refusal{skipUnreadable, path}
		}
		ended = append(ended, data[i+1])
	}
	return ended, false, nil
}

// unconfirmed names what a finished prune could not know it deleted.
func (f *factoryRun) unconfirmed(incarnation string) ([]string, error) {
	var out []string
	for _, place := range []string{"jobs", "archive"} {
		ended, _, err := f.readRemovals(f.journalPath(incarnation, place+".removed"))
		if err != nil {
			return nil, err
		}
		if !slices.Contains(ended, removalUnconfirmed) {
			continue
		}
		var j journal
		data, err := readPrivate(f.stateDir, f.journalPath(incarnation, place), maxJournalBytes)
		if err != nil || json.Unmarshal(data, &j) != nil || len(ended) > len(j.Entries) {
			return nil, &refusal{skipUnreadable, f.journalPath(incarnation, place)}
		}
		// Removals go from the end of the list.
		for i, how := range ended {
			if how == removalUnconfirmed {
				out = append(out, "factory/"+trashName(incarnation, place)+"/"+j.Entries[len(j.Entries)-1-i].Path)
			}
		}
	}
	return out, nil
}

func (f *factoryRun) journalPath(incarnation, name string) string {
	return filepath.Join(f.stateDir, "pruning", incarnation+"."+name)
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return !errors.Is(err, fs.ErrNotExist)
}

// deleting reports whether a prune has moved or removed one of the job's
// folders.
func (f *factoryRun) deleting(incarnation string) bool {
	for _, place := range []string{"jobs", "archive"} {
		if exists(filepath.Join(f.repo.Main, "factory", trashName(incarnation, place))) ||
			!absentPrivate(f.stateDir, f.journalPath(incarnation, place+".deleting")) {
			return true
		}
	}
	return false
}

// trashName is where a job's folder from place waits while it is removed.
func trashName(incarnation, place string) string {
	return trashPrefix + incarnation + "-" + place
}

// moveFolder renames a job folder, both named from the main checkout, to a
// destination that must not exist, and puts it back unless what arrived is what
// was previewed.
func (f *factoryRun) moveFolder(source, destination, digest, key string) error {
	if err := errors.Join(f.inMain(source), f.inMain(destination)); err != nil {
		return err
	}
	from := filepath.Join(f.repo.Main, filepath.FromSlash(source))
	to := filepath.Join(f.repo.Main, filepath.FromSlash(destination))
	if exists(to) {
		return &refusal{skipMismatch, destination}
	}
	if list, err := scan(from); err != nil || listDigest(list) != digest || !sameFolder(f.repo.Main, from, key) {
		return &refusal{skipChanged, source}
	}
	if err := os.Rename(from, to); err != nil {
		return err
	}
	list, err := scan(to)
	if err == nil && (listDigest(list) != digest || !sameFolder(f.repo.Main, to, key)) {
		err = &refusal{skipChanged, source}
	}
	if err == nil {
		return nil
	}
	if f.inMain(source) == nil && f.inMain(destination) == nil && sameFolder(f.repo.Main, to, key) && !exists(from) {
		return errors.Join(err, os.Rename(to, from))
	}
	return errors.Join(err, &refusal{skipChanged, destination})
}

func sameFolder(top, path, key string) bool {
	got, err := folderKeyAt(top, path)
	return err == nil && got == key
}

// pruneFolder removes the job's folder at factory/<place>/<id>, or finishes
// what the journal says an earlier run began. previewed is the digest of the
// folder as it was shown, or "" when the preview found none.
func (f *factoryRun) pruneFolder(job CleanupJob, place, previewed, key, accepted string) error {
	root := filepath.Join(f.repo.Main, "factory")
	if _, safe := plainDirs(f.repo.Main, "factory", place); !safe {
		return &refusal{skipMismatch, "factory/" + place}
	}
	source := "factory/" + place + "/" + job.ID
	from := filepath.Join(root, place, job.ID)
	name := "factory/" + trashName(job.Incarnation, place)
	trash := filepath.Join(f.repo.Main, filepath.FromSlash(name))
	record, started := f.journalPath(job.Incarnation, place), f.journalPath(job.Incarnation, place+".deleting")
	removed, emptied := f.journalPath(job.Incarnation, place+".removed"), f.journalPath(job.Incarnation, place+".emptied")
	recorded := func(p string) (bool, error) {
		_, err := readPrivate(f.stateDir, p, 0)
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		if err != nil {
			return false, &refusal{skipChanged, p}
		}
		return true, nil
	}
	saved := func() (*journal, error) {
		data, err := readPrivate(f.stateDir, record, maxJournalBytes)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		var j journal
		if err != nil || json.Unmarshal(data, &j) != nil {
			return nil, &refusal{skipUnreadable, record}
		}
		if j.ID != job.ID || j.Incarnation != job.Incarnation || j.Root == "" {
			return nil, &refusal{skipChanged, name}
		}
		return &j, nil
	}

	jr, err := saved()
	if err != nil {
		return err
	}
	hasStarted, err := recorded(started)
	if err != nil {
		return err
	}
	hasEmptied, err := recorded(emptied)
	if err != nil {
		return err
	}
	if !exists(trash) {
		switch {
		case jr != nil && hasStarted && hasEmptied:
			return nil // everything listed was removed
		case hasStarted || hasEmptied:
			// Removing began and did not finish: the rest is somewhere else.
			return &refusal{skipMissing, name}
		case !exists(from):
			if jr != nil || previewed != "" {
				return &refusal{skipMissing, "factory/" + place + "/" + job.ID}
			}
			return nil
		case previewed == "":
			// Nothing was here when the job was shown.
			return &refusal{skipChanged, "factory/" + place + "/" + job.ID}
		}
		list, err := scan(from)
		if err != nil {
			return err
		}
		if listDigest(list) != previewed || !sameFolder(f.repo.Main, from, key) ||
			jr != nil && (jr.Root != key || listDigest(jr.Entries) != previewed) {
			return &refusal{skipChanged, "factory/" + place + "/" + job.ID}
		}
		jr = &journal{ID: job.ID, Incarnation: job.Incarnation, Root: key, Entries: list}
		data, err := json.Marshal(jr)
		if err != nil {
			return err
		}
		if err := f.private(record); err != nil {
			return err
		}
		if err := writePrivate(f.stateDir, record, data); err != nil {
			return err
		}
		if err := f.phase("journal"); err != nil {
			return err
		}
		if err := f.moveFolder(source, name, previewed, key); err != nil {
			return err
		}
		if err := f.phase("renamed"); err != nil {
			return err
		}
	}
	// A directory of this name without a journal is not ours.
	if jr == nil {
		return &refusal{skipMismatch, name}
	}
	// Asked again here: an earlier run may have stopped, or things moved.
	if err := f.inMain(name); err != nil {
		return err
	}
	// The directory being emptied is held to the one listed here.
	if !sameFolder(f.repo.Main, trash, jr.Root) {
		return &refusal{skipChanged, name}
	}
	list, err := scan(trash)
	if err != nil {
		var r *refusal
		if errors.As(err, &r) {
			r.path = name + "/" + r.path
		}
		return err
	}
	// Asked after the scan: until deleting starts, everything must be there.
	if !hasStarted {
		if listDigest(list) != listDigest(jr.Entries) {
			if f.inMain(source) == nil && f.inMain(name) == nil && sameFolder(f.repo.Main, trash, jr.Root) && !exists(from) {
				return errors.Join(&refusal{skipChanged, "factory/" + place + "/" + job.ID}, os.Rename(trash, from))
			}
			return &refusal{skipChanged, name}
		}
		if err := f.private(started); err != nil {
			return err
		}
		if err := writePrivate(f.stateDir, started, nil); err != nil {
			return err
		}
	}
	// Removal goes from the end of the list, and each one is recorded before it
	// is made and again after. So what is left is the start of the list, short
	// by what finished; an open one may or may not still be there.
	ended, pending, err := f.readRemovals(removed)
	if err != nil {
		return err
	}
	all, left := len(jr.Entries), len(list)
	for i, e := range list {
		if i >= all || jr.Entries[i] != e {
			return &refusal{skipChanged, name + "/" + e.Path}
		}
	}
	var notes *os.File
	defer func() {
		if notes != nil {
			_ = notes.Close()
		}
	}()
	note := func(what byte) (err error) {
		if err := f.private(removed); err != nil {
			return err
		}
		if notes == nil {
			if notes, err = appendPrivate(f.stateDir, removed, maxJournalBytes); err != nil {
				return err
			}
		}
		_, err = notes.Write([]byte{what})
		return errors.Join(err, notes.Sync())
	}
	expect := all - len(ended)
	if pending && left == expect-1 {
		// Gone, but nothing says this engine removed it.
		at := name + "/" + jr.Entries[left].Path
		if accepted != at {
			return &refusal{skipUnsure, at}
		}
		if err := note(removalUnconfirmed); err != nil {
			return err
		}
		pending, expect = false, left
	}
	if left != expect {
		missing := name
		if left < all {
			missing += "/" + jr.Entries[left].Path
		}
		return &refusal{skipMissing, missing}
	}
	// Children come after their directory in the list, so go backwards.
	parents := folderKeys(trash, jr)
	for i := len(list) - 1; i >= 0; i-- {
		e := list[i]
		if !pending {
			if err := note(removalPending); err != nil {
				return err
			}
			if err := cleanupStep("removing"); err != nil {
				return err
			}
		}
		pending = false
		// Asked last, just before the unlink: the holding folder is still the
		// listed one, and the way down to the entry is still plain.
		parent := name
		if i := strings.LastIndexByte(e.Path, '/'); i >= 0 {
			parent += "/" + e.Path[:i]
		}
		p := filepath.Join(trash, filepath.FromSlash(e.Path))
		if err := plainBelow(f.repo.Main, parent); err != nil {
			return err
		}
		if !sameFolder(f.repo.Main, trash, jr.Root) {
			return &refusal{skipChanged, name}
		}
		var held *refusal
		err := state.InFolder(f.repo.Main, p, false, func(dir *os.Root, leaf string) error {
			key, err := folderKey(dir)
			if err != nil || key != parents[filepath.Dir(p)] {
				return errMoved
			}
			return removeEntry(dir, leaf, e)
		})
		if errors.As(err, &held) {
			return err
		} else if errors.Is(err, errMoved) {
			return &refusal{skipChanged, name + "/" + e.Path}
		} else if err != nil {
			return &refusal{cleanupFailed, name + "/" + e.Path}
		}
		if err := cleanupStep("unlinked"); err != nil {
			return err
		}
		if err := note(removalDone); err != nil {
			return err
		}
		if err := cleanupStep("entry"); err != nil {
			return err
		}
	}
	if err := f.inMain(name); err != nil {
		return err
	}
	if rest, err := os.ReadDir(trash); err != nil || len(rest) != 0 {
		return &refusal{skipChanged, name}
	}
	// Said before the empty folder goes, so its absence can be told from a move.
	if err := f.private(emptied); err != nil {
		return err
	}
	if err := writePrivate(f.stateDir, emptied, nil); err != nil {
		return err
	}
	if err := f.phase("emptied"); err != nil {
		return err
	}
	if err := f.inMain(name); err != nil {
		return err
	}
	if err := state.InFolder(f.repo.Main, trash, false, func(dir *os.Root, leaf string) error {
		return removeEntry(dir, leaf, entry{Kind: "dir", Sum: jr.Root})
	}); err != nil {
		return &refusal{skipChanged, name}
	}
	return nil
}

// removeEntry removes one listed entry if it is still what the list says. A
// directory goes only when empty.
func removeEntry(dir *os.Root, name string, e entry) error {
	switch e.Kind {
	case "dir":
		info, err := dir.Lstat(name)
		if err != nil || !info.IsDir() || redirects(info) {
			return errMoved
		}
		opened, err := dir.OpenRoot(name)
		if err != nil {
			return errMoved
		}
		key, err := folderKey(opened)
		opened.Close()
		if err != nil || key != e.Sum {
			return errMoved
		}
		return state.RemoveDir(dir, name)
	case "link":
		if to, err := dir.Readlink(name); err != nil || to != e.Sum {
			return errMoved
		}
		return state.RemoveLink(dir, name)
	case "file":
		file, err := state.OpenRegular(dir, name, os.O_RDONLY)
		if err != nil {
			return errMoved
		}
		defer file.Close()
		sum, err := sumFile(file)
		now, statErr := dir.Lstat(name)
		was, openedErr := file.Stat()
		if err != nil || sum != e.Sum || statErr != nil || openedErr != nil || !os.SameFile(now, was) {
			return errMoved
		}
		return state.RemoveFile(dir, name)
	}
	return errMoved
}

func folderKeys(root string, j *journal) map[string]string {
	keys := map[string]string{root: j.Root}
	for _, e := range j.Entries {
		if e.Kind == "dir" {
			keys[filepath.Join(root, filepath.FromSlash(e.Path))] = e.Sum
		}
	}
	return keys
}

// pruneRecord removes what the private store holds for a job whose folders are
// gone, and keeps its id from being used again.
func (f *factoryRun) pruneRecord(job CleanupJob) error {
	if err := f.private(f.privateFiles(job)...); err != nil {
		return err
	}
	j, err := f.store.GetJob(job.ID)
	if err != nil || j.ID != job.ID || j.Incarnation != job.Incarnation {
		return errMoved
	}
	list := readDecisions(j)
	if slices.ContainsFunc(list, func(d decision) bool {
		return d.Status == statusRecorded && strings.HasPrefix(d.SubjectID, "deploy:")
	}) {
		unlock, err := f.holdPublish()
		if err != nil {
			return err
		}
		c, err := f.readConsent()
		if err == nil {
			for i, a := range c.Answers {
				if a.Job != j.ID || a.Decision == "" {
					continue
				}
				n := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == a.Decision && d.Answer != nil })
				if choice, at := f.deployReply(a); n >= 0 && choice != "" {
					c.Answers[i].Choice, c.Answers[i].At = choice, at
					c.Answers[i].Decision, c.Answers[i].Words = "", list[n].Answer.Feedback
				}
			}
			err = f.writeConsent(c)
		}
		unlock()
		if err != nil {
			return err
		}
	}
	if err := f.prunePrivateFolder(job, filepath.Join(f.stateDir+".delivery", job.Incarnation), "delivery"); err != nil {
		return err
	}
	if err := f.phase("delivery"); err != nil {
		return err
	}
	// The release marker stays: a session still bound to the job must be told it
	// is unbound, not that its record was lost.
	index := indexPath(f.stateDir, job.Incarnation)
	if err := createPrivate(f.stateDir, index+".unbound", nil); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	if err := f.removePrivateFile(index, []byte(contract.Digest([]byte(f.repo.Common)))); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := f.prunePrivateFolder(job, index+".sessions", "sessions"); err != nil {
		return err
	}
	if err := f.phase("index"); err != nil {
		return err
	}
	if j, err := f.store.GetJob(job.ID); err != nil || j.ID != job.ID || j.Incarnation != job.Incarnation {
		return errMoved
	}
	// While the record is still here, so a stopped run does this again. It
	// also keeps a late event from bringing anything back.
	if err := f.analyticsPlain(); err != nil {
		return err
	}
	if err := f.store.PurgeAnalytics(job.Incarnation); err != nil {
		return err
	}
	if err := f.phase("analytics"); err != nil {
		return err
	}
	// A writer that read the job before it was marked may have put something
	// back. The record stays until a run finds these empty, and none can write
	// from here until the record is gone.
	release, err := holdPrivate(f.stateDir, privateWait)
	if err != nil {
		return err
	}
	held := true
	defer func() {
		if held {
			release()
		}
	}()
	for _, p := range []string{filepath.Join(f.stateDir+".delivery", job.Incarnation), index, index + ".sessions"} {
		if !absentPrivate(f.stateDir, p) {
			return &refusal{skipChanged, p}
		}
	}
	if p := filepath.Join(f.repo.Main, "factory", "jobs", job.ID); exists(p) {
		return &refusal{skipChanged, p}
	}
	if err := writePrivate(f.stateDir, f.retiredPath(job.ID), []byte(job.Incarnation)); err != nil {
		return err
	}
	from := filepath.Join(f.stateDir, "jobs", job.ID)
	trash := filepath.Join(f.stateDir, trashName(job.Incarnation, "record"))
	marker := f.journalPath(job.Incarnation, "record")
	saved, _, err := f.ownedJournal(marker, job.ID, job.Incarnation)
	if err != nil {
		return err
	}
	jr, err := f.snapshotPrivate(from, job)
	if err != nil {
		return err
	}
	if err := f.checkRecord(from, jr); err != nil {
		return err
	}
	if saved == nil {
		data, err := json.Marshal(jr)
		if err != nil || len(data) > maxJournalBytes {
			return &refusal{skipTooLarge, from}
		}
		if err := createPrivate(f.stateDir, marker, data); err != nil {
			return err
		}
	} else if saved.Removed || saved.Root != jr.Root || !slices.Equal(saved.Entries, jr.Entries) {
		return &refusal{skipChanged, from}
	}
	if err := f.phase("retired"); err != nil {
		return err
	}
	if err := inPrivate(f.stateDir, trash, false, func(dir *os.Root, name string) error {
		if err := f.plainPrivate(trash); err != nil {
			return err
		}
		if err := f.checkRecord(from, jr); err != nil {
			return err
		}
		if _, err := dir.Lstat(name); !errors.Is(err, fs.ErrNotExist) {
			return &refusal{skipMismatch, trash}
		}
		return dir.Rename(filepath.Join("jobs", job.ID), name)
	}); err != nil {
		return err
	}
	release()
	held = false
	if err := cleanupStep("record"); err != nil {
		return err
	}
	return f.finishPrune(job.ID, job.Incarnation)
}

func (f *factoryRun) checkRecord(p string, jr *journal) error {
	if err := f.plainPrivate(p); err != nil {
		return err
	}
	list, err := scan(p)
	if err != nil || !slices.Equal(list, jr.Entries) {
		return &refusal{skipChanged, p}
	}
	return inPrivate(f.stateDir, filepath.Join(p, "x"), false, func(dir *os.Root, _ string) error {
		key, err := folderKey(dir)
		if err != nil || key != jr.Root || len(jr.Entries) == 0 {
			return &refusal{skipChanged, p}
		}
		for _, e := range jr.Entries {
			if !recordEntry(dir, e, jr) {
				return &refusal{skipChanged, filepath.Join(p, filepath.FromSlash(e.Path))}
			}
		}
		return nil
	})
}

func recordEntry(dir *os.Root, e entry, jr *journal) bool {
	if e.Kind != "file" {
		return false
	}
	if runtime.GOOS == "windows" && e.Path == waiterFile {
		return e.Sum == fmt.Sprintf("%x", sha256.Sum256(waiterRecord(jr.Incarnation)))
	}
	return state.CheckJobRevision(dir, e.Path, jr.ID, jr.Incarnation) == nil
}

// privateFiles are what a prune of job writes or removes in the store.
func (f *factoryRun) privateFiles(job CleanupJob) []string {
	index := indexPath(f.stateDir, job.Incarnation)
	return []string{filepath.Join(f.stateDir+".delivery", job.Incarnation), index, index + ".sessions", index + ".unbound",
		filepath.Join(f.stateDir, "jobs", job.ID), filepath.Join(f.stateDir, trashName(job.Incarnation, "record")),
		f.retiredPath(job.ID), f.journalPath(job.Incarnation, "record")}
}

// retiredPath marks an id whose job was deleted.
func (f *factoryRun) retiredPath(id string) string {
	return filepath.Join(f.stateDir, "retired", id)
}

// finishPrune removes the private leftovers the journal names: the renamed
// record, then the journal itself.
func (f *factoryRun) finishPrune(id, incarnation string) error {
	if err := storeUnmounted(f.stateDir); err != nil {
		return err
	}
	marker := f.journalPath(incarnation, "record")
	trash := filepath.Join(f.stateDir, trashName(incarnation, "record"))
	jr, recordData, err := f.ownedJournal(marker, id, incarnation)
	if err != nil {
		return err
	}
	if absentPrivate(f.stateDir, trash) {
		if jr != nil && !jr.Removed {
			return &refusal{skipMissing, trash}
		}
	} else {
		if jr == nil || jr.Removed {
			return &refusal{skipChanged, trash}
		}
		retired, err := readPrivate(f.stateDir, f.retiredPath(id), 64)
		if err != nil || string(retired) != incarnation {
			return &refusal{skipChanged, trash}
		}
		if err := f.removeOwnedFolder(trash, jr, true); err != nil {
			return err
		}
		jr.Removed = true
		recordData, err = json.Marshal(jr)
		if err != nil {
			return err
		}
		if err := writePrivate(f.stateDir, marker, recordData); err != nil {
			return err
		}
	}
	if err := storeUnmounted(f.stateDir); err != nil {
		return err
	}
	for _, place := range []string{"jobs", "archive"} {
		p := f.journalPath(incarnation, place)
		folder, data, err := f.ownedJournal(p, id, incarnation)
		if err != nil {
			return err
		}
		for _, name := range []string{".deleting", ".removed", ".emptied", ""} {
			var want []byte
			switch name {
			case "":
				want = data
			case ".removed":
				ended, pending, err := f.readRemovals(p + name)
				if err != nil {
					return err
				}
				if pending || len(ended) != 0 && (folder == nil || len(ended) != len(folder.Entries)) {
					return &refusal{skipChanged, p + name}
				}
				for _, how := range ended {
					want = append(want, removalPending, how)
				}
			}
			if err := f.removePrivateFile(p+name, want); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
		}
	}
	if jr != nil {
		return f.removePrivateFile(marker, recordData)
	}
	return nil
}

// finishRecords completes prunes stopped after their record was renamed, which
// no list of jobs shows any more. One that cannot be finished waits for the next
// run, but a mount the user has to know of.
func (f *factoryRun) finishRecords(result *CleanupResult) error {
	entries, err := listPrivate(f.stateDir, filepath.Join(f.stateDir, "pruning"))
	if err != nil {
		return nil
	}
	for _, e := range entries {
		incarnation, name, _ := strings.Cut(e.Name(), ".")
		if name != "record" || !incarnationPattern.MatchString(incarnation) {
			continue
		}
		p := f.journalPath(incarnation, name)
		data, err := readPrivate(f.stateDir, p, maxJournalBytes)
		var jr journal
		if err != nil || json.Unmarshal(data, &jr) != nil || !state.ValidJobID(jr.ID) {
			trash := filepath.Join(f.stateDir, trashName(incarnation, "record"))
			if !absentPrivate(f.stateDir, trash) {
				result.failed("", &refusal{skipChanged, trash})
			}
			continue
		}
		if job, err := f.store.GetJob(jr.ID); errors.Is(err, state.ErrNotFound) {
			var mounted *mountedError
			if err := f.finishPrune(jr.ID, incarnation); err != nil {
				if errors.As(err, &mounted) {
					return err
				}
				result.failed(jr.ID, err)
			}
		} else if err != nil || job.ID != jr.ID || job.Incarnation != incarnation {
			trash := filepath.Join(f.stateDir, trashName(incarnation, "record"))
			if !absentPrivate(f.stateDir, trash) {
				result.failed(jr.ID, &refusal{skipChanged, trash})
			}
		}
	}
	return nil
}
