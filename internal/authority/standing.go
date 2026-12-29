package authority

import (
	"maps"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// Selector explicitly opts into protected revision or artifact attestation.
// Without a selector, all scope fields are literal, including empty fields.
type Selector struct {
	Scope             contract.GrantScope `json:"scope"`
	ProtectedRevision bool                `json:"protectedRevision"`
	ArtifactFromFacts bool                `json:"artifactFromFacts"`
	Params            map[string]string   `json:"params"`
}

type StandingRule struct {
	ID        string     `json:"id"`
	Issuer    string     `json:"issuer"`
	IssuedAt  time.Time  `json:"issuedAt"`
	ExpiresAt time.Time  `json:"expiresAt"`
	RevokedAt *time.Time `json:"revokedAt"`
	Selector  Selector   `json:"selector"`
}

func scopeOf(a contract.ActionIntent) contract.GrantScope {
	return contract.GrantScope{Action: a.Kind, Repository: a.Repository, Revision: a.Revision, Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment}
}

func selectorMatches(s Selector, a contract.ActionIntent, f Facts) bool {
	if !s.Scope.Action.Valid() || s.Scope.Repository == "" || !maps.Equal(s.Params, a.Params) {
		return false
	}
	scope := s.Scope
	if s.ProtectedRevision {
		if scope.Revision != "" || !f.ProtectedRevision {
			return false
		}
		scope.Revision = a.Revision
	}
	if s.ArtifactFromFacts {
		if scope.Artifact != "" || !f.ProtectedArtifact {
			return false
		}
		scope.Artifact = a.Artifact
	}
	return scope == scopeOf(a)
}

func selectedRule(f Facts, a contract.ActionIntent) (StandingRule, bool) {
	permitted := contains(f.Allowed, scopeOf(a))
	for _, s := range f.AllowedSelectors {
		if selectorMatches(s, a, f) {
			permitted = true
		}
	}
	if !permitted || f.SelectedRuleID == "" {
		return StandingRule{}, false
	}
	ids := map[string]bool{}
	var chosen StandingRule
	for _, rule := range f.StandingRules {
		if rule.ID == "" || ids[rule.ID] || rule.Issuer == "" || rule.IssuedAt.IsZero() || !rule.ExpiresAt.After(rule.IssuedAt) {
			return StandingRule{}, false
		}
		ids[rule.ID] = true
		if rule.ID == f.SelectedRuleID {
			chosen = rule
		}
	}
	if chosen.ID == "" || chosen.RevokedAt != nil || f.Now.Before(chosen.IssuedAt) || !f.Now.Before(chosen.ExpiresAt) || !selectorMatches(chosen.Selector, a, f) {
		return StandingRule{}, false
	}
	return chosen, true
}
