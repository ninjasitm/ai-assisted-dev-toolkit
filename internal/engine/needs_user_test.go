package engine

// While a job waits for its user, the app shows that.

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// changedPlan is a published Plan confirmation whose plan.md changed since.
func changedPlan(t *testing.T) (*frig, *decision) {
	r := newFactory(t)
	r.create("awaiting-spec")
	r.approve("s1", "spec_confirmation")
	r.set(map[string]any{"stage": "awaiting-plan"})
	d := r.publish("plan_confirmation")
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan v2\n")
	return r, d
}

// stillBlocked is the block of d with the job still waiting for the user.
func (r *frig) stillBlocked(when string, d *decision, status string) {
	r.t.Helper()
	v := r.read().Jobs[0]
	if len(v.Blocked) != 1 || v.Blocked[0].DecisionID != d.DecisionID || v.Blocked[0].Reason != reasonChanged ||
		v.Blocked[0].Notice.Status != status || len(v.Pending) != 0 {
		r.t.Fatalf("%s: blocked %+v pending %+v next %+v", when, v.Blocked, v.Pending, v.NextAction)
	}
	if status == "not_sent" && v.NextAction.Name != "confirm_plan" {
		r.t.Fatalf("%s: %+v", when, v.NextAction)
	}
}

func TestBlockStaysWhateverElseIsWritten(t *testing.T) {
	r, d := changedPlan(t)
	r.stillBlocked("at first", d, "not_sent")
	digest := r.theBlocked().Notice.Digest

	// A refused send leaves the record as it was, to the byte.
	before := r.job().Revision
	for name, c := range map[string]struct{ id, digest, outcome string }{
		"409": {"c1", "sha256:wrong", replySuperseded},
		"422": {"c2", "", replyRejected},
	} {
		if out, code := r.tell(c.id, d.DecisionID, c.digest); code != contract.ExitRefused || out.Reply.Outcome != c.outcome {
			t.Fatalf("%s: %+v", name, out.Reply)
		}
		if now := r.job().Revision; now != before {
			t.Errorf("%s: a refused send changed the job", name)
		}
		r.stillBlocked(name, d, "not_sent")
	}
	// So do a refused answer and an ordinary write.
	expect(t, r.reply("a1", d, "approve", ""), replySuperseded, reasonChanged)
	r.stillBlocked("refused answer", d, "not_sent")
	r.set(map[string]any{"size": "small"})
	r.stillBlocked("ordinary write", d, "not_sent")
	r.run(map[string]any{"op": "resume"})
	r.stillBlocked("resume", d, "not_sent")
	if got := r.gate("build"); got.Decision != gateRefuse {
		t.Fatal(got)
	}

	// Sent, then picked up.
	if _, code := r.tell("c3", d.DecisionID, digest); code != contract.ExitOK {
		t.Fatal(code)
	}
	r.stillBlocked("sent", d, "sent")
	r.set(map[string]any{"size": "medium"})
	r.stillBlocked("sent, ordinary write", d, "sent")
	r.run(map[string]any{"op": "resume"})
	r.stillBlocked("picked up", d, "picked_up")
	expect(t, r.reply("a2", d, "approve", ""), replySuperseded, reasonChanged)

	// Published again: the new one takes its place.
	next := r.publish("plan_confirmation")
	if v := r.read().Jobs[0]; len(v.Blocked) != 0 || len(v.Pending) != 1 || v.Pending[0].DecisionID != next.DecisionID || v.NextAction.Name != "confirm_plan" {
		t.Fatalf("%+v %+v", v.Blocked, v.NextAction)
	}
	expect(t, r.reply("a3", d, "approve", ""), replySuperseded, reasonChanged)
	expect(t, r.reply("a4", next, "approve", ""), replyRecorded, "")
}

// The file put back and published again is the same decision, and the notice
// about it is over.
func TestBlockEndsWhenTheFileIsRestored(t *testing.T) {
	r, d := changedPlan(t)
	r.told("c1")
	r.run(map[string]any{"op": "resume"})
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan v1\n")
	again := r.publish("plan_confirmation")
	v := r.read().Jobs[0]
	if again.DecisionID != d.DecisionID || len(v.Blocked) != 0 || len(v.Pending) != 1 || v.NextAction.Name != "confirm_plan" {
		t.Fatalf("%+v", v)
	}
}

func TestBlockEndsWithTheNeedForIt(t *testing.T) {
	for _, stage := range []string{"plan", "abandoned"} {
		for _, sent := range []bool{false, true} {
			r, d := changedPlan(t)
			if sent {
				r.told("c1")
			}
			fields := map[string]any{"stage": stage}
			if stage == "abandoned" {
				fields["abandonReason"] = "No longer needed"
			}
			r.set(fields)
			if v := r.read().Jobs[0]; len(v.Blocked) != 0 || len(v.Pending) != 0 {
				t.Errorf("%s sent=%v: %+v", stage, sent, v.Blocked)
			}
			out := r.run(map[string]any{"op": "resume"})
			if slices.ContainsFunc(out.UserInput, func(u userInput) bool { return u.Kind == kindRepair }) || out.NextAction.Name == "respond_to_feedback" {
				t.Errorf("%s: %+v %+v", stage, out.UserInput, out.NextAction)
			}
			expect(t, r.reply("a1", d, "approve", ""), replySuperseded, reasonChanged)
		}
	}
	// A closed job asks for nothing that was about its work before.
	r := newFactory(t)
	r.create("awaiting-spec")
	r.publish("spec_confirmation")
	r.question("q1", nil)
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
	if v := r.read().Jobs[0]; len(v.Blocked) != 0 || len(v.Pending) != 0 {
		t.Fatalf("%+v %+v", v.Blocked, v.Pending)
	}
}

// A question about a file that changed is still unanswered.
func TestBlockOfAChangedQuestionStays(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	d := r.run(map[string]any{"op": "publish", "incarnation": r.job().Incarnation, "decision": map[string]any{"kind": "question",
		"subjectID": "q1", "prompt": "?", "selection": "one", "path": "docs/f/spec.md", "choices": []any{map[string]any{"id": "a", "label": "A"}}}}).Decision
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	r.set(map[string]any{"size": "small"})
	if b := r.theBlocked(); b.DecisionID != d.DecisionID || b.Reason != reasonChanged {
		t.Fatalf("%+v", b)
	}
	expect(t, r.reply("a1", d, "a", ""), replySuperseded, reasonChanged)
}

// One rule for every stage: a job that waits for its user shows something
// pending or blocked, and one that does not wait shows no such notice.
func TestEveryStageThatWaitsForTheUserShowsIt(t *testing.T) {
	later(t, 0)
	soon := userStepGrace
	userStepGrace = -time.Hour // as if some time had passed since the last write
	defer func() { userStepGrace = soon }()
	missing := func(kind string) string { return "not_published " + kind }
	atPlan := func(r *frig) {
		r.create("awaiting-spec")
		r.approve("s1", "spec_confirmation")
		r.set(map[string]any{"stage": "awaiting-plan"})
	}
	// The user's reply to a decision, and what the agent did about it since.
	publish := func(r *frig, kind string) *decision {
		if kind == kindStuck {
			return r.publishReq(map[string]any{"kind": kind, "prompt": "no"}).Decision
		}
		return r.publish(kind)
	}
	respond := func(r *frig, d *decision) {
		r.run(map[string]any{"op": "respond", "incarnation": r.job().Incarnation, "decisionID": d.DecisionID, "response": "done"})
	}
	type row = struct {
		do   func(r *frig)
		want string // what the app shows, or "" when nothing is the user's
	}
	rows := map[string]row{}
	for _, w := range []struct {
		stage, kind string
		reach       func(r *frig)
	}{
		{"awaiting-spec", kindSpec, func(r *frig) { r.create("awaiting-spec") }},
		{"awaiting-plan", kindPlan, atPlan},
		{"awaiting-human", kindApproval, func(r *frig) { r.complete() }},
		{"needs-human", kindStuck, func(r *frig) { r.create("build"); r.set(map[string]any{"stage": "needs-human"}) }},
		{"merged", kindAcceptance, func(r *frig) { r.mergedJob() }},
	} {
		for _, selected := range []string{"", answerChanges} {
			if selected != "" && w.kind == kindStuck {
				continue // offers no such choice
			}
			ask := func(r *frig) *decision {
				w.reach(r)
				d := publish(r, w.kind)
				r.answerFromBrowser("u1", d, selected, "please")
				return d
			}
			name, after := w.stage+" feedback", missing(w.kind)
			if selected != "" {
				name = w.stage + " changes"
				if w.kind == kindAcceptance {
					after = "" // of merged work: only recorded
				}
			}
			rows[name] = row{func(r *frig) { ask(r) }, ""}
			// The agent sets the stage again once it is ready to ask.
			rows[name+", back"] = row{func(r *frig) { ask(r); r.set(map[string]any{"stage": w.stage}) }, after}
			rows[name+", responded, back"] = row{func(r *frig) { respond(r, ask(r)); r.set(map[string]any{"stage": w.stage}) }, after}
			// Responded and still revising: see TestRevisionMayTakeLonger.
			still := ""
			if w.kind == kindAcceptance {
				still = after // there is nothing to revise
			}
			rows[name+", responded"] = row{func(r *frig) { respond(r, ask(r)) }, still}
			rows[name+", asked again"] = row{func(r *frig) {
				respond(r, ask(r))
				r.set(map[string]any{"stage": w.stage})
				publish(r, w.kind)
			}, "pending " + w.kind}
		}
	}
	for name, c := range map[string]row{
		"spec":                    {func(r *frig) { r.create("spec") }, ""},
		"awaiting-spec":           {func(r *frig) { r.create("awaiting-spec") }, missing("spec_confirmation")},
		"awaiting-spec published": {func(r *frig) { r.create("awaiting-spec"); r.publish("spec_confirmation") }, "pending spec_confirmation"},
		"awaiting-spec confirmed": {func(r *frig) { r.create("awaiting-spec"); r.approve("s1", "spec_confirmation") }, ""},
		"awaiting-spec changes asked": {func(r *frig) {
			r.create("awaiting-spec")
			r.reply("s1", r.publish("spec_confirmation"), answerChanges, "please")
		}, ""},
		"awaiting-spec edited after": {func(r *frig) {
			r.create("awaiting-spec")
			r.approve("s1", "spec_confirmation")
			write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
			r.set(map[string]any{"stage": "awaiting-spec"})
		}, missing("spec_confirmation")},
		"plan":          {func(r *frig) { atPlan(r); r.set(map[string]any{"stage": "plan"}) }, ""},
		"awaiting-plan": {atPlan, missing("plan_confirmation")},
		"awaiting-plan changed": {func(r *frig) {
			atPlan(r)
			r.publish("plan_confirmation")
			write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan v2\n")
			r.set(map[string]any{"size": "small"})
		}, "changed_subject plan_confirmation"},
		"awaiting-plan edited after": {func(r *frig) {
			atPlan(r)
			r.approve("p1", "plan_confirmation")
			write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan v2\n")
			r.set(map[string]any{"stage": "awaiting-plan"})
		}, missing("plan_confirmation")},
		"build":                   {func(r *frig) { r.create("build") }, ""},
		"review":                  {func(r *frig) { r.create("review") }, ""},
		"awaiting-human":          {func(r *frig) { r.complete() }, missing("approval")},
		"awaiting-human approved": {func(r *frig) { r.complete(); r.approve("a1", "approval") }, ""},
		"needs-human":             {func(r *frig) { r.create("build"); r.set(map[string]any{"stage": "needs-human"}) }, missing("stuck")},
		"needs-human left": {func(r *frig) {
			r.create("build")
			r.set(map[string]any{"stage": "needs-human"})
			d := r.run(map[string]any{"op": "publish", "incarnation": r.job().Incarnation, "decision": map[string]any{"kind": "stuck", "prompt": "no"}}).Decision
			r.answerFromBrowser("l1", d, answerLeave, "")
		}, "pending stuck"},
		"needs-human again": {func(r *frig) {
			r.create("build")
			r.set(map[string]any{"stage": "needs-human"})
			d := r.run(map[string]any{"op": "publish", "incarnation": r.job().Incarnation, "decision": map[string]any{"kind": "stuck", "prompt": "no"}}).Decision
			r.answerFromBrowser("l1", d, answerRetry, "")
			r.set(map[string]any{"stage": "build"})
			r.set(map[string]any{"stage": "needs-human"})
		}, missing("stuck")},
		"merged":           {func(r *frig) { r.mergedJob() }, missing("acceptance")},
		"merged published": {func(r *frig) { r.mergedJob(); r.publish("acceptance") }, "pending acceptance"},
		"merged accepted": {func(r *frig) {
			r.mergedJob()
			r.answerFromBrowser("x1", r.publish("acceptance"), answerAccept, "")
		}, ""},
		"abandoned": {func(r *frig) {
			r.create("spec")
			r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
		}, ""},
		"needs-human after an old request": {func(r *frig) {
			r.create("build")
			r.set(map[string]any{"stage": "needs-human"})
			r.answerFromBrowser("l0", publish(r, kindStuck), "", "why?")
			r.answerFromBrowser("l1", publish(r, kindStuck), answerRetry, "")
			r.set(map[string]any{"stage": "build"})
			r.set(map[string]any{"stage": "needs-human"})
		}, missing("stuck")},
	} {
		rows[name] = c
	}
	for name, c := range rows {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t)
			c.do(r)
			var got []string
			v := r.read().Jobs[0]
			for _, p := range v.Pending {
				got = append(got, "pending "+p.Kind)
			}
			for _, b := range v.Blocked {
				got = append(got, b.Reason+" "+b.Kind)
				if !strings.Contains(b.Repair, "ublish "+b.Kind) || (b.Reason == reasonUnpublished && (b.Notice.Deliverable || b.Notice.Digest != "")) {
					t.Errorf("%+v", b)
				}
			}
			slices.Sort(got)
			if strings.Join(got, ",") != c.want {
				t.Errorf("%q, want %q (next %+v)", got, c.want, v.NextAction)
			}
		})
	}
	// An agent between setting the stage and publishing is not reported.
	userStepGrace = soon
	r := newFactory(t)
	r.create("awaiting-spec")
	if v := r.read().Jobs[0]; len(v.Blocked) != 0 {
		t.Fatalf("%+v", v.Blocked)
	}
}

// A response comes before the revision, so a job that has not come back to its
// stage gets longer, but not for ever.
func TestRevisionMayTakeLonger(t *testing.T) {
	soon, long := userStepGrace, revisionGrace
	defer func() { userStepGrace, revisionGrace = soon, long }()
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	r.answerFromBrowser("s1", d, "", "please")
	userStepGrace, revisionGrace = -time.Hour, -time.Hour
	if v := r.read().Jobs[0]; len(v.Blocked) != 0 {
		t.Fatalf("the request is still open: %+v", v.Blocked)
	}
	r.run(map[string]any{"op": "respond", "incarnation": r.job().Incarnation, "decisionID": d.DecisionID, "response": "will do"})
	revisionGrace = long
	if v := r.read().Jobs[0]; len(v.Blocked) != 0 {
		t.Fatalf("still revising: %+v", v.Blocked)
	}
	revisionGrace = -time.Hour
	if b := r.theBlocked(); b.Reason != reasonUnpublished || b.Kind != kindSpec {
		t.Fatalf("%+v", b)
	}
}

// How long the agent has had counts from its response, or from when it set the
// stage: nothing else it writes starts that again.
func TestUnpublishedCountsFromItsEvent(t *testing.T) {
	respond := func(r *frig, d *decision) {
		r.run(map[string]any{"op": "respond", "incarnation": r.job().Incarnation, "decisionID": d.DecisionID, "response": "will do"})
	}
	asked := func(r *frig) *decision {
		r.create("awaiting-spec")
		d := r.publish("spec_confirmation")
		r.answerFromBrowser("s1", d, "", "please")
		return d
	}
	for name, c := range map[string]struct {
		do    func(r *frig)
		grace *time.Duration
		kind  string
	}{
		"created":   {func(r *frig) { r.create("awaiting-spec") }, &userStepGrace, kindSpec},
		"reached":   {func(r *frig) { r.create("build"); r.set(map[string]any{"stage": "needs-human"}) }, &userStepGrace, kindStuck},
		"merged":    {func(r *frig) { r.mergedJob() }, &userStepGrace, kindAcceptance},
		"responded": {func(r *frig) { respond(r, asked(r)) }, &revisionGrace, kindSpec},
		"responded, back": {func(r *frig) {
			respond(r, asked(r))
			r.set(map[string]any{"stage": "awaiting-spec"})
		}, &userStepGrace, kindSpec},
		"back, responded": {func(r *frig) {
			d := asked(r)
			r.set(map[string]any{"stage": "awaiting-spec"})
			respond(r, d)
		}, &userStepGrace, kindSpec},
	} {
		for _, old := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s old=%v", name, old), func(t *testing.T) {
				r := newFactory(t)
				c.do(r)
				if old { // written before the time was recorded
					r.edit(func(j *state.Job) { delete(j.Attributes, attrStepSince) })
				}
				was := *c.grace
				t.Cleanup(func() { *c.grace = was })
				at := r.job().UpdatedAt
				time.Sleep(1100 * time.Millisecond)
				r.set(map[string]any{"size": "small"})
				*c.grace = time.Since(at) - 500*time.Millisecond
				b := r.theBlocked()
				if b.Reason != reasonUnpublished || b.Kind != c.kind {
					t.Fatalf("%+v", b)
				}
				if since, err := time.Parse(time.RFC3339, b.PublishedAt); err != nil || since.After(at) {
					t.Errorf("since %s, the event was at %s", b.PublishedAt, at)
				}
				// Setting the stage again does start it.
				if c.kind != kindAcceptance {
					*c.grace, userStepGrace = was, time.Minute
					r.set(map[string]any{"stage": r.job().State})
					if v := r.read().Jobs[0]; len(v.Blocked) != 0 {
						t.Errorf("set again: %+v", v.Blocked)
					}
				}
			})
		}
	}
}
