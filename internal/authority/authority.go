// Package authority evaluates protected host facts, never project-supplied grants.
package authority

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"maps"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

var ErrRefused = errors.New("authority: operation refused")

// BoundGrant binds a protected grant to the complete intent, including job and
// parameters that GrantScope does not contain.
type BoundGrant struct {
	Grant    contract.Grant
	ActionID contract.ActionID
}

// Facts must come from a protected host, not a project, workflow record, or
// environment variable. Allowed is the operator's maximum authority. All
// scopes are exact; empty fields are literal, never wildcards.
type Facts struct {
	Allowed           []contract.GrantScope
	Grants            []BoundGrant
	Now               time.Time
	HostProtections   bool
	ProtectedRevision bool
	ProtectedArtifact bool
	AllowedSelectors  []Selector
	StandingRules     []StandingRule
	SelectedRuleID    string
}

// Host must fetch current policy, grants, revocations, time and host protection
// results on each call. Its implementation and protected storage are part of
// the trusted execution boundary; this package cannot establish their trust.
type Host interface {
	Current(context.Context, contract.ActionIntent) (Facts, error)
}

// Restrictions is untrusted project input. A non-nil value permits only
// listed scopes; it cannot add to operator policy or supply grants.
type Restrictions struct {
	Allowed []contract.GrantScope
}

// Authorize must be called immediately before every privileged effect. It
// does not persist intent, perform the effect, or reconcile uncertain results.
// The caller must coordinate these separately and fail closed on any error.
func Authorize(ctx context.Context, host Host, intent contract.ActionIntent, restrictions *Restrictions) error {
	if host == nil || intent.Validate() != nil || ctx.Err() != nil {
		return ErrRefused
	}
	facts, err := host.Current(ctx, intent)
	if err != nil || ctx.Err() != nil || facts.Now.IsZero() || !facts.HostProtections {
		return ErrRefused
	}
	scope := scopeOf(intent)
	if restrictions != nil && !contains(restrictions.Allowed, scope) {
		return ErrRefused
	}
	if facts.SelectedRuleID != "" {
		rule, ok := selectedRule(facts, intent)
		if !ok || hasActionGrant(facts, intent) {
			return ErrRefused
		}
		rule.Selector.Params = maps.Clone(rule.Selector.Params)
		id := fmt.Sprintf("standing_%x", sha256.Sum256([]byte(fmt.Sprintf("%d:%s%s", len(rule.ID), rule.ID, intent.ID()))))
		expiry := facts.Now.Add(15 * time.Minute)
		if rule.ExpiresAt.Before(expiry) {
			expiry = rule.ExpiresAt
		}
		grant := BoundGrant{Grant: contract.Grant{SchemaVersion: contract.SchemaVersion, ID: id, Issuer: rule.Issuer, Scope: scope, IssuedAt: facts.Now, ExpiresAt: expiry}, ActionID: intent.ID()}
		live, err := host.Current(ctx, intent)
		if err != nil || ctx.Err() != nil || live.Now.IsZero() || !live.HostProtections || live.SelectedRuleID != rule.ID || hasActionGrant(live, intent) {
			return ErrRefused
		}
		current, ok := selectedRule(live, intent)
		if !ok || current.Issuer != rule.Issuer || !current.IssuedAt.Equal(rule.IssuedAt) || !current.ExpiresAt.Equal(rule.ExpiresAt) || !sameSelector(current.Selector, rule.Selector) {
			return ErrRefused
		}
		if !exactGrant(grant, intent, live.Now) {
			return ErrRefused
		}
		return nil
	}
	if !contains(facts.Allowed, scope) {
		return ErrRefused
	}
	ids := make(map[string]bool, len(facts.Grants))
	matched := false
	for _, bound := range facts.Grants {
		g := bound.Grant
		if g.Validate() != nil || !bound.ActionID.Valid() || ids[g.ID] {
			return ErrRefused
		}
		ids[g.ID] = true
		if exactGrant(bound, intent, facts.Now) {
			matched = true
		}
	}
	if !matched {
		return ErrRefused
	}
	return nil
}

func contains(scopes []contract.GrantScope, want contract.GrantScope) bool {
	for _, s := range scopes {
		if s == want {
			return true
		}
	}
	return false
}

func exactGrant(b BoundGrant, a contract.ActionIntent, now time.Time) bool {
	g := b.Grant
	return g.Validate() == nil && b.ActionID == a.ID() && g.Scope == scopeOf(a) && !now.Before(g.IssuedAt) && now.Before(g.ExpiresAt) && g.RevokedAt == nil
}

func hasActionGrant(f Facts, a contract.ActionIntent) bool {
	for _, g := range f.Grants {
		if g.ActionID == a.ID() {
			return true
		}
	}
	return false
}

func sameSelector(a, b Selector) bool {
	return a.Scope == b.Scope && a.ProtectedRevision == b.ProtectedRevision && a.ArtifactFromFacts == b.ArtifactFromFacts && maps.Equal(a.Params, b.Params)
}
