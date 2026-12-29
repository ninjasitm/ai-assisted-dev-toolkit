package engine

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

var (
	archiveDefaults = CleanupOptions{Action: cleanupArchive}
	archiveAll      = CleanupOptions{Action: cleanupArchive, All: true}
	pruneAll        = CleanupOptions{Action: cleanupPrune, All: true}
)

// jobNamed adds a job at stage to the repository.
func (r *frig) jobNamed(id, stage string) state.Job {
	r.t.Helper()
	r.run(map[string]any{"op": "create", "job": id, "record": record("spec")})
	s := r.store()
	j, err := s.GetJob(id)
	if err != nil {
		r.t.Fatal(err)
	}
	if stage != "spec" {
		j, err = s.UpdateJob(id, j.Revision, func(n *state.Job) error { n.State = stage; return nil })
		if err != nil {
			r.t.Fatal(err)
		}
		f := &factoryRun{stateDir: r.storeDir, store: s}
		if f.repo, err = findRepo(r.main); err != nil {
			r.t.Fatal(err)
		}
		f.req.Job = id
		write(r.t, f.mirrorPath(), `{"id":"`+id+`","incarnation":"`+j.Incarnation+`","stage":"`+stage+`","toolkit_version":"7.0.0"}`)
	}
	return j
}

func (r *frig) store() *state.Store {
	r.t.Helper()
	s, err := state.Open(r.storeDir, state.Options{})
	if err != nil {
		r.t.Fatal(err)
	}
	return s
}

func (r *frig) preview(o CleanupOptions) CleanupPlan {
	r.t.Helper()
	p, err := PlanFactoryCleanup(context.Background(), r.main, r.storeDir, o)
	if err != nil {
		r.t.Fatal(err)
	}
	return p
}

func (r *frig) clean(o CleanupOptions) CleanupResult {
	r.t.Helper()
	out, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, o, r.preview(o).Digest)
	if err != nil {
		r.t.Fatal(err)
	}
	return out
}

func planned(p CleanupPlan) string {
	var ids []string
	for _, j := range p.Jobs {
		ids = append(ids, j.ID)
	}
	return strings.Join(ids, ",")
}

// tree lists everything below the test's base directory with its content.
func (r *frig) tree() map[string]string {
	r.t.Helper()
	base := filepath.Dir(r.main)
	out := map[string]string{}
	err := filepath.WalkDir(base, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(base, p)
		rel = filepath.ToSlash(rel)
		switch {
		case d.Type()&fs.ModeSymlink != 0:
			out[rel], err = os.Readlink(p)
		case d.IsDir():
			out[rel] = "/"
		default:
			var data []byte
			data, err = os.ReadFile(p)
			// Windows retains the empty lock file even when a run refuses.
			if runtime.GOOS == "windows" && p == filepath.Join(r.storeDir, "cleanup.lock") && err == nil && len(data) == 0 {
				return nil
			}
			out[rel] = string(data)
		}
		return err
	})
	if err != nil {
		r.t.Fatal(err)
	}
	return out
}

// onlyRemoved fails unless every difference from before belongs to job id.
func (r *frig) onlyRemoved(before map[string]string, id, incarnation string) {
	r.t.Helper()
	after := r.tree()
	own := []string{"repo/factory/jobs/" + id, "repo/factory/archive/" + id, "state/jobs/" + id,
		"state.delivery/" + incarnation, "index/" + incarnation}
	for p := range before {
		if strings.HasPrefix(p, "state/analytics/") && strings.HasSuffix(p, "/"+incarnation) {
			own = append(own, p)
		}
	}
	// Stops a late event from bringing the job's analytics back.
	gone := "state/analytics/gone/" + strings.TrimPrefix(contract.Digest([]byte(incarnation)), "sha256:")
	for p, content := range before {
		now, ok := after[p]
		if ok && now == content {
			continue
		}
		if !slices.ContainsFunc(own, func(o string) bool {
			return p == o || strings.HasPrefix(p, o+"/") || strings.HasPrefix(p, o+".")
		}) {
			r.t.Errorf("changed outside the job: %s", p)
		}
	}
	for p := range after {
		// The retired id and the empty journal folder stay.
		if _, ok := before[p]; !ok && p != "index/"+incarnation+".unbound" && p != "index" &&
			p != "state/retired" && p != "state/retired/"+id && p != "state/pruning" && p != "state/cleanup.lock" &&
			p != "state/analytics" && p != "state/analytics/lock" && p != "state/analytics/gone" && p != gone {
			r.t.Errorf("left behind: %s", p)
		}
		if strings.Contains(p, incarnation) && p != "index/"+incarnation+".unbound" {
			r.t.Errorf("not removed: %s", p)
		}
	}
	for _, p := range own[:3] {
		if _, ok := after[p]; ok {
			r.t.Errorf("not removed: %s", p)
		}
	}
}

// private gives job id a delivery cell and a bound session, as real use does.
func (r *frig) private(j state.Job) {
	r.t.Helper()
	write(r.t, filepath.Join(r.storeDir+".delivery", j.Incarnation, "d1", "1"), "cell")
	write(r.t, indexPath(r.storeDir, j.Incarnation)+".sessions/s", "now")
	if err := collecting(r.counting().opened()).Refuse(time.Now(), j.Incarnation, "other", digestID("x")); err != nil {
		r.t.Fatal(err)
	}
}

func later(t *testing.T, d time.Duration) {
	t.Helper()
	cleanupNow = func() time.Time { return time.Now().Add(d) }
	t.Cleanup(func() { cleanupNow = time.Now })
}

func TestCleanupSelection(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("open", "build")
	r.jobNamed("merged", "merged")
	r.jobNamed("dropped", "abandoned")

	before := r.tree()
	for o, want := range map[CleanupOptions]string{
		archiveDefaults:                         "",
		{Action: cleanupPrune, Abandoned: true}: "",
		archiveAll:                              "dropped,merged",
		pruneAll:                                "merged",
		{Action: cleanupPrune, All: true, Abandoned: true}: "dropped,merged",
	} {
		if got := planned(r.preview(o)); got != want {
			t.Errorf("%+v: %q, want %q", o, got, want)
		}
	}
	if after := r.tree(); len(after) != len(before) {
		t.Error("a preview wrote something")
	}
	later(t, 8*24*time.Hour)
	if got := planned(r.preview(archiveDefaults)); got != "dropped,merged" {
		t.Errorf("after a week: %q", got)
	}
	if _, err := PlanFactoryCleanup(context.Background(), r.main, r.storeDir, CleanupOptions{Action: "delete"}); err == nil {
		t.Error("unknown action accepted")
	}
}

func TestCleanupArchiveKeepsRecord(t *testing.T) {
	r := newFactory(t)
	j := r.jobNamed("merged", "merged")
	closed := r.preview(archiveAll).Jobs[0].ClosedAt
	if got := r.clean(archiveAll); !slices.Equal(got.Done, []string{"merged"}) || len(got.Failed) != 0 {
		t.Fatalf("%+v", got)
	}
	if _, err := os.Stat(filepath.Join(r.main, "factory/archive/merged/job.json")); err != nil {
		t.Fatal(err)
	}
	now, err := r.store().GetJob("merged")
	if err != nil || !cleaned(now) || now.Incarnation != j.Incarnation {
		t.Fatal(err, now.Attributes)
	}
	if got := planned(r.preview(archiveAll)); got != "" {
		t.Errorf("archived again: %q", got)
	}
	// The mark moved UpdatedAt; the age still counts from closing.
	p := r.preview(pruneAll)
	if planned(p) != "merged" || !p.Jobs[0].Archived || p.Jobs[0].ClosedAt != closed {
		t.Fatalf("%+v, closed %s", p.Jobs, closed)
	}
}

func TestCleanupPruneRemovesOnlyThatJob(t *testing.T) {
	for _, archived := range []bool{false, true} {
		r := newFactory(t)
		r.private(r.jobNamed("open", "build"))
		r.private(r.jobNamed("merged-2", "abandoned"))
		j := r.jobNamed("merged", "merged")
		r.private(j)
		write(t, filepath.Join(r.main, "factory/jobs/merged/round-1/report.md"), "VERDICT: PASS\n")
		if archived {
			r.clean(archiveAll)
		}
		branches := git(t, r.main, "branch", "--list")
		before := r.tree()
		if got := r.clean(pruneAll); !slices.Equal(got.Done, []string{"merged"}) || len(got.Failed) != 0 {
			t.Fatalf("%+v", got)
		}
		r.onlyRemoved(before, "merged", j.Incarnation)
		if !released(r.storeDir, j.Incarnation) {
			t.Error("a bound session would be told its record is lost")
		}
		if git(t, r.main, "branch", "--list") != branches {
			t.Error("branches changed")
		}
		if _, err := r.store().GetJob("merged"); !errors.Is(err, state.ErrNotFound) {
			t.Error(err)
		}
	}
}

// mergedJob takes the job through a real local merge: committed work in its
// worktree, reviews, completion, approval, a merge commit on main and the
// usual removal of the worktree. The branch stays.
func (r *frig) mergedJob() {
	r.t.Helper()
	write(r.t, filepath.Join(r.wt, "feature.txt"), "work\n")
	git(r.t, r.wt, "add", "feature.txt")
	git(r.t, r.wt, "commit", "-qm", "feature")
	head := r.complete()
	r.approve("r0", "approval")
	git(r.t, r.main, "merge", "-q", "--no-ff", "-m", "merge the job", head)
	git(r.t, r.main, "worktree", "remove", "--force", r.wt)
	r.set(map[string]any{"stage": "merged"})
}

func TestCleanupAfterLocalMerge(t *testing.T) {
	for name, c := range map[string]struct {
		publish bool
		answer  string
		skip    string
	}{
		"not asked yet": {skip: skipWaiting},
		"not answered":  {publish: true, skip: skipWaiting},
		"accepted":      {publish: true, answer: answerAccept},
		// A change asked of merged work is only recorded: no agent is owed it.
		"changes recorded only": {publish: true, answer: answerChanges},
	} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			t.Run(name+" "+o.Action, func(t *testing.T) {
				r := newFactory(t)
				r.mergedJob()
				if c.publish {
					d := r.publish("acceptance")
					if c.answer != "" {
						r.answerFromBrowser("r1", d, c.answer, "a note")
					}
				}
				j := r.job()
				p := r.preview(o)
				before := r.tree()
				main := git(t, r.main, "rev-parse", "HEAD")
				branches := git(t, r.main, "branch", "--list")
				if c.skip != "" {
					want := CleanupSkip{ID: fjob, Feature: "Demo", Reason: c.skip}
					if planned(p) != "" || !slices.Equal(p.Skipped, []CleanupSkip{want}) {
						t.Fatalf("%+v", p)
					}
					later(t, 30*24*time.Hour)
					AutoArchive(context.Background(), r.main, r.storeDir)
					if got := r.clean(o); len(got.Done) != 0 || !maps.Equal(r.tree(), before) {
						t.Fatalf("touched: %+v", got)
					}
					return
				}
				if planned(p) != fjob || len(p.Skipped) != 0 || p.Jobs[0].Stage != "merged" {
					t.Fatalf("%+v", p)
				}
				if got := r.clean(o); !slices.Equal(got.Done, []string{fjob}) {
					t.Fatalf("%+v", got)
				}
				if o.Action == cleanupPrune {
					r.onlyRemoved(before, fjob, j.Incarnation)
				} else if _, err := os.Stat(filepath.Join(r.main, "factory/archive", fjob, "job.json")); err != nil {
					t.Fatal(err)
				} else if planned(r.preview(pruneAll)) != fjob {
					t.Errorf("an archived job cannot be deleted: %+v", r.preview(pruneAll))
				}
				if git(t, r.main, "rev-parse", "HEAD") != main || git(t, r.main, "branch", "--list") != branches {
					t.Error("git changed")
				}
			})
		}
	}
}

// The automatic archive takes an accepted merged job once it is a week old.
func TestCleanupAutoArchive(t *testing.T) {
	r := newFactory(t)
	r.mergedJob()
	r.answerFromBrowser("r1", r.publish("acceptance"), answerAccept, "")
	AutoArchive(context.Background(), r.main, r.storeDir)
	if _, err := os.Stat(r.mirrorPath()); err != nil {
		t.Fatal("archived at once", err)
	}
	later(t, 8*24*time.Hour)
	AutoArchive(context.Background(), r.main, r.storeDir)
	if _, err := os.Stat(filepath.Join(r.main, "factory/archive", fjob, "job.json")); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupRefusesLinksAndStrangers(t *testing.T) {
	for name, damage := range map[string]func(t *testing.T, r *frig, outside string){
		"linked job folder": func(t *testing.T, r *frig, outside string) {
			dir := filepath.Join(r.main, "factory/jobs/merged")
			if err := os.Rename(dir, filepath.Join(outside, "moved")); err != nil {
				t.Fatal(err)
			}
			link(t, filepath.Join(outside, "moved"), dir)
		},
		"linked archive entry": func(t *testing.T, r *frig, outside string) {
			link(t, outside, filepath.Join(r.main, "factory/archive/merged"))
		},
		"linked archive": func(t *testing.T, r *frig, outside string) {
			link(t, outside, filepath.Join(r.main, "factory/archive"))
		},
		"linked jobs": func(t *testing.T, r *frig, outside string) {
			dir := filepath.Join(r.main, "factory/jobs")
			if err := os.Rename(dir, filepath.Join(outside, "jobs")); err != nil {
				t.Fatal(err)
			}
			link(t, filepath.Join(outside, "jobs"), dir)
		},
		"linked job.json": func(t *testing.T, r *frig, outside string) {
			p := filepath.Join(r.main, "factory/jobs/merged/job.json")
			if err := os.Rename(p, filepath.Join(outside, "job.json")); err != nil {
				t.Fatal(err)
			}
			link(t, filepath.Join(outside, "job.json"), p)
		},
		"another job's folder": func(t *testing.T, r *frig, _ string) {
			write(t, filepath.Join(r.main, "factory/jobs/merged/job.json"), `{"id":"merged","incarnation":"0","stage":"merged"}`)
		},
		"folder without job.json": func(t *testing.T, r *frig, _ string) {
			write(t, filepath.Join(r.main, "factory/archive/merged/notes.md"), "mine\n")
		},
	} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			t.Run(name+" "+o.Action, func(t *testing.T) {
				r := newFactory(t)
				r.jobNamed("merged", "merged")
				outside := filepath.Join(filepath.Dir(r.main), "outside")
				write(t, filepath.Join(outside, "keep.txt"), "keep\n")
				damage(t, r, outside)
				p := r.preview(o)
				if planned(p) != "" || len(p.Skipped) != 1 {
					t.Fatalf("%+v", p)
				}
				before := r.tree()
				r.clean(o)
				if !maps.Equal(r.tree(), before) {
					t.Error("something changed")
				}
			})
		}
	}
}

func link(t *testing.T, target, at string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, at); err != nil {
		t.Skip("no symlinks here")
	}
}

func TestCleanupKeepsLinkTargets(t *testing.T) {
	r := newFactory(t)
	j := r.jobNamed("merged", "merged")
	outside := filepath.Join(filepath.Dir(r.main), "outside")
	write(t, filepath.Join(outside, "keep.txt"), "keep\n")
	link(t, outside, filepath.Join(r.main, "factory/jobs/merged/dir"))
	link(t, filepath.Join(outside, "keep.txt"), filepath.Join(r.main, "factory/jobs/merged/file"))
	before := r.tree()
	r.clean(pruneAll)
	r.onlyRemoved(before, "merged", j.Incarnation)
}

func TestCleanupChangedSincePreview(t *testing.T) {
	for name, change := range map[string]func(r *frig){
		"reopened": func(r *frig) {
			s := r.store()
			j, _ := s.GetJob("merged")
			if _, err := s.UpdateJob("merged", j.Revision, func(n *state.Job) error { n.State = "build"; return nil }); err != nil {
				r.t.Fatal(err)
			}
		},
		"record edited": func(r *frig) {
			s := r.store()
			j, _ := s.GetJob("merged")
			if _, err := s.UpdateJob("merged", j.Revision, func(n *state.Job) error {
				n.Attributes = map[string]string{"x": "y"}
				return nil
			}); err != nil {
				r.t.Fatal(err)
			}
		},
		"another job closed": func(r *frig) { r.jobNamed("second", "merged") },
		"folder edited": func(r *frig) {
			write(r.t, filepath.Join(r.main, "factory/jobs/merged/job.json"), "{")
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t)
			r.jobNamed("merged", "merged")
			digest := r.preview(pruneAll).Digest
			change(r)
			before := r.tree()
			_, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, pruneAll, digest)
			if !errors.Is(err, ErrCleanupChanged) {
				t.Fatal(err)
			}
			if !maps.Equal(r.tree(), before) {
				t.Error("something changed")
			}
		})
	}
}

// A job that changes after the digest matched, before its turn, is left alone.
func TestCleanupReopenDuringRun(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("a-first", "merged")
	r.jobNamed("merged", "merged")
	cleanupStep = func(step string) error {
		s := r.store()
		if j, err := s.GetJob("merged"); step == "index" && err == nil && j.State == "merged" {
			_, err = s.UpdateJob("merged", j.Revision, func(n *state.Job) error { n.State = "build"; return nil })
			return err
		}
		return nil
	}
	t.Cleanup(func() { cleanupStep = func(string) error { return nil } })
	got := r.clean(pruneAll)
	if !slices.Equal(got.Done, []string{"a-first"}) || len(got.Failed) != 1 || got.Failed[0].ID != "merged" {
		t.Fatalf("%+v", got)
	}
	if _, err := os.Stat(filepath.Join(r.main, "factory/jobs/merged/job.json")); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupResumesAfterEveryStep(t *testing.T) {
	stop := errors.New("stopped")
	t.Cleanup(func() { cleanupStep = func(string) error { return nil } })
	for o, steps := range map[CleanupOptions]int{archiveAll: 2, pruneAll: 14} {
		for _, archived := range []bool{false, true} {
			if archived && o.Action == cleanupArchive {
				continue
			}
			for stopAt := 1; ; stopAt++ {
				r := newFactory(t)
				r.private(r.jobNamed("open", "build"))
				j := r.jobNamed("merged", "merged")
				r.private(j)
				if archived {
					cleanupStep = func(string) error { return nil }
					r.clean(archiveAll)
				}
				before := r.tree()
				seen := 0
				cleanupStep = func(string) error {
					if seen++; seen == stopAt {
						return stop
					}
					return nil
				}
				got := r.clean(o)
				if seen < stopAt {
					if stopAt < 2 || stopAt > steps+1 {
						t.Errorf("%s: %d steps", o.Action, stopAt-1)
					}
					break
				}
				if len(got.Failed) != 1 {
					t.Fatalf("%s step %d: %+v", o.Action, stopAt, got)
				}
				cleanupStep = func(string) error { return nil }
				// Rerun with the narrowest options: what began is finished.
				again := o
				if o.Action == cleanupPrune && stopAt > 0 {
					again.All = false
				}
				got = r.clean(again)
				// Stopped between an unlink and its record: only the user can finish.
				if len(got.Failed) == 1 && got.Failed[0].Reason == skipUnsure {
					again.AcceptUnconfirmed = got.Failed[0].Path
					got = r.clean(again)
				}
				if len(got.Failed) != 0 {
					t.Fatalf("%s step %d rerun: %+v", o.Action, stopAt, got)
				}
				if o.Action == cleanupPrune {
					r.onlyRemoved(before, "merged", j.Incarnation)
				} else if _, err := os.Stat(filepath.Join(r.main, "factory/archive/merged/job.json")); err != nil {
					t.Fatal(stopAt, err)
				}
				if t.Failed() {
					t.Fatalf("%s archived=%v stopped at step %d", o.Action, archived, stopAt)
				}
			}
		}
	}
}

func TestCleanupTwoRunsAtOnce(t *testing.T) {
	for _, pair := range [][2]CleanupOptions{{pruneAll, pruneAll}, {archiveAll, archiveAll}, {pruneAll, archiveAll}} {
		for range 10 {
			r := newFactory(t)
			r.private(r.jobNamed("open", "build"))
			var jobs []state.Job
			for _, id := range []string{"m1", "m2", "m3"} {
				j := r.jobNamed(id, "merged")
				r.private(j)
				jobs = append(jobs, j)
			}
			digests := [2]string{r.preview(pair[0]).Digest, r.preview(pair[1]).Digest}
			var wg sync.WaitGroup
			for i := range pair {
				wg.Add(1)
				go func() {
					defer wg.Done()
					_, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, pair[i], digests[i])
					if err != nil && !errors.Is(err, ErrCleanupChanged) {
						t.Error(err)
					}
				}()
			}
			wg.Wait()
			// Whatever collided, one more run of each finishes the work.
			r.clean(pair[1])
			r.clean(pair[0])
			if _, err := r.store().GetJob("open"); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(filepath.Join(r.main, "factory/jobs/open/job.json")); err != nil {
				t.Fatal(err)
			}
			for _, j := range jobs {
				_, live := os.Stat(filepath.Join(r.main, "factory/jobs", j.ID))
				_, kept := os.Stat(filepath.Join(r.main, "factory/archive", j.ID))
				pruned := pair[0].Action == cleanupPrune
				if live == nil || (kept == nil) == pruned {
					t.Fatalf("%s/%s %s: live %v, archived %v", pair[0].Action, pair[1].Action, j.ID, live, kept)
				}
			}
			if t.Failed() {
				return
			}
		}
	}
}

func TestCleanupCancelled(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("m1", "merged")
	r.jobNamed("m2", "merged")
	ctx, cancel := context.WithCancel(context.Background())
	cleanupStep = func(string) error { cancel(); return nil }
	t.Cleanup(func() { cleanupStep = func(string) error { return nil } })
	got, err := RunFactoryCleanup(ctx, r.main, r.storeDir, archiveAll, r.preview(archiveAll).Digest)
	if !errors.Is(err, context.Canceled) || !slices.Equal(got.Done, []string{"m1"}) {
		t.Fatal(err, got)
	}
	cleanupStep = func(string) error { return nil }
	if got = r.clean(archiveAll); !slices.Equal(got.Done, []string{"m2"}) {
		t.Fatalf("%+v", got)
	}
}

func TestCleanupCancelledFinishesPruningTheJobInHand(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("merged", "merged")
	plan := r.preview(pruneAll)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cleanupStep = func(string) error { cancel(); return nil }
	t.Cleanup(func() { cleanupStep = func(string) error { return nil } })
	got, err := RunFactoryCleanup(ctx, r.main, r.storeDir, pruneAll, plan.Digest)
	if err != nil || !slices.Equal(got.Done, []string{"merged"}) {
		t.Fatal(err, got)
	}
}

// An answer an agent still has to read keeps a merged, accepted job.
func TestCleanupAnswerNotPickedUp(t *testing.T) {
	r := newFactory(t)
	r.mergedJob()
	r.answerFromBrowser("r1", r.publish("acceptance"), answerAccept, "")
	r.answerFromBrowser("r2", r.question("q1", nil), "a", "")
	for _, o := range []CleanupOptions{archiveAll, pruneAll} {
		p := r.preview(o)
		if planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Reason != skipNotPicked {
			t.Fatalf("%+v", p)
		}
		before := r.tree()
		if got := r.clean(o); len(got.Done) != 0 || !maps.Equal(r.tree(), before) {
			t.Fatalf("touched: %+v", got)
		}
	}
}

// An archived job leaves the app and takes no more work; its id stays used.
func TestCleanupArchivedJobIsGone(t *testing.T) {
	r := newFactory(t)
	r.mergedJob()
	accepted := r.publish("acceptance")
	r.answerFromBrowser("r1", accepted, answerAccept, "")
	ask := r.question("q1", nil)
	before := r.job()
	r.answerFromBrowser("r2", ask, "a", "")
	r.run(map[string]any{"op": "resume"})
	before = r.job()
	r.clean(archiveAll)
	j := r.job()
	if v := r.read(); len(v.Jobs) != 0 || len(v.Unadopted) != 0 || len(v.Problems) != 0 {
		t.Fatalf("%+v", v)
	}
	// The same with the archive folder moved away: the record alone decides.
	if err := os.RemoveAll(filepath.Join(r.main, "factory/archive")); err != nil {
		t.Fatal(err)
	}
	r.refused(map[string]any{"op": "resume"}, "job_archived")
	r.refused(map[string]any{"op": "create", "record": record("spec")}, "job_archived")
	r.refused(map[string]any{"op": "publish", "incarnation": j.Incarnation,
		"decision": map[string]any{"kind": "acceptance"}}, "job_archived")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"feature": "Other"}}), "job_archived")
	out, _ := r.browser(map[string]any{"op": "answer", "incarnation": j.Incarnation, "replyID": "r9",
		"decisionID": ask.DecisionID, "viewedDigest": ask.ContentDigest, "answer": map[string]any{"selected": []string{"a"}}})
	if out.Code != "job_archived" {
		t.Errorf("answer: %+v", out)
	}
	if w, _, err := waitFor(context.Background(), r.main, r.storeDir, fjob, "", 0, time.Millisecond); err != nil || w.Code != "job_archived" {
		t.Errorf("wait: %v %+v", err, w)
	}
	for op, fields := range map[string]map[string]any{
		"own":   {"job": fjob, "incarnation": j.Incarnation, "decisionID": ask.DecisionID},
		"claim": {"job": fjob, "incarnation": j.Incarnation},
	} {
		fields["schemaVersion"], fields["op"], fields["session"] = 1, op, "ses_1"
		data, _ := json.Marshal(fields)
		got, _, err := deliver(r.main, r.storeDir, data)
		if err != nil || got.DeliveryID != "" || (op == "own" && got.Code != "job_archived") || (op == "claim" && got.Status != "none") {
			t.Errorf("%s: %v %+v", op, err, got)
		}
	}
	for _, action := range []string{"spec", "plan", "build", "complete", "publish", "merge"} {
		if got := r.gateIn(r.main, action, nil); got.Decision != gateRefuse {
			t.Errorf("gate %s: %+v", action, got)
		}
	}
	if got := r.gateIn(r.main, "write", []string{"notes.md"}); got.Decision != gateAllow {
		t.Errorf("gate write: %+v", got)
	}
	if _, err := ReadFactoryAttachment(r.main, r.storeDir, fjob, ask.DecisionID, "a"); err == nil {
		t.Error("attachment served")
	}
	if now := r.job(); now.Revision != j.Revision || before.Incarnation != now.Incarnation {
		t.Error("the record changed")
	}
	if _, err := os.Lstat(r.mirrorPath()); err == nil {
		t.Error("job.json came back")
	}
}

// Creating a job archives the old closed ones, and leaves a recent one.
func TestCleanupAutoArchiveOnCreate(t *testing.T) {
	for days, gone := range map[int]bool{6: false, 8: true} {
		r := newFactory(t)
		r.mergedJob()
		r.answerFromBrowser("r1", r.publish("acceptance"), answerAccept, "")
		later(t, time.Duration(days)*24*time.Hour)
		r.run(map[string]any{"op": "create", "job": "next", "record": record("spec")})
		var ids []string
		for _, j := range r.read().Jobs {
			ids = append(ids, j.ID)
		}
		want := []string{fjob, "next"}
		if gone {
			want = []string{"next"}
		}
		if !slices.Equal(ids, want) {
			t.Errorf("after %d days: %v", days, ids)
		}
	}
}

// AppFixture is a repository on the default private record with one accepted,
// merged job, for the test that drives the real app process.
func AppFixture(t *testing.T) (main string, age func(days int)) {
	t.Helper()
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	r := newFactory(t)
	repo, err := findRepo(r.main)
	if err != nil {
		t.Fatal(err)
	}
	if r.storeDir, err = factoryStateDir(repo, ""); err != nil {
		t.Fatal(err)
	}
	r.mergedJob()
	r.answerFromBrowser("r1", r.publish("acceptance"), answerAccept, "")
	return r.main, func(days int) { later(t, time.Duration(days)*24*time.Hour) }
}
