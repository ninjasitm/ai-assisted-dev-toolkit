package authority

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// PolicyHost intersects a protected Host's live facts with the operator policy.
// ProjectRoot and StateRoot must be existing absolute paths supplied by the
// trusted host, not by project input. Same-user processes can modify the policy
// or race filesystem checks; this is not a boundary against the same user.
type PolicyHost struct {
	Host        Host
	ProjectRoot string
	StateRoot   string
}

func (h PolicyHost) Current(ctx context.Context, intent contract.ActionIntent) (Facts, error) {
	if h.Host == nil || ctx.Err() != nil {
		return Facts{}, ErrRefused
	}
	p, err := loadPolicy(h.ProjectRoot, h.StateRoot)
	if err != nil {
		return Facts{}, ErrRefused
	}
	facts, err := h.Host.Current(ctx, intent)
	if err != nil || ctx.Err() != nil {
		return Facts{}, ErrRefused
	}
	policyAllows := contains(p.Allowed, scopeOf(intent))
	for _, selector := range p.Selectors {
		if selectorMatches(selector, intent, facts) {
			policyAllows = true
		}
	}
	if !policyAllows {
		facts.Allowed = nil
		facts.AllowedSelectors = nil
	} else {
		// Restrict exact scopes to this invocation; do not widen other intents.
		allowed := make([]contract.GrantScope, 0, 1)
		if contains(facts.Allowed, scopeOf(intent)) {
			allowed = append(allowed, scopeOf(intent))
		}
		facts.Allowed = allowed
	}
	return facts, nil
}

type policy struct {
	Version   int                   `json:"version"`
	Allowed   []contract.GrantScope `json:"allowed"`
	Selectors []Selector            `json:"selectors"`
}

// ValidatePolicy checks the protected policy without granting authority.
// Authorization always reloads it independently before each effect.
func ValidatePolicy(projectRoot, stateRoot string) error {
	_, err := loadPolicy(projectRoot, stateRoot)
	return err
}

func loadPolicy(projectRoot, stateRoot string) (policy, error) {
	config, err := os.UserConfigDir()
	if err != nil || !filepath.IsAbs(config) {
		return policy{}, ErrRefused
	}
	path := filepath.Join(config, "nitm", "policy.json")
	for _, root := range []string{projectRoot, stateRoot} {
		if !filepath.IsAbs(root) {
			return policy{}, ErrRefused
		}
		root, err = filepath.EvalSymlinks(root)
		if err != nil {
			return policy{}, ErrRefused
		}
		rel, err := filepath.Rel(root, path)
		if err != nil || rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))) {
			return policy{}, ErrRefused
		}
	}
	data, err := readPolicy(path)
	if err != nil {
		return policy{}, ErrRefused
	}
	var p policy
	if !uniqueJSON(data) || !policyKeys(data) {
		return policy{}, ErrRefused
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&p) != nil || (p.Version != 1 && p.Version != 2) || p.Allowed == nil || (p.Version == 1 && p.Selectors != nil) || (p.Version == 2 && p.Selectors == nil) || d.Decode(new(any)) != io.EOF {
		return policy{}, ErrRefused
	}
	for _, s := range p.Allowed {
		if !s.Action.Valid() || s.Repository == "" {
			return policy{}, ErrRefused
		}
	}
	for _, s := range p.Selectors {
		if !s.Scope.Action.Valid() || s.Scope.Repository == "" ||
			(s.ProtectedRevision && s.Scope.Revision != "") || (s.ArtifactFromFacts && s.Scope.Artifact != "") {
			return policy{}, ErrRefused
		}
		for key := range s.Params {
			if key == "" {
				return policy{}, ErrRefused
			}
		}
	}
	return p, nil
}

// uniqueJSON rejects duplicate object keys before decoding into Go structs.
func uniqueJSON(data []byte) bool {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	var value func() bool
	value = func() bool {
		t, err := d.Token()
		if err != nil {
			return false
		}
		delim, ok := t.(json.Delim)
		if !ok {
			return true
		}
		switch delim {
		case '{':
			seen := map[string]bool{}
			for d.More() {
				key, err := d.Token()
				if err != nil {
					return false
				}
				k, ok := key.(string)
				if !ok || seen[k] {
					return false
				}
				seen[k] = true
				if !value() {
					return false
				}
			}
			end, err := d.Token()
			return err == nil && end == json.Delim('}')
		case '[':
			for d.More() {
				if !value() {
					return false
				}
			}
			end, err := d.Token()
			return err == nil && end == json.Delim(']')
		}
		return false
	}
	return value() && func() bool { _, err := d.Token(); return err == io.EOF }()
}

// policyKeys enforces exact field spelling and rejects null scope values.
func policyKeys(data []byte) bool {
	var top map[string]json.RawMessage
	if json.Unmarshal(data, &top) != nil || (len(top) != 2 && len(top) != 3) || top["version"] == nil || top["allowed"] == nil || (len(top) == 3 && top["selectors"] == nil) {
		return false
	}
	if raw, ok := top["selectors"]; ok {
		var selectors []json.RawMessage
		if json.Unmarshal(raw, &selectors) != nil || selectors == nil {
			return false
		}
		for _, raw := range selectors {
			var fields map[string]json.RawMessage
			if json.Unmarshal(raw, &fields) != nil || len(fields) != 4 {
				return false
			}
			for _, key := range []string{"scope", "protectedRevision", "artifactFromFacts", "params"} {
				v, ok := fields[key]
				if !ok || bytes.Equal(bytes.TrimSpace(v), []byte("null")) {
					return false
				}
			}
			var params map[string]json.RawMessage
			if json.Unmarshal(fields["params"], &params) != nil || params == nil {
				return false
			}
			for _, value := range params {
				if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
					return false
				}
			}
			var scope map[string]json.RawMessage
			if json.Unmarshal(fields["scope"], &scope) != nil || scope == nil {
				return false
			}
			for key, value := range scope {
				switch key {
				case "action", "repository", "revision", "artifact", "destination", "environment":
				default:
					return false
				}
				if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
					return false
				}
			}
		}
	}
	var scopes []json.RawMessage
	if json.Unmarshal(top["allowed"], &scopes) != nil || scopes == nil {
		return false
	}
	for _, raw := range scopes {
		var fields map[string]json.RawMessage
		if json.Unmarshal(raw, &fields) != nil || fields == nil {
			return false
		}
		for key, value := range fields {
			switch key {
			case "action", "repository", "revision", "artifact", "destination", "environment":
			default:
				return false
			}
			if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
				return false
			}
		}
	}
	return true
}
