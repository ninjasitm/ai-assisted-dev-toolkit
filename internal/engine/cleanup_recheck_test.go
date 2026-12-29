package engine

// Each of these once deleted a file, or reported done for files that survive.

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func (r *frig) job1() (dir string) {
	r.t.Helper()
	r.jobNamed("merged", "merged")
	return filepath.Join(r.main, "factory/jobs/merged")
}

func TestCleanupWorktreeWithANewlineAndNoDotGit(t *testing.T) {
	r := newFactory(t)
	name := "nested\nwt"
	if runtime.GOOS == "windows" {
		name = "nested wt" // Windows cannot name a directory with a newline.
	}
	wt := filepath.Join(r.job1(), name)
	git(t, r.main, "worktree", "add", "-q", "--detach", wt)
	if err := os.Remove(filepath.Join(wt, ".git")); err != nil {
		t.Fatal(err)
	}
	for _, o := range []CleanupOptions{archiveAll, pruneAll} {
		if p := r.preview(o); planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Reason != skipCheckout {
			t.Errorf("%s: %+v", o.Action, p)
		}
	}
	r.clean(pruneAll)
	kept(t, filepath.Join(wt, "docs/f/spec.md"), "spec v1\n")
}

// A name that is not UTF-8 reads the same as another in the journal.
func TestCleanupRefusesANameItCannotStore(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("other filesystems refuse such a name themselves")
	}
	for _, o := range []CleanupOptions{archiveAll, pruneAll} {
		r := newFactory(t)
		dir := r.job1()
		write(t, filepath.Join(dir, "a\xff"), "same\n")
		p := r.preview(o)
		if err := os.Rename(filepath.Join(dir, "a\xff"), filepath.Join(dir, "a\xfe")); err != nil {
			t.Fatal(err)
		}
		if _, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, o, p.Digest); err != nil && !errors.Is(err, ErrCleanupChanged) {
			t.Fatal(err)
		}
		kept(t, filepath.Join(dir, "a\xfe"), "same\n")
		if planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Path != `"factory/jobs/merged/a\xff"` {
			t.Errorf("%s: %+v", o.Action, p)
		}
		if j, err := r.store().GetJob("merged"); err != nil || cleaned(j) {
			t.Error("marked", err)
		}
	}
	r := newFactory(t)
	if err := os.Symlink("to\xff", filepath.Join(r.job1(), "link")); err != nil {
		t.Fatal(err)
	}
	if p := r.preview(pruneAll); planned(p) != "" {
		t.Errorf("link target: %+v", p)
	}
}

// stopAfterFirst runs a prune, does attack after the first file is removed and
// stops there.
func stopAfterFirst(r *frig, attack func(trash string)) {
	r.t.Helper()
	done := false
	cleanupStep = func(s string) error {
		if s != "entry" || done {
			return nil
		}
		done = true
		m, _ := filepath.Glob(filepath.Join(r.main, "factory/.pruned-*-jobs"))
		if len(m) != 1 {
			r.t.Fatal(m)
		}
		attack(m[0])
		return errors.New("stopped")
	}
	defer func() { cleanupStep = func(string) error { return nil } }()
	r.clean(pruneAll)
}

func TestCleanupMissingIsNotDone(t *testing.T) {
	for name, attack := range map[string]func(r *frig, trash string) (survivor string){
		"holding folder moved": func(r *frig, trash string) string {
			away := filepath.Join(filepath.Dir(r.main), "away")
			if err := os.Rename(trash, away); err != nil {
				r.t.Fatal(err)
			}
			return filepath.Join(away, "a.txt")
		},
		"file moved out": func(r *frig, trash string) string {
			away := filepath.Join(filepath.Dir(r.main), "away")
			if err := os.Rename(filepath.Join(trash, "a.txt"), away); err != nil {
				r.t.Fatal(err)
			}
			return away
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t)
			dir := r.job1()
			write(t, filepath.Join(dir, "a.txt"), "a\n")
			write(t, filepath.Join(dir, "z.txt"), "z\n")
			var survivor string
			stopAfterFirst(r, func(trash string) { survivor = attack(r, trash) })
			for range 2 {
				if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0].Path == "" {
					t.Fatalf("%+v", got)
				}
			}
			kept(t, survivor, "a\n")
		})
	}
	t.Run("job folder moved before the move", func(t *testing.T) {
		r := newFactory(t)
		dir := r.job1()
		stepHook(t, "marked", func() {
			if err := os.Rename(dir, filepath.Join(filepath.Dir(r.main), "away")); err != nil {
				t.Fatal(err)
			}
		})
		if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 {
			t.Fatalf("%+v", got)
		}
	})
}

// The private store is emptied file by file; anything unexpected stays.
func TestCleanupPrivateStoreKeepsWhatIsNotExpected(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("merged", "merged")
	j, err := r.store().GetJob("merged")
	if err != nil {
		t.Fatal(err)
	}
	r.private(j)
	outside := filepath.Join(filepath.Dir(r.main), "outside")
	write(t, filepath.Join(outside, "mine.txt"), "mine\n")
	link := filepath.Join(r.storeDir+".delivery", j.Incarnation, "d1", "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 {
		t.Fatalf("%+v", got)
	}
	if _, err := os.Lstat(link); err != nil {
		t.Error("removed what it did not expect")
	}
	kept(t, filepath.Join(outside, "mine.txt"), "mine\n")
}
