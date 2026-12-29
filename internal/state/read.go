package state

import (
	"errors"
	"io"
	"os"
	"syscall"
)

// ErrNotSmallFile reports a path that is not a regular file within its limit.
var ErrNotSmallFile = errors.New("state: not a small regular file")

// maxRecordBytes bounds one stored revision or event, far above what the store
// writes.
const maxRecordBytes = 64 << 20

// ReadRegular reads a regular file of at most max bytes. A pipe or device is
// refused without waiting for its other end.
func ReadRegular(path string, max int64) ([]byte, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() || info.Size() > max {
		return nil, ErrNotSmallFile
	}
	// The file may grow while it is read.
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err == nil && int64(len(data)) > max {
		err = ErrNotSmallFile
	}
	return data, err
}
