package state

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
	"testing"
	"time"
)

// Windows readers outside this process may hold a batch without delete sharing.
func TestAnalyticsDeferredBatchWindows(t *testing.T) {
	s := newStoreAt(t, t.TempDir())
	c := startedOn(t, s)
	now := time.Now().UTC()
	day := now.AddDate(0, 0, -3).Format(dayLayout)
	batch := DataFile{day, kindBatch, BatchID([]string{hexID(1), hexID(2)})}
	if ok, err := c.AddBatch(ctx, time.Second, one, day, batch.ID, things(1, 2)); !ok || err != nil {
		t.Fatal(ok, err)
	}
	path := s.at(c.Folder, one, batch.name())
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if handle != syscall.InvalidHandle {
			_ = syscall.CloseHandle(handle)
		}
	}()
	if err := c.Maintain(ctx, time.Second, now, readThing); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
	if ids, broken := batched(c, one); len(ids) != 2 || broken != 0 {
		t.Fatalf("duplicate or broken: %v %d", ids, broken)
	}
	if err := syscall.CloseHandle(handle); err != nil {
		t.Fatal(err)
	}
	handle = syscall.InvalidHandle
	if err := c.Maintain(ctx, time.Second, now, readThing); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("same-day maintenance ran again: %v", err)
	}
	if err := c.Maintain(ctx, time.Second, now.AddDate(0, 0, 1), readThing); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("batch not cleaned: %v", err)
	}
	if ids, broken := batched(c, one); len(ids) != 2 || broken != 0 {
		t.Fatalf("changed counts: %v %d", ids, broken)
	}
}
