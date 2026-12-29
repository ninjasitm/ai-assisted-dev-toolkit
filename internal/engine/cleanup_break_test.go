package engine

// Each attack must leave every byte that was not the previewed job's.

import (
	"context"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
)

// bytesUnder counts the contents of every file below the rig, wherever it is.
func (r *frig) bytesUnder() map[string]bool {
	r.t.Helper()
	out := map[string]bool{}
	filepath.WalkDir(filepath.Dir(r.main), func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			data, _ := os.ReadFile(p)
			out[string(data)] = true
		}
		return nil
	})
	return out
}

var cleanupSteps = []string{"marked", "journal", "renamed", "removing", "unlinked", "entry", "emptied", "jobs", "archive", "delivery", "index", "analytics", "retired", "record"}

// elsewhere is the contents no preview of the job would show: everything that
// is not in the job's own folders.
func (r *frig) elsewhere() map[string]bool {
	out := map[string]bool{}
	filepath.WalkDir(filepath.Dir(r.main), func(p string, d fs.DirEntry, err error) error {
		for _, own := range []string{"factory/jobs/merged", "factory/archive/merged"} {
			if d != nil && d.IsDir() && p == filepath.Join(r.main, own) {
				return filepath.SkipDir
			}
		}
		if err == nil && d.Type().IsRegular() {
			data, _ := os.ReadFile(p)
			out[string(data)] = true
		}
		return nil
	})
	return out
}

// attacked confirms a cleanup of one job, runs attack at step, then runs the
// cleanup again with a fresh preview. What the attack put in must survive the
// first run, and the second unless the fresh preview showed it.
func attacked(t *testing.T, o CleanupOptions, step string, kill bool, attack func(r *frig, at string) []string) {
	t.Helper()
	r := newFactory(t)
	r.jobNamed("merged", "merged")
	dir := filepath.Join(r.main, "factory/jobs/merged")
	write(t, filepath.Join(dir, "sub/one.txt"), "job one\n")
	write(t, filepath.Join(dir, "two.txt"), "job two\n")
	outside := filepath.Join(filepath.Dir(r.main), "outside")
	// The same names and contents as the job's: a follower would not notice.
	write(t, filepath.Join(outside, "sub/one.txt"), "job one\n")
	write(t, filepath.Join(outside, "two.txt"), "job two\n")
	write(t, filepath.Join(outside, "mine.txt"), "outside\n")
	digest := r.preview(o).Digest
	done := false
	var in []string
	cleanupStep = func(s string) error {
		if s != step || done {
			return nil
		}
		done = true
		if attack != nil {
			in = attack(r, dir)
		}
		if kill {
			return errors.New("killed")
		}
		return nil
	}
	defer func() { cleanupStep = func(string) error { return nil } }()
	if _, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, o, digest); err != nil {
		t.Fatal(err)
	}
	cleanupStep = func(string) error { return nil }
	lost := func(when string, have map[string]bool) {
		for _, c := range in {
			if !have[c] {
				t.Errorf("%s %s kill=%v %s: lost %q", o.Action, step, kill, when, c)
			}
		}
	}
	lost("first run", r.bytesUnder())
	unshown := r.elsewhere()
	r.clean(o)
	in = slices.DeleteFunc(in, func(c string) bool { return !unshown[c] })
	lost("second run", r.bytesUnder())
	for _, name := range []string{"sub/one.txt", "two.txt", "mine.txt"} {
		if _, err := os.Lstat(filepath.Join(outside, name)); err != nil {
			t.Errorf("%s %s kill=%v: outside lost %s", o.Action, step, kill, name)
		}
	}
}

// trashed is where the job's folder is at this moment.
func trashed(r *frig, dir string) string {
	if m, _ := filepath.Glob(filepath.Join(r.main, "factory/.pruned-*-jobs")); len(m) == 1 {
		return m[0]
	}
	if exists(dir) {
		return dir
	}
	return filepath.Join(r.main, "factory/archive/merged")
}

func TestCleanupUnderAttack(t *testing.T) {
	aside := func(r *frig, p string) {
		if exists(p) {
			if err := os.Rename(p, filepath.Join(filepath.Dir(r.main), "aside-"+filepath.Base(p))); err != nil {
				r.t.Fatal(err)
			}
		}
	}
	// Each attack returns the contents it put in, which must still exist.
	attacks := map[string]func(r *frig, dir string) []string{
		"none": func(*frig, string) []string { return nil },
		"swap folder": func(r *frig, dir string) []string {
			p := trashed(r, dir)
			aside(r, p)
			write(r.t, filepath.Join(p, "new.txt"), "swapped in\n")
			return []string{"swapped in\n"}
		},
		"swap for link": func(r *frig, dir string) []string {
			p := trashed(r, dir)
			aside(r, p)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				r.t.Fatal(err)
			}
			if err := os.Symlink(filepath.Join(filepath.Dir(r.main), "outside"), p); err != nil {
				r.t.Fatal(err)
			}
			return nil
		},
		"subfolder for link": func(r *frig, dir string) []string {
			p := filepath.Join(trashed(r, dir), "sub")
			if !exists(p) {
				return nil
			}
			aside(r, p)
			if err := os.Symlink(filepath.Join(filepath.Dir(r.main), "outside/sub"), p); err != nil {
				r.t.Fatal(err)
			}
			return nil
		},
		"new and changed files": func(r *frig, dir string) []string {
			p := trashed(r, dir)
			if !exists(p) {
				p = dir
			}
			write(r.t, filepath.Join(p, "late.txt"), "late file\n")
			write(r.t, filepath.Join(p, "two.txt"), "edited late\n")
			return []string{"late file\n", "edited late\n"}
		},
		"checkout appears": func(r *frig, dir string) []string {
			p := trashed(r, dir)
			write(r.t, filepath.Join(p, "co/.git/HEAD"), "head\n")
			write(r.t, filepath.Join(p, "co/work.txt"), "unsaved\n")
			return []string{"head\n", "unsaved\n"}
		},
		"destinations taken": func(r *frig, dir string) []string {
			j, _ := r.store().GetJob("merged")
			var in []string
			for i, p := range []string{"factory/archive/merged", "factory/.pruned-" + j.Incarnation + "-jobs"} {
				p = filepath.Join(r.main, p)
				if exists(p) {
					continue
				}
				c := []string{"taken archive\n", "taken trash\n"}[i]
				write(r.t, filepath.Join(p, "mine"), c)
				in = append(in, c)
			}
			return in
		},
	}
	for name, attack := range attacks {
		t.Run(name, func(t *testing.T) {
			for _, o := range []CleanupOptions{archiveAll, pruneAll} {
				steps := cleanupSteps
				if o.Action == cleanupArchive {
					steps = steps[:1] // the only one it has
				}
				for _, step := range steps {
					for _, kill := range []bool{false, true} {
						attacked(t, o, step, kill, attack)
					}
				}
			}
		})
	}
}

func TestCleanupLinksAndReadOnly(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("merged", "merged")
	dir := filepath.Join(r.main, "factory/jobs/merged")
	outside := filepath.Join(filepath.Dir(r.main), "outside")
	write(t, filepath.Join(outside, "mine.txt"), "outside\n")
	write(t, filepath.Join(outside, "shared.txt"), "shared\n")
	for _, err := range []error{
		os.Symlink(outside, filepath.Join(dir, "linked")),
		os.Link(filepath.Join(outside, "shared.txt"), filepath.Join(dir, "hard.txt")),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	write(t, filepath.Join(dir, "locked/kept.txt"), "kept\n")
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		if err := os.Chmod(filepath.Join(dir, "locked"), 0o500); err != nil {
			t.Fatal(err)
		}
		got := r.clean(pruneAll)
		if len(got.Failed) != 1 || got.Failed[0].Path == "" {
			t.Fatalf("%+v", got)
		}
		m, _ := filepath.Glob(filepath.Join(r.main, "factory/.pruned-*/locked"))
		if len(m) != 1 {
			t.Fatal(m)
		}
		kept(t, filepath.Join(m[0], "kept.txt"), "kept\n")
		if err := os.Chmod(m[0], 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if got := r.clean(pruneAll); len(got.Failed) != 0 || !slices.Equal(got.Done, []string{"merged"}) {
		t.Fatalf("%+v", got)
	}
	kept(t, filepath.Join(outside, "mine.txt"), "outside\n")
	kept(t, filepath.Join(outside, "shared.txt"), "shared\n")
}

// A linked parent is never worked through.
func TestCleanupLinkedParents(t *testing.T) {
	for _, linked := range []string{"factory", "factory/jobs", "factory/archive"} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			r := newFactory(t)
			r.jobNamed("merged", "merged")
			if linked == "factory/archive" {
				r.clean(archiveAll)
			}
			away := filepath.Join(filepath.Dir(r.main), "away")
			p := filepath.Join(r.main, linked)
			if err := os.Rename(p, away); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(away, p); err != nil {
				t.Fatal(err)
			}
			before := r.bytesUnder()
			count := func() (n int) {
				filepath.WalkDir(away, func(string, fs.DirEntry, error) error { n++; return nil })
				return n
			}
			entries := count()
			got := r.clean(o)
			if len(got.Done) != 0 || count() != entries || len(r.bytesUnder()) != len(before) {
				t.Errorf("%s %s: %+v", linked, o.Action, got)
			}
		}
	}
}

// A job that changes between preview and confirm is not touched.
func TestCleanupChangedAfterPreview(t *testing.T) {
	for name, change := range map[string]string{"new file": "new.txt", "edit": "job.json.bak"} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			r := newFactory(t)
			r.jobNamed("merged", "merged")
			digest := r.preview(o).Digest
			write(t, filepath.Join(r.main, "factory/jobs/merged", change), name)
			before := r.tree()
			_, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, o, digest)
			if !errors.Is(err, ErrCleanupChanged) || !maps.Equal(r.tree(), before) {
				t.Fatal(name, o.Action, err)
			}
		}
	}
}

// An id differing only in case is another job.
func TestCleanupCaseOnlyNames(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("merged", "merged")
	jobs := filepath.Join(r.main, "factory/jobs")
	upper := filepath.Join(jobs, "MERGED")
	if err := os.Mkdir(upper, 0700); errors.Is(err, fs.ErrExist) {
		// This volume cannot hold both names. Present only the counterpart's
		// spelling; a lowercase lookup must still not prune it.
		original := filepath.Join(jobs, "merged")
		temp := filepath.Join(jobs, "renaming")
		if err := os.Rename(original, temp); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(temp, upper); err != nil {
			t.Fatal(err)
		}
	} else if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(upper, "mine.txt"), "other case\n")
	r.clean(pruneAll)
	if !r.bytesUnder()["other case\n"] {
		t.Fatal("lost")
	}
}

// A fresh preview does not turn a swapped folder into the job's, even part way
// through a prune.
func TestCleanupStoppedThenSwapped(t *testing.T) {
	for _, step := range []string{"marked", "journal"} {
		r := newFactory(t)
		r.jobNamed("merged", "merged")
		dir := filepath.Join(r.main, "factory/jobs/merged")
		cleanupStep = func(s string) error {
			if s == step {
				return errors.New("killed")
			}
			return nil
		}
		r.clean(pruneAll)
		cleanupStep = func(string) error { return nil }
		if err := os.Rename(dir, filepath.Join(filepath.Dir(r.main), "away")); err != nil {
			t.Fatal(err)
		}
		write(t, filepath.Join(dir, "mine.txt"), "mine\n")
		r.clean(pruneAll)
		kept(t, filepath.Join(dir, "mine.txt"), "mine\n")
	}
}
