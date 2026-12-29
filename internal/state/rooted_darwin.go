package state

import (
	"os"
	"runtime"
	_ "unsafe"
)

// syscall explicitly exposes this libc wrapper for linking on Darwin.
//
//go:linkname unlinkat syscall.unlinkat
func unlinkat(fd int, name string, flags int) error

func unlinkKind(parent *os.File, name string, info os.FileInfo) error {
	flags := 0
	if info.IsDir() {
		flags = 0x80 // AT_REMOVEDIR
	}
	err := unlinkat(int(parent.Fd()), name, flags)
	runtime.KeepAlive(parent)
	return err
}
