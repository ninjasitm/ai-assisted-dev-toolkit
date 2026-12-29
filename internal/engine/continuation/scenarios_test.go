package continuation

// Appendix scenarios, engine (E) lane. Each case is named by its scenario ID.

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/syncer"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/workflow"
)

func scenarioVerdict(g contract.Gate, s workflow.Subject, actor string) contract.Approval {
	return contract.Approval{Kind: contract.ApprovalIndependentVerdict, Gate: g, Verdict: contract.VerdictPass,
		Subject: s.ID, SubjectRevision: s.Revision, Actor: actor, Producer: s.Producer, RecordedAt: t0,
		Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceReview, "review/"+string(g), "", s.Revision)}}
}

// scenarioGated returns protected progress and approvals that pass every gate
// for a spec-route job at revision c1.
func scenarioGated() (Progress, []contract.Approval) {
	p := prog()
	p.Spec = workflow.Subject{ID: "spec.md", Revision: "s1", Producer: "planner"}
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	p.Approach = workflow.Subject{ID: "approach", Revision: "a1", Producer: "builder"}
	impl := p.Implementation
	impl.Revision = "c1"
	approvals := []contract.Approval{
		scenarioVerdict(contract.GateSpecFit, p.Spec, "reviewer"),
		scenarioVerdict(contract.GatePlanFit, p.Plan, "reviewer"),
		scenarioVerdict(contract.GateApproach, p.Approach, "reviewer"),
		scenarioVerdict(contract.GateImplementation, impl, "reviewer"),
	}
	for _, s := range []workflow.Subject{p.Spec, p.Plan} {
		approvals = append(approvals, contract.Approval{Kind: contract.ApprovalArtifactConfirmation, Subject: s.ID,
			SubjectRevision: s.Revision, Actor: "operator", RecordedAt: t0.Add(time.Minute),
			Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceApproval, "confirm/"+s.ID, "", s.Revision)}})
	}
	// The Plan is reviewed and confirmed against the confirmed Spec.
	for i := range approvals {
		if a := &approvals[i]; a.Subject == p.Plan.ID {
			a.SpecRevision, a.RecordedAt = p.Spec.Revision, a.RecordedAt.Add(2*time.Minute)
		}
	}
	return p, approvals
}

// 05.11 05.12: on the protected path a Plan approved without a Spec gets no
// privileged effect once the job needs a Spec, until it is reviewed again.
func TestScenario05UnboundPlanApprovalsOnProtectedRun(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	p, approvals := scenarioGated()
	h.trust("j1", contract.RouteOther, "factory", p, ev)
	h.grantAll("j1")
	old := append([]contract.Approval(nil), approvals...)
	for i := range old {
		old[i].SpecRevision = ""
	}
	h.set(func(f *Facts) { f.Approvals = old })
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	d := e.run(in, h)
	want(t, d, contract.ExitWaiting)
	if !hasNext(d, "review_gate_B") || !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) || e.job("j1").Completion == contract.CompletionComplete {
		t.Fatalf("%+v", d)
	}
	h.set(func(f *Facts) { f.Approvals = approvals })
	want(t, e.run(in, h), contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatal(h.applies())
	}
}

// 01.1 01.2: a resumed approved adjustment keeps its route and proof without
// repeated intake; an amendment invalidates completion and publishes nothing.
func TestScenario01ResumeAdjustmentThenAmend(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	p, approvals := scenarioGated()
	h.trust("j1", contract.RouteAdjustment, "factory", p, ev)
	h.set(func(f *Facts) { f.Approvals = approvals })
	in := supplied("j1", "c1", ev)
	for n := 0; n < 2; n++ {
		d := e.run(in, h)
		want(t, d, contract.ExitOK)
		if d.Route != contract.RouteAdjustment || d.State != "publication_ready" || hasNext(d, "confirm_outcome") ||
			hasNext(d, "assess_intake_grill_me") {
			t.Fatalf("01.1: %+v", d)
		}
	}
	h.grant("j1", actions[0], false)
	in.Workflow.Changed = true
	in.Actions = actions[:1]
	d := e.run(in, h)
	want(t, d, contract.ExitDecisionRequired)
	if d.Route != contract.RouteAmend || !hasNext(d, "amend_and_reconfirm_outcome") || h.provs[contract.ActionCreatePR].count() != 0 ||
		e.job("j1").Completion == contract.CompletionComplete {
		t.Fatalf("01.2: stale work continued: %+v", d)
	}
}

// 11.4: substituting the reviewer with the producer on an otherwise valid,
// granted run yields no privileged effect.
func TestScenario11ActorSubstitution(t *testing.T) {
	for n, name := range []string{"spec", "plan", "approach", "implementation"} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			h := newSim("c1")
			ev := e.evidence("c1")
			p, approvals := scenarioGated()
			h.trust("j1", contract.RouteOther, "factory", p, ev)
			h.grantAll("j1")
			swapped := append([]contract.Approval(nil), approvals...)
			swapped[n].Actor = swapped[n].Producer
			h.set(func(f *Facts) { f.Approvals = swapped })
			in := supplied("j1", "c1", ev)
			in.Actions = actions
			d := e.run(in, h)
			if d.ExitCode() == contract.ExitOK || h.current != 0 || !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) ||
				e.job("j1").Completion == contract.CompletionComplete {
				t.Fatalf("self-review gave privilege: %+v", d)
			}
			// Control: the same run with the independent actor publishes.
			h.set(func(f *Facts) { f.Approvals = approvals })
			want(t, e.run(in, h), contract.ExitOK)
			if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
				t.Fatal(h.applies())
			}
		})
	}
}

// 09.6: growing history changes neither the bounded decision nor the split
// between an external wait (2) and a human gate (3) of the same job.
func TestScenario09HistoryDoesNotChangeDecision(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	p := prog()
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ev)
	h.set(func(f *Facts) { f.PlanOnlyConfirmed = true })
	in := supplied("j1", "c1", ev)
	in.Actions = actions[:1]
	decisions := func() (out []contract.Decision) {
		for _, approvals := range [][]contract.Approval{nil, {scenarioVerdict(contract.GatePlanFit, p.Plan, "reviewer")}} {
			h.set(func(f *Facts) { f.Approvals = approvals })
			d := e.run(in, h)
			d.Job.Revision = ""
			d.Evidence = nil // the handoff digest covers the job revision
			out = append(out, d)
		}
		return out
	}
	before := decisions()
	s, err := state.Open(e.state, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetAnalytics(true); err != nil {
		t.Fatal(err)
	}
	statistics, err := s.Collection()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 300; i++ {
		if _, err := s.RecordEvent(statistics, state.Event{Kind: "finding", Job: "j1", Name: fmt.Sprintf("f-%d", i), Round: 1}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.UpdateJob("j1", e.job("j1").Revision, func(j *state.Job) error {
		for i := 0; i < 500; i++ {
			j.Evidence = append(j.Evidence, contract.NewEvidenceRef(contract.EvidenceTest, fmt.Sprintf("old/%d", i), "", "c0"))
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	after := decisions()
	if before[0].ExitCode() != contract.ExitWaiting || before[1].ExitCode() != contract.ExitDecisionRequired || !reflect.DeepEqual(before, after) {
		t.Fatalf("history changed the decision:\n%+v\n%+v", before, after)
	}
}

// anyHost grants exactly the intent asked for.
type anyHost struct{}

func (anyHost) Current(_ context.Context, a contract.ActionIntent) (authority.Facts, error) {
	now := time.Now()
	sc := contract.GrantScope{Action: a.Kind, Repository: a.Repository, Revision: a.Revision, Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment}
	return authority.Facts{Now: now, HostProtections: true, Allowed: []contract.GrantScope{sc}, Grants: []authority.BoundGrant{{ActionID: a.ID(), Grant: contract.Grant{SchemaVersion: 1, ID: "g", Scope: sc, Issuer: "operator", IssuedAt: now.Add(-time.Hour), ExpiresAt: now.Add(time.Hour)}}}}, nil
}

type scenarioTracker struct{ offline bool }

func (a *scenarioTracker) Discover(context.Context, tracker.Scope) (tracker.Snapshot, error) {
	if a.offline {
		return tracker.Snapshot{}, errors.New("offline")
	}
	return tracker.Snapshot{Complete: true}, nil
}

// 08.1: one durable pending entry from a supplied feature survives job
// deletion and two offline syncs, is kept while ambiguous, is retired once on
// an approved match, and never blocks PR, merge or deploy.
func TestScenario08UnlinkedSuppliedFeature(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	source := contract.PendingReconciliation{SchemaVersion: 1, Feature: "F-1", Source: in.Requests[0], RecordedAt: t0}
	h.set(func(f *Facts) { f.UnmatchedFeature = &source })
	h.grant("", ActionRequest{Kind: contract.ActionRoadmapWrite, Artifact: "F-1", Destination: "pending",
		Params: map[string]string{"operation": "record_pending", "feature": "F-1", "source_kind": "task",
			"source_ref": "docs/task.md", "source_digest": "", "recorded_at": t0.Format(time.RFC3339Nano)}}, false)
	want(t, e.run(in, h), contract.ExitOK)
	want(t, e.run(in, h), contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("pending blocked publication: %v", h.applies())
	}
	s, err := state.Open(e.state, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	only := func() {
		t.Helper()
		p, err := s.ListPending()
		if err != nil || len(p) != 1 || p[0].Feature != "F-1" || p[0].Source != source.Source || !p[0].RecordedAt.Equal(t0) {
			t.Fatalf("want one durable pending entry: %+v %v", p, err)
		}
	}
	only()
	if err := s.DeleteJob("j1", e.job("j1").Revision); err != nil {
		t.Fatal(err)
	}
	only()

	repository := roadmap.Open(e.root)
	if _, err := repository.Mutate(roadmap.Authority{Write: true}, "", func(r *contract.Roadmap) error {
		r.Initiatives = append(r.Initiatives, contract.Initiative{ID: "I-1", Title: "Goal", Status: contract.StatusPlanned})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	adapter := &scenarioTracker{offline: true}
	service := &syncer.Service{Revision: "c1", Host: anyHost{}, Store: s, Roadmap: repository, Adapter: adapter,
		Scope: tracker.Scope{Provider: contract.ProviderJira, Repository: repo, Connection: "c", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}}
	feature := contract.Feature{ID: "F-1", Path: "docs/features/one", Initiative: "I-1"}
	matched := false
	lookup := func(contract.PendingReconciliation) tracker.Candidate {
		if !matched {
			return tracker.Candidate{} // no unambiguous authoritative match
		}
		rep, err := repository.Inspect()
		if err != nil {
			t.Fatal(err)
		}
		return tracker.Candidate{Feature: feature, ExpectedDigest: rep.JSONDigest}
	}
	sync := func(pending int) {
		t.Helper()
		r, err := service.Sync(context.Background(), []contract.PendingReconciliation{source}, lookup, false)
		if err != nil || len(r.Pending) != pending || len(r.Unrecorded) != 0 {
			t.Fatalf("%+v %v", r, err)
		}
	}
	matched = true // a match offered while offline must not be applied
	sync(1)
	sync(1)
	only()
	adapter.offline, matched = false, false
	sync(1) // ambiguous: retained
	only()
	matched = true
	sync(0)
	sync(0)
	rep, err := repository.Inspect()
	if err != nil || len(rep.Roadmap.Features) != 1 || rep.Roadmap.Features[0].Initiative != "I-1" {
		t.Fatalf("not retired exactly once: %+v %v", rep.Roadmap.Features, err)
	}
	if _, err := s.GetPending("F-1"); !errors.Is(err, state.ErrPendingResolved) {
		t.Fatal(err)
	}
}

// 08.3: an ordinary supplied patch creates no feature, link, prompt or
// pending entry.
func TestScenario08OrdinaryPatch(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	before := snapshot(t, filepath.Join(e.root, "docs"))
	d := e.run(in, h)
	want(t, d, contract.ExitOK)
	for _, n := range d.NextActions {
		if strings.HasPrefix(n.Name, "confirm_") || n.Name == "recover_pending" || n.Name == "register_feature_disposition" {
			t.Fatalf("prompted: %+v", d)
		}
	}
	s, err := state.OpenExisting(e.state, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if p, err := s.ListPending(); err != nil || len(p) != 0 {
		t.Fatalf("pending created: %v %v", p, err)
	}
	if !reflect.DeepEqual(before, snapshot(t, filepath.Join(e.root, "docs"))) || e.job("j1").Attributes[AttrInitiative] != "" {
		t.Fatal("feature or link invented")
	}
}

// 16.5: a job written by an unknown state schema is refused and left byte for
// byte unchanged; nothing converts or replaces it.
func TestScenario16UnknownSchemaJob(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	want(t, e.run(supplied("j1", "c1", ev), h), contract.ExitOK)
	rewritten := 0
	if err := filepath.WalkDir(e.state, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.Contains(p, string(filepath.Separator)+"jobs"+string(filepath.Separator)) {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil || !strings.Contains(string(b), `"schemaVersion"`) {
			return err
		}
		rewritten++
		return os.WriteFile(p, []byte(strings.Replace(string(b), `"schemaVersion":1`, `"schemaVersion":99`, 1)), 0o600)
	}); err != nil || rewritten == 0 {
		t.Fatalf("fixture: %d %v", rewritten, err)
	}
	s, err := state.OpenExisting(e.state, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetJob("j1"); !errors.Is(err, contract.ErrUnsupportedVersion) {
		t.Fatalf("want unsupported version: %v", err)
	}
	before := snapshot(t, filepath.Join(e.state, "jobs"))
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	for _, command := range []string{CommandValidate, CommandResume} {
		in.Command = command
		d := e.run(in, h)
		want(t, d, contract.ExitFailure)
		if !hasBlocker(d, "job_unreadable") && !hasBlocker(d, "state_corrupt") {
			t.Fatalf("%s: %+v", command, d)
		}
	}
	if _, err := Start(e.state, identity("j1", contract.RouteSuppliedTask, "factory")); err == nil {
		t.Fatal("new job silently replaced the incompatible one")
	}
	if !reflect.DeepEqual(before, snapshot(t, filepath.Join(e.state, "jobs"))) || !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) {
		t.Fatal("incompatible job changed or acted on")
	}
}
