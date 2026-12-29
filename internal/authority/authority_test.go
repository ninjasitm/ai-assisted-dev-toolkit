package authority

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

type hostFixture struct {
	facts Facts
	err   error
}

func (h *hostFixture) Current(context.Context, contract.ActionIntent) (Facts, error) {
	return h.facts, h.err
}

func fixture() (contract.ActionIntent, *hostFixture) {
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	a := contract.ActionIntent{Kind: contract.ActionDeploy, Repository: "repo", Revision: "sha", Artifact: "artifact", Destination: "prod", Environment: "prod", Job: "job", Params: map[string]string{"key": "value"}}
	s := contract.GrantScope{Action: a.Kind, Repository: a.Repository, Revision: a.Revision, Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment}
	g := contract.Grant{SchemaVersion: contract.SchemaVersion, ID: "grant", Issuer: "operator", Scope: s, IssuedAt: now.Add(-time.Hour), ExpiresAt: now.Add(time.Hour)}
	return a, &hostFixture{facts: Facts{Allowed: []contract.GrantScope{s}, Grants: []BoundGrant{{Grant: g, ActionID: a.ID()}}, Now: now, HostProtections: true}}
}

func TestAuthorizeExactCurrentAuthority(t *testing.T) {
	a, h := fixture()
	if err := Authorize(context.Background(), h, a, nil); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		edit func(*contract.ActionIntent, *hostFixture)
	}{
		{"action", func(a *contract.ActionIntent, _ *hostFixture) { a.Kind = contract.ActionMerge }},
		{"repository", func(a *contract.ActionIntent, _ *hostFixture) { a.Repository = "other" }},
		{"revision", func(a *contract.ActionIntent, _ *hostFixture) { a.Revision = "other" }},
		{"artifact", func(a *contract.ActionIntent, _ *hostFixture) { a.Artifact = "" }},
		{"destination", func(a *contract.ActionIntent, _ *hostFixture) { a.Destination = "other" }},
		{"environment", func(a *contract.ActionIntent, _ *hostFixture) { a.Environment = "other" }},
		{"job", func(a *contract.ActionIntent, _ *hostFixture) { a.Job = "other" }},
		{"parameters", func(a *contract.ActionIntent, _ *hostFixture) { a.Params["key"] = "other" }},
		{"expired", func(_ *contract.ActionIntent, h *hostFixture) { h.facts.Now = h.facts.Grants[0].Grant.ExpiresAt }},
		{"not issued", func(_ *contract.ActionIntent, h *hostFixture) {
			h.facts.Now = h.facts.Grants[0].Grant.IssuedAt.Add(-time.Second)
		}},
		{"revoked", func(_ *contract.ActionIntent, h *hostFixture) { h.facts.Grants[0].Grant.RevokedAt = &h.facts.Now }},
		{"host protection", func(_ *contract.ActionIntent, h *hostFixture) { h.facts.HostProtections = false }},
		{"missing policy", func(_ *contract.ActionIntent, h *hostFixture) { h.facts.Allowed = nil }},
		{"missing grants", func(_ *contract.ActionIntent, h *hostFixture) { h.facts.Grants = nil }},
		{"host error", func(_ *contract.ActionIntent, h *hostFixture) { h.err = errors.New("unavailable") }},
		{"duplicate grant", func(_ *contract.ActionIntent, h *hostFixture) {
			h.facts.Grants = append(h.facts.Grants, h.facts.Grants[0])
		}},
		{"invalid grant", func(_ *contract.ActionIntent, h *hostFixture) { h.facts.Grants[0].Grant.Issuer = "" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a, h := fixture()
			tc.edit(&a, h)
			if err := Authorize(context.Background(), h, a, nil); !errors.Is(err, ErrRefused) {
				t.Fatalf("expected refusal, got %v", err)
			}
		})
	}
}

func TestRestrictionsAndRevalidation(t *testing.T) {
	a, h := fixture()
	r := &Restrictions{Allowed: append([]contract.GrantScope(nil), h.facts.Allowed...)}
	if err := Authorize(context.Background(), h, a, r); err != nil {
		t.Fatal(err)
	}
	r.Allowed = nil
	if err := Authorize(context.Background(), h, a, r); !errors.Is(err, ErrRefused) {
		t.Fatal("empty restrictions must deny")
	}
	r.Allowed = []contract.GrantScope{h.facts.Allowed[0]}
	h.facts.Allowed = nil
	if err := Authorize(context.Background(), h, a, r); !errors.Is(err, ErrRefused) {
		t.Fatal("project cannot grant authority")
	}
	_, h = fixture()
	h.facts.Grants[0].Grant.RevokedAt = &h.facts.Now
	if err := Authorize(context.Background(), h, a, r); !errors.Is(err, ErrRefused) {
		t.Fatal("subsequent check must see revocation")
	}
}
