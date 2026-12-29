package execution

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// ---- fixtures ----

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// host is a simulated protected host. Its facts are mutable by the test only.
type host struct {
	mu    sync.Mutex
	clk   *clock
	facts authority.Facts
	calls int
}

func (h *host) Current(context.Context, contract.ActionIntent) (authority.Facts, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.calls++
	f := h.facts
	f.Now = h.clk.now()
	return f, nil
}

func scopeOf(a contract.ActionIntent) contract.GrantScope {
	return contract.GrantScope{Action: a.Kind, Repository: a.Repository, Revision: a.Revision,
		Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment}
}

func (h *host) grant(a contract.ActionIntent) *contract.Grant {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.clk.now()
	g := contract.Grant{SchemaVersion: contract.SchemaVersion, ID: "g-" + string(a.ID())[4:16] + now.Format("150405.000"),
		Scope: scopeOf(a), Issuer: "operator", IssuedAt: now.Add(-time.Minute), ExpiresAt: now.Add(time.Hour)}
	h.facts.Allowed = append(h.facts.Allowed, scopeOf(a))
	h.facts.Grants = append(h.facts.Grants, authority.BoundGrant{Grant: g, ActionID: a.ID()})
	return &h.facts.Grants[len(h.facts.Grants)-1].Grant
}

// provider simulates an external system with idempotency keys.
type provider struct {
	mu       sync.Mutex
	effects  map[contract.ActionID]contract.ActionIntent
	applies  int
	loseAck  bool // apply the effect, then report a transport error
	dropReq  bool // lose the request before it reaches the provider
	hide     bool // Observe reports absent even when present (slow index)
	unknown  bool // Observe cannot tell
	notApply *NotAppliedError
	gate     chan struct{} // when set, Apply blocks until closed
	seen     []contract.ActionIntent
}

func newProvider() *provider {
	return &provider{effects: map[contract.ActionID]contract.ActionIntent{}}
}

func (p *provider) Apply(ctx context.Context, id contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
	if p.gate != nil {
		<-p.gate
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.applies++
	p.seen = append(p.seen, in)
	if p.notApply != nil {
		return nil, p.notApply
	}
	if p.dropReq {
		return nil, errors.New("timeout")
	}
	if _, ok := p.effects[id]; !ok { // idempotency key dedup
		p.effects[id] = in
	}
	if p.loseAck {
		return nil, errors.New("connection reset")
	}
	return &state.ActionResult{ExternalRef: string(in.Kind) + "/" + in.Revision}, nil
}

func (p *provider) Observe(_ context.Context, id contract.ActionID, in contract.ActionIntent) (Observation, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.unknown {
		return Observation{State: ObservedUnknown}, nil
	}
	if _, ok := p.effects[id]; ok && !p.hide {
		return Observation{State: ObservedApplied, Result: &state.ActionResult{ExternalRef: string(in.Kind) + "/" + in.Revision}}, nil
	}
	return Observation{State: ObservedAbsent}, nil
}

func (p *provider) counts() (applies, effects int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.applies, len(p.effects)
}

type rig struct {
	clk   *clock
	store *state.Store
	host  *host
	prov  *provider
	exec  *Executor
	dir   string
}

func newRig(t *testing.T) *rig {
	t.Helper()
	clk := &clock{t: time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)}
	dir := t.TempDir()
	st, err := state.Open(filepath.Join(dir, "state"), state.Options{Now: clk.now})
	if err != nil {
		t.Fatal(err)
	}
	h := &host{clk: clk, facts: authority.Facts{HostProtections: true}}
	p := newProvider()
	providers := map[contract.ActionKind]Provider{}
	for _, k := range []contract.ActionKind{contract.ActionCreatePR, contract.ActionMerge, contract.ActionDeploy, contract.ActionTrackerWrite, contract.ActionRoadmapWrite} {
		providers[k] = p
	}
	return &rig{clk: clk, store: st, host: h, prov: p, dir: dir,
		exec: &Executor{Store: st, Host: h, Providers: providers, Now: clk.now, SettleAfter: 10 * time.Minute}}
}

func intent(kind contract.ActionKind, job string) contract.ActionIntent {
	a := contract.ActionIntent{Kind: kind, Repository: "github.com/o/r", Revision: "abc123", Job: job}
	switch kind {
	case contract.ActionCreatePR:
		a.Destination, a.Params = "main", map[string]string{"head": "feature/x"}
	case contract.ActionMerge:
		a.Destination, a.Params = "main", map[string]string{"pr": "42"}
	case contract.ActionDeploy:
		a.Artifact, a.Destination, a.Environment = "sha256:art", "prod-cluster", "production"
	}
	return a
}

func run(t *testing.T, r *rig, a contract.ActionIntent) Report {
	t.Helper()
	rep, err := r.exec.Execute(context.Background(), a, a.ID())
	if err != nil {
		t.Fatalf("execute %s: %v", a.Kind, err)
	}
	return rep
}

// ---- AC-7: authorized delivery, replay and refusals ----

func TestAuthorizedPRMergeDeployZeroPrompts(t *testing.T) {
	r := newRig(t)
	chain := []contract.ActionIntent{intent(contract.ActionCreatePR, "j1"), intent(contract.ActionMerge, "j1"), intent(contract.ActionDeploy, "j1")}
	for _, a := range chain {
		r.host.grant(a)
	}
	for _, a := range chain {
		rep := run(t, r, a)
		if rep.Outcome != contract.OutcomeOK || rep.Replayed || rep.Blocker() != nil {
			t.Fatalf("%s: %+v", a.Kind, rep)
		}
	}
	// Replayed events (CI re-run, duplicate webhook) produce no new effect
	// and need no authority check.
	calls := r.host.calls
	for _, a := range chain {
		if rep := run(t, r, a); rep.Outcome != contract.OutcomeOK || !rep.Replayed {
			t.Fatalf("replay %s: %+v", a.Kind, rep)
		}
	}
	if applies, effects := r.prov.counts(); applies != 3 || effects != 3 {
		t.Fatalf("applies=%d effects=%d", applies, effects)
	}
	if r.host.calls != calls {
		t.Fatal("replay must not re-authorize or re-apply")
	}
}

func TestInvalidAuthorityFailsSafely(t *testing.T) {
	cases := map[string]func(r *rig, a contract.ActionIntent){
		"no grant": func(r *rig, a contract.ActionIntent) {},
		"expired": func(r *rig, a contract.ActionIntent) {
			g := r.host.grant(a)
			g.ExpiresAt = r.clk.now()
		},
		"revoked": func(r *rig, a contract.ActionIntent) {
			g := r.host.grant(a)
			now := r.clk.now()
			g.RevokedAt = &now
		},
		"mismatched revision": func(r *rig, a contract.ActionIntent) {
			b := a
			b.Revision = "other"
			r.host.grant(b)
		},
		"forged binding": func(r *rig, a contract.ActionIntent) {
			r.host.grant(a)
			r.host.facts.Grants[0].ActionID = intent(contract.ActionMerge, "other").ID()
		},
		"escalated environment": func(r *rig, a contract.ActionIntent) {
			b := a
			b.Environment = "staging"
			r.host.grant(b)
		},
		"project restriction": func(r *rig, a contract.ActionIntent) {
			r.host.grant(a)
			r.exec.Restrictions = &authority.Restrictions{}
		},
		"host protections failed": func(r *rig, a contract.ActionIntent) {
			r.host.grant(a)
			r.host.facts.HostProtections = false
		},
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			a := intent(contract.ActionDeploy, "j1")
			setup(r, a)
			rep := run(t, r, a)
			if rep.Outcome != contract.OutcomeRefused || rep.Code != CodeRefused || rep.Outcome.ExitCode() != contract.ExitRefused {
				t.Fatalf("%+v", rep)
			}
			if applies, _ := r.prov.counts(); applies != 0 {
				t.Fatal("refused action reached the provider")
			}
			if e, _ := r.store.GetAction(a.ID()); e.Status != state.ActionFailedRetryable {
				t.Fatalf("status %s", e.Status)
			}
		})
	}
	// A later valid grant lets the same intent proceed exactly once.
	r := newRig(t)
	a := intent(contract.ActionDeploy, "j1")
	run(t, r, a)
	r.host.grant(a)
	if rep := run(t, r, a); rep.Outcome != contract.OutcomeOK {
		t.Fatalf("%+v", rep)
	}
	if _, effects := r.prov.counts(); effects != 1 {
		t.Fatal(effects)
	}
}

func TestRevocationSeenImmediatelyBeforeEffect(t *testing.T) {
	r := newRig(t)
	a := intent(contract.ActionMerge, "j1")
	r.host.grant(a)
	// Fail the first attempt retryably, then revoke before the retry.
	r.prov.notApply = &NotAppliedError{Code: "http_503", Retryable: true}
	if rep := run(t, r, a); rep.Outcome != contract.OutcomeWaiting || rep.Code != "http_503" {
		t.Fatalf("%+v", rep)
	}
	r.prov.notApply = nil
	now := r.clk.now()
	r.host.facts.Grants[0].Grant.RevokedAt = &now
	if rep := run(t, r, a); rep.Outcome != contract.OutcomeRefused {
		t.Fatalf("revoked retry: %+v", rep)
	}
	if applies, _ := r.prov.counts(); applies != 1 {
		t.Fatal(applies)
	}
}

func TestJobStateCannotGrantAuthority(t *testing.T) {
	r := newRig(t)
	if _, err := r.store.CreateJob(state.Job{ID: "j1", State: "publishing", Publication: contract.PublicationPending,
		Attributes: map[string]string{"grant": "deploy", "approved": "true"}}); err != nil {
		t.Fatal(err)
	}
	if rep := run(t, r, intent(contract.ActionDeploy, "j1")); rep.Outcome != contract.OutcomeRefused {
		t.Fatalf("%+v", rep)
	}
}

func TestIntentFirstExactIDAndNoCredentials(t *testing.T) {
	r := newRig(t)
	a := intent(contract.ActionMerge, "j1")
	r.host.grant(a)
	other := intent(contract.ActionMerge, "j2").ID()
	cred := a
	cred.Params = map[string]string{"pr": "42", "GITHUB_TOKEN": "x"}
	bad := a
	bad.Repository = ""
	cases := []struct {
		name   string
		in     contract.ActionIntent
		id     contract.ActionID
		code   string
		result contract.Outcome
	}{
		{"mismatched id", a, other, CodeIDMismatch, contract.OutcomeFailure},
		{"empty id", a, "", CodeIDMismatch, contract.OutcomeFailure},
		{"invalid intent", bad, bad.ID(), CodeInvalidIntent, contract.OutcomeFailure},
		{"credential param", cred, cred.ID(), CodeCredentialParam, contract.OutcomeRefused},
		{"unknown kind", contract.ActionIntent{Kind: "release", Repository: "r", Revision: "v"}, contract.ActionIntent{Kind: "release", Repository: "r", Revision: "v"}.ID(), CodeNoProvider, contract.OutcomeRefused},
	}
	for _, tc := range cases {
		rep, err := r.exec.Execute(context.Background(), tc.in, tc.id)
		if err != nil || rep.Code != tc.code || rep.Outcome != tc.result {
			t.Fatalf("%s: %+v %v", tc.name, rep, err)
		}
		if _, err := r.store.GetAction(tc.in.ID()); !errors.Is(err, state.ErrNotFound) {
			t.Fatalf("%s: rejected intent was journaled", tc.name)
		}
	}
	if applies, _ := r.prov.counts(); applies != 0 {
		t.Fatal("provider called")
	}
	if _, err := (&Executor{}).Execute(context.Background(), a, a.ID()); !errors.Is(err, ErrMisconfigured) {
		t.Fatal(err)
	}
}

// ---- AC-5/AC-7: lost acknowledgements, slow attempts, concurrency ----

func TestLostAcknowledgementReconcilesWithoutDuplicate(t *testing.T) {
	r := newRig(t)
	a := intent(contract.ActionMerge, "j1")
	r.host.grant(a)
	r.prov.loseAck = true
	rep := run(t, r, a)
	if rep.Outcome != contract.OutcomeWaiting || rep.Code != CodeUnconfirmed || rep.Status != state.ActionInFlight {
		t.Fatalf("%+v", rep)
	}
	r.prov.loseAck = false
	rep = run(t, r, a)
	if rep.Outcome != contract.OutcomeOK || !rep.Replayed || rep.Result == nil {
		t.Fatalf("%+v", rep)
	}
	if applies, effects := r.prov.counts(); applies != 1 || effects != 1 {
		t.Fatalf("applies=%d effects=%d", applies, effects)
	}
}

func TestSlowOrUnprovenAttemptIsNotRetried(t *testing.T) {
	r := newRig(t)
	a := intent(contract.ActionDeploy, "j1")
	r.host.grant(a)
	r.prov.dropReq = true
	if rep := run(t, r, a); rep.Code != CodeUnconfirmed {
		t.Fatalf("%+v", rep)
	}
	r.prov.dropReq = false
	// Provider says absent, but the attempt is recent: it may still land.
	if rep := run(t, r, a); rep.Outcome != contract.OutcomeWaiting || rep.Code != CodeInFlight {
		t.Fatalf("young attempt: %+v", rep)
	}
	// Old, but the provider cannot prove absence.
	r.clk.add(11 * time.Minute)
	r.prov.unknown = true
	if rep := run(t, r, a); rep.Outcome != contract.OutcomeWaiting || rep.Code != CodeUnconfirmed {
		t.Fatalf("unknown: %+v", rep)
	}
	if applies, _ := r.prov.counts(); applies != 1 {
		t.Fatal("retried without proof of absence")
	}
	// Old and proven absent: one retry with the same idempotency key.
	r.prov.unknown = false
	if rep := run(t, r, a); rep.Outcome != contract.OutcomeOK || rep.Attempt != 2 {
		t.Fatalf("%+v", rep)
	}
	if applies, effects := r.prov.counts(); applies != 2 || effects != 1 {
		t.Fatalf("applies=%d effects=%d", applies, effects)
	}
}

func TestProviderDedupCoversLateLanding(t *testing.T) {
	// The first attempt landed but the provider index hid it (absent) when
	// reconciled after settling; the retry reuses the key, so no duplicate.
	r := newRig(t)
	a := intent(contract.ActionCreatePR, "j1")
	r.host.grant(a)
	r.prov.loseAck, r.prov.hide = true, true
	run(t, r, a)
	r.prov.loseAck, r.prov.hide = false, false
	r.clk.add(time.Hour)
	r.host.grant(a) // first grant expired
	if rep := run(t, r, a); rep.Outcome != contract.OutcomeOK {
		t.Fatalf("%+v", rep)
	}
	if _, effects := r.prov.counts(); effects != 1 {
		t.Fatal(effects)
	}
}

func TestNotAppliedFinalAndCanceled(t *testing.T) {
	r := newRig(t)
	a := intent(contract.ActionMerge, "j1")
	r.host.grant(a)
	r.prov.notApply = &NotAppliedError{Code: "Merge conflict!", Retryable: false}
	rep := run(t, r, a)
	if rep.Outcome != contract.OutcomeFailure || rep.Code != CodeNotApplied || rep.Status != state.ActionFailed {
		t.Fatalf("%+v", rep)
	}
	if rep := run(t, r, a); rep.Outcome != contract.OutcomeFailure || rep.Code != CodeFailed {
		t.Fatalf("%+v", rep)
	}
	if applies, _ := r.prov.counts(); applies != 1 {
		t.Fatal(applies)
	}

	r.prov.notApply = nil
	b := intent(contract.ActionDeploy, "j1")
	r.host.grant(b)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	rep, err := r.exec.Execute(ctx, b, b.ID())
	if err != nil || rep.Outcome != contract.OutcomeWaiting || rep.Code != CodeCanceled {
		t.Fatalf("%+v %v", rep, err)
	}
	if rep := run(t, r, b); rep.Outcome != contract.OutcomeOK {
		t.Fatalf("%+v", rep)
	}
}

func TestConcurrentEventsApplyOnce(t *testing.T) {
	r := newRig(t)
	a := intent(contract.ActionDeploy, "j1")
	r.host.grant(a)
	var wg sync.WaitGroup
	reps := make([]Report, 32)
	for i := range reps {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			reps[i], _ = r.exec.Execute(context.Background(), a, a.ID())
		}(i)
	}
	wg.Wait()
	for _, rep := range reps {
		if rep.Outcome != contract.OutcomeOK {
			t.Fatalf("%+v", rep)
		}
	}
	if applies, effects := r.prov.counts(); applies != 1 || effects != 1 {
		t.Fatalf("applies=%d effects=%d", applies, effects)
	}
}

func TestConcurrentProcessesApplyOnce(t *testing.T) {
	r := newRig(t)
	a := intent(contract.ActionMerge, "j1")
	r.host.grant(a)
	r.prov.gate = make(chan struct{})
	// A second executor (separate process) shares the state directory.
	st2, err := state.Open(r.store.Root(), state.Options{Now: r.clk.now})
	if err != nil {
		t.Fatal(err)
	}
	other := &Executor{Store: st2, Host: r.host, Providers: r.exec.Providers, Now: r.clk.now, SettleAfter: time.Minute}
	done := make(chan Report)
	go func() { rep, _ := r.exec.Execute(context.Background(), a, a.ID()); done <- rep }()
	// Wait until the first process holds the attempt.
	for {
		if e, err := r.store.GetAction(a.ID()); err == nil && e.Status == state.ActionInFlight {
			break
		}
		time.Sleep(time.Millisecond)
	}
	rep, err := other.Execute(context.Background(), a, a.ID())
	if err != nil || rep.Outcome != contract.OutcomeWaiting || rep.Code != CodeInFlight {
		t.Fatalf("second process: %+v %v", rep, err)
	}
	close(r.prov.gate)
	if rep := <-done; rep.Outcome != contract.OutcomeOK {
		t.Fatalf("%+v", rep)
	}
	if rep, _ := other.Execute(context.Background(), a, a.ID()); !rep.Replayed {
		t.Fatalf("%+v", rep)
	}
	if applies, _ := r.prov.counts(); applies != 1 {
		t.Fatal(applies)
	}
}

// ---- AC-14 / T8 boundary: generic tracker and roadmap writes ----

func TestTrackerAndRoadmapWritesThroughInjectedCallbacks(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	remote := map[contract.ActionID]map[string]string{}
	calls := 0
	lose := true
	cb := ProviderFuncs{
		ApplyFunc: func(_ context.Context, id contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
			mu.Lock()
			defer mu.Unlock()
			calls++
			if _, ok := remote[id]; !ok {
				remote[id] = in.Params
			}
			if lose {
				return nil, errors.New("gateway timeout")
			}
			return &state.ActionResult{ExternalRef: in.Destination + ":" + in.Params["record"]}, nil
		},
		ObserveFunc: func(_ context.Context, id contract.ActionID, in contract.ActionIntent) (Observation, error) {
			mu.Lock()
			defer mu.Unlock()
			if _, ok := remote[id]; ok {
				return Observation{State: ObservedApplied, Result: &state.ActionResult{ExternalRef: in.Destination + ":" + in.Params["record"]}}, nil
			}
			return Observation{State: ObservedAbsent}, nil
		},
	}
	r.exec.Providers[contract.ActionTrackerWrite] = cb
	r.exec.Providers[contract.ActionRoadmapWrite] = cb
	tw := contract.ActionIntent{Kind: contract.ActionTrackerWrite, Repository: "github.com/o/r", Revision: "abc123",
		Destination: "jira-main", Params: map[string]string{"operation": "set_parent", "record": "10002", "parent": "10001"}}
	rw := contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: "github.com/o/r", Revision: "abc123",
		Artifact: "docs/roadmap.json", Params: map[string]string{"operation": "resolve_pending", "record": "F-7", "initiative": "I-1"}}

	// Unauthorized tracker write is refused without a remote call.
	if rep := run(t, r, tw); rep.Outcome != contract.OutcomeRefused || calls != 0 {
		t.Fatalf("%+v calls=%d", rep, calls)
	}
	for _, a := range []contract.ActionIntent{tw, rw} {
		r.host.grant(a)
		if rep := run(t, r, a); rep.Code != CodeUnconfirmed {
			t.Fatalf("%s lost ack: %+v", a.Kind, rep)
		}
		if rep := run(t, r, a); rep.Outcome != contract.OutcomeOK || !rep.Replayed {
			t.Fatalf("%s reconcile: %+v", a.Kind, rep)
		}
		if rep := run(t, r, a); !rep.Replayed {
			t.Fatalf("%s replay: %+v", a.Kind, rep)
		}
	}
	if calls != 2 || len(remote) != 2 || remote[tw.ID()]["parent"] != "10001" || remote[rw.ID()]["operation"] != "resolve_pending" {
		t.Fatalf("calls=%d remote=%v", calls, remote)
	}
	// A nil callback fails closed and proves non-application.
	r.exec.Providers["custom"] = ProviderFuncs{}
	c := contract.ActionIntent{Kind: "custom", Repository: "r", Revision: "v"}
	r.host.grant(c)
	if rep := run(t, r, c); rep.Outcome != contract.OutcomeFailure || rep.Status != state.ActionFailed {
		t.Fatalf("%+v", rep)
	}
	lose = false
}

// ---- AC-8: completion, publication and acceptance ----

func writeEvidence(t *testing.T, root, rel, content, rev string) contract.EvidenceRef {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return contract.NewEvidenceRef(contract.EvidenceTest, rel, contract.Digest([]byte(content)), rev)
}

func acceptance(job, rev string, at time.Time) contract.Approval {
	return contract.Approval{Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject(job),
		SubjectRevision: rev, Actor: "operator", RecordedAt: at}
}

func TestCompletionPublicationAcceptanceIndependent(t *testing.T) {
	r := newRig(t)
	repo := filepath.Join(r.dir, "repo")
	lc := &Lifecycle{Store: r.store, Repository: "github.com/o/r", RepoRoot: repo}
	in := HandoffInput{Requests: []contract.SourceRef{{Kind: contract.SourceInstruction, Ref: "requirements.md"}}}
	job, err := r.store.CreateJob(state.Job{ID: "j1", State: "verifying", Route: contract.RouteFullFeature})
	if err != nil {
		t.Fatal(err)
	}

	// Acceptance before completion is refused; completion needs real evidence.
	if _, err := lc.Accept("j1", acceptance("j1", job.Revision, r.clk.now())); !errors.Is(err, ErrNotComplete) {
		t.Fatal(err)
	}
	if _, err := lc.MarkComplete("j1", job.Revision); !errors.Is(err, ErrEvidence) {
		t.Fatal(err)
	}
	ev := writeEvidence(t, repo, "reports/test.txt", "ok 42 tests", "abc123")
	tampered := ev
	tampered.Digest = contract.Digest([]byte("forged"))
	tampered.ID = tampered.DerivedID()
	if _, err := lc.MarkComplete("j1", job.Revision, tampered); !errors.Is(err, ErrEvidence) {
		t.Fatal(err)
	}
	job, err = lc.MarkComplete("j1", job.Revision, ev)
	if err != nil || job.Completion != contract.CompletionComplete || job.Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("%+v %v", job, err)
	}
	if again, err := lc.MarkComplete("j1", job.Revision, ev); err != nil || again.Revision != job.Revision {
		t.Fatal("replayed completion must be a no-op")
	}

	// Authorized publication proceeds without acceptance or prompts.
	chain := []contract.ActionIntent{intent(contract.ActionCreatePR, "j1"), intent(contract.ActionMerge, "j1"), intent(contract.ActionDeploy, "j1")}
	var ids []contract.ActionID
	for _, a := range chain {
		r.host.grant(a)
		ids = append(ids, a.ID())
	}
	run(t, r, chain[0])
	for _, a := range chain[1:] { // intents recorded, not yet executed
		if _, _, err := r.store.RecordIntent(a); err != nil {
			t.Fatal(err)
		}
	}
	if job, err = lc.SyncPublication("j1", job.Revision, ids...); err != nil || job.Publication != contract.PublicationPending {
		t.Fatalf("partial publication: %+v %v", job.Publication, err)
	}
	for _, a := range chain[1:] {
		run(t, r, a)
	}
	if job, err = lc.SyncPublication("j1", job.Revision, ids...); err != nil || job.Publication != contract.PublicationPublished {
		t.Fatalf("%+v %v", job.Publication, err)
	}
	if _, err := lc.SyncPublication("j1", job.Revision, intent(contract.ActionDeploy, "j2").ID()); err == nil {
		t.Fatal("foreign or unknown action accepted")
	}
	view, err := lc.Handoff("j1", in)
	if err != nil {
		t.Fatal(err)
	}
	h := view.Handoff
	if h.Completion != contract.CompletionComplete || h.Acceptance != contract.AcceptanceUnaccepted || h.Publication != contract.PublicationPublished {
		t.Fatalf("complete-but-unaccepted: %+v", h)
	}

	// Only a current acceptance of job:<id> counts.
	for name, ap := range map[string]contract.Approval{
		"wrong job":      acceptance("j2", job.Revision, r.clk.now()),
		"stale revision": acceptance("j1", "1-0000000000000000", r.clk.now()),
		"wrong kind": func() contract.Approval {
			a := acceptance("j1", job.Revision, r.clk.now())
			a.Kind = contract.ApprovalPublicationAuthorization
			return a
		}(),
		"no actor": func() contract.Approval { a := acceptance("j1", job.Revision, r.clk.now()); a.Actor = ""; return a }(),
	} {
		if _, err := lc.Accept("j1", ap); !errors.Is(err, ErrAcceptance) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	acceptedRev := job.Revision
	ap := acceptance("j1", acceptedRev, r.clk.now())
	if job, err = lc.Accept("j1", ap); err != nil || job.Acceptance != contract.AcceptanceAccepted || job.Publication != contract.PublicationPublished {
		t.Fatalf("%+v %v", job, err)
	}
	if again, err := lc.Accept("j1", ap); err != nil || again.Revision != job.Revision {
		t.Fatalf("replayed acceptance: %v", err)
	}

	// Resume: a fresh store handle yields the same consistent handoff.
	st2, err := state.Open(r.store.Root(), state.Options{Now: r.clk.now})
	if err != nil {
		t.Fatal(err)
	}
	lc2 := &Lifecycle{Store: st2, Repository: lc.Repository, RepoRoot: repo}
	view, err = lc2.Handoff("j1", in)
	if err != nil || view.AcceptanceStale || view.Handoff.Acceptance != contract.AcceptanceAccepted ||
		view.Handoff.Job.Revision != acceptedRev || view.CurrentRevision != job.Revision {
		t.Fatalf("%+v %v", view, err)
	}

	// Lifecycle-only publication updates keep acceptance current.
	extra := contract.ActionIntent{Kind: contract.ActionDeploy, Repository: "github.com/o/r", Revision: "abc123", Job: "j1",
		Artifact: "sha256:art", Destination: "eu-cluster", Environment: "production"}
	r.host.grant(extra)
	run(t, r, extra)
	if job, err = lc2.SyncPublication("j1", job.Revision, append(ids, extra.ID())...); err != nil {
		t.Fatal(err)
	}
	if view, err = lc2.Handoff("j1", in); err != nil || view.AcceptanceStale {
		t.Fatalf("%+v %v", view, err)
	}

	// Changing the work makes acceptance stale; the handoff never contradicts.
	if _, err = st2.UpdateJob("j1", job.Revision, func(j *state.Job) error { j.State = "repairing"; return nil }); err != nil {
		t.Fatal(err)
	}
	view, err = lc2.Handoff("j1", in)
	if err != nil || !view.AcceptanceStale || view.Handoff.Acceptance != contract.AcceptanceUnaccepted ||
		len(view.Handoff.Approvals) != 0 || view.Handoff.Job.Revision != view.CurrentRevision {
		t.Fatalf("%+v %v", view, err)
	}
	if view.Handoff.Blockers[len(view.Handoff.Blockers)-1].Kind != contract.BlockerHumanDecision {
		t.Fatal("stale acceptance must ask for a human decision")
	}
}
