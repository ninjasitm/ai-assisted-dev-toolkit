//go:build !linux && !darwin && !windows

package engine

import "os"

// Without a way to tell, nothing counts as a terminal.
func isTerminal(*os.File) bool { return false }
