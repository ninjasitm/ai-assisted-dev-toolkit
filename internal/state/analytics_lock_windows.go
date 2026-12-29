package state

import (
	"os"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

// tryLock takes the lock, alone or shared, unless someone has it in a way that
// rules that out. Closing f, or the end of the process however it ends, gives it
// back.
func tryLock(f *os.File, alone bool) (bool, error) {
	const failImmediately, exclusive, violation = 1, 2, syscall.Errno(33)
	how := uintptr(failImmediately)
	if alone {
		how |= exclusive
	}
	var at syscall.Overlapped
	ok, _, err := lockFileEx.Call(f.Fd(), how, 0, 1, 0, uintptr(unsafe.Pointer(&at)))
	if ok != 0 {
		return true, nil
	}
	if err == violation {
		return false, nil
	}
	return false, err
}
