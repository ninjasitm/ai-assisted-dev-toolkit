//go:build !(darwin || dragonfly || freebsd || linux || netbsd || openbsd)

package state

import "os"

// On Windows a mounted volume is a reparse point, which is no plain folder.
func mountOf(*os.File) (string, error) { return "", nil }
