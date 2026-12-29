package continuation

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/roadmaps"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/workflow"
)

// ---- protected simulate fixtures ----

const repo = "github.com/example/app"

var t0 = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

// prov simulates a protected provider keyed by action ID.
type prov struct {
	mu      sync.Mutex
	effects map[contract.ActionID]*state.ActionResult
	applies int
	loseAck bool // apply, then report a transport error once
}

func (p *prov) Apply(_ context.Context, id contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if r, ok := p.effects[id]; ok {
		return r, nil
	}
	r := &state.ActionResult{ExternalRef: string(in.Kind) + "/" + in.Revision}
	p.effects[id] = r
	p.applies++
	if p.loseAck {
		p.loseAck = false
		return nil, errors.New("transport timeout")
	}
	return r, nil
}

func (p *prov) Observe(_ context.Context, id contract.ActionID, _ contract.ActionIntent) (execution.Observation, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if r, ok := p.effects[id]; ok {
		return execution.Observation{State: execution.ObservedApplied, Result: r}, nil
	}
	return execution.Observation{State: execution.ObservedAbsent}, nil
}

func (p *prov) count() int { p.mu.Lock(); defer p.mu.Unlock(); return p.applies }

// sim is the protected CI host. Only the test mutates it.
type sim struct {
	mu       sync.Mutex
	facts    Facts
	factsErr error
	allowed  []contract.GrantScope
	grants   []authority.BoundGrant
	provs    map[contract.ActionKind]*prov
	current  int
}

func newSim(rev string) *sim {
	h := &sim{provs: map[contract.ActionKind]*prov{}}
	h.facts = Facts{Repository: repo, Revision: rev, IntakeConfirmed: true,
		DocumentationReady: true, ProtectedReady: true, PublicationReady: true}
	for _, k := range []contract.ActionKind{contract.ActionCreatePR, contract.ActionMerge, contract.ActionDeploy} {
		h.provs[k] = &prov{effects: map[contract.ActionID]*state.ActionResult{}}
	}
	return h
}

func (h *sim) Facts(context.Context, string) (Facts, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.facts, h.factsErr
}

func (h *sim) Current(context.Context, contract.ActionIntent) (authority.Facts, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.current++
	return authority.Facts{Allowed: h.allowed, Grants: h.grants, Now: time.Now(), HostProtections: true}, nil
}

func (h *sim) Provider(k contract.ActionKind) execution.Provider {
	if p := h.provs[k]; p != nil {
		return p
	}
	return nil
}

func (h *sim) set(f func(*Facts)) { h.mu.Lock(); f(&h.facts); h.mu.Unlock() }

// grant issues a protected grant bound to the exact intent Run will build.
func (h *sim) grant(job string, a ActionRequest, revoked bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	in := contract.ActionIntent{Kind: a.Kind, Repository: h.facts.Repository, Revision: h.facts.Revision, Job: job,
		Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment, Params: a.Params}
	s := contract.GrantScope{Action: in.Kind, Repository: in.Repository, Revision: in.Revision,
		Artifact: in.Artifact, Destination: in.Destination, Environment: in.Environment}
	g := contract.Grant{SchemaVersion: contract.SchemaVersion, ID: "g" + string(in.ID())[4:20], Scope: s,
		Issuer: "ci-admin", IssuedAt: time.Now().Add(-time.Hour), ExpiresAt: time.Now().Add(time.Hour)}
	if revoked {
		at := time.Now().Add(-time.Minute)
		g.RevokedAt = &at
	}
	h.allowed = append(h.allowed, s)
	h.grants = append(h.grants, authority.BoundGrant{Grant: g, ActionID: in.ID()})
}

var actions = []ActionRequest{
	{Kind: contract.ActionCreatePR, Destination: "main"},
	{Kind: contract.ActionMerge, Destination: "main"},
	{Kind: contract.ActionDeploy, Environment: "production"},
}

func (h *sim) grantAll(job string) {
	for _, a := range actions {
		h.grant(job, a, false)
	}
}

func (h *sim) applies() (n []int) {
	for _, a := range actions {
		n = append(n, h.provs[a.Kind].count())
	}
	return n
}

type env struct {
	t     *testing.T
	root  string
	state string
}

// newEnv creates a checkout with a bootstrapped roadmap pair (a local
// fixture write in a temp dir) and an absent state directory.
func newEnv(t *testing.T) *env {
	e := &env{t: t, root: t.TempDir(), state: filepath.Join(t.TempDir(), "state")}
	if _, code, err := roadmaps.Run(e.root, "", "bootstrap", true); err != nil || code != contract.ExitOK {
		t.Fatalf("roadmap bootstrap: %v %d", err, code)
	}
	return e
}

func prog() Progress {
	return Progress{IntakeRevision: "i1", AssessmentRevision: "i1",
		Implementation: workflow.Subject{ID: "impl", Producer: "builder"}}
}

// trust gives the host an approved identity, protected progress and the
// verified test IDs for the current revision.
func (h *sim) trust(job string, route contract.Route, mode string, p Progress, tests ...contract.EvidenceRef) {
	h.set(func(f *Facts) {
		f.Identity = &Identity{Job: job, Route: route, Mode: mode}
		f.Progress = &p
		f.VerifiedTests = nil
		for _, e := range tests {
			f.VerifiedTests = append(f.VerifiedTests, e.ID)
		}
	})
}

func (e *env) evidence(rev string) contract.EvidenceRef {
	e.t.Helper()
	name := "test-results/unit-" + rev + ".txt"
	data := []byte("ok 1 - suite at " + rev + "\n")
	if err := os.MkdirAll(filepath.Join(e.root, "test-results"), 0o700); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(e.root, filepath.FromSlash(name)), data, 0o600); err != nil {
		e.t.Fatal(err)
	}
	return contract.NewEvidenceRef(contract.EvidenceTest, name, contract.Digest(data), rev)
}

func supplied(job, rev string, ev ...contract.EvidenceRef) Input {
	return Input{SchemaVersion: 1, Command: CommandResume, Job: job, Repository: repo, Revision: rev,
		Requests: []contract.SourceRef{{Kind: contract.SourceTask, Ref: "docs/task.md"}},
		Workflow: prog(), Verification: ev}
}

// verification writes a verification-kind result (the kind roadmap delivery
// accepts) bound to rev.
func (e *env) verification(rev string) contract.EvidenceRef {
	t := e.evidence(rev)
	return contract.NewEvidenceRef(contract.EvidenceVerification, t.Ref, t.Digest, rev)
}

func (e *env) run(in Input, host Host) contract.Decision {
	e.t.Helper()
	data, err := json.Marshal(in)
	if err != nil {
		e.t.Fatal(err)
	}
	var d contract.Decision
	if host == nil {
		d, err = Run(context.Background(), e.root, e.state, data, nil)
	} else {
		d, err = Run(context.Background(), e.root, e.state, data, host)
	}
	if err != nil {
		e.t.Fatalf("Run: %v", err)
	}
	return d
}

func (e *env) job(id string) state.Job {
	e.t.Helper()
	s, err := state.Open(e.state, state.Options{})
	if err != nil {
		e.t.Fatal(err)
	}
	j, err := s.GetJob(id)
	if err != nil {
		e.t.Fatal(err)
	}
	return j
}

func hasNext(d contract.Decision, name string) bool {
	for _, n := range d.NextActions {
		if n.Name == name {
			return true
		}
	}
	return false
}

func hasBlocker(d contract.Decision, prefix string) bool {
	for _, b := range d.Blockers {
		if strings.HasPrefix(b.ID, prefix) {
			return true
		}
	}
	return false
}

func want(t *testing.T, d contract.Decision, code contract.ExitCode) {
	t.Helper()
	if d.ExitCode() != code {
		t.Fatalf("exit %d, want %d: %+v", d.ExitCode(), code, d)
	}
}

func identity(job string, route contract.Route, mode string) Identity {
	return Identity{Job: job, Route: route, Mode: mode}
}

// ---- tests ----

func TestUntrustedInputCannotCarryApprovals(t *testing.T) {
	e := newEnv(t)
	for _, doc := range []string{
		`{"schemaVersion":1,"command":"resume","job":"j","repository":"r","approvals":[]}`,
		`{"schemaVersion":1,"command":"resume","job":"j","repository":"r","acceptance":{}}`,
		`{"schemaVersion":1,"command":"resume","job":"j","repository":"r","workflow":{"intakeConfirmed":true}}`,
		`{"schemaVersion":1,"command":"resume","job":"j","repository":"r","workflow":{"publicationReady":true}}`,
		`{"schemaVersion":1,"command":"resume","job":"j","repository":"r","identity":{"route":"supplied_task"}}`,
		`{"schemaVersion":1,"command":"resume","job":"j","repository":"r","verifiedTests":["ev_x"]}`,
		`{"schemaVersion":2,"command":"resume","job":"j","repository":"r"}`,
		`{"schemaVersion":1,"command":"deploy","job":"j","repository":"r"}`,
		`not json`,
	} {
		if _, err := Run(context.Background(), e.root, e.state, []byte(doc), nil); err == nil {
			t.Errorf("accepted %s", doc)
		}
	}
}

func TestNilHostLocalResumeIsNonPrivileged(t *testing.T) {
	e := newEnv(t)
	ev := e.evidence("c1")
	in := supplied("j1", "c1", ev)

	// No trust: an absent job cannot be started.
	want(t, e.run(in, nil), contract.ExitFailure)

	if _, err := Start(e.state, identity("j1", contract.RouteSuppliedTask, "factory")); err != nil {
		t.Fatal(err)
	}
	d := e.run(in, nil)
	want(t, d, contract.ExitOK)
	// A digest alone never establishes passing tests.
	if !hasNext(d, "verify_tests") || d.State != "implementation" {
		t.Fatalf("local resume must not pass tests without protected attestation: %+v", d)
	}
	j := e.job("j1")
	if !j.HasEvidence(ev.ID) || j.Completion != contract.CompletionInProgress || j.Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("want evidence recorded without lifecycle change: %+v", j)
	}

	in.Actions = actions
	d = e.run(in, nil)
	want(t, d, contract.ExitRefused)
	if !hasBlocker(d, "no_trusted_host") {
		t.Fatalf("%+v", d)
	}

	// Fabricated evidence is an integrity failure, never success.
	bad := contract.NewEvidenceRef(contract.EvidenceTest, ev.Ref, contract.Digest([]byte("forged")), "c1")
	d = e.run(supplied("j1", "c1", bad), nil)
	want(t, d, contract.ExitFailure)
}

func TestPendingRecoveryIndependentOfPublication(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	h.facts.UnmatchedFeature = &contract.PendingReconciliation{SchemaVersion: 1, Feature: "F-1",
		Source: in.Requests[0], RecordedAt: time.Unix(0, 0)}
	d := e.run(in, h)
	want(t, d, contract.ExitOK)
	if !hasNext(d, "recover_pending") || !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("missing persistence warning or blocked delivery: %+v", d)
	}
	h.grant("", ActionRequest{Kind: contract.ActionRoadmapWrite, Artifact: "F-1", Destination: "pending",
		Params: map[string]string{"operation": "record_pending", "feature": "F-1", "source_kind": "task",
			"source_ref": "docs/task.md", "source_digest": "", "recorded_at": "1970-01-01T00:00:00Z"}}, false)
	for i := 0; i < 2; i++ {
		d = e.run(in, h)
		want(t, d, contract.ExitOK)
		if hasNext(d, "recover_pending") {
			t.Fatal(d)
		}
	}
	s, err := state.OpenExisting(e.state, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.ListPending()
	if err != nil || len(p) != 1 || p[0].Feature != "F-1" || !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("pending=%v err=%v effects=%v", p, err, h.applies())
	}
}

func TestAuthorizedPublicationAcceptanceAndChangedWork(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev1 := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev1)
	h.grantAll("j1")
	in := supplied("j1", "c1", ev1)
	in.Actions = actions

	// AC-7: absent job started from approved identity; PR -> merge -> deploy, zero prompts.
	d1 := e.run(in, h)
	want(t, d1, contract.ExitOK)
	if d1.State != "publication_ready" || len(d1.Blockers) != 0 || !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("%+v applies=%v", d1, h.applies())
	}
	j := e.job("j1")
	if j.Completion != contract.CompletionComplete || j.Acceptance != contract.AcceptanceUnaccepted || j.Publication != contract.PublicationPublished {
		t.Fatalf("AC-8 complete-unaccepted-published: %+v", j)
	}
	if !hasNext(d1, "await_operator_acceptance") {
		t.Fatalf("acceptance should be offered, not inferred: %+v", d1)
	}
	if _, err := os.Stat(filepath.Join(e.state, "handoffs", "j1.json")); err != nil {
		t.Fatalf("handoff: %v", err)
	}

	// Replay of the identical event: identical decision, no new effect.
	d2 := e.run(in, h)
	if !reflect.DeepEqual(d1, d2) || !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("replay drift:\n%+v\n%+v", d1, d2)
	}

	// Explicit operator acceptance through the protected host only.
	acc := &contract.Approval{Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject("j1"),
		SubjectRevision: d2.Job.Revision, Actor: "operator", RecordedAt: t0}
	h.set(func(f *Facts) { f.Acceptance = acc })
	d3 := e.run(in, h)
	want(t, d3, contract.ExitOK)
	if e.job("j1").Acceptance != contract.AcceptanceAccepted || hasNext(d3, "await_operator_acceptance") {
		t.Fatalf("acceptance not applied: %+v", d3)
	}
	if d4 := e.run(in, h); !reflect.DeepEqual(d3, d4) {
		t.Fatalf("accepted replay drift")
	}

	// Changed work (new revision) invalidates completion and acceptance.
	h.set(func(f *Facts) { f.Revision = "c2" })
	in2 := supplied("j1", "c2")
	in2.Actions = actions
	d5 := e.run(in2, h)
	want(t, d5, contract.ExitWaiting)
	j = e.job("j1")
	if j.Completion != contract.CompletionInProgress || j.Acceptance != contract.AcceptanceUnaccepted ||
		j.Publication != contract.PublicationNone || j.Attributes[AttrInvalidated] != "c1" || !hasNext(d5, "verify_tests") || !hasBlocker(d5, "publication_not_ready") {
		t.Fatalf("changed work not invalidated: %+v %+v", j, d5)
	}
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatal("effects ran before re-verification")
	}

	// Re-verified at c2 with fresh grants: new identities run once; the old
	// acceptance is stale and re-acceptance is offered.
	h.grantAll("j1")
	ev2 := e.evidence("c2")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev2)
	in2.Verification = []contract.EvidenceRef{ev2}
	d6 := e.run(in2, h)
	want(t, d6, contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{2, 2, 2}) || !hasNext(d6, "reaccept_changed_work") ||
		e.job("j1").Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("%+v applies=%v", d6, h.applies())
	}
}

func TestLostAcknowledgmentReconcilesWithoutDuplicate(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	h.provs[contract.ActionCreatePR].loseAck = true
	in := supplied("j1", "c1", ev)
	in.Actions = actions

	want(t, e.run(in, h), contract.ExitWaiting)
	// An event with no publication request reconciles only the lost result.
	observe := in
	observe.Actions = nil
	want(t, e.run(observe, h), contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 0, 0}) {
		t.Fatalf("observation repeated an effect: %v", h.applies())
	}
	want(t, e.run(in, h), contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("applies=%v", h.applies())
	}
}

func TestRevokedGrantRefusesThenFreshGrantContinues(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grant("j1", actions[0], false)
	h.grant("j1", actions[1], false)
	h.grant("j1", actions[2], true)
	in := supplied("j1", "c1", ev)
	in.Actions = actions

	d := e.run(in, h)
	want(t, d, contract.ExitRefused)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 0}) || e.job("j1").Publication != contract.PublicationPending {
		t.Fatalf("%+v applies=%v", d, h.applies())
	}
	h.mu.Lock()
	h.grants, h.allowed = nil, nil
	h.mu.Unlock()
	h.grantAll("j1")
	want(t, e.run(in, h), contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) || e.job("j1").Publication != contract.PublicationPublished {
		t.Fatalf("applies=%v", h.applies())
	}

	// Project restrictions only narrow: an empty list refuses everything new.
	in.Actions = []ActionRequest{{Kind: contract.ActionDeploy, Environment: "staging"}}
	h.grant("j1", in.Actions[0], false)
	in.Restrict = &[]contract.GrantScope{}
	want(t, e.run(in, h), contract.ExitRefused)
	if h.provs[contract.ActionDeploy].count() != 1 {
		t.Fatal("restricted deploy ran")
	}
}

func TestPlanOnlyResumesThroughGatesAndBindsTrustedProgress(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	plan := workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	approach := workflow.Subject{ID: "approach", Revision: "a1", Producer: "builder"}
	p := prog()
	p.Plan, p.Approach = plan, approach
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ev)
	in := supplied("j1", "c1", ev)
	in.Actions = actions[:1]
	verdict := func(g contract.Gate, s workflow.Subject, at time.Time) contract.Approval {
		return contract.Approval{Kind: contract.ApprovalIndependentVerdict, Gate: g, Verdict: contract.VerdictPass,
			Subject: s.ID, SubjectRevision: s.Revision, Actor: "reviewer", Producer: s.Producer, RecordedAt: at,
			Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceReview, "review/"+string(g), "", s.Revision)}}
	}

	// Without protected plan-only confirmation a resumed plan_only job is a
	// human decision and never completes or publishes.
	h.grant("j1", actions[0], false)
	d := e.run(in, h)
	want(t, d, contract.ExitDecisionRequired)
	if !hasBlocker(d, "confirm_plan_only") || e.job("j1").Completion == contract.CompletionComplete {
		t.Fatalf("%+v", d)
	}
	h.set(func(f *Facts) { f.PlanOnlyConfirmed = true })

	// Run 2 resumes the plan_only job; it waits for gate B (agent work).
	d = e.run(in, h)
	want(t, d, contract.ExitWaiting)
	if d.Route != contract.RoutePlanOnly || !hasNext(d, "review_gate_B") {
		t.Fatalf("%+v", d)
	}

	// Run 3 resumes the stored job: B passed, confirmation missing -> decision.
	h.set(func(f *Facts) { f.Approvals = []contract.Approval{verdict(contract.GatePlanFit, plan, t0)} })
	d = e.run(in, h)
	want(t, d, contract.ExitDecisionRequired)
	if !hasNext(d, "confirm_plan") {
		t.Fatalf("%+v", d)
	}

	// Host outage is waiting, distinct from a decision.
	h.mu.Lock()
	h.factsErr = errors.New("protected store offline")
	h.mu.Unlock()
	d = e.run(in, h)
	want(t, d, contract.ExitWaiting)
	if !hasBlocker(d, "host_unavailable") {
		t.Fatalf("%+v", d)
	}
	h.mu.Lock()
	h.factsErr = nil
	h.mu.Unlock()

	impl := workflow.Subject{ID: "impl", Revision: "c1", Producer: "builder"}
	conf := contract.Approval{Kind: contract.ApprovalArtifactConfirmation, Subject: plan.ID, SubjectRevision: plan.Revision,
		Actor: "operator", RecordedAt: t0.Add(time.Minute),
		Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceApproval, "confirm/plan", "", plan.Revision)}}
	approvals := []contract.Approval{verdict(contract.GatePlanFit, plan, t0), conf,
		verdict(contract.GateApproach, approach, t0), verdict(contract.GateImplementation, impl, t0)}

	// Approvals bind to protected progress: a host whose current plan is p2
	// does not honor p1 approvals even if the request names p1.
	p2 := p
	p2.Plan.Revision = "p2"
	h.trust("j1", contract.RoutePlanOnly, "factory", p2, ev)
	h.set(func(f *Facts) { f.Approvals = approvals })
	in.Workflow.Plan = plan
	d = e.run(in, h)
	if d.State == "publication_ready" || h.provs[contract.ActionCreatePR].count() != 0 {
		t.Fatalf("request progress bound stale approvals: %+v", d)
	}

	h.trust("j1", contract.RoutePlanOnly, "factory", p, ev)
	d = e.run(in, h)
	want(t, d, contract.ExitOK)
	if d.State != "publication_ready" || h.provs[contract.ActionCreatePR].count() != 1 {
		t.Fatalf("%+v", d)
	}

	// A /nitm:plan job never executes, even with approvals and grants.
	e2 := newEnv(t)
	h2 := newSim("c1")
	ev2 := e2.evidence("c1")
	h2.trust("j2", contract.RoutePlanOnly, "plan", p, ev2)
	h2.set(func(f *Facts) { f.Approvals = approvals; f.PlanOnlyConfirmed = true })
	h2.grant("j2", actions[0], false)
	in.Job = "j2"
	in.Verification = []contract.EvidenceRef{ev2}
	d = e2.run(in, h2)
	want(t, d, contract.ExitWaiting)
	if d.State != "approved" || h2.provs[contract.ActionCreatePR].count() != 0 {
		t.Fatalf("%+v", d)
	}
}

func TestPlanOnlyResumeWithoutRecordedEligibilityFailsClosed(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	p := prog()
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ev)
	h.set(func(f *Facts) { f.IntakeConfirmed, f.PlanOnlyConfirmed = false, true })
	in := supplied("j1", "c1", ev)
	in.Actions = actions[:1]
	h.grant("j1", actions[0], false)

	// Identity and the confirmation boolean carry no eligibility facts or
	// intake binding; neither can establish a valid eligible confirmation.
	d := e.run(in, h)
	if !hasNext(d, "confirm_outcome") || e.job("j1").Completion == contract.CompletionComplete || h.provs[contract.ActionCreatePR].count() != 0 {
		t.Fatalf("unsubstantiated plan-only confirmation passed: %+v", d)
	}
	h.set(func(f *Facts) { f.PlanOnlyConfirmed = false })
	d = e.run(in, h)
	if !hasNext(d, "confirm_outcome") || !hasBlocker(d, "confirm_plan_only") {
		t.Fatalf("missing confirmation passed: %+v", d)
	}
	h.set(func(f *Facts) { f.PlanOnlyConfirmed = true })
	in.Workflow.Changed = true
	d = e.run(in, h)
	if !hasNext(d, "amend_and_reconfirm_outcome") || h.provs[contract.ActionCreatePR].count() != 0 {
		t.Fatalf("changed intent passed: %+v", d)
	}
	in.Workflow.Changed = false
	h.set(func(f *Facts) { f.Identity.Route = contract.RouteOther })
	d = e.run(in, h)
	if !hasBlocker(d, "identity_mismatch") || h.provs[contract.ActionCreatePR].count() != 0 {
		t.Fatalf("mismatched identity passed: %+v", d)
	}
}

func TestPlanOnlyResumeSingleProtectedDecisionCoversOutcome(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	p := prog()
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ev)
	// The provider maps one current, explicit operator decision covering
	// both outcome and eligible plan-only to both authenticated facts.
	h.set(func(f *Facts) { f.IntakeConfirmed, f.PlanOnlyConfirmed = true, true })
	in := supplied("j1", "c1", ev)
	d := e.run(in, h)
	if !hasNext(d, "review_gate_B") || hasNext(d, "confirm_outcome") || hasBlocker(d, "confirm_plan_only") {
		t.Fatalf("single protected decision did not reach Plan review: %+v", d)
	}
	h.set(func(f *Facts) {
		f.Approvals = []contract.Approval{{
			Kind: contract.ApprovalIndependentVerdict, Gate: contract.GatePlanFit, Verdict: contract.VerdictPass,
			Subject: p.Plan.ID, SubjectRevision: p.Plan.Revision, Producer: p.Plan.Producer, Actor: "reviewer", RecordedAt: t0,
			Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceReview, "review/B", "", p.Plan.Revision)},
		}}
	})
	d = e.run(in, h)
	if !hasNext(d, "confirm_plan") || hasNext(d, "confirm_outcome") {
		t.Fatalf("Plan artifact confirmation was skipped or outcome repeated: %+v", d)
	}
}

func TestIdentityRequiredAndMustAgree(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.grantAll("j1")
	in := supplied("j1", "c1", ev)
	in.Actions = actions

	// No identity: an absent job is not started.
	h.set(func(f *Facts) { f.VerifiedTests = []string{ev.ID}; p := prog(); f.Progress = &p })
	want(t, e.run(in, h), contract.ExitFailure)

	// Job started by untrusted tooling as plan mode; host approves factory.
	if _, err := Start(e.state, identity("j1", contract.RouteSuppliedTask, "plan")); err != nil {
		t.Fatal(err)
	}
	rev := e.job("j1").Revision
	d := e.run(in, h)
	want(t, d, contract.ExitRefused)
	if !hasBlocker(d, "identity_missing") {
		t.Fatalf("%+v", d)
	}
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	d = e.run(in, h)
	want(t, d, contract.ExitRefused)
	if !hasBlocker(d, "identity_mismatch") || e.job("j1").Revision != rev || !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) {
		t.Fatalf("mismatched identity wrote or acted: %+v", d)
	}
	h.trust("j1", contract.RouteFullFeature, "plan", prog(), ev)
	want(t, e.run(in, h), contract.ExitRefused)
}

func TestTestAttestationFailsClosed(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	good, other := e.evidence("c1"), e.evidence("c1b")
	other = contract.NewEvidenceRef(contract.EvidenceTest, other.Ref, other.Digest, "c1")
	h.grantAll("j1")

	// Host attests nothing: digest-valid evidence does not pass tests.
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog())
	in := supplied("j1", "c1")
	in.Actions = actions
	d := e.run(in, h)
	want(t, d, contract.ExitWaiting)
	if !hasNext(d, "verify_tests") || !hasBlocker(d, "publication_not_ready") {
		t.Fatalf("%+v", d)
	}

	// Host attests an ID the run cannot find: still no pass.
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), good)
	d = e.run(in, h)
	if !hasNext(d, "verify_tests") || e.job("j1").Completion == contract.CompletionComplete {
		t.Fatalf("%+v", d)
	}

	// Mixed attested and unattested evidence: integrity failure, no effects.
	in.Verification = []contract.EvidenceRef{good, other}
	d = e.run(in, h)
	want(t, d, contract.ExitFailure)
	if !hasBlocker(d, "evidence_unattested:") || !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) ||
		e.job("j1").Completion == contract.CompletionComplete {
		t.Fatalf("%+v", d)
	}

	in.Verification = []contract.EvidenceRef{good}
	want(t, e.run(in, h), contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("applies=%v", h.applies())
	}
}

func TestRoadmapMustValidateBeforePublishing(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	md := filepath.Join(e.root, "docs", "roadmap.md")
	orig, err := os.ReadFile(md)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(md, append(orig, []byte("hand edit\n")...), 0o600); err != nil {
		t.Fatal(err)
	}
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	d := e.run(in, h)
	want(t, d, contract.ExitFailure)
	if !hasBlocker(d, "roadmap_inconsistent") || !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) {
		t.Fatalf("%+v", d)
	}
	if got, _ := os.ReadFile(md); string(got) != string(orig)+"hand edit\n" {
		t.Fatal("roadmap check wrote")
	}
	if err := os.WriteFile(md, orig, 0o600); err != nil {
		t.Fatal(err)
	}
	want(t, e.run(in, h), contract.ExitOK)
}

func TestPublicationPendingWhenRemainingActionsRefusedBeforeJournal(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	in := supplied("j1", "c1", ev)
	// The executor refuses credential-like parameter keys before journaling.
	in.Actions = []ActionRequest{actions[0], {Kind: contract.ActionDeploy, Environment: "production", Params: map[string]string{"api_token": "x"}}}
	d := e.run(in, h)
	want(t, d, contract.ExitRefused)
	if h.provs[contract.ActionCreatePR].count() != 1 || e.job("j1").Publication != contract.PublicationPending {
		t.Fatalf("subset success reported as published: %+v %+v", d, e.job("j1"))
	}
}

func TestRemovedEvidenceAndStaleEventRefuse(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	in := supplied("j1", "c1", ev)
	want(t, e.run(in, h), contract.ExitOK)
	rev := e.job("j1").Revision

	in.Revision = "c0"
	d := e.run(in, h)
	want(t, d, contract.ExitRefused)
	if !hasBlocker(d, "stale_revision") || e.job("j1").Revision != rev {
		t.Fatalf("stale event wrote or did not refuse: %+v", d)
	}

	if err := os.Remove(filepath.Join(e.root, filepath.FromSlash(ev.Ref))); err != nil {
		t.Fatal(err)
	}
	in = supplied("j1", "c1")
	in.Actions = actions
	d = e.run(in, h)
	want(t, d, contract.ExitFailure)
	if !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) || e.job("j1").Revision != rev {
		t.Fatalf("removed evidence inferred success: %+v", d)
	}
}

func snapshot(t *testing.T, dir string) map[string]string {
	t.Helper()
	m := map[string]string{}
	filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		b, _ := os.ReadFile(p)
		m[p] = d.Type().String() + string(b)
		return nil
	})
	return m
}

func TestValidateIsReadOnly(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	in.Command = CommandValidate

	// Missing state is reported, not created.
	want(t, e.run(in, h), contract.ExitFailure)
	if _, err := os.Stat(e.state); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("validate created the state directory")
	}

	if _, err := state.Open(e.state, state.Options{}); err != nil {
		t.Fatal(err)
	}
	before := snapshot(t, e.state)
	d := e.run(in, h)
	want(t, d, contract.ExitOK)
	if d.State != "publication_ready" || !reflect.DeepEqual(before, snapshot(t, e.state)) ||
		!reflect.DeepEqual(h.applies(), []int{0, 0, 0}) || h.current != 0 {
		t.Fatalf("validate wrote or acted: %+v", d)
	}
}

func TestConcurrentEventsApplyExactlyOnce(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	in := supplied("j1", "c1", ev)
	want(t, e.run(in, h), contract.ExitOK)
	in.Actions = actions
	data, _ := json.Marshal(in)

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			d, err := Run(context.Background(), e.root, e.state, data, h)
			if err != nil || (d.Outcome != contract.OutcomeOK && d.Outcome != contract.OutcomeWaiting) {
				t.Errorf("concurrent run: %v %+v", err, d)
			}
		}()
	}
	wg.Wait()
	want(t, e.run(in, h), contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("applies=%v", h.applies())
	}
}

// TestDocumentedRequest runs the exact README request end to end.
func TestDocumentedRequest(t *testing.T) {
	data, err := os.ReadFile("testdata/ci-resume.json")
	if err != nil {
		t.Fatal(err)
	}
	h := newSim("3f2c9a1")
	h.trust("onboarding-fix", contract.RouteSuppliedTask, "factory", Progress{IntakeRevision: "intake-1",
		AssessmentRevision: "intake-1", Implementation: workflow.Subject{ID: "impl", Producer: "builder-session"}})
	h.set(func(f *Facts) {
		f.VerifiedTests = []string{"ev_2be7870eddf73846c987a34a61277cd1ec0f79ffb81f876da112ed165ab49367"}
	})
	var in Input
	if err := json.Unmarshal(data, &in); err != nil {
		t.Fatal(err)
	}
	h.grantAll("onboarding-fix")
	d, err := Run(context.Background(), "testdata/repo", t.TempDir(), data, h)
	if err != nil {
		t.Fatal(err)
	}
	want(t, d, contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("%+v", d)
	}
}

func TestProtectedRunEstablishesRoadmapDelivery(t *testing.T) {
	e := newEnv(t)
	if err := os.WriteFile(filepath.Join(e.root, "docs", "roadmap.json"),
		[]byte(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"Onboarding","status":"delivered"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, code, err := roadmaps.Run(e.root, "", "sync", true); err != nil || code != contract.ExitOK {
		t.Fatalf("sync: %v %d", err, code)
	}
	delivered := func() contract.ExitCode {
		t.Helper()
		_, code, err := roadmaps.Run(e.root, e.state, "validate", false)
		if err != nil {
			t.Fatal(err)
		}
		return code
	}

	// A host-attested *test* result completes the job but cannot prove
	// delivery, so publication is blocked by roadmap validation.
	h := newSim("c1")
	tst := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), tst)
	h.set(func(f *Facts) { f.Initiative = "I-1" })
	h.grantAll("j1")
	in := supplied("j1", "c1", tst)
	in.Actions = actions
	d := e.run(in, h)
	want(t, d, contract.ExitFailure)
	if !hasBlocker(d, "roadmap_inconsistent") || !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) {
		t.Fatalf("%+v", d)
	}

	// New work at c2 with an attested verification record: the old proof is
	// dropped, then association, revision and proof are bound together.
	h.set(func(f *Facts) { f.Revision = "c2" })
	ver := e.verification("c2")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ver)
	h.grantAll("j1")
	in = supplied("j1", "c2", ver)
	in.Actions = actions
	d = e.run(in, h)
	want(t, d, contract.ExitOK)
	j := e.job("j1")
	if j.Attributes[AttrInitiative] != "I-1" || j.Attributes[AttrRevision] != "c2" || j.Attributes[AttrVerification] != ver.ID ||
		!reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("%+v %+v", j.Attributes, d)
	}
	if code := delivered(); code != contract.ExitOK {
		t.Fatalf("delivery validation: %d", code)
	}

	// Changed work without the host re-supplying the association drops the
	// association and proof: delivery regresses.
	h.set(func(f *Facts) { f.Revision = "c3"; f.VerifiedTests = nil; f.Initiative = "" })
	d = e.run(supplied("j1", "c3"), h)
	j = e.job("j1")
	if j.Completion == contract.CompletionComplete || j.Attributes[AttrInitiative] != "" ||
		j.Attributes[AttrVerification] != "" || j.Attributes[AttrRevision] != "" {
		t.Fatalf("stale association or proof kept: %+v %+v", j.Attributes, d)
	}
	if code := delivered(); code != contract.ExitFailure {
		t.Fatal("historical evidence still supports delivery")
	}

	// A malformed protected initiative is rejected.
	h.set(func(f *Facts) { f.Initiative = "initiative-1" })
	want(t, e.run(supplied("j1", "c3"), h), contract.ExitFailure)
}
