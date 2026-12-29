package engine

// The read-only projection a local UI calls in process. It opens nothing for
// writing: it never adopts, repairs, creates a store or rewrites a mirror.

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// FactoryView is every Factory job of one repository.
type FactoryView struct {
	SchemaVersion int `json:"schemaVersion"`
	// ProjectName is the main checkout's folder name, never a path.
	ProjectName string          `json:"projectName"`
	Jobs        []JobView       `json:"jobs"`
	Unadopted   []UnadoptedView `json:"unadopted"`
	Problems    []string        `json:"problems"`
}

// UnadoptedView is a job.json with no private record.
type UnadoptedView struct {
	ID string `json:"id"`
	// Toolkit7 is false for records this release never runs or changes.
	Toolkit7 bool `json:"toolkit7"`
}

type JobView struct {
	ID          string                   `json:"id"`
	Incarnation string                   `json:"incarnation"`
	Feature     string                   `json:"feature,omitempty"`
	Stage       string                   `json:"stage"`
	Completion  contract.CompletionState `json:"completion"`
	Acceptance  contract.AcceptanceState `json:"acceptance"`
	NextAction  *contract.NextAction     `json:"nextAction,omitempty"`
	Pending     []PendingView            `json:"pending"`
	// Blocked decisions cannot be answered and are not counted.
	Blocked []BlockedView `json:"blocked"`
	History []HistoryView `json:"history"`
	// The rest are the only Factory fields served.
	Route                   string            `json:"route,omitempty"`
	Branch                  string            `json:"branch,omitempty"`
	DueDate                 string            `json:"dueDate,omitempty"`
	Type                    string            `json:"type,omitempty"`
	Priority                string            `json:"priority,omitempty"`
	Parent                  *parentInfo       `json:"parent,omitempty"`
	FollowsUp               string            `json:"followsUp,omitempty"`
	AbandonReason           string            `json:"abandonReason,omitempty"`
	EstimateMinutes         *int              `json:"estimateMinutes,omitempty"`
	OriginalEstimateMinutes *int              `json:"originalEstimateMinutes,omitempty"`
	StartedAt               string            `json:"startedAt,omitempty"`
	BuildStartedAt          string            `json:"buildStartedAt,omitempty"`
	FinishedAt              string            `json:"finishedAt,omitempty"`
	HowItRan                map[string]string `json:"howItRan,omitempty"`
	StageSeconds            map[string]int64  `json:"stageSeconds"`
	StageSince              string            `json:"stageSince,omitempty"`
	TrackedStage            string            `json:"trackedStage,omitempty"`
	IssueKey                string            `json:"issueKey,omitempty"`
	MergeRequest            string            `json:"mergeRequest,omitempty"`
	IssueURL                string            `json:"issueURL,omitempty"`
	Merged                  bool              `json:"merged"`
	FailedStage             string            `json:"failedStage,omitempty"`
	Round                   int               `json:"round"`
	Lenses                  []string          `json:"lenses,omitempty"`
	Verdicts                map[string]string `json:"verdicts,omitempty"`
	UpdatedAt               string            `json:"updatedAt"`
	// RequestedChanges is every change request or feedback, oldest first,
	// with the recorded response.
	RequestedChanges []priorRequest `json:"requestedChanges"`
	Artifacts        []ArtifactView `json:"artifacts"`
	// ArtifactsOmitted counts the files beyond the listed ones.
	ArtifactsOmitted int          `json:"artifactsOmitted,omitempty"`
	Delivery         DeliveryView `json:"delivery"`
}

// ArtifactView names one recorded file. ReadFactoryArtifact serves it by ID.
type ArtifactView struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"` // document, mockup, evidence, record or image
	Name      string `json:"name"` // repository-relative
	Available bool   `json:"available"`
	// SHA256 is comparable with a decision input's, so a task list's ignores
	// progress. For display only; empty when the file cannot be read.
	SHA256 string `json:"sha256,omitempty"`
	// Round, Lens and Verdict describe a review report; an unstated verdict
	// is left out.
	Round     int    `json:"round,omitempty"`
	Lens      string `json:"lens,omitempty"`
	Verdict   string `json:"verdict,omitempty"`
	jobFolder bool
}

// DeliveryView says whether anything can receive an answer now. It never
// claims delivery: only a decision's "picked_up" does.
type DeliveryView struct {
	// Receiver is waiting (a live `nitm factory wait`), session (the plugin
	// reported a bound session at SessionSeenAt) or unknown.
	Receiver      string `json:"receiver"`
	SessionSeenAt string `json:"sessionSeenAt,omitempty"`
	// Waiter is "unknown" when nobody can tell whether a waiter is live.
	Waiter string `json:"waiter,omitempty"`
}

// BlockedView is an unanswered decision whose content is missing, unreadable
// or changed, or one the job waits for that was not published: that one has no
// DecisionID, and its notice cannot be sent. File and Problem name the first such file, when there is one.
type BlockedView struct {
	DecisionID  string `json:"decisionID"`
	Kind        string `json:"kind"`
	SubjectID   string `json:"subjectID"`
	PublishedAt string `json:"publishedAt"`
	// Reason is changed_subject, unmet_prerequisite or not_published.
	Reason  string `json:"reason"`
	File    string `json:"file,omitempty"`
	Problem string `json:"problem,omitempty"` // missing, unreadable or changed
	Repair  string `json:"repair"`
	// Notice is about sending Repair to the agent.
	Notice NoticeView `json:"notice"`
}

// PendingView is an unanswered decision that can be answered now.
type PendingView struct {
	Advice          string `json:"advice,omitempty"`
	DecisionID      string `json:"decisionID"`
	Kind            string `json:"kind"`
	SubjectID       string `json:"subjectID"`
	SubjectRevision string `json:"subjectRevision"`
	PublishedAt     string `json:"publishedAt"`
	// Base and MergeMode are set on approval: where and how the work goes out.
	Base      string `json:"base,omitempty"`
	MergeMode string `json:"mergeMode,omitempty"`
	// Prompt is the question asked, or why the job stopped, on its own.
	Prompt string `json:"prompt,omitempty"`
	// ChangeSummary and ReviewedSha are set on approval and acceptance.
	ChangeSummary string `json:"changeSummary,omitempty"`
	ReviewedSha   string `json:"reviewedSha,omitempty"`
	// MergedCommit and TestEvidence are what acceptance delivers.
	MergedCommit string   `json:"mergedCommit,omitempty"`
	TestEvidence []string `json:"testEvidence,omitempty"`
	// Counted is false for the retry left after "Leave it stopped".
	Counted       bool         `json:"counted"`
	ContentDigest string       `json:"contentDigest"`
	Subject       string       `json:"subject"`
	Selection     string       `json:"selection"`
	Choices       []choice     `json:"choices,omitempty"`
	Attachments   []attachment `json:"attachments,omitempty"`
	// Inputs names every file the digest covers.
	Inputs        []boundInput   `json:"inputs"`
	PriorRequests []priorRequest `json:"priorRequests,omitempty"`
	// FileRepairs has one entry for each input, in case the page cannot show it.
	FileRepairs []FileRepairView `json:"fileRepairs,omitempty"`
}

// HistoryView is a consumed or superseded decision.
type HistoryView struct {
	Actor           string   `json:"actor,omitempty"`
	DecisionID      string   `json:"decisionID"`
	Kind            string   `json:"kind"`
	SubjectID       string   `json:"subjectID"`
	SubjectRevision string   `json:"subjectRevision"`
	Status          string   `json:"status"`
	Stale           bool     `json:"stale,omitempty"`
	Outcome         string   `json:"outcome,omitempty"`
	Channel         string   `json:"channel,omitempty"`
	At              string   `json:"at,omitempty"`
	Selected        []string `json:"selected,omitempty"`
	Feedback        string   `json:"feedback,omitempty"`
	Response        string   `json:"response,omitempty"`
	// Delivery of a recorded answer: saved, or picked_up by the agent.
	Delivery   string `json:"delivery,omitempty"`
	PickedUpAt string `json:"pickedUpAt,omitempty"`
	// SelectedLabels are the labels of Selected, as they were offered.
	SelectedLabels []string `json:"selectedLabels,omitempty"`
	// RequiresPickup is true while a saved answer still asks something of an
	// agent.
	RequiresPickup bool `json:"requiresPickup"`
}

// openReader opens the repository's record for reading only. The store is nil
// when there is none yet.
func openReader(root, stateDir string) (*factoryRun, error) {
	f := &factoryRun{}
	var err error
	if f.repo, err = findRepo(root); err != nil {
		return nil, err
	}
	f.useGit(context.Background(), gitTimeout)
	if stateDir, err = factoryStateDir(f.repo, stateDir); err != nil {
		return nil, err
	}
	f.stateDir = stateDir
	f.store, err = state.OpenExisting(stateDir, state.Options{PrepareJob: trackStages})
	if errors.Is(err, state.ErrNotFound) {
		return f, nil
	}
	return f, err
}

// ReadFactory returns the jobs, pending decisions and history of the
// repository at root. An empty stateDir selects the private default.
func ReadFactory(root, stateDir string) (FactoryView, error) {
	v := FactoryView{SchemaVersion: contract.SchemaVersion, Jobs: []JobView{}, Unadopted: []UnadoptedView{}, Problems: []string{}}
	f, err := openReader(root, stateDir)
	if err != nil {
		return v, err
	}
	v.ProjectName = projectName(f.repo.Main)
	known := map[string]bool{}
	if f.store != nil {
		jobs, incompatible, err := f.store.ListJobsWithIncompatible()
		if err != nil && !errors.Is(err, state.ErrNotFound) {
			v.Problems = append(v.Problems, "a private job record is unreadable")
		}
		for _, id := range incompatible {
			v.Problems = append(v.Problems, incompatibleJobMessage(id))
		}
		for _, j := range jobs {
			known[j.ID] = true
			if j.Factory != nil && !cleaned(j) {
				job := f.view(j)
				if err := f.repo.gitFailure(); err != nil {
					return v, err
				}
				v.Jobs = append(v.Jobs, job)
			}
		}
	}
	entries, err := os.ReadDir(filepath.Join(f.repo.Main, "factory", "jobs"))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return v, err
	}
	for _, e := range entries {
		id := e.Name()
		if !state.ValidJobID(id) || known[id] {
			continue
		}
		if f.store != nil {
			if _, err := f.store.GetJob(id); !errors.Is(err, state.ErrNotFound) {
				continue // unreadable: reported above, never offered for adoption
			}
		}
		f.req.Job = id
		data, err := f.readMirror()
		if err != nil {
			v.Problems = append(v.Problems, "job "+id+": job.json is unreadable")
		} else if data != nil {
			_, current := parseMirror(data)
			v.Unadopted = append(v.Unadopted, UnadoptedView{ID: id, Toolkit7: current})
		}
	}
	return v, nil
}

func incompatibleJobMessage(id string) string {
	return "job " + id + " was written by another toolkit version; it was left unchanged"
}

func delivery(d decision) string {
	switch {
	case d.Status != statusRecorded:
		return ""
	case d.PickedUpAt == "":
		return "saved"
	}
	return "picked_up"
}

var issueKey = regexp.MustCompile(`^(?:[A-Z][A-Z0-9]+-\d+|(?:[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+)?#[0-9]+)$`)

func (f *factoryRun) view(j state.Job) JobView {
	out := JobView{ID: j.ID, Incarnation: j.Incarnation, Feature: text(j.Factory, "feature"), Stage: j.State,
		Completion: j.Completion, Acceptance: j.Acceptance, NextAction: j.NextAction,
		Pending: []PendingView{}, Blocked: []BlockedView{}, History: []HistoryView{},
		Route: string(j.Route), Branch: text(j.Factory, "branch"), DueDate: text(j.Factory, "dueDate"),
		Type: text(j.Factory, "type"), Priority: text(j.Factory, "priority"), FailedStage: text(j.Factory, "failed_stage"),
		UpdatedAt: j.UpdatedAt.UTC().Format(time.RFC3339)}
	var parent parentInfo
	if raw := j.Factory["parent"]; json.Unmarshal(raw, &parent) == nil {
		if parent.URL != "" && checkIssueURL(quoted(parent.URL)) != nil {
			parent.URL = ""
		}
		out.Parent = &parent
	}
	out.FollowsUp = text(j.Factory, "followsUp")
	out.AbandonReason = text(j.Factory, "abandonReason")
	_ = json.Unmarshal(j.Factory["estimateMinutes"], &out.EstimateMinutes)
	_ = json.Unmarshal(j.Factory["originalEstimateMinutes"], &out.OriginalEstimateMinutes)
	out.StartedAt, out.BuildStartedAt, out.FinishedAt = text(j.Factory, "startedAt"), text(j.Factory, "buildStartedAt"), text(j.Factory, "finishedAt")
	_ = json.Unmarshal(j.Factory["howItRan"], &out.HowItRan)
	_ = json.Unmarshal(j.Factory["stageSeconds"], &out.StageSeconds)
	out.StageSince = text(j.Factory, "stageSince")
	out.TrackedStage = shownStage(j)
	if key := text(j.Factory, "issue_key"); len(key) <= 256 && issueKey.MatchString(key) {
		out.IssueKey = key
	}
	out.MergeRequest = webURL(text(j.Factory, "mr"))
	out.IssueURL, out.Merged = webURL(text(j.Factory, "issue_url")), merged(j)
	_ = json.Unmarshal(j.Factory["round"], &out.Round)
	_, out.Lenses, out.Verdicts = reviews(j.Factory)
	// Files may have changed since the last transition.
	if out.Acceptance == contract.AcceptanceAccepted && f.movedOn(j) {
		out.Acceptance = contract.AcceptanceUnaccepted
	}
	list := readDecisions(j)
	out.NextAction = f.shownNext(j, list)
	out.RequestedChanges, out.Delivery = []priorRequest{}, f.receiver(j)
	for n, d := range list {
		if d.Kind == kindRepair {
			continue // shown with the decision it is about
		}
		if d.isRequest() {
			u := d.input()
			r := priorRequest{Source: u.Source, RequestID: d.DecisionID, Kind: d.Kind, SubjectRevision: d.SubjectRevision,
				Request: u.Feedback, Response: d.Response, Status: "unaddressed"}
			if r.Response != "" {
				r.Status = "addressed"
			}
			out.RequestedChanges = append(out.RequestedChanges, r)
		}
		if d.Status != statusPending {
			h := HistoryView{DecisionID: d.DecisionID, Kind: d.Kind, SubjectID: d.SubjectID, SubjectRevision: d.SubjectRevision,
				Status: d.Status, Stale: d.Stale, Response: d.Response, Delivery: delivery(d), PickedUpAt: d.PickedUpAt}
			if d.Receipt != nil {
				h.Outcome, h.Channel, h.At = d.Receipt.Outcome, d.Receipt.Channel, d.Receipt.Timestamp
				h.Actor = d.Receipt.Actor
			}
			if d.Answer != nil {
				h.Selected, h.Feedback = d.Answer.Selected, d.Answer.Feedback
				h.SelectedLabels = selectedLabels(d)
			}
			h.RequiresPickup = requiresPickup(j, d)
			if d.Status == statusRecorded && d.Kind != kindStuck {
				_, err := f.current(j, list, d)
				switch {
				case err == nil:
					h.Stale = false
				case changed(err) || errors.Is(err, errCommitMoved) || errors.Is(err, errNotConfirmed):
					h.Stale = true
				}
			}
			out.History = append(out.History, h)
			continue
		}
		s, err, unmet := f.stuckOn(j, list, d)
		reachable := f.reachable(j, list, n, out.Delivery)
		if err != nil || unmet != "" {
			b := f.blocked(j, d, err, unmet)
			b.Notice = f.notice(j, list, n, b.Repair, reachable)
			out.Blocked = append(out.Blocked, b)
			continue
		}
		p := PendingView{Advice: d.Advice, DecisionID: d.DecisionID, Kind: d.Kind, SubjectID: d.SubjectID, SubjectRevision: d.SubjectRevision,
			PublishedAt: d.PublishedAt, PriorRequests: priorRequests(list[:n], d), Counted: !d.RetryOnly,
			ContentDigest: d.ContentDigest, Subject: s.display(d), Selection: d.Selection, Choices: d.Choices,
			Attachments: s.files, Inputs: s.inputs, Base: d.Base, MergeMode: d.MergeMode}
		switch d.Kind {
		case kindQuestion, kindStuck:
			p.Prompt = d.Prompt
		case kindApproval:
			p.ChangeSummary, p.ReviewedSha = d.Prompt, text(j.Factory, "reviewedSha")
		case kindAcceptance:
			p.ReviewedSha = text(j.Factory, "reviewedSha")
			p.ChangeSummary, p.MergedCommit, p.TestEvidence = f.delivered(j, list)
		}
		for i, text := range fileRepairs(j, d) {
			p.FileRepairs = append(p.FileRepairs, FileRepairView{d.Inputs[i].ID, text, f.notice(j, list, n, text, reachable)})
		}
		if p.Inputs == nil {
			p.Inputs = []boundInput{}
		}
		out.Pending = append(out.Pending, p)
	}
	if b, missing := f.unpublished(j, list); missing {
		out.Blocked = append(out.Blocked, b)
	}
	out.Artifacts, out.ArtifactsOmitted = f.artifacts(j)
	return out
}

// blocked says why d cannot be answered and how to repair it.
func (f *factoryRun) blocked(j state.Job, d decision, err error, unmet string) BlockedView {
	out := BlockedView{DecisionID: d.DecisionID, Kind: d.Kind, SubjectID: d.SubjectID, PublishedAt: d.PublishedAt, Reason: reasonUnmet}
	if changed(err) {
		out.Reason = reasonChanged
	}
	for _, in := range d.Inputs {
		if _, problem := f.read(j, in); problem != "" {
			out.File, out.Problem = in.Name, problem
			out.Repair = republish("Restore or update "+in.Name, j, d)
			return out
		}
	}
	out.Repair = "Republish " + d.Kind + " for " + j.ID + "."
	if unmet != "" {
		out.Repair = unmet + " Then republish " + d.Kind + " for " + j.ID + "."
	}
	return out
}

const maxArtifacts = 256

// artifacts lists the job's recorded files: its documents, mockups and
// evidence in the build location, and the records in its job folder.
func (f *factoryRun) artifacts(j state.Job) (out []ArtifactView, omitted int) {
	out, seen := []ArtifactView{}, map[string]bool{}
	build, _, buildErr := f.location(j)
	// Images the listed documents link to, added once every document is.
	type linked struct {
		name      string
		jobFolder bool
	}
	var images []linked
	add := func(kind, name string, jobFolder, always bool) {
		if seen[name] || !contract.ValidRepoPath(name) {
			return
		}
		at := gitRepo{Checkout: f.repo.Main}
		if !jobFolder {
			if buildErr != nil {
				at = gitRepo{}
			} else {
				at = build
			}
		}
		var data []byte
		ok := false
		if at.Checkout != "" {
			data, ok = at.read(name)
		}
		if ok || always {
			seen[name] = true
			if len(out) >= maxArtifacts {
				omitted++
				return
			}
			a := ArtifactView{ID: attachmentID(name), Kind: kind, Name: name, Available: ok, jobFolder: jobFolder}
			if ok {
				role := ""
				if name == text(j.Factory, "feature_dir")+"/tasks.md" {
					role = roleTasks
				}
				a.SHA256 = boundInput{Role: role}.digest(data)
			}
			if jobFolder {
				a.Round, a.Lens, a.Verdict = reviewReport(j.ID, name, data)
			}
			out = append(out, a)
			if documentFile.MatchString(name) {
				found, _ := localImages(name, data)
				for _, image := range found {
					if imageFile.MatchString(image) {
						images = append(images, linked{image, jobFolder})
					}
				}
			}
		}
	}
	dir := text(j.Factory, "feature_dir")
	var outcome struct{ PRD string }
	if json.Unmarshal(j.Factory["outcome"], &outcome) == nil && outcome.PRD != "" {
		add("document", outcome.PRD, false, true)
	}
	for _, name := range []string{"prd.md", "spec.md", "plan.md", "tasks.md", "qa.md"} {
		add("document", dir+"/"+name, false, false)
	}
	if mockups, err := mockupFiles(j.Factory); err == nil {
		for _, gate := range []string{"spec", "plan"} {
			for _, name := range mockups[gate] {
				add("mockup", name, false, true)
			}
		}
	}
	for _, e := range j.Evidence {
		if e.Kind == contract.EvidenceTest || e.Kind == contract.EvidenceVerification || e.Kind == contract.EvidenceArtifact {
			add("evidence", e.Ref, false, true)
		}
	}
	folder := filepath.Join(f.repo.Main, "factory", "jobs", j.ID)
	for _, pattern := range []string{"intake.md", "build.md", "decision.md", "spec-*.md", "plan-*.md", "rework-*.md",
		"round-*/review-*.md", "round-*/approach-fit-*.md", "round-*/post-build-fit-*.md"} {
		files, _ := filepath.Glob(filepath.Join(folder, filepath.FromSlash(pattern)))
		for _, p := range files {
			if rel, err := filepath.Rel(f.repo.Main, p); err == nil {
				add("record", filepath.ToSlash(rel), true, false)
			}
		}
	}
	// add appends to images only for documents, so this list is complete.
	for _, image := range images {
		add("image", image.name, image.jobFolder, false)
	}
	return out, omitted
}

// ReadFactoryArtifact returns one listed artifact of a job, named only by its
// ID.
func ReadFactoryArtifact(root, stateDir, jobID, artifactID string) ([]byte, error) {
	gone := errors.New("no such artifact")
	f, err := openReader(root, stateDir)
	if err != nil || f.store == nil || !state.ValidJobID(jobID) {
		return nil, gone
	}
	j, err := f.store.GetJob(jobID)
	if err != nil || j.Factory == nil || cleaned(j) {
		return nil, gone
	}
	list, _ := f.artifacts(j)
	if err := f.repo.gitFailure(); err != nil {
		return nil, err
	}
	for _, a := range list {
		if a.ID != artifactID {
			continue
		}
		at := gitRepo{Checkout: f.repo.Main}
		if !a.jobFolder {
			r, _, err := f.location(j)
			if err != nil {
				break
			}
			at = r
		}
		if data, ok := at.read(a.Name); ok {
			return data, nil
		}
		break
	}
	if err := f.repo.gitFailure(); err != nil {
		return nil, err
	}
	return nil, gone
}

// ReadFactoryAttachment returns the bytes of one input of a pending decision,
// named only by its opaque ID, and only while they still match. It serves from
// the same list the view names.
func ReadFactoryAttachment(root, stateDir, jobID, decisionID, attachmentID string) ([]byte, error) {
	gone := errors.New("no such attachment")
	f, err := openReader(root, stateDir)
	if err != nil || f.store == nil || !state.ValidJobID(jobID) {
		return nil, gone
	}
	j, err := f.store.GetJob(jobID)
	if err != nil || cleaned(j) {
		return nil, gone
	}
	list := readDecisions(j)
	for _, d := range list {
		if d.DecisionID != decisionID || d.Status != statusPending {
			continue
		}
		now, err := f.current(j, list, d)
		if err != nil {
			break
		}
		if n := slices.IndexFunc(now.inputs, func(in boundInput) bool { return in.ID == attachmentID }); n >= 0 {
			if data, problem := f.read(j, now.inputs[n]); problem == "" {
				return data, nil
			}
		}
		break
	}
	if err := f.repo.gitFailure(); err != nil {
		return nil, err
	}
	return nil, gone
}
