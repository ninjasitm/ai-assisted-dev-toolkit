package engine

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

// Windows cannot lock a directory, so each lock is one byte of a file in it.
// The system drops a lock with its handle, also when the process dies.
var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

const (
	lockFailImmediately = 1
	lockExclusive       = 2
	errLockViolation    = syscall.Errno(33)
	waiterFile          = "waiter.lock"
)

func lockByte(f *os.File, flags uintptr) error {
	var at syscall.Overlapped
	if ok, _, err := lockFileEx.Call(f.Fd(), flags, 0, 1, 0, uintptr(unsafe.Pointer(&at))); ok == 0 {
		return err
	}
	return nil
}

// lockFile opens name in dir, creating it, and locks it.
func lockFile(dir, name string, flags uintptr) (release func(), err error) {
	f, err := lockable(dir, name)
	if err != nil {
		return nil, err
	}
	if err := lockByte(f, flags); err != nil {
		_ = f.Close()
		return nil, err
	}
	return func() { _ = f.Close() }, nil
}

// holdCleanup lets one cleanup of a repository apply at a time.
func holdCleanup(dir string) (release func(), err error) {
	return lockFile(dir, "cleanup.lock", lockExclusive)
}

// tryPrivate takes the private data lock unless someone has it.
func tryPrivate(stateDir string) (release func(), held bool, err error) {
	release, err = lockFile(stateDir, "private.lock", lockExclusive|lockFailImmediately)
	if errors.Is(err, errLockViolation) {
		return nil, true, nil
	}
	return release, false, err
}

// holdWaiter marks a live waiter with a shared lock.
func holdWaiter(dir string) (release func(), err error) { return lockFile(dir, waiterFile, 0) }

// waiterState asks without creating anything: no file, no waiter ever.
func waiterState(dir string) int {
	f, err := os.OpenFile(filepath.Join(dir, waiterFile), os.O_RDWR, 0)
	if errors.Is(err, fs.ErrNotExist) {
		if info, err := os.Lstat(dir); err == nil && info.IsDir() {
			return lockFree
		}
		return lockUnknown
	}
	if err != nil {
		return lockUnknown
	}
	defer f.Close()
	switch err := lockByte(f, lockExclusive|lockFailImmediately); {
	case err == nil:
		return lockFree
	case errors.Is(err, errLockViolation):
		return lockHeld
	}
	return lockUnknown
}
