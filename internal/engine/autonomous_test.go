package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func (r *pubrig) command(input any, args ...string) (map[string]any, contract.ExitCode) {
	r.t.Helper()
	data, _ := json.Marshal(input)
	var out bytes.Buffer
	code := Run(context.Background(), append(append([]string{"factory"}, args...), "--root", r.main), bytes.NewReader(data), &out)
	var reply map[string]any
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil {
		r.t.Fatalf("%v: %d %s", args, code, out.String())
	}
	return reply, code
}

func TestAutonomousOracleAdviceAndApproval(t *testing.T) {
	r := newPublishJob(t, github)
	d := r.publish("approval")
	input := map[string]any{"schemaVersion": 1, "op": "answer", "job": fjob, "incarnation": d.Incarnation,
		"decisionID": d.DecisionID, "viewedDigest": d.ContentDigest, "replyID": "wait",
		"answer": map[string]any{"feedback": "Look at the tests again."}}
	if got, code := r.command(input, "oracle"); code != contract.ExitRefused {
		t.Fatalf("no run: %d %v", code, got)
	}
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "finish the job",
		"until": time.Now().Add(time.Hour), "allow": []string{"production"}}, "autonomous", "on"); code != contract.ExitOK || got["questions"] == nil {
		t.Fatalf("start must ask about the missing guide: %d %v", code, got)
	}
	if got, code := r.command(input, "oracle"); code != contract.ExitOK {
		t.Fatalf("advice: %d %v", code, got)
	}
	v, err := ReadFactory(r.main, r.storeDir)
	raw, _ := json.Marshal(v)
	if err != nil || !bytes.Contains(raw, []byte(`"advice":"Look at the tests again."`)) {
		t.Fatalf("view: %v %s", err, raw)
	}
	input["replyID"] = "decide"
	input["answer"] = map[string]any{"selected": []string{"approve"}, "feedback": "The tests pass."}
	got, code := r.command(input, "oracle")
	raw, _ = json.Marshal(got)
	if code != contract.ExitOK || !bytes.Contains(raw, []byte(`"source":"oracle"`)) || !bytes.Contains(raw, []byte(`"channel":"autonomous"`)) {
		t.Fatalf("answer: %d %s", code, raw)
	}
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	f.req.Job = fjob
	_, w, err := f.approvedWork(context.Background())
	if err != nil || !bytes.Contains([]byte(w.text), []byte("Decided by Oracle")) {
		t.Fatalf("request text: %v %q", err, w.text)
	}
	if err = f.consent(w, ""); err != nil {
		t.Fatalf("active Oracle approval should publish: %v", err)
	}
	if got, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK || got["decided"] == nil {
		t.Fatalf("end: %d %v", code, got)
	}
	if got, code := r.command(input, "oracle"); code != contract.ExitRefused {
		t.Fatalf("ended run: %d %v", code, got)
	}
	if got, code := r.command(nil, "publish", fjob); code != contract.ExitDecisionRequired || got["sha"] != r.head {
		t.Fatalf("approval outside run: %d %v", code, got)
	}
	if got, code := r.command(nil, "publish", fjob, "--yes", r.head); code != contract.ExitOK || got["url"] == nil {
		t.Fatalf("typed yes: %d %v", code, got)
	}
}

func TestAutonomousStatusRetainsStartupQuestion(t *testing.T) {
	r := newPublish(t, github)
	sha := r.deployGuide("## Production\n- **In autonomous runs:** ask\n")
	start, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy to production",
		"until": time.Now().Add(time.Hour), "allow": []string{"production"}}, "autonomous", "on")
	if code != contract.ExitOK || start["questions"] == nil {
		t.Fatalf("on: %d %v", code, start)
	}
	status, code := r.command(nil, "autonomous", "status")
	raw, _ := json.Marshal(status)
	if code != contract.ExitOK || !bytes.Contains(raw, []byte(`"id":"guide:production"`)) {
		t.Fatalf("startup question vanished: %d %s", code, raw)
	}
	if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "kind": "guide",
		"environment": "production", "commit": sha, "choice": "without", "words": "Deploy this commit without it this time."}, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("answer startup question: %d %v", code, got)
	}
	status, code = r.command(nil, "autonomous", "status")
	raw, _ = json.Marshal(status)
	if code != contract.ExitOK || bytes.Contains(raw, []byte(`"id":"guide:production"`)) {
		t.Fatalf("answered startup question was not cleared: %d %s", code, raw)
	}
}

func TestAutonomousStatusAsksAboutImpliedMerge(t *testing.T) {
	r := newPublish(t, github)
	r.deployGuide(stagingGuide)
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy staging",
		"until": time.Now().Add(time.Hour), "allow": []string{"staging"}}, "autonomous", "on"); code != contract.ExitOK {
		t.Fatalf("on: %d %v", code, got)
	}
	got, code := r.command(nil, "autonomous", "status")
	raw, _ := json.Marshal(got)
	if code != contract.ExitOK || !bytes.Contains(raw, []byte(`"id":"guide:merge"`)) {
		t.Fatalf("implied merge had no guide question: %d %s", code, raw)
	}
}

func TestAutonomousPermissionSources(t *testing.T) {
	for _, tc := range []struct {
		mode          string
		wantQuestions bool
	}{
		{"ask", false}, {"never", true}, {"Never", true}, {"never, I merge myself", true},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			guide := parseDeployGuide("## Merging\n- **Pull requests in autonomous runs:** " + tc.mode +
				"\n- **Merging into the default branch deploys to:** none\n" + strings.ReplaceAll(stagingGuide, "** ask", "** yes"))
			allow, questions := runPermissions(guide, nil)
			if slices.Contains(allow, "merge") || !slices.Contains(allow, "staging") ||
				tc.wantQuestions != slices.ContainsFunc(questions, func(q deployQuestion) bool { return q.Environment == "merge" }) {
				t.Fatalf("allow %v, questions %v", allow, questions)
			}
			if tc.wantQuestions {
				allow, _ = runPermissions(guide, []string{"staging", "merge"})
				if slices.Contains(allow, "merge") {
					t.Fatalf("named or implied permission bypassed %q", tc.mode)
				}
			}
		})
	}
}

func TestAutonomousRejectsUnsafeAllowNames(t *testing.T) {
	r := newPublish(t, github)
	for _, test := range []struct {
		name, code string
	}{
		{"ghp_012345678901234567890123456789", "secret_text"},
		{"Staging", "invalid_request"},
		{"\nstaging", "invalid_request"},
		{strings.Repeat("x", 101), "invalid_request"},
	} {
		got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy",
			"until": time.Now().Add(time.Hour), "allow": []string{test.name}}, "autonomous", "on")
		raw, _ := json.Marshal(got)
		if code == contract.ExitOK || got["code"] != test.code || strings.Contains(string(raw), test.name) {
			t.Errorf("unsafe allow entry not safely refused: exit %d, code %v", code, got["code"])
		}
	}
	if got, code := r.command(nil, "autonomous", "status"); code != contract.ExitOK || got["active"] != false {
		t.Fatalf("an unsafe allowance was recorded")
	}
}

func TestAutonomousUnreadableBranchDoesNotGrant(t *testing.T) {
	r := newPublish(t, github)
	r.settings("| DEFAULT_BRANCH | missing |", "| MERGE_MODE | push-mr |")
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy staging", "allow": []string{"staging"},
		"until": time.Now().Add(time.Hour)}, "autonomous", "on"); code == contract.ExitOK || got["active"] == true {
		t.Fatalf("unreadable guide: %d %v", code, got)
	}
}

func TestAutonomousNarrowingWithdrawsOnlyRemovedPermission(t *testing.T) {
	t.Setenv("OPENCODE_SESSION_ID", "ses_narrow")
	r := newPublish(t, github)
	sha := r.deployGuide(stagingGuide + strings.Replace(stagingGuide, "## Staging", "## Production", 1))
	on := func(allow ...string) {
		t.Helper()
		if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Continue the run",
			"until": time.Now().Add(time.Hour), "allow": allow}, "autonomous", "on"); code != contract.ExitOK {
			t.Fatalf("on: %d %v", code, got)
		}
	}
	choose := func(env, choice string) {
		t.Helper()
		if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "environment": env,
			"commit": sha, "choice": choice}, "deploy-log"); code != contract.ExitOK {
			t.Fatalf("%s: %d %v", choice, code, got)
		}
	}
	expect := func(staging, production bool) {
		t.Helper()
		got, code := r.command(nil, "autonomous", "status")
		allow, _ := got["allow"].([]any)
		if code != contract.ExitOK || slices.Contains(allow, any("staging")) != staging || slices.Contains(allow, any("production")) != production {
			t.Fatalf("want staging=%v and production=%v: %d %v", staging, production, code, allow)
		}
	}
	on("staging")
	choose("staging", "deploy")
	choose("production", "deploy")
	expect(true, true)
	on()
	expect(false, true)
	choose("staging", "deploy")
	on()
	expect(true, true)
	choose("production", "hold")
	on()
	expect(true, false)
}

func TestAutonomousOracleCannotAnswerHumanOnlyQuestions(t *testing.T) {
	r := newPublish(t, github)
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Finish work",
		"until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
		t.Fatalf("on: %d %v", code, got)
	}
	for _, d := range []*decision{r.publish("acceptance"), r.question("merge:client-choice", nil), r.question("deploy:client-choice", nil)} {
		input := map[string]any{"schemaVersion": 1, "op": "answer", "job": fjob, "incarnation": d.Incarnation,
			"decisionID": d.DecisionID, "viewedDigest": d.ContentDigest, "replyID": "oracle-" + d.DecisionID,
			"answer": map[string]any{"selected": []string{d.Choices[0].ID}, "feedback": "Go ahead."}}
		if got, code := r.command(input, "oracle"); code != contract.ExitRefused {
			t.Errorf("%s: %d %v", d.SubjectID, code, got)
		}
	}
}

func TestAutonomousOracleRetryOncePerJobPerRun(t *testing.T) {
	r := newPublishJob(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	stop := func(failed string) *decision {
		r.set(map[string]any{"stage": "needs-human", "failed_stage": failed})
		return r.publishReq(map[string]any{"kind": "stuck", "prompt": "Timed out in " + failed}).Decision
	}
	answer := func(d *decision, id string, want contract.ExitCode, reason string) {
		t.Helper()
		got, code := r.command(map[string]any{"schemaVersion": 1, "op": "answer", "job": fjob, "incarnation": d.Incarnation,
			"decisionID": d.DecisionID, "viewedDigest": d.ContentDigest, "replyID": id,
			"answer": map[string]any{"selected": []string{d.Choices[0].ID}, "feedback": "Retry after inspecting the timeout."}}, "oracle")
		raw, _ := json.Marshal(got)
		if code != want || !bytes.Contains(raw, []byte(`"`+reason+`"`)) {
			t.Fatalf("%s: %d %s", id, code, raw)
		}
	}
	on := func() {
		t.Helper()
		if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "finish work", "until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
			t.Fatalf("on: %d %v", code, got)
		}
	}
	first := stop("approve")
	answer(first, "before", contract.ExitRefused, "no_autonomous_run")
	on()
	answer(first, "first", contract.ExitOK, "recorded")
	r.set(map[string]any{"stage": "review", "failed_stage": nil})
	r.reported(3, map[string]string{"code": "CHANGES", "security": "PASS"})
	r.set(map[string]any{"round": 3, "reviews": map[string]any{"code": "CHANGES", "security": "PASS"}})
	second := stop("review")
	if second.Choices[0].ID != answerOneMore {
		t.Fatalf("expected another review round, got %v", second.Choices)
	}
	on()
	answer(second, "second", contract.ExitRefused, "oracle_retry_used")
	if next := r.job().NextAction.Name; next != "resolve_blocker" {
		t.Fatalf("refused retry must still wait for the user: %s", next)
	}
	got, code := r.command(nil, "autonomous", "off")
	decided, _ := json.Marshal(got["decided"])
	if code != contract.ExitOK || !bytes.Contains(decided, []byte(first.DecisionID)) {
		t.Fatalf("final report lost the first part of the run: %d %v", code, got)
	}
	answer(second, "after", contract.ExitRefused, "no_autonomous_run")
	on()
	answer(second, "new-run", contract.ExitOK, "recorded")
}
