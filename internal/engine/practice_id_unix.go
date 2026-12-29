//go:build linux || darwin

package engine

import (
	"fmt"
	"io/fs"
	"syscall"
)

// fileID names the folder itself, whatever its path. A bind mount of it has the
// same one. A link or a file has none.
func fileID(info fs.FileInfo) (string, error) {
	s, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() {
		return "", errPractice
	}
	return fmt.Sprintf("%d:%d", s.Dev, s.Ino), nil
}
