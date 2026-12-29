package state

import (
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

func unlinkKind(parent *os.File, name string, info os.FileInfo) error {
	if !info.IsDir() {
		return syscall.Unlinkat(int(parent.Fd()), name)
	}
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	const atRemoveDir = 0x200
	_, _, errno := syscall.Syscall(syscall.SYS_UNLINKAT, parent.Fd(), uintptr(unsafe.Pointer(p)), atRemoveDir)
	runtime.KeepAlive(parent)
	if errno != 0 {
		return errno
	}
	return nil
}
