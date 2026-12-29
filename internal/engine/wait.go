package engine

// nitm factory wait blocks until a published decision is answered. It records
// no pickup; the resume or respond that follows does that.

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"path/filepath"
	"runtime"
	"slices"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	waitTimeout  = 30 * time.Minute
	waitInterval = time.Second
)

// What the lock on a job says about live waiters.
const (
	lockFree = iota
	lockHeld
	lockUnknown
)

// A test makes the lock fail.
var holdWaiterLock = holdWaiter

func waiterHeld(dir string) bool { return waiterState(dir) == lockHeld }

// waiterDir is the record directory; Windows locks a file in it instead.
func waiterDir(stateDir, job string) string { return filepath.Join(stateDir, "jobs", job) }

const waiterFile = "waiter.lock"

func waiterRecord(incarnation string) []byte { return []byte("nitm waiter " + incarnation + "\n") }

func (f *factoryRun) holdJobWaiter(j state.Job) (release func(), err error) {
	dir := waiterDir(f.stateDir, j.ID)
	if runtime.GOOS != "windows" {
		return holdWaiterLock(dir)
	}
	// Windows needs a file to lock. Identify it as this job's so prune
	// need not accept an unrelated empty file in the record directory.
	err = f.privately(j, func() error {
		p, want := filepath.Join(dir, waiterFile), waiterRecord(j.Incarnation)
		got, err := readPrivate(f.stateDir, p, int64(len(want)))
		if errors.Is(err, fs.ErrNotExist) {
			if err := createPrivate(f.stateDir, p, want); err != nil {
				return err
			}
		} else if err != nil || !bytes.Equal(got, want) {
			return state.ErrUnsafePath
		}
		var lockErr error
		release, lockErr = holdWaiterLock(dir)
		return lockErr
	})
	return release, err
}

func waitResult(exit contract.ExitCode, code, message string) (factoryResult, contract.ExitCode, error) {
	return factoryResult{SchemaVersion: contract.SchemaVersion, Outcome: exit.Outcome(), Code: code, Error: message}, exit, nil
}

// waitFor watches the named decision, or every pending one of the job. A zero
// timeout looks once.
func waitFor(ctx context.Context, root, stateDir, job, decisionID string, timeout, interval time.Duration) (factoryResult, contract.ExitCode, error) {
	if !state.ValidJobID(job) || timeout < 0 || interval <= 0 {
		return waitResult(contract.ExitFailure, "invalid_request", "wait needs a job id and positive times")
	}
	me := newWaiter()
	session := runSessionID()
	f, err := openReader(root, stateDir)
	var j state.Job
	if err == nil && f.store != nil {
		j, err = f.store.GetJob(job)
	}
	if err != nil || f.store == nil || j.Factory == nil {
		return waitResult(contract.ExitFailure, "job_not_found", "no such job")
	}
	if cleaned(j) {
		return waitResult(contract.ExitRefused, "job_archived", "the job is archived")
	}
	incarnation := j.Incarnation
	f.useGit(ctx, commandGitTimeout)

	var watched []string
	list := readDecisions(j)
	for _, d := range list {
		if d.DecisionID == decisionID || (decisionID == "" && d.Status == statusPending) {
			watched = append(watched, d.DecisionID)
		}
	}
	if len(watched) == 0 {
		// Nothing is pending: a saved answer first, else the newest answer.
		last := -1
		for n, d := range list {
			if d.Status == statusRecorded && d.Kind != kindRepair && (last < 0 || d.PickedUpAt == "" || list[last].PickedUpAt != "") {
				last = n
			}
		}
		if decisionID != "" || last < 0 {
			return waitResult(contract.ExitRefused, "no_pending_decision", "no such decision was published")
		}
		watched = []string{list[last].DecisionID}
	}
	// Looking once takes no lock and no claim: it only asks.
	if timeout > 0 {
		if err := storeUnmounted(f.stateDir); err != nil {
			return waitResult(contract.ExitFailure, "state_unsafe", err.Error())
		}
		// Each decision first: the job's lock says that all of them are held.
		for _, id := range append(slices.Clone(watched), "") {
			var release func()
			if id == "" {
				release, err = f.holdJobWaiter(j)
			} else {
				release, err = f.holdDecision(j, id)
			}
			switch {
			case errors.Is(err, errDeleted):
				return waitResult(contract.ExitFailure, "job_not_found", "the job was deleted")
			case errors.Is(err, errArchived):
				return waitResult(contract.ExitRefused, "job_archived", "the job is archived")
			case err != nil:
				// Unseen, this wait and another delivery could both take the answer.
				return stillPending(watched, "claim_failed", "this wait could not be registered; the answer stays saved, and resume reads it")
			}
			defer release()
		}
	}

	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	tick := time.NewTicker(interval)
	defer tick.Stop()
	gone := map[string]int{}
	for {
		j, err = f.store.GetJob(job)
		if errors.Is(err, state.ErrNotFound) {
			return waitResult(contract.ExitFailure, "job_not_found", "the job was deleted")
		}
		if err != nil {
			return waitResult(contract.ExitFailure, "record_corrupt", "the job record cannot be read")
		}
		if j.Incarnation != incarnation {
			return waitResult(contract.ExitRefused, "superseded", "the job id now names another job")
		}
		if cleaned(j) {
			return waitResult(contract.ExitRefused, "job_archived", "the job is archived")
		}
		list = readDecisions(j)
		over := 0
		for _, id := range watched {
			i := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == id })
			// The user cannot answer it and said so: that goes to whoever waits.
			if n := noticeOf(list, id, unread); n >= 0 {
				i, id = n, list[n].DecisionID
			}
			if i >= 0 && list[i].Status == statusRecorded {
				route, err := f.answerForChat(j, list, i)
				if err != nil {
					return stillPending([]string{id}, "claim_failed", "the answer is saved but its receiver could not be checked; try again")
				}
				if !route.permits(session) {
					message := "the answer is waiting for another chat"
					if route.session == terminalReask {
						message = "the answer was received by the terminal"
					}
					out, exit, err := waitResult(contract.ExitRefused, "delivered_elsewhere", message)
					out.DecisionID, out.AnswersWaiting = id, []answerNotice{route.notice(id)}
					return out, exit, err
				}
				// Looking once takes nothing: it only asks.
				if timeout > 0 && list[i].PickedUpAt != "" && f.takenBeside(j, list[i], me) {
					return takenByWait(id)
				}
				if timeout > 0 && list[i].PickedUpAt == "" {
					held, err := f.takeForWait(j, list[i], me)
					switch {
					case errors.Is(err, errDeleted):
						return waitResult(contract.ExitFailure, "job_not_found", "the job was deleted")
					case errors.Is(err, errArchived):
						return waitResult(contract.ExitRefused, "job_archived", "the job is archived")
					case err != nil:
						// Without the claim another delivery could start.
						return stillPending([]string{id}, "claim_failed", "the answer is saved but could not be claimed; resume reads it")
					case held == "sent":
						out, exit, err := waitResult(contract.ExitRefused, "delivered_elsewhere", "the answer was handed to the session that asked; resume reads it")
						out.DecisionID = id
						return out, exit, err
					case held == "waiter":
						return takenByWait(id)
					case held == "leased":
						continue // it may still be given back
					}
					waitClaimed()
				}
				out, exit, err := answered(j, list[i])
				out.replied = f.replied
				return out, exit, err
			}
			if i < 0 || list[i].Status == statusSuperseded {
				over++
				continue
			}
			// Two looks in a row, so a file being saved does not count.
			if _, err := f.current(j, list, list[i]); changed(err) {
				if gone[id]++; gone[id] > 1 || timeout == 0 {
					over++
				}
			} else {
				gone[id] = 0
			}
			if err := f.repo.gitFailure(); err != nil {
				return stillPending(watched, "git_unavailable", err.Error())
			}
		}
		if over == len(watched) {
			out, exit, _ := waitResult(contract.ExitRefused, "superseded", "what was asked about changed; publish a new decision")
			out.DecisionID = watched[len(watched)-1]
			return out, exit, nil
		}
		if timeout == 0 {
			return stillPending(watched, "pending", "not answered yet")
		}
		select {
		case <-ctx.Done():
			return stillPending(watched, "interrupted", "interrupted; run wait again")
		case <-deadline.C:
			return stillPending(watched, "timeout", "not answered in time; run wait again")
		case <-tick.C:
		}
	}
}

func takenByWait(id string) (factoryResult, contract.ExitCode, error) {
	out, exit, err := waitResult(contract.ExitRefused, "delivered_elsewhere",
		"another `factory wait` got the answer; act on it only if that wait was yours and its reply was lost: resume reads it")
	out.DecisionID = id
	return out, exit, err
}

func stillPending(watched []string, code, message string) (factoryResult, contract.ExitCode, error) {
	out, exit, err := waitResult(contract.ExitWaiting, code, message)
	out.DecisionID = watched[len(watched)-1]
	return out, exit, err
}

// answered is what a resume would report about this answer.
func answered(j state.Job, d decision) (factoryResult, contract.ExitCode, error) {
	code := "answered"
	if d.PickedUpAt != "" {
		code = "already_picked_up"
	}
	out, exit, err := waitResult(contract.ExitOK, code, "")
	out.Job, out.Stage = &factoryRef{j.ID, j.Incarnation, j.Revision}, j.State
	out.Completion, out.Acceptance, out.NextAction = j.Completion, j.Acceptance, j.NextAction
	out.Mirror = "factory/jobs/" + j.ID + "/job.json"
	out.DecisionID, out.Delivery, out.UserInput = d.DecisionID, delivery(d), []userInput{d.input()}
	if d.Receipt != nil {
		out.Channel = d.Receipt.Channel
	}
	return out, exit, err
}
