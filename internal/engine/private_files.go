package engine

// Every file the engine keeps outside the checkout is created, replaced, read,
// listed and removed here; TestOnlyThisFileTouchesTheStore holds the package to
// it. A link in the store is refused (state.InFolder); the user may have links on
// the way to it. For mounts see private_mounts.go.
//
// A path is given whole, and stateDir says which store it belongs to: the store
// itself, and what lies beside it (index, <store>.delivery).

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/filereplace"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// linkedError refuses a folder of the store that is a link or no folder.
type linkedError struct{ path, name string }

func (e *linkedError) Error() string {
	return "the private folder " + e.name + " is a link, or not a folder; nothing outside was changed. Put the real folder back, then try again"
}

// As makes it the refusal a cleanup reports and the error a command answers.
func (e *linkedError) As(target any) bool {
	switch t := target.(type) {
	case **refusal:
		*t = &refusal{skipMismatch, e.path}
	case **factoryError:
		*t = &factoryError{contract.ExitFailure, "state_unsafe", e.Error()}
	default:
		return false
	}
	return true
}

// privateOpened lets a test change the folders between opening and using one.
var privateOpened = func(p string) {}

// inPrivate opens the folder p is in, as state.InFolder does from the folder that
// holds the store, and makes that one too with create.
func inPrivate(stateDir, p string, create bool, do func(dir *os.Root, name string) error) error {
	top := filepath.Dir(stateDir)
	if _, err := os.Stat(top); create && errors.Is(err, fs.ErrNotExist) {
		if err := os.MkdirAll(top, 0o700); err != nil {
			return err
		}
	}
	err := state.InFolder(top, p, create, func(dir *os.Root, name string) error {
		privateOpened(p)
		return do(dir, name)
	})
	var linked *state.LinkedError
	if errors.As(err, &linked) {
		return &linkedError{linked.Path, linked.Name}
	}
	return err
}

func openPrivate(dir *os.Root, name string, flag int) (*os.File, error) {
	return state.OpenRegular(dir, name, flag)
}

// lockable opens the empty file name in the folder dir to lock it, and makes it
// first when it is missing.
func lockable(dir, name string) (f *os.File, err error) {
	err = inPrivate(dir, filepath.Join(dir, name), false, func(d *os.Root, name string) error {
		f, err = d.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
		if errors.Is(err, fs.ErrExist) {
			f, err = openPrivate(d, name, os.O_RDWR)
		}
		return err
	})
	return f, err
}

// readPrivate reads a regular file of at most max bytes.
func readPrivate(stateDir, p string, max int64) (data []byte, err error) {
	err = inPrivate(stateDir, p, false, func(dir *os.Root, name string) error {
		f, err := openPrivate(dir, name, os.O_RDONLY)
		if err != nil {
			return err
		}
		defer f.Close()
		// It may grow while it is read.
		data, err = io.ReadAll(io.LimitReader(f, max+1))
		if err == nil && int64(len(data)) > max {
			data, err = nil, state.ErrNotSmallFile
		}
		return err
	})
	return data, err
}

func lstatPrivate(stateDir, p string) (info fs.FileInfo, err error) {
	err = inPrivate(stateDir, p, false, func(dir *os.Root, name string) error {
		info, err = dir.Lstat(name)
		return err
	})
	return info, err
}

// absentPrivate reports that p is certainly not there.
func absentPrivate(stateDir, p string) bool {
	_, err := lstatPrivate(stateDir, p)
	return errors.Is(err, fs.ErrNotExist)
}

// listPrivate lists the folder p by name, as os.ReadDir does.
func listPrivate(stateDir, p string) (entries []fs.DirEntry, err error) {
	err = inPrivate(stateDir, filepath.Join(p, "x"), false, func(dir *os.Root, _ string) error {
		f, err := dir.Open(".")
		if err != nil {
			return err
		}
		defer f.Close()
		entries, err = f.ReadDir(-1)
		slices.SortFunc(entries, func(a, b fs.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
		return err
	})
	return entries, err
}

// makePrivate makes the folder p, or checks the one that is there.
func makePrivate(stateDir, p string) error {
	return inPrivate(stateDir, filepath.Join(p, "x"), true, func(*os.Root, string) error { return nil })
}

// writeTemporary writes data to a new file in dir, on the disk when it returns.
func writeTemporary(dir *os.Root, data []byte) (name string, identity fs.FileInfo, err error) {
	id, err := newID()
	if err != nil {
		return "", nil, err
	}
	name = "tmp-" + id
	f, err := dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", nil, err
	}
	identity, statErr := f.Stat()
	_, err = f.Write(data)
	if err = errors.Join(statErr, err, f.Sync(), f.Close()); err != nil {
		removeTemporary(dir, name, identity)
	}
	return name, identity, err
}

func removeTemporary(dir *os.Root, name string, identity fs.FileInfo) {
	if now, err := dir.Lstat(name); err == nil && identity != nil && os.SameFile(now, identity) {
		_ = state.RemoveFile(dir, name)
	}
}

// writePrivate puts a new file at p. One that is there, or that a link there
// leads to, is never opened: it may have another name that is somebody else's.
func writePrivate(stateDir, p string, data []byte) error {
	// Some callers hold the consent or private-store lock.
	return writePrivateWith(stateDir, p, data, func(rename func() error) error {
		return filereplace.Rename(context.Background(), 250*time.Millisecond, rename)
	})
}

func writePrivateWith(stateDir, p string, data []byte, replace func(func() error) error) error {
	return inPrivate(stateDir, p, true, func(dir *os.Root, name string) error {
		target, err := dir.Lstat(name)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		tmp, identity, err := writeTemporary(dir, data)
		if err != nil {
			return err
		}
		var ownership error
		err = replace(func() error {
			if ownership = checkPrivateIdentity(dir, name, target); ownership != nil {
				return ownership
			}
			if ownership = checkPrivateIdentity(dir, tmp, identity); ownership != nil {
				return ownership
			}
			return dir.Rename(tmp, name)
		})
		if ownership != nil {
			err = ownership
		}
		if err != nil {
			removeTemporary(dir, tmp, identity)
		}
		return err
	})
}

func checkPrivateIdentity(dir *os.Root, name string, expected fs.FileInfo) error {
	now, err := dir.Lstat(name)
	switch {
	case err == nil && expected != nil && os.SameFile(now, expected):
		return nil
	case errors.Is(err, fs.ErrNotExist) && expected == nil:
		return nil
	case err != nil && !errors.Is(err, fs.ErrNotExist):
		return err
	default:
		return state.ErrUnsafePath
	}
}

// createPrivate puts a new file at p, whole or not at all, and fails with
// fs.ErrExist when there is something.
func createPrivate(stateDir, p string, data []byte) error {
	return inPrivate(stateDir, p, true, func(dir *os.Root, name string) error {
		tmp, identity, err := writeTemporary(dir, data)
		if err != nil {
			return err
		}
		defer removeTemporary(dir, tmp, identity)
		return dir.Link(tmp, name)
	})
}

// appendPrivate opens a file to append to it. What it holds is copied to a file
// of this run first, so that no other name of the old one is written to.
func appendPrivate(stateDir, p string, max int64) (file *os.File, err error) {
	data, err := readPrivate(stateDir, p, max)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	if err := writePrivate(stateDir, p, data); err != nil {
		return nil, err
	}
	err = inPrivate(stateDir, p, false, func(dir *os.Root, name string) error {
		file, err = openPrivate(dir, name, os.O_WRONLY|os.O_APPEND)
		return err
	})
	return file, err
}

// removePrivate removes a file, a link itself, or an empty folder.
func removePrivate(stateDir, p string) error {
	return inPrivate(stateDir, p, false, func(dir *os.Root, name string) error { return dir.Remove(name) })
}

// movePrivate renames the folder from to a name that is free, both in the store
// itself. The folder it is in is checked first; one swapped for a link after that
// can only lead to another place in the store, as os.Root lets none lead out.
func movePrivate(stateDir, from, to string) error {
	info, err := lstatPrivate(stateDir, from)
	if err != nil {
		return err
	}
	if redirects(info) || !info.IsDir() {
		return &linkedError{from, filepath.Base(from)}
	}
	return inPrivate(stateDir, to, false, func(dir *os.Root, name string) error {
		rel, err := filepath.Rel(filepath.Dir(to), from)
		if err != nil {
			return err
		}
		return dir.Rename(rel, name)
	})
}
