package engine

// Cleanup acts only inside the main checkout itself. Every folder from a
// trusted root down to what is moved or deleted must be a plain directory of
// that checkout: no other checkout, link, junction or mount. It is asked of the
// file system at preview and again before acting, and no answer is a refusal.

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// redirects reports a link or, on Windows, any reparse point.
func redirects(info os.FileInfo) bool { return state.Redirects(info) }

// inside reports that p is dir or below it.
func inside(dir, p string) bool {
	rel, err := filepath.Rel(dir, p)
	return err == nil && (rel == "." || filepath.IsLocal(rel))
}

// plainBelow refuses unless every existing part of rel under root is a plain
// directory (the last one may be a file) with no .git and nothing mounted on,
// above or inside it.
func plainBelow(root, rel string) error {
	rootDevice, err := deviceOf(root)
	if err != nil {
		return &refusal{skipUnreadable, "."}
	}
	p, parts := root, strings.Split(rel, "/")
	for i, part := range parts {
		p = filepath.Join(p, part)
		name := strings.Join(parts[:i+1], "/")
		info, err := os.Lstat(p)
		if errors.Is(err, fs.ErrNotExist) {
			break
		}
		if err != nil {
			return &refusal{skipUnreadable, name}
		}
		if redirects(info) || (!info.IsDir() && i < len(parts)-1) {
			return &refusal{skipMismatch, name}
		}
		if device, err := deviceOf(p); err != nil {
			return &refusal{skipUnreadable, name}
		} else if device != rootDevice {
			return &refusal{skipMount, name}
		}
		if !info.IsDir() {
			break
		}
		if _, err := os.Lstat(filepath.Join(p, ".git")); !errors.Is(err, fs.ErrNotExist) {
			return &refusal{skipCheckout, name + "/.git"}
		}
	}
	mounts, err := readMounts()
	if err != nil {
		return &refusal{skipUnreadable, rel}
	}
	real, err := filepath.EvalSymlinks(root)
	if err != nil {
		return &refusal{skipUnreadable, "."}
	}
	target := filepath.Join(real, filepath.FromSlash(rel))
	for _, m := range mounts {
		if m != real && inside(real, m) && (inside(m, target) || inside(target, m)) {
			name, _ := filepath.Rel(real, m)
			return &refusal{skipMount, filepath.ToSlash(name)}
		}
	}
	return nil
}

// inMain checks rel under the main checkout, and also against the worktrees the
// repository knows of, which may have lost their .git.
func (f *factoryRun) inMain(rel string) error {
	if err := plainBelow(f.repo.Main, rel); err != nil {
		return err
	}
	listed, err := f.worktrees()
	if err != nil {
		if errors.Is(err, ErrGitUnavailable) {
			return errors.Join(&refusal{skipUnreadable, rel}, err)
		}
		return &refusal{skipUnreadable, rel}
	}
	main, err := filepath.EvalSymlinks(f.repo.Main)
	if err != nil {
		return &refusal{skipUnreadable, rel}
	}
	target := filepath.Join(main, filepath.FromSlash(rel))
	// Fields end in NUL, so a path is read whole whatever is in it.
	found := false
	for _, field := range strings.Split(string(listed), "\x00") {
		dir, ok := strings.CutPrefix(field, "worktree ")
		if !ok {
			continue
		}
		found = true
		dir, err := filepath.EvalSymlinks(filepath.FromSlash(dir))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return &refusal{skipUnreadable, rel}
		}
		if dir != main && inside(main, dir) && (inside(dir, target) || inside(target, dir)) {
			name, _ := filepath.Rel(main, dir)
			return &refusal{skipCheckout, filepath.ToSlash(name)}
		}
	}
	if !found {
		return &refusal{skipUnreadable, rel}
	}
	return nil
}

func (f *factoryRun) worktrees() ([]byte, error) {
	return f.repo.output("worktree", "list", "--porcelain", "-z")
}

// private checks the engine's own files before they are written or removed.
func (f *factoryRun) private(paths ...string) error {
	for _, p := range paths {
		if err := f.plainPrivate(p); err != nil {
			return err
		}
		if info, err := os.Lstat(p); err != nil || !info.IsDir() {
			continue
		}
		if _, err := scan(p); err != nil {
			return wholePath(err, p)
		}
	}
	return nil
}

// plainPrivate is plainBelow for a path of the store, or beside it. The store may
// itself be a mount.
func (f *factoryRun) plainPrivate(p string) error {
	root := filepath.Dir(f.stateDir)
	if p != f.stateDir && inside(f.stateDir, p) {
		root = f.stateDir
		if info, err := os.Lstat(root); err != nil || redirects(info) {
			return errors.Join(err, &refusal{skipMismatch, root})
		}
	}
	rel, err := filepath.Rel(root, p)
	if err != nil || rel == "." || !filepath.IsLocal(rel) {
		return &refusal{skipMismatch, p}
	}
	return wholePath(plainBelow(root, filepath.ToSlash(rel)), root)
}

// wholePath gives a refusal found below root the path the user knows.
func wholePath(err error, root string) error {
	var r *refusal
	if errors.As(err, &r) && !filepath.IsAbs(r.path) {
		return &refusal{r.reason, filepath.Join(root, filepath.FromSlash(r.path))}
	}
	return err
}

// removeOwned is used by session release, which has already selected a report.
func (f *factoryRun) removeOwned(p string) error {
	if err := f.plainPrivate(p); err != nil {
		return err
	}
	data, err := readPrivate(f.stateDir, p, state.MaxFactoryBytes)
	if err != nil {
		return err
	}
	return f.removePrivateFile(p, data)
}

// removePrivateFile unlinks only the regular file whose contents were accepted.
func (f *factoryRun) removePrivateFile(p string, want []byte) error {
	if err := f.plainPrivate(p); err != nil {
		return err
	}
	return inPrivate(f.stateDir, p, false, func(dir *os.Root, name string) error {
		file, err := state.OpenRegular(dir, name, os.O_RDONLY)
		if errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if err != nil {
			return &refusal{skipChanged, p}
		}
		defer file.Close()
		got, err := io.ReadAll(io.LimitReader(file, int64(len(want))+1))
		was, statErr := file.Stat()
		now, nowErr := dir.Lstat(name)
		if err != nil || statErr != nil || nowErr != nil || !bytes.Equal(got, want) || !os.SameFile(was, now) {
			return &refusal{skipChanged, p}
		}
		return state.RemoveFile(dir, name)
	})
}

func (f *factoryRun) ownedJournal(p, id, incarnation string) (*journal, []byte, error) {
	data, err := readPrivate(f.stateDir, p, maxJournalBytes)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	var j journal
	if err != nil || json.Unmarshal(data, &j) != nil || j.ID != id || j.Incarnation != incarnation || j.Root == "" {
		return nil, nil, &refusal{skipChanged, p}
	}
	return &j, data, nil
}

// snapshotPrivate records the directory and its contents before deleting.
func (f *factoryRun) snapshotPrivate(p string, job CleanupJob) (*journal, error) {
	if err := f.plainPrivate(p); err != nil {
		return nil, err
	}
	key, err := folderKeyAt(filepath.Dir(f.stateDir), p)
	if err != nil {
		return nil, &refusal{skipChanged, p}
	}
	list, err := scan(p)
	if err != nil {
		return nil, wholePath(err, p)
	}
	for _, e := range list {
		if e.Kind == "link" {
			return nil, &refusal{skipMismatch, filepath.Join(p, filepath.FromSlash(e.Path))}
		}
	}
	return &journal{ID: job.ID, Incarnation: job.Incarnation, Root: key, Entries: list}, nil
}

// removeOwnedFolder can resume a partially removed snapshot, but no entry is
// removed unless its name, kind, content and parent still belong to that snapshot.
func (f *factoryRun) removeOwnedFolder(p string, saved *journal, record bool) error {
	if err := f.plainPrivate(p); err != nil {
		return err
	}
	if !sameFolder(filepath.Dir(f.stateDir), p, saved.Root) {
		return &refusal{skipChanged, p}
	}
	list, err := scan(p)
	if err != nil {
		return wholePath(err, p)
	}
	i := 0
	for _, now := range list {
		for i < len(saved.Entries) && saved.Entries[i].Path != now.Path {
			i++
		}
		if i == len(saved.Entries) || saved.Entries[i] != now {
			return &refusal{skipChanged, filepath.Join(p, filepath.FromSlash(now.Path))}
		}
		i++
	}
	keys := folderKeys(p, saved)
	for i := len(list) - 1; i >= 0; i-- {
		e := list[i]
		at := filepath.Join(p, filepath.FromSlash(e.Path))
		if err := f.plainPrivate(filepath.Dir(at)); err != nil {
			return err
		}
		err := inPrivate(f.stateDir, at, false, func(dir *os.Root, name string) error {
			key, err := folderKey(dir)
			if err != nil || key != keys[filepath.Dir(at)] || !sameFolder(filepath.Dir(f.stateDir), p, saved.Root) {
				return &refusal{skipChanged, p}
			}
			if record && (e.Kind != "file" || state.CheckJobRevision(dir, name, saved.ID, saved.Incarnation) != nil) {
				return &refusal{skipChanged, at}
			}
			return removeEntry(dir, name, e)
		})
		if err != nil {
			return errors.Join(err, &refusal{skipChanged, at})
		}
	}
	return inPrivate(f.stateDir, p, false, func(dir *os.Root, name string) error {
		if err := removeEntry(dir, name, entry{Kind: "dir", Sum: saved.Root}); err != nil {
			return &refusal{skipChanged, p}
		}
		return nil
	})
}

func (f *factoryRun) prunePrivateFolder(job CleanupJob, p, step string) error {
	marker := f.journalPath(job.Incarnation, step)
	saved, data, err := f.ownedJournal(marker, job.ID, job.Incarnation)
	if err != nil {
		return err
	}
	if !absentPrivate(f.stateDir, p) {
		if saved == nil {
			saved, err = f.snapshotPrivate(p, job)
			if err != nil {
				return err
			}
			data, err = json.Marshal(saved)
			if err != nil || len(data) > maxJournalBytes {
				return &refusal{skipTooLarge, p}
			}
			if err := createPrivate(f.stateDir, marker, data); err != nil {
				return err
			}
		}
		if err := f.removeOwnedFolder(p, saved, false); err != nil {
			return err
		}
	}
	if saved != nil {
		return f.removePrivateFile(marker, data)
	}
	return nil
}

// analyticsPlain refuses a mount, link or checkout on the way to, or anywhere
// in, what a purge unlinks.
func (f *factoryRun) analyticsPlain() error {
	return f.plainPrivate(filepath.Join(f.stateDir, "analytics"))
}
