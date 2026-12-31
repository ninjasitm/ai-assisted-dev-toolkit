package engine

// nitm factory delivery decides which session an answer from the app goes to,
// and lets exactly one of `factory wait` and that session take it. It keeps
// private state beside the job store: no gate reads it, and it changes no job
// record.

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/filereplace"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// leaseFor is how long a granted delivery stays one session's to send.
var leaseFor = 30 * time.Second

// maxGrants ends the retries of a send nobody can confirm.
const maxGrants = 10

var waiterProbe = waiterState

// Who holds a decision's delivery.
const (
	heldByWait    = "wait"
	heldBySession = "session"
)

// cell is the delivery state of one decision, or the one lease a session has
// open (By is then the delivery ID). One file per version.
type cell struct {
	// Owner is the session that asked. An empty one may be inherited.
	Owner  string    `json:"owner,omitempty"`
	Holder string    `json:"holder,omitempty"`
	By     string    `json:"by,omitempty"` // the session holding the lease, or the waiter
	At     time.Time `json:"at"`           // when a waiter took it, then when it had replied
	Until  time.Time `json:"until"`
	Sent   bool      `json:"sent,omitempty"`
	// Open: the waiter that took it has not replied yet. It holds the lock on
	// takerDir until then, so an open one with that lock free died first.
	Open bool `json:"open,omitempty"`
	// Unsettled: a prior grant may have been sent, even when the latest
	// lease is cleanly released.
	Unsettled bool `json:"unsettled,omitempty"`
	Grants    int  `json:"grants,omitempty"`
	// Job completes a session's binding, where By is the incarnation.
	Job string `json:"job,omitempty"`
}

func (f *factoryRun) cellDir(j state.Job, decisionID string) string {
	return filepath.Join(f.stateDir+".delivery", j.Incarnation, decisionID)
}

func (f *factoryRun) slotDir(session string) string {
	sum := sha256.Sum256([]byte(session))
	return filepath.Join(f.stateDir+".delivery", "sessions", fmt.Sprintf("%x", sum[:16]))
}

// readCell returns the newest version and its number; no file is version 0.
func (f *factoryRun) readCell(j state.Job, decisionID string) (cell, int, error) {
	dir := f.cellDir(j, decisionID)
	if runtime.GOOS == "windows" {
		return f.readWindowsCell(j, func() (cell, int, error) { return f.readVersion(dir) })
	}
	return f.readVersion(dir)
}

func (f *factoryRun) readWindowsCell(j state.Job, read func() (cell, int, error)) (cell, int, error) {
	// Numbers, not syscall names, so this builds and is tested off Windows.
	const accessDenied, deletePending = syscall.Errno(5), syscall.Errno(303)
	c, version, err := read()
	original := err
	// ponytail: Windows retry sleeps can overrun a caller's deadline by up to 150 ms per refused read; pass in the budget if that matters.
	for delay := 10 * time.Millisecond; ; delay *= 2 {
		if !errors.Is(err, accessDenied) && !errors.Is(err, deletePending) && !filereplace.DeleteSharing(err) {
			return c, version, err
		}
		now, checkErr := f.jobOf(j.ID)
		if errors.Is(checkErr, state.ErrNotFound) || checkErr == nil && (now.Incarnation != j.Incarnation || now.Attributes[attrPruning] != "") {
			return c, version, errDeleted
		}
		if delay > 80*time.Millisecond {
			return c, version, original
		}
		time.Sleep(delay)
		c, version, err = read()
	}
}

func (f *factoryRun) readVersion(dir string) (c cell, version int, err error) {
	// A binding's older numbers go away, also while one is being read.
	for range 8 {
		if c, version, err = f.readNewest(dir); !errors.Is(err, fs.ErrNotExist) {
			break
		}
	}
	return c, version, err
}

func (f *factoryRun) readNewest(dir string) (c cell, version int, err error) {
	entries, err := listPrivate(f.stateDir, dir)
	if errors.Is(err, fs.ErrNotExist) {
		return c, 0, nil
	}
	if err != nil {
		return c, 0, err
	}
	for _, e := range entries {
		if n, err := strconv.Atoi(e.Name()); err == nil && n > version {
			version = n
		}
	}
	if version == 0 {
		return c, 0, nil
	}
	data, err := readPrivate(f.stateDir, filepath.Join(dir, strconv.Itoa(version)), 4096)
	if err != nil {
		return c, version, err
	}
	return c, version, json.Unmarshal(data, &c)
}

var errTaken = errors.New("another writer was first")

// writeVersion creates version+1, whole or not at all, and fails with errTaken
// when someone else already has. A decision's versions are never removed, so a
// late writer cannot reuse a number; for a binding see rebind.
func (f *factoryRun) writeVersion(dir string, version int, c cell) error {
	data, err := json.Marshal(c)
	if err != nil {
		return err
	}
	err = createPrivate(f.stateDir, filepath.Join(dir, strconv.Itoa(version+1)), data)
	if errors.Is(err, fs.ErrExist) {
		return errTaken
	}
	return err
}

// change applies edit to the cell until no other writer got in between. edit
// returns false to leave it as it is.
func (f *factoryRun) change(j state.Job, decisionID string, edit func(*cell) bool) (cell, error) {
	for {
		c, version, err := f.readCell(j, decisionID)
		if err != nil || !edit(&c) {
			return c, err
		}
		err = f.privately(j, func() error { return f.writeVersion(f.cellDir(j, decisionID), version, c) })
		if !errors.Is(err, errTaken) {
			return c, err
		}
	}
}

// sessionVariables are what a harness tells its commands about their session.
var sessionVariables = []string{"OPENCODE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"}

func runSessionID() string {
	for _, name := range sessionVariables {
		if id := os.Getenv(name); id != "" {
			return id
		}
	}
	return ""
}

// waiter is one run of `factory wait`.
type waiter struct {
	By      string // its agent session, hashed; "" when the harness names none
	Started time.Time
}

func newWaiter() waiter {
	w, ids, named := waiter{Started: time.Now()}, "", false
	for _, name := range sessionVariables {
		id := os.Getenv(name)
		ids, named = ids+id+"\n", named || id != ""
	}
	if named {
		w.By = contract.Digest([]byte(ids))
	}
	return w
}

// again reports that w asks once more for what c says it was given: the same
// session, after that. One that was already waiting then is another agent's.
func (w waiter) again(c cell) bool { return w.By != "" && w.By == c.By && w.Started.After(c.At) }

// waitClaimed lets a test stop a waiter between its claim and its reply.
var waitClaimed = func() {}

// takerDir is what the waiter that took an answer holds a lock on until it replied.
func (f *factoryRun) takerDir(j state.Job, decisionID string) string {
	return filepath.Join(f.cellDir(j, decisionID), "taker")
}

// replying reports a waiter that took c and may still give it to its agent. Not
// knowing is no permission to give it to another.
func (f *factoryRun) replying(j state.Job, decisionID string, c cell) bool {
	return c.Holder == heldByWait && c.Open && waiterState(f.takerDir(j, decisionID)) != lockFree
}

// takeForWait gives a waiter the answer unless someone else holds it: "" when it
// is the waiter's, "leased" while a session or an earlier run of this wait is
// sending it, "sent" once it was or may have been, "waiter" when another wait has
// it. Whoever gets it calls f.replied after its reply.
func (f *factoryRun) takeForWait(j state.Job, d decision, w waiter) (held string, err error) {
	for {
		c, version, err := f.readCell(j, d.DecisionID)
		switch {
		case err != nil:
			return "", err
		case c.Holder == heldBySession && !c.Sent && time.Now().Before(c.Until):
			return "leased", nil
		case c.Holder == heldBySession:
			return "sent", nil
		case c.Holder == heldByWait && !w.again(c):
			return "waiter", nil
		case f.replying(j, d.DecisionID, c):
			return "leased", nil
		}
		c.Holder, c.By, c.At, c.Until, c.Open = heldByWait, w.By, time.Now(), time.Time{}, true
		var release func()
		err = f.privately(j, func() (err error) {
			if strings.HasPrefix(d.SubjectID, "deploy:") {
				now, err := f.jobOf(j.ID)
				if err != nil {
					return err
				}
				if !slices.ContainsFunc(readDecisions(now), func(current decision) bool {
					return current.DecisionID == d.DecisionID && requiresPickup(now, current)
				}) {
					held = "sent"
					return nil
				}
			}
			// Locked first: nobody sees the claim without its lock.
			dir := f.takerDir(j, d.DecisionID)
			if err = makePrivate(f.stateDir, dir); err != nil {
				return err
			}
			if release, err = holdWaiterLock(dir); err != nil {
				return err
			}
			return f.writeVersion(f.cellDir(j, d.DecisionID), version, c)
		})
		if err == nil {
			if held != "" {
				return held, nil
			}
			f.replied = func() { f.closeClaim(j, d.DecisionID, c.At); release() }
			return "", nil
		}
		if release != nil {
			release()
		}
		if !errors.Is(err, errTaken) {
			return "", err
		}
	}
}

// closeClaim records that the waiter replied: only a run started after this asks
// again. Unrecorded, the claim counts as one whose waiter died, and is not lost.
func (f *factoryRun) closeClaim(j state.Job, decisionID string, at time.Time) {
	_, _ = f.change(j, decisionID, func(c *cell) bool {
		mine := c.Holder == heldByWait && c.Open && c.At.Equal(at)
		if mine {
			c.Open, c.At = false, time.Now()
		}
		return mine
	})
}

// takenBeside reports that another wait was given d while w was waiting too.
func (f *factoryRun) takenBeside(j state.Job, d decision, w waiter) bool {
	c, _, err := f.readCell(j, d.DecisionID)
	return err == nil && c.Holder == heldByWait && (w.Started.Before(c.At) || f.replying(j, d.DecisionID, c))
}

// holdDecision marks a live waiter for one decision, beside the one for its job.
func (f *factoryRun) holdDecision(j state.Job, decisionID string) (release func(), err error) {
	dir := f.cellDir(j, decisionID)
	err = f.privately(j, func() error {
		if err := makePrivate(f.stateDir, dir); err != nil {
			return err
		}
		release, err = holdWaiterLock(dir)
		return err
	})
	return release, err
}

// owner is the session that asked for d. A retry left open after "Leave it
// stopped", and a republication of an unanswered decision, are the same
// question: the record links them in the write that creates the newer one.
func (f *factoryRun) owner(j state.Job, list []decision, i int) (string, error) {
	for {
		d := list[i]
		c, _, err := f.readCell(j, d.DecisionID)
		if err != nil || c.Owner != "" {
			return c.Owner, err
		}
		before := -1
		for n := i - 1; n >= 0; n-- {
			p := list[n]
			if d.Kind == kindRepair {
				if p.DecisionID == d.Repairs {
					before = n
					break
				}
				continue
			}
			if p.SuccessorID == d.DecisionID || (p.Kind == d.Kind && p.SubjectID == d.SubjectID && p.Stop == d.Stop &&
				p.Status == statusSuperseded) {
				before = n
				break
			}
		}
		if before < 0 {
			return "", nil
		}
		i = before
	}
}

// deliveryID is also the message ID the plugin sends with, so the host drops a
// repeat.
func deliveryID(j state.Job, decisionID string) string {
	sum := sha256.Sum256([]byte(j.ID + "\n" + j.Incarnation + "\n" + decisionID))
	return fmt.Sprintf("msg_nitm%x", sum[:16])
}

type deliveryRequest struct {
	SchemaVersion int        `json:"schemaVersion"`
	Op            string     `json:"op"`
	Session       string     `json:"session"`
	Job           string     `json:"job,omitempty"`
	Incarnation   string     `json:"incarnation,omitempty"`
	DecisionID    string     `json:"decisionID,omitempty"`
	DeliveryID    string     `json:"deliveryID,omitempty"`
	LeaseUntil    *time.Time `json:"leaseUntil,omitempty"` // exact lease for a clean release
	Last          *int       `json:"last,omitempty"`
	// ForChild: a child of this session published the question.
	ForChild bool `json:"forChild,omitempty"`
	// AfterInterrupt limits a claim to the user's "Try again" on a stop.
	AfterInterrupt bool `json:"afterInterrupt,omitempty"`
}

type deliveryResult struct {
	SchemaVersion int              `json:"schemaVersion"`
	Outcome       contract.Outcome `json:"outcome"`
	Status        string           `json:"status,omitempty"`
	Code          string           `json:"code,omitempty"`
	Error         string           `json:"error,omitempty"`
	Job           string           `json:"job,omitempty"`
	Incarnation   string           `json:"incarnation,omitempty"`
	DecisionID    string           `json:"decisionID,omitempty"`
	DeliveryID    string           `json:"deliveryID,omitempty"`
	LeaseUntil    string           `json:"leaseUntil,omitempty"`
	Answer        *userInput       `json:"answer,omitempty"`
	Number        *int             `json:"number,omitempty"`
	Session       string           `json:"session,omitempty"`
}

func deliveryStatus(status string) (deliveryResult, contract.ExitCode, error) {
	return deliveryResult{SchemaVersion: contract.SchemaVersion, Outcome: contract.ExitOK.Outcome(), Status: status},
		contract.ExitOK, nil
}

func deliveryFailure(exit contract.ExitCode, code, message string) (deliveryResult, contract.ExitCode, error) {
	return deliveryResult{SchemaVersion: contract.SchemaVersion, Outcome: exit.Outcome(), Code: code, Error: message}, exit, nil
}

func about(out deliveryResult, j state.Job, decisionID string) deliveryResult {
	out.Job, out.Incarnation, out.DecisionID = j.ID, j.Incarnation, decisionID
	return out
}

func (in deliveryRequest) receipt() receipt { return receipt{in.Job, in.Incarnation, in.Last} }

func deliver(root, stateDir string, data []byte) (deliveryResult, contract.ExitCode, error) {
	var in deliveryRequest
	invalid := func() (deliveryResult, contract.ExitCode, error) {
		return deliveryFailure(contract.ExitFailure, "invalid_request", "request does not match the schema")
	}
	if err := contract.Decode(bytes.NewReader(data), &in); err != nil {
		return deliveryFailure(contract.ExitFailure, "invalid_request", decodeFault(err))
	}
	if len(data) > maxGateBytes || (in.Session == "" && in.Op != "run") || len(in.Session) > 256 || !in.receipt().wellFormed() {
		return invalid()
	}
	f, err := openReader(root, stateDir)
	if err != nil {
		return deliveryFailure(contract.ExitFailure, "unavailable", "the job store cannot be opened")
	}
	switch in.Op {
	case "run":
		session, err := f.activeRunSession()
		if err != nil {
			return unreadableDelivery(err)
		}
		out, exit, err := deliveryStatus("")
		out.Session = session
		return out, exit, err
	case "number":
		return f.number(in)
	case "bind":
		if in.Last == nil {
			return invalid()
		}
		return f.bind(in)
	case "own":
		if in.Job == "" || !replyIDPattern.MatchString(in.DecisionID) {
			return invalid()
		}
		return f.own(in)
	case "claim", "claim-run", "peek", "look":
		return f.grant(in)
	case "confirm", "release":
		if !strings.HasPrefix(in.DeliveryID, "msg_nitm") ||
			in.Op == "release" && (in.LeaseUntil == nil || in.LeaseUntil.IsZero()) {
			return invalid()
		}
		return f.settleDelivery(in)
	}
	return invalid()
}

func (f *factoryRun) own(in deliveryRequest) (deliveryResult, contract.ExitCode, error) {
	j, err := f.jobOf(in.Job)
	if err != nil && !errors.Is(err, state.ErrNotFound) {
		return deliveryFailure(contract.ExitFailure, "unavailable", "the job record cannot be read")
	}
	if err != nil || j.Factory == nil {
		return deliveryFailure(contract.ExitRefused, "job_not_found", "no such job")
	}
	if j.Incarnation != in.Incarnation {
		return deliveryFailure(contract.ExitRefused, "superseded", "the job id now names another job")
	}
	if cleaned(j) {
		return deliveryFailure(contract.ExitRefused, "job_archived", "the job is archived")
	}
	if released(f.stateDir, j.Incarnation) {
		return deliveryFailure(contract.ExitRefused, "unbound", "the user released this job's sessions")
	}
	// Whoever asked owns the question, wherever it works by now. A root takes its
	// child's only for the job it works on itself.
	if in.ForChild {
		b, number, err := f.bound(in.Session, receipt{})
		if err != nil {
			return unreadableDelivery(err)
		}
		if b.unclear(number) {
			return deliveryFailure(contract.ExitFailure, "unclear", gateUnclear)
		}
		if !b.same(in.receipt()) {
			return deliveryFailure(contract.ExitRefused, "not_bound", "the session does not work on this job")
		}
	}
	list := readDecisions(j)
	i := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == in.DecisionID })
	if i < 0 || list[i].Status == statusSuperseded {
		return deliveryFailure(contract.ExitRefused, "no_such_decision", "no such decision is open")
	}
	owner, err := f.owner(j, list, i)
	if err == nil && owner == "" {
		var c cell
		c, err = f.change(j, in.DecisionID, func(c *cell) bool {
			if c.Owner != "" {
				return false
			}
			c.Owner = in.Session
			return true
		})
		owner = c.Owner
	}
	if errors.Is(err, errDeleted) {
		return deliveryFailure(contract.ExitRefused, "job_not_found", "the job was deleted")
	}
	if errors.Is(err, errArchived) {
		return deliveryFailure(contract.ExitRefused, "job_archived", "the job is archived")
	}
	if err != nil {
		return unreadableDelivery(err)
	}
	status := "owner"
	if owner != in.Session {
		status = "owned"
	}
	out, exit, err := deliveryStatus(status)
	return about(out, j, in.DecisionID), exit, err
}

// unreadableDelivery says why when the user has to put something right.
func unreadableDelivery(err error) (deliveryResult, contract.ExitCode, error) {
	var fe *factoryError
	if errors.As(err, &fe) {
		return deliveryFailure(contract.ExitFailure, "unavailable", fe.text)
	}
	return deliveryFailure(contract.ExitFailure, "unavailable", "the delivery record cannot be read or written")
}

// ---- binding -------------------------------------------------------------

// receipt names the job a transition put a session on. Last is the session's
// number from before that transition: how often its binding had changed. A caller
// that sends none knows of no binding.
type receipt struct {
	Job, Incarnation string
	Last             *int
}

func (r receipt) same(o receipt) bool { return r.Job == o.Job && r.Incarnation == o.Incarnation }

// unclear reports a recorded binding to no job: two transitions that ran at the
// same time put the session on different ones.
func (r receipt) unclear(number int) bool { return number > 0 && r.Job == "" }

func (r receipt) wellFormed() bool {
	if r.Job == "" && r.Incarnation == "" {
		return r.Last == nil
	}
	return (r.Last == nil || *r.Last >= 0) && state.ValidJobID(r.Job) && replyIDPattern.MatchString(r.Incarnation)
}

func (f *factoryRun) boundDir(session string) string {
	return filepath.Join(f.stateDir+".delivery", "bound", filepath.Base(f.slotDir(session)))
}

func (f *factoryRun) jobOf(id string) (state.Job, error) {
	if f.store == nil {
		return state.Job{}, state.ErrNotFound
	}
	return f.store.GetJob(id)
}

// here reports that r names a job of this store.
func (f *factoryRun) here(r receipt) (bool, error) {
	j, err := f.jobOf(r.Job)
	if errors.Is(err, state.ErrNotFound) {
		return false, nil
	}
	return err == nil && j.Factory != nil && j.Incarnation == r.Incarnation, err
}

// bound is the job a session works on, with the session's number; only bind
// changes it. Number 0 means nothing is recorded: the result is then r, the
// caller's word, unless r says that this store should have a record.
func (f *factoryRun) bound(session string, r receipt) (receipt, int, error) {
	c, number, err := f.readVersion(f.boundDir(session))
	if err != nil || number > 0 {
		return receipt{Job: c.Job, Incarnation: c.By}, number, err
	}
	if r.Last != nil {
		if here, err := f.here(r); err != nil || here {
			return receipt{}, 0, err
		}
	}
	return r, 0, nil
}

// rebind records number+1 and drops the older numbers. A writer that stalled
// while they were dropped finds a newer one, and was not first.
func (f *factoryRun) rebind(dir string, number int, r receipt) error {
	if err := f.writeVersion(dir, number, cell{Job: r.Job, By: r.Incarnation}); err != nil {
		return err
	}
	_, now, err := f.readVersion(dir)
	if err != nil {
		return err
	}
	entries, _ := listPrivate(f.stateDir, dir)
	for _, e := range entries {
		if n, err := strconv.Atoi(e.Name()); err == nil && n < now {
			_ = removePrivate(f.stateDir, filepath.Join(dir, e.Name())) // the next switch tries again
		}
	}
	if now != number+1 {
		return errTaken
	}
	return nil
}

// number is what a transition about to run will present to switch the session.
func (f *factoryRun) number(in deliveryRequest) (deliveryResult, contract.ExitCode, error) {
	_, n, err := f.readVersion(f.boundDir(in.Session))
	if err != nil {
		return unreadableDelivery(err)
	}
	out, exit, err := deliveryStatus("")
	out.Number = &n
	return out, exit, err
}

// unmoved reports that a decision made on b still stands: the session has the
// same binding, and it is released or not as it was.
func (f *factoryRun) unmoved(session string, b receipt, version int, free bool) bool {
	_, now, err := f.readVersion(f.boundDir(session))
	return err == nil && now == version && released(f.stateDir, b.Incarnation) == free
}

func (f *factoryRun) runFile(j state.Job, run *autonomousRun) string {
	return filepath.Join(f.cellDir(j, "run"), run.ID)
}

func (f *factoryRun) joinRun(in deliveryRequest) error {
	run, err := f.deliveryRun()
	if err != nil || run == nil || run.Session != in.Session || run.ID == "" {
		return nil
	}
	j := state.Job{ID: in.Job, Incarnation: in.Incarnation}
	err = f.privately(j, func() error {
		return createPrivate(f.stateDir, f.runFile(j, run), nil)
	})
	if over(err) || errors.Is(err, fs.ErrExist) {
		return nil
	}
	return err
}

// bind records where a finished transition put the session. The current number
// makes the switch and is used up; the same request again finds it made. With any
// other number the session was switched while the transition ran, so two jobs
// believe they have it: it is on neither until a later transition says which.
func (f *factoryRun) bind(in deliveryRequest) (deliveryResult, contract.ExitCode, error) {
	if err := f.joinRun(in); err != nil {
		return unreadableDelivery(err)
	}
	r, dir := in.receipt(), f.boundDir(in.Session)
	for {
		b, number, err := f.bound(in.Session, receipt{})
		if err != nil {
			return unreadableDelivery(err)
		}
		if b.same(r) {
			return deliveryStatus("bound")
		}
		if here, err := f.here(r); err != nil {
			return unreadableDelivery(err)
		} else if !here {
			return deliveryFailure(contract.ExitRefused, "not_bound", "there is no such job")
		}
		next := r
		if *r.Last != number {
			next = receipt{}
		}
		if next.Job != "" || !b.unclear(number) {
			err = f.privately(state.Job{ID: r.Job, Incarnation: r.Incarnation}, func() error { return f.rebind(dir, number, next) })
		}
		switch {
		case over(err):
			return deliveryFailure(contract.ExitRefused, "not_bound", "there is no such job")
		case errors.Is(err, errTaken):
			continue
		case err != nil:
			return unreadableDelivery(err)
		case next.Job == "":
			return deliveryFailure(contract.ExitRefused, "unclear", gateUnclear)
		}
		return deliveryStatus("bound")
	}
}

// held is "pending" with what keeps it so.
func held(code, message string) (deliveryResult, contract.ExitCode, error) {
	out, exit, err := deliveryStatus("pending")
	out.Code, out.Error = code, message
	return out, exit, err
}

// deliveryGranted lets a test change the binding between a grant and its check.
var deliveryGranted = func() {}

func (f *factoryRun) activeRunSession() (string, error) {
	r, err := f.deliveryRun()
	if r == nil {
		return "", err
	}
	return r.Session, err
}

func (f *factoryRun) deliveryRun() (*autonomousRun, error) {
	if isPractice(f.repo) {
		return nil, nil // An exercise never has an autonomous run or account consent.
	}
	c, err := f.readConsent()
	if err != nil || !c.Run.active(f.runStore()) || c.Run.Session == "" {
		return nil, err
	}
	if c.Run.ID != "" && (len(c.Run.ID) != 32 || strings.Trim(c.Run.ID, "0123456789abcdef") != "") {
		return nil, state.ErrCorrupt
	}
	return c.Run, nil
}

func (f *factoryRun) joinedRun(run *autonomousRun, j state.Job) (bool, error) {
	if run == nil || run.ID == "" {
		return false, nil
	}
	info, err := lstatPrivate(f.stateDir, f.runFile(j, run))
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err == nil && !info.Mode().IsRegular() {
		return false, state.ErrCorrupt
	}
	return err == nil, err
}

type answerRoute struct {
	asker, session        string
	exclusive, acrossJobs bool
	deploy                bool
}

// answerReceiver selects the only eligible chat for a deploy or run answer.
// Otherwise the bound asker and ordinary waiters arbitrate as before.
func (f *factoryRun) answerReceiver(run *autonomousRun, j state.Job, list []decision, i int) (answerRoute, error) {
	asker, err := f.owner(j, list, i)
	if err != nil {
		return answerRoute{}, err
	}
	active := run != nil && !released(f.stateDir, j.Incarnation)
	if strings.HasPrefix(list[i].SubjectID, "deploy:") {
		if list[i].ReaskedBy != "" {
			asker = list[i].ReaskedBy
		}
		return answerRoute{asker: asker, session: asker, exclusive: true, acrossJobs: active && asker == run.Session, deploy: true}, nil
	}
	if active {
		if asker == run.Session {
			return answerRoute{asker: asker, session: run.Session, exclusive: true, acrossJobs: true}, nil
		}
		if joined, err := f.joinedRun(run, j); err != nil || joined {
			return answerRoute{asker: asker, session: run.Session, exclusive: true, acrossJobs: true}, err
		}
	}
	return answerRoute{asker: asker}, nil
}

func (r answerRoute) permits(session string) bool {
	if r.exclusive {
		if r.session == terminalReask {
			return session == ""
		}
		return r.session != "" && session == r.session
	}
	// Unnamed terminal reads of ordinary answers retain their manual fallback.
	return session == "" || r.asker == "" || r.asker == session
}

type answerNotice struct {
	DecisionID string `json:"decisionID"`
	Session    string `json:"session,omitempty"`
	Recovery   string `json:"recovery,omitempty"`
}

func (r answerRoute) notice(id string) answerNotice {
	session := r.asker
	if r.exclusive {
		session = r.session
	}
	if session == terminalReask {
		session = "terminal"
	}
	out := answerNotice{DecisionID: id, Session: session}
	if r.deploy {
		out.Recovery = "If that chat is gone, ask the same question again from this chat."
	}
	return out
}

func (f *factoryRun) answerForChat(j state.Job, list []decision, i int) (answerRoute, error) {
	run, err := f.deliveryRun()
	if err != nil {
		return answerRoute{}, err
	}
	route, err := f.answerReceiver(run, j, list, i)
	// Explicit resume recovers ordinary job history once no run owns delivery.
	if f.req.Op == "resume" && run == nil && !route.exclusive {
		route.asker = ""
	}
	return route, err
}

func (r answerRoute) receives(session string, bound bool) bool {
	if r.exclusive {
		return r.permits(session) && (bound || r.acrossJobs)
	}
	return bound && session == r.asker
}

func (f *factoryRun) receivesNow(session string, j state.Job, id string, b receipt) (bool, error) {
	run, err := f.deliveryRun()
	if err != nil {
		return false, err
	}
	list := readDecisions(j)
	for i, d := range list {
		if d.DecisionID == id && requiresPickup(j, d) {
			route, err := f.answerReceiver(run, j, list, i)
			return route.receives(session, b.same(receipt{Job: j.ID, Incarnation: j.Incarnation})), err
		}
	}
	return false, nil
}

// grant hands the session its oldest deliverable answer, one at a time.
// "pending" means keep asking; "none" means nothing is awaited.
func (f *factoryRun) grant(in deliveryRequest) (out deliveryResult, exit contract.ExitCode, err error) {
	run, err := f.deliveryRun()
	if err != nil {
		return unreadableDelivery(err)
	}
	// "look" is a peek for any chat, by a harness that cannot send into it: the
	// chat takes the answer itself with `factory wait`.
	inRun, peek := run != nil && run.Session == in.Session, in.Op == "peek" || in.Op == "look"
	wide := inRun && !in.AfterInterrupt
	if in.Op == "peek" && !inRun {
		return deliveryStatus("no_run")
	}
	if in.Op == "claim-run" && (!inRun || in.AfterInterrupt) {
		return deliveryStatus("none")
	}
	b, bound, err := f.bound(in.Session, in.receipt())
	if err != nil || (b.Job == "" && bound == 0 && !wide) {
		return unreadableDelivery(err)
	}
	if !wide && b.unclear(bound) {
		return deliveryStatus("none") // resuming a job ends in the next claim
	}
	defer func() {
		if out.Job == "" {
			out.Job, out.Incarnation = b.Job, b.Incarnation
		}
	}()
	var jobs []state.Job
	if !wide && b.Job != "" {
		j, err := f.jobOf(b.Job)
		if errors.Is(err, state.ErrNotFound) || err == nil && (j.Factory == nil || j.Incarnation != b.Incarnation ||
			j.State == "abandoned" || cleaned(j) || released(f.stateDir, j.Incarnation)) {
			return deliveryStatus("none")
		}
		if err != nil {
			return unreadableDelivery(err)
		}
		jobs = append(jobs, j)
	}
	// Read first: whoever opens a lease after this wins the next version.
	slot := f.slotDir(in.Session)
	open, version, err := f.readVersion(slot)
	if err != nil {
		return unreadableDelivery(err)
	}
	if time.Now().Before(open.Until) {
		return deliveryStatus("pending")
	}

	if wide && f.store != nil {
		if jobs, err = f.store.ListJobs(); err != nil && !errors.Is(err, state.ErrNotFound) {
			return unreadableDelivery(err)
		}
	}
	awaited := wide
	type candidate struct {
		job       state.Job
		d         decision
		exclusive bool
	}
	var ready []candidate
	for _, job := range jobs {
		if job.Factory == nil || job.State == "abandoned" || cleaned(job) || released(f.stateDir, job.Incarnation) {
			continue
		}
		list := readDecisions(job)
		for i, d := range list {
			pending := d.Status == statusPending
			if !pending && !requiresPickup(job, d) {
				continue
			}
			route, err := f.answerReceiver(run, job, list, i)
			bound := b.same(receipt{Job: job.ID, Incarnation: job.Incarnation})
			mine := route.receives(in.Session, bound)
			// A bound asker keeps polling if the run ends before delivery.
			deferred := !mine && bound && route.asker == in.Session
			if err != nil || deferred || mine && pending {
				awaited = true
			} else if mine {
				ready = append(ready, candidate{job, d, route.exclusive})
			}
		}
	}
	slices.SortStableFunc(ready, func(a, b candidate) int { return strings.Compare(a.d.Receipt.Timestamp, b.d.Receipt.Timestamp) })
	unknownWaiter := ""
	waiters := map[string]int{}
	for _, next := range ready {
		j, d := next.job, next.d
		waiter, seen := waiters[j.ID]
		if next.exclusive && !in.AfterInterrupt {
			waiter = lockFree
		} else if !seen {
			waiter = waiterProbe(waiterDir(f.stateDir, j.ID))
			waiters[j.ID] = waiter
		}
		if waiter == lockUnknown {
			unknownWaiter = j.ID
		}
		retry := d.Kind == kindStuck && d.selected(effectRetry)
		if (in.AfterInterrupt && !retry) || waiter != lockFree {
			awaited = true
			continue
		}
		c, _, err := f.readCell(j, d.DecisionID)
		if err != nil {
			awaited = true
			continue
		}
		if !deliverable(c) {
			// Sent, or given up on, is over; a waiter or a lease is not.
			awaited = awaited || !(c.Sent || c.Grants >= maxGrants)
			continue
		}
		if peek {
			if current, _, err := f.bound(in.Session, in.receipt()); err == nil {
				if mine, err := f.receivesNow(in.Session, j, d.DecisionID, current); err == nil && mine {
					out, exit, err := deliveryStatus("ready")
					return about(out, j, d.DecisionID), exit, err
				}
			}
			continue
		}
		id, until := deliveryID(j, d.DecisionID), time.Now().Add(leaseFor).UTC()
		err = f.privately(j, func() error { return f.writeVersion(slot, version, cell{By: id, Until: until}) })
		if over(err) {
			return deliveryStatus("none")
		} else if errors.Is(err, errTaken) {
			return deliveryStatus("pending")
		} else if err != nil {
			return unreadableDelivery(err)
		}
		version++
		granted := false
		_, err = f.change(j, d.DecisionID, func(x *cell) bool {
			if granted = deliverable(*x); granted {
				x.Unsettled = x.Holder == heldBySession
				x.Holder, x.By, x.Until = heldBySession, in.Session, until
				x.Grants++
			}
			return granted
		})
		if err != nil || !granted {
			// A waiter was first; the session is free for the next answer.
			if f.freeSlot(in.Session, id, until) != nil {
				return unreadableDelivery(err)
			}
			if over(err) {
				return deliveryStatus("none")
			}
			version++
			awaited = true
			continue
		}
		deliveryGranted()
		now, err := f.jobOf(j.ID)
		current, _, boundErr := f.bound(in.Session, in.receipt())
		mine, receiveErr := f.receivesNow(in.Session, now, d.DecisionID, current)
		if err != nil || boundErr != nil || receiveErr != nil || !mine || now.Incarnation != j.Incarnation ||
			released(f.stateDir, j.Incarnation) || (!wide && !f.unmoved(in.Session, b, bound, false)) {
			// The session moved on: whoever asks next gets it, or it waits there.
			_, _, _ = f.settleDelivery(deliveryRequest{Op: "release", Session: in.Session, DeliveryID: id, LeaseUntil: &until})
			return deliveryStatus("pending")
		}
		out, exit, _ := deliveryStatus("granted")
		out = about(out, j, d.DecisionID)
		answer := d.input()
		out.DeliveryID, out.LeaseUntil, out.Answer = id, until.Format(time.RFC3339Nano), &answer
		return out, exit, nil
	}
	if in.Op == "peek" {
		return deliveryStatus("none")
	}
	if unknownWaiter != "" {
		return held("waiter_unknown", "cannot tell whether `factory wait` is running on this job; run `/nitm:factory start "+
			unknownWaiter+"` to read the answer")
	}
	if awaited {
		return deliveryStatus("pending")
	}
	return deliveryStatus("none")
}

func deliverable(c cell) bool {
	return !c.Sent && c.Grants < maxGrants && c.Holder != heldByWait &&
		!(c.Holder == heldBySession && time.Now().Before(c.Until))
}

// freeSlot closes the session's lease if it is still the one for this delivery.
func (f *factoryRun) freeSlot(session, id string, until time.Time) error {
	dir := f.slotDir(session)
	c, version, err := f.readVersion(dir)
	if err != nil || c.By != id || c.Until.IsZero() || !until.IsZero() && !until.Equal(c.Until) {
		return err
	}
	if err = f.writeVersion(dir, version, cell{}); errors.Is(err, errTaken) {
		return nil // a newer lease is open
	}
	return err
}

// settleDelivery records that a granted delivery was sent, or gives it back.
// "ended" means there is nothing left for this session to settle.
func (f *factoryRun) settleDelivery(in deliveryRequest) (deliveryResult, contract.ExitCode, error) {
	if f.store == nil {
		return deliveryStatus("ended")
	}
	jobs, err := f.store.ListJobs()
	if err != nil && !errors.Is(err, state.ErrNotFound) {
		return deliveryFailure(contract.ExitFailure, "unavailable", "the job records cannot be read")
	}
	for _, j := range jobs {
		if cleaned(j) {
			continue
		}
		for _, d := range readDecisions(j) {
			if deliveryID(j, d.DecisionID) != in.DeliveryID {
				continue
			}
			status := "ended"
			err := f.privately(j, func() error {
				// Recovery uses this same lock. A stale settlement must not
				// change even the session slot once the reply was taken over.
				now, err := f.jobOf(j.ID)
				if err != nil {
					return err
				}
				list := readDecisions(now)
				i := slices.IndexFunc(list, func(current decision) bool { return current.DecisionID == d.DecisionID })
				if i < 0 || list[i].ReaskedBy != "" {
					return nil
				}
				c, version, err := f.readCell(j, d.DecisionID)
				if err != nil {
					return err
				}
				var until time.Time
				if in.LeaseUntil != nil {
					until = *in.LeaseUntil
				}
				if c.Holder == heldBySession && c.By == in.Session && requiresPickup(now, list[i]) {
					switch {
					case in.Op == "confirm":
						status, c.Sent = "confirmed", true
					case c.Sent:
						return f.freeSlot(in.Session, in.DeliveryID, until)
					case c.Until.IsZero() || !until.Equal(c.Until):
						status = "held"
						return nil
					default:
						c.Until, c.Grants = time.Time{}, max(0, c.Grants-1)
						if c.Unsettled {
							status = "held"
						} else {
							status, c.Holder, c.By = "released", "", ""
						}
					}
					if err := f.writeVersion(f.cellDir(j, d.DecisionID), version, c); err != nil {
						return err
					}
				}
				return f.freeSlot(in.Session, in.DeliveryID, until)
			})
			if over(err) {
				status, err = "ended", nil
			}
			if err != nil {
				return unreadableDelivery(err)
			}
			out, exit, err := deliveryStatus(status)
			out = about(out, j, d.DecisionID)
			out.DeliveryID = in.DeliveryID
			return out, exit, err
		}
	}
	return deliveryStatus("ended")
}

// undeliverable reports an answer the retries ended on: only the user's resume
// moves it now.
func (f *factoryRun) undeliverable(j state.Job) bool {
	return slices.ContainsFunc(readDecisions(j), func(d decision) bool {
		if !requiresPickup(j, d) {
			return false
		}
		c, _, err := f.readCell(j, d.DecisionID)
		return err == nil && !c.Sent && c.Grants >= maxGrants && !time.Now().Before(c.Until)
	})
}
