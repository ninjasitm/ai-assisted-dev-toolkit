package continuation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// OpRegenerateMarkdown is the roadmap_write operation that refreshes
// generated docs/roadmap.md from the current docs/roadmap.json.
const OpRegenerateMarkdown = "regenerate_markdown"

func hasName(list []contract.NextAction, name string) bool {
	for _, n := range list {
		if n.Name == name {
			return true
		}
	}
	return false
}

// strongerProof reports whether proof is an attested verification record
// replacing a recorded proof that is not one (roadmap delivery accepts only
// verification records).
func strongerProof(j state.Job, attested []contract.EvidenceRef, proof string) bool {
	cur := j.Attributes[AttrVerification]
	if proof == "" || proof == cur {
		return false
	}
	strong := false
	for _, e := range attested {
		strong = strong || (e.ID == proof && e.Kind == contract.EvidenceVerification)
	}
	if !strong {
		return false
	}
	for _, e := range j.Evidence {
		if e.ID == cur && e.Kind == contract.EvidenceVerification {
			return false
		}
	}
	return true
}

// registered returns feature id from the authoritative docs/roadmap.json
// feature registry. An unreadable or invalid roadmap resolves nothing.
func (r *run) registered(id contract.FeatureID) (contract.Feature, bool) {
	rep, err := roadmap.Open(r.root).Inspect()
	if err != nil || rep.Roadmap == nil {
		return contract.Feature{}, false
	}
	for _, f := range rep.Roadmap.Features {
		if f.ID == id {
			return f, true
		}
	}
	return contract.Feature{}, false
}

// featureDisposition is the deterministic disposition of a managed feature:
// only the registry establishes it. A protected initiative that disagrees
// with the registry, or that the registry does not record, is a conflict in
// either direction, never resolved by either side winning.
// Pending reconciliation entries are neither association nor classification.
func (r *run) featureDisposition(id contract.FeatureID) contract.Disposition {
	f, ok := r.registered(id)
	if !ok {
		if r.facts.Initiative != "" {
			return contract.DispositionConflict // unconfirmed by the authoritative registry
		}
		return contract.DispositionNone
	}
	d := f.Disposition()
	if in := r.facts.Initiative; in != "" && (d != contract.DispositionInitiative || f.Initiative != in) {
		return contract.DispositionConflict
	}
	return d
}

// knownMapping reports whether a supplied feature already has a registered
// disposition, so it is reused instead of recorded as pending.
func (r *run) knownMapping(id contract.FeatureID) bool {
	f, ok := r.registered(id)
	if !ok {
		return false
	}
	d := f.Disposition()
	return d == contract.DispositionInitiative || d == contract.DispositionOperational
}

// decisions lists decisions already made, for the handoff. They reference
// protected facts and carry no authority.
func (r *run) decisions(applied []contract.Approval) []string {
	var out []string
	if r.facts.IntakeConfirmed && r.wf.IntakeRevision != "" {
		out = append(out, "outcome confirmed at intake "+r.wf.IntakeRevision)
	}
	if r.facts.PlanOnlyConfirmed && r.wf.RecordedRoute == contract.RoutePlanOnly {
		out = append(out, "plan-only route confirmed")
	}
	if d := r.disposition; r.facts.Feature != "" && (d == contract.DispositionInitiative || d == contract.DispositionOperational) {
		out = append(out, fmt.Sprintf("feature %s disposition: %s", r.facts.Feature, d))
	}
	for _, a := range applied {
		switch a.Kind {
		case contract.ApprovalIndependentVerdict:
			out = append(out, fmt.Sprintf("gate %s %s: %s@%s by %s", a.Gate, a.Verdict, a.Subject, a.SubjectRevision, a.Actor))
		case contract.ApprovalArtifactConfirmation:
			out = append(out, fmt.Sprintf("confirmed %s@%s by %s", a.Subject, a.SubjectRevision, a.Actor))
		}
	}
	return out
}

func isRefresh(in contract.ActionIntent) bool {
	return in.Kind == contract.ActionRoadmapWrite && in.Params["operation"] == OpRegenerateMarkdown &&
		in.Destination == roadmap.MarkdownPath
}

// refreshRoadmap regenerates verifiably stale or missing generated Markdown
// after external roadmap.json edits (FR-6 resume trigger). It is a privileged
// write: it runs only under a protected grant for the exact intent (bound to
// the JSON and Markdown digests), through the journaled executor. Without
// one, or for conflicting, invalid or absent JSON, nothing is written and
// the required reconciliation is reported.
func (r *run) refreshRoadmap(job state.Job) {
	repo := roadmap.OpenContext(r.ctx, r.root)
	rep, err := repo.Inspect()
	if err != nil || rep.Roadmap == nil || (rep.Status != roadmap.StatusStale && rep.Status != roadmap.StatusMissing) {
		return
	}
	in := contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: r.facts.Repository, Revision: r.facts.Revision,
		Job: job.ID, Artifact: roadmap.MarkdownPath, Destination: roadmap.MarkdownPath,
		Params: map[string]string{"operation": OpRegenerateMarkdown, "source_digest": rep.JSONDigest, "markdown_digest": rep.MarkdownDigest}}
	var restrict *authority.Restrictions
	if r.in.Restrict != nil {
		restrict = &authority.Restrictions{Allowed: *r.in.Restrict}
	}
	required := contract.NextAction{Name: "regenerate_roadmap_markdown",
		Instruction: "generated docs/roadmap.md is " + string(rep.Status) + "; an authorized roadmap_write (operation " + OpRegenerateMarkdown + ") or local roadmap sync must regenerate it"}
	// Pre-check so an unauthorized refresh is not journaled; the executor
	// authorizes again immediately before the write.
	if authority.Authorize(r.ctx, r.host, in, restrict) != nil {
		r.next = append(r.next, required)
		return
	}
	ex := &execution.Executor{Store: r.store, Host: r.host, Restrictions: restrict,
		Providers: map[contract.ActionKind]execution.Provider{contract.ActionRoadmapWrite: refreshProvider{repo: repo}}}
	res, err := ex.Execute(r.ctx, in, in.ID())
	if after, ierr := repo.Inspect(); err != nil || res.Outcome != contract.OutcomeOK || ierr != nil || !after.Consistent() {
		r.next = append(r.next, required)
	}
}

// refreshProvider applies regenerate_markdown locally. It only ever rewrites
// verifiably generated Markdown from valid JSON (roadmap.Repo.Sync); it never
// creates JSON or touches conflicting content.
type refreshProvider struct{ repo *roadmap.Repo }

func (p refreshProvider) applied(in contract.ActionIntent) (bool, *roadmap.Report) {
	rep, err := p.repo.Inspect()
	if err != nil {
		return false, nil
	}
	return rep.Consistent() && rep.JSONDigest == in.Params["source_digest"], rep
}

func (p refreshProvider) Apply(_ context.Context, _ contract.ActionID, in contract.ActionIntent) (*state.ActionResult, error) {
	if done, _ := p.applied(in); done {
		return &state.ActionResult{ExternalRef: roadmap.MarkdownPath}, nil
	}
	// The approved digest pair is checked under the writer lock, and the
	// Markdown is rendered from the JSON read there.
	_, err := p.repo.SyncExpected(roadmap.Authority{Write: true}, in.Params["source_digest"], in.Params["markdown_digest"])
	if done, _ := p.applied(in); done {
		return &state.ActionResult{ExternalRef: roadmap.MarkdownPath}, nil
	}
	if err == nil || errors.Is(err, roadmap.ErrStale) {
		return nil, &execution.NotAppliedError{Code: "roadmap_changed", Retryable: true}
	}
	return nil, &execution.NotAppliedError{Code: "roadmap_sync_failed", Retryable: true}
}

func (p refreshProvider) Observe(_ context.Context, _ contract.ActionID, in contract.ActionIntent) (execution.Observation, error) {
	done, rep := p.applied(in)
	switch {
	case done:
		return execution.Observation{State: execution.ObservedApplied, Result: &state.ActionResult{ExternalRef: roadmap.MarkdownPath}}, nil
	case rep != nil && rep.JSONDigest == in.Params["source_digest"] && rep.MarkdownDigest == in.Params["markdown_digest"]:
		return execution.Observation{State: execution.ObservedAbsent}, nil
	}
	return execution.Observation{State: execution.ObservedUnknown}, nil
}

// maxHandoffBytes bounds reading a prior handoff.
const maxHandoffBytes = 1 << 20

// readHandoff reads dir/<job>.json written by an earlier run: a regular file
// (no symlink, in a non-symlinked directory), bounded in size, strictly
// decoded and structurally valid. found is false when it does not exist.
func readHandoff(dir, job string) (execution.HandoffView, bool, error) {
	var v execution.HandoffView
	if fi, err := os.Lstat(dir); errors.Is(err, fs.ErrNotExist) {
		return v, false, nil
	} else if err != nil || !fi.IsDir() || fi.Mode()&fs.ModeSymlink != 0 {
		return v, true, errors.New("continuation: unsafe handoff directory")
	}
	p := filepath.Join(dir, job+".json")
	fi, err := os.Lstat(p)
	if errors.Is(err, fs.ErrNotExist) {
		return v, false, nil
	}
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > maxHandoffBytes {
		return v, true, errors.New("continuation: unsafe handoff file")
	}
	f, err := os.Open(p)
	if err != nil {
		return v, true, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxHandoffBytes+1))
	if err != nil || len(data) > maxHandoffBytes {
		return v, true, errors.New("continuation: handoff unreadable")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&v); err != nil || dec.More() {
		return v, true, errors.New("continuation: handoff malformed")
	}
	if err := v.Handoff.Validate(); err != nil {
		return v, true, err
	}
	return v, true, nil
}
