//go:build !linux && !windows

package engine

import "syscall"

func deviceOf(p string) (uint64, error) {
	var s syscall.Stat_t
	err := syscall.Lstat(p, &s)
	return uint64(s.Dev), err
}
