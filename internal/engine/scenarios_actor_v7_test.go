package engine

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/continuation"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/hostcmd"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/workflow"
)

func TestScenario1104ProtectedBrokerRejectsSubstitutedActors(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("the protected host transport is supported only on Linux and macOS")
	}
	// Protected-host paths reject writable ancestors and symlinks. Don't
	// derive the fixture from an arbitrary TMPDIR (e.g. a shared checkout).
	tmp, err := filepath.EvalSymlinks("/tmp")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := os.MkdirTemp(tmp, "nitm-actor-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(fixture); err != nil {
			t.Error(err)
		}
	})
	binary := scenarioEngine(t)
	broker := filepath.Join(fixture, "broker")
	if out, err := exec.Command("go", "build", "-o", broker, "./testdata/scenarios_host").CombinedOutput(); err != nil {
		t.Fatalf("build offline broker: %v %s", err, out)
	}
	if err := os.Chmod(broker, 0500); err != nil {
		t.Fatal(err)
	}
	brokerBody, err := os.ReadFile(broker)
	if err != nil {
		t.Fatal(err)
	}
	id := hostcmd.RunIdentity{Repository: "example/repo", Revision: strings.Repeat("a", 40), WorkflowRef: "workflow@main", Environment: "fixture", RunID: "same-run", Protected: true}
	scope := contract.GrantScope{Action: contract.ActionCreatePR, Repository: id.Repository, Destination: "main"}
	selector := authority.Selector{Scope: scope, ProtectedRevision: true, Params: map[string]string{}}
	now := time.Now().UTC()
	rule := authority.StandingRule{ID: "standing-rule", Issuer: "trusted-operator", IssuedAt: now.Add(-time.Hour), ExpiresAt: now.Add(time.Hour), Selector: selector}
	progress := continuation.Progress{IntakeRevision: "i", AssessmentRevision: "i", MaintainerGates: true}
	for i, subject := range []*workflow.Subject{&progress.Spec, &progress.Plan, &progress.Approach, &progress.Implementation} {
		*subject = workflow.Subject{ID: []string{"spec", "plan", "approach", "implementation"}[i], Revision: id.Revision, Producer: "builder"}
	}
	const summary = "fixture: verified tests passed\n"
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "test.txt", contract.Digest([]byte(summary)), id.Revision)
	input := continuation.Input{SchemaVersion: 1, Command: "resume", Job: "demo", Repository: id.Repository, Revision: id.Revision,
		Verification: []contract.EvidenceRef{ev}, Actions: []continuation.ActionRequest{{Kind: scope.Action, Destination: scope.Destination}}}
	for _, mutation := range []string{"none", "self-review", "standing-issuer"} {
		t.Run(mutation, func(t *testing.T) {
			root := filepath.Join(fixture, mutation, "checkout")
			home := filepath.Join(fixture, mutation, "home")
			if err := os.MkdirAll(root, 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("HOME", home)
			config := filepath.Join(home, "config")
			if runtime.GOOS == "darwin" {
				config = filepath.Join(home, "Library", "Application Support")
			}
			t.Setenv("XDG_CONFIG_HOME", config)
			nitm := filepath.Join(config, "nitm")
			if _, err := state.Open(filepath.Join(nitm, "protected-state"), state.Options{}); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(nitm, 0700); err != nil {
				t.Fatal(err)
			}
			if _, err := roadmap.Open(root).Bootstrap(roadmap.Authority{Write: true}); err != nil {
				t.Fatal(err)
			}
			write(t, filepath.Join(root, ev.Ref), summary)
			save := func(p string, value any) {
				t.Helper()
				data, err := json.Marshal(value)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(p, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			save(filepath.Join(nitm, "host.json"), map[string]any{"version": 1, "protection": "operator-provisioned-runner", "repository": id.Repository, "workflowRefs": []string{id.WorkflowRef}, "environments": []string{id.Environment}, "command": map[string]string{"path": broker, "sha256": strings.TrimPrefix(contract.Digest(brokerBody), "sha256:")}, "timeoutSeconds": 10})
			exact := scope
			exact.Revision = id.Revision
			save(filepath.Join(nitm, "policy.json"), map[string]any{"version": 1, "allowed": []contract.GrantScope{exact}})
			stateDir := filepath.Join(nitm, "protected-state")
			if err := authority.ValidatePolicy(root, stateDir); err != nil {
				t.Fatalf("operator policy: %v", err)
			}
			if client, err := hostcmd.Open(root, stateDir); err != nil {
				t.Fatalf("protected fixture: %v", err)
			} else {
				client.Close()
			}
			save(filepath.Join(home, "hello.json"), id)
			replies := func(name string, facts map[string]any) {
				facts["identity"] = id
				save(filepath.Join(home, name+".json"), facts)
			}
			var approvals []contract.Approval
			for i, g := range []contract.Gate{contract.GateSpecFit, contract.GatePlanFit, contract.GateApproach, contract.GateImplementation} {
				subject := []workflow.Subject{progress.Spec, progress.Plan, progress.Approach, progress.Implementation}[i]
				a := contract.Approval{Kind: contract.ApprovalIndependentVerdict, Gate: g, Verdict: contract.VerdictPass,
					Subject: subject.ID, SubjectRevision: subject.Revision, Producer: subject.Producer, Actor: "independent-reviewer",
					RecordedAt: now.Add(time.Duration(i*2-20) * time.Minute), Evidence: []contract.EvidenceRef{ev}}
				if g == contract.GatePlanFit {
					a.SpecRevision = progress.Spec.Revision
				}
				if g == contract.GateImplementation && mutation == "self-review" {
					a.Actor = a.Producer
				}
				approvals = append(approvals, a)
				if i < 2 {
					approvals = append(approvals, contract.Approval{Kind: contract.ApprovalArtifactConfirmation, Subject: a.Subject,
						SubjectRevision: a.SubjectRevision, Actor: "operator", RecordedAt: a.RecordedAt.Add(time.Minute), Evidence: a.Evidence, SpecRevision: a.SpecRevision})
				}
			}
			facts := continuation.Facts{Repository: id.Repository, Revision: id.Revision, Identity: &continuation.Identity{Job: input.Job, Route: contract.RouteSuppliedTask, Mode: "factory"},
				IntakeConfirmed: true, DocumentationReady: true, ProtectedReady: true, PublicationReady: true, Progress: &progress, Approvals: approvals, VerifiedTests: []string{ev.ID}}
			replies("facts", map[string]any{"facts": facts})
			current := func(name string, rule authority.StandingRule) {
				replies(name, map[string]any{"facts": authority.Facts{Allowed: []contract.GrantScope{}, Grants: []authority.BoundGrant{}, Now: now,
					HostProtections: true, ProtectedRevision: true,
					AllowedSelectors: []authority.Selector{selector}, StandingRules: []authority.StandingRule{rule}, SelectedRuleID: rule.ID}})
			}
			current("current", rule)
			if mutation == "standing-issuer" {
				changed := rule
				changed.Issuer = "substituted-operator"
				current("current-later", changed)
			}
			replies("apply", map[string]any{"state": "applied", "result": state.ActionResult{ExternalRef: "synthetic-pr"}})
			replies("observe", map[string]any{"state": "absent"})
			data, _ := json.Marshal(input)
			cmd := exec.Command(binary, "host", "ci", "resume")
			cmd.Dir, cmd.Stdin = root, strings.NewReader(string(data))
			out, err := cmd.Output()
			log, logErr := os.ReadFile(filepath.Join(home, "calls"))
			if logErr != nil {
				t.Fatalf("no broker calls: %v: %s (%v)", logErr, out, err)
			}
			var decision contract.Decision
			if json.Unmarshal(out, &decision) != nil {
				t.Fatalf("no decision: %v %s", err, out)
			}
			applies, authorityReads := strings.Count(string(log), "apply\n"), strings.Count(string(log), "current\n")
			switch mutation {
			case "none":
				if err != nil || applies != 1 || authorityReads < 2 {
					t.Fatalf("valid control: %v %s calls %q", err, out, log)
				}
			case "self-review":
				if decision.Outcome != contract.OutcomeWaiting || applies != 0 || authorityReads != 0 ||
					len(decision.NextActions) == 0 || decision.NextActions[0].Name != "review_gate_D" {
					t.Fatalf("self-review: %v %s calls %q", err, out, log)
				}
			case "standing-issuer":
				if decision.Outcome != contract.OutcomeRefused || applies != 0 || authorityReads != 2 {
					t.Fatalf("standing issuer: %v %s calls %q", err, out, log)
				}
			}
		})
	}
}
