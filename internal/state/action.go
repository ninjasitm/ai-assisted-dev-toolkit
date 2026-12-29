package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
	"time"
	"unicode"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// ActionStatus is the journal state of one action.
//
//	intended ──Begin──▶ in_flight ──Complete──▶ succeeded (terminal)
//	   ▲                   │  ├──Fail(retryable)──▶ failed_retryable ──Begin──▶ in_flight
//	   │                   │  └──Fail(final)──────▶ failed (terminal)
//	   │                   └──(crash / lost ack)── stays in_flight: uncertain
//	   └── ReconcileUncertain(applied=false) moves in_flight to failed_retryable;
//	       ReconcileUncertain(applied=true) moves it to succeeded.
type ActionStatus string

const (
	ActionIntended        ActionStatus = "intended"
	ActionInFlight        ActionStatus = "in_flight"
	ActionSucceeded       ActionStatus = "succeeded"
	ActionFailedRetryable ActionStatus = "failed_retryable"
	ActionFailed          ActionStatus = "failed"
)

var (
	// ErrAlreadySucceeded: the effect is recorded as applied; do not repeat it.
	// The returned entry carries the recorded result.
	ErrAlreadySucceeded = errors.New("state: action already succeeded")
	// ErrOutcomeUncertain: an earlier attempt began but no outcome was
	// recorded. Query the external system and call ReconcileUncertain before
	// any retry.
	ErrOutcomeUncertain = errors.New("state: action outcome uncertain; reconcile before retry")
	// ErrActionFailed: the action failed permanently.
	ErrActionFailed = errors.New("state: action failed permanently")
)

var codePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._:/-]{0,79}$`)

// ActionResult records what an applied effect produced. ExternalRef is a
// provider identifier or URL (for example a PR number); it must not contain
// whitespace or control characters and is limited to 512 bytes.
type ActionResult struct {
	ExternalRef string                 `json:"externalRef,omitempty"`
	Evidence    []contract.EvidenceRef `json:"evidence,omitempty"`
}

func (r *ActionResult) validate() error {
	if r == nil {
		return nil
	}
	if len(r.ExternalRef) > 512 {
		return fmt.Errorf("%w: externalRef exceeds 512 bytes", ErrInvalid)
	}
	for _, c := range r.ExternalRef {
		if unicode.IsSpace(c) || unicode.IsControl(c) {
			return fmt.Errorf("%w: externalRef contains whitespace or control characters", ErrInvalid)
		}
	}
	for i, e := range r.Evidence {
		if err := e.Validate(); err != nil {
			return fmt.Errorf("%w: evidence[%d]: %v", ErrInvalid, i, err)
		}
	}
	return nil
}

// ActionEntry is the journal record of one action identity.
type ActionEntry struct {
	SchemaVersion int                   `json:"schemaVersion"`
	ID            contract.ActionID     `json:"id"`
	Intent        contract.ActionIntent `json:"intent"`
	Status        ActionStatus          `json:"status"`
	// Attempts counts Begin transitions; the current attempt number.
	Attempts int `json:"attempts"`
	// FailureCode is a short identifier (no free text) for the last failure.
	FailureCode string        `json:"failureCode,omitempty"`
	Result      *ActionResult `json:"result,omitempty"`
	RecordedAt  time.Time     `json:"recordedAt"`
	UpdatedAt   time.Time     `json:"updatedAt"`
	Revision    string        `json:"revision,omitempty"`
}

func (s *Store) actionDir(id contract.ActionID, create bool) (string, error) {
	if !id.Valid() {
		return "", fmt.Errorf("%w: action id %q", ErrInvalid, id)
	}
	if create {
		return s.dir(dirActions, string(id))
	}
	return s.existingDir(dirActions, string(id))
}

func (s *Store) latestAction(id contract.ActionID, create bool) (ActionEntry, *envelope, string, error) {
	dir, err := s.actionDir(id, create)
	if err != nil {
		return ActionEntry{}, nil, "", err
	}
	env, err := readLatest(dir)
	if err != nil {
		return ActionEntry{}, nil, dir, err
	}
	var a ActionEntry
	dec := json.NewDecoder(bytes.NewReader(env.Record))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&a); err != nil || a.ID != id || a.Intent.ID() != id {
		return ActionEntry{}, nil, dir, fmt.Errorf("%w: action %s", ErrCorrupt, id)
	}
	a.Revision = env.revision()
	return a, env, dir, nil
}

// RecordIntent persists intent before any execution (FR-7). It is
// idempotent: replaying the same intent returns the existing entry with
// created=false, whatever its status.
func (s *Store) RecordIntent(intent contract.ActionIntent) (ActionEntry, bool, error) {
	if err := intent.Validate(); err != nil {
		return ActionEntry{}, false, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	id := intent.ID()
	for i := 0; i < maxRetries; i++ {
		cur, _, dir, err := s.latestAction(id, true)
		if err == nil {
			return cur, false, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return ActionEntry{}, false, err
		}
		now := s.now()
		a := ActionEntry{SchemaVersion: contract.SchemaVersion, ID: id, Intent: intent, Status: ActionIntended, RecordedAt: now, UpdatedAt: now}
		env, err := s.commit(dir, 1, false, a)
		if errors.Is(err, ErrConflict) {
			continue
		}
		if err != nil {
			return ActionEntry{}, false, err
		}
		a.Revision = env.revision()
		return a, true, nil
	}
	return ActionEntry{}, false, &ConflictError{Key: "action/" + string(id), Expected: "absent", Current: "contended"}
}

// GetAction returns the journal entry for id, or ErrNotFound.
func (s *Store) GetAction(id contract.ActionID) (ActionEntry, error) {
	a, _, _, err := s.latestAction(id, false)
	return a, err
}

// transitionAction re-reads and re-applies step until it commits, returns an
// error, or declares no change (step returns false).
func (s *Store) transitionAction(id contract.ActionID, step func(a *ActionEntry) (bool, error)) (ActionEntry, error) {
	for i := 0; i < maxRetries; i++ {
		cur, env, dir, err := s.latestAction(id, false)
		if err != nil {
			return ActionEntry{}, err
		}
		next := cur
		if cur.Result != nil {
			r := *cur.Result
			r.Evidence = append([]contract.EvidenceRef(nil), r.Evidence...)
			next.Result = &r
		}
		changed, err := step(&next)
		if err != nil || !changed {
			if err != nil {
				return cur, err
			}
			return cur, nil
		}
		next.Revision = ""
		next.UpdatedAt = s.now()
		out, err := s.commit(dir, env.Seq+1, false, next)
		if errors.Is(err, ErrConflict) {
			continue
		}
		if err != nil {
			return ActionEntry{}, err
		}
		next.Revision = out.revision()
		return next, nil
	}
	return ActionEntry{}, &ConflictError{Key: "action/" + string(id), Expected: "settled", Current: "contended"}
}

// BeginAttempt marks the action in flight immediately before executing the
// effect and returns the entry whose Attempts is this attempt's number.
// Exactly one concurrent caller wins; losers see ErrOutcomeUncertain.
// Callers must revalidate authorization after BeginAttempt and before acting.
func (s *Store) BeginAttempt(id contract.ActionID) (ActionEntry, error) {
	return s.transitionAction(id, func(a *ActionEntry) (bool, error) {
		switch a.Status {
		case ActionIntended, ActionFailedRetryable:
			a.Status, a.Attempts, a.FailureCode = ActionInFlight, a.Attempts+1, ""
			return true, nil
		case ActionInFlight:
			return false, ErrOutcomeUncertain
		case ActionSucceeded:
			return false, ErrAlreadySucceeded
		default:
			return false, ErrActionFailed
		}
	})
}

// CompleteAttempt records that attempt applied the effect. Replaying the same
// completion is a no-op; completing a different or superseded attempt fails
// with ErrConflict.
func (s *Store) CompleteAttempt(id contract.ActionID, attempt int, result *ActionResult) (ActionEntry, error) {
	if err := result.validate(); err != nil {
		return ActionEntry{}, err
	}
	return s.transitionAction(id, func(a *ActionEntry) (bool, error) {
		if a.Attempts != attempt {
			return false, &ConflictError{Key: "action/" + string(id), Expected: fmt.Sprint("attempt ", attempt), Current: fmt.Sprint("attempt ", a.Attempts)}
		}
		switch a.Status {
		case ActionInFlight:
			a.Status, a.Result = ActionSucceeded, result
			return true, nil
		case ActionSucceeded:
			if same, _ := sameJSON(a.Result, result); same {
				return false, nil
			}
		}
		return false, fmt.Errorf("%w: complete from %s", ErrTransition, a.Status)
	})
}

// FailAttempt records that attempt did not apply the effect. retryable
// selects failed_retryable (BeginAttempt allowed again) or failed (terminal).
// code is a short identifier such as "http_503"; never pass error text that
// may contain credentials.
func (s *Store) FailAttempt(id contract.ActionID, attempt int, code string, retryable bool) (ActionEntry, error) {
	if !codePattern.MatchString(code) {
		return ActionEntry{}, fmt.Errorf("%w: failure code %q", ErrInvalid, code)
	}
	want := ActionFailed
	if retryable {
		want = ActionFailedRetryable
	}
	return s.transitionAction(id, func(a *ActionEntry) (bool, error) {
		if a.Attempts != attempt {
			return false, &ConflictError{Key: "action/" + string(id), Expected: fmt.Sprint("attempt ", attempt), Current: fmt.Sprint("attempt ", a.Attempts)}
		}
		switch {
		case a.Status == ActionInFlight:
			a.Status, a.FailureCode = want, code
			return true, nil
		case a.Status == want && a.FailureCode == code:
			return false, nil
		}
		return false, fmt.Errorf("%w: fail from %s", ErrTransition, a.Status)
	})
}

// ReconcileUncertain settles an in-flight action whose outcome was lost,
// after the caller observed the external system. applied=true records success
// with result; applied=false allows a new attempt. Calling it on an action
// that already reached the same settled state is a no-op.
func (s *Store) ReconcileUncertain(id contract.ActionID, applied bool, result *ActionResult) (ActionEntry, error) {
	if err := result.validate(); err != nil {
		return ActionEntry{}, err
	}
	return s.transitionAction(id, func(a *ActionEntry) (bool, error) {
		switch {
		case a.Status == ActionInFlight && applied:
			a.Status, a.Result = ActionSucceeded, result
			return true, nil
		case a.Status == ActionInFlight:
			a.Status, a.FailureCode = ActionFailedRetryable, "reconciled_not_applied"
			return true, nil
		case applied && a.Status == ActionSucceeded:
			return false, nil
		case !applied && a.Status == ActionFailedRetryable:
			return false, nil
		}
		return false, fmt.Errorf("%w: reconcile from %s", ErrTransition, a.Status)
	})
}

// ListActions returns every journal entry sorted by ID; when statuses are
// given, only entries in those statuses. ListActions(ActionInFlight) lists
// uncertain actions to reconcile on resume.
func (s *Store) ListActions(statuses ...ActionStatus) ([]ActionEntry, error) {
	dir, err := s.existingDir(dirActions)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("state: list actions: %w", err)
	}
	var out []ActionEntry
	var errs []error
	for _, e := range entries {
		id := contract.ActionID(e.Name())
		if !id.Valid() {
			continue
		}
		a, err := s.GetAction(id)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if len(statuses) == 0 || containsStatus(statuses, a.Status) {
			out = append(out, a)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, errors.Join(errs...)
}

func containsStatus(list []ActionStatus, s ActionStatus) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
