package workflow

import (
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func base() Input {
	return Input{SchemaVersion: contract.SchemaVersion, Job: contract.JobRef{ID: "j", Revision: "r"}, Mode: "factory", IntakeRevision: "i", AssessmentRevision: "i", IntakeConfirmed: true}
}
func action(t *testing.T, i Input) string {
	t.Helper()
	d, e := Evaluate(i)
	if e != nil {
		t.Fatal(e)
	}
	if e = d.Validate(); e != nil {
		t.Fatal(e)
	}
	if len(d.NextActions) == 0 {
		return ""
	}
	return d.NextActions[0].Name
}
func TestRoutes(t *testing.T) {
	tests := []struct {
		name string
		set  func(*Input)
		want contract.Route
	}{
		{"resume", func(i *Input) { i.Existing = true; i.RecordedRoute = contract.RoutePlanOnly; i.Supplied = true }, contract.RoutePlanOnly},
		{"amend", func(i *Input) { i.Changed = true; i.Supplied = true }, contract.RouteAmend},
		{"supplied", func(i *Input) { i.Supplied = true; i.Exploratory = true }, contract.RouteSuppliedTask},
		{"explore", func(i *Input) { i.Exploratory = true }, contract.RouteExplore},
		{"fix", func(i *Input) { i.Fix = true }, contract.RouteFixMaintenance},
		{"small capability", func(i *Input) {
			i.NewFeature = true
			i.UnclaimedFeature = true
			i.FullFeature = true
			i.Steps = 1
			i.Criteria = true
			i.ContextBelowBudget = true
			i.PlanOnlyConfirmed = true
		}, contract.RoutePlanOnly},
		{"multi phase", func(i *Input) {
			i.NewFeature = true
			i.FullFeature = true
			i.MultiPhase = true
			i.Steps = 1
			i.Criteria = true
			i.ContextBelowBudget = true
			i.PlanOnlyConfirmed = true
		}, contract.RouteFullFeature},
		{"adjustment", func(i *Input) { i.Adjustment = true }, contract.RouteAdjustment},
		{"other", func(i *Input) {}, contract.RouteOther},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			i := base()
			tt.set(&i)
			if got := Route(i); got != tt.want {
				t.Fatalf("%s != %s", got, tt.want)
			}
		})
	}
}
func approval(s Subject, g contract.Gate, actor string, v contract.Verdict) contract.Approval {
	return contract.Approval{Kind: contract.ApprovalIndependentVerdict, Gate: g, Verdict: v, Subject: s.ID, SubjectRevision: s.Revision, Producer: s.Producer, Actor: actor, RecordedAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceReview, "review", "", s.Revision)}}
}
func confirmation(s Subject) contract.Approval {
	a := approval(s, contract.GateSpecFit, "human", contract.VerdictPass)
	a.Kind = contract.ApprovalArtifactConfirmation
	a.Gate = ""
	a.Verdict = ""
	a.RecordedAt = a.RecordedAt.Add(time.Second)
	return a
}

// onSpec records a Plan approval as made against Spec revision rev, after that
// Spec's confirmation.
func onSpec(a contract.Approval, rev string) contract.Approval {
	a.SpecRevision = rev
	a.RecordedAt = a.RecordedAt.Add(2 * time.Second)
	return a
}
func TestGatesAndRevisions(t *testing.T) {
	i := base()
	i.Spec = Subject{"spec", "1", "builder"}
	i.Plan = Subject{"plan", "1", "planner"}
	i.Approach = Subject{"approach", "1", "builder"}
	i.Implementation = Subject{"code", "1", "builder"}
	if got := action(t, i); got != "review_gate_A" {
		t.Fatal(got)
	}
	a := approval(i.Spec, contract.GateSpecFit, "builder", contract.VerdictPass)
	i.Approvals = append(i.Approvals, a)
	if got := action(t, i); got != "review_gate_A" {
		t.Fatal(got)
	}
	a.Actor = "reviewer"
	a.Producer = ""
	i.Approvals = append(i.Approvals, a)
	if got := action(t, i); got != "review_gate_A" {
		t.Fatal(got)
	}
	i.Approvals = append(i.Approvals, approval(i.Spec, contract.GateSpecFit, "reviewer", contract.VerdictPass))
	if got := action(t, i); got != "confirm_spec" {
		t.Fatal(got)
	}
	i.Approvals = append(i.Approvals, confirmation(i.Spec), onSpec(approval(i.Plan, contract.GatePlanFit, "reviewer", contract.VerdictPass), "1"), onSpec(confirmation(i.Plan), "1"))
	if got := action(t, i); got != "review_gate_C" {
		t.Fatal(got)
	}
	i.Approvals = append(i.Approvals, approval(i.Approach, contract.GateApproach, "reviewer", contract.VerdictPass))
	if got := action(t, i); got != "review_gate_D" {
		t.Fatal(got)
	}
	i.Approvals = append(i.Approvals, approval(i.Implementation, contract.GateImplementation, "reviewer", contract.VerdictPass))
	if got := action(t, i); got != "verify_tests" {
		t.Fatal(got)
	}
	i.Spec.Revision = "2"
	if got := action(t, i); got != "review_gate_A" {
		t.Fatal(got)
	}
}
func TestExceptionsAndPlanStops(t *testing.T) {
	i := base()
	i.Supplied = true
	i.Exploratory = true
	if got := action(t, i); got != "build" {
		t.Fatal(got)
	}
	i.Uncertain = true
	if got := action(t, i); got != "clarify_and_classify" {
		t.Fatal(got)
	}
	i.Uncertain = false
	i.MaintainerGates = true
	if got := action(t, i); got != "review_gate_A" {
		t.Fatal(got)
	}
	i = base()
	i.Mode = "plan"
	i.NewFeature = true
	i.UnclaimedFeature = true
	i.Steps = 1
	i.Criteria = true
	i.ContextBelowBudget = true
	i.PlanOnlyConfirmed = true
	i.Plan = Subject{"plan", "1", "planner"}
	i.Approvals = []contract.Approval{approval(i.Plan, contract.GatePlanFit, "reviewer", contract.VerdictPass), confirmation(i.Plan)}
	if got := action(t, i); got != "" {
		t.Fatal(got)
	}
}
func TestStrictJSONAndAssessment(t *testing.T) {
	if _, err := DecodeInput(strings.NewReader(`{"schemaVersion":1,"job":{"id":"j","revision":"r"},"mode":"factory","extra":true}`)); err == nil {
		t.Fatal("unknown field accepted")
	}
	i := base()
	i.AssessmentRevision = "old"
	if got := action(t, i); got != "assess_intake_grill_me" {
		t.Fatal(got)
	}
}

func TestReworkClassificationBound(t *testing.T) {
	i := base()
	i.Rework = Subject{"request", "1", "author"}
	i.ReworkClass = contract.ReworkPlanChange
	classified := i.Rework
	classified.ID += "#" + string(i.ReworkClass)
	i.Approvals = []contract.Approval{approval(classified, contract.GateRework, "reviewer", contract.VerdictPass)}
	if got := action(t, i); got != "reenter_plan" {
		t.Fatal(got)
	}
	i.ReworkClass = contract.ReworkRepair
	if got := action(t, i); got != "review_gate_R" {
		t.Fatal(got)
	}
}
func TestResumePlanOnlyEligibility(t *testing.T) {
	i := base()
	i.Existing = true
	i.RecordedRoute = contract.RoutePlanOnly
	if got := action(t, i); got != "review_gate_B" {
		t.Fatal(got)
	}
}

func TestPlanOnlyConfirmationCoversOutcomeOnlyWhenEligible(t *testing.T) {
	i := base()
	i.IntakeConfirmed = false
	i.NewFeature, i.UnclaimedFeature = true, true
	i.Steps, i.Criteria, i.ContextBelowBudget, i.PlanOnlyConfirmed = 1, true, true, true
	for _, tc := range []struct {
		name string
		set  func(*Input)
		want string
	}{
		{"eligible", func(*Input) {}, "review_gate_B"},
		{"unconfirmed", func(i *Input) { i.PlanOnlyConfirmed = false }, "confirm_outcome"},
		{"ineligible", func(i *Input) { i.ProductDecision = true }, "confirm_outcome"},
		{"changed intent", func(i *Input) { i.Changed = true }, "amend_and_reconfirm_outcome"},
		{"stale assessment", func(i *Input) { i.AssessmentRevision = "old" }, "assess_intake_grill_me"},
		{"uncertain", func(i *Input) { i.Uncertain = true }, "clarify_and_classify"},
		{"recorded route without eligibility", func(i *Input) {
			i.Existing, i.RecordedRoute, i.UnclaimedFeature = true, contract.RoutePlanOnly, false
		}, "confirm_outcome"},
		{"maintainer gates", func(i *Input) { i.MaintainerGates = true }, "review_gate_A"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := i
			tc.set(&input)
			if got := action(t, input); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestPRDAndReference(t *testing.T) {
	i := base()
	i.FullFeature = true
	if got := action(t, i); got != "prepare_prd" {
		t.Fatal(got)
	}
	i.PRD = contract.NewEvidenceRef(contract.EvidenceArtifact, "prd.md", "", "p1")
	if got := action(t, i); got != "review_gate_A" {
		t.Fatal(got)
	}
	i.PRDReference = true
	if got := action(t, i); got != "confirm_prd_reference" {
		t.Fatal(got)
	}
	i.Approvals = append(i.Approvals, confirmation(Subject{ID: "prd.md", Revision: "p1"}))
	if got := action(t, i); got != "review_gate_A" {
		t.Fatal(got)
	}
	i.PRD = contract.NewEvidenceRef(contract.EvidenceArtifact, "prd.md", "", "p2")
	if got := action(t, i); got != "confirm_prd_reference" {
		t.Fatal(got)
	}
}

func TestConfirmationMustFollowLatestCurrentReview(t *testing.T) {
	i := base()
	i.Spec = Subject{"spec", "s1", "builder"}
	pass := approval(i.Spec, contract.GateSpecFit, "reviewer", contract.VerdictPass)
	early := confirmation(i.Spec)
	early.RecordedAt = pass.RecordedAt.Add(-time.Second)
	i.Approvals = []contract.Approval{early, pass}
	if got := action(t, i); got != "confirm_spec" {
		t.Fatal(got)
	}
	early.RecordedAt = pass.RecordedAt.Add(time.Second)
	early.Evidence[0] = contract.NewEvidenceRef(contract.EvidenceApproval, "approval", "", "stale")
	i.Approvals[0] = early
	if got := action(t, i); got != "confirm_spec" {
		t.Fatal(got)
	}
	i.Approvals[0] = confirmation(i.Spec)
	if got := action(t, i); got != "review_gate_B" {
		t.Fatal(got)
	}
	newer := pass
	newer.RecordedAt = pass.RecordedAt.Add(2 * time.Second)
	i.Approvals = append(i.Approvals, newer)
	if got := action(t, i); got != "confirm_spec" {
		t.Fatal(got)
	}
	newer.Evidence = nil
	i.Approvals[len(i.Approvals)-1] = newer
	if got := action(t, i); got != "review_gate_A" {
		t.Fatal(got)
	}
}

func TestVerificationEvidence(t *testing.T) {
	i := base()
	i.Supplied = true
	i.Implementation = Subject{"code", "r1", "builder"}
	i.TestsPassed = true
	i.DocumentationReady = true
	i.ProtectedReady = true
	if got := action(t, i); got != "verify_tests" {
		t.Fatal(got)
	}
	i.Verification = []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceTest, "tests", "", "old")}
	if got := action(t, i); got != "verify_tests" {
		t.Fatal(got)
	}
	i.Verification = []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceTest, "tests", "", "r1")}
	if got := action(t, i); got != "check_publication_readiness" {
		t.Fatal(got)
	}
}

func TestExplorationOrderAndUnclaimed(t *testing.T) {
	i := base()
	i.Exploratory = true
	i.AssessmentRevision = ""
	if got := action(t, i); got != "brainstorm" {
		t.Fatal(got)
	}
	i.BrainstormRevision = i.IntakeRevision
	if got := action(t, i); got != "assess_intake_grill_me" {
		t.Fatal(got)
	}
	i.AssessmentRevision = i.IntakeRevision
	if got := action(t, i); got != "classify" {
		t.Fatal(got)
	}
	i = base()
	i.NewFeature = true
	i.FullFeature = true
	i.Steps = 1
	i.Criteria = true
	i.ContextBelowBudget = true
	i.PlanOnlyConfirmed = true
	if Route(i) != contract.RouteFullFeature {
		t.Fatal("claimed feature selected plan-only")
	}
	i.UnclaimedFeature = true
	if Route(i) != contract.RoutePlanOnly {
		t.Fatal("unclaimed feature missed plan-only")
	}
}

// gated returns a "route other" input that passed A, B, C and D.
func gated() Input {
	i := base()
	i.Spec = Subject{"spec", "1", "builder"}
	i.Plan = Subject{"plan", "1", "planner"}
	i.Approach = Subject{"approach", "1", "builder"}
	i.Implementation = Subject{"code", "1", "builder"}
	i.Approvals = []contract.Approval{approval(i.Spec, contract.GateSpecFit, "reviewer", contract.VerdictPass), confirmation(i.Spec),
		onSpec(approval(i.Plan, contract.GatePlanFit, "reviewer", contract.VerdictPass), "1"), onSpec(confirmation(i.Plan), "1"),
		approval(i.Approach, contract.GateApproach, "reviewer", contract.VerdictPass),
		approval(i.Implementation, contract.GateImplementation, "reviewer", contract.VerdictPass)}
	return i
}

func TestCompletionIndependentOfPublicationReadiness(t *testing.T) {
	i := gated()
	i.TestsPassed = true
	i.Verification = []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceTest, "t.txt", "", "1")}
	for _, tc := range []struct {
		docs, protected, pub bool
		next, state          string
	}{
		{false, false, false, "reconcile_documentation", "implementation"},
		{true, false, false, "review_protected_configuration", "complete"},
		{true, true, false, "check_publication_readiness", "complete"},
		{true, true, true, "", "publication_ready"},
	} {
		i.DocumentationReady, i.ProtectedReady, i.PublicationReady = tc.docs, tc.protected, tc.pub
		d, err := Evaluate(i)
		if err != nil || d.State != tc.state || action(t, i) != tc.next {
			t.Fatalf("%+v: %+v %v", tc, d, err)
		}
	}
	i.TestsPassed = false
	if d, _ := Evaluate(i); d.State == "complete" {
		t.Fatal("complete without passing tests")
	}
}

func decide(t *testing.T, i Input) contract.Decision {
	t.Helper()
	d, err := Evaluate(i)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestManagedFeatureDispositionAtExistingGate(t *testing.T) {
	i := gated()
	i.ManagedFeature = true
	// Preconfirmed Spec with an unresolved disposition still fails closed, at
	// the same confirm_spec decision (no separate gate).
	for _, disp := range []contract.Disposition{contract.DispositionNone, contract.DispositionConflict} {
		i.FeatureDisposition = disp
		d := decide(t, i)
		if action(t, i) != "confirm_spec" || d.Outcome != contract.OutcomeDecisionRequired || len(d.Blockers) != 1 ||
			!strings.Contains(d.Blockers[0].Message, "disposition unresolved") {
			t.Fatalf("%q: %+v", disp, d)
		}
	}
	// Unconfirmed Spec: one decision covers confirmation and disposition.
	j := i
	j.Approvals = j.Approvals[:1]
	if d := decide(t, j); action(t, j) != "confirm_spec" || len(d.Blockers) != 1 || !strings.Contains(d.Blockers[0].Message, "record exactly one feature disposition") {
		t.Fatalf("%+v", d)
	}
	// Operational needs the authenticated non-product fact.
	i.FeatureDisposition = contract.DispositionOperational
	if got := action(t, i); got != "confirm_spec" {
		t.Fatalf("operational without non-product fact: %s", got)
	}
	i.NonProduct = true
	if got := action(t, i); got != "verify_tests" {
		t.Fatal(got)
	}
	i.NonProduct = false
	i.FeatureDisposition = contract.DispositionInitiative
	if got := action(t, i); got != "verify_tests" {
		t.Fatal(got)
	}
	// Plan-only resolves at its Plan confirmation, same rules.
	po := gated()
	po.Existing, po.RecordedRoute, po.ManagedFeature, po.FeatureDisposition = true, contract.RoutePlanOnly, true, contract.DispositionOperational
	if got := action(t, po); got != "confirm_plan" {
		t.Fatalf("plan-only product as operational: %s", got)
	}
	po.NonProduct = true
	if got := action(t, po); got != "verify_tests" {
		t.Fatal(got)
	}
	// Supplied and fix work (including operational maintenance) never need one.
	for _, set := range []func(*Input){func(x *Input) { x.Supplied = true }, func(x *Input) { x.Fix = true }} {
		s := base()
		set(&s)
		s.ManagedFeature, s.Implementation = true, Subject{"code", "1", "builder"}
		if got := action(t, s); got != "verify_tests" {
			t.Fatal(got)
		}
	}
	// Product work: operational never satisfies it, even with the fact.
	f := gated()
	f.FullFeature, f.ManagedFeature, f.FeatureDisposition, f.NonProduct = true, true, contract.DispositionOperational, true
	f.PRD = contract.NewEvidenceRef(contract.EvidenceArtifact, "prd.md", "", "p1")
	if got := action(t, f); got != "confirm_spec" {
		t.Fatal(got)
	}
	f.FeatureDisposition = contract.DispositionInitiative
	if got := action(t, f); got != "verify_tests" {
		t.Fatal(got)
	}
	f.FeatureDisposition = "bogus"
	if _, err := Evaluate(f); err == nil {
		t.Fatal("invalid disposition accepted")
	}
}

func TestApplicableApprovals(t *testing.T) {
	i := gated()
	stale := approval(Subject{"spec", "0", "builder"}, contract.GateSpecFit, "reviewer", contract.VerdictPass)
	self := approval(i.Plan, contract.GatePlanFit, "planner", contract.VerdictPass)
	acc := contract.Approval{Kind: contract.ApprovalAcceptance, Subject: "job:j", SubjectRevision: "r", Actor: "op", RecordedAt: time.Now()}
	i.Approvals = append(i.Approvals, stale, self, acc)
	got := Applicable(i)
	if len(got) != 6 {
		t.Fatalf("%d: %+v", len(got), got)
	}
	for _, a := range got {
		if a.SubjectRevision == "0" || a.Actor == "planner" || a.Kind == contract.ApprovalAcceptance {
			t.Fatalf("inapplicable approval listed: %+v", a)
		}
	}
	// A later CHANGES supersedes the PASS and its confirmation, and with them
	// the Plan records made against that confirmed Spec (C and D remain).
	ch := approval(i.Spec, contract.GateSpecFit, "reviewer", contract.VerdictChanges)
	ch.RecordedAt = ch.RecordedAt.Add(time.Hour)
	i.Approvals = append(i.Approvals, ch)
	if got := Applicable(i); len(got) != 2 {
		t.Fatalf("%d: %+v", len(got), got)
	}
}
