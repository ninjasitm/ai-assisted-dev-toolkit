package execution

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// pendingRemote simulates a provider-protected pending-reconciliation
// retirement with two steps: link, then retire. Apply is idempotent and
// lock-checked; it only finishes what is missing.
type pendingRemote struct {
	mu       sync.Mutex
	linked   map[contract.ActionID]bool
	retired  map[contract.ActionID]int
	applies  int
	cutAfter bool  // stop after linking and lose the acknowledgement
	failWith error // Apply fails with this error
	observe  *ObservedState
	hook     func() // runs once inside Observe (simulates a concurrent process)
}

func newPendingRemote() *pendingRemote {
	return &pendingRemote{linked: map[contract.ActionID]bool{}, retired: map[contract.ActionID]int{}}
}

func (p *pendingRemote) provider() ProviderFuncs {
	return ProviderFuncs{
		ApplyFunc: func(_ context.Context, id contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
			p.mu.Lock()
			defer p.mu.Unlock()
			p.applies++
			if p.failWith != nil {
				return nil, p.failWith
			}
			p.linked[id] = true
			if p.cutAfter {
				return nil, errors.New("connection reset")
			}
			if p.retired[id] == 0 {
				p.retired[id]++
			}
			return &state.ActionResult{ExternalRef: "pending/" + in.Params["record"]}, nil
		},
		ObserveFunc: func(_ context.Context, id contract.ActionID, in contract.ActionIntent) (Observation, error) {
			p.mu.Lock()
			hook := p.hook
			p.hook = nil
			p.mu.Unlock()
			if hook != nil {
				hook()
			}
			p.mu.Lock()
			defer p.mu.Unlock()
			if p.observe != nil {
				return Observation{State: *p.observe}, nil
			}
			switch {
			case p.retired[id] > 0:
				return Observation{State: ObservedApplied, Result: &state.ActionResult{ExternalRef: "pending/" + in.Params["record"]}}, nil
			case p.linked[id]:
				return Observation{State: ObservedResumable}, nil
			}
			return Observation{State: ObservedAbsent}, nil
		},
	}
}

func resolvePending(op string) contract.ActionIntent {
	return contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: "github.com/o/r", Revision: "abc123",
		Artifact: "docs/roadmap.json", Params: map[string]string{"operation": op, "record": "F-7", "initiative": "I-1"}}
}

// partial leaves a in flight after a proven-partial first attempt.
func partial(t *testing.T, r *rig, pr *pendingRemote, a contract.ActionIntent) {
	t.Helper()
	r.exec.Providers[a.Kind] = pr.provider()
	r.host.grant(a)
	pr.cutAfter = true
	if rep := run(t, r, a); rep.Code != CodeUnconfirmed || rep.Status != state.ActionInFlight {
		t.Fatalf("partial: %+v", rep)
	}
	pr.cutAfter = false
}

func status(t *testing.T, r *rig, a contract.ActionIntent) state.ActionEntry {
	t.Helper()
	e, err := r.store.GetAction(a.ID())
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func TestResumeResolvePendingFinishesUnderSameAttempt(t *testing.T) {
	r, pr, a := newRig(t), newPendingRemote(), resolvePending(OpResolvePending)
	partial(t, r, pr, a)
	calls := r.host.calls
	rep := run(t, r, a)
	if rep.Outcome != contract.OutcomeOK || rep.Code != CodeResumed || rep.Attempt != 1 || rep.Replayed || rep.Result == nil {
		t.Fatalf("%+v", rep)
	}
	if r.host.calls != calls+1 {
		t.Fatal("resume must revalidate authority exactly once before Apply")
	}
	if rep := run(t, r, a); !rep.Replayed {
		t.Fatalf("%+v", rep)
	}
	if pr.applies != 2 || pr.retired[a.ID()] != 1 {
		t.Fatalf("applies=%d retired=%d", pr.applies, pr.retired[a.ID()])
	}
}

func TestResumeRefusedLeavesUncertain(t *testing.T) {
	r, pr, a := newRig(t), newPendingRemote(), resolvePending(OpResolvePending)
	partial(t, r, pr, a)
	now := r.clk.now()
	r.host.facts.Grants[0].Grant.RevokedAt = &now
	rep := run(t, r, a)
	if rep.Outcome != contract.OutcomeRefused || rep.Code != CodeRefused || rep.Status != state.ActionInFlight {
		t.Fatalf("%+v", rep)
	}
	if e := status(t, r, a); e.Status != state.ActionInFlight || e.Attempts != 1 || pr.applies != 1 {
		t.Fatalf("refusal must not release or apply: %+v applies=%d", e, pr.applies)
	}
	r.clk.add(time.Second) // a fresh grant, not a reissue of the revoked ID
	r.host.grant(a)
	if rep := run(t, r, a); rep.Code != CodeResumed {
		t.Fatalf("%+v", rep)
	}
}

func TestResumeApplyFailureLeavesUncertain(t *testing.T) {
	for name, fail := range map[string]error{
		"transport":   errors.New("timeout"),
		"not applied": &NotAppliedError{Code: "lock_held", Retryable: true},
	} {
		t.Run(name, func(t *testing.T) {
			r, pr, a := newRig(t), newPendingRemote(), resolvePending(OpResolvePending)
			partial(t, r, pr, a)
			pr.failWith = fail
			rep := run(t, r, a)
			if rep.Outcome != contract.OutcomeWaiting || rep.Code != CodeUnconfirmed {
				t.Fatalf("%+v", rep)
			}
			if e := status(t, r, a); e.Status != state.ActionInFlight || e.Attempts != 1 {
				t.Fatalf("%+v", e)
			}
			pr.failWith = nil
			if rep := run(t, r, a); rep.Code != CodeResumed || pr.retired[a.ID()] != 1 {
				t.Fatalf("%+v", rep)
			}
		})
	}
}

func TestResumeUnknownOrUnsupported(t *testing.T) {
	resumable, unknown := ObservedResumable, ObservedUnknown
	cases := map[string]struct {
		in  contract.ActionIntent
		obs *ObservedState
		cod string
	}{
		"unknown":                 {resolvePending(OpResolvePending), &unknown, CodeUnconfirmed},
		"other roadmap op":        {resolvePending("record_pending"), &resumable, CodeResumeUnsupported},
		"tracker write":           {contract.ActionIntent{Kind: contract.ActionTrackerWrite, Repository: "github.com/o/r", Revision: "abc123", Destination: "jira-main", Params: map[string]string{"operation": OpResolvePending}}, &resumable, CodeResumeUnsupported},
		"deploy claims resumable": {intent(contract.ActionDeploy, "j1"), &resumable, CodeResumeUnsupported},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			r, pr := newRig(t), newPendingRemote()
			partial(t, r, pr, tc.in)
			pr.observe = tc.obs
			calls := r.host.calls
			r.clk.add(time.Hour) // settling does not open the resume path
			rep := run(t, r, tc.in)
			if rep.Outcome != contract.OutcomeWaiting || rep.Code != tc.cod {
				t.Fatalf("%+v", rep)
			}
			if e := status(t, r, tc.in); e.Status != state.ActionInFlight || e.Attempts != 1 || pr.applies != 1 || r.host.calls != calls {
				t.Fatalf("%+v applies=%d", e, pr.applies)
			}
		})
	}
}

// advance simulates another process releasing attempt 1 and starting
// attempt 2 between our read and our journal write.
func advance(t *testing.T, r *rig, a contract.ActionIntent) func() {
	return func() {
		st2, err := state.Open(r.store.Root(), state.Options{Now: r.clk.now})
		if err != nil {
			t.Error(err)
			return
		}
		if _, err := st2.FailAttempt(a.ID(), 1, "other_process", true); err != nil {
			t.Error(err)
		}
		if _, err := st2.BeginAttempt(a.ID()); err != nil {
			t.Error(err)
		}
	}
}

func TestStaleObservedAbsentDoesNotReleaseNewerAttempt(t *testing.T) {
	r, pr, a := newRig(t), newPendingRemote(), intent(contract.ActionDeploy, "j1")
	r.exec.Providers[a.Kind] = pr.provider()
	r.host.grant(a)
	pr.failWith = errors.New("timeout")
	run(t, r, a)
	pr.failWith = nil
	r.clk.add(time.Hour)
	pr.hook = advance(t, r, a)
	rep := run(t, r, a)
	if rep.Outcome != contract.OutcomeWaiting || rep.Code != CodeInFlight {
		t.Fatalf("%+v", rep)
	}
	if e := status(t, r, a); e.Status != state.ActionInFlight || e.Attempts != 2 || pr.applies != 1 {
		t.Fatalf("newer attempt released or retried: %+v applies=%d", e, pr.applies)
	}
}

func TestStaleResumeDoesNotCompleteNewerAttempt(t *testing.T) {
	r, pr, a := newRig(t), newPendingRemote(), resolvePending(OpResolvePending)
	partial(t, r, pr, a)
	pr.hook = advance(t, r, a)
	rep := run(t, r, a)
	if rep.Outcome != contract.OutcomeWaiting || rep.Code != CodeInFlight || rep.Attempt != 2 {
		t.Fatalf("%+v", rep)
	}
	if e := status(t, r, a); e.Status != state.ActionInFlight || e.Attempts != 2 {
		t.Fatalf("stale outcome settled newer attempt: %+v", e)
	}
	// The next reconciliation observes the retirement and settles attempt 2.
	if rep := run(t, r, a); !rep.Replayed || rep.Attempt != 2 || pr.retired[a.ID()] != 1 {
		t.Fatalf("%+v", rep)
	}
}

func TestStaleAppliedReportsRecordedSuccess(t *testing.T) {
	r, pr, a := newRig(t), newPendingRemote(), resolvePending(OpResolvePending)
	partial(t, r, pr, a)
	pr.retired[a.ID()] = 1
	pr.hook = func() {
		st2, _ := state.Open(r.store.Root(), state.Options{Now: r.clk.now})
		if _, err := st2.CompleteAttempt(a.ID(), 1, &state.ActionResult{ExternalRef: "other-process"}); err != nil {
			t.Error(err)
		}
	}
	rep := run(t, r, a)
	if rep.Outcome != contract.OutcomeOK || !rep.Replayed || rep.Result.ExternalRef != "other-process" {
		t.Fatalf("%+v", rep)
	}
}
