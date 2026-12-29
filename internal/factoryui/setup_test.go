package factoryui

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

const helloLine = `{"v":1,"type":"hello","ops":["setup.facts"],"package":"7.0.0","definitions":"` + defs + `"}` + "\n"
const defs = "5f1d3f2a0c7b4e1d9a8b7c6d5e4f30215f1d3f2a0c7b4e1d9a8b7c6d5e4f3021"

func setupFacts(root string) string {
	data, _ := json.Marshal(root)
	return `{"schema":1,"definitions":"` + defs + `","root":` + string(data) + `,"package":"7.0.0","installed":"7.0.0","type":"repo","mode":"project",
"selection":{"state":"ok","harnesses":["codex"],"exclude":[],"only":[]},
"files":{"missing":[],"undecided":[],"placeholders":[],"wrappers":[],"stale":[],"customized":[],"unchecked":[],"dangling":[]},
"guides":{"deploy":false,"design":[]},"notRelevant":[],"skills":[{"name":"x","path":".agents/skills/x/SKILL.md","scope":"project","sha256":null}],"commands":[],"factory":{"requested":false,"engine":"verified"},"hooks":{"requested":false,"opencode":null},
"global":null,"inputs":{"files":[],"dirs":[]}}`
}

// fakeParent answers with facts, or not at all.
type fakeParent struct {
	facts string
	who   engine.SetupHelper
	block chan struct{}
}

func (p *fakeParent) marks(context.Context) bool { return false }
func (p *fakeParent) setupMark(context.Context, setupMark) ([]byte, bool) {
	return nil, false
}
func (p *fakeParent) removes(context.Context) bool { return false }
func (p *fakeParent) setupRemove(context.Context, []engine.SetupTopicRef) ([]byte, *engine.SetupRemoval) {
	return nil, nil
}

func (p *fakeParent) helper(context.Context) engine.SetupHelper { return p.who }
func (p *fakeParent) setupFacts(ctx context.Context) []byte {
	if p.block != nil {
		p.block <- struct{}{}
		<-p.block
	}
	if p.facts == "" {
		return nil
	}
	return []byte(p.facts)
}

func report(t *testing.T, res response) (r engine.SetupReport) {
	t.Helper()
	if res.status != 200 || json.Unmarshal(res.body, &r) != nil {
		t.Fatalf("%d %s", res.status, res.body)
	}
	return r
}

func TestSetupRoutes(t *testing.T) {
	for _, launcher := range []bool{false, true} {
		r := newRig(t, launcher)
		write(t, filepath.Join(r.main, "AGENTS.md"), "# Demo\n")
		write(t, filepath.Join(r.main, ".toolkit-version"), "7.0.0\n")
		write(t, filepath.Join(r.main, ".nitm/manifest.json"), `{"harnesses":["codex"]}`)
		write(t, filepath.Join(r.main, ".agents/skills/x/SKILL.md"), "---\nname: x\ndescription: X.\n---\n")
		var list map[string]any
		if json.Unmarshal(r.do("GET", "/api/jobs", "", nil).body, &list) != nil || list["evals"] != true {
			t.Fatal("the app shows the tab for this")
		}
		if got := report(t, r.do("GET", "/api/evals", "", nil)); got.Setup != nil || got.CheckedOn != nil {
			t.Fatalf("%+v", got)
		}
		// Nobody to ask: unknown, never passed, and not kept.
		if got := report(t, r.do("POST", "/api/evals/check", "{}", nil)); got.Setup.Status != "unknown" || len(got.History) != 0 {
			t.Fatalf("%+v", got)
		}
		r.s.useParent(&fakeParent{setupFacts(r.main), engine.SetupHelper{Package: "7.0.0", Definitions: defs}, nil})
		if got := report(t, r.do("POST", "/api/evals/check", "{}", nil)); got.Setup.Status != "passed" || len(got.History) != 1 || got.Harness != "Codex" {
			t.Fatalf("%+v", got.Setup)
		}
		before := r.snapshot()
		if got := report(t, r.do("GET", "/api/evals", "", nil)); got.Setup.Status != "passed" || got.Setup.Stale {
			t.Fatalf("%+v", got.Setup)
		}
		r.unchanged(before)
		write(t, filepath.Join(r.main, "AGENTS.md"), "# Changed\n")
		if got := report(t, r.do("GET", "/api/evals", "", nil)); !got.Setup.Stale {
			t.Fatalf("%+v", got.Setup)
		}
	}
}

func TestSetupRoutesAreGuarded(t *testing.T) {
	r := newRig(t, false)
	for _, c := range [][2]string{{"GET", "/api/evals"}, {"POST", "/api/evals/check"}} {
		body := map[string]string{"POST": "{}"}[c[0]]
		r.want(r.do(c[0], c[1], body, func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")
		r.want(r.do(c[0], c[1], body, func(q *http.Request) { q.Header.Set("Origin", "http://evil.invalid") }), 403, "forbidden")
		r.want(r.do(c[0], c[1], body, func(q *http.Request) { q.Host = "evil.invalid" }), 403, "forbidden")
		r.want(r.do(map[string]string{"GET": "POST", "POST": "GET"}[c[0]], c[1], "", nil), 405, "method")
		if c[0] == "GET" {
			continue
		}
		r.want(r.do(c[0], c[1], body, func(q *http.Request) { q.Header.Del("Origin") }), 403, "forbidden")
		r.want(r.do(c[0], c[1], body, func(q *http.Request) { q.Header.Set("Content-Type", "text/plain") }), 415, "media_type")
		for _, bad := range []string{`[]`, `{"root":"/etc"}`, `{}{}`, `null`} {
			r.want(r.do(c[0], c[1], bad, nil), 400, "invalid_request")
		}
		r.want(r.do(c[0], c[1], `{"a":"`+strings.Repeat("x", 300)+`"}`, nil), 413, "too_large")
	}
	r.want(r.do("GET", "/api/evals/other", "", nil), 404, "not_found")

	p := &fakeParent{block: make(chan struct{})}
	r.s.useParent(p)
	done := make(chan response, 1)
	go func() { done <- r.do("POST", "/api/evals/check", "{}", nil) }()
	<-p.block
	r.want(r.do("POST", "/api/evals/check", "{}", nil), 409, "busy")
	p.block <- struct{}{}
	r.want(<-done, 200, "")
}

// asker is a server that only asks its parent.
type asker struct {
	procStub
	parent setupParent
}

func (a *asker) useParent(p setupParent) { a.parent = p }

func startAsker(t *testing.T, launcher bool) (*asker, procRun) {
	t.Helper()
	root, _ := prefsGit(t)
	a := &asker{}
	p := procStart(t, root, launcher, func(string, string, bool) (uiServer, error) { return a, nil })
	procLine(t, p.lines)
	return a, p
}

func (a *asker) ask() chan string {
	out := make(chan string, 1)
	go func() { out <- string(a.parent.setupFacts(context.Background())) }()
	return out
}

func hello(t *testing.T, a *asker, p procRun) {
	t.Helper()
	io.WriteString(p.in, helloLine)
	for range 200 {
		if a.parent.helper(context.Background()).Definitions == defs {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("hello was not heard")
}

func got(t *testing.T, answer chan string) string {
	t.Helper()
	select {
	case s := <-answer:
		return s
	case <-time.After(5 * time.Second):
		t.Fatal("no answer")
		return ""
	}
}

func TestProcessAsksItsParent(t *testing.T) {
	for _, launcher := range []bool{false, true} {
		a, p := startAsker(t, launcher)
		hello(t, a, p)
		answer := a.ask()
		ask := procLine(t, p.lines)
		if ask.Type != "request" || ask.Op != "setup.facts" || !hexID.MatchString(ask.ID) || ask.Token+ask.URL+ask.Origin != "" {
			t.Fatalf("%+v", ask)
		}
		facts := `{"definitions":"` + defs + `","package":"7.0.0","pad":"` + strings.Repeat("x", 900<<10) + `"}`
		reply := func(id, tail string) { io.WriteString(p.in, `{"v":1,"type":"reply","id":"`+id+`",`+tail+"}\n") }
		reply(strings.Repeat("0", 32), `"ok":true,"facts":{"definitions":"x"}`) // not what was asked
		if !launcher {
			io.WriteString(p.in, "renew\n")
			if line := procLine(t, p.lines); line.Type != "link" {
				t.Fatalf("%+v", line)
			}
		}
		reply(ask.ID, `"ok":true,"facts":`+facts)
		if got(t, answer) != facts {
			t.Fatal("other facts")
		}
		reply(ask.ID, `"ok":true,"facts":`+facts) // late: ignored
		for _, tail := range []string{`"ok":false,"code":"failed"`, `"ok":true`, `"ok":true,"facts":{"definitions":"` + strings.Repeat("0", 64) + `","package":"7.0.0"}`} {
			answer = a.ask()
			reply(procLine(t, p.lines).ID, tail)
			if s := got(t, answer); s != "" {
				t.Fatal(tail, s)
			}
		}
		// Stopping does not wait for an answer.
		answer = a.ask()
		procLine(t, p.lines)
		io.WriteString(p.in, "stop\n")
		if got(t, answer) != "" {
			t.Fatal("facts from nowhere")
		}
		if err := p.stopped(t); err != nil {
			t.Fatal(err)
		}
	}
}

func TestProcessGivesUpOnASilentParent(t *testing.T) {
	defer func(d time.Duration) { factsTimeout = d }(factsTimeout)
	factsTimeout = 50 * time.Millisecond
	a, p := startAsker(t, true)
	hello(t, a, p)
	answer := a.ask()
	procLine(t, p.lines)
	if got(t, answer) != "" {
		t.Fatal("facts from nowhere")
	}
	p.in.Close()
	if err := p.stopped(t); err != nil {
		t.Fatal(err)
	}
}

func TestProcessEndsOnABrokenLine(t *testing.T) {
	for name, line := range map[string]string{
		"not json":      "{nope\n",
		"wrong type":    `{"v":1,"type":3}` + "\n",
		"other version": `{"v":2,"type":"hello"}` + "\n",
		"over 1 MiB":    `{"v":1,"type":"reply","id":"` + strings.Repeat("x", engine.MaxSetupFacts) + `"}` + "\n",
	} {
		t.Run(name, func(t *testing.T) {
			_, p := startAsker(t, true)
			go io.WriteString(p.in, line)
			if err := p.stopped(t); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// stuckWriter is a parent that stopped reading.
type stuckWriter struct{ free chan struct{} }

func (w *stuckWriter) Write(p []byte) (int, error) { <-w.free; return len(p), nil }

func TestPipeWritesEnd(t *testing.T) {
	defer func(d time.Duration) { writeTimeout = d }(writeTimeout)
	writeTimeout = 50 * time.Millisecond
	w := &stuckWriter{make(chan struct{})}
	defer close(w.free)
	p := newParentPipe(w)
	if p.receive([]byte(helloLine)) != nil {
		t.Fatal("hello")
	}
	done := make(chan string, 2)
	go func() { done <- string(p.setupFacts(context.Background())) }()
	go func() { _ = p.send(processLine{V: 1, Type: "link"}); done <- "" }()
	for range 2 {
		if got(t, done) != "" {
			t.Fatal("facts from nowhere")
		}
	}
	select {
	case <-p.broken:
	default:
		t.Fatal("the process must learn that its parent is stuck")
	}
}

// A parent that stops reading ends the process, renewals included.
func TestProcessEndsWhenItsParentStopsReading(t *testing.T) {
	defer func(d time.Duration) { writeTimeout = d }(writeTimeout)
	writeTimeout = 100 * time.Millisecond
	root, _ := prefsGit(t)
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- run(context.Background(), root, false, inR, outW, procOpen) }()
	if _, err := outR.Read(make([]byte, 4096)); err != nil {
		t.Fatal(err)
	}
	go io.WriteString(inW, "renew\n")
	defer inW.Close()
	defer outR.Close()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a stuck parent is a failure")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("still running")
	}
}

// A check can arrive before the parent's first line was read.
func TestProcessCheckWaitsForHello(t *testing.T) {
	facts := `{"definitions":"` + defs + `","package":"7.0.0"}`
	for i := range 60 {
		a, p := startAsker(t, i%2 == 0)
		answer := a.ask() // at once
		time.Sleep(time.Duration(i%6) * 5 * time.Millisecond)
		if i%2 == 1 { // nothing else waits for hello
			io.WriteString(p.in, "renew\n")
			if line := procLine(t, p.lines); line.Type != "link" {
				t.Fatalf("%+v", line)
			}
		}
		io.WriteString(p.in, helloLine)
		io.WriteString(p.in, `{"v":1,"type":"reply","id":"`+procLine(t, p.lines).ID+`","ok":true,"facts":`+facts+"}\n")
		if s := got(t, answer); s != facts {
			t.Fatal(i, s)
		}
		p.in.Close()
		if err := p.stopped(t); err != nil {
			t.Fatal(err)
		}
	}
}

func TestProcessWithoutHello(t *testing.T) {
	defer func(d time.Duration) { helloTimeout = d }(helloTimeout)
	helloTimeout = 150 * time.Millisecond
	a, p := startAsker(t, true)
	start := time.Now()
	if got(t, a.ask()) != "" {
		t.Fatal("facts from nowhere")
	}
	if took := time.Since(start); took < helloTimeout || took > 2*time.Second {
		t.Fatal(took)
	}
	start = time.Now()
	if got(t, a.ask()) != "" || time.Since(start) > helloTimeout/2 {
		t.Fatal("waited twice for a silent parent")
	}
	hello(t, a, p) // late is still heard
	answer := a.ask()
	if procLine(t, p.lines).Type != "request" {
		t.Fatal("not asked")
	}
	io.WriteString(p.in, "stop\n")
	got(t, answer)
	if err := p.stopped(t); err != nil {
		t.Fatal(err)
	}
	helloTimeout = time.Minute
	a, p = startAsker(t, true)
	answer = a.ask()
	io.WriteString(p.in, "stop\n") // while a check waits for hello
	if err := p.stopped(t); err != nil || got(t, answer) != "" {
		t.Fatal(err)
	}
}

// Sample screens belong to the preview wrapper: the app serves only the real
// exercise picker and this checkout's runs. A check without facts claims no date.
func TestSetupServesNoSamples(t *testing.T) {
	r := newRig(t, false)
	for _, path := range []string{"/preview/evals-gaps", "/preview/evals-results", "/preview-label.js", "/preview-mode"} {
		if got := r.do("GET", path, "", nil); got.status != 404 {
			t.Fatal(path, got.status)
		}
	}
	r.s.useParent(&fakeParent{setupFacts(r.main), engine.SetupHelper{Package: "7.0.0", Definitions: defs}, nil})
	r.do("POST", "/api/evals/check", "{}", nil)
	r.s.useParent(&fakeParent{})
	if got := report(t, r.do("POST", "/api/evals/check", "{}", nil)); got.CheckedOn != nil || got.Version != "" || len(got.History) != 1 {
		t.Fatalf("an earlier check's date on this one: %+v", got)
	}
	res := r.do("GET", "/api/evals", "", nil)
	var got evalsReport
	if res.status != 200 || json.Unmarshal(res.body, &got) != nil || got.Practice == nil || len(got.Practice) != 0 {
		t.Fatalf("%d %s", res.status, res.body)
	}
	catalog, err := engine.ReadExercises(r.main, "")
	if err != nil {
		t.Fatal(err)
	}
	if got.Picker == nil || got.Picker.Tier != 0 || !reflect.DeepEqual(got.Picker.Levels, catalog.Levels) {
		t.Fatalf("not the product picker: %+v", got.Picker)
	}
	status := "linux_only"
	if runtime.GOOS == "linux" {
		status = "ready"
		if !strings.Contains(got.Picker.Unsupported, "this part of the toolkit is missing") {
			t.Fatalf("missing practice helper not reported: %+v", got.Picker)
		}
	} else if got.Picker.Unsupported != "" {
		t.Fatalf("not a Linux safety check: %+v", got.Picker)
	}
	if got.Exercise == nil || got.Exercise.Status != status || got.Exercise.Current != nil {
		t.Fatalf("unexpected exercise state: %+v", got.Exercise)
	}
}
