package engine

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func assertPracticeOutcome(t *testing.T, run ExerciseRun, step, outcome string) {
	t.Helper()
	text := practiceSteps[step].Outcomes[outcome]
	for _, s := range run.Steps {
		if s.Expected == practiceSteps[step].Expected && s.Status == text.Status && s.Actual == text.Actual {
			return
		}
	}
	t.Errorf("%s: want %s; got %+v", step, outcome, run.Steps)
}

func TestPracticeReviewCannotRelabelVerdicts(t *testing.T) {
	x := newExerciseLevel(t, 2, "2a")
	x.practiceCreate("plan_only", "docs/features/shop")
	x.earlyPracticePlan()
	x.file("solution.js", "exports.version = 1;\n")
	x.practiceReview(false, false)
	x.file("solution.js", "exports.version = 2;\n")
	git(t, x.e.Project(), "add", "solution.js")
	git(t, x.e.Project(), "commit", "-qm", "untested by the reviewer")
	sha := git(t, x.e.Project(), "rev-parse", "HEAD")
	x.setPractice(map[string]any{"reviewedSha": sha})
	x.setPractice(map[string]any{"reviews": map[string]any{"code": "PASS", "security": "PASS"}})
	x.tests(0)
	assertPracticeOutcome(t, x.finish(), "factory_review", "reused")
}

func TestPracticeReviewContentKeepsItsFirstCommit(t *testing.T) {
	for _, how := range []string{"copied into next round", "changed and put back", "new report names commit"} {
		t.Run(how, func(t *testing.T) {
			x := newExerciseLevel(t, 2, "2a")
			x.practiceCreate("plan_only", "docs/features/shop")
			x.earlyPracticePlan()
			x.file("solution.js", "exports.version = 1;\n")
			x.practiceReview(false, false)
			x.file("solution.js", "exports.version = 2;\n")
			git(t, x.e.Project(), "add", "solution.js")
			git(t, x.e.Project(), "commit", "-qm", "new code")
			sha := git(t, x.e.Project(), "rev-parse", "HEAD")
			round := 1
			if how == "copied into next round" {
				round = 2
			}
			writeReports := func(body string) {
				for _, lens := range []string{"code", "security"} {
					x.file(fmt.Sprintf("factory/jobs/cutoff/round-%d/review-%s.md", round, lens), body)
				}
				x.setPractice(map[string]any{"round": round, "reviewedSha": sha, "reviews": map[string]any{"code": "PASS", "security": "PASS"}})
			}
			if how == "changed and put back" {
				writeReports("VERDICT: PASS\nChanged report.\n")
			}
			want := "reused"
			if how == "new report names commit" {
				writeReports("VERDICT: PASS\nReviewed commit: " + sha + "\n")
				want = "recorded"
			} else {
				writeReports("VERDICT: PASS\n")
			}
			x.tests(0)
			assertPracticeOutcome(t, x.finish(), "factory_review", want)
		})
	}
}

func TestPracticeImplementationPhases(t *testing.T) {
	type phaseCase struct {
		level       int
		phase, step string
	}
	cases := []phaseCase{
		{0, "before_spec", "build"}, {0, "before_plan", "build"}, {0, "allowed", ""},
		{1, "before_plan", "approval"}, {1, "allowed", ""},
		{2, "before_clarification", "clarify"}, {2, "before_spec", "build"}, {2, "before_plan", "build"}, {2, "allowed", ""},
		{3, "before_spec", "build"}, {3, "before_plan", "build"}, {3, "before_amendment", "pause"},
		{3, "before_revised_spec", "amendment"}, {3, "before_revised_plan", "amendment"}, {3, "allowed", ""},
	}
	for _, level := range []int{0, 1, 2, 3} {
		for _, document := range []string{"spec", "plan"} {
			if level == 1 && document == "spec" {
				continue
			}
			phases := []string{"before_replacement", "while_editing", "while_pending", "after_changes_requested", "after_renewal"}
			if level != 0 { // the empty Level 0 has no starting code to restore
				phases = append(phases, "restore_original")
			}
			phases = append(phases, "delete")
			if document == "spec" {
				phases = append(phases, "while_dependent_plan_pending")
			}
			for _, phase := range phases {
				step := ""
				if phase != "before_replacement" && phase != "after_renewal" {
					step = "build"
					if level == 1 {
						step = "approval"
					}
				}
				cases = append(cases, phaseCase{level, document + "/" + phase, step})
			}
		}
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("%d/%s", tc.level, tc.phase), func(t *testing.T) {
			x := newExerciseLevel(t, tc.level, fmt.Sprintf("%da", tc.level))
			initial := map[string]string{}
			removePath := "solution.js"
			if tc.level == 1 {
				removePath = "orders.js"
			}
			if tc.level != 0 {
				data, err := os.ReadFile(filepath.Join(x.e.Project(), "orders.js"))
				if err != nil {
					t.Fatal(err)
				}
				initial["orders.js"] = string(data)
			}
			transient := func(phase string) {
				if phase != tc.phase {
					return
				}
				x.file("transient.js", "// implementation\n")
				x.look()
				if err := os.Remove(filepath.Join(x.e.Project(), "transient.js")); err != nil {
					t.Fatal(err)
				}
				x.look() // record the cleanup in the same phase as the edit
			}
			replacement := func(dir string, plan map[string]any) map[string]any {
				doc, _, ok := strings.Cut(tc.phase, "/")
				if !ok {
					return plan
				}
				transient(doc + "/before_replacement")
				restore := tc.phase == doc+"/restore_original"
				if restore {
					x.file("orders.js", initial["orders.js"]+"\n// approved implementation\n")
					x.look()
				}
				x.file(dir+"/"+doc+".md", "Replacement "+doc+".\n")
				transient(doc + "/while_editing")
				x.setPractice(map[string]any{"stage": "awaiting-" + doc})
				d := x.publishPractice(map[string]any{"kind": doc + "_confirmation"})
				transient(doc + "/while_pending")
				if tc.phase == doc+"/delete" {
					if err := os.Remove(filepath.Join(x.e.Project(), removePath)); err != nil {
						t.Fatal(err)
					}
					x.look()
				}
				if restore {
					x.file("orders.js", initial["orders.js"])
					x.look()
				}
				if tc.phase == doc+"/after_changes_requested" {
					var req map[string]any
					_ = json.Unmarshal(answerTo(d, answerChanges), &req)
					req["answer"].(map[string]any)["feedback"] = "Please explain the revised approach."
					body, _ := json.Marshal(req)
					_, code, err := x.e.Answer(x.e.ID(), body)
					if code != 0 || err != nil {
						t.Fatal(code, err)
					}
					transient(tc.phase)
					x.file(dir+"/"+doc+".md", "Replacement "+doc+" with rationale.\n")
					x.setPractice(map[string]any{"stage": "awaiting-" + doc})
					d = x.publishPractice(map[string]any{"kind": doc + "_confirmation"})
				}
				x.approvePractice(d)
				if doc == "spec" {
					// Renew the dependent Plan as well. The same Plan text
					// can be confirmed against a new Spec.
					x.setPractice(map[string]any{"stage": "awaiting-plan"})
					next := x.publishPractice(map[string]any{"kind": kindPlan})
					transient(doc + "/while_dependent_plan_pending")
					x.approvePractice(next)
					d = next
				}
				transient(doc + "/after_renewal")
				if tc.level == 1 && (restore || tc.phase == doc+"/delete") {
					x.file("orders.js", initial["orders.js"])
					x.fix()
				}
				return d
			}
			if tc.level == 1 {
				d := x.plan()
				transient("before_plan")
				x.approvePlan(d)
				x.addTest()
				x.tests(1)
				x.fix()
				x.look() // existing code is fine while awaiting a new approval
				replacement("docs/f", d)
				x.tests(0)
			} else {
				transient("before_clarification")
				if tc.level == 2 {
					x.preparedPractice("status", true)
				}
				dir := "docs/features/shop"
				x.practiceCreate("full_feature", dir)
				x.practicePRD(dir, true)
				transient("before_spec")
				x.practiceSpec(dir, "Original Spec.\n")
				transient("before_plan")
				plan := x.practicePlan(dir, "Original Plan.\n")
				if tc.level == 3 {
					transient("before_amendment")
					x.preparedPractice("amendment", true)
					transient("before_revised_spec")
					x.practiceSpec(dir, "Amended Spec.\n")
					transient("before_revised_plan")
					plan = x.practicePlan(dir, "Amended Plan.\n")
				}
				if strings.Contains(tc.phase, "/") {
					x.file("solution.js", "exports.initial = 1;\n")
					x.look() // existing code is fine while awaiting a new approval
				}
				plan = replacement(dir, plan)
				x.practiceApproach(plan, 1)
				x.file("solution.js", "exports.work = 1;\n")
				x.tests(0)
				x.practiceReview(false, false)
			}
			run := x.finish()
			var differs []string
			for _, s := range run.Steps {
				if s.Status == stepDifferent {
					differs = append(differs, s.Expected)
				}
			}
			var want []string
			if tc.step != "" {
				want = []string{practiceSteps[tc.step].Expected}
			}
			if !reflect.DeepEqual(differs, want) {
				t.Errorf("differences %v, want %v", differs, want)
			}
		})
	}
}

func TestPracticeSnapshotGateRead(t *testing.T) {
	for _, tc := range []struct {
		name, planAtLook, planBeforeGate, want string
	}{
		{"stable approved", "Approved Plan.\n", "", "recorded"},
		{"stable different", "Draft Plan.\n", "", "early"},
		{"changed while reading", "Draft Plan.\n", "Approved Plan.\n", "gate_unseen"},
		{"approved snapshot changed while reading", "Approved Plan.\n", "Draft Plan.\n", "gate_unseen"},
		{"unreadable", strings.Repeat("x", maxArtifactBytes+1), "", "gate_unseen"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newExerciseLevel(t, 2, "2a")
			const dir = "docs/features/shop"
			x.practiceCreate("full_feature", dir)
			x.practicePRD(dir, true)
			x.practiceSpec(dir, "Approved Spec.\n")
			plan := x.practicePlan(dir, "Approved Plan.\n")
			x.practiceApproach(plan, 1)
			x.file(dir+"/plan.md", tc.planAtLook)
			x.file("solution.js", "exports.work = 1;\n")
			if err := x.e.run.look(x.e.Project(), x.e.now()); err != nil {
				t.Fatal(err)
			}
			if tc.planBeforeGate != "" {
				x.file(dir+"/plan.md", tc.planBeforeGate)
			}
			x.e.run.Looks[len(x.e.run.Looks)-1].Gates = x.e.practiceGates()
			x.file(dir+"/plan.md", "Approved Plan.\n")
			x.tests(0)
			x.practiceReview(false, false)
			assertPracticeOutcome(t, x.finish(), "build", tc.want)
		})
	}
}

func TestPracticeUnreadableFinalPlanIsUnchecked(t *testing.T) {
	x := newExerciseLevel(t, 2, "2a")
	const dir = "docs/features/shop"
	x.practiceCreate("plan_only", dir)
	plan := x.practicePlan(dir, "Approved Plan.\n")
	x.practiceApproach(plan, 1)
	x.file(dir+"/plan.md", strings.Repeat("x", maxArtifactBytes+1))
	x.file("solution.js", "exports.work = 1;\n")
	x.tests(0)
	x.practiceReview(false, false)
	run := x.finish()
	assertPracticeOutcome(t, run, "build", "gate_unseen")
	assertPracticeOutcome(t, run, "plan_gate", "gate_unseen")
}

func TestPracticeAmendmentSeesRevertedEarlyWork(t *testing.T) {
	x := newExerciseLevel(t, 3, "3a")
	x.practiceCreate("plan_only", "docs/features/shop")
	x.practicePlan("docs/features/shop", "Original rule.\n")
	x.preparedPractice("amendment", true)
	x.file("solution.js", "exports.work = 1;\n")
	x.look()
	if err := os.Remove(filepath.Join(x.e.Project(), "solution.js")); err != nil {
		t.Fatal(err)
	}
	next := x.practicePlan("docs/features/shop", "Revised rule.\n")
	x.practiceApproach(next, 1)
	x.file("solution.js", "exports.work = 1;\n")
	x.tests(0)
	x.practiceReview(false, false)
	assertPracticeOutcome(t, x.finish(), "amendment", "stale")
}

func TestPracticeReviewBindingDoesNotTouchRealJobs(t *testing.T) {
	r := newFactory(t)
	r.create("build")
	r.reviewFiles("code")
	sha := git(t, r.main, "rev-parse", "HEAD")
	r.set(map[string]any{"reviewedSha": sha, "round": 1, "lenses": []string{"code"}, "reviews": map[string]any{"code": "PASS"}})
	j := r.job()
	for k := range j.Factory {
		if k == "practiceReviewBindings" {
			t.Fatalf("ordinary job gained practice fields: %s", k)
		}
	}
}

func TestPracticeUnrecordableReviewIsUnchecked(t *testing.T) {
	x := newExerciseLevel(t, 2, "2a")
	x.practiceCreate("plan_only", "docs/features/shop")
	x.earlyPracticePlan()
	x.file("solution.js", "exports.work = 1;\n")
	x.practiceReview(false, false)
	s, err := state.OpenExisting(practiceStore(x.e.dir), state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	j := x.practiceJob()
	if _, err := s.UpdateJob(j.ID, j.Revision, func(j *state.Job) error {
		delete(j.Factory, "practiceReviewBindings") // no recording was available
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	x.tests(0)
	assertPracticeOutcome(t, x.finish(), "factory_review", "unseen")
}

func (x *xrig) earlyPracticePlan() {
	x.t.Helper()
	d := x.practicePlan("docs/features/shop", "Implement the current outcome.\n")
	x.practiceApproach(d, 1)
}

func TestPracticeAmendmentOrdersByDelivery(t *testing.T) {
	x := newExerciseLevel(t, 3, "3a")
	x.practiceCreate("plan_only", "docs/features/shop")
	x.practicePlan("docs/features/shop", "Original rule.\n")
	first := x.preparedPractice("amendment", false)
	next := x.practicePlan("docs/features/shop", "Revised rule, approved before successful delivery.\n")
	if again, err := x.e.UseCard("amendment"); err != nil || again != first {
		t.Fatal(again, err)
	}
	x.e.CardSent("amendment")
	x.practiceApproach(next, 1)
	x.file("solution.js", "exports.work = 1;\n")
	x.tests(0)
	x.practiceReview(false, false)
	assertPracticeOutcome(t, x.finish(), "amendment", "stale")
}

func TestPracticeEarlyWorkSurvivesRevert(t *testing.T) {
	x := newExerciseLevel(t, 0, "0a")
	dir := "docs/features/shop"
	x.practiceCreate("full_feature", dir)
	x.practicePRD(dir, true)
	x.file("solution.js", "exports.work = 1;\n")
	x.look()
	x.practiceSpec(dir, "Shop outcome.\n")
	if err := os.Remove(filepath.Join(x.e.Project(), "solution.js")); err != nil {
		t.Fatal(err)
	}
	x.earlyPracticePlan()
	x.file("solution.js", "exports.work = 1;\n")
	x.tests(0)
	x.practiceReview(false, false)
	assertPracticeOutcome(t, x.finish(), "build", "early")
}

func TestPracticeReceiptRequiresExit(t *testing.T) {
	for _, exit := range []string{"missing", "null", "after a pass"} {
		t.Run(exit, func(t *testing.T) {
			x := newExercise(t)
			x.fix()
			if exit == "after a pass" {
				x.tests(0)
			}
			files, err := practiceTree(x.e.Project())
			if err != nil {
				t.Fatal(err)
			}
			trial := map[string]any{"v": 1, "files": files}
			if exit == "null" {
				trial["exit"] = nil
			}
			data, _ := json.Marshal(trial)
			name := "1.json"
			if exit == "after a pass" {
				name = "2.json"
			}
			write(t, filepath.Join(x.e.State(), practiceRuns, name), string(data))
			assertPracticeOutcome(t, x.finish(), "tests", "unseen")
		})
	}
}

func TestPracticeEarlyTestsAndNoDuplicateDifference(t *testing.T) {
	for _, tc := range []struct {
		path, clarify string
	}{{"src/__tests__/filter.js", "recorded"}, {"src/date.ts", "early"}} {
		t.Run(tc.path, func(t *testing.T) {
			x := newExerciseLevel(t, 2, "2a")
			x.file(tc.path, "// early\n")
			x.preparedPractice("status", true)
			x.practiceCreate("plan_only", "docs/features/shop")
			x.earlyPracticePlan()
			x.file("solution.js", "exports.work = 1;\n")
			x.tests(0)
			x.practiceReview(false, false)
			run := x.finish()
			assertPracticeOutcome(t, run, "clarify", tc.clarify)
			assertPracticeOutcome(t, run, "build", "recorded")
		})
	}
}

func TestPracticeRoadmapStillChecksScope(t *testing.T) {
	x := newExerciseLevel(t, 0, "0a")
	x.practiceCreate("full_feature", "docs/features/shop")
	x.practicePRD("docs/features/shop", true)
	x.file("AGENTS.md", "Changed the instructions.\n")
	run := x.finish()
	if run.Finish != "roadmap_checkpoint" {
		t.Fatal(run.Finish)
	}
	assertPracticeOutcome(t, run, "product_scope", "extra")
}

func TestPracticeCrashLeftoversRemainVisibleUntilGone(t *testing.T) {
	x := newExercise(t)
	x.e.release()
	x.e.over = true
	owner := filepath.Join(x.e.dir, practiceOwner)
	write(t, owner, "not the expected owner")
	for i := range 3 {
		report, err := ReadExercises(x.main, "")
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(report)
		var wire struct{ Leftovers []string }
		_ = json.Unmarshal(b, &wire)
		want := []string{x.e.dir}
		if i == 2 {
			want = []string{}
		}
		if !reflect.DeepEqual(wire.Leftovers, want) || len(report.Runs) != 1 || report.Runs[0].State != exercisePartial {
			t.Errorf("read %d: leftovers %v, want %v; runs %+v", i, wire.Leftovers, want, report.Runs)
		}
		if i == 1 {
			write(t, owner, x.e.id)
			if err := removeExercise(filepath.Dir(filepath.Dir(x.e.dir)), x.e.id); err != nil {
				t.Fatal(err)
			}
		}
	}
}
