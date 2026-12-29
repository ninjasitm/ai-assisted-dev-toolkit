// Package workflow evaluates supplied workflow facts without performing effects.
package workflow

import (
	"fmt"
	"io"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// Input is a reconciled snapshot. Callers must obtain facts and approvals from
// their authoritative stores; this package neither authenticates nor persists them.
type Input struct {
	SchemaVersion      int                    `json:"schemaVersion"`
	Job                contract.JobRef        `json:"job"`
	Mode               string                 `json:"mode"` // plan or factory
	Existing           bool                   `json:"existing"`
	RecordedRoute      contract.Route         `json:"recordedRoute,omitempty"`
	Changed            bool                   `json:"changed"`
	Supplied           bool                   `json:"supplied"`
	Exploratory        bool                   `json:"exploratory"`
	Uncertain          bool                   `json:"uncertain"`
	Fix                bool                   `json:"fix"`
	NewFeature         bool                   `json:"newFeature"`
	UnclaimedFeature   bool                   `json:"unclaimedFeature"`
	MultiPhase         bool                   `json:"multiPhase"`
	Steps              int                    `json:"steps"`
	Criteria           bool                   `json:"criteria"`
	ProductDecision    bool                   `json:"productDecision"`
	ContextBelowBudget bool                   `json:"contextBelowBudget"`
	PlanOnlyConfirmed  bool                   `json:"planOnlyConfirmed"`
	FullFeature        bool                   `json:"fullFeature"`
	Adjustment         bool                   `json:"adjustment"`
	AssessmentRevision string                 `json:"assessmentRevision"`
	BrainstormRevision string                 `json:"brainstormRevision"`
	IntakeRevision     string                 `json:"intakeRevision"`
	IntakeConfirmed    bool                   `json:"intakeConfirmed"`
	MaintainerGates    bool                   `json:"maintainerGates"`
	PRD                contract.EvidenceRef   `json:"prd"`
	PRDReference       bool                   `json:"prdReference"`
	Spec               Subject                `json:"spec"`
	Plan               Subject                `json:"plan"`
	Approach           Subject                `json:"approach"`
	Implementation     Subject                `json:"implementation"`
	Rework             Subject                `json:"rework"`
	ReworkClass        contract.ReworkClass   `json:"reworkClass,omitempty"`
	Approvals          []contract.Approval    `json:"approvals,omitempty"`
	TestsPassed        bool                   `json:"testsPassed"`
	Verification       []contract.EvidenceRef `json:"verification,omitempty"`
	DocumentationReady bool                   `json:"documentationReady"`
	ProtectedReady     bool                   `json:"protectedReady"`
	PublicationReady   bool                   `json:"publicationReady"`
	// ManagedFeature marks a job that creates or adopts a durable feature
	// record (FR-13 promotion). FeatureDisposition is its authoritative
	// roadmap disposition; supplied and fix work never require one.
	// NonProduct is an externally authenticated fact that the feature is
	// genuinely non-product work; only then may operational classification
	// satisfy the disposition, and never on a full-feature route.
	ManagedFeature     bool                 `json:"managedFeature,omitempty"`
	FeatureDisposition contract.Disposition `json:"featureDisposition,omitempty"`
	NonProduct         bool                 `json:"nonProduct,omitempty"`
}

// Subject identifies exact material and its producer for independent review.
type Subject struct {
	ID       string `json:"id"`
	Revision string `json:"revision"`
	Producer string `json:"producer"`
}

func (i Input) Validate() error {
	if i.SchemaVersion != contract.SchemaVersion || i.Job.ID == "" || i.Job.Revision == "" {
		return fmt.Errorf("workflow: version and job identity required")
	}
	if i.Mode != "plan" && i.Mode != "factory" {
		return fmt.Errorf("workflow: invalid mode")
	}
	if i.Existing && (!i.RecordedRoute.Valid() || i.RecordedRoute == contract.RouteResume || i.RecordedRoute == contract.RouteAmend || i.RecordedRoute == contract.RouteExplore) {
		return fmt.Errorf("workflow: invalid recorded route")
	}
	if i.Steps < 0 {
		return fmt.Errorf("workflow: invalid step count")
	}
	if i.ReworkClass != "" && !i.ReworkClass.Valid() {
		return fmt.Errorf("workflow: invalid rework class")
	}
	switch i.FeatureDisposition {
	case contract.DispositionNone, contract.DispositionInitiative, contract.DispositionOperational, contract.DispositionConflict:
	default:
		return fmt.Errorf("workflow: invalid feature disposition")
	}
	return nil
}

// DecodeInput enforces the shared strict, versioned JSON contract.
func DecodeInput(r io.Reader) (Input, error) {
	var i Input
	err := contract.Decode(r, &i)
	return i, err
}

// Route returns the first applicable route. Assessment and clarifications are
// enforced separately by Evaluate. Resume retains its recorded route.
func Route(i Input) contract.Route {
	if i.Existing {
		if i.Changed {
			return contract.RouteAmend
		}
		return i.RecordedRoute
	}
	if i.Changed {
		return contract.RouteAmend
	}
	if i.Supplied {
		return contract.RouteSuppliedTask
	}
	if i.Exploratory || i.Uncertain {
		return contract.RouteExplore
	}
	if i.Fix {
		return contract.RouteFixMaintenance
	}
	if eligiblePlanOnly(i) {
		return contract.RoutePlanOnly
	}
	if i.FullFeature || i.MultiPhase {
		return contract.RouteFullFeature
	}
	if i.Adjustment {
		return contract.RouteAdjustment
	}
	return contract.RouteOther
}

func validSubject(s Subject) bool { return s.ID != "" && s.Revision != "" && s.Producer != "" }
func eligiblePlanOnly(i Input) bool {
	return i.NewFeature && i.UnclaimedFeature && !i.MultiPhase && i.Steps >= 1 && i.Steps <= 2 && i.Criteria && !i.ProductDecision && i.ContextBelowBudget && i.PlanOnlyConfirmed
}

func currentEvidence(evidence []contract.EvidenceRef, revision string) bool {
	for _, e := range evidence {
		if e.Revision == revision && revision != "" && e.Validate() == nil {
			return true
		}
	}
	return false
}

func latestVerdict(i Input, s Subject, gate contract.Gate) *contract.Approval {
	if !validSubject(s) {
		return nil
	}
	// A later CHANGES invalidates an earlier PASS, regardless of slice order.
	var last *contract.Approval
	for n := range i.Approvals {
		a := &i.Approvals[n]
		if a.Kind != contract.ApprovalIndependentVerdict || a.Gate != gate || a.Subject != s.ID || a.SubjectRevision != s.Revision || a.Producer != s.Producer || a.Actor == "" || a.Actor == s.Producer || a.RecordedAt.IsZero() {
			continue
		}
		if last == nil || a.RecordedAt.After(last.RecordedAt) || (a.RecordedAt.Equal(last.RecordedAt) && a.Verdict == contract.VerdictChanges) {
			last = a
		}
	}
	if last == nil || last.Validate() != nil || !currentEvidence(last.Evidence, s.Revision) {
		return nil
	}
	return last
}
func verdict(i Input, s Subject, gate contract.Gate) bool {
	a := latestVerdict(i, s, gate)
	return a != nil && a.Verdict == contract.VerdictPass
}
func confirmed(i Input, s Subject, after *contract.Approval) bool {
	return confirmationOf(i, s, after, "") != nil
}

// confirmationOf returns the earliest valid confirmation of s after the given
// approval, so a repeated confirmation never moves the point later records
// must follow. A nonempty specRevision also requires that Spec binding.
func confirmationOf(i Input, s Subject, after *contract.Approval, specRevision string) *contract.Approval {
	if s.ID == "" || s.Revision == "" {
		return nil
	}
	var first *contract.Approval
	for n := range i.Approvals {
		a := &i.Approvals[n]
		if a.Kind == contract.ApprovalArtifactConfirmation && a.Subject == s.ID && a.SubjectRevision == s.Revision && a.Validate() == nil && currentEvidence(a.Evidence, s.Revision) && (after == nil || a.RecordedAt.After(after.RecordedAt)) &&
			(specRevision == "" || a.SpecRevision == specRevision) && (first == nil || a.RecordedAt.Before(first.RecordedAt)) {
			first = a
		}
	}
	return first
}

func requiresSpec(i Input) bool {
	route := Route(i)
	return route == contract.RouteFullFeature || route == contract.RouteAdjustment || route == contract.RouteOther || i.MaintainerGates
}

// planPass returns the Plan PASS that counts, and the Spec revision its
// confirmation must carry. Where a Spec is required, the PASS must name the
// current Spec revision and follow that Spec's confirmation: a Plan reviewed
// before it, or against another revision, is discarded even if the Plan
// revision is unchanged.
func planPass(i Input) (*contract.Approval, string) {
	v := latestVerdict(i, i.Plan, contract.GatePlanFit)
	if v == nil || v.Verdict != contract.VerdictPass {
		return nil, ""
	}
	if !requiresSpec(i) {
		return v, ""
	}
	spec := latestVerdict(i, i.Spec, contract.GateSpecFit)
	if spec == nil || spec.Verdict != contract.VerdictPass {
		return nil, ""
	}
	c := confirmationOf(i, i.Spec, spec, "")
	if c == nil || v.SpecRevision != i.Spec.Revision || !v.RecordedAt.After(c.RecordedAt) {
		return nil, ""
	}
	return v, i.Spec.Revision
}

// DispositionResolved reports whether i's managed feature (if any) has the
// one disposition FR-13 accepts: an initiative association, or operational
// classification for authenticated non-product work outside full-feature
// routes. Supplied and fix work are exempt.
func DispositionResolved(i Input) bool {
	if !i.ManagedFeature || i.Supplied || i.Fix {
		return true
	}
	route := Route(i)
	switch i.FeatureDisposition {
	case contract.DispositionInitiative:
		return true
	case contract.DispositionOperational:
		return i.NonProduct && route != contract.RouteFullFeature
	}
	return false
}

// Applicable returns the approvals Evaluate honors for i's current subjects:
// the latest passing verdict per gate and the confirmations that follow it.
// Stale, superseded, self-reviewed and acceptance records are omitted. The
// result is a reference list for handoffs; it carries no authority.
func Applicable(i Input) []contract.Approval {
	var out []contract.Approval
	add := func(a *contract.Approval) {
		if a != nil {
			out = append(out, *a)
		}
	}
	if i.PRDReference {
		add(confirmationOf(i, Subject{ID: i.PRD.Ref, Revision: i.PRD.Revision}, nil, ""))
	}
	rework := i.Rework
	rework.ID += "#" + string(i.ReworkClass)
	spec := i.Spec
	if Route(i) == contract.RoutePlanOnly && !i.MaintainerGates {
		spec = Subject{} // plan-only ignores stale Specs, including their approvals
	}
	for _, g := range []struct {
		s       Subject
		gate    contract.Gate
		confirm bool
	}{{spec, contract.GateSpecFit, true}, {i.Plan, contract.GatePlanFit, true}, {i.Approach, contract.GateApproach, false},
		{i.Implementation, contract.GateImplementation, false}, {rework, contract.GateRework, false}} {
		v, basis := latestVerdict(i, g.s, g.gate), ""
		if g.gate == contract.GatePlanFit {
			v, basis = planPass(i)
		}
		if v == nil || v.Verdict != contract.VerdictPass {
			continue
		}
		add(v)
		if g.confirm {
			add(confirmationOf(i, g.s, v, basis))
		}
	}
	return out
}

// Evaluate returns one bounded next action, never an authorization to publish.
// Revisions must cover all dependent inputs, including repairs and amendments.
func Evaluate(i Input) (contract.Decision, error) {
	if err := i.Validate(); err != nil {
		return contract.Decision{}, err
	}
	route := Route(i)
	d := contract.Decision{SchemaVersion: contract.SchemaVersion, Job: i.Job, Route: route, State: "intake", Outcome: contract.OutcomeOK}
	next := func(name string) (contract.Decision, error) {
		d.NextActions = []contract.NextAction{{Name: name}}
		return d, nil
	}
	humanMsg := func(name, msg string) (contract.Decision, error) {
		d.Outcome = contract.OutcomeDecisionRequired
		d.Blockers = []contract.Blocker{{ID: name, Kind: contract.BlockerHumanDecision, Message: msg}}
		d.NextActions = []contract.NextAction{{Name: name, Instruction: msg}}
		return d, nil
	}
	human := func(name string) (contract.Decision, error) {
		d.Outcome = contract.OutcomeDecisionRequired
		d.Blockers = []contract.Blocker{{ID: name, Kind: contract.BlockerHumanDecision, Message: name}}
		return next(name)
	}
	if !(i.Existing && !i.Changed) && !i.Supplied && i.Exploratory && (i.IntakeRevision == "" || i.BrainstormRevision != i.IntakeRevision) {
		return next("brainstorm")
	}
	if i.IntakeRevision == "" || i.AssessmentRevision != i.IntakeRevision {
		return next("assess_intake_grill_me")
	}
	if i.Changed {
		return human("amend_and_reconfirm_outcome")
	}
	if i.Uncertain {
		return human("clarify_and_classify")
	}
	if route == contract.RouteExplore {
		return next("classify")
	}
	if !i.IntakeConfirmed && !i.Supplied && !i.Fix && !(route == contract.RoutePlanOnly && eligiblePlanOnly(i)) {
		return human("confirm_outcome")
	}
	if i.Rework.ID != "" {
		d.State = "rework"
		classified := i.Rework
		classified.ID += "#" + string(i.ReworkClass)
		if i.ReworkClass == "" || !verdict(i, classified, contract.GateRework) {
			return next("review_gate_R")
		}
		switch i.ReworkClass {
		case contract.ReworkIntentChange:
			return next("reenter_intake")
		case contract.ReworkSpecChange:
			return next("reenter_spec")
		case contract.ReworkPlanChange:
			return next("reenter_plan")
		case contract.ReworkRepair:
			return next("repair_implementation")
		}
	}
	spec := requiresSpec(i)
	plan := spec || route == contract.RoutePlanOnly
	if route == contract.RouteFullFeature {
		d.State = "prd"
		if i.PRD.Kind != contract.EvidenceArtifact || i.PRD.Revision == "" || i.PRD.Validate() != nil {
			return next("prepare_prd")
		}
		if i.PRDReference && !confirmed(i, Subject{ID: i.PRD.Ref, Revision: i.PRD.Revision}, nil) {
			return human("confirm_prd_reference")
		}
	}
	// FR-13: promotion completes at the existing Spec gate (Plan gate for
	// plan-only) and needs exactly one authoritative disposition. Product
	// (full-feature) work is never satisfied by operational classification.
	// The disposition is part of that confirmation decision, never a
	// separate gate; a confirmation without it is incomplete (fail closed).
	disposed := DispositionResolved(i)
	gate := func(name, artifact string, confirmedOK bool) (contract.Decision, error) {
		switch {
		case !confirmedOK && disposed:
			return human(name)
		case !confirmedOK:
			return humanMsg(name, "confirm the "+artifact+" and record exactly one feature disposition: an approved initiative, or operational classification only for authenticated non-product work")
		}
		return humanMsg(name, artifact+" confirmation incomplete: feature disposition unresolved; record exactly one disposition with the confirmation")
	}
	if spec {
		d.State = "spec"
		if !verdict(i, i.Spec, contract.GateSpecFit) {
			return next("review_gate_A")
		}
		if ok := confirmed(i, i.Spec, latestVerdict(i, i.Spec, contract.GateSpecFit)); !ok || !disposed {
			return gate("confirm_spec", "Spec", ok)
		}
	}
	if plan {
		d.State = "plan"
		pass, basis := planPass(i)
		if pass == nil {
			return next("review_gate_B")
		}
		if ok := confirmationOf(i, i.Plan, pass, basis) != nil; !ok || !disposed {
			return gate("confirm_plan", "Plan", ok)
		}
	}
	if i.Mode == "plan" {
		d.State = "approved"
		return d, nil
	}
	d.State = "implementation"
	if plan && !verdict(i, i.Approach, contract.GateApproach) {
		return next("review_gate_C")
	}
	if i.Implementation.ID == "" || i.Implementation.Revision == "" {
		return next("build")
	}
	if plan && !verdict(i, i.Implementation, contract.GateImplementation) {
		return next("review_gate_D")
	}
	verified := false
	for _, e := range i.Verification {
		if (e.Kind == contract.EvidenceTest || e.Kind == contract.EvidenceVerification) && e.Revision == i.Implementation.Revision && e.Revision != "" && e.Validate() == nil {
			verified = true
			break
		}
	}
	if !i.TestsPassed || !verified {
		return next("verify_tests")
	}
	// FR-8: implementation, required passing tests and reconciled
	// documentation (updated, or justified as not applicable) are complete.
	// Documentation is checked here only; protected configuration and
	// publication readiness gate publication only.
	if !i.DocumentationReady {
		return next("reconcile_documentation")
	}
	d.State = "complete"
	if !i.ProtectedReady {
		return human("review_protected_configuration")
	}
	if !i.PublicationReady {
		return next("check_publication_readiness")
	}
	d.State = "publication_ready"
	return d, nil
}
