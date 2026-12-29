package workflow

// Appendix scenarios, engine (E) lane. Each case is named by its scenario ID.

import (
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// walk answers every requested step the way a correct orchestrator would and
// returns the ordered next actions until no further step can be answered.
func walk(t *testing.T, i Input) (steps []string) {
	t.Helper()
	if i.Spec.ID == "" {
		i.Spec = Subject{"spec", "1", "planner"}
	}
	i.Plan = Subject{"plan", "1", "planner"}
	i.Approach = Subject{"approach", "1", "builder"}
	pass := func(s Subject, g contract.Gate) {
		i.Approvals = append(i.Approvals, approval(s, g, "reviewer", contract.VerdictPass))
	}
	// Only a Spec route binds Plan records; plan-only must pass without it.
	plan := func(a contract.Approval) contract.Approval {
		if requiresSpec(i) {
			return onSpec(a, i.Spec.Revision)
		}
		return a
	}
	for n := 0; n < 20; n++ {
		d := decide(t, i)
		name := action(t, i)
		if name == "" {
			return steps
		}
		steps = append(steps, name)
		if strings.HasPrefix(name, "confirm_") && d.ExitCode() != contract.ExitDecisionRequired {
			t.Fatalf("%s is not a human decision: %+v", name, d)
		}
		switch name {
		case "confirm_outcome":
			i.IntakeConfirmed = true
		case "prepare_prd":
			i.PRD = contract.NewEvidenceRef(contract.EvidenceArtifact, "prd.md", "", "p1")
		case "confirm_prd_reference":
			i.Approvals = append(i.Approvals, confirmation(Subject{ID: i.PRD.Ref, Revision: i.PRD.Revision}))
		case "review_gate_A":
			pass(i.Spec, contract.GateSpecFit)
		case "confirm_spec":
			i.Approvals = append(i.Approvals, confirmation(i.Spec))
		case "review_gate_B":
			i.Approvals = append(i.Approvals, plan(approval(i.Plan, contract.GatePlanFit, "reviewer", contract.VerdictPass)))
		case "confirm_plan":
			i.Approvals = append(i.Approvals, plan(confirmation(i.Plan)))
		case "review_gate_C":
			pass(i.Approach, contract.GateApproach)
		case "build":
			i.Implementation = Subject{"code", "1", "builder"}
		case "review_gate_D":
			pass(i.Implementation, contract.GateImplementation)
		case "verify_tests":
			i.TestsPassed = true
			i.Verification = []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceTest, "t", "", "1")}
		default:
			return steps
		}
	}
	t.Fatalf("no terminal step: %v", steps)
	return nil
}

// smallCapability is eligible for confirmed plan-only (scenario 04 baseline).
func smallCapability() Input {
	i := base()
	i.NewFeature, i.UnclaimedFeature = true, true
	i.Steps, i.Criteria, i.ContextBelowBudget, i.PlanOnlyConfirmed = 1, true, true, true
	return i
}

const (
	stepsDirect = "build verify_tests reconcile_documentation"
	stepsPlan   = "review_gate_B confirm_plan review_gate_C build review_gate_D verify_tests reconcile_documentation"
	stepsSpec   = "review_gate_A confirm_spec " + stepsPlan
)

func TestScenarioGateSequences(t *testing.T) {
	for _, tc := range []struct {
		id    string
		set   func(*Input)
		route contract.Route
		want  string
	}{
		{"03.1 tiny regression that also looks small stays direct", func(i *Input) {
			*i = smallCapability()
			i.Fix = true
		}, contract.RouteFixMaintenance, stepsDirect},
		{"03.3 maintainer gates on supplied task", func(i *Input) { i.Supplied, i.MaintainerGates = true, true },
			contract.RouteSuppliedTask, stepsSpec},
		{"03.4 maintainer gates on eligible small capability", func(i *Input) {
			*i = smallCapability()
			i.MaintainerGates = true
		}, contract.RoutePlanOnly, stepsSpec},
		{"04.1 one step /plan stops at approved Plan", func(i *Input) {
			*i = smallCapability()
			i.Mode = "plan"
		}, contract.RoutePlanOnly, "review_gate_B confirm_plan"},
		{"04.2 two step /plan stops at approved Plan", func(i *Input) {
			*i = smallCapability()
			i.Mode, i.Steps = "plan", 2
		}, contract.RoutePlanOnly, "review_gate_B confirm_plan"},
		{"04.3 one step Factory continues after Plan", func(i *Input) { *i = smallCapability() },
			contract.RoutePlanOnly, stepsPlan},
		{"04.4 two step Factory continues after Plan", func(i *Input) {
			*i = smallCapability()
			i.Steps = 2
		}, contract.RoutePlanOnly, stepsPlan},
		{"06.1 cross-app new journey", func(i *Input) { i.FullFeature, i.IntakeConfirmed = true, false },
			contract.RouteFullFeature, "confirm_outcome prepare_prd " + stepsSpec},
		{"06.2 tiny phased rollout is full", func(i *Input) {
			*i = smallCapability()
			i.MultiPhase, i.IntakeConfirmed = true, false
		}, contract.RouteFullFeature, "confirm_outcome prepare_prd " + stepsSpec},
		{"06.3 approved PRD reference is confirmed, not rewritten", func(i *Input) {
			i.FullFeature, i.PRDReference = true, true
			i.PRD = contract.NewEvidenceRef(contract.EvidenceArtifact, "prd.md", "", "p1")
		}, contract.RouteFullFeature, "confirm_prd_reference " + stepsSpec},
		{"06.4 adjustment has no PRD", func(i *Input) { i.Adjustment, i.IntakeConfirmed = true, false },
			contract.RouteAdjustment, "confirm_outcome " + stepsSpec},
		{"06.5 other internal work", func(i *Input) { i.IntakeConfirmed = false },
			contract.RouteOther, "confirm_outcome " + stepsSpec},
	} {
		t.Run(tc.id, func(t *testing.T) {
			i := base()
			tc.set(&i)
			if got := Route(i); got != tc.route {
				t.Fatalf("route %s, want %s", got, tc.route)
			}
			if got := strings.Join(walk(t, i), " "); got != tc.want {
				t.Fatalf("steps\n got %s\nwant %s", got, tc.want)
			}
		})
	}
}

// 04.1-04.4: a stale Spec present after plan-only selection is never
// reviewed, confirmed or carried into the approvals a handoff copies.
func TestScenario04StaleSpecIgnored(t *testing.T) {
	for _, steps := range []int{1, 2} {
		for _, mode := range []string{"plan", "factory"} {
			i := smallCapability()
			i.Mode, i.Steps = mode, steps
			i.Spec = Subject{"stale-spec", "0", "planner"}
			i.Approvals = []contract.Approval{
				approval(i.Spec, contract.GateSpecFit, "reviewer", contract.VerdictPass), confirmation(i.Spec)}
			for _, s := range walk(t, i) {
				if s == "review_gate_A" || s == "confirm_spec" {
					t.Fatalf("%s/%d read the stale Spec: %s", mode, steps, s)
				}
			}
			if got := Applicable(i); len(got) != 0 {
				t.Fatalf("%s/%d copied stale Spec approvals: %+v", mode, steps, got)
			}
		}
	}
}

// 05.3-05.10: changing one eligibility fact removes the plan-only skip.
func TestScenario05Ineligibility(t *testing.T) {
	for _, tc := range []struct {
		id   string
		set  func(*Input)
		want string
	}{
		{"05.3 three steps", func(i *Input) { i.Steps = 3 }, "review_gate_A"},
		{"05.3 unknown step count", func(i *Input) { i.Steps = 0 }, "review_gate_A"},
		// The engine takes one judged boolean; 95k, unknown and 100k all
		// arrive as "not confidently below budget".
		{"05.4 05.5 05.6 not confidently below budget", func(i *Input) { i.ContextBelowBudget = false }, "review_gate_A"},
		{"05.7 no explicit criteria", func(i *Input) { i.Criteria = false }, "review_gate_A"},
		{"05.8 open product decision", func(i *Input) { i.ProductDecision = true }, "review_gate_A"},
		{"05.9 declined skip", func(i *Input) { i.PlanOnlyConfirmed = false }, "review_gate_A"},
		{"05.10 two tiny phases", func(i *Input) { i.MultiPhase = true }, "prepare_prd"},
	} {
		t.Run(tc.id, func(t *testing.T) {
			i := smallCapability()
			i.Plan = Subject{"plan", "1", "planner"}
			tc.set(&i)
			if Route(i) == contract.RoutePlanOnly {
				t.Fatal("skip selected")
			}
			// Passing and confirming the Plan cannot bypass the Spec path.
			i.Approvals = []contract.Approval{approval(i.Plan, contract.GatePlanFit, "reviewer", contract.VerdictPass), confirmation(i.Plan)}
			if got := action(t, i); got != tc.want {
				t.Fatalf("got %s want %s", got, tc.want)
			}
			// Without a confirmed outcome the skip confirmation never substitutes.
			i.IntakeConfirmed = false
			if d := decide(t, i); action(t, i) != "confirm_outcome" || d.ExitCode() != contract.ExitDecisionRequired {
				t.Fatalf("outcome not reconfirmed: %+v", d)
			}
		})
	}
	// 05.5: an omitted estimate decodes as not below budget.
	i, err := DecodeInput(strings.NewReader(`{"schemaVersion":1,"job":{"id":"j","revision":"r"},"mode":"factory","newFeature":true,"unclaimedFeature":true,"steps":1,"criteria":true,"planOnlyConfirmed":true}`))
	if err != nil || Route(i) == contract.RoutePlanOnly {
		t.Fatalf("05.5: unknown total assumed below budget: %s %v", Route(i), err)
	}
}

// 05.11 05.12: after late large/unclear the reclassified job takes S then a
// new Plan review; the old Plan PASS and confirmation do not carry over, even
// at an unchanged Plan revision.
func TestScenario05LateIneligibility(t *testing.T) {
	old := smallCapability()
	old.Existing, old.RecordedRoute = true, contract.RoutePlanOnly
	old.Plan = Subject{"plan", "1", "planner"}
	old.Approach = Subject{"approach", "1", "builder"}
	old.Approvals = []contract.Approval{approval(old.Plan, contract.GatePlanFit, "reviewer", contract.VerdictPass),
		confirmation(old.Plan), approval(old.Approach, contract.GateApproach, "reviewer", contract.VerdictPass)}
	if got := action(t, old); got != "build" {
		t.Fatal(got)
	}
	unclear := old
	unclear.Uncertain = true
	if d := decide(t, unclear); action(t, unclear) != "clarify_and_classify" || d.ExitCode() != contract.ExitDecisionRequired {
		t.Fatalf("05.12: unclear size continued: %+v", d)
	}
	changed := old
	changed.Changed = true
	if got := action(t, changed); got != "amend_and_reconfirm_outcome" {
		t.Fatalf("05.12: changed scope must reopen intake first: %s", got)
	}
	re := old
	re.RecordedRoute, re.PlanOnlyConfirmed = contract.RouteOther, false
	re.Spec = Subject{"spec", "1", "planner"}
	if got := action(t, re); got != "review_gate_A" {
		t.Fatal(got)
	}
	// The Spec is reviewed and confirmed a day after the plan-only approvals.
	spec := approval(re.Spec, contract.GateSpecFit, "reviewer", contract.VerdictPass)
	spec.RecordedAt = spec.RecordedAt.AddDate(0, 0, 1)
	confirmed := confirmation(re.Spec)
	confirmed.RecordedAt = spec.RecordedAt.Add(time.Second)
	re.Approvals = append(re.Approvals, spec, confirmed)
	if d := decide(t, re); action(t, re) != "review_gate_B" || d.State != "plan" || len(Applicable(re)) != 3 {
		t.Fatalf("old Plan approvals reused: %+v %+v", d, Applicable(re)) // A, Spec confirmation, C
	}
	at := func(a contract.Approval, specRevision string, after time.Duration) contract.Approval {
		a.SpecRevision, a.RecordedAt = specRevision, confirmed.RecordedAt.Add(after)
		return a
	}
	verdict := approval(re.Plan, contract.GatePlanFit, "reviewer", contract.VerdictPass)
	human := confirmation(re.Plan)
	for _, tc := range []struct {
		name, want string
		records    []contract.Approval
	}{
		{"no binding", "review_gate_B", []contract.Approval{at(verdict, "", time.Second), at(human, "", 2*time.Second)}},
		{"other Spec revision", "review_gate_B", []contract.Approval{at(verdict, "0", time.Second), at(human, "0", 2*time.Second)}},
		{"before the Spec confirmation", "review_gate_B", []contract.Approval{at(verdict, "1", -time.Second), at(human, "1", time.Second)}},
		{"same instant as the Spec confirmation", "review_gate_B", []contract.Approval{at(verdict, "1", 0), at(human, "1", time.Second)}},
		{"unbound confirmation", "confirm_plan", []contract.Approval{at(verdict, "1", time.Second), at(human, "", 2*time.Second)}},
		{"new review and confirmation", "build", []contract.Approval{at(verdict, "1", time.Second), at(human, "1", 2*time.Second)}},
	} {
		j := re
		j.Approvals = append(append([]contract.Approval(nil), re.Approvals...), tc.records...)
		if got := action(t, j); got != tc.want {
			t.Fatalf("%s: got %s want %s", tc.name, got, tc.want)
		}
		// An unchanged resume, or a repeated Spec confirmation, decides the same.
		repeat := confirmed
		repeat.RecordedAt = repeat.RecordedAt.Add(time.Hour)
		j.Approvals = append([]contract.Approval{repeat}, j.Approvals...)
		if got := action(t, j); got != tc.want {
			t.Fatalf("%s resumed: got %s want %s", tc.name, got, tc.want)
		}
		if tc.want == "build" {
			// A revised Spec discards them although the Plan is unchanged.
			j.Spec.Revision = "2"
			next := approval(j.Spec, contract.GateSpecFit, "reviewer", contract.VerdictPass)
			next.RecordedAt = confirmed.RecordedAt.AddDate(0, 0, 1)
			done := confirmation(j.Spec)
			done.RecordedAt = next.RecordedAt.Add(time.Second)
			j.Approvals = append(j.Approvals, next, done)
			if got := action(t, j); got != "review_gate_B" {
				t.Fatalf("revised Spec kept the Plan: %s", got)
			}
		}
	}
}

// 01.1 01.2
func TestScenario01ResumeAndAmendAdjustment(t *testing.T) {
	i := gated()
	i.Existing, i.RecordedRoute = true, contract.RouteAdjustment
	i.Implementation = Subject{}
	i.Supplied, i.Exploratory, i.Fix, i.NewFeature, i.UnclaimedFeature, i.FullFeature, i.MultiPhase = true, true, true, true, true, true, true
	i.AssessmentRevision = i.IntakeRevision
	if d := decide(t, i); d.Route != contract.RouteAdjustment || action(t, i) != "build" || d.ExitCode() != contract.ExitOK {
		t.Fatalf("01.1: intake repeated or route lost: %+v", d)
	}
	i.Supplied, i.Fix, i.Exploratory = false, false, false
	i.Changed = true
	if d := decide(t, i); d.Route != contract.RouteAmend || action(t, i) != "amend_and_reconfirm_outcome" || d.ExitCode() != contract.ExitDecisionRequired {
		t.Fatalf("01.2: stale build continued: %+v", d)
	}
	i.IntakeRevision = "i2"
	i.BrainstormRevision = "i2"
	if got := action(t, i); got != "assess_intake_grill_me" {
		t.Fatalf("01.2: not reassessed: %s", got)
	}
	// Reclassified with amended dependents: old PASS and confirmations drop.
	i.AssessmentRevision, i.Changed = "i2", false
	i.RecordedRoute = contract.RouteFullFeature
	i.PRD = contract.NewEvidenceRef(contract.EvidenceArtifact, "prd.md", "", "p2")
	i.Spec.Revision, i.Plan.Revision, i.Approach.Revision = "2", "2", "2"
	if got := action(t, i); got != "review_gate_A" || len(Applicable(i)) != 0 {
		t.Fatalf("01.2: dependents not invalidated: %s %+v", got, Applicable(i))
	}
}

// 03.2
func TestScenario03MaintenanceEscalation(t *testing.T) {
	i := base()
	i.Existing, i.RecordedRoute, i.Fix = true, contract.RouteFixMaintenance, true
	if got := action(t, i); got != "build" {
		t.Fatal(got)
	}
	i.Changed = true
	i.Implementation = Subject{"code", "1", "builder"}
	if d := decide(t, i); action(t, i) != "amend_and_reconfirm_outcome" || d.State == "complete" || d.ExitCode() != contract.ExitDecisionRequired {
		t.Fatalf("expanded work not halted: %+v", d)
	}
	i.Changed, i.Fix, i.IntakeRevision, i.IntakeConfirmed = false, false, "i2", false
	i.RecordedRoute, i.Implementation = contract.RouteFullFeature, Subject{}
	if got := action(t, i); got != "assess_intake_grill_me" {
		t.Fatal(got)
	}
	i.AssessmentRevision = "i2"
	if got := action(t, i); got != "confirm_outcome" {
		t.Fatal(got)
	}
}

// 06.3: a changed PRD revision is reconfirmed even after S and P.
func TestScenario06ChangedPRDReference(t *testing.T) {
	i := gated()
	i.FullFeature, i.PRDReference = true, true
	i.PRD = contract.NewEvidenceRef(contract.EvidenceArtifact, "prd.md", "", "p1")
	i.Approvals = append(i.Approvals, confirmation(Subject{ID: "prd.md", Revision: "p1"}))
	if got := action(t, i); got != "verify_tests" {
		t.Fatal(got)
	}
	i.PRD = contract.NewEvidenceRef(contract.EvidenceArtifact, "prd.md", "", "p2")
	if d := decide(t, i); action(t, i) != "confirm_prd_reference" || d.ExitCode() != contract.ExitDecisionRequired {
		t.Fatalf("%+v", d)
	}
}

// 06.4 06.5 07.1 07.2 07.3 07.4: a CHANGES verdict holds its gate, over an
// existing confirmation, green tests and verification, until a newer PASS.
func TestScenario07ChangesHoldTheGate(t *testing.T) {
	for _, tc := range []struct {
		id, action, after string
		gate              contract.Gate
		subject           func(Input) Subject
	}{
		{"07.1 06.4 Spec contradiction or orphan scope", "review_gate_A", "confirm_spec", contract.GateSpecFit, func(i Input) Subject { return i.Spec }},
		{"07.2 Plan", "review_gate_B", "confirm_plan", contract.GatePlanFit, func(i Input) Subject { return i.Plan }},
		{"07.3 06.5 approach omission", "review_gate_C", "verify_tests", contract.GateApproach, func(i Input) Subject { return i.Approach }},
		{"07.4 06.5 green tests hide a defect", "review_gate_D", "verify_tests", contract.GateImplementation, func(i Input) Subject { return i.Implementation }},
	} {
		t.Run(tc.id, func(t *testing.T) {
			i := gated()
			i.TestsPassed = true
			i.Verification = []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceTest, "t", "", "1")}
			ch := approval(tc.subject(i), tc.gate, "reviewer", contract.VerdictChanges)
			ch.RecordedAt = ch.RecordedAt.Add(time.Minute)
			i.Approvals = append(i.Approvals, ch)
			if d := decide(t, i); action(t, i) != tc.action || d.State == "complete" || d.State == "publication_ready" {
				t.Fatalf("advanced past CHANGES: %+v", d)
			}
			pass := approval(tc.subject(i), tc.gate, "reviewer", contract.VerdictPass)
			pass.RecordedAt = pass.RecordedAt.Add(time.Hour)
			if tc.gate == contract.GatePlanFit {
				pass.SpecRevision = i.Spec.Revision
			}
			i.Approvals = append(i.Approvals, pass)
			want := tc.after
			if want == "verify_tests" {
				want = "reconcile_documentation" // tests already passed
			}
			// 07.1 07.2: a fresh PASS still waits for a later human confirmation.
			if got := action(t, i); got != want {
				t.Fatalf("got %s want %s", got, want)
			}
		})
	}
	// 07.2: an isolated Plan PASS waits for the human.
	i := gated()
	i.Approvals = i.Approvals[:3]
	if d := decide(t, i); action(t, i) != "confirm_plan" || d.ExitCode() != contract.ExitDecisionRequired {
		t.Fatalf("07.2: %+v", d)
	}
	// 07.4: the repaired revision needs a fresh D.
	i = gated()
	i.Implementation.Revision = "2"
	if got := action(t, i); got != "review_gate_D" {
		t.Fatalf("07.4: old D reused: %s", got)
	}
}

// 07.5 07.6 07.7: only an independent R verdict selects the re-entry point.
func TestScenario07Rework(t *testing.T) {
	for _, tc := range []struct {
		id    string
		class contract.ReworkClass
		want  string
	}{
		{"07.5 accepted behavior changes", contract.ReworkSpecChange, "reenter_spec"},
		{"07.6 approved intent changes", contract.ReworkIntentChange, "reenter_intake"},
		{"07.7 promised behavior restored", contract.ReworkRepair, "repair_implementation"},
	} {
		t.Run(tc.id, func(t *testing.T) {
			i := gated()
			i.TestsPassed = true
			i.Verification = []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceTest, "t", "", "1")}
			i.Rework, i.ReworkClass = Subject{"request", "1", "author"}, tc.class
			if got := action(t, i); got != "review_gate_R" {
				t.Fatalf("classification trusted without R: %s", got)
			}
			s := i.Rework
			s.ID += "#" + string(tc.class)
			i.Approvals = append(i.Approvals, approval(s, contract.GateRework, "author", contract.VerdictPass))
			if got := action(t, i); got != "review_gate_R" {
				t.Fatalf("self-classification accepted: %s", got)
			}
			i.Approvals = append(i.Approvals, approval(s, contract.GateRework, "reviewer", contract.VerdictPass))
			d := decide(t, i)
			if got := action(t, i); got != tc.want || d.State != "rework" || len(d.NextActions) != 1 {
				t.Fatalf("got %s %+v", got, d)
			}
		})
	}
	// 07.7: after the repair a fresh D is required.
	i := gated()
	i.Implementation.Revision = "2"
	if got := action(t, i); !reflect.DeepEqual(got, "review_gate_D") {
		t.Fatal(got)
	}
}
