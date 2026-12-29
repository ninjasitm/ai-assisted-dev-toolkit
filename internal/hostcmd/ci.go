// Package hostcmd adapts an operator-controlled command to protected hosts.
package hostcmd

import (
	"context"
	"errors"
	"regexp"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/continuation"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

var errCI = errors.New("hostcmd: protected CI operation refused")
var (
	ciRefused     = errors.Join(ErrRefused, continuation.ErrHostRefused)
	ciInvalid     = errors.Join(ErrProtocol, continuation.ErrHostInvalid)
	ciUnavailable = errors.Join(ErrUnavailable, continuation.ErrHostUnavailable)
)
var immutableRevision = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)
var runID = regexp.MustCompile(`^[a-zA-Z0-9._:/-]{1,256}$`)

// classifyCI never exposes command output or an arbitrary transport error.
func classifyCI(err error) error {
	switch {
	case errors.Is(err, ErrRefused), errors.Is(err, ErrUnsupported):
		return ciRefused
	case errors.Is(err, ErrProtocol):
		return ciInvalid
	default:
		return ciUnavailable
	}
}

// RunIdentity is attested by the operator command, not the project or event.
type RunIdentity struct {
	Repository  string `json:"repository"`
	Revision    string `json:"revision"`
	WorkflowRef string `json:"workflowRef"`
	Environment string `json:"environment"`
	RunID       string `json:"runId"`
	Protected   bool   `json:"protected"`
}

type CI struct {
	client         *Client
	root, stateDir string
	validate       bool
	mu             sync.Mutex
	identity       *RunIdentity
	call           func(context.Context, string, any, any) error
}

// NewCI constructs a protected CI host. Validation mode forbids external writes.
func NewCI(client *Client, root, stateDir string, validate bool) *CI {
	h := &CI{client: client, root: root, stateDir: stateDir, validate: validate}
	if client != nil {
		h.call = client.Call
	}
	return h
}

func member(values []string, v string) bool {
	if v == "" {
		return false
	}
	for _, x := range values {
		if x == v {
			return true
		}
	}
	return false
}

// RunIdentity reattests the protected run on every call and rejects drift.
func (h *CI) RunIdentity(ctx context.Context) (RunIdentity, error) {
	if h == nil || h.client == nil || h.call == nil || ctx == nil {
		return RunIdentity{}, ciRefused
	}
	if ctx.Err() != nil {
		return RunIdentity{}, ciUnavailable
	}
	var id RunIdentity
	if err := h.call(ctx, "hello", struct{}{}, &id); err != nil {
		return RunIdentity{}, classifyCI(err)
	}
	if ctx.Err() != nil {
		return RunIdentity{}, ciUnavailable
	}
	if id.Repository == "" || id.WorkflowRef == "" || id.Environment == "" || !immutableRevision.MatchString(id.Revision) || !runID.MatchString(id.RunID) {
		return RunIdentity{}, ciInvalid
	}
	if !id.Protected || id.Repository != h.client.Repository || !member(h.client.WorkflowRefs, id.WorkflowRef) || !member(h.client.Environments, id.Environment) {
		return RunIdentity{}, ciRefused
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.identity != nil && *h.identity != id {
		return RunIdentity{}, ciRefused
	}
	if h.identity == nil {
		copy := id
		h.identity = &copy
	}
	return id, nil
}

type factsRequest struct {
	Job      string      `json:"job"`
	Identity RunIdentity `json:"identity"`
}
type factsResponse struct {
	Identity RunIdentity        `json:"identity"`
	Facts    continuation.Facts `json:"facts"`
}
type currentRequest struct {
	Intent   contract.ActionIntent `json:"intent"`
	Identity RunIdentity           `json:"identity"`
}
type currentResponse struct {
	Identity RunIdentity     `json:"identity"`
	Facts    authority.Facts `json:"facts"`
}

func (h *CI) Facts(ctx context.Context, job string) (continuation.Facts, error) {
	id, err := h.RunIdentity(ctx)
	if err != nil {
		return continuation.Facts{}, err
	}
	if job == "" {
		return continuation.Facts{}, ciRefused
	}
	var out factsResponse
	if err := h.call(ctx, "facts", factsRequest{job, id}, &out); err != nil {
		return continuation.Facts{}, classifyCI(err)
	}
	if ctx.Err() != nil {
		return continuation.Facts{}, ciUnavailable
	}
	if out.Identity == (RunIdentity{}) || out.Facts.Repository == "" || out.Facts.Revision == "" {
		return continuation.Facts{}, ciInvalid
	}
	if out.Identity != id || out.Facts.Repository != id.Repository || out.Facts.Revision != id.Revision {
		return continuation.Facts{}, ciRefused
	}
	if after, err := h.RunIdentity(ctx); err != nil || after != id {
		if err != nil {
			return continuation.Facts{}, err
		}
		return continuation.Facts{}, ciRefused
	}
	return out.Facts, nil
}

type rawAuthority struct{ h *CI }

func (r rawAuthority) Current(ctx context.Context, in contract.ActionIntent) (authority.Facts, error) {
	id, err := r.h.RunIdentity(ctx)
	if err != nil || in.Validate() != nil || in.Repository != id.Repository || in.Revision != id.Revision || (in.Environment != "" && in.Environment != id.Environment) || (in.Kind == contract.ActionDeploy && in.Environment != id.Environment) {
		return authority.Facts{}, errCI
	}
	var out currentResponse
	if r.h.call(ctx, "current", currentRequest{in, id}, &out) != nil || ctx.Err() != nil || out.Identity != id {
		return authority.Facts{}, errCI
	}
	if after, err := r.h.RunIdentity(ctx); err != nil || after != id {
		return authority.Facts{}, errCI
	}
	out.Facts.Now = time.Now().UTC()
	return out.Facts, nil
}

// Current re-reads operator policy and live protected facts for each action.
func (h *CI) Current(ctx context.Context, in contract.ActionIntent) (authority.Facts, error) {
	if h == nil {
		return authority.Facts{}, errCI
	}
	return (authority.PolicyHost{Host: rawAuthority{h}, ProjectRoot: h.root, StateRoot: h.stateDir}).Current(ctx, in)
}

type actionRequest struct {
	ID       contract.ActionID     `json:"id"`
	Intent   contract.ActionIntent `json:"intent"`
	Identity RunIdentity           `json:"identity"`
}

// The apply broker must atomically revalidate live authority, revocations and
// protections for this exact identity, intent and ID as it performs the effect.
// It must deduplicate by ID; a lost acknowledgement is always uncertain.
type actionResponse struct {
	Identity RunIdentity             `json:"identity"`
	State    execution.ObservedState `json:"state"`
	Result   *state.ActionResult     `json:"result,omitempty"`
}
type ciProvider struct {
	h    *CI
	kind contract.ActionKind
}

// Provider supplies only external publication actions; local and tracker effects
// use their own providers.
func (h *CI) Provider(kind contract.ActionKind) execution.Provider {
	if h == nil {
		return nil
	}
	switch kind {
	case contract.ActionPush, contract.ActionCreatePR, contract.ActionMerge, contract.ActionRelease, contract.ActionDeploy:
		return ciProvider{h, kind}
	}
	return nil
}
func (p ciProvider) request(ctx context.Context, op string, id contract.ActionID, in contract.ActionIntent) (actionResponse, error) {
	if in.Validate() != nil || in.Kind != p.kind || !id.Valid() || id != in.ID() {
		return actionResponse{}, errCI
	}
	identity, err := p.h.RunIdentity(ctx)
	if err != nil || in.Repository != identity.Repository || (in.Environment != "" && in.Environment != identity.Environment) || (in.Kind == contract.ActionDeploy && in.Environment != identity.Environment) || (op == "apply" && in.Revision != identity.Revision) {
		return actionResponse{}, errCI
	}
	var out actionResponse
	if p.h.call(ctx, op, actionRequest{id, in, identity}, &out) != nil || ctx.Err() != nil || out.Identity != identity {
		return actionResponse{}, errCI
	}
	if after, err := p.h.RunIdentity(ctx); err != nil || after != identity {
		return actionResponse{}, errCI
	}
	return out, nil
}
func (p ciProvider) Apply(ctx context.Context, id contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
	if ctx == nil || p.h.validate || in.Validate() != nil || id != in.ID() || in.Kind != p.kind || authority.Authorize(ctx, p.h, in, nil) != nil {
		return nil, errCI
	}
	out, err := p.request(ctx, "apply", id, in)
	if err != nil || out.State != execution.ObservedApplied {
		return nil, errCI
	}
	return out.Result, nil
}
func (p ciProvider) Observe(ctx context.Context, id contract.ActionID, in contract.ActionIntent) (execution.Observation, error) {
	out, err := p.request(ctx, "observe", id, in)
	if err != nil {
		return execution.Observation{State: execution.ObservedUnknown}, errCI
	}
	switch out.State {
	case execution.ObservedApplied:
		return execution.Observation{State: out.State, Result: out.Result}, nil
	case execution.ObservedAbsent, execution.ObservedUnknown:
		if out.Result == nil {
			return execution.Observation{State: out.State}, nil
		}
	}
	return execution.Observation{State: execution.ObservedUnknown}, errCI
}

var _ continuation.Host = (*CI)(nil)
