package engine

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/continuation"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func scenarioEngine(t *testing.T) string {
	t.Helper()
	binary := filepath.Join(t.TempDir(), "nitm")
	if runtime.GOOS == "windows" {
		binary += ".exe"
	}
	if out, err := exec.Command("go", "build", "-o", binary, "../../cmd/nitm").CombinedOutput(); err != nil {
		t.Fatalf("build nitm: %v: %s", err, out)
	}
	return binary
}

func scenarioResume(t *testing.T, binary, root, dir, progress string, want int) (contract.Decision, []byte) {
	t.Helper()
	cmd := exec.Command(binary, "ci", "resume", "--root", root, "--state", dir)
	cmd.Stdin = strings.NewReader(`{"schemaVersion":1,"command":"resume","job":"demo","repository":"example/repo","workflow":` + progress + `}`)
	out, err := cmd.Output()
	exit := 0
	if e, ok := err.(*exec.ExitError); ok {
		exit = e.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	var got contract.Decision
	if exit != want || len(out) > 64<<10 || json.Unmarshal(out, &got) != nil || got.Validate() != nil {
		t.Fatalf("exit %d, want %d, %d bytes: %.400s (%v)", exit, want, len(out), out, err)
	}
	return got, out
}

func TestScenario0906ResumeDecisionAfterHistoryGrowth(t *testing.T) {
	binary := scenarioEngine(t)
	root, dir := t.TempDir(), t.TempDir()
	ref, err := continuation.Start(dir, continuation.Identity{Job: "demo", Route: contract.RouteSuppliedTask, Mode: "factory"})
	if err != nil {
		t.Fatal(err)
	}
	s, err := state.OpenExisting(dir, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	job, err := s.GetJob(ref.ID)
	if err != nil {
		t.Fatal(err)
	}
	intent := contract.ActionIntent{Kind: contract.ActionCreatePR, Repository: "example/repo", Revision: "abc123", Job: job.ID, Destination: "main"}
	if _, _, err := s.RecordIntent(intent); err != nil {
		t.Fatal(err)
	}
	if _, err := s.BeginAttempt(intent.ID()); err != nil {
		t.Fatal(err)
	}
	check := func() []contract.Decision {
		t.Helper()
		var ds []contract.Decision
		for _, c := range []struct {
			progress, action string
			kind             contract.BlockerKind
			code             int
		}{
			{`{"intakeRevision":"i","assessmentRevision":"i"}`, "build", contract.BlockerExternalPrerequisite, 2},
			{`{"intakeRevision":"i","assessmentRevision":"i","uncertain":true}`, "clarify_and_classify", contract.BlockerHumanDecision, 3},
		} {
			d, out := scenarioResume(t, binary, root, dir, c.progress, c.code)
			if d.Job != job.Ref() || len(d.Blockers) == 0 || d.Blockers[0].Kind != c.kind ||
				len(d.NextActions) == 0 || d.NextActions[0].Name != c.action || bytes.Contains(out, []byte("historical-marker")) {
				t.Fatalf("unexpected bounded decision: %s", out)
			}
			// Only the exact persisted revision should differ after the growth.
			d.Job.Revision = ""
			ds = append(ds, d)
		}
		return ds
	}
	before := check()
	for i := 0; i < 160; i++ {
		job, err = s.UpdateJob(job.ID, job.Revision, func(j *state.Job) error {
			j.Attributes["fixture.history"] = fmt.Sprintf("historical-marker-%d-%s", i, strings.Repeat("h", 480))
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	job, err = s.UpdateJob(job.ID, job.Revision, func(j *state.Job) error {
		delete(j.Attributes, "fixture.history")
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if after := check(); !reflect.DeepEqual(before, after) {
		t.Fatalf("history changed decisions:\nbefore: %+v\nafter: %+v", before, after)
	}
}

func TestScenario1605ResumeRefusesUnknownV7RecordSchema(t *testing.T) {
	binary := scenarioEngine(t)
	for _, name := range []string{"envelope", "job", "job-with-future-field"} {
		t.Run(name, func(t *testing.T) {
			root, dir := t.TempDir(), t.TempDir()
			if _, err := continuation.Start(dir, continuation.Identity{Job: "demo", Route: contract.RouteSuppliedTask, Mode: "factory"}); err != nil {
				t.Fatal(err)
			}
			const progress = `{"intakeRevision":"i","assessmentRevision":"i"}`
			scenarioResume(t, binary, root, dir, progress, 0)
			futureScenarioRecord(t, filepath.Join(dir, "jobs", "demo"), name)
			before, project := tree(t, dir), tree(t, root)
			d, _ := scenarioResume(t, binary, root, dir, progress, 1)
			if len(d.Blockers) == 0 || d.Blockers[0].ID != "job_unreadable" || !strings.Contains(d.Blockers[0].Message, "demo was written by another toolkit version") {
				t.Fatalf("wrong refusal: %+v", d)
			}
			sameTree(t, before, tree(t, dir))
			sameTree(t, project, tree(t, root))
		})
	}
}

func futureScenarioRecord(t *testing.T, jobDir, variant string) {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(jobDir, "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("want a job record: %v %v", files, err)
	}
	latest := files[len(files)-1]
	data, err := os.ReadFile(latest)
	if err != nil {
		t.Fatal(err)
	}
	var record map[string]json.RawMessage
	if err := json.Unmarshal(data, &record); err != nil {
		t.Fatal(err)
	}
	future := json.RawMessage(`99`)
	if variant != "envelope" {
		var job map[string]json.RawMessage
		if err := json.Unmarshal(record["record"], &job); err != nil {
			t.Fatal(err)
		}
		job["schemaVersion"] = future
		if variant == "job-with-future-field" {
			job["futureField"] = json.RawMessage(`true`)
		}
		record["record"], err = json.Marshal(job)
		if err != nil {
			t.Fatal(err)
		}
		record["digest"], _ = json.Marshal(contract.Digest(record["record"]))
	} else {
		record["schemaVersion"] = future
	}
	data, err = json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(latest, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestScenario1605IncompatibleJobDoesNotBlockNeighbors(t *testing.T) {
	home, previous := t.TempDir(), accountHome
	accountHome = func() (string, error) { return home, nil }
	t.Cleanup(func() { accountHome = previous })

	r := newFactory(t)
	repo, err := findRepo(r.main)
	if err != nil {
		t.Fatal(err)
	}
	if r.storeDir, err = factoryStateDir(repo, ""); err != nil {
		t.Fatal(err)
	}
	r.create("spec")
	r.set(map[string]any{"stage": "awaiting-spec"})
	pending := r.publish("spec_confirmation")
	r.jobNamed("merged", "merged")
	foreign := r.jobNamed("future", "merged")
	r.boundTo("ses_future", foreign.ID)
	foreignPrivate := filepath.Join(r.storeDir, "jobs", foreign.ID)
	foreignMirror := filepath.Join(r.main, "factory/jobs", foreign.ID)
	futureScenarioRecord(t, foreignPrivate, "job-with-future-field")
	before, mirror := tree(t, foreignPrivate), tree(t, foreignMirror)

	s := r.store()
	if _, err := s.GetJob(foreign.ID); !errors.Is(err, contract.ErrUnsupportedVersion) {
		t.Fatalf("get incompatible job: %v", err)
	}
	if err := s.DeleteJob(foreign.ID, foreign.Revision); !errors.Is(err, contract.ErrUnsupportedVersion) {
		t.Fatalf("delete incompatible job: %v", err)
	}
	jobs, err := s.ListJobs()
	if err != nil || len(jobs) != 2 || jobs[0].ID != fjob || jobs[1].ID != "merged" {
		t.Fatalf("list: %+v %v", jobs, err)
	}
	report, err := s.Recover()
	if err != nil || len(report.Corrupt) != 0 || !reflect.DeepEqual(report.Incompatible, []string{foreign.ID}) {
		t.Fatalf("recovery: %+v %v", report, err)
	}
	view, err := ReadFactory(r.main, r.storeDir)
	if err != nil || len(view.Jobs) != 2 || len(view.Unadopted) != 0 ||
		len(view.Jobs[0].Pending) != 1 || view.Jobs[0].Pending[0].DecisionID != pending.DecisionID ||
		!reflect.DeepEqual(view.Problems, []string{"job future was written by another toolkit version; it was left unchanged"}) {
		t.Fatalf("app view / Needs you: %+v %v", view, err)
	}
	for _, op := range []string{"resume", "adopt"} {
		out, code := r.as(r.main, map[string]any{"op": op, "job": foreign.ID})
		if code != contract.ExitFailure || !strings.Contains(out.Error, "written by another toolkit version") {
			t.Fatalf("%s: %d %+v", op, code, out)
		}
	}
	refusedReply(t, r.writes("src/needs-spec-confirmation"))
	request, _ := json.Marshal(gateRequest{SchemaVersion: 1, SessionID: "ses_future", Action: "binding", Paths: []string{}})
	got, _ := gate(r.main, r.storeDir, request)
	if got.Decision != gateError || !strings.Contains(got.Next, "future was written by another toolkit version") {
		t.Fatalf("incompatible hook: %+v", got)
	}
	// Autonomous status uses the same pending decision with the same job, and
	// also explains why the other one is absent from the list.
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	if err := f.storeConsent(&consents{Run: &autonomousRun{Request: "test", Store: f.runStore(), StartedAt: now, Until: now.Add(time.Hour)}}); err != nil {
		t.Fatal(err)
	}
	var status bytes.Buffer
	if code := Run(t.Context(), []string{"factory", "autonomous", "status", "--root", r.main}, strings.NewReader(""), &status); code != contract.ExitOK ||
		!strings.Contains(status.String(), `"active":true`) || !strings.Contains(status.String(), "future was written by another toolkit version") {
		t.Fatalf("autonomous status: %d %s", code, &status)
	}
	for _, opts := range []CleanupOptions{archiveAll, pruneAll} {
		p := r.preview(opts)
		if planned(p) != "merged" || len(p.Skipped) == 0 || p.Skipped[0].ID != foreign.ID ||
			p.Skipped[0].Reason != "written by another toolkit version" {
			t.Fatalf("cleanup plan: %+v", p)
		}
		if got := r.clean(opts); !reflect.DeepEqual(got.Done, []string{"merged"}) || len(got.Failed) != 0 {
			t.Fatalf("cleanup: %+v", got)
		}
	}
	sameTree(t, before, tree(t, foreignPrivate))
	sameTree(t, mirror, tree(t, foreignMirror))
}
