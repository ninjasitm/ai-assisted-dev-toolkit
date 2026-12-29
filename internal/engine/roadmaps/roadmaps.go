// Package roadmaps is the engine command layer for roadmap bootstrap, sync,
// validate and status. It composes internal/roadmap and internal/state; it
// does not change them.
//
// Where references are derived (used by workflow templates):
//
//   - PRD story definitions: a story is a line of a PRD file that is a
//     Markdown heading, bullet or table row beginning with an ID "US-<n>"
//     (for example "### US-3 Invite a teammate" or "| US-3 | ...").
//   - PRD -> initiative link: an optional line "Roadmap initiative: I-<n>"
//     (also "roadmap: I-<n>", case-insensitive, optionally in front matter) in
//     the PRD. The roadmap's initiative.prds is authoritative; a PRD that names
//     a different initiative than the one listing it, or an initiative that
//     does not list the PRD, is reported as prd_link_disagree. PRDs carry no
//     roadmap status.
//   - Delivery verification: a job (state store) whose Completion is
//     "complete" and whose attributes, written by protected CI continuation
//     at completion, bind it: "roadmap.initiative" (AttrInitiative) equals
//     the initiative ID, "continuation.revision" (AttrCompletionRevision)
//     names the completed revision and "continuation.verification"
//     (AttrVerification) names the exact host-attested evidence ID. That
//     evidence must be on the job, be a "verification" record bound to the
//     completion revision, and pass state.CheckEvidence against its digest.
//     Historical evidence of other revisions and unattested evidence never
//     count. A delivered initiative without such evidence fails closed, as
//     does an unreadable or absent state store.
//
// Attributes read by this package: the three job attributes above. PRD
// links come from the PRD file; nothing is inferred from other attributes.
//
// Read-only commands (validate, status, and bootstrap/sync with write=false)
// never create, modify or lock anything, including a missing state directory.
// write=true is explicit local operation authorization for bootstrap and sync
// only; it never resolves conflicts destructively and grants no execution,
// approval or publication authority.
//
// sync with write=true also retires a pending entry when the valid, consistent
// roadmap itself records that exact feature ID with one initiative or the
// operational classification. Titles, paths and tracker claims never count.
package roadmaps

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/secrettext"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// Job attributes that bind completed work to delivery. They are written only
// by protected CI continuation (internal/engine/continuation).
const (
	// AttrInitiative binds a job to a roadmap initiative.
	AttrInitiative = "roadmap.initiative"
	// AttrCompletionRevision is the revision at which completion was
	// established.
	AttrCompletionRevision = "continuation.revision"
	// AttrVerification is the exact host-attested evidence ID recorded at
	// completion.
	AttrVerification = "continuation.verification"
)

const (
	// SchemaVersion of Output.
	SchemaVersion = 1
	maxFindings   = 100
	maxPending    = 100
	maxPRDBytes   = 1 << 20
	lockTries     = 10
	lockWait      = 20 * time.Millisecond
)

// Output is the bounded, versioned JSON result.
type Output struct {
	SchemaVersion  int                              `json:"schemaVersion"`
	Command        string                           `json:"command"`
	Outcome        contract.Outcome                 `json:"outcome"`
	DryRun         bool                             `json:"dryRun,omitempty"`
	Status         roadmap.Status                   `json:"status"`
	Findings       []roadmap.Finding                `json:"findings"`
	Truncated      int                              `json:"truncatedFindings,omitempty"`
	Actions        []string                         `json:"requiredActions"`
	Wrote          []string                         `json:"wrote"`
	JSONDigest     string                           `json:"jsonDigest,omitempty"`
	MarkdownDigest string                           `json:"markdownDigest,omitempty"`
	StateAvailable bool                             `json:"stateAvailable"`
	Pending        []contract.PendingReconciliation `json:"pending"`
	PendingCount   int                              `json:"pendingCount"`
	Retired        []contract.FeatureID             `json:"retired,omitempty"`
	Message        string                           `json:"message,omitempty"`
}

// Run executes command (bootstrap, sync, validate, status) for the repository
// at root with the state directory stateDir (may be empty).
func Run(root, stateDir, command string, write bool) (any, contract.ExitCode, error) {
	return RunContext(context.Background(), root, stateDir, command, write)
}

func RunContext(ctx context.Context, root, stateDir, command string, write bool) (any, contract.ExitCode, error) {
	switch command {
	case "bootstrap", "sync", "validate", "status":
	default:
		return nil, contract.ExitRefused, fmt.Errorf("roadmaps: unknown command %q", command)
	}
	if fi, err := os.Stat(root); err != nil || !fi.IsDir() {
		return nil, contract.ExitFailure, fmt.Errorf("roadmaps: root %q is not a directory", root)
	}
	repo := roadmap.OpenContext(ctx, root)
	out := &Output{SchemaVersion: SchemaVersion, Command: command, Findings: []roadmap.Finding{},
		Actions: []string{}, Wrote: []string{}, Pending: []contract.PendingReconciliation{}}
	mutating := (command == "bootstrap" || command == "sync")
	if mutating {
		out.DryRun = !write
	}
	write = write && mutating

	if mutating {
		return runMutating(repo, root, stateDir, out, write)
	}
	rep, err := repo.Check()
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	fill(out, rep)
	st, serr := openReadOnly(stateDir)
	loadPending(out, st, serr)
	if command == "status" {
		out.Outcome = rep.Outcome()
		return out, out.Outcome.ExitCode(), nil
	}
	validate(out, rep, root, st, serr)
	return out, out.Outcome.ExitCode(), nil
}

func runMutating(repo *roadmap.Repo, root, stateDir string, out *Output, write bool) (any, contract.ExitCode, error) {
	if !write {
		rep, err := repo.Check()
		if err != nil {
			return nil, contract.ExitFailure, err
		}
		fill(out, rep)
		switch rep.Status {
		case roadmap.StatusConsistent, roadmap.StatusMissing, roadmap.StatusStale:
			out.Outcome = contract.OutcomeOK // reconcilable; actions listed, nothing written
		default:
			out.Outcome = rep.Outcome()
		}
		st, serr := openReadOnly(stateDir)
		loadPending(out, st, serr)
		return out, out.Outcome.ExitCode(), nil
	}
	var res *roadmap.Result
	var err error
	if out.Command == "bootstrap" {
		res, err = repo.Bootstrap(roadmap.Authority{Write: true})
	} else {
		res, err = repo.Sync(roadmap.Authority{Write: true})
	}
	if res != nil {
		if res.Report != nil {
			fill(out, res.Report)
		}
		out.Wrote = append(out.Wrote[:0], res.Wrote...)
	}
	if err != nil {
		out.Outcome = roadmap.ErrorOutcome(err)
		out.Message = secrettext.Diagnostic(err.Error())
		loadPending(out, nil, errors.New("state not read after failure"))
		return out, out.Outcome.ExitCode(), nil
	}
	out.Outcome = contract.OutcomeOK
	st, serr := openReadOnly(stateDir) // never creates state directories
	if out.Command == "sync" && serr == nil {
		if out.Retired, err = retirePending(repo, st, res.Report.Roadmap); err != nil {
			// The entries stay pending; the next sync tries again.
			out.Outcome = contract.OutcomeWaiting
			out.Message = "pending entries not retired: " + secrettext.Diagnostic(err.Error())
		}
	}
	loadPending(out, st, serr)
	return out, out.Outcome.ExitCode(), nil
}

// retirePending resolves each pending entry whose feature the roadmap records.
// Validation has already ensured one entry per feature ID with exactly one
// disposition. The writer lock is taken only when there is something to retire.
func retirePending(repo *roadmap.Repo, st *state.Store, seen *contract.Roadmap) ([]contract.FeatureID, error) {
	if len(linkedPending(st, seen)) == 0 {
		return nil, nil
	}
	var retired []contract.FeatureID
	retire := func(rep *roadmap.Report) error {
		var errs []error
		for _, f := range linkedPending(st, rep.Roadmap) {
			if _, err := st.ResolvePending(f.ID, state.PendingResolution{Initiative: f.Initiative, Classification: f.Classification}); err != nil {
				errs = append(errs, err)
				continue
			}
			retired = append(retired, f.ID)
		}
		return errors.Join(errs...)
	}
	var err error
	for i := 0; i < lockTries; i++ { // another session may be syncing
		if err = repo.WithLockedConsistent(roadmap.Authority{Write: true}, retire); !errors.Is(err, roadmap.ErrLocked) {
			break
		}
		time.Sleep(lockWait)
	}
	return retired, err
}

// linkedPending lists the roadmap features that still have a pending entry.
// Unreadable entries are left alone; loadPending reports them.
func linkedPending(st *state.Store, rm *contract.Roadmap) []contract.Feature {
	if rm == nil || len(rm.Features) == 0 {
		return nil
	}
	entries, _ := st.ListPending()
	pending := map[contract.FeatureID]bool{}
	for _, p := range entries {
		pending[p.Feature] = true
	}
	var out []contract.Feature
	for _, f := range rm.Features {
		if pending[f.ID] {
			out = append(out, f)
		}
	}
	return out
}

func fill(out *Output, rep *roadmap.Report) {
	out.Status = rep.Status
	out.JSONDigest, out.MarkdownDigest = rep.JSONDigest, rep.MarkdownDigest
	out.Actions = append(out.Actions, rep.Actions...)
	for _, f := range rep.Findings {
		addFinding(out, f)
	}
}

func addFinding(out *Output, f roadmap.Finding) {
	if len(out.Findings) >= maxFindings {
		out.Truncated++
		return
	}
	f.Message, f.Subject = secrettext.Diagnostic(f.Message), secrettext.Diagnostic(f.Subject)
	out.Findings = append(out.Findings, f)
}

// openReadOnly opens an existing state directory without creating anything.
func openReadOnly(stateDir string) (*state.Store, error) {
	if stateDir == "" {
		return nil, errors.New("no state directory configured")
	}
	return state.OpenExisting(stateDir, state.Options{})
}

func loadPending(out *Output, st *state.Store, serr error) {
	if serr != nil || st == nil {
		return
	}
	out.StateAvailable = true
	p, err := st.ListPending()
	if err != nil {
		out.Message = strings.TrimSpace(out.Message + " pending unreadable: " + secrettext.Diagnostic(err.Error()))
	}
	out.PendingCount = len(p)
	if len(p) > maxPending {
		p = p[:maxPending]
	}
	out.Pending = append(out.Pending, p...)
}

// validate is the strictly read-only CI check; it fails closed.
func validate(out *Output, rep *roadmap.Report, root string, st *state.Store, serr error) {
	failed := rep.Status == roadmap.StatusMissing || rep.Status == roadmap.StatusStale || rep.Status == roadmap.StatusInvalid
	if rep.Roadmap != nil {
		rm := *rep.Roadmap
		src := newPRDSource(root)
		fs, err := roadmap.Reconcile(rm, src.stories)
		if err != nil {
			addFinding(out, roadmap.Finding{Code: "prd_unreadable", Message: err.Error()})
			failed = true
		}
		for _, f := range fs {
			addFinding(out, f)
			failed = true
		}
		for _, f := range src.linkFindings(rm) {
			addFinding(out, f)
			failed = true
		}
		if hasDelivered(rm) {
			ev, err := collectEvidence(root, st, serr)
			if err != nil {
				addFinding(out, roadmap.Finding{Code: "evidence_unavailable", Message: err.Error()})
				failed = true
			}
			for _, f := range roadmap.AuditDelivered(rm, ev) {
				addFinding(out, f)
				failed = true
			}
		}
	}
	switch {
	case failed:
		out.Outcome = contract.OutcomeFailure
	default:
		out.Outcome = rep.Outcome()
	}
}

func hasDelivered(rm contract.Roadmap) bool {
	for _, in := range rm.Initiatives {
		if in.Status == contract.StatusDelivered {
			return true
		}
	}
	return false
}

// collectEvidence maps initiative ID to the attested verification evidence of
// completed jobs, bound to their completion revision and still verifying
// against the repository. Anything else is dropped, so a delivered
// initiative relying on it is reported.
func collectEvidence(root string, st *state.Store, serr error) (map[string][]contract.EvidenceRef, error) {
	if serr != nil || st == nil {
		return nil, fmt.Errorf("persisted verification unavailable: %v", serr)
	}
	jobs, err := st.ListJobs()
	ev := map[string][]contract.EvidenceRef{}
	for _, j := range jobs {
		id := j.Attributes[AttrInitiative]
		if id == "" {
			continue
		}
		rev, att := j.Attributes[AttrCompletionRevision], j.Attributes[AttrVerification]
		if j.Completion != contract.CompletionComplete || rev == "" || att == "" {
			continue // incomplete or unattested jobs cannot support delivery
		}
		for _, e := range j.Evidence {
			if e.ID == att && e.Revision == rev && e.Kind == contract.EvidenceVerification &&
				e.Digest != "" && state.CheckEvidence(root, e) == nil {
				ev[id] = append(ev[id], e)
			}
		}
	}
	if err != nil {
		return ev, fmt.Errorf("some jobs unreadable: %v", err)
	}
	return ev, nil
}

var (
	storyLine = regexp.MustCompile(`^\s*(?:#{1,6}\s+|[-*]\s+|\|\s*)\**(US-[1-9][0-9]*)\b`)
	linkLine  = regexp.MustCompile(`(?i)^\s*(?:roadmap(?:\s+initiative)?)\s*:\s*(I-[1-9][0-9]*)\s*$`)
)

type prdSource struct {
	root  string
	links map[string]string // path -> declared initiative ("" when none)
	seen  map[string]bool
}

func newPRDSource(root string) *prdSource {
	return &prdSource{root: root, links: map[string]string{}, seen: map[string]bool{}}
}

func (p *prdSource) stories(rel string) ([]string, bool, error) {
	data, found, err := readSafe(p.root, rel)
	if err != nil || !found {
		return nil, found, err
	}
	var out []string
	seen := map[string]bool{}
	for _, ln := range strings.Split(string(data), "\n") {
		if m := storyLine.FindStringSubmatch(ln); m != nil && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
		if m := linkLine.FindStringSubmatch(strings.TrimRight(ln, "\r")); m != nil {
			p.links[rel] = strings.ToUpper(m[1][:1]) + m[1][1:]
		}
	}
	p.seen[rel] = true
	return out, true, nil
}

// linkFindings reports PRDs whose declared initiative disagrees with the
// roadmap. Only PRDs already read by Reconcile are considered.
func (p *prdSource) linkFindings(rm contract.Roadmap) []roadmap.Finding {
	var out []roadmap.Finding
	owners := map[string][]string{}
	for _, in := range rm.Initiatives {
		for _, d := range in.PRDs {
			owners[d] = append(owners[d], in.ID)
		}
	}
	paths := make([]string, 0, len(owners))
	for d := range owners {
		paths = append(paths, d)
	}
	sort.Strings(paths)
	for _, d := range paths {
		decl := p.links[d]
		if decl == "" {
			continue
		}
		ok := false
		for _, id := range owners[d] {
			ok = ok || id == decl
		}
		if !ok {
			out = append(out, roadmap.Finding{Code: "prd_link_disagree", Subject: d,
				Message: fmt.Sprintf("%s declares initiative %s but roadmap lists it under %s", d, decl, strings.Join(owners[d], ","))})
		}
	}
	return out
}

// readSafe reads a repository-relative regular file with no symlinked path
// component, bounded in size. found is false when it does not exist.
func readSafe(root, rel string) ([]byte, bool, error) {
	if !contract.ValidRepoPath(rel) {
		return nil, false, fmt.Errorf("unsafe PRD path %q", rel)
	}
	cur := root
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		cur = filepath.Join(cur, part)
		fi, err := os.Lstat(cur)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, false, nil
		}
		if err != nil {
			return nil, false, err
		}
		if fi.Mode()&fs.ModeSymlink != 0 || (i < len(parts)-1 && !fi.IsDir()) {
			return nil, false, fmt.Errorf("unsafe PRD path %q", rel)
		}
		if i == len(parts)-1 && !fi.Mode().IsRegular() {
			return nil, false, fmt.Errorf("unsafe PRD path %q", rel)
		}
	}
	f, err := os.Open(cur)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxPRDBytes+1))
	if err != nil {
		return nil, false, err
	}
	if len(b) > maxPRDBytes {
		return nil, false, fmt.Errorf("PRD %q exceeds %d bytes", rel, maxPRDBytes)
	}
	return b, true, nil
}
