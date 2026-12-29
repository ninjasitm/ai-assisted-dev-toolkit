package factoryui

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/secrettext"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	maxAnswerBytes     = 32 << 10
	maxPreferenceBytes = 4 << 10
	maxFileBytes       = 4 << 20
	maxSelected        = 16
)

var errGitUnavailable = apiError{http.StatusServiceUnavailable, "git_unavailable", engine.ErrGitUnavailable.Error()}

var (
	hexID   = regexp.MustCompile(`^[0-9a-f]{32}$`)
	fileID  = regexp.MustCompile(`^att_[0-9a-f]{16}$`)
	digest  = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	shortID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
)

func readBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	var large *http.MaxBytesError
	switch {
	case errors.As(err, &large):
		fail(w, errTooLarge)
	case err != nil:
		fail(w, errInvalid)
	default:
		r.Body = io.NopCloser(bytes.NewReader(data))
		return data, true
	}
	return nil, false
}

// object decodes one UTF-8 JSON object with no repeated key at any depth, no
// trailing data and no key outside keys. Keys match exactly, case included.
func object(data []byte, keys ...string) (map[string]any, bool) {
	if !utf8.Valid(data) {
		return nil, false
	}
	d := json.NewDecoder(bytes.NewReader(data))
	v, err := value(d, 0)
	if _, end := d.Token(); err != nil || end != io.EOF {
		return nil, false
	}
	m, ok := v.(map[string]any)
	return m, ok && only(m, keys...)
}

func only(m map[string]any, keys ...string) bool {
	for k := range m {
		if !slices.Contains(keys, k) {
			return false
		}
	}
	return true
}

func value(d *json.Decoder, depth int) (any, error) {
	t, err := d.Token()
	if err != nil {
		return nil, err
	}
	open, ok := t.(json.Delim)
	if !ok {
		return t, nil
	}
	if depth > 4 {
		return nil, errors.New("too deep")
	}
	m, list := map[string]any{}, []any{}
	for d.More() {
		key := ""
		if open == '{' {
			t, err := d.Token()
			if err != nil {
				return nil, err
			}
			key, _ = t.(string)
			if _, seen := m[key]; seen {
				return nil, errors.New("repeated key")
			}
		}
		v, err := value(d, depth+1)
		if err != nil {
			return nil, err
		}
		if open == '{' {
			m[key] = v
		} else {
			list = append(list, v)
		}
	}
	if _, err := d.Token(); err != nil {
		return nil, err
	}
	if open == '{' {
		return m, nil
	}
	return list, nil
}

// place is where jobs are read: the project, or the folder of an exercise.
type place struct {
	root string
	read func() (engine.FactoryView, error)
}

func (s *server) project() place { return place{s.root, s.read} }

// view reads the repository. It writes nothing.
func (s *server) view(w http.ResponseWriter, at place) (engine.FactoryView, bool) {
	v, err := at.read()
	switch {
	case errors.Is(err, engine.ErrGitUnavailable):
		fail(w, errGitUnavailable)
	case err != nil:
		fail(w, errUnavailable)
	}
	return v, err == nil
}

func (s *server) sendView(w http.ResponseWriter, v any) {
	data, err := json.Marshal(v)
	switch {
	case err != nil:
		fail(w, errInternal)
	case len(data) > s.maxView:
		fail(w, errViewLarge)
	default:
		sendBytes(w, 200, "application/json", data)
	}
}

// jobs is the whole view without the subjects, which the detail carries.
func (s *server) jobs(w http.ResponseWriter) {
	v, ok := s.view(w, s.project())
	if !ok {
		return
	}
	data, err := json.Marshal(v)
	var out map[string]any
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if err != nil || d.Decode(&out) != nil {
		fail(w, errInternal)
		return
	}
	jobs, _ := out["jobs"].([]any)
	for _, j := range jobs {
		job, _ := j.(map[string]any)
		pending, _ := job["pending"].([]any)
		for _, p := range pending {
			if p, ok := p.(map[string]any); ok {
				delete(p, "subject")
			}
		}
	}
	// The app shows its Analytics tab for this.
	out["analytics"] = true
	out["evals"] = true
	s.sendView(w, out)
}

// analyticsError preserves actionable causes without exposing private paths or credentials.
func analyticsError(err error) apiError {
	switch {
	case errors.Is(err, state.ErrBusy), errors.Is(err, context.DeadlineExceeded):
		return apiError{503, "analytics_not_ready", "Analytics is getting ready."}
	case errors.Is(err, fs.ErrPermission):
		return apiError{403, "analytics_permission", "Analytics cannot access its files. Check their permissions, then try again."}
	case errors.Is(err, syscall.ENOSPC), errors.Is(err, state.ErrFull):
		return apiError{507, "analytics_disk_full", "Analytics has no space. Free space, then try again."}
	case errors.Is(err, state.ErrUnsafePath):
		return apiError{409, "analytics_unsafe", "The Analytics folder is missing or unsafe. Check the folder, then try again."}
	case errors.Is(err, state.ErrCorrupt), errors.Is(err, state.ErrAnalyticsLost):
		return apiError{409, "analytics_settings", "Analytics settings could not be read. Check the settings, then try again."}
	case errors.Is(err, fs.ErrNotExist):
		return apiError{409, "analytics_unsafe", "The Analytics folder is missing or unsafe. Check the folder, then try again."}
	default:
		message := err.Error()
		if secrettext.MatchString(message) || strings.ContainsAny(message, "/\\") {
			message = "Details withheld to protect private information."
		} else if len(message) > 200 {
			message = message[:200]
		}
		return apiError{500, "analytics_unknown", "Analytics failed: " + message}
	}
}

func unfinishedErase(value map[string]any) apiError {
	message := "An earlier erase could not finish, so Analytics stays off until the remaining data is removed."
	if paths, ok := value["left"].([]string); ok {
		for _, name := range paths {
			if strings.HasPrefix(name, "analytics/") && !strings.Contains(name, "..") && !strings.ContainsAny(name, "\\\r\n") && !secrettext.MatchString(name) {
				message += " Remaining: " + name + "."
				if len(message) > 1500 {
					break
				}
			}
		}
	}
	return apiError{409, "analytics_erase_unfinished", message}
}

// reportTime is what a report may read before it answers with what it has.
const reportTime = 5 * time.Second

var readAnalyticsUI = engine.ReadAnalyticsUI

// analytics is one period's numbers. It changes no job.
func (s *server) analytics(ctx context.Context, w http.ResponseWriter, span, end string) {
	ctx, cancel := context.WithTimeout(ctx, reportTime)
	defer cancel()
	report, err := readAnalyticsUI(ctx, s.root, "", span, end)
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	switch {
	case errors.Is(err, engine.ErrReportRange):
		fail(w, errInvalid)
	case err != nil:
		fail(w, analyticsError(err))
	default:
		s.sendView(w, report)
	}
}

// find returns one job of a fresh read.
func (s *server) find(w http.ResponseWriter, at place, id string) (engine.JobView, bool) {
	if !state.ValidJobID(id) {
		fail(w, errInvalid)
		return engine.JobView{}, false
	}
	v, ok := s.view(w, at)
	if !ok {
		return engine.JobView{}, false
	}
	n := slices.IndexFunc(v.Jobs, func(j engine.JobView) bool { return j.ID == id })
	if n < 0 {
		fail(w, errNotFound)
		return engine.JobView{}, false
	}
	return v.Jobs[n], true
}

func (s *server) job(w http.ResponseWriter, at place, id string) {
	if j, ok := s.find(w, at, id); ok {
		s.sendView(w, j)
	}
}

// current is the job named by the path, only while it is the incarnation the
// caller was shown.
func (s *server) current(w http.ResponseWriter, r *http.Request, at place, id string) (engine.JobView, bool) {
	sent := r.Header.Values("X-Factory-Incarnation")
	if len(sent) != 1 || !hexID.MatchString(sent[0]) {
		fail(w, errInvalid)
		return engine.JobView{}, false
	}
	j, ok := s.find(w, at, id)
	if ok && j.Incarnation != sent[0] {
		fail(w, errChanged)
		return j, false
	}
	return j, ok
}

func (s *server) artifact(w http.ResponseWriter, r *http.Request, at place, job, id string) {
	if !fileID.MatchString(id) {
		fail(w, errInvalid)
		return
	}
	j, ok := s.current(w, r, at, job)
	if !ok {
		return
	}
	if !slices.ContainsFunc(j.Artifacts, func(a engine.ArtifactView) bool { return a.ID == id && a.Available }) {
		fail(w, errNotFound)
		return
	}
	data, err := engine.ReadFactoryArtifact(at.root, "", job, id)
	s.sendFile(w, r, at, job, data, err)
}

func (s *server) input(w http.ResponseWriter, r *http.Request, at place, job, decision, id string) {
	if !hexID.MatchString(decision) || !fileID.MatchString(id) {
		fail(w, errInvalid)
		return
	}
	j, ok := s.current(w, r, at, job)
	if !ok {
		return
	}
	listed := false
	for _, p := range j.Pending {
		for _, in := range p.Inputs {
			listed = listed || p.DecisionID == decision && in.ID == id
		}
	}
	if !listed {
		fail(w, errNotFound)
		return
	}
	// Serves only while the bytes still match what the decision binds.
	data, err := engine.ReadFactoryAttachment(at.root, "", job, decision, id)
	s.sendFile(w, r, at, job, data, err)
}

// sendFile sends bytes read for job, unless the job was replaced meanwhile.
// They are never served as anything a browser would render.
func (s *server) sendFile(w http.ResponseWriter, r *http.Request, at place, job string, data []byte, err error) {
	if errors.Is(err, engine.ErrGitUnavailable) {
		fail(w, errGitUnavailable)
		return
	}
	if _, ok := s.current(w, r, at, job); !ok {
		return
	}
	switch {
	case err != nil:
		fail(w, errNotFound)
	case len(data) > maxFileBytes:
		fail(w, errTooLarge)
	default:
		sendBytes(w, 200, "application/octet-stream", data)
	}
}

type answerRequest struct {
	SchemaVersion int    `json:"schemaVersion"`
	Op            string `json:"op"`
	Job           string `json:"job"`
	Incarnation   string `json:"incarnation"`
	DecisionID    string `json:"decisionID"`
	ViewedDigest  string `json:"viewedDigest"`
	ReplyID       string `json:"replyID"`
	Answer        *struct {
		Selected []string `json:"selected,omitempty"`
		Feedback string   `json:"feedback,omitempty"`
	} `json:"answer,omitempty"`
	// Repair, instead of an answer, sends the agent the text viewedDigest names.
	Repair bool `json:"repair,omitempty"`
}

// parseAnswer accepts only the fields a person's answer has; the operation is
// set here, never by the request.
func parseAnswer(data []byte) (req answerRequest, ok bool) {
	body, ok := object(data, answerFields...)
	if !ok {
		return req, false
	}
	return readAnswer(body)
}

var answerFields = []string{"job", "incarnation", "decisionID", "viewedDigest", "replyID", "answer", "repair"}

func readAnswer(body map[string]any) (req answerRequest, ok bool) {
	req.SchemaVersion, req.Op = contract.SchemaVersion, "answer"
	for _, f := range []struct {
		key   string
		to    *string
		valid func(string) bool
	}{{"job", &req.Job, state.ValidJobID}, {"incarnation", &req.Incarnation, hexID.MatchString},
		{"decisionID", &req.DecisionID, hexID.MatchString}, {"viewedDigest", &req.ViewedDigest, digest.MatchString},
		{"replyID", &req.ReplyID, shortID.MatchString}} {
		v, isText := body[f.key].(string)
		if !isText || !f.valid(v) {
			return req, false
		}
		*f.to = v
	}
	if repair, present := body["repair"]; present {
		_, both := body["answer"]
		req.Repair = repair == true
		return req, req.Repair && !both
	}
	req.Answer = &struct {
		Selected []string `json:"selected,omitempty"`
		Feedback string   `json:"feedback,omitempty"`
	}{}
	answer, ok := body["answer"].(map[string]any)
	if !ok || !only(answer, "selected", "feedback") {
		return req, false
	}
	if v, present := answer["feedback"]; present {
		if req.Answer.Feedback, ok = v.(string); !ok {
			return req, false
		}
	}
	if v, present := answer["selected"]; present {
		list, isList := v.([]any)
		if !isList || len(list) > maxSelected {
			return req, false
		}
		for _, item := range list {
			id, isText := item.(string)
			if !isText || !shortID.MatchString(id) {
				return req, false
			}
			req.Answer.Selected = append(req.Answer.Selected, id)
		}
	}
	return req, true
}

// answer records one reply as the local browser's and returns its receipt.
func (s *server) answer(ctx context.Context, w http.ResponseWriter, data []byte) {
	req, ok := parseAnswer(data)
	if !ok {
		fail(w, errInvalid)
		return
	}
	data, err := json.Marshal(req)
	if err != nil {
		fail(w, errInternal)
		return
	}
	result, _, err := engine.AnswerFromBrowser(ctx, s.root, "", data)
	if err != nil {
		fail(w, errInternal)
		return
	}
	sendReceipt(w, result)
}

func sendReceipt(w http.ResponseWriter, result any) {
	// Only the receipt and the stable code leave the engine's result.
	var out struct {
		Code  string         `json:"code"`
		Reply map[string]any `json:"reply"`
	}
	if data, err := json.Marshal(result); err != nil || json.Unmarshal(data, &out) != nil {
		fail(w, errInternal)
		return
	}
	switch out.Reply["outcome"] {
	case "recorded", "feedback":
		send(w, 200, out.Reply)
	case "rejected":
		send(w, 422, out.Reply)
	case "superseded":
		send(w, 409, out.Reply)
	default:
		fail(w, answerError(out.Code))
	}
}

// answerError maps an engine code that came without a receipt.
func answerError(code string) apiError {
	switch code {
	case "git_unavailable":
		return errGitUnavailable
	case "invalid_request":
		return errInvalid
	case "job_not_found", "adopt_required", "not_toolkit_7", "not_a_factory_job":
		return errNotFound
	case "job_archived", "stale_incarnation":
		return errChanged
	case "revision_conflict", "job_file_conflict", "job_file_unsafe", "job_file_unreadable",
		"record_corrupt", "state_unsafe", "not_a_repository":
		return errUnavailable
	}
	return errInternal
}
