package engine

// A writer that is late, and a file that has a second name.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/filereplace"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const mine = "the user's own file\n"

// planted puts the user's file outside and gives it the name at.
func (r *frig) planted(at, how string) (outside string) {
	r.t.Helper()
	outside = filepath.Join(filepath.Dir(r.main), "mine-"+strings.ReplaceAll(filepath.Base(at), ".", "_"))
	write(r.t, outside, mine)
	if err := os.MkdirAll(filepath.Dir(at), 0o700); err != nil {
		r.t.Fatal(err)
	}
	if err := os.RemoveAll(at); err != nil {
		r.t.Fatal(err)
	}
	link := os.Link
	if how == "symlink" {
		link = os.Symlink
	}
	if err := link(outside, at); err != nil {
		r.t.Skip(err)
	}
	return outside
}

// acceptedJob is merged and accepted: nothing keeps it from being cleaned up.
func acceptedJob(t *testing.T) *frig {
	r := newFactory(t)
	r.mergedJob()
	r.answerFromBrowser("x1", r.publish("acceptance"), answerAccept, "")
	return r
}

// Every path the engine writes in the store and the job folder.
func TestNoWriteReachesAUsersFile(t *testing.T) {
	for _, how := range []string{"hard link", "symlink"} {
		check := func(name string, r *frig, outside string) {
			t.Helper()
			if data, err := os.ReadFile(outside); err != nil || string(data) != mine {
				t.Errorf("%s, %s: %q %v", how, name, data, err)
			}
		}
		for _, name := range []string{"unbound", "index", "session", "journal", "deleting", "removed", "emptied", "retired", "record"} {
			for _, action := range []CleanupOptions{pruneAll, archiveAll} {
				r := acceptedJob(t)
				j := r.job()
				f := &factoryRun{stateDir: r.storeDir}
				index := indexPath(r.storeDir, j.Incarnation)
				at := map[string]string{"unbound": index + ".unbound", "index": index, "session": index + ".sessions/s",
					"journal": f.journalPath(j.Incarnation, "jobs"), "deleting": f.journalPath(j.Incarnation, "jobs.deleting"),
					"removed": f.journalPath(j.Incarnation, "jobs.removed"), "emptied": f.journalPath(j.Incarnation, "jobs.emptied"),
					"retired": f.retiredPath(j.ID), "record": f.journalPath(j.Incarnation, "record")}[name]
				// Planted while the run is under way, and before it.
				for _, step := range []string{"", "renamed", "removing"} {
					outside := ""
					if step == "" {
						outside = r.planted(at, how)
					}
					cleanupStep = func(s string) error {
						if s == step && outside == "" {
							outside = r.planted(at, how)
						}
						return nil
					}
					_, _ = RunFactoryCleanup(context.Background(), r.main, r.storeDir, action, r.preview(action).Digest)
					cleanupStep = func(string) error { return nil }
					if outside != "" {
						check(name+" "+action.Action+" "+step, r, outside)
					}
				}
			}
		}
		// An empty file reads as a journal with nothing in it yet.
		r := acceptedJob(t)
		removed, outside := (&factoryRun{stateDir: r.storeDir}).journalPath(r.job().Incarnation, "jobs.removed"), ""
		cleanupStep = func(s string) error {
			if s == "renamed" {
				outside = r.planted(removed, how)
				write(t, outside, "")
			}
			return nil
		}
		r.clean(pruneAll)
		cleanupStep = func(string) error { return nil }
		if data, err := os.ReadFile(outside); err != nil || len(data) != 0 {
			t.Errorf("%s, empty journal: %q %v", how, data, err)
		}
		// The other writers.
		r = newFactory(t)
		r.create("spec")
		index := indexPath(r.storeDir, r.job().Incarnation)
		outside = r.planted(index, how)
		r.run(map[string]any{"op": "resume"})
		check("index on resume", r, outside)
		outside = r.planted(index+".unbound", how)
		if _, _, err := unbind(r.main, r.storeDir, fjob, true, strings.NewReader(fjob+"\n"), io.Discard); err != nil {
			t.Fatal(err)
		}
		check("unbind", r, outside)
		if !released(r.storeDir, r.job().Incarnation) {
			t.Error("not released")
		}
		r.run(map[string]any{"op": "resume"})
		f, err := openReader(r.main, r.storeDir)
		if err != nil {
			t.Fatal(err)
		}
		outside = r.planted(f.reportPath(r.job(), "ses_1"), how)
		if err := f.saveReport(r.job(), "ses_1"); err != nil {
			t.Fatal(err)
		}
		check("session report", r, outside)
		// A mirror under a second name, or through a link.
		mirror, err := os.ReadFile(r.mirrorPath())
		if err != nil {
			t.Fatal(err)
		}
		outside = r.planted(r.mirrorPath(), how)
		write(t, outside, string(mirror))
		_, _ = r.as(r.main, r.cas("update", map[string]any{"set": map[string]any{"size": "small"}}))
		if data, _ := os.ReadFile(outside); string(data) != string(mirror) {
			t.Errorf("%s, job.json: changed", how)
		}
	}
}

// lateMirror is a process that read the open job and writes its job.json later.
func TestLateMirrorHelper(t *testing.T) {
	root := os.Getenv("NITM_TEST_MIRROR")
	if root == "" {
		t.Skip("a helper process")
	}
	f, err := openReader(root, os.Getenv("NITM_TEST_STORE"))
	if err != nil {
		t.Fatal(err)
	}
	f.req.Job = fjob
	j, err := f.store.GetJob(fjob)
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout.WriteString("read\n")
	_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
	_, err = f.writeMirror(j, filereplace.DefaultWait)
	os.Stdout.WriteString("wrote " + map[bool]string{true: "deleted", false: "other"}[errors.Is(err, errDeleted)] + "\n")
	os.Exit(0)
}

func (r *frig) lateMirror() (write func() string) {
	r.t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestLateMirrorHelper$")
	cmd.Env = append(os.Environ(), "NITM_TEST_MIRROR="+r.main, "NITM_TEST_STORE="+r.storeDir)
	in, _ := cmd.StdinPipe()
	out, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		r.t.Fatal(err)
	}
	lines := bufio.NewReader(out)
	if line, err := lines.ReadString('\n'); line != "read\n" {
		r.t.Fatal(line, err)
	}
	return func() string {
		_, _ = io.WriteString(in, "go\n")
		line, _ := lines.ReadString('\n')
		_ = cmd.Wait()
		return line
	}
}

var archiveSteps = []string{"marked", "archived"}
var pruneSteps = []string{"marked", "journal", "renamed", "removing", "unlinked", "entry", "emptied", "jobs", "archive", "delivery",
	"index", "analytics", "record"}

// A job.json written late, from another process, never comes back; and a run
// stopped at the same step is finished by the next.
func TestLateMirrorLeavesNoFolder(t *testing.T) {
	for _, stop := range []bool{false, true} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			steps := archiveSteps
			if o.Action == cleanupPrune {
				steps = pruneSteps
			}
			for _, step := range steps {
				r := acceptedJob(t)
				late, hit := r.lateMirror(), false
				digest := r.preview(o).Digest
				cleanupStep = func(s string) error {
					if s != step || hit {
						return nil
					}
					hit = true
					late()
					if stop {
						return errors.New("killed")
					}
					return nil
				}
				got, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, o, digest)
				cleanupStep = func(string) error { return nil }
				if err != nil || !hit {
					t.Fatal(o.Action, step, hit, err)
				}
				if !stop && len(got.Done) != 1 {
					t.Errorf("%s %s: %+v", o.Action, step, got)
				}
				if stop {
					again := r.preview(o)
					// An unlink nobody confirmed is asked about, as before.
					if step == "unlinked" {
						continue
					}
					if len(again.Skipped) != 0 {
						t.Errorf("%s %s stopped: %+v", o.Action, step, again.Skipped)
					}
					r.clean(o)
				}
				if exists(filepath.Join(r.main, "factory/jobs", fjob)) {
					t.Errorf("%s %s stop=%v: the folder came back", o.Action, step, stop)
				}
				// Whatever was archived can still be deleted.
				if o.Action == cleanupArchive {
					if got := r.clean(pruneAll); len(got.Done) != 1 {
						t.Errorf("after %s: %+v", step, got)
					}
				}
				if p := r.preview(pruneAll); len(p.Jobs)+len(p.Skipped) != 0 {
					t.Errorf("%s %s: left %+v", o.Action, step, p)
				}
			}
		}
	}
}

// Writers in this process race whole runs.
func TestMirrorRacesCleanup(t *testing.T) {
	for n := range 16 {
		o := []CleanupOptions{archiveAll, pruneAll}[n%2]
		r := acceptedJob(t)
		f, err := openReader(r.main, r.storeDir)
		if err != nil {
			t.Fatal(err)
		}
		f.req.Job = fjob
		j, stop, done := r.job(), make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			for {
				select {
				case <-stop:
					return
				default:
					_, _ = f.writeMirror(j, filereplace.DefaultWait)
				}
			}
		}()
		got, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, o, r.preview(o).Digest)
		close(stop)
		<-done
		if err != nil && !errors.Is(err, ErrCleanupChanged) {
			t.Fatal(err)
		}
		if len(got.Done) == 1 && exists(filepath.Join(r.main, "factory/jobs", fjob)) {
			t.Fatalf("%s: the folder came back", o.Action)
		}
		if r.clean(o); exists(filepath.Join(r.main, "factory/jobs", fjob)) {
			t.Fatalf("%s: stuck %+v", o.Action, r.preview(o))
		}
	}
}

// stuckStore is what the earlier race left: an archived job, or one being
// deleted, whose old job.json was written again.
func stuckStore(t *testing.T, how string) *frig {
	r := acceptedJob(t)
	old, err := os.ReadFile(r.mirrorPath())
	if err != nil {
		t.Fatal(err)
	}
	if how == "archived" {
		if got := r.clean(archiveAll); len(got.Done) != 1 {
			t.Fatal(got)
		}
	} else {
		cleanupStep = func(s string) error {
			if s == how {
				return errors.New("killed")
			}
			return nil
		}
		r.clean(pruneAll)
		cleanupStep = func(string) error { return nil }
	}
	write(t, r.mirrorPath(), string(old))
	return r
}

func TestStuckStoreIsFinished(t *testing.T) {
	for _, how := range []string{"archived", "removing", "emptied", "jobs", "index"} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			if how != "archived" && o.Action == cleanupArchive {
				continue
			}
			r := stuckStore(t, how)
			if got := r.clean(o); len(got.Done) != 1 || len(got.Failed) != 0 {
				t.Errorf("%s %s: %+v, plan %+v", how, o.Action, got, r.preview(o))
			}
			if exists(filepath.Join(r.main, "factory/jobs", fjob)) {
				t.Errorf("%s %s: still there", how, o.Action)
			}
			if o.Action == cleanupArchive && (!exists(filepath.Join(r.main, "factory/archive", fjob, "job.json")) || len(r.clean(pruneAll).Done) != 1) {
				t.Error("the archive itself is not whole")
			}
		}
	}
	// Stopped after the file went and before its folder did.
	r := stuckStore(t, "archived")
	if !r.stopAt("leftover", 1, nil) {
		t.Fatal("leftover was not reached")
	}
	if got := r.clean(pruneAll); len(got.Done) != 1 {
		t.Fatalf("%+v", got)
	}
}

// Anything that is not certainly the engine's stays, and the reason says so.
func TestStuckStoreKeepsWhatIsNotTheEngines(t *testing.T) {
	for name, change := range map[string]func(r *frig, dir string){
		"another file": func(r *frig, dir string) { write(t, filepath.Join(dir, "notes.md"), mine) },
		"edited":       func(r *frig, dir string) { write(t, filepath.Join(dir, "job.json"), string(must1(t, dir))+" ") },
		"another revision": func(r *frig, dir string) {
			var doc map[string]any
			_ = json.Unmarshal(must1(t, dir), &doc)
			doc["revision"] = "00000001-" + strings.Repeat("0", 16)
			data, _ := json.Marshal(doc)
			write(t, filepath.Join(dir, "job.json"), string(data))
		},
		"a folder": func(r *frig, dir string) { write(t, filepath.Join(dir, "round-1/x.md"), mine) },
		"a link": func(r *frig, dir string) {
			_ = os.Remove(filepath.Join(dir, "job.json"))
			if err := os.Symlink(filepath.Join(r.main, "docs/f/spec.md"), filepath.Join(dir, "job.json")); err != nil {
				t.Skip(err)
			}
		},
	} {
		for _, how := range []string{"archived", "jobs"} {
			r := stuckStore(t, how)
			dir := filepath.Join(r.main, "factory/jobs", fjob)
			change(r, dir)
			before := r.tree()
			for _, o := range []CleanupOptions{archiveAll, pruneAll} {
				p := r.preview(o)
				if how == "jobs" && o.Action == cleanupArchive {
					continue
				}
				if len(p.Jobs) != 0 || len(p.Skipped) != 1 || p.Skipped[0].Path != "factory/jobs/"+fjob ||
					(name != "a link" && p.Skipped[0].Reason != skipExtra) {
					t.Errorf("%s %s %s: %+v", name, how, o.Action, p)
				}
				r.clean(o)
			}
			if after := r.tree(); len(after) != len(before) {
				t.Errorf("%s %s: %d files, had %d", name, how, len(after), len(before))
			}
		}
	}
}

func must1(t *testing.T, dir string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "job.json"))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// Marking waits for a mirror write that began, and refuses when it lasts.
func TestMarkWaitsForAMirrorWrite(t *testing.T) {
	defer func(was time.Duration) { privateWait = was }(privateWait)
	privateWait = 50 * time.Millisecond
	for _, o := range []CleanupOptions{archiveAll, pruneAll} {
		r := acceptedJob(t)
		release, err := holdPrivate(r.storeDir, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if got := r.clean(o); len(got.Done) != 0 || len(got.Failed) != 1 {
			t.Fatalf("%s: %+v", o.Action, got)
		}
		if j := r.job(); cleaned(j) {
			t.Fatal("marked without the lock")
		}
		release()
		if got := r.clean(o); len(got.Done) != 1 {
			t.Fatalf("%s: %+v", o.Action, got)
		}
	}
}

// A late write about an archived job is refused like one about a deleted job.
func TestLateWriteAboutAnArchivedJob(t *testing.T) {
	r, d := changesAsked(t)
	j := r.job()
	writes := r.lateWrites(j, d)
	if got := r.clean(archiveAll); len(got.Done) != 1 {
		t.Fatal(got)
	}
	before := len(r.tree())
	for name, write := range writes {
		if err := write(); err == nil && name != "mirror" {
			t.Errorf("%s was written", name)
		} else if errors.Is(err, errDeleted) {
			t.Errorf("%s: not deleted: %v", name, err)
		}
	}
	if len(r.tree()) != before {
		t.Error("something was written")
	}
	if out, code, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond); code == contract.ExitOK || out.Code != "job_archived" {
		t.Errorf("%+v", out)
	}
	var _ state.Job = j
}
