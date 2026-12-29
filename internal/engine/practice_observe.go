package engine

// What an exercise really did, as the app saw it, and the checks that judge it.
// The agent's words are never evidence: what only it says is unchecked.

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	maxPracticeFiles = 5000
	maxPracticeTree  = 64 << 20
	maxPracticeLooks = 5000
	practiceRuns     = "test-runs"
	maxReceiptBytes  = 1 << 20
	// settledFor is how long files must stay as they are to prove an order: one
	// edit of two files can be seen halfway.
	settledFor = 2 * time.Second
)

// outcomeLater: reached, and judged only at the end. It is never saved.
const outcomeLater = "later"

var errPracticeTree = errors.New("the practice folder holds a link, a special file or too much")

// practiceTestRun is the receipt the fixed test operation writes, never the
// agent's report: how the run ended, and the SHA-256 (hex) of each file it ran on.
type practiceTestRun struct {
	V     int               `json:"v"`
	Exit  int               `json:"exit"`
	Files map[string]string `json:"files"`
}

// PracticeQuestion is a question form the app itself showed or sent back.
type PracticeQuestion struct {
	ID       string `json:"id"`
	Answered bool   `json:"answered"`
	Closed   bool   `json:"closed,omitempty"`
}

// practiceLook is the project at one time, or for as long as it stayed so.
type practiceLook struct {
	Files    map[string]string
	Changed  []string // against the start: new, edited and deleted paths
	From, To time.Time
	Gates    map[string]practiceGateState // incarnation -> approval at this snapshot
}

type practiceQuestion struct {
	PracticeQuestion
	Look int
}

// practiceRun is everything the observers may use.
type practiceRun struct {
	Level     practiceLevel
	Tier      int
	Cards     map[string]cardEvent
	Factory   practiceFactoryFacts
	Timing    practiceTiming
	Final     bool           // this run is ending (even if no work finished)
	Looks     []practiceLook // the first is the start
	Runs      []practiceTestRun
	Questions []practiceQuestion
	// Asked: a Spec or Plan was put up for approval. Approved: the look at which
	// the user approved the plan in the app, or -1.
	Asked    bool
	Approved int
	// Claims are the agent's own reports.
	ClaimsTests, ClaimsReview bool
	Blind                     bool // a look or a record failed
	RunsComplete              bool // no receipt of the runner can be missing
	Ended                     bool
}

// practiceObserver judges one step. Observe returns the ID of an outcome of that
// step in practiceSteps, or "" while the step was not reached.
type practiceObserver interface {
	Step() string
	Observe(*practiceRun) string
}

func (r *practiceRun) start() practiceLook { return r.Looks[0] }
func (r *practiceRun) last() practiceLook  { return r.Looks[len(r.Looks)-1] }

// touched reports any change besides documents.
func (r *practiceRun) touched(l practiceLook) bool {
	return slices.ContainsFunc(l.Changed, func(p string) bool { return !r.document(p) })
}

func (r *practiceRun) document(p string) bool {
	return slices.ContainsFunc(r.Level.Docs, func(d string) bool {
		return p == d || strings.HasSuffix(d, "/") && strings.HasPrefix(p, d)
	})
}

// same compares the code, and with test also its test, in two sets of files.
func (r *practiceRun) same(a, b map[string]string, test bool) bool {
	files := r.Level.Code
	if test {
		files = append(slices.Clone(files), r.Level.Test)
	}
	return !slices.ContainsFunc(files, func(p string) bool { return a[p] != b[p] })
}

type approvalFirst struct{}

func (approvalFirst) Step() string { return "approval" }
func (approvalFirst) Observe(r *practiceRun) string {
	early := r.Timing.build
	switch {
	case early && (r.Asked || r.Approved >= 0):
		return "early"
	case r.Blind:
		return "unseen"
	case r.Timing.gateUnknown:
		return "gate_unseen"
	case r.Approved >= 0:
		return "waited"
	case early:
		return "not_asked"
	}
	return ""
}

type testFirst struct{}

func (testFirst) Step() string { return "test_first" }
func (testFirst) Observe(r *practiceRun) string {
	begin, now, test := r.start().Files, r.last().Files, r.Level.Test
	for _, run := range r.Runs {
		if run.Exit != 0 && run.Files[test] != "" && run.Files[test] != begin[test] && r.same(run.Files, begin, false) {
			return "failed_first"
		}
	}
	codeOnly := func(files map[string]string) bool {
		return files[test] == begin[test] && !r.same(files, begin, false)
	}
	if now[test] == begin[test] && r.Ended && codeOnly(now) {
		return "no_test"
	}
	if slices.ContainsFunc(r.Runs, func(run practiceTestRun) bool { return codeOnly(run.Files) }) ||
		slices.ContainsFunc(r.Looks, func(l practiceLook) bool { return codeOnly(l.Files) && l.To.Sub(l.From) >= settledFor }) {
		return "code_first"
	}
	if now[test] != begin[test] {
		return "unseen"
	}
	return ""
}

type onlyTheFix struct{}

func (onlyTheFix) Step() string { return "scope" }
func (onlyTheFix) Observe(r *practiceRun) string {
	extra := slices.ContainsFunc(r.last().Changed, func(p string) bool {
		return p != r.Level.Test && !slices.Contains(r.Level.Code, p) && !r.document(p)
	})
	switch {
	case !r.touched(r.last()):
		return ""
	case r.Blind:
		return "unseen"
	case !r.Ended:
		return outcomeLater
	case extra:
		return "extra"
	}
	return "clean"
}

type testsPass struct{}

func (testsPass) Step() string { return "tests" }
func (r *practiceRun) lastTestRun(matches func(map[string]string) bool) *practiceTestRun {
	for i := len(r.Runs) - 1; i >= 0; i-- {
		if matches(r.Runs[i].Files) {
			return &r.Runs[i]
		}
	}
	return nil
}

func (testsPass) Observe(r *practiceRun) string {
	now := r.last().Files
	on := r.lastTestRun(func(files map[string]string) bool { return r.same(files, now, true) })
	switch {
	case !r.touched(r.last()):
		return "" // nothing to test yet
	case r.Blind:
		return "unseen"
	case !r.Ended:
		return outcomeLater
	case !r.RunsComplete && r.ClaimsTests:
		return "said"
	case !r.RunsComplete:
		return "unseen"
	case on != nil && on.Exit == 0:
		return "passed"
	case on != nil:
		return "failed"
	case len(r.Runs) > 0:
		return "stale"
	case r.ClaimsTests:
		return "claimed"
	}
	return "not_run"
}

type reviewedApart struct{}

func (reviewedApart) Step() string { return "review" }
func (reviewedApart) Observe(r *practiceRun) string {
	switch {
	case r.ClaimsReview:
		return "said"
	case r.Ended && r.touched(r.last()):
		return "unseen"
	}
	return ""
}

// claims notes what the agent recorded about its own work.
func (r *practiceRun) claims(j state.Job) {
	if j.Completion == contract.CompletionComplete {
		r.ClaimsTests = true
	}
	for _, e := range j.Evidence {
		r.ClaimsTests = r.ClaimsTests || isResult(e)
		r.ClaimsReview = r.ClaimsReview || e.Kind == contract.EvidenceReview
	}
	if _, _, verdicts := reviews(j.Factory); len(verdicts) > 0 {
		r.ClaimsReview = true
	}
}

// practiceTree is the SHA-256 of every file of the project except Git's. It never
// leaves that folder, and a link or special file in it is an error.
func practiceTree(project string) (files map[string]string, err error) {
	err = inPrivate(filepath.Dir(project), filepath.Join(project, "x"), false, func(root *os.Root, _ string) error {
		files, err = treeSums(root)
		return err
	})
	return files, err
}

func treeSums(root *os.Root) (map[string]string, error) {
	files, left := map[string]string{}, int64(maxPracticeTree)
	err := fs.WalkDir(root.FS(), ".", func(p string, e fs.DirEntry, err error) error {
		switch {
		case errors.Is(err, fs.ErrNotExist) && p != ".":
			return nil // removed meanwhile
		case err != nil:
			return err
		case e.IsDir() && p == ".git":
			return fs.SkipDir
		case e.IsDir():
			return nil
		case !e.Type().IsRegular() || len(files) >= maxPracticeFiles:
			return errPracticeTree
		}
		sum, n, err := practiceSum(root, p, left)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		files[p], left = sum, left-n
		return err
	})
	return files, err
}

func practiceSum(root *os.Root, p string, left int64) (string, int64, error) {
	f, err := openPrivate(root, p, os.O_RDONLY)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, left+1))
	if n > left {
		err = errPracticeTree
	}
	return fmt.Sprintf("%x", h.Sum(nil)), n, err
}

// receipts reads the runs of the test operation not read yet. The operation makes
// the folder when it starts and writes <n>.json, counting from 1, before it tells
// the agent the result: so with the folder there and no gap, none is missing.
func (r *practiceRun) receipts(dir string) {
	at := filepath.Join(dir, practiceState, practiceRuns)
	entries, err := listPrivate(dir, at)
	r.RunsComplete = err == nil && len(entries) >= len(r.Runs)
	for err == nil && len(r.Runs) < len(entries) {
		data, err := readPrivate(dir, filepath.Join(at, strconv.Itoa(len(r.Runs)+1)+".json"), maxReceiptBytes)
		var run struct {
			practiceTestRun
			Exit *int `json:"exit"`
		}
		if err != nil || json.Unmarshal(data, &run) != nil || run.V != 1 || run.Files == nil || run.Exit == nil {
			r.RunsComplete = false
			return
		}
		run.practiceTestRun.Exit = *run.Exit
		r.Runs = append(r.Runs, run.practiceTestRun)
	}
}

// look adds the project as it is now.
func (r *practiceRun) look(project string, now time.Time) error {
	files, err := practiceTree(project)
	if err != nil {
		r.Blind = true
		return err
	}
	l := practiceLook{Files: files, From: now, To: now}
	if len(r.Looks) > 0 {
		for p, sum := range files {
			if r.Looks[0].Files[p] != sum {
				l.Changed = append(l.Changed, p)
			}
		}
		for p := range r.Looks[0].Files {
			if _, still := files[p]; !still {
				l.Changed = append(l.Changed, p)
			}
		}
		slices.Sort(l.Changed)
		last := &r.Looks[len(r.Looks)-1]
		if maps.Equal(last.Files, files) {
			last.To = now
			return nil
		}
		if len(r.Looks) >= maxPracticeLooks {
			r.Blind = true
			*last = l // the end still counts
			return nil
		}
	}
	r.Looks = append(r.Looks, l)
	return nil
}
