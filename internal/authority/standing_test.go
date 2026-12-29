package authority

import (
	"context"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

type changingHost struct {
	first, second Facts
	calls         int
}

func (h *changingHost) Current(context.Context, contract.ActionIntent) (Facts, error) {
	h.calls++
	if h.calls == 1 {
		return h.first, nil
	}
	return h.second, nil
}

func standingFixture() (contract.ActionIntent, *hostFixture) {
	a, h := fixture()
	s := Selector{Scope: scopeOf(a), ProtectedRevision: true, Params: map[string]string{"key": "value"}}
	s.Scope.Revision = ""
	h.facts.Allowed = nil
	h.facts.AllowedSelectors = []Selector{s}
	h.facts.ProtectedRevision = true
	h.facts.Grants = nil
	h.facts.SelectedRuleID = "rule"
	h.facts.StandingRules = []StandingRule{{ID: "rule", Issuer: "operator", IssuedAt: h.facts.Now.Add(-time.Hour), ExpiresAt: h.facts.Now.Add(time.Hour), Selector: s}}
	return a, h
}

func TestStandingAuthorize(t *testing.T) {
	a, h := standingFixture()
	ctx := context.Background()
	if err := Authorize(ctx, h, a, nil); err != nil {
		t.Fatal(err)
	}
	r := &Restrictions{Allowed: []contract.GrantScope{{Action: a.Kind, Repository: a.Repository}}}
	if Authorize(ctx, h, a, r) == nil {
		t.Fatal("empty literal fields broadened")
	}
	r.Allowed = []contract.GrantScope{scopeOf(a)}
	if Authorize(ctx, h, a, r) != nil {
		t.Fatal("exact restriction refused")
	}
	h.facts.ProtectedRevision = false
	if Authorize(ctx, h, a, nil) == nil {
		t.Fatal("unattested revision")
	}
	h.facts.ProtectedRevision = true
	_, exact := fixture()
	h.facts.Grants = exact.facts.Grants
	if Authorize(ctx, h, a, nil) == nil {
		t.Fatal("exact grant fallback")
	}
	h.facts.Grants = nil
	h.facts.StandingRules[0].RevokedAt = &h.facts.Now
	if Authorize(ctx, h, a, nil) == nil {
		t.Fatal("revoked rule")
	}
}

func TestStandingRevalidation(t *testing.T) {
	a, h := standingFixture()
	initial := h.facts
	tests := []struct {
		name   string
		change func(*Facts)
	}{
		{"expiry of ephemeral", func(f *Facts) { f.Now = f.Now.Add(15 * time.Minute) }},
		{"revocation", func(f *Facts) { r := f.StandingRules[0]; r.RevokedAt = &f.Now; f.StandingRules = []StandingRule{r} }},
		{"issuer drift", func(f *Facts) { r := f.StandingRules[0]; r.Issuer = "other"; f.StandingRules = []StandingRule{r} }},
		{"policy drift", func(f *Facts) { f.AllowedSelectors = nil }},
		{"selector drift", func(f *Facts) {
			r := f.StandingRules[0]
			r.Selector.Params = map[string]string{"key": "different"}
			f.StandingRules = []StandingRule{r}
		}},
		{"rule switch", func(f *Facts) { f.SelectedRuleID = "other" }},
		{"protection loss", func(f *Facts) { f.HostProtections = false }},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			next := initial
			tc.change(&next)
			host := &changingHost{first: initial, second: next}
			if Authorize(context.Background(), host, a, nil) == nil {
				t.Fatal("changed authority accepted")
			}
			if host.calls != 2 {
				t.Fatal("missing second fetch")
			}
		})
	}
}

func TestStandingRuleBoundaries(t *testing.T) {
	ctx := context.Background()
	t.Run("rule expires before fifteen minutes", func(t *testing.T) {
		a, h := standingFixture()
		h.facts.StandingRules[0].ExpiresAt = h.facts.Now.Add(time.Minute)
		first := h.facts
		before := first
		before.Now = before.Now.Add(time.Minute - time.Nanosecond)
		if err := Authorize(ctx, &changingHost{first: first, second: before}, a, nil); err != nil {
			t.Fatal(err)
		}
		at := first
		at.Now = at.Now.Add(time.Minute)
		if Authorize(ctx, &changingHost{first: first, second: at}, a, nil) == nil {
			t.Fatal("accepted at rule expiry")
		}
	})
	t.Run("future issuance", func(t *testing.T) {
		a, h := standingFixture()
		h.facts.StandingRules[0].IssuedAt = h.facts.Now.Add(time.Second)
		if Authorize(ctx, h, a, nil) == nil {
			t.Fatal("accepted a rule issued in the future")
		}
	})
	t.Run("duplicate rule IDs", func(t *testing.T) {
		a, h := standingFixture()
		h.facts.StandingRules = append(h.facts.StandingRules, h.facts.StandingRules[0])
		if Authorize(ctx, h, a, nil) == nil {
			t.Fatal("accepted duplicate rule IDs")
		}
	})
	t.Run("artifact attestation", func(t *testing.T) {
		a, h := standingFixture()
		s := h.facts.StandingRules[0].Selector
		s.Scope.Artifact = ""
		s.ArtifactFromFacts = true
		h.facts.StandingRules[0].Selector = s
		h.facts.AllowedSelectors = []Selector{s}
		if Authorize(ctx, h, a, nil) == nil {
			t.Fatal("accepted unattested artifact")
		}
		h.facts.ProtectedArtifact = true
		if err := Authorize(ctx, h, a, nil); err != nil {
			t.Fatal(err)
		}
		next := h.facts
		next.ProtectedArtifact = false
		if Authorize(ctx, &changingHost{first: h.facts, second: next}, a, nil) == nil {
			t.Fatal("accepted lost artifact attestation")
		}
	})
}
