package engine

// The one rule for whether a recorded or pending decision still covers what it
// was asked about, and the gates built on it. The view, answers, the gate
// command and transitions all use these functions. Nothing here writes.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/workflow"
)

var errCommitMoved = errors.New("the job's commit moved")

// changed reports an error that means the subject is no longer what was asked
// about, as opposed to one that means it cannot be read right now.
func changed(err error) bool {
	return errors.Is(err, errSubjectGone) || errors.Is(err, errAttachment)
}

// location is where the job's documents and commits are read now. gone is the
// one exception: a merged job whose worktree was cleaned up is read from the
// main checkout, and its build-location files cannot be rechecked.
func (f *factoryRun) location(j state.Job) (r gitRepo, gone bool, err error) {
	if err := f.repo.gitFailure(); err != nil {
		return r, false, err
	}
	if dir := text(j.Factory, "worktree_path"); dir != "" && j.State == "merged" {
		if _, err := os.Lstat(dir); errors.Is(err, fs.ErrNotExist) {
			r, err = findRepo(f.repo.Main)
			r.check = f.repo.check
			return r, true, err
		}
	}
	r, err = f.buildRepo(j.Factory)
	if err == nil {
		r = pin(j, r)
		err = r.gitFailure()
	}
	return r, false, err
}

// atCommit reports whether the job's work is still at sha.
func (f *factoryRun) atCommit(j state.Job, sha string) bool {
	r, gone, err := f.location(j)
	if err != nil || sha == "" {
		return false
	}
	if gone {
		return true
	}
	// While the job's branch exists, it must still be at sha, whatever else is
	// checked out.
	branch, tip := text(j.Factory, "branch"), ""
	if branch != "" {
		if tip, err = r.git("for-each-ref", "--format=%(objectname)", "refs/heads/"+branch); err != nil || (tip != "" && tip != sha) {
			return false
		}
	}
	if head, err := r.head(); err == nil && head == sha {
		return true
	}
	if r.gitFailure() != nil || r.GitDir != r.Common {
		return false
	}
	// The main checkout leaves the job's branch to merge it, and cleanup
	// deletes that branch once its commit is in.
	if branch == "" {
		return false
	}
	if tip != "" {
		checkedOut := r.branch()
		return r.gitFailure() == nil && checkedOut != branch
	}
	_, err = r.git("merge-base", "--is-ancestor", sha, "HEAD")
	return err == nil && j.State == "merged"
}

// setting reads one value of the project's Factory settings table. An absent
// or unfilled setting is "", which every caller treats as the safer choice.
func (f *factoryRun) setting(name string) string {
	data, ok := readArtifact(f.repo.Main, "factory/README.md")
	if !ok {
		return ""
	}
	_, table, ok := strings.Cut(string(data), "## Project settings")
	if !ok {
		return ""
	}
	for _, line := range strings.Split(table, "\n") {
		cells := strings.Split(strings.TrimSpace(line), "|")
		if len(cells) >= 4 && strings.TrimSpace(cells[1]) == name {
			value := strings.Trim(strings.TrimSpace(strings.Join(cells[2:len(cells)-1], "|")), "`")
			if strings.Contains(value, "{{") {
				return ""
			}
			return value
		}
	}
	return ""
}

func (f *factoryRun) pushMode() bool { return f.setting("MERGE_MODE") == "push-mr" }

// auto reports the project's auto approval mode, which the job cannot turn on
// by itself.
func (f *factoryRun) auto(j state.Job) bool {
	// The agent can edit that setting in practice, where only the user approves.
	return !isPractice(f.repo) && f.setting("APPROVAL_MODE") == "auto" && text(j.Factory, "approvalMode") != "human"
}

type previewSettings struct {
	Enabled       *bool  `json:"enabled"`
	DeployCommand string `json:"deployCommand"`
	DeployAgent   string `json:"deployAgent"`
	Stack         *struct {
		URL string `json:"url"`
	} `json:"stack"`
}

var agentName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// deployTarget reports that target is exactly a configured one: the deploy
// command, or agent:<deployAgent>.
func (p previewSettings) deployTarget(target string) bool {
	if p.DeployAgent != "" && target == "agent:"+p.DeployAgent {
		return true
	}
	// Spacing within the one line does not change a command; a new line does.
	words := func(s string) string {
		return strings.Join(strings.FieldsFunc(s, func(r rune) bool { return r == ' ' || r == '\t' }), " ")
	}
	return p.DeployCommand != "" && !strings.ContainsAny(target, "\r\n") && words(target) == words(p.DeployCommand)
}

// requiredLenses are the review lenses the project configures.
func (f *factoryRun) requiredLenses() []string {
	return strings.FieldsFunc(f.setting("FACTORY_REVIEW_LENSES"), func(r rune) bool { return r == ',' || r == ' ' || r == '`' })
}

// effectSettings are the project settings an approval covers: changing where
// or how the work goes out needs a new one.
func (f *factoryRun) effectSettings() string {
	shown := func(s string) string {
		if s == "" {
			return "not set"
		}
		return s
	}
	out := fmt.Sprintf("Base: %s\nMerge mode: %s\nRequired lenses: %s\n", shown(f.setting("DEFAULT_BRANCH")),
		shown(f.setting("MERGE_MODE")), shown(strings.Join(f.requiredLenses(), ", ")))
	if _, active := f.preview(); active {
		// All of it: the stack, what deploys and what checks it afterwards.
		out += "Preview: " + f.setting("PREVIEW_MERGE") + "\n"
	}
	return out
}

// preview returns the preview settings and whether preview is active.
func (f *factoryRun) preview() (p previewSettings, active bool) {
	if f.pushMode() || json.Unmarshal([]byte(f.setting("PREVIEW_MERGE")), &p) != nil ||
		(p.Enabled != nil && !*p.Enabled) || p.Stack == nil || (p.DeployCommand == "" && p.DeployAgent == "") ||
		(p.DeployAgent != "" && !agentName.MatchString(p.DeployAgent)) || strings.ContainsAny(p.DeployCommand, "\r\n") {
		return p, false
	}
	u, err := url.Parse(p.Stack.URL)
	if err != nil {
		return p, false
	}
	host := u.Hostname()
	ip := net.ParseIP(host)
	return p, host == "localhost" || strings.HasSuffix(host, ".localhost") || (ip != nil && ip.IsLoopback())
}

// specRequired reports a route whose Plan rests on a confirmed Spec.
func specRequired(j state.Job) bool {
	return contract.Route(text(j.Factory, "route")) != contract.RoutePlanOnly
}

func lensesPass(j state.Job) bool {
	_, lenses, verdicts := reviews(j.Factory)
	return len(lenses) > 0 && !slices.ContainsFunc(lenses, func(l string) bool { return verdicts[l] != "PASS" })
}

// newest returns the most recently answered decision that match accepts. A
// republished subject keeps its place in the list, so position is not order.
func newest(list []decision, match func(decision) bool) (out decision, ok bool) {
	var at time.Time
	for _, d := range list {
		if d.Status != statusRecorded || d.Receipt == nil || !match(d) {
			continue
		}
		if t, err := parseTime(d.Receipt.Timestamp); err == nil && !t.Before(at) {
			out, at, ok = d, t, true
		}
	}
	return out, ok
}

func latest(list []decision, kind string) (decision, bool) {
	return newest(list, func(d decision) bool { return d.Kind == kind })
}

var errNotConfirmed = errors.New("not confirmed")

// confirmed returns the gate answer that holds now: the newest one of kind,
// when it approves and is current.
func (f *factoryRun) confirmed(j state.Job, list []decision, kind string) (decision, error) {
	d, ok := latest(list, kind)
	if !ok || !d.selected(effectApprove) {
		return d, errNotConfirmed
	}
	_, err := f.current(j, list, d)
	return d, err
}

type checked struct {
	s   subjectNow
	err error
}

// current checks each decision once per gate call: one call asks about the same
// Spec and Plan several times. Transitions change the record, so they never
// keep results.
func (f *factoryRun) current(j state.Job, list []decision, d decision) (subjectNow, error) {
	if err := f.repo.gitFailure(); err != nil {
		return subjectNow{}, err
	}
	if f.memo == nil {
		return f.check(j, list, d)
	}
	key := j.ID + "/" + d.DecisionID
	if c, ok := f.memo[key]; ok {
		return c.s, c.err
	}
	s, err := f.check(j, list, d)
	f.memo[key] = checked{s, err}
	return s, err
}

// check regenerates d's subject and says whether d still covers it: nil,
// errSubjectGone or errAttachment when it changed, errCommitMoved when the
// reviewed commit is no longer the job's, errNotConfirmed when the Spec a Plan
// rests on is not confirmed, and any other error when that cannot be told now.
func (f *factoryRun) check(j state.Job, list []decision, d decision) (_ subjectNow, resultErr error) {
	defer func() {
		if err := f.repo.gitFailure(); err != nil {
			resultErr = err
		}
	}()
	s, err := f.subject(j, list, d)
	if err != nil {
		return s, err
	}
	if s.revision != d.SubjectRevision {
		return s, errSubjectGone
	}
	if s.digest(d) != d.ContentDigest {
		// A renamed feature folder carries its recorded confirmations: the
		// same text, choices and file contents at the new path.
		if d.Status != statusRecorded || s.path == d.Path || !sameContents(d.Attachments, s.files, path.Dir(d.Path), path.Dir(s.path)) {
			return s, errSubjectGone
		}
	}
	switch d.Kind {
	case kindPlan:
		if specRequired(j) {
			spec, err := f.confirmed(j, list, kindSpec)
			if changed(err) {
				err = errNotConfirmed
			}
			if err != nil {
				return s, err
			}
			if spec.ContentDigest != d.SpecDigest {
				return s, errSubjectGone
			}
		}
	case kindApproval:
		if !f.atCommit(j, text(j.Factory, "reviewedSha")) {
			return s, errCommitMoved
		}
	case kindAcceptance:
		if d.WorkDigest != execution.WorkDigest(j) {
			return s, errSubjectGone
		}
	}
	return s, nil
}

// sameContents reports the same files after the folder from was renamed to:
// each file still holds its own content at its moved path.
func sameContents(a, b []attachment, from, to string) bool {
	pairs := func(list []attachment) (out []string) {
		for _, x := range list {
			p := x.Path
			if rest, ok := strings.CutPrefix(p, from+"/"); ok {
				p = to + "/" + rest
			}
			out = append(out, p+"\x00"+x.SHA256)
		}
		slices.Sort(out)
		return out
	}
	return slices.Equal(pairs(a), pairs(b))
}

// Ticking a task and appending its ticket key are progress, not new content.
var taskLine = regexp.MustCompile(`(?m)^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[[ xX]\](.*?)(?:[ \t]+—[ \t]+[A-Z][A-Z0-9]+-\d+)?[ \t]*(\r?)$`)

func normalizeTasks(data []byte) []byte { return taskLine.ReplaceAll(data, []byte("${1}[ ]${2}${3}")) }

// evidenceIntact reports whether the latest record of every path at revision
// still matches its file. A test result that is no file counts as not intact.
func evidenceIntact(read func(string) ([]byte, bool), revision string, j state.Job) bool {
	for _, e := range currentEvidence(j.Evidence, revision) {
		file := contract.ValidRepoPath(e.Ref) && e.Digest != ""
		if (file || isResult(e)) && !intactFile(read, e) {
			return false
		}
	}
	return true
}

// ---- gates ----

var stageRank = map[string]int{
	"plan": 1, "awaiting-plan": 1,
	"build": 2, "review": 2, "approve": 2, "awaiting-human": 2,
	"merged": 3,
}

const (
	nextSpec = "Confirm the current Spec: set stage awaiting-spec, publish spec_confirmation and record the user's answer."
	nextPlan = "Confirm the current Plan: set stage awaiting-plan, publish plan_confirmation and record the user's answer."
	// The order matters: the approval binds the recorded evidence.
	nextComplete    = "Record completion for the reviewed commit: transition op completion with passing test evidence and documentation."
	nextApproval    = "Record the user's approval of the reviewed commit: publish approval and record the answer."
	nextReviews     = "Every configured review lens must pass for the reviewed commit."
	nextInitiative  = "Record the roadmap initiative of this feature (outcome.initiative, or its docs/roadmap.json entry)."
	nextApproach    = "Get a passing approach review of the confirmed Plan (round-<N>/approach-fit-<j>.md) and record it: transition op approach."
	nextVerified    = "No current passing test or verification result for the reviewed commit: run the tests on the current commit and record the result (transition op evidence), then approve again."
	nextDocsMissing = "Reconcile documentation, then record completion."
	nextMoved       = "The reviewed commit is no longer checked out; review the new commit."
	nextVerdict     = "Record the approver's APPROVE for the reviewed commit and its current evidence: transition op approver."
)

// confirmFirst is next with the document the engine read, and which checkout
// it was read from.
func (f *factoryRun) confirmFirst(j state.Job, next, file string) string {
	where := "the main checkout"
	if r, _, err := f.location(j); err == nil && r.GitDir != r.Common {
		where = "the job worktree"
	}
	return next + " The engine read " + named(text(j.Factory, "feature_dir")+"/"+file, "the job's "+file) + " in " + where + "."
}

// missing names the first step still needed before the job may be at stage,
// or "" when none is.
func (f *factoryRun) missing(j state.Job, list []decision, stage string) string {
	rank := stageRank[stage]
	if rank >= 1 && specRequired(j) {
		if _, err := f.confirmed(j, list, kindSpec); err != nil {
			return f.confirmFirst(j, nextSpec, "spec.md")
		}
	}
	if rank >= 2 {
		if _, err := f.confirmed(j, list, kindPlan); err != nil {
			return f.confirmFirst(j, nextPlan, "plan.md")
		}
		if !f.disposed(j) {
			return nextInitiative
		}
		// The review follows the Plan: it gates everything after build.
		if stage != "build" && !f.approachPassed(j, list) {
			return nextApproach
		}
	}
	if rank >= 3 {
		if next := f.unfinished(j); next != "" {
			return next
		}
		if m := f.reviewMismatch(j); m != "" {
			return m
		}
		return f.unapproved(j, list)
	}
	return ""
}

// unfinished names what completion of the reviewed commit still lacks.
func (f *factoryRun) unfinished(j state.Job) string {
	reviewed := text(j.Factory, "reviewedSha")
	switch {
	case j.Completion != contract.CompletionComplete || reviewed == "" || j.Attributes[attrDoneRevision] != reviewed:
		return nextComplete
	case j.Attributes[attrDocs] == "":
		return nextDocsMissing
	}
	// A merged job's worktree may be gone, and it has no effect left.
	r, gone, err := f.location(j)
	if !gone {
		if err != nil || !verified(r.read, reviewed, j.Evidence) {
			if err := f.repo.gitFailure(); err != nil {
				return err.Error()
			}
			return nextVerified
		}
		return r.qaProblem(text(j.Factory, "feature_dir"))
	}
	return ""
}

// verified reports a test or verification result of revision that is still the
// latest record of its file and still matches it.
func verified(read func(string) ([]byte, bool), revision string, refs []contract.EvidenceRef) bool {
	return slices.ContainsFunc(currentEvidence(refs, revision), func(e contract.EvidenceRef) bool {
		return isResult(e) && intactFile(read, e)
	})
}

// eligible is the one rule for acting on the reviewed commit: approving it,
// previewing it, publishing it or merging it in auto mode. It is checked again
// before each effect.
func (f *factoryRun) eligible(j state.Job, list []decision) string {
	if next := f.missing(j, list, "review"); next != "" {
		return next
	}
	reviewed := text(j.Factory, "reviewedSha")
	_, lenses, _ := reviews(j.Factory)
	missing := func(l string) bool { return !slices.Contains(lenses, l) }
	if !lensesPass(j) || reviewed == "" || slices.ContainsFunc(f.requiredLenses(), missing) {
		return nextReviews
	}
	if m := f.reviewMismatch(j); m != "" {
		return m
	}
	if next := f.unfinished(j); next != "" {
		return next
	}
	r, gone, err := f.location(j)
	switch {
	case err != nil || !f.atCommit(j, reviewed):
		return nextMoved
	case !gone && !evidenceIntact(r.read, reviewed, j):
		return nextComplete
	}
	return ""
}

// approverRecord is the approver's verdict on one approval subject.
type approverRecord struct {
	Verdict       string `json:"verdict"`
	SubjectDigest string `json:"subjectDigest,omitempty"`
	Prompt        string `json:"prompt,omitempty"`
	BaseSHA       string `json:"baseSha,omitempty"`
}

// approvalSubject is what both the user and the approver decide on.
func approvalSubject(prompt, baseSHA string) decision {
	return decision{Kind: kindApproval, Prompt: prompt, BaseSHA: baseSHA, Choices: gateChoices, Selection: "one"}
}

// objected reports that the user asked for changes, or commented instead of
// approving, on the reviewed commit.
func objected(j state.Job, list []decision) bool {
	d, ok := latest(list, kindApproval)
	return ok && d.isRequest() && d.SubjectRevision == text(j.Factory, "reviewedSha")
}

// approverPassed reports the approver's APPROVE of the subject as it is now.
func (f *factoryRun) approverPassed(j state.Job, list []decision) bool {
	var a approverRecord
	if json.Unmarshal(j.Factory[autoApprovalKey], &a) != nil || a.Verdict != "APPROVE" || objected(j, list) || f.approverMismatch(j, "APPROVE") != "" {
		return false
	}
	d := approvalSubject(a.Prompt, a.BaseSHA)
	s, err := f.workSubject(j, list, d)
	return err == nil && s.digest(d) == a.SubjectDigest
}

// unapproved names what approval of the reviewed commit still lacks. The
// user's current approval always counts; the approver's verdict counts only
// where the project's approval mode is auto.
func (f *factoryRun) unapproved(j state.Job, list []decision) string {
	if _, err := f.confirmed(j, list, kindApproval); err == nil {
		return ""
	}
	if !f.auto(j) || objected(j, list) {
		return nextApproval
	}
	if next := f.eligible(j, list); next != "" {
		return next
	}
	if !f.approverPassed(j, list) {
		if m := f.approverMismatch(j, "APPROVE"); m != "" {
			return nextVerdict + " " + m
		}
		return nextVerdict
	}
	return ""
}

// disposed applies FR-13 to a product feature in a repository with a roadmap:
// it needs an initiative. Other routes inherit and are not checked here.
func (f *factoryRun) disposed(j state.Job) bool {
	if contract.Route(text(j.Factory, "route")) != contract.RouteFullFeature {
		return true
	}
	r, _, err := f.location(j)
	if err != nil {
		return true
	}
	if r.absent(roadmap.JSONPath) {
		return true
	}
	disposition := contract.DispositionNone
	var outcome struct{ Initiative string }
	if json.Unmarshal(j.Factory["outcome"], &outcome) == nil && outcome.Initiative != "" {
		disposition = contract.DispositionInitiative
	}
	var listed *contract.Roadmap
	if r.At != "" {
		if data, ok := r.read(roadmap.JSONPath); !ok || json.Unmarshal(data, &listed) != nil {
			listed = nil
		}
	} else if report, err := roadmap.Open(r.Checkout).Inspect(); err == nil {
		listed = report.Roadmap
	}
	if listed != nil {
		for _, feature := range listed.Features {
			if path.Clean(feature.Path) == path.Clean(text(j.Factory, "feature_dir")) && feature.Initiative != "" {
				disposition = contract.DispositionInitiative
			}
		}
	}
	return workflow.DispositionResolved(workflow.Input{ManagedFeature: true, FullFeature: true, FeatureDisposition: disposition})
}

// approachRecord ties a passing approach review to the Plan it reviewed.
type approachRecord struct {
	PlanDigest string               `json:"planDigest"`
	Evidence   contract.EvidenceRef `json:"evidence"`
}

// newestApproach is the newest approach review file in the job folder.
func (f *factoryRun) newestApproach(job string) string {
	files, _ := filepath.Glob(filepath.Join(f.repo.Main, "factory", "jobs", job, "round-*", "approach-fit-*.md"))
	best, bestRound, bestN := "", -1, -1
	for _, p := range files {
		round, err1 := strconv.Atoi(strings.TrimPrefix(filepath.Base(filepath.Dir(p)), "round-"))
		n, err2 := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(filepath.Base(p), "approach-fit-"), ".md"))
		if err1 == nil && err2 == nil && (round > bestRound || (round == bestRound && n > bestN)) {
			best, bestRound, bestN = p, round, n
		}
	}
	rel, err := filepath.Rel(f.repo.Main, best)
	if best == "" || err != nil {
		return ""
	}
	return filepath.ToSlash(rel)
}

// approachHolds reports that rec is a PASS of the confirmed Plan and still the
// newest review.
func (f *factoryRun) approachHolds(j state.Job, list []decision, rec approachRecord) bool {
	plan, err := f.confirmed(j, list, kindPlan)
	if err != nil || plan.Receipt == nil || rec.PlanDigest != plan.ContentDigest || rec.Evidence.Revision != plan.ContentDigest ||
		rec.Evidence.Kind != contract.EvidenceReview || rec.Evidence.Ref != f.newestApproach(j.ID) ||
		state.CheckEvidence(f.repo.Main, rec.Evidence) != nil {
		return false
	}
	data, ok := readArtifact(f.repo.Main, rec.Evidence.Ref)
	info, statErr := os.Stat(filepath.Join(f.repo.Main, filepath.FromSlash(rec.Evidence.Ref)))
	at, timeErr := parseTime(plan.Receipt.Timestamp)
	first, _, _ := strings.Cut(string(data), "\n")
	// Filesystem times can trail the clock by their granularity.
	return ok && statErr == nil && timeErr == nil && strings.TrimSpace(first) == "VERDICT: PASS" &&
		!info.ModTime().Before(at.Add(-timeSlack))
}

func (f *factoryRun) approachPassed(j state.Job, list []decision) bool {
	var rec approachRecord
	return json.Unmarshal(j.Factory[approachKey], &rec) == nil && f.approachHolds(j, list, rec)
}
