package engine

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// blockedSpec is a published Spec confirmation that cannot be answered: the
// job left the stage for it.
func blockedSpec(t *testing.T) (*frig, *decision) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	r.set(map[string]any{"stage": "spec"})
	return r, d
}

func (r *frig) theBlocked() BlockedView {
	r.t.Helper()
	list := r.read().Jobs[0].Blocked
	if len(list) != 1 {
		r.t.Fatalf("%+v", r.read().Jobs[0])
	}
	return list[0]
}

// tell is a click on Send: what was shown, by its digest.
func (r *frig) tell(replyID, decisionID, digest string) (factoryResult, contract.ExitCode) {
	r.t.Helper()
	return r.browser(map[string]any{"op": "answer", "incarnation": r.job().Incarnation, "replyID": replyID,
		"decisionID": decisionID, "viewedDigest": digest, "repair": true})
}

func (r *frig) told(replyID string) BlockedView {
	r.t.Helper()
	b := r.theBlocked()
	if out, code := r.tell(replyID, b.DecisionID, b.Notice.Digest); code != contract.ExitOK || out.Reply.Outcome != replyFeedback || out.Reply.Channel != "local-browser" {
		r.t.Fatalf("%+v %+v", out, out.Reply)
	}
	return b
}

func TestRepairIsSentOnceAndDecidesNothing(t *testing.T) {
	r, d := blockedSpec(t)
	b := r.theBlocked()
	if b.Notice.Status != "not_sent" || b.Notice.Deliverable || !strings.Contains(b.Repair, "republish spec_confirmation") {
		t.Fatalf("%+v", b)
	}
	before := r.writes("src/x")
	r.told("c1")
	// A second click, a lost reply asked for again, and a second window.
	if out, code := r.tell("c1", d.DecisionID, b.Notice.Digest); code != contract.ExitOK || out.Reply.Outcome != replyFeedback {
		t.Fatalf("%+v", out.Reply)
	}
	if out, _ := r.tell("c2", d.DecisionID, b.Notice.Digest); out.Reply.Outcome != replySuperseded || out.Reply.Reason != reasonSent {
		t.Fatalf("%+v", out.Reply)
	}
	now := r.theBlocked()
	if now.Notice.Status != "sent" || now.Notice.SentAt == "" || now.Repair != b.Repair || now.DecisionID != d.DecisionID {
		t.Fatalf("%+v", now)
	}
	// No gate, stage or answer came of it.
	j := r.job()
	if got := r.writes("src/x"); got != before || got.Decision != gateRefuse || j.State != "spec" || r.gate("plan").Decision != gateRefuse {
		t.Fatalf("%+v %s", got, j.State)
	}
	if v := r.read().Jobs[0]; len(v.History) != 0 || len(v.RequestedChanges) != 0 {
		t.Fatalf("%+v", v)
	}
	if list := readDecisions(j); list[0].Status != statusPending || list[0].Answer != nil {
		t.Fatalf("%+v", list[0])
	}

	// The agent reads it as feedback, repairs and publishes again.
	out := r.run(map[string]any{"op": "resume"})
	if len(out.UserInput) != 1 || out.UserInput[0].Feedback != b.Repair || out.UserInput[0].Outcome != replyFeedback ||
		out.UserInput[0].Kind != kindRepair || out.NextAction.Name != "respond_to_feedback" || !strings.Contains(out.NextAction.Instruction, "publish") {
		t.Fatalf("%+v %+v", out.UserInput, out.NextAction)
	}
	if got := r.theBlocked().Notice; got.Status != "picked_up" || got.PickedUpAt == "" {
		t.Fatalf("%+v", got)
	}
	if out := r.run(map[string]any{"op": "resume"}); out.NextAction.Name != "respond_to_feedback" {
		t.Fatal("forgotten before it was repaired:", out.NextAction)
	}
	r.set(map[string]any{"stage": "awaiting-spec"})
	again := r.publish("spec_confirmation")
	v := r.read().Jobs[0]
	if len(v.Blocked) != 0 || len(v.Pending) != 1 || v.Pending[0].DecisionID != again.DecisionID {
		t.Fatalf("%+v", v)
	}
	expect(t, r.reply("a1", again, "approve", ""), "recorded", "")
	if out := r.run(map[string]any{"op": "resume"}); out.NextAction.Name == "respond_to_feedback" {
		t.Fatal(out.NextAction)
	}
	r.analytics()
}

func TestRepairRefusesWhatIsNoLongerShown(t *testing.T) {
	r, d := blockedSpec(t)
	old := r.theBlocked().Notice.Digest
	refused := func(reply, digest, outcome, reason string) {
		t.Helper()
		if out, code := r.tell(reply, d.DecisionID, digest); code != contract.ExitRefused || out.Reply.Outcome != outcome || out.Reply.Reason != reason {
			t.Fatalf("%+v", out.Reply)
		}
	}
	refused("c0", d.ContentDigest, replySuperseded, reasonChanged)
	// The block is gone.
	r.set(map[string]any{"stage": "awaiting-spec"})
	refused("c1", old, replySuperseded, reasonChanged)
	if out, _ := r.browser(map[string]any{"op": "answer", "incarnation": "other", "replyID": "c2", "decisionID": d.DecisionID,
		"viewedDigest": old, "repair": true}); out.Reply == nil || out.Reply.Reason != reasonChanged {
		t.Fatalf("%+v", out)
	}
	// It cannot come with an answer, from the agent, or over a recorded answer.
	if out, _ := r.browser(map[string]any{"op": "answer", "incarnation": r.job().Incarnation, "replyID": "c3", "decisionID": d.DecisionID,
		"viewedDigest": old, "repair": true, "answer": map[string]any{"selected": []string{"approve"}}}); out.Code != "invalid_request" {
		t.Fatalf("%+v", out)
	}
	r.refused(map[string]any{"op": "answer", "incarnation": r.job().Incarnation, "replyID": "c4", "decisionID": d.DecisionID,
		"viewedDigest": old, "repair": true}, "invalid_request")
	r.answerFromBrowser("a1", d, "approve", "")
	refused("c5", old, replySuperseded, reasonDecided)
	if out := r.run(map[string]any{"op": "resume"}); len(out.UserInput) != 1 || out.UserInput[0].Selected[0] != "approve" {
		t.Fatalf("%+v", out.UserInput)
	}
}

// Blocked for another reason than the one shown.
func TestRepairOfABlockThatChanged(t *testing.T) {
	r, d := blockedSpec(t)
	old := r.theBlocked().Notice.Digest
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	if now := r.theBlocked(); now.Notice.Digest == old || now.Reason != reasonChanged {
		t.Fatalf("%+v", now)
	}
	if out, _ := r.tell("c1", d.DecisionID, old); out.Reply.Outcome != replySuperseded || out.Reply.Reason != reasonChanged {
		t.Fatalf("%+v", out.Reply)
	}
	if out := r.run(map[string]any{"op": "resume"}); len(out.UserInput) != 0 {
		t.Fatalf("%+v", out.UserInput)
	}
}

// A decision whose file changed would be superseded by the next write. With a
// notice out it stays, blocked, until the agent publishes again.
func TestRepairOfAChangedFile(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	b := r.told("c1")
	if b.File != "docs/f/spec.md" || b.Repair != "Restore or update docs/f/spec.md and republish spec_confirmation for "+fjob+"." {
		t.Fatalf("%+v", b)
	}
	if out := r.run(map[string]any{"op": "resume"}); len(out.UserInput) != 1 || out.UserInput[0].Feedback != b.Repair {
		t.Fatalf("%+v", out.UserInput)
	}
	if got := r.theBlocked(); got.DecisionID != d.DecisionID || got.Notice.Status != "picked_up" {
		t.Fatalf("%+v", got)
	}
	expect(t, r.reply("a1", d, "approve", ""), replySuperseded, reasonChanged)
	r.publish("spec_confirmation")
	if v := r.read().Jobs[0]; len(v.Blocked) != 0 || len(v.Pending) != 1 {
		t.Fatalf("%+v", v)
	}
}

// An unread notice about a decision that is over is not handed out later.
func TestRepairEndsWithItsDecision(t *testing.T) {
	r, _ := blockedSpec(t)
	r.told("c1")
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.answerFromBrowser("a1", r.publish("spec_confirmation"), "approve", "")
	out := r.run(map[string]any{"op": "resume"})
	for _, u := range out.UserInput {
		if u.Kind == kindRepair {
			t.Fatalf("%+v", out.UserInput)
		}
	}
}

// The second notice: the decision is fine, but the page cannot show a file.
func TestRepairOfAFileThePageCannotShow(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/a.png"), "png")
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "![a](a.png)\n")
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	p := r.read().Jobs[0].Pending[0]
	if len(p.FileRepairs) != len(p.Inputs) || len(p.Inputs) != 2 {
		t.Fatalf("%+v", p.FileRepairs)
	}
	for n, in := range p.Inputs {
		if f := p.FileRepairs[n]; f.InputID != in.ID || f.Repair != "Restore or update "+in.Name+" and republish spec_confirmation for "+fjob+"." || f.Status != "not_sent" {
			t.Fatalf("%+v", f)
		}
	}
	image := p.FileRepairs[1]
	made := repairDigest(*d, "Restore or update docs/secret and republish spec_confirmation for "+fjob+".")
	if out, _ := r.tell("c0", d.DecisionID, made); out.Reply.Outcome != replySuperseded {
		t.Fatal("a file that is no input:", out.Reply)
	}
	if out, code := r.tell("c1", d.DecisionID, image.Digest); code != contract.ExitOK {
		t.Fatalf("%+v", out.Reply)
	}
	p = r.read().Jobs[0].Pending[0]
	if p.FileRepairs[1].Status != "sent" || p.FileRepairs[0].Status != "not_sent" {
		t.Fatalf("%+v", p.FileRepairs)
	}
	if out := r.run(map[string]any{"op": "resume"}); len(out.UserInput) != 1 || out.UserInput[0].Feedback != image.Repair {
		t.Fatalf("%+v", out.UserInput)
	}
	// The user may still answer it.
	expect(t, r.reply("a1", d, "approve", ""), "recorded", "")
}

func TestRepairReachesAWaitingAgent(t *testing.T) {
	r, d := blockedSpec(t)
	ch := r.waiting(context.Background(), "", 20*time.Second)
	if n := r.theBlocked().Notice; !n.Deliverable {
		t.Fatalf("%+v", n)
	}
	b := r.told("c1")
	out := result(t, ch)
	if out.Code != "answered" || len(out.UserInput) != 1 || out.UserInput[0].Feedback != b.Repair || out.DecisionID == d.DecisionID {
		t.Fatalf("%+v", out)
	}
	r.run(map[string]any{"op": "resume"})
	// Read, so the next wait is for the decision itself.
	if out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, "", 0, time.Millisecond); out.Code != "pending" || out.DecisionID != d.DecisionID {
		t.Fatalf("%+v", out)
	}
}

func TestRepairReachesTheOwningSession(t *testing.T) {
	r, d := blockedSpec(t)
	r.boundTo("ses_a", fjob)
	r.boundTo("ses_b", fjob)
	r.own(d, "ses_a")
	report := func(session string, bound bool) {
		t.Helper()
		data := request(map[string]any{"job": fjob, "incarnation": r.job().Incarnation, "sessionID": session, "bound": bound})
		if out, _, err := reportSession(r.main, r.storeDir, []byte(data)); err != nil || out.Outcome != "ok" {
			t.Fatal(out, err)
		}
	}
	// A session that did not ask receives nothing, so it does not count.
	report("ses_b", true)
	if n := r.theBlocked().Notice; n.Deliverable {
		t.Fatalf("%+v", n)
	}
	report("ses_a", true)
	if n := r.theBlocked().Notice; !n.Deliverable {
		t.Fatalf("%+v", n)
	}
	b := r.told("c1")
	// Every claim is a process of its own, as after a restart.
	if got := r.claim("ses_b"); got["status"] == "granted" {
		t.Fatal(got)
	}
	got := r.claim("ses_a")
	answer, _ := got["answer"].(map[string]any)
	if got["status"] != "granted" || got["job"] != fjob || answer["feedback"] != b.Repair {
		t.Fatal(got)
	}
	if got := r.claim("ses_a"); got["status"] == "granted" {
		t.Fatal("twice:", got)
	}
	if got := r.finish("confirm", "ses_a", got["deliveryID"]); got != "confirmed" {
		t.Fatal(got)
	}
	if got := r.claim("ses_a"); got["status"] == "granted" {
		t.Fatal("twice:", got)
	}
	report("ses_a", false)
	report("ses_b", false)
	// Nobody is there: it stays saved for the next resume, and the app knows.
	if n := r.theBlocked().Notice; n.Deliverable || n.Status != "sent" {
		t.Fatalf("%+v", n)
	}
	if out := r.run(map[string]any{"op": "resume"}); len(out.UserInput) != 1 {
		t.Fatalf("%+v", out)
	}
	var mirror map[string]any
	data, _ := json.Marshal(r.mirror())
	if _ = json.Unmarshal(data, &mirror); strings.Contains(string(data), b.Repair) {
		t.Fatal("the text is in job.json")
	}
}
