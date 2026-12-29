package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// ErrTransition wraps a rejection from Options.CheckTransition or a built-in
// invariant (for example acceptance without completion).
var ErrTransition = errors.New("state: unsupported transition")

var (
	jobIDPattern   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$`)
	statePattern   = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)
	attrKeyPattern = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)
)

const (
	maxAttributes = 64
	maxAttrValue  = 512
	maxEvidence   = 1024
)

// ValidJobID reports whether id is safe as a job identity on every supported
// filesystem: lowercase (no case-folding collisions), 1-64 characters of
// [a-z0-9._-], alphanumeric at both ends, no "..", and not a Windows reserved
// device name.
func ValidJobID(id string) bool {
	if !jobIDPattern.MatchString(id) || strings.Contains(id, "..") {
		return false
	}
	base := id
	if i := strings.IndexByte(base, '.'); i >= 0 {
		base = base[:i]
	}
	switch base {
	case "con", "prn", "aux", "nul":
		return false
	}
	if len(base) == 4 && (strings.HasPrefix(base, "com") || strings.HasPrefix(base, "lpt")) && base[3] >= '0' && base[3] <= '9' {
		return false
	}
	return true
}

// Job is the persisted workflow progress of one job. Revision is assigned by
// the store and is the token callers pass back to UpdateJob and DeleteJob.
type Job struct {
	SchemaVersion int                       `json:"schemaVersion"`
	ID            string                    `json:"id"`
	Incarnation   string                    `json:"incarnation"`
	Revision      string                    `json:"revision,omitempty"`
	State         string                    `json:"state"`
	Route         contract.Route            `json:"route,omitempty"`
	Completion    contract.CompletionState  `json:"completion"`
	Acceptance    contract.AcceptanceState  `json:"acceptance"`
	Publication   contract.PublicationState `json:"publication"`
	Evidence      []contract.EvidenceRef    `json:"evidence,omitempty"`
	Attributes    map[string]string         `json:"attributes,omitempty"`
	CreatedAt     time.Time                 `json:"createdAt"`
	UpdatedAt     time.Time                 `json:"updatedAt"`
	// Factory holds a Factory job's job.json fields. Values are kept raw so
	// unknown nested content survives. They are progress claims, never
	// lifecycle state or authority.
	Factory map[string]json.RawMessage `json:"factory,omitempty"`
	// Hashes are the digests of the job's documents, by repository path.
	Hashes map[string]string `json:"hashes,omitempty"`
	// Decisions are decision records; callers never supply them.
	Decisions []json.RawMessage `json:"decisions,omitempty"`
	// Audit is the private reply log. It is never written to the mirror.
	Audit      []json.RawMessage    `json:"audit,omitempty"`
	NextAction *contract.NextAction `json:"nextAction,omitempty"`
	// Collected is the analytics data this revision counts for; "" for none. The
	// store sets it at each commit, outside the record.
	Collected string `json:"-"`
}

// MaxFactoryBytes bounds the Factory fields and decisions of one job.
const MaxFactoryBytes = 1 << 20

// Ref returns the job identity at its exact persisted revision.
func (j Job) Ref() contract.JobRef { return contract.JobRef{ID: j.ID, Revision: j.Revision} }

// HasEvidence reports whether evidence with the given ID is recorded.
func (j Job) HasEvidence(id string) bool {
	for _, e := range j.Evidence {
		if e.ID == id {
			return true
		}
	}
	return false
}

// Validate checks structure and store-level invariants. Completion,
// acceptance and publication are independent, except that accepted requires
// complete (FR-8).
func (j Job) Validate() error {
	var bad []string
	add := func(f string, a ...any) { bad = append(bad, fmt.Sprintf(f, a...)) }
	if j.SchemaVersion != contract.SchemaVersion {
		add("schemaVersion %d", j.SchemaVersion)
	}
	if !ValidJobID(j.ID) {
		add("id %q is not a safe job id", j.ID)
	}
	if j.Incarnation == "" {
		add("incarnation required")
	}
	if !statePattern.MatchString(j.State) {
		add("state %q invalid", j.State)
	}
	if j.Route != "" && !j.Route.Valid() {
		add("route %q invalid", j.Route)
	}
	switch j.Completion {
	case contract.CompletionInProgress, contract.CompletionComplete:
	default:
		add("completion %q invalid", j.Completion)
	}
	switch j.Acceptance {
	case contract.AcceptanceUnaccepted:
	case contract.AcceptanceAccepted:
		if j.Completion != contract.CompletionComplete {
			add("accepted requires completion %q", contract.CompletionComplete)
		}
	default:
		add("acceptance %q invalid", j.Acceptance)
	}
	switch j.Publication {
	case contract.PublicationNone, contract.PublicationPending, contract.PublicationPublished:
	default:
		add("publication %q invalid", j.Publication)
	}
	if len(j.Evidence) > maxEvidence {
		add("evidence exceeds %d entries", maxEvidence)
	}
	seen := map[string]bool{}
	for i, e := range j.Evidence {
		if err := e.Validate(); err != nil {
			add("evidence[%d]: %v", i, err)
		}
		if seen[e.ID] {
			add("evidence[%d]: duplicate id", i)
		}
		seen[e.ID] = true
	}
	if len(j.Attributes) > maxAttributes {
		add("attributes exceed %d keys", maxAttributes)
	}
	for k, v := range j.Attributes {
		if !attrKeyPattern.MatchString(k) {
			add("attribute key %q invalid", k)
		}
		if len(v) > maxAttrValue {
			add("attribute %q exceeds %d bytes", k, maxAttrValue)
		}
	}
	size := 0
	for k, v := range j.Factory {
		size += len(k) + len(v)
	}
	for _, d := range append(j.Decisions[:len(j.Decisions):len(j.Decisions)], j.Audit...) {
		size += len(d)
	}
	if size > MaxFactoryBytes {
		add("factory record exceeds %d bytes", MaxFactoryBytes)
	}
	if j.CreatedAt.IsZero() || j.UpdatedAt.IsZero() {
		add("timestamps required")
	}
	if len(bad) > 0 {
		return fmt.Errorf("%w: job: %s", ErrInvalid, strings.Join(bad, "; "))
	}
	return nil
}

type jobTombstone struct {
	ID          string    `json:"id"`
	Incarnation string    `json:"incarnation"`
	DeletedAt   time.Time `json:"deletedAt"`
}

func (s *Store) jobDir(id string, create bool) (string, error) {
	if !ValidJobID(id) {
		return "", fmt.Errorf("%w: job id %q", ErrInvalid, id)
	}
	if create {
		return s.dir(dirJobs, id)
	}
	return s.existingDir(dirJobs, id)
}

func decodeJob(env *envelope) (Job, error) {
	var j Job
	dec := json.NewDecoder(bytes.NewReader(env.Record))
	dec.DisallowUnknownFields()
	err := dec.Decode(&j)
	// The decoder still reads known fields when a newer record adds fields.
	if (err == nil || j.SchemaVersion != 0) && j.SchemaVersion != contract.SchemaVersion {
		return Job{}, fmt.Errorf("%w: job schemaVersion %d", contract.ErrUnsupportedVersion, j.SchemaVersion)
	}
	if err != nil {
		return Job{}, fmt.Errorf("%w: job: %v", ErrCorrupt, err)
	}
	j.Revision, j.Collected = env.revision(), env.Collected
	return j, nil
}

// latestJob returns the live job and its envelope, or ErrNotFound when the
// job is missing or tombstoned (the envelope is still returned when present).
func (s *Store) latestJob(id string, create bool) (Job, *envelope, string, error) {
	dir, err := s.jobDir(id, create)
	if err != nil {
		return Job{}, nil, "", err
	}
	env, err := readLatest(dir)
	if err != nil {
		return Job{}, nil, dir, err
	}
	if env.Tombstone {
		return Job{}, env, dir, ErrNotFound
	}
	j, err := decodeJob(env)
	return j, env, dir, err
}

// CreateJob persists a new job. The store assigns Incarnation, timestamps,
// SchemaVersion and Revision, and defaults empty Completion, Acceptance and
// Publication to in_progress, unaccepted and none. A deleted job ID may be
// recreated; it receives a new incarnation and distinct revisions.
func (s *Store) CreateJob(j Job) (Job, error) {
	now := s.now()
	j.SchemaVersion = contract.SchemaVersion
	j.Incarnation = newToken()
	j.CreatedAt, j.UpdatedAt = now, now
	if j.Completion == "" {
		j.Completion = contract.CompletionInProgress
	}
	if j.Acceptance == "" {
		j.Acceptance = contract.AcceptanceUnaccepted
	}
	if j.Publication == "" {
		j.Publication = contract.PublicationNone
	}
	j.Revision = ""
	if s.opts.PrepareJob != nil {
		s.opts.PrepareJob(nil, &j, now)
	}
	if err := j.Validate(); err != nil {
		return Job{}, err
	}
	_, env, dir, err := s.latestJob(j.ID, true)
	switch {
	case err == nil:
		return Job{}, fmt.Errorf("%w: job %s", ErrExists, j.ID)
	case !errors.Is(err, ErrNotFound):
		return Job{}, err
	}
	var seq uint64 = 1
	if env != nil {
		seq = env.Seq + 1
	}
	out, err := s.commit(dir, seq, false, j)
	if err != nil {
		if errors.Is(err, ErrConflict) {
			return Job{}, fmt.Errorf("%w: job %s (concurrent create)", ErrExists, j.ID)
		}
		return Job{}, err
	}
	j.Revision, j.Collected = out.revision(), out.Collected
	return j, nil
}

// GetJob returns the current job, ErrNotFound, or ErrCorrupt.
func (s *Store) GetJob(id string) (Job, error) {
	j, _, _, err := s.latestJob(id, false)
	return j, err
}

// UpdateJob applies mutate to a copy of the job at expectedRevision and
// commits the result as the next revision. It fails with ErrConflict when
// the job has moved past expectedRevision or a concurrent writer commits
// first; the caller must re-read and re-decide. ID, Incarnation, CreatedAt
// and SchemaVersion are immutable. A mutation that changes nothing commits
// nothing and returns the current job, so identical replays are no-ops.
func (s *Store) UpdateJob(id, expectedRevision string, mutate func(*Job) error) (Job, error) {
	cur, env, dir, err := s.latestJob(id, false)
	if err != nil {
		return Job{}, err
	}
	if cur.Revision != expectedRevision {
		return Job{}, &ConflictError{Key: "job/" + id, Expected: expectedRevision, Current: cur.Revision}
	}
	next, err := cloneJob(cur)
	if err != nil {
		return Job{}, err
	}
	if err := mutate(&next); err != nil {
		return Job{}, err
	}
	if next.ID != cur.ID || next.Incarnation != cur.Incarnation || !next.CreatedAt.Equal(cur.CreatedAt) || next.SchemaVersion != cur.SchemaVersion {
		return Job{}, fmt.Errorf("%w: immutable job fields changed", ErrTransition)
	}
	next.Revision, next.UpdatedAt = "", cur.UpdatedAt
	if same, err := sameJSON(stripRev(cur), next); err != nil {
		return Job{}, err
	} else if same {
		return cur, nil
	}
	next.UpdatedAt = s.now()
	if s.opts.PrepareJob != nil {
		s.opts.PrepareJob(&cur, &next, next.UpdatedAt)
	}
	if err := next.Validate(); err != nil {
		return Job{}, err
	}
	if s.opts.CheckTransition != nil {
		if err := s.opts.CheckTransition(cur, next); err != nil {
			return Job{}, fmt.Errorf("%w: %v", ErrTransition, err)
		}
	}
	out, err := s.commit(dir, env.Seq+1, false, next)
	if err != nil {
		if errors.Is(err, ErrConflict) {
			latest, _ := s.GetJob(id)
			return Job{}, &ConflictError{Key: "job/" + id, Expected: expectedRevision, Current: latest.Revision}
		}
		return Job{}, err
	}
	next.Revision, next.Collected = out.revision(), out.Collected
	return next, nil
}

// AddEvidence records evidence references on the job at expectedRevision,
// ignoring references already present. All references commit atomically with
// one revision, or none do.
func (s *Store) AddEvidence(id, expectedRevision string, refs ...contract.EvidenceRef) (Job, error) {
	for i, r := range refs {
		if err := r.Validate(); err != nil {
			return Job{}, fmt.Errorf("%w: evidence[%d]: %v", ErrInvalid, i, err)
		}
	}
	return s.UpdateJob(id, expectedRevision, func(j *Job) error {
		for _, r := range refs {
			if !j.HasEvidence(r.ID) {
				j.Evidence = append(j.Evidence, r)
			}
		}
		return nil
	})
}

// DeleteJob tombstones the job at expectedRevision. Pending reconciliation
// entries, the action journal and analytics are unaffected.
func (s *Store) DeleteJob(id, expectedRevision string) error {
	cur, env, dir, err := s.latestJob(id, false)
	if err != nil {
		return err
	}
	if cur.Revision != expectedRevision {
		return &ConflictError{Key: "job/" + id, Expected: expectedRevision, Current: cur.Revision}
	}
	_, err = s.commit(dir, env.Seq+1, true, jobTombstone{ID: id, Incarnation: cur.Incarnation, DeletedAt: s.now()})
	if errors.Is(err, ErrConflict) {
		latest, _ := s.GetJob(id)
		return &ConflictError{Key: "job/" + id, Expected: expectedRevision, Current: latest.Revision}
	}
	return err
}

// ListJobs returns live jobs supported by this version, sorted by ID.
// Corrupt jobs are reported in the joined error.
func (s *Store) ListJobs() ([]Job, error) {
	jobs, _, err := s.ListJobsWithIncompatible()
	return jobs, err
}

// ListJobsWithIncompatible also names jobs written by other toolkit versions,
// so an operator can distinguish them from corruption.
func (s *Store) ListJobsWithIncompatible() (jobs []Job, incompatible []string, err error) {
	dir, err := s.existingDir(dirJobs)
	if err != nil {
		return nil, nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, nil, fmt.Errorf("state: list jobs: %w", err)
	}
	var errs []error
	for _, e := range entries {
		if !ValidJobID(e.Name()) {
			continue
		}
		j, err := s.GetJob(e.Name())
		switch {
		case err == nil:
			jobs = append(jobs, j)
		case errors.Is(err, contract.ErrUnsupportedVersion):
			incompatible = append(incompatible, e.Name())
		case !errors.Is(err, ErrNotFound):
			errs = append(errs, fmt.Errorf("job %s: %w", e.Name(), err))
		}
	}
	sort.Slice(jobs, func(a, b int) bool { return jobs[a].ID < jobs[b].ID })
	return jobs, incompatible, errors.Join(errs...)
}

func stripRev(j Job) Job { j.Revision = ""; return j }

func cloneJob(j Job) (Job, error) {
	data, err := json.Marshal(j)
	if err != nil {
		return Job{}, err
	}
	var out Job
	err = json.Unmarshal(data, &out)
	return out, err
}

func sameJSON(a, b any) (bool, error) {
	x, err := json.Marshal(a)
	if err != nil {
		return false, err
	}
	y, err := json.Marshal(b)
	if err != nil {
		return false, err
	}
	return bytes.Equal(x, y), nil
}
