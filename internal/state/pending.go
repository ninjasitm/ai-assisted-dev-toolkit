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

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// ErrPendingResolved reports that the feature's pending entry was already
// retired by an authoritative resolution. Use GetPendingResolution.
var ErrPendingResolved = errors.New("state: pending reconciliation already resolved")

var initiativePattern = regexp.MustCompile(`^I-[1-9][0-9]*$`)

// PendingResolution retires a pending entry. Exactly one of Initiative or
// Classification is set: an authoritative approved association, or explicit
// operational classification of genuinely non-product work (FR-13 R8). The
// store cannot judge product meaning; callers must never classify product
// work as operational.
type PendingResolution struct {
	SchemaVersion  int                     `json:"schemaVersion"`
	Feature        contract.FeatureID      `json:"feature"`
	Source         contract.SourceRef      `json:"source"`
	Initiative     string                  `json:"initiative,omitempty"`
	Classification contract.Classification `json:"classification,omitempty"`
	Evidence       []contract.EvidenceRef  `json:"evidence,omitempty"`
	ResolvedAt     time.Time               `json:"resolvedAt"`
}

func (r PendingResolution) validate() error {
	switch {
	case r.Initiative != "" && r.Classification != "":
		return fmt.Errorf("%w: resolution has both initiative and classification", ErrInvalid)
	case r.Initiative != "" && !initiativePattern.MatchString(r.Initiative):
		return fmt.Errorf("%w: initiative %q", ErrInvalid, r.Initiative)
	case r.Initiative == "" && r.Classification != contract.ClassificationOperational:
		return fmt.Errorf("%w: resolution requires an initiative or operational classification", ErrInvalid)
	}
	for i, e := range r.Evidence {
		if err := e.Validate(); err != nil {
			return fmt.Errorf("%w: evidence[%d]: %v", ErrInvalid, i, err)
		}
	}
	return nil
}

func (s *Store) pendingDir(f contract.FeatureID, create bool) (string, error) {
	if !f.Valid() {
		return "", fmt.Errorf("%w: feature id %q", ErrInvalid, f)
	}
	if create {
		return s.dir(dirPending, string(f))
	}
	return s.existingDir(dirPending, string(f))
}

type pendingState struct {
	entry      contract.PendingReconciliation
	resolution *PendingResolution
	env        *envelope
	dir        string
}

func (s *Store) latestPending(f contract.FeatureID, create bool) (pendingState, error) {
	dir, err := s.pendingDir(f, create)
	if err != nil {
		return pendingState{}, err
	}
	env, err := readLatest(dir)
	if err != nil {
		return pendingState{dir: dir}, err
	}
	st := pendingState{env: env, dir: dir}
	dec := json.NewDecoder(bytes.NewReader(env.Record))
	dec.DisallowUnknownFields()
	if env.Tombstone {
		var r PendingResolution
		if err := dec.Decode(&r); err != nil || r.Feature != f {
			return st, fmt.Errorf("%w: pending resolution %s", ErrCorrupt, f)
		}
		st.resolution = &r
		return st, nil
	}
	if err := dec.Decode(&st.entry); err != nil || st.entry.Feature != f || st.entry.Validate() != nil {
		return st, fmt.Errorf("%w: pending %s", ErrCorrupt, f)
	}
	return st, nil
}

// RecordPending durably records an unmatched supplied feature. It is
// idempotent per feature ID: when an unresolved entry exists it is returned
// unchanged with created=false (the original source reference is kept). A
// resolved feature returns ErrPendingResolved. SchemaVersion and an empty
// RecordedAt are filled in. Entries are stored apart from jobs and survive
// job deletion.
func (s *Store) RecordPending(p contract.PendingReconciliation) (contract.PendingReconciliation, bool, error) {
	p.SchemaVersion = contract.SchemaVersion
	if p.RecordedAt.IsZero() {
		p.RecordedAt = s.now()
	}
	p.RecordedAt = p.RecordedAt.UTC()
	if err := p.Validate(); err != nil {
		return p, false, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	for i := 0; i < maxRetries; i++ {
		st, err := s.latestPending(p.Feature, true)
		switch {
		case err == nil && st.resolution != nil:
			return contract.PendingReconciliation{}, false, ErrPendingResolved
		case err == nil:
			return st.entry, false, nil
		case !errors.Is(err, ErrNotFound):
			return contract.PendingReconciliation{}, false, err
		}
		_, err = s.commit(st.dir, 1, false, p)
		if errors.Is(err, ErrConflict) {
			continue
		}
		if err != nil {
			return contract.PendingReconciliation{}, false, err
		}
		return p, true, nil
	}
	return contract.PendingReconciliation{}, false, &ConflictError{Key: "pending/" + string(p.Feature), Expected: "absent", Current: "contended"}
}

// GetPending returns the unresolved entry for f, ErrNotFound, or
// ErrPendingResolved.
func (s *Store) GetPending(f contract.FeatureID) (contract.PendingReconciliation, error) {
	st, err := s.latestPending(f, false)
	if err != nil {
		return contract.PendingReconciliation{}, err
	}
	if st.resolution != nil {
		return contract.PendingReconciliation{}, ErrPendingResolved
	}
	return st.entry, nil
}

// GetPendingResolution returns the resolution that retired f's entry, or
// ErrNotFound when f is unknown or still unresolved.
func (s *Store) GetPendingResolution(f contract.FeatureID) (PendingResolution, error) {
	st, err := s.latestPending(f, false)
	if err != nil {
		return PendingResolution{}, err
	}
	if st.resolution == nil {
		return PendingResolution{}, ErrNotFound
	}
	return *st.resolution, nil
}

// NotePendingAttempt records an unsuccessful reconciliation attempt (offline,
// unauthorized, ambiguous, conflict, incomplete or no match). The entry is
// retained; nothing is inferred from the failure.
func (s *Store) NotePendingAttempt(f contract.FeatureID, result contract.ReconcileResult) (contract.PendingReconciliation, error) {
	if !result.Valid() {
		return contract.PendingReconciliation{}, fmt.Errorf("%w: reconcile result %q", ErrInvalid, result)
	}
	for i := 0; i < maxRetries; i++ {
		st, err := s.latestPending(f, false)
		if err != nil {
			return contract.PendingReconciliation{}, err
		}
		if st.resolution != nil {
			return contract.PendingReconciliation{}, ErrPendingResolved
		}
		next := st.entry
		now := s.now()
		next.Attempts++
		next.LastAttemptAt = &now
		next.LastResult = result
		_, err = s.commit(st.dir, st.env.Seq+1, false, next)
		if errors.Is(err, ErrConflict) {
			continue
		}
		if err != nil {
			return contract.PendingReconciliation{}, err
		}
		return next, nil
	}
	return contract.PendingReconciliation{}, &ConflictError{Key: "pending/" + string(f), Expected: "settled", Current: "contended"}
}

// ResolvePending retires f's entry with an authoritative resolution. Feature,
// Source, SchemaVersion and an empty ResolvedAt are filled in. Replaying an
// identical disposition returns the recorded resolution; a different
// disposition for an already resolved feature fails with ErrConflict.
func (s *Store) ResolvePending(f contract.FeatureID, r PendingResolution) (PendingResolution, error) {
	r.SchemaVersion, r.Feature = contract.SchemaVersion, f
	if err := r.validate(); err != nil {
		return PendingResolution{}, err
	}
	for i := 0; i < maxRetries; i++ {
		st, err := s.latestPending(f, false)
		if err != nil {
			return PendingResolution{}, err
		}
		if old := st.resolution; old != nil {
			if old.Initiative == r.Initiative && old.Classification == r.Classification {
				return *old, nil
			}
			return PendingResolution{}, &ConflictError{Key: "pending/" + string(f), Expected: "unresolved", Current: "resolved"}
		}
		r.Source = st.entry.Source
		if r.ResolvedAt.IsZero() {
			r.ResolvedAt = s.now()
		}
		r.ResolvedAt = r.ResolvedAt.UTC()
		_, err = s.commit(st.dir, st.env.Seq+1, true, r)
		if errors.Is(err, ErrConflict) {
			continue
		}
		if err != nil {
			return PendingResolution{}, err
		}
		return r, nil
	}
	return PendingResolution{}, &ConflictError{Key: "pending/" + string(f), Expected: "settled", Current: "contended"}
}

// ListPending returns all unresolved entries sorted by feature ID, for
// reconciliation reporting and every authorized synchronization (FR-14 R8).
func (s *Store) ListPending() ([]contract.PendingReconciliation, error) {
	dir, err := s.existingDir(dirPending)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("state: list pending: %w", err)
	}
	var out []contract.PendingReconciliation
	var errs []error
	for _, e := range entries {
		f := contract.FeatureID(e.Name())
		if !f.Valid() {
			continue
		}
		p, err := s.GetPending(f)
		switch {
		case err == nil:
			out = append(out, p)
		case errors.Is(err, ErrNotFound), errors.Is(err, ErrPendingResolved):
		default:
			errs = append(errs, err)
		}
	}
	sort.Slice(out, func(i, j int) bool { return lessFeature(out[i].Feature, out[j].Feature) })
	return out, errors.Join(errs...)
}

// lessFeature orders F-<n> numerically.
func lessFeature(a, b contract.FeatureID) bool {
	if len(a) != len(b) {
		return len(a) < len(b)
	}
	return a < b
}
