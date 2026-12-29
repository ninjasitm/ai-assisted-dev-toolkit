package engine

// Local analytics: what the job records add up to, counted from their immutable
// revisions when a report asks, and what the gate refuses. Nothing here may
// fail, delay noticeably or change a command: errors are dropped.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

var analyticsName = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,63}$`)

// jobCounts is what one job's revisions add up to.
type jobCounts struct {
	Counts  []state.Count
	Clock   bool // some time ran backwards
	Unknown bool // held something no row has a name for
}

// cursor is what the next revision is compared with.
type cursor struct {
	Created    int64
	Native     bool // created here, so its start is known
	Stage      string
	Since      int64
	Counted    [2]bool // whether Created and Since were collected
	Partial    bool    // entered before it was observed
	Stopped    bool
	Requested  map[string]bool // and whether that was collected
	Answered   map[string]bool
	Reviews    map[string]string
	Judged     map[string]bool // "<round>" and "<round>/<lens>"
	Approver   bool
	Approached bool
	Closed     bool
}

// shownStage is the step a person would say the job is in.
func shownStage(j state.Job) string {
	switch {
	case inPreview(j):
		return "awaiting-human"
	case j.State == "build" && len(j.Factory[approachKey]) == 0:
		return "approach"
	}
	return j.State
}

// trackStages runs only when the store is about to save a changed Factory job.
func trackStages(previous *state.Job, next *state.Job, now time.Time) {
	if next.Factory == nil || text(next.Factory, "stage") == "" {
		return
	}
	current := shownStage(*next)
	if previous != nil && shownStage(*previous) == current {
		return
	}
	totals := map[string]int64{}
	if previous != nil {
		_ = json.Unmarshal(previous.Factory["stageSeconds"], &totals)
		if totals == nil {
			totals = map[string]int64{}
		}
		since, err := time.Parse(time.RFC3339Nano, text(previous.Factory, "stageSince"))
		old := shownStage(*previous)
		if err == nil && !closedStage(previous.State) && now.After(since) {
			totals[old] += int64(now.Sub(since) / time.Second)
		}
	}
	next.Factory["stageSeconds"], _ = json.Marshal(totals)
	next.Factory["stageSince"] = quoted(now.UTC().Format(time.RFC3339Nano))
}

// follow adds to c what changed between the cursor and revision j, if collected
// says j counts. A time also has to begin at a revision that did.
func follow(c *jobCounts, cur *cursor, j state.Job, first, collected bool) {
	at := j.UpdatedAt.Unix()
	add := func(when int64, metric, key string, value float64) {
		n := state.Count{At: when, Metric: metric, Key: key, Value: value}
		switch {
		case !collected:
		case validRow(n):
			c.Counts = append(c.Counts, n)
		default:
			c.Unknown = true // the report says something is missing
		}
	}
	// A time that runs backwards says the clock moved: nothing is counted.
	elapsed := func(from, to int64, counted bool) (float64, bool) {
		if from <= 0 || to < from {
			c.Clock = true
			return 0, false
		}
		return float64(to - from), counted
	}
	for _, m := range []*map[string]bool{&cur.Requested, &cur.Answered, &cur.Judged} {
		if *m == nil {
			*m = map[string]bool{}
		}
	}
	list := readDecisions(j)
	round, _, verdicts := reviews(j.Factory)
	var approver approverRecord
	_ = json.Unmarshal(j.Factory[autoApprovalKey], &approver)
	stage := shownStage(j)

	if first {
		created, err := parseTime(text(j.Factory, "createdAt"))
		*cur = cursor{Created: j.CreatedAt.Unix(), Since: j.CreatedAt.Unix(), Stage: stage, Counted: [2]bool{collected, collected},
			Native:    err == nil && j.CreatedAt.Sub(created).Abs() < 2*time.Second,
			Requested: map[string]bool{}, Answered: map[string]bool{}, Judged: map[string]bool{}}
		if !cur.Native {
			// An adopted job starts observation: what it already had is not history.
			cur.Partial, cur.Since, cur.Closed = true, at, closedStage(j.State)
			cur.Stopped, cur.Reviews = stoppedDoc(j.Factory), maps.Clone(verdicts)
			cur.Approver, cur.Approached = approver.Verdict != "", len(j.Factory[approachKey]) > 0
			for _, d := range list {
				cur.Requested[d.DecisionID] = collected
				cur.Answered[d.DecisionID] = d.Status == statusRecorded
			}
			for lens := range verdicts {
				cur.Judged[round], cur.Judged[round+"/"+lens] = true, true
			}
			return
		}
	}

	if stage != cur.Stage {
		if !cur.Partial && !closedStage(cur.Stage) {
			// Build without an approach review was building all along.
			left := cur.Stage
			if left == "approach" && len(j.Factory[approachKey]) == 0 {
				left = "build"
			}
			if d, ok := elapsed(cur.Since, at, cur.Counted[1]); ok {
				add(at, "stage", left, d)
			}
		}
		cur.Stage, cur.Since, cur.Partial, cur.Counted[1] = stage, at, false, collected
	}
	if closedStage(j.State) && !cur.Closed {
		cur.Closed = true
		if j.State == "merged" {
			route := string(j.Route)
			if route != "" && !jobRoutes[route] {
				route, c.Unknown = "", c.Unknown || collected // merged, but not known as what
			}
			add(at, "merged", route, 1)
			if cur.Native {
				if d, ok := elapsed(cur.Created, at, cur.Counted[0]); ok {
					add(at, "lead", "", d)
				}
			}
		} else {
			add(at, "abandoned", "", 1)
		}
	}
	if now := stoppedDoc(j.Factory); now != cur.Stopped {
		if cur.Stopped = now; now {
			add(at, "stopped", "", 1)
		}
	}
	for _, d := range list {
		if d.RetryOnly || d.Kind == kindRepair {
			continue
		}
		published, err := parseTime(d.PublishedAt)
		if err != nil {
			continue
		}
		if _, seen := cur.Requested[d.DecisionID]; !seen {
			cur.Requested[d.DecisionID] = collected
			add(published.Unix(), "request", d.Kind, 1)
		}
		if d.Status != statusRecorded || d.Receipt == nil || !consumed(d.Receipt.Outcome) || cur.Answered[d.DecisionID] {
			continue
		}
		cur.Answered[d.DecisionID] = true
		if d.Receipt.Channel == "autonomous" {
			continue
		}
		received, err := parseTime(d.Receipt.Timestamp)
		if err != nil {
			continue
		}
		if wait, ok := elapsed(published.Unix(), received.Unix(), cur.Requested[d.DecisionID]); ok {
			add(received.Unix(), "wait", d.Kind, wait)
		}
		effect := replyFeedback
		for _, e := range []string{effectChanges, effectApprove, effectAccept, effectAnswer, effectRetry, effectLeave} {
			if d.selected(e) {
				effect = e
				break
			}
		}
		add(received.Unix(), "answer", d.Kind+":"+effect, 1)
	}
	// The first verdict of a round and lens. One carried unchanged into a new
	// round says nothing new.
	for lens, verdict := range verdicts {
		key := round + "/" + lens
		if (verdict != "PASS" && verdict != "CHANGES") || verdict == cur.Reviews[lens] || cur.Judged[key] {
			continue
		}
		cur.Judged[key] = true
		add(at, "review", lens+":"+verdict, 1)
		if !cur.Judged[round] {
			cur.Judged[round] = true
			add(at, "round", "", 1)
		}
	}
	cur.Reviews = maps.Clone(verdicts)
	if !cur.Approver && (approver.Verdict == "APPROVE" || approver.Verdict == "ESCALATE") {
		cur.Approver = true
		add(at, "firstApproval", approver.Verdict, 1)
	}
	cur.Approached = len(j.Factory[approachKey]) > 0
}

// seqOf is the sequence number in a revision string.
func seqOf(revision string) uint64 {
	n, _, _ := strings.Cut(revision, "-")
	seq, _ := strconv.ParseUint(n, 10, 64)
	return seq
}

// keptHistory is what a report leaves for the next one, so that it reads only
// the revisions since. It does so when there were keepEvery of them.
type keptHistory struct {
	jobCounts
	Cursor cursor
	Format int `json:"format"`
}

const keepEvery = 10
const historyFormat = 1 // answers from Oracle are not human answers or human wait

// countHistory counts what job j's revisions say. done is false when it ran out of
// time, damaged true when a revision did not read.
func countHistory(ctx context.Context, store *state.Store, col *state.Collection, j state.Job) (c jobCounts, done, damaged bool) {
	var cur cursor
	latest := seqOf(j.Revision)
	var kept keptHistory
	from := col.Kept(j.Incarnation, latest, &kept, func() bool {
		sound := kept.Format == historyFormat && !slices.ContainsFunc(kept.Counts, func(n state.Count) bool { return !validRow(n) })
		if !sound {
			kept = keptHistory{}
		}
		return sound
	})
	if from > 0 {
		c, cur = kept.jobCounts, kept.Cursor
	}
	first := from == 0
	for seq := from + 1; seq <= latest; seq++ {
		rev, err := j, ctx.Err()
		if err != nil {
			return c, false, false
		}
		if seq != latest {
			rev, err = store.JobRevision(j.ID, seq)
		}
		switch {
		case errors.Is(err, state.ErrNotFound) && first: // the end of an earlier job with this id
		case err != nil:
			return c, false, true
		case rev.Incarnation == j.Incarnation && rev.Factory != nil:
			follow(&c, &cur, rev, first, col.Holds(rev))
			first = false
		}
	}
	if latest-from >= keepEvery {
		_ = col.Keep(j.Incarnation, latest, keptHistory{c, cur, historyFormat})
	}
	return c, true, false
}

// collecting is what something happening now is recorded with, nil while
// nothing is collected.
func collecting(store *state.Store) *state.Collection {
	if store == nil {
		return nil
	}
	col, _ := store.Collection()
	return col
}

// observeOne counts a refusal of job j's, or without a reason that the plugin
// was there. call names the tool call, so asking again is not another one;
// without a name each counts and is marked. It never waits: when another
// process has analytics to itself, the report says something is missing.
func observeOne(store *state.Store, col *state.Collection, j state.Job, call, reason string) {
	defer func() { _ = recover() }()
	if col == nil {
		return
	}
	at := time.Now()
	if reason == "" {
		_ = store.NoteMissed(at, col.Seen(at))
		return
	}
	id := digestID("call\x00" + call)
	if call == "" {
		id, _ = newID()
		id = state.Unnamed + digestID(id)
	}
	_ = store.NoteMissed(at, col.Refuse(at, j.Incarnation, reason, id))
}

// blockReason names a refusal of the gate from a fixed list.
func blockReason(action, next string) string {
	for _, r := range []struct{ prefix, code string }{
		{nextSpec, "spec_unconfirmed"}, {nextPlan, "plan_unconfirmed"}, {nextPRD, "outcome_unconfirmed"},
		{nextApproval, "approval_missing"}, {nextVerdict, "approval_missing"},
		{nextVerified, "verification_required"}, {nextComplete, "verification_required"}, {"Run the tests", "verification_required"},
		{nextDocsMissing, "documentation_required"}, {nextStopped, "job_stopped"}, {nextApproach, "approach_unreviewed"},
		{nextReviews, "reviews_missing"}, {nextPublish, "direct_publish"},
	} {
		if strings.HasPrefix(next, r.prefix) {
			return r.code
		}
	}
	if action == "write" && (strings.Contains(next, "project configuration") || strings.Contains(next, "job.json")) {
		return "protected_file"
	}
	return "other"
}

// observeBlocked counts a refused completion of a job a plugin session is
// bound to. The command does not know which tool call it is.
func observeBlocked(root, stateDir string, data []byte, code string) {
	defer func() { _ = recover() }()
	var req factoryRequest
	if contract.Decode(bytes.NewReader(data), &req) != nil {
		return
	}
	f, err := openReader(root, stateDir)
	if err != nil || f.store == nil {
		return
	}
	col := collecting(f.store)
	j, err := f.store.GetJob(req.Job)
	if err != nil {
		return
	}
	if sessions, err := os.ReadDir(indexPath(f.stateDir, j.Incarnation) + ".sessions"); err == nil && len(sessions) > 0 {
		observeOne(f.store, col, j, "", code)
	}
}
