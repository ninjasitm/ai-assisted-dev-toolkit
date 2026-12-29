//go:build !linux && !darwin

package engine

// mountPoints knows of none. On Windows a volume mounted in a folder is a reparse
// point, which each folder is checked for as it is opened.
func mountPoints() ([]string, error) { return nil, nil }
