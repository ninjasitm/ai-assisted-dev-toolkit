//go:build !(darwin || dragonfly || freebsd || linux || netbsd || openbsd || windows)

package state

import (
	"errors"
	"os"
)

// No released target is built from this: without a lock two writers could undo
// an erase.
func tryLock(*os.File, bool) (bool, error) { return false, errors.ErrUnsupported }
