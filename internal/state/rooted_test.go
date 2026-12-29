package state

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A folder of the store that becomes a link after it was looked at is not written
// to or deleted from, whether the link leaves the store or not.
func TestNoWriteFollowsASwappedFolder(t *testing.T) {
	for _, inStore := range []bool{false, true} {
		for _, swapped := range []string{dirJobs, dirJobs + "/x", dirTmp} {
			s, err := Open(filepath.Join(t.TempDir(), "store"), Options{})
			if err != nil {
				t.Fatal(err)
			}
			dir, err := s.dir(dirJobs, "x")
			if err != nil {
				t.Fatal(err)
			}
			outside := filepath.Join(t.TempDir(), "outside")
			if inStore {
				outside = filepath.Join(s.root, "outside")
			}
			mine := filepath.Join(outside, "x", "w-mine.tmp")
			for _, p := range []string{mine, filepath.Join(outside, "w-mine.tmp")} {
				if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(p, []byte("mine"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			p := filepath.Join(s.root, filepath.FromSlash(swapped))
			if err := os.Rename(p, p+".aside"); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, p); err != nil {
				t.Skip(err)
			}
			if _, err := s.commit(dir, 1, false, map[string]string{}); !errors.Is(err, ErrUnsafePath) {
				t.Errorf("%s: %v", swapped, err)
			}
			if swapped == dirTmp {
				if err := s.removeTemp("w-mine.tmp"); !errors.Is(err, ErrUnsafePath) {
					t.Errorf("remove: %v", err)
				}
			}
			for dir, want := range map[string]int{outside: 2, filepath.Dir(mine): 1} {
				if list, err := os.ReadDir(dir); err != nil || len(list) != want {
					t.Errorf("%s: %s holds %v %v", swapped, dir, list, err)
				}
			}
		}
	}
}
