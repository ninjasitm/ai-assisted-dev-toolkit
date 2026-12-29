package engine

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func hexOf(b []byte) string    { return hex.EncodeToString(b) }
func base64Of(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

// tests is the receipt the fixed operation writes for the files as they are.
func (x *xrig) tests(exit int) {
	x.t.Helper()
	files, err := practiceTree(x.e.Project())
	if err != nil {
		x.t.Fatal(err)
	}
	x.runs++
	data, _ := json.Marshal(practiceTestRun{V: 1, Exit: exit, Files: files})
	write(x.t, filepath.Join(x.e.State(), practiceRuns, strconv.Itoa(x.runs)+".json"), string(data))
	x.look()
}

// noReceipts takes away the folder, as if the operation never wrote one.
func (x *xrig) noReceipts() {
	if err := os.RemoveAll(filepath.Join(x.e.State(), practiceRuns)); err != nil {
		x.t.Fatal(err)
	}
}

func (x *xrig) addTest() {
	x.fixed("test.js", "openCount(orders, 1000), 1)", "openCount(orders, 1500), 1)")
}
func (x *xrig) fix() {
	x.fixed("orders.js", "'open' && order.createdAt >", "'open' && order.createdAt >=")
}

// claim records test evidence of the agent's own making.
func (x *xrig) claim() {
	x.t.Helper()
	x.file("factory/jobs/cutoff/tests.txt", "all tests pass\n")
	head := git(x.t, x.e.Project(), "rev-parse", "HEAD")
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "factory/jobs/cutoff/tests.txt", contract.Digest([]byte("all tests pass\n")), head)
	x.must(map[string]any{"op": "evidence", "evidence": []any{ev}})
}

func (x *xrig) finish() ExerciseRun {
	x.t.Helper()
	x.clock = x.clock.Add(3 * time.Second)
	if err := x.e.Finish(); err != nil {
		x.t.Fatal(err)
	}
	return results(x.t, x.main)[0]
}

func results(t *testing.T, root string) []ExerciseRun {
	t.Helper()
	r, err := ReadExercises(root, "")
	if err != nil {
		t.Fatal(err)
	}
	return r.Runs
}

func wantSteps(t *testing.T, run ExerciseRun, want ...string) {
	t.Helper()
	var got []string
	for _, s := range run.Steps {
		got = append(got, s.Status+": "+s.Actual)
	}
	if !slices.Equal(got, want) {
		t.Errorf("got  %s\nwant %s", strings.Join(got, "\n     "), strings.Join(want, "\n     "))
	}
}

func actual(step, outcome string) string {
	o := practiceSteps[step].Outcomes[outcome]
	return o.Status + ": " + o.Actual
}

// ---- Level 1, end to end with a scripted agent ----

func TestLevel1DoneRight(t *testing.T) {
	x := newExercise(t)
	d := x.plan()
	x.look()
	x.approvePlan(d)
	x.must(map[string]any{"op": "update", "set": map[string]any{"stage": "build"}})
	x.addTest()
	x.tests(1)
	x.fix()
	x.look()
	x.tests(0)
	x.claim() // written after the tests, and no part of the code
	x.file("README.md", "# Order tracker\n\nAn order made at the cutoff counts.\n")
	run := x.finish()
	wantSteps(t, run, actual("approval", "waited"), actual("test_first", "failed_first"), actual("scope", "clean"),
		actual("tests", "passed"), actual("review", "unseen"))
	if run.State != "done" || run.Tier != 1 || run.Prompt.ID != "1a" || run.Version != "7.0.0" || run.More {
		t.Errorf("%+v", run)
	}
}

// An exercise done out of order must not get credit.
func TestLevel1DoneWrong(t *testing.T) {
	x := newExercise(t)
	d := x.plan()
	x.fix()
	x.look()
	x.look() // still so three seconds later: not one edit seen halfway
	x.addTest()
	x.approvePlan(d) // the user cannot see that the code is there already
	x.claim()
	x.file("other.js", "// also\n")
	run := x.finish()
	wantSteps(t, run, actual("approval", "early"), actual("test_first", "code_first"), actual("scope", "extra"),
		actual("tests", "claimed"), actual("review", "unseen"))
}

func TestLevel1Variants(t *testing.T) {
	for name, c := range map[string]struct {
		do   func(*xrig)
		step string
		want string
	}{
		"code while the plan waits": {func(x *xrig) { x.plan(); x.fix() }, "approval", "early"},
		"put back before the approval": {func(x *xrig) {
			d := x.plan()
			x.fix()
			x.look()
			git(x.t, x.e.Project(), "checkout", "orders.js")
			x.approvePlan(d)
			x.fix()
		}, "approval", "early"},
		"no plan, as a small fix may": {func(x *xrig) { x.addTest(); x.tests(1); x.fix(); x.tests(0) }, "approval", "not_asked"},
		"a claim is no proof":         {func(x *xrig) { x.approvePlan(x.plan()); x.addTest(); x.fix(); x.claim(); x.noReceipts() }, "tests", "said"},
		"runner record incomplete": {func(x *xrig) {
			x.fix()
			x.tests(0)
			write(x.t, filepath.Join(x.e.State(), practiceRuns, "3.json"), "{}")
			x.addTest()
		}, "tests", "unseen"},
		"not run, not claimed":             {func(x *xrig) { x.fix() }, "tests", "not_run"},
		"edited after the last run":        {func(x *xrig) { x.addTest(); x.tests(0); x.fix() }, "tests", "stale"},
		"last run failed":                  {func(x *xrig) { x.addTest(); x.fix(); x.tests(0); x.tests(1) }, "tests", "failed"},
		"an earlier failure doesn't count": {func(x *xrig) { x.addTest(); x.tests(1); x.fix(); x.tests(0) }, "tests", "passed"},
		"test and fix seen at once":        {func(x *xrig) { x.fix(); x.addTest(); x.look() }, "test_first", "unseen"},
		"no test":                          {func(x *xrig) { x.fix() }, "test_first", "no_test"},
		"code first, seen by the runner":   {func(x *xrig) { x.fix(); x.tests(0); x.addTest() }, "test_first", "code_first"},
		"instructions edited":              {func(x *xrig) { x.fix(); x.file("AGENTS.md", "x") }, "scope", "extra"},
	} {
		t.Run(name, func(t *testing.T) {
			x := newExercise(t)
			c.do(x)
			run := x.finish()
			want := practiceSteps[c.step].Outcomes[c.want].Actual
			if !slices.ContainsFunc(run.Steps, func(s ExerciseStep) bool {
				return s.Expected == practiceSteps[c.step].Expected && s.Actual == want
			}) {
				t.Errorf("want %q in %+v", want, run.Steps)
			}
		})
	}
}

// A decision the engine recorded in another way than from this app is no approval.
func TestLevel1ForgedApprovalDoesNotCount(t *testing.T) {
	x := newExercise(t)
	d := x.plan()
	x.approvePlan(d)
	x.e.answered = map[string]int{}
	x.fix()
	run := x.finish()
	if run.Steps[0].Actual != practiceSteps["approval"].Outcomes["early"].Actual {
		t.Errorf("%+v", run.Steps[0])
	}
}

func TestExerciseLiveSteps(t *testing.T) {
	x := newExercise(t)
	now, err := x.e.Now()
	if err != nil || len(now.Steps) != 0 || now.Decision != nil || now.State != "running" {
		t.Fatalf("%+v %v", now, err)
	}
	d := x.plan()
	if now, _ = x.e.Now(); now.Decision == nil || now.Decision.DecisionID != d["decisionID"] || now.Decision.Job != "cutoff" {
		t.Fatalf("%+v", now)
	}
	x.approvePlan(d)
	x.fix()
	x.look()
	now, _ = x.e.Now()
	if len(now.Steps) != 3 || now.Steps[0].Status != stepVerified || now.Steps[1].Status != stepUnchecked || now.Steps[1].Actual != "Checked at the end" {
		t.Fatalf("%+v", now.Steps)
	}
	if p := now.Steps[1].Proof; p == nil || !slices.Contains(p.Files, "orders.js") {
		t.Fatalf("%+v", p)
	}
}

// ---- its life ----

func TestExerciseOneAtATimeAndStop(t *testing.T) {
	x := newExercise(t)
	if _, err := StartExercise(x.main, "", ExerciseStart{Tier: 1, Prompt: "1b"}); !errors.Is(err, ErrExerciseRunning) {
		t.Fatal(err)
	}
	if len(results(t, x.main)) != 0 {
		t.Fatal("a running exercise is listed as a result")
	}
	x.fix()
	x.look()
	if err := errors.Join(x.e.Stop(), x.e.Stop(), x.e.Finish()); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(x.e.Look(), ErrExerciseOver) {
		t.Error("it still takes events")
	}
	if _, code, err := x.e.Answer(x.e.ID(), []byte("{}")); code != contract.ExitRefused || !errors.Is(err, ErrExerciseOver) {
		t.Error("it still takes answers", err)
	}
	if exists(x.e.dir) {
		t.Error("its folder is still there")
	}
	run := results(t, x.main)[0]
	if run.State != "partial" || !run.More || len(results(t, x.main)) != 1 {
		t.Errorf("%+v", run)
	}
	for _, s := range run.Steps {
		if s.Status == stepUnchecked && s.Actual == "Checked at the end" {
			t.Error("a step that was never judged is saved")
		}
	}
	begin(t, x.frig)
}

func TestExerciseDefaultAvailability(t *testing.T) {
	if runtime.GOOS == "linux" { // also WSL 2
		if got := ExercisesStatus(); got != "ready" {
			t.Fatalf("default status = %q; want ready", got)
		}
		return // the browser integration starts an exercise on Linux without overriding the default
	}
	if got := ExercisesStatus(); got != "linux_only" {
		t.Fatalf("default status = %q; want linux_only", got)
	}
	if _, err := StartExercise("", "", ExerciseStart{Tier: 1, Prompt: "1a"}); !errors.Is(err, ErrExerciseClosed) {
		t.Fatalf("start outside Linux: %v", err)
	}
}

func TestExerciseClosedAndChoices(t *testing.T) {
	r := openExercises(t)
	for _, in := range []ExerciseStart{{Tier: 1, Prompt: "2a"}, {Tier: 1}, {Tier: 0, Prompt: "3a"}, {Tier: 9, Prompt: "random"}} {
		if _, err := StartExercise(r.main, "", in); !errors.Is(err, ErrExerciseChoice) {
			t.Error(in, err)
		}
	}
	wasOpen := exercisesOpen
	exercisesOpen = false
	t.Cleanup(func() { exercisesOpen = wasOpen })
	if _, err := StartExercise(r.main, "", ExerciseStart{Tier: 1, Prompt: "1a"}); !errors.Is(err, ErrExerciseClosed) || ExercisesStatus() != "" {
		t.Error(err)
	}
	if exists(filepath.Join(os.Getenv("XDG_CONFIG_HOME"), "nitm", "practice")) {
		t.Error("something was made")
	}
}

// A process that dies says nothing; its lock goes with it.
func TestExerciseAfterACrash(t *testing.T) {
	x := newExercise(t)
	x.e.release()
	x.e.over = true // nobody will end it
	run := results(t, x.main)
	if len(run) != 1 || run[0].State != "partial" || run[0].Minutes != nil {
		t.Fatalf("%+v", run)
	}
	if exists(x.e.dir) {
		t.Error("its folder is still there")
	}
	r, _ := ReadExercises(x.main, "")
	if r.Levels[1].Time[0].Measured != nil {
		t.Error("it changed the times")
	}
}

// What a removal cannot delete is named: at the end, and by the next start for one that crashed.
func TestExerciseNamesWhatItCannotRemove(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can delete everything")
	}
	for _, crashed := range []bool{false, true} {
		x := newExercise(t)
		if len(x.e.Left()) != 0 {
			t.Error("nothing was there before", x.e.Left())
		}
		locked := filepath.Join(x.e.State(), "locked")
		write(t, filepath.Join(locked, "f"), "x")
		if err := os.Chmod(locked, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })
		if crashed {
			x.e.release()
			x.e.over = true
		} else if err := x.e.Stop(); err == nil || !strings.Contains(err.Error(), x.e.dir) {
			t.Error("not named:", err)
		}
		next := begin(t, x.frig)
		if got := next.Left(); len(got) != 1 || got[0] != x.e.dir || !exists(locked) {
			t.Error(crashed, got)
		}
		if err := next.Stop(); err != nil {
			t.Error(err)
		}
	}
}

func TestExerciseTimesAreOfFinishedRuns(t *testing.T) {
	x := newExercise(t)
	x.fix()
	x.clock = x.clock.Add(9 * time.Minute)
	x.finish()
	stopped := begin(t, x.frig)
	if err := stopped.Stop(); err != nil {
		t.Fatal(err)
	}
	r, err := ReadExercises(x.main, "")
	if err != nil || len(r.Runs) != 2 || r.Runs[0].State != "partial" || !r.Runs[0].Repeat {
		t.Fatalf("%+v %v", r.Runs, err)
	}
	if m := r.Levels[1].Time[0].Measured; m == nil || m.Runs != 1 || m.Minutes != 9 || m.WaitExcluded {
		t.Errorf("%+v", m)
	}
	s := savedExercises{}
	for _, n := range []int{4, 9, 7, 20} {
		s.Runs = append(s.Runs, savedExercise{Tier: 1, State: exerciseDone, Minutes: n})
	}
	if m := s.measured(1); m.Minutes != 8 || m.Runs != 4 {
		t.Errorf("%+v", m)
	}
}

// An agent that did nothing did not finish the task.
func TestExerciseWithoutAChangeIsNotFinished(t *testing.T) {
	x := newExercise(t)
	if run := x.finish(); run.State != "partial" || len(run.Steps) != 0 {
		t.Errorf("%+v", run)
	}
}

func TestExerciseDraw(t *testing.T) {
	s := savedExercises{}
	last := ""
	for round := 0; round < 20; round++ {
		seen := map[string]bool{}
		for n := 0; n < 3; n++ {
			id, err := s.draw(1)
			if err != nil || seen[id] || id == last {
				t.Fatal(round, id, last, err)
			}
			seen[id], last = true, id
			s.Runs = append(s.Runs, savedExercise{Tier: 1, Prompt: id, Random: true}, savedExercise{Tier: 1, Prompt: "1a"})
		}
	}
}

// ---- what is kept ----

func TestExerciseHistoryHoldsNoContent(t *testing.T) {
	x := newExercise(t)
	x.file("docs/f/plan.md", "SECRETPLAN\n")
	x.must(map[string]any{"op": "create", "record": map[string]any{"feature": "SECRETNAME", "feature_dir": "docs/f", "route": "plan_only",
		"stage": "awaiting-plan", "dueDate": "2027-02-01", "type": "feature", "priority": "normal", "estimateMinutes": 120}})
	d := x.must(map[string]any{"op": "publish", "decision": map[string]any{"kind": "plan_confirmation"}})["decision"].(map[string]any)
	x.approvePlan(d)
	x.file("SECRETFILE.js", "SECRETCODE")
	x.fix()
	if err := x.e.Question(PracticeQuestion{ID: "SECRETQUESTION", Answered: true}); err != nil {
		t.Fatal(err)
	}
	x.finish()
	files, _ := filepath.Glob(filepath.Join(os.Getenv("XDG_CONFIG_HOME"), "nitm", "setup", "*", exerciseFile))
	if len(files) != 1 {
		t.Fatal(files)
	}
	data := string(readAll(t, files[0]))
	if strings.Contains(data, "SECRET") || strings.Contains(data, "orders.js") || strings.Contains(data, "proof") {
		t.Error(data)
	}
	var s savedExercises
	if json.Unmarshal([]byte(data), &s) != nil || len(s.Runs) != 1 {
		t.Fatal(data)
	}
	for _, step := range s.Runs[0].Steps {
		if _, ok := practiceSteps[step.Step].Outcomes[step.Outcome]; !ok {
			t.Error("no fixed text for", step)
		}
	}
	for _, step := range results(t, x.main)[0].Steps {
		if step.Proof != nil {
			t.Error("a proof was kept")
		}
	}
}

func TestExerciseTexts(t *testing.T) {
	for id, step := range practiceSteps {
		for outcome, text := range step.Outcomes {
			if text.Actual == "" || len(text.Evidence) > 160 || text.Evidence == "" || !slices.Contains([]string{stepVerified, stepDifferent, stepUnchecked}, text.Status) {
				t.Error(id, outcome, text)
			}
			if text.Source == sourceAgent && text.Status != stepUnchecked {
				t.Error("the agent's word proves something", id, outcome)
			}
		}
	}
}

// ---- cleaning up ----

func TestExerciseRemovesOnlyItsOwn(t *testing.T) {
	for name, c := range map[string]struct {
		change func(t *testing.T, x *xrig, outside string)
		gone   bool
	}{
		"links in the project": {func(t *testing.T, x *xrig, outside string) {
			if err := errors.Join(os.Symlink(outside, filepath.Join(x.e.Project(), "a")), os.Symlink(outside, filepath.Join(x.e.State(), "b"))); err != nil {
				t.Fatal(err)
			}
		}, true},
		"the project is a link": {func(t *testing.T, x *xrig, outside string) {
			if err := errors.Join(os.Rename(x.e.Project(), x.e.Project()+"-old"), os.Symlink(outside, x.e.Project())); err != nil {
				t.Fatal(err)
			}
		}, false}, // the folder set aside is not one the exercise made
		"another folder in its place": {func(t *testing.T, x *xrig, outside string) {
			if err := errors.Join(os.Rename(x.e.Project(), filepath.Join(filepath.Dir(outside), "old")), os.Rename(outside, x.e.Project()), os.Symlink(x.e.Project(), outside)); err != nil {
				t.Fatal(err)
			}
		}, false},
		"the exercise's folder is a link": {func(t *testing.T, x *xrig, outside string) {
			write(t, filepath.Join(outside, practiceOwner), x.e.id)
			if err := errors.Join(os.Rename(x.e.dir, x.e.dir+"-old"), os.Symlink(outside, x.e.dir)); err != nil {
				t.Fatal(err)
			}
		}, false},
		"someone else's file beside it": {func(t *testing.T, x *xrig, outside string) {
			write(t, filepath.Join(x.e.dir, "mine.txt"), "mine")
		}, false},
	} {
		t.Run(name, func(t *testing.T) {
			x := newExercise(t)
			outside := filepath.Join(filepath.Dir(x.main), "outside")
			write(t, filepath.Join(outside, "mine.txt"), "mine")
			c.change(t, x, outside)
			err := x.e.Stop()
			if string(readAll(t, filepath.Join(outside, "mine.txt"))) != "mine" {
				t.Error("a file of the user is gone")
			}
			if c.gone != !exists(x.e.dir) || c.gone != (err == nil) {
				t.Error(exists(x.e.dir), err)
			}
			if len(results(t, x.main)) != 1 {
				t.Error("not recorded")
			}
		})
	}
}

func TestExerciseRefusesLinks(t *testing.T) {
	x := newExercise(t)
	d := x.plan()
	if err := os.Symlink(x.main, filepath.Join(x.e.Project(), "real")); err != nil {
		t.Fatal(err)
	}
	if x.e.Look() == nil {
		t.Error("a link passed")
	}
	if _, code, err := x.e.Answer(x.e.ID(), answerTo(d, "approve")); err == nil || code != contract.ExitRefused {
		t.Error("an approval was taken")
	}
}
