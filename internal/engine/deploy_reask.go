package engine

import (
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const terminalReask = "\x00" // cannot occur in a harness session environment variable

// reuseDeployAsk returns words for an exact question, not deployment authority.
// The caller holds the publish lock and has already validated the question.
func (f *factoryRun) reuseDeployAsk(c consents, req deployInput, q deployQuestion) (map[string]any, error) {
	var latest, pending *deployAnswer
	var choice string
	var answeredAt time.Time
	withdrawn := c.deployHoldSince(req.Environment)
	if c.Run != nil && c.Run.Store == f.runStore() && c.Run.Withdrawn[req.Environment].After(withdrawn) {
		withdrawn = c.Run.Withdrawn[req.Environment]
	}
	for i := range c.Answers {
		a := &c.Answers[i]
		if a.Environment != req.Environment {
			continue
		}
		exact := a.ID == q.ID && a.Commit == req.Commit
		answer, at, err := f.readDeployReply(*a, true)
		if err != nil {
			if exact && a.Job == req.Job {
				return nil, err
			}
			continue
		}
		if !exact || a.Decision != "" && answer == "hold" && a.Job != req.Job && f.unreadableReaskJob(a.Job) {
			if answer == "hold" && at.After(withdrawn) {
				withdrawn = at
			}
			continue
		}
		if answer != "" && !at.Before(answeredAt) {
			latest, choice, answeredAt = a, answer, at
		} else if answer == "" && a.Decision != "" && (pending == nil || !a.At.Before(pending.At)) {
			pending = a
		}
	}
	if err := f.repo.gitFailure(); err != nil {
		return nil, err
	}
	if latest != nil && (choice == "hold" || answeredAt.After(time.Now().Add(-7*24*time.Hour))) &&
		(!deployYes(choice) || answeredAt.After(withdrawn)) {
		words := latest.Words
		var receivedBy string
		if latest.Decision != "" {
			var err error
			words, receivedBy, err = f.recoverDeployReply(*latest, choice)
			if err != nil {
				if latest.Job != req.Job && f.unreadableReaskJob(latest.Job) {
					return nil, nil
				}
				return nil, err
			}
		}
		out := map[string]any{"question": q, "choice": choice, "words": words}
		if receivedBy == terminalReask {
			out["delivery"] = "already received by the terminal"
		} else if receivedBy != "" {
			out["delivery"] = "already received by chat " + receivedBy
		}
		return out, nil
	}
	if pending != nil {
		j, list, i, err := f.reaskDecision(*pending)
		if err != nil {
			if pending.Job != req.Job {
				return nil, nil
			}
			return nil, err
		}
		if i >= 0 && list[i].Status == statusRecorded {
			return nil, waiting("answer_changed", "the question was answered; ask again")
		}
		if i >= 0 && list[i].Status == statusPending {
			if _, err := f.current(j, list, list[i]); err != nil {
				return nil, f.repo.gitFailure()
			}
			if session := runSessionID(); session != "" {
				if _, err := f.change(j, pending.Decision, func(c *cell) bool {
					if c.Owner == session {
						return false
					}
					c.Owner = session
					return true
				}); err != nil {
					if pending.Job != req.Job && f.unreadableReaskJob(pending.Job) {
						return nil, nil
					}
					return nil, err
				}
			}
			return map[string]any{"question": q, "choice": "", "words": "",
				"job": factoryRef{j.ID, j.Incarnation, j.Revision}, "decision": list[i]}, nil
		}
	}
	return nil, nil
}

func (f *factoryRun) unreadableReaskJob(job string) bool {
	_, err := f.jobOf(job)
	return err != nil
}

// Check the live holder and retire the reply under the same lock used to
// write delivery cells. A waiter that read the old job rechecks under it.
func (f *factoryRun) recoverDeployReply(a deployAnswer, choice string) (words, receivedBy string, err error) {
	j, err := f.jobOf(a.Job)
	if err != nil {
		return "", "", err
	}
	session := runSessionID()
	if session == "" {
		session = terminalReask
	}
	err = f.privately(j, func() error {
		j, list, i, err := f.reaskDecision(a)
		if err != nil {
			return err
		}
		if i < 0 || list[i].Status != statusRecorded || list[i].Answer == nil ||
			!slices.Equal(list[i].Answer.Selected, []string{choice}) {
			return waiting("answer_changed", "the recorded answer changed; ask again")
		}
		d := list[i]
		owner, err := f.owner(j, list, i)
		if err != nil {
			return err
		}
		c, _, err := f.readCell(j, a.Decision)
		if err != nil {
			return err
		}
		holder := owner
		if c.Holder == heldBySession {
			holder = c.By
		}
		switch {
		case c.Holder == heldBySession && d.PickedUpAt == "" && time.Now().Before(c.Until), f.replying(j, a.Decision, c):
			if holder == "" {
				holder = "unknown"
			}
			recipient := "chat " + holder
			if holder == terminalReask {
				recipient = "the terminal"
			}
			return waiting("answer_in_delivery", fmt.Sprintf("The answer is being delivered to %s, ask again shortly.", recipient))
		case d.PickedUpAt != "":
			receivedBy = owner
			if d.ReaskedBy != "" {
				receivedBy = d.ReaskedBy
			}
		case c.Holder == heldByWait && !c.Open:
			receivedBy = holder
		default:
			list[i].ReaskedBy = session
		}
		if d.PickedUpAt == "" {
			_, err = f.store.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
				pickUp(list, i, time.Now())
				writeDecisions(n, list)
				return nil
			})
			if errors.Is(err, state.ErrConflict) {
				return waiting("answer_changed", "the recorded answer changed; ask again")
			}
			if err != nil {
				return err
			}
		}
		words = d.Answer.Feedback
		return nil
	})
	return words, receivedBy, err
}

func (f *factoryRun) reaskDecision(a deployAnswer) (state.Job, []decision, int, error) {
	j, err := f.jobOf(a.Job)
	if errors.Is(err, state.ErrNotFound) || err == nil && cleaned(j) {
		return j, nil, -1, nil
	}
	if err != nil {
		return j, nil, -1, err
	}
	list := readDecisions(j)
	i := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == a.Decision && d.SubjectID == a.ID })
	return j, list, i, nil
}
