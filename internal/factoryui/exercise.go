package factoryui

// The practice exercise behind the Evals page. The engine records and judges it,
// the parent process runs OpenCode, and this ties the two together: it starts
// them in order, looks at the folder every second, keeps the chat in memory and
// ends both, whatever goes wrong. What proves an approval to the engine stays
// inside engine.Exercise. An API key passes through once, to the parent.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

const (
	opCheck   = "exercise.check" // the self-test, and whether there is an API key
	opPrepare = "exercise.prepare"
	opStart   = "exercise.start"
	opSend    = "exercise.send"
	opReply   = "exercise.reply"
	opStop    = "exercise.stop"
	opEvents  = "exercise.events"

	maxExerciseText = 8 << 10
	// maxExerciseBody has room for a message whose every byte is escaped.
	maxExerciseBody = 6*maxExerciseText + 1<<10

	// codeNoAnswer: the parent said nothing in time, so it may have done it.
	codeNoAnswer = "no_answer"
)

var (
	newsURI     = regexp.MustCompile(`^/api/evals/exercise\?after=[0-9]{1,9}$`)
	exerciseKey = regexp.MustCompile(`^sk-[\x21-\x7e]{8,509}$`)
	choiceID    = regexp.MustCompile(`^[0-9a-z]{1,16}$`)
)

// exercise is what an engine.Exercise can do. Tests stand in for it.
type exercise interface {
	ID() string
	Prompt() engine.ExercisePrompt
	Project() string
	State() string
	Bind() error
	Look() error
	Question(engine.PracticeQuestion) error
	UseCard(string) (engine.ExerciseCard, error)
	CardSent(string)
	AnswerContext(ctx context.Context, id string, data []byte) (any, contract.ExitCode, error)
	Now() (engine.ExerciseNow, error)
	Finish() error
	Stop() error
	Left() []string
}

// exerciseParent is the part of the parent process that runs OpenCode.
type exerciseParent interface {
	practises(context.Context) bool
	practise(ctx context.Context, op string, data any) exerciseReply
}

type exerciseReply struct {
	OK      bool            `json:"ok"`
	Code    string          `json:"code"`
	Message string          `json:"message"`
	Key     bool            `json:"key"`   // check: there is an API key to use
	Model   string          `json:"model"` // check: with that key
	Events  []exerciseEvent `json:"events"`
	Next    int             `json:"next"`
	More    bool            `json:"more"`
	Ended   bool            `json:"ended"`
}

type exerciseEvent struct {
	Type     string          `json:"type"`
	ID       string          `json:"id"`
	Role     string          `json:"role"`
	Text     string          `json:"text"`
	Fields   []exerciseField `json:"fields"`
	Outcome  string          `json:"outcome"`
	Tool     string          `json:"tool"`
	About    string          `json:"about"`
	Status   string          `json:"status"`
	Busy     bool            `json:"busy"`
	Reason   string          `json:"reason"`
	Complete bool            `json:"complete"`
	Kept     []string        `json:"kept"`
	Left     []struct {
		PID  int    `json:"pid"`
		Path string `json:"path"`
	} `json:"left"`
}

type exerciseField struct {
	Title    string `json:"title"`
	Text     string `json:"text"`
	Multiple bool   `json:"multiple"`
	Custom   bool   `json:"custom"`
	Options  []struct {
		Label       string `json:"label"`
		Description string `json:"description"`
	} `json:"options"`
}

type fieldAnswer struct {
	Selected []int  `json:"selected,omitempty"`
	Text     string `json:"text,omitempty"`
}

// What the page gets.
type (
	exercisePicker struct {
		Tier        int                    `json:"tier"`
		Levels      []engine.ExerciseLevel `json:"levels"`
		Unsupported string                 `json:"unsupported,omitempty"`
	}
	exerciseReport struct {
		Status    string   `json:"status"`
		Key       bool     `json:"key"`
		Model     string   `json:"model,omitempty"`
		Current   any      `json:"current"`
		Leftovers []string `json:"leftovers"`
	}
	exerciseRunning struct {
		engine.ExerciseNow
		Decision *exerciseDecision `json:"decision"`
		Finish   bool              `json:"finish"` // the agent is done, as far as anyone can tell
		Chat     exerciseChat      `json:"chat"`
	}
	exerciseFinished struct {
		State string       `json:"state"`
		ID    string       `json:"id"`
		Chat  exerciseChat `json:"chat"`
	}
	exerciseDecision struct {
		Job        string `json:"job"`
		DecisionID string `json:"decisionID"`
		Label      string `json:"label"`
	}
	exerciseChat struct {
		Cursor   int           `json:"cursor"`
		Agent    string        `json:"agent"` // working, waiting or stopped
		Messages []chatMessage `json:"messages"`
	}
	chatMessage struct {
		ID         string   `json:"id"`
		From       string   `json:"from,omitempty"`
		Kind       string   `json:"kind,omitempty"` // question, approval or tool
		Text       string   `json:"text,omitempty"`
		Options    []string `json:"options,omitempty"`
		Answered   bool     `json:"answered,omitempty"`
		Job        string   `json:"job,omitempty"`
		DecisionID string   `json:"decisionID,omitempty"`
		Label      string   `json:"label,omitempty"`
		Done       bool     `json:"done,omitempty"`

		changed int // the chat's count when it last changed
	}
)

// waitingFor uses the words of the app's own cards (WAITING in ui.js).
var waitingFor = map[string]string{"question": "Question for you", "spec_confirmation": "Spec ready for you", "plan_confirmation": "Plan ready for you",
	"approval": "Ready for your approval", "acceptance": "Ready to accept", "stuck": "Try again or leave it"}

type practiceRoutes struct {
	// Seams for tests.
	status        func() string
	begin         func(root string, in engine.ExerciseStart) (exercise, error)
	every, ending time.Duration // between two looks, while it runs and while it ends
	alone         time.Duration // without the page

	mu       sync.Mutex
	run      *exerciseRun // the one running, or the last one
	starting sync.Mutex
	checking sync.Mutex
	checked  *exerciseReply // a self-test that passed
}

func newPracticeRoutes() practiceRoutes {
	return practiceRoutes{status: engine.ExercisesStatus, every: time.Second, ending: 100 * time.Millisecond, alone: 10 * time.Minute,
		begin: func(root string, in engine.ExerciseStart) (exercise, error) {
			e, err := engine.StartExercise(root, "", in)
			if err != nil {
				return nil, err // never a nil *Exercise in the interface
			}
			return e, nil
		}}
}

// exerciseRun is one exercise and its chat, kept until the next one starts.
type exerciseRun struct {
	exercise
	node  exerciseParent
	over  chan struct{} // closed once it is saved
	stop  chan struct{} // closed once it is to end
	taken sync.Mutex    // one reader of events at a time
	input sync.Mutex    // one user message, form reply or prepared card at a time

	mu        sync.Mutex
	next      int // events taken so far
	messages  []*chatMessage
	changes   int
	busy      bool
	started   bool // the start request completed; the relay may be running even if its answer was lost
	seen      time.Time
	delivery  map[string]bool // message IDs given to the parent
	leftovers []string
	question  *openQuestion
	decision  string
	stopping  bool
	finish    bool
	why       string         // why this side ended it
	ended     *exerciseEvent // what the parent said at the end
}

// openQuestion is a form that is asked one field at a time.
type openQuestion struct {
	id      string
	fields  []exerciseField
	answers []fieldAnswer
	sending bool
}

// ---------- The report ----------

// exercises is the exercises' part of the report. Without it the page says that
// none can be started.
func (s *server) exercises(ctx context.Context, root string) ([]engine.ExerciseRun, *exercisePicker, *exerciseReport) {
	x := &s.practice
	current := s.currentExercise(ctx, 0) // first: it may end one, which then is a result
	history, err := engine.ReadExercises(root, "")
	status := x.status()
	if err != nil || status == "" {
		return append([]engine.ExerciseRun{}, history.Runs...), nil, nil
	}
	picker := &exercisePicker{Levels: history.Levels}
	if i := slices.IndexFunc(history.Levels, func(l engine.ExerciseLevel) bool { return !l.Closed }); i >= 0 {
		picker.Tier = history.Levels[i].Tier
	}
	out := &exerciseReport{Status: status, Current: current, Leftovers: append([]string{}, history.Leftovers...)}
	if status == "ready" {
		check := s.checkExercises(ctx)
		if !check.OK {
			picker.Unsupported = check.Message
		}
		out.Key, out.Model = check.Key, check.Model
	}
	return history.Runs, picker, out
}

// checkExercises is the self-test. One that passed holds while this process
// runs; the parent repeats it at every start anyway.
func (s *server) checkExercises(ctx context.Context) exerciseReply {
	x := &s.practice
	x.checking.Lock()
	defer x.checking.Unlock()
	if x.checked != nil {
		return *x.checked
	}
	node, ok := s.setup.parent.(exerciseParent)
	if !ok || !node.practises(ctx) {
		return exerciseReply{Message: "Exercises can’t run here: this part of the toolkit is missing. Update the toolkit, then start this app again."}
	}
	ctx, cancel := context.WithTimeout(ctx, 9*time.Second)
	defer cancel()
	r := node.practise(ctx, opCheck, map[string]any{})
	if r.OK {
		x.checked = &r
	} else if r.Message == "" {
		r.Message = "Exercises can’t start: the safety check didn’t finish. Reload this page to try again."
	}
	return r
}

func (s *server) lastExercise() *exerciseRun {
	s.practice.mu.Lock()
	defer s.practice.mu.Unlock()
	return s.practice.run
}

// currentExercise is what the page shows now, with the messages changed since
// after. The page asked, so it is open.
func (s *server) currentExercise(ctx context.Context, after int) any {
	r := s.lastExercise()
	if r == nil {
		return nil
	}
	r.take(ctx, true)
	for {
		select {
		case <-r.over:
			return exerciseFinished{"finished", r.ID(), r.chat(after)}
		default:
		}
		now, err := r.Now()
		if err == nil {
			r.decided(now)
			now.Cards = r.availableCards(now.Cards)
			out := exerciseRunning{ExerciseNow: now, Finish: r.finishable(now), Chat: r.chat(after)}
			if d := now.Decision; d != nil {
				out.Decision = &exerciseDecision{d.Job, d.DecisionID, waitingFor[d.Kind]}
			}
			return out
		}
		select { // it is being saved
		case <-r.over:
		case <-ctx.Done():
			return nil
		}
	}
}

func (s *server) exerciseNews(ctx context.Context, w http.ResponseWriter, after string) {
	n, err := strconv.Atoi(after)
	if err != nil {
		fail(w, errInvalid)
		return
	}
	s.sendView(w, map[string]any{"current": s.currentExercise(ctx, n)})
}

// exerciseJob serves the job of the running exercise, which is never among the
// project's own: rest is {job}, {job}/artifacts/{id} or {job}/decisions/{id}/inputs/{id}.
func (s *server) exerciseJob(w http.ResponseWriter, r *http.Request, id string, rest []string) {
	run := s.runningExercise(id)
	if run == nil {
		fail(w, errNotFound)
		return
	}
	at := place{run.Project(), func() (engine.FactoryView, error) { return engine.ReadFactory(run.Project(), "") }}
	switch {
	case len(rest) == 1:
		s.job(w, at, rest[0])
	case len(rest) == 3 && rest[1] == "artifacts":
		s.artifact(w, r, at, rest[0], rest[2])
	case len(rest) == 5 && rest[1] == "decisions" && rest[3] == "inputs":
		s.input(w, r, at, rest[0], rest[2], rest[4])
	default:
		fail(w, errNotFound)
	}
}

// runningExercise is the exercise id while it takes anything from the user.
func (s *server) runningExercise(id string) *exerciseRun {
	r := s.lastExercise()
	if r == nil || r.ID() != id || r.isStopping() {
		return nil
	}
	return r
}

// ---------- What the user does ----------

var (
	errExerciseClosed  = apiError{409, "closed", "Exercises aren’t available here."}
	errExerciseLevel   = apiError{409, "level", "This level can’t be started yet. Choose another."}
	errExerciseRunning = apiError{409, "busy", "An exercise is already running, perhaps in another window."}
	errExerciseEnded   = apiError{409, "ended", "This exercise has ended."}
	errExerciseKey     = apiError{409, "key", "Paste an API key first."}
	errNotFinished     = apiError{409, "not_finished", "Your agent isn’t done, or waits for you."}
	errNoReply         = apiError{503, codeNoAnswer, "No answer came. It may have arrived: look at the chat before you send it again."}

	// exerciseErrors are the parent's refusals.
	exerciseErrors = map[string]apiError{
		"ended":            errExerciseEnded,
		"unknown":          errExerciseEnded,
		"not_ready":        {409, "not_ready", "The exercise is still starting. Try again in a moment."},
		"question_closed":  {409, "question_closed", "This question is no longer open."},
		"card_unavailable": {409, "card_unavailable", "This prepared answer is no longer available."},
		"options":          {422, "options", "Choose from the options, written as shown."},
		codeNoAnswer:       errNoReply,
	}
)

func exerciseError(code string) apiError {
	if e, known := exerciseErrors[code]; known {
		return e
	}
	return apiError{503, "failed", "OpenCode didn’t take this. Try again."}
}

// exercise does one thing and answers with the new report, or for a decision
// with its receipt.
func (s *server) exercise(ctx context.Context, w http.ResponseWriter, data []byte) {
	fields := map[string][]string{"start": {"tier", "prompt", "key"}, "stop": {"id"}, "finish": {"id"}, "send": {"id", "messageID", "text"},
		"reply": {"id", "question", "messageID", "text"}, "card": {"id", "card"}, "answer": append([]string{"id"}, answerFields...)}
	all := []string{"action"}
	for _, list := range fields {
		all = append(all, list...)
	}
	body, ok := object(data, all...)
	action, _ := body["action"].(string)
	allowed, known := fields[action]
	delete(body, "action")
	if !ok || !known || !only(body, allowed...) {
		fail(w, errInvalid)
		return
	}
	if action == "start" {
		s.startExercise(ctx, w, body)
		return
	}
	id, _ := body["id"].(string)
	if !hexID.MatchString(id) {
		fail(w, errInvalid)
		return
	}
	delete(body, "id")
	messageID, _ := body["messageID"].(string)
	text, _ := body["text"].(string)
	if (action == "send" || action == "reply") &&
		(!shortID.MatchString(messageID) || strings.TrimSpace(text) == "" || len(text) > maxExerciseText) {
		fail(w, errInvalid)
		return
	}
	var answer answerRequest
	if action == "answer" {
		if answer, ok = readAnswer(body); !ok {
			fail(w, errInvalid)
			return
		}
	}
	r := s.runningExercise(id)
	if r == nil {
		fail(w, errExerciseEnded)
		return
	}
	code := ""
	switch action {
	case "answer":
		s.answerExercise(ctx, w, r, answer)
		return
	case "stop", "finish":
		if action == "finish" {
			r.take(ctx, true)
			if now, err := r.Now(); err != nil || !r.finishable(now) {
				fail(w, errNotFinished)
				return
			}
		}
		r.end(action == "finish", "")
		select { // the answer then has the result
		case <-r.over:
		case <-time.After(5 * time.Second):
		case <-ctx.Done():
		}
	case "send":
		r.input.Lock()
		code = r.send(ctx, messageID, text)
		r.input.Unlock()
	case "reply":
		question, _ := body["question"].(string)
		r.input.Lock()
		code = r.reply(ctx, question, messageID, text)
		r.input.Unlock()
	case "card":
		card, _ := body["card"].(string)
		if !shortID.MatchString(card) {
			fail(w, errInvalid)
			return
		}
		r.take(ctx, true)
		code = r.useCard(ctx, card)
	}
	if code != "" {
		fail(w, exerciseError(code))
		return
	}
	s.evals(ctx, w)
}

func (s *server) startExercise(ctx context.Context, w http.ResponseWriter, body map[string]any) {
	x := &s.practice
	tier, isNumber := body["tier"].(float64)
	prompt, _ := body["prompt"].(string)
	key, isKey := body["key"].(string)
	if _, given := body["key"]; !isNumber || tier != float64(int(tier)) || !choiceID.MatchString(prompt) || given && (!isKey || !exerciseKey.MatchString(key)) {
		fail(w, errInvalid)
		return
	}
	if x.status() != "ready" {
		fail(w, errExerciseClosed)
		return
	}
	x.starting.Lock()
	defer x.starting.Unlock()
	if r := s.lastExercise(); r != nil {
		select {
		case <-r.over:
		default:
			fail(w, errExerciseRunning)
			return
		}
	}
	check := s.checkExercises(ctx)
	if !check.OK {
		fail(w, apiError{409, "unsupported", check.Message})
		return
	}
	if key == "" && !check.Key {
		fail(w, errExerciseKey)
		return
	}
	root, err := engine.CheckoutRoot(s.root)
	if err != nil {
		fail(w, errUnavailable)
		return
	}
	history, _ := engine.ReadExercises(root, "")
	e, err := x.begin(root, engine.ExerciseStart{Tier: int(tier), Prompt: prompt, Version: s.setup.parent.helper(ctx).Package})
	switch {
	case errors.Is(err, engine.ErrExerciseChoice):
		fail(w, errExerciseLevel)
		return
	case errors.Is(err, engine.ErrExerciseRunning):
		fail(w, errExerciseRunning)
		return
	case errors.Is(err, engine.ErrExerciseClosed):
		fail(w, errExerciseClosed)
		return
	case err != nil:
		fail(w, apiError{503, "unavailable", "The practice project couldn’t be made. Try again."})
		return
	}
	r := &exerciseRun{exercise: e, node: s.setup.parent.(exerciseParent), over: make(chan struct{}), stop: make(chan struct{}),
		seen: time.Now(), busy: true, delivery: map[string]bool{}, leftovers: append(history.Leftovers, e.Left()...)}
	if warning := cleanupMessage(remainingFolders(r.leftovers)); warning != "" {
		r.add(chatMessage{ID: "cleanup", Kind: "tool", Text: warning})
	}
	x.mu.Lock()
	x.run = r
	x.mu.Unlock()
	// Not the request's: the exercise goes on when the page is reloaded.
	go r.drive(key, x.every, x.ending, x.alone)
	s.evals(ctx, w)
}

func (s *server) answerExercise(ctx context.Context, w http.ResponseWriter, r *exerciseRun, answer answerRequest) {
	data, err := json.Marshal(answer)
	if err != nil {
		fail(w, errInternal)
		return
	}
	result, _, err := r.AnswerContext(ctx, r.ID(), data)
	switch {
	case errors.Is(err, engine.ErrExerciseOver):
		fail(w, errExerciseEnded)
	case err != nil:
		fail(w, errUnavailable)
	default:
		sendReceipt(w, result)
	}
}

// send gives the agent a message once per messageID.
func (r *exerciseRun) send(ctx context.Context, messageID, text string) (code string) {
	r.mu.Lock()
	repeated := r.delivery[messageID]
	r.delivery[messageID] = true
	r.mu.Unlock()
	if repeated {
		return ""
	}
	return r.deliver(ctx, messageID, opSend, map[string]any{"id": r.ID(), "text": text})
}

// deliver asks the parent. Only a clear refusal lets the same messageID go again.
func (r *exerciseRun) deliver(ctx context.Context, messageID, op string, data any) string {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second) // the whole answer has 15
	defer cancel()
	a := r.node.practise(ctx, op, data)
	if a.OK {
		return ""
	}
	if a.Code != codeNoAnswer {
		r.mu.Lock()
		delete(r.delivery, messageID)
		r.mu.Unlock()
	}
	return a.Code
}

// reply answers the open field of a question, and sends the form after the last.
func (r *exerciseRun) reply(ctx context.Context, field, messageID, text string) string {
	r.mu.Lock()
	if r.delivery[messageID] {
		r.mu.Unlock()
		return ""
	}
	q := r.question
	if q == nil || q.sending || field != q.at() {
		r.mu.Unlock()
		return "question_closed"
	}
	a, ok := q.fields[len(q.answers)].read(text)
	if !ok {
		r.mu.Unlock()
		return "options"
	}
	r.delivery[messageID] = true
	q.answers = append(q.answers, a)
	if len(q.answers) < len(q.fields) {
		r.answered(field, text)
		r.ask(q)
		r.mu.Unlock()
		return ""
	}
	q.sending = true
	data := map[string]any{"id": r.ID(), "question": q.id, "answers": slices.Clone(q.answers)}
	r.mu.Unlock()
	code := r.deliver(ctx, messageID, opReply, data)
	r.mu.Lock()
	defer r.mu.Unlock()
	q.sending = false
	if code != "" && code != codeNoAnswer {
		q.answers = q.answers[:len(q.answers)-1]
	} else {
		r.answered(field, text)
		if r.question == q {
			r.question = nil
		}
	}
	return code
}

// The card answers the last free-text field so its words go to OpenCode
// unchanged and immediately; we never record an unsent draft as a checkpoint.
func (r *exerciseRun) availableCards(cards []engine.ExerciseCard) []engine.ExerciseCard {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []engine.ExerciseCard{}
	if !r.started || r.stopping || r.ended != nil {
		return out
	}
	for _, c := range cards {
		q := r.question
		switch {
		case c.Question == "" && q == nil && !r.busy:
			out = append(out, c)
		case c.Question != "" && q != nil && q.id == c.Question && !q.sending &&
			len(q.answers)+1 == len(q.fields) && q.fields[len(q.answers)].Custom:
			c.Question = q.at()
			out = append(out, c)
		}
	}
	return out
}

func (r *exerciseRun) useCard(ctx context.Context, id string) string {
	r.input.Lock()
	defer r.input.Unlock()
	now, err := r.Now()
	if err != nil {
		return "ended"
	}
	cards := r.availableCards(now.Cards)
	i := slices.IndexFunc(cards, func(c engine.ExerciseCard) bool { return c.ID == id })
	if i < 0 {
		return "card_unavailable"
	}
	card, err := r.UseCard(id)
	if errors.Is(err, engine.ErrExerciseCard) {
		return "card_unavailable"
	}
	if err != nil {
		r.end(false, "The practice folder couldn’t be checked before sending the prepared answer.")
		return "ended"
	}
	op := opSend
	data := map[string]any{"id": r.ID(), "text": card.Text}
	r.mu.Lock()
	q := r.question
	if r.stopping || card.Question != "" && (q == nil || cards[i].Question != q.at() || card.Question != q.id || q.sending) ||
		card.Question == "" && (q != nil || r.busy) {
		r.mu.Unlock()
		return "card_unavailable"
	}
	if card.Question != "" {
		q.sending = true
		op = opReply
		data = map[string]any{"id": r.ID(), "question": q.id, "answers": append(slices.Clone(q.answers), fieldAnswer{Text: card.Text})}
	}
	r.mu.Unlock()
	call, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	reply := r.node.practise(call, op, data)
	if reply.OK {
		r.CardSent(id)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if op == opReply {
		q.sending = false
		if reply.OK {
			r.answered(cards[i].Question, card.Text)
			if r.question == q {
				r.question = nil
			}
		}
	}
	if !reply.OK {
		if reply.Code == "" {
			return codeNoAnswer
		}
		return reply.Code
	}
	return ""
}

// read turns what the user wrote into options, or into their own words where the
// question takes them.
func (f exerciseField) read(text string) (a fieldAnswer, ok bool) {
	option := func(s string) int {
		for i, o := range f.Options {
			if strings.EqualFold(strings.TrimSpace(s), strings.TrimSpace(o.Label)) {
				return i
			}
		}
		return -1
	}
	if i := option(text); i >= 0 {
		return fieldAnswer{Selected: []int{i}}, true
	}
	if f.Multiple {
		for _, part := range strings.FieldsFunc(text, func(c rune) bool { return c == ',' || c == '\n' }) {
			if i := option(part); i >= 0 && !slices.Contains(a.Selected, i) {
				a.Selected = append(a.Selected, i)
			} else if i < 0 {
				return fieldAnswer{Text: text}, f.Custom
			}
		}
		if len(a.Selected) > 0 {
			return a, true
		}
	}
	return fieldAnswer{Text: text}, f.Custom
}

func (r *exerciseRun) isStopping() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.stopping || r.ended != nil
}

// end asks for the end once; drive then ends both sides.
func (r *exerciseRun) end(finish bool, why string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.stopping {
		r.stopping, r.finish, r.why = true, finish, why
		close(r.stop)
	}
}

// finishable: the agent's turn is over, nothing waits for the user, and there is
// a change to judge.
func (r *exerciseRun) finishable(now engine.ExerciseNow) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.started && !r.busy && !r.stopping && r.ended == nil && r.question == nil && now.Decision == nil && now.Changed
}

// ---------- Its life ----------

const noStart = "The exercise didn’t start. "

// drive runs the exercise from start to end. Nothing else ends it on either side.
func (r *exerciseRun) drive(key string, every, ending, alone time.Duration) {
	defer close(r.over)
	why, runs := r.launch(key)
	if runs {
		r.follow(every, ending, alone)
	}
	r.mu.Lock()
	if why == "" {
		why = r.why
	}
	finish, ended := r.finish, r.ended
	r.mu.Unlock()
	if ended != nil {
		if why == "" {
			why = endedWhy(ended)
		}
		finish = finish && ended.Reason == "finished" && len(ended.Left) == 0
		for _, p := range ended.Left {
			why = strings.TrimSpace(fmt.Sprintf("%s A program couldn’t be ended: %s (process %d).", why, filepath.Base(p.Path), p.PID))
		}
		if !ended.Complete && len(ended.Left) == 0 && ended.Reason != "not_started" {
			why = strings.TrimSpace(why + " This computer can’t confirm that every program the agent started has ended.")
		}
	} else {
		finish = false
	}
	err := error(nil)
	if finish {
		err = r.Finish()
	} else {
		err = r.Stop()
	}
	left := append(r.leftovers, r.Left()...)
	if ended != nil {
		left = append(left, ended.Kept...)
	}
	if err != nil {
		left = append(left, filepath.Dir(r.Project()))
	}
	warning := cleanupMessage(remainingFolders(left))
	r.mu.Lock()
	defer r.mu.Unlock()
	r.busy, r.question, r.stopping = false, nil, true
	for _, m := range r.messages {
		if m.Kind == "approval" && !m.Done || m.Kind == "question" && !m.Answered {
			m.Done, m.Answered = m.Kind == "approval", m.Kind == "question"
			r.touch(m)
		}
	}
	if m := r.message("cleanup"); m != nil {
		if warning == "" {
			warning = "The practice folders were deleted."
		}
		m.Text = warning
		r.touch(m)
	} else if warning != "" {
		r.add(chatMessage{ID: "cleanup", Kind: "tool", Text: warning})
	}
	if why != "" {
		r.add(chatMessage{ID: "end", Kind: "tool", Text: why})
	}
}

func remainingFolders(paths []string) []string {
	return slices.DeleteFunc(slices.Clone(paths), func(p string) bool {
		_, err := os.Lstat(p)
		return errors.Is(err, os.ErrNotExist)
	})
}

func cleanupMessage(paths []string) string {
	var unique []string
	for _, p := range paths {
		if p != "" && !slices.Contains(unique, p) {
			unique = append(unique, p)
		}
	}
	if len(unique) == 0 {
		return ""
	}
	return "The practice folder couldn’t be deleted: " + strings.Join(unique, ", ") + ". The next exercise tries again."
}

// launch prepares the folder, binds the engine to it and has OpenCode started,
// in that order. runs is false when OpenCode surely does not run.
func (r *exerciseRun) launch(key string) (why string, runs bool) {
	ask := func(op string, limit time.Duration, data any) exerciseReply {
		ctx, cancel := context.WithTimeout(context.Background(), limit)
		defer cancel()
		return r.node.practise(ctx, op, data)
	}
	if a := ask(opPrepare, 20*time.Second, map[string]any{"practice": r.Project()}); !a.OK {
		return noStart + "The practice project couldn’t be prepared.", false
	}
	if r.isStopping() {
		return "", false
	}
	if r.Bind() != nil {
		return noStart + "The practice project couldn’t be prepared.", false
	}
	prompt := r.Prompt()
	request := prompt.Text
	switch prompt.ID[0] {
	case '0', '2':
		request = "Use /nitm:factory for this task.\n\n" + request
	case '3':
		request = "Use /nitm:factory for this task.\n\n" + request + "\n\nPause after we confirm the plan, before coding."
	}
	start := map[string]any{"id": r.ID(), "practice": r.Project(), "state": r.State(), "request": request}
	if key != "" {
		start["key"] = key
	}
	a := ask(opStart, 10*time.Second, start)
	if a.Code == codeNoAnswer {
		r.end(false, noStart+"No answer came from the part that runs OpenCode.")
	}
	if a.OK || a.Code == codeNoAnswer {
		r.mu.Lock()
		r.started = true
		r.mu.Unlock()
		return "", true
	}
	if a.Code == "key" {
		return noStart + "The API key can’t be used.", false
	}
	return noStart + "OpenCode couldn’t be run.", false
}

// follow looks at the folder until OpenCode and everything it started has ended.
func (r *exerciseRun) follow(every, ending, alone time.Duration) {
	stop, wait := r.stop, every
	for {
		select {
		case <-stop:
			stop, wait = nil, ending
		case <-time.After(wait):
		}
		if stop != nil && !r.isStopping() {
			if r.Look() != nil {
				r.end(false, "The practice folder holds a link or too much, so the exercise was stopped.")
			} else if now, err := r.Now(); err == nil {
				r.decided(now)
			}
			r.mu.Lock()
			gone := time.Since(r.seen) > alone
			r.mu.Unlock()
			if gone {
				r.end(false, "The page was closed, so the exercise was stopped.")
			}
			continue
		}
		if stop == nil {
			r.mu.Lock()
			finish, ended := r.finish, r.ended != nil
			r.mu.Unlock()
			if !ended {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				r.node.practise(ctx, opStop, map[string]any{"id": r.ID(), "finished": finish})
				cancel()
				r.take(context.Background(), false)
			}
		}
		r.mu.Lock()
		ended := r.ended != nil
		r.mu.Unlock()
		if ended {
			return
		}
	}
}

func endedWhy(e *exerciseEvent) string {
	switch e.Reason {
	case "stopped", "finished":
		return ""
	case "page_gone":
		return "The page was closed, so the exercise was stopped."
	case "chat_full":
		return "The chat reached its limit of 1 MB, so the exercise was stopped."
	case "crashed":
		return "OpenCode stopped by itself, so the exercise ended."
	case "not_started":
		return noStart + e.Text
	}
	return "The exercise was stopped to protect your files: " + e.Text
}

// ---------- The chat ----------

// take reads the events since the last time. The parent counts every request for
// them as a sign that the page is open, so only the page's own requests do that
// while it runs.
func (r *exerciseRun) take(ctx context.Context, page bool) {
	r.taken.Lock()
	defer r.taken.Unlock()
	r.mu.Lock()
	if page {
		r.seen = time.Now()
	}
	next, idle := r.next, !r.started || r.ended != nil
	r.mu.Unlock()
	for more := !idle; more; {
		limited, cancel := context.WithTimeout(ctx, 3*time.Second)
		a := r.node.practise(limited, opEvents, map[string]any{"id": r.ID(), "after": next})
		cancel()
		if !a.OK {
			// A parent that no longer knows the exercise has ended it.
			if a.Code == "unknown" {
				r.hear(exerciseEvent{Type: "ended", Reason: "crashed", Complete: true})
			}
			return
		}
		for _, e := range a.Events {
			for _, q := range r.hear(e) {
				_ = r.Question(q) // a folder that can't be read shows at the next look
			}
		}
		more = a.More && a.Next > next
		next = a.Next
		r.mu.Lock()
		r.next = next
		r.mu.Unlock()
	}
}

// hear adds one event to the chat, and returns what the engine is to know.
func (r *exerciseRun) hear(e exerciseEvent) (tell []engine.PracticeQuestion) {
	r.mu.Lock()
	defer r.mu.Unlock()
	switch e.Type {
	case "message":
		if m := r.message(e.ID); m != nil { // a longer text comes in parts
			m.Text += e.Text
			r.touch(m)
			return nil
		}
		from := "agent"
		if e.Role == "user" {
			from = "user"
		}
		r.add(chatMessage{ID: e.ID, From: from, Text: e.Text})
	case "step":
		text := stepText(e)
		if m := r.message(e.ID); m != nil {
			m.Text = text
			r.touch(m)
			return nil
		}
		r.add(chatMessage{ID: e.ID, Kind: "tool", Text: text})
	case "state":
		r.busy = e.Busy
	case "error":
		r.add(chatMessage{ID: fmt.Sprintf("error-%d", len(r.messages)), Kind: "tool", Text: "The model’s provider refused: " + e.Text})
	case "question":
		if len(e.Fields) == 0 {
			return nil
		}
		r.question = &openQuestion{id: e.ID, fields: e.Fields}
		r.ask(r.question)
		return []engine.PracticeQuestion{{ID: e.ID}}
	case "question_closed":
		if r.question != nil && r.question.id == e.ID {
			r.question = nil
		}
		for _, m := range r.messages {
			if m.Kind == "question" && !m.Answered && strings.HasPrefix(m.ID, e.ID+"/") {
				m.Answered = true
				r.touch(m)
			}
		}
		if e.Outcome == "answered" {
			return []engine.PracticeQuestion{{ID: e.ID, Answered: true}}
		}
		return []engine.PracticeQuestion{{ID: e.ID, Closed: true}}
	case "ended":
		r.ended = &e
		r.busy = false
		if !r.stopping { // drive has the rest to do
			r.stopping = true
			close(r.stop)
		}
	}
	return nil
}

func (q *openQuestion) at() string { return fmt.Sprintf("%s/%d", q.id, len(q.answers)) }

// ask shows the next field. The caller holds the lock.
func (r *exerciseRun) ask(q *openQuestion) {
	f := q.fields[len(q.answers)]
	text := f.Text
	if text == "" {
		text = f.Title
	}
	var labels []string
	for _, o := range f.Options {
		labels = append(labels, o.Label)
		if o.Description != "" {
			text += "\n\n- " + o.Label + ": " + o.Description
		}
	}
	if f.Multiple {
		text += "\n\nYou can name several, with commas between them."
	}
	r.add(chatMessage{ID: q.at(), Kind: "question", Text: text, Options: labels})
}

// answered marks a field and shows the user's words. The caller holds the lock.
func (r *exerciseRun) answered(field, text string) {
	if m := r.message(field); m != nil {
		m.Answered = true
		r.touch(m)
	}
	if r.message(field+"/answer") == nil {
		r.add(chatMessage{ID: field + "/answer", From: "user", Text: text})
	}
}

// decided shows a decision that waits as a card, and marks one that no longer does.
func (r *exerciseRun) decided(now engine.ExerciseNow) {
	r.mu.Lock()
	defer r.mu.Unlock()
	id := ""
	if now.Decision != nil {
		id = now.Decision.DecisionID
	}
	if id == r.decision || r.stopping {
		return
	}
	if m := r.message("decision-" + r.decision); m != nil {
		m.Done = true
		r.touch(m)
	}
	r.decision = id
	if m := r.message("decision-" + id); m != nil {
		m.Done = false
		r.touch(m)
	} else if id != "" {
		r.add(chatMessage{ID: "decision-" + id, Kind: "approval", Job: now.Decision.Job, DecisionID: id, Label: waitingFor[now.Decision.Kind]})
	}
}

func (r *exerciseRun) message(id string) *chatMessage {
	if i := slices.IndexFunc(r.messages, func(m *chatMessage) bool { return m.ID == id }); i >= 0 {
		return r.messages[i]
	}
	return nil
}
func (r *exerciseRun) touch(m *chatMessage) { r.changes++; m.changed = r.changes }
func (r *exerciseRun) add(m chatMessage)    { r.touch(&m); r.messages = append(r.messages, &m) }

func (r *exerciseRun) chat(after int) exerciseChat {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := exerciseChat{Cursor: r.changes, Agent: "working", Messages: []chatMessage{}}
	switch {
	case r.stopping || r.ended != nil:
		out.Agent = "stopped"
	case !r.busy || r.question != nil || r.decision != "":
		out.Agent = "waiting"
	}
	for _, m := range r.messages {
		if m.changed > after {
			out.Messages = append(out.Messages, *m)
		}
	}
	return out
}

// stepWords are what a tool does, while it does it and after.
var stepWords = map[string][2]string{"read": {"Reading", "Read"}, "edit": {"Editing", "Edited"}, "write": {"Writing", "Wrote"}, "patch": {"Editing", "Edited"},
	"glob": {"Looking for", "Looked for"}, "grep": {"Searching for", "Searched for"}, "skill": {"Opening the instructions", "Opened the instructions"},
	"subagent": {"Asking the helper", "Asked the helper"}, "practice_run_tests": {"Running the tests", "Ran the tests"},
	"practice_factory_transition": {"Updating the job", "Updated the job"}, "practice_factory_wait": {"Waiting for your decision", "Looked for your decision"}}

func stepText(e exerciseEvent) string {
	words, known := stepWords[e.Tool]
	about := e.About
	switch {
	case !known && strings.HasPrefix(e.Tool, "practice_git_"):
		words = [2]string{"Using Git", "Used Git"}
	case !known:
		words, about = [2]string{"Using", "Used"}, strings.TrimPrefix(e.Tool, "practice_")
	case strings.HasPrefix(e.Tool, "practice_"):
		about = ""
	}
	text := words[1]
	if e.Status == "running" {
		text = words[0]
	}
	if about != "" {
		text += " " + about
	}
	switch e.Status {
	case "running":
		text += "…"
	case "failed":
		text += ": this didn’t work"
	}
	return text
}
