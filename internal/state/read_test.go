package state

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestOversizedRecordIsNotRead(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "state"), Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateJob(Job{ID: "001-big", State: "build"}); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(s.Root(), dirJobs, "001-big", seqName(1))
	f, err := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Still a valid record, only padded past anything the store writes.
	if _, err := f.Write(bytes.Repeat([]byte(" "), 65<<20)); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetJob("001-big"); err == nil {
		t.Fatal("an oversized record was read")
	}
}
