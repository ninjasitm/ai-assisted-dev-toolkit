// Package continuation is the noninteractive, replay-safe CI continuation of
// toolkit v7 jobs (T11, plan P1). It composes the workflow evaluator, the
// state store, the execution journal and lifecycle, and the authority service
// behind one entry point, Run. See README.md for the input contract and the
// protected host protocol.
//
// Trust model: the CI input and every file in the repository or state
// directory are untrusted progress. Approvals, readiness facts, the current
// revision, operator acceptance, policy, grants and providers come only from
// the injected Host. A nil Host means no trust: Run still verifies evidence
// locally and reports a bounded decision, but performs no privileged effect,
// applies no acceptance and records no lifecycle transition.
package continuation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/roadmaps"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/syncer"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/filereplace"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/workflow"
)

// Commands accepted in Input.Command.
const (
	// CommandResume reconciles, records transitions and runs authorized
	// effects.
	CommandResume = "resume"
	// CommandValidate is read-only: no filesystem, state or external writes.
	CommandValidate = "validate"
)

// MaxActions bounds the effects one event may request.
const MaxActions = 16

// Job attributes owned by this package. They are progress, never authority.
const (
	// AttrRevision is the repository revision at which completion was
	// established. A different current revision means the work changed.
	AttrRevision = roadmaps.AttrCompletionRevision
	// AttrVerification is the exact host-attested evidence ID recorded at
	// completion; roadmap delivery validation requires it.
	AttrVerification = roadmaps.AttrVerification
	// AttrInitiative is the protected roadmap initiative association.
	AttrInitiative = roadmaps.AttrInitiative
	// AttrInvalidated records the revision whose acceptance was invalidated
	// by changed work.
	AttrInvalidated = "continuation.invalidated_acceptance"
	// AttrMode is read only: "plan" marks a /nitm:plan job that never executes.
	AttrMode = "workflow.mode"
)

// Input is the versioned CI continuation request (schemaVersion 1). Unknown
// fields are rejected, so approvals, readiness or acceptance cannot be
// smuggled in; they come only from the Host.
type Input struct {
	SchemaVersion int                    `json:"schemaVersion"`
	Command       string                 `json:"command"`
	Job           string                 `json:"job"`
	Repository    string                 `json:"repository"`
	Revision      string                 `json:"revision,omitempty"`
	Requests      []contract.SourceRef   `json:"requests,omitempty"`
	Workflow      Progress               `json:"workflow"`
	Verification  []contract.EvidenceRef `json:"verification,omitempty"`
	Actions       []ActionRequest        `json:"actions,omitempty"`
	// Restrict, when present (even empty), narrows operator policy to the
	// listed scopes. It can never widen authority.
	Restrict *[]contract.GrantScope `json:"restrict,omitempty"`
}

// Progress is the workflow subject snapshot. In the request it is untrusted:
// under a host only Changed, Uncertain, MaintainerGates and Mode "plan" count
// (they only add gating) and the subjects come from Facts.Progress.
type Progress struct {
	Mode               string               `json:"mode,omitempty"` // "plan" forbids execution
	Changed            bool                 `json:"changed,omitempty"`
	Uncertain          bool                 `json:"uncertain,omitempty"`
	MaintainerGates    bool                 `json:"maintainerGates,omitempty"`
	IntakeRevision     string               `json:"intakeRevision,omitempty"`
	AssessmentRevision string               `json:"assessmentRevision,omitempty"`
	BrainstormRevision string               `json:"brainstormRevision,omitempty"`
	PRD                contract.EvidenceRef `json:"prd"`
	PRDReference       bool                 `json:"prdReference,omitempty"`
	Spec               workflow.Subject     `json:"spec"`
	Plan               workflow.Subject     `json:"plan"`
	Approach           workflow.Subject     `json:"approach"`
	Implementation     workflow.Subject     `json:"implementation"` // revision is forced to the current revision
	Rework             workflow.Subject     `json:"rework"`
	ReworkClass        contract.ReworkClass `json:"reworkClass,omitempty"`
}

// ActionRequest asks for one privileged effect. Repository, revision and job
// are filled from authoritative facts, so the stable action identity always
// binds to the current revision.
type ActionRequest struct {
	Kind        contract.ActionKind `json:"kind"`
	Artifact    string              `json:"artifact,omitempty"`
	Destination string              `json:"destination,omitempty"`
	Environment string              `json:"environment,omitempty"`
	Params      map[string]string   `json:"params,omitempty"`
}

// Validate checks structure only.
func (in Input) Validate() error {
	var bad []string
	if in.Command != CommandResume && in.Command != CommandValidate {
		bad = append(bad, "command must be resume or validate")
	}
	if !state.ValidJobID(in.Job) {
		bad = append(bad, "job is not a valid job id")
	}
	if in.Repository == "" {
		bad = append(bad, "repository required")
	}
	if m := in.Workflow.Mode; m != "" && m != "plan" && m != "factory" {
		bad = append(bad, "workflow.mode must be plan or factory")
	}
	if c := in.Workflow.ReworkClass; c != "" && !c.Valid() {
		bad = append(bad, "workflow.reworkClass invalid")
	}
	for i, s := range in.Requests {
		if !s.Kind.Valid() || s.Ref == "" {
			bad = append(bad, fmt.Sprintf("requests[%d] invalid", i))
		}
	}
	for i, e := range in.Verification {
		if err := e.Validate(); err != nil {
			bad = append(bad, fmt.Sprintf("verification[%d] invalid", i))
		}
	}
	if len(in.Actions) > MaxActions {
		bad = append(bad, fmt.Sprintf("more than %d actions", MaxActions))
	}
	for i, a := range in.Actions {
		if !a.Kind.Valid() {
			bad = append(bad, fmt.Sprintf("actions[%d].kind invalid", i))
		}
	}
	if len(bad) > 0 {
		return fmt.Errorf("continuation: invalid input: %v", bad)
	}
	return nil
}

// Facts are authenticated facts from the protected CI host, fetched once per
// run. Repository and Revision identify the checkout under test.
type Facts struct {
	// UnmatchedFeature is supplied only for an actual unlinked feature.
	// The protected intake source keeps its original identity and timestamp.
	UnmatchedFeature *contract.PendingReconciliation
	Repository       string
	Revision         string
	Approvals        []contract.Approval
	IntakeConfirmed  bool
	// PlanOnlyConfirmed alone does not record eligibility or its intake
	// revision; a resumed route therefore cannot use it as outcome confirmation.
	PlanOnlyConfirmed  bool
	MaintainerGates    bool
	DocumentationReady bool
	ProtectedReady     bool
	PublicationReady   bool
	// Acceptance is an explicit operator acceptance of the job
	// (subject job:<id>, subjectRevision = the job revision the operator
	// saw), or nil.
	Acceptance *contract.Approval
	// Identity is the approved job identity (route and mode) from protected
	// intake records. It is required on every protected run: an absent job
	// is started from it, and an existing job's stored route and mode must
	// agree with it, or the run is refused.
	Identity *Identity
	// Progress is the current subject snapshot (intake and assessment
	// revisions, PRD, Spec, Plan, approach, implementation producer, rework)
	// from protected storage. Approvals bind to these exact subjects; the
	// request's workflow progress is ignored under a host except for fields
	// that only add gating (changed, uncertain, maintainerGates, mode plan).
	// nil means no recorded progress, which fails closed at intake.
	Progress *Progress
	// VerifiedTests lists the IDs of EvidenceRefs the protected host has
	// verified as successful required tests at Revision. Only refs listed
	// here, present in the request or on the job, and digest-intact in the
	// checkout establish passing tests.
	VerifiedTests []string
	// Initiative is the optional approved roadmap initiative ("I-<n>") this
	// job delivers. It is persisted as roadmap.initiative together with the
	// completion revision and attested evidence ID, which is what roadmap
	// delivery validation accepts. Changed work drops the association until
	// the host supplies it again.
	Initiative string
	// Feature is the stable managed-feature ID ("F-<n>") this job creates or
	// adopts into the managed lifecycle (FR-13 promotion), from protected
	// intake. Its disposition is read only from the docs/roadmap.json feature
	// registry; promotion waits at the existing Spec (plan-only: Plan) gate
	// until exactly one disposition is recorded. Empty for routine, supplied
	// and fix work.
	Feature contract.FeatureID
	// NonProduct is protected intake's explicit classification of Feature as
	// genuinely non-product work (maintenance, tooling, operations). Only
	// with it may a registered operational classification satisfy the
	// disposition, and never on a full_feature route. Without it, ambiguous
	// managed routes (adjustment, other, plan_only) need an initiative.
	NonProduct bool
}

var initiativeID = regexp.MustCompile(`^I-[1-9][0-9]*$`)

// Identity is an approved job identity issued by the protected host (for
// example from an approved intake record in protected storage).
type Identity struct {
	Job   string         // must equal the requested job ID
	Route contract.Route // a resumable route (not resume, amend or explore)
	Mode  string         // "plan" or "factory"
}

// Validate checks that i can start a job.
func (i Identity) Validate() error {
	switch i.Route {
	case contract.RouteSuppliedTask, contract.RouteFixMaintenance, contract.RouteFullFeature,
		contract.RouteAdjustment, contract.RoutePlanOnly, contract.RouteOther:
	default:
		return fmt.Errorf("continuation: identity route %q is not resumable", i.Route)
	}
	if !state.ValidJobID(i.Job) {
		return errors.New("continuation: identity job id invalid")
	}
	if i.Mode != "plan" && i.Mode != "factory" {
		return errors.New("continuation: identity mode must be plan or factory")
	}
	return nil
}

func (i Identity) job() state.Job {
	return state.Job{ID: i.Job, State: "intake", Route: i.Route, Attributes: map[string]string{AttrMode: i.Mode}}
}

// Start creates a job from an approved initial identity. It is for protected
// hosts only (Run calls it for Facts.Identity); replaying it for an existing
// job with the same route and mode returns that job unchanged.
func Start(stateDir string, init Identity) (contract.JobRef, error) {
	if err := init.Validate(); err != nil {
		return contract.JobRef{}, err
	}
	s, err := state.Open(stateDir, state.Options{})
	if err != nil {
		return contract.JobRef{}, err
	}
	j, err := start(s, init)
	return j.Ref(), err
}

func start(s *state.Store, init Identity) (state.Job, error) {
	j, err := s.CreateJob(init.job())
	if errors.Is(err, state.ErrExists) {
		if cur, gerr := s.GetJob(init.Job); gerr == nil && cur.Route == init.Route && cur.Attributes[AttrMode] == init.Mode {
			return cur, nil
		}
	}
	return j, err
}

// Host is the protected CI trust boundary. Implementations read protected
// storage (never the repository, job records or CI event payloads).
//
//   - Facts returns current authenticated facts for job.
//   - Current (authority.Host) is called immediately before every privileged
//     effect and must return fresh policy, grants, revocations and time.
//   - Provider returns the protected provider for kind, or nil to refuse it.
type Host interface {
	authority.Host
	Facts(ctx context.Context, job string) (Facts, error)
	Provider(kind contract.ActionKind) execution.Provider
}

// Protected hosts may classify sanitized facts errors. Unclassified errors
// retain the existing retryable-unavailability behavior.
var (
	ErrHostRefused     = errors.New("continuation: protected host refused")
	ErrHostInvalid     = errors.New("continuation: protected host response invalid")
	ErrHostUnavailable = errors.New("continuation: protected host unavailable")
)

// Run continues one job. It returns an error only for malformed input or
// arguments; every other condition is a decision whose ExitCode is the
// process exit status. root is the repository checkout backing evidence;
// stateDir is the engine state directory.
func Run(ctx context.Context, root, stateDir string, input []byte, host Host) (contract.Decision, error) {
	var in Input
	if err := contract.Decode(bytes.NewReader(input), &in); err != nil {
		return contract.Decision{}, errors.New("continuation: input does not match the schema")
	}
	if root == "" || stateDir == "" {
		return contract.Decision{}, errors.New("continuation: root and state directory required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	r := &run{ctx: ctx, root: root, stateDir: stateDir, in: in, host: host,
		apply: in.Command == CommandResume, ref: contract.JobRef{ID: in.Job}, stateName: "unavailable"}
	r.do()
	return r.finish()
}

type run struct {
	ctx      context.Context
	root     string
	stateDir string
	in       Input
	host     Host
	apply    bool // resume (writes allowed)

	store     *state.Store
	facts     Facts
	ref       contract.JobRef
	stateName string
	route     contract.Route
	next      []contract.NextAction
	blockers  []contract.Blocker
	evidence  []contract.EvidenceRef
	intact    bool // no integrity failure: writes and effects may proceed
	wf        workflow.Input
	// disposition of facts.Feature, read from the roadmap feature registry.
	disposition contract.Disposition
}

func (r *run) trusted() bool { return r.host != nil }

func (r *run) block(kind contract.BlockerKind, id, msg string, ev ...string) {
	r.blockers = append(r.blockers, contract.Blocker{ID: id, Kind: kind, Message: msg, Evidence: ev})
}

func (r *run) addEvidence(refs ...contract.EvidenceRef) {
	for _, e := range refs {
		dup := false
		for _, x := range r.evidence {
			dup = dup || x.ID == e.ID
		}
		if !dup {
			r.evidence = append(r.evidence, e)
		}
	}
}

func (r *run) do() {
	if r.trusted() && (!r.loadFacts() || !r.preflightIdentity()) {
		return
	}
	if !r.openStore() {
		return
	}
	if !r.trusted() && !r.loadFacts() {
		return
	}
	job, ok := r.loadJob()
	if !ok {
		return
	}
	r.ref, r.stateName, r.route = job.Ref(), job.State, job.Route
	if !r.checkIdentity(job) {
		return
	}
	r.intact = true
	planMode := r.trusted() && (r.facts.Identity.Mode == "plan" || r.in.Workflow.Mode == "plan")
	if r.trusted() && r.apply && !planMode {
		r.refreshRoadmap(job)
	}
	if r.trusted() && r.facts.Feature != "" {
		r.disposition = r.featureDisposition(r.facts.Feature)
		if f, ok := r.registered(r.facts.Feature); ok && r.facts.Initiative == "" && r.disposition == contract.DispositionInitiative {
			// Inherit the registry's approved association (FR-13); a
			// protected initiative that disagrees stays a conflict.
			r.facts.Initiative = f.Initiative
		}
	}
	if p := r.facts.UnmatchedFeature; p != nil && r.trusted() && r.apply && !planMode &&
		job.Route == contract.RouteSuppliedTask && r.facts.Initiative == "" && !r.knownMapping(p.Feature) {
		// This obligation is independent of job completion and publication.
		service := syncer.Service{Scope: tracker.Scope{Repository: r.facts.Repository, Provider: contract.ProviderNone},
			Revision: r.facts.Revision, Host: r.host, Store: r.store}
		if r.in.Restrict != nil {
			service.Restrictions = &authority.Restrictions{Allowed: *r.in.Restrict}
		}
		if err := service.Guard().RecoverPending(r.ctx, *p); err != nil {
			r.next = append(r.next, contract.NextAction{Name: "recover_pending", Instruction: "Pending feature persistence unconfirmed; retry from protected intake at the next authorized sync."})
		}
	}

	attested, fresh := r.verifyEvidence(job)
	r.addEvidence(attested...)

	r.wf = r.workflowInput(job, attested)
	wd, err := workflow.Evaluate(r.wf)
	if err != nil {
		r.block(contract.BlockerValidation, "workflow_invalid", "job cannot be evaluated; check the workflow input fields")
		return
	}
	r.stateName, r.route = wd.State, wd.Route
	r.next = append(r.next, wd.NextActions...)
	r.blockers = append(r.blockers, wd.Blockers...)
	if (hasName(wd.NextActions, "confirm_spec") || hasName(wd.NextActions, "confirm_plan")) && !workflow.DispositionResolved(r.wf) {
		r.next = append(r.next, contract.NextAction{Name: "register_feature_disposition",
			Instruction: "with the confirmation, record exactly one disposition for " + string(r.facts.Feature) + " in docs/roadmap.json: an approved initiative, or operational classification only for work protected intake classifies as non-product"})
	}
	done := wd.State == "complete" || wd.State == "publication_ready"
	if r.trusted() && job.Route == contract.RoutePlanOnly && !r.facts.PlanOnlyConfirmed {
		// Plan-only eligibility is an operator confirmation; a resumed
		// plan_only job never completes or publishes without it.
		r.block(contract.BlockerHumanDecision, "confirm_plan_only", "plan-only route requires protected operator confirmation")
		r.next = append(r.next, contract.NextAction{Name: "confirm_plan_only"})
		done = false
	}

	job, ok = r.transition(job, fresh, attested, done)
	if !ok {
		return
	}
	if job, ok = r.upgradeProof(job, attested); !ok {
		return
	}
	// Roadmap consistency gates publication readiness on every run, with or
	// without actions; completion above is already recorded and unaffected.
	if !r.roadmapConsistent() {
		if r.stateName == "publication_ready" {
			r.stateName = "complete"
			r.block(contract.BlockerValidation, "roadmap_inconsistent", "read-only roadmap validation failed; reconcile docs/roadmap.json and docs/roadmap.md before publishing")
		} else {
			r.next = append(r.next, contract.NextAction{Name: "reconcile_roadmap", Instruction: "read-only roadmap validation failed; reconcile docs/roadmap.json and docs/roadmap.md before publication"})
		}
	}
	candidate := len(r.in.Actions) > 0 && r.actionsCandidate(r.stateName)
	if job, ok = r.reconcileInFlight(job, candidate); !ok {
		return
	}
	// Effects run only when nothing at all blocks: integrity, readiness,
	// roadmap, uncertain actions or human decisions.
	executing := candidate && r.apply && r.intact && len(r.blockers) == 0
	if job, ok = r.accept(job); !ok {
		return
	}
	if executing {
		if job, ok = r.execute(job); !ok {
			return
		}
	}
	if job.Completion == contract.CompletionComplete && job.Acceptance == contract.AcceptanceUnaccepted {
		name := "await_operator_acceptance"
		if job.Attributes[AttrInvalidated] != "" {
			name = "reaccept_changed_work"
		}
		r.next = append(r.next, contract.NextAction{Name: name, Instruction: "optional explicit operator acceptance of job:" + job.ID + " at revision " + job.Revision})
	}
	r.ref = job.Ref()
	r.handoff(job)
}

// preflightIdentity rejects protected facts and identities before opening a
// writable store or recovering orphaned files.
func (r *run) preflightIdentity() bool {
	id := r.facts.Identity
	valid := id != nil && id.Job == r.in.Job && id.Validate() == nil
	s, err := state.OpenExisting(r.stateDir, state.Options{})
	if errors.Is(err, state.ErrNotFound) {
		entries, readErr := os.ReadDir(r.stateDir)
		if errors.Is(readErr, fs.ErrNotExist) || (readErr == nil && len(entries) == 0) {
			if !valid {
				r.block(contract.BlockerValidation, "job_not_found", "no job to continue and no approved job identity")
			}
			return valid
		}
		r.block(contract.BlockerValidation, "state_missing", "state directory missing or incomplete")
		return false
	}
	if err != nil {
		r.block(contract.BlockerValidation, "state_unavailable", "state directory unavailable")
		return false
	}
	job, err := s.GetJob(r.in.Job)
	if errors.Is(err, state.ErrNotFound) {
		if !valid {
			r.block(contract.BlockerValidation, "job_not_found", "no job to continue and no approved job identity")
		}
		return valid
	}
	if err != nil {
		r.unreadableJob(err)
		return false
	}
	return r.checkIdentity(job)
}

// openStore opens the state directory; validate never creates it.
func (r *run) openStore() bool {
	open := state.Open
	if !r.apply {
		open = state.OpenExisting // never creates anything
	}
	s, err := open(r.stateDir, state.Options{})
	if errors.Is(err, state.ErrNotFound) {
		r.block(contract.BlockerValidation, "state_missing", "state directory missing or incomplete")
		return false
	}
	if err != nil {
		r.block(contract.BlockerValidation, "state_unavailable", "state directory unavailable")
		return false
	}
	r.store = s
	if r.apply {
		if _, err := s.GetJob(r.in.Job); errors.Is(err, contract.ErrUnsupportedVersion) {
			r.unreadableJob(err)
			return false
		}
		rep, err := s.Recover()
		if err != nil || len(rep.Corrupt) > 0 {
			r.block(contract.BlockerValidation, "state_corrupt", "state records fail verification; operator attention required")
			return false
		}
	}
	return true
}

// loadJob reads the job, or starts it from the host's approved initial
// identity. Validate mode evaluates an uncreated job in memory only.
func (r *run) loadJob() (state.Job, bool) {
	job, err := r.store.GetJob(r.in.Job)
	if err == nil {
		return job, true
	}
	if !errors.Is(err, state.ErrNotFound) {
		r.unreadableJob(err)
		return job, false
	}
	init := r.facts.Identity
	if init == nil || init.Job != r.in.Job || init.Validate() != nil {
		r.block(contract.BlockerValidation, "job_not_found", "no job to continue and no approved job identity")
		return job, false
	}
	if !r.apply {
		j := init.job()
		j.Revision, j.Completion, j.Acceptance, j.Publication = "uncreated", contract.CompletionInProgress,
			contract.AcceptanceUnaccepted, contract.PublicationNone
		return j, true
	}
	job, err = start(r.store, *init)
	return job, r.storeErr(err)
}

func (r *run) unreadableJob(err error) {
	message := "job record unreadable or corrupt"
	if errors.Is(err, contract.ErrUnsupportedVersion) {
		message = "job " + r.in.Job + " was written by another toolkit version; it was left unchanged"
	}
	r.block(contract.BlockerValidation, "job_unreadable", message)
}

// checkIdentity requires, under a host, an approved identity that agrees with
// the stored route and mode. Nothing is written when it fails.
func (r *run) checkIdentity(job state.Job) bool {
	if !r.trusted() {
		return true
	}
	id := r.facts.Identity
	switch {
	case id == nil || id.Job != job.ID || id.Validate() != nil:
		r.block(contract.BlockerRefused, "identity_missing", "protected host supplied no approved job identity")
	case id.Route != job.Route || id.Mode != job.Attributes[AttrMode]:
		r.block(contract.BlockerRefused, "identity_mismatch", "stored route or mode disagrees with the approved job identity")
	default:
		return true
	}
	return false
}

func (r *run) loadFacts() bool {
	if !r.trusted() {
		r.facts = Facts{Repository: r.in.Repository, Revision: r.in.Revision}
		return true
	}
	f, err := r.host.Facts(r.ctx, r.in.Job)
	if err != nil || r.ctx.Err() != nil {
		switch {
		case errors.Is(err, ErrHostRefused):
			r.block(contract.BlockerRefused, "host_refused", "protected host refused the run")
		case errors.Is(err, ErrHostInvalid):
			r.block(contract.BlockerValidation, "host_facts_invalid", "protected host response was malformed")
		default:
			r.block(contract.BlockerExternalPrerequisite, "host_unavailable", "protected host facts unavailable; retry")
		}
		return false
	}
	if f.Initiative != "" && !initiativeID.MatchString(f.Initiative) {
		r.block(contract.BlockerValidation, "host_facts_invalid", "protected host returned a malformed initiative ID")
		return false
	}
	if f.Feature != "" && !f.Feature.Valid() {
		r.block(contract.BlockerValidation, "host_facts_invalid", "protected host returned a malformed feature ID")
		return false
	}
	if f.Repository == "" || f.Revision == "" {
		r.block(contract.BlockerValidation, "host_facts_incomplete", "protected host returned no repository or revision")
		return false
	}
	if f.Repository != r.in.Repository {
		r.block(contract.BlockerRefused, "repository_mismatch", "event repository is not the protected repository")
		return false
	}
	if r.in.Revision != "" && r.in.Revision != f.Revision {
		r.block(contract.BlockerRefused, "stale_revision", "event revision is not the current protected revision")
		return false
	}
	r.facts = f
	return true
}

// verifyEvidence checks every input reference and every job reference bound
// to the current revision against the checkout. attested are current,
// digest-intact refs the protected host lists in VerifiedTests (always empty
// without a host); fresh are digest-intact input refs not yet on the job.
// Under a host, a current input ref the host does not attest is an
// integrity failure, so a mix of valid and invalid evidence never passes.
func (r *run) verifyEvidence(job state.Job) (attested, fresh []contract.EvidenceRef) {
	trustedIDs := map[string]bool{}
	for _, id := range r.facts.VerifiedTests {
		trustedIDs[id] = true
	}
	seen := map[string]bool{}
	consider := func(e contract.EvidenceRef, fromInput bool) {
		if seen[e.ID] {
			return
		}
		seen[e.ID] = true
		if e.Kind != contract.EvidenceTest && e.Kind != contract.EvidenceVerification {
			if fromInput {
				r.intact = false
				r.block(contract.BlockerValidation, "evidence:"+e.ID, "verification evidence must be test or verification", e.ID)
			}
			return
		}
		current := r.facts.Revision != "" && e.Revision == r.facts.Revision
		if !fromInput && !current {
			return // historical evidence of earlier work
		}
		if err := state.CheckEvidence(r.root, e); err != nil {
			r.intact = false
			r.block(contract.BlockerValidation, "evidence:"+e.ID, "evidence not verified: "+evidenceReason(err), e.ID)
			return
		}
		if !current {
			return
		}
		if fromInput && !job.HasEvidence(e.ID) {
			fresh = append(fresh, e)
		}
		switch {
		case trustedIDs[e.ID]:
			attested = append(attested, e)
		case fromInput && r.trusted():
			r.intact = false
			r.block(contract.BlockerValidation, "evidence_unattested:"+e.ID, "protected host has not verified this test result", e.ID)
		}
	}
	for _, e := range r.in.Verification {
		consider(e, true)
	}
	for _, e := range job.Evidence {
		consider(e, false)
	}
	return attested, fresh
}

func evidenceReason(err error) string {
	switch {
	case errors.Is(err, state.ErrEvidenceMissing):
		return "missing"
	case errors.Is(err, state.ErrEvidenceMismatch):
		return "digest mismatch"
	case errors.Is(err, state.ErrEvidenceUnverifiable):
		return "not locally verifiable"
	case errors.Is(err, state.ErrUnsafePath):
		return "unsafe path"
	}
	return "unreadable"
}

func (r *run) workflowInput(job state.Job, verified []contract.EvidenceRef) workflow.Input {
	req, f := r.in.Workflow, r.facts
	p, mode := req, job.Attributes[AttrMode]
	if r.trusted() {
		// Subjects bind to protected progress; the request may only add gating.
		p, mode = Progress{}, f.Identity.Mode
		if f.Progress != nil {
			p = *f.Progress
		}
		p.Changed, p.Uncertain = p.Changed || req.Changed, p.Uncertain || req.Uncertain
		p.MaintainerGates = p.MaintainerGates || req.MaintainerGates
	}
	if mode != "plan" && (req.Mode == "plan" || p.Mode == "plan") {
		mode = "plan"
	}
	if mode != "plan" {
		mode = "factory"
	}
	impl := p.Implementation
	if impl.ID != "" {
		impl.Revision = f.Revision
	}
	// Documentation gates completion only: work already complete at this
	// revision is not gated again. Changed work loses completion.
	documented := f.DocumentationReady || (r.trusted() && !p.Changed &&
		job.Completion == contract.CompletionComplete && job.Attributes[AttrRevision] == f.Revision)
	return workflow.Input{
		SchemaVersion: contract.SchemaVersion, Job: job.Ref(), Mode: mode,
		Existing: true, RecordedRoute: job.Route, Changed: p.Changed,
		Supplied: job.Route == contract.RouteSuppliedTask, Fix: job.Route == contract.RouteFixMaintenance,
		Uncertain: p.Uncertain, MaintainerGates: p.MaintainerGates || f.MaintainerGates,
		IntakeRevision: p.IntakeRevision, AssessmentRevision: p.AssessmentRevision, BrainstormRevision: p.BrainstormRevision,
		IntakeConfirmed: f.IntakeConfirmed, PlanOnlyConfirmed: f.PlanOnlyConfirmed,
		PRD: p.PRD, PRDReference: p.PRDReference,
		Spec: p.Spec, Plan: p.Plan, Approach: p.Approach, Implementation: impl,
		Rework: p.Rework, ReworkClass: p.ReworkClass,
		Approvals:   f.Approvals,
		TestsPassed: r.trusted() && len(verified) > 0, Verification: verified,
		DocumentationReady: documented, ProtectedReady: f.ProtectedReady, PublicationReady: f.PublicationReady,
		ManagedFeature: r.trusted() && f.Feature != "", FeatureDisposition: r.disposition, NonProduct: r.trusted() && f.NonProduct,
	}
}

// transition durably records progress in one revision-checked commit. Without
// a host only verified evidence is recorded; lifecycle fields change only
// under protected facts. Validate mode applies it to a copy.
func (r *run) transition(job state.Job, fresh, attested []contract.EvidenceRef, done bool) (state.Job, bool) {
	trusted, rev, initiative := r.trusted(), r.facts.Revision, r.facts.Initiative
	conflict := r.disposition == contract.DispositionConflict
	changed := r.in.Workflow.Changed || (r.facts.Progress != nil && r.facts.Progress.Changed)
	proof := bestProof(attested).ID
	mutate := func(j *state.Job) error {
		reassociated := initiative != "" && j.Attributes[AttrInitiative] != initiative
		if trusted && j.Completion == contract.CompletionComplete &&
			(j.Attributes[AttrRevision] != rev || changed || reassociated || conflict || j.Attributes[AttrVerification] == "") {
			// Changed work or intent, or a disputed association (registry vs
			// protected host, either direction): completion, acceptance and
			// the delivery binding no longer hold.
			prior := j.Attributes[AttrRevision]
			if j.Attributes == nil {
				j.Attributes = map[string]string{}
			}
			if j.Acceptance == contract.AcceptanceAccepted {
				if prior == "" {
					prior = "unknown"
				}
				j.Attributes[AttrInvalidated] = prior
			}
			// Publication of the earlier work no longer describes this work.
			// The association and attested evidence described the old work.
			j.Completion, j.Acceptance, j.Publication = contract.CompletionInProgress, contract.AcceptanceUnaccepted, contract.PublicationNone
			delete(j.Attributes, AttrRevision)
			delete(j.Attributes, AttrVerification)
			delete(j.Attributes, AttrInitiative)
		}
		if j.Completion != contract.CompletionComplete {
			for _, e := range fresh {
				if !j.HasEvidence(e.ID) {
					j.Evidence = append(j.Evidence, e)
				}
			}
		}
		if !trusted {
			return nil
		}
		// A disputed association is never persisted (completion was reverted
		// above, so this covers completed jobs too).
		if conflict {
			delete(j.Attributes, AttrInitiative)
		} else if j.Completion != contract.CompletionComplete && initiative != "" {
			if j.Attributes == nil {
				j.Attributes = map[string]string{}
			}
			j.Attributes[AttrInitiative] = initiative
		}
		if done && !changed && proof != "" && j.Completion != contract.CompletionComplete {
			if j.Attributes == nil {
				j.Attributes = map[string]string{}
			}
			for _, e := range attested {
				if !j.HasEvidence(e.ID) {
					j.Evidence = append(j.Evidence, e)
				}
			}
			j.Completion = contract.CompletionComplete
			j.Attributes[AttrRevision] = rev
			j.Attributes[AttrVerification] = proof
		}
		// Completed jobs keep a stable state so lifecycle-only changes never
		// disturb an acceptance's work digest.
		if j.Completion == contract.CompletionComplete {
			j.State = "complete"
		} else {
			j.State = r.stateName
		}
		return nil
	}
	if !r.intact {
		return job, false
	}
	if !r.apply {
		c, err := cloneJob(job)
		if err == nil {
			err = mutate(&c)
		}
		if err != nil {
			r.block(contract.BlockerValidation, "job_unreadable", "job record cannot be evaluated")
			return job, false
		}
		return c, true
	}
	out, err := r.store.UpdateJob(job.ID, job.Revision, mutate)
	return out, r.storeErr(err)
}

// upgradeProof binds a stronger host-attested verification proof of
// unchanged completed work at the same revision through the lifecycle, which
// keeps a genuine prior acceptance current. Changed work never reaches it:
// transition has already reverted completion. Validate mode never writes.
func (r *run) upgradeProof(job state.Job, attested []contract.EvidenceRef) (state.Job, bool) {
	changed := r.in.Workflow.Changed || (r.facts.Progress != nil && r.facts.Progress.Changed)
	proof := bestProof(attested)
	if !r.trusted() || !r.apply || !r.intact || changed || job.Completion != contract.CompletionComplete ||
		job.Attributes[AttrRevision] != r.facts.Revision || !strongerProof(job, attested, proof.ID) {
		return job, true
	}
	lc := execution.Lifecycle{Store: r.store, Repository: r.facts.Repository, RepoRoot: r.root}
	out, err := lc.UpgradeProof(job.ID, job.Revision, AttrVerification, proof)
	if errors.Is(err, execution.ErrProof) {
		return job, true // recorded proof is not a test result of this revision
	}
	return out, r.storeErr(err)
}

// bestProof prefers a verification record: roadmap delivery requires it.
func bestProof(attested []contract.EvidenceRef) contract.EvidenceRef {
	var p contract.EvidenceRef
	for _, e := range attested {
		if p.ID == "" || (e.Kind == contract.EvidenceVerification && p.Kind != contract.EvidenceVerification) {
			p = e
		}
	}
	return p
}

// storeErr converts a write failure into a blocker; true means success.
func (r *run) storeErr(err error) bool {
	switch {
	case err == nil:
		return true
	case errors.Is(err, state.ErrConflict):
		r.block(contract.BlockerExternalPrerequisite, "concurrent_update", "job changed concurrently; rerun to reconcile")
	default:
		r.block(contract.BlockerValidation, "state_write_failed", "state transition rejected")
	}
	r.intact = false
	return false
}

// actionsCandidate reports whether requested actions may be considered at
// all; execution additionally requires a roadmap pass and no blockers.
func (r *run) actionsCandidate(wfState string) bool {
	switch {
	case !r.trusted():
		r.block(contract.BlockerRefused, "no_trusted_host", "privileged actions require the protected CI host")
		return false
	case !r.intact:
		return false
	case wfState != "publication_ready":
		r.block(contract.BlockerExternalPrerequisite, "publication_not_ready", "requested actions wait for publication readiness ("+wfState+")")
		return false
	}
	return true
}

// roadmapConsistent runs the read-only roadmap validation (pair
// consistency, PRD references, delivery evidence). It never writes.
func (r *run) roadmapConsistent() bool {
	_, code, err := roadmaps.Run(r.root, r.stateDir, "validate", false)
	return err == nil && code == contract.ExitOK
}

// reconcileInFlight settles uncertain journal entries of this job that this
// run will not execute, by observation only: it never retries them.
func (r *run) reconcileInFlight(job state.Job, executing bool) (state.Job, bool) {
	if !r.intact {
		return job, true
	}
	requested := map[contract.ActionID]bool{}
	if executing {
		for _, in := range r.intents(job) {
			requested[in.ID()] = true
		}
	}
	entries, err := r.store.ListActions(state.ActionInFlight)
	if err != nil {
		r.block(contract.BlockerValidation, "journal_unreadable", "action journal unreadable")
		r.intact = false
		return job, false
	}
	for _, e := range entries {
		if e.Intent.Job != job.ID || requested[e.ID] {
			continue
		}
		if r.apply && r.trusted() {
			if p := r.provider(e.Intent); p != nil {
				obs, err := p.Observe(r.ctx, e.ID, e.Intent)
				if err == nil && obs.State == execution.ObservedApplied {
					if _, err := r.store.CompleteAttempt(e.ID, e.Attempts, obs.Result); err == nil {
						continue
					}
				}
				if err == nil && obs.State == execution.ObservedAbsent && time.Since(e.UpdatedAt) >= execution.DefaultSettleAfter {
					if _, err := r.store.FailAttempt(e.ID, e.Attempts, execution.CodeReconciledAbsent, true); err == nil {
						continue
					}
				}
			}
		}
		r.block(contract.BlockerExternalPrerequisite, "action_uncertain:"+string(e.ID), "earlier action outcome unconfirmed; reconcile before retry")
	}
	if !r.apply || !r.trusted() {
		return job, true
	}
	// Every protected resume re-derives a pending publication request from
	// the journal only (no effect, no retry), so a result settled by this or
	// an interrupted earlier run is never left stale.
	lc := execution.Lifecycle{Store: r.store, Repository: r.facts.Repository, RepoRoot: r.root}
	out, err := lc.ResyncPublication(job.ID, job.Revision)
	if !r.storeErr(err) {
		return job, false
	}
	return out, true
}

// provider returns the provider that may observe or apply intent: the local
// roadmap refresh provider for its own intents, otherwise the host's.
func (r *run) provider(in contract.ActionIntent) execution.Provider {
	if isRefresh(in) {
		return refreshProvider{repo: roadmap.OpenContext(r.ctx, r.root)}
	}
	return r.host.Provider(in.Kind)
}

// accept applies a host-supplied operator acceptance. Acceptance is never
// inferred, and failure to apply it is reported, not blocking.
func (r *run) accept(job state.Job) (state.Job, bool) {
	a := r.facts.Acceptance
	if !r.trusted() || !r.apply || !r.intact || a == nil {
		return job, true
	}
	lc := execution.Lifecycle{Store: r.store, Repository: r.facts.Repository, RepoRoot: r.root}
	out, err := lc.Accept(job.ID, *a)
	switch {
	case err == nil:
		return out, true
	case errors.Is(err, execution.ErrAcceptance), errors.Is(err, execution.ErrNotComplete):
		return job, true // stale, foreign or premature: re-acceptance is offered below
	}
	return job, r.storeErr(err)
}

func (r *run) intents(job state.Job) []contract.ActionIntent {
	out := make([]contract.ActionIntent, 0, len(r.in.Actions))
	for _, a := range r.in.Actions {
		out = append(out, contract.ActionIntent{Kind: a.Kind, Repository: r.facts.Repository, Revision: r.facts.Revision,
			Job: job.ID, Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment, Params: a.Params})
	}
	return out
}

// execute runs requested effects in order, stopping at the first that does
// not succeed, then derives publication from the journal.
func (r *run) execute(job state.Job) (state.Job, bool) {
	intents := r.intents(job)
	providers := map[contract.ActionKind]execution.Provider{}
	for _, in := range intents {
		p := r.host.Provider(in.Kind)
		if p == nil {
			r.block(contract.BlockerRefused, "no_provider:"+string(in.Kind), "no protected provider for "+string(in.Kind))
			return job, true
		}
		providers[in.Kind] = p
	}
	ex := &execution.Executor{Store: r.store, Host: r.host, Providers: providers}
	if r.in.Restrict != nil {
		ex.Restrictions = &authority.Restrictions{Allowed: *r.in.Restrict}
	}
	var requested []contract.ActionID
	for _, in := range intents {
		requested = append(requested, in.ID())
	}
	// Persist the whole request before any effect: an interrupted run leaves
	// it pending and recorded, so a later observation can settle it.
	lc := execution.Lifecycle{Store: r.store, Repository: r.facts.Repository, RepoRoot: r.root}
	out, err := lc.SyncRequested(job.ID, job.Revision, requested...)
	if !r.storeErr(err) {
		return job, false
	}
	job = out
	for _, in := range intents {
		rep, _ := ex.Execute(r.ctx, in, in.ID())
		if rep.Outcome != contract.OutcomeOK {
			if b := rep.Blocker(); b != nil {
				r.blockers = append(r.blockers, *b)
			}
			break
		}
		ref := string(rep.ActionID)
		if rep.Result != nil && rep.Result.ExternalRef != "" {
			ref = rep.Result.ExternalRef
		}
		r.addEvidence(contract.NewEvidenceRef(contract.EvidenceOperation, ref, "", in.Revision))
	}
	// Actions refused before journaling or never attempted keep it pending.
	out, err = lc.SyncRequested(job.ID, job.Revision, requested...)
	if !r.storeErr(err) {
		return job, false
	}
	return out, true
}

// handoff writes the read-only handoff to <stateDir>/handoffs/<job>.json and
// references it by digest. It needs request references and resume mode.
func (r *run) handoff(job state.Job) {
	if !r.apply {
		return
	}
	requests := r.in.Requests
	if len(requests) == 0 {
		// Refresh an existing handoff from its own validated, same-job,
		// same-repository request references; never leave it stale. They
		// are references only and confer no authority.
		prior, found, err := readHandoff(filepath.Join(r.stateDir, "handoffs"), job.ID)
		if !found {
			return
		}
		if err != nil || prior.Handoff.Job.ID != job.ID || prior.Handoff.Repository != r.facts.Repository || len(prior.Handoff.Requests) == 0 {
			r.block(contract.BlockerValidation, "handoff_failed", "prior handoff unreadable or foreign; resume with request references to refresh it")
			return
		}
		requests = prior.Handoff.Requests
	}
	lc := execution.Lifecycle{Store: r.store, Repository: r.facts.Repository, RepoRoot: r.root}
	in := execution.HandoffInput{Requests: requests, Blockers: sortBlockers(r.blockers)}
	if r.trusted() {
		in.Approvals = workflow.Applicable(r.wf)
		in.Decisions = r.decisions(in.Approvals)
	}
	seen := map[string]bool{}
	for _, b := range in.Blockers {
		if (b.Kind == contract.BlockerHumanDecision || b.Kind == contract.BlockerAuthorization) && !seen[b.ID] {
			seen[b.ID] = true
			in.Questions = append(in.Questions, b.ID+": "+b.Message)
		}
	}
	view, err := lc.Handoff(job.ID, in)
	var buf bytes.Buffer
	if err == nil {
		err = contract.Encode(&buf, view)
	}
	if err == nil {
		err = writeFile(r.ctx, filepath.Join(r.stateDir, "handoffs"), job.ID+".json", buf.Bytes())
	}
	if err != nil {
		r.block(contract.BlockerValidation, "handoff_failed", "handoff could not be produced")
		return
	}
	r.addEvidence(contract.NewEvidenceRef(contract.EvidenceArtifact, "nitm-state://handoffs/"+job.ID+".json",
		contract.Digest(buf.Bytes()), view.CurrentRevision))
}

// writeFile atomically replaces dir/name with data unless it already holds it.
func writeFile(ctx context.Context, dir, name string, data []byte) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if fi, err := os.Lstat(dir); err != nil || fi.Mode()&fs.ModeSymlink != 0 || !fi.IsDir() {
		return errors.New("continuation: unsafe handoff directory")
	}
	target := filepath.Join(dir, name)
	// Only a regular file can be the same handoff; a pipe would be waited on.
	if fi, err := os.Lstat(target); err == nil && fi.Mode().IsRegular() && fi.Size() == int64(len(data)) {
		if old, err := os.ReadFile(target); err == nil && bytes.Equal(old, data) {
			return nil
		}
	}
	f, err := os.CreateTemp(dir, "h-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return filereplace.Replace(ctx, f.Name(), target, filereplace.DefaultWait)
}

var severity = map[contract.BlockerKind]int{
	contract.BlockerExternalPrerequisite: 1,
	contract.BlockerHumanDecision:        2,
	contract.BlockerAuthorization:        2,
	contract.BlockerRefused:              3,
	contract.BlockerValidation:           4,
}

// sortBlockers orders blockers most severe first (stable), so bounding keeps
// the ones that determine the outcome.
func sortBlockers(b []contract.Blocker) []contract.Blocker {
	out := append([]contract.Blocker(nil), b...)
	sort.SliceStable(out, func(i, j int) bool { return severity[out[i].Kind] > severity[out[j].Kind] })
	return out
}

func (r *run) finish() (contract.Decision, error) {
	d := contract.Decision{SchemaVersion: contract.SchemaVersion, Job: r.ref, State: r.stateName, Route: r.route,
		Outcome: contract.OutcomeOK, NextActions: r.next, Blockers: sortBlockers(r.blockers), Evidence: r.evidence}
	if len(d.Blockers) > 0 {
		d.Outcome = map[int]contract.Outcome{1: contract.OutcomeWaiting, 2: contract.OutcomeDecisionRequired,
			3: contract.OutcomeRefused, 4: contract.OutcomeFailure}[severity[d.Blockers[0].Kind]]
	}
	d.Bound()
	if err := d.Validate(); err != nil {
		return contract.Decision{}, fmt.Errorf("continuation: internal: %w", err)
	}
	return d, nil
}

func cloneJob(j state.Job) (state.Job, error) {
	data, err := json.Marshal(j)
	if err != nil {
		return state.Job{}, err
	}
	var out state.Job
	err = json.Unmarshal(data, &out)
	out.Revision = j.Revision
	return out, err
}
