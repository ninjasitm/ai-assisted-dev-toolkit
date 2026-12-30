package state

// Local usage statistics, under analytics/:
//
//	lock          held together by those who add files, alone by whoever
//	              switches, erases or removes
//	missed-lock   shared for noting a miss, exclusive when replacing its data
//	settings      on or off, the data folder and the session, with a digest
//	known         presence means there were settings once. It is never removed
//	gone/         one empty file per deleted job incarnation, by digest
//	missed/       one empty file per day and reason something was not counted
//	budget        serializes admission of batches and reported events with trimming
//	<32 hex>/     the data, in a folder with a random name, new at each erase
//	  days/       one empty file per day the plugin was seen, maintenance ran, or
//	              from which on nothing was dropped to make room
//	  <owner>/    a job's incarnation, or "none"
//	    <day>.<reason>.<call>   empty: the gate refused that call
//	    <day>.cache.<revision>  what a job's revisions up to that one add up to
//	    <day>.batch.<id>        what the plugin saw
//	    <day>.sum.<id>          a past day's batches added up, with their IDs
//	    <day>.summed.<id>       empty: there is such a sum, so one that is lost shows
//	    <day>.event.<id>        what an agent reported
//
// No file is ever changed: one is created whole under a new name, or removed.
// Only the settings are replaced, by a rename. They also remember unfinished
// erases. A report reads without the lock. Things in batches are
// known by their ID, and one that is in two files counts once. A sum keeps the
// IDs, and no two sums share one: that is what lets maintenance add up a past
// day's batches, and a batch that arrives after that count only what is new.
//
// Statistics are on only while the settings read and say so. Whoever records
// takes the settings when the thing happens; it counts only if their session is
// still the current one. A job revision is marked with the data folder when it
// is committed. So nothing from before an erase or from a pause can count, and
// no clock is asked: times only choose the day a count is shown on.

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/filereplace"
)

const (
	// RetentionDays is today and the 730 days before it.
	RetentionDays = 731

	maxSealedBytes = 1 << 20

	// settleWait is how long a command a person typed waits for the lock.
	settleWait = 10 * time.Second

	fileLock     = "lock"
	fileBudget   = "budget"
	fileMissed   = "missed-lock"
	fileSettings = "settings"
	fileKnown    = "known"
	dirGone      = "gone"
	dirMissed    = "missed"
	dirDays      = "days"
	noJob        = "none"

	kindBatch  = "batch"
	kindCache  = "cache"
	kindEvent  = "event"
	kindSum    = "sum"
	kindSummed = "summed"

	dayLayout = "2006-01-02"

	// On a day in days/.
	markMaintained = "maintained"
	markComplete   = "complete"
)

// What the data may add up to; a test makes it smaller.
var (
	maxDataFiles = 50000
	maxDataBytes = int64(64 << 20)
)

var (
	// ErrFull reports that analytics holds as much as it may.
	ErrFull = errors.New("state: analytics is full")
	// ErrAnalyticsOff reports that collection is off, or was never turned on.
	ErrAnalyticsOff = errors.New("state: analytics is off")
	// ErrAnalyticsLost reports settings that are missing, damaged or no plain
	// file, though there were some. Collection is off until it is turned on,
	// which starts over.
	ErrAnalyticsLost = errors.New("state: analytics settings do not read")
	// ErrAnalyticsChanged reports that analytics was switched or erased since.
	ErrAnalyticsChanged = errors.New("state: analytics was switched or erased since")
	// ErrBusy reports that another process held analytics for too long.
	ErrBusy = errors.New("state: analytics is in use")
)

type settings struct {
	On      bool   `json:"on"`
	Folder  string `json:"folder"`            // new at every erase
	Session string `json:"session"`           // new at every switch
	Erased  string `json:"erased,omitempty"`  // the day, to show it
	EraseTo string `json:"eraseTo,omitempty"` // target generation until the erase is complete
}

// ---- plain files ----

func readPlain(p string, limit int64) ([]byte, error) {
	if info, err := os.Lstat(p); err != nil {
		return nil, err
	} else if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: %s is not a plain file", ErrUnsafePath, p)
	}
	return ReadRegular(p, limit)
}

// createEmpty makes an empty file unless there is something.
func createEmpty(dir *os.Root, name string) error {
	f, err := dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrExist) {
		info, err := dir.Lstat(name)
		if err == nil && (!info.Mode().IsRegular() || Redirects(info) || info.Size() != 0) {
			return ErrUnsafePath
		}
		return err
	}
	if err != nil {
		return err
	}
	return f.Close()
}

// seal puts a digest before v's JSON, and unseal refuses anything that does not
// match it, so a file that was cut short never reads as a smaller one.
func seal(v any) ([]byte, error) {
	body, err := json.Marshal(v)
	if err == nil && len(body) > maxSealedBytes-80 {
		err = ErrFull
	}
	return append([]byte(contract.Digest(body)+"\n"), body...), err
}

func unseal(data []byte, v any) error {
	digest, body, _ := bytes.Cut(data, []byte("\n"))
	if contract.Digest(body) != string(digest) {
		return ErrCorrupt
	}
	return json.Unmarshal(body, v)
}

// temporary writes v to a private file, on the disk when it returns if synced.
func temporary(dir *os.Root, data []byte, synced bool) (name string, err error) {
	name = "a-write-" + newToken()
	f, err := dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	_, err = f.Write(data)
	if err == nil && synced {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		_ = RemoveFile(dir, name)
		return "", err
	}
	return name, nil
}

// writeSettings replaces the settings, in a folder that is the store's own.
func (s *Store) writeSettings(c settings) error {
	data, err := seal(c)
	if err != nil {
		return err
	}
	return s.inAnalytics(false, s.atPath(fileSettings), func(dir *os.Root, name string) error {
		// First, so that settings which are lost are never taken for a new user's.
		// Its presence, not its contents, is the evidence. Never replace a link.
		info, err := dir.Lstat(fileKnown)
		if errors.Is(err, fs.ErrNotExist) {
			err = createEmpty(dir, fileKnown)
		} else if err == nil && (!info.Mode().IsRegular() || Redirects(info)) {
			err = ErrUnsafePath
		}
		if err != nil {
			return err
		}
		// An erase's first recovery checkpoint is its durably published intent.
		beginErase := c.EraseTo != "" && c.EraseTo != c.Folder
		if !beginErase {
			analyticsStep("known")
		}
		tmp, err := temporary(dir, data, true)
		if err != nil {
			return err
		}
		defer RemoveFile(dir, tmp)
		if !beginErase {
			analyticsStep("written")
		}
		if info, err := dir.Lstat(name); err == nil && (!info.Mode().IsRegular() || Redirects(info)) {
			return ErrUnsafePath
		}
		// Windows readers can leave only a brief gap between open handles.
		err = filereplace.RenameWithMaxDelay(context.Background(), 2*time.Second, 20*time.Millisecond, func() error {
			return dir.Rename(tmp, name)
		})
		if err == nil {
			err = syncAnalyticsRoot(dir)
			if err == nil {
				analyticsStep("settings")
			}
		}
		return err
	})
}

// analyticsStep lets a test stop the process between two changes.
var analyticsStep = func(string) {}
var analyticsSyncDir = syncFolder

func syncAnalyticsRoot(dir *os.Root) error {
	f, err := dir.Open(".")
	if err != nil {
		return err
	}
	return analyticsSyncDir(f)
}

func (s *Store) atPath(parts ...string) string {
	return filepath.Join(append([]string{s.root, dirAnalytics}, parts...)...)
}

// inAnalytics uses the job store's folder walk, checking the mount ID of
// each opened folder, not the path that used to name it.
func (s *Store) inAnalytics(create bool, path string, do func(*os.Root, string) error) error {
	var mount string
	first := true
	return inFolder(s.root, path, create, func(root *os.Root) error {
		here, err := rootMount(root)
		if err == nil && !first && here != mount {
			return fmt.Errorf("%w: something is mounted there", ErrUnsafePath)
		}
		first, mount = false, here
		return err
	}, do)
}

func rootMount(dir *os.Root) (string, error) {
	d, err := dir.Open(".")
	if err != nil {
		return "", err
	}
	defer d.Close()
	return mountOf(d)
}

// durableMark persists both the mark and the directory that holds it before
// any records depending on it are removed.
func (s *Store) durableMark(parent, folder, mark string) error {
	return s.inAnalytics(true, filepath.Join(parent, folder), func(dir *os.Root, folder string) error {
		child, err := openFolder(dir, folder, true)
		if errors.Is(err, errNoFolder) {
			return ErrUnsafePath
		}
		if err != nil {
			return err
		}
		defer child.Close()
		a, e1 := rootMount(dir)
		b, e2 := rootMount(child)
		if err := errors.Join(e1, e2); err != nil {
			return err
		}
		if a != b {
			return ErrUnsafePath
		}
		if err := createEmpty(child, mark); err != nil {
			return err
		}
		if err := syncPlain(child, mark); err != nil {
			return err
		}
		if err := syncAnalyticsRoot(child); err != nil {
			return err
		}
		return syncAnalyticsRoot(dir)
	})
}

// ---- the lock and the settings ----

// holdAnalytics takes the lock, alone or together with others who add files,
// waiting at most wait.
func (s *Store) holdAnalytics(ctx context.Context, wait time.Duration, alone bool) (release func(), err error) {
	return s.analyticsLock(ctx, wait, alone, fileLock, false)
}

func (s *Store) analyticsLock(ctx context.Context, wait time.Duration, alone bool, lock string, requireEmpty bool) (func(), error) {
	var f *os.File
	err := s.inAnalytics(true, s.atPath(lock), func(dir *os.Root, name string) error {
		var err error
		f, err = dir.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
		if errors.Is(err, fs.ErrExist) {
			f, err = OpenRegular(dir, name, os.O_RDWR)
		}
		// A foreign directory can fail the creation with a different error on Windows.
		if lock == fileMissed && err != nil {
			if info, statErr := dir.Lstat(name); statErr == nil && (!info.Mode().IsRegular() || Redirects(info)) {
				return ErrNotSmallFile
			}
		}
		return err
	})
	if lock == fileMissed {
		if err == nil && requireEmpty {
			var info fs.FileInfo
			info, err = f.Stat()
			if err == nil && info.Size() != 0 {
				err = ErrNotSmallFile
			}
			if err != nil {
				_ = f.Close()
			}
		}
		if errors.Is(err, ErrNotSmallFile) {
			r := &remover{s: s}
			r.unexpected(dirAnalytics, fileMissed)
			return nil, r.err()
		}
	}
	if err != nil {
		return nil, err
	}
	for end := time.Now().Add(wait); err == nil; time.Sleep(time.Millisecond) {
		var ok bool
		if ok, err = tryLock(f, alone); ok {
			return func() { _ = f.Close() }, nil
		}
		if err == nil {
			err = ctx.Err()
		}
		if err == nil && !time.Now().Before(end) {
			err = ErrBusy
		}
	}
	f.Close()
	return nil, err
}

// readSettings returns the settings, or ErrAnalyticsOff when there never were
// any and ErrAnalyticsLost when they do not read.
func (s *Store) readSettings() (c settings, err error) {
	dir, err := s.existingDir(dirAnalytics)
	if errors.Is(err, ErrNotFound) {
		return c, ErrAnalyticsOff
	}
	if err != nil {
		return c, fmt.Errorf("%w: %w", ErrAnalyticsLost, err)
	}
	data, err := readPlain(filepath.Join(dir, fileSettings), 4<<10)
	if errors.Is(err, fs.ErrNotExist) {
		if known, knownErr := os.Lstat(filepath.Join(dir, fileKnown)); knownErr == nil {
			if !known.Mode().IsRegular() || Redirects(known) {
				return c, fmt.Errorf("%w: %w", ErrAnalyticsLost, ErrUnsafePath)
			}
			return c, fmt.Errorf("%w: %w: %w", ErrAnalyticsLost, ErrCorrupt, err) // there were settings
		} else if !errors.Is(knownErr, fs.ErrNotExist) {
			return c, fmt.Errorf("%w: %w", ErrAnalyticsLost, knownErr)
		}
		return c, ErrAnalyticsOff
	}
	if errors.Is(err, ErrNotSmallFile) {
		return c, fmt.Errorf("%w: %w: %w", ErrAnalyticsLost, ErrCorrupt, err)
	}
	if err != nil {
		return c, fmt.Errorf("%w: %w", ErrAnalyticsLost, err)
	}
	if err = unseal(data, &c); err != nil {
		if !errors.Is(err, ErrCorrupt) {
			err = fmt.Errorf("%w: %w", ErrCorrupt, err)
		}
		return settings{}, fmt.Errorf("%w: %w", ErrAnalyticsLost, err)
	}
	if !validIncarnation(c.Folder) || !validIncarnation(c.Session) || c.EraseTo != "" && (c.On || !validIncarnation(c.EraseTo)) {
		return settings{}, fmt.Errorf("%w: %w", ErrAnalyticsLost, ErrCorrupt)
	}
	return c, nil
}

// settle changes the settings, alone. Settings that do not read start over, in
// a new folder: nothing from before now counts.
func (s *Store) settle(recoverErase bool, change func(c *settings, err error) (write bool), then func(c settings) error) error {
	release, err := s.holdAnalytics(context.Background(), settleWait, true)
	if err != nil {
		return err
	}
	defer release()
	c, err := s.readSettings()
	if err != nil {
		c = settings{Folder: newToken()}
		if errors.Is(err, ErrAnalyticsLost) {
			c.Erased = s.today()
		}
	}
	if recoverErase && c.EraseTo != "" {
		if err := s.finishErase(&c, false); err != nil {
			return err
		}
	}
	c.Session = newToken()
	if !change(&c, err) {
		return nil
	}
	if errors.Is(err, ErrAnalyticsLost) {
		// This reset replaces the data folder, unlike a normal pause or resume.
		releaseMissed, err := s.analyticsLock(context.Background(), settleWait, true, fileMissed, false)
		if err != nil {
			return err
		}
		defer releaseMissed()
		r := &remover{s: s}
		r.clearMisses()
		if err := r.err(); err != nil {
			return err
		}
	}
	if err := s.writeSettings(c); err != nil {
		return err
	}
	return then(c)
}

func nothing(settings) error { return nil }

// SetAnalytics turns collection on or off. What happens while it is off is
// never counted.
func (s *Store) SetAnalytics(on bool) error {
	return s.settle(on, func(c *settings, _ error) bool { c.On = on; return true }, nothing)
}

// StartAnalytics turns collection on for a store that never had settings, and
// changes nothing in any other. It reports whether it did.
func (s *Store) StartAnalytics() (started bool, err error) {
	err = s.settle(false, func(c *settings, err error) bool {
		c.On = errors.Is(err, ErrAnalyticsOff)
		return c.On
	}, func(settings) error { started = true; return nil })
	return started, err
}

// KnownAnalytics reports whether the store at root has, or once had, settings.
// It only reads.
func KnownAnalytics(root string) bool {
	_, err := (&Store{root: root}).readSettings()
	return !errors.Is(err, ErrAnalyticsOff)
}

// EraseAnalytics turns collection off, removes everything collected and keeps
// job history from before now out of later reports. Job records are untouched.
// A LeftError says what could not be removed; none of it is ever shown.
func (s *Store) EraseAnalytics() error {
	release, err := s.holdAnalytics(context.Background(), settleWait, true)
	if err != nil {
		return err
	}
	defer release()
	c, err := s.readSettings()
	if err != nil {
		c.Folder = newToken()
	}
	if c.EraseTo == "" {
		c.On, c.Session, c.Erased, c.EraseTo = false, newToken(), s.today(), newToken()
		// Commit the erase request with recording off before changing generation.
		if err := s.writeSettings(c); err != nil {
			return err
		}
	}
	return s.finishErase(&c, true)
}

// When both locks are needed, take the Analytics lock before missed-lock.
// NoteMissed takes only missed-lock; maintenance, compaction and purge need not
// hold it, and pausing or resuming collection does not replace the data folder.
// finishErase runs with the exclusive Analytics lock, including on retry.
func (s *Store) finishErase(c *settings, strictMissed bool) error {
	release, err := s.analyticsLock(context.Background(), settleWait, true, fileMissed, strictMissed)
	if err != nil {
		return err
	}
	defer release()
	c.Folder = c.EraseTo
	if err := s.writeSettings(*c); err != nil {
		return err
	}
	r := &remover{s: s}
	r.leftovers("")
	if strictMissed {
		r.all(isMissed, dirAnalytics, dirMissed)
	} else {
		r.clearMisses() // enabling may leave foreign files, but not old marks
	}
	r.all(isGone, dirAnalytics, dirGone)
	if err := r.err(); err != nil {
		return err
	}
	if err := s.inAnalytics(false, s.atPath(fileSettings), func(dir *os.Root, _ string) error {
		return syncAnalyticsRoot(dir)
	}); err != nil {
		return err
	}
	c.EraseTo = ""
	return s.writeSettings(*c)
}

func (s *Store) today() string { return s.now().Format(dayLayout) }

// ---- removing ----

// LeftError reports what is still there after analytics was to remove its
// files: something it did not write, or could not remove.
type LeftError struct {
	Paths []string // below the store, with slashes
	errs  []error
}

func (e *LeftError) Error() string {
	return "state: analytics left " + strings.Join(e.Paths, ", ") + ": " + errors.Join(e.errs...).Error()
}

func (e *LeftError) Unwrap() []error { return e.errs }

// remover removes the files analytics wrote and the folders that are empty
// then. Nothing goes recursively: a file goes only under an expected name, seen
// to be a regular file just before, from a folder that is no link and nothing
// is mounted on. Anything else stays and is reported.
// A sharing-locked file can be retried later; other deletion errors still matter.
var errAnalyticsDeleteBusy = errors.New("state: analytics file is temporarily in use")

var analyticsRemoveFile = func(dir *os.Root, name string) error {
	err := filereplace.Delete(context.Background(), 100*time.Millisecond, func() error { return RemoveFile(dir, name) })
	if runtime.GOOS == "windows" && filereplace.DeleteSharing(err) {
		return errors.Join(errAnalyticsDeleteBusy, err)
	}
	return err
}

type remover struct {
	s         *Store
	left      LeftError
	deferBusy bool
}

func (r *remover) stays(err error, parts ...string) {
	r.left.Paths = append(r.left.Paths, strings.Join(parts, "/"))
	r.left.errs = append(r.left.errs, err)
}

func (r *remover) unexpected(parts ...string) {
	r.stays(fmt.Errorf("%w: not a file analytics wrote", ErrUnsafePath), parts...)
}

func (r *remover) err() error {
	if len(r.left.Paths) == 0 {
		return nil
	}
	return &r.left
}

func rootNames(dir *os.Root) ([]string, error) {
	f, err := dir.Open(".")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	names, err := f.Readdirnames(-1)
	slices.Sort(names)
	return names, err
}

// Reporting counts any regular file with a valid marker name: an occupied name
// can hide a real miss. Cleanup removes only empty markers.
func missedNames(dir *os.Root, emptyOnly bool) ([]string, error) {
	names, err := rootNames(dir)
	if err != nil {
		return nil, err
	}
	missed := names[:0]
	for _, name := range names {
		if !isMissed(name, true) {
			continue
		}
		info, err := dir.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if info.Mode().IsRegular() && !Redirects(info) && (!emptyOnly || info.Size() == 0) {
			missed = append(missed, name)
		}
	}
	return missed, nil
}

// clearMisses keeps foreign files and syncs the retained directory before
// settings for a new generation can be published.
func (r *remover) clearMisses() {
	parts := []string{dirAnalytics, dirMissed}
	r.in(parts, func(dir *os.Root) error {
		names, err := missedNames(dir, true)
		if err != nil {
			return err
		}
		r.removeFiles(dir, names, anyName, isMissed, parts)
		return syncAnalyticsRoot(dir)
	})
}

func (r *remover) in(parts []string, do func(*os.Root) error) {
	p := filepath.Join(append([]string{r.s.root}, parts...)...)
	err := r.s.inAnalytics(false, filepath.Join(p, "."+fileLock), func(dir *os.Root, _ string) error {
		return do(dir)
	})
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		r.stays(err, parts...)
	}
}

func (r *remover) list(parts ...string) (names []string) {
	r.in(parts, func(dir *os.Root) (err error) {
		names, err = rootNames(dir)
		return err
	})
	return names
}

func anyName(string) bool { return true }

// files removes the files in a folder that owned picks. One that is not also
// expected is reported.
func (r *remover) files(owned func(name string) bool, expected func(name string, empty bool) bool, parts ...string) {
	r.in(parts, func(dir *os.Root) error {
		names, err := rootNames(dir)
		if err != nil {
			return err
		}
		r.removeFiles(dir, names, owned, expected, parts)
		return nil
	})
}

func (r *remover) removeFiles(dir *os.Root, names []string, owned func(string) bool, expected func(string, bool) bool, parts []string) {
	analyticsStep("removing")
	for _, name := range names {
		if !owned(name) {
			continue
		}
		at := append(slices.Clone(parts), name)
		info, err := dir.Lstat(name)
		if err == nil && (!info.Mode().IsRegular() || Redirects(info) || !expected(name, info.Size() == 0)) {
			r.unexpected(at...)
			continue
		}
		if err == nil {
			analyticsStep("removing-file")
			err = analyticsRemoveFile(dir, name)
			if r.deferBusy && errors.Is(err, errAnalyticsDeleteBusy) {
				err = nil
			}
			analyticsStep("removed")
		}
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			r.stays(err, at...)
		}
	}
}

// folder removes a folder after do has emptied it, unless do left something.
func (r *remover) folder(do func(), parts ...string) {
	p := filepath.Join(append([]string{r.s.root}, parts...)...)
	err := r.s.inAnalytics(false, p, func(parent *os.Root, name string) error {
		info, err := parent.Lstat(name)
		if err != nil {
			return err
		}
		before := len(r.left.Paths)
		do()
		if len(r.left.Paths) != before {
			return nil
		}
		after, err := parent.Lstat(name)
		if err != nil {
			return err
		}
		if !after.IsDir() || Redirects(after) || !os.SameFile(info, after) {
			return ErrUnsafePath
		}
		analyticsStep("removing-dir")
		return RemoveDir(parent, name)
	})
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		r.stays(err, parts...)
	}
}

// all removes a folder that should hold nothing but expected files.
func (r *remover) all(expected func(name string, empty bool) bool, parts ...string) {
	r.folder(func() { r.files(anyName, expected, parts...) }, parts...)
}

// leftovers removes temporary files and every data folder but the one in use.
// The lock is held alone, so a temporary file is one a stopped process left.
func (r *remover) leftovers(folder string) {
	names := r.list(dirAnalytics)
	for _, name := range names {
		switch {
		case slices.Contains([]string{fileLock, fileBudget, fileMissed, fileSettings, fileKnown, dirGone, dirMissed, folder}, name):
		case isWriteTemp(name):
			r.files(func(n string) bool { return n == name }, isTemporary, dirAnalytics)
		case name == dirTmp:
			r.all(isTemporary, dirAnalytics, dirTmp)
		case validIncarnation(name):
			r.folder(func() {
				inside := r.list(dirAnalytics, name)
				for _, owner := range inside {
					switch {
					case owner == dirDays:
						r.all(isDays, dirAnalytics, name, owner)
					case owner == noJob || validIncarnation(owner):
						r.all(isData, dirAnalytics, name, owner)
					default:
						r.unexpected(dirAnalytics, name, owner)
					}
				}
			}, dirAnalytics, name)
		default:
			r.unexpected(dirAnalytics, name)
		}
	}
}

func isDay(name string) bool {
	at, err := time.Parse(dayLayout, name)
	return err == nil && at.Format(dayLayout) == name
}

func isDays(name string, empty bool) bool {
	day, mark, _ := strings.Cut(name, ".")
	return empty && isDay(day) && (day == name || mark == markMaintained || mark == markComplete)
}

func isMissed(name string, empty bool) bool {
	day, reason, _ := strings.Cut(name, ".")
	return empty && isDay(day) && (reason == "partial" || reason == "limit")
}

func isGone(name string, empty bool) bool {
	return empty && len(name) == 64 && strings.Trim(name, "0123456789abcdef") == ""
}

func isData(name string, empty bool) bool {
	f, ok := parseDataFile(name)
	return isWriteTemp(name) || ok && (empty || f.sealed())
}

func isWriteTemp(name string) bool {
	id, ok := strings.CutPrefix(name, "a-write-")
	return ok && validIncarnation(id)
}

// isTemporary knows the names temporary gives.
func isTemporary(name string, _ bool) bool {
	digits, ok := strings.CutPrefix(name, "a-")
	return isWriteTemp(name) || ok && digits != "" && strings.Trim(digits, "0123456789") == ""
}

// fileNames lists a folder in order.
func fileNames(dir string) (names []string, err error) {
	entries, err := os.ReadDir(dir)
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names, err
}

// ---- the data ----

// DataFile is what a file's name says. The day is the one of the newest thing
// in it.
type DataFile struct {
	Day  string
	Kind string // batch, event, cache or why a call was refused
	ID   string
}

// Unnamed starts the ID of a call the harness gave none, so that a repeat of it
// cannot be told.
const Unnamed = "u"

var (
	dataKind = regexp.MustCompile(`^[a-z][a-z_]{0,39}$`)
	dataID   = regexp.MustCompile(`^u?[0-9a-f]{32}$`)
)

func (f DataFile) name() string { return f.Day + "." + f.Kind + "." + f.ID }

// sealed reports a file that holds something. The others are empty.
func (f DataFile) sealed() bool {
	return f.Kind == kindBatch || f.Kind == kindEvent || f.Kind == kindCache || f.Kind == kindSum
}

func parseDataFile(name string) (f DataFile, ok bool) {
	parts := strings.Split(name, ".")
	if len(parts) != 3 {
		return f, false
	}
	f = DataFile{parts[0], parts[1], parts[2]}
	return f, isDay(f.Day) && dataKind.MatchString(f.Kind) && dataID.MatchString(f.ID)
}

// Collection is the settings at one moment while collection was on. Everything
// that writes checks that they still hold; a nil one records nothing.
type Collection struct {
	s *Store
	settings
}

// A missed attempt belongs to the data being measured, even across a pause.
// Keep its folder with the error so the miss cannot cross an erase.
type collectionFailure struct {
	error
	folder string
}

func (e *collectionFailure) Unwrap() error { return e.error }

func (c *Collection) failed(err error) error {
	if _, tagged := err.(*collectionFailure); tagged || err == nil || c == nil {
		return err
	}
	return &collectionFailure{err, c.Folder}
}

// Collection returns the settings while collection is on, and otherwise
// ErrAnalyticsOff or ErrAnalyticsLost. It takes no lock.
func (s *Store) Collection() (*Collection, error) {
	c, err := s.readSettings()
	if err == nil && !c.On {
		err = ErrAnalyticsOff
	}
	if err != nil {
		return nil, err
	}
	return &Collection{s, c}, nil
}

// AnalyticsOn reports whether collection is on.
func (s *Store) AnalyticsOn() bool {
	_, err := s.Collection()
	return err == nil
}

// Token names the session, for whoever records from another process.
func (c *Collection) Token() string {
	if c == nil {
		return ""
	}
	return c.Session
}

// ErasedOn is the day of the last erase, or "".
func (c *Collection) ErasedOn() string { return c.Erased }

// Holds reports that a job revision was committed while the data that is kept
// now was being collected.
func (c *Collection) Holds(j Job) bool { return j.Collected == c.Folder }

// Check reports whether what was read since c was taken may be shown.
func (c *Collection) Check() error {
	now, err := c.s.Collection()
	if err == nil && now.Folder != c.Folder {
		err = ErrAnalyticsChanged
	}
	return err
}

// write runs do with the lock, if the session is still the current one.
func (c *Collection) write(ctx context.Context, wait time.Duration, alone bool, do func() error) (err error) {
	if c == nil {
		return ErrAnalyticsOff
	}
	defer func() { err = c.failed(err) }()
	release, err := c.s.holdAnalytics(ctx, wait, alone)
	if err != nil {
		return err
	}
	defer release()
	now, err := c.s.Collection()
	if err != nil {
		return err
	}
	if now.Session != c.Session {
		return ErrAnalyticsChanged
	}
	return do()
}

// add makes one file for an owner. stored is false when it is there already,
// and the error ErrNotFound when the owner is a deleted job.
func (c *Collection) add(ctx context.Context, wait time.Duration, owner string, f DataFile, body any) (stored bool, err error) {
	if c == nil {
		return false, ErrAnalyticsOff
	}
	if _, ok := parseDataFile(f.name()); !ok || (owner != noJob && !validIncarnation(owner)) || f.sealed() != (body != nil) {
		return false, c.failed(ErrInvalid)
	}
	var data []byte
	if body != nil {
		data, err = seal(body)
		if err != nil {
			return false, c.failed(err)
		}
	}
	capped := f.Kind == kindBatch || f.Kind == kindEvent
	if capped {
		// A gate never takes this lock. Intake and trimming cannot both
		// depend on the same snapshot of available space.
		release, err := c.s.analyticsLock(ctx, wait, true, fileBudget, false)
		if err != nil {
			return false, c.failed(err)
		}
		defer release()
	}
	err = c.write(ctx, wait, false, func() error {
		if c.s.Purged(owner) {
			return ErrNotFound
		}
		return c.s.inAnalytics(true, c.s.atPath(c.Folder, owner, f.name()), func(dir *os.Root, name string) error {
			analyticsStep("folder")
			defer analyticsStep("added")
			if body == nil {
				return createEmpty(dir, name)
			}
			if capped {
				if _, err := dir.Lstat(name); err == nil {
					return fs.ErrExist
				} else if !errors.Is(err, fs.ErrNotExist) {
					return err
				}
				if err := c.room(int64(len(data))); err != nil {
					if errors.Is(err, ErrFull) {
						err = errors.Join(err, c.retryMaintenance())
					}
					return err
				}
			}
			tmp, err := temporary(dir, data, false) // a digest detects a torn write
			if err != nil {
				return err
			}
			defer RemoveFile(dir, tmp)
			analyticsStep("written")
			return dir.Link(tmp, name)
		})
	})
	if errors.Is(err, fs.ErrExist) {
		return false, nil
	}
	return err == nil, err
}

// Refuse counts a call the gate refused, without waiting or looking at anything
// else. The same call on the same day is one file.
func (c *Collection) Refuse(at time.Time, incarnation, reason, call string) error {
	f := DataFile{at.UTC().Format(dayLayout), reason, call}
	if f.sealed() || f.Kind == kindSummed {
		return c.failed(ErrInvalid)
	}
	_, err := c.add(context.Background(), 0, incarnation, f, nil)
	return err
}

// AddBatch stores what the plugin saw of one job, in one file. day is the
// newest one in it.
func (c *Collection) AddBatch(ctx context.Context, wait time.Duration, incarnation, day, id string, body any) (stored bool, err error) {
	stored, err = c.add(ctx, wait, incarnation, DataFile{day, kindBatch, id}, body)
	if errors.Is(err, ErrFull) && isDay(day) {
		at, _ := time.Parse(dayLayout, day)
		_ = c.s.NoteMissed(at, err)
	}
	return stored, err
}

// Keep saves what an owner's revisions up to seq add up to. It can be made
// again, so it may fail and may be lost. There are few; maintenance sees to them.
func (c *Collection) Keep(owner string, seq uint64, body any) error {
	_, err := c.add(context.Background(), 0, owner, DataFile{c.s.today(), kindCache, fmt.Sprintf("%032d", seq)}, body)
	return err
}

// Kept reads into v the newest that was kept, of up to seq, for which sound
// answers true, and returns its number, 0 for none.
func (c *Collection) Kept(owner string, seq uint64, v any, sound func() bool) uint64 {
	files, _, _ := c.Files(owner)
	files = slices.DeleteFunc(files, func(f DataFile) bool { return f.Kind != kindCache })
	slices.SortFunc(files, func(a, b DataFile) int { return cmp.Compare(b.ID, a.ID) })
	for _, f := range files {
		n, err := strconv.ParseUint(f.ID, 10, 64)
		if err == nil && n <= seq && c.Read(owner, f, v) == nil && sound() {
			return n
		}
	}
	return 0
}

// Seen marks that the plugin was seen on the day of at.
func (c *Collection) Seen(at time.Time) error {
	if c == nil {
		return ErrAnalyticsOff
	}
	day := at.UTC().Format(dayLayout)
	if _, err := os.Lstat(filepath.Join(c.s.root, dirAnalytics, c.Folder, dirDays, day)); err == nil {
		return nil
	}
	return c.write(context.Background(), 0, false, func() error { return c.markDay(day) })
}

func (c *Collection) markDay(name string) error {
	if strings.HasSuffix(name, "."+markComplete) {
		return c.s.durableMark(c.s.atPath(c.Folder), dirDays, name)
	}
	return c.s.inAnalytics(true, c.s.atPath(c.Folder, dirDays, name), createEmpty)
}

// retryMaintenance lets the next maintenance pass make room even if a pass
// has already run today. Intake and trimming both hold the budget lock.
func (c *Collection) retryMaintenance() error {
	name := c.s.today() + "." + markMaintained
	err := c.s.inAnalytics(false, c.s.atPath(c.Folder, dirDays, name), func(dir *os.Root, name string) error {
		info, err := dir.Lstat(name)
		if err != nil {
			return err
		}
		if info.Size() != 0 {
			return ErrUnsafePath
		}
		return RemoveFile(dir, name)
	})
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// folder lists one folder of the data; one that is not there is empty.
func (c *Collection) folder(parts ...string) (dir string, names []string, err error) {
	dir, err = c.s.existingDir(append([]string{dirAnalytics}, parts...)...)
	if errors.Is(err, ErrNotFound) {
		return "", nil, nil
	}
	if err == nil {
		names, err = fileNames(dir)
	}
	return dir, names, err
}

// Files lists an owner's files, the oldest day first. foreign reports a name
// analytics does not give.
func (c *Collection) Files(owner string) (files []DataFile, foreign bool, err error) {
	_, names, err := c.folder(c.Folder, owner)
	for _, name := range names {
		if f, ok := parseDataFile(name); ok {
			files = append(files, f)
		} else if !isWriteTemp(name) {
			foreign = true
		}
	}
	return files, foreign, err
}

// Read decodes a batch or an event; one that was cut short or changed is an
// error.
func (c *Collection) Read(owner string, f DataFile, v any) error {
	data, err := readPlain(filepath.Join(c.s.root, dirAnalytics, c.Folder, owner, f.name()), maxSealedBytes)
	if err != nil {
		return err
	}
	return unseal(data, v)
}

// Days lists the days the plugin was seen, and those something was not counted,
// as "<day>.<reason>". complete is the first day from which nothing was dropped
// to make room, "" when nothing was.
func (c *Collection) Days() (seen, missed []string, complete string, err error) {
	_, names, err := c.folder(c.Folder, dirDays)
	for _, name := range names {
		if day, mark, _ := strings.Cut(name, "."); isDay(day) && mark == markComplete {
			complete = day
		} else if isDay(name) {
			seen = append(seen, name)
		}
	}
	err2 := c.s.inAnalytics(false, c.s.atPath(dirMissed, "."+fileLock), func(dir *os.Root, _ string) (err error) {
		missed, err = missedNames(dir, false)
		return err
	})
	if errors.Is(err2, fs.ErrNotExist) {
		err2 = nil
	}
	return seen, missed, complete, errors.Join(err, err2)
}

// owners lists whose data there is.
func (c *Collection) owners() ([]string, error) {
	_, names, err := c.folder(c.Folder)
	return slices.DeleteFunc(names, func(name string) bool { return name != noJob && !validIncarnation(name) }), err
}

// room checks the incoming bytes and the current data, including caches and
// sums. Intake and compaction check it; caches and gates never scan the store.
func (c *Collection) room(bytes int64) error { return c.roomFor(bytes, 1) }

// roomFor reserves space for a sum and its missing markers under both locks.
func (c *Collection) roomFor(bytes int64, slots int) error {
	owners, err := c.owners()
	total := 0
	for _, owner := range owners {
		if err != nil {
			break
		}
		dir, names, listErr := c.folder(c.Folder, owner)
		if listErr != nil {
			return listErr
		}
		for _, name := range names {
			if isWriteTemp(name) {
				continue
			}
			total++
			info, err := os.Lstat(filepath.Join(dir, name))
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			bytes += info.Size()
			if total+slots > maxDataFiles || bytes > maxDataBytes {
				return ErrFull
			}
		}
	}
	if err == nil && (total+slots > maxDataFiles || bytes > maxDataBytes) {
		return ErrFull
	}
	return err
}

// NoteMissed notes that something was not counted on the day of at because of
// err, so that a report can say so. What must not count did not fail, and the
// error is then nil. Recording a date is best effort and never waits for a lock.
func (s *Store) NoteMissed(at time.Time, err error) error {
	for _, meant := range []error{nil, ErrAnalyticsOff, ErrAnalyticsLost, ErrAnalyticsChanged, ErrNotFound} {
		if errors.Is(err, meant) {
			return nil
		}
	}
	reason := "partial"
	if errors.Is(err, ErrFull) {
		reason = "limit"
	}
	before, readErr := s.readSettings()
	var failure *collectionFailure
	if readErr != nil || before.EraseTo != "" {
		return err
	}
	if errors.As(err, &failure) {
		if failure.folder != before.Folder {
			return err
		}
	} else if !before.On {
		return err
	}
	release, lockErr := s.analyticsLock(context.Background(), 0, false, fileMissed, false)
	if lockErr != nil {
		return err
	}
	defer release()
	if now, readErr := s.readSettings(); readErr == nil && now.Folder == before.Folder && now.EraseTo == "" {
		_ = s.inAnalytics(true, s.atPath(dirMissed, at.UTC().Format(dayLayout)+"."+reason), createEmpty)
	}
	return err
}

// ---- counts ----

// Count is one number at one moment.
type Count struct {
	At     int64   `json:"t"` // Unix seconds
	Metric string  `json:"m"`
	Key    string  `json:"k,omitempty"`
	Value  float64 `json:"v"`
}

// ValidCount reports a number a report can hold.
func (c Count) ValidCount() bool {
	return c.At > 0 && c.Value >= 0 && !math.IsInf(c.Value, 0) && !math.IsNaN(c.Value)
}

// JobRevision returns the job as it was at revision seq, verified like the
// latest one. A deletion marker is ErrNotFound.
func (s *Store) JobRevision(id string, seq uint64) (Job, error) {
	dir, err := s.jobDir(id, false)
	if err != nil {
		return Job{}, err
	}
	env, err := readSeq(dir, seq)
	if err != nil {
		return Job{}, err
	}
	if env.Tombstone {
		return Job{}, ErrNotFound
	}
	return decodeJob(env)
}

// ---- maintenance ----

// MaintainAnalytics also finishes an interrupted erase when recording is off.
func (s *Store) MaintainAnalytics(ctx context.Context, wait time.Duration, now time.Time, read ReadThing) error {
	c, err := s.readSettings()
	if err != nil {
		return nil
	}
	if c.On {
		return (&Collection{s, c}).Maintain(ctx, wait, now, read)
	}
	if c.EraseTo == "" {
		return nil
	}
	release, err := s.holdAnalytics(ctx, wait, true)
	if err != nil {
		return err
	}
	defer release()
	c, err = s.readSettings()
	if err != nil || c.EraseTo == "" {
		return err
	}
	return s.finishErase(&c, true)
}

// Maintain drops what is past retention, whole days from the oldest on when
// there is too much, and what an erase that was stopped left. Then it adds up
// the batches of past days. It runs once a day, or after a refused admission.
func (c *Collection) Maintain(ctx context.Context, wait time.Duration, now time.Time, read ReadThing) error {
	if c == nil {
		return nil
	}
	day := func(ago int) string { return now.UTC().AddDate(0, 0, -ago).Format(dayLayout) }
	done := day(0) + "." + markMaintained
	path := c.s.atPath(c.Folder, dirDays, done)
	if _, err := os.Lstat(path); err == nil {
		return nil
	}
	release, err := c.s.analyticsLock(ctx, wait, true, fileBudget, false)
	if err != nil {
		return err
	}
	held := true
	defer func() {
		if held {
			release()
		}
	}()
	if _, err := os.Lstat(path); err == nil {
		return nil
	}
	type file struct {
		DataFile
		owner string
		size  int64
	}
	var files []file
	var size int64
	temps := map[string]bool{}
	owners, err := c.owners()
	errs := []error{err}
	for _, owner := range owners {
		dir, names, err := c.folder(c.Folder, owner)
		errs = append(errs, err)
		for _, name := range names {
			if isWriteTemp(name) {
				temps[owner] = true
				continue
			}
			f, ok := parseDataFile(name)
			if info, err := os.Lstat(filepath.Join(dir, name)); ok && err == nil {
				files = append(files, file{f, owner, info.Size()})
				size += info.Size()
			}
		}
	}
	slices.SortStableFunc(files, func(a, b file) int { return cmp.Compare(a.Day, b.Day) })
	first, left := day(RetentionDays-1), files
	keep, keepSize := maxDataFiles*9/10, maxDataBytes*9/10
	for len(left) > 0 && (left[0].Day < first || len(left) > keep || size > keepSize) {
		if left[0].Day >= first { // the whole day goes
			first = dayAfter(left[0].Day)
		}
		size -= left[0].size
		left = left[1:]
	}
	old := func(name string) bool { return name < first } // names start with a day
	r := &remover{s: c.s}
	if err := c.write(ctx, wait, true, func() error {
		if first > day(RetentionDays-1) {
			if err := c.markDay(first + "." + markComplete); err != nil {
				return err
			}
		}
		r.leftovers(c.Folder)
		r.files(old, isDays, dirAnalytics, c.Folder, dirDays)
		r.files(old, isMissed, dirAnalytics, dirMissed)
		return nil
	}); err != nil {
		return errors.Join(append(errs, err, r.err())...)
	}
	for _, owner := range owners { // one at a time, to let others in
		if temps[owner] || slices.ContainsFunc(files, func(f file) bool { return f.owner == owner && f.Day < first }) {
			errs = append(errs, c.write(ctx, wait, true, func() error {
				r.files(func(name string) bool { return old(name) || isWriteTemp(name) }, isData, dirAnalytics, c.Folder, owner)
				return nil
			}))
		}
	}
	if err := errors.Join(append(errs, r.err())...); err != nil {
		return err
	}
	if err := c.write(ctx, wait, false, func() error { return c.markDay(done) }); err != nil {
		return err
	}
	release()
	held = false
	for _, owner := range owners {
		// A day's batches in groups whose IDs fit in one file. The last full day
		// is left alone, for batches still on their way.
		var group []DataFile
		var size int64
		addUp := func() {
			if len(group) > 0 && ctx.Err() == nil {
				errs = append(errs, c.addUp(ctx, wait, owner, group, read))
			}
			group, size = nil, 0
		}
		for _, f := range left {
			if f.owner != owner || f.Kind != kindBatch || f.Day >= day(1) {
				continue
			}
			if len(group) > 0 && (group[0].Day != f.Day || size+f.size > maxSealedBytes) {
				addUp()
			}
			group, size = append(group, f.DataFile), size+f.size
		}
		addUp()
	}
	return errors.Join(errs...)
}

func dayAfter(day string) string {
	at, _ := time.Parse(dayLayout, day)
	return at.AddDate(0, 0, 1).Format(dayLayout)
}

// Thing is one thing in a batch: when it was, and the rows a report makes of it.
// Their values are whole numbers, so that they add up the same in any order.
type Thing struct {
	ID   [16]byte
	At   int64
	Rows []Count
}

// ReadThing knows what is in a batch. An error keeps the batch out of sums.
type ReadThing func(data json.RawMessage) (Thing, error)

// DaySum is batches added up. A thing in them may be from an earlier day than
// the file's, so each row has its own: At is when that day began.
type DaySum struct {
	Scope  string  `json:"scope"`
	IDs    []byte  `json:"ids"` // 16 each
	Newest int64   `json:"newest"`
	Rows   []Count `json:"rows"`
}

func sumID(ids []byte) string {
	return strings.TrimPrefix(contract.Digest(ids), "sha256:")[:32]
}

// Sum reads a sum.
func (c *Collection) Sum(owner string, f DataFile) (sum DaySum, err error) {
	err = c.Read(owner, f, &sum)
	if err == nil && !c.validSum(owner, f, sum) {
		err = ErrCorrupt
	}
	return sum, err
}

func (c *Collection) sumScope(owner, day string) string {
	return c.Folder + "/" + owner + "/" + day
}

func (c *Collection) validSum(owner string, f DataFile, sum DaySum) bool {
	return f.Kind == kindSum && sum.Scope == c.sumScope(owner, f.Day) &&
		len(sum.IDs) != 0 && len(sum.IDs)%16 == 0 && len(sum.Rows) != 0 && sumID(sum.IDs) == f.ID
}

func readSealed(dir *os.Root, name string, into any) error {
	f, err := OpenRegular(dir, name, os.O_RDONLY)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxSealedBytes+1))
	if err != nil {
		return err
	}
	if len(data) > maxSealedBytes {
		return ErrCorrupt
	}
	return unseal(data, into)
}

// BatchID names a batch by the IDs of what is in it.
func BatchID(ids []string) string {
	return strings.TrimPrefix(contract.Digest([]byte(strings.Join(ids, ""))), "sha256:")[:32]
}

// maxExact is as far as whole numbers are exact.
const maxExact = 1 << 53

func sumsIn(names []string) (out []DataFile) {
	for _, name := range names {
		if f, ok := parseDataFile(name); ok && f.Kind == kindSum {
			out = append(out, f)
		}
	}
	return out
}

// addUp puts what batches of one day add up to in one file, and removes them
// when it is there for certain. A thing that an earlier sum has is left out. A
// batch that does not read, or holds what a report would not take, stays as it
// is. Stopped anywhere, things are in a sum and a batch at most, which count once.
func (c *Collection) addUp(ctx context.Context, wait time.Duration, owner string, group []DataFile, read ReadThing) error {
	path := c.s.atPath(c.Folder, owner, group[0].name())
	opened := false
	err := c.s.inAnalytics(false, path, func(dir *os.Root, _ string) error {
		opened = true
		return c.sumUp(ctx, wait, owner, group, read, dir)
	})
	if !opened && errors.Is(err, fs.ErrNotExist) {
		return nil // maintenance or purge removed the owner
	}
	return c.failed(err)
}

func (c *Collection) sumUp(ctx context.Context, wait time.Duration, owner string, group []DataFile, read ReadThing, dir *os.Root) error {
	names, err := rootNames(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil // removal can win after the directory was opened but before it was read
	}
	if err != nil {
		return err
	}
	before := sumsIn(names)
	var things []Thing
	done, oldest := map[string]bool{}, group[0].Day
	for _, f := range group {
		var list []json.RawMessage
		if readSealed(dir, f.name(), &list) != nil {
			continue
		}
		var its []Thing
		for _, one := range list {
			thing, err := read(one)
			if err != nil {
				break
			}
			its = append(its, thing)
		}
		if len(its) == 0 || len(its) != len(list) {
			continue
		}
		for _, thing := range its {
			oldest = min(oldest, time.Unix(thing.At, 0).UTC().Format(dayLayout))
		}
		done[f.name()] = true
		things = append(things, its...)
	}
	if len(done) == 0 {
		return nil
	}
	// A file's day is its newest thing's, so no sum of a day before the oldest
	// has one of these.
	seen := map[[16]byte]DataFile{}
	for _, f := range before {
		if f.Day < oldest {
			continue
		}
		var sum DaySum
		if err := readSealed(dir, f.name(), &sum); err != nil || !c.validSum(owner, f, sum) {
			return nil // no telling what is in it; the report says so
		}
		for ids := sum.IDs; len(ids) > 0; ids = ids[16:] {
			seen[[16]byte(ids)] = f
		}
	}
	type row struct {
		at          int64
		metric, key string
	}
	needed := map[DataFile]bool{} // the sums that these are in
	totals := map[row]float64{}
	into := DataFile{Day: group[0].Day, Kind: kindSum}
	sum := DaySum{Scope: c.sumScope(owner, into.Day)}
	for _, thing := range things {
		if f, ok := seen[thing.ID]; ok {
			needed[f] = true
			continue
		}
		seen[thing.ID] = into
		sum.IDs, sum.Newest = append(sum.IDs, thing.ID[:]...), max(sum.Newest, thing.At)
		for _, n := range thing.Rows {
			k := row{n.At / 86400 * 86400, n.Metric, n.Key}
			totals[k] += n.Value
			if n.Value != math.Trunc(n.Value) || totals[k] >= maxExact {
				return nil // it would not be exact
			}
		}
	}
	delete(needed, into)
	for k, value := range totals {
		sum.Rows = append(sum.Rows, Count{k.at, k.metric, k.key, value})
	}
	slices.SortFunc(sum.Rows, func(a, b Count) int {
		return cmp.Or(cmp.Compare(a.At, b.At), cmp.Compare(a.Metric, b.Metric), cmp.Compare(a.Key, b.Key))
	})
	kept := func(do func() error) func() error {
		return func() error {
			if c.s.Purged(owner) {
				return ErrNotFound
			}
			return do()
		}
	}
	var tmp string
	var sumBytes int64
	if len(sum.IDs) > 0 {
		into.ID = sumID(sum.IDs)
		needed[into] = true
		data, err := seal(sum)
		if err != nil {
			return err
		}
		sumBytes = int64(len(data))
		// With the lock, so that a delete or an erase finds the temporary file;
		// but not alone, so that the disk keeps no gate out.
		if err := c.write(ctx, wait, false, kept(func() (err error) {
			tmp, err = temporary(dir, data, true)
			if err == nil {
				analyticsStep("written")
			}
			return err
		})); err != nil {
			return err
		}
		defer RemoveFile(dir, tmp)
	}
	analyticsStep("prepared")
	budget, err := c.s.analyticsLock(ctx, wait, true, fileBudget, false)
	if err != nil {
		return err
	}
	defer budget()
	return c.write(ctx, wait, true, kept(func() error {
		r := &remover{s: c.s, deferBusy: true}
		names, err := rootNames(dir)
		if err != nil {
			return err
		}
		if !slices.Equal(sumsIn(names), before) {
			return nil // another process added up meanwhile
		}
		slots := 0
		if tmp != "" {
			slots++
		}
		for f := range needed {
			if !slices.Contains(names, (DataFile{f.Day, kindSummed, f.ID}).name()) {
				slots++
			}
		}
		if slots > 0 {
			if err := c.roomFor(sumBytes, slots); errors.Is(err, ErrFull) {
				return nil
			} else if err != nil {
				return err
			}
		}
		if tmp != "" {
			if err := dir.Link(tmp, into.name()); err != nil {
				return err
			}
			analyticsStep("linked")
			var there DaySum
			err := readSealed(dir, into.name(), &there)
			if err != nil || !c.validSum(owner, into, there) || !bytes.Equal(there.IDs, sum.IDs) || there.Newest != sum.Newest || !slices.Equal(there.Rows, sum.Rows) {
				return errors.Join(err, ErrCorrupt)
			}
			analyticsStep("compared")
		}
		for f := range needed { // one from before may not be on the disk yet
			if err := syncPlain(dir, f.name()); err != nil {
				return err
			}
			if err := createEmpty(dir, DataFile{f.Day, kindSummed, f.ID}.name()); err != nil {
				return err
			}
		}
		if err := syncAnalyticsRoot(dir); err != nil {
			return err
		}
		analyticsStep("marked")
		r.removeFiles(dir, names, func(name string) bool { return done[name] }, isData, []string{dirAnalytics, c.Folder, owner})
		return r.err()
	}))
}

// syncPlain puts a file's content on the disk.
func syncPlain(dir *os.Root, name string) error {
	f, err := OpenRegular(dir, name, os.O_RDWR)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

// ---- deletion ----

func validIncarnation(id string) bool {
	return len(id) == 32 && strings.Trim(id, "0123456789abcdef") == ""
}

// Purged reports that the incarnation's analytics were deleted for good.
func (s *Store) Purged(incarnation string) bool {
	if !validIncarnation(incarnation) {
		return false
	}
	_, err := os.Lstat(s.goneFile(incarnation))
	return !errors.Is(err, fs.ErrNotExist)
}

func (s *Store) goneFile(incarnation string) string {
	return filepath.Join(s.root, dirAnalytics, dirGone, strings.TrimPrefix(contract.Digest([]byte(incarnation)), "sha256:"))
}

// PurgeAnalytics removes everything analytics holds for one job incarnation.
// It first leaves a mark that stops any later write for that incarnation, so it
// can run at any time, again after a crash, and while analytics is off, erased
// or unreadable. Erase clears the marks after switching generations. Files
// belong to the incarnation whose folder they are in; their contents aren't searched.
//
// Errors are ErrInvalid for a malformed incarnation, ErrUnsafePath for a link
// or file where a directory belongs, ErrBusy when another process kept the lock
// for ten seconds, and otherwise the I/O error. After an error something may
// remain; call it again once the store is repaired.
func (s *Store) PurgeAnalytics(incarnation string) error {
	if !validIncarnation(incarnation) {
		return fmt.Errorf("%w: incarnation", ErrInvalid)
	}
	if err := s.purge(incarnation); err != nil {
		return fmt.Errorf("state: purge analytics: %w", err)
	}
	return nil
}

func (s *Store) purge(incarnation string) error {
	release, err := s.holdAnalytics(context.Background(), settleWait, true)
	if err != nil {
		return err
	}
	defer release()
	if err := s.durableMark(s.atPath(), dirGone, filepath.Base(s.goneFile(incarnation))); err != nil {
		return err
	}
	analyticsStep("gone")
	r := &remover{s: s}
	names := r.list(dirAnalytics)
	for _, folder := range names {
		if validIncarnation(folder) {
			// A link or mount in place of the folder is reported by the way.
			r.all(isData, dirAnalytics, folder, incarnation)
		}
	}
	// The lock is held alone, so these are leftovers of a stopped process.
	r.files(anyName, isTemporary, dirAnalytics, dirTmp)
	return r.err()
}
