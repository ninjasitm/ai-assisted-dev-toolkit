package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func TestDeployStartProcess(t *testing.T) {
	if home := os.Getenv("NITM_TEST_DEPLOY_HOME"); home != "" {
		accountHome = func() (string, error) { return home, nil }
		t.Setenv("HOME", os.Getenv("NITM_TEST_PARENT_HOME"))
		t.Setenv("XDG_CONFIG_HOME", os.Getenv("NITM_TEST_PARENT_CONFIG"))
		t.Setenv("OPENCODE_SESSION_ID", os.Getenv("NITM_TEST_DEPLOY_CHAT"))
		os.Exit(int(Run(context.Background(), []string{"factory", "deploy-log", "--root", os.Getenv("NITM_TEST_DEPLOY_ROOT")}, os.Stdin, os.Stdout)))
	}
}

func TestDeployConcurrentStartAndRecovery(t *testing.T) {
	r := mergeFixture(t, github, stagingGuide)
	req := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "choice": "deploy",
		"environment": "staging", "commit": r.head, "job": fjob, "live": "none"}
	if got, code := r.command(req, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("permission: %d %v", code, got)
	}
	req["op"] = "started"
	delete(req, "choice")
	delete(req, "kind")
	payload, _ := json.Marshal(req)
	type child struct {
		chat string
		cmd  *exec.Cmd
		out  bytes.Buffer
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	children := []*child{{chat: "ses_first"}, {chat: "ses_second"}}
	for _, c := range children {
		c.cmd = exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDeployStartProcess$")
		c.cmd.Env = append(c.cmd.Environ(), "NITM_TEST_DEPLOY_HOME="+r.home, "NITM_TEST_DEPLOY_ROOT="+r.main,
			"NITM_TEST_PARENT_HOME="+os.Getenv("HOME"), "NITM_TEST_PARENT_CONFIG="+os.Getenv("XDG_CONFIG_HOME"), "NITM_TEST_DEPLOY_CHAT="+c.chat)
		c.cmd.Stdin, c.cmd.Stdout = bytes.NewReader(payload), &c.out
		if err := c.cmd.Start(); err != nil {
			t.Fatal(err)
		}
	}
	var winner string
	var entry deployEntry
	var loser map[string]any
	busy := "" // gave up waiting for the other call on a slow machine: refused, and told to run again
	for _, c := range children {
		err := c.cmd.Wait()
		var got map[string]any
		if json.Unmarshal(c.out.Bytes(), &got) != nil {
			t.Fatalf("%s: %v %q", c.chat, err, c.out.Bytes())
		}
		if err == nil && got["outcome"] == "ok" && got["id"] != nil && got["alreadyStarted"] != true {
			if winner != "" {
				t.Fatal("two callers got a new start")
			}
			raw, _ := json.Marshal(got["deploy"])
			if json.Unmarshal(raw, &entry) != nil || entry.ID == "" {
				t.Fatal("missing deployment entry")
			}
			winner = c.chat
		} else if got["code"] == "deploy_open" && got["id"] == nil {
			loser = got
		} else if got["code"] == "publish_running" && got["id"] == nil && busy == "" {
			busy = c.chat
		} else {
			t.Fatalf("%s: %v %v", c.chat, err, got)
		}
	}
	if winner != "" && busy != "" {
		t.Setenv("OPENCODE_SESSION_ID", busy)
		if got, code := r.command(req, "deploy-log"); code == contract.ExitRefused && got["code"] == "deploy_open" {
			loser = got
		}
	}
	if winner == "" || loser == nil {
		t.Fatalf("expected one new start and one refusal; winner=%s loser=%v", winner, loser)
	}
	gloss, _ := loser["error"].(string)
	if !strings.Contains(gloss, winner) || !strings.Contains(gloss, r.head) ||
		!strings.Contains(gloss, entry.Started.Format(time.RFC3339)) || !strings.Contains(gloss, "wait for its result") ||
		!strings.Contains(gloss, entry.ID) {
		t.Errorf("refusal did not identify the open deploy: %s", gloss)
	}
	t.Setenv("OPENCODE_SESSION_ID", winner)
	if got, code := r.command(req, "deploy-log"); code != contract.ExitOK || got["id"] != entry.ID || got["alreadyStarted"] != true {
		t.Errorf("same-chat replay should return the original entry: %d %v", code, got)
	}
	otherCommit := git(t, r.main, "rev-parse", "HEAD")
	req["commit"] = otherCommit
	if got, code := r.command(req, "deploy-log"); code != contract.ExitRefused || got["code"] != "deploy_open" {
		t.Errorf("same chat cannot start a different commit: %d %v", code, got)
	}
	req["commit"] = r.head
	t.Setenv("OPENCODE_SESSION_ID", "")
	t.Setenv("CLAUDE_CODE_SESSION_ID", "")
	t.Setenv("CODEX_THREAD_ID", "")
	if got, code := r.command(req, "deploy-log"); code != contract.ExitRefused || got["code"] != "deploy_open" {
		t.Errorf("anonymous replay must refuse: %d %v", code, got)
	}
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	c, err := f.readConsent()
	if err != nil || len(c.Deploys) != 1 {
		t.Fatalf("want one reservation: %d, %v", len(c.Deploys), err)
	}
	c.Deploys[0].Started = time.Now().Add(-24 * time.Hour)
	if err := f.writeConsent(c); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPENCODE_SESSION_ID", "ses_recovery")
	if got, code := r.command(req, "deploy-log"); code != contract.ExitRefused || got["code"] != "deploy_open" {
		t.Errorf("age must not release a deployment: %d %v", code, got)
	}
	if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "verified", "id": entry.ID}, "deploy-log"); code == contract.ExitOK {
		t.Errorf("cannot resolve without evidence: %v", got)
	}
	if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "verified", "id": entry.ID, "evidence": "Pipeline and live revision agree."}, "deploy-log"); code != contract.ExitOK {
		t.Errorf("another chat can record the known result: %d %v", code, got)
	}
}

func TestDeployingMergeUsesOwnersReservation(t *testing.T) {
	r := mergeFixture(t, github, stagingGuide)
	t.Setenv("OPENCODE_SESSION_ID", "ses_child")
	req := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "choice": "deploy",
		"environment": "staging", "commit": r.head, "job": fjob, "live": "none"}
	if got, code := r.command(req, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("permission: %d %v", code, got)
	}
	req["op"] = "started"
	if got, code := r.command(req, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("start: %d %v", code, got)
	}
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	gateFor := func(session string) gateReply {
		gate, _ := f.gateJob(gateRequest{Action: "deploy", Target: "vercel deploy", Revision: r.head, SessionID: session}, r.job())
		return gate
	}
	if gate := gateFor("ses_child"); gate.Decision != gateAllow {
		t.Fatalf("owner gate: %+v", gate)
	}
	// A shared job binding does not establish that ses_parent owns ses_child.
	if gate := gateFor("ses_parent"); gate.Decision == gateAllow ||
		!strings.Contains(gate.Next, "Run it in the chat that recorded `started`.") {
		t.Fatalf("foreign gate used the reservation: %+v", gate)
	}
	for _, session := range []string{"ses_parent", ""} {
		t.Setenv("OPENCODE_SESSION_ID", session)
		if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitRefused || got["code"] != "deploy_open" ||
			!strings.Contains(got["error"].(string), "Run it in the chat that recorded `started`.") || strings.Contains(r.calls(), `"PUT"`) {
			t.Fatalf("foreign merge used the reservation: %d %v", code, got)
		}
	}
	t.Setenv("OPENCODE_SESSION_ID", "ses_child")
	if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitOK || got["merged"] == nil {
		t.Fatalf("owner merge: %d %v", code, got)
	}
	if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitOK || strings.Count(r.calls(), `"PUT"`) != 1 {
		t.Fatalf("merge replay must not deploy again: %d %v", code, got)
	}
}

func TestDeployAnonymousTerminalCanStartMergeAndFinish(t *testing.T) {
	for _, name := range sessionVariables {
		t.Setenv(name, "")
	}
	r := mergeFixture(t, github, stagingGuide)
	req := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "choice": "deploy",
		"environment": "staging", "commit": r.head, "job": fjob, "live": "none"}
	if got, code := r.command(req, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("permission: %d %v", code, got)
	}
	req["op"] = "started"
	started, code := r.command(req, "deploy-log")
	if code != contract.ExitOK || started["id"] == nil {
		t.Fatalf("anonymous start: %d %v", code, started)
	}
	if got, code := r.command(req, "deploy-log"); code != contract.ExitRefused || got["code"] != "deploy_open" {
		t.Fatalf("anonymous start cannot claim a replay: %d %v", code, got)
	}
	t.Setenv("OPENCODE_SESSION_ID", "ses_named")
	if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitRefused || got["code"] != "deploy_open" {
		t.Errorf("named chat used a terminal reservation: %d %v", code, got)
	}
	t.Setenv("OPENCODE_SESSION_ID", "")
	if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitOK || got["merged"] == nil {
		t.Fatalf("anonymous merge: %d %v", code, got)
	}
	if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "verified", "id": started["id"],
		"evidence": "Pipeline and live revision agree."}, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("anonymous result: %d %v", code, got)
	}
}

func TestDeployUncertainOutcomeCannotAuthorizeAnotherAttempt(t *testing.T) {
	for _, mode := range []string{"known in run", "known after unknown", "user closes", "user clears retry"} {
		t.Run(mode, func(t *testing.T) {
			r := mergeFixture(t, github, stagingGuide)
			t.Setenv("OPENCODE_SESSION_ID", "ses_starter")
			if mode == "known in run" {
				if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy staging",
					"allow": []string{"staging"}, "until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
					t.Fatalf("start run: %d %v", code, got)
				}
			}
			start := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "choice": "deploy",
				"environment": "staging", "commit": r.head, "job": fjob, "live": "none"}
			if got, code := r.command(start, "deploy-log"); code != contract.ExitOK {
				t.Fatalf("permission: %d %v", code, got)
			}
			start["op"] = "started"
			opened, code := r.command(start, "deploy-log")
			id, _ := opened["id"].(string)
			if code != contract.ExitOK || id == "" {
				t.Fatalf("start: %d %v", code, opened)
			}
			start["after"], start["retry"] = id, "Proceed after the prior deploy is settled."
			result := map[string]any{"schemaVersion": 1, "op": "failed", "id": id,
				"evidence": "Pipeline still running.", "health": "unknown", "cause": "unknown"}
			t.Setenv("OPENCODE_SESSION_ID", "ses_recovery")
			if got, code := r.command(result, "deploy-log"); code != contract.ExitRefused || got["code"] != "outcome_not_established" {
				t.Errorf("foreign unknown result: %d %v", code, got)
			}
			if got, code := r.command(start, "deploy-log"); code != contract.ExitRefused || got["code"] != "deploy_open" {
				t.Errorf("foreign retry while still running: %d %v", code, got)
			}
			if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code == contract.ExitOK || strings.Contains(r.calls(), `"PUT"`) {
				t.Errorf("foreign merge while still running: %d %v", code, got)
			}
			if mode == "known after unknown" || mode == "user clears retry" {
				t.Setenv("OPENCODE_SESSION_ID", "ses_starter")
				if got, code := r.command(result, "deploy-log"); code != contract.ExitOK {
					t.Fatalf("starter may report unknown: %d %v", code, got)
				}
				t.Setenv("OPENCODE_SESSION_ID", "ses_recovery")
				if got, code := r.command(start, "deploy-log"); code != contract.ExitRefused || got["code"] != "outcome_not_established" {
					t.Errorf("closed unknown result must not authorize retry: %d %v", code, got)
				}
			}
			if strings.HasPrefix(mode, "known") {
				result["evidence"], result["health"], result["cause"] = "Pipeline exited; prior revision is healthy.", "ok", "timeout"
				if got, code := r.command(result, "deploy-log"); code != contract.ExitOK {
					t.Fatalf("record established health: %d %v", code, got)
				}
			} else {
				ask := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "outcome", "id": id, "job": fjob}
				ask["choice"] = "deploy"
				if _, code := r.command(ask, "deploy-log"); code == contract.ExitOK {
					t.Error("inline yes must not settle an unknown outcome")
				}
				delete(ask, "choice")
				got, code := r.command(ask, "deploy-log")
				raw, _ := json.Marshal(got["decision"])
				var question decision
				if code != contract.ExitOK || json.Unmarshal(raw, &question) != nil || question.DecisionID == "" || !strings.Contains(question.Prompt, id) {
					t.Fatalf("ask must name this deploy: %d %v", code, got)
				}
				if try, code := r.command(start, "deploy-log"); code == contract.ExitOK {
					t.Errorf("pending question permits retry: %v", try)
				}
				r.answerFromBrowser("close-unknown", &question, "deploy", "I accept closing this exact deployment.")
				if same, code := r.command(ask, "deploy-log"); code != contract.ExitOK || same["choice"] != "deploy" {
					t.Fatalf("the established user answer should not be asked again: %d %v", code, same)
				}
				if mode == "user closes" {
					if got, code := r.command(result, "deploy-log"); code != contract.ExitOK {
						t.Fatalf("confirmed close: %d %v", code, got)
					}
				}
			}
			next, code := r.command(start, "deploy-log")
			if code != contract.ExitOK || next["id"] == id || next["id"] == nil {
				t.Fatalf("known result or user decision should permit repair: %d %v", code, next)
			}
			if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitOK || got["merged"] == nil {
				t.Fatalf("repair may merge after reserving its own deployment: %d %v", code, got)
			}
			t.Setenv("OPENCODE_SESSION_ID", "ses_third")
			result["id"], result["health"] = next["id"], "unknown"
			if got, code := r.command(result, "deploy-log"); code != contract.ExitRefused || got["code"] != "outcome_not_established" {
				t.Errorf("earlier outcome approval cannot close another deployment: %d %v", code, got)
			}
		})
	}
}

func TestDeployOutcomeCanBeAnsweredWithoutAppOrJob(t *testing.T) {
	r := newPublish(t, github)
	git(t, r.main, "remote", "set-url", "origin", r.bare)
	commit := r.deployGuide(stagingGuide)
	t.Setenv("OPENCODE_SESSION_ID", "ses_starter")
	start := map[string]any{"schemaVersion": 1, "op": "ask", "environment": "staging",
		"commit": commit, "kind": "permission", "choice": "deploy", "live": "none"}
	if got, code := r.command(start, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("permission: %d %v", code, got)
	}
	start["op"] = "started"
	opened, code := r.command(start, "deploy-log")
	id, _ := opened["id"].(string)
	if code != contract.ExitOK || id == "" {
		t.Fatalf("start: %d %v", code, opened)
	}
	t.Setenv("OPENCODE_SESSION_ID", "ses_recovery")
	ask := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "outcome", "id": id}
	out, code := r.command(ask, "deploy-log")
	text, _ := json.Marshal(out["question"])
	if code != contract.ExitOK || !strings.Contains(string(text), id) || out["decision"] != nil {
		t.Fatalf("chat question without job: %d %v", code, out)
	}
	ask["words"] = "Close that deployment as unknown."
	if got, code := r.command(ask, "deploy-log"); code != contract.ExitOK || got["choice"] == "deploy" {
		t.Fatalf("words alone cannot settle the result: %d %v", code, got)
	}
	failed := map[string]any{"schemaVersion": 1, "op": "failed", "id": id, "health": "unknown", "cause": "unknown",
		"evidence": "Neither the pipeline nor the running version could establish the outcome."}
	if got, code := r.command(failed, "deploy-log"); code != contract.ExitRefused || got["code"] != "outcome_not_established" {
		t.Fatalf("foreign unknown still blocked without a choice: %d %v", code, got)
	}
	ask["choice"] = "deploy"
	if got, code := r.command(ask, "deploy-log"); code != contract.ExitOK || got["choice"] != "deploy" {
		t.Fatalf("chat answer without job: %d %v", code, got)
	}
	if got, code := r.command(failed, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("record user-approved unknown: %d %v", code, got)
	}
}
