// Package execution performs approved external effects (task T9: FR-7, FR-8,
// AC-5, AC-7, AC-8, AC-14) on top of the state journal and the authority
// service.
//
// For every effect the Executor:
//
//  1. Requires the intent first, with its exact stable ID, and persists the
//     intent in the journal before anything else.
//  2. Serializes concurrent events for the same action (in process with a
//     keyed lock, across processes with state.BeginAttempt).
//  3. Reconciles an in-flight attempt through the protected provider before
//     any retry. A slow or unconfirmed attempt is never retried: only an
//     attempt older than SettleAfter that the provider proves absent may run
//     again, and the provider must still deduplicate on the action ID.
//     Journal writes name the observed attempt, so a stale observation never
//     settles or releases a newer attempt. Only a roadmap_write with
//     Params["operation"] == "resolve_pending" may resume a provider-proved
//     partial state under the same attempt, after fresh authorization.
//  4. Calls authority.Authorize immediately before the effect. Authority
//     comes only from the trusted host; job records, CI inputs and repository
//     content are never consulted.
//  5. Records the outcome. An error that does not prove the effect was not
//     applied leaves the attempt uncertain, so it is reconciled later
//     instead of being repeated.
//
// The package never handles credentials. Providers obtain them out of band
// from a trusted credential broker or CI secret store.
package execution

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// ObservedState is what a protected provider reports about an action's
// idempotency key.
type ObservedState string

const (
	// ObservedApplied: the effect keyed by the action ID exists.
	ObservedApplied ObservedState = "applied"
	// ObservedAbsent: the provider proves no effect exists for the key, and
	// a later Apply with the same key is still deduplicated.
	ObservedAbsent ObservedState = "absent"
	// ObservedUnknown: the provider cannot tell (for example, it is still
	// processing the request or the result is partial).
	ObservedUnknown ObservedState = "unknown"
	// ObservedResumable: the provider has positively proved a partial state
	// that the same Apply can safely finish. Only ActionRoadmapWrite intents
	// with Params["operation"] == "resolve_pending" may use it (see Resumable). The
	// provider's Apply must be idempotent, lock-checked, and only complete
	// the retirement. For any other intent it is treated as unknown.
	ObservedResumable ObservedState = "resumable"
)

// OpResolvePending is the only operation that may resume an in-flight
// attempt after an ObservedResumable observation.
const OpResolvePending = "resolve_pending"

// Resumable reports whether intent may continue an in-flight attempt after
// an ObservedResumable observation.
func Resumable(intent contract.ActionIntent) bool {
	return intent.Kind == contract.ActionRoadmapWrite && intent.Params["operation"] == OpResolvePending
}

// Observation is a provider's answer to Observe.
type Observation struct {
	State  ObservedState
	Result *state.ActionResult
}

// Provider performs one kind of external effect. Implementations run inside
// the trusted execution boundary, obtain credentials from a broker, and must:
//
//   - use id as the provider idempotency key, so repeating Apply with the same
//     id never produces a second effect;
//   - act only on the exact intent (for example merge only when the head
//     matches intent.Revision);
//   - return *NotAppliedError only when the effect was definitely not applied;
//     any other error is treated as an uncertain outcome;
//   - answer Observe from the protected provider, not from local or
//     repository state.
type Provider interface {
	Apply(ctx context.Context, id contract.ActionID, intent contract.ActionIntent) (*state.ActionResult, error)
	Observe(ctx context.Context, id contract.ActionID, intent contract.ActionIntent) (Observation, error)
}

// ProviderFuncs adapts domain callbacks (for example tracker set_parent or
// roadmap pending-entry operations implemented by T8/T11) to Provider. Both
// functions are required; a nil function fails closed.
type ProviderFuncs struct {
	ApplyFunc   func(context.Context, contract.ActionID, contract.ActionIntent) (*state.ActionResult, error)
	ObserveFunc func(context.Context, contract.ActionID, contract.ActionIntent) (Observation, error)
}

// Apply calls ApplyFunc, or reports a proven non-application when it is nil.
func (f ProviderFuncs) Apply(ctx context.Context, id contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
	if f.ApplyFunc == nil {
		return nil, &NotAppliedError{Code: CodeNoProvider}
	}
	return f.ApplyFunc(ctx, id, in)
}

// Observe calls ObserveFunc, or reports unknown when it is nil.
func (f ProviderFuncs) Observe(ctx context.Context, id contract.ActionID, in contract.ActionIntent) (Observation, error) {
	if f.ObserveFunc == nil {
		return Observation{State: ObservedUnknown}, nil
	}
	return f.ObserveFunc(ctx, id, in)
}

// NotAppliedError is returned by a provider that has proven the effect was
// not applied. Code is a short identifier such as "http_409"; it must not
// contain free text or credentials. Retryable permits a later attempt.
type NotAppliedError struct {
	Code      string
	Retryable bool
}

func (e *NotAppliedError) Error() string { return "execution: not applied: " + e.Code }

// Report is the result of one Execute call.
type Report struct {
	ActionID contract.ActionID   `json:"actionId"`
	Outcome  contract.Outcome    `json:"outcome"`
	Status   state.ActionStatus  `json:"status,omitempty"`
	Attempt  int                 `json:"attempt,omitempty"`
	Result   *state.ActionResult `json:"result,omitempty"`
	// Code is a short reason identifier (no free text).
	Code string `json:"code,omitempty"`
	// Replayed is true when the effect was already recorded or observed and
	// this call performed no new effect.
	Replayed bool `json:"replayed,omitempty"`
}

// Blocker returns the contract blocker matching a non-ok outcome, or nil.
func (r Report) Blocker() *contract.Blocker {
	kind := map[contract.Outcome]contract.BlockerKind{
		contract.OutcomeFailure:          contract.BlockerValidation,
		contract.OutcomeWaiting:          contract.BlockerExternalPrerequisite,
		contract.OutcomeRefused:          contract.BlockerRefused,
		contract.OutcomeDecisionRequired: contract.BlockerAuthorization,
	}[r.Outcome]
	if kind == "" {
		return nil
	}
	return &contract.Blocker{ID: "execution:" + string(r.ActionID), Kind: kind, Message: "action " + r.Code}
}

// Executor runs guarded external effects. Store, Host and Providers are
// required. The zero values of the optional fields are safe.
type Executor struct {
	Store *state.Store
	// Host supplies current trusted policy, grants, revocations, time and
	// host protection results on every call.
	Host authority.Host
	// Restrictions are untrusted project restrictions; they can only narrow.
	Restrictions *authority.Restrictions
	// Providers maps each action kind to its provider.
	Providers map[contract.ActionKind]Provider
	// SettleAfter is how long an in-flight attempt must be left before a
	// proven-absent observation may release it for retry. Defaults to 15
	// minutes. An applied observation is reconciled at any time.
	SettleAfter time.Duration
	// Now returns the current time for settle checks; defaults to time.Now.
	// Use the same clock as the store.
	Now func() time.Time

	locks keyedLock
}

// Reason codes reported in Report.Code.
const (
	CodeInvalidIntent   = "invalid_intent"
	CodeIDMismatch      = "action_id_mismatch"
	CodeCredentialParam = "credential_parameter"
	CodeNoProvider      = "no_provider"
	CodeRefused         = "authority_refused"
	CodeInFlight        = "in_flight"
	CodeUnconfirmed     = "outcome_unconfirmed"
	CodeAckNotRecorded  = "ack_not_recorded"
	CodeCanceled        = "canceled"
	CodeFailed          = "failed_permanently"
	CodeApplied         = "applied"
	CodeNotApplied      = "not_applied"
	// CodeResumed: a proven-partial resolve_pending was finished under its
	// existing attempt.
	CodeResumed = "resumed"
	// CodeResumeUnsupported: a provider reported resumable for an intent
	// that may not resume; treated as unknown.
	CodeResumeUnsupported = "resume_unsupported"
	// CodeReconciledAbsent: journal failure code for a settled attempt the
	// provider proved absent.
	CodeReconciledAbsent = "reconciled_not_applied"
)

var (
	// ErrMisconfigured reports a missing store, host or provider map.
	ErrMisconfigured = errors.New("execution: executor misconfigured")
	codePattern      = regexp.MustCompile(`^[a-z0-9][a-z0-9._:/-]{0,79}$`)
	credentialWords  = []string{"token", "secret", "password", "passwd", "credential", "apikey", "api_key", "api-key", "private_key", "privatekey", "authorization", "cookie"}
)

// Execute performs intent at most once. id must equal intent.ID(). It is safe
// to call repeatedly and concurrently for the same intent: replays return the
// recorded result without a new effect. The returned error carries storage or
// configuration failures; the Report outcome is always set.
func (e *Executor) Execute(ctx context.Context, intent contract.ActionIntent, id contract.ActionID) (Report, error) {
	r := Report{ActionID: id}
	if e == nil || e.Store == nil || e.Host == nil || e.Providers == nil {
		return e.fail(r, contract.OutcomeFailure, CodeInvalidIntent), ErrMisconfigured
	}
	if err := intent.Validate(); err != nil {
		return e.fail(r, contract.OutcomeFailure, CodeInvalidIntent), nil
	}
	if !id.Valid() || intent.ID() != id {
		return e.fail(r, contract.OutcomeFailure, CodeIDMismatch), nil
	}
	if hasCredentialParam(intent) {
		return e.fail(r, contract.OutcomeRefused, CodeCredentialParam), nil
	}
	provider := e.Providers[intent.Kind]
	if provider == nil {
		return e.fail(r, contract.OutcomeRefused, CodeNoProvider), nil
	}

	unlock := e.locks.lock(id)
	defer unlock()

	entry, _, err := e.Store.RecordIntent(intent)
	if err != nil {
		return e.fail(r, contract.OutcomeFailure, "journal_error"), err
	}
	r.Status, r.Attempt = entry.Status, entry.Attempts

	switch entry.Status {
	case state.ActionSucceeded:
		return replayed(r, entry), nil
	case state.ActionFailed:
		r.Outcome, r.Code = contract.OutcomeFailure, CodeFailed
		return r, nil
	case state.ActionInFlight:
		done, rep, err := e.reconcile(ctx, provider, entry, r)
		if done || err != nil {
			return rep, err
		}
		r = rep
	}
	return e.attempt(ctx, provider, intent, r)
}

// reconcile settles an in-flight entry. done=false means the observed attempt
// was proven absent and released, so a new attempt may begin. Every write is
// guarded by the observed attempt number, so an outcome observed for one
// attempt never settles or releases a newer one.
func (e *Executor) reconcile(ctx context.Context, p Provider, entry state.ActionEntry, r Report) (bool, Report, error) {
	obs, err := p.Observe(ctx, entry.ID, entry.Intent)
	if err != nil {
		obs = Observation{State: ObservedUnknown}
	}
	switch obs.State {
	case ObservedApplied:
		settled, err := e.Store.CompleteAttempt(entry.ID, entry.Attempts, obs.Result)
		if err != nil {
			return e.afterStale(r, err)
		}
		return true, replayed(r, settled), nil
	case ObservedAbsent:
		if e.now().Sub(entry.UpdatedAt) < e.settleAfter() {
			r.Outcome, r.Code = contract.OutcomeWaiting, CodeInFlight
			return true, r, nil
		}
		settled, err := e.Store.FailAttempt(entry.ID, entry.Attempts, CodeReconciledAbsent, true)
		if err != nil {
			return e.afterStale(r, err)
		}
		r.Status = settled.Status
		return false, r, nil
	case ObservedResumable:
		if !Resumable(entry.Intent) {
			r.Outcome, r.Code = contract.OutcomeWaiting, CodeResumeUnsupported
			return true, r, nil
		}
		rep, err := e.resume(ctx, p, entry, r)
		return true, rep, err
	default:
		r.Outcome, r.Code = contract.OutcomeWaiting, CodeUnconfirmed
		return true, r, nil
	}
}

// resume finishes a proven-partial resolve_pending under the existing
// in-flight attempt. Authority is revalidated immediately before Apply. Every
// failure leaves the attempt in flight (uncertain); nothing is released.
func (e *Executor) resume(ctx context.Context, p Provider, entry state.ActionEntry, r Report) (Report, error) {
	r.Status, r.Attempt = entry.Status, entry.Attempts
	if ctx.Err() != nil {
		r.Outcome, r.Code = contract.OutcomeWaiting, CodeCanceled
		return r, nil
	}
	if err := authority.Authorize(ctx, e.Host, entry.Intent, e.Restrictions); err != nil {
		r.Outcome, r.Code = contract.OutcomeRefused, CodeRefused
		return r, nil
	}
	result, err := p.Apply(ctx, entry.ID, entry.Intent)
	if err != nil {
		r.Outcome, r.Code = contract.OutcomeWaiting, CodeUnconfirmed
		return r, nil
	}
	done, err := e.Store.CompleteAttempt(entry.ID, entry.Attempts, result)
	if err != nil {
		_, rep, err := e.afterStale(r, err)
		return rep, err
	}
	r.Outcome, r.Code, r.Status, r.Result = contract.OutcomeOK, CodeResumed, done.Status, done.Result
	return r, nil
}

// afterStale handles a journal write rejected because the observed attempt
// is no longer current (a concurrent process moved on) or already settled.
// It never retries the effect: a recorded success is reported as a replay,
// anything else waits.
func (e *Executor) afterStale(r Report, cause error) (bool, Report, error) {
	cur, err := e.Store.GetAction(r.ActionID)
	if err != nil {
		r.Outcome, r.Code = contract.OutcomeWaiting, CodeAckNotRecorded
		return true, r, errors.Join(cause, err)
	}
	if cur.Status == state.ActionSucceeded {
		return true, replayed(r, cur), nil
	}
	r.Outcome, r.Code, r.Status, r.Attempt = contract.OutcomeWaiting, CodeInFlight, cur.Status, cur.Attempts
	if errors.Is(cause, state.ErrConflict) || errors.Is(cause, state.ErrTransition) {
		return true, r, nil
	}
	return true, r, cause
}

func (e *Executor) attempt(ctx context.Context, p Provider, intent contract.ActionIntent, r Report) (Report, error) {
	id := r.ActionID
	entry, err := e.Store.BeginAttempt(id)
	switch {
	case errors.Is(err, state.ErrAlreadySucceeded):
		return replayed(r, entry), nil
	case errors.Is(err, state.ErrOutcomeUncertain):
		r.Outcome, r.Code, r.Status = contract.OutcomeWaiting, CodeInFlight, state.ActionInFlight
		return r, nil
	case errors.Is(err, state.ErrActionFailed):
		r.Outcome, r.Code = contract.OutcomeFailure, CodeFailed
		return r, nil
	case err != nil:
		r.Outcome, r.Code = contract.OutcomeWaiting, CodeInFlight
		return r, err
	}
	r.Status, r.Attempt = entry.Status, entry.Attempts

	// Nothing has been sent yet, so these failures are proven not applied.
	if ctx.Err() != nil {
		return e.release(r, CodeCanceled, true, contract.OutcomeWaiting)
	}
	if err := authority.Authorize(ctx, e.Host, intent, e.Restrictions); err != nil {
		return e.release(r, CodeRefused, true, contract.OutcomeRefused)
	}

	result, applyErr := p.Apply(ctx, id, intent)
	var na *NotAppliedError
	switch {
	case applyErr == nil:
		done, err := e.Store.CompleteAttempt(id, entry.Attempts, result)
		if err != nil {
			// The effect happened but was not recorded; leave it in flight
			// so the next call reconciles instead of repeating it.
			r.Outcome, r.Code = contract.OutcomeWaiting, CodeAckNotRecorded
			return r, err
		}
		r.Outcome, r.Code, r.Status, r.Result = contract.OutcomeOK, CodeApplied, done.Status, done.Result
		return r, nil
	case errors.As(applyErr, &na):
		code := na.Code
		if !codePattern.MatchString(code) {
			code = CodeNotApplied
		}
		outcome := contract.OutcomeFailure
		if na.Retryable {
			outcome = contract.OutcomeWaiting
		}
		return e.release(r, code, na.Retryable, outcome)
	default:
		r.Outcome, r.Code = contract.OutcomeWaiting, CodeUnconfirmed
		return r, nil
	}
}

func (e *Executor) release(r Report, code string, retryable bool, outcome contract.Outcome) (Report, error) {
	entry, err := e.Store.FailAttempt(r.ActionID, r.Attempt, code, retryable)
	if err != nil {
		r.Outcome, r.Code = contract.OutcomeWaiting, CodeInFlight
		return r, err
	}
	r.Status, r.Outcome, r.Code = entry.Status, outcome, code
	return r, nil
}

func (e *Executor) fail(r Report, o contract.Outcome, code string) Report {
	r.Outcome, r.Code = o, code
	return r
}

func replayed(r Report, entry state.ActionEntry) Report {
	r.Outcome, r.Code, r.Replayed = contract.OutcomeOK, CodeApplied, true
	r.Status, r.Attempt, r.Result = entry.Status, entry.Attempts, entry.Result
	return r
}

func (e *Executor) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now()
}

func (e *Executor) settleAfter() time.Duration {
	if e.SettleAfter > 0 {
		return e.SettleAfter
	}
	return DefaultSettleAfter
}

// DefaultSettleAfter protects an active attempt from premature absence.
const DefaultSettleAfter = 15 * time.Minute

// hasCredentialParam refuses intents whose parameter keys look like
// credentials. It cannot inspect values; providers must still never accept
// secrets through intents.
func hasCredentialParam(intent contract.ActionIntent) bool {
	for k := range intent.Params {
		lk := strings.ToLower(k)
		for _, w := range credentialWords {
			if strings.Contains(lk, w) {
				return true
			}
		}
	}
	return false
}

// keyedLock serializes work per action ID inside one process.
type keyedLock struct {
	mu    sync.Mutex
	locks map[contract.ActionID]*lockEntry
}

type lockEntry struct {
	mu   sync.Mutex
	refs int
}

func (k *keyedLock) lock(id contract.ActionID) func() {
	k.mu.Lock()
	if k.locks == nil {
		k.locks = map[contract.ActionID]*lockEntry{}
	}
	l := k.locks[id]
	if l == nil {
		l = &lockEntry{}
		k.locks[id] = l
	}
	l.refs++
	k.mu.Unlock()
	l.mu.Lock()
	return func() {
		l.mu.Unlock()
		k.mu.Lock()
		if l.refs--; l.refs == 0 {
			delete(k.locks, id)
		}
		k.mu.Unlock()
	}
}
