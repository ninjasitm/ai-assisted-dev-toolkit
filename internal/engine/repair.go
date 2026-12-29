package engine

// A decision that cannot be answered, or shown, has to be repaired by the agent.
// The user can send it the notice the app shows. That is recorded as an entry of
// its own next to the decision, so it is delivered like any answer but decides
// nothing: no gate knows its kind, and the decision stays open.

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// errNotSent leaves the record as it is: a refused notice is no event of the job.
var errNotSent = errors.New("the notice was not sent")

const (
	kindRepair = "repair"
	reasonSent = "already_sent"
)

// NoticeView is what the app needs to send a repair text, and what became of it.
type NoticeView struct {
	// Digest names the text shown; the app sends it back, never the text.
	Digest string `json:"digest"`
	Status string `json:"status"` // not_sent, sent or picked_up
	// Deliverable says somebody can receive it now: an agent waiting for this
	// decision, or, with no agent waiting, the session that asked. Sent without
	// that, it waits for the next resume.
	Deliverable bool   `json:"deliverable"`
	SentAt      string `json:"sentAt,omitempty"`
	PickedUpAt  string `json:"pickedUpAt,omitempty"`
}

// FileRepairView is the text for one input the page cannot show.
type FileRepairView struct {
	InputID string `json:"inputID"`
	Repair  string `json:"repair"`
	NoticeView
}

func republish(first string, j state.Job, d decision) string {
	return first + " and republish " + d.Kind + " for " + j.ID + "."
}

func repairDigest(d decision, text string) string {
	raw, _ := json.Marshal([]string{kindRepair, d.Incarnation, d.DecisionID, d.ContentDigest, text})
	return contract.Digest(raw)
}

// stuckOn says whether d can be answered: neither an error nor an unmet need.
func (f *factoryRun) stuckOn(j state.Job, list []decision, d decision) (s subjectNow, err error, unmet string) {
	if s, err = f.current(j, list, d); err == nil {
		unmet = f.unmet(j, list, d)
	}
	return s, err, unmet
}

// repairs are the texts that can be sent about d now: the one it is blocked by,
// or one for each file it is about.
func (f *factoryRun) repairs(j state.Job, list []decision, d decision) (out []string) {
	if _, err, unmet := f.stuckOn(j, list, d); err != nil || unmet != "" {
		return []string{f.blocked(j, d, err, unmet).Repair}
	}
	return fileRepairs(j, d)
}

func fileRepairs(j state.Job, d decision) (out []string) {
	for _, in := range d.Inputs {
		out = append(out, republish("Restore or update "+in.Name, j, d))
	}
	return out
}

// noticeOf returns the index of a notice about the decision that match accepts.
func noticeOf(list []decision, decisionID string, match func(decision) bool) int {
	return slices.IndexFunc(list, func(n decision) bool {
		return n.Kind == kindRepair && n.Repairs == decisionID && n.Status == statusRecorded && match(n)
	})
}

func always(decision) bool { return true }

func unread(n decision) bool { return n.PickedUpAt == "" }

// notify judges a request to send a repair text, and adds it to the record.
func (f *factoryRun) notify(j state.Job, list []decision, d *decision, entry *auditEntry, now time.Time) ([]decision, error) {
	refused := func(outcome, reason string) ([]decision, error) {
		entry.Outcome, entry.Reason = outcome, reason
		return list, nil
	}
	if outcome, reason := f.addressed(j, d); outcome != "" {
		return refused(outcome, reason)
	}
	texts := f.repairs(j, list, *d)
	i := slices.IndexFunc(texts, func(text string) bool { return repairDigest(*d, text) == f.req.ViewedDigest })
	if i < 0 {
		return refused(replySuperseded, reasonChanged)
	}
	if noticeOf(list, d.DecisionID, func(n decision) bool { return n.Answer.Feedback == texts[i] }) >= 0 {
		return refused(replySuperseded, reasonSent)
	}
	id, err := newID()
	if err != nil {
		return list, err
	}
	entry.Outcome = replyFeedback
	return append(list, decision{DecisionID: id, Kind: kindRepair, Repairs: d.DecisionID, Repository: d.Repository, JobID: d.JobID,
		Incarnation: d.Incarnation, SubjectID: d.SubjectID, SubjectRevision: d.SubjectRevision, PublishedAt: now.Format(time.RFC3339),
		Status: statusRecorded, Answer: &answerBody{Feedback: texts[i]}, HasFeedback: true, Receipt: entry.result()}), nil
}

// settleRepairs drops an unread notice once its decision is over. It reports
// whether the agent still owes what one asks for.
func settleRepairs(list []decision) (owed bool) {
	for i := range list {
		n := &list[i]
		if n.Kind != kindRepair || n.Status != statusRecorded {
			continue
		}
		if slices.ContainsFunc(list, func(d decision) bool { return d.DecisionID == n.Repairs && d.Status == statusPending }) {
			owed = true
		} else if unread(*n) {
			n.Status = statusSuperseded
		}
	}
	return owed
}

// notice describes text as a notice about list[i].
func (f *factoryRun) notice(j state.Job, list []decision, i int, text string, deliverable bool) NoticeView {
	out := NoticeView{Digest: repairDigest(list[i], text), Status: "not_sent", Deliverable: deliverable}
	if n := noticeOf(list, list[i].DecisionID, func(n decision) bool { return n.Answer.Feedback == text }); n >= 0 {
		out.Status, out.SentAt, out.PickedUpAt = "sent", list[n].Receipt.Timestamp, list[n].PickedUpAt
		if !unread(list[n]) {
			out.Status = "picked_up"
		}
	}
	return out
}

// reachable reports that somebody could receive something about list[i] now.
func (f *factoryRun) reachable(j state.Job, list []decision, i int, seen DeliveryView) bool {
	switch seen.Receiver {
	case "waiting":
		// A wait for other decisions never gets it, and keeps a session from it.
		return waiterHeld(f.cellDir(j, list[i].DecisionID))
	case "session":
	default:
		return false
	}
	owner, err := f.owner(j, list, i)
	return err == nil && owner != "" && f.sessionSeen(j, strings.TrimPrefix(contract.Digest([]byte(owner)), "sha256:")) != ""
}

// sessionSeen is when a session last reported that it can receive, if that still
// says anything.
func (f *factoryRun) sessionSeen(j state.Job, name string) string {
	data, err := readPrivate(f.stateDir, filepath.Join(indexPath(f.stateDir, j.Incarnation)+".sessions", name), 64)
	at, timeErr := time.Parse(time.RFC3339, string(data))
	if err != nil || timeErr != nil || time.Since(at) >= sessionFresh {
		return ""
	}
	return string(data)
}

func (f *factoryRun) sessionsSeen(j state.Job) (newest string) {
	entries, _ := listPrivate(f.stateDir, indexPath(f.stateDir, j.Incarnation)+".sessions")
	for _, e := range entries {
		newest = max(newest, f.sessionSeen(j, e.Name()))
	}
	return newest
}
