package engine

import (
	"bytes"
	"context"
	"errors"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/hostcmd"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

// protectedTracker accepts no caller-provided authority or reconciliation data.
func protectedTracker(ctx context.Context, client *hostcmd.Client, root, store string, data []byte, preview bool) (any, contract.ExitCode, error) {
	var input struct {
		SchemaVersion int `json:"schemaVersion"`
	}
	if err := contract.Decode(bytes.NewReader(data), &input); err != nil {
		return nil, contract.ExitFailure, err
	}
	ci := hostcmd.NewCI(client, root, store, preview)
	identity, err := ci.RunIdentity(ctx)
	if err != nil {
		return nil, contract.ExitRefused, errors.New("protected run unavailable")
	}
	adapter := hostcmd.NewTracker(client, ci, identity)
	facts, err := adapter.Facts(ctx)
	if err != nil || facts.Scope.Repository != identity.Repository {
		return nil, contract.ExitRefused, errors.New("protected tracker facts unavailable")
	}
	lookup := func(p contract.PendingReconciliation) tracker.Candidate {
		for _, c := range facts.Candidates {
			if c.Source.Feature == p.Feature && c.Source.Source == p.Source {
				return c.Candidate
			}
		}
		return tracker.Candidate{}
	}
	host := TrackerHost{Root: root, State: store, Scope: facts.Scope, Revision: identity.Revision, Host: ci, Restrictions: facts.Restrictions, Adapter: adapter, Parent: adapter, Sources: facts.Sources, Lookup: lookup, ParentChanges: facts.ParentChanges}
	if preview {
		out, code := host.BootstrapPreview(ctx)
		return out, code, nil
	}
	out, code := host.Sync(ctx)
	return out, code, nil
}
