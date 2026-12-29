//go:build darwin || dragonfly || freebsd || netbsd || openbsd

package state

import (
	"fmt"
	"os"
	"syscall"
)

// mountOf names the volume a folder is on.
func mountOf(f *os.File) (string, error) {
	var s syscall.Stat_t
	err := syscall.Fstat(int(f.Fd()), &s)
	return fmt.Sprint(s.Dev), err
}
