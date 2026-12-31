package engine

// A write about a job that is being deleted leaves nothing behind.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/filereplace"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// traces are the files a deleted job may not leave. The release marker stays.
func (r *frig) traces(j state.Job) (out []string) {
	r.t.Helper()
	index := indexPath(r.storeDir, j.Incarnation)
	for _, p := range []string{filepath.Join(r.storeDir+".delivery", j.Incarnation), index, index + ".sessions",
		filepath.Join(r.main, "factory/jobs", j.ID), filepath.Join(r.storeDir, "jobs", j.ID)} {
		_ = filepath.WalkDir(p, func(at string, _ fs.DirEntry, err error) error {
			if err == nil {
				out = append(out, at)
			}
			return nil
		})
	}
	return out
}

// lateWrites are the writers of a job's private data, each as if it had read the
// job, and found it open, before the delete began.
func (r *frig) lateWrites(j state.Job, d *decision) map[string]func() error {
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		r.t.Fatal(err)
	}
	f.req.Job = j.ID
	cell := func(c *cell) bool { c.Owner += "x"; return true }
	return map[string]func() error{
		"delivery": func() error { _, err := f.change(j, d.DecisionID, cell); return err },
		"wait":     func() error { _, err := f.takeForWait(j, *d, newWaiter()); return err },
		"slot": func() error {
			return f.privately(j, func() error { return f.writeVersion(f.slotDir("ses_late"), 0, cellOf(j)) })
		},
		"index":   func() error { return f.writeIndex(j) },
		"session": func() error { return f.saveReport(j, "ses_1") },
		"bind": func() error {
			return f.privately(j, func() error {
				return f.rebind(f.boundDir("ses_late"), 0, receipt{Job: j.ID, Incarnation: j.Incarnation})
			})
		},
		"record": func() error {
			_, err := f.commit(j, func(n *state.Job) error { n.Factory["size"] = json.RawMessage(`"late"`); return nil })
			return err
		},
		"mirror": func() error { _, err := f.writeMirror(j, filereplace.DefaultWait); return err },
	}
}

func cellOf(j state.Job) cell { return cell{Job: j.ID, By: j.Incarnation} }

func TestLateWriteIsRefusedWhileAJobIsDeleted(t *testing.T) {
	for _, step := range []string{"marked", "archive", "delivery", "index", "analytics", "retired", "record"} {
		t.Run(step, func(t *testing.T) {
			r, d := changesAsked(t)
			j := r.job()
			writes := r.lateWrites(j, d)
			if err := writes["delivery"](); err != nil {
				t.Fatal("before the delete:", err)
			}
			got := map[string]error{}
			var mu sync.Mutex
			var wg sync.WaitGroup
			cleanupStep = func(s string) error {
				if s == step {
					for name, write := range writes {
						spawn(&wg, func() {
							err := write()
							mu.Lock()
							defer mu.Unlock()
							got[name] = err
						})
					}
					if step != "retired" { // there they wait for the delete
						wg.Wait()
					} else {
						time.Sleep(30 * time.Millisecond)
					}
				}
				return nil
			}
			defer func() { cleanupStep = func(string) error { return nil } }()
			out := r.clean(pruneAll)
			wg.Wait()
			if len(out.Done) != 1 {
				t.Fatalf("%+v", out)
			}
			for name := range writes {
				// Before the record goes, a stale commit is an ordinary conflict.
				if name == "record" && errors.Is(got[name], state.ErrConflict) {
					continue
				}
				if !errors.Is(got[name], errDeleted) {
					t.Errorf("%s: %v", name, got[name])
				}
			}
			if left := r.traces(j); len(left) != 0 {
				t.Errorf("left behind: %q", left)
			}
			if exists((&factoryRun{stateDir: r.storeDir}).slotDir("ses_late")) {
				t.Error("a lease for a deleted job")
			}
		})
	}
}

// What the callers of a refused write are told.
func TestLateWriteTellsItsCaller(t *testing.T) {
	r := newFactory(t)
	r.create("build")
	d := r.question("q1", nil)
	r.answerFromBrowser("r1", d, "a", "")
	j := r.job()
	answered := false
	// The delete lands between the read and the write.
	privateHeld = func() {
		if !answered {
			answered = true
			r.edit(func(n *state.Job) {
				if n.Attributes == nil {
					n.Attributes = map[string]string{}
				}
				n.Attributes[attrPruning] = "2020-01-01T00:00:00Z"
			})
		}
	}
	defer func() { privateHeld = func() {} }()
	again := func() {
		answered = false
		r.edit(func(n *state.Job) { delete(n.Attributes, attrPruning) })
	}
	ask := func(fields map[string]any) deliveryResult {
		t.Helper()
		fields["job"], fields["incarnation"] = fjob, j.Incarnation
		out, _, err := deliver(r.main, r.storeDir, []byte(request(fields)))
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	if out := ask(map[string]any{"op": "bind", "session": "ses_1", "last": 0}); out.Outcome != "refused" || out.Code != "not_bound" {
		t.Errorf("bind: %+v", out)
	}
	again()
	if out := ask(map[string]any{"op": "own", "session": "ses_1", "decisionID": d.DecisionID}); out.Outcome != "refused" || out.Code != "job_not_found" {
		t.Errorf("own: %+v", out)
	}
	again()
	if out, code, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, time.Second, time.Millisecond); err != nil ||
		code == contract.ExitOK || out.Code != "job_not_found" || len(out.UserInput) != 0 {
		t.Errorf("wait: %+v %v", out, err)
	}
	again()
	answered = true // owned while it lives
	if out := ask(map[string]any{"op": "own", "session": "ses_1", "decisionID": d.DecisionID}); out.Status != "owner" {
		t.Fatalf("%+v", out)
	}
	answered = false
	if out := ask(map[string]any{"op": "claim", "session": "ses_1"}); out.Status != "none" || out.DeliveryID != "" {
		t.Errorf("claim: %+v", out)
	}
	again()
	data := request(map[string]any{"job": fjob, "incarnation": j.Incarnation, "sessionID": "ses_1", "bound": true})
	answered = true
	if out := ask(map[string]any{"op": "bind", "session": "ses_1", "last": 0}); out.Status != "bound" {
		t.Fatalf("%+v", out)
	}
	answered = false
	if out, _, err := reportSession(r.main, r.storeDir, []byte(data)); err != nil || out.Outcome != "refused" || out.Code != "not_bound" {
		t.Errorf("session: %+v %v", out, err)
	}
	again()
	// An answer saved a moment before is not called saved.
	next := func() *decision { answered = true; d := r.question("q2", nil); answered = false; return d }()
	out, code := r.browser(map[string]any{"op": "answer", "incarnation": j.Incarnation, "replyID": "r2", "decisionID": next.DecisionID,
		"viewedDigest": next.ContentDigest, "answer": map[string]any{"selected": []string{"a"}}})
	if code == contract.ExitOK || out.Code != "job_not_found" || out.Reply != nil {
		t.Errorf("answer: %+v", out)
	}
}

// A write that found the job open and then stalls keeps the delete waiting; the
// delete then leaves the job for another run, and does not report it done.
func TestDeleteWaitsForAWriteThatBegan(t *testing.T) {
	r, d := changesAsked(t)
	j := r.job()
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	began, finish, wrote := make(chan struct{}), make(chan struct{}), make(chan error)
	go func() {
		wrote <- f.privately(j, func() error {
			close(began)
			<-finish
			return f.writeVersion(f.cellDir(j, d.DecisionID), 0, cell{Owner: "ses_1"})
		})
	}()
	<-began
	defer func(was time.Duration) { privateWait = was }(privateWait)
	privateWait = 50 * time.Millisecond
	got := r.clean(pruneAll)
	close(finish)
	if err := <-wrote; err != nil {
		t.Fatal(err)
	}
	if len(got.Done) != 0 || len(got.Failed) != 1 {
		t.Fatalf("%+v", got)
	}
	if got := r.clean(pruneAll); len(got.Done) != 1 || len(r.traces(j)) != 0 {
		t.Fatalf("%+v %q", got, r.traces(j))
	}
}

// Answers, deliveries and reports race real deletes. Either the job is there,
// or nothing of it is.
func TestDeleteRacesDelivery(t *testing.T) {
	deleted := 0
	for range 12 {
		r, d := changesAsked(t)
		j := r.job()
		writes := r.lateWrites(j, d)
		delete(writes, "record")
		stop := make(chan struct{})
		var wg sync.WaitGroup
		for name, write := range writes {
			spawn(&wg, func() {
				for {
					select {
					case <-stop:
						return
					default:
					}
					err := write()
					if errors.Is(err, errPrivateBusy) {
						// This synthetic load never lets up. Retry once after it stops;
						// a leaked lock or a different error still fails the test.
						<-stop
						err = write()
					}
					if err != nil && !errors.Is(err, errDeleted) && !errors.Is(err, errTaken) {
						t.Errorf("%s: %v", name, err)
						return
					}
				}
			})
		}
		plan := r.preview(pruneAll)
		out, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, pruneAll, plan.Digest)
		close(stop)
		wg.Wait()
		if err != nil && !errors.Is(err, ErrCleanupChanged) {
			t.Fatal(err)
		}
		if len(out.Done) == 0 {
			// Kept for a delivery that began: then all of it is.
			if kept, err := r.store().GetJob(fjob); err != nil {
				t.Fatalf("%+v %v", out, err)
			} else if !reflect.DeepEqual(readDecisions(j), readDecisions(kept)) {
				t.Fatalf("the retained job's saved answer changed: %+v", out)
			}
			continue
		}
		deleted++
		if left := r.traces(j); len(left) != 0 {
			t.Fatalf("left behind: %q", left)
		}
	}
	t.Log("deleted", deleted)
}

func TestReadWindowsCellAccessDenied(t *testing.T) {
	for _, tt := range []struct {
		name       string
		code       syscall.Errno
		deleted    bool
		persistent bool
	}{
		{"pruning", 5, true, false},
		{"gone", 5, true, false},
		{"replaced", 5, true, false},
		{"live_denied", 5, false, true},
		{"live_recovered", 5, false, false},
		{"sharing_violation", 32, false, false},
		{"lock_violation", 33, false, false},
		{"delete_pending", 303, false, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			// Inject Windows errors from opening the listed cell version, even on Linux.
			denied := &fs.PathError{Op: "openat", Path: "4", Err: tt.code}
			var want error
			if tt.deleted {
				want = errDeleted
			} else if tt.persistent {
				want = denied
			}
			r, d := changesAsked(t)
			j := r.job()
			f := &factoryRun{stateDir: r.storeDir, store: r.store()}
			dir := f.cellDir(j, d.DecisionID)
			live := cell{Owner: "ses_1"}
			if err := f.writeVersion(dir, 3, live); err != nil {
				t.Fatal(err)
			}
			attempts := 0
			got, version, err := f.readWindowsCell(j, func() (cell, int, error) {
				attempts++
				if attempts > 1 {
					if tt.persistent {
						again := *denied
						return cell{}, 4, &again
					}
					return f.readVersion(dir)
				}
				switch tt.name {
				case "pruning":
					r.edit(func(n *state.Job) { n.Attributes[attrPruning] = "2020-01-01T00:00:00Z" })
				case "gone":
					if out := r.clean(pruneAll); len(out.Done) != 1 {
						t.Fatalf("cleanup did not delete the job: %+v", out)
					}
				case "replaced":
					if err := f.store.DeleteJob(j.ID, j.Revision); err != nil {
						t.Fatal(err)
					}
					replacement, err := f.store.CreateJob(j)
					if err != nil || replacement.Incarnation == j.Incarnation {
						t.Fatalf("job was not replaced: %q, %v", replacement.Incarnation, err)
					}
				}
				return cell{}, 4, denied
			})
			if err != want {
				t.Errorf("read error = %v, want %v", err, want)
			}
			if !tt.deleted && attempts < 2 {
				t.Errorf("read attempted %d time(s) for a live job, want another attempt", attempts)
			}
			if want == nil && (got != live || version != 4) {
				t.Errorf("read returned %+v at version %d, want %+v at version 4", got, version, live)
			}
		})
	}
}

func TestMirrorRoundsShareDeadline(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	j := r.job()
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	f.req.Job = j.ID
	var deadlines []time.Time
	latest, err := f.reconcileMirror(j, consentMirrorWait, func(j state.Job, _ string, deadline time.Time) error {
		deadlines = append(deadlines, deadline)
		if len(deadlines) == 1 {
			_, err := f.store.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
				n.Factory["feature"] = quoted("A newer revision")
				return nil
			})
			return err
		}
		return nil
	})
	if err != nil || latest.Revision == j.Revision || len(deadlines) != 2 || deadlines[0] != deadlines[1] {
		t.Fatalf("wanted two rounds with one deadline; got %v, revision %s, error %v", deadlines, latest.Revision, err)
	}
}

// A process that dies with the lock gives it back.
func TestPrivateLockSurvivesACrash(t *testing.T) {
	if dir := os.Getenv("NITM_TEST_HOLD"); dir != "" {
		release, err := holdPrivate(dir, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		os.Stdout.WriteString("held\n")
		time.Sleep(time.Minute)
		release() // kept until here: an unused lock file is closed when Go collects it
	}
	r, d := changesAsked(t)
	j := r.job()
	cmd := exec.Command(os.Args[0], "-test.run=^TestPrivateLockSurvivesACrash$")
	cmd.Env = append(os.Environ(), "NITM_TEST_HOLD="+r.storeDir)
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	if line, err := bufio.NewReader(out).ReadString('\n'); err != nil || line != "held\n" {
		t.Fatal(line, err)
	}
	defer func(was time.Duration) { privateWait = was }(privateWait)
	privateWait = 50 * time.Millisecond
	// Held: a write is not made, and a delete leaves the job whole.
	if err := r.lateWrites(j, d)["delivery"](); !errors.Is(err, errPrivateBusy) {
		t.Fatal(err)
	}
	if got, _, err := deliver(r.main, r.storeDir, []byte(r.ownRequest(d, "ses_1"))); err != nil || got.Outcome == "ok" || got.Code != "unavailable" {
		t.Fatalf("%+v %v", got, err)
	}
	if got := r.writes("src/x"); got.Decision == gateError {
		t.Fatal("a gate takes no part in this lock:", got)
	}
	got := r.clean(pruneAll)
	if len(got.Done) != 0 || len(got.Failed) != 1 {
		t.Fatalf("%+v", got)
	}
	if _, err := r.store().GetJob(fjob); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	if got := r.clean(pruneAll); len(got.Done) != 1 || len(r.traces(j)) != 0 {
		t.Fatalf("%+v %q", got, r.traces(j))
	}
}

func spawn(wg *sync.WaitGroup, run func()) {
	wg.Add(1)
	go func() {
		defer wg.Done()
		run()
	}()
}
