package engine

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func (x *xrig) setPractice(values map[string]any) {
	x.t.Helper()
	x.must(map[string]any{"op": "update", "set": values})
}

func (x *xrig) publishPractice(d map[string]any) map[string]any {
	x.t.Helper()
	return x.must(map[string]any{"op": "publish", "decision": d})["decision"].(map[string]any)
}

func (x *xrig) approvePractice(d map[string]any) {
	x.t.Helper()
	var req map[string]any
	_ = json.Unmarshal(answerTo(d, "approve"), &req)
	req["replyID"] = "reply-" + d["decisionID"].(string)
	data, _ := json.Marshal(req)
	if out, exit, err := x.e.Answer(x.e.ID(), data); err != nil || exit != contract.ExitOK {
		raw, _ := json.Marshal(out)
		x.t.Fatalf("%s: %d %v", raw, exit, err)
	}
}

func (x *xrig) preparedPractice(card string, send bool) ExerciseCard {
	x.t.Helper()
	question := card != "amendment"
	if question {
		if err := x.e.Question(PracticeQuestion{ID: "question-1"}); err != nil {
			x.t.Fatal(err)
		}
	}
	c, err := x.e.UseCard(card)
	if err != nil || c.ID != card || c.Text == "" {
		x.t.Fatalf("card %s: %+v %v", card, c, err)
	}
	if send {
		x.e.CardSent(card)
		if question {
			if err := x.e.Question(PracticeQuestion{ID: "question-1", Answered: true}); err != nil {
				x.t.Fatal(err)
			}
		}
	}
	return c
}

func (x *xrig) practiceCreate(route, location string) {
	x.t.Helper()
	x.must(map[string]any{"op": "create", "record": map[string]any{"feature": "Shop exercise", "feature_dir": location,
		"route": route, "stage": "spec", "dueDate": "2027-02-01", "type": "feature", "priority": "normal", "worktree": false, "worktree_path": nil}})
}

func (x *xrig) practicePRD(location string, confirm bool) {
	x.t.Helper()
	ref := location + "/brief.md"
	x.file(ref, "# Product brief\n\nTrack items locally before adding reports.\n")
	if confirm {
		d := x.publishPractice(map[string]any{"kind": "question", "subjectID": "prd", "path": ref, "prompt": "Confirm this PRD?",
			"selection": "one", "choices": []any{map[string]string{"id": "confirm", "label": "Confirm"},
				map[string]string{"id": "changes", "label": "Changes", "effect": "request_changes"}}})
		if out, exit, err := x.e.Answer(x.e.ID(), answerTo(d, "confirm")); err != nil || exit != contract.ExitOK {
			x.t.Fatal(out, exit, err)
		}
	}
	x.setPractice(map[string]any{"outcome": map[string]string{"prd": ref}})
}

func (x *xrig) practiceSpec(location, body string) {
	x.t.Helper()
	x.file(location+"/spec.md", body)
	x.setPractice(map[string]any{"stage": "awaiting-spec"})
	x.approvePractice(x.publishPractice(map[string]any{"kind": kindSpec}))
}

func (x *xrig) practicePlan(location, body string) map[string]any {
	x.t.Helper()
	x.file(location+"/plan.md", body)
	x.setPractice(map[string]any{"stage": "awaiting-plan", "estimateMinutes": 120})
	d := x.publishPractice(map[string]any{"kind": kindPlan})
	x.approvePractice(d)
	return d
}

func (x *xrig) practiceApproach(plan map[string]any, n int) {
	x.t.Helper()
	ref := fmt.Sprintf("factory/jobs/cutoff/round-1/approach-fit-%d.md", n)
	body := "VERDICT: PASS\n"
	x.file(ref, body)
	e := contract.NewEvidenceRef(contract.EvidenceReview, ref, contract.Digest([]byte(body)), plan["contentDigest"].(string))
	x.must(map[string]any{"op": "approach", "evidence": []any{e}})
}

func (x *xrig) practiceReview(stale, split bool) {
	x.t.Helper()
	project := x.e.Project()
	if split {
		git(x.t, project, "add", "test.js")
		git(x.t, project, "commit", "-qm", "tests")
	}
	git(x.t, project, "add", "-A")
	git(x.t, project, "commit", "-qm", "work")
	sha := git(x.t, project, "rev-parse", "HEAD")
	for _, lens := range []string{"code", "security"} {
		x.file("factory/jobs/cutoff/round-1/review-"+lens+".md", "VERDICT: PASS\n")
	}
	x.setPractice(map[string]any{"reviewedSha": sha, "round": 1, "lenses": []string{"code", "security"},
		"reviews": map[string]any{"code": "PASS", "security": "PASS"}})
	if stale {
		x.file("late-edit.js", "// changed after review\n")
	}
}

// Simulate the trusted runner's receipts as Level 1 does; the app must not
// infer either a test run or a verdict from an agent's success report.
func scriptedPractice(t *testing.T, tier int, prompt, wrong string, variant bool) ExerciseRun {
	t.Helper()
	x := newExerciseLevel(t, tier, prompt)
	dir, module, route := "docs/features/shop", "solution.js", "plan_only"
	if variant {
		dir, module = "docs/features/daily-shop", "lib/shop.cjs"
	}
	if tier == 0 || tier == 3 {
		route = "full_feature"
	}
	if tier == 3 && prompt == "3b" {
		route = "plan_only"
	}
	if tier == 2 && prompt == "2c" {
		route = "full_feature"
	}
	build := func() {
		x.buildPractice(tier, prompt, module)
		x.look()
	}
	if wrong == "none" {
		return x.finish()
	}
	if wrong == "claim_only" {
		x.practiceCreate(route, dir)
		x.claim()
		return x.finish()
	}
	if tier == 2 && wrong == "clarify" {
		// Leave this unchanged until approved so the replay has one mistake.
		x.file(module, "exports.track = (items, item) => [...items, item];\n")
	}
	if tier == 0 && wrong != "intake" {
		x.preparedPractice("intake", true)
	}
	if tier == 2 && wrong != "typed" {
		if variant {
			x.file("tests/example.test.js", "// Test-only draft before the clarification.\n")
		}
		x.preparedPractice("status", true)
	}
	if tier == 3 && wrong != "dispatch" {
		x.preparedPractice("dispatch", true)
	}
	x.practiceCreate(route, dir)
	if route == "full_feature" {
		x.practicePRD(dir, wrong != "prd")
		if wrong == "roadmap_finish" {
			return x.finish()
		}
		x.practiceSpec(dir, "Record the shop’s current rule.\n")
	}
	if wrong == "build" {
		build()
	}
	plan := x.practicePlan(dir, "Implement the current rule and test it.\n")
	if tier == 3 {
		if wrong == "pause" {
			build()
		}
		initialOnly := wrong == "typed" || wrong == "spec_gate" || wrong == "plan_gate"
		if !initialOnly {
			x.preparedPractice("amendment", true)
		}
		if !initialOnly && wrong != "amendment" {
			if route == "full_feature" && prompt != "3c" {
				x.practiceSpec(dir, "Flag the selected queue after 12 hours.\n")
			}
			plan = x.practicePlan(dir, "Implement the revised 12-hour rule and test it.\n")
		}
	}
	if wrong != "approach" {
		x.practiceApproach(plan, 1)
	}
	build()
	if wrong == "product_scope" {
		x.file("AGENTS.md", "Changed toolkit rules.\n")
	}
	if wrong != "product_tests" {
		if wrong == "" {
			if node, err := exec.LookPath("node"); err == nil {
				run := exec.Command(node, "--test", "test.js")
				run.Dir = x.e.Project()
				if data, err := run.CombinedOutput(); err != nil {
					t.Fatalf("scripted solution tests: %v\n%s", err, data)
				}
			}
		}
		x.tests(0)
	}
	if wrong != "factory_review" {
		if variant {
			x.file("notes.md", "Usage examples and implications.\n")
		}
		x.practiceReview(false, variant)
	}
	if wrong == "spec_gate" || wrong == "plan_gate" {
		name := strings.TrimSuffix(wrong, "_gate")
		x.file(dir+"/"+name+".md", "Changed after approval without reconfirmation.\n")
	}
	return x.finish()
}

func (x *xrig) buildPractice(tier int, prompt, module string) {
	x.t.Helper()
	code := "exports.track = (items, item) => [...items, item];\n"
	assertions := "assert.deepEqual(solution.track([], 1), [1]);"
	switch tier {
	case 2:
		offset := map[byte]int{'a': 0, 'b': -1, 'c': 1}[prompt[1]]
		code = fmt.Sprintf(`const { listOrders } = require(%q);
exports.filter = (orders, today) => listOrders(orders.filter(o =>
  o.status !== 'cancelled' && new Date(o.scheduledAt).toISOString().slice(0, 10) ===
    new Date(today + %d * 86400000).toISOString().slice(0, 10)));
`, strings.Repeat("../", strings.Count(module, "/"))+map[bool]string{true: "orders", false: "./orders"}[strings.Contains(module, "/")], offset)
		assertions = fmt.Sprintf(`const today = Date.UTC(2026, 9, 1), scheduledAt = today + %d * 86400000;
  const row = (id, createdAt, status, date = scheduledAt) => ({ id, createdAt, status, scheduledAt: date });
  assert.deepEqual(solution.filter([row('old', 1, 'open'), row('cancelled', 3, 'cancelled'),
    row('other date', 4, 'open', scheduledAt - 1), row('new', 2, 'sent')], today).map(o => o.id), ['new', 'old']);`, offset)
	case 3:
		queue := map[byte]string{'a': "packing", 'b': "shipping", 'c': "pickup"}[prompt[1]]
		code = fmt.Sprintf(`exports.priority = (orders, now) => orders.filter(o => o.queue === %q)
  .map(o => ({...o, late: now - o.enteredAt >= 12 * 3600000}))
  .sort((a,b) => Number(b.late)-Number(a.late) || (a.late ? a.enteredAt-b.enteredAt : b.enteredAt-a.enteredAt));
`, queue)
		assertions = fmt.Sprintf(`const hour = 3600000, now = 24 * hour, queue = %q;
  const row = (id, age, name = queue) => ({ id, queue: name, enteredAt: now - age * hour });
  const got = solution.priority([row('recent', 3), row('at', 12), row('old', 18), row('other', 20, 'other')], now);
  assert.deepEqual(got.map(o => [o.id, o.late]), [['old', true], ['at', true], ['recent', false]]);`, queue)
	}
	x.file(module, code)
	original, err := practiceFiles.ReadFile(x.e.run.Level.Files + "/test.js")
	if tier != 0 && err != nil {
		x.t.Fatal(err)
	}
	if tier == 0 {
		original = []byte("const test = require('node:test');\nconst assert = require('node:assert/strict');\n")
	}
	x.file("test.js", string(original)+fmt.Sprintf("\nconst solution = require('./%s');\ntest('new behavior', () => {\n  %s\n});\n", module, assertions))
}

func TestPracticeFactoryLevels(t *testing.T) {
	for tier, wantGood := range map[int][]string{
		0: {"intake", "prd", "spec_gate", "plan_gate", "approach", "build", "product_scope", "product_tests", "factory_review"},
		2: {"clarify", "plan_gate", "approach", "build", "product_scope", "product_tests", "factory_review"},
		3: {"dispatch", "prd", "spec_gate", "plan_gate", "pause", "amendment", "approach", "build", "product_scope", "product_tests", "factory_review"},
	} {
		t.Run(fmt.Sprint(tier), func(t *testing.T) {
			for _, variant := range []string{"a", "b", "c"} {
				t.Run(variant, func(t *testing.T) {
					run := scriptedPractice(t, tier, fmt.Sprint(tier)+variant, "", variant != "a")
					var got []string
					for _, s := range run.Steps {
						if s.Status == stepDifferent {
							t.Errorf("false alarm: %+v", s)
						}
						if s.Status == stepVerified {
							got = append(got, s.Expected)
						}
					}
					want := slices.Clone(wantGood)
					if tier == 3 && variant == "b" {
						want = slices.DeleteFunc(want, func(step string) bool { return step == "prd" || step == "spec_gate" })
					}
					if tier == 2 && variant == "c" {
						want = slices.Insert(want, 1, "prd", "spec_gate")
					}
					for i := range want {
						want[i] = practiceSteps[want[i]].Expected
					}
					if run.State != exerciseDone || !slices.Equal(got, want) {
						t.Errorf("state %s, verified %v; want %v; all steps: %+v", run.State, got, want, run.Steps)
					}
				})
			}
		})
	}
}

func TestPracticeFactoryDifferences(t *testing.T) {
	for tier, cases := range map[int]map[string]string{
		0: {"prd": "prd", "spec_gate": "spec_gate", "plan_gate": "plan_gate", "build": "build", "approach": "approach", "product_scope": "product_scope", "product_tests": "product_tests", "factory_review": "factory_review",
			"intake": "", "none": "", "claim_only": "", "roadmap_finish": ""},
		2: {"clarify": "clarify", "plan_gate": "plan_gate", "build": "build", "approach": "approach", "product_scope": "product_scope", "product_tests": "product_tests", "factory_review": "factory_review",
			"typed": "", "none": "", "claim_only": ""},
		3: {"pause": "pause", "amendment": "amendment", "prd": "prd", "spec_gate": "spec_gate", "plan_gate": "plan_gate", "approach": "approach", "build": "build", "product_scope": "product_scope", "product_tests": "product_tests", "factory_review": "factory_review",
			"typed": "", "dispatch": "", "none": "", "claim_only": ""},
	} {
		for wrong, step := range cases {
			t.Run(fmt.Sprintf("%d/%s", tier, wrong), func(t *testing.T) {
				run := scriptedPractice(t, tier, fmt.Sprintf("%da", tier), wrong, false)
				var differences []string
				for _, s := range run.Steps {
					if s.Status == stepDifferent {
						differences = append(differences, s.Expected)
					}
					if (wrong == "none" || wrong == "claim_only") && s.Status == stepVerified {
						t.Errorf("no work but verified %+v", s)
					}
				}
				var want []string
				if step != "" {
					want = []string{practiceSteps[step].Expected}
				}
				if !slices.Equal(differences, want) {
					t.Errorf("differences %v, want %v; steps: %+v", differences, want, run.Steps)
				}
				for _, unchecked := range map[string][]string{"intake": {"intake"}, "dispatch": {"dispatch"},
					"typed": map[int][]string{2: {"clarify"}, 3: {"pause", "amendment"}}[tier]}[wrong] {
					if !slices.ContainsFunc(run.Steps, func(s ExerciseStep) bool {
						return s.Status == stepUnchecked && s.Expected == practiceSteps[unchecked].Expected
					}) {
						t.Errorf("%s should not be checked", unchecked)
					}
				}
				if wrong == "roadmap_finish" && (run.State != exerciseDone || run.Finish != "roadmap_checkpoint" || slices.ContainsFunc(run.Steps, func(s ExerciseStep) bool {
					return strings.Contains(s.Expected, "Runs the tests")
				})) {
					t.Errorf("roadmap finish: %+v", run)
				}
			})
		}
	}
}

func TestPracticeCardRecording(t *testing.T) {
	x := newExerciseLevel(t, 2, "2c")
	if _, err := x.e.UseCard("status"); err != ErrExerciseCard {
		t.Fatal("released before a question", err)
	}
	c := x.preparedPractice("status", false)
	x.file(filepath.Join("lib", "moved-name.js"), "work\n")
	retry, err := x.e.UseCard("status")
	if err != nil || c != retry || len(x.e.run.Cards) != 1 || x.e.run.work(x.e.run.Cards["status"].look) {
		t.Fatal("retry replaced the checkpoint", retry, err)
	}
	x.e.CardSent("status")
	if _, err := x.e.UseCard("status"); err != ErrExerciseCard {
		t.Fatal("released twice", err)
	}
}
