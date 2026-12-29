package engine

// Permanent delete removes only what it can identify as the previewed job.

import (
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCleanupRecordAfterAWaiter(t *testing.T) {
	for _, foreign := range []bool{false, true} {
		r := newFactory(t)
		j := r.jobNamed("merged", "merged")
		job := waiterDir(r.storeDir, "merged")
		release, err := (&factoryRun{stateDir: r.storeDir, store: r.store()}).holdJobWaiter(j)
		if err != nil {
			t.Fatal(err)
		}
		release()
		mine := filepath.Join(job, "waiter.lock")
		if foreign {
			write(t, mine, "mine")
		}
		before := r.tree()
		result := r.clean(pruneAll)
		if foreign {
			kept(t, mine, "mine")
			if len(result.Done) != 0 || len(result.Failed) != 1 || result.Failed[0].Path != mine {
				t.Fatal(result)
			}
			if runtime.GOOS == "windows" && !maps.Equal(before, r.tree()) {
				t.Fatal("refusing a foreign waiter file changed the job")
			}
		} else if len(result.Done) != 1 || exists(job) {
			t.Fatalf("%s: ended waiter kept its record: %+v", runtime.GOOS, result)
		}
	}
}

func stepHook(t *testing.T, at string, call func()) {
	t.Helper()
	cleanupStep = func(step string) error {
		if step == at && call != nil {
			call()
			call = nil
		}
		return nil
	}
	t.Cleanup(func() { cleanupStep = func(string) error { return nil } })
}

func kept(t *testing.T, path, content string) {
	t.Helper()
	if data, err := os.ReadFile(path); err != nil || string(data) != content {
		t.Errorf("lost %s: %v %q", path, err, data)
	}
}

func TestCleanupDoesNotOverwriteExistingUnboundMarker(t *testing.T) {
	r := newFactory(t)
	j := r.jobNamed("merged", "merged")
	marker := indexPath(r.storeDir, j.Incarnation) + ".unbound"
	write(t, marker, "already released")
	if got := r.clean(pruneAll); len(got.Done) != 1 || len(got.Failed) != 0 {
		t.Errorf("%+v", got)
	}
	kept(t, marker, "already released")
}

func TestCleanupKeepsOriginalJobWhenPruningCopiedStore(t *testing.T) {
	r := acceptedJob(t)
	j := r.job()
	r.private(j)
	copied := &frig{t: t, main: r.main + "-copy", storeDir: r.storeDir + "-copy"}
	git(t, filepath.Dir(r.main), "clone", "-q", r.main, copied.main)
	for _, paths := range [][2]string{
		{filepath.Join(r.main, "factory", "jobs", j.ID), filepath.Join(copied.main, "factory", "jobs", j.ID)},
		{r.storeDir, copied.storeDir},
		{r.storeDir + ".delivery", copied.storeDir + ".delivery"},
	} {
		if err := os.CopyFS(paths[1], os.DirFS(paths[0])); err != nil {
			t.Fatal(err)
		}
	}
	if p := copied.preview(pruneAll); planned(p) != j.ID {
		t.Fatalf("copy was not eligible: %+v", p)
	}
	before := copied.tree()
	at := indexPath(r.storeDir, j.Incarnation)
	got := copied.clean(pruneAll)
	want := CleanupFailure{ID: j.ID, Reason: "index_other_owner", Path: at}
	if len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0] != want {
		t.Errorf("want a reason that identifies the original owner: %+v", got)
	}
	if released(r.storeDir, j.Incarnation) || !maps.Equal(before, copied.tree()) {
		t.Error("pruning the copy changed the original job, sessions, answers, or the copy itself")
	}
}

func TestCleanupKeepsFileAtEmptiedHoldingFolder(t *testing.T) {
	r := newFactory(t)
	j := r.jobNamed("merged", "merged")
	holding := filepath.Join(r.main, "factory", trashName(j.Incarnation, "jobs"))
	stepHook(t, "emptied", func() {
		if err := os.Rename(holding, holding+"-away"); err != nil {
			t.Fatal(err)
		}
		write(t, holding, "not a folder")
	})
	if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0].Path != "factory/"+filepath.Base(holding) {
		t.Errorf("%+v", got)
	}
	kept(t, holding, "not a folder")
}

func TestCleanupKeepsSwappedRecordOnResume(t *testing.T) {
	r := newFactory(t)
	j := r.jobNamed("merged", "merged")
	other := r.jobNamed("other", "spec")
	holding := filepath.Join(r.storeDir, trashName(j.Incarnation, "record"))
	if !r.stopAt("record", 1, nil) {
		t.Fatal("record was not renamed")
	}
	otherPath := filepath.Join(r.storeDir, "jobs", other.ID)
	if err := os.Rename(holding, holding+"-away"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(otherPath, holding); err != nil {
		t.Fatal(err)
	}
	if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0].Path != holding {
		t.Errorf("%+v", got)
	}
	if err := os.Rename(holding, otherPath); err != nil {
		t.Fatal(err)
	}
	if got, err := r.store().GetJob(other.ID); err != nil || got.Incarnation != other.Incarnation {
		t.Fatalf("other job was lost: %+v %v", got, err)
	}
}

func TestCleanupKeepsIdenticalSwappedHoldingFolderOnResume(t *testing.T) {
	r := twoFiles(t)
	j, err := r.store().GetJob("merged")
	if err != nil {
		t.Fatal(err)
	}
	if !r.stopAt("entry", 1, nil) {
		t.Fatal("first entry was not removed")
	}
	holding := filepath.Join(r.main, "factory", trashName(j.Incarnation, "jobs"))
	if err := os.Rename(holding, holding+"-away"); err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(holding, os.DirFS(holding+"-away")); err != nil {
		t.Fatal(err)
	}
	if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0].Path != "factory/"+filepath.Base(holding) {
		t.Errorf("%+v", got)
	}
	kept(t, filepath.Join(holding, "a.txt"), "a\n")
}

func TestCleanupDoesNotConfirmMovedPrivateRecord(t *testing.T) {
	r := newFactory(t)
	j := r.jobNamed("merged", "merged")
	holding := filepath.Join(r.storeDir, trashName(j.Incarnation, "record"))
	if !r.stopAt("record", 1, func() {
		if err := os.Rename(holding, holding+"-away"); err != nil {
			t.Fatal(err)
		}
	}) {
		t.Fatal("record was not renamed")
	}
	if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0].Path != holding {
		t.Errorf("%+v", got)
	}
}

func TestCleanupKeepsIdenticalSwappedNestedDirectory(t *testing.T) {
	r := newFactory(t)
	j := r.jobNamed("merged", "merged")
	child := filepath.Join(r.main, "factory/jobs/merged/sub")
	if err := os.Mkdir(child, 0o700); err != nil {
		t.Fatal(err)
	}
	holding := filepath.Join(r.main, "factory", trashName(j.Incarnation, "jobs"))
	stepHook(t, "removing", func() {
		at := filepath.Join(holding, "sub")
		if err := os.Rename(at, holding+"-sub-away"); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(at, 0o700); err != nil {
			t.Fatal(err)
		}
	})
	if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 {
		t.Errorf("%+v", got)
	}
	if info, err := os.Lstat(filepath.Join(holding, "sub")); err != nil || !info.IsDir() {
		t.Fatalf("replacement was not kept: %v", err)
	}
}

func TestCleanupTemporaryRemovalKeepsReplacement(t *testing.T) {
	for _, directory := range []bool{false, true} {
		p := t.TempDir()
		dir, err := os.OpenRoot(p)
		if err != nil {
			t.Fatal(err)
		}
		defer dir.Close()
		name, identity, err := writeTemporary(dir, []byte("engine"))
		if err != nil {
			t.Fatal(err)
		}
		if err := dir.Rename(name, name+".away"); err != nil {
			t.Fatal(err)
		}
		if directory {
			if err := dir.Mkdir(name, 0o700); err != nil {
				t.Fatal(err)
			}
		} else {
			write(t, filepath.Join(p, name), "user")
		}
		removeTemporary(dir, name, identity)
		if _, err := dir.Lstat(name); err != nil {
			t.Fatal(err)
		}
		removeTemporary(dir, name+".away", identity)
		if exists(filepath.Join(p, name+".away")) {
			t.Fatal("the owned temporary file was kept")
		}
	}
}

func TestCleanupKeepsPrivateObjectsOfWrongKind(t *testing.T) {
	for _, name := range []string{"delivery", "index", "sessions", "journal"} {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t)
			j := r.jobNamed("merged", "merged")
			index := indexPath(r.storeDir, j.Incarnation)
			var path string
			switch name {
			case "delivery", "sessions":
				path = filepath.Join(r.storeDir+".delivery", j.Incarnation)
				if name == "sessions" {
					path = index + ".sessions"
				}
				write(t, path, "not a folder")
			case "index":
				path = index
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			case "journal":
				if !r.stopAt("record", 1, nil) {
					t.Fatal("record was not renamed")
				}
				path = (&factoryRun{stateDir: r.storeDir}).journalPath(j.Incarnation, "archive.emptied")
			}
			if name == "index" || name == "journal" {
				if err := os.MkdirAll(path, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			if got := r.clean(pruneAll); len(got.Done) != 0 || len(got.Failed) != 1 || got.Failed[0].Path != path {
				t.Errorf("%+v", got)
			}
			if _, err := os.Lstat(path); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestCleanupSwappedFolderSurvives(t *testing.T) {
	for _, o := range []CleanupOptions{archiveAll, pruneAll} {
		r := newFactory(t)
		r.jobNamed("merged", "merged")
		dir := filepath.Join(r.main, "factory/jobs/merged")
		away := filepath.Join(filepath.Dir(r.main), "away")
		stepHook(t, "marked", func() {
			if err := os.Rename(dir, away); err != nil {
				t.Fatal(err)
			}
			write(t, filepath.Join(dir, "mine.txt"), "mine\n")
		})
		if got := r.clean(o); len(got.Done) != 0 || len(got.Failed) != 1 {
			t.Fatalf("%s: %+v", o.Action, got)
		}
		kept(t, filepath.Join(dir, "mine.txt"), "mine\n")
	}
}

func TestCleanupNeverSweepsByName(t *testing.T) {
	r := newFactory(t)
	j := r.jobNamed("merged", "merged")
	mine := []string{
		filepath.Join(r.main, "factory/.pruned-0123456789abcdef0123456789abcdef/mine.txt"),
		filepath.Join(r.main, "factory/.pruned-"+j.Incarnation+"/mine.txt"),
		filepath.Join(r.storeDir, ".pruned-"+j.Incarnation+"/mine.txt"),
	}
	for _, p := range mine {
		write(t, p, "mine\n")
	}
	r.clean(pruneAll)
	for _, p := range mine {
		kept(t, p, "mine\n")
	}
}

func TestCleanupRefusesACheckoutInside(t *testing.T) {
	for name, make := range map[string]func(r *frig, dir string){
		"linked worktree": func(r *frig, dir string) {
			git(r.t, r.main, "worktree", "add", "-q", "--detach", filepath.Join(dir, "deep/wt"))
			write(r.t, filepath.Join(dir, "deep/wt/unsaved.txt"), "unsaved\n")
		},
		"repository": func(r *frig, dir string) {
			write(r.t, filepath.Join(dir, "a/b/.git/HEAD"), "ref: x\n")
			write(r.t, filepath.Join(dir, "a/b/unsaved.txt"), "unsaved\n")
		},
		"other case": func(r *frig, dir string) { write(r.t, filepath.Join(dir, "a/.GIT"), "gitdir: x\n") },
	} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			t.Run(name+" "+o.Action, func(t *testing.T) {
				r := newFactory(t)
				r.jobNamed("merged", "merged")
				dir := filepath.Join(r.main, "factory/jobs/merged")
				make(r, dir)
				p := r.preview(o)
				if planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Reason != skipCheckout || p.Skipped[0].Path == "" {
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

func TestCleanupKeepsOpenQuestions(t *testing.T) {
	r := newFactory(t)
	r.mergedJob()
	r.answerFromBrowser("r1", r.publish("acceptance"), answerAccept, "")
	r.question("q1", nil)
	for _, o := range []CleanupOptions{archiveAll, pruneAll} {
		p := r.preview(o)
		if planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Reason != skipWaiting {
			t.Fatalf("%+v", p)
		}
	}
}

func TestCleanupRetiresTheID(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("merged", "merged")
	r.clean(archiveAll)
	r.clean(pruneAll)
	for _, op := range []string{"create", "adopt"} {
		if op == "adopt" {
			write(t, filepath.Join(r.main, "factory/jobs/merged/job.json"), `{"toolkit":7,"id":"merged","stage":"spec","feature_dir":"docs/f"}`)
		}
		r.refused(map[string]any{"op": op, "job": "merged", "record": map[string]any{"feature_dir": "docs/f", "route": "other", "stage": "spec"}}, "job_exists")
	}
}

// Main is fast-forwarded to the reviewed commit, then the job branch moves on.
func TestInPlaceMovedBranchAfterFastForward(t *testing.T) {
	r := newFactory(t)
	head := inPlace(t, r, false, "| DEFAULT_BRANCH | main |", localSettings)
	r.approve("a1", "approval")
	away(t, r)
	git(t, r.main, "merge", "-q", "--ff-only", head)
	allow(t, r.gateIn(r.main, "merge", nil, "main", head))
	moved(t, r, head)
	if got := r.gateIn(r.main, "merge", nil, "main", head); got.Decision != gateRefuse {
		t.Fatal(got)
	}
}

func TestQAResultGatesTheEffects(t *testing.T) {
	for name, content := range map[string]string{"fail": "QA: FAIL\nSECRET\n", "missing line": "## Functional QA\nQA: PASS\n",
		"empty": "", "missing": "-"} {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t)
			r.ahead()
			head, ev := r.built()
			qa := filepath.Join(r.wt, "docs/f/qa.md")
			if content == "-" {
				if err := os.Remove(qa); err != nil {
					t.Fatal(err)
				}
			} else {
				write(t, qa, content)
			}
			out, _ := r.as(r.main, r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
			if out.Code != "qa_not_passed" || !strings.Contains(out.Error, "qa.md") || strings.Contains(out.Error, "SECRET") {
				t.Fatal(head, out.Code, out.Error)
			}
		})
	}
	r := newFactory(t)
	r.ahead()
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	r.approve("r1", "approval")
	allow(t, r.gate("merge", "main", head))
	write(t, filepath.Join(r.wt, "docs/f/qa.md"), "QA: FAIL\n")
	refused(t, r.gate("merge", "main", head), "qa.md")
	r.refused(r.cas("publish", map[string]any{"decision": map[string]any{"kind": "acceptance"}}), "unmet_prerequisite")
}
