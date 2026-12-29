package hostcmd

import (
	"context"
	"errors"
	"reflect"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/syncer"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

var errTracker = errors.New("protected tracker: invalid or changed host response")

type trackerIdentity interface {
	RunIdentity(context.Context) (RunIdentity, error)
}

type TrackerCandidate struct {
	Source    contract.PendingReconciliation `json:"source"`
	Candidate tracker.Candidate              `json:"candidate"`
}
type TrackerFacts struct {
	Identity      RunIdentity                      `json:"identity"`
	Scope         tracker.Scope                    `json:"scope"`
	Sources       []contract.PendingReconciliation `json:"sources"`
	Candidates    []TrackerCandidate               `json:"candidates"`
	Restrictions  *authority.Restrictions          `json:"restrictions"`
	ParentChanges []syncer.ParentChange            `json:"parentChanges"`
}

type Tracker struct {
	ci       trackerIdentity
	identity RunIdentity
	scope    tracker.Scope
	invoke   func(context.Context, string, any, any) error
}

func NewTracker(client *Client, ci trackerIdentity, identity RunIdentity) *Tracker {
	t := &Tracker{ci: ci, identity: identity}
	if client != nil {
		t.invoke = client.Call
	}
	return t
}
func (t *Tracker) call(ctx context.Context, op string, req, out any, identity *RunIdentity) error {
	before, err := t.ci.RunIdentity(ctx)
	if err != nil || !reflect.DeepEqual(before, t.identity) {
		return errTracker
	}
	if t.invoke == nil {
		return errTracker
	}
	if err := t.invoke(ctx, op, req, out); err != nil {
		return errTracker
	}
	after, err := t.ci.RunIdentity(ctx)
	if err != nil || !reflect.DeepEqual(after, t.identity) || !reflect.DeepEqual(*identity, t.identity) {
		return errTracker
	}
	return nil
}
func (t *Tracker) Facts(ctx context.Context) (TrackerFacts, error) {
	var out TrackerFacts
	req := struct {
		Identity RunIdentity `json:"identity"`
		Purpose  string      `json:"purpose"`
	}{t.identity, "tracker"}
	if err := t.call(ctx, "facts", req, &out, &out.Identity); err != nil {
		return out, err
	}
	seen := map[contract.FeatureID]contract.SourceRef{}
	for _, p := range out.Sources {
		if p.Validate() != nil || p.Attempts != 0 || p.LastAttemptAt != nil || p.LastResult != "" {
			return out, errTracker
		}
		if _, ok := seen[p.Feature]; ok {
			return out, errTracker
		}
		seen[p.Feature] = p.Source
	}
	candidates := map[contract.FeatureID]bool{}
	for _, c := range out.Candidates {
		if c.Source.Validate() != nil || candidates[c.Source.Feature] || (c.Candidate.Feature.ID != "" && (c.Candidate.Feature.ID != c.Source.Feature || c.Candidate.Feature.Validate() != nil)) {
			return out, errTracker
		}
		if s, ok := seen[c.Source.Feature]; ok && s != c.Source.Source {
			return out, errTracker
		}
		candidates[c.Source.Feature] = true
	}
	children := map[string]bool{}
	for _, change := range out.ParentChanges {
		if change.Child == "" || change.ExpectedParent == "" || change.DesiredParent == "" || children[change.Child] {
			return out, errTracker
		}
		children[change.Child] = true
	}
	t.scope = out.Scope
	return out, nil
}
func (t *Tracker) Discover(ctx context.Context, scope tracker.Scope) (tracker.Snapshot, error) {
	var out struct {
		Identity RunIdentity      `json:"identity"`
		Scope    tracker.Scope    `json:"scope"`
		Snapshot tracker.Snapshot `json:"snapshot"`
	}
	if !reflect.DeepEqual(scope, t.scope) {
		return out.Snapshot, errTracker
	}
	req := struct {
		Identity RunIdentity   `json:"identity"`
		Scope    tracker.Scope `json:"scope"`
	}{t.identity, scope}
	if err := t.call(ctx, "discover", req, &out, &out.Identity); err != nil || !reflect.DeepEqual(scope, out.Scope) {
		return tracker.Snapshot{}, errTracker
	}
	return out.Snapshot, nil
}

type parentRequest struct {
	Identity   RunIdentity `json:"identity"`
	Connection string      `json:"connection"`
	Project    string      `json:"project"`
	Workspace  string      `json:"workspace"`
	Child      string      `json:"child"`
	Expected   string      `json:"expected,omitempty"`
	Parent     string      `json:"parent,omitempty"`
}

func (t *Tracker) parentRequest(connection, project, workspace, child string) (parentRequest, error) {
	if connection != t.scope.Connection || project != t.scope.Project || workspace != t.scope.Workspace || child == "" {
		return parentRequest{}, errTracker
	}
	return parentRequest{Identity: t.identity, Connection: connection, Project: project, Workspace: workspace, Child: child}, nil
}
func (t *Tracker) Parent(ctx context.Context, connection, project, workspace, child string) (string, error) {
	req, err := t.parentRequest(connection, project, workspace, child)
	if err != nil {
		return "", err
	}
	var out struct {
		Identity RunIdentity `json:"identity"`
		Parent   string      `json:"parent"`
	}
	if err = t.call(ctx, "parent.get", req, &out, &out.Identity); err != nil {
		return "", err
	}
	return out.Parent, nil
}

// CompareAndSetParent is intentionally unavailable without an exact intent.
func (t *Tracker) CompareAndSetParent(context.Context, string, string, string, string, string, string) error {
	return errTracker
}

func (t *Tracker) CompareAndSetParentAuthorized(ctx context.Context, id contract.ActionID, intent contract.ActionIntent, restrictions *authority.Restrictions) error {
	_, workspacePresent := intent.Params["workspace"]
	if !id.Valid() || id != intent.ID() || intent.Validate() != nil || intent.Kind != contract.ActionTrackerWrite ||
		intent.Repository != t.identity.Repository || intent.Repository != t.scope.Repository || intent.Revision != t.identity.Revision ||
		!t.scope.Provider.Valid() || t.scope.Provider == contract.ProviderNone || t.scope.Project == "" || t.scope.Connection == "" ||
		intent.Destination != t.scope.Connection || intent.Artifact == "" || intent.Job != "" || intent.Environment != "" ||
		len(intent.Params) != 5 || !workspacePresent || intent.Params["operation"] != "set_parent" ||
		intent.Params["project"] != t.scope.Project || intent.Params["workspace"] != t.scope.Workspace ||
		intent.Params["expected_parent"] == "" || intent.Params["parent"] == "" {
		return errTracker
	}
	req := struct {
		Identity     RunIdentity             `json:"identity"`
		ID           contract.ActionID       `json:"id"`
		Intent       contract.ActionIntent   `json:"intent"`
		Restrictions *authority.Restrictions `json:"restrictions"`
	}{t.identity, id, intent, restrictions}
	var out struct {
		Identity RunIdentity       `json:"identity"`
		ID       contract.ActionID `json:"id"`
		Applied  bool              `json:"applied"`
	}
	if err := t.call(ctx, "parent.cas", req, &out, &out.Identity); err != nil || out.ID != id || !out.Applied {
		return errTracker
	}
	return nil
}
