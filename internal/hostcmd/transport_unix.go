//go:build linux || darwin

package hostcmd

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const supported = true

// checkChain walks every component of a clean absolute path. No component may
// be a symlink. Ancestors must be directories owned by root or the effective
// user and not group/world writable, except root-owned sticky directories.
// The returned info is for the final component.
func checkChain(path string) (os.FileInfo, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return nil, ErrRefused
	}
	sep := string(filepath.Separator)
	cur := sep
	parts := []string{""}
	if path != sep {
		parts = append(parts, strings.Split(strings.TrimPrefix(path, sep), sep)...)
	}
	var last os.FileInfo
	for i, part := range parts {
		if part != "" {
			cur = filepath.Join(cur, part)
		}
		st, err := os.Lstat(cur)
		if err != nil {
			return nil, ErrRefused
		}
		sys, ok := st.Sys().(*syscall.Stat_t)
		if !ok || st.Mode()&os.ModeSymlink != 0 {
			return nil, ErrRefused
		}
		if i < len(parts)-1 {
			if !st.IsDir() || (sys.Uid != 0 && int(sys.Uid) != os.Geteuid()) {
				return nil, ErrRefused
			}
			if st.Mode().Perm()&0o022 != 0 && !(sys.Uid == 0 && st.Mode()&os.ModeSticky != 0) {
				return nil, ErrRefused
			}
		}
		last = st
	}
	return last, nil
}

func owner(st os.FileInfo) int {
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return -1
	}
	return int(sys.Uid)
}

// checkPrivateDir requires the nitm configuration directory to be owned by
// the effective user and inaccessible to anyone else.
func checkPrivateDir(dir string) error {
	st, err := checkChain(dir)
	if err != nil || !st.IsDir() || owner(st) != os.Geteuid() || st.Mode().Perm()&0o077 != 0 {
		return ErrRefused
	}
	return nil
}

// readProtected reads a regular file through a verified path. A private file
// must be owned by the effective user with no group/other access; otherwise
// root or the effective user may own it and it must not be group/world
// writable. The opened file must be the checked file.
func readProtected(path string, limit int64, private bool) ([]byte, error) {
	st, err := checkChain(path)
	if err != nil || !st.Mode().IsRegular() {
		return nil, ErrRefused
	}
	uid := owner(st)
	if private {
		if uid != os.Geteuid() || st.Mode().Perm()&0o077 != 0 {
			return nil, ErrRefused
		}
	} else if (uid != 0 && uid != os.Geteuid()) || st.Mode().Perm()&0o022 != 0 {
		return nil, ErrRefused
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, ErrRefused
	}
	defer f.Close()
	fst, err := f.Stat()
	if err != nil || !os.SameFile(st, fst) || !fst.Mode().IsRegular() || fst.Size() > limit {
		return nil, ErrRefused
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, ErrRefused
	}
	return data, nil
}

// privateCopy writes body to a fresh 0700 directory inside dir as a 0500 file.
func privateCopy(dir string, body []byte) (string, string, error) {
	private, err := os.MkdirTemp(dir, ".hostcmd-")
	if err != nil {
		return "", "", err
	}
	fail := func(err error) (string, string, error) {
		os.RemoveAll(private)
		return "", "", err
	}
	if err := os.Chmod(private, 0o700); err != nil {
		return fail(err)
	}
	path := filepath.Join(private, "command")
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o700)
	if err != nil {
		return fail(err)
	}
	_, werr := f.Write(body)
	serr := f.Sync()
	cerr := f.Close()
	if err := errors.Join(werr, serr, cerr); err != nil {
		return fail(err)
	}
	if err := os.Chmod(path, 0o500); err != nil {
		return fail(err)
	}
	return private, path, nil
}

// limitedBuffer fails the copy once more than max bytes arrive.
type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.buf.Len()+len(p) > b.max {
		return 0, ErrProtocol
	}
	return b.buf.Write(p)
}

// runCommand executes the verified copy directly: no shell, no arguments, the
// given minimal environment, its private directory as working directory,
// stderr discarded, and its whole process group killed on cancellation.
func runCommand(ctx context.Context, path, dir string, env []string, stdin []byte) ([]byte, error) {
	cmd := exec.CommandContext(ctx, path)
	cmd.Args = []string{path}
	cmd.Env = env
	cmd.Dir = dir
	cmd.Stdin = bytes.NewReader(stdin)
	out := &limitedBuffer{max: maxResponse}
	cmd.Stdout = out
	cmd.Stderr = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 2 * time.Second
	if err := cmd.Run(); err != nil {
		return nil, ErrUnavailable
	}
	return out.buf.Bytes(), nil
}
