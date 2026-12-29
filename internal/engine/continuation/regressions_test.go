package continuation

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/roadmaps"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/workflow"
)

func TestRejectedProtectedRunDoesNotRecoverOrCreateState(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	in := supplied("j1", "c1", e.evidence("c1"))
	h.factsErr = os.ErrPermission
	e.run(in, h)
	if _, err := os.Stat(e.state); !os.IsNotExist(err) {
		t.Fatalf("rejected run created state: %v", err)
	}
	h.factsErr = nil
	if _, err := Start(e.state, identity("j1", contract.RouteSuppliedTask, "plan")); err != nil {
		t.Fatal(err)
	}
	tmp := filepath.Join(e.state, "tmp", "old.tmp")
	if err := os.WriteFile(tmp, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(tmp, old, old); err != nil {
		t.Fatal(err)
	}
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog())
	d := e.run(in, h)
	if !hasBlocker(d, "identity_mismatch") {
		t.Fatalf("expected mismatch: %+v", d)
	}
	if _, err := os.Stat(tmp); err != nil {
		t.Fatalf("rejected run recovered state: %v", err)
	}
}

func TestSupersededAbsentAttemptSettlesWithoutRetry(t *testing.T) {
	for _, tc := range []struct {
		name    string
		age     time.Duration
		want    state.ActionStatus
		blocked bool
	}{
		{"old", time.Hour, state.ActionFailedRetryable, false},
		{"recent", 0, state.ActionInFlight, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			h := newSim("c2")
			if _, err := Start(e.state, identity("j1", contract.RouteSuppliedTask, "factory")); err != nil {
				t.Fatal(err)
			}
			s, err := state.Open(e.state, state.Options{Now: func() time.Time { return time.Now().Add(-tc.age) }})
			if err != nil {
				t.Fatal(err)
			}
			intent := contract.ActionIntent{Kind: contract.ActionDeploy, Repository: repo, Revision: "c1", Job: "j1", Environment: "production"}
			if _, _, err := s.RecordIntent(intent); err != nil {
				t.Fatal(err)
			}
			if _, err := s.BeginAttempt(intent.ID()); err != nil {
				t.Fatal(err)
			}
			job := e.job("j1")
			r := &run{ctx: context.Background(), root: e.root, store: s, host: h, facts: Facts{Repository: repo, Revision: "c2"}, apply: true, intact: true}
			if _, ok := r.reconcileInFlight(job, false); !ok {
				t.Fatal(r.blockers)
			}
			got, err := s.GetAction(intent.ID())
			if err != nil || got.Status != tc.want || got.Attempts != 1 || (len(r.blockers) > 0) != tc.blocked || h.provs[contract.ActionDeploy].count() != 0 {
				t.Fatalf("entry=%+v err=%v blockers=%+v", got, err, r.blockers)
			}
		})
	}
}

func (e *env) writeRoadmap(doc string) {
	e.t.Helper()
	if err := os.WriteFile(filepath.Join(e.root, "docs", "roadmap.json"), []byte(doc), 0o600); err != nil {
		e.t.Fatal(err)
	}
	if _, code, err := roadmaps.Run(e.root, "", "sync", true); err != nil || code != contract.ExitOK {
		e.t.Fatalf("sync: %v %d", err, code)
	}
}

func (e *env) handoff(job string) execution.HandoffView {
	e.t.Helper()
	data, err := os.ReadFile(filepath.Join(e.state, "handoffs", job+".json"))
	if err != nil {
		e.t.Fatal(err)
	}
	var v execution.HandoffView
	if err := json.Unmarshal(data, &v); err != nil {
		e.t.Fatal(err)
	}
	return v
}

// Same revision: a later attested verification record replaces a test-only
// proof after completion, so delivery can validate without new work.
func TestSameRevisionStrongerProofBoundAfterCompletion(t *testing.T) {
	e := newEnv(t)
	e.writeRoadmap(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"Onboarding","status":"delivered"}]}`)
	delivered := func() contract.ExitCode {
		_, code, err := roadmaps.Run(e.root, e.state, "validate", false)
		if err != nil {
			t.Fatal(err)
		}
		return code
	}
	h := newSim("c1")
	tst := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), tst)
	h.set(func(f *Facts) { f.Initiative = "I-1" })
	// A test-only proof completes the job but cannot prove the delivered
	// initiative: publication readiness is blocked, completion is not.
	d := e.run(supplied("j1", "c1", tst), h)
	want(t, d, contract.ExitFailure)
	j := e.job("j1")
	if j.Completion != contract.CompletionComplete || j.Attributes[AttrVerification] != tst.ID || delivered() != contract.ExitFailure ||
		!hasBlocker(d, "roadmap_inconsistent") || d.State != "complete" {
		t.Fatalf("%+v %+v", j, d)
	}
	acc := &contract.Approval{Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject("j1"),
		SubjectRevision: j.Revision, Actor: "operator", RecordedAt: t0}
	h.set(func(f *Facts) { f.Acceptance = acc })
	want(t, e.run(supplied("j1", "c1"), h), contract.ExitFailure)
	if e.job("j1").Acceptance != contract.AcceptanceAccepted {
		t.Fatal("acceptance not applied")
	}

	accepted := e.job("j1")
	ver := e.verification("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), tst, ver)
	d = e.run(supplied("j1", "c1", ver), h)
	want(t, d, contract.ExitOK)
	j = e.job("j1")
	if j.Completion != contract.CompletionComplete || j.Attributes[AttrRevision] != "c1" || j.Attributes[AttrVerification] != ver.ID ||
		!j.HasEvidence(ver.ID) || !j.HasEvidence(tst.ID) || j.Attributes[AttrInitiative] != "I-1" {
		t.Fatalf("stronger proof discarded: %+v", j)
	}
	// Genuine prior acceptance of unchanged work survives: same record, the
	// approved proof kept, no prompt, handoff agrees.
	if j.Acceptance != contract.AcceptanceAccepted || j.Attributes[AttrInvalidated] != "" ||
		j.Attributes["execution.acceptance.revision"] != accepted.Attributes["execution.acceptance.revision"] ||
		j.Attributes["execution.acceptance.actor"] != "operator" || j.Attributes["execution.acceptance.proof"] != tst.ID ||
		hasNext(d, "reaccept_changed_work") || hasNext(d, "await_operator_acceptance") {
		t.Fatalf("acceptance not preserved: %+v %+v", j, d)
	}
	hv := e.handoff("j1")
	if hv.AcceptanceStale || hv.Handoff.Acceptance != contract.AcceptanceAccepted || hv.Handoff.Job.Revision != acc.SubjectRevision {
		t.Fatalf("handoff disagrees: %+v", hv)
	}
	if code := delivered(); code != contract.ExitOK {
		t.Fatalf("delivery validation: %d", code)
	}
	// Replay: identical decision, no write; a weaker proof never replaces it.
	if d2 := e.run(supplied("j1", "c1", ver), h); !reflect.DeepEqual(d, d2) || e.job("j1").Revision != j.Revision {
		t.Fatalf("replay drift:\n%+v\n%+v", d, d2)
	}
	rev := j.Revision
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), tst)
	want(t, e.run(supplied("j1", "c1", tst), h), contract.ExitOK)
	if j = e.job("j1"); j.Revision != rev || j.Attributes[AttrVerification] != ver.ID || j.Acceptance != contract.AcceptanceAccepted {
		t.Fatalf("replay changed the job: %+v", j)
	}

	// Stronger proof with changed work still invalidates acceptance.
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ver)
	chg := supplied("j1", "c1", ver)
	chg.Workflow.Changed = true
	e.run(chg, h)
	if j = e.job("j1"); j.Completion == contract.CompletionComplete || j.Acceptance != contract.AcceptanceUnaccepted ||
		j.Attributes[AttrInvalidated] == "" || j.Attributes[AttrVerification] != "" {
		t.Fatalf("changed work kept acceptance: %+v", j)
	}
	// Stronger proof at a new revision likewise never inherits acceptance.
	e3 := newEnv(t)
	h3 := newSim("c1")
	tst3 := e3.evidence("c1")
	h3.trust("j1", contract.RouteSuppliedTask, "factory", prog(), tst3)
	want(t, e3.run(supplied("j1", "c1", tst3), h3), contract.ExitOK)
	acc3 := &contract.Approval{Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject("j1"),
		SubjectRevision: e3.job("j1").Revision, Actor: "operator", RecordedAt: t0}
	h3.set(func(f *Facts) { f.Acceptance = acc3 })
	e3.run(supplied("j1", "c1"), h3)
	h3.set(func(f *Facts) { f.Revision = "c2" })
	ver3 := e3.verification("c2")
	h3.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ver3)
	d = e3.run(supplied("j1", "c2", ver3), h3)
	if j = e3.job("j1"); j.Acceptance != contract.AcceptanceUnaccepted || j.Attributes[AttrInvalidated] == "" || !hasNext(d, "reaccept_changed_work") {
		t.Fatalf("new revision inherited acceptance: %+v %+v", j, d)
	}
	// Unattested verification is never bound.
	e2 := newEnv(t)
	h2 := newSim("c1")
	tst2 := e2.evidence("c1")
	h2.trust("j1", contract.RouteSuppliedTask, "factory", prog(), tst2)
	want(t, e2.run(supplied("j1", "c1", tst2), h2), contract.ExitOK)
	d = e2.run(supplied("j1", "c1", e2.verification("c1")), h2)
	if want := contract.ExitFailure; d.ExitCode() != want || e2.job("j1").Attributes[AttrVerification] != tst2.ID {
		t.Fatalf("unattested proof bound: %+v", d)
	}
}

// A lost acknowledgment confirmed by observation alone publishes when it was
// the whole request; a partial chain stays pending.
func TestObservationOnlyResumeSyncsPublication(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	h.provs[contract.ActionDeploy].loseAck = true
	in := supplied("j1", "c1", ev)
	in.Actions = actions[2:]
	want(t, e.run(in, h), contract.ExitWaiting)
	if p := e.job("j1").Publication; p != contract.PublicationPending {
		t.Fatalf("publication %s", p)
	}
	observe := in
	observe.Actions = nil
	d := e.run(observe, h)
	want(t, d, contract.ExitOK)
	j := e.job("j1")
	if j.Publication != contract.PublicationPublished || !reflect.DeepEqual(h.applies(), []int{0, 0, 1}) {
		t.Fatalf("observed result not synced: %+v applies=%v", j, h.applies())
	}
	if v := e.handoff("j1"); v.Handoff.Publication != contract.PublicationPublished {
		t.Fatalf("handoff publication %s", v.Handoff.Publication)
	}

	// Chain: only the PR was journaled; observing it must not claim publication.
	e2 := newEnv(t)
	h2 := newSim("c1")
	ev2 := e2.evidence("c1")
	h2.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev2)
	h2.grantAll("j1")
	h2.provs[contract.ActionCreatePR].loseAck = true
	in2 := supplied("j1", "c1", ev2)
	in2.Actions = actions
	want(t, e2.run(in2, h2), contract.ExitWaiting)
	obs2 := in2
	obs2.Actions = nil
	want(t, e2.run(obs2, h2), contract.ExitOK)
	if p := e2.job("j1").Publication; p != contract.PublicationPending {
		t.Fatalf("partial chain published: %s", p)
	}
}

// FR-8: completion needs attested tests and reconciled documentation;
// protected configuration still gates publication only.
func TestCompletionSeparateFromPublicationReadiness(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	h.set(func(f *Facts) { f.DocumentationReady, f.ProtectedReady = false, false })
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	d := e.run(in, h)
	want(t, d, contract.ExitWaiting)
	if j := e.job("j1"); j.Completion == contract.CompletionComplete || d.State == "complete" || !hasNext(d, "reconcile_documentation") ||
		!hasBlocker(d, "publication_not_ready") || !reflect.DeepEqual(h.applies(), []int{0, 0, 0}) {
		t.Fatalf("%+v %+v", j, d)
	}
	h.set(func(f *Facts) { f.DocumentationReady = true })
	d = e.run(in, h)
	want(t, d, contract.ExitDecisionRequired)
	if !hasBlocker(d, "review_protected_configuration") || e.job("j1").Completion != contract.CompletionComplete ||
		!reflect.DeepEqual(h.applies(), []int{0, 0, 0}) {
		t.Fatalf("%+v", d)
	}
	if q := e.handoff("j1").Handoff.Questions; len(q) == 0 || !strings.HasPrefix(q[0], "review_protected_configuration") {
		t.Fatalf("handoff questions %v", q)
	}
	h.set(func(f *Facts) { f.ProtectedReady = true })
	want(t, e.run(in, h), contract.ExitOK)
	if !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("applies=%v", h.applies())
	}
}

func planOnlyApprovals(p Progress) []contract.Approval {
	verdict := func(g contract.Gate, s workflow.Subject) contract.Approval {
		return contract.Approval{Kind: contract.ApprovalIndependentVerdict, Gate: g, Verdict: contract.VerdictPass,
			Subject: s.ID, SubjectRevision: s.Revision, Actor: "reviewer", Producer: s.Producer, RecordedAt: t0,
			Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceReview, "review/"+string(g), "", s.Revision)}}
	}
	impl := workflow.Subject{ID: p.Implementation.ID, Revision: "c1", Producer: p.Implementation.Producer}
	conf := contract.Approval{Kind: contract.ApprovalArtifactConfirmation, Subject: p.Plan.ID, SubjectRevision: p.Plan.Revision,
		Actor: "operator", RecordedAt: t0.Add(time.Minute),
		Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceApproval, "confirm/plan", "", p.Plan.Revision)}}
	return []contract.Approval{verdict(contract.GatePlanFit, p.Plan), conf,
		verdict(contract.GateApproach, p.Approach), verdict(contract.GateImplementation, impl)}
}

// Handoff exposes questions, decisions and the applicable approvals only.
func TestHandoffQuestionsDecisionsApprovals(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	p := prog()
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	p.Approach = workflow.Subject{ID: "approach", Revision: "a1", Producer: "builder"}
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ev)
	stale := planOnlyApprovals(p)[0]
	stale.SubjectRevision = "p0"
	forged := contract.Approval{Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject("j1"),
		SubjectRevision: "nope", Actor: "operator", RecordedAt: t0}
	h.set(func(f *Facts) {
		f.PlanOnlyConfirmed = true
		f.Approvals = append(planOnlyApprovals(p), stale)
	})
	want(t, e.run(supplied("j1", "c1", ev), h), contract.ExitOK)
	hv := e.handoff("j1").Handoff
	if len(hv.Approvals) != 4 || len(hv.Questions) != 0 {
		t.Fatalf("%+v", hv)
	}
	for _, a := range hv.Approvals {
		if a.SubjectRevision == "p0" || a.Kind == contract.ApprovalAcceptance {
			t.Fatalf("inapplicable approval in handoff: %+v", a)
		}
	}
	joined := strings.Join(hv.Decisions, "\n")
	for _, s := range []string{"outcome confirmed at intake i1", "plan-only route confirmed", "confirmed plan.md@p1 by operator", "gate B PASS"} {
		if !strings.Contains(joined, s) {
			t.Fatalf("decision %q missing: %v", s, hv.Decisions)
		}
	}
	// A host acceptance record for another revision never enters the handoff.
	h.set(func(f *Facts) { f.Approvals = append(f.Approvals, forged) })
	want(t, e.run(supplied("j1", "c1"), h), contract.ExitOK)
	if hv = e.handoff("j1").Handoff; len(hv.Approvals) != 4 || hv.Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("%+v", hv)
	}
}

// AC-13: promotion needs a registered disposition at the existing gate;
// supplied work reuses known mappings and records pending only when unmatched.
func TestManagedFeatureDispositionBeforePromotion(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	p := prog()
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	p.Approach = workflow.Subject{ID: "approach", Revision: "a1", Producer: "builder"}
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ev)
	h.grant("j1", actions[0], false)
	h.set(func(f *Facts) { f.PlanOnlyConfirmed = true; f.Approvals = planOnlyApprovals(p); f.Feature = "F-1" })
	in := supplied("j1", "c1", ev)
	in.Actions = actions[:1]

	// A pending supplied record is not a disposition.
	s, err := state.Open(e.state, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.RecordPending(contract.PendingReconciliation{SchemaVersion: 1, Feature: "F-1",
		Source: contract.SourceRef{Kind: contract.SourceTask, Ref: "docs/task.md"}, RecordedAt: t0}); err != nil {
		t.Fatal(err)
	}
	d := e.run(in, h)
	want(t, d, contract.ExitDecisionRequired)
	if !undisposed(d) ||
		e.job("j1").Completion == contract.CompletionComplete || h.provs[contract.ActionCreatePR].count() != 0 {
		t.Fatalf("promotion without disposition: %+v", d)
	}
	// A protected initiative that disagrees with the registry is a conflict.
	e.writeRoadmap(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"A","status":"planned"},{"id":"I-2","title":"B","status":"planned"}],` +
		`"features":[{"id":"F-1","path":"docs/features/x","initiative":"I-1"}]}`)
	h.set(func(f *Facts) { f.Initiative = "I-2" })
	if d = e.run(in, h); !undisposed(d) {
		t.Fatalf("conflicting association resolved: %+v", d)
	}
	h.set(func(f *Facts) { f.Initiative = "" })
	d = e.run(in, h)
	want(t, d, contract.ExitOK)
	if d.State != "publication_ready" || h.provs[contract.ActionCreatePR].count() != 1 {
		t.Fatalf("%+v", d)
	}

	// Supplied work with a registered mapping records no pending entry.
	e2 := newEnv(t)
	e2.writeRoadmap(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"A","status":"planned"}],` +
		`"features":[{"id":"F-7","path":"docs/features/y","initiative":"I-1"}]}`)
	h2 := newSim("c1")
	ev2 := e2.evidence("c1")
	h2.trust("j2", contract.RouteSuppliedTask, "factory", prog(), ev2)
	in2 := supplied("j2", "c1", ev2)
	h2.set(func(f *Facts) {
		f.UnmatchedFeature = &contract.PendingReconciliation{SchemaVersion: 1, Feature: "F-7", Source: in2.Requests[0], RecordedAt: t0}
	})
	d = e2.run(in2, h2)
	want(t, d, contract.ExitOK)
	s2, err := state.OpenExisting(e2.state, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if pend, _ := s2.ListPending(); len(pend) != 0 || hasNext(d, "recover_pending") {
		t.Fatalf("known mapping recorded as pending: %v %+v", pend, d)
	}
	// Malformed protected feature IDs fail closed.
	h2.set(func(f *Facts) { f.Feature = "feature-1" })
	want(t, e2.run(in2, h2), contract.ExitFailure)
}

func (h *sim) grantRefresh(job, root string) ActionRequest {
	rep, _ := roadmap.Open(root).Inspect()
	a := ActionRequest{Kind: contract.ActionRoadmapWrite, Artifact: roadmap.MarkdownPath, Destination: roadmap.MarkdownPath,
		Params: map[string]string{"operation": OpRegenerateMarkdown, "source_digest": rep.JSONDigest, "markdown_digest": rep.MarkdownDigest}}
	h.grant(job, a, false)
	return a
}

// AC-6: resume refreshes stale generated Markdown after an external JSON
// edit only under a protected grant; never in validate or without trust.
func TestResumeRefreshesGeneratedRoadmapOnlyWhenAuthorized(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	md := filepath.Join(e.root, "docs", "roadmap.md")
	if err := os.WriteFile(filepath.Join(e.root, "docs", "roadmap.json"),
		[]byte(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"New","status":"planned"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	stale, _ := os.ReadFile(md)
	status := func() roadmap.Status {
		rep, err := roadmap.Open(e.root).Inspect()
		if err != nil {
			t.Fatal(err)
		}
		return rep.Status
	}
	if status() != roadmap.StatusStale {
		t.Fatal("fixture not stale")
	}
	in := supplied("j1", "c1", ev)
	in.Actions = actions

	// No trust or validate: nothing written.
	if _, err := Start(e.state, identity("j1", contract.RouteSuppliedTask, "factory")); err != nil {
		t.Fatal(err)
	}
	e.run(supplied("j1", "c1", ev), nil)
	val := in
	val.Command = CommandValidate
	h.grantRefresh("j1", e.root)
	e.run(val, h)
	if got, _ := os.ReadFile(md); !bytes.Equal(got, stale) {
		t.Fatal("refresh without protected resume")
	}

	// Trusted resume without a grant for the exact refresh: reported, unwritten.
	h2 := newSim("c1")
	h2.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h2.grantAll("j1")
	d := e.run(in, h2)
	want(t, d, contract.ExitFailure)
	if !hasNext(d, "regenerate_roadmap_markdown") || !hasBlocker(d, "roadmap_inconsistent") || !reflect.DeepEqual(h2.applies(), []int{0, 0, 0}) {
		t.Fatalf("%+v", d)
	}
	if got, _ := os.ReadFile(md); !bytes.Equal(got, stale) {
		t.Fatal("unauthorized refresh wrote")
	}
	s, _ := state.OpenExisting(e.state, state.Options{})
	if acts, _ := s.ListActions(); len(acts) != 0 {
		t.Fatalf("unauthorized refresh journaled: %v", acts)
	}

	// Exact protected grant: refreshed, then publication proceeds.
	h2.grantRefresh("j1", e.root)
	d = e.run(in, h2)
	want(t, d, contract.ExitOK)
	if status() != roadmap.StatusConsistent || !reflect.DeepEqual(h2.applies(), []int{1, 1, 1}) {
		t.Fatalf("%s %+v", status(), d)
	}
	// Hand-edited Markdown is a conflict: never overwritten, even with a grant.
	orig, _ := os.ReadFile(md)
	hand := append(orig, []byte("hand edit\n")...)
	if err := os.WriteFile(md, hand, 0o600); err != nil {
		t.Fatal(err)
	}
	h2.grantRefresh("j1", e.root)
	e.run(in, h2)
	if got, _ := os.ReadFile(md); !bytes.Equal(got, hand) {
		t.Fatal("conflicting Markdown overwritten")
	}
}

// probe checks, at the moment of the effect, that the whole request is
// already durably recorded as pending.
type probe struct {
	*prov
	t     *testing.T
	state string
	seen  bool
}

func (p *probe) Apply(ctx context.Context, id contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
	s, err := state.OpenExisting(p.state, state.Options{})
	if err != nil {
		p.t.Fatal(err)
	}
	j, err := s.GetJob(in.Job)
	if err != nil {
		p.t.Fatal(err)
	}
	p.seen = j.Publication == contract.PublicationPending && strings.Count(j.Attributes["execution.publication.request"], "act_") == 3
	return p.prov.Apply(ctx, id, in)
}

type probeSim struct {
	*sim
	p *probe
}

func (h probeSim) Provider(k contract.ActionKind) execution.Provider {
	if k == contract.ActionCreatePR {
		return h.p
	}
	return h.sim.Provider(k)
}

func TestPublicationRequestPersistedBeforeEffectsAndResyncedAfterCrash(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	h.grantAll("j1")
	p := &probe{prov: h.provs[contract.ActionCreatePR], t: t, state: e.state}
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	want(t, e.run(in, probeSim{h, p}), contract.ExitOK)
	if !p.seen {
		t.Fatal("request not persisted before the first effect")
	}

	// Crash after an earlier run's CompleteAttempt but before its resync:
	// the next observation-only resume settles publication, no new effect.
	e2 := newEnv(t)
	h2 := newSim("c1")
	ev2 := e2.evidence("c1")
	h2.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev2)
	h2.grantAll("j1")
	h2.provs[contract.ActionDeploy].loseAck = true
	in2 := supplied("j1", "c1", ev2)
	in2.Actions = actions[2:]
	want(t, e2.run(in2, h2), contract.ExitWaiting)
	s, err := state.OpenExisting(e2.state, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	inflight, err := s.ListActions(state.ActionInFlight)
	if err != nil || len(inflight) != 1 {
		t.Fatalf("%v %v", inflight, err)
	}
	if _, err := s.CompleteAttempt(inflight[0].ID, inflight[0].Attempts, &state.ActionResult{ExternalRef: "deploy/c1"}); err != nil {
		t.Fatal(err)
	}
	if e2.job("j1").Publication != contract.PublicationPending {
		t.Fatal("fixture: publication should still be stale")
	}
	obs := in2
	obs.Actions = nil
	want(t, e2.run(obs, h2), contract.ExitOK)
	if e2.job("j1").Publication != contract.PublicationPublished || !reflect.DeepEqual(h2.applies(), []int{0, 0, 1}) {
		t.Fatalf("stale publication after crash: %+v %v", e2.job("j1"), h2.applies())
	}
	// Validate never resyncs (no writes).
	rev := e2.job("j1").Revision
	obs.Command = CommandValidate
	e2.run(obs, h2)
	if e2.job("j1").Revision != rev {
		t.Fatal("validate wrote")
	}
}

// The refresh provider re-checks the approved digest pair: a JSON edit after
// approval is not applied.
func TestRefreshProviderRefusesDriftedPair(t *testing.T) {
	e := newEnv(t)
	jp := filepath.Join(e.root, "docs", "roadmap.json")
	os.WriteFile(jp, []byte(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"A","status":"planned"}]}`), 0o600)
	rep, _ := roadmap.Open(e.root).Inspect()
	in := contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: repo, Revision: "c1", Job: "j1",
		Artifact: roadmap.MarkdownPath, Destination: roadmap.MarkdownPath,
		Params: map[string]string{"operation": OpRegenerateMarkdown, "source_digest": rep.JSONDigest, "markdown_digest": rep.MarkdownDigest}}
	os.WriteFile(jp, []byte(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"B","status":"planned"}]}`), 0o600)
	md := filepath.Join(e.root, "docs", "roadmap.md")
	before, _ := os.ReadFile(md)
	p := refreshProvider{repo: roadmap.Open(e.root)}
	if _, err := p.Apply(context.Background(), in.ID(), in); err == nil {
		t.Fatal("drifted pair applied")
	}
	if got, _ := os.ReadFile(md); !bytes.Equal(got, before) {
		t.Fatal("drifted pair wrote")
	}
	if o, _ := p.Observe(context.Background(), in.ID(), in); o.State == execution.ObservedApplied {
		t.Fatal("observed applied")
	}
}

// An invalid or independently modified roadmap blocks publication readiness
// and is reported on resume and validate without actions; completion stands.
func TestInconsistentRoadmapGatesReadinessWithoutActions(t *testing.T) {
	for name, corrupt := range map[string]func(root string){
		"invalid json": func(root string) {
			os.WriteFile(filepath.Join(root, "docs", "roadmap.json"), []byte(`{"schemaVersion":1,"initiatives":[{"id":"bad"}]}`), 0o600)
		},
		"hand edited markdown": func(root string) {
			md := filepath.Join(root, "docs", "roadmap.md")
			b, _ := os.ReadFile(md)
			os.WriteFile(md, append(b, []byte("hand edit\n")...), 0o600)
		},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			h := newSim("c1")
			ev := e.evidence("c1")
			h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
			// Before completion the problem is reported, not blocking.
			h2 := newSim("c1")
			h2.trust("j1", contract.RouteSuppliedTask, "factory", prog())
			corrupt(e.root)
			d := e.run(supplied("j1", "c1"), h2)
			want(t, d, contract.ExitOK)
			if !hasNext(d, "reconcile_roadmap") || hasBlocker(d, "roadmap_inconsistent") {
				t.Fatalf("%+v", d)
			}
			d = e.run(supplied("j1", "c1", ev), h)
			want(t, d, contract.ExitFailure)
			if j := e.job("j1"); j.Completion != contract.CompletionComplete || d.State != "complete" || !hasBlocker(d, "roadmap_inconsistent") {
				t.Fatalf("%+v %+v", j, d)
			}
			v := supplied("j1", "c1")
			v.Command = CommandValidate
			d = e.run(v, h)
			want(t, d, contract.ExitFailure)
			if d.State != "complete" || !hasBlocker(d, "roadmap_inconsistent") {
				t.Fatalf("validate: %+v", d)
			}
		})
	}
}

// A protected feature registered under an initiative inherits it when the
// host supplies none; delivery validates; a disagreeing host is refused.
func TestRegisteredInitiativeInherited(t *testing.T) {
	e := newEnv(t)
	e.writeRoadmap(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"A","status":"delivered"},{"id":"I-2","title":"B","status":"planned"}],` +
		`"features":[{"id":"F-1","path":"docs/features/x","initiative":"I-1"}]}`)
	h := newSim("c1")
	ver := e.verification("c1")
	p := prog()
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	p.Approach = workflow.Subject{ID: "approach", Revision: "a1", Producer: "builder"}
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ver)
	h.set(func(f *Facts) { f.PlanOnlyConfirmed = true; f.Approvals = planOnlyApprovals(p); f.Feature = "F-1" })
	d := e.run(supplied("j1", "c1", ver), h)
	want(t, d, contract.ExitOK)
	if j := e.job("j1"); j.Attributes[AttrInitiative] != "I-1" || d.State != "publication_ready" {
		t.Fatalf("%+v %+v", j.Attributes, d)
	}
	if _, code, err := roadmaps.Run(e.root, e.state, "validate", false); err != nil || code != contract.ExitOK {
		t.Fatalf("delivery: %v %d", err, code)
	}
	h.set(func(f *Facts) { f.Initiative = "I-2" })
	d = e.run(supplied("j1", "c1", ver), h)
	j := e.job("j1")
	if !undisposed(d) || d.State == "publication_ready" || j.Completion == contract.CompletionComplete ||
		j.Attributes[AttrInitiative] != "" || j.Attributes[AttrVerification] != "" {
		t.Fatalf("conflict not refused: %+v %+v", d, j)
	}
	if _, code, _ := roadmaps.Run(e.root, e.state, "validate", false); code == contract.ExitOK {
		t.Fatal("disputed association still proves delivery")
	}
}

// Registry-only move I-1 -> I-2 while the protected host keeps supplying
// I-1: the completed job's association is disputed, so completion and the
// delivery binding revert, the stale association cannot prove delivery, and
// handoff and replay agree.
func TestRegistryOnlyMoveDisputesCompletedAssociation(t *testing.T) {
	e := newEnv(t)
	registry := func(feature string) string {
		return `{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"A","status":"delivered"},{"id":"I-2","title":"B","status":"planned"}],` +
			`"features":[{"id":"F-1","path":"docs/features/x","initiative":"` + feature + `"}]}`
	}
	e.writeRoadmap(registry("I-1"))
	delivered := func() contract.ExitCode {
		_, code, err := roadmaps.Run(e.root, e.state, "validate", false)
		if err != nil {
			t.Fatal(err)
		}
		return code
	}
	h := newSim("c1")
	ver := e.verification("c1")
	p := prog()
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	p.Approach = workflow.Subject{ID: "approach", Revision: "a1", Producer: "builder"}
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ver)
	h.set(func(f *Facts) {
		f.PlanOnlyConfirmed = true
		f.Approvals = planOnlyApprovals(p)
		f.Feature, f.Initiative = "F-1", "I-1"
	})
	acc := func() {
		h.set(func(f *Facts) {
			f.Acceptance = &contract.Approval{Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject("j1"),
				SubjectRevision: e.job("j1").Revision, Actor: "operator", RecordedAt: t0}
		})
	}
	want(t, e.run(supplied("j1", "c1", ver), h), contract.ExitOK)
	acc()
	want(t, e.run(supplied("j1", "c1"), h), contract.ExitOK)
	if j := e.job("j1"); j.Completion != contract.CompletionComplete || j.Acceptance != contract.AcceptanceAccepted ||
		j.Attributes[AttrInitiative] != "I-1" || delivered() != contract.ExitOK {
		t.Fatalf("fixture: %+v", j)
	}

	// The registry alone moves F-1 to I-2; the host still says I-1.
	e.writeRoadmap(registry("I-2"))
	d := e.run(supplied("j1", "c1", ver), h)
	j := e.job("j1")
	if j.Completion == contract.CompletionComplete || j.Acceptance != contract.AcceptanceUnaccepted ||
		j.Attributes[AttrInitiative] != "" || j.Attributes[AttrVerification] != "" || j.Attributes[AttrRevision] != "" ||
		j.Attributes[AttrInvalidated] == "" {
		t.Fatalf("disputed association kept: %+v", j)
	}
	if !undisposed(d) || d.State == "publication_ready" {
		t.Fatalf("%+v", d)
	}
	if delivered() == contract.ExitOK {
		t.Fatal("stale association still proves delivery")
	}
	hv := e.handoff("j1")
	if hv.Handoff.Completion != contract.CompletionInProgress || hv.Handoff.Acceptance != contract.AcceptanceUnaccepted ||
		len(hv.Handoff.Questions) == 0 || !strings.HasPrefix(hv.Handoff.Questions[0], "confirm_plan: Plan confirmation incomplete") {
		t.Fatalf("handoff disagrees: %+v", hv.Handoff)
	}
	rev := j.Revision
	if d2 := e.run(supplied("j1", "c1", ver), h); !reflect.DeepEqual(d, d2) || e.job("j1").Revision != rev {
		t.Fatalf("replay drift:\n%+v\n%+v", d, d2)
	}

	// Host-only direction: an unregistered association is disputed too.
	e.writeRoadmap(`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"A","status":"planned"}]}`)
	h.set(func(f *Facts) { f.Initiative = "I-1"; f.Acceptance = nil })
	if d = e.run(supplied("j1", "c1", ver), h); !undisposed(d) || e.job("j1").Attributes[AttrInitiative] != "" {
		t.Fatalf("unregistered association persisted: %+v %+v", d, e.job("j1"))
	}

	// Resolution: the host follows the registry (or supplies none); the
	// job completes again bound to I-2 and re-acceptance is offered.
	e.writeRoadmap(registry("I-2"))
	h.set(func(f *Facts) { f.Initiative = "" })
	d = e.run(supplied("j1", "c1", ver), h)
	if j = e.job("j1"); j.Completion != contract.CompletionComplete || j.Attributes[AttrInitiative] != "I-2" || !hasNext(d, "reaccept_changed_work") {
		t.Fatalf("%+v %+v", j, d)
	}
	// I-1 is still marked delivered but nothing proves it any more: the
	// stale delivery is refused and publication readiness is blocked.
	want(t, d, contract.ExitFailure)
	if !hasBlocker(d, "roadmap_inconsistent") || d.State != "complete" || delivered() == contract.ExitOK {
		t.Fatalf("stale delivery accepted: %+v", d)
	}
}

// undisposed reports the integrated plan-confirmation decision that names an
// unresolved feature disposition (no separate gate).
func undisposed(d contract.Decision) bool {
	for _, b := range d.Blockers {
		if b.ID == "confirm_plan" && strings.Contains(b.Message, "disposition") {
			return hasNext(d, "register_feature_disposition")
		}
	}
	return false
}

// AC-8: a resume without request references refreshes an existing handoff
// from its own validated references; validate never writes; an unsafe or
// foreign prior handoff fails closed instead of being silently kept.
func TestHandoffRefreshedWhenRequestsOmitted(t *testing.T) {
	e := newEnv(t)
	h := newSim("c1")
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	noReq := func(in Input) Input { in.Requests = nil; return in }

	// No handoff yet and no references: nothing is created.
	want(t, e.run(noReq(supplied("j1", "c1")), h), contract.ExitOK)
	hp := filepath.Join(e.state, "handoffs", "j1.json")
	if _, err := os.Stat(hp); err == nil {
		t.Fatal("handoff created without references")
	}
	want(t, e.run(supplied("j1", "c1", ev), h), contract.ExitOK)
	if hv := e.handoff("j1"); hv.Handoff.Completion != contract.CompletionComplete || hv.Handoff.Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("%+v", hv)
	}
	acc := &contract.Approval{Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject("j1"),
		SubjectRevision: e.job("j1").Revision, Actor: "operator", RecordedAt: t0}
	h.set(func(f *Facts) { f.Acceptance = acc })

	// Validate without references: read-only, handoff untouched.
	before, _ := os.ReadFile(hp)
	v := noReq(supplied("j1", "c1"))
	v.Command = CommandValidate
	e.run(v, h)
	if got, _ := os.ReadFile(hp); !bytes.Equal(got, before) {
		t.Fatal("validate wrote the handoff")
	}
	// Resume without references: refreshed, references preserved.
	d := e.run(noReq(supplied("j1", "c1")), h)
	want(t, d, contract.ExitOK)
	hv := e.handoff("j1")
	if hv.Handoff.Acceptance != contract.AcceptanceAccepted || hv.CurrentRevision != e.job("j1").Revision ||
		!reflect.DeepEqual(hv.Handoff.Requests, supplied("j1", "c1").Requests) {
		t.Fatalf("stale handoff kept: %+v", hv)
	}
	found := false
	for _, x := range d.Evidence {
		found = found || x.Ref == "nitm-state://handoffs/j1.json"
	}
	if !found {
		t.Fatal("refreshed handoff not referenced")
	}

	// Foreign or unsafe prior handoffs fail closed and are not replaced.
	for name, plant := range map[string]func() []byte{
		"foreign job": func() []byte {
			b := bytes.Replace(before, []byte(`"id": "j1"`), []byte(`"id": "j9"`), 1)
			if bytes.Equal(b, before) {
				b = bytes.Replace(before, []byte(`"id":"j1"`), []byte(`"id":"j9"`), 1)
			}
			return b
		},
		"oversized": func() []byte { return bytes.Repeat([]byte(" "), maxHandoffBytes+1) },
		"unknown field": func() []byte {
			return append([]byte(`{"authority":true,`), bytes.TrimPrefix(bytes.TrimSpace(before), []byte("{"))...)
		},
	} {
		data := plant()
		if bytes.Equal(data, before) {
			t.Fatalf("%s: fixture unchanged", name)
		}
		os.WriteFile(hp, data, 0o600)
		d = e.run(noReq(supplied("j1", "c1")), h)
		if !hasBlocker(d, "handoff_failed") {
			t.Fatalf("%s: %+v", name, d)
		}
		if got, _ := os.ReadFile(hp); !bytes.Equal(got, data) {
			t.Fatalf("%s: replaced", name)
		}
	}
	os.Remove(hp)
	target := filepath.Join(t.TempDir(), "elsewhere.json")
	os.WriteFile(target, before, 0o600)
	if err := os.Symlink(target, hp); err == nil {
		if d = e.run(noReq(supplied("j1", "c1")), h); !hasBlocker(d, "handoff_failed") {
			t.Fatalf("symlink: %+v", d)
		}
	}
}

// AC-13: operational satisfies a managed disposition only with the protected
// non-product fact; operational maintenance on exempt routes stays supported.
func TestOperationalRequiresTrustedNonProductFact(t *testing.T) {
	e := newEnv(t)
	e.writeRoadmap(`{"schemaVersion":1,"initiatives":[],"features":[{"id":"F-1","path":"docs/features/x","classification":"operational"}]}`)
	h := newSim("c1")
	ev := e.evidence("c1")
	p := prog()
	p.Plan = workflow.Subject{ID: "plan.md", Revision: "p1", Producer: "planner"}
	p.Approach = workflow.Subject{ID: "approach", Revision: "a1", Producer: "builder"}
	h.trust("j1", contract.RoutePlanOnly, "factory", p, ev)
	h.set(func(f *Facts) { f.PlanOnlyConfirmed = true; f.Approvals = planOnlyApprovals(p); f.Feature = "F-1" })
	// Preconfirmed Plan, product-ambiguous: fails closed at confirm_plan.
	d := e.run(supplied("j1", "c1", ev), h)
	want(t, d, contract.ExitDecisionRequired)
	if !undisposed(d) || e.job("j1").Completion == contract.CompletionComplete {
		t.Fatalf("operational accepted without non-product fact: %+v", d)
	}
	// The request cannot assert it: strict input rejects the field.
	if _, err := Run(context.Background(), e.root, e.state, []byte(`{"schemaVersion":1,"command":"resume","job":"j1","repository":"r","nonProduct":true}`), h); err == nil {
		t.Fatal("request asserted non-product")
	}
	h.set(func(f *Facts) { f.NonProduct = true })
	d = e.run(supplied("j1", "c1", ev), h)
	want(t, d, contract.ExitOK)
	if !strings.Contains(strings.Join(e.handoff("j1").Handoff.Decisions, "\n"), "feature F-1 disposition: operational") {
		t.Fatalf("%+v", e.handoff("j1").Handoff.Decisions)
	}

	// Operational maintenance on the fix route needs nothing more.
	h2 := newSim("c1")
	h2.trust("j2", contract.RouteFixMaintenance, "factory", prog(), ev)
	h2.set(func(f *Facts) { f.Feature = "F-1" })
	in := supplied("j2", "c1", ev)
	in.Job = "j2"
	if d = e.run(in, h2); d.ExitCode() != contract.ExitOK || e.job("j2").Completion != contract.CompletionComplete {
		t.Fatalf("operational maintenance blocked: %+v", d)
	}
}
