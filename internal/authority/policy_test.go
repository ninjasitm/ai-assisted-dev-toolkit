//go:build linux || darwin

package authority

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func TestPolicyHost(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "config")
	if runtime.GOOS == "darwin" {
		config = filepath.Join(root, "Library", "Application Support")
		t.Setenv("HOME", root)
	}
	project := filepath.Join(root, "project")
	state := filepath.Join(root, "state")
	for _, dir := range []string{filepath.Join(config, "nitm"), project, state} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}

	t.Setenv("XDG_CONFIG_HOME", config)
	path := filepath.Join(config, "nitm", "policy.json")
	a, host := fixture()
	h := PolicyHost{Host: host, ProjectRoot: project, StateRoot: state}
	write := func(data []byte) {
		t.Helper()
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	policy := func(scopes []contract.GrantScope) []byte {
		b, err := json.Marshal(struct {
			Version int                   `json:"version"`
			Allowed []contract.GrantScope `json:"allowed"`
		}{1, scopes})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	allowed := policy(host.facts.Allowed)
	write(allowed)
	check := func(want bool) {
		t.Helper()
		err := Authorize(context.Background(), h, a, nil)
		if (err == nil) != want {
			t.Fatalf("want allowed %v, got %v", want, err)
		}
	}
	check(true)
	write(policy([]contract.GrantScope{}))
	check(false)
	write(allowed)
	host.facts.Allowed = nil
	check(false)
	_, host = fixture()
	h.Host = host
	host.facts.Grants[0].Grant.RevokedAt = &host.facts.Now
	check(false)
	_, host = fixture()
	h.Host = host
	for _, bad := range []string{`{"version":1,"allowed":[],"extra":true}`, `{"version":1,"version":1,"allowed":[]}`, `{"version":1,"allowed":null}`, `{"version":2,"allowed":[]}`, strings.Repeat(" ", 65537), `{"version":1,"allowed":[]} {}`} {
		write([]byte(bad))
		check(false)
	}
	write(allowed)
	if err := os.Chmod(path, 0666); err != nil {
		t.Fatal(err)
	}
	check(false)
	os.Chmod(path, 0600)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	check(false)
	target := filepath.Join(root, "target")
	if err := os.WriteFile(target, allowed, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	check(false)
	os.Remove(path)
	write(allowed)
	h.ProjectRoot = root
	check(false)
	h.ProjectRoot = project
	h.StateRoot = root
	check(false)
	h.StateRoot = state
	h.Host = &hostFixture{err: errors.New("unavailable")}
	check(false)
}

func TestPolicySelectorCap(t *testing.T) {
	root := t.TempDir()
	os.Chmod(root, 0700)
	config := filepath.Join(root, "config")
	if runtime.GOOS == "darwin" {
		config = filepath.Join(root, "Library", "Application Support")
		t.Setenv("HOME", root)
	}
	t.Setenv("XDG_CONFIG_HOME", config)
	project, state := filepath.Join(root, "project"), filepath.Join(root, "state")
	for _, dir := range []string{filepath.Join(config, "nitm"), project, state} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	a, host := fixture()
	s := Selector{Scope: scopeOf(a), ProtectedRevision: true, Params: a.Params}
	s.Scope.Revision = ""
	host.facts.ProtectedRevision = true
	host.facts.Allowed = nil
	host.facts.AllowedSelectors = []Selector{s}
	host.facts.StandingRules = []StandingRule{{ID: "r", Issuer: "i", IssuedAt: host.facts.Now.Add(-time.Minute), ExpiresAt: host.facts.Now.Add(time.Hour), Selector: s}}
	h := PolicyHost{Host: host, ProjectRoot: project, StateRoot: state}
	path := filepath.Join(config, "nitm", "policy.json")
	write := func(v any) {
		t.Helper()
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(map[string]any{"version": 2, "allowed": []contract.GrantScope{}, "selectors": []Selector{s}})
	host.facts.SelectedRuleID = "r"
	host.facts.Grants = nil
	if err := Authorize(context.Background(), h, a, nil); err != nil {
		t.Fatal(err)
	}
	a.Params = map[string]string{"key": ""}
	s.Params = a.Params
	host.facts.AllowedSelectors = []Selector{s}
	host.facts.StandingRules[0].Selector = s
	write(map[string]any{"version": 2, "allowed": []contract.GrantScope{}, "selectors": []Selector{s}})
	if err := Authorize(context.Background(), h, a, nil); err != nil {
		t.Fatal("literal empty parameter should be allowed:", err)
	}
	write(map[string]any{"version": 2, "allowed": []contract.GrantScope{}, "selectors": []any{
		map[string]any{"scope": s.Scope, "protectedRevision": true, "artifactFromFacts": false, "params": map[string]any{"key": nil}},
	}})
	if err := Authorize(context.Background(), h, a, nil); err == nil {
		t.Fatal("null parameter must not become a literal empty value")
	}
	write(map[string]any{"version": 1, "allowed": []contract.GrantScope{}})
	if err := Authorize(context.Background(), h, a, nil); err == nil {
		t.Fatal("v1 literal cap allowed selector")
	}
}
