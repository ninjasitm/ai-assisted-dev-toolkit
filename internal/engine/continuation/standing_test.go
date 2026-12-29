package continuation

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

type standingHost struct {
	*sim
	rules []authority.StandingRule
	order []contract.ActionKind
}

func (h *standingHost) Current(_ context.Context, in contract.ActionIntent) (authority.Facts, error) {
	f := authority.Facts{Now: time.Now(), HostProtections: true, ProtectedRevision: true, StandingRules: h.rules}
	for _, rule := range h.rules {
		f.AllowedSelectors = append(f.AllowedSelectors, rule.Selector)
		if rule.Selector.Scope.Action == in.Kind {
			f.SelectedRuleID = rule.ID
		}
	}
	return f, nil
}

func (h *standingHost) Provider(k contract.ActionKind) execution.Provider {
	p := h.sim.Provider(k)
	if p == nil {
		return nil
	}
	return standingProvider{Provider: p, host: h}
}

type standingProvider struct {
	execution.Provider
	host *standingHost
}

func (p standingProvider) Apply(ctx context.Context, id contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
	p.host.order = append(p.host.order, in.Kind)
	return p.Provider.Apply(ctx, id, in)
}

func TestStandingRulesPublicationReplayAndIndependentAcceptance(t *testing.T) {
	e := newEnv(t)
	h := &standingHost{sim: newSim("c1")}
	ev := e.evidence("c1")
	h.trust("j1", contract.RouteSuppliedTask, "factory", prog(), ev)
	for _, a := range actions {
		selector := authority.Selector{ProtectedRevision: true, Scope: contract.GrantScope{
			Action: a.Kind, Repository: repo, Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment,
		}}
		h.rules = append(h.rules, authority.StandingRule{
			ID: string(a.Kind), Issuer: "operator", IssuedAt: time.Now().Add(-time.Hour),
			ExpiresAt: time.Now().Add(time.Hour), Selector: selector,
		})
	}
	in := supplied("j1", "c1", ev)
	in.Actions = actions
	d := e.run(in, h)
	want(t, d, contract.ExitOK)
	order := []contract.ActionKind{contract.ActionCreatePR, contract.ActionMerge, contract.ActionDeploy}
	if len(d.Questions) != 0 || len(d.Blockers) != 0 || !reflect.DeepEqual(h.order, order) ||
		!reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("unexpected prompt, blocker or effects: %+v order=%v", d, h.order)
	}
	j := e.job("j1")
	if j.Completion != contract.CompletionComplete || j.Publication != contract.PublicationPublished ||
		j.Acceptance != contract.AcceptanceUnaccepted || !hasNext(d, "await_operator_acceptance") {
		t.Fatalf("publication inferred acceptance: %+v decision=%+v", j, d)
	}
	replay := e.run(in, h)
	if !reflect.DeepEqual(d, replay) || !reflect.DeepEqual(h.order, order) || !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("replay changed result or repeated effects: %+v order=%v", replay, h.order)
	}
	h.set(func(f *Facts) {
		f.Acceptance = &contract.Approval{Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject("j1"),
			SubjectRevision: replay.Job.Revision, Actor: "operator", RecordedAt: t0}
	})
	accepted := e.run(in, h)
	want(t, accepted, contract.ExitOK)
	if e.job("j1").Acceptance != contract.AcceptanceAccepted || hasNext(accepted, "await_operator_acceptance") ||
		!reflect.DeepEqual(h.order, order) || !reflect.DeepEqual(h.applies(), []int{1, 1, 1}) {
		t.Fatalf("acceptance or replay incorrect: %+v order=%v", accepted, h.order)
	}
}
