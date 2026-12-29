package engine

// The decision operation: publish a pending decision bound to the exact
// subject shown, then consume one answer to it. No answer grants publication.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// answerSource says how an answer arrived. The submitting command sets it;
// nothing in the request or the answer text can.
type answerSource struct{ Channel, Actor string }

// Neither source authenticates anyone. chatSource is the user's chat reply as
// the agent recorded it; browserSource is the local web page, which must echo
// the digest it showed.
var (
	chatSource    = answerSource{Channel: "chat", Actor: "agent-recorded"}
	browserSource = answerSource{Channel: "local-browser", Actor: "local-browser"}
	oracleSource  = answerSource{Channel: "autonomous", Actor: "oracle"}
)

// AnswerFromBrowser submits one answer from the local web page. It is the only
// way to record that source, and it accepts no other operation.
func AnswerFromBrowser(ctx context.Context, root, stateDir string, data []byte) (any, contract.ExitCode, error) {
	return factoryTransition(ctx, root, stateDir, data, browserSource)
}

const (
	kindSpec       = "spec_confirmation"
	kindPlan       = "plan_confirmation"
	kindAcceptance = "acceptance"
	kindQuestion   = "question"
	kindStuck      = "stuck"

	statusPending    = "pending"
	statusRecorded   = "recorded"
	statusSuperseded = "superseded"

	replyRecorded   = "recorded"
	replyRejected   = "rejected"
	replySuperseded = "superseded"

	reasonChanged = "changed_subject"
	reasonDecided = "already_decided"
	reasonInvalid = "invalid_answer"
	reasonUnmet   = "unmet_prerequisite"

	kindApproval = "approval"

	replyFeedback = "feedback"
	replyAdvice   = "advice"

	effectApprove = "approve"
	effectChanges = "request_changes"
	effectAccept  = "accept"
	effectAnswer  = "answer"
	effectRetry   = "retry"
	effectLeave   = "leave"

	maxFeedbackBytes = 4096
	maxHistoryBytes  = 24 << 10

	answerApprove = "approve"
	answerChanges = "changes"
	answerAccept  = "accept"
	answerRetry   = "retry"
	answerOneMore = "retry_one_round"
	answerLeave   = "leave"

	maxDisplayBytes  = 24 << 10
	maxPriorBytes    = 12 << 10
	maxDecisions     = 128
	maxFailedReplies = 256
)

type choice struct {
	ID               string `json:"id"`
	Label            string `json:"label"`
	Effect           string `json:"effect,omitempty"`
	FeedbackRequired bool   `json:"feedbackRequired,omitempty"`
}

type answerBody struct {
	Selected []string `json:"selected,omitempty"`
	Feedback string   `json:"feedback,omitempty"`
}

// userInput is private text and choices the user gave, marked as theirs for
// the agent. It never enters the job.json mirror.
type userInput struct {
	Source          string   `json:"source"`
	DecisionID      string   `json:"decisionID"`
	Kind            string   `json:"kind"`
	SubjectID       string   `json:"subjectID"`
	SubjectRevision string   `json:"subjectRevision"`
	Outcome         string   `json:"outcome"`
	Selected        []string `json:"selected,omitempty"`
	Feedback        string   `json:"feedback,omitempty"`
}

var (
	gateChoices = []choice{
		{ID: answerApprove, Label: "Approve", Effect: effectApprove},
		{ID: answerChanges, Label: "Request changes", Effect: effectChanges, FeedbackRequired: true},
	}
	acceptChoices = []choice{
		{ID: answerAccept, Label: "Accept", Effect: effectAccept},
		{ID: answerChanges, Label: "Request changes", Effect: effectChanges, FeedbackRequired: true},
	}
)

type decisionRequest struct {
	Kind      string   `json:"kind"`
	SubjectID string   `json:"subjectID,omitempty"`
	Prompt    string   `json:"prompt,omitempty"`
	Path      string   `json:"path,omitempty"`
	Choices   []choice `json:"choices,omitempty"`
	Selection string   `json:"selection,omitempty"`
}

// priorRequest is an earlier change request with the agent's response.
type priorRequest struct {
	Source          string `json:"source"`
	RequestID       string `json:"requestID"`
	Kind            string `json:"kind"`
	SubjectRevision string `json:"subjectRevision"`
	Request         string `json:"request"`
	Response        string `json:"response,omitempty"`
	Status          string `json:"status"` // addressed or unaddressed
	// Omitted marks texts left out of a bounded command response; resume
	// with the requestID as decisionID returns the request.
	Omitted bool `json:"omitted,omitempty"`
}

// isRequest reports a gate answer that asks the agent for something.
func (d decision) isRequest() bool {
	return d.Kind != kindQuestion && d.Status == statusRecorded && d.Receipt != nil &&
		(d.Receipt.Outcome == replyFeedback || d.selected(effectChanges))
}

// thread groups the decisions whose requests carry over to the next one.
func (d decision) thread() string {
	if d.Kind == kindAcceptance || d.Kind == kindApproval {
		return "work"
	}
	return d.Kind
}

// priorRequests lists every request in earlier that d follows. Unanswered
// ones are reported, never dropped.
func priorRequests(earlier []decision, d decision) (out []priorRequest) {
	for _, p := range earlier {
		if !p.isRequest() || p.thread() != d.thread() {
			continue
		}
		u := p.input()
		r := priorRequest{Source: u.Source, RequestID: p.DecisionID, Kind: p.Kind, SubjectRevision: p.SubjectRevision,
			Request: u.Feedback, Response: p.Response, Status: "unaddressed"}
		if r.Response != "" {
			r.Status = "addressed"
		}
		out = append(out, r)
	}
	return out
}

// boundRequests keeps a command response within its size limit: every request
// stays listed, and the texts of the oldest are left out first.
func boundRequests(list []priorRequest) []priorRequest {
	size, full := 0, true
	for n := len(list) - 1; n >= 0; n-- {
		raw, _ := json.Marshal(list[n])
		size += len(raw)
		// The newest text is always shown.
		if full = full && (size <= maxPriorBytes || n == len(list)-1); !full {
			list[n].Request, list[n].Response, list[n].Omitted = "", "", true
		}
	}
	return list
}

type decision struct {
	DecisionID      string `json:"decisionID"`
	Kind            string `json:"kind"`
	Repository      string `json:"repository"`
	JobID           string `json:"jobID"`
	Incarnation     string `json:"incarnation"`
	SubjectID       string `json:"subjectID"`
	SubjectRevision string `json:"subjectRevision"`
	ContentDigest   string `json:"contentDigest"`
	WorkDigest      string `json:"workDigest,omitempty"`
	// SpecDigest is the Spec confirmation a Plan was confirmed under.
	SpecDigest string `json:"specDigest,omitempty"`
	// PickedUpAt is when the agent first received the answer.
	PickedUpAt  string       `json:"pickedUpAt,omitempty"`
	ReaskedBy   string       `json:"reaskedBy,omitempty"` // chat that recovered a deploy answer
	Prompt      string       `json:"prompt,omitempty"`
	Path        string       `json:"path,omitempty"`
	Choices     []choice     `json:"choices,omitempty"`
	Attachments []attachment `json:"attachments,omitempty"`
	Selection   string       `json:"selection"`
	PublishedAt string       `json:"publishedAt"`
	Status      string       `json:"status"`
	Stale       bool         `json:"stale,omitempty"`
	Answer      *answerBody  `json:"answer,omitempty"`
	Advice      string       `json:"advice,omitempty"`
	HasFeedback bool         `json:"hasFeedback,omitempty"`
	Receipt     *reply       `json:"receipt,omitempty"`
	Response    string       `json:"response,omitempty"`
	HasResponse bool         `json:"hasResponse,omitempty"`
	// Returned: after this request the agent set the stage that asks again.
	Returned bool `json:"returned,omitempty"`
	// Inputs are the files the content digest covers.
	Inputs []boundInput `json:"inputs,omitempty"`
	// Base and MergeMode are the settings an approval was shown with.
	Base      string `json:"base,omitempty"`
	MergeMode string `json:"mergeMode,omitempty"`
	// BaseSHA is the commit of Base an approval covers, shown in its subject. Only
	// publication asks for it.
	BaseSHA string `json:"baseSha,omitempty"`
	// Stop is which stop of the job a stuck decision is about.
	Stop int `json:"stop,omitempty"`
	// RetryOnly marks the uncounted decision left after "Leave it stopped";
	// SuccessorID names it on the decision it replaced.
	RetryOnly   bool   `json:"retryOnly,omitempty"`
	SuccessorID string `json:"successorID,omitempty"`
	// Repairs is the decision a repair notice is about.
	Repairs string `json:"repairs,omitempty"`
	// PracticeProof shows that the app of the exercise recorded this answer.
	PracticeProof string `json:"practiceProof,omitempty"`
}

// reply is a receipt (recorded) or a terminal refusal.
type reply struct {
	ReplyID    string `json:"replyID"`
	DecisionID string `json:"decisionID"`
	Actor      string `json:"actor,omitempty"`
	Channel    string `json:"channel,omitempty"`
	Timestamp  string `json:"timestamp,omitempty"`
	Outcome    string `json:"outcome"`
	Reason     string `json:"reason,omitempty"`
}

type auditEntry struct {
	ReplyID         string `json:"replyID"`
	DecisionID      string `json:"decisionID"`
	Payload         string `json:"payload"`
	Actor           string `json:"actor"`
	Channel         string `json:"channel"`
	At              string `json:"at"`
	Kind            string `json:"kind,omitempty"`
	SubjectID       string `json:"subjectID,omitempty"`
	SubjectRevision string `json:"subjectRevision,omitempty"`
	Outcome         string `json:"outcome"`
	Reason          string `json:"reason,omitempty"`
}

// result is what the caller sees: a receipt carries who and when, a refusal
// only what was refused and why.
func (a auditEntry) result() *reply {
	r := &reply{ReplyID: a.ReplyID, DecisionID: a.DecisionID, Outcome: a.Outcome, Reason: a.Reason}
	if consumed(a.Outcome) || a.Outcome == replyAdvice {
		r.Actor, r.Channel, r.Timestamp = a.Actor, a.Channel, a.At
	}
	return r
}

// consumed reports a reply that used up its decision.
func consumed(outcome string) bool { return outcome == replyRecorded || outcome == replyFeedback }

// selected reports whether the recorded answer chose a choice with effect.
func (d decision) selected(effect string) bool {
	if d.Answer == nil {
		return false
	}
	for _, c := range d.Choices {
		if c.Effect == effect && slices.Contains(d.Answer.Selected, c.ID) {
			return true
		}
	}
	return false
}

func (d decision) input() userInput {
	u := userInput{Source: "user", DecisionID: d.DecisionID, Kind: d.Kind, SubjectID: d.SubjectID,
		SubjectRevision: d.SubjectRevision}
	if d.Receipt != nil {
		u.Outcome = d.Receipt.Outcome
		if d.Receipt.Actor == oracleSource.Actor {
			u.Source = oracleSource.Actor
		}
	}
	if d.Answer != nil {
		u.Selected, u.Feedback = d.Answer.Selected, d.Answer.Feedback
	}
	return u
}

// history returns one page of user input and how many unread answers are left.
// Unread answers come first, oldest first; with none, the newest read ones. A
// named decision is returned alone.
func (f *factoryRun) answerHistory(j state.Job, list []decision, only string) (out []userInput, left int, hidden []answerNotice) {
	var read, unread []decision
	session := runSessionID()
	for i, d := range list {
		if d.Status != statusRecorded || only != "" && d.DecisionID != only {
			continue
		}
		route, err := f.answerForChat(j, list, i)
		// The local browser is the person who supplied this exact reply.
		if f.source != browserSource && (err != nil || !route.permits(session)) {
			if d.PickedUpAt == "" {
				hidden = append(hidden, route.notice(d.DecisionID))
			}
			continue
		}
		switch {
		case d.PickedUpAt == "" && only == "":
			unread = append(unread, d)
		default:
			read = append(read, d)
		}
	}
	page, newestFirst := unread, len(unread) == 0
	if newestFirst {
		page = read
		slices.Reverse(page)
	}
	size := 0
	for _, d := range page {
		u := d.input()
		raw, _ := json.Marshal(u)
		if size += len(raw); size > maxHistoryBytes && len(out) > 0 {
			break
		}
		out = append(out, u)
	}
	if newestFirst {
		slices.Reverse(out)
		return out, 0, hidden
	}
	return out, len(unread) - len(out), hidden
}

var replyIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

func readDecisions(j state.Job) []decision {
	out := make([]decision, 0, len(j.Decisions))
	for _, raw := range j.Decisions {
		var d decision
		// Records are written only by this file and digest-checked by the store.
		_ = json.Unmarshal(raw, &d)
		out = append(out, d)
	}
	return out
}

func writeDecisions(j *state.Job, list []decision) {
	for n := 0; len(list) > maxDecisions && n < len(list); {
		if list[n].Status == statusSuperseded {
			list = slices.Delete(list, n, n+1)
		} else {
			n++
		}
	}
	j.Decisions = nil
	for _, d := range list {
		raw, _ := json.Marshal(d)
		j.Decisions = append(j.Decisions, raw)
	}
}

// choiceBlock is the part of the displayed subject that lists what can be
// chosen. Effects and the selection mode are shown, so the digest binds them.
func choiceBlock(selection string, choices []choice) string {
	if len(choices) == 0 {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "\nChoose %s:\n", selection)
	for _, c := range choices {
		required := ""
		if c.FeedbackRequired {
			required = ", feedback required"
		}
		fmt.Fprintf(&b, "- [%s] %s (%s%s)\n", c.ID, c.Label, c.Effect, required)
	}
	return b.String()
}

var errSubjectGone = errors.New("subject no longer exists")

// subjectNow is a decision's subject as it regenerates now.
type subjectNow struct {
	source   []byte // as shown
	bound    []byte // as hashed; nil means source
	path     string
	files    []attachment
	inputs   []boundInput
	revision string
}

func (s subjectNow) digest(d decision) string {
	if s.bound != nil {
		return contentDigest(s.bound, d.Selection, d.Choices, s.files)
	}
	return contentDigest(s.source, d.Selection, d.Choices, s.files)
}

func (s subjectNow) display(d decision) string {
	return string(s.source) + choiceBlock(d.Selection, d.Choices)
}

// subject regenerates d's current source, attachments and revision from j. It
// returns errSubjectGone or errAttachment when the subject changed away, and
// another error when it cannot be read right now.
func (f *factoryRun) subject(j state.Job, list []decision, d decision) (s subjectNow, err error) {
	switch d.Kind {
	case kindAcceptance, kindApproval:
		return f.workSubject(j, list, d)
	case kindStuck:
		return f.stuckSubject(j, d)
	}
	var body []byte
	path, gate, dir := d.Path, "", text(j.Factory, "feature_dir")
	switch d.Kind {
	case kindSpec:
		path, gate = dir+"/spec.md", "spec"
	case kindPlan:
		path, gate = dir+"/plan.md", "plan"
	}
	if path != d.Path && d.Status != statusRecorded {
		return s, errSubjectGone
	}
	s.path = path
	if path != "" {
		r, _, err := f.location(j)
		if err != nil {
			return s, err
		}
		read, absent := r.read, r.absent
		if gate != "" && f.practiceSnapshot != nil {
			read, absent = f.practiceSnapshot.reader(r)
		}
		data, ok := read(path)
		if !ok || !utf8.Valid(data) {
			return s, errSubjectGone
		}
		body = data
		if gate == "" {
			s.inputs = []boundInput{input("file", path, data)}
		} else {
			mockups, err := mockupFiles(j.Factory)
			if err != nil {
				return s, errAttachment
			}
			documents := map[string][]byte{path: data}
			// The person approves the task list with the Plan.
			if gate == "plan" {
				name := dir + "/tasks.md"
				tasks, ok := read(name)
				if ok && utf8.Valid(tasks) {
					documents[name] = tasks
					header := "\n\n----- tasks.md -----\n"
					body = append(append(append([]byte(nil), data...), header...), tasks...)
					s.bound = append(append(append([]byte(nil), data...), header...), normalizeTasks(tasks)...)
				} else if !absent(name) {
					return s, errSubjectGone
				}
			}
			if s.files, err = manifest(read, documents, mockups[gate]); err != nil {
				return s, err
			}
			s.inputs = []boundInput{input(gate, path, data)}
			if tasks := documents[dir+"/tasks.md"]; tasks != nil {
				s.inputs = append(s.inputs, input(roleTasks, dir+"/tasks.md", tasks))
			}
			for _, a := range s.files {
				role := "image"
				if slices.Contains(mockups[gate], a.Path) {
					role = "mockup"
				}
				s.inputs = append(s.inputs, boundInput{ID: a.ID, Role: role, Name: a.Path, SHA256: a.SHA256})
			}
			// Requested mockups must be recorded before the last gate that
			// precedes the build.
			if gate == "plan" && string(j.Factory["mockups"]) == "true" && len(s.files) == 0 && len(mockups["spec"]) == 0 {
				return s, fmt.Errorf("%w: mockups were requested but none is recorded", errAttachment)
			}
		}
	}
	if d.Prompt != "" {
		body = append([]byte(d.Prompt+"\n"), body...)
		if s.bound != nil {
			s.bound = append([]byte(d.Prompt+"\n"), s.bound...)
		}
	}
	if d.Kind == kindPlan && specRequired(j) {
		if spec, err := f.confirmed(j, list, kindSpec); err == nil {
			now, err := f.current(j, list, spec)
			if err != nil {
				return s, err
			}
			s.inputs = mergeInputs(s.inputs, now.inputs)
		}
	}
	s.source = body
	if s.bound != nil {
		s.revision = contract.Digest(s.bound)
	} else {
		s.revision = contract.Digest(body)
	}
	return s, nil
}

// workSubject is the subject of an approval or acceptance: the reviewed work,
// its verification evidence and, for approval, the confirmed Spec and Plan.
func (f *factoryRun) workSubject(j state.Job, list []decision, d decision) (s subjectNow, err error) {
	var b strings.Builder
	reviewed := text(j.Factory, "reviewedSha")
	revision := reviewed
	s.revision = reviewed
	if d.Kind == kindAcceptance {
		revision = j.Attributes[attrDoneRevision]
		fmt.Fprintf(&b, "Accept job %s\nCompleted at: %s\nReviewed: %s\n", j.ID, revision, reviewed)
		s.revision = execution.WorkDigest(j)
	} else {
		round, lenses, verdicts := reviews(j.Factory)
		fmt.Fprintf(&b, "Approve job %s\nReviewed: %s\nRound: %s\nVerdicts:\n", j.ID, reviewed, round)
		for _, lens := range lenses {
			fmt.Fprintf(&b, "- %s: %s\n", lens, verdicts[lens])
		}
		b.WriteString("Review reports:\n")
		n, _ := strconv.Atoi(round)
		for _, lens := range lenses {
			name := fmt.Sprintf("factory/jobs/%s/round-%d/review-%s.md", j.ID, n, lens)
			data, ok := readArtifact(f.repo.Main, name)
			if !ok {
				return s, fmt.Errorf("%w: %s", errAttachment, name)
			}
			in := input("review", name, data)
			in.JobFolder = true
			s.inputs = append(s.inputs, in)
			fmt.Fprintf(&b, "- %s %s %s\n", lens, name, in.SHA256)
		}
		for _, gate := range []struct{ name, kind string }{{"Spec", kindSpec}, {"Plan", kindPlan}} {
			value := "not required"
			if gate.kind != kindSpec || specRequired(j) {
				confirmed, err := f.confirmed(j, list, gate.kind)
				switch {
				case err == nil:
					value = confirmed.ContentDigest
					now, err := f.current(j, list, confirmed)
					if err != nil {
						return s, err
					}
					s.inputs = mergeInputs(s.inputs, now.inputs)
				case errors.Is(err, errNotConfirmed) || changed(err):
					value = "not confirmed"
				default:
					return s, err
				}
			}
			fmt.Fprintf(&b, "%s: %s\n", gate.name, value)
		}
		b.WriteString(f.effectSettings())
		if d.BaseSHA != "" {
			fmt.Fprintf(&b, "Base commit: %s\n", d.BaseSHA)
		}
	}
	b.WriteString("Evidence:\n")
	// Results of the commit decided on; earlier records are history.
	r, gone, err := f.location(j)
	if err != nil {
		return s, err
	}
	if !gone && !evidenceIntact(r.read, revision, j) {
		// The inputs still name the files, so the view can say which.
		err = errSubjectGone
	}
	for _, e := range currentEvidence(j.Evidence, revision) {
		fmt.Fprintf(&b, "- %s %s %s\n", e.Kind, e.Ref, e.Digest)
		if contract.ValidRepoPath(e.Ref) && e.Digest != "" {
			s.inputs = mergeInputs(s.inputs, []boundInput{{ID: attachmentID(e.Ref), Role: "evidence", Name: e.Ref, SHA256: e.Digest}})
		}
	}
	if err != nil {
		return s, err
	}
	if d.Prompt != "" {
		fmt.Fprintf(&b, "Changes:\n%s\n", d.Prompt)
	}
	s.source = []byte(b.String())
	return s, nil
}

// stuckSubject is why a job stopped, from the record. Any later move changes
// it, so an answer to an earlier stop is superseded.
func (f *factoryRun) stuckSubject(j state.Job, d decision) (s subjectNow, err error) {
	if j.State != "needs-human" || text(j.Factory, "substate") == "preview" {
		return s, errSubjectGone
	}
	round, lenses, verdicts := reviews(j.Factory)
	failed := text(j.Factory, "failed_stage")
	if failed == "" {
		failed = "build"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Job %s is stopped\nFailed stage: %s\n", j.ID, failed)
	// A line with nothing to say is left out.
	if round != "" && round != "null" {
		fmt.Fprintf(&b, "Round: %s\n", round)
	}
	if reviewed := text(j.Factory, "reviewedSha"); reviewed != "" {
		fmt.Fprintf(&b, "Reviewed: %s\n", reviewed)
	}
	for _, lens := range lenses {
		fmt.Fprintf(&b, "- %s: %s\n", lens, verdicts[lens])
	}
	fmt.Fprintf(&b, "Reason:\n%s\n", d.Prompt)
	s.source = []byte(b.String())
	s.revision = contract.Digest(s.source)
	return s, nil
}

const reviewRounds = 3

var cycleStart = regexp.MustCompile(`Starts at round\W*(\d+)`)

// roundLimit reports a job stopped because its review rounds ran out: the
// current rework cycle used them all and a lens still asks for changes.
func (f *factoryRun) roundLimit(j state.Job) bool {
	round, lenses, verdicts := reviews(j.Factory)
	n, _ := strconv.Atoi(round)
	return n-f.cycleStart(j.ID)+1 >= reviewRounds && slices.ContainsFunc(lenses, func(l string) bool { return verdicts[l] == "CHANGES" })
}

// cycleStart is the first round of the current rework cycle.
func (f *factoryRun) cycleStart(job string) int {
	start := 1
	notes, _ := filepath.Glob(filepath.Join(f.repo.Main, "factory", "jobs", job, "rework-*.md"))
	for _, p := range notes {
		if rel, err := filepath.Rel(f.repo.Main, p); err == nil {
			if data, ok := readArtifact(f.repo.Main, filepath.ToSlash(rel)); ok {
				if m := cycleStart.FindSubmatch(data); m != nil {
					if v, err := strconv.Atoi(string(m[1])); err == nil {
						start = max(start, v)
					}
				}
			}
		}
	}
	return start
}

// reviews reads the round and each lens's verdict from the record.
func reviews(doc map[string]json.RawMessage) (round string, lenses []string, verdicts map[string]string) {
	_ = json.Unmarshal(doc["lenses"], &lenses)
	_ = json.Unmarshal(doc["reviews"], &verdicts)
	return string(doc["round"]), lenses, verdicts
}

// unmet names what the workflow still needs before d can be decided, or "".
func (f *factoryRun) unmet(j state.Job, list []decision, d decision) string {
	switch d.Kind {
	case kindSpec:
		if j.State != "awaiting-spec" {
			return "The job must be at stage awaiting-spec."
		}
		if need := f.prdUnconfirmed(j, list); need != "" {
			return need
		}
	case kindPlan:
		if j.State != "awaiting-plan" {
			return "The job must be at stage awaiting-plan."
		}
		if specRequired(j) {
			if _, err := f.confirmed(j, list, kindSpec); err != nil {
				return f.confirmFirst(j, nextSpec, "spec.md")
			}
		}
	case kindApproval:
		preview := j.State == "needs-human" && text(j.Factory, "substate") == "preview"
		if j.State != "awaiting-human" && !preview {
			return "The job must be at stage awaiting-human, or in preview."
		}
		return f.eligible(j, list)
	case kindAcceptance:
		if j.Completion != contract.CompletionComplete || j.State == "abandoned" {
			return nextComplete
		}
		moved := f.movedOn(j)
		if err := f.repo.gitFailure(); err != nil {
			return err.Error()
		}
		if moved {
			return "The job's commit moved since completion."
		}
		// Without its worktree, the reviewed commit holds the job's QA result.
		if r, gone, err := f.location(j); err == nil {
			if gone {
				r.At = text(j.Factory, "reviewedSha")
			}
			if m := r.qaProblem(text(j.Factory, "feature_dir")); m != "" {
				return m
			}
		}
		if err := f.repo.gitFailure(); err != nil {
			return err.Error()
		}
		if m := f.reviewMismatch(j); m != "" {
			return m
		}
		// Where only the approver approved, its report still has to say so.
		var a approverRecord
		if _, ok := newest(list, func(d decision) bool {
			return d.Kind == kindApproval && d.SubjectRevision == text(j.Factory, "reviewedSha") && d.selected(effectApprove)
		}); !ok && f.auto(j) && json.Unmarshal(j.Factory[autoApprovalKey], &a) == nil && a.Verdict == "APPROVE" {
			return f.approverMismatch(j, "APPROVE")
		}
	case kindStuck:
		if j.State != "needs-human" || text(j.Factory, "substate") == "preview" {
			return "The job is not stopped."
		}
	default:
		if j.State == "abandoned" {
			return "The job is abandoned."
		}
	}
	return ""
}

// movedOn reports a job whose work left the completed commit.
func (f *factoryRun) movedOn(j state.Job) bool {
	done := j.Attributes[attrDoneRevision]
	if done == "" {
		return false
	}
	if _, _, err := f.location(j); err != nil {
		return false // removed without a merge record: nothing to compare
	}
	return !f.atCommit(j, done)
}

// settle derives the engine fields, then invalidates only what changed:
// decisions that no longer cover their subject, and acceptance of other work.
func (f *factoryRun) settle(j *state.Job) {
	f.derive(j)
	list := readDecisions(*j)
	for n := range list {
		d := &list[n]
		if d.Kind == kindRepair {
			continue
		}
		// A stuck answer is history once given: the job moving on is the point.
		if d.Status == statusSuperseded || (d.Status == statusRecorded && (d.Kind == kindStuck || (d.Kind == kindAcceptance && d.Stale))) {
			continue
		}
		_, err := f.current(*j, list, *d)
		switch {
		case d.Status == statusPending:
			if retire(*j, *d, changed(err)) {
				d.Status = statusSuperseded
			}
		case d.Status == statusRecorded && (err == nil || changed(err) || errors.Is(err, errCommitMoved) || errors.Is(err, errNotConfirmed)):
			d.Stale = err != nil
		}
	}
	if j.Acceptance == contract.AcceptanceAccepted && (!execution.AcceptanceCurrent(*j) || f.movedOn(*j)) {
		j.Acceptance = contract.AcceptanceUnaccepted
		delete(j.Factory, "acceptance")
		for n := range list {
			if list[n].Kind == kindAcceptance && list[n].Status == statusRecorded {
				list[n].Stale = true
			}
		}
	}
	owed := settleRepairs(list)
	writeDecisions(j, list)
	// Feedback on a gate leaves the job owing a response and a new decision.
	d, ok := newest(list, func(d decision) bool { return d.Kind != kindQuestion && d.Kind != kindRepair })
	// A newer decision waiting for an answer is what comes next.
	waiting := slices.ContainsFunc(list, func(p decision) bool { return p.Kind != kindQuestion && p.Status == statusPending && !p.RetryOnly })
	switch {
	case owed:
		j.NextAction = &contract.NextAction{Name: "respond_to_feedback",
			Instruction: "the user cannot answer the published decision: do what the repair in userInput says, then publish that decision again; nothing was approved"}
	case !ok || waiting:
	case d.Kind == kindStuck && d.selected(effectRetry):
		if _, err := f.current(*j, list, d); err == nil {
			instruction := "resume at the failed stage under the resume rules; keep every gate and review result"
			if slices.Contains(d.Answer.Selected, answerOneMore) {
				instruction += "; the answer allows exactly one more review round"
			}
			j.NextAction = &contract.NextAction{Name: "retry_failed_stage", Instruction: instruction}
		}
	case d.isRequest():
		instruction := "read userInput, respond or revise, record the response, then publish a new decision"
		if merged(*j) {
			instruction = "the change is merged: record a response only; do not reopen, undo or start a job"
		}
		j.NextAction = &contract.NextAction{Name: "respond_to_feedback", Instruction: instruction}
	}
}

func merged(j state.Job) bool {
	for _, key := range []string{"merge", "mergeSha"} {
		if v := string(j.Factory[key]); v != "" && v != "null" {
			return true
		}
	}
	return j.State == "merged"
}

func newID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

const retries = 100

// publish records a pending decision, or returns the identical one already
// pending. A newer one for the same subject supersedes the older.
func (f *factoryRun) publish(j state.Job) (state.Job, error) {
	in := f.req.Decision
	if in == nil {
		return j, invalid("invalid_request", "decision is required")
	}
	d := decision{Kind: in.Kind, JobID: j.ID, Status: statusPending}
	switch in.Kind {
	case kindSpec, kindPlan, kindApproval, kindAcceptance:
		if in.Kind == kindApproval {
			// The agent's summary of the change; checked once the job is ready.
			d.Prompt, in = in.Prompt, &decisionRequest{Kind: in.Kind, SubjectID: in.SubjectID, Path: in.Path, Choices: in.Choices, Selection: in.Selection}
		}
		if in.SubjectID != "" || in.Prompt != "" || in.Path != "" || in.Choices != nil || in.Selection != "" {
			return j, invalid("invalid_request", "this kind takes only kind")
		}
		d.Choices, d.Selection = gateChoices, "one"
	case kindQuestion:
		if !replyIDPattern.MatchString(in.SubjectID) || strings.TrimSpace(in.Prompt) == "" || len(in.Prompt) > 4096 ||
			len(in.Choices) > 16 || (in.Path != "" && !contract.ValidRepoPath(in.Path)) {
			return j, invalid("invalid_request", "a question needs subjectID, prompt, at most 16 choices and a repository path")
		}
		if in.Selection != "one" && in.Selection != "many" {
			return j, invalid("invalid_request", "selection must be one or many")
		}
		seen := map[string]bool{}
		for _, c := range in.Choices {
			if c.Effect == "" {
				c.Effect = effectAnswer
			}
			if !replyIDPattern.MatchString(c.ID) || seen[c.ID] || strings.TrimSpace(c.Label) == "" || len(c.Label) > 200 ||
				strings.ContainsAny(c.Label, "\r\n") || (c.Effect != effectAnswer && c.Effect != effectChanges) {
				return j, invalid("invalid_request", "a choice needs a unique id, a one-line label and effect answer or request_changes")
			}
			seen[c.ID] = true
			c.FeedbackRequired = c.FeedbackRequired || c.Effect == effectChanges
			d.Choices = append(d.Choices, c)
		}
		d.SubjectID, d.Prompt, d.Path, d.Selection = in.SubjectID, in.Prompt, in.Path, in.Selection
	case kindStuck:
		if strings.TrimSpace(in.Prompt) == "" || len(in.Prompt) > 4096 || in.SubjectID != "" || in.Path != "" || in.Choices != nil || in.Selection != "" {
			return j, invalid("invalid_request", "a stuck decision takes only kind and prompt, the recorded reason")
		}
		d.Prompt, d.Selection = in.Prompt, "one"
	default:
		return j, invalid("invalid_request", "kind must be spec_confirmation, plan_confirmation, approval, acceptance, question or stuck")
	}
	id, err := newID()
	if err != nil {
		return j, err
	}
	for n := 0; n < retries; n++ {
		if f.req.Incarnation != j.Incarnation {
			return j, refuse("stale_incarnation", "the job id now names another job")
		}
		next := d
		feature := text(j.Factory, "feature_dir")
		switch next.Kind {
		case kindSpec:
			next.Path, next.SubjectID = feature+"/spec.md", feature+"/spec.md"
		case kindPlan:
			if err := requireEstimate(j); err != nil {
				return j, err
			}
			next.Path, next.SubjectID = feature+"/plan.md", feature+"/plan.md"
		case kindApproval:
			next.SubjectID = "job:" + j.ID + ":approval"
			next.BaseSHA = f.approvedBase(text(j.Factory, "reviewedSha"))
		case kindAcceptance:
			next.SubjectID = contract.AcceptanceSubject(j.ID)
			next.Choices = acceptChoices
		case kindStuck:
			next.SubjectID = "job:" + j.ID + ":stuck"
			again := choice{ID: answerRetry, Label: "Try again", Effect: effectRetry}
			if f.roundLimit(j) {
				again = choice{ID: answerOneMore, Label: "Try again (allows one more review round)", Effect: effectRetry}
			}
			next.Choices = []choice{again, {ID: answerLeave, Label: "Leave it stopped", Effect: effectLeave}}
		}
		list := readDecisions(j)
		if need := f.unmet(j, list, next); need != "" {
			return j, refuse("unmet_prerequisite", "the job is not ready for this decision: "+need)
		}
		if next.Kind == kindApproval && !validSummary(next.Prompt) {
			return j, invalid("invalid_request", "approval needs decision.prompt, your summary of the reviewed change (1 to 4096 bytes)")
		}
		if next.Kind == kindPlan && specRequired(j) {
			spec, _ := latest(list, kindSpec)
			next.SpecDigest = spec.ContentDigest
		}
		s, err := f.subject(j, list, next)
		if errors.Is(err, errAttachment) {
			return j, refuse("missing_attachment", err.Error())
		}
		if err != nil || len(s.source) > maxArtifactBytes {
			return j, invalid("subject_unreadable", "the subject is missing or unreadable")
		}
		now := time.Now().UTC()
		next.DecisionID, next.Repository, next.Incarnation = id, contract.Digest([]byte(f.repo.Common)), j.Incarnation
		next.SubjectRevision, next.ContentDigest, next.Attachments, next.Inputs = s.revision, s.digest(next), s.files, s.inputs
		switch next.Kind {
		case kindAcceptance:
			next.WorkDigest = s.revision
		case kindApproval:
			next.Base, next.MergeMode = f.setting("DEFAULT_BRANCH"), f.setting("MERGE_MODE")
		case kindStuck:
			next.Stop = stopCount(j.Factory)
		}
		next.PublishedAt = now.Format(time.RFC3339)

		// A stale deploy question can be reissued once its consent link expires.
		expiredDeploy := map[string]bool{}
		for _, p := range list {
			at, _ := time.Parse(time.RFC3339, p.PublishedAt)
			if p.Kind == kindQuestion && p.Status == statusPending && p.SubjectID == next.SubjectID &&
				strings.HasPrefix(p.SubjectID, "deploy:sha256:") && !at.IsZero() && now.Sub(at) > deployQuestionLifetime {
				expiredDeploy[p.DecisionID] = true
			}
		}
		if len(expiredDeploy) != 0 && !isPractice(f.repo) {
			c, err := f.readConsent()
			if err != nil {
				return j, err
			}
			for _, a := range c.Answers {
				if a.Job == j.ID {
					delete(expiredDeploy, a.Decision)
				}
			}
		}
		var shown decision
		out, err := f.commit(j, func(m *state.Job) error {
			list := readDecisions(*m)
			for i := range list {
				p := &list[i]
				if p.Status != statusPending || p.Kind != next.Kind || p.SubjectID != next.SubjectID {
					continue
				}
				if expiredDeploy[p.DecisionID] {
					p.Status = statusSuperseded
					continue
				}
				// One per stop: the retry left open is the decision for it.
				if p.RetryOnly {
					if now, err := f.current(*m, list, *p); err == nil {
						shown, s = *p, now
						return nil
					}
				}
				if p.ContentDigest == next.ContentDigest && p.SubjectRevision == next.SubjectRevision && p.SpecDigest == next.SpecDigest {
					shown = *p
					// Published again as it was: what a notice asked for is done.
					for n := noticeOf(list, p.DecisionID, always); n >= 0; n = noticeOf(list, p.DecisionID, always) {
						list[n].Status = statusSuperseded
					}
					writeDecisions(m, list)
					return nil
				}
				p.Status = statusSuperseded
			}
			shown = next
			writeDecisions(m, append(list, next))
			return nil
		})
		if errors.Is(err, state.ErrConflict) {
			if j, err = f.store.GetJob(j.ID); err != nil {
				return j, err
			}
			continue
		}
		if err != nil {
			return j, err
		}
		f.out.Decision, f.out.ChoiceBlock = &shown, choiceBlock(shown.Selection, shown.Choices)
		// Measured as encoded: escaping can grow text several times.
		display := s.display(shown)
		if raw, _ := json.Marshal(display); len(raw) <= maxDisplayBytes {
			f.out.Display = display
		}
		list = readDecisions(out)
		if i := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == shown.DecisionID }); i >= 0 {
			var visible []decision
			session := runSessionID()
			if shown.Advice != "" {
				route, err := f.answerForChat(out, list, i)
				if err != nil || !route.permits(session) {
					shown.Advice = ""
				}
			}
			for n, d := range list[:i] {
				if !d.isRequest() || d.thread() != shown.thread() {
					continue
				}
				route, err := f.answerForChat(out, list, n)
				if err == nil && route.permits(session) {
					visible = append(visible, d)
				} else if d.PickedUpAt == "" {
					f.out.AnswersWaiting = append(f.out.AnswersWaiting, route.notice(d.DecisionID))
				}
			}
			f.out.PriorRequests = boundRequests(priorRequests(visible, shown))
		}
		return out, nil
	}
	return j, waiting("revision_conflict", "the record kept changing; retry")
}

// judge decides a new reply against the current record, without changing it.
func (f *factoryRun) judge(j state.Job, list []decision, d *decision) (outcome, reason string) {
	if outcome, reason = f.addressed(j, d); outcome != "" {
		return outcome, reason
	}
	switch {
	case f.req.ViewedDigest != d.ContentDigest:
		return replySuperseded, reasonChanged
	case !validAnswer(*d, *f.req.Answer):
		return replyRejected, reasonInvalid
	case f.source == oracleSource && (strings.TrimSpace(f.req.Answer.Feedback) == "" || d.Kind == kindAcceptance ||
		(d.Kind == kindApproval && j.State == "needs-human" && text(j.Factory, "substate") == "preview") ||
		(d.Kind == kindApproval && len(f.req.Answer.Selected) > 0 && !f.pushMode() && len(f.humanQARows(j)) > 0) ||
		(d.Kind == kindQuestion && (strings.HasPrefix(d.SubjectID, "deploy:") || strings.HasPrefix(d.SubjectID, "merge:")))):
		return replyRejected, reasonInvalid
	}
	_, err := f.current(j, list, *d)
	switch {
	case changed(err):
		return replySuperseded, reasonChanged
	case err != nil || (d.Status == statusPending && f.unmet(j, list, *d) != ""):
		return replyRejected, reasonUnmet
	}
	if f.source == oracleSource && len(f.req.Answer.Selected) == 0 {
		if d.Advice != "" {
			return replySuperseded, reasonDecided
		}
		return replyAdvice, ""
	}
	if f.source == oracleSource && d.Kind == kindStuck &&
		slices.ContainsFunc(d.Choices, func(c choice) bool {
			return c.Effect == effectRetry && slices.Contains(f.req.Answer.Selected, c.ID)
		}) {
		saved, err := f.readConsent()
		if err != nil || !saved.Run.active(f.runStore()) {
			return replyRejected, "no_autonomous_run"
		}
		f.oracleRetryRun = saved.Run.StartedAt.Format(time.RFC3339Nano)
		if text(j.Factory, oracleRetryKey) == f.oracleRetryRun {
			return replyRejected, "oracle_retry_used"
		}
	}
	// Text alone answers a question; it satisfies no gate.
	if len(f.req.Answer.Selected) == 0 && d.Kind != kindQuestion {
		return replyFeedback, ""
	}
	return replyRecorded, ""
}

// addressed refuses a reply that does not name an open decision of this job.
func (f *factoryRun) addressed(j state.Job, d *decision) (outcome, reason string) {
	switch {
	case f.req.Incarnation != j.Incarnation:
		return replySuperseded, reasonChanged
	case d == nil:
		return replyRejected, reasonInvalid
	case d.JobID != j.ID || d.Incarnation != j.Incarnation || d.Repository != contract.Digest([]byte(f.repo.Common)):
		return replySuperseded, reasonChanged
	case d.Status == statusRecorded && (f.req.Repair || f.source == oracleSource || d.input().Source != oracleSource.Actor):
		return replySuperseded, reasonDecided
	case d.Status != statusPending && d.Status != statusRecorded:
		return replySuperseded, reasonChanged
	// Whatever the channel, an answer names what was shown.
	case f.req.ViewedDigest == "":
		return replyRejected, reasonInvalid
	}
	return "", ""
}

// validAnswer checks the answer against the declared choices. Only selected
// IDs can ever satisfy a gate; feedback text is never interpreted.
func validAnswer(d decision, a answerBody) bool {
	blank := strings.TrimSpace(a.Feedback) == ""
	if (len(a.Selected) == 0 && blank) || len(a.Feedback) > maxFeedbackBytes || !utf8.ValidString(a.Feedback) ||
		(d.Selection == "one" && len(a.Selected) > 1) {
		return false
	}
	seen := map[string]bool{}
	for _, id := range a.Selected {
		n := slices.IndexFunc(d.Choices, func(c choice) bool { return c.ID == id })
		if n < 0 || seen[id] || (d.Choices[n].FeedbackRequired && blank) {
			return false
		}
		seen[id] = true
	}
	return true
}

// apply consumes d and performs its transition. Only a selected choice moves
// the job; an approval records the bound content and grants nothing else.
func (f *factoryRun) apply(j *state.Job, d *decision, entry auditEntry, now time.Time) error {
	approved := d.Status == statusRecorded && d.selected(effectApprove)
	d.Status, d.Answer, d.Receipt, d.Advice = statusRecorded, f.req.Answer, entry.result(), ""
	d.HasFeedback = strings.TrimSpace(d.Answer.Feedback) != ""
	if f.oracleRetryRun != "" && d.Kind == kindStuck && d.selected(effectRetry) {
		j.Factory[oracleRetryKey] = quoted(f.oracleRetryRun)
	}
	switch {
	case d.Kind == kindSpec && !approved && d.selected(effectApprove):
		j.Factory["stage"] = quoted("plan")
	case d.Kind == kindSpec && d.selected(effectChanges):
		j.Factory["stage"] = quoted("spec")
	case d.Kind == kindPlan && !approved && d.selected(effectApprove):
		j.Factory["stage"] = quoted("build")
	case d.Kind == kindPlan && d.selected(effectChanges):
		j.Factory["stage"] = quoted("plan")
	case d.Kind == kindAcceptance && d.selected(effectAccept):
		return execution.RecordAcceptance(j, entry.Actor, now)
	case d.Kind == kindAcceptance && d.selected(effectChanges):
		// Completed work is not reopened here; it only stops being accepted.
		j.Acceptance = contract.AcceptanceUnaccepted
		delete(j.Factory, "acceptance")
	case d.Kind == kindStuck && slices.Contains(d.Answer.Selected, answerOneMore):
		// One answer, one round: the one after the stop it was shown.
		round, _, _ := reviews(j.Factory)
		n, _ := strconv.Atoi(round)
		j.Factory[roundGrantKey] = json.RawMessage(strconv.Itoa(n + 1))
	}
	return nil
}

// keepRetry replaces a stop the user left alone with a decision that offers
// only Try again, so retrying later needs no second publication.
func (f *factoryRun) keepRetry(j state.Job, list []decision, d *decision, now time.Time) ([]decision, error) {
	next := decision{Kind: kindStuck, Repository: d.Repository, JobID: d.JobID, Incarnation: d.Incarnation,
		SubjectID: d.SubjectID, Prompt: d.Prompt, Selection: d.Selection, Status: statusPending,
		PublishedAt: now.Format(time.RFC3339), RetryOnly: true, Stop: d.Stop}
	for _, c := range d.Choices {
		if c.Effect == effectRetry {
			next.Choices = append(next.Choices, c)
		}
	}
	s, err := f.subject(j, list, next)
	if err != nil {
		return list, err
	}
	if next.DecisionID, err = newID(); err != nil {
		return list, err
	}
	next.SubjectRevision, next.ContentDigest = s.revision, s.digest(next)
	d.SuccessorID = next.DecisionID // before append can move d
	return append(list, next), nil
}

// answer consumes one reply. Every new reply, accepted or not, is audited and
// terminal; a replayed one returns the original result without effects.
func (f *factoryRun) answer(j state.Job) (state.Job, error) {
	if !replyIDPattern.MatchString(f.req.ReplyID) || !replyIDPattern.MatchString(f.req.DecisionID) ||
		f.req.Incarnation == "" || (f.req.Answer == nil) != f.req.Repair || (f.req.Repair && f.source != browserSource) {
		return j, invalid("invalid_request", "answer needs incarnation, replyID, decisionID and answer")
	}
	// Selections are a set; feedback is compared byte for byte.
	var body answerBody
	if f.req.Answer != nil {
		body = *f.req.Answer
	}
	selected := slices.Clone(body.Selected)
	slices.Sort(selected)
	fields := []any{f.req.Incarnation, f.req.DecisionID, selected, body.Feedback, f.source.Channel, f.req.ViewedDigest}
	if f.req.Repair {
		fields = append(fields, kindRepair)
	}
	payload, _ := json.Marshal(fields)
	digest := contract.Digest(payload)
	for n := 0; n < retries; n++ {
		var result *reply
		replayed := false
		for _, raw := range j.Audit {
			var a auditEntry
			if json.Unmarshal(raw, &a) == nil && a.ReplyID == f.req.ReplyID {
				if a.Payload == digest {
					result, replayed = a.result(), true
				} else {
					result = &reply{ReplyID: f.req.ReplyID, DecisionID: f.req.DecisionID, Outcome: replyRejected, Reason: reasonInvalid}
				}
				break
			}
		}
		if replayed {
			f.out.Reply = result
			if consumed(result.Outcome) {
				f.out.UserInput, _, f.out.AnswersWaiting = f.answerHistory(j, readDecisions(j), result.DecisionID)
			}
			return j, nil
		}
		now := time.Now().UTC()
		out, err := f.commit(j, func(m *state.Job) error {
			list := readDecisions(*m)
			var d *decision
			for i := range list {
				if list[i].DecisionID == f.req.DecisionID {
					d = &list[i]
				}
			}
			entry := auditEntry{ReplyID: f.req.ReplyID, DecisionID: f.req.DecisionID, Payload: digest,
				Actor: f.source.Actor, Channel: f.source.Channel, At: now.Format(time.RFC3339Nano)}
			if d != nil {
				entry.Kind, entry.SubjectID, entry.SubjectRevision = d.Kind, d.SubjectID, d.SubjectRevision
			}
			if result != nil { // the reply id was used with another payload
				entry.Outcome, entry.Reason = result.Outcome, result.Reason
			} else if f.req.Repair {
				var err error
				if list, err = f.notify(*m, list, d, &entry, now); err != nil {
					return err
				}
			} else {
				entry.Outcome, entry.Reason = f.judge(*m, list, d)
			}
			f.out.Reply = entry.result()
			if f.req.Repair && !consumed(entry.Outcome) {
				return errNotSent
			}
			if f.req.Repair {
				writeDecisions(m, list)
			} else if entry.Outcome == replyAdvice {
				d.Advice = body.Feedback
				writeDecisions(m, list)
			} else if consumed(entry.Outcome) {
				if err := f.apply(m, d, entry, now); err != nil {
					return err
				}
				if f.exercise != nil {
					d.PracticeProof = f.exercise.prove(*d)
				}
				// An agent holds its own reply, but not a browser override.
				if f.source == browserSource {
					d.PickedUpAt = ""
				} else {
					d.PickedUpAt = now.Format(time.RFC3339)
				}
				if d.Kind == kindStuck && d.selected(effectLeave) {
					var err error
					if list, err = f.keepRetry(*m, list, d, now); err != nil {
						return err
					}
				}
				writeDecisions(m, list)
			}
			appendAudit(m, entry)
			return nil
		})
		if errors.Is(err, state.ErrConflict) {
			f.out.Reply = nil
			if j, err = f.store.GetJob(j.ID); err != nil {
				return j, err
			}
			continue
		}
		if errors.Is(err, errNotSent) {
			return j, nil
		}
		if err != nil {
			f.out.Reply = nil
			return j, err
		}
		if consumed(f.out.Reply.Outcome) {
			f.out.UserInput, _, f.out.AnswersWaiting = f.answerHistory(out, readDecisions(out), f.req.DecisionID)
		}
		return out, nil
	}
	return j, waiting("revision_conflict", "the record kept changing; retry")
}

// validSummary is a change summary a person can read.
func validSummary(s string) bool {
	return strings.TrimSpace(s) != "" && len(s) <= maxFeedbackBytes && utf8.ValidString(s)
}

// respond records the agent's response to one change request.
func (f *factoryRun) respond(j state.Job) (state.Job, error) {
	if f.req.Incarnation != j.Incarnation {
		return j, refuse("stale_incarnation", "the job id now names another job")
	}
	response := f.req.Response
	if strings.TrimSpace(response) == "" || len(response) > maxFeedbackBytes {
		return j, invalid("invalid_request", "response must be 1 to 4096 bytes of text")
	}
	for n := 0; n < retries; n++ {
		out, err := f.commit(j, func(m *state.Job) error {
			list := readDecisions(*m)
			i := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == f.req.DecisionID })
			if i < 0 || !list[i].isRequest() {
				return refuse("not_a_change_request", "decisionID does not name a change request or feedback")
			}
			route, err := f.answerForChat(*m, list, i)
			if err != nil {
				return waiting("receiver_unavailable", "the answer's receiver could not be checked; try again")
			}
			if !route.permits(runSessionID()) {
				f.out.AnswersWaiting = []answerNotice{route.notice(list[i].DecisionID)}
				return refuse("delivered_elsewhere", "the answer is waiting for another chat")
			}
			list[i].Response, list[i].HasResponse = response, true
			pickUp(list, i, time.Now())
			writeDecisions(m, list)
			responded(m, list, f.req.DecisionID)
			return nil
		})
		if !errors.Is(err, state.ErrConflict) {
			return out, err
		}
		if j, err = f.store.GetJob(j.ID); err != nil {
			return j, err
		}
	}
	return j, waiting("revision_conflict", "the record kept changing; retry")
}

// pickUp marks the first time the agent received an answer. Doing it again
// changes nothing.
func pickUp(list []decision, i int, now time.Time) {
	if list[i].Status == statusRecorded && list[i].PickedUpAt == "" {
		list[i].PickedUpAt = now.UTC().Format(time.RFC3339)
	}
}

// appendAudit keeps every reply's identity and outcome, so a replay is always
// recognised, and the detail of every recorded and the newest refused ones.
func appendAudit(j *state.Job, entry auditEntry) {
	raw, _ := json.Marshal(entry)
	j.Audit = append(j.Audit, raw)
	detailed := func(raw json.RawMessage) (auditEntry, bool) {
		var a auditEntry
		ok := json.Unmarshal(raw, &a) == nil && !consumed(a.Outcome) && a.At != ""
		return a, ok
	}
	count := 0
	for _, r := range j.Audit {
		if _, ok := detailed(r); ok {
			count++
		}
	}
	for n := 0; count > maxFailedReplies && n < len(j.Audit); n++ {
		if a, ok := detailed(j.Audit[n]); ok {
			j.Audit[n], _ = json.Marshal(replyIdentity{a.ReplyID, a.DecisionID, a.Payload, a.Outcome, a.Reason})
			count--
		}
	}
}

// replyIdentity is what is left of an old refused reply.
type replyIdentity struct {
	ReplyID    string `json:"replyID"`
	DecisionID string `json:"decisionID"`
	Payload    string `json:"payload"`
	Outcome    string `json:"outcome"`
	Reason     string `json:"reason,omitempty"`
}
