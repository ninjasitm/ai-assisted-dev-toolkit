package state

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// EventKind is a local analytics event class (FR-10).
type EventKind string

const (
	EventSkillUsed           EventKind = "skill_used"           // Name: skill name
	EventReviewRound         EventKind = "review_round"         // Name: gate or lens; Round: round number
	EventFinding             EventKind = "finding"              // Name: stable finding ID; Round: review round
	EventVerificationFailure EventKind = "verification_failure" // Name: check ID; Round: attempt
	EventRework              EventKind = "rework"               // Name: contract.ReworkClass; Round: occurrence
)

func (k EventKind) valid() bool {
	switch k {
	case EventSkillUsed, EventReviewRound, EventFinding, EventVerificationFailure, EventRework:
		return true
	}
	return false
}

// Event is one analytics observation. Every field is an identifier or a
// number: there is deliberately no free-text field, so prompts, source,
// credentials and personal data cannot be recorded. Identity is
// (Kind, Job, Name, Round), except that skill events with Invocation use
// (Kind, Job, Invocation), so conflicting replays keep the first name.
type Event struct {
	Kind       EventKind `json:"kind"`
	Job        string    `json:"job,omitempty"`
	Name       string    `json:"name"`
	Round      int       `json:"round,omitempty"`
	Invocation string    `json:"invocation,omitempty"`
	// Incarnation tells apart two jobs that had the same id.
	Incarnation string `json:"incarnation,omitempty"`
}

// eventName has no slash, so a path is not a name.
var eventName = regexp.MustCompile(`^[a-z0-9][a-z0-9._:-]{0,79}$`)

// Validate enforces the identifier-only shape.
func (e Event) Validate() error {
	switch {
	case !e.Kind.valid():
		return fmt.Errorf("%w: event kind %q", ErrInvalid, e.Kind)
	case e.Job != "" && !ValidJobID(e.Job):
		return fmt.Errorf("%w: event job %q", ErrInvalid, e.Job)
	case !eventName.MatchString(e.Name):
		return fmt.Errorf("%w: event name must be an identifier matching %s", ErrInvalid, eventName)
	case e.Round < 0 || e.Round > 100000:
		return fmt.Errorf("%w: event round %d", ErrInvalid, e.Round)
	case e.Invocation != "" && (e.Kind != EventSkillUsed || e.Round != 0 || len(e.Invocation) != 64 || strings.Trim(e.Invocation, "0123456789abcdef") != ""):
		return fmt.Errorf("%w: invalid invocation", ErrInvalid)
	case e.Incarnation != "" && (e.Job == "" || !validIncarnation(e.Incarnation)):
		return fmt.Errorf("%w: event incarnation", ErrInvalid)
	case e.Kind == EventRework && !contract.ReworkClass(e.Name).Valid():
		return fmt.Errorf("%w: rework class %q", ErrInvalid, e.Name)
	}
	return nil
}

func (e Event) id() string {
	var b strings.Builder
	parts := []string{string(e.Kind), e.Job, e.Name, strconv.Itoa(e.Round)}
	if e.Invocation != "" {
		parts = []string{string(e.Kind), e.Job, e.Invocation}
	}
	if e.Incarnation != "" {
		parts = append(parts, e.Incarnation)
	}
	for _, s := range parts {
		b.WriteString(strconv.Itoa(len(s)))
		b.WriteByte(':')
		b.WriteString(s)
		b.WriteByte(';')
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

// DatedEvent is a recorded event and its UTC day.
type DatedEvent struct {
	Event
	Day string `json:"day"` // minimal temporal detail
}

// RecordEvent stores e, which happened during c, once. recorded is false when
// the identical event was already stored that day, its job was deleted, or
// collection is off or was switched or erased since. Nothing is ever
// transmitted.
func (s *Store) RecordEvent(c *Collection, e Event) (recorded bool, err error) {
	if err := e.Validate(); err != nil {
		return false, err
	}
	owner := e.Incarnation
	if owner == "" {
		owner = noJob
	}
	now := s.now()
	day := now.Format(dayLayout)
	recorded, err = c.add(context.Background(), settleWait, owner, DataFile{day, kindEvent, e.id()[:32]}, DatedEvent{e, day})
	return recorded, s.NoteMissed(now, err)
}

// Events returns the events among an owner's files, each once, on the first day
// it was recorded. unread counts the files that hold none.
func (c *Collection) Events(owner string, files []DataFile) (out []DatedEvent, unread int) {
	seen := map[string]bool{}
	for _, f := range files {
		if f.Kind != kindEvent || seen[f.ID] {
			continue
		}
		var e DatedEvent
		err := c.Read(owner, f, &e)
		if errors.Is(err, fs.ErrNotExist) {
			continue // dropped by maintenance since it was listed
		}
		if err != nil || e.Validate() != nil || e.id()[:32] != f.ID || e.Day != f.Day ||
			(e.Incarnation != owner && (e.Incarnation != "" || owner != noJob)) {
			unread++
			continue
		}
		seen[f.ID] = true
		out = append(out, e)
	}
	return out, unread
}

// Counter aggregates deduplicated events of one kind and name.
type Counter struct {
	Kind EventKind `json:"kind"`
	Name string    `json:"name"`
	// Count is the number of distinct events.
	Count int `json:"count"`
	// Jobs is the number of distinct jobs involved.
	Jobs int `json:"jobs"`
	// Recurring is true for a finding seen in more than one round or job.
	Recurring bool `json:"recurring,omitempty"`
}

// Summary is the local analytics report.
type Summary struct {
	// Enabled is false while collection is off; nothing is counted then.
	Enabled  bool      `json:"enabled"`
	Counters []Counter `json:"counters"`
	// Corrupt counts files that failed to decode and were excluded.
	Corrupt int `json:"corrupt,omitempty"`
}

// Summarize aggregates all recorded events, optionally limited to one job.
// Counters are sorted by kind then name.
func (s *Store) Summarize(job string) (Summary, error) {
	c, err := s.Collection()
	if err != nil {
		return Summary{}, nil
	}
	sum := Summary{Enabled: true}
	owners, err := c.owners()
	if err != nil {
		return Summary{}, fmt.Errorf("state: analytics: %w", err)
	}
	type key struct {
		kind EventKind
		name string
	}
	counts := map[key]*Counter{}
	jobs := map[key]map[string]bool{}
	for _, owner := range owners {
		files, _, err := c.Files(owner)
		if err != nil {
			return Summary{}, fmt.Errorf("state: analytics: %w", err)
		}
		events, unread := c.Events(owner, files)
		sum.Corrupt += unread
		for _, e := range events {
			if job != "" && e.Job != job {
				continue
			}
			k := key{e.Kind, e.Name}
			if counts[k] == nil {
				counts[k], jobs[k] = &Counter{Kind: k.kind, Name: k.name}, map[string]bool{}
			}
			counts[k].Count++
			jobs[k][e.Job] = true
		}
	}
	if c.Check() != nil { // erased or turned off while it was read
		return Summary{Enabled: s.AnalyticsOn()}, nil
	}
	for k, c := range counts {
		c.Jobs = len(jobs[k])
		if jobs[k][""] {
			c.Jobs-- // events without a job are not a job
		}
		c.Recurring = k.kind == EventFinding && c.Count > 1
		sum.Counters = append(sum.Counters, *c)
	}
	sort.Slice(sum.Counters, func(i, j int) bool {
		a, b := sum.Counters[i], sum.Counters[j]
		if a.Kind != b.Kind {
			return a.Kind < b.Kind
		}
		return a.Name < b.Name
	})
	return sum, nil
}
