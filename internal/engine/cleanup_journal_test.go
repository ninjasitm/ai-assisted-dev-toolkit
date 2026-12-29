package engine

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// twoFiles is a merged job whose folder is emptied z.txt first, then a.txt.
func twoFiles(t *testing.T) *frig {
	r := newFactory(t)
	dir := r.job1()
	write(t, filepath.Join(dir, "a.txt"), "a\n")
	write(t, filepath.Join(dir, "z.txt"), "z\n")
	return r
}

// stopAt runs a prune that stops at the nth arrival at step.
func (r *frig) stopAt(step string, nth int, before func()) (reached bool) {
	r.t.Helper()
	cleanupStep = func(s string) error {
		if s != step || reached {
			return nil
		}
		if nth--; nth > 0 {
			return nil
		}
		reached = true
		if before != nil {
			before()
		}
		return errors.New("stopped")
	}
	defer func() { cleanupStep = func(string) error { return nil } }()
	r.clean(pruneAll)
	return reached
}

// A removal that was begun is not one that happened.
func TestCleanupPendingRemovalIsNotDone(t *testing.T) {
	r := twoFiles(t)
	away := filepath.Join(filepath.Dir(r.main), "away")
	var entry string
	r.stopAt("removing", 1, func() {
		m, _ := filepath.Glob(filepath.Join(r.main, "factory/.pruned-*-jobs"))
		if len(m) != 1 {
			t.Fatal(m)
		}
		entry = "factory/" + filepath.Base(m[0]) + "/z.txt"
		if err := os.Rename(filepath.Join(m[0], "z.txt"), away); err != nil {
			t.Fatal(err)
		}
	})
	for range 2 {
		got := r.clean(pruneAll)
		if len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0].Reason != skipUnsure || got.Failed[0].Path != entry {
			t.Fatalf("%+v", got)
		}
	}
	o := pruneAll
	o.AcceptUnconfirmed = entry + "x"
	if got := r.clean(o); len(got.Done) != 0 || len(got.Failed) != 1 {
		t.Fatalf("another path accepted it: %+v", got)
	}
	o.AcceptUnconfirmed = entry
	got := r.clean(o)
	if len(got.Done) != 0 || len(got.Failed) != 0 || len(got.Unconfirmed) != 1 || got.Unconfirmed[0].Path != entry {
		t.Fatalf("%+v", got)
	}
	kept(t, away, "z\n")
	if p := r.preview(pruneAll); planned(p) != "" || len(p.Skipped) != 0 {
		t.Fatalf("%+v", p)
	}
}

// Stopped anywhere in the journal, a prune finishes: by itself, or once the user
// accepts the one removal it cannot know about.
func TestCleanupStoppedAtEveryJournalStep(t *testing.T) {
	for _, step := range []string{"marked", "journal", "renamed", "removing", "unlinked", "entry", "emptied"} {
		for nth := 1; nth <= 3; nth++ {
			t.Run(step+" "+strconv.Itoa(nth), func(t *testing.T) {
				r := twoFiles(t)
				if !r.stopAt(step, nth, nil) {
					if nth == 1 {
						t.Fatal("step never reached")
					}
					return
				}
				got := r.clean(pruneAll)
				if step != "unlinked" {
					if !slices.Equal(got.Done, []string{"merged"}) || len(got.Unconfirmed) != 0 {
						t.Fatalf("%+v", got)
					}
					return
				}
				if len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0].Reason != skipUnsure {
					t.Fatalf("%+v", got)
				}
				o := pruneAll
				o.AcceptUnconfirmed = got.Failed[0].Path
				// The acceptance itself survives another stop.
				cleanupStep = func(s string) error {
					if s == "emptied" {
						return errors.New("stopped")
					}
					return nil
				}
				r.clean(o)
				cleanupStep = func(string) error { return nil }
				got = r.clean(pruneAll)
				if len(got.Done) != 0 || len(got.Failed) != 0 || len(got.Unconfirmed) != 1 {
					t.Fatalf("%+v", got)
				}
			})
		}
	}
}

// A journal that could not be read back is refused before anything is touched.
func TestCleanupJournalTooLargeIsRefusedFirst(t *testing.T) {
	r := newFactory(t)
	dir := r.job1()
	// Each target is six times as long in the journal.
	target, links := strings.Repeat("<", 4000), 2850
	if runtime.GOOS == "darwin" {
		// Darwin's symlink target limit is shorter; keep the journal over 64 MiB.
		target, links = strings.Repeat("<", 1000), 11200
	}
	for i := range links {
		if err := os.Symlink(target, filepath.Join(dir, "l"+strconv.Itoa(i))); err != nil {
			t.Fatal(err)
		}
	}
	p := r.preview(pruneAll)
	if planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Reason != skipTooLarge {
		t.Fatalf("planned %q %+v", planned(p), p.Skipped)
	}
	r.stopAt("entry", 1, nil)
	if j, err := r.store().GetJob("merged"); err != nil || cleaned(j) {
		t.Fatal("marked", err)
	}
	if names, err := os.ReadDir(dir); err != nil || len(names) != links+1 {
		t.Fatal(len(names), err)
	}
	// Archive writes no journal and is as before.
	if p := r.preview(archiveAll); planned(p) != "merged" {
		t.Fatalf("%+v", p.Skipped)
	}
}

// A delivery write that lands after its files were removed is not lost track of.
func TestCleanupLateDeliveryWriteIsNotDone(t *testing.T) {
	for _, name := range []string{"delivery", "sessions"} {
		for _, step := range []string{"index", "analytics"} {
			r := newFactory(t)
			r.jobNamed("merged", "merged")
			j, err := r.store().GetJob("merged")
			if err != nil {
				t.Fatal(err)
			}
			r.private(j)
			late := filepath.Join(r.storeDir+".delivery", j.Incarnation, "d2", "1")
			if name == "sessions" {
				late = filepath.Join(indexPath(r.storeDir, j.Incarnation)+".sessions", "late")
			}
			stepHook(t, step, func() { write(t, late, "late") })
			if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 {
				t.Fatalf("%s %s: %+v", name, step, got)
			}
			if got := r.clean(pruneAll); !slices.Equal(got.Done, []string{"merged"}) {
				t.Fatalf("%s %s again: %+v", name, step, got)
			}
			if _, err := os.Lstat(late); err == nil {
				t.Error("left", late)
			}
		}
	}
}
