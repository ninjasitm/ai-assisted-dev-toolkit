package engine

// Archiving and pruning closed jobs: the one implementation behind the CLI,
// /factory and the app. The private record decides what is closed; job.json is
// only its mirror. Every step can be repeated, so a run that stopped halfway is
// finished by running it again. Git branches and worktrees are never touched,
// and a folder holding a checkout is left alone.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	cleanupArchive = "archive"
	cleanupPrune   = "prune"

	// cleanupAge is how long a job stays after closing unless All is set.
	cleanupAge = 7 * 24 * time.Hour

	// The marks on a private record. Each holds when the job closed, which the
	// mark itself would otherwise move.
	attrArchived = "cleanup.archived"
	attrPruning  = "cleanup.pruning"

	skipWaiting      = "waiting_for_you"
	skipNotPicked    = "answer_not_picked_up"
	skipMismatch     = "record_mismatch"
	skipUnreadable   = "unreadable"
	skipIncompatible = "written by another toolkit version"
	skipMissing      = "folder_missing"
	skipChanged      = "folder_changed"
	cleanupFailed    = "failed"
	skipCheckout     = "holds_checkout"
	skipMount        = "holds_mount"
	skipUnsure       = "removal_unconfirmed"
	skipTooLarge     = "too_large"
	skipExtra        = "extra_folder"
	skipIndexOwner   = "index_other_owner"

	trashPrefix = ".pruned-"
)

// ErrCleanupChanged reports that the jobs differ from the previewed list.
var ErrCleanupChanged = errors.New("cleanup: the list of jobs changed; preview again")

var incarnationPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// Replaced by tests: the clock, and a stop after a named step.
var (
	cleanupNow  = time.Now
	cleanupStep = func(string) error { return nil }
)

// CleanupOptions selects what to clean up.
type CleanupOptions struct {
	Action    string `json:"action"` // "archive" or "prune"
	All       bool   `json:"all"`    // also jobs closed in the last 7 days
	Abandoned bool   `json:"abandoned"`
	// AcceptUnconfirmed is the one path a prune may finish without knowing
	// that it deleted it, as a refusal named it.
	AcceptUnconfirmed string `json:"acceptUnconfirmed,omitempty"`
}

// CleanupJob is one job the run would act on.
type CleanupJob struct {
	ID          string `json:"id"`
	Incarnation string `json:"incarnation"`
	Feature     string `json:"feature"`
	Stage       string `json:"stage"`
	ClosedAt    string `json:"closedAt"`
	Archived    bool   `json:"archived"`
	// folders are the digests of what jobs/ and archive/ hold, "" for none.
	// The plan's digest covers them.
	folders [2]string
	keys    [2]string
	// leftover: jobs/ holds only a job.json written after the job had left it.
	leftover string
}

// CleanupSkip is a closed job the run leaves alone, with a fixed reason code.
type CleanupSkip struct {
	ID      string `json:"id"`
	Feature string `json:"feature"`
	Reason  string `json:"reason"`
	Path    string `json:"path,omitempty"`
}

// CleanupPlan is a preview. Its digest names exactly what a run would do.
type CleanupPlan struct {
	Action    string        `json:"action"`
	All       bool          `json:"all"`
	Abandoned bool          `json:"abandoned"`
	Digest    string        `json:"digest"`
	Jobs      []CleanupJob  `json:"jobs"`
	Skipped   []CleanupSkip `json:"skipped"`
}

// CleanupFailure is a planned job that could not be finished.
type CleanupFailure struct {
	ID     string `json:"id"`
	Reason string `json:"reason"`
	Path   string `json:"path,omitempty"` // what was left in place
}

// CleanupResult reports a run.
type CleanupResult struct {
	Action string           `json:"action"`
	Done   []string         `json:"done"`
	Failed []CleanupFailure `json:"failed"`
	// Unconfirmed jobs are gone from the list, but not every file of theirs is
	// known to have been deleted. They are not in Done.
	Unconfirmed []CleanupFailure `json:"unconfirmed,omitempty"`
}

// cleaned reports a job that was archived or is being pruned: it leaves the
// app's list and takes no more work.
func cleaned(j state.Job) bool {
	return j.Attributes[attrArchived] != "" || j.Attributes[attrPruning] != ""
}

// errCleaned refuses work on a job that was archived or is being deleted.
func errCleaned() error {
	return refuse("job_archived", "the job is archived and takes no more work")
}

// folder is one of a job's two places in the main checkout.
type folder struct {
	exists, safe bool
	doc          map[string]json.RawMessage // nil without a readable job.json
}

// plainDirs reports whether main/parts... is a chain of real directories.
// Missing is (false, true); a link or a file anywhere is (true, false).
func plainDirs(main string, parts ...string) (exists, safe bool) {
	p := main
	for _, part := range parts {
		p = filepath.Join(p, part)
		info, err := os.Lstat(p)
		if errors.Is(err, fs.ErrNotExist) {
			return false, true
		}
		if err != nil || !info.IsDir() {
			return true, false
		}
	}
	return true, true
}

func jobFolder(main, place, id string) folder {
	var out folder
	if out.exists, out.safe = plainDirs(main, "factory", place, id); !out.exists || !out.safe {
		return out
	}
	// A filesystem that ignores case also opens another job's folder.
	entries, err := os.ReadDir(filepath.Join(main, "factory", place))
	if err != nil || !slices.ContainsFunc(entries, func(e fs.DirEntry) bool { return e.Name() == id }) {
		out.safe = false
		return out
	}
	p := filepath.Join(main, "factory", place, id, "job.json")
	info, err := os.Lstat(p)
	if errors.Is(err, fs.ErrNotExist) {
		return out
	}
	if err != nil || !info.Mode().IsRegular() {
		out.safe = false
		return out
	}
	if data, err := state.ReadRegular(p, 4*state.MaxFactoryBytes); err == nil {
		out.doc, _ = parseMirror(data)
	}
	return out
}

// assess says what a run would do with one private record: act on it (job),
// leave it with a reason (skip), or neither.
func (f *factoryRun) assess(j state.Job, opts CleanupOptions) (job *CleanupJob, skip string) {
	pruning, archived := j.Attributes[attrPruning], j.Attributes[attrArchived]
	prune := opts.Action == cleanupPrune
	if pruning != "" && !prune {
		return nil, ""
	}
	here, kept := jobFolder(f.repo.Main, "jobs", j.ID), jobFolder(f.repo.Main, "archive", j.ID)
	wanted := func(stage string) bool {
		return closedStage(stage) && (!prune || stage == "merged" || opts.Abandoned)
	}
	// A prune that began is finished, whatever is asked for now.
	if pruning == "" && !wanted(j.State) {
		if !closedStage(j.State) && (wanted(text(here.doc, "stage")) || wanted(text(kept.doc, "stage"))) {
			return nil, skipMismatch
		}
		return nil, ""
	}
	// A folder in jobs/ after the job's own was archived or taken for deletion.
	extra := here.exists && (archived != "" && kept.exists || pruning != "" && f.deleting(j.Incarnation))
	unmoved := !prune && archived != "" && here.exists
	if !prune && archived != "" && !here.exists {
		return nil, ""
	}
	closedAt := j.UpdatedAt
	for _, mark := range []string{pruning, archived} {
		if at, err := time.Parse(time.RFC3339Nano, mark); err == nil {
			closedAt = at
			break
		}
	}
	if pruning == "" && !unmoved && !opts.All && cleanupNow().Sub(closedAt) <= cleanupAge {
		return nil, ""
	}
	if !here.safe || !kept.safe {
		return nil, skipUnreadable
	}
	var leftover string
	if extra {
		if leftover = f.staleMirror(j); leftover == "" {
			return nil, skipExtra
		}
		here = folder{safe: true}
	}
	out := &CleanupJob{ID: j.ID, Incarnation: j.Incarnation, Feature: text(j.Factory, "feature"), Stage: j.State,
		ClosedAt: closedAt.UTC().Format(time.RFC3339), Archived: archived != "", leftover: leftover}
	// Only a deletion already under way may find its folders gone. A folder
	// that is there is checked like any other.
	deleting := pruning != "" && f.deleting(j.Incarnation)
	for _, place := range []string{"jobs", "archive"} {
		var r *refusal
		if errors.As(f.inMain("factory/"+place+"/"+j.ID), &r) {
			return nil, r.reason
		}
	}
	for _, at := range []folder{here, kept} {
		switch {
		case !at.exists:
		case at.doc == nil:
			return nil, skipUnreadable
		case text(at.doc, "id") != j.ID || text(at.doc, "incarnation") != j.Incarnation || text(at.doc, "stage") != j.State:
			return nil, skipMismatch
		}
	}
	// Two folders are one too many: neither is certainly the job's.
	if here.exists && kept.exists {
		return nil, skipMismatch
	}
	if !here.exists && !kept.exists && !deleting {
		return nil, skipMissing
	}
	for i, at := range []folder{here, kept} {
		if !at.exists {
			continue
		}
		p := filepath.Join(f.repo.Main, "factory", []string{"jobs", "archive"}[i], j.ID)
		key, err := folderKeyAt(f.repo.Main, p)
		if err != nil {
			return nil, skipChanged
		}
		list, err := scan(p)
		var r *refusal
		if errors.As(err, &r) {
			return nil, r.reason
		}
		if err != nil {
			return nil, skipUnreadable
		}
		// Only a prune writes a journal; one it could not read back would
		// leave the job half deleted.
		if prune && !journalFits(list) {
			return nil, skipTooLarge
		}
		out.folders[i] = listDigest(list)
		out.keys[i] = key
	}
	if reason := f.stillOwed(j); reason != "" && !deleting {
		return nil, reason
	}
	return out, ""
}

// leftPath names what made a job be skipped.
func (f *factoryRun) leftPath(j state.Job) string {
	for _, place := range []string{"jobs", "archive"} {
		name := "factory/" + place + "/" + j.ID
		var r *refusal
		if errors.As(f.inMain(name), &r) {
			return r.path
		}
		if at := jobFolder(f.repo.Main, place, j.ID); !at.exists {
			continue
		} else if at.safe {
			if _, err := scan(filepath.Join(f.repo.Main, filepath.FromSlash(name))); errors.As(err, &r) {
				left := strings.TrimSuffix(name+"/"+r.path, "/")
				if !utf8.ValidString(left) {
					left = strconv.QuoteToASCII(left)
				}
				return left
			}
		}
		return name
	}
	return "factory/jobs/" + j.ID
}

// unfinished is the reason a closed job still needs someone: a decision still
// open, an acceptance not yet asked, or an answer nobody picked up. A merged,
// completed job owes its acceptance from the merge on.
func unfinished(j state.Job) string {
	list := readDecisions(j)
	var pending, answered bool
	for _, d := range list {
		pending = pending || d.Status == statusPending
		if d.Kind == kindAcceptance {
			answered = answered || d.Status == statusRecorded && !d.Stale
		}
	}
	owed := j.State == "merged" && j.Completion == contract.CompletionComplete &&
		j.Acceptance != contract.AcceptanceAccepted && !answered
	if pending || owed {
		return skipWaiting
	}
	for _, d := range list {
		if requiresPickup(j, d) {
			return skipNotPicked
		}
	}
	return ""
}

// stillOwed adds what only the repository and the delivery record can tell.
func (f *factoryRun) stillOwed(j state.Job) string {
	if reason := unfinished(j); reason != "" {
		return reason
	}
	for _, d := range readDecisions(j) {
		if delivery(d) != "saved" || (d.Kind == kindAcceptance && d.selected(effectAccept)) ||
			(d.Kind == kindStuck && d.selected(effectLeave)) {
			continue
		}
		// A change request on merged work is only recorded, and only while it
		// is about the merge as it stands.
		if j.State == "merged" && d.Kind == kindAcceptance && d.selected(effectChanges) &&
			(d.Stale || j.Completion != contract.CompletionComplete ||
				j.Attributes[attrDoneRevision] != text(j.Factory, "reviewedSha") || f.movedOn(j) || f.branchPast(j)) {
			return skipNotPicked
		}
		// One that was offered to someone and is not known to have arrived keeps
		// the job, whatever became of the job since. Resume picks it up.
		c, _, err := f.readCell(j, d.DecisionID)
		if err != nil {
			return skipUnreadable
		}
		if c.Holder != "" || c.Grants > 0 {
			return skipNotPicked
		}
	}
	return ""
}

// branchPast reports that the job's branch is no longer at the completed commit,
// or cannot be asked. movedOn does not look once the worktree is gone.
func (f *factoryRun) branchPast(j state.Job) bool {
	// movedOn also reads "cannot be located" as not moved.
	if _, _, err := f.location(j); err != nil {
		return true
	}
	branch := text(j.Factory, "branch")
	if branch == "" {
		return false
	}
	tip, err := f.repo.git("for-each-ref", "--format=%(objectname)", "refs/heads/"+branch)
	return err != nil || (tip != "" && tip != j.Attributes[attrDoneRevision])
}

// privateIDs are the job names the private store holds, readable or not.
func (f *factoryRun) privateIDs() ([]string, error) {
	if f.store == nil {
		return nil, nil
	}
	entries, err := listPrivate(f.stateDir, filepath.Join(f.stateDir, "jobs"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, e := range entries {
		if state.ValidJobID(e.Name()) {
			ids = append(ids, e.Name())
		}
	}
	return ids, nil
}

func (f *factoryRun) plan(ctx context.Context, opts CleanupOptions) (CleanupPlan, error) {
	plan := CleanupPlan{Action: opts.Action, All: opts.All, Abandoned: opts.Abandoned,
		Jobs: []CleanupJob{}, Skipped: []CleanupSkip{}}
	ids, err := f.privateIDs()
	if err != nil {
		return plan, err
	}
	revisions := []string{}
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return plan, err
		}
		j, err := f.store.GetJob(id)
		switch {
		case errors.Is(err, state.ErrNotFound):
		case errors.Is(err, contract.ErrUnsupportedVersion):
			plan.Skipped = append(plan.Skipped, CleanupSkip{ID: id, Reason: skipIncompatible})
		case err != nil:
			plan.Skipped = append(plan.Skipped, CleanupSkip{ID: id, Reason: skipUnreadable})
		case j.Factory != nil:
			job, skip := f.assess(j, opts)
			if job != nil {
				plan.Jobs = append(plan.Jobs, *job)
				revisions = append(revisions, j.Revision, job.folders[0], job.folders[1], job.keys[0], job.keys[1], job.leftover)
			} else if skip != "" {
				left := CleanupSkip{ID: id, Feature: text(j.Factory, "feature"), Reason: skip}
				if skip != skipWaiting && skip != skipNotPicked {
					left.Path = f.leftPath(j)
				}
				plan.Skipped = append(plan.Skipped, left)
			}
		}
		if err := f.repo.gitFailure(); err != nil {
			return plan, err
		}
	}
	data, err := json.Marshal([]any{opts, plan.Jobs, revisions, plan.Skipped})
	plan.Digest = contract.Digest(data)
	return plan, err
}

func openCleanup(root, stateDir string, opts CleanupOptions) (*factoryRun, error) {
	if opts.Action != cleanupArchive && opts.Action != cleanupPrune {
		return nil, invalid("invalid_request", "action must be archive or prune")
	}
	return openReader(root, stateDir)
}

// PlanFactoryCleanup lists what a run would do. It changes nothing.
func PlanFactoryCleanup(ctx context.Context, root, stateDir string, opts CleanupOptions) (CleanupPlan, error) {
	f, err := openCleanup(root, stateDir, opts)
	if err != nil {
		return CleanupPlan{}, err
	}
	f.useGit(ctx, commandGitTimeout)
	return f.plan(ctx, opts)
}

// RunFactoryCleanup acts on exactly the jobs of the plan with this digest, and
// refuses with ErrCleanupChanged when the list is no longer that one. A
// cancelled run finishes the job in hand and returns what it did with the
// context's error.
func RunFactoryCleanup(ctx context.Context, root, stateDir string, opts CleanupOptions, digest string) (CleanupResult, error) {
	result := CleanupResult{Action: opts.Action, Done: []string{}, Failed: []CleanupFailure{}}
	f, err := openCleanup(root, stateDir, opts)
	if err != nil {
		return result, err
	}
	f.useGit(ctx, commandGitTimeout)
	release, err := holdCleanup(f.stateDir)
	if err != nil {
		return result, err
	}
	defer release()
	// Before the list and before a stopped run is finished: both trust the store.
	if err := storeUnmounted(f.stateDir); err != nil {
		return result, err
	}
	plan, err := f.plan(ctx, opts)
	if err != nil {
		return result, err
	}
	if plan.Digest != digest {
		return result, ErrCleanupChanged
	}
	// Cancellation stops before the next job, not during a job's Git checks.
	f.useGit(context.WithoutCancel(ctx), commandGitTimeout)
	if opts.Action == cleanupPrune {
		if err := f.finishRecords(&result); err != nil {
			return result, err
		}
		if err := f.repo.gitFailure(); err != nil {
			return result, err
		}
	}
	for _, job := range plan.Jobs {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		unsure, err := f.cleanOne(job, opts)
		if gitErr := f.repo.gitFailure(); gitErr != nil {
			return result, gitErr
		}
		if err != nil {
			result.failed(job.ID, err)
			continue
		}
		if len(unsure) == 0 {
			result.Done = append(result.Done, job.ID)
		}
		for _, p := range unsure {
			result.Unconfirmed = append(result.Unconfirmed, CleanupFailure{ID: job.ID, Reason: skipUnsure, Path: p})
		}
	}
	return result, nil
}

func (result *CleanupResult) failed(id string, err error) {
	failed := CleanupFailure{ID: id, Reason: cleanupFailed}
	var r *refusal
	if errors.As(err, &r) {
		failed.Reason, failed.Path = r.reason, r.path
	}
	result.Failed = append(result.Failed, failed)
}

// AutoArchive is `archive` with defaults, run when a job is created and when
// the app starts. It is best effort: nothing waits on it and it never prunes.
func AutoArchive(ctx context.Context, root, stateDir string) {
	opts := CleanupOptions{Action: cleanupArchive}
	if plan, err := PlanFactoryCleanup(ctx, root, stateDir, opts); err == nil && len(plan.Jobs) > 0 {
		_, _ = RunFactoryCleanup(ctx, root, stateDir, opts, plan.Digest)
	}
}

var errMoved = errors.New("cleanup: the job changed")

// mark records the intent on the record before any file moves, so a job that
// changed since it was assessed is left alone and a stopped run is resumed.
func (f *factoryRun) mark(job CleanupJob, opts CleanupOptions) (state.Job, error) {
	// A writer of the job's files finishes first; the next one is refused.
	release, err := holdPrivate(f.stateDir, privateWait)
	if err != nil {
		return state.Job{}, err
	}
	defer release()
	attr := attrArchived
	if opts.Action == cleanupPrune {
		attr = attrPruning
	}
	for range 2 {
		j, err := f.store.GetJob(job.ID)
		if err != nil {
			return j, err
		}
		if j.Incarnation != job.Incarnation {
			return j, errMoved
		}
		// Assessed again: it may have reopened, or gained an answer.
		now, skip := f.assess(j, opts)
		if err := f.repo.gitFailure(); err != nil {
			return j, err
		}
		if now == nil {
			if attr == attrArchived && j.Attributes[attr] != "" && closedStage(j.State) && skip == "" {
				return j, nil // another run got here first
			}
			return j, errMoved
		}
		if now.folders != job.folders || now.keys != job.keys || now.leftover != job.leftover {
			return j, &refusal{skipChanged, "factory/jobs/" + job.ID}
		}
		if j.Attributes[attr] != "" {
			return j, nil
		}
		closedAt := j.UpdatedAt
		if at, err := time.Parse(time.RFC3339Nano, j.Attributes[attrArchived]); err == nil {
			closedAt = at
		}
		out, err := f.store.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
			if n.Attributes == nil {
				n.Attributes = map[string]string{}
			}
			n.Attributes[attr] = closedAt.UTC().Format(time.RFC3339Nano)
			return nil
		})
		if !errors.Is(err, state.ErrConflict) {
			return out, err
		}
	}
	return state.Job{}, errMoved
}

// cleanOne returns what a prune finished without knowing it deleted.
func (f *factoryRun) cleanOne(job CleanupJob, opts CleanupOptions) ([]string, error) {
	if opts.Action == cleanupArchive {
		return nil, f.archiveOne(job, opts)
	}
	return f.pruneOne(job, opts)
}

func (f *factoryRun) archiveOne(job CleanupJob, opts CleanupOptions) error {
	j, err := f.mark(job, opts)
	if err != nil {
		return err
	}
	if err := f.phase("marked"); err != nil {
		return err
	}
	if job.leftover != "" {
		if err := f.dropStaleMirror(j, job.leftover); err != nil {
			return err
		}
	}
	name := "factory/jobs/" + job.ID
	from := jobFolder(f.repo.Main, "jobs", job.ID)
	// Another run moved it only if what was previewed is in the archive.
	previewed, key := job.folders[0], job.keys[0]
	if previewed == "" {
		previewed, key = job.folders[1], job.keys[1]
	}
	moved := func() bool {
		if !jobFolder(f.repo.Main, "archive", job.ID).exists {
			return false
		}
		p := filepath.Join(f.repo.Main, "factory", "archive", job.ID)
		list, err := scan(p)
		return err == nil && listDigest(list) == previewed && sameFolder(f.repo.Main, p, key)
	}
	if !from.exists {
		if moved() {
			return nil
		}
		return &refusal{skipMissing, name}
	}
	if _, safe := plainDirs(f.repo.Main, "factory", "archive"); !from.safe || !safe {
		return &refusal{skipMismatch, name}
	}
	if err := f.inMain(name); err != nil {
		return err
	}
	archive := filepath.Join(f.repo.Main, "factory", "archive")
	if err := os.MkdirAll(archive, 0o755); err != nil {
		return err
	}
	err = f.moveFolder(name, "factory/archive/"+job.ID, job.folders[0], job.keys[0])
	if err == nil {
		return cleanupStep("archived")
	}
	if !jobFolder(f.repo.Main, "jobs", job.ID).exists && moved() {
		return nil
	}
	return err
}

func (f *factoryRun) pruneOne(job CleanupJob, opts CleanupOptions) (unsure []string, err error) {
	// The incarnation names files below, so it must be only a name.
	if !incarnationPattern.MatchString(job.Incarnation) {
		return nil, errMoved
	}
	if _, err := f.store.GetJob(job.ID); errors.Is(err, state.ErrNotFound) {
		// Done only if it is this job that was deleted.
		if id, err := readPrivate(f.stateDir, f.retiredPath(job.ID), 64); err == nil && string(id) == job.Incarnation {
			return nil, f.finishPrune(job.ID, job.Incarnation)
		}
		return nil, errMoved
	}
	// Nothing begins unless the store's own files can be removed too.
	files := append(f.privateFiles(job), f.journalPath(job.Incarnation, "jobs"), f.journalPath(job.Incarnation, "archive"))
	if err := errors.Join(f.private(files...), f.analyticsPlain()); err != nil {
		return nil, err
	}
	if runtime.GOOS == "windows" {
		p := filepath.Join(waiterDir(f.stateDir, job.ID), waiterFile)
		want := waiterRecord(job.Incarnation)
		if data, err := readPrivate(f.stateDir, p, int64(len(want))); !errors.Is(err, fs.ErrNotExist) &&
			(err != nil || !bytes.Equal(data, want)) {
			return nil, &refusal{skipChanged, p}
		}
	}
	// A copied store retains the same incarnation and shares the original index.
	index := indexPath(f.stateDir, job.Incarnation)
	owner := contract.Digest([]byte(f.repo.Common))
	if data, err := readPrivate(f.stateDir, index, int64(len(owner))); err == nil {
		if string(data) != owner {
			return nil, &refusal{skipIndexOwner, index}
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, &refusal{skipUnreadable, index}
	}
	j, err := f.mark(job, opts)
	if err != nil {
		return nil, err
	}
	if err := f.phase("marked"); err != nil {
		return nil, err
	}
	if job.leftover != "" {
		if err := f.dropStaleMirror(j, job.leftover); err != nil {
			return nil, err
		}
	}
	// jobs before archive: an archive run can only move a folder that way.
	for i, place := range []string{"jobs", "archive"} {
		if err := f.pruneFolder(job, place, job.folders[i], job.keys[i], opts.AcceptUnconfirmed); err != nil {
			return nil, err
		}
		if err := f.phase(place); err != nil {
			return nil, err
		}
	}
	// A folder that appeared since is not the previewed job's.
	for _, place := range []string{"jobs", "archive"} {
		if exists(filepath.Join(f.repo.Main, "factory", place, job.ID)) {
			return nil, &refusal{skipChanged, "factory/" + place + "/" + job.ID}
		}
	}
	unsure, err = f.unconfirmed(job.Incarnation)
	if err != nil {
		return nil, err
	}
	return unsure, f.pruneRecord(job)
}

type cleanupRequest struct {
	SchemaVersion int `json:"schemaVersion"`
	CleanupOptions
	// Digest of the previewed list. Without it the request is a preview.
	Digest string `json:"digest,omitempty"`
}

type cleanupReply struct {
	SchemaVersion int              `json:"schemaVersion"`
	Outcome       contract.Outcome `json:"outcome"`
	Code          string           `json:"code,omitempty"`
	Error         string           `json:"error,omitempty"`
	Plan          *CleanupPlan     `json:"plan,omitempty"`
	Result        *CleanupResult   `json:"result,omitempty"`
	// Records names every job with a private record. The CLI names the other
	// folders as left alone.
	Records []string `json:"records"`
}

// cleanupCommand is `nitm factory cleanup`: one request on stdin.
func cleanupCommand(ctx context.Context, root, stateDir string, data []byte) (cleanupReply, contract.ExitCode, error) {
	reply := cleanupReply{SchemaVersion: contract.SchemaVersion, Records: []string{}}
	fail := func(exit contract.ExitCode, code string) (cleanupReply, contract.ExitCode, error) {
		reply.Outcome, reply.Code = exit.Outcome(), code
		return reply, exit, nil
	}
	var in cleanupRequest
	if len(data) > maxGateBytes || json.Unmarshal(data, &in) != nil || in.SchemaVersion != contract.SchemaVersion {
		return fail(contract.ExitFailure, "invalid_request")
	}
	f, err := openCleanup(root, stateDir, in.CleanupOptions)
	if err != nil {
		return fail(contract.ExitFailure, "unavailable")
	}
	ids, err := f.privateIDs()
	if err != nil {
		return fail(contract.ExitFailure, "unavailable")
	}
	reply.Records = slices.Concat(reply.Records, ids)
	gitFailed := func(err error) (cleanupReply, contract.ExitCode, error) {
		reply.Error = err.Error()
		return fail(contract.ExitWaiting, "git_unavailable")
	}
	if in.Digest == "" {
		f.useGit(ctx, commandGitTimeout)
		plan, err := f.plan(ctx, in.CleanupOptions)
		if errors.Is(err, ErrGitUnavailable) {
			return gitFailed(err)
		}
		if err != nil {
			return fail(contract.ExitFailure, "unavailable")
		}
		reply.Plan = &plan
		reply.Outcome = contract.ExitOK.Outcome()
		return reply, contract.ExitOK, nil
	}
	result, err := RunFactoryCleanup(ctx, root, stateDir, in.CleanupOptions, in.Digest)
	reply.Result = &result
	switch {
	case errors.Is(err, ErrGitUnavailable):
		return gitFailed(err)
	case errors.Is(err, ErrCleanupChanged):
		return fail(contract.ExitRefused, "changed")
	case CleanupRefused(err) != "":
		reply.Error = CleanupRefused(err)
		return fail(contract.ExitFailure, "state_unsafe")
	case err != nil:
		return fail(contract.ExitFailure, "unavailable")
	}
	reply.Outcome = contract.ExitOK.Outcome()
	return reply, contract.ExitOK, nil
}

// CleanupRefused is what to tell the user when a run did nothing because of
// something mounted in the store, or "".
func CleanupRefused(err error) string {
	var mounted *mountedError
	if errors.As(err, &mounted) {
		return mounted.Error()
	}
	return ""
}
