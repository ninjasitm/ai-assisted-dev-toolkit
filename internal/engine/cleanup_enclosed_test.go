package engine

// Cleanup works only inside the main checkout itself.

import (
	"context"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// becomes turns the folder at rel into another checkout, or a repository of its
// own, holding the same files plus uncommitted ones.
var becomes = map[string]func(r *frig, rel string){
	"linked worktree": func(r *frig, rel string) { r.worktreeAt(rel) },
	"worktree without its .git": func(r *frig, rel string) {
		r.worktreeAt(rel)
		if err := os.Remove(filepath.Join(r.main, rel, ".git")); err != nil {
			r.t.Fatal(err)
		}
	},
	"nested repository": func(r *frig, rel string) { git(r.t, filepath.Join(r.main, rel), "init", "-q") },
	"submodule": func(r *frig, rel string) {
		write(r.t, filepath.Join(r.main, rel, ".git"), "gitdir: "+filepath.Join(r.main, ".git", "modules", "x")+"\n")
	},
}

func (r *frig) worktreeAt(rel string) {
	r.t.Helper()
	dir, aside := filepath.Join(r.main, rel), filepath.Join(filepath.Dir(r.main), "aside")
	if err := os.Rename(dir, aside); err != nil {
		r.t.Fatal(err)
	}
	git(r.t, r.main, "worktree", "add", "-q", "--detach", dir)
	// The checkout of main brings its own files; put the job's back over it.
	err := filepath.WalkDir(aside, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := os.ReadFile(p)
		if err == nil {
			to, _ := filepath.Rel(aside, p)
			write(r.t, filepath.Join(dir, to), string(data))
		}
		return err
	})
	if err != nil {
		r.t.Fatal(err)
	}
	git(r.t, dir, "add", "-A", "-f")
}

func TestCleanupRefusesAnEnclosingCheckout(t *testing.T) {
	for kind, become := range becomes {
		for _, c := range []struct {
			at       string
			o        CleanupOptions
			archived bool
		}{
			{"factory", archiveAll, false}, {"factory", pruneAll, false},
			{"factory/jobs", archiveAll, false}, {"factory/jobs", pruneAll, false},
			{"factory/archive", archiveAll, false}, {"factory/archive", pruneAll, true},
		} {
			t.Run(kind+" "+c.at+" "+c.o.Action, func(t *testing.T) {
				r := newFactory(t)
				r.jobNamed("merged", "merged")
				if c.archived {
					r.clean(archiveAll)
				} else if c.at == "factory/archive" {
					write(t, filepath.Join(r.main, c.at, "mine.txt"), "mine\n")
				}
				become(r, c.at)
				p := r.preview(c.o)
				if planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Reason != skipCheckout || p.Skipped[0].Path == "" {
					t.Fatalf("%+v", p)
				}
				before := r.tree()
				r.clean(c.o)
				if !maps.Equal(r.tree(), before) {
					t.Error("something changed")
				}
			})
		}
	}
}

// The checkout appears between the check at preview and the move or delete.
func TestCleanupChecksAgainBeforeActing(t *testing.T) {
	for _, c := range []struct {
		step string
		o    CleanupOptions
		at   string
	}{
		{"marked", archiveAll, "factory/jobs"}, {"marked", pruneAll, "factory/jobs"},
		{"marked", archiveAll, "factory/archive"}, {"journal", pruneAll, "factory"},
		{"renamed", pruneAll, "factory"}, {"entry", pruneAll, "factory"},
	} {
		r := newFactory(t)
		r.jobNamed("merged", "merged")
		for _, name := range []string{"a.txt", "b.txt"} {
			write(t, filepath.Join(r.main, "factory/jobs/merged", name), name)
		}
		if err := os.MkdirAll(filepath.Join(r.main, "factory/archive"), 0o755); err != nil {
			t.Fatal(err)
		}
		left := 0
		cleanupStep = func(s string) error {
			if s == c.step && left == 0 {
				git(t, filepath.Join(r.main, c.at), "init", "-q")
				left = len(r.filesUnder("factory"))
			}
			return nil
		}
		got := r.clean(c.o)
		cleanupStep = func(string) error { return nil }
		if len(got.Failed) != 1 || got.Failed[0].Reason != skipCheckout || len(r.filesUnder("factory")) != left || left == 0 {
			t.Errorf("%s %s %s: %+v, %d files of %d", c.step, c.o.Action, c.at, got, len(r.filesUnder("factory")), left)
		}
	}
}

// filesUnder lists the files below rel, leaving Git's own out.
func (r *frig) filesUnder(rel string) (out []string) {
	filepath.WalkDir(filepath.Join(r.main, rel), func(p string, d os.DirEntry, err error) error {
		if d != nil && d.Name() == ".git" {
			return filepath.SkipDir
		}
		if err == nil && !d.IsDir() {
			out = append(out, p)
		}
		return nil
	})
	return out
}

// A bind mount shares its device with the checkout. Run in a private mount
// namespace, where the system allows one.
func TestCleanupRefusesAMount(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("bind mounts are Linux's")
	}
	if os.Getenv("NITM_TEST_MOUNT") == "" {
		if exec.Command("unshare", "-rm", "true").Run() != nil {
			t.Skip("no unprivileged mount namespace here")
		}
		cmd := exec.Command("unshare", "-rm", os.Args[0], "-test.run=^TestCleanupRefusesAMount$", "-test.v")
		cmd.Env = append(os.Environ(), "NITM_TEST_MOUNT=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		return
	}
	for _, at := range []string{"factory", "factory/jobs", "factory/jobs/merged/sub", "factory/jobs/merged/a\u00a0b",
		"factory/jobs/merged/a\tb c\\d", "analytics", "private",
		"spaced repository"} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			if (at == "private" || at == "analytics") && o.Action == cleanupArchive {
				continue
			}
			r := newFactory(t)
			if at == "spaced repository" {
				// The mount's path is read right only as a whole.
				spaced := r.main + "\u00a0x"
				if err := os.Rename(r.main, spaced); err != nil {
					t.Fatal(err)
				}
				r.main = spaced
			}
			j := r.jobNamed("merged", "merged")
			r.private(j)
			target := filepath.Join(r.main, at)
			if at == "spaced repository" {
				target = filepath.Join(r.main, "factory/jobs/merged/sub")
			}
			if at == "private" {
				target = filepath.Join(r.storeDir+".delivery", j.Incarnation)
			}
			if at == "analytics" {
				target = filepath.Join(r.kept(), collecting(r.opened()).Folder, j.Incarnation)
			}
			if err := os.MkdirAll(target, 0o755); err != nil {
				t.Fatal(err)
			}
			source := filepath.Join(filepath.Dir(r.main), "elsewhere")
			if out, err := exec.Command("cp", "-a", target, source).CombinedOutput(); err != nil {
				t.Fatal(string(out))
			}
			write(t, filepath.Join(source, "mine.txt"), "mine\n")
			if out, err := exec.Command("mount", "--bind", source, target).CombinedOutput(); err != nil {
				t.Fatal(string(out))
			}
			before := len(r.tree())
			got, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, o, r.preview(o).Digest)
			if err != nil && !errors.Is(err, ErrCleanupChanged) && !strings.Contains(CleanupRefused(err), target) {
				t.Fatal(err)
			}
			if len(got.Done) != 0 || len(r.tree()) != before {
				t.Errorf("%s %s: %+v", at, o.Action, got)
			}
			kept(t, filepath.Join(source, "mine.txt"), "mine\n")
			if at == "analytics" {
				// The purge itself, without the engine's mount check.
				_ = r.store().PurgeAnalytics(j.Incarnation)
				kept(t, filepath.Join(source, "mine.txt"), "mine\n")
			}
			if out, err := exec.Command("umount", target).CombinedOutput(); err != nil {
				t.Fatal(string(out))
			}
		}
	}
}

// Cleanup has no gate's deadline: a slow Git does not make a job unreadable.
func TestCleanupWaitsForASlowGit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the slow Git is a shell script")
	}
	r := newFactory(t)
	r.jobNamed("merged", "merged")
	real, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	script := "#!/bin/sh\ncase \"$*\" in *'worktree list'*) sleep 1 ;; esac\nexec '" + real + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	if p := r.preview(pruneAll); planned(p) != "merged" {
		t.Fatalf("%+v", p)
	}
}
