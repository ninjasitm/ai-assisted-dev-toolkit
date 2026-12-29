package state

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// LinkedError refuses a folder that is a link, or no folder. Path is the whole
// path and Name the part below the folder the caller trusts.
type LinkedError struct{ Path, Name string }

func (e *LinkedError) Error() string {
	return ErrUnsafePath.Error() + ": " + e.Path + " is a link, or not a folder"
}

// Is makes it match ErrUnsafePath.
func (e *LinkedError) Is(target error) bool { return target == ErrUnsafePath }

// InFolder opens the folder p is in and runs do with it and p's name there. With
// create it makes the folders that are missing. top is opened once, through
// whatever links lead to it. From there down each folder is opened from the one
// above it and must be a real folder: a link is refused, wherever it leads. What
// do does happens in the folder that was opened, so one put in its place
// meanwhile is not touched. A mount is not seen here.
func InFolder(top, p string, create bool, do func(dir *os.Root, name string) error) error {
	return inFolder(top, p, create, nil, do)
}

func inFolder(top, p string, create bool, check func(*os.Root) error, do func(*os.Root, string) error) error {
	rel, err := filepath.Rel(top, p)
	if err != nil || rel == "." || !filepath.IsLocal(rel) {
		return &LinkedError{p, filepath.Base(p)}
	}
	dir, err := os.OpenRoot(top)
	if err != nil {
		return err
	}
	defer func() { _ = dir.Close() }()
	if check != nil {
		if err := check(dir); err != nil {
			return err
		}
	}
	parts := strings.Split(rel, string(filepath.Separator))
	for i, part := range parts[:len(parts)-1] {
		next, err := openFolder(dir, part, create)
		if errors.Is(err, errNoFolder) {
			name := filepath.Join(parts[:i+1]...)
			return &LinkedError{filepath.Join(top, name), filepath.ToSlash(name)}
		}
		if err != nil {
			return err
		}
		_ = dir.Close()
		dir = next
		if check != nil {
			if err := check(dir); err != nil {
				return err
			}
		}
	}
	return do(dir, parts[len(parts)-1])
}

var errNoFolder = errors.New("state: not a folder")

// openFolder opens a real folder in dir. os.Root would follow a link that stays
// inside it, so what was opened is compared with what was seen.
func openFolder(dir *os.Root, name string, create bool) (*os.Root, error) {
	info, err := dir.Lstat(name)
	if create && errors.Is(err, fs.ErrNotExist) {
		if err = dir.Mkdir(name, 0o700); err == nil || errors.Is(err, fs.ErrExist) {
			info, err = dir.Lstat(name)
		}
	}
	if err != nil {
		return nil, err
	}
	if Redirects(info) || !info.IsDir() {
		return nil, errNoFolder
	}
	next, err := dir.OpenRoot(name)
	if err != nil {
		// It was a folder a moment ago.
		if now, lstatErr := dir.Lstat(name); lstatErr == nil && (Redirects(now) || !now.IsDir()) {
			return nil, errNoFolder
		}
		return nil, err
	}
	if opened, err := next.Stat("."); err != nil || !os.SameFile(info, opened) {
		_ = next.Close()
		return nil, errNoFolder
	}
	return next, nil
}

// OpenRegular opens the regular file name in dir, never through a link.
func OpenRegular(dir *os.Root, name string, flag int) (*os.File, error) {
	info, err := dir.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || Redirects(info) {
		return nil, ErrNotSmallFile
	}
	// A pipe put in its place is not waited for.
	f, err := dir.OpenFile(name, flag|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	if opened, err := f.Stat(); err != nil || !os.SameFile(info, opened) {
		_ = f.Close()
		return nil, ErrNotSmallFile
	}
	return f, nil
}

// RemoveDir removes only an empty, plain directory directly in parent.
func RemoveDir(parent *os.Root, name string) error {
	return removeKind(parent, name, fs.ModeDir)
}

// RemoveFile removes only a regular file directly in parent.
func RemoveFile(parent *os.Root, name string) error {
	return removeKind(parent, name, 0)
}

// RemoveLink unlinks a symbolic link itself, never its target.
func RemoveLink(parent *os.Root, name string) error {
	return removeKind(parent, name, fs.ModeSymlink)
}

func removeKind(parent *os.Root, name string, kind fs.FileMode) error {
	if name != filepath.Base(name) || !filepath.IsLocal(name) || name == "." {
		return ErrUnsafePath
	}
	info, err := parent.Lstat(name)
	if err != nil {
		return err
	}
	if info.Mode().Type() != kind || kind != fs.ModeSymlink && Redirects(info) {
		return ErrUnsafePath
	}
	dir, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := unlinkKind(dir, name, info); err != nil {
		return &os.PathError{Op: "unlink", Path: filepath.Join(parent.Name(), name), Err: err}
	}
	return nil
}

// FolderID identifies the opened directory across a rename and a restart.
func FolderID(dir *os.Root) ([2]uint64, error) {
	f, err := dir.Open(".")
	if err != nil {
		return [2]uint64{}, err
	}
	defer f.Close()
	return folderID(f)
}
