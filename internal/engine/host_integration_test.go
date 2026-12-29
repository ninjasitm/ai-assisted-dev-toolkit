//go:build linux || darwin

package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/hostcmd"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// Opt in only after independent review of both the runner and fixture.
func TestProtectedHostOfflineIntegration(t *testing.T) {
	if os.Getenv("NITM_HOST_INTEGRATION") != "1" {
		t.Skip("requires independent review and explicit opt-in")
	}
	base := t.TempDir()
	home, project := filepath.Join(base, "home"), filepath.Join(base, "project")
	config := filepath.Join(home, "config")
	if runtime.GOOS == "darwin" {
		config = filepath.Join(home, "Library", "Application Support")
	}
	nitm := filepath.Join(config, "nitm")
	store := filepath.Join(nitm, "protected-state")
	for _, d := range []string{home, project, store} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", config)
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
	fixture := filepath.Join(base, "fixture")
	build := exec.Command("go", "build", "-o", fixture, "./testdata/hostfixture")
	build.Env = append(os.Environ(), "GOPROXY=off", "GOSUMDB=off", "GOTOOLCHAIN=local", "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("offline fixture build: %v: %s", err, out)
	}
	body, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(body)
	write := func(path string, value any) {
		t.Helper()
		b, e := json.Marshal(value)
		if e != nil {
			t.Fatal(e)
		}
		if e = os.WriteFile(path, b, 0600); e != nil {
			t.Fatal(e)
		}
	}
	write(filepath.Join(nitm, "host.json"), map[string]any{"version": 1, "protection": "operator-provisioned-runner", "repository": "example/repo", "workflowRefs": []string{"workflow@main"}, "environments": []string{"test"}, "command": map[string]string{"path": fixture, "sha256": fmt.Sprintf("%x", sum)}, "timeoutSeconds": 10})
	sc := contract.GrantScope{Action: contract.ActionKind("tracker_read"), Repository: "example/repo", Revision: strings.Repeat("a", 40), Destination: "jira"}
	policy := filepath.Join(nitm, "policy.json")
	write(policy, map[string]any{"version": 1, "allowed": []contract.GrantScope{sc}})
	if _, err := roadmap.Open(project).Bootstrap(roadmap.Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := state.Open(store, state.Options{}); err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(project); err != nil {
		t.Fatal(err)
	}
	run := func(args []string, input string) (contract.ExitCode, []byte) {
		t.Helper()
		var out bytes.Buffer
		code := Run(context.Background(), args, strings.NewReader(input), &out)
		if !json.Valid(out.Bytes()) {
			t.Fatalf("invalid JSON: %s", out.String())
		}
		return code, out.Bytes()
	}
	beforeProject, beforeState := tree(t, project), tree(t, store)
	code, out := run([]string{"host", "tracker", "preview"}, `{"schemaVersion":1}`)
	var preview TrackerOutcome
	if err := json.Unmarshal(out, &preview); err != nil || code != contract.ExitOK || !preview.Preview.Complete || len(preview.Preview.Unmatched) != 1 {
		t.Fatalf("preview %d %s: %v", code, out, err)
	}
	sameTree(t, beforeProject, tree(t, project))
	sameTree(t, beforeState, tree(t, store))
	input := `{"schemaVersion":1,"command":"validate","job":"job-1","repository":"example/repo","workflow":{}}`
	code, out = run([]string{"host", "ci", "validate"}, input)
	var decision contract.Decision
	if err := json.Unmarshal(out, &decision); err != nil || code != contract.ExitOK || decision.Job.ID != "job-1" || decision.Route != contract.RouteFixMaintenance {
		t.Fatalf("validate: %d %s %v", code, out, err)
	}
	sameTree(t, beforeProject, tree(t, project))
	sameTree(t, beforeState, tree(t, store))
	// Faults are provisioned outside the checkout; validation must leave the
	// complete synthetic home, checkout and persistent state unchanged.
	expectValidate := func(name string, want contract.ExitCode) {
		t.Helper()
		projectBefore, homeBefore := tree(t, project), tree(t, home)
		got, output := run([]string{"host", "ci", "validate"}, input)
		if got != want {
			t.Fatalf("%s: exit %d, want %d: %s", name, got, want, output)
		}
		sameTree(t, projectBefore, tree(t, project))
		sameTree(t, homeBefore, tree(t, home))
	}
	faultFile := filepath.Join(home, "ci-fault")
	for _, tc := range []struct {
		fault string
		want  contract.ExitCode
	}{
		{"malformed", contract.ExitFailure},
		{"unavailable", contract.ExitWaiting},
		{"identity", contract.ExitRefused},
		{"unprotected", contract.ExitRefused},
	} {
		if err := os.WriteFile(faultFile, []byte(tc.fault), 0600); err != nil {
			t.Fatal(err)
		}
		expectValidate(tc.fault, tc.want)
	}
	if err := os.Remove(faultFile); err != nil {
		t.Fatal(err)
	}
	policyBytes, err := os.ReadFile(policy)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(policy); err != nil {
		t.Fatal(err)
	}
	expectValidate("missing policy", contract.ExitRefused)
	if err := os.WriteFile(policy, []byte(`{"version":1,"allowed":null}`), 0600); err != nil {
		t.Fatal(err)
	}
	expectValidate("malformed policy", contract.ExitRefused)
	if err := os.WriteFile(policy, policyBytes, 0600); err != nil {
		t.Fatal(err)
	}
	code, out = run([]string{"host", "tracker", "sync"}, `{"schemaVersion":1}`)
	var sync TrackerOutcome
	if err := json.Unmarshal(out, &sync); err != nil || code != contract.ExitOK || !sync.Preview.Complete || len(sync.Preview.Unmatched) != 1 {
		t.Fatalf("sync %d %s: %v", code, out, err)
	}
	code, out = run([]string{"host", "ci", "resume"}, strings.Replace(input, `"validate"`, `"resume"`, 1))
	var resumed contract.Decision
	if err := json.Unmarshal(out, &resumed); err != nil || code != contract.ExitOK || resumed.Job.ID != "job-1" || resumed.Route != contract.RouteFixMaintenance {
		t.Fatalf("resume: %d %s %v", code, out, err)
	}
	st, err := state.OpenExisting(store, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = st.GetJob("job-1"); err != nil {
		t.Fatalf("resume did not persist job: %v", err)
	}
	// Exercise the executor directly: the minimal CLI fixture intentionally has
	// no publication approvals and therefore cannot reach publication_ready.
	selector := authority.Selector{Scope: contract.GrantScope{Action: contract.ActionDeploy, Repository: "example/repo", Environment: "test"}, ProtectedRevision: true, Params: map[string]string{}}
	write(policy, map[string]any{"version": 2, "allowed": []contract.GrantScope{sc}, "selectors": []authority.Selector{selector}})
	if err := os.WriteFile(filepath.Join(home, "allow-synthetic-effect"), []byte("yes"), 0600); err != nil {
		t.Fatal(err)
	}
	client, err := hostcmd.Open(project, store)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx := context.Background()
	ci := hostcmd.NewCI(client, project, store, false)
	intent := contract.ActionIntent{Kind: contract.ActionDeploy, Repository: "example/repo", Revision: strings.Repeat("a", 40), Job: "job-1", Environment: "test"}
	ex := execution.Executor{Store: st, Host: ci, Providers: map[contract.ActionKind]execution.Provider{intent.Kind: ci.Provider(intent.Kind)}}
	first, err := ex.Execute(ctx, intent, intent.ID())
	if err != nil || first.Outcome != contract.OutcomeWaiting || first.Code != execution.CodeUnconfirmed || first.Status != state.ActionInFlight {
		t.Fatalf("uncertain apply: %+v %v", first, err)
	}
	second, err := ex.Execute(ctx, intent, intent.ID())
	if err != nil || second.Outcome != contract.OutcomeOK || second.Status != state.ActionSucceeded || second.Result == nil || second.Result.ExternalRef != "synthetic-only" {
		t.Fatalf("observed replay: %+v %v", second, err)
	}
	third, err := ex.Execute(ctx, intent, intent.ID())
	if err != nil || third.Outcome != contract.OutcomeOK || third.Status != state.ActionSucceeded {
		t.Fatalf("journal replay: %+v %v", third, err)
	}
	for file, want := range map[string]string{"synthetic-effect": string(intent.ID()), "synthetic-observed": string(intent.ID()), "synthetic-attempts": string(intent.ID()) + "\n"} {
		got, err := os.ReadFile(filepath.Join(home, file))
		if err != nil || string(got) != want {
			t.Fatalf("%s: %q %v", file, got, err)
		}
	}
	// The raw adapter method must not bypass the authorized broker contract.
	if err := os.WriteFile(filepath.Join(home, "synthetic-parent"), []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	id, err := ci.RunIdentity(ctx)
	if err != nil {
		t.Fatal(err)
	}
	adapter := hostcmd.NewTracker(client, ci, id)
	if _, err := adapter.Facts(ctx); err != nil {
		t.Fatal(err)
	}
	parent, err := adapter.Parent(ctx, "jira", "P", "", "child-1")
	if err != nil || parent != "old" {
		t.Fatalf("initial parent %q: %v", parent, err)
	}
	if err := adapter.CompareAndSetParent(ctx, "jira", "P", "", "child-1", "old", "new"); err == nil {
		t.Fatal("raw parent CAS bypassed authorization")
	}
	parent, err = adapter.Parent(ctx, "jira", "P", "", "child-1")
	if err != nil || parent != "old" {
		t.Fatalf("raw CAS changed parent %q: %v", parent, err)
	}
	// Enable an explicit mapping from protected facts; the CLI still receives
	// only schemaVersion, never the mapping or authority from project input.
	for name, value := range map[string]string{"synthetic-parent": "old", "parent-change": "yes", "deny-parent": "yes"} {
		if err := os.WriteFile(filepath.Join(home, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	parentScope := contract.GrantScope{Action: contract.ActionTrackerWrite, Repository: "example/repo", Revision: strings.Repeat("a", 40), Artifact: "child-1", Destination: "jira"}
	parentIntent := contract.ActionIntent{Kind: contract.ActionTrackerWrite, Repository: "example/repo", Revision: strings.Repeat("a", 40), Artifact: "child-1", Destination: "jira", Params: map[string]string{"operation": "set_parent", "project": "P", "workspace": "", "expected_parent": "old", "parent": "new"}}
	write(policy, map[string]any{"version": 2, "allowed": []contract.GrantScope{sc, parentScope}, "selectors": []authority.Selector{selector}})
	brokerPolicy := filepath.Join(home, "parent-policy.json")
	write(brokerPolicy, map[string]bool{"allowed": true, "revoked": true})
	assertParent := func(want string) {
		t.Helper()
		value := "new"
		raw, err := os.ReadFile(filepath.Join(home, "parent-effect.json"))
		if os.IsNotExist(err) {
			raw, err = os.ReadFile(filepath.Join(home, "synthetic-parent"))
			value = string(raw)
		} else if err == nil {
			var effect struct {
				ID     contract.ActionID     `json:"id"`
				Intent contract.ActionIntent `json:"intent"`
			}
			if json.Unmarshal(raw, &effect) != nil || effect.ID != parentIntent.ID() || effect.Intent.ID() != parentIntent.ID() {
				t.Fatalf("invalid synthetic parent ledger %s", raw)
			}
		}
		if err != nil || value != want {
			t.Fatalf("parent: %q %v", value, err)
		}
	}
	assertNoParentCalls := func() {
		t.Helper()
		for _, name := range []string{"parent-attempts", "parent-effect.json"} {
			if _, err := os.Stat(filepath.Join(home, name)); !os.IsNotExist(err) {
				t.Fatalf("%s unexpectedly exists: %v", name, err)
			}
		}
	}
	beforeProject, beforeState = tree(t, project), tree(t, store)
	code, out = run([]string{"host", "tracker", "preview"}, `{"schemaVersion":1}`)
	var parentPreview TrackerOutcome
	if err := json.Unmarshal(out, &parentPreview); err != nil || code != contract.ExitOK || !parentPreview.Preview.Complete || len(parentPreview.Preview.Records) != 3 {
		t.Fatalf("parent preview %d %s: %v", code, out, err)
	}
	assertParent("old")
	assertNoParentCalls()
	// A well-formed broker call is still refused when live synthetic policy is revoked.
	var casReply struct {
		Identity hostcmd.RunIdentity `json:"identity"`
		ID       contract.ActionID   `json:"id"`
		Applied  bool                `json:"applied"`
	}
	casRequest := struct {
		Identity     hostcmd.RunIdentity     `json:"identity"`
		ID           contract.ActionID       `json:"id"`
		Intent       contract.ActionIntent   `json:"intent"`
		Restrictions *authority.Restrictions `json:"restrictions"`
	}{id, parentIntent.ID(), parentIntent, nil}
	if err := client.Call(ctx, "parent.cas", casRequest, &casReply); err == nil {
		t.Fatal("revoked broker CAS accepted")
	}
	assertNoParentCalls()
	sameTree(t, beforeProject, tree(t, project))
	sameTree(t, beforeState, tree(t, store))
	code, out = run([]string{"host", "tracker", "sync"}, `{"schemaVersion":1}`)
	if code != contract.ExitRefused || !strings.Contains(string(out), "authority: operation refused") {
		t.Fatalf("project restriction did not deny parent write: %d %s", code, out)
	}
	assertParent("old")
	assertNoParentCalls()
	if err := os.Remove(filepath.Join(home, "deny-parent")); err != nil {
		t.Fatal(err)
	}
	write(brokerPolicy, map[string]bool{"allowed": true, "revoked": false})
	casRequest.Restrictions = &authority.Restrictions{Allowed: []contract.GrantScope{sc}}
	if err := client.Call(ctx, "parent.cas", casRequest, &casReply); err == nil {
		t.Fatal("broker ignored project restrictions")
	}
	casRequest.Restrictions = nil
	assertNoParentCalls()
	code, out = run([]string{"host", "tracker", "sync"}, `{"schemaVersion":1}`)
	var parentSync TrackerOutcome
	if err := json.Unmarshal(out, &parentSync); err != nil || code != contract.ExitOK || !parentSync.Preview.Complete || len(parentSync.Problems) != 0 {
		t.Fatalf("parent sync %d %s: %v", code, out, err)
	}
	assertParent("new")
	attempts, err := os.ReadFile(filepath.Join(home, "parent-attempts"))
	if err != nil || string(attempts) != "cas\n" {
		t.Fatalf("parent attempts %q: %v", attempts, err)
	}
	getsBefore, err := os.ReadFile(filepath.Join(home, "parent-gets"))
	if err != nil {
		t.Fatal(err)
	}
	entry, err := st.GetAction(parentIntent.ID())
	if err != nil || entry.Status != state.ActionSucceeded {
		t.Fatalf("parent journal: %+v %v", entry, err)
	}
	code, out = run([]string{"host", "tracker", "sync"}, `{"schemaVersion":1}`)
	if code != contract.ExitOK {
		t.Fatalf("parent replay %d %s", code, out)
	}
	assertParent("new")
	attempts, err = os.ReadFile(filepath.Join(home, "parent-attempts"))
	if err != nil || string(attempts) != "cas\n" {
		t.Fatalf("parent replay attempted CAS: %q %v", attempts, err)
	}
	getsAfter, err := os.ReadFile(filepath.Join(home, "parent-gets"))
	if err != nil || string(getsAfter) != string(getsBefore)+"new\n" {
		t.Fatalf("parent replay not observed: %q -> %q %v", getsBefore, getsAfter, err)
	}
	// Broker-level deduplication is distinct from the sync journal replay.
	if err := client.Call(ctx, "parent.cas", casRequest, &casReply); err != nil || !casReply.Applied || casReply.ID != parentIntent.ID() {
		t.Fatalf("broker dedup: %+v %v", casReply, err)
	}
	assertParent("new")
	attempts, err = os.ReadFile(filepath.Join(home, "parent-attempts"))
	if err != nil || string(attempts) != "cas\ncas\n" {
		t.Fatalf("broker dedup calls: %q %v", attempts, err)
	}
	write(policy, map[string]any{"version": 1, "allowed": []contract.GrantScope{}})
	code, out = run([]string{"host", "tracker", "preview"}, `{"schemaVersion":1}`)
	if code != contract.ExitRefused {
		t.Fatalf("policy denial %d %s", code, out)
	}
	write(policy, map[string]any{"version": 1, "allowed": []contract.GrantScope{sc}})
	if err := os.WriteFile(filepath.Join(home, "drift"), []byte("1"), 0600); err != nil {
		t.Fatal(err)
	}
	code, out = run([]string{"host", "tracker", "preview"}, `{"schemaVersion":1}`)
	if code != contract.ExitRefused {
		t.Fatalf("identity drift accepted %d %s", code, out)
	}
}
