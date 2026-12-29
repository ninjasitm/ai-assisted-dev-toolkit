package engine

// nitm factory transition is the only writer of Factory job records. The
// private state.Job is the record; factory/jobs/<id>/job.json in the main
// checkout is a generated mirror that nothing reads back, except the one
// explicit adoption of a record that has no private copy yet.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/filereplace"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	attrDocs          = "factory.documentation"
	attrDocsReason    = "factory.documentation_reason"
	attrDoneRevision  = execution.CompletionRevisionAttr
	maxArtifactBytes  = 4 << 20
	docsUpdated       = "updated"
	docsNotApplicable = "not_applicable"
)

// Stamped by the distribution build; an unstamped engine has no known version.
var toolkitVersion string

const (
	versionNumber     = `(0|[1-9][0-9]*)`
	versionPrerelease = `(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`
)

var exactToolkitVersion = regexp.MustCompile(`^` + versionNumber + `\.` + versionNumber + `\.` + versionNumber +
	`(-` + versionPrerelease + `(\.` + versionPrerelease + `)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$`)

type factoryRequest struct {
	SchemaVersion    int                        `json:"schemaVersion"`
	Op               string                     `json:"op"`
	Job              string                     `json:"job"`
	Incarnation      string                     `json:"incarnation,omitempty"`
	ExpectedRevision string                     `json:"expectedRevision,omitempty"`
	Record           map[string]json.RawMessage `json:"record,omitempty"`
	Set              map[string]json.RawMessage `json:"set,omitempty"`
	Unset            []string                   `json:"unset,omitempty"`
	Evidence         []contract.EvidenceRef     `json:"evidence,omitempty"`
	Documentation    *struct {
		Status string `json:"status"`
		Reason string `json:"reason,omitempty"`
	} `json:"documentation,omitempty"`
	Decision   *decisionRequest `json:"decision,omitempty"`
	ReplyID    string           `json:"replyID,omitempty"`
	DecisionID string           `json:"decisionID,omitempty"`
	Answer     *answerBody      `json:"answer,omitempty"`
	// ViewedDigest is the contentDigest of what the person was shown.
	ViewedDigest string `json:"viewedDigest,omitempty"`
	// Repair, instead of an answer, sends the agent the repair text of a
	// decision; ViewedDigest is then that text's.
	Repair   bool   `json:"repair,omitempty"`
	Response string `json:"response,omitempty"`
	// Verdict is the approver's APPROVE or ESCALATE.
	Verdict string `json:"verdict,omitempty"`
}

type factoryResult struct {
	SchemaVersion  int                      `json:"schemaVersion"`
	Outcome        contract.Outcome         `json:"outcome"`
	Code           string                   `json:"code,omitempty"`
	Error          string                   `json:"error,omitempty"`
	Job            *factoryRef              `json:"job,omitempty"`
	Stage          string                   `json:"stage,omitempty"`
	Completion     contract.CompletionState `json:"completion,omitempty"`
	NextAction     *contract.NextAction     `json:"nextAction,omitempty"`
	Mirror         string                   `json:"mirror,omitempty"`
	Acceptance     contract.AcceptanceState `json:"acceptance,omitempty"`
	Decision       *decision                `json:"decision,omitempty"`
	Display        string                   `json:"display,omitempty"`
	ChoiceBlock    string                   `json:"choiceBlock,omitempty"`
	Reply          *reply                   `json:"reply,omitempty"`
	UserInput      []userInput              `json:"userInput,omitempty"`
	PriorRequests  []priorRequest           `json:"priorRequests,omitempty"`
	AnswersWaiting []answerNotice           `json:"answersWaiting,omitempty"`
	// DecisionID, Delivery and Channel answer `factory wait`.
	DecisionID string `json:"decisionID,omitempty"`
	Delivery   string `json:"delivery,omitempty"`
	Channel    string `json:"channel,omitempty"`
	// Uncommitted is set by a resume that found unsaved work.
	Uncommitted *uncommitted `json:"uncommitted,omitempty"`
	// UnreadRemaining counts saved answers a further resume returns.
	UnreadRemaining int `json:"unreadRemaining,omitempty"`
	// replied is called once this was written out; nil when nothing waits for that.
	replied func()
}

type factoryRef struct {
	ID          string `json:"id"`
	Incarnation string `json:"incarnation"`
	Revision    string `json:"revision"`
}

// factoryError is a stable, sanitized failure; it never echoes input.
type factoryError struct {
	exit       contract.ExitCode
	code, text string
}

func (e *factoryError) Error() string { return e.text }

func refuse(code, text string) error  { return &factoryError{contract.ExitRefused, code, text} }
func invalid(code, text string) error { return &factoryError{contract.ExitFailure, code, text} }
func waiting(code, text string) error { return &factoryError{contract.ExitWaiting, code, text} }

// Fields a request may set. toolkit, toolkitVersion, id, createdAt and updatedAt are
// engine-set, evidence has its own operation, and acceptance belongs to the
// decision operation; adoption preserves whatever the old record held.
var factoryFields = setOf("feature feature_dir route spec_route outcome size dueDate type priority parent followsUp abandonReason estimateMinutes branch worktree worktree_path " +
	"bootstrapDigest mockups retro learn issue_key issue_url tracking tracker_states tracker_errors stage failed_stage round " +
	"lenses reviews reviewedSha approvalMode substate stack previewCommit previewStep previewRound previewJobSha " +
	"previewBase previewFingerprint previewPriorRunning previewRunning previewStackName previewStackUrl " +
	"previewFailure previewRollback previewBatch previewHistory mergeParent mergeJobTip mergeSha pushedSha mr merge " +
	mockupFilesKey)

// engineKeys appear in the mirror only; adoption never imports them.
var engineKeys = []string{"incarnation", "revision", "hashes", "decisions", "nextAction"}

// Record fields only the engine writes.
const (
	autoApprovalKey = "autoApproval"
	approachKey     = "approachReview"
	roundGrantKey   = "roundGrant"
	stopCountKey    = "stopCount"
	oracleRetryKey  = "oracleRetryRun"
)

var factoryStages = map[string]contract.NextAction{
	"spec":           {Name: "write_spec"},
	"awaiting-spec":  {Name: "confirm_spec"},
	"plan":           {Name: "write_plan"},
	"awaiting-plan":  {Name: "confirm_plan"},
	"build":          {Name: "build"},
	"review":         {Name: "review"},
	"approve":        {Name: "approve"},
	"awaiting-human": {Name: "await_operator"},
	"needs-human":    {Name: "resolve_blocker"},
	"merged":         {Name: "none"},
	"abandoned":      {Name: "none"},
}

func setOf(words string) map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(words) {
		m[w] = true
	}
	return m
}

func text(doc map[string]json.RawMessage, key string) string {
	var s string
	_ = json.Unmarshal(doc[key], &s)
	return s
}

func quoted(s string) json.RawMessage {
	b, _ := json.Marshal(s)
	return b
}

// checkIssueURL checks a requested value. An adopted record keeps what it held;
// the view shows only what passes.
func checkIssueURL(value json.RawMessage) error {
	if value == nil || string(value) == "null" {
		return nil
	}
	var s string
	if json.Unmarshal(value, &s) != nil || webURL(s) == "" {
		return invalid("invalid_record", "issue_url must be an https address of at most 2048 bytes without credentials, or null")
	}
	return nil
}

// checkFields validates the values the engine itself relies on.
func checkFields(doc map[string]json.RawMessage) error {
	if _, ok := factoryStages[text(doc, "stage")]; !ok {
		return invalid("invalid_record", "stage is missing or unknown")
	}
	switch contract.Route(text(doc, "route")) {
	case contract.RoutePlanOnly, contract.RouteFullFeature, contract.RouteAdjustment, contract.RouteOther:
	default:
		return refuse("route_not_a_job", "route must be plan_only, full_feature, adjustment or other")
	}
	if !contract.ValidRepoPath(text(doc, "feature_dir")) {
		return invalid("invalid_record", "feature_dir must be a repository-relative path")
	}
	if raw, ok := doc["worktree_path"]; ok {
		var p *string
		if json.Unmarshal(raw, &p) != nil || (p != nil && !filepath.IsAbs(*p)) {
			return invalid("invalid_record", "worktree_path must be null or absolute")
		}
	}
	if raw, ok := doc["round"]; ok {
		var n *int
		if json.Unmarshal(raw, &n) != nil || (n != nil && *n < 0) {
			return invalid("invalid_record", "round must be a whole number")
		}
	}
	if _, err := mockupFiles(doc); err != nil {
		return invalid("invalid_record", "mockup_files holds lists of repository paths under spec and plan")
	}
	return nil
}

func checkDueDate(raw json.RawMessage) error {
	var date string
	if json.Unmarshal(raw, &date) != nil || len(date) != 10 {
		return invalid("invalid_due_date", "dueDate must be a real calendar date in YYYY-MM-DD format")
	}
	parsed, err := time.Parse("2006-01-02", date)
	if err != nil || parsed.Format("2006-01-02") != date {
		return invalid("invalid_due_date", "dueDate must be a real calendar date in YYYY-MM-DD format")
	}
	return nil
}

type parentInfo struct {
	Kind  string `json:"kind"`
	Ref   string `json:"ref"`
	Title string `json:"title"`
	URL   string `json:"url,omitempty"`
}

func oneLine(s string, max int) bool {
	return len(s) > 0 && len(s) <= max && strings.TrimSpace(s) == s &&
		!strings.ContainsFunc(s, unicode.IsControl)
}

var metadataRules = []struct {
	field, values, code string
	required            bool
	validate            func(json.RawMessage, string) bool
}{
	{"type", "feature fix improvement upkeep", "invalid_type", true, nil},
	{"priority", "high normal low", "invalid_priority", true, nil},
	{"parent", "", "invalid_parent", false, func(raw json.RawMessage, _ string) bool {
		var p parentInfo
		d := json.NewDecoder(bytes.NewReader(raw))
		d.DisallowUnknownFields()
		return d.Decode(&p) == nil && setOf("feature epic story")[p.Kind] &&
			oneLine(p.Ref, 256) && oneLine(p.Title, 200) &&
			(p.URL == "" || checkIssueURL(quoted(p.URL)) == nil)
	}},
	{"followsUp", "", "invalid_follows_up", false, func(raw json.RawMessage, id string) bool {
		var value string
		return json.Unmarshal(raw, &value) == nil && state.ValidJobID(value) && value != id
	}},
	{"abandonReason", "", "invalid_abandon_reason", false, func(raw json.RawMessage, _ string) bool {
		var value string
		return json.Unmarshal(raw, &value) == nil && oneLine(value, 200)
	}},
	{"estimateMinutes", "", "invalid_estimate", false, func(raw json.RawMessage, _ string) bool { return validEstimate(raw) }},
}

// Expected build-to-finish minutes, including waits for the user.
func validEstimate(raw json.RawMessage) bool {
	var n int
	return json.Unmarshal(raw, &n) == nil && n > 0 && n <= 525600
}

func requireEstimate(j state.Job) error {
	if !validEstimate(j.Factory["estimateMinutes"]) {
		return refuse("estimate_required", "set estimateMinutes to a whole number from 1 to 525600 before confirming the plan or starting build")
	}
	return nil
}

func beginBuild(j *state.Job, previous string) error {
	if previous == "build" || text(j.Factory, "stage") != "build" {
		return nil
	}
	if err := requireEstimate(*j); err != nil {
		return err
	}
	raw := j.Factory["estimateMinutes"]
	if _, exists := j.Factory["originalEstimateMinutes"]; !exists {
		j.Factory["originalEstimateMinutes"] = slices.Clone(raw)
	}
	if _, exists := j.Factory["buildStartedAt"]; !exists {
		j.Factory["buildStartedAt"] = quoted(time.Now().UTC().Format(time.RFC3339Nano))
	}
	return nil
}

func (f *factoryRun) runInfo() map[string]string {
	info := map[string]string{}
	for _, candidate := range []struct{ env, tool string }{
		{"OPENCODE_SESSION_ID", "opencode"}, {"CLAUDE_CODE_SESSION_ID", "claude-code"}, {"CODEX_THREAD_ID", "codex"},
	} {
		if os.Getenv(candidate.env) == "" {
			continue
		}
		if info["tool"] != "" {
			return nil
		}
		info["tool"] = candidate.tool
	}
	if info["tool"] == "" {
		return nil
	}
	if c, err := f.readConsent(); err == nil {
		if c.Run.active(f.runStore()) {
			if c.Run.Session != "" && c.Run.Session == runSessionID() {
				info["mode"] = "autonomous"
			}
		} else {
			info["mode"] = "with_user"
		}
	}
	return info
}

func checkMetadata(rule struct {
	field, values, code string
	required            bool
	validate            func(json.RawMessage, string) bool
}, raw json.RawMessage, id string) error {
	valid := false
	if rule.validate != nil {
		valid = rule.validate(raw, id)
	} else {
		var value string
		valid = json.Unmarshal(raw, &value) == nil && setOf(rule.values)[value]
	}
	if !valid {
		message := rule.field + " has an invalid value"
		if rule.values != "" {
			message = rule.field + " must be one of: " + strings.ReplaceAll(rule.values, " ", ", ")
		}
		return invalid(rule.code, message)
	}
	return nil
}

type factoryRun struct {
	dir              string             // where the gated command runs
	stateDir         string             // set for readers
	memo             map[string]checked // set only by the gate
	repo             gitRepo
	store            *state.Store
	req              factoryRequest
	source           answerSource
	out              factoryResult // decision and reply parts of the result
	exercise         *Exercise     // set for an answer the app gives in practice
	practiceSnapshot *practiceGateSnapshot
	replied          func() // set for a wait that took an answer
	oracleRetryRun   string
}

// An empty stateDir selects the repository's private default.
func factoryTransition(ctx context.Context, root, stateDir string, data []byte, source answerSource, exercise ...*Exercise) (any, contract.ExitCode, error) {
	result, err := runFactory(ctx, root, stateDir, data, source, exercise...)
	result.SchemaVersion = contract.SchemaVersion
	exit := contract.ExitOK
	if err != nil {
		var fe *factoryError
		var conflict *state.ConflictError
		switch {
		case errors.As(err, &fe):
		case errors.As(err, &conflict):
			fe = &factoryError{contract.ExitWaiting, "revision_conflict", "the record changed; read it and retry"}
		case errors.Is(err, state.ErrUnsafePath):
			fe = &factoryError{contract.ExitFailure, "state_unsafe", "a private folder of the job store is a link, or not a folder; nothing was changed. Put the real folder back, then try again"}
		case errors.Is(err, contract.ErrUnsupportedVersion):
			fe = &factoryError{contract.ExitFailure, "record_corrupt", "the job was written by another toolkit version; it was left unchanged"}
		case errors.Is(err, state.ErrCorrupt):
			fe = &factoryError{contract.ExitFailure, "record_corrupt", "the job record is corrupt or unreadable"}
		default:
			fe = &factoryError{contract.ExitFailure, "failed", "transition failed; check the schema, paths and prerequisites"}
		}
		exit, result.Code, result.Error = fe.exit, fe.code, fe.text
		if fe.code == "documentation_required" || fe.code == "verification_required" {
			observeBlocked(root, stateDir, data, fe.code)
		}
	}
	if err == nil && result.Reply != nil && !consumed(result.Reply.Outcome) && result.Reply.Outcome != replyAdvice {
		exit = contract.ExitRefused
	}
	result.Outcome = exit.Outcome()
	return result, exit, nil
}

// autoArchiveTimeout bounds what a create waits for the archive sweep.
const autoArchiveTimeout = 500 * time.Millisecond

func runFactory(ctx context.Context, root, stateDir string, data []byte, source answerSource, exercise ...*Exercise) (out factoryResult, err error) {
	f := &factoryRun{source: source}
	if err := contract.Decode(bytes.NewReader(data), &f.req); err != nil {
		return out, invalid("invalid_request", decodeFault(err))
	}
	req := f.req
	switch req.Op {
	case "create":
		if err := checkIssueURL(req.Record["issue_url"]); err != nil {
			return out, err
		}
	case "update":
		if err := checkIssueURL(req.Set["issue_url"]); err != nil {
			return out, err
		}
	}
	if err := checkCredentialInput(req, secretText); err != nil {
		return out, err
	}
	if !state.ValidJobID(req.Job) {
		return out, invalid("invalid_request", "job is not a valid job id")
	}
	switch req.Op {
	case "create", "adopt", "resume", "update", "evidence", "completion", "publish", "answer", "respond", "approver", "approach":
	default:
		return out, invalid("invalid_request", "op must be create, adopt, resume, update, evidence, completion, publish, answer, respond, approver or approach")
	}
	if req.Op != "answer" {
		switch source {
		case browserSource:
			return out, refuse("answer_only", "the local page can only submit answers")
		case oracleSource:
			return out, refuse("answer_only", "oracle can only submit answers")
		}
	}
	if f.repo, err = findRepo(root); errors.Is(err, errPractice) {
		return out, err
	} else if err != nil {
		return out, invalid("not_a_repository", "root is not a Git checkout this engine can read")
	}
	timeout := commandGitTimeout
	if source == browserSource {
		timeout = gitTimeout
	}
	f.useGit(ctx, timeout)
	if stateDir, err = factoryStateDir(f.repo, stateDir); err != nil {
		return out, err
	}
	f.stateDir = stateDir
	if len(exercise) == 0 {
		exercise = append(exercise, nil)
	}
	if err = f.practiceRules(exercise[0]); err != nil {
		return out, err
	}
	if source == oracleSource {
		release, err := f.holdPublish()
		if err != nil {
			return out, err
		}
		defer release()
		if err = f.requireAutonomous(); err != nil {
			return out, err
		}
	}
	if err = f.jobWritable(req.Job); err != nil {
		return out, err
	}
	if f.store, err = state.Open(stateDir, state.Options{PrepareJob: trackStages}); err != nil {
		return out, err
	}
	if _, err := os.Lstat(filepath.Join(f.repo.Main, "factory", "archive", req.Job)); !errors.Is(err, fs.ErrNotExist) {
		return out, refuse("job_archived", "the job is archived and cannot be resumed or recreated")
	}

	// Asked before anything is saved: these end by writing there.
	switch req.Op {
	case "create", "adopt", "resume":
		if _, err := lstatPrivate(stateDir, indexPath(stateDir, "x")); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return out, err
		}
	}
	var job state.Job
	switch req.Op {
	case "create", "adopt":
		job, err = f.start()
	default:
		job, err = f.advance()
	}
	if err != nil {
		if gitErr := f.repo.gitFailure(); gitErr != nil {
			return factoryResult{}, gitErr
		}
		return f.out, err
	}
	// Lets the gate tell another repository's binding from a lost record.
	switch req.Op {
	case "create", "adopt", "resume":
		if err = f.writeIndex(job); err != nil {
			return factoryResult{}, err
		}
	}
	rel := "factory/jobs/" + job.ID + "/job.json"
	mirrorWait := filereplace.DefaultWait
	if source == oracleSource {
		mirrorWait = consentMirrorWait
	}
	job, err = f.writeMirror(job, mirrorWait)
	if errors.Is(err, errDeleted) {
		return factoryResult{}, err // what was saved went with it
	}
	out = f.out
	out.Job, out.Stage = &factoryRef{job.ID, job.Incarnation, job.Revision}, job.State
	out.Completion, out.Acceptance, out.NextAction, out.Mirror = job.Completion, job.Acceptance, job.NextAction, rel
	if err != nil {
		// The record is committed; the next resume regenerates the mirror.
		return out, waiting("mirror_stale", "record saved but job.json could not be written; fix the path, then resume")
	}
	if req.Op == "create" {
		// Best effort and bounded; the new job is too recent to be archived.
		ctx, cancel := context.WithTimeout(context.Background(), autoArchiveTimeout)
		defer cancel()
		AutoArchive(ctx, root, stateDir)
	}
	return out, nil
}

// factoryStateDir resolves the private record of repo, keyed by its common
// directory unless named, and refuses one inside the repository.
func factoryStateDir(repo gitRepo, stateDir string) (string, error) {
	if own, err := practiceStateDir(repo, stateDir); own != "" || err != nil {
		return own, err
	}
	if stateDir == "" {
		config, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		stateDir = filepath.Join(config, "nitm", "factory", fmt.Sprintf("%x", sha256.Sum256([]byte(repo.Common))))
	}
	stateDir, err := filepath.Abs(stateDir)
	if err != nil {
		return "", err
	}
	for _, inside := range []string{repo.Main, repo.Checkout} {
		if _, stateDir, err = (TrackerHost{Root: inside, State: stateDir}).paths(); err != nil {
			return "", invalid("state_unsafe", "state directory must be outside the repository")
		}
	}
	if practiceDir(stateDir) != "" {
		return "", errPractice
	}
	return stateDir, nil
}

func (f *factoryRun) mirrorPath() string {
	return filepath.Join(f.repo.Main, "factory", "jobs", f.req.Job, "job.json")
}

// readMirror returns the job.json bytes, or nil when there is none. It refuses
// symlinks and anything that is not a bounded regular file.
func (f *factoryRun) readMirror() ([]byte, error) {
	p := f.repo.Main
	for _, part := range []string{"factory", "jobs", f.req.Job, "job.json"} {
		p = filepath.Join(p, part)
		info, err := os.Lstat(p)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		if err != nil || info.Mode()&fs.ModeSymlink != 0 {
			return nil, refuse("job_file_unsafe", "the job path is unreadable or a link")
		}
		if part == "job.json" && (!info.Mode().IsRegular() || info.Size() > 4*state.MaxFactoryBytes) {
			return nil, invalid("job_file_unreadable", "job.json is not a bounded regular file")
		}
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return nil, invalid("job_file_unreadable", "job.json cannot be read")
	}
	return data, nil
}

// parseMirror returns the object in data and whether it is a toolkit 7 record.
func parseMirror(data []byte) (map[string]json.RawMessage, bool) {
	var doc map[string]json.RawMessage
	d := json.NewDecoder(bytes.NewReader(data))
	if d.Decode(&doc) != nil || doc == nil {
		return nil, false
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, false
	}
	return doc, string(doc["toolkit"]) == "7"
}

var errOldRecord = refuse("not_toolkit_7", "job.json is not a toolkit 7 record; it is left unchanged")

// start creates the private record, from the request or by adopting job.json.
func (f *factoryRun) start() (state.Job, error) {
	existing, err := f.readMirror()
	if err != nil {
		return state.Job{}, err
	}
	if old, err := f.store.GetJob(f.req.Job); err == nil {
		if cleaned(old) {
			return state.Job{}, errCleaned()
		}
		if f.req.Op == "adopt" {
			return state.Job{}, refuse("already_adopted", "the job already has a record; use resume")
		}
		return state.Job{}, refuse("job_exists", "a job with this id exists; use resume or another id")
	} else if !errors.Is(err, state.ErrNotFound) {
		return state.Job{}, err
	}
	if !absentPrivate(f.stateDir, f.retiredPath(f.req.Job)) {
		return state.Job{}, refuse("job_exists", "a deleted job used this id; use another id")
	}

	now := time.Now().UTC().Format("2006-01-02T15:04:05Z")
	j := state.Job{ID: f.req.Job, Factory: map[string]json.RawMessage{}}
	if f.req.Op == "create" {
		if existing != nil {
			return state.Job{}, refuse("job_file_exists", "job.json already exists; adopt it or use another id")
		}
		for k, v := range f.req.Record {
			if !factoryFields[k] {
				return state.Job{}, invalid("field_not_settable", fmt.Sprintf("record.%q cannot be set", clip(k)))
			}
			j.Factory[k] = v
		}
		if err := checkDueDate(f.req.Record["dueDate"]); err != nil {
			return state.Job{}, err
		}
		for _, rule := range metadataRules {
			raw, exists := f.req.Record[rule.field]
			if !exists && !rule.required {
				continue
			}
			if err := checkMetadata(rule, raw, j.ID); err != nil {
				return state.Job{}, err
			}
		}
		if text(j.Factory, "stage") == "abandoned" && len(j.Factory["abandonReason"]) == 0 {
			return state.Job{}, invalid("invalid_abandon_reason", "abandonReason must be a short single line when abandoning a job")
		}
		if err := beginBuild(&j, ""); err != nil {
			return state.Job{}, err
		}
		j.Factory["toolkit"], j.Factory["id"] = json.RawMessage("7"), quoted(j.ID)
		if len(toolkitVersion) <= 64 && exactToolkitVersion.MatchString(toolkitVersion) {
			j.Factory["toolkitVersion"] = quoted(toolkitVersion)
		}
		j.Factory["createdAt"], j.Factory["updatedAt"] = quoted(now), quoted(now)
		j.Factory["startedAt"] = quoted(now)
		if info := f.runInfo(); info != nil {
			data, _ := json.Marshal(info)
			j.Factory["howItRan"] = data
		}
		if closedStage(text(j.Factory, "stage")) {
			j.Factory["finishedAt"] = quoted(now)
		}
	} else {
		if existing == nil {
			return state.Job{}, invalid("job_not_found", "there is no job.json to adopt")
		}
		doc, current := parseMirror(existing)
		if doc == nil {
			return state.Job{}, invalid("job_file_unreadable", "job.json is not one JSON object")
		}
		if !current {
			return state.Job{}, errOldRecord
		}
		if text(doc, "id") != j.ID {
			return state.Job{}, invalid("invalid_record", "job.json names another job")
		}
		for _, field := range []string{"dueDate", "type", "priority", "parent", "followsUp", "abandonReason", "estimateMinutes", "issue_key", "issue_url"} {
			if raw, ok := doc[field]; ok && inputCredential(reflect.ValueOf(raw), field, secretText) != "" {
				return state.Job{}, refuse("secret_text", field+" appears to contain a credential; remove it and retry")
			}
		}
		if raw, ok := doc["dueDate"]; ok {
			if err := checkDueDate(raw); err != nil {
				return state.Job{}, err
			}
		}
		for _, rule := range metadataRules {
			if raw, ok := doc[rule.field]; ok {
				if err := checkMetadata(rule, raw, j.ID); err != nil {
					return state.Job{}, err
				}
			}
		}
		if err := checkIssueURL(doc["issue_url"]); err != nil {
			return state.Job{}, err
		}
		delete(doc, "toolkitVersion") // A mirror cannot establish which engine started the job.
		for _, key := range []string{"startedAt", "buildStartedAt", "finishedAt", "howItRan", "originalEstimateMinutes", "stageSeconds", "stageSince"} {
			delete(doc, key)
		}
		for _, k := range append([]string{autoApprovalKey, approachKey, roundGrantKey, stopCountKey, oracleRetryKey, publicationKey}, engineKeys...) {
			delete(doc, k)
		}
		j.Factory = doc
		// Evidence refs are content claims; importing them completes nothing.
		if raw, ok := doc["evidence"]; ok {
			var refs []contract.EvidenceRef
			if json.Unmarshal(raw, &refs) != nil {
				return state.Job{}, invalid("invalid_record", "evidence is not a list of evidence refs")
			}
			j.Evidence = refs
		}
	}
	if err := checkFields(j.Factory); err != nil {
		return state.Job{}, err
	}
	if f.req.Op == "create" {
		if m := f.reviewMismatch(j); m != "" {
			return state.Job{}, refuse("report_mismatch", m)
		}
		if err := f.roundCap(j.ID, nil, j.Factory); err != nil {
			return state.Job{}, err
		}
	}
	f.derive(&j)
	// A new record has no decisions, so it cannot start past a gate. Adopting
	// keeps the old stage; every later step still needs the decisions.
	if f.req.Op == "create" {
		if j.State == "awaiting-spec" {
			if need := f.prdUnconfirmed(j, nil); need != "" {
				return state.Job{}, refuse("gate_not_passed", need)
			}
		}
		if need := f.missing(j, nil, j.State); need != "" {
			return state.Job{}, refuse("gate_not_passed", need)
		}
	}
	followStep(&j, "")
	if err := f.repo.gitFailure(); err != nil {
		return state.Job{}, err
	}
	out, err := f.store.CreateJob(j)
	if errors.Is(err, state.ErrExists) {
		return state.Job{}, refuse("job_exists", "another writer created this job")
	}
	if errors.Is(err, state.ErrInvalid) {
		return state.Job{}, invalid("invalid_record", recordFault(err))
	}
	return out, err
}

// buildRepo is where the job's files and commits live: its worktree when one
// is recorded, else the main checkout. It never depends on the caller's
// worktree, so every caller sees the same hashes and revision.
func (f *factoryRun) buildRepo(doc map[string]json.RawMessage) (gitRepo, error) {
	dir := text(doc, "worktree_path")
	if dir == "" {
		dir = f.repo.Main
	}
	r, err := findRepo(dir)
	if err != nil || r.Common != f.repo.Common {
		return gitRepo{}, invalid("worktree_invalid", "worktree_path is not a worktree of this repository")
	}
	r.check = f.repo.check
	return r, nil
}

// derive sets everything the engine computes from the record.
func (f *factoryRun) derive(j *state.Job) {
	j.State, j.Route = text(j.Factory, "stage"), contract.Route(text(j.Factory, "route"))
	next := factoryStages[j.State]
	if j.State == "needs-human" && text(j.Factory, "substate") == "preview" {
		next.Name = "continue_preview"
	}
	j.NextAction = &next
	// A removed build location keeps the last known digests.
	r, err := f.buildRepo(j.Factory)
	if err != nil {
		return
	}
	j.Hashes = nil
	dir := text(j.Factory, "feature_dir")
	paths := []string{dir + "/prd.md", dir + "/spec.md", dir + "/plan.md", dir + "/tasks.md"}
	var outcome struct{ PRD string }
	if json.Unmarshal(j.Factory["outcome"], &outcome) == nil && outcome.PRD != "" {
		paths = append(paths, outcome.PRD)
	}
	for _, p := range paths {
		if data, ok := readArtifact(r.Checkout, p); ok {
			if j.Hashes == nil {
				j.Hashes = map[string]string{}
			}
			j.Hashes[p] = contract.Digest(data)
		}
	}
}

// readArtifact returns a bounded regular file that resolves inside root.
func readArtifact(root, rel string) ([]byte, bool) {
	if !contract.ValidRepoPath(rel) {
		return nil, false
	}
	p, err := filepath.EvalSymlinks(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		return nil, false
	}
	if inside, err := filepath.Rel(root, p); err != nil || !filepath.IsLocal(inside) {
		return nil, false
	}
	info, err := os.Stat(p)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxArtifactBytes {
		return nil, false
	}
	data, err := os.ReadFile(p)
	return data, err == nil
}

// advance applies resume, update, evidence or completion to an existing job.
func (f *factoryRun) advance() (state.Job, error) {
	existing, err := f.readMirror()
	if err != nil {
		return state.Job{}, err
	}
	j, err := f.store.GetJob(f.req.Job)
	if errors.Is(err, state.ErrNotFound) {
		if existing == nil {
			return j, invalid("job_not_found", "no such job")
		}
		if doc, current := parseMirror(existing); doc != nil && !current {
			return j, errOldRecord
		}
		return j, invalid("adopt_required", "job.json has no record yet; adopt it once with op adopt")
	}
	if err != nil {
		return j, err
	}
	if j.Factory == nil {
		return j, refuse("not_a_factory_job", "the record is not a Factory job")
	}
	if cleaned(j) {
		return j, errCleaned()
	}
	// job.json is regenerated only when it is absent or is this record's own
	// mirror; anything else may be a person's file.
	if existing != nil {
		doc, current := parseMirror(existing)
		if doc != nil && !current {
			return j, refuse("not_toolkit_7", "job.json is not a toolkit 7 record; it is left unchanged, so move it away, then resume")
		}
		if doc == nil || text(doc, "incarnation") != j.Incarnation || text(doc, "id") != j.ID {
			return j, refuse("job_file_conflict", "job.json is not this job's generated record; move it away, then resume")
		}
	}
	// Decisions bind their own subjects and retry on a changed revision.
	switch f.req.Op {
	case "publish":
		return f.publish(j)
	case "answer":
		return f.answer(j)
	case "respond":
		return f.respond(j)
	}
	if f.req.Op != "resume" {
		if f.req.Incarnation != j.Incarnation {
			return j, refuse("stale_incarnation", "the job id now names another job")
		}
		if f.req.ExpectedRevision != j.Revision {
			return j, &state.ConflictError{Key: "job/" + j.ID, Expected: f.req.ExpectedRevision, Current: j.Revision}
		}
	}
	switch f.req.Op {
	case "resume":
		out, err := f.commit(j, func(n *state.Job) error {
			// A resume is how answers reach the agent.
			list, now := readDecisions(*n), time.Now()
			var page []userInput
			page, f.out.UnreadRemaining, f.out.AnswersWaiting = f.answerHistory(*n, list, f.req.DecisionID)
			f.out.UserInput = page
			for _, u := range page {
				if i := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == u.DecisionID }); i >= 0 {
					pickUp(list, i, now)
				}
			}
			writeDecisions(n, list)
			return nil
		})
		if err != nil {
			f.out.UserInput, f.out.UnreadRemaining, f.out.AnswersWaiting = nil, 0, nil
		} else {
			f.out.Uncommitted = f.uncommitted(out)
		}
		return out, err
	case "update":
		return f.commit(j, f.update)
	}
	if f.req.Op == "completion" {
		if need := f.missing(j, readDecisions(j), "review"); need != "" {
			return j, refuse("gate_not_passed", need)
		}
	}
	switch f.req.Op {
	case "evidence":
		return f.evidence(j)
	case "approver":
		return f.commit(j, f.approver)
	case "approach":
		return f.commit(j, f.approach)
	}
	return f.complete(j)
}

func touch(j *state.Job, before []byte) {
	if after, _ := json.Marshal(j); !bytes.Equal(before, after) {
		j.Factory["updatedAt"] = quoted(time.Now().UTC().Format("2006-01-02T15:04:05Z"))
	}
}

func (f *factoryRun) commit(j state.Job, mutate func(*state.Job) error) (state.Job, error) {
	if err := f.repo.gitFailure(); err != nil {
		return j, err
	}
	out, err := f.store.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
		if cleaned(*n) {
			return errCleaned()
		}
		before, err := json.Marshal(n)
		if err != nil {
			return err
		}
		step := userStep(*n)
		if err := mutate(n); err != nil {
			return err
		}
		if err := beginBuild(n, j.State); err != nil {
			return err
		}
		if was, now := closedStage(j.State), closedStage(text(n.Factory, "stage")); !was && now {
			n.Factory["finishedAt"] = quoted(time.Now().UTC().Format(time.RFC3339Nano))
		} else if was && !now {
			delete(n.Factory, "finishedAt")
		}
		f.bindPracticeReviews(n)
		f.settle(n)
		followStep(n, step)
		touch(n, before)
		return f.repo.gitFailure()
	})
	if errors.Is(err, state.ErrInvalid) {
		return j, invalid("invalid_record", recordFault(err))
	}
	if err != nil {
		if _, gone := f.store.GetJob(j.ID); errors.Is(gone, state.ErrNotFound) {
			return j, errDeleted
		}
	}
	return out, err
}

func (f *factoryRun) update(j *state.Job) error {
	was, before := j.State, maps.Clone(j.Factory)
	if raw, ok := f.req.Set["dueDate"]; ok {
		if err := checkDueDate(raw); err != nil {
			return err
		}
	}
	for _, k := range f.req.Unset {
		if k == "dueDate" {
			return invalid("invalid_due_date", "dueDate must be a real calendar date in YYYY-MM-DD format and cannot be removed")
		}
	}
	for _, rule := range metadataRules {
		if raw, ok := f.req.Set[rule.field]; ok {
			if err := checkMetadata(rule, raw, j.ID); err != nil {
				return err
			}
		}
		for _, k := range f.req.Unset {
			if k == rule.field && rule.required {
				return invalid(rule.code, rule.field+" cannot be removed")
			}
		}
	}
	for k, v := range f.req.Set {
		if !factoryFields[k] {
			return invalid("field_not_settable", fmt.Sprintf("set.%q cannot be set", clip(k)))
		}
		j.Factory[k] = v
	}
	for _, k := range f.req.Unset {
		if !factoryFields[k] {
			return invalid("field_not_settable", fmt.Sprintf("unset names %q, which cannot be removed", clip(k)))
		}
		delete(j.Factory, k)
	}
	if text(j.Factory, "stage") == "abandoned" {
		if slices.Contains(f.req.Unset, "abandonReason") || (was != "abandoned" && !oneLine(text(j.Factory, "abandonReason"), 200)) {
			return invalid("invalid_abandon_reason", "abandonReason must be a short single line when abandoning a job")
		}
	}
	if err := checkFields(j.Factory); err != nil {
		return err
	}
	if err := f.roundCap(j.ID, before, j.Factory); err != nil {
		return err
	}
	for _, k := range []string{"round", "lenses", "reviews"} {
		if _, set := f.req.Set[k]; set {
			if m := f.reviewMismatch(*j); m != "" {
				return refuse("report_mismatch", m)
			}
			break
		}
	}
	// A closed job stays closed, and only the user's retry moves a stopped one.
	if now := text(j.Factory, "stage"); closedStage(was) && now != was {
		return refuse("job_closed", "a merged or abandoned job is not reopened; start a new job")
	}
	if wasStopped := stoppedDoc(before); wasStopped && !stoppedDoc(j.Factory) && text(j.Factory, "stage") != "abandoned" {
		if !retried(state.Job{Factory: before}, readDecisions(*j)) {
			return refuse("job_stopped", nextStopped)
		}
	} else if !wasStopped && stoppedDoc(j.Factory) {
		j.Factory[stopCountKey] = json.RawMessage(strconv.Itoa(stopCount(before) + 1))
	}
	// Going back to earlier work ends completion and any acceptance of it.
	switch now := text(j.Factory, "stage"); now {
	case "spec", "awaiting-spec", "plan", "awaiting-plan", "build":
		if now != was && j.Completion == contract.CompletionComplete {
			j.Completion, j.Acceptance = contract.CompletionInProgress, contract.AcceptanceUnaccepted
			delete(j.Attributes, attrDocs)
			delete(j.Attributes, attrDocsReason)
			delete(j.Attributes, attrDoneRevision)
		}
		if now != was {
			delete(j.Factory, "acceptance")
		}
	}
	// Moving past a gate needs its current recorded decision.
	if j.State = text(j.Factory, "stage"); j.State != was {
		if j.State == "awaiting-spec" {
			if need := f.prdUnconfirmed(*j, readDecisions(*j)); need != "" {
				return refuse("gate_not_passed", need)
			}
		}
		if need := f.missing(*j, readDecisions(*j), j.State); need != "" {
			return refuse("gate_not_passed", need)
		}
	}
	f.returned(j)
	return nil
}

// roundCap holds review rounds to the limit inside the writing transaction.
// Beyond it only the one round a user's answer granted is allowed.
func (f *factoryRun) roundCap(id string, was, now map[string]json.RawMessage) error {
	number := func(doc map[string]json.RawMessage, key string) (n int) {
		_ = json.Unmarshal(doc[key], &n)
		return n
	}
	_, before, _ := reviews(was)
	_, after, _ := reviews(now)
	old, next := number(was, "round"), number(now, "round")
	if len(before) > 0 && (next < old || len(after) == 0) {
		return refuse("round_limit", "the review round cannot go back and its lenses cannot be removed")
	}
	if len(after) == 0 || (len(before) > 0 && next == old) {
		return nil
	}
	if next-f.cycleStart(id)+1 > reviewRounds && next != number(now, roundGrantKey) {
		return refuse("round_limit", "the review rounds are used up: publish a stuck decision; the user's Try again allows one more")
	}
	return nil
}

// approver records the approver's verdict over the approval subject.
func (f *factoryRun) approver(j *state.Job) error {
	record := approverRecord{Verdict: f.req.Verdict}
	if record.Verdict != "APPROVE" && record.Verdict != "ESCALATE" {
		return invalid("invalid_request", "verdict must be APPROVE or ESCALATE")
	}
	if record.Verdict == "ESCALATE" {
		if m := f.approverMismatch(*j, record.Verdict); m != "" {
			return refuse("report_mismatch", m)
		}
	} else {
		in := f.req.Decision
		if in == nil || in.Kind != kindApproval || !validSummary(in.Prompt) {
			return invalid("invalid_request", "approver needs decision {kind: approval, prompt: the change summary}")
		}
		list := readDecisions(*j)
		if !effectStages[j.State] && !inPreview(*j) {
			return refuse("unmet_prerequisite", "the job is not ready for a verdict: "+nextStage)
		}
		if need := f.eligible(*j, list); need != "" {
			return refuse("unmet_prerequisite", "the job is not ready for a verdict: "+need)
		}
		if m := f.approverMismatch(*j, record.Verdict); m != "" {
			return refuse("report_mismatch", m)
		}
		d := approvalSubject(in.Prompt, f.approvedBase(text(j.Factory, "reviewedSha")))
		s, err := f.subject(*j, list, d)
		if errors.Is(err, errAttachment) {
			return refuse("missing_attachment", err.Error())
		}
		if err != nil {
			return invalid("subject_unreadable", "the subject is missing or unreadable")
		}
		record.Prompt, record.BaseSHA, record.SubjectDigest = in.Prompt, d.BaseSHA, s.digest(d)
	}
	j.Factory[autoApprovalKey], _ = json.Marshal(record)
	return nil
}

// approach records a passing approach review against the Plan it names.
func (f *factoryRun) approach(j *state.Job) error {
	if len(f.req.Evidence) != 1 || f.req.Evidence[0].Validate() != nil {
		return invalid("invalid_request", "approach needs one review evidence ref whose revision is the confirmed Plan's contentDigest")
	}
	rec := approachRecord{PlanDigest: f.req.Evidence[0].Revision, Evidence: f.req.Evidence[0]}
	if !f.approachHolds(*j, readDecisions(*j), rec) {
		name := f.newestApproach(j.ID)
		if name == "" {
			name = "none yet"
		}
		return refuse("approach_invalid", "record the newest factory/jobs/"+j.ID+"/round-<N>/approach-fit-<j>.md (now: "+name+
			") in the main checkout: first line VERDICT: PASS, written after the Plan was confirmed, ref kind review, "+
			"revision = that confirmation's contentDigest")
	}
	j.Factory[approachKey], _ = json.Marshal(rec)
	return nil
}

// intactFile reports that a ref matches a file the engine can also serve.
func intactFile(read func(string) ([]byte, bool), e contract.EvidenceRef) bool {
	data, ok := read(e.Ref)
	return ok && e.Digest != "" && contract.Digest(data) == e.Digest
}

// currentEvidence is the latest record of each path at revision: an older
// digest of the same file says nothing any more.
func currentEvidence(refs []contract.EvidenceRef, revision string) []contract.EvidenceRef {
	latest := map[string]contract.EvidenceRef{}
	for _, e := range refs {
		if e.Revision == revision && e.Kind != contract.EvidenceOperation && e.Kind != contract.EvidenceApproval {
			latest[e.Ref] = e
		}
	}
	out := make([]contract.EvidenceRef, 0, len(latest))
	for _, e := range latest {
		out = append(out, e)
	}
	slices.SortFunc(out, func(a, b contract.EvidenceRef) int { return strings.Compare(a.Ref, b.Ref) })
	return out
}

func isResult(e contract.EvidenceRef) bool {
	return e.Kind == contract.EvidenceTest || e.Kind == contract.EvidenceVerification
}

// addEvidence records refs on the job and appends the new ones to the
// record's list, leaving earlier entries byte for byte.
func addEvidence(j *state.Job, refs []contract.EvidenceRef) {
	var list []json.RawMessage
	_ = json.Unmarshal(j.Factory["evidence"], &list)
	listed := map[string]bool{}
	for _, raw := range list {
		var e contract.EvidenceRef
		if json.Unmarshal(raw, &e) == nil {
			listed[e.ID] = true
		}
	}
	for _, e := range refs {
		// Recording it again makes it the latest.
		j.Evidence = append(slices.DeleteFunc(j.Evidence, func(o contract.EvidenceRef) bool { return o.ID == e.ID }), e)
		if !listed[e.ID] {
			raw, _ := json.Marshal(e)
			list, listed[e.ID] = append(list, raw), true
		}
	}
	if list != nil {
		j.Factory["evidence"], _ = json.Marshal(list)
	}
}

func checkRefs(root string, refs []contract.EvidenceRef) error {
	for _, e := range refs {
		why := ""
		if e.Validate() != nil {
			why = "its id, kind, ref or digest is malformed, or its id does not match its fields"
		} else if data, ok := readArtifact(root, e.Ref); !ok {
			why = "the file is missing, not regular, outside the checkout or over 4 MiB"
		} else if contract.Digest(data) != e.Digest {
			why = "its digest does not match the file"
		}
		if why != "" {
			return invalid("evidence_invalid", fmt.Sprintf("evidence ref %q read from %s: %s", clip(e.Ref), root, why))
		}
	}
	return nil
}

func (f *factoryRun) evidence(j state.Job) (state.Job, error) {
	if len(f.req.Evidence) == 0 {
		return j, invalid("invalid_request", "evidence is required")
	}
	r, err := f.buildRepo(j.Factory)
	if err != nil {
		return j, err
	}
	if err := checkRefs(r.Checkout, f.req.Evidence); err != nil {
		return j, err
	}
	return f.commit(j, func(n *state.Job) error { addEvidence(n, f.req.Evidence); return nil })
}

// complete requires documentation and passing verification of the commit now
// checked out in the build location.
func (f *factoryRun) complete(j state.Job) (state.Job, error) {
	switch j.State {
	case "build", "review", "approve", "awaiting-human", "needs-human", "merged":
	default:
		return j, refuse("stage_too_early", "completion needs a job that has been built")
	}
	docs := f.req.Documentation
	if docs == nil || (docs.Status != docsUpdated && docs.Status != docsNotApplicable) ||
		(docs.Status == docsNotApplicable && strings.TrimSpace(docs.Reason) == "") || len(docs.Reason) > 512 {
		return j, waiting("documentation_required", "state documentation as updated, or not_applicable with a reason")
	}
	r, err := f.buildRepo(j.Factory)
	if err != nil {
		return j, err
	}
	head, err := r.head()
	if err != nil {
		if errors.Is(err, ErrGitUnavailable) {
			return j, err
		}
		return j, invalid("head_unreadable", "the build location's HEAD cannot be read")
	}
	if err := checkRefs(r.Checkout, f.req.Evidence); err != nil {
		return j, err
	}
	var current []contract.EvidenceRef
	for _, e := range currentEvidence(append(slices.Clone(j.Evidence), f.req.Evidence...), head) {
		if isResult(e) && intactFile(r.read, e) {
			current = append(current, e)
		}
	}
	if m := r.qaProblem(text(j.Factory, "feature_dir")); m != "" {
		return j, refuse("qa_not_passed", m)
	}
	if len(current) == 0 {
		text := "completion needs an intact evidence ref of kind test or verification with revision " + head + " (the full HEAD SHA)"
		for _, e := range f.req.Evidence {
			text += fmt.Sprintf("; %q does not count: kind %s, revision %q", clip(e.Ref), e.Kind, clip(e.Revision))
		}
		return j, waiting("verification_required", clip(text))
	}
	before, err := json.Marshal(j)
	if err != nil {
		return j, err
	}
	lc := execution.Lifecycle{Store: f.store, RepoRoot: r.Checkout}
	return lc.CompleteWith(j.ID, j.Revision, func(n *state.Job) error {
		addEvidence(n, f.req.Evidence)
		if n.Attributes == nil {
			n.Attributes = map[string]string{}
		}
		n.Attributes[attrDocs], n.Attributes[attrDoneRevision] = docs.Status, head
		delete(n.Attributes, attrDocsReason)
		if docs.Reason != "" {
			n.Attributes[attrDocsReason] = docs.Reason
		}
		f.settle(n)
		followStep(n, userStep(j))
		touch(n, before)
		return f.repo.gitFailure()
	}, current...)
}

// mirrorBytes renders job.json from the record.
func mirrorBytes(j state.Job) ([]byte, error) {
	doc := map[string]any{}
	for k, v := range j.Factory {
		doc[k] = v
	}
	// The record's own acceptance replaces any adopted claim.
	if j.Acceptance == contract.AcceptanceAccepted {
		for _, d := range readDecisions(j) {
			if d.Kind == kindAcceptance && d.Status == statusRecorded && !d.Stale && d.Receipt != nil && d.selected(effectAccept) {
				doc["acceptance"] = map[string]string{"revision": j.Attributes[attrDoneRevision], "at": d.Receipt.Timestamp,
					"actor": d.Receipt.Actor, "channel": d.Receipt.Channel, "decisionID": d.DecisionID}
			}
		}
	}
	// The shared mirror has no recipient. Answer content stays in the record.
	decisions := []decision{}
	for _, d := range readDecisions(j) {
		d.Answer = nil
		d.Advice, d.Response, d.PracticeProof, d.ReaskedBy = "", "", "", ""
		decisions = append(decisions, d)
	}
	hashes := j.Hashes
	if hashes == nil {
		hashes = map[string]string{}
	}
	doc["incarnation"], doc["revision"], doc["hashes"] = j.Incarnation, j.Revision, hashes
	doc["decisions"], doc["nextAction"] = decisions, j.NextAction
	var buf bytes.Buffer
	err := contract.Encode(&buf, doc)
	return buf.Bytes(), err
}

// Publication and Oracle replies hold the consent lock, whose waiters give up after 2s.
const consentMirrorWait = 500 * time.Millisecond

func (f *factoryRun) replaceMirror(j state.Job, path string, deadline time.Time) error {
	if err := f.jobWritable(j.ID); err != nil {
		return err
	}
	if _, err := f.readMirror(); err != nil {
		return err
	}
	data, err := mirrorBytes(j)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".job-*.tmp")
	if err != nil {
		return err
	}
	_, werr := tmp.Write(data)
	err = errors.Join(werr, tmp.Chmod(0o600), tmp.Sync(), tmp.Close())
	if err == nil {
		ctx := context.Background()
		if f.repo.check != nil {
			ctx = f.repo.check.ctx
		}
		err = filereplace.Replace(ctx, tmp.Name(), path, time.Until(deadline))
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
	}
	return err
}

// writeMirror atomically replaces job.json, then rewrites it if a concurrent
// writer committed meanwhile, so the last rename always shows the last commit.
func (f *factoryRun) writeMirror(j state.Job, wait time.Duration) (state.Job, error) {
	return f.reconcileMirror(j, wait, f.replaceMirror)
}

func (f *factoryRun) reconcileMirror(j state.Job, wait time.Duration, replace func(state.Job, string, time.Time) error) (state.Job, error) {
	path := f.mirrorPath()
	deadline := time.Now().Add(wait)
	for n := 0; n < 100; n++ {
		if cleaned(j) {
			return j, nil // its folder has left factory/jobs
		}
		err := f.privately(j, func() error { return replace(j, path, deadline) })
		if errors.Is(err, errArchived) {
			return j, nil // saved, and the record went to the archive with the job
		}
		if err != nil {
			return j, err
		}
		latest, err := f.store.GetJob(j.ID)
		if errors.Is(err, state.ErrNotFound) {
			return j, errDeleted
		}
		if err != nil {
			return j, err
		}
		if latest.Revision == j.Revision {
			return j, nil
		}
		j = latest
	}
	return j, errors.New("job.json kept changing")
}
