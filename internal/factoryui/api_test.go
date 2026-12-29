package factoryui

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

func (r *rig) fields(replyID, selected string) map[string]any {
	return map[string]any{"job": testJob, "incarnation": r.incarnation, "decisionID": r.decisionID,
		"viewedDigest": r.digest, "replyID": replyID,
		"answer": map[string]any{"selected": []string{selected}, "feedback": ""}}
}

func encode(v any) string {
	data, _ := json.Marshal(v)
	return string(data)
}

func (r *rig) answer(replyID, selected string) string { return encode(r.fields(replyID, selected)) }

func (r *rig) job() engine.JobView {
	r.t.Helper()
	res := r.do("GET", "/api/jobs/"+testJob, "", nil)
	r.want(res, 200, "")
	var job engine.JobView
	if err := json.Unmarshal(res.body, &job); err != nil {
		r.t.Fatal(err)
	}
	return job
}

func TestViewingChangesNothing(t *testing.T) {
	r := newRig(t, false)
	write(t, filepath.Join(r.main, "factory/jobs/002-old/job.json"), `{"id":"002-old"}`)
	before := r.snapshot()

	res := r.do("GET", "/api/jobs", "", nil)
	r.want(res, 200, "")
	var list map[string]any
	if err := json.Unmarshal(res.body, &list); err != nil {
		t.Fatal(err)
	}
	pending := list["jobs"].([]any)[0].(map[string]any)["pending"].([]any)[0].(map[string]any)
	if _, ok := pending["subject"]; ok || pending["decisionID"] != r.decisionID || len(list["unadopted"].([]any)) != 1 {
		t.Fatalf("%s", res.body)
	}
	if res.header.Get("Content-Type") != "application/json" || res.header.Get("Cache-Control") != "no-store" {
		t.Fatal(res.header)
	}

	job := r.job()
	if job.Incarnation != r.incarnation || !strings.Contains(job.Pending[0].Subject, "<script>x</script>") {
		t.Fatalf("%+v", job)
	}
	want, err := engine.ReadFactory(r.main, "")
	if err != nil || encode(want.Jobs[0]) != encode(job) {
		t.Fatalf("detail differs from the engine: %v", err)
	}
	for _, in := range job.Pending[0].Inputs {
		res := r.do("GET", "/api/jobs/"+testJob+"/decisions/"+r.decisionID+"/inputs/"+in.ID, "", nil)
		r.want(res, 200, "")
		data, _ := os.ReadFile(filepath.Join(r.main, in.Name))
		if string(res.body) != string(data) || res.header.Get("Content-Type") != "application/octet-stream" {
			t.Fatalf("%s: %q", in.Name, res.body)
		}
	}
	served := 0
	for _, a := range job.Artifacts {
		if a.Available {
			res := r.do("GET", "/api/jobs/"+testJob+"/artifacts/"+a.ID, "", nil)
			r.want(res, 200, "")
			if res.header.Get("Content-Type") != "application/octet-stream" || res.header.Get("X-Content-Type-Options") != "nosniff" {
				t.Fatal(res.header)
			}
			served++
		}
	}
	if served < 3 {
		t.Fatal(job.Artifacts)
	}
	r.want(r.do("GET", "/health", "", nil), 200, "")
	r.want(r.do("GET", "/", "", nil), 200, "")
	r.want(r.do("GET", "/api/preferences", "", nil), 200, "")
	r.unchanged(before)
}

func TestNoRecordStaysAbsent(t *testing.T) {
	r := &rig{t: t}
	r.base, r.main = repository(t)
	r.serve(false)
	before := r.snapshot()
	res := r.do("GET", "/api/jobs", "", nil)
	r.want(res, 200, "")
	if !strings.Contains(string(res.body), `"jobs":[]`) {
		t.Fatalf("%s", res.body)
	}
	r.want(r.do("GET", "/api/jobs/"+testJob, "", nil), 404, "not_found")
	r.unchanged(before)
}

func TestFileRequests(t *testing.T) {
	r := newRig(t, false)
	job := r.job()
	artifact := "/api/jobs/" + testJob + "/artifacts/" + job.Artifacts[0].ID
	input := "/api/jobs/" + testJob + "/decisions/" + r.decisionID + "/inputs/" + job.Pending[0].Inputs[0].ID
	none := "att_0000000000000000"
	for _, target := range []string{artifact, input} {
		r.want(r.do("GET", target, "", func(q *http.Request) { q.Header.Del("X-Factory-Incarnation") }), 400, "invalid_request")
		r.want(r.do("GET", target, "", func(q *http.Request) { q.Header.Set("X-Factory-Incarnation", "zz") }), 400, "invalid_request")
		r.want(r.do("GET", target, "", func(q *http.Request) { q.Header.Add("X-Factory-Incarnation", r.incarnation) }), 400, "invalid_request")
		r.want(r.do("GET", target, "", func(q *http.Request) { q.Header.Set("X-Factory-Incarnation", strings.Repeat("0", 32)) }), 409, "changed")
		r.want(r.do("GET", target[:strings.LastIndex(target, "/")+1]+none, "", nil), 404, "not_found")
		r.want(r.do("GET", target[:strings.LastIndex(target, "/")+1]+"spec.md", "", nil), 400, "invalid_request")
		r.want(r.do("GET", strings.Replace(target, testJob, "999-none", 1), "", nil), 404, "not_found")
		r.want(r.do("POST", target, `{}`, nil), 405, "method")
	}
	r.want(r.do("GET", strings.Replace(input, r.decisionID, strings.Repeat("0", 32), 1), "", nil), 404, "not_found")
	r.want(r.do("GET", strings.Replace(input, r.decisionID, "nope", 1), "", nil), 400, "invalid_request")

	// The job is replaced while the file is being read: the bytes are dropped.
	read, reads := r.s.read, 0
	r.s.read = func() (engine.FactoryView, error) {
		v, err := read()
		if reads++; reads == 2 && len(v.Jobs) > 0 {
			v.Jobs[0].Incarnation = strings.Repeat("1", 32)
		}
		return v, err
	}
	res := r.do("GET", artifact, "", nil)
	r.want(res, 409, "changed")
	r.s.read = read

	// A changed required file is no longer served.
	write(t, filepath.Join(r.main, "docs/f/a.png"), "other")
	r.want(r.do("GET", input, "", nil), 404, "not_found")
	if job = r.job(); len(job.Blocked) != 1 || job.Blocked[0].Repair == "" {
		t.Fatalf("%+v", job)
	}
}

func TestLoadFailuresAndCaps(t *testing.T) {
	r := newRig(t, false)
	r.s.maxView = 64
	for _, target := range []string{"/api/jobs", "/api/jobs/" + testJob} {
		res := r.do("GET", target, "", nil)
		r.want(res, 413, "too_large")
		if !strings.Contains(string(res.body), "prune") {
			t.Fatalf("%s", res.body)
		}
	}
	r.s.read = func() (engine.FactoryView, error) { return engine.FactoryView{}, errors.New("secret " + r.base) }
	r.want(r.do("GET", "/api/jobs", "", nil), 503, "unavailable")
	r.s.read = func() (engine.FactoryView, error) { panic(r.base) }
	r.want(r.do("GET", "/api/jobs", "", nil), 500, "internal")
}

type receipt struct {
	ReplyID, DecisionID, Actor, Channel, Timestamp, Outcome, Reason string
}

func (r *rig) receipt(body string, status int, outcome, reason string) receipt {
	r.t.Helper()
	res := r.do("POST", "/api/answer", body, nil)
	var out receipt
	if err := json.Unmarshal(res.body, &out); err != nil || res.status != status || out.Outcome != outcome || out.Reason != reason || len(res.body) > 4096 {
		r.t.Fatalf("want %d %s/%s, got %d %s", status, outcome, reason, res.status, res.body)
	}
	return out
}

func TestAnswerIsRecordedOnceAndReplays(t *testing.T) {
	r := newRig(t, false)
	body := r.answer("ui-1", "approve")
	first := r.receipt(body, 200, "recorded", "")
	if first.Channel != "local-browser" || first.Actor != "local-browser" || first.Timestamp == "" {
		t.Fatalf("%+v", first)
	}
	if again := r.receipt(body, 200, "recorded", ""); again != first {
		t.Fatalf("%+v %+v", first, again)
	}
	// The same ID with another payload is refused.
	r.receipt(r.answer("ui-1", "changes"), 422, "rejected", "invalid_answer")
	r.receipt(r.answer("ui-2", "approve"), 409, "superseded", "already_decided")
	if history := r.job().History; len(history) != 1 || history[0].Delivery != "saved" || history[0].Channel != "local-browser" {
		t.Fatalf("%+v", history)
	}
}

func TestAnswerRefusals(t *testing.T) {
	r := newRig(t, false)
	with := func(replyID, key string, value any) string {
		f := r.fields(replyID, "approve")
		f[key] = value
		return encode(f)
	}
	r.receipt(with("a", "viewedDigest", "sha256:"+strings.Repeat("0", 64)), 409, "superseded", "changed_subject")
	r.receipt(with("b", "incarnation", strings.Repeat("0", 32)), 409, "superseded", "changed_subject")
	r.receipt(with("c", "decisionID", strings.Repeat("0", 32)), 422, "rejected", "invalid_answer")
	r.receipt(r.answer("d", "nope"), 422, "rejected", "invalid_answer")
	r.receipt(with("e", "answer", map[string]any{}), 422, "rejected", "invalid_answer")
	r.receipt(with("f", "answer", map[string]any{"selected": []string{"changes"}, "feedback": " "}), 422, "rejected", "invalid_answer")
	r.receipt(with("g", "answer", map[string]any{"feedback": strings.Repeat("é", 2049)}), 422, "rejected", "invalid_answer")
	r.want(r.do("POST", "/api/answer", with("h", "job", "999-none"), nil), 404, "not_found")
	if len(r.job().Pending) != 1 {
		t.Fatal("a refusal consumed the decision")
	}
	out := r.receipt(with("i", "answer", map[string]any{"feedback": "why <b>&?"}), 200, "feedback", "")
	if h := r.job().History; out.ReplyID != "i" || len(h) != 1 || h[0].Feedback != "why <b>&?" {
		t.Fatalf("%+v", h)
	}
}

func TestAnswerToChangedSubject(t *testing.T) {
	r := newRig(t, false)
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	r.receipt(r.answer("a", "approve"), 409, "superseded", "changed_subject")
}

func TestAnswerInputIsStrict(t *testing.T) {
	r := newRig(t, false)
	before := r.snapshot()
	good := r.answer("ui-1", "approve")
	bad := []string{"", "[]", "null", "{}", good + "{}", good[:len(good)-1],
		strings.Replace(good, `"job":`, `"Job":`, 1),
		strings.Replace(good, `"job":`, `"job":"001-demo","job":`, 1),
		strings.Replace(good, `"feedback":""`, `"feedback":"","feedback":""`, 1),
		strings.Replace(good, `"feedback":""`, `"feedback":"","extra":1`, 1),
		strings.Replace(good, `"feedback":""`, `"feedback":null`, 1),
		strings.Replace(good, `"feedback":""`, "\"feedback\":\"\xff\"", 1),
		strings.Replace(good, `"approve"`, `1`, 1),
		strings.Replace(good, `{`, `{"op":"publish",`, 1),
		strings.Replace(good, `{`, `{"schemaVersion":1,`, 1),
		strings.Replace(good, testJob, "../x", 1),
		strings.Replace(good, r.incarnation, "short", 1),
		strings.Replace(good, r.decisionID, "../x", 1),
		strings.Replace(good, r.digest, "sha256:zz", 1),
		strings.Replace(good, "ui-1", "has space", 1),
		strings.Replace(good, `["approve"]`, `["approve","a b"]`, 1),
		strings.Replace(good, `["approve"]`, `[`+strings.Repeat(`"a",`, 16)+`"a"]`, 1),
		strings.Repeat("[", 20000),
	}
	for _, key := range []string{"job", "incarnation", "decisionID", "viewedDigest", "replyID", "answer"} {
		f := r.fields("ui-1", "approve")
		delete(f, key)
		bad = append(bad, encode(f))
	}
	for _, body := range bad {
		r.want(r.do("POST", "/api/answer", body, nil), 400, "invalid_request")
	}
	r.want(r.do("POST", "/api/answer", good+strings.Repeat(" ", 32<<10), nil), 413, "too_large")
	r.want(r.do("POST", "/api/answer", good, func(q *http.Request) { q.Header.Set("Content-Type", "application/x-www-form-urlencoded") }), 415, "media_type")
	r.want(r.do("POST", "/api/answer", good, func(q *http.Request) { q.Header.Set("Content-Type", "application/json; charset=latin1") }), 415, "media_type")
	r.want(r.do("GET", "/api/answer", "", nil), 405, "method")
	r.unchanged(before)
	r.want(r.do("POST", "/api/answer", good, func(q *http.Request) { q.Header.Set("Content-Type", "application/json; charset=utf-8") }), 200, "")
}

func TestPathsAreStrict(t *testing.T) {
	r := newRig(t, false)
	for _, target := range []string{"/api/jobs?x=1", "/api/jobs?", "/api/jobs%2F" + testJob, "/api/%6Aobs", "/%2e%2e/"} {
		r.want(r.do("GET", target, "", nil), 400, "invalid_request")
	}
	for _, target := range []string{"/api/jobs/", "/api//jobs", "/api/jobs/" + testJob + "/", "/index.html", "//", "/app/", "/app",
		"/app/nothing.js", "/app/views/", "/web/index.html", "/app/../app.css", "/./health", "/favicon.ico", "/api", "/api/jobs/" + testJob + "/artifacts"} {
		res := r.do("GET", target, "", nil)
		r.want(res, 404, "not_found")
		if res.header.Get("Location") != "" {
			t.Fatal("redirect")
		}
	}
	r.want(r.do("GET", "/api/jobs/..", "", nil), 404, "not_found")
	r.want(r.do("GET", "/api/jobs/UPPER", "", nil), 400, "invalid_request")
	r.want(r.do("GET", "/api/jobs", "x", nil), 400, "invalid_request")
	r.want(r.do("HEAD", "/", "", nil), 405, "")
	r.want(r.do("DELETE", "/api/jobs", "", nil), 405, "method")
	r.want(r.do("GET", "/health", "", func(q *http.Request) { q.Header.Set("X-Big", strings.Repeat("a", 17<<10)) }), 413, "too_large")
}

func TestPreferencesSeam(t *testing.T) {
	r := newRig(t, false)
	var got []string
	r.s.preferences = func(w http.ResponseWriter, q *http.Request, main string) {
		body := make([]byte, 100)
		n, _ := q.Body.Read(body)
		got = append(got, q.Method+" "+main+" "+string(body[:n]))
	}
	r.want(r.do("GET", "/api/preferences", "", nil), 200, "")
	r.want(r.do("PUT", "/api/preferences", `{"theme":"dark"}`, nil), 200, "")
	r.want(r.do("POST", "/api/preferences", `{}`, nil), 405, "method")
	r.want(r.do("PUT", "/api/preferences", `{}`, func(q *http.Request) { q.Header.Del("Origin") }), 403, "forbidden")
	r.want(r.do("PUT", "/api/preferences", `{}`, func(q *http.Request) { q.Header.Set("Content-Type", "text/plain") }), 415, "media_type")
	r.want(r.do("PUT", "/api/preferences", strings.Repeat(" ", 4097), nil), 413, "too_large")
	if len(got) != 2 || got[1] != "PUT "+r.main+` {"theme":"dark"}` {
		t.Fatal(got)
	}
}

func TestPreferencesAreSaved(t *testing.T) {
	r := newRig(t, false)
	body := `{"theme":"dark","view":"board","showClosed":true,"fold":{"review":true}}`
	r.want(r.do("PUT", "/api/preferences", body, nil), 200, "")
	res := r.do("GET", "/api/preferences", "", nil)
	if res.status != 200 || string(res.body) != `{"writable":true,"preferences":{"theme":"dark","view":"board","showClosed":true,"collapsed":["review"],"needsView":"list"}}` {
		t.Fatalf("%d %s", res.status, res.body)
	}
}

func TestSendingARepair(t *testing.T) {
	r := newRig(t, false)
	job := r.job()
	file := job.Pending[0].FileRepairs[0]
	body := func(change func(map[string]any)) string {
		f := r.fields("s-1", "approve")
		delete(f, "answer")
		f["repair"], f["viewedDigest"] = true, file.Digest
		if change != nil {
			change(f)
		}
		return encode(f)
	}
	for name, change := range map[string]func(map[string]any){
		"with an answer": func(f map[string]any) { f["answer"] = map[string]any{"selected": []string{"approve"}} },
		"not true":       func(f map[string]any) { f["repair"] = false },
		"with its text":  func(f map[string]any) { f["repair"] = "do this" },
		"neither":        func(f map[string]any) { delete(f, "repair") },
	} {
		if got := r.do("POST", "/api/answer", body(change), nil); got.code() != "invalid_request" {
			t.Errorf("%s: %d %s", name, got.status, got.body)
		}
	}
	r.receipt(body(func(f map[string]any) { f["viewedDigest"] = r.digest }), 409, "superseded", "changed_subject")
	r.receipt(body(func(f map[string]any) { f["replyID"] = "s-2" }), 200, "feedback", "")
	r.receipt(body(func(f map[string]any) { f["replyID"] = "s-2" }), 200, "feedback", "")
	r.receipt(body(func(f map[string]any) { f["replyID"] = "s-3" }), 409, "superseded", "already_sent")
	if got := r.job(); got.Pending[0].FileRepairs[0].Status != "sent" || got.Stage != job.Stage {
		t.Fatalf("%+v", got)
	}
}
