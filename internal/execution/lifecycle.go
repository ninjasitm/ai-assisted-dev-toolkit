package execution

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// Lifecycle keeps completion, publication and acceptance independent (FR-8):
//
//   - MarkComplete needs verified test or verification evidence only.
//   - SyncPublication derives publication from the action journal only.
//   - Accept needs an explicit operator acceptance approval whose subject is
//     job:<id> at the job's current revision.
//
// No method infers one state from another: completion, tests, CI or
// publication never establish acceptance, and publication never needs it.
type Lifecycle struct {
	Store *state.Store
	// Repository is the repository identity reported in handoffs.
	Repository string
	// RepoRoot is the local checkout whose files back completion evidence.
	RepoRoot string
}

var (
	// ErrEvidence reports missing, wrong-kind, unbound or unverifiable
	// completion evidence.
	ErrEvidence = errors.New("execution: completion evidence not verified")
	// ErrNotComplete reports acceptance of incomplete work.
	ErrNotComplete = errors.New("execution: acceptance requires complete work")
	// ErrAcceptance reports an approval that is not a current explicit
	// acceptance of this job.
	ErrAcceptance = errors.New("execution: not a current acceptance of this job")
	// ErrForeignAction reports a journal action not bound to the job.
	ErrForeignAction = errors.New("execution: action does not belong to job")
	// ErrProof reports a proof upgrade that is not a stronger proof of the
	// same recorded work.
	ErrProof = errors.New("execution: not a stronger proof of the same work")
)

// Attribute keys this package owns on jobs. They are lifecycle records, not
// authority.
const (
	attrPrefix      = "execution."
	attrAccRevision = "execution.acceptance.revision"
	attrAccActor    = "execution.acceptance.actor"
	attrAccAt       = "execution.acceptance.at"
	attrAccWork     = "execution.acceptance.work"
	attrPubRequest  = "execution.publication.request"
	attrAccProof    = "execution.acceptance.proof"
)

// MarkComplete records completion at expectedRevision. Each evidence ref must
// be a test or verification record with a nonempty implementation revision,
// verified against RepoRoot (present, inside the repository, digest intact).
// Acceptance and publication are untouched. Replaying it is a no-op.
func (l *Lifecycle) MarkComplete(jobID, expectedRevision string, verification ...contract.EvidenceRef) (state.Job, error) {
	return l.CompleteWith(jobID, expectedRevision, nil, verification...)
}

// CompleteWith is MarkComplete that also applies record, when non-nil, in the
// same commit.
func (l *Lifecycle) CompleteWith(jobID, expectedRevision string, record func(*state.Job) error, verification ...contract.EvidenceRef) (state.Job, error) {
	if len(verification) == 0 || l.RepoRoot == "" {
		return state.Job{}, ErrEvidence
	}
	for _, ev := range verification {
		if (ev.Kind != contract.EvidenceTest && ev.Kind != contract.EvidenceVerification) || ev.Revision == "" {
			return state.Job{}, fmt.Errorf("%w: %s", ErrEvidence, ev.ID)
		}
		if err := state.CheckEvidence(l.RepoRoot, ev); err != nil {
			return state.Job{}, fmt.Errorf("%w: %v", ErrEvidence, err)
		}
	}
	return l.Store.UpdateJob(jobID, expectedRevision, func(j *state.Job) error {
		for _, ev := range verification {
			if !j.HasEvidence(ev.ID) {
				j.Evidence = append(j.Evidence, ev)
			}
		}
		j.Completion = contract.CompletionComplete
		if record != nil {
			return record(j)
		}
		return nil
	})
}

// SyncPublication sets publication from the journal entries of ids: published
// when all succeeded, otherwise pending. Every action must name this job in
// its intent. Succeeded actions add operation evidence. It neither needs nor
// changes completion or acceptance.
func (l *Lifecycle) SyncPublication(jobID, expectedRevision string, ids ...contract.ActionID) (state.Job, error) {
	if len(ids) == 0 {
		return state.Job{}, fmt.Errorf("%w: no actions", ErrForeignAction)
	}
	pub, refs, err := l.derive(jobID, ids, false)
	if err != nil {
		return state.Job{}, err
	}
	return l.Store.UpdateJob(jobID, expectedRevision, func(j *state.Job) error {
		addEvidence(j, refs)
		j.Publication = pub
		return nil
	})
}

// derive reads the journal entries of ids. Every entry must name jobID. With
// allowMissing, an id never journaled makes publication pending instead of
// failing.
func (l *Lifecycle) derive(jobID string, ids []contract.ActionID, allowMissing bool) (contract.PublicationState, []contract.EvidenceRef, error) {
	pub := contract.PublicationPublished
	var refs []contract.EvidenceRef
	for _, id := range ids {
		entry, err := l.Store.GetAction(id)
		if allowMissing && errors.Is(err, state.ErrNotFound) {
			pub = contract.PublicationPending
			continue
		}
		if err != nil {
			return "", nil, err
		}
		if entry.Intent.Job != jobID {
			return "", nil, fmt.Errorf("%w: %s", ErrForeignAction, id)
		}
		if entry.Status != state.ActionSucceeded {
			pub = contract.PublicationPending
			continue
		}
		ref := string(id)
		if entry.Result != nil && entry.Result.ExternalRef != "" {
			ref = entry.Result.ExternalRef
		}
		refs = append(refs, contract.NewEvidenceRef(contract.EvidenceOperation, ref, "", entry.Intent.Revision))
	}
	return pub, refs, nil
}

func addEvidence(j *state.Job, refs []contract.EvidenceRef) {
	for _, r := range refs {
		if !j.HasEvidence(r.ID) {
			j.Evidence = append(j.Evidence, r)
		}
	}
}

// SyncRequested is SyncPublication for one complete publication request:
// requested lists every action the request asked for. Publication is
// published only when every requested action is journaled for this job and
// succeeded; an action never journaled (refused before journaling or not
// attempted) keeps it pending. The request is recorded so ResyncPublication
// can settle it later from observed results alone. One commit; replay is a
// no-op.
func (l *Lifecycle) SyncRequested(jobID, expectedRevision string, requested ...contract.ActionID) (state.Job, error) {
	if len(requested) == 0 {
		return state.Job{}, fmt.Errorf("%w: no actions", ErrForeignAction)
	}
	list := make([]string, len(requested))
	for n, id := range requested {
		if !id.Valid() || strings.Contains(string(id), ",") {
			return state.Job{}, fmt.Errorf("%w: %s", ErrForeignAction, id)
		}
		list[n] = string(id)
	}
	pub, refs, err := l.derive(jobID, requested, true)
	if err != nil {
		return state.Job{}, err
	}
	return l.Store.UpdateJob(jobID, expectedRevision, func(j *state.Job) error {
		addEvidence(j, refs)
		if j.Attributes == nil {
			j.Attributes = map[string]string{}
		}
		j.Attributes[attrPubRequest] = strings.Join(list, ",")
		j.Publication = pub
		return nil
	})
}

// ResyncPublication re-derives a pending publication from the request
// recorded by SyncRequested, for example after an observation confirmed a
// lost acknowledgment. It never performs or retries an effect, and it is a
// no-op unless publication is pending with a recorded request.
func (l *Lifecycle) ResyncPublication(jobID, expectedRevision string) (state.Job, error) {
	job, err := l.Store.GetJob(jobID)
	if err != nil {
		return state.Job{}, err
	}
	if job.Revision != expectedRevision {
		return state.Job{}, &state.ConflictError{Key: "job/" + jobID, Expected: expectedRevision, Current: job.Revision}
	}
	req := job.Attributes[attrPubRequest]
	if job.Publication != contract.PublicationPending || req == "" {
		return job, nil
	}
	var ids []contract.ActionID
	for _, s := range strings.Split(req, ",") {
		ids = append(ids, contract.ActionID(s))
	}
	return l.SyncRequested(jobID, expectedRevision, ids...)
}

// UpgradeProof replaces a test-only completion proof with a stronger
// verification record of the same work: key is the caller's attribute naming
// the proof's evidence ID. It requires complete work, a recorded test proof
// whose revision equals proof.Revision, and proof verified against RepoRoot.
// It adds proof (the earlier proof stays on the job) and points key at it.
// An acceptance that was current before the upgrade stays current: its
// record is untouched, the proof it approved is kept in
// execution.acceptance.proof, and only its work fingerprint is re-recorded,
// in the same commit and only for this change. A stale acceptance is never
// revived and acceptance is never created. Replaying it is a no-op.
func (l *Lifecycle) UpgradeProof(jobID, expectedRevision, key string, proof contract.EvidenceRef) (state.Job, error) {
	if key == "" || strings.HasPrefix(key, attrPrefix) || proof.Kind != contract.EvidenceVerification ||
		proof.Revision == "" || l.RepoRoot == "" {
		return state.Job{}, ErrEvidence
	}
	if err := state.CheckEvidence(l.RepoRoot, proof); err != nil {
		return state.Job{}, fmt.Errorf("%w: %v", ErrEvidence, err)
	}
	return l.Store.UpdateJob(jobID, expectedRevision, func(j *state.Job) error {
		if j.Completion != contract.CompletionComplete {
			return ErrNotComplete
		}
		cur := j.Attributes[key]
		if cur == proof.ID {
			return nil
		}
		var old *contract.EvidenceRef
		for n := range j.Evidence {
			if j.Evidence[n].ID == cur {
				old = &j.Evidence[n]
			}
		}
		if old == nil || old.Kind != contract.EvidenceTest || old.Revision != proof.Revision {
			return ErrProof
		}
		keep := j.Acceptance == contract.AcceptanceAccepted && AcceptanceCurrent(*j)
		if !j.HasEvidence(proof.ID) {
			j.Evidence = append(j.Evidence, proof)
		}
		j.Attributes[key] = proof.ID
		if keep {
			if j.Attributes[attrAccProof] == "" {
				j.Attributes[attrAccProof] = cur
			}
			j.Attributes[attrAccWork] = WorkDigest(*j)
		}
		return nil
	})
}

// Accept records explicit operator acceptance. The approval must be a valid
// acceptance whose Subject is contract.AcceptanceSubject(jobID) and whose
// SubjectRevision is the job's current revision; the job must be complete.
// The caller must obtain the approval from the operator directly; this
// package cannot authenticate the actor. Replaying an applied acceptance
// returns the job unchanged.
func (l *Lifecycle) Accept(jobID string, approval contract.Approval) (state.Job, error) {
	if approval.Validate() != nil || approval.Kind != contract.ApprovalAcceptance ||
		approval.Subject != contract.AcceptanceSubject(jobID) {
		return state.Job{}, ErrAcceptance
	}
	cur, err := l.Store.GetJob(jobID)
	if err != nil {
		return state.Job{}, err
	}
	if cur.Acceptance == contract.AcceptanceAccepted && cur.Attributes[attrAccRevision] == approval.SubjectRevision &&
		cur.Attributes[attrAccActor] == approval.Actor && AcceptanceCurrent(cur) {
		return cur, nil
	}
	if approval.SubjectRevision != cur.Revision {
		return state.Job{}, fmt.Errorf("%w: stale revision", ErrAcceptance)
	}
	if cur.Completion != contract.CompletionComplete {
		return state.Job{}, ErrNotComplete
	}
	return l.Store.UpdateJob(jobID, approval.SubjectRevision, func(j *state.Job) error {
		recordAcceptance(j, approval.Actor, approval.RecordedAt)
		return nil
	})
}

// RecordAcceptance accepts j at its current revision inside a caller's own
// commit, for a caller that has already checked that the operator was shown
// this work.
func RecordAcceptance(j *state.Job, actor string, at time.Time) error {
	if j.Completion != contract.CompletionComplete {
		return ErrNotComplete
	}
	recordAcceptance(j, actor, at)
	return nil
}

func recordAcceptance(j *state.Job, actor string, at time.Time) {
	if j.Attributes == nil {
		j.Attributes = map[string]string{}
	}
	j.Acceptance = contract.AcceptanceAccepted
	j.Attributes[attrAccRevision] = j.Revision
	j.Attributes[attrAccActor] = actor
	j.Attributes[attrAccAt] = at.UTC().Format(time.RFC3339Nano)
	j.Attributes[attrAccWork] = WorkDigest(*j)
}

// HandoffInput carries the parts of a handoff that the job does not store.
type HandoffInput struct {
	Requests  []contract.SourceRef
	Questions []string
	Decisions []string
	Blockers  []contract.Blocker
	// Approvals are applicable approval references (verdicts and
	// confirmations bound to current subjects). Acceptance records are
	// dropped: only the lifecycle's own current acceptance is reported.
	Approvals []contract.Approval
}

// HandoffView is a validated handoff plus the job's current store revision.
//
// For an accepted job, Handoff.Job.Revision is the accepted revision (the
// acceptance approval's SubjectRevision), because recording acceptance itself
// advances the store revision. CurrentRevision is always the latest store
// revision. AcceptanceStale reports a job marked accepted whose work changed
// after acceptance; the handoff then shows it unaccepted with a human
// decision blocker.
type HandoffView struct {
	Handoff         contract.Handoff `json:"handoff"`
	CurrentRevision string           `json:"currentRevision"`
	AcceptanceStale bool             `json:"acceptanceStale,omitempty"`
}

// Handoff builds the read-only handoff for jobID. It never carries authority.
func (l *Lifecycle) Handoff(jobID string, in HandoffInput) (HandoffView, error) {
	j, err := l.Store.GetJob(jobID)
	if err != nil {
		return HandoffView{}, err
	}
	h := contract.Handoff{
		SchemaVersion: contract.SchemaVersion,
		Requests:      in.Requests,
		Repository:    l.Repository,
		Job:           j.Ref(),
		Route:         j.Route,
		Completion:    j.Completion,
		Acceptance:    contract.AcceptanceUnaccepted,
		Publication:   j.Publication,
		Questions:     in.Questions,
		Decisions:     in.Decisions,
		Blockers:      append([]contract.Blocker(nil), in.Blockers...),
		Evidence:      j.Evidence,
	}
	for _, a := range in.Approvals {
		if a.Kind != contract.ApprovalAcceptance {
			h.Approvals = append(h.Approvals, a)
		}
	}
	view := HandoffView{CurrentRevision: j.Revision}
	if j.Acceptance == contract.AcceptanceAccepted {
		at, perr := time.Parse(time.RFC3339Nano, j.Attributes[attrAccAt])
		if AcceptanceCurrent(j) && perr == nil {
			rev := j.Attributes[attrAccRevision]
			h.Acceptance = contract.AcceptanceAccepted
			h.Job.Revision = rev
			h.Approvals = append(h.Approvals, contract.Approval{
				Kind: contract.ApprovalAcceptance, Subject: contract.AcceptanceSubject(j.ID),
				SubjectRevision: rev, Actor: j.Attributes[attrAccActor], RecordedAt: at,
			})
		} else {
			view.AcceptanceStale = true
			h.Blockers = append(h.Blockers, contract.Blocker{
				ID: "execution:acceptance_stale", Kind: contract.BlockerHumanDecision,
				Message: "work changed after acceptance; explicit re-acceptance required",
			})
		}
	}
	if err := h.Validate(); err != nil {
		return HandoffView{}, err
	}
	view.Handoff = h
	return view, nil
}

// AcceptanceCurrent reports whether the recorded acceptance still covers the
// job's work.
func AcceptanceCurrent(j state.Job) bool {
	return j.Attributes[attrAccRevision] != "" && j.Attributes[attrAccWork] == WorkDigest(j)
}

// CompletionRevisionAttr holds the commit a Factory job was completed at.
const CompletionRevisionAttr = "factory.completion_revision"

// WorkDigest identifies the work an acceptance covers. Publication, operation
// and approval evidence, replies and this package's own attributes are never
// part of it.
//
// A Factory job's work is its reviewed commit, completion commit, deliverable
// and verification evidence: later stages such as merged, and other progress
// fields, are not work. Other jobs cover state, route, completion, evidence
// and attributes.
func WorkDigest(j state.Job) string {
	type work struct {
		State      string                   `json:"state"`
		Route      contract.Route           `json:"route"`
		Completion contract.CompletionState `json:"completion"`
		Evidence   []string                 `json:"evidence"`
		Attributes [][2]string              `json:"attributes"`
		Reviewed   string                   `json:"reviewed,omitempty"`
	}
	w := work{State: j.State, Route: j.Route, Completion: j.Completion, Evidence: []string{}, Attributes: [][2]string{}}
	factory := j.Factory != nil
	if factory {
		w.State = ""
		_ = json.Unmarshal(j.Factory["reviewedSha"], &w.Reviewed)
	}
	for _, e := range j.Evidence {
		if e.Kind != contract.EvidenceOperation && e.Kind != contract.EvidenceApproval {
			w.Evidence = append(w.Evidence, e.ID)
		}
	}
	sort.Strings(w.Evidence)
	for k, v := range j.Attributes {
		if !strings.HasPrefix(k, attrPrefix) && (!factory || k == CompletionRevisionAttr) {
			w.Attributes = append(w.Attributes, [2]string{k, v})
		}
	}
	sort.Slice(w.Attributes, func(a, b int) bool { return w.Attributes[a][0] < w.Attributes[b][0] })
	data, _ := json.Marshal(w)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
