//go:build !windows

package state

import "os"

// Redirects reports a link.
func Redirects(info os.FileInfo) bool { return info.Mode()&os.ModeSymlink != 0 }
