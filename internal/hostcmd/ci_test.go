package hostcmd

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

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/continuation"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestCIRunIdentityAndFacts(t *testing.T) {
	ctx := context.Background()
	id := RunIdentity{Repository: "example/repo", Revision: strings.Repeat("a", 40), WorkflowRef: "workflow@main", Environment: "production", RunID: "run-1", Protected: true}
	h := NewCI(&Client{Repository: id.Repository, WorkflowRefs: []string{id.WorkflowRef}, Environments: []string{id.Environment}}, "/project", "/state", false)
	reply := id
	h.call = func(_ context.Context, op string, req, resp any) error {
		switch op {
		case "hello":
			*resp.(*RunIdentity) = reply
		case "facts":
			*resp.(*factsResponse) = factsResponse{Identity: reply, Facts: continuation.Facts{Repository: reply.Repository, Revision: reply.Revision}}
		default:
			t.Fatalf("unexpected operation %s", op)
		}
		return nil
	}
	if _, err := h.Facts(ctx, "job"); err != nil {
		t.Fatal(err)
	}
	reply.RunID = "other"
	if _, err := h.Facts(ctx, "job"); err == nil {
		t.Fatal("run drift accepted")
	}
	for _, bad := range []RunIdentity{
		{Repository: id.Repository, Revision: id.Revision, WorkflowRef: id.WorkflowRef, Environment: id.Environment, RunID: id.RunID},
		{Repository: id.Repository, Revision: "abc123", WorkflowRef: id.WorkflowRef, Environment: id.Environment, RunID: id.RunID, Protected: true},
		{Repository: id.Repository, Revision: id.Revision, WorkflowRef: "other", Environment: id.Environment, RunID: id.RunID, Protected: true},
		{Repository: id.Repository, Revision: id.Revision, WorkflowRef: id.WorkflowRef, Environment: "other", RunID: id.RunID, Protected: true},
	} {
		h.identity = nil
		reply = bad
		if _, err := h.RunIdentity(ctx); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
}

func TestCIProviderAuthorityAndUncertainOutcomes(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "config")
	if runtime.GOOS == "darwin" {
		config = filepath.Join(root, "Library", "Application Support")
		t.Setenv("HOME", root)
	}
	t.Setenv("XDG_CONFIG_HOME", config)
	project, st := filepath.Join(root, "project"), filepath.Join(root, "state")
	for _, d := range []string{filepath.Join(config, "nitm"), project, st} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	id := RunIdentity{Repository: "example/repo", Revision: strings.Repeat("a", 40), WorkflowRef: "w", Environment: "prod", RunID: "run", Protected: true}
	intent := contract.ActionIntent{Kind: contract.ActionDeploy, Repository: id.Repository, Revision: id.Revision, Environment: "prod"}
	scope := contract.GrantScope{Action: intent.Kind, Repository: intent.Repository, Revision: intent.Revision, Environment: intent.Environment}
	b, err := json.Marshal(map[string]any{"version": 1, "allowed": []contract.GrantScope{scope}})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(config, "nitm", "policy.json"), b, 0600); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	facts := authority.Facts{Allowed: []contract.GrantScope{scope}, Now: now, HostProtections: true, Grants: []authority.BoundGrant{{ActionID: intent.ID(), Grant: contract.Grant{SchemaVersion: contract.SchemaVersion, ID: "grant", Scope: scope, Issuer: "operator", IssuedAt: now.Add(-time.Minute), ExpiresAt: now.Add(time.Minute)}}}}
	h := NewCI(&Client{Repository: id.Repository, WorkflowRefs: []string{id.WorkflowRef}, Environments: []string{id.Environment}}, project, st, false)
	calls := 0
	failed := false
	obs := execution.ObservedAbsent
	h.call = func(_ context.Context, op string, req, resp any) error {
		switch op {
		case "hello":
			*resp.(*RunIdentity) = id
		case "current":
			*resp.(*currentResponse) = currentResponse{Identity: id, Facts: facts}
		case "apply":
			calls++
			request := req.(actionRequest)
			if request.ID != intent.ID() || request.Identity != id || request.Intent.ID() != intent.ID() {
				t.Fatal("apply omitted exact action or protected identity")
			}
			if failed {
				return errors.New("lost reply")
			}
			*resp.(*actionResponse) = actionResponse{Identity: id, State: execution.ObservedApplied, Result: &state.ActionResult{ExternalRef: "ok"}}
		case "observe":
			request := req.(actionRequest)
			if request.Identity != id || request.ID != request.Intent.ID() {
				t.Fatal("observe omitted exact action or protected identity")
			}
			*resp.(*actionResponse) = actionResponse{Identity: id, State: obs}
		default:
			t.Fatalf("unexpected %s", op)
		}
		return nil
	}
	p := h.Provider(intent.Kind)
	if p == nil {
		t.Fatal("missing provider")
	}
	facts.Now = now.Add(-365 * 24 * time.Hour)
	current, err := h.Current(context.Background(), intent)
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		// The protected policy reader has no owner/ACL verifier here.
		if !errors.Is(err, authority.ErrRefused) {
			t.Fatalf("unsupported policy reader did not refuse: %v", err)
		}
		t.Skip("protected policy ownership verification is implemented only on Linux and macOS")
	}
	if err != nil || time.Since(current.Now) > time.Minute || current.Now.Location() != time.UTC {
		t.Fatalf("broker clock was not replaced: %v %v", current.Now, err)
	}
	if _, err := p.Apply(context.Background(), intent.ID(), intent); err != nil || calls != 1 {
		t.Fatalf("apply: %v calls %d", err, calls)
	}
	for _, environment := range []string{"other", ""} {
		wrong := intent
		wrong.Environment = environment
		if _, err := h.Current(context.Background(), wrong); err == nil {
			t.Fatalf("current accepted deploy environment %q", environment)
		}
		if _, err := p.Apply(context.Background(), wrong.ID(), wrong); err == nil || calls != 1 {
			t.Fatalf("apply accepted deploy environment %q", environment)
		}
		if _, err := p.Observe(context.Background(), wrong.ID(), wrong); err == nil {
			t.Fatalf("observe accepted deploy environment %q", environment)
		}
	}
	other := intent
	other.Kind = contract.ActionCreatePR
	other.Environment = "other"
	if _, err := h.Current(context.Background(), other); err == nil {
		t.Fatal("current accepted a mismatched supplied environment")
	}
	if _, err := h.Provider(other.Kind).Observe(context.Background(), other.ID(), other); err == nil {
		t.Fatal("observe accepted a mismatched supplied environment")
	}
	earlier := intent
	earlier.Revision = strings.Repeat("b", 40)
	observed, err := p.Observe(context.Background(), earlier.ID(), earlier)
	if err != nil || observed.State != execution.ObservedAbsent || calls != 1 {
		t.Fatalf("earlier action observation: %+v %v", observed, err)
	}
	if _, err := p.Apply(context.Background(), earlier.ID(), earlier); err == nil || calls != 1 {
		t.Fatal("applied action at superseded revision")
	}
	earlier.Repository = "other/repo"
	if _, err := p.Observe(context.Background(), earlier.ID(), earlier); err == nil {
		t.Fatal("observed action from another repository")
	}
	failed = true
	if _, err := p.Apply(context.Background(), intent.ID(), intent); err == nil {
		t.Fatal("lost reply accepted")
	} else {
		var definite *execution.NotAppliedError
		if errors.As(err, &definite) {
			t.Fatal("uncertain marked not applied")
		}
	}
	got, err := p.Observe(context.Background(), intent.ID(), intent)
	if err != nil || got.State != execution.ObservedAbsent {
		t.Fatalf("observe: %+v %v", got, err)
	}
	facts.HostProtections = false
	if _, err = p.Apply(context.Background(), intent.ID(), intent); err == nil || calls != 2 {
		t.Fatal("unprotected effect")
	}
	h.validate = true
	facts.HostProtections = true
	if _, err = p.Apply(context.Background(), intent.ID(), intent); err == nil || calls != 2 {
		t.Fatal("validate applied")
	}
	if h.Provider(contract.ActionRoadmapWrite) != nil {
		t.Fatal("local provider exposed")
	}
}

func TestCIFactsFailuresBecomeSanitizedDecisions(t *testing.T) {
	id := RunIdentity{Repository: "example/repo", Revision: strings.Repeat("a", 40), WorkflowRef: "w", Environment: "prod", RunID: "run", Protected: true}
	tests := []struct {
		name, op string
		failure  error
		mutate   func(*RunIdentity, *factsResponse)
		want     contract.ExitCode
	}{
		{"hello refused", "hello", ErrRefused, nil, contract.ExitRefused},
		{"hello unsupported", "hello", ErrUnsupported, nil, contract.ExitRefused},
		{"hello malformed", "hello", ErrProtocol, nil, contract.ExitFailure},
		{"hello unavailable", "hello", errors.New("sensitive transport details"), nil, contract.ExitWaiting},
		{"facts refused", "facts", ErrRefused, nil, contract.ExitRefused},
		{"facts malformed", "facts", ErrProtocol, nil, contract.ExitFailure},
		{"facts unavailable", "facts", ErrUnavailable, nil, contract.ExitWaiting},
		{"unprotected", "", nil, func(id *RunIdentity, _ *factsResponse) { id.Protected = false }, contract.ExitRefused},
		{"bad identity", "", nil, func(id *RunIdentity, _ *factsResponse) { id.Revision = "bad" }, contract.ExitFailure},
		{"facts identity drift", "", nil, func(_ *RunIdentity, out *factsResponse) { out.Identity.RunID = "changed" }, contract.ExitRefused},
		{"missing facts", "", nil, func(_ *RunIdentity, out *factsResponse) { out.Facts.Repository = "" }, contract.ExitFailure},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := NewCI(&Client{Repository: id.Repository, WorkflowRefs: []string{id.WorkflowRef}, Environments: []string{id.Environment}}, t.TempDir(), t.TempDir(), true)
			h.call = func(_ context.Context, op string, _, resp any) error {
				if op == tt.op && tt.failure != nil {
					return tt.failure
				}
				switch op {
				case "hello":
					v := id
					if tt.mutate != nil {
						tt.mutate(&v, &factsResponse{})
					}
					*resp.(*RunIdentity) = v
				case "facts":
					v := factsResponse{Identity: id, Facts: continuation.Facts{Repository: id.Repository, Revision: id.Revision}}
					if tt.mutate != nil {
						copyID := id
						tt.mutate(&copyID, &v)
					}
					*resp.(*factsResponse) = v
				default:
					t.Fatalf("unexpected operation %s", op)
				}
				return nil
			}
			input := []byte(`{"schemaVersion":1,"command":"validate","job":"job","repository":"example/repo"}`)
			d, err := continuation.Run(context.Background(), h.root, h.stateDir, input, h)
			if err != nil || d.ExitCode() != tt.want {
				t.Fatalf("decision=%+v err=%v want exit %d", d, err, tt.want)
			}
			b, err := json.Marshal(d)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(b), "sensitive") {
				t.Fatal("transport detail leaked")
			}
		})
	}
}
