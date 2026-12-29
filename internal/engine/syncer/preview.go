// Package syncer composes tracker synchronization for protected hosts.
package syncer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

// PreviewInput supplies normalized, already-fetched data; it grants no authority.
// Example JSON: {"scope":{"Provider":"none"},"snapshot":{"Complete":true}}.
// Preview never contacts a tracker or creates local state.
type PreviewInput struct {
	Scope    tracker.Scope     `json:"scope"`
	Snapshot *tracker.Snapshot `json:"snapshot"`
	GitHub   json.RawMessage   `json:"github,omitempty"`
}

type snapshotAdapter struct{ snapshot tracker.Snapshot }

func (a snapshotAdapter) Discover(context.Context, tracker.Scope) (tracker.Snapshot, error) {
	return a.snapshot, nil
}

// PreviewResult uses a JSON-compatible list for blocked identities.
type PreviewResult struct {
	Records           []tracker.Record           `json:"records"`
	Excluded          []tracker.Record           `json:"excluded"`
	Unmatched         []tracker.Record           `json:"unmatched"`
	Conflicts         []string                   `json:"conflicts"`
	Proposals         []tracker.Proposal         `json:"proposals"`
	Complete          bool                       `json:"complete"`
	Offline           bool                       `json:"offline"`
	Blocked           []contract.TrackerIdentity `json:"blocked"`
	firstAssociations map[contract.TrackerIdentity]string
}

// Preview compares a normalized tracker snapshot with the local roadmap.
func DecodePreview(input []byte) (PreviewInput, error) {
	var in PreviewInput
	d := json.NewDecoder(bytes.NewReader(input))
	d.DisallowUnknownFields()
	if err := d.Decode(&in); err != nil {
		return in, fmt.Errorf("syncer: input: %w", err)
	}
	if err := d.Decode(new(any)); err != io.EOF {
		return in, errors.New("syncer: trailing input")
	}
	if (in.Snapshot == nil) == (len(in.GitHub) == 0) {
		return in, errors.New("syncer: supply exactly one snapshot")
	}
	if len(in.GitHub) != 0 {
		if in.Scope.Provider != contract.ProviderGitHub || string(in.GitHub) == "null" {
			return in, errors.New("syncer: invalid GitHub snapshot")
		}
		var envelope struct {
			Complete   *bool             `json:"complete"`
			Offline    bool              `json:"offline"`
			Issues     []json.RawMessage `json:"issues"`
			Milestones []json.RawMessage `json:"milestones"`
		}
		dec := json.NewDecoder(bytes.NewReader(in.GitHub))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&envelope); err != nil {
			return in, err
		}
		if envelope.Complete == nil || envelope.Issues == nil || envelope.Milestones == nil {
			return in, errors.New("syncer: incomplete GitHub input")
		}
		raw := tracker.GitHubSnapshot{Complete: *envelope.Complete, Offline: envelope.Offline}
		for _, item := range envelope.Issues {
			var issue tracker.GitHubIssue
			if err := json.Unmarshal(item, &issue); err != nil {
				return in, err
			}
			raw.Issues = append(raw.Issues, issue)
		}
		for _, item := range envelope.Milestones {
			var milestone tracker.GitHubMilestone
			if err := json.Unmarshal(item, &milestone); err != nil {
				return in, err
			}
			raw.Milestones = append(raw.Milestones, milestone)
		}
		snapshot, err := tracker.GitHubRecords(in.Scope, raw)
		if err != nil {
			return in, err
		}
		in.Snapshot = &snapshot
	}
	return in, nil
}

func Preview(root string, input []byte) (any, error) {
	in, err := DecodePreview(input)
	if err != nil {
		return nil, err
	}
	return PreviewSnapshot(root, in.Scope, *in.Snapshot)
}

func PreviewSnapshot(root string, scope tracker.Scope, snapshot tracker.Snapshot) (PreviewResult, error) {
	rep, err := roadmap.Open(root).Inspect()
	if err != nil {
		return PreviewResult{}, err
	}
	if rep.Roadmap == nil || !rep.Consistent() {
		return PreviewResult{}, errors.New("syncer: roadmap is not consistent")
	}
	p, err := tracker.Discover(context.Background(), scope, snapshotAdapter{snapshot}, rep.Roadmap.Initiatives, rep.Roadmap.Features)
	if err != nil {
		return PreviewResult{}, err
	}
	return previewResult(p), nil
}

func previewResult(p tracker.Preview) PreviewResult {
	result := PreviewResult{Records: p.Records, Excluded: p.Excluded, Unmatched: p.Unmatched, Conflicts: p.Conflicts, Proposals: p.Proposals, Complete: p.Complete, Offline: p.Offline, firstAssociations: p.FirstAssociations}
	for id, blocked := range p.Blocked {
		if blocked {
			result.Blocked = append(result.Blocked, id)
		}
	}
	sort.Slice(result.Blocked, func(i, j int) bool {
		if result.Blocked[i].Connection != result.Blocked[j].Connection {
			return result.Blocked[i].Connection < result.Blocked[j].Connection
		}
		return result.Blocked[i].ID < result.Blocked[j].ID
	})
	return result
}
