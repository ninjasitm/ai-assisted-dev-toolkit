package engine

// What a job waits for its user to do, from its stage. Both rules here rest on
// it: a decision stays open while the job needs it, and a job that needs one
// nobody published says so.

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const reasonUnpublished = "not_published"

// userStepGrace is how long an agent may take between reaching a stage and
// publishing its decision before the app calls that missing.
var userStepGrace = time.Minute

// revisionGrace is the same for an agent that responded to a request and has not
// come back to the stage: the response comes before the revision.
var revisionGrace = 30 * time.Minute

// userStep is the kind of decision the job's stage waits for, or "". A preview
// is the agent's to go on with.
func userStep(j state.Job) string {
	switch j.State {
	case "awaiting-spec":
		return kindSpec
	case "awaiting-plan":
		return kindPlan
	case "awaiting-human":
		return kindApproval
	case "needs-human":
		if text(j.Factory, "substate") != "preview" {
			return kindStuck
		}
	case "merged":
		if j.Completion == contract.CompletionComplete && j.Acceptance != contract.AcceptanceAccepted {
			return kindAcceptance
		}
	}
	return ""
}

// attrStepSince is when the agent's time to publish what userStep names began:
// when it set that stage, or answered a request about it.
const attrStepSince = "factory.user_step_since"

func startStep(j *state.Job, at time.Time) {
	if j.Attributes == nil {
		j.Attributes = map[string]string{}
	}
	j.Attributes[attrStepSince] = at.UTC().Format(time.RFC3339Nano)
}

// stepSince falls back on the last write for a job that recorded no time.
func stepSince(j state.Job) time.Time {
	if at, err := time.Parse(time.RFC3339Nano, j.Attributes[attrStepSince]); err == nil {
		return at
	}
	return j.UpdatedAt
}

// followStep keeps that time with the step, which was `was` before this write.
func followStep(j *state.Job, was string) {
	switch now := userStep(*j); {
	case now == "":
		delete(j.Attributes, attrStepSince)
	case now != was:
		startStep(j, time.Now())
	default: // a job from before this was recorded keeps its last write's time
		startStep(j, stepSince(*j))
	}
}

// responded starts the agent's time again when it answered the newest request
// about the user step and has not set the stage since.
func responded(j *state.Job, list []decision, id string) {
	if d, ok := latest(list, userStep(*j)); ok && d.DecisionID == id && !d.Returned {
		startStep(j, time.Now())
	}
}

// returned ends the agent's turn on the newest request about the user step the
// update just set, also when the stage was that already.
func (f *factoryRun) returned(j *state.Job) {
	kind := userStep(*j)
	_, stage := f.req.Set["stage"]
	_, substate := f.req.Set["substate"]
	if kind == "" || !(stage || substate || slices.Contains(f.req.Unset, "substate")) {
		return
	}
	startStep(j, time.Now())
	list := readDecisions(*j)
	d, ok := latest(list, kind)
	if !ok || !d.isRequest() || d.Returned {
		return
	}
	list[slices.IndexFunc(list, func(p decision) bool { return p.DecisionID == d.DecisionID })].Returned = true
	writeDecisions(j, list)
}

// needs reports that the job still has a use for the unanswered decision d.
func needs(j state.Job, d decision) bool {
	switch d.Kind {
	case kindQuestion:
		return !closedStage(j.State)
	case kindApproval:
		return j.State == "awaiting-human" || (j.State == "needs-human" && text(j.Factory, "substate") == "preview")
	case kindAcceptance:
		return j.Completion == contract.CompletionComplete && j.State != "abandoned"
	}
	return userStep(j) == d.Kind
}

// retire reports that the unanswered decision d is over: the job closed, or no
// longer needs it and what it was about changed. One the job needs stays, though
// it cannot be answered once its subject changed, until it is published again.
func retire(j state.Job, d decision, changed bool) bool {
	if needs(j, d) {
		return false
	}
	// A merged job may still ask something.
	return changed || (closedStage(j.State) && !(d.Kind == kindQuestion && j.State == "merged"))
}

// unpublished is what the job waits for without anybody having asked the user:
// the agent stopped before it published, or what was answered changed since.
func (f *factoryRun) unpublished(j state.Job, list []decision) (out BlockedView, missing bool) {
	kind := userStep(j)
	if kind == "" {
		return out, false
	}
	for _, d := range list {
		if d.Kind == kind && d.Status == statusPending {
			return out, false
		}
	}
	d, answered := latest(list, kind)
	grace := userStepGrace
	if answered && d.isRequest() {
		switch {
		case kind == kindAcceptance && d.selected(effectChanges) && !d.Stale:
			return out, false // only recorded: nobody is asked again
		case d.Returned:
		case d.Response == "": // the agent's turn
			return out, false
		case kind != kindAcceptance: // merged work is not revised
			grace = revisionGrace
		}
	}
	since := stepSince(j)
	if time.Since(since) < grace {
		return out, false
	}
	switch {
	case kind == kindStuck:
		if retried(j, list) {
			return out, false
		}
	case kind == kindApproval && f.auto(j):
		var a approverRecord
		if json.Unmarshal(j.Factory[autoApprovalKey], &a) == nil && a.Verdict == "APPROVE" {
			return out, false
		}
		fallthrough
	default:
		if _, err := f.confirmed(j, list, kind); err == nil {
			return out, false
		}
	}
	out = BlockedView{Kind: kind, PublishedAt: since.UTC().Format(time.RFC3339), Reason: reasonUnpublished,
		Repair: "Publish " + kind + " for " + j.ID + ".", Notice: NoticeView{Status: "not_sent"}}
	if need := f.unmet(j, list, decision{Kind: kind}); need != "" {
		out.Repair = need + " Then publish " + kind + " for " + j.ID + "."
	}
	return out, true
}
