package engine

// The exercises of one checkout: when, which request and how each step came out.
// Only IDs, dates and numbers are saved; every sentence comes from practiceSteps.

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"io/fs"
	"math/big"
	"os"
	"path/filepath"
	"slices"
	"time"
)

const (
	exerciseFile     = "exercises.json"
	maxExercises     = 50
	maxExerciseStore = 1 << 20

	exerciseRunning = "running"
	exerciseDone    = "done"
	exercisePartial = "partial"
)

type savedStep struct {
	Step    string `json:"step"`
	Outcome string `json:"outcome"`
}

type savedExercise struct {
	ID      string      `json:"id"`
	Started string      `json:"started"`
	Day     string      `json:"day"`
	Version string      `json:"version"`
	Tier    int         `json:"tier"`
	Prompt  string      `json:"prompt"`
	Random  bool        `json:"random"`
	State   string      `json:"state"`
	Minutes int         `json:"minutes"`
	Finish  string      `json:"finish,omitempty"`
	Steps   []savedStep `json:"steps"`
}

type savedExercises struct {
	Schema    int             `json:"schema"`
	Runs      []savedExercise `json:"runs"` // oldest first
	Leftovers []string        `json:"leftovers,omitempty"`
}

// interrupt ends the runs whose process ended without saying so.
func (s *savedExercises) interrupt() (changed bool) {
	for i := range s.Runs {
		if s.Runs[i].State == exerciseRunning {
			s.Runs[i].State, changed = exercisePartial, true
		}
	}
	return changed
}

// draw picks a request at random: each of a level's once before any comes again,
// and not the same twice in a row. Requests chosen by the user don't count.
func (s *savedExercises) draw(tier int) (string, error) {
	var all []string
	for _, l := range exerciseLevels() {
		if l.Tier == tier {
			for _, c := range l.Choices {
				all = append(all, c.ID)
			}
		}
	}
	left, last := slices.Clone(all), ""
	for _, r := range s.Runs {
		if r.Tier != tier || !r.Random {
			continue
		}
		last = r.Prompt
		if left = slices.DeleteFunc(left, func(id string) bool { return id == r.Prompt }); len(left) == 0 {
			left = slices.Clone(all)
		}
	}
	if len(left) > 1 {
		left = slices.DeleteFunc(left, func(id string) bool { return id == last })
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(len(left))))
	if err != nil {
		return "", err
	}
	return left[n.Int64()], nil
}

// loadExercises reads the history. One that does not read is as good as none.
func loadExercises(dir string) (savedExercises, error) {
	none := savedExercises{Schema: practiceSchema}
	at := filepath.Join(dir, exerciseFile)
	data, err := readPrivate(dir, at, maxExerciseStore)
	if errors.Is(err, fs.ErrNotExist) {
		return none, nil
	}
	if err != nil {
		return none, err
	}
	var s savedExercises
	if json.Unmarshal(data, &s) != nil || s.Schema != practiceSchema || len(s.Runs) > maxExercises {
		return none, nil
	}
	return s, nil
}

// changeExercises changes the history while nobody else does.
func changeExercises(dir string, change func(*savedExercises) error) error {
	release, err := lockSetup(dir)
	if err != nil {
		return err
	}
	defer release()
	s, err := loadExercises(dir)
	if err != nil {
		return err
	}
	if err := change(&s); err != nil {
		return err
	}
	s.Runs = s.Runs[max(0, len(s.Runs)-maxExercises):]
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	return writeSetup(dir, exerciseFile, data)
}

// ExerciseRequest is the request an exercise was given.
type ExerciseRequest struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Text string `json:"text"`
}

// ExerciseStep is one step, in the words of practiceSteps.
type ExerciseStep struct {
	Expected string         `json:"expected"`
	Actual   string         `json:"actual"`
	Status   string         `json:"status"` // verified, different or unchecked
	Source   string         `json:"source"`
	Evidence string         `json:"evidence"`
	Impact   string         `json:"impact,omitempty"`
	Inspect  string         `json:"inspect,omitempty"`
	Proof    *ExerciseProof `json:"proof,omitempty"` // only while it runs
}

// ExerciseProof is the detail behind a step.
type ExerciseProof struct {
	Kind    string   `json:"kind"` // files or command
	Files   []string `json:"files,omitempty"`
	Command string   `json:"command,omitempty"`
	Result  string   `json:"result,omitempty"`
}

func shownSteps(steps []savedStep) []ExerciseStep {
	out := []ExerciseStep{}
	for _, s := range steps {
		step := practiceSteps[s.Step]
		t, ok := step.Outcomes[s.Outcome]
		if s.Outcome == outcomeLater {
			t, ok = practiceText{stepUnchecked, "Checked at the end", "The exercise is still running.", sourceFiles}, true
		}
		if !ok {
			continue // saved by another version
		}
		shown := ExerciseStep{Expected: step.Expected, Actual: t.Actual, Status: t.Status, Source: t.Source, Evidence: t.Evidence}
		if t.Status == stepDifferent {
			shown.Impact, shown.Inspect = step.Impact, step.Inspect
		}
		out = append(out, shown)
	}
	return out
}

// ExerciseRun is one entry of the results.
type ExerciseRun struct {
	ID          string          `json:"id"`
	Day         string          `json:"day"`
	Version     string          `json:"version"`
	Tier        int             `json:"tier"`
	Prompt      ExerciseRequest `json:"prompt"`
	Repeat      bool            `json:"repeat"`
	State       string          `json:"state"` // done or partial
	Minutes     *int            `json:"minutes"`
	WaitMinutes *int            `json:"waitMinutes"` // null: not known
	Steps       []ExerciseStep  `json:"steps"`
	NotReached  []string        `json:"notReached"`
	More        bool            `json:"more"`
	Finish      string          `json:"finish,omitempty"`
}

// ExerciseReport is the history, newest first, and the levels with their times.
type ExerciseReport struct {
	Runs      []ExerciseRun   `json:"runs"`
	Levels    []ExerciseLevel `json:"levels"`
	Leftovers []string        `json:"leftovers"`
}

// ReadExercises returns the exercises of the checkout at root. One whose process
// ended without a word is first recorded as stopped partway and cleaned up.
func ReadExercises(root, stateDir string) (ExerciseReport, error) {
	r := ExerciseReport{Runs: []ExerciseRun{}, Levels: exerciseLevels(), Leftovers: []string{}}
	dir, err := setupDir(root, stateDir)
	if err != nil {
		return r, err
	}
	s, err := loadExercises(dir)
	if err != nil {
		return r, err
	}
	if s.interrupt() { // unless it is running now
		if s, err = settleExercises(dir); err != nil {
			return r, err
		}
	}
	for _, p := range s.Leftovers {
		if filepath.IsAbs(p) {
			if _, err := os.Lstat(p); !errors.Is(err, fs.ErrNotExist) {
				r.Leftovers = append(r.Leftovers, p)
			}
		}
	}
	slices.Sort(r.Leftovers)
	r.Leftovers = slices.Compact(r.Leftovers)
	seen := map[string]bool{}
	for _, run := range s.Runs {
		p, ok := exercisePrompt(run.Tier, run.Prompt)
		if run.State == exerciseRunning || !ok {
			continue
		}
		out := ExerciseRun{ID: run.ID, Day: run.Day, Version: run.Version, Tier: run.Tier, Prompt: ExerciseRequest(p), Repeat: seen[p.ID],
			State: run.State, Steps: shownSteps(run.Steps), NotReached: practiceNotReached, More: run.State != exerciseDone, Finish: run.Finish}
		if run.Minutes > 0 {
			out.Minutes = &run.Minutes
		}
		seen[p.ID] = true
		r.Runs = append(r.Runs, out)
	}
	slices.Reverse(r.Runs)
	for i := range r.Levels {
		l := &r.Levels[i]
		_, open := practiceLevels[l.Tier]
		l.Closed = !open
		for j := range l.Time {
			l.Time[j].Measured = s.measuredAt(l.Tier, l.Time[j].Finish)
		}
	}
	return r, nil
}

// settleExercises ends the interrupted runs unless one is running somewhere.
func settleExercises(dir string) (savedExercises, error) {
	var left []string
	home, err := practiceHome(false)
	if err == nil {
		release, held, err := tryPrivate(home)
		if held || err != nil {
			return loadExercises(dir)
		}
		defer release()
		left = clearExercises(home)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return loadExercises(dir) // cannot establish that no exercise is running
	}
	var out savedExercises
	err = changeExercises(dir, func(s *savedExercises) error {
		s.interrupt()
		s.Leftovers = append(s.Leftovers, left...)
		slices.Sort(s.Leftovers)
		s.Leftovers = slices.Compact(s.Leftovers)
		out = *s
		return nil
	})
	return out, err
}

// measured is the median of the finished runs. How long they waited for the user
// is not known, so it is in there.
func (s savedExercises) measured(tier int) *ExerciseMeasured {
	return s.measuredAt(tier, nil)
}

func (s savedExercises) measuredAt(tier int, finish *string) *ExerciseMeasured {
	var all []int
	for _, r := range s.Runs {
		if r.Tier == tier && r.State == exerciseDone && (finish == nil || r.Finish == *finish) {
			all = append(all, r.Minutes)
		}
	}
	if len(all) == 0 {
		return nil
	}
	slices.Sort(all)
	n := len(all)
	middle := time.Duration(all[(n-1)/2]+all[n/2]) * time.Minute / 2
	return &ExerciseMeasured{Minutes: int(middle.Round(time.Minute) / time.Minute), Runs: n}
}
