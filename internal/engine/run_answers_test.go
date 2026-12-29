package engine

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestRunAnswersSharedJobOtherChatCannotUndoMembership(t *testing.T) {
	for _, replay := range []bool{false, true} {
		r := newPublishJob(t, github)
		const run, other = "ses_run", "ses_other"
		r.run(map[string]any{"op": "create", "job": "next-job", "record": record("spec")})
		r.runBind(other, fjob)
		t.Setenv("OPENCODE_SESSION_ID", run)
		r.startRun()
		r.runBind(run, fjob)
		if replay {
			n := r.runDelivery("number", other, "", nil)["number"]
			if got := r.runDelivery("bind", other, fjob, map[string]any{"last": n}); got["status"] != "bound" {
				t.Fatal(got)
			}
		} else {
			r.runBind(other, "next-job")
			r.runBind(other, fjob)
		}
		r.runBind(run, "next-job")
		q := r.runAsk(fjob, "shared-question", other)
		r.answerJob(fjob, "shared-answer", q)
		if out := r.runDelivery("claim", other, "", nil); out["status"] != "pending" {
			t.Fatalf("other owner: %v", out)
		}
		if out := r.runDelivery("claim", run, "", nil); out["decisionID"] != q.DecisionID || out["job"] != fjob {
			t.Fatalf("run received no answer after replay=%v: %v", replay, out)
		}
	}
}

func TestRunAnswersForeignWaitCannotTakeAnAppAnswer(t *testing.T) {
	r := newPublishJob(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	r.startRun()
	r.runBind("ses_run", fjob)
	q := r.runAsk(fjob, "shared", "ses_other")
	r.answerJob(fjob, "app-answer", q)
	t.Setenv("OPENCODE_SESSION_ID", "ses_other")
	got, code, err := waitFor(context.Background(), r.main, r.storeDir, fjob, q.DecisionID, time.Second, time.Millisecond)
	if code != contract.ExitRefused || got.Code != "delivered_elsewhere" || err != nil {
		t.Fatalf("other chat took the app answer: %d %+v %v", code, got, err)
	}
	if out := r.runDelivery("claim", "ses_run", "", nil); out["decisionID"] != q.DecisionID {
		t.Fatalf("run did not get the app answer: %v", out)
	}
}

func TestRunAnswersDeployWaitAndStatusFollowTheAsker(t *testing.T) {
	r := newPublishJob(t, github)
	const run, asker = "ses_run", "ses_other"
	t.Setenv("OPENCODE_SESSION_ID", run)
	r.startRun()
	r.runBind(run, fjob)
	r.runBind(asker, fjob)
	d := r.runAsk(fjob, "deploy:staging", asker)
	r.answerJob(fjob, "app-answer", d)
	if got, code := r.command(map[string]any{"schemaVersion": 1, "job": fjob, "incarnation": d.Incarnation,
		"sessionID": run, "bound": true}, "session"); code != contract.ExitOK {
		t.Fatalf("run heartbeat: %d %v", code, got)
	}
	if v := r.read().Jobs[0].Delivery; v.Receiver != "unknown" {
		t.Errorf("job status promised delivery to the wrong chat: %+v", v)
	}
	status, code := r.command(nil, "autonomous", "status")
	if code != contract.ExitOK || status["answered"] != nil {
		t.Errorf("foreign deploy answer offered to the run: %d %v", code, status)
	}
	out, code, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, time.Second, time.Millisecond)
	if out.replied != nil {
		out.replied()
	}
	if code != contract.ExitRefused || out.Code != "delivered_elsewhere" || err != nil {
		t.Errorf("run waiter received another chat's deploy answer: %d %+v %v", code, out, err)
	}
	oldProbe := waiterProbe
	t.Cleanup(func() { waiterProbe = oldProbe })
	waiterProbe = func(string) int { return lockHeld }
	if got := r.runDelivery("claim", asker, "", nil); got["decisionID"] != d.DecisionID || got["status"] != "granted" {
		t.Errorf("foreign waiter blocked the asker: %v", got)
	}
}

func TestRunAnswersAccessMatrix(t *testing.T) {
	for _, kind := range []string{"ordinary", "deploy", "outside-run"} {
		for _, session := range []string{"ses_run", "ses_bound", "ses_asker", "ses_stranger"} {
			for _, path := range []string{"wait", "look", "resume", "resume-id", "status", "claim", "peek", "last-send"} {
				t.Run(kind+"/"+session+"/"+path, func(t *testing.T) {
					r := newPublishJob(t, github)
					t.Setenv("OPENCODE_SESSION_ID", "ses_run")
					r.startRun()
					for _, chat := range []string{"ses_run", "ses_bound", "ses_asker"} {
						if kind != "outside-run" || chat != "ses_run" {
							r.runBind(chat, fjob)
						}
					}
					subject, recipient, asker := "ordinary", "ses_run", "ses_asker"
					if kind == "deploy" {
						subject, recipient = "deploy:staging", "ses_asker"
					} else if kind == "outside-run" {
						recipient, asker = "ses_bound", "ses_bound"
					}
					d := r.runAsk(fjob, subject, asker)
					r.answerJob(fjob, "app", d)
					t.Setenv("OPENCODE_SESSION_ID", session)
					var read bool
					switch path {
					case "wait", "look":
						timeout := time.Second
						if path == "look" {
							timeout = 0
						}
						out, _, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, timeout, time.Millisecond)
						if err != nil {
							t.Fatal(err)
						}
						if out.replied != nil {
							out.replied()
						}
						read = len(out.UserInput) != 0
					case "resume", "resume-id":
						req := map[string]any{"op": "resume", "job": fjob}
						if path == "resume-id" {
							req["decisionID"] = d.DecisionID
						}
						out := r.run(req)
						read = slices.ContainsFunc(out.UserInput, func(u userInput) bool { return u.DecisionID == d.DecisionID })
						for _, after := range readDecisions(r.job()) {
							if after.DecisionID == d.DecisionID && (after.PickedUpAt != "") != (session == recipient) {
								t.Errorf("wrong pickup by %s: %q", session, after.PickedUpAt)
							}
						}
					case "status":
						out, _ := r.command(nil, "autonomous", "status")
						read = out["answered"] != nil
					case "claim", "peek":
						out := r.runDelivery(path, session, "", nil)
						read = out["decisionID"] == d.DecisionID
					case "last-send":
						_, code := r.command(map[string]any{"schemaVersion": 1, "job": fjob, "incarnation": d.Incarnation,
							"sessionID": session, "bound": true, "decisionID": d.DecisionID}, "session")
						read = code == contract.ExitOK
					}
					// A busy peek is only performed in the active run chat.
					want := session == recipient && (path != "peek" || session == "ses_run")
					if read != want {
						t.Errorf("content/permission exposed=%v, want %v", read, want)
					}
				})
			}
		}
	}
}

func TestRunAnswersResumeDoesNotConsumeAnotherChatsDeployAnswer(t *testing.T) {
	r := newPublishJob(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	r.startRun()
	r.runBind("ses_run", fjob)
	r.runBind("ses_asker", fjob)
	ordinary := r.runAsk(fjob, "ordinary", "ses_asker")
	deploy := r.runAsk(fjob, "deploy:staging", "ses_asker")
	r.answerJob(fjob, "app-ordinary", ordinary)
	r.answerJob(fjob, "app-deploy", deploy)
	if got := r.run(map[string]any{"op": "resume", "job": fjob}); len(got.UserInput) != 1 ||
		got.UserInput[0].DecisionID != ordinary.DecisionID {
		t.Errorf("run picked up more than its answer: %+v", got.UserInput)
	}
	if got := r.runDelivery("claim", "ses_asker", "", nil); got["status"] != "granted" || got["decisionID"] != deploy.DecisionID {
		t.Errorf("asker's answer disappeared: %v", got)
	}
}

func TestRunAnswersChangeRequestAndReplayUseRecipient(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	t.Setenv("OPENCODE_SESSION_ID", "ses_asker")
	r.boundTo("ses_asker", fjob)
	first := r.publish("spec_confirmation")
	r.own(first, "ses_asker")
	r.reply("change", first, "changes", "Private request")
	t.Setenv("OPENCODE_SESSION_ID", "ses_stranger")
	if out := r.reply("change", first, "changes", "Private request"); len(out.UserInput) != 0 {
		t.Errorf("reply replay exposed the recorded answer: %+v", out.UserInput)
	}
	r.set(map[string]any{"stage": "awaiting-spec"})
	if out := r.publishReq(map[string]any{"kind": "spec_confirmation"}); len(out.PriorRequests) != 0 {
		t.Errorf("publish exposed another chat's request: %+v", out.PriorRequests)
	}
	response := map[string]any{"op": "respond", "incarnation": r.job().Incarnation, "decisionID": first.DecisionID, "response": "Done"}
	r.refused(response, "delivered_elsewhere")
	t.Setenv("OPENCODE_SESSION_ID", "ses_asker")
	if out := r.publishReq(map[string]any{"kind": "spec_confirmation"}); len(out.PriorRequests) != 1 {
		t.Errorf("request missing for its recipient: %+v", out.PriorRequests)
	}
	r.run(response)
}

func TestRunAnswersRunTakesAnAppAnswerFromAPreexistingWait(t *testing.T) {
	r := newPublishJob(t, github)
	const run, other = "ses_run", "ses_other"
	r.runBind(other, fjob)
	q := r.runAsk(fjob, "asked-before-run", other)
	t.Setenv("OPENCODE_SESSION_ID", other)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	wait := r.waiting(ctx, q.DecisionID, 5*time.Second)
	t.Setenv("OPENCODE_SESSION_ID", run)
	r.startRun()
	r.runBind(run, fjob)
	r.answerJob(fjob, "app-answer", q)
	grant := r.runDelivery("claim", run, "", nil)
	if grant["decisionID"] != q.DecisionID {
		t.Fatalf("waiting chat blocked the run: %v", grant)
	}
	if out := result(t, wait); out.Code != "delivered_elsewhere" {
		t.Fatalf("old wait received the app answer: %+v", out)
	}
}

func TestRunAnswersMembershipSurvivesRetryAndUnclearBinding(t *testing.T) {
	r := newPublishJob(t, github)
	const session = "ses_run"
	r.runBind(session, fjob) // binding existed before the run
	r.run(map[string]any{"op": "create", "job": "other", "record": record("spec")})
	t.Setenv("OPENCODE_SESSION_ID", session)
	r.startRun()
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.deliveryRun()
	if err != nil || run == nil {
		t.Fatal(err)
	}
	p := f.runFile(r.job(), run)
	n := r.runDelivery("number", session, "", nil)["number"]
	bind := func(job string, last any) map[string]any {
		return r.runDelivery("bind", session, job, map[string]any{"last": last})
	}
	write(t, filepath.Dir(p), "not a directory")
	if out := bind(fjob, n); out["outcome"] != "failure" {
		t.Fatalf("join write error disappeared: %v", out)
	}
	if err := os.Remove(filepath.Dir(p)); err != nil {
		t.Fatal(err)
	}
	if out := bind(fjob, n); out["status"] != "bound" {
		t.Fatal(out)
	}
	orig, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if out := bind(fjob, n); out["status"] != "bound" {
		t.Fatal(out)
	}
	if again, err := os.Stat(p); err != nil || !os.SameFile(orig, again) {
		t.Fatalf("replay replaced the run file: %v", err)
	}
	if out := bind("other", 0); out["code"] != "unclear" {
		t.Fatalf("stale switch should leave binding unclear: %v", out)
	}
	d := r.runAsk("other", "asked-by-another-chat", "ses_other")
	r.answerJob("other", "app-answer", d)
	got := r.runDelivery("claim", session, "", nil)
	if got["decisionID"] != d.DecisionID || got["job"] != "other" {
		t.Fatalf("unclear session did not get its joined job's answer: %v", got)
	}
	r.startRun() // reissuing on in this chat keeps the same membership
	if again, err := f.deliveryRun(); err != nil || again.ID != run.ID {
		t.Fatalf("active on discarded run ID: %+v %v", again, err)
	}
	if _, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
		t.Fatal(code)
	}
	r.startRun()
	if again, err := f.deliveryRun(); err != nil || again.ID == run.ID {
		t.Fatalf("new run reused previous identity: %+v %v", again, err)
	} else if joined, err := f.joinedRun(again, r.job()); err != nil || joined {
		t.Fatalf("new run inherited old membership: %v %v", joined, err)
	}
}

func TestRunAnswersCorruptMembershipBlocksGrantAndBindingDoesNotNeedReadableConsent(t *testing.T) {
	r := newPublishJob(t, github)
	const session = "ses_run"
	t.Setenv("OPENCODE_SESSION_ID", session)
	r.startRun()
	r.runBind(session, fjob)
	d := r.runAsk(fjob, "ordinary", "ses_other")
	r.answerJob(fjob, "browser", d)
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.deliveryRun()
	if err != nil {
		t.Fatal(err)
	}
	p := f.runFile(r.job(), run)
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(p, 0o700); err != nil {
		t.Fatal(err)
	}
	if got := r.runDelivery("claim", session, "", nil); got["status"] != "pending" || got["decisionID"] != nil {
		t.Fatalf("corrupt member marker granted: %v", got)
	}
	path, err := f.consentPath()
	if err != nil {
		t.Fatal(err)
	}
	write(t, path, "corrupt consent")
	r.run(map[string]any{"op": "create", "job": "other", "record": record("spec")})
	r.runBind(session, "other")
	if got := r.runDelivery("claim", session, "", nil); got["outcome"] != "failure" {
		t.Fatalf("unreadable consent unexpectedly authorized a grant: %v", got)
	}
}

func TestRunAnswersUnjoinedOrDeployByAnotherChatUsesOrdinaryReceiver(t *testing.T) {
	r := newPublishJob(t, github)
	r.run(map[string]any{"op": "create", "job": "other", "record": record("spec")})
	r.runBind("ses_other", fjob)
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	r.startRun()
	r.runBind("ses_run", "other")
	q := r.runAsk(fjob, "unjoined", "ses_other")
	r.answerJob(fjob, "unjoined-reply", q)
	if out := r.runDelivery("claim", "ses_run", "", nil); out["status"] == "granted" {
		t.Fatalf("unjoined job leaked to the run: %v", out)
	}
	t.Setenv("OPENCODE_SESSION_ID", "ses_other")
	out, code, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, q.DecisionID, time.Second, time.Millisecond)
	if code != contract.ExitOK || out.Code != "answered" {
		t.Fatalf("ordinary wait lost the answer: %+v", out)
	}
	out.replied()
	r.runBind("ses_run", fjob)
	r.runBind("ses_run", "other")
	d := r.runAsk(fjob, "deploy:older-chat", "ses_other")
	r.answerJob(fjob, "deploy-reply", d)
	if out := r.runDelivery("claim", "ses_run", "", nil); out["status"] == "granted" {
		t.Fatalf("deploy question from another chat was routed by membership: %v", out)
	}
	if out := r.runDelivery("claim", "ses_other", "", nil); out["decisionID"] != d.DecisionID {
		t.Fatalf("deploy answer did not return to its asker: %v", out)
	}
	r.run(map[string]any{"op": "resume", "job": fjob, "decisionID": d.DecisionID})
	typed := r.runAsk(fjob, "typed", "ses_other")
	r.reply("typed-reply", typed, "a", "")
	if out := r.runDelivery("claim", "ses_run", "", nil); out["status"] == "granted" {
		t.Fatalf("a reply typed in chat woke the run: %v", out)
	}
}

func (r *pubrig) startRun() {
	r.t.Helper()
	if out, code := r.command(map[string]any{"schemaVersion": 1, "request": "finish the jobs",
		"until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
		r.t.Fatalf("start: %d %v", code, out)
	}
}

func TestAutonomousExtensionKeepsDeployPermissionAndNarrowsAllow(t *testing.T) {
	r := newPublish(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	base := r.deployGuide(stagingGuide + strings.Replace(stagingGuide, "Staging", "Production", 1))
	end := time.Now().Add(time.Hour).UTC()
	on := func(words string, until time.Time, allow []string) map[string]any {
		t.Helper()
		out, code := r.command(map[string]any{"schemaVersion": 1, "request": words, "until": until, "allow": allow}, "autonomous", "on")
		if code != contract.ExitOK {
			t.Fatalf("on: %d %v", code, out)
		}
		return out
	}
	first := on("Deploy both", end, []string{"production"})
	if out, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "environment": "staging",
		"commit": base, "kind": "permission", "choice": "deploy", "words": "Yes, deploy to staging."}, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("permission: %d %v", code, out)
	}
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	allowed := func(env string) bool {
		t.Helper()
		c, err := f.readConsent()
		if err != nil {
			t.Fatal(err)
		}
		// Use another commit so only a run-scoped answer, not exact-commit consent, qualifies.
		return f.deployAllowed(c, deployInput{Environment: env, Commit: r.head}, false)
	}
	if !allowed("production") || base == r.head {
		t.Fatal("fixture needs an allowed environment and distinct commits")
	}
	extended := on("Keep working", end.Add(time.Hour), []string{"production"})
	if !allowed("staging") {
		t.Fatalf("extension lost prior staging consent: %v", extended)
	}
	if extended["startedAt"] != first["startedAt"] || extended["until"] == first["until"] ||
		extended["request"] != "Keep working" {
		t.Fatalf("extension did not update only mutable run fields: %v", extended)
	}
	if narrowed := on("No production", end.Add(time.Hour), nil); allowed("production") {
		t.Fatalf("extension kept the removed production allowance: %v", narrowed)
	}
}

func TestRunAnswersStatusIncludesUnpickedOrdinaryAnswer(t *testing.T) {
	r := newPublishJob(t, github)
	r.startRun()
	q := r.ask(fjob, "ordinary-question")
	r.answerJob(fjob, "browser-answer", q)
	status, code := r.command(nil, "autonomous", "status")
	var answers []struct {
		Job      string
		Decision HistoryView
	}
	data, _ := json.Marshal(status["answered"])
	if err := json.Unmarshal(data, &answers); err != nil || code != contract.ExitOK || len(answers) != 1 ||
		answers[0].Job != fjob || answers[0].Decision.DecisionID != q.DecisionID {
		t.Fatalf("expected the unread human answer: %d %s (%v)", code, data, err)
	}
}

func TestRunAnswersOracleOverrideNeedsPickup(t *testing.T) {
	r := newPublishJob(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	r.startRun()
	r.runBind("ses_run", fjob)
	q := r.runAsk(fjob, "ordinary-question", "ses_run")
	input := map[string]any{"schemaVersion": 1, "op": "answer", "job": fjob, "incarnation": q.Incarnation,
		"decisionID": q.DecisionID, "viewedDigest": q.ContentDigest, "replyID": "oracle-answer",
		"answer": map[string]any{"selected": []string{"b"}, "feedback": "Do B."}}
	read := func() decision {
		for _, d := range readDecisions(r.job()) {
			if d.DecisionID == q.DecisionID {
				return d
			}
		}
		t.Fatal("missing question")
		return decision{}
	}
	if out, code := r.command(input, "oracle"); code != contract.ExitOK {
		t.Fatalf("oracle: %d %v", code, out)
	}
	if d := read(); requiresPickup(r.job(), d) || d.input().Source != "oracle" {
		t.Fatalf("Oracle's answer was not recorded as held: %+v", d)
	}
	if got := r.runDelivery("claim", "ses_run", "", nil); got["status"] == "granted" {
		t.Fatalf("Oracle woke its agent: %v", got)
	}
	r.answerJob(fjob, "browser-override", q)
	r.answerJob(fjob, "browser-override", q)
	if d := read(); !requiresPickup(r.job(), d) || d.input().Source != "user" {
		t.Fatalf("human override not deliverable: %+v", d)
	}
	got := r.runDelivery("claim", "ses_run", "", nil)
	if got["decisionID"] != q.DecisionID || r.runDelivery("confirm", "ses_run", "", map[string]any{"deliveryID": got["deliveryID"]})["status"] != "confirmed" {
		t.Fatalf("override was not granted: %v", got)
	}
	if again := r.runDelivery("claim", "ses_run", "", nil); again["status"] == "granted" {
		t.Fatalf("override was delivered twice: %v", again)
	}
}

func TestRunAnswersReorderedResumeAndSwitch(t *testing.T) {
	for _, resumeFirst := range []bool{true, false} {
		r := newPublishJob(t, github)
		r.run(map[string]any{"op": "create", "job": "other", "record": record("spec")})
		r.runBind("ses_a", fjob)
		r.runBind("ses_b", fjob)
		last := r.runDelivery("number", "ses_a", "", nil)["number"]
		request := map[string]any{"last": last}
		if resumeFirst {
			if got := r.runDelivery("bind", "ses_a", fjob, request); got["status"] != "bound" {
				t.Fatal(got)
			}
		}
		if got := r.runDelivery("bind", "ses_a", "other", request); got["status"] != "bound" {
			t.Fatal(got)
		}
		if !resumeFirst {
			if got := r.runDelivery("bind", "ses_a", fjob, request); got["code"] != "unclear" {
				t.Fatal(got)
			}
		}
		f, err := openReader(r.main, r.storeDir)
		if err != nil {
			t.Fatal(err)
		}
		b, _, err := f.bound("ses_a", receipt{})
		if err != nil || (resumeFirst && b.Job != "other") || (!resumeFirst && b.Job != "") {
			t.Fatalf("binding %v after reordered operations: %v", b, err)
		}
	}
}

func TestRunAnswersUnavailableJobsAndCrashBeforeGrant(t *testing.T) {
	r := newPublishJob(t, github)
	const session = "ses_run"
	t.Setenv("OPENCODE_SESSION_ID", session)
	r.startRun()
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, job := range []string{"released", "deleted", "archived", "ready"} {
		r.run(map[string]any{"op": "create", "job": job, "record": record("spec")})
		r.runBind(session, job)
		d := r.runAsk(job, "ordinary", session)
		r.answerJob(job, "browser-"+job, d)
		j := r.otherJob(job)
		switch job {
		case "released":
			if err := writePrivate(f.stateDir, indexPath(f.stateDir, j.Incarnation)+".unbound", []byte("released")); err != nil {
				t.Fatal(err)
			}
		case "deleted":
			if err := f.store.DeleteJob(j.ID, j.Revision); err != nil {
				t.Fatal(err)
			}
		case "archived":
			if _, err := f.store.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
				n.Attributes = map[string]string{attrArchived: "yes"}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
		case "ready":
			// Slot wrote durably; the process died before writing the decision lease.
			id := deliveryID(j, d.DecisionID)
			if err := f.writeVersion(f.slotDir(session), 0, cell{By: id, Until: time.Now().Add(time.Hour)}); err != nil {
				t.Fatal(err)
			}
		}
	}
	r.runBind(session, fjob)
	if got := r.runDelivery("claim", session, "", nil); got["status"] != "pending" {
		t.Fatalf("unexpired slot after crash: %v", got)
	}
	slot, version, err := f.readVersion(f.slotDir(session))
	if err != nil {
		t.Fatal(err)
	}
	slot.Until = time.Now().Add(-time.Second)
	if err := f.writeVersion(f.slotDir(session), version, slot); err != nil {
		t.Fatal(err)
	}
	if got := r.runDelivery("claim", session, "", nil); got["job"] != "ready" || got["deliveryID"] != slot.By {
		t.Fatalf("expected only the still-available job and same ID after slot expiry: %v", got)
	}
}

func (r *pubrig) runDelivery(op, session, job string, fields map[string]any) map[string]any {
	r.t.Helper()
	in := map[string]any{"schemaVersion": 1, "op": op, "session": session}
	if job != "" {
		in["job"], in["incarnation"] = job, r.otherJob(job).Incarnation
	}
	for key, value := range fields {
		in[key] = value
	}
	out, _ := r.command(in, "delivery")
	return out
}

func (r *pubrig) runBind(session, job string) {
	r.t.Helper()
	n := r.runDelivery("number", session, "", nil)["number"]
	if out := r.runDelivery("bind", session, job, map[string]any{"last": n}); out["status"] != "bound" {
		r.t.Fatalf("bind %s to %s: %v", session, job, out)
	}
}

func (r *pubrig) runAsk(job, subject, asker string) *decision {
	r.t.Helper()
	d := r.ask(job, subject)
	if out := r.runDelivery("own", asker, job, map[string]any{"decisionID": d.DecisionID}); out["status"] != "owner" {
		r.t.Fatalf("own %s: %v", subject, out)
	}
	return d
}

func TestRunAnswersCrossJobOldestFirst(t *testing.T) {
	r := newPublishJob(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	r.startRun()
	r.run(map[string]any{"op": "create", "job": "earlier", "record": record("spec")})
	r.run(map[string]any{"op": "create", "job": "third", "record": record("spec")})
	r.runBind("ses_run", "earlier")
	r.runBind("ses_run", "third")
	r.runBind("ses_run", fjob)
	jobs := []string{"earlier", fjob, "third"}
	var ids []string
	for _, job := range jobs {
		d := r.runAsk(job, "ordinary", "ses_other")
		r.answerJob(job, "answer-"+job, d)
		ids = append(ids, d.DecisionID)
	}
	peek := r.runDelivery("peek", "ses_run", "", nil)
	if peek["job"] != jobs[0] || peek["decisionID"] != ids[0] || peek["deliveryID"] != nil {
		t.Fatalf("peek: %v", peek)
	}
	for i, job := range jobs {
		got := r.runDelivery("claim", "ses_run", "", nil)
		if got["status"] != "granted" || got["job"] != job || got["decisionID"] != ids[i] {
			t.Fatalf("claim %s: %v", job, got)
		}
		if next := r.runDelivery("claim", "ses_run", "", nil); next["status"] != "pending" {
			t.Fatalf("second lease: %v", next)
		}
		if settled := r.runDelivery("confirm", "ses_run", "", map[string]any{"deliveryID": got["deliveryID"]}); settled["status"] != "confirmed" {
			t.Fatalf("confirm: %v", settled)
		}
		if i == 0 {
			r.run(map[string]any{"op": "resume", "job": job})
			r.runBind("ses_run", job)
		}
	}
}

func TestRunAnswersCannotOverwriteAnotherRun(t *testing.T) {
	r := newPublishJob(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	r.startRun()
	t.Setenv("OPENCODE_SESSION_ID", "ses_other")
	out, code := r.command(map[string]any{"schemaVersion": 1, "request": "different job", "until": time.Now().Add(2 * time.Hour)}, "autonomous", "on")
	if code != contract.ExitDecisionRequired || out["request"] != "finish the jobs" || out["active"] != true {
		t.Fatalf("second session: %d %v", code, out)
	}
	start := out["startedAt"]
	out, code = r.command(map[string]any{"schemaVersion": 1, "request": "different job", "until": time.Now().Add(2 * time.Hour),
		"replace": start}, "autonomous", "on")
	if code != contract.ExitOK || out["belongsToSession"] != true {
		t.Fatalf("replacement: %d %v", code, out)
	}
	t.Setenv("OPENCODE_SESSION_ID", "ses_run")
	if out, code := r.command(nil, "autonomous", "off"); code != contract.ExitDecisionRequired || out["active"] != true ||
		out["belongsToSession"] != false || out["request"] != "different job" {
		t.Fatalf("old session ended replacement: %d %v", code, out)
	}
	t.Setenv("OPENCODE_SESSION_ID", "")
	if out, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK || out["active"] != false {
		t.Fatalf("terminal off: %d %v", code, out)
	}
}

func TestRunAnswersRecheckAfterExit(t *testing.T) {
	for _, name := range []string{"ordinary", "other-asker", "other-job"} {
		t.Run(name, func(t *testing.T) {
			r := newPublishJob(t, github)
			const session = "ses_run"
			t.Setenv("OPENCODE_SESSION_ID", session)
			r.startRun()
			job, asker := fjob, session
			if name == "other-job" {
				job = "earlier"
				r.run(map[string]any{"op": "create", "job": job, "record": record("spec")})
				r.runBind(session, job)
			}
			if name == "other-asker" {
				asker = "ses_other"
			}
			r.runBind(session, fjob)
			d := r.runAsk(job, "q", asker)
			r.answerJob(job, "browser", d)
			got := r.runDelivery("claim", session, "", nil)
			if got["status"] != "granted" || got["job"] != job {
				t.Fatalf("during run: %v", got)
			}
			if _, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
				t.Fatal(code)
			}
			in := map[string]any{"schemaVersion": 1, "job": job, "incarnation": d.Incarnation, "sessionID": session, "bound": true, "decisionID": d.DecisionID}
			report, code := r.command(in, "session")
			if name == "ordinary" && code != contract.ExitOK || name != "ordinary" && (code != contract.ExitRefused || report["code"] != "not_bound") {
				t.Fatalf("end of run: %d %v", code, report)
			}
			if name != "ordinary" {
				if released := r.runDelivery("release", session, "", map[string]any{"deliveryID": got["deliveryID"], "leaseUntil": got["leaseUntil"]}); released["status"] != "released" {
					t.Fatal(released)
				}
				if claim := r.runDelivery("claim", session, "", nil); claim["status"] == "granted" {
					t.Fatalf("ended run still gained access: %v", claim)
				}
				r.runBind(asker, job)
				if claim := r.runDelivery("claim", asker, "", nil); claim["decisionID"] != d.DecisionID {
					t.Fatalf("ordinary receiver did not regain the answer: %v", claim)
				}
			} else if settled := r.runDelivery("confirm", session, "", map[string]any{"deliveryID": got["deliveryID"]}); settled["status"] != "confirmed" {
				t.Fatalf("ordinary answer not confirmed after run ends: %v", settled)
			}
		})
	}
}

func TestRunAnswersUnboundRunOwner(t *testing.T) {
	for _, mode := range []string{"off", "expired", "replaced", "restart"} {
		t.Run(mode, func(t *testing.T) {
			r := newPublishJob(t, github)
			t.Setenv("OPENCODE_SESSION_ID", "ses_run")
			r.startRun()
			q := r.runAsk(fjob, "deploy:staging", "ses_run")
			r.answerJob(fjob, "browser", q)
			if got := r.runDelivery("run", "", "", nil); got["session"] != "ses_run" {
				t.Fatalf("cannot discover run on restart: %v", got)
			}
			grant := r.runDelivery("claim-run", "ses_run", "", nil)
			if grant["decisionID"] != q.DecisionID || grant["job"] != fjob {
				t.Fatalf("unbound run did not receive the answer: %v", grant)
			}
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "off":
				if _, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
					t.Fatal(code)
				}
			case "expired", "replaced":
				saved, err := f.readConsent()
				if err != nil {
					t.Fatal(err)
				}
				if mode == "expired" {
					saved.Run.Until = time.Now().Add(-time.Second)
				} else {
					saved.Run.Session = "ses_new"
				}
				if err := f.writeConsent(saved); err != nil {
					t.Fatal(err)
				}
			}
			report := map[string]any{"schemaVersion": 1, "job": fjob, "incarnation": q.Incarnation,
				"sessionID": "ses_run", "bound": true, "decisionID": q.DecisionID}
			out, code := r.command(report, "session")
			if mode == "restart" && code != contract.ExitOK || mode != "restart" && code != contract.ExitRefused {
				t.Fatalf("last check after %s: %d %v", mode, code, out)
			}
			if mode != "restart" {
				r.runDelivery("release", "ses_run", "", map[string]any{"deliveryID": grant["deliveryID"], "leaseUntil": grant["leaseUntil"]})
				if out := r.runDelivery("claim-run", "ses_run", "", nil); out["status"] != "none" {
					t.Fatalf("former unbound run should not claim: %v", out)
				}
			}
		})
	}
}

func TestRunAnswersPriorityAndInterruption(t *testing.T) {
	r := newPublishJob(t, github)
	const a, b = "ses_run", "ses_other"
	t.Setenv("OPENCODE_SESSION_ID", a)
	r.startRun()
	r.run(map[string]any{"op": "create", "job": "other", "record": record("spec")})
	r.runBind(b, "other")
	r.runBind(a, fjob)
	d := r.runAsk("other", "deploy:staging", a)
	r.answerJob("other", "browser", d)
	if got := r.runDelivery("claim", b, "", nil); got["status"] == "granted" {
		t.Fatalf("worker took another session's deploy answer: %v", got)
	}
	if got := r.runDelivery("claim", a, "", map[string]any{"afterInterrupt": true}); got["status"] == "granted" {
		t.Fatalf("cross-job answer resumed an interrupted session: %v", got)
	}
	oldProbe := waiterProbe
	t.Cleanup(func() { waiterProbe = oldProbe })
	waiterProbe = func(dir string) int {
		if dir == waiterDir(r.storeDir, "other") {
			return lockHeld
		}
		return lockFree
	}
	if got := r.runDelivery("claim", a, "", nil); got["decisionID"] != d.DecisionID {
		t.Fatalf("deploy answer did not go to the run owner: %v", got)
	}
	r.run(map[string]any{"op": "resume", "job": "other"})
	if got, code := r.command(map[string]any{"schemaVersion": 1, "job": "other", "incarnation": d.Incarnation,
		"sessionID": a, "bound": true, "decisionID": d.DecisionID}, "session"); code != contract.ExitRefused {
		t.Fatalf("picked up answer sent again: %d %v", code, got)
	}
}
