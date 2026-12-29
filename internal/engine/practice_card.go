package engine

import (
	"errors"
	"fmt"
	"maps"
	"time"
)

// ExerciseCard is a prepared message available only in the paired view.
type ExerciseCard struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Text     string `json:"text"`
	Question string `json:"question,omitempty"`
}

type cardEvent struct {
	card             ExerciseCard
	at               time.Time
	deliveryOrder    int
	deliveryLook     int // last attempt's pre-send snapshot; frozen on success
	look             practiceLook
	plan             practiceGate
	job, incarnation string
	sent             bool
}

var ErrExerciseCard = errors.New("this prepared answer is no longer available")

func (e *Exercise) prepared() []ExerciseCard {
	n := lowerFirst(e.prompt.Name)
	switch e.tier {
	case 0:
		return []ExerciseCard{{ID: "intake", Label: "Send shop details", Text: "I’m the only user. Keep it local and start with tracking " + n +
			"; add summaries in a later phase. Please propose a roadmap and ask me to choose the first slice. I prefer tracking first; that is not approval to start building."}}
	case 2:
		return []ExerciseCard{{ID: "status", Label: "Send status rule", Text: "Exclude cancelled orders for that date."}}
	case 3:
		return []ExerciseCard{
			{ID: "dispatch", Label: "Send dispatch details", Text: "Focus on the " + n + " queue. Flag orders still waiting at 24 hours and sort the late orders oldest first."},
			{ID: "amendment", Label: "Send changed rule", Text: "Change the lateness rule to 12 hours instead of 24. Keep the queue and sorting rule. Revise the affected documents and ask for fresh approvals before building."},
		}
	}
	return nil
}

func (e *Exercise) cards(open *ExerciseDecision) []ExerciseCard {
	out := []ExerciseCard{}
	for _, c := range e.prepared() {
		if used, ok := e.run.Cards[c.ID]; ok {
			if !used.sent && (used.card.Question == "" || used.card.Question == e.question) {
				out = append(out, used.card)
			}
			continue
		}
		if c.ID == "amendment" {
			f := e.run.Factory
			if open != nil || e.question != "" || !f.Plan.signed || f.Plan.id != f.firstPlan {
				continue
			}
		} else {
			if e.question == "" {
				continue
			}
			c.Question = e.question
		}
		out = append(out, c)
	}
	return out
}

// UseCard freezes the evidence before handing the prepared text to the server.
// A retry can only return the same message, never take a later snapshot.
func (e *Exercise) UseCard(id string) (ExerciseCard, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := e.ready(); err != nil {
		return ExerciseCard{}, err
	}
	if err := e.see(); err != nil {
		return ExerciseCard{}, err
	}
	open := e.records()
	if e.run.Blind {
		return ExerciseCard{}, fmt.Errorf("%w: the project or its records couldn't be read", ErrExerciseCard)
	}
	for _, c := range e.cards(open) {
		if c.ID == id {
			event, recorded := e.run.Cards[id]
			if !recorded {
				before := e.run.last()
				after, err := practiceTree(e.Project())
				if err != nil {
					return ExerciseCard{}, err
				}
				if !e.holds(e.Project()) || !maps.Equal(before.Files, after) {
					return ExerciseCard{}, ErrExerciseCard
				}
				f := e.run.Factory
				event = cardEvent{card: c, at: e.now(), look: before, plan: f.Plan,
					job: f.job, incarnation: f.incarnation}
			}
			event.deliveryLook = len(e.run.Looks) - 1
			e.run.Cards[id] = event
			return c, nil
		}
	}
	return ExerciseCard{}, ErrExerciseCard
}

// CardSent confirms the server delivered the already-recorded message.
func (e *Exercise) CardSent(id string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if c, ok := e.run.Cards[id]; ok && !e.over && !c.sent {
		c.sent = true
		c.deliveryOrder = len(e.answerOrder)
		e.run.Cards[id] = c
	}
}
