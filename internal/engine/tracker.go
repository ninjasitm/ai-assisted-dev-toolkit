package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/syncer"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

type localTrackerInput struct {
	SchemaVersion int                              `json:"schemaVersion"`
	Scope         tracker.Scope                    `json:"scope"`
	Snapshot      *tracker.Snapshot                `json:"snapshot,omitempty"`
	GitHub        json.RawMessage                  `json:"github,omitempty"`
	Sources       []contract.PendingReconciliation `json:"sources"`
}

// localTrackerSync treats stdin solely as untrusted reporting data. Its only
// writes are durable pending entries, never associations or tracker effects.
func localTrackerSync(root, dir string, data []byte) (any, contract.ExitCode, error) {
	var in localTrackerInput
	if err := contract.Decode(bytes.NewReader(data), &in); err != nil {
		return nil, contract.ExitFailure, err
	}
	seen := map[contract.FeatureID]contract.SourceRef{}
	for _, p := range in.Sources {
		if p.Validate() != nil || p.Attempts != 0 || p.LastAttemptAt != nil || p.LastResult != "" {
			return nil, contract.ExitFailure, errors.New("invalid pending source")
		}
		if old, ok := seen[p.Feature]; ok && old != p.Source {
			return nil, contract.ExitFailure, errors.New("conflicting pending sources")
		}
		seen[p.Feature] = p.Source
	}
	raw, err := json.Marshal(syncer.PreviewInput{Scope: in.Scope, Snapshot: in.Snapshot, GitHub: in.GitHub})
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	previewInput, err := syncer.DecodePreview(raw)
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	preview, err := syncer.PreviewSnapshot(root, previewInput.Scope, *previewInput.Snapshot)
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	roadmapReport, err := roadmap.Open(root).Inspect()
	if err != nil || roadmapReport.Roadmap == nil || !roadmapReport.Consistent() {
		return nil, contract.ExitFailure, errors.New("roadmap unavailable or inconsistent")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	_, dir, err = (TrackerHost{Root: root, State: abs}).paths()
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	if runtime.GOOS == "windows" {
		// Unix mode bits cannot verify private Windows state. Do not even
		// create the store until there is an ACL check for this command.
		return map[string]any{"schemaVersion": contract.SchemaVersion, "outcome": contract.OutcomeRefused,
			"error": "local tracker sync cannot verify private state permissions on Windows"}, contract.ExitRefused, nil
	}
	if info, err := os.Stat(dir); err == nil && info.Mode().Perm()&0o077 != 0 {
		return nil, contract.ExitFailure, errors.New("state is not private")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, contract.ExitFailure, err
	}
	st, err := state.Open(dir, state.Options{})
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	out := TrackerOutcome{SchemaVersion: contract.SchemaVersion, Mode: "local", Preview: preview}
	for _, p := range in.Sources {
		// Never retire an existing pending entry in this report-only mode.
		if _, err := st.GetPending(p.Feature); errors.Is(err, state.ErrNotFound) && knownDisposition(p.Feature, roadmapReport.Roadmap, previewInput.Scope, preview) {
			continue
		}
		saved, _, err := st.RecordPending(p)
		if errors.Is(err, state.ErrPendingResolved) {
			resolved, e := st.GetPendingResolution(p.Feature)
			if e != nil || resolved.Source != p.Source {
				out.Unrecorded = append(out.Unrecorded, p)
				out.Problems = append(out.Problems, "pending source conflicts with resolution")
			}
			continue
		}
		if err == nil && (saved.Validate() != nil || saved.Source != p.Source) {
			err = errors.New("pending source conflict")
		}
		if err == nil {
			saved, err = st.GetPending(p.Feature)
			if err == nil && (saved.Validate() != nil || saved.Source != p.Source) {
				err = errors.New("pending source conflict")
			}
		}
		if err != nil {
			out.Unrecorded = append(out.Unrecorded, p)
			out.Problems = append(out.Problems, "pending source not confirmed")
		}
	}
	out.Pending, err = st.ListPending()
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	for _, p := range out.Pending {
		if p.Validate() != nil {
			return nil, contract.ExitFailure, errors.New("invalid pending state")
		}
	}
	rep := syncer.Report{Preview: out.Preview, Pending: out.Pending, Unrecorded: out.Unrecorded, Problems: out.Problems}
	code := classify(in.Scope, rep, false)
	out.Outcome = code.Outcome()
	out.bound()
	return out, code, nil
}

func knownDisposition(id contract.FeatureID, r *contract.Roadmap, scope tracker.Scope, p syncer.PreviewResult) bool {
	if scope.Provider != contract.ProviderNone && (!p.Complete || p.Offline) {
		return false
	}
	for _, f := range r.Features {
		if f.ID != id {
			continue
		}
		if f.Disposition() != contract.DispositionInitiative && f.Disposition() != contract.DispositionOperational {
			return false
		}
		for _, proposal := range p.Proposals {
			if proposal.Feature == id {
				return false
			}
		}
		for _, ref := range f.TrackerRefs {
			if scope.Provider != contract.ProviderNone && ref.Connection == scope.Connection {
				found := false
				for _, record := range p.Records {
					if record.Ref.Identity() == ref.Identity() && record.Ref.Project == ref.Project {
						found = true
					}
				}
				if !found {
					return false
				}
			}
			for _, blocked := range p.Blocked {
				if blocked == ref.Identity() {
					return false
				}
			}
			for _, records := range [][]tracker.Record{p.Unmatched, p.Excluded} {
				for _, record := range records {
					if record.Ref.Identity() == ref.Identity() {
						return false
					}
				}
			}
		}
		return true
	}
	return false
}

// Output bounds for tracker outcomes. Lists beyond maxTrackerItems are cut and
// counted in Truncated; provider text beyond maxTrackerText is cut.
const (
	maxTrackerItems = 50
	maxTrackerText  = 256
)

// TrackerHost is the protected-host entry point for tracker synchronization.
// Every field is trusted configuration that only the embedding host may
// supply: the standalone CLI never constructs one and no flag, environment
// variable, project file, job record or snapshot can populate it.
//
//   - Root: canonical repository root (absolute; symlinks are resolved).
//   - State: private state directory, absolute and outside Root.
//   - Scope, Revision: the exact discovery scope and subject revision.
//   - Host, Restrictions: authority facts and restrictive project overrides.
//   - Adapter, Parent: credential-holding provider adapters.
//   - Sources: authoritative pending-feature sources (FR-13/FR-14).
//   - Lookup: authoritative association lookup; never title similarity and
//     never operational classification of product work.
type TrackerHost struct {
	Root          string
	State         string
	Scope         tracker.Scope
	Revision      string
	Host          authority.Host
	Restrictions  *authority.Restrictions
	Adapter       tracker.Adapter
	Parent        tracker.ParentAdapter
	Sources       []contract.PendingReconciliation
	Lookup        func(contract.PendingReconciliation) tracker.Candidate
	ParentChanges []syncer.ParentChange
}

// TrackerOutcome is the bounded, non-authoritative report of one run. It never
// claims persistence that did not happen: Unrecorded lists sources that could
// not be durably recorded. Pending or unmatched work never blocks unrelated,
// otherwise authorized PRs or deployments.
type TrackerOutcome struct {
	SchemaVersion int                              `json:"schemaVersion"`
	Mode          string                           `json:"mode"`
	Outcome       contract.Outcome                 `json:"outcome"`
	Preview       syncer.PreviewResult             `json:"preview"`
	Pending       []contract.PendingReconciliation `json:"pending"`
	Unrecorded    []contract.PendingReconciliation `json:"unrecorded"`
	Problems      []string                         `json:"problems"`
	Truncated     int                              `json:"truncated,omitempty"`
}

// Sync performs one explicit, authorized synchronization: it records missing
// pending entries, revisits every unresolved entry and applies authoritative,
// unambiguous mappings. Each write is authorized and journaled by the syncer,
// so an interrupted run is recovered and replayed on the next call.
func (h TrackerHost) Sync(ctx context.Context) (TrackerOutcome, contract.ExitCode) {
	return h.run(ctx, "sync", false)
}

// BootstrapPreview is the automatic discovery preview run at bootstrap. It
// still requires authorization for discovery, and it writes nothing: not the
// repository, not the state directory and not the tracker.
func (h TrackerHost) BootstrapPreview(ctx context.Context) (TrackerOutcome, contract.ExitCode) {
	return h.run(ctx, "bootstrap_preview", true)
}

func (h TrackerHost) run(ctx context.Context, mode string, readOnly bool) (TrackerOutcome, contract.ExitCode) {
	out := TrackerOutcome{SchemaVersion: contract.SchemaVersion, Mode: mode}
	fail := func(msg string) (TrackerOutcome, contract.ExitCode) {
		out.Outcome = contract.OutcomeFailure
		out.Problems = []string{msg}
		return out, contract.ExitFailure
	}
	root, stateDir, err := h.paths()
	if err != nil {
		return fail("invalid protected host configuration")
	}
	if h.Host == nil || h.Revision == "" || h.Scope.Repository == "" {
		return fail("invalid protected host configuration")
	}
	for _, p := range h.Sources {
		if p.Validate() != nil {
			return fail("invalid pending source")
		}
	}
	store, cleanup, err := openTrackerStore(stateDir, readOnly)
	if err != nil {
		return fail("state unavailable")
	}
	defer cleanup()
	svc := &syncer.Service{Scope: h.Scope, Revision: h.Revision, Host: h.Host, Restrictions: h.Restrictions, Store: store, Roadmap: roadmap.Open(root), Adapter: h.Adapter, Parent: h.Parent, ParentChanges: h.ParentChanges}
	rep, err := svc.Sync(ctx, h.Sources, h.Lookup, readOnly)
	if err != nil {
		return fail("synchronization failed; check the roadmap and state")
	}
	out.Preview, out.Pending, out.Unrecorded, out.Problems = rep.Preview, rep.Pending, rep.Unrecorded, rep.Problems
	code := classify(h.Scope, rep, readOnly)
	out.Outcome = code.Outcome()
	out.bound()
	return out, code
}

// paths canonicalizes Root and rejects a state directory inside it: project
// content must never double as private state or authority.
func (h TrackerHost) paths() (string, string, error) {
	if !filepath.IsAbs(h.Root) || !filepath.IsAbs(h.State) {
		return "", "", errors.New("paths must be absolute")
	}
	root, err := filepath.EvalSymlinks(h.Root)
	if err != nil {
		return "", "", err
	}
	// Several levels may be missing on first use. Resolve the existing
	// ancestor before creating any of them, including through directory links.
	ancestor, suffix := filepath.Clean(h.State), ""
	for {
		if _, err := os.Lstat(ancestor); !errors.Is(err, os.ErrNotExist) {
			break
		}
		if filepath.Dir(ancestor) == ancestor {
			return "", "", os.ErrNotExist
		}
		suffix = filepath.Join(filepath.Base(ancestor), suffix)
		ancestor = filepath.Dir(ancestor)
	}
	resolved, err := filepath.EvalSymlinks(ancestor)
	if err != nil {
		return "", "", err
	}
	stateDir := filepath.Join(resolved, suffix)
	// Rel fails only across volumes, which is outside the repository.
	if rel, err := filepath.Rel(root, stateDir); err == nil && (rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))) {
		return "", "", errors.New("state must be outside the repository")
	}
	return root, stateDir, nil
}

// openTrackerStore never creates the real state directory in read-only mode.
// A missing store is replaced by an empty throwaway store in the system
// temporary directory, so discovery still runs and all sources report as
// unrecorded; the throwaway store is removed afterwards.
func openTrackerStore(dir string, readOnly bool) (*state.Store, func(), error) {
	none := func() {}
	if !readOnly {
		s, err := state.Open(dir, state.Options{})
		return s, none, err
	}
	s, err := state.OpenExisting(dir, state.Options{})
	if !errors.Is(err, state.ErrNotFound) {
		return s, none, err
	}
	tmp, err := os.MkdirTemp("", "nitm-preview-")
	if err != nil {
		return nil, none, err
	}
	cleanup := func() { _ = os.RemoveAll(tmp) }
	s, err = state.Open(filepath.Join(tmp, "state"), state.Options{})
	if err != nil {
		cleanup()
		return nil, none, err
	}
	return s, cleanup, nil
}

// classify maps a report to an exit code. Unauthorized discovery is refused;
// offline, unavailable or unrecorded work is waiting (retained and revisited);
// conflicts and blocked identities need a decision at an applicable gate.
// Remaining pending entries alone are reported, not prompted.
func classify(scope tracker.Scope, rep syncer.Report, readOnly bool) contract.ExitCode {
	for _, p := range rep.Problems {
		if strings.Contains(p, "unauthorized") || strings.Contains(p, authority.ErrRefused.Error()) {
			return contract.ExitRefused
		}
	}
	external := scope.Provider != contract.ProviderNone
	if len(rep.Preview.Conflicts) > 0 || len(rep.Preview.Blocked) > 0 {
		return contract.ExitDecisionRequired
	}
	if (external && (!rep.Preview.Complete || rep.Preview.Offline)) || (!readOnly && len(rep.Unrecorded) > 0) {
		return contract.ExitWaiting
	}
	if len(rep.Problems) > 0 {
		return contract.ExitWaiting
	}
	return contract.ExitOK
}

func (o *TrackerOutcome) bound() {
	p := &o.Preview
	p.Records = boundRecords(p.Records, &o.Truncated)
	p.Excluded = boundRecords(p.Excluded, &o.Truncated)
	p.Unmatched = boundRecords(p.Unmatched, &o.Truncated)
	p.Conflicts = boundStrings(p.Conflicts, &o.Truncated)
	p.Proposals = boundList(p.Proposals, &o.Truncated)
	p.Blocked = boundList(p.Blocked, &o.Truncated)
	o.Pending = boundList(o.Pending, &o.Truncated)
	o.Unrecorded = boundList(o.Unrecorded, &o.Truncated)
	o.Problems = boundStrings(o.Problems, &o.Truncated)
	// Provider identities are unbounded strings; a last-resort cap keeps the
	// outcome within the CLI response limit.
	if b, err := json.Marshal(o); err != nil || len(b) > maxOutput {
		o.Truncated += len(p.Records) + len(p.Excluded) + len(p.Unmatched) + len(p.Conflicts) + len(p.Proposals) + len(p.Blocked) + len(o.Pending) + len(o.Unrecorded)
		p.Records, p.Excluded, p.Unmatched, p.Conflicts, p.Proposals, p.Blocked = nil, nil, nil, nil, nil, nil
		o.Pending, o.Unrecorded = nil, nil
		o.Problems = []string{"outcome exceeded the output limit; lists omitted"}
	}
}

func boundList[T any](xs []T, cut *int) []T {
	if len(xs) > maxTrackerItems {
		*cut += len(xs) - maxTrackerItems
		return xs[:maxTrackerItems]
	}
	return xs
}

func boundStrings(xs []string, cut *int) []string {
	xs = boundList(xs, cut)
	out := make([]string, len(xs))
	for i, x := range xs {
		out[i] = clip(x)
	}
	return out
}

func boundRecords(xs []tracker.Record, cut *int) []tracker.Record {
	xs = boundList(xs, cut)
	out := make([]tracker.Record, len(xs))
	for i, r := range xs {
		r.Title, r.Kind = clip(r.Title), clip(r.Kind)
		out[i] = r
	}
	return out
}

func clip(s string) string {
	if len(s) <= maxTrackerText {
		return s
	}
	cut := maxTrackerText
	for cut > 0 && (s[cut]&0xC0) == 0x80 {
		cut--
	}
	return s[:cut]
}
