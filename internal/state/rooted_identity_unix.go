//go:build linux || darwin

package state

import (
	"os"
	"syscall"
)

func folderID(f *os.File) ([2]uint64, error) {
	var info syscall.Stat_t
	err := syscall.Fstat(int(f.Fd()), &info)
	return [2]uint64{uint64(info.Dev), uint64(info.Ino)}, err
}
