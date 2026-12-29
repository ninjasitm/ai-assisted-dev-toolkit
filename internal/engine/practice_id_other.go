//go:build !linux && !darwin

package engine

import "io/fs"

// Without a folder's identity there is no practice here.
func fileID(fs.FileInfo) (string, error) { return "", errPractice }
