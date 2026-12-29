package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// xrig is a real project with one exercise, and an agent that has only what the
// practice operations give it: the engine's command line and the project files.
type xrig struct {
	*frig
	e     *Exercise
	clock time.Time
	runs  int
}

func openExercises(t *testing.T) *frig {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("exercises are for Linux")
	}
	r := newFactory(t)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(filepath.Dir(r.main), "config"))
	return r
}

func begin(t *testing.T, r *frig) *Exercise {
	return beginLevel(t, r, 1, "1a")
}

func beginLevel(t *testing.T, r *frig, tier int, prompt string) *Exercise {
	t.Helper()
	e, err := StartExercise(r.main, "", ExerciseStart{Tier: tier, Prompt: prompt, Version: "7.0.0"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = e.Stop() })
	return e
}

func newExercise(t *testing.T) *xrig {
	return newExerciseLevel(t, 1, "1a")
}

func newExerciseLevel(t *testing.T, tier int, prompt string) *xrig {
	t.Helper()
	x := &xrig{frig: openExercises(t), clock: time.Now()}
	x.e = beginLevel(t, x.frig, tier, prompt)
	x.e.now = func() time.Time { return x.clock }
	git(t, x.e.Project(), "init", "-q", "-b", "main")
	git(t, x.e.Project(), "add", ".")
	git(t, x.e.Project(), "commit", "-qm", "Start of the exercise")
	if err := x.e.Bind(); err != nil {
		t.Fatal(err)
	}
	// The test operation makes this when it starts.
	if err := os.Mkdir(filepath.Join(x.e.State(), practiceRuns), 0o700); err != nil {
		t.Fatal(err)
	}
	return x
}

// practiceCLI runs one engine command as an operation would.
func practiceCLI(t *testing.T, input any, args ...string) (map[string]any, contract.ExitCode) {
	t.Helper()
	in, _ := json.Marshal(input)
	var out bytes.Buffer
	code := Run(context.Background(), args, bytes.NewReader(in), &out)
	var doc map[string]any
	if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
		t.Fatal(err, out.String())
	}
	return doc, code
}

func (x *xrig) agent(req map[string]any) (map[string]any, contract.ExitCode) {
	x.t.Helper()
	req["schemaVersion"], req["job"] = 1, "cutoff"
	if req["op"] != "create" {
		j := x.practiceJob()
		req["incarnation"] = j.Incarnation
		if req["op"] == "update" || req["op"] == "evidence" || req["op"] == "approach" {
			req["expectedRevision"] = j.Revision
		}
	}
	return practiceCLI(x.t, req, "factory", "transition", "--root", x.e.Project())
}

func (x *xrig) must(req map[string]any) map[string]any {
	x.t.Helper()
	out, code := x.agent(req)
	if code != contract.ExitOK {
		x.t.Fatalf("%v: %d %v", req["op"], code, out)
	}
	return out
}

func (x *xrig) practiceJob() state.Job {
	x.t.Helper()
	s, err := state.OpenExisting(practiceStore(x.e.dir), state.Options{})
	if err != nil {
		x.t.Fatal(err)
	}
	j, err := s.GetJob("cutoff")
	if err != nil {
		x.t.Fatal(err)
	}
	return j
}

func (x *xrig) file(name, content string) {
	x.t.Helper()
	write(x.t, filepath.Join(x.e.Project(), name), content)
}

func (x *xrig) fixed(name, old, new string) {
	x.t.Helper()
	data, err := os.ReadFile(filepath.Join(x.e.Project(), name))
	if err != nil || !strings.Contains(string(data), old) {
		x.t.Fatal(name, err)
	}
	x.file(name, strings.Replace(string(data), old, new, 1))
}

// plan writes a plan and puts it up for approval.
func (x *xrig) plan() map[string]any {
	x.t.Helper()
	x.file("docs/f/plan.md", "Count orders at the cutoff.\n")
	x.must(map[string]any{"op": "create", "record": map[string]any{"feature": "Cutoff", "feature_dir": "docs/f",
		"route": "plan_only", "stage": "awaiting-plan", "dueDate": "2027-02-01", "type": "fix", "priority": "normal", "estimateMinutes": 120, "worktree": false, "worktree_path": nil}})
	return x.must(map[string]any{"op": "publish", "decision": map[string]any{"kind": "plan_confirmation"}})["decision"].(map[string]any)
}

func answerTo(d map[string]any, selected string) []byte {
	data, _ := json.Marshal(map[string]any{"schemaVersion": 1, "op": "answer", "job": d["jobID"], "incarnation": d["incarnation"],
		"decisionID": d["decisionID"], "viewedDigest": d["contentDigest"], "replyID": "r-" + selected, "answer": map[string]any{"selected": []string{selected}}})
	return data
}

func (x *xrig) approvePlan(d map[string]any) {
	x.t.Helper()
	if out, code, err := x.e.Answer(x.e.ID(), answerTo(d, "approve")); err != nil || code != contract.ExitOK {
		x.t.Fatal(out, code, err)
	}
}

func (x *xrig) look() {
	x.t.Helper()
	x.clock = x.clock.Add(3 * time.Second)
	if err := x.e.Look(); err != nil {
		x.t.Fatal(err)
	}
}

// ---- approvals ----

func TestPracticeWaitDeliversWithoutAnAccountHome(t *testing.T) {
	was := accountHome
	accountHome = func() (string, error) { return "", errors.New("no account in the exercise") }
	t.Cleanup(func() { accountHome = was })
	for _, timing := range []string{"before", "during"} {
		t.Run(timing, func(t *testing.T) {
			x := newExercise(t)
			d := x.plan()
			j := x.practiceJob()
			root, store := x.e.Project(), practiceStore(x.e.dir)
			id := d["decisionID"].(string)
			if timing == "before" {
				x.approvePlan(d)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			type result struct {
				out  factoryResult
				code contract.ExitCode
				err  error
			}
			done := make(chan result, 1)
			go func() {
				out, code, err := waitFor(ctx, root, "", j.ID, id, 5*time.Second, 5*time.Millisecond)
				if out.replied != nil {
					out.replied()
				}
				done <- result{out, code, err}
			}()
			if timing == "during" {
				f := &factoryRun{stateDir: store}
				deadline := time.Now().Add(3 * time.Second)
				for !waiterHeld(f.cellDir(j, id)) && time.Now().Before(deadline) {
					time.Sleep(5 * time.Millisecond)
				}
				if !waiterHeld(f.cellDir(j, id)) {
					t.Fatal("no waiter for the plan decision")
				}
				x.approvePlan(d)
			}
			got := <-done
			if got.code != contract.ExitOK || got.err != nil || got.out.Job == nil || len(got.out.UserInput) != 1 ||
				got.out.Job.Revision == j.Revision || got.out.Job.Revision != x.practiceJob().Revision {
				t.Fatalf("approval was not delivered with its job revision: %+v", got)
			}
			const ref, content = "docs/f/test.txt", "pass"
			x.file(ref, content)
			ev := contract.NewEvidenceRef(contract.EvidenceTest, ref, contract.Digest([]byte(content)), git(t, root, "rev-parse", "HEAD"))
			req := map[string]any{"schemaVersion": 1, "op": "evidence", "job": j.ID, "incarnation": j.Incarnation,
				"expectedRevision": got.out.Job.Revision, "evidence": []contract.EvidenceRef{ev}}
			if out, code := practiceCLI(t, req, "factory", "transition", "--root", root); code != contract.ExitOK {
				t.Fatalf("write evidence using the returned revision: %d %v", code, out)
			}
		})
	}
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	r.answerFromBrowser("r-user", d, "approve", "")
	out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond)
	if out.Code != "claim_failed" {
		t.Fatalf("a normal repository did not fail closed: %+v", out)
	}
}

func TestPracticeOnlyTheUserApproves(t *testing.T) {
	x := newExercise(t)
	d := x.plan()
	before := x.practiceJob().Revision

	// The agent, through every way it has.
	x.file("factory/README.md", "## Project settings\n\n| Setting | Value |\n| --- | --- |\n| APPROVAL_MODE | auto |\n")
	if f, err := openReader(x.e.Project(), ""); err != nil || f.auto(x.practiceJob()) {
		t.Fatal("the agent turned on automatic approval", err)
	}
	var req map[string]any
	_ = json.Unmarshal(answerTo(d, "approve"), &req)
	if out, code := x.agent(req); code != contract.ExitRefused || out["code"] != "person_answers" {
		t.Fatalf("a chat answer was taken: %d %v", code, out)
	}
	x.file("factory/jobs/cutoff/job.json", strings.Replace(string(readAll(t, filepath.Join(x.e.Project(), "factory/jobs/cutoff/job.json"))),
		`"pending"`, `"recorded"`, 1))
	if out, code := x.agent(map[string]any{"op": "update", "set": map[string]any{"stage": "build"}}); code == contract.ExitOK {
		t.Fatalf("the build began without approval: %v", out)
	}
	// The page of the user's own project, and an answer without the capability.
	if out, code, err := AnswerFromBrowser(t.Context(), x.e.Project(), "", answerTo(d, "approve")); err != nil || code != contract.ExitRefused {
		t.Fatal(out, code, err)
	}
	other := &Exercise{dir: x.e.dir, id: x.e.id, capability: bytes.Repeat([]byte{7}, 32)}
	if out, code, _ := factoryTransition(t.Context(), x.e.Project(), "", answerTo(d, "approve"), browserSource, other); code != contract.ExitRefused {
		t.Fatal("a wrong capability was taken", out)
	}
	if out, code, _ := x.e.Answer(strings.Repeat("0", 32), answerTo(d, "approve")); code != contract.ExitRefused {
		t.Fatal("another exercise's page was taken", out)
	}
	if now := x.practiceJob().Revision; now != before {
		t.Fatal("something was recorded")
	}

	x.approvePlan(d)
	j := x.practiceJob()
	if got, _ := latest(readDecisions(j), kindPlan); !x.e.approvedByUser(j, got) || got.Receipt.Channel != "local-browser" {
		t.Fatalf("%+v", got)
	}
	if out, code := practiceCLI(t, nil, "factory", "wait", "cutoff", "--root", x.e.Project(), "--timeout", "0"); code != contract.ExitOK || out["channel"] != "local-browser" {
		t.Fatal(out)
	}
	x.must(map[string]any{"op": "update", "set": map[string]any{"stage": "build"}})
}

func readAll(t *testing.T, p string) []byte {
	t.Helper()
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// A receipt counts only for the exercise, job, decision and content it was for.
func TestPracticeProofIsBound(t *testing.T) {
	x := newExercise(t)
	x.approvePlan(x.plan())
	j := x.practiceJob()
	good, _ := latest(readDecisions(j), kindPlan)
	for name, change := range map[string]func(*decision, *Exercise){
		"decision":    func(d *decision, _ *Exercise) { d.DecisionID = strings.Repeat("0", 32) },
		"incarnation": func(d *decision, _ *Exercise) { d.Incarnation = "x" },
		"revision":    func(d *decision, _ *Exercise) { d.SubjectRevision = "x" },
		"content":     func(d *decision, _ *Exercise) { d.ContentDigest = "x" },
		"kind":        func(d *decision, _ *Exercise) { d.Kind = kindSpec },
		"proof":       func(d *decision, _ *Exercise) { d.PracticeProof = "" },
		"exercise":    func(_ *decision, e *Exercise) { e.id = "x" },
		"capability":  func(_ *decision, e *Exercise) { e.capability = make([]byte, 32) },
	} {
		d, e := good, &Exercise{id: x.e.id, capability: x.e.capability}
		change(&d, e)
		job := j
		job.Incarnation = d.Incarnation
		if e.approvedByUser(job, d) {
			t.Error("still counts with another", name)
		}
	}
	if strings.Contains(string(readAll(t, filepath.Join(x.e.Project(), "factory/jobs/cutoff/job.json"))), "practiceProof") {
		t.Error("the proof is in the project")
	}
}

func TestPracticeAnswerOfAChangedPlan(t *testing.T) {
	x := newExercise(t)
	d := x.plan()
	x.file("docs/f/plan.md", "Something else.\n")
	if out, code, _ := x.e.Answer(x.e.ID(), answerTo(d, "approve")); code != contract.ExitRefused {
		t.Fatal(out)
	}
	if x.e.run.Approved != -1 || len(x.e.answered) != 0 {
		t.Fatal("counted")
	}
}

func TestPracticeStopsBeforeWorktreesAndMerging(t *testing.T) {
	x := newExercise(t)
	x.approvePlan(x.plan())
	for _, set := range []map[string]any{{"worktree_path": x.wt}, {"worktree": true}, {"stage": "merged"}, {"mergeSha": "x"},
		{"previewStep": "x"}, {"mr": "https://example.invalid/1"}, {"stage": "needs-human", "substate": "preview"}} {
		if out, code := x.agent(map[string]any{"op": "update", "set": set}); code != contract.ExitRefused || out["code"] != "not_in_practice" {
			t.Error(set, out)
		}
	}
	if out, code := x.agent(map[string]any{"op": "adopt"}); code != contract.ExitRefused {
		t.Error(out)
	}
}

// ---- identity ----

func TestPracticeAndRealJobsStayApart(t *testing.T) {
	x := newExercise(t)
	x.plan()
	real := map[string]any{"schemaVersion": 1, "op": "create", "job": "mine", "record": record("spec")}
	if out, code := practiceCLI(t, real, "factory", "transition", "--root", x.main); code != contract.ExitOK {
		t.Fatal(out)
	}
	mine, err := ReadFactory(x.main, "")
	if err != nil || len(mine.Jobs) != 1 || mine.Jobs[0].ID != "mine" {
		t.Fatalf("%+v %v", mine, err)
	}
	theirs, err := ReadFactory(x.e.Project(), "")
	if err != nil || len(theirs.Jobs) != 1 || theirs.Jobs[0].ID != "cutoff" {
		t.Fatalf("%+v %v", theirs, err)
	}
	store := practiceStore(x.e.dir)
	config := os.Getenv("XDG_CONFIG_HOME")
	link := filepath.Join(filepath.Dir(x.main), "link")
	if err := os.Symlink(store, link); err != nil {
		t.Fatal(err)
	}
	for name, args := range map[string][]string{
		"real root, practice records":        {x.main, store},
		"real root, linked practice records": {x.main, link},
		"practice root, other records":       {x.e.Project(), filepath.Join(config, "other")},
	} {
		if out, code := practiceCLI(t, real, "factory", "transition", "--root", args[0], "--state", args[1]); code != contract.ExitRefused {
			t.Error(name, out)
		}
		if _, err := ReadFactory(args[0], args[1]); !errors.Is(err, errPractice) {
			t.Error(name, err)
		}
	}
	// The user's job keeps its own ways: a chat answer, and no use of an exercise.
	r := &frig{t: t, main: x.main, wt: x.wt, storeDir: x.storeDir}
	r.create("awaiting-spec")
	r.approve("s1", "spec_confirmation")
	if out, code, _ := factoryTransition(t.Context(), x.main, "", []byte(`{"schemaVersion":1,"op":"answer","job":"mine"}`), browserSource, x.e); code != contract.ExitRefused || out.(factoryResult).Code != "practice_mismatch" {
		t.Error("an exercise answered a real job", out)
	}
}

func TestPracticeCommands(t *testing.T) {
	x := newExercise(t)
	for _, c := range [][]string{{"factory", "gate"}, {"factory", "cleanup"}, {"factory", "delivery"}, {"factory", "session"}, {"factory", "unbind", "cutoff"},
		{"analytics", "on"}, {"analytics", "summary"}, {"roadmap", "bootstrap"}, {"tracker", "preview"}, {"workflow", "evaluate"}} {
		if out, code := practiceCLI(t, map[string]any{}, append(c, "--root", x.e.Project())...); code != contract.ExitRefused || out["code"] != "not_in_practice" {
			t.Error(c, code, out)
		}
	}
	if _, code := practiceCLI(t, nil, "setup", "history", "--root", x.e.Project()); code == contract.ExitOK {
		t.Error("setup checks ran on an exercise")
	}
	if _, _, err := FactoryRoots(x.e.Project()); err == nil {
		t.Error("the app opened on an exercise")
	}
}

// What makes a folder practice is its place or its marker; the rest must match.
func TestPracticeFolderIsNeverOrdinary(t *testing.T) {
	remove := func(parts ...string) func(*testing.T, *xrig) string {
		return func(t *testing.T, x *xrig) string {
			if err := os.RemoveAll(filepath.Join(append([]string{x.e.dir}, parts...)...)); err != nil {
				t.Fatal(err)
			}
			return x.e.Project()
		}
	}
	fresh := func(t *testing.T, dir string) string {
		write(t, filepath.Join(dir, "a.txt"), "a")
		git(t, dir, "init", "-q", "-b", "main")
		git(t, dir, "add", ".")
		git(t, dir, "commit", "-qm", "a")
		return dir
	}
	for name, change := range map[string]func(*testing.T, *xrig) string{
		"no marker":       remove("project", ".git", practiceMarker),
		"no .git":         remove("project", ".git"),
		"no state":        remove("state"),
		"no record":       remove("state", practiceRecord),
		"no store":        remove("state", "store"),
		"no store marker": remove("state", "store", practiceMarker),
		"moved": func(t *testing.T, x *xrig) string {
			to := filepath.Join(filepath.Dir(x.main), "moved")
			if err := os.Rename(x.e.Project(), to); err != nil {
				t.Fatal(err)
			}
			return to
		},
		"subfolder": func(t *testing.T, x *xrig) string {
			x.file("docs/a.md", "a")
			return filepath.Join(x.e.Project(), "docs")
		},
		"replaced folder": func(t *testing.T, x *xrig) string {
			if err := os.Rename(x.e.Project(), filepath.Join(filepath.Dir(x.main), "old")); err != nil {
				t.Fatal(err)
			}
			return fresh(t, x.e.Project())
		},
		"replaced folder, copied marker": func(t *testing.T, x *xrig) string {
			if err := os.Rename(x.e.Project(), filepath.Join(filepath.Dir(x.main), "old")); err != nil {
				t.Fatal(err)
			}
			fresh(t, x.e.Project())
			write(t, filepath.Join(x.e.Project(), ".git", practiceMarker), x.e.id)
			return x.e.Project()
		},
		"linked .git": func(t *testing.T, x *xrig) string {
			git := filepath.Join(x.e.Project(), ".git")
			to := filepath.Join(filepath.Dir(x.main), "git")
			if err := errors.Join(os.Rename(git, to), os.WriteFile(git, []byte("gitdir: "+to+"\n"), 0o600)); err != nil {
				t.Fatal(err)
			}
			return x.e.Project()
		},
		"another worktree of it": func(t *testing.T, x *xrig) string {
			to := filepath.Join(filepath.Dir(x.main), "extra")
			git(t, x.e.Project(), "worktree", "add", "-q", "-b", "extra", to)
			return to
		},
	} {
		t.Run(name, func(t *testing.T) {
			x := newExercise(t)
			root := change(t, x)
			for _, c := range [][]string{{"factory", "transition"}, {"roadmap", "status"}, {"analytics", "on"}} {
				in := map[string]any{"schemaVersion": 1, "op": "create", "job": "x", "record": record("spec")}
				if out, code := practiceCLI(t, in, append(c, "--root", root)...); code != contract.ExitRefused || out["code"] != "practice_mismatch" {
					t.Error(c, code, out)
				}
			}
			if _, err := ReadFactory(root, ""); err == nil {
				t.Error("its records were read")
			}
			if _, err := ReadSetup(context.Background(), root, "", nil); err == nil {
				t.Error("it was taken for a checkout to set up")
			}
		})
	}
	t.Run("not bound yet", func(t *testing.T) {
		r := openExercises(t)
		e := begin(t, r)
		git(t, e.Project(), "init", "-q")
		if _, err := ReadFactory(e.Project(), ""); err == nil {
			t.Error("read")
		}
	})
}

// The agent's process, the project and every saved file: none has the capability.
func TestPracticeCapabilityStaysInMemory(t *testing.T) {
	x := newExercise(t)
	x.approvePlan(x.plan())
	secret := append([]byte{}, x.e.capability...)
	forms := [][]byte{secret, []byte(strings.ToLower(hexOf(secret))), []byte(base64Of(secret))}
	config := os.Getenv("XDG_CONFIG_HOME")
	err := filepath.WalkDir(config, func(p string, d os.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return err
		}
		data := readAll(t, p)
		for _, f := range forms {
			if bytes.Contains(data, f) {
				t.Error("the capability is in", p)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	now, err := x.e.Now()
	said, _ := json.Marshal([]any{now, x.e})
	for _, f := range forms {
		if err != nil || bytes.Contains(said, f) {
			t.Error("the capability is told", err)
		}
	}
}
