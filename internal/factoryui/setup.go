package factoryui

// The setup checks behind the Evals page. The engine checks the checkout this
// server was started in; the parent process, asked over its own pipe, supplies
// what the installer knows. A request names no path and carries no facts.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

const (
	maxSetupBody  = 256
	maxRemoveBody = 2048
	opFacts       = "setup.facts"
	opRemove      = "setup.remove"
	opMark        = "setup.mark"
	// maxLine bounds a line of the parent, with its end.
	maxLine = engine.MaxSetupFacts
)

// factsTimeout leaves the check itself time within requestDeadline.
var factsTimeout = 8 * time.Second

// removeTimeout is for a removal and the facts after it.
var removeTimeout = 10 * time.Second

var (
	// writeTimeout is how long a parent may leave its pipe unread.
	writeTimeout = 2 * time.Second
	// helloTimeout is how long the first look waits for the parent to say hello.
	helloTimeout = 2 * time.Second
)

var errBusy = apiError{409, "busy", "A check is already running. Wait for it to finish."}

var errMarkElsewhere = apiError{409, "other_project", "This check is from another project. Nothing was changed."}

var errNotSaved = apiError{409, "not_saved", "This choice is not saved in .nitm/toolkit.json."}

var errMarkUnconfirmed = apiError{409, "save_unconfirmed", "Couldn’t check whether the choice was saved. Check again."}

// setupMark records that a suggestion is not needed, or takes that back.
type setupMark struct {
	ID        string `json:"id"`
	NotNeeded bool   `json:"notNeeded"`
}

// setupParent is the process that started this one, as far as setup goes.
type setupParent interface {
	// helper waits a moment for a parent that has only just started.
	helper(context.Context) engine.SetupHelper
	// setupFacts asks once and returns nil without a usable answer.
	setupFacts(context.Context) []byte
	// removes says whether the parent can remove what is not needed.
	removes(context.Context) bool
	// setupRemove asks once. facts is nil without a usable answer, and removal
	// is nil when nobody can say what happened.
	setupRemove(context.Context, []engine.SetupTopicRef) (facts []byte, removal *engine.SetupRemoval)
	// marks says whether the parent can record that a suggestion is not needed.
	marks(context.Context) bool
	// setupMark asks once; done is false when nothing is known to be saved.
	// facts may be nil after it was.
	setupMark(context.Context, setupMark) (facts []byte, done bool)
}

type setupRoutes struct {
	parent   setupParent
	checking sync.Mutex
}

var hexDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)

func (s *server) useParent(p setupParent) { s.setup.parent = p }

func (s *server) evals(ctx context.Context, w http.ResponseWriter) {
	root, err := engine.CheckoutRoot(s.root)
	if err != nil {
		fail(w, errUnavailable)
		return
	}
	var helper engine.SetupHelper
	if s.setup.parent != nil {
		helper = s.setup.parent.helper(ctx)
	}
	report, err := engine.ReadSetup(ctx, root, "", &helper)
	if err != nil {
		fail(w, errUnavailable)
		return
	}
	report.Project = projectID(root)
	s.sendEvals(ctx, w, root, report)
}

// evalsReport is the setup report with the exercises.
type evalsReport struct {
	engine.SetupReport
	Practice []engine.ExerciseRun `json:"practice"`
	Picker   *exercisePicker      `json:"picker,omitempty"`
	Exercise *exerciseReport      `json:"exercise,omitempty"`
}

func (s *server) sendEvals(ctx context.Context, w http.ResponseWriter, root string, report engine.SetupReport) {
	out := evalsReport{SetupReport: report}
	out.Practice, out.Picker, out.Exercise = s.exercises(ctx, root)
	s.sendView(w, out)
}

func (s *server) evalsCheck(ctx context.Context, w http.ResponseWriter, data []byte) {
	if body, ok := object(data); !ok || body == nil {
		fail(w, errInvalid)
		return
	}
	if !s.setup.checking.TryLock() {
		fail(w, errBusy)
		return
	}
	defer s.setup.checking.Unlock()
	root, err := engine.CheckoutRoot(s.root)
	if err != nil {
		fail(w, errUnavailable)
		return
	}
	var facts []byte
	if s.setup.parent != nil {
		facts = s.setup.parent.setupFacts(ctx)
	}
	report, err := engine.CheckSetup(ctx, root, "", facts)
	if err != nil {
		fail(w, errUnavailable)
		return
	}
	if facts == nil {
		// The date and version would be an earlier check's, not this one's.
		report.CheckedOn, report.Version = nil, ""
	}
	report.Project = projectID(root)
	s.sendEvals(ctx, w, root, report)
}

// evalsRemove has the parent remove parts the project does not need, then
// answers with a fresh check. The request names parts as they were shown, never
// a file: the parent plans again and removes nothing that changed. It needs the
// confirmation handed out for these items, once.
func (s *server) evalsRemove(ctx context.Context, w http.ResponseWriter, data []byte) {
	project, digest, topics, ok := removalRequest(data, true)
	if !ok {
		fail(w, errInvalid)
		return
	}
	if !s.setup.checking.TryLock() {
		fail(w, errBusy)
		return
	}
	defer s.setup.checking.Unlock()
	root, err := engine.CheckoutRoot(s.root)
	if err != nil {
		fail(w, errUnavailable)
		return
	}
	if project != projectID(root) {
		fail(w, errOtherProject)
		return
	}
	if !s.spend(digest, topics) {
		fail(w, errExpired)
		return
	}
	if s.setup.parent == nil || !s.setup.parent.removes(ctx) {
		fail(w, errUnavailable)
		return
	}
	facts, removal := s.setup.parent.setupRemove(ctx, topics)
	report, err := engine.CheckSetup(ctx, root, "", facts)
	if err != nil {
		fail(w, errUnavailable)
		return
	}
	if facts == nil {
		report.CheckedOn, report.Version = nil, ""
	}
	if removal == nil {
		removal = &engine.SetupRemoval{Unknown: true, Failed: []string{}, Held: []string{}}
	}
	report.Removal = removal
	report.Project = projectID(root)
	s.sendEvals(ctx, w, root, report)
}

// evalsMark has the parent record a suggestion as not needed, or undo that,
// then answers with a fresh check.
func (s *server) evalsMark(ctx context.Context, w http.ResponseWriter, data []byte) {
	body, ok := object(data, "project", "id", "notNeeded")
	project, isProject := body["project"].(string)
	id, isID := body["id"].(string)
	notNeeded, isBool := body["notNeeded"].(bool)
	if !ok || !isProject || !isID || !isBool || !hexDigest.MatchString(project) || !engine.ValidSetupMark(id) {
		fail(w, errInvalid)
		return
	}
	if !s.setup.checking.TryLock() {
		fail(w, errBusy)
		return
	}
	defer s.setup.checking.Unlock()
	root, err := engine.CheckoutRoot(s.root)
	if err != nil {
		fail(w, errUnavailable)
		return
	}
	if project != projectID(root) {
		fail(w, errMarkElsewhere)
		return
	}
	if s.setup.parent == nil || !s.setup.parent.marks(ctx) {
		fail(w, errUnavailable)
		return
	}
	facts, done := s.setup.parent.setupMark(ctx, setupMark{id, notNeeded})
	if !done {
		marked, known := engine.ReadSetupMark(ctx, root, id)
		if !known {
			fail(w, errMarkUnconfirmed)
			return
		}
		if marked != notNeeded {
			fail(w, errNotSaved)
			return
		}
		facts = nil // the current choice is known, but the check did not finish
	}
	report := engine.UncheckedSetupMark(root, id, notNeeded)
	if facts != nil {
		if refreshed, err := engine.CheckSetup(ctx, root, "", facts); err == nil && refreshed.Setup != nil &&
			!slices.ContainsFunc(refreshed.Setup.Unchecked, func(check engine.SetupUnchecked) bool { return check.ID == "facts" }) {
			report = refreshed
		}
	}
	report.Project = projectID(root)
	s.sendEvals(ctx, w, root, report)
}

// removalRequest reads {"project","topics":[{"id","digest"}]}, with the
// confirmation's "digest" when confirmed, and nothing else.
func removalRequest(data []byte, confirmed bool) (project, digest string, topics []engine.SetupTopicRef, ok bool) {
	keys := []string{"project", "topics"}
	if confirmed {
		keys = append(keys, "digest")
	}
	body, ok := object(data, keys...)
	project, isProject := body["project"].(string)
	digest, isDigest := body["digest"].(string)
	list, isList := body["topics"].([]any)
	if !ok || !isProject || !hexDigest.MatchString(project) || confirmed && (!isDigest || !hexDigest.MatchString(digest)) || !isList || len(list) > 16 {
		return "", "", nil, false
	}
	for _, item := range list {
		m, ok := item.(map[string]any)
		id, isID := m["id"].(string)
		of, isOf := m["digest"].(string)
		if !ok || !only(m, "id", "digest") || !isID || !isOf {
			return "", "", nil, false
		}
		topics = append(topics, engine.SetupTopicRef{ID: id, Digest: of})
	}
	return project, digest, topics, engine.ValidSetupTopics(topics)
}

// parentPipe is both ways of the pipe to the parent: whole lines out, one at a
// time, and typed lines in.
type parentPipe struct {
	writing chan struct{} // holds a token while the pipe is free
	out     io.Writer

	asking sync.Mutex // one setup request at a time; exercises don't wait for it

	mu          sync.Mutex
	canRemove   bool
	canMark     bool
	canPractise bool
	who         engine.SetupHelper
	waiting     map[string]chan []byte // requests without an answer yet, by ID
	closed      chan struct{}          // the process is stopping
	broken      chan struct{}          // the parent left a line unread
	heard       chan struct{}          // hello came
	silent      chan struct{}          // or did not in time
	asked       sync.Once
}

func newParentPipe(out io.Writer) *parentPipe {
	p := &parentPipe{out: out, waiting: map[string]chan []byte{}, writing: make(chan struct{}, 1), closed: make(chan struct{}), broken: make(chan struct{}),
		heard: make(chan struct{}), silent: make(chan struct{})}
	p.writing <- struct{}{}
	return p
}

// send writes one line, or gives up. Part of a line may then be in the pipe, so
// nothing more is written, and broken ends the process.
func (p *parentPipe) send(line processLine) error {
	var text bytes.Buffer
	e := json.NewEncoder(&text)
	e.SetEscapeHTML(false)
	if err := e.Encode(line); err != nil {
		return err
	}
	select {
	case <-p.writing: // whoever writes gives the token back or breaks the pipe
	case <-p.broken:
		return errStuck
	}
	wrote := make(chan error, 1)
	go func() { _, err := p.out.Write(text.Bytes()); wrote <- err }()
	select {
	case err := <-wrote:
		p.writing <- struct{}{}
		return err
	case <-time.After(writeTimeout):
		close(p.broken)
		return errStuck
	}
}

// helper is who the parent says it is. The server can be asked before the
// parent's first line was read, so the first questions wait for that line; a
// parent that stays silent is waited for once.
func (p *parentPipe) helper(ctx context.Context) engine.SetupHelper {
	p.asked.Do(func() { time.AfterFunc(helloTimeout, func() { close(p.silent) }) })
	select {
	case <-p.heard:
	case <-p.silent:
	case <-p.closed:
	case <-p.broken:
	case <-ctx.Done():
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.who
}

type parentReply struct {
	facts   []byte
	removal *engine.SetupRemoval
	saved   bool
}

var (
	errLine  = errors.New("not a line of this protocol")
	errStuck = errors.New("the parent does not read")
)

// receive takes one typed line. An error ends the process, as the two sides
// then no longer agree on what a line is.
func (p *parentPipe) receive(data []byte) error {
	var line struct {
		V           int      `json:"v"`
		Type        string   `json:"type"`
		ID          string   `json:"id"`
		Ops         []string `json:"ops"`
		Package     string   `json:"package"`
		Definitions string   `json:"definitions"`
	}
	if json.Unmarshal(data, &line) != nil || line.V != 1 {
		return errLine
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	switch line.Type {
	case "hello":
		for _, op := range line.Ops {
			if op == opFacts && p.who == (engine.SetupHelper{}) {
				p.who = engine.SetupHelper{Package: line.Package, Definitions: line.Definitions}
				if p.who != (engine.SetupHelper{}) {
					p.canRemove, p.canPractise = slices.Contains(line.Ops, opRemove), slices.Contains(line.Ops, opStart)
					p.canMark = slices.Contains(line.Ops, opMark)
					close(p.heard)
				}
			}
		}
	case "reply":
		if reply := p.waiting[line.ID]; reply != nil { // else late, repeated or never asked for
			delete(p.waiting, line.ID)
			reply <- bytes.Clone(data) // has room for the one answer
		}
	}
	return nil
}

func newRequestID() (string, error) {
	b := make([]byte, 16)
	_, err := rand.Read(b)
	return hex.EncodeToString(b), err
}

func (p *parentPipe) setupFacts(ctx context.Context) []byte {
	ctx, cancel := context.WithTimeout(ctx, factsTimeout)
	defer cancel()
	if p.helper(ctx) == (engine.SetupHelper{}) {
		return nil
	}
	return p.ask(ctx, processLine{Op: opFacts}).facts
}

func (p *parentPipe) removes(ctx context.Context) bool {
	p.helper(ctx)
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.canRemove
}

func (p *parentPipe) setupRemove(ctx context.Context, topics []engine.SetupTopicRef) ([]byte, *engine.SetupRemoval) {
	ctx, cancel := context.WithTimeout(ctx, removeTimeout)
	defer cancel()
	if !p.removes(ctx) {
		return nil, nil
	}
	reply := p.ask(ctx, processLine{Op: opRemove, Topics: &topics})
	return reply.facts, reply.removal
}

func (p *parentPipe) marks(ctx context.Context) bool {
	p.helper(ctx)
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.canMark
}

func (p *parentPipe) setupMark(ctx context.Context, mark setupMark) ([]byte, bool) {
	ctx, cancel := context.WithTimeout(ctx, factsTimeout)
	defer cancel()
	if !p.marks(ctx) {
		return nil, false
	}
	reply := p.ask(ctx, processLine{Op: opMark, Mark: &mark})
	return reply.facts, reply.saved
}

// ask sends one setup request and waits for its answer, which is empty without one.
func (p *parentPipe) ask(ctx context.Context, request processLine) parentReply {
	p.asking.Lock()
	defer p.asking.Unlock()
	var line struct {
		OK      bool            `json:"ok"`
		Saved   *bool           `json:"saved"`
		Facts   json.RawMessage `json:"facts"`
		Removal json.RawMessage `json:"removal"`
	}
	if data := p.request(ctx, request); data == nil || json.Unmarshal(data, &line) != nil {
		return parentReply{}
	}
	var from struct{ Package, Definitions string }
	if !line.OK || json.Unmarshal(line.Facts, &from) != nil || engine.SetupHelper(from) != p.helper(ctx) {
		line.Facts = nil
	}
	return parentReply{facts: line.Facts, removal: engine.DecodeSetupRemoval(line.Removal),
		saved: line.Saved != nil && *line.Saved || line.Saved == nil && line.OK}
}

// request sends one line and waits for the line that answers it, or nil.
func (p *parentPipe) request(ctx context.Context, request processLine) []byte {
	id, err := newRequestID()
	if err != nil {
		return nil
	}
	reply := make(chan []byte, 1)
	p.mu.Lock()
	p.waiting[id] = reply
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.waiting, id)
		p.mu.Unlock()
	}()
	request.V, request.Type, request.ID = 1, "request", id
	if p.send(request) != nil {
		return nil
	}
	select {
	case answer := <-reply:
		return answer
	case <-p.closed:
	case <-p.broken:
	case <-ctx.Done():
	}
	return nil
}

func (p *parentPipe) practises(ctx context.Context) bool {
	p.helper(ctx)
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.canPractise
}

// practise sends one request about an exercise. Several can wait at once, so
// that Stop never waits for another.
func (p *parentPipe) practise(ctx context.Context, op string, data any) (r exerciseReply) {
	none := exerciseReply{Code: codeNoAnswer}
	text, err := json.Marshal(data)
	if err != nil {
		return none
	}
	raw := json.RawMessage(text)
	answer := p.request(ctx, processLine{Op: op, Data: &raw})
	if answer == nil || json.Unmarshal(answer, &r) != nil {
		return none
	}
	return r
}
