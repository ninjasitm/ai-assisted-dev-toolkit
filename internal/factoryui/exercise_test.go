package factoryui

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

const (
	exID  = "0123456789abcdef0123456789abcdef"
	exKey = "sk-ant-NEVERSHOWN0123456789"
)

// practiceRig is a server whose engine and Node are played by the test. log is
// what was asked of either, in order.
type practiceRig struct {
	*rig
	mu        sync.Mutex
	log       []string
	sent      []string // everything that went to Node, as text
	events    []map[string]any
	ended     bool
	check     exerciseReply
	refuse    map[string]string // operation to the code it fails with
	hold      map[string]chan struct{}
	bindErr   error
	lookErr   error
	left      []string
	now       engine.ExerciseNow
	answered  string
	questions []engine.PracticeQuestion
}

func (p *practiceRig) note(what string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.log = append(p.log, what)
}

func (p *practiceRig) logged() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(p.log), func(s string) bool { return s == "exercise.events" || s == "Look" })
}

func (p *practiceRig) event(e map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.addEvent(e)
}

func (p *practiceRig) addEvent(e map[string]any) {
	if p.ended {
		return
	}
	e["n"] = len(p.events) + 1
	p.events = append(p.events, e)
	p.ended = e["type"] == "ended"
}

// The engine's part.
func (p *practiceRig) ID() string { return exID }
func (p *practiceRig) Prompt() engine.ExercisePrompt {
	return engine.ExercisePrompt{ID: "1a", Text: "Fix it."}
}
func (p *practiceRig) Project() string { return p.main }
func (p *practiceRig) State() string   { return "/state" }
func (p *practiceRig) Bind() error     { p.note("Bind"); return p.bindErr }
func (p *practiceRig) Finish() error   { p.note("Finish"); return nil }
func (p *practiceRig) Stop() error     { p.note("Stop"); return nil }
func (p *practiceRig) Left() []string  { return slices.Clone(p.left) }
func (p *practiceRig) Look() error {
	p.note("Look")
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.lookErr
}
func (p *practiceRig) Question(q engine.PracticeQuestion) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.questions = append(p.questions, q)
	return nil
}
func (p *practiceRig) UseCard(id string) (engine.ExerciseCard, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, c := range p.now.Cards {
		if c.ID == id {
			p.log = append(p.log, "UseCard")
			return c, nil
		}
	}
	return engine.ExerciseCard{}, engine.ErrExerciseCard
}
func (p *practiceRig) CardSent(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.log = append(p.log, "CardSent")
	p.now.Cards = slices.DeleteFunc(p.now.Cards, func(c engine.ExerciseCard) bool { return c.ID == id })
}
func (p *practiceRig) Now() (engine.ExerciseNow, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.now, nil
}
func (p *practiceRig) Answer(id string, data []byte) (any, contract.ExitCode, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.answered = id + string(data)
	return map[string]any{"code": "answered", "reply": map[string]any{"replyID": "ui-1", "outcome": "recorded"}}, 0, nil
}

// Node's part.
func (p *practiceRig) helper(context.Context) engine.SetupHelper { return engine.SetupHelper{} }
func (p *practiceRig) setupFacts(context.Context) []byte         { return nil }
func (p *practiceRig) removes(context.Context) bool              { return false }
func (p *practiceRig) setupRemove(context.Context, []engine.SetupTopicRef) ([]byte, *engine.SetupRemoval) {
	return nil, nil
}
func (p *practiceRig) practises(context.Context) bool { return true }
func (p *practiceRig) practise(ctx context.Context, op string, data any) exerciseReply {
	text, _ := json.Marshal(data)
	p.note(op)
	p.mu.Lock()
	p.sent = append(p.sent, op+string(text))
	hold, code := p.hold[op], p.refuse[op]
	p.mu.Unlock()
	if hold != nil {
		select {
		case <-hold:
		case <-ctx.Done():
			return exerciseReply{Code: codeNoAnswer}
		}
	}
	if code != "" {
		return exerciseReply{Code: code, Message: "no"}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	switch op {
	case opCheck:
		return p.check
	case opEvents:
		var in struct{ After int }
		_ = json.Unmarshal(text, &in)
		list, _ := json.Marshal(p.events[min(in.After, len(p.events)):])
		r := exerciseReply{OK: true, Next: len(p.events), Ended: p.ended}
		_ = json.Unmarshal(list, &r.Events)
		return r
	case opStop:
		reason := "stopped"
		if strings.Contains(string(text), `"finished":true`) {
			reason = "finished"
		}
		p.addEvent(map[string]any{"type": "ended", "reason": reason, "complete": true})
	}
	return exerciseReply{OK: true}
}

func newPractice(t *testing.T) *practiceRig {
	t.Helper()
	p := &practiceRig{rig: newRig(t, false), check: exerciseReply{OK: true, Key: true, Model: "claude"}, refuse: map[string]string{}, hold: map[string]chan struct{}{}}
	p.now = engine.ExerciseNow{State: "running", ID: exID, Tier: 1, Prompt: engine.ExerciseRequest{ID: "1a", Name: "Open", Text: "Fix it."}, Steps: []engine.ExerciseStep{}}
	p.s.useParent(p)
	p.s.practice.status = func() string { return "ready" }
	p.s.practice.every, p.s.practice.ending = 5*time.Millisecond, 5*time.Millisecond
	p.s.practice.begin = func(root string, in engine.ExerciseStart) (exercise, error) {
		p.note("StartExercise")
		return p, nil
	}
	return p
}

type shownRun struct {
	State    string
	ID       string
	Finish   bool
	Decision map[string]any
	Cards    []engine.ExerciseCard
	Chat     struct {
		Cursor   int
		Agent    string
		Messages []map[string]any
	}
}

func TestExercisePreparedCard(t *testing.T) {
	p := newPractice(t)
	const text = "Exclude cancelled orders for that date."
	p.start()
	p.running()
	p.mu.Lock()
	p.now.Cards = []engine.ExerciseCard{{ID: "status", Label: "Send status rule", Text: text, Question: "q1"}}
	p.mu.Unlock()
	card := `{"action":"card","id":"` + exID + `","card":"status"}`
	p.want(p.post(card), 409, "card_unavailable")
	p.event(map[string]any{"type": "question", "id": "q1", "fields": []any{map[string]any{"title": "Which status?", "custom": true}}})
	if got := p.news("0").Cards; len(got) != 1 || got[0].Question != "q1/0" || got[0].Text != text {
		t.Fatalf("preview: %+v", got)
	}
	p.want(p.post(strings.TrimSuffix(card, "}")+`,"text":"spoofed"}`), 400, "invalid_request")
	p.mu.Lock()
	before := strings.Join(p.sent, "\n")
	p.refuse[opReply] = "not_ready"
	p.mu.Unlock()
	if strings.Contains(before, text) || slices.Contains(p.logged(), "UseCard") {
		t.Fatal("the engine text left the server before consent")
	}
	p.want(p.post(card), 409, "not_ready")
	if slices.Contains(p.logged(), "CardSent") {
		t.Fatal("a refused reply was marked sent")
	}
	if got := p.news("0").Cards; len(got) != 1 {
		t.Fatalf("a refused card did not remain available: %+v", got)
	}
	p.mu.Lock()
	delete(p.refuse, opReply)
	p.mu.Unlock()
	p.report(p.post(card))
	if got := p.news("0").Cards; len(got) != 0 {
		t.Errorf("sent card remained available: %+v", got)
	}
	log := p.logged()
	if !slices.Contains(log, "CardSent") || slices.Index(log, "UseCard") >= slices.Index(log, opReply) {
		t.Fatalf("snapshot and send order: %v", log)
	}
	p.mu.Lock()
	sent := strings.Join(p.sent, "\n")
	p.mu.Unlock()
	if !strings.Contains(sent, `"answers":[{"text":"`+text+`"}]`) || strings.Contains(sent, "spoofed") {
		t.Fatalf("wrong reply: %s", sent)
	}
}

type shownReport struct {
	Picker *struct {
		Tier        int
		Unsupported string
		Levels      []struct{ Closed bool }
	}
	Exercise *struct {
		Status  string
		Key     bool
		Model   string
		Current *shownRun
	}
}

func (p *practiceRig) report(res response) (r shownReport) {
	p.t.Helper()
	if res.status != 200 || json.Unmarshal(res.body, &r) != nil {
		p.t.Fatalf("%d %s", res.status, res.body)
	}
	if strings.Contains(string(res.body), exKey) {
		p.t.Fatal("the key came back")
	}
	return r
}

func (p *practiceRig) post(body string) response {
	return p.do("POST", "/api/evals/exercise", body, nil)
}
func (p *practiceRig) start() shownReport {
	p.t.Helper()
	return p.report(p.post(`{"action":"start","tier":1,"prompt":"1a"}`))
}

func (p *practiceRig) news(after string) (run *shownRun) {
	p.t.Helper()
	res := p.do("GET", "/api/evals/exercise?after="+after, "", nil)
	var body struct{ Current *shownRun }
	if res.status != 200 || json.Unmarshal(res.body, &body) != nil {
		p.t.Fatalf("%d %s", res.status, res.body)
	}
	return body.Current
}

func (p *practiceRig) until(what string, ok func() bool) {
	p.t.Helper()
	for range 600 {
		if ok() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	p.t.Fatalf("waited for %s: %v", what, p.logged())
}

func (p *practiceRig) running() {
	p.t.Helper()
	p.until("exercise.start", func() bool {
		r := p.s.lastExercise()
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.started
	})
	p.event(map[string]any{"type": "started"})
}

func (p *practiceRig) over(last string) *shownRun {
	p.t.Helper()
	var run *shownRun
	p.until("the end", func() bool { run = p.news("0"); return run.State == "finished" })
	if !slices.Contains(p.logged(), last) {
		p.t.Fatalf("no %s: %v", last, p.logged())
	}
	return run
}

func words(run *shownRun) string {
	var all []string
	for _, m := range run.Chat.Messages {
		text, _ := m["text"].(string)
		all = append(all, text)
	}
	return strings.Join(all, "\n")
}

func TestExerciseOrderAndFinish(t *testing.T) {
	p := newPractice(t)
	before := p.do("GET", "/api/jobs", "", nil).body
	if r := p.report(p.do("GET", "/api/evals", "", nil)); r.Exercise == nil || r.Exercise.Status != "ready" || !r.Exercise.Key || r.Exercise.Model != "claude" ||
		r.Exercise.Current != nil || r.Picker.Tier != 0 || r.Picker.Unsupported != "" || slices.ContainsFunc(r.Picker.Levels, func(level struct{ Closed bool }) bool { return level.Closed }) {
		t.Fatalf("%+v %+v", r.Exercise, r.Picker)
	}
	r := p.report(p.post(`{"action":"start","tier":1,"prompt":"1a","key":"` + exKey + `"}`))
	if r.Exercise.Current == nil || r.Exercise.Current.State != "running" || r.Exercise.Current.ID != exID {
		t.Fatalf("%+v", r.Exercise)
	}
	p.running()
	if got := p.logged(); !slices.Equal(got, []string{opCheck, "StartExercise", opPrepare, "Bind", opStart}) {
		t.Fatal(got)
	}
	p.mu.Lock()
	sent := strings.Join(p.sent, "\n")
	p.mu.Unlock()
	if strings.Count(sent, exKey) != 1 || !strings.Contains(sent, `"request":"Fix it."`) || !strings.Contains(sent, `"state":"/state"`) {
		t.Fatal("the key goes to Node once, with the start", sent)
	}
	p.want(p.post(`{"action":"start","tier":1,"prompt":"1a"}`), 409, "busy")
	p.want(p.post(`{"action":"finish","id":"`+exID+`"}`), 409, "not_finished")

	p.event(map[string]any{"type": "state", "busy": true})
	p.event(map[string]any{"type": "message", "id": "m1", "role": "agent", "text": "Hel", "part": 1, "parts": 2})
	p.event(map[string]any{"type": "message", "id": "m1", "role": "agent", "text": "lo", "part": 2, "parts": 2})
	p.event(map[string]any{"type": "step", "id": "s1", "tool": "read", "about": "orders.js", "status": "running"})
	p.event(map[string]any{"type": "step", "id": "s1", "tool": "read", "about": "orders.js", "status": "done"})
	run := p.news("0")
	if words(run) != "Hello\nRead orders.js" || run.Chat.Agent != "working" || run.Finish {
		t.Fatalf("%+v", run)
	}
	if again := p.news(encode(run.Chat.Cursor)); len(again.Chat.Messages) != 0 || again.Chat.Cursor != run.Chat.Cursor {
		t.Fatalf("%+v", again)
	}
	p.mu.Lock()
	p.now.Changed = true
	p.mu.Unlock()
	p.event(map[string]any{"type": "state", "busy": false})
	if run = p.news("0"); !run.Finish || run.Chat.Agent != "waiting" {
		t.Fatalf("%+v", run)
	}
	p.report(p.post(`{"action":"finish","id":"` + exID + `"}`))
	run = p.over("Finish")
	if words(run) != "Hello\nRead orders.js" || run.Chat.Agent != "stopped" || slices.Contains(p.logged(), "Stop") {
		t.Fatalf("%+v %v", run, p.logged())
	}
	if after := p.do("GET", "/api/jobs", "", nil).body; string(after) != string(before) {
		t.Fatal("the exercise is among the jobs")
	}
	p.want(p.post(`{"action":"send","id":"`+exID+`","messageID":"a","text":"x"}`), 409, "ended")
	p.start() // and another can start
}

func TestExerciseFailuresCleanUp(t *testing.T) {
	for name, c := range map[string]struct {
		set  func(*practiceRig)
		log  []string
		says string
	}{
		"prepare refused": {func(p *practiceRig) { p.refuse[opPrepare] = "not_prepared" }, []string{"StartExercise", opPrepare, "Stop"}, "didn’t start"},
		"bind fails":      {func(p *practiceRig) { p.bindErr = errors.New("x") }, []string{"StartExercise", opPrepare, "Bind", "Stop"}, "didn’t start"},
		"start refused":   {func(p *practiceRig) { p.refuse[opStart] = "key" }, []string{"StartExercise", opPrepare, "Bind", opStart, "Stop"}, "API key"},
		"no answer to the start: it may run": {func(p *practiceRig) { p.refuse[opStart] = codeNoAnswer },
			[]string{"StartExercise", opPrepare, "Bind", opStart, opStop, "Stop"}, "didn’t start"},
		"did not start": {func(p *practiceRig) {
			p.event(map[string]any{"type": "ended", "reason": "not_started", "text": "Run this command first."})
		}, []string{"StartExercise", opPrepare, "Bind", opStart, "Stop"}, "Run this command first."},
		"OpenCode crashed": {func(p *practiceRig) { p.event(map[string]any{"type": "ended", "reason": "crashed"}) },
			[]string{"StartExercise", opPrepare, "Bind", opStart, "Stop"}, "stopped by itself"},
		"a link in the folder": {func(p *practiceRig) { p.lookErr = errors.New("x") },
			[]string{"StartExercise", opPrepare, "Bind", opStart, opStop, "Stop"}, "holds a link"},
		"processes left": {func(p *practiceRig) {
			p.event(map[string]any{"type": "ended", "reason": "stopped", "left": []any{map[string]any{"pid": 7, "path": "/x/opencode"}}})
		}, []string{"StartExercise", opPrepare, "Bind", opStart, "Stop"}, "opencode (process 7)"},
	} {
		t.Run(name, func(t *testing.T) {
			p := newPractice(t)
			p.start0(c.set)
			run := p.over("Stop")
			if got := p.logged(); !slices.Equal(got[1:], c.log) {
				t.Errorf("got  %v\nwant %v", got[1:], c.log)
			}
			if !strings.Contains(words(run), c.says) {
				t.Errorf("%q", words(run))
			}
		})
	}
}

// start0 starts with something set beforehand.
func (p *practiceRig) start0(set func(*practiceRig)) {
	set(p)
	p.start()
}

func TestExerciseSelfTest(t *testing.T) {
	p := newPractice(t)
	p.check = exerciseReply{Code: "bubblewrap_missing", Message: "Exercises need bubblewrap. On Ubuntu: `sudo apt install bubblewrap`."}
	r := p.report(p.do("GET", "/api/evals", "", nil))
	if r.Picker.Unsupported != p.check.Message {
		t.Fatalf("%+v", r.Picker)
	}
	res := p.post(`{"action":"start","tier":1,"prompt":"1a"}`)
	p.want(res, 409, "unsupported")
	if !strings.Contains(string(res.body), "sudo apt install bubblewrap") || slices.Contains(p.logged(), "StartExercise") {
		t.Fatal(p.logged(), string(res.body))
	}
	p.check = exerciseReply{OK: true}
	p.want(p.post(`{"action":"start","tier":1,"prompt":"1a"}`), 409, "key")
	p.want(p.post(`{"action":"start","tier":1,"prompt":"1a","key":"what is this"}`), 400, "invalid_request")
	if slices.Contains(p.logged(), "StartExercise") {
		t.Fatal("recorded without a key")
	}
	p.s.practice.status = func() string { return "linux_only" }
	if r = p.report(p.do("GET", "/api/evals", "", nil)); r.Exercise.Status != "linux_only" || r.Picker == nil {
		t.Fatalf("%+v", r)
	}
	p.want(p.post(`{"action":"start","tier":1,"prompt":"1a"}`), 409, "closed")
	p.s.practice.status = func() string { return "" }
	if r = p.report(p.do("GET", "/api/evals", "", nil)); r.Exercise != nil || r.Picker != nil {
		t.Fatalf("%+v", r)
	}
	p.want(p.post(`{"action":"start","tier":1,"prompt":"1a"}`), 409, "closed")
}

// The product keeps Start off until the user opens it.
func TestExercisesAreClosed(t *testing.T) {
	r := newRig(t, false)
	r.want(r.do("POST", "/api/evals/exercise", `{"action":"start","tier":1,"prompt":"1a"}`, nil), 409, "closed")
	if engine.ExercisesStatus() != "" {
		t.Fatal("open")
	}
}

func TestExerciseStopDoesNotWait(t *testing.T) {
	p := newPractice(t)
	p.start()
	p.running()
	p.mu.Lock()
	p.hold[opSend] = make(chan struct{})
	p.mu.Unlock()
	sending := make(chan response, 1)
	go func() { sending <- p.post(`{"action":"send","id":"` + exID + `","messageID":"a","text":"x"}`) }()
	p.until("the send", func() bool { return slices.Contains(p.logged(), opSend) })
	began := time.Now()
	if r := p.report(p.post(`{"action":"stop","id":"` + exID + `"}`)); r.Exercise.Current.State != "finished" || time.Since(began) > 3*time.Second {
		t.Fatalf("%+v %s", r.Exercise.Current, time.Since(began))
	}
	close(p.hold[opSend])
	<-sending
	if !slices.Contains(p.logged(), "Stop") || slices.Contains(p.logged(), "Finish") {
		t.Fatal(p.logged())
	}
}

func TestExerciseStopWhilePreparing(t *testing.T) {
	p := newPractice(t)
	p.hold[opPrepare] = make(chan struct{})
	p.start()
	p.until("prepare", func() bool { return slices.Contains(p.logged(), opPrepare) })
	go func() { time.Sleep(20 * time.Millisecond); close(p.hold[opPrepare]) }()
	p.report(p.post(`{"action":"stop","id":"` + exID + `"}`))
	p.over("Stop")
	if slices.Contains(p.logged(), opStart) || slices.Contains(p.logged(), "Bind") {
		t.Fatal(p.logged())
	}
}

func TestExerciseLostStartUnknownToRelay(t *testing.T) {
	p := newPractice(t)
	p.s.practice.ending = 100 * time.Millisecond
	start := make(chan struct{})
	p.hold[opStart] = start
	p.refuse[opStart] = codeNoAnswer
	p.refuse[opStop] = "unknown"
	p.refuse[opEvents] = "unknown"
	p.start()
	p.until("start request", func() bool { return slices.Contains(p.logged(), opStart) })
	got := p.news("0")
	ending := p.s.lastExercise().isStopping()
	close(start)
	if got.State != "running" || ending {
		t.Fatalf("ended while start was in flight: %+v", got)
	}
	if got := words(p.over("Stop")); !strings.Contains(got, "No answer came") {
		t.Fatal(got)
	}
	p.mu.Lock()
	clear(p.refuse)
	p.mu.Unlock()
	p.start() // the unknown run no longer holds the slot
	p.running()
	p.report(p.post(`{"action":"stop","id":"` + exID + `"}`))
}

func TestExerciseWithoutThePage(t *testing.T) {
	p := newPractice(t)
	p.s.practice.alone = 60 * time.Millisecond
	p.start()
	p.until("the end", func() bool { return slices.Contains(p.logged(), "Stop") })
	if run := p.over("Stop"); !strings.Contains(words(run), "page was closed") {
		t.Fatal(words(run))
	}
}

func TestExerciseMessagesAndQuestions(t *testing.T) {
	p := newPractice(t)
	p.start()
	p.running()
	count := func(op string) (n int) {
		for _, s := range p.logged() {
			if s == op {
				n++
			}
		}
		return n
	}
	send := `{"action":"send","id":"` + exID + `","messageID":"a","text":"hello"}`
	p.report(p.post(send))
	p.report(p.post(send))
	if count(opSend) != 1 {
		t.Fatal("delivered twice")
	}
	p.refuse[opSend] = "not_ready"
	p.want(p.post(strings.Replace(send, `"a"`, `"b"`, 1)), 409, "not_ready")
	p.refuse[opSend] = ""
	p.report(p.post(strings.Replace(send, `"a"`, `"b"`, 1))) // refused, so not delivered: the same ID goes again
	if count(opSend) != 3 {
		t.Fatal(p.logged())
	}

	color := map[string]any{"title": "Color", "text": "Which?", "custom": true, "options": []any{map[string]any{"label": "Red", "description": "warm"}, map[string]any{"label": "Blue"}}}
	many := map[string]any{"title": "Many", "multiple": true, "options": []any{map[string]any{"label": "A"}, map[string]any{"label": "B"}}}
	p.event(map[string]any{"type": "question", "id": "q1", "fields": []any{color, many}})
	run := p.news("0")
	first := run.Chat.Messages[len(run.Chat.Messages)-1]
	if first["id"] != "q1/0" || first["kind"] != "question" || len(first["options"].([]any)) != 2 || !strings.Contains(first["text"].(string), "warm") || run.Chat.Agent != "waiting" {
		t.Fatalf("%+v", first)
	}
	reply := func(id, message, text string) response {
		return p.post(encode(map[string]any{"action": "reply", "id": exID, "question": id, "messageID": message, "text": text}))
	}
	p.want(reply("q1/1", "c", "A"), 409, "question_closed") // not asked yet
	p.report(reply("q1/0", "d", "blue"))
	if count(opReply) != 0 {
		t.Fatal("sent before every part was answered")
	}
	p.want(reply("q1/1", "e", "neither"), 422, "options")
	p.report(reply("q1/1", "f", "A, B"))
	p.mu.Lock()
	last := p.sent[len(p.sent)-2:]
	if !strings.Contains(strings.Join(last, ""), `"answers":[{"selected":[1]},{"selected":[0,1]}],"id":"`+exID+`","question":"q1"`) {
		t.Error(last)
	}
	p.mu.Unlock()
	p.event(map[string]any{"type": "question_closed", "id": "q1", "outcome": "answered", "answers": []any{"Blue", "A, B"}})
	run = p.news("0")
	for _, m := range run.Chat.Messages {
		if m["kind"] == "question" && m["answered"] != true {
			t.Errorf("%+v", m)
		}
	}
	if !slices.Equal(p.questions, []engine.PracticeQuestion{{ID: "q1"}, {ID: "q1", Answered: true}}) {
		t.Error(p.questions)
	}
}

func TestExerciseDecisionHasItsOwnRoute(t *testing.T) {
	p := newPractice(t)
	p.start()
	p.running()
	p.mu.Lock()
	p.now.Decision = &engine.ExerciseDecision{Job: testJob, DecisionID: p.decisionID, Kind: "plan_confirmation"}
	p.mu.Unlock()
	run := p.news("0")
	card := run.Chat.Messages[len(run.Chat.Messages)-1]
	if run.Decision["label"] != "Plan ready for you" || card["kind"] != "approval" || card["decisionID"] != p.decisionID || run.Chat.Agent != "waiting" {
		t.Fatalf("%+v", run)
	}
	at := "/api/evals/exercise/" + exID + "/jobs/" + testJob
	var job engine.JobView
	if res := p.do("GET", at, "", nil); res.status != 200 || json.Unmarshal(res.body, &job) != nil || job.Incarnation != p.incarnation {
		t.Fatal(res.status, string(res.body))
	}
	input := at + "/decisions/" + p.decisionID + "/inputs/" + job.Pending[0].Inputs[0].ID
	if res := p.do("GET", input, "", nil); res.status != 200 || !strings.HasPrefix(string(res.body), "spec v1") {
		t.Fatal(res.status, string(res.body))
	}
	p.want(p.do("GET", strings.Replace(at, exID, strings.Repeat("a", 32), 1), "", nil), 404, "not_found")
	p.want(p.do("GET", at, "", func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")

	fields := p.fields("ui-1", "approve")
	fields["action"], fields["id"] = "answer", exID
	if res := p.post(encode(fields)); res.status != 200 || !strings.Contains(string(res.body), `"outcome":"recorded"`) {
		t.Fatal(res.status, string(res.body))
	}
	if !strings.HasPrefix(p.answered, exID+`{"schemaVersion":1,"op":"answer"`) || strings.Contains(p.answered, "action") {
		t.Fatal(p.answered)
	}
	fields["id"] = strings.Repeat("a", 32)
	p.want(p.post(encode(fields)), 409, "ended")
	p.mu.Lock()
	p.now.Decision = nil
	p.mu.Unlock()
	run = p.news("0")
	if card = run.Chat.Messages[len(run.Chat.Messages)-1]; card["done"] != true || run.Decision != nil {
		t.Fatalf("%+v", card)
	}
	p.report(p.post(`{"action":"stop","id":"` + exID + `"}`))
	p.want(p.do("GET", at, "", nil), 404, "not_found")
}

func TestExerciseRoutesAreGuarded(t *testing.T) {
	p := newPractice(t)
	for _, target := range []string{"/api/evals/exercise", "/api/evals/exercise?after=", "/api/evals/exercise?after=-1", "/api/evals/exercise?after=1&x=1",
		"/api/evals/exercise?after=99999999999", "/api/evals/exercise?after=%31", "/api/evals?after=1", "/api/jobs?after=1"} {
		if res := p.do("GET", target, "", nil); res.status < 400 {
			t.Error(target, res.status)
		}
	}
	p.want(p.do("GET", "/api/evals/exercise?after=0", "", func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")
	p.want(p.do("POST", "/api/evals/exercise?after=0", "{}", nil), 405, "method")
	stop := `{"action":"stop","id":"` + exID + `"}`
	p.want(p.do("POST", "/api/evals/exercise", stop, func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")
	p.want(p.do("POST", "/api/evals/exercise", stop, func(q *http.Request) { q.Header.Set("Origin", "http://evil.invalid") }), 403, "forbidden")
	p.want(p.do("POST", "/api/evals/exercise", stop, func(q *http.Request) { q.Header.Set("Content-Type", "text/plain") }), 415, "media_type")
	p.want(p.post(`{"text":"`+strings.Repeat("x", maxExerciseBody)+`"}`), 413, "too_large")
	for _, bad := range []string{`{}`, `[]`, `{"action":"shell","id":"` + exID + `"}`, `{"action":"stop"}`, `{"action":"stop","id":"` + exID + `","text":"x"}`,
		`{"action":"start","tier":1.5,"prompt":"1a"}`, `{"action":"start","tier":1}`, `{"action":"start","tier":1,"prompt":"1a","provider":"x"}`,
		`{"action":"send","id":"` + exID + `","messageID":"a","text":" "}`, `{"action":"send","id":"` + exID + `","text":"x"}`,
		`{"action":"send","id":"` + exID + `","messageID":"a","text":"` + strings.Repeat("é", 4097) + `"}`} {
		p.want(p.post(bad), 400, "invalid_request")
	}
	p.want(p.post(stop), 409, "ended")
	if len(p.logged()) != 0 {
		t.Error(p.logged())
	}
}

// Requests of an exercise neither wait for a slow one nor take its answer.
func TestProcessAsksSeveralThingsAtOnce(t *testing.T) {
	a, p := startAsker(t, true)
	io.WriteString(p.in, `{"v":1,"type":"hello","ops":["setup.facts","exercise.start"],"package":"7.0.0","definitions":"`+defs+`"}`+"\n")
	node := a.parent.(exerciseParent)
	if !node.practises(context.Background()) {
		t.Fatal("not heard")
	}
	facts := a.ask()
	first := procLine(t, p.lines)
	replies := map[string]chan exerciseReply{}
	ids := map[string]string{}
	for _, op := range []string{opSend, opStop} {
		replies[op] = make(chan exerciseReply, 1)
		go func() { replies[op] <- node.practise(context.Background(), op, map[string]any{"id": exID}) }()
		line := procLine(t, p.lines)
		if line.Op != op || line.Data == nil || string(*line.Data) != `{"id":"`+exID+`"}` {
			t.Fatalf("%+v", line)
		}
		ids[op] = line.ID
	}
	io.WriteString(p.in, `{"v":1,"type":"reply","id":"`+ids[opStop]+`","ok":true,"next":7}`+"\n")
	if r := <-replies[opStop]; !r.OK || r.Next != 7 {
		t.Fatalf("%+v", r)
	}
	io.WriteString(p.in, `{"v":1,"type":"reply","id":"`+ids[opSend]+`","ok":false,"code":"ended","message":"x"}`+"\n")
	if r := <-replies[opSend]; r.OK || r.Code != "ended" {
		t.Fatalf("%+v", r)
	}
	io.WriteString(p.in, `{"v":1,"type":"reply","id":"`+first.ID+`","ok":true,"facts":{"definitions":"`+defs+`","package":"7.0.0"}}`+"\n")
	if got(t, facts) == "" {
		t.Fatal("the slow one lost its answer")
	}
}

func TestExerciseCleanupNamesEachFolder(t *testing.T) {
	got := cleanupMessage([]string{"/tmp/<one>", "/tmp/two", "/tmp/<one>"})
	if strings.Count(got, "/tmp/<one>") != 1 || strings.Count(got, "/tmp/two") != 1 || !strings.Contains(got, "couldn’t be deleted") {
		t.Fatal(got)
	}
	if cleanupMessage(nil) != "" {
		t.Fatal("empty cleanup warning")
	}
}

func TestExerciseReportIncludesEmptyLeftovers(t *testing.T) {
	p := newPractice(t)
	res := p.do("GET", "/api/evals", "", nil)
	var data struct {
		Exercise map[string]json.RawMessage `json:"exercise"`
	}
	if err := json.Unmarshal(res.body, &data); res.status != 200 || err != nil || string(data.Exercise["leftovers"]) != "[]" {
		t.Fatalf("report: %s, %v", res.body, err)
	}
}

func TestExerciseReportsRelayAndEngineLeftovers(t *testing.T) {
	p := newPractice(t)
	name := "<first>, folder"
	if runtime.GOOS == "windows" {
		name = "first, folder"
	}
	first := filepath.Join(t.TempDir(), name)
	second := filepath.Join(t.TempDir(), "second")
	for _, dir := range []string{first, second} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	p.left = []string{first}
	p.event(map[string]any{"type": "ended", "reason": "stopped", "complete": true, "kept": []string{first, second}})
	p.start()
	got := words(p.over("Stop"))
	if strings.Count(got, first) != 1 || strings.Count(got, second) != 1 {
		t.Fatal(got)
	}
}
