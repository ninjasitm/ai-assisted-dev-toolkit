//go:build linux || darwin

package engine

import (
	"errors"
	"os"
	"syscall"
)

// holdWaiter marks a live waiter with a shared lock the system drops when the
// process ends, however it ends.
func holdWaiter(dir string) (release func(), err error) { return lockDir(dir, syscall.LOCK_SH) }

func lockDir(dir string, how int) (release func(), err error) {
	f, err := openDir(dir)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), how); err != nil {
		_ = f.Close()
		return nil, err
	}
	return func() { _ = f.Close() }, nil
}

func waiterState(dir string) int {
	f, err := openDir(dir)
	if err != nil {
		return lockUnknown
	}
	defer f.Close()
	switch err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err {
	case nil:
		return lockFree
	case syscall.EWOULDBLOCK:
		return lockHeld
	}
	return lockUnknown
}

// openDir opens a directory to lock it; a pipe in its place is not waited for.
func openDir(dir string) (*os.File, error) {
	return os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NONBLOCK, 0)
}

// tryPrivate takes the private data lock unless someone has it.
func tryPrivate(stateDir string) (release func(), held bool, err error) {
	release, err = lockDir(recordsDir(stateDir), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EINTR) {
		return nil, true, nil
	}
	return release, false, err
}

// holdCleanup lets one cleanup of a repository apply at a time.
func holdCleanup(dir string) (release func(), err error) { return lockDir(dir, syscall.LOCK_EX) }
