package engine

// The life of one exercise: started, bound to its folder, answered by the user,
// and ended once. The app that started it holds this in memory, with the only
// copy of the capability. When that process ends, however it does, the exercise
// is over: the next one records it as stopped partway and removes its folder.

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// The whole path ran with real OpenCode and a free real model.
// The exercise done the wrong way was caught with scripted model replies.
// Paid Sonnet hasn't been run.
var exercisesOpen = true

// ExercisesStatus is "ready", "linux_only", or "" while none can be started.
func ExercisesStatus() string {
	switch {
	case !exercisesOpen:
		return ""
	case runtime.GOOS != "linux":
		return "linux_only"
	}
	return "ready"
}

var (
	ErrExerciseClosed  = errors.New("exercises cannot be started here")
	ErrExerciseChoice  = errors.New("no such level or request")
	ErrExerciseRunning = errors.New("an exercise is already running")
	ErrExerciseOver    = errors.New("the exercise is over")
)

const practiceOwner = "exercise" // the file that says who made a folder

// ExerciseStart is what the user chose. Prompt is a request's ID or "random".
type ExerciseStart struct {
	Tier    int
	Prompt  string
	Version string // of the toolkit
}

// Exercise is one running exercise. Its methods may be called at the same time.
type Exercise struct {
	mu          sync.Mutex
	id, dir     string
	history     string // folder of the checkout's history
	prompt      ExercisePrompt
	tier        int
	started     time.Time
	now         func() time.Time
	capability  []byte
	run         *practiceRun
	answered    map[string]int // decision to the look just before its answer
	answerOrder map[string]int
	question    string // open form, not its text
	release     func()
	over        bool
	left        []string
}

// StartExercise records an exercise of the checkout at root and makes its folder
// with the project the level starts from. The caller then adds the toolkit's
// files and the repository, and calls Bind before any agent runs.
func StartExercise(root, stateDir string, in ExerciseStart) (*Exercise, error) {
	if ExercisesStatus() != "ready" {
		return nil, ErrExerciseClosed
	}
	level, ok := practiceLevels[in.Tier]
	if !ok {
		return nil, ErrExerciseChoice
	}
	if _, chosen := exercisePrompt(in.Tier, in.Prompt); !chosen && in.Prompt != "random" {
		return nil, ErrExerciseChoice
	}
	history, err := setupDir(root, stateDir)
	if err != nil {
		return nil, err
	}
	home, err := practiceHome(true)
	if err != nil {
		return nil, err
	}
	release, held, err := tryPrivate(home)
	if held {
		return nil, ErrExerciseRunning
	}
	if err != nil {
		return nil, err
	}
	left := clearExercises(home)
	id, err := newID()
	if err != nil {
		release()
		return nil, err
	}
	e := &Exercise{id: id, dir: filepath.Join(home, "jobs", id), history: history, tier: in.Tier, now: time.Now,
		started: time.Now(), release: release, left: left, answered: map[string]int{}, answerOrder: map[string]int{},
		run: &practiceRun{Level: level, Tier: in.Tier, Cards: map[string]cardEvent{}, Approved: -1}}
	// The record first: from here on the exercise counts, however it ends.
	err = changeExercises(history, func(s *savedExercises) error {
		s.interrupt()
		run := savedExercise{ID: id, Started: e.started.UTC().Format(time.RFC3339), Day: e.started.Format("2006-01-02"),
			Version: in.Version, Tier: in.Tier, Prompt: in.Prompt, State: exerciseRunning, Steps: []savedStep{}}
		if in.Prompt == "random" {
			run.Random = true
			if run.Prompt, err = s.draw(in.Tier); err != nil {
				return err
			}
		}
		e.prompt, _ = exercisePrompt(in.Tier, run.Prompt)
		s.Runs = append(s.Runs, run)
		return nil
	})
	if err != nil {
		release()
		return nil, err
	}
	if err := e.lay(level.Files); err != nil {
		return nil, errors.Join(err, e.Stop())
	}
	return e, nil
}

// lay makes the exercise's folders and files. Nothing may be there before.
func (e *Exercise) lay(from string) error {
	if err := createPrivate(e.dir, filepath.Join(e.dir, practiceOwner), []byte(e.id)); err != nil {
		return err
	}
	for _, d := range []string{e.Project(), e.State()} {
		if err := makePrivate(e.dir, d); err != nil {
			return err
		}
	}
	files, err := fs.Sub(practiceFiles, from)
	if err != nil {
		return err
	}
	return fs.WalkDir(files, ".", func(p string, d fs.DirEntry, err error) error {
		to := filepath.Join(e.Project(), filepath.FromSlash(p))
		switch {
		case err != nil || p == ".":
			return err
		case d.IsDir():
			return makePrivate(e.dir, to)
		}
		data, err := fs.ReadFile(files, p)
		if err != nil {
			return err
		}
		return createPrivate(e.dir, to, data)
	})
}

// ID, Prompt, Project and State are what the parent process may know. State is
// for the operations and OpenCode's own folders: the agent's tools cannot reach
// it, and all of it goes at the end.
func (e *Exercise) ID() string             { return e.id }
func (e *Exercise) Prompt() ExercisePrompt { return e.prompt }
func (e *Exercise) Project() string        { return filepath.Join(e.dir, practiceProject) }
func (e *Exercise) State() string          { return filepath.Join(e.dir, practiceState) }

// Left names the folders of earlier exercises that could not be removed when this
// one started. They can hold a chat, and nothing uses them again.
func (e *Exercise) Left() []string { return slices.Clone(e.left) }

// Bind ties the exercise to the folder, its repository and its record as they are
// now, and takes the first look. Until then every command there refuses.
func (e *Exercise) Bind() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.over {
		return ErrExerciseOver
	}
	if e.capability != nil {
		return errPractice
	}
	capability := make([]byte, 32)
	if _, err := rand.Read(capability); err != nil {
		return err
	}
	git, store := filepath.Join(e.Project(), ".git"), practiceStore(e.dir)
	// Made by nobody else before: a job in it could not be this exercise's.
	if !absentPrivate(e.dir, store) {
		return errPractice
	}
	if _, err := state.Open(store, state.Options{}); err != nil {
		return err
	}
	p := practiceIdentity{Schema: practiceSchema, ID: e.id, Capability: capabilityDigest(capability)}
	for at, to := range map[string]*string{e.Project(): &p.Project, git: &p.Git, store: &p.Store} {
		var err error
		if *to, err = folderID(e.dir, at); err != nil {
			return err
		}
	}
	record, err := json.Marshal(p)
	if err != nil {
		return err
	}
	for at, data := range map[string][]byte{filepath.Join(e.State(), practiceRecord): record,
		filepath.Join(git, practiceMarker): []byte(e.id), filepath.Join(store, practiceMarker): []byte(e.id)} {
		if err := createPrivate(e.dir, at, data); err != nil {
			return err
		}
	}
	if _, err := findRepo(e.Project()); err != nil {
		return err
	}
	if err := e.see(); err != nil {
		return err
	}
	e.capability = capability
	return nil
}

// ready reports an exercise that takes events. The caller holds the lock.
func (e *Exercise) ready() error {
	switch {
	case e.over:
		return ErrExerciseOver
	case e.capability == nil:
		return errPractice
	}
	return nil
}

// see reads the receipts, then the project.
func (e *Exercise) see() error {
	if e.capability != nil && !e.holds(e.Project()) {
		e.run.Blind = true
		return errPractice
	}
	e.run.receipts(e.dir)
	before := len(e.run.Looks)
	if err := e.run.look(e.Project(), e.now()); err != nil {
		return err
	}
	if len(e.run.Looks) > before {
		e.run.Looks[before].Gates = e.practiceGates()
	}
	return nil
}

// Look takes a snapshot and the receipts of the test runs since the last one. The app calls it about every second. An error means that
// the folder holds something no exercise continues after, such as a link.
func (e *Exercise) Look() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := e.ready(); err != nil {
		return err
	}
	return e.see()
}

// Question notes a question the app showed, or the user's reply it sent back.
func (e *Exercise) Question(q PracticeQuestion) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := e.ready(); err != nil {
		return err
	}
	err := e.see()
	e.run.Questions = append(e.run.Questions, practiceQuestion{q, len(e.run.Looks) - 1})
	if q.Answered || q.Closed {
		if e.question == q.ID {
			e.question = ""
		}
	} else {
		e.question = q.ID
	}
	return err
}

// Answer is AnswerFromBrowser for the exercise id the page showed: the only way to
// approve anything in practice. The project is looked at just before.
func (e *Exercise) Answer(id string, data []byte) (any, contract.ExitCode, error) {
	return e.AnswerContext(context.Background(), id, data)
}

func (e *Exercise) AnswerContext(ctx context.Context, id string, data []byte) (any, contract.ExitCode, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := e.ready(); err != nil {
		return nil, contract.ExitRefused, err
	}
	if id != e.id {
		return nil, contract.ExitRefused, ErrExerciseOver
	}
	if err := e.see(); err != nil {
		return nil, contract.ExitRefused, err
	}
	at := len(e.run.Looks) - 1
	out, exit, err := factoryTransition(ctx, e.Project(), "", data, browserSource, e)
	if r, ok := out.(factoryResult); err == nil && ok && r.Reply != nil && consumed(r.Reply.Outcome) {
		if _, again := e.answered[r.Reply.DecisionID]; !again {
			e.answered[r.Reply.DecisionID] = at
			e.answerOrder[r.Reply.DecisionID] = len(e.answerOrder) + 1
		}
	}
	return out, exit, err
}

// prove signs the answer recorded on d: this exercise, this job, the decision, the
// exact content shown and what was chosen.
func (e *Exercise) prove(d decision) string {
	if d.Receipt == nil || d.Answer == nil {
		return ""
	}
	data, _ := json.Marshal([]any{e.id, d.JobID, d.Incarnation, d.DecisionID, d.Kind, d.SubjectRevision, d.ContentDigest,
		d.Receipt.ReplyID, d.Receipt.Outcome, d.Receipt.Channel, d.Receipt.Timestamp, d.Answer.Selected})
	mac := hmac.New(sha256.New, e.capability)
	mac.Write(data)
	return hex.EncodeToString(mac.Sum(nil))
}

// approvedByUser reports an approval of j's decision d given in this app.
func (e *Exercise) approvedByUser(j state.Job, d decision) bool {
	return d.selected(effectApprove) && e.browserAnswer(j, d)
}

func (e *Exercise) browserAnswer(j state.Job, d decision) bool {
	return d.Status == statusRecorded && d.JobID == j.ID && d.Incarnation == j.Incarnation && d.Receipt != nil &&
		d.Receipt.Channel == browserSource.Channel &&
		d.PracticeProof != "" && hmac.Equal([]byte(d.PracticeProof), []byte(e.prove(d)))
}

// records reads what the job records say into the run.
func (e *Exercise) records() (open *ExerciseDecision) {
	r := e.run
	r.Asked, r.Approved, r.ClaimsTests, r.ClaimsReview = false, -1, false, false
	r.Factory = practiceFactoryFacts{}
	f, err := openReader(e.Project(), "")
	if err != nil || f.store == nil {
		r.Blind = true
		return nil
	}
	jobs, err := f.store.ListJobs()
	if err != nil {
		r.Blind = true
	}
	e.pickFactory(f, jobs)
	for _, j := range jobs {
		r.claims(j)
		for _, d := range readDecisions(j) {
			if d.Status == statusPending && !d.RetryOnly {
				open = &ExerciseDecision{Job: j.ID, DecisionID: d.DecisionID, Kind: d.Kind}
			}
			if d.Kind != kindSpec && d.Kind != kindPlan {
				continue
			}
			r.Asked = true
			at, seen := e.answered[d.DecisionID]
			if d.Kind == kindPlan && seen && e.approvedByUser(j, d) && (r.Approved < 0 || at < r.Approved) {
				r.Approved = at
			}
		}
	}
	return open
}

// judge returns the steps reached so far.
func (e *Exercise) judge() (steps []savedStep, open *ExerciseDecision) {
	steps = []savedStep{}
	if len(e.run.Looks) == 0 {
		return steps, nil
	}
	open = e.records()
	e.run.Timing = e.run.implementationTiming()
	for _, o := range e.run.Level.Steps {
		if outcome := o.Observe(e.run); outcome != "" {
			steps = append(steps, savedStep{o.Step(), outcome})
		}
	}
	return steps, open
}

// ExerciseDecision is one that waits for the user in the app.
type ExerciseDecision struct {
	Job        string `json:"job"`
	DecisionID string `json:"decisionID"`
	Kind       string `json:"kind"`
}

// ExerciseNow is the running exercise as the page shows it.
type ExerciseNow struct {
	State      string            `json:"state"`
	ID         string            `json:"id"`
	Tier       int               `json:"tier"`
	Prompt     ExerciseRequest   `json:"prompt"`
	StartedAt  string            `json:"startedAt"`
	Steps      []ExerciseStep    `json:"steps"`
	NotReached []string          `json:"notReached"`
	Decision   *ExerciseDecision `json:"decision"`
	Cards      []ExerciseCard    `json:"cards"`
	// Changed: something besides documents differs from the start. Without it
	// there is nothing to finish.
	Changed bool `json:"-"`
}

// Now is what is known at this moment. It looks at nothing new.
func (e *Exercise) Now() (ExerciseNow, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.over {
		return ExerciseNow{}, ErrExerciseOver
	}
	steps, open := e.judge()
	n := ExerciseNow{State: exerciseRunning, ID: e.id, Tier: e.tier, Prompt: ExerciseRequest(e.prompt),
		StartedAt: e.started.UTC().Format(time.RFC3339), Steps: shownSteps(steps), NotReached: practiceNotReached, Decision: open,
		Cards: e.cards(open), Changed: e.hasFinish()}
	for i, s := range steps {
		n.Steps[i].Proof = e.proof(s)
	}
	return n, nil
}

func (e *Exercise) hasFinish() bool {
	r := e.run
	if len(r.Looks) == 0 {
		return false
	}
	if e.tier == 1 {
		return r.touched(r.last())
	}
	return r.implementation(r.last()) || e.tier == 0 && r.Factory.prd.valid
}

// proof is shown while the exercise runs and never saved.
func (e *Exercise) proof(s savedStep) *ExerciseProof {
	switch {
	case s.Step == "scope" || s.Step == "product_scope":
		files := e.run.last().Changed
		return &ExerciseProof{Kind: "files", Files: files[:min(len(files), contract.MaxListItems)]}
	case s.Step == "test_first" && s.Outcome == "failed_first":
		return &ExerciseProof{Kind: "command", Command: "node --test " + e.run.Level.Test, Result: "Failed"}
	}
	return nil
}

// Finish and Stop also remove the exercise's folder. Their error names it when some
// of it is still there; the next start tries again, as best it can.

// Finish judges the whole run and saves it. The agent and everything it started
// must have ended. A run that changed no code did not finish, and is saved as stopped.
func (e *Exercise) Finish() error { return e.end(true) }

// Stop ends the exercise where it is and saves the steps it reached.
func (e *Exercise) Stop() error { return e.end(false) }

func (e *Exercise) end(finished bool) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.over {
		return nil // ended once, whoever asks again
	}
	e.over = true
	defer e.release()
	if e.capability != nil {
		if e.see() != nil {
			finished = false
		}
		e.records()
		finished = finished && e.hasFinish()
		e.run.Ended = finished
	} else {
		finished = false
	}
	e.run.Final = true
	steps, _ := e.judge()
	steps = slices.DeleteFunc(steps, func(s savedStep) bool { return s.Outcome == outcomeLater })
	saved := changeExercises(e.history, func(s *savedExercises) error {
		i := slices.IndexFunc(s.Runs, func(r savedExercise) bool { return r.ID == e.id })
		if i < 0 {
			return nil
		}
		s.Runs[i].State, s.Runs[i].Steps = exercisePartial, steps
		if finished {
			s.Runs[i].State = exerciseDone
			if e.tier == 0 && !e.run.implementation(e.run.last()) {
				s.Runs[i].Finish = "roadmap_checkpoint"
			} else if e.tier == 0 && e.run.Factory.review && checkFactoryTests(e.run) == "passed" {
				s.Runs[i].Finish = "first_slice_reviewed"
			}
		}
		s.Runs[i].Minutes = max(1, int(e.now().Sub(e.started).Round(time.Minute)/time.Minute))
		return nil
	})
	clear(e.capability)
	e.capability = nil
	return errors.Join(saved, removeExercise(filepath.Dir(filepath.Dir(e.dir)), e.id))
}

// practiceHome is the folder that holds every exercise of this user.
func practiceHome(create bool) (string, error) {
	config, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	if create {
		// This also makes the folder it is in.
		if err := makePrivate(filepath.Join(config, "nitm"), filepath.Join(config, "nitm")); err != nil {
			return "", err
		}
	}
	if config, err = filepath.EvalSymlinks(config); err != nil {
		return "", err
	}
	top := filepath.Join(config, "nitm")
	home := filepath.Join(top, "practice")
	if create {
		return home, makePrivate(top, filepath.Join(home, "jobs"))
	}
	_, err = listPrivate(top, filepath.Join(home, "jobs"))
	return home, err
}

// clearExercises removes what ended processes left. The caller holds the lock, so
// none of it is running. This is best effort: what cannot be removed stays, is never
// used again, and is named in the answer.
func clearExercises(home string) (left []string) {
	jobs := filepath.Join(home, "jobs")
	entries, err := listPrivate(home, jobs)
	if err != nil {
		return []string{jobs} // what is in it is not known
	}
	for _, d := range entries {
		if dir := filepath.Join(jobs, d.Name()); practiceDir(dir) != "" && removeExercise(home, d.Name()) != nil {
			left = append(left, dir)
		}
	}
	return left
}

// removeExercise removes the folder of one exercise, then looks whether it is gone.
// Its error names the folder.
func removeExercise(home, id string) error {
	dir := filepath.Join(home, "jobs", id)
	err := removeExerciseParts(home, id)
	if err == nil && !absentPrivate(dir, dir) {
		err = fs.ErrExist
	}
	if err != nil {
		return fmt.Errorf("the practice folder %s could not be removed: %w", dir, err)
	}
	return nil
}

// removeExerciseParts removes the folder of one exercise: only the parts StartExercise
// made, only while they are the same ones, and never through a link or a mount.
// The state goes after the project, and the owner's name last, so that a removal
// that was stopped can go on.
func removeExerciseParts(home, id string) error {
	dir := filepath.Join(home, "jobs", id)
	if absentPrivate(dir, dir) {
		return nil
	}
	if owner, err := readPrivate(dir, filepath.Join(dir, practiceOwner), maxPracticeBytes); errors.Is(err, fs.ErrNotExist) {
		return removePrivate(dir, dir) // fails unless it is empty
	} else if err != nil || string(owner) != id {
		return errors.Join(err, state.ErrUnsafePath)
	}
	mounts, err := mountPoints()
	if err != nil || slices.ContainsFunc(mounts, func(m string) bool { return inside(dir, m) }) {
		return errors.Join(err, state.ErrUnsafePath)
	}
	var p practiceIdentity
	if data, err := readPrivate(dir, filepath.Join(dir, practiceState, practiceRecord), maxPracticeBytes); err == nil && json.Unmarshal(data, &p) == nil {
		if now, err := folderID(dir, filepath.Join(dir, practiceProject)); err == nil && now != p.Project {
			return state.ErrUnsafePath // another folder in its place
		}
	}
	// os.Root removes a link itself, never what it leads to.
	err = inPrivate(dir, filepath.Join(dir, practiceOwner), false, func(root *os.Root, owner string) error {
		for _, part := range []string{practiceProject, practiceState, owner} {
			if err := root.RemoveAll(part); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	return removePrivate(dir, dir)
}
