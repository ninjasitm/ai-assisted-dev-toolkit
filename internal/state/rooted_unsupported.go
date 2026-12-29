//go:build !linux && !darwin && !windows

package state

import "os"

func unlinkKind(*os.File, string, os.FileInfo) error { return ErrUnsafePath }

func folderID(*os.File) ([2]uint64, error) { return [2]uint64{}, ErrUnsafePath }
