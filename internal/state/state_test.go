package state

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func newStore(t *testing.T, opts Options) *Store {
	t.Helper()
	s, err := Open(t.TempDir(), opts)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func mustJob(t *testing.T, s *Store, id string) Job {
	t.Helper()
	j, err := s.CreateJob(Job{ID: id, State: "intake", Route: contract.RouteFullFeature})
	if err != nil {
		t.Fatal(err)
	}
	return j
}

func TestJobLifecycleAndRevisionChecks(t *testing.T) {
	s := newStore(t, Options{})
	j := mustJob(t, s, "job-1")
	if j.Revision == "" || j.Completion != contract.CompletionInProgress || j.Acceptance != contract.AcceptanceUnaccepted || j.Publication != contract.PublicationNone {
		t.Fatalf("defaults not applied: %+v", j)
	}
	if _, err := s.CreateJob(Job{ID: "job-1", State: "intake"}); !errors.Is(err, ErrExists) {
		t.Fatalf("duplicate create: %v", err)
	}
	got, err := s.GetJob("job-1")
	if err != nil || got.Revision != j.Revision || got.Ref() != j.Ref() {
		t.Fatalf("get: %v %+v", err, got)
	}

	j2, err := s.UpdateJob("job-1", j.Revision, func(x *Job) error { x.State = "spec"; return nil })
	if err != nil || j2.Revision == j.Revision || j2.State != "spec" {
		t.Fatalf("update: %v %+v", err, j2)
	}
	// Stale revision is refused and reports the current one.
	_, err = s.UpdateJob("job-1", j.Revision, func(x *Job) error { x.State = "plan"; return nil })
	var ce *ConflictError
	if !errors.As(err, &ce) || !errors.Is(err, ErrConflict) || ce.Current != j2.Revision {
		t.Fatalf("stale update: %v", err)
	}
	// Identical replay commits nothing.
	j3, err := s.UpdateJob("job-1", j2.Revision, func(x *Job) error { x.State = "spec"; return nil })
	if err != nil || j3.Revision != j2.Revision {
		t.Fatalf("no-op update changed revision: %v %s vs %s", err, j3.Revision, j2.Revision)
	}
	// Immutable fields and invariants.
	if _, err := s.UpdateJob("job-1", j2.Revision, func(x *Job) error { x.Incarnation = "x"; return nil }); !errors.Is(err, ErrTransition) {
		t.Fatalf("immutable: %v", err)
	}
	if _, err := s.UpdateJob("job-1", j2.Revision, func(x *Job) error { x.Acceptance = contract.AcceptanceAccepted; return nil }); !errors.Is(err, ErrInvalid) {
		t.Fatalf("accepted without complete: %v", err)
	}
	// Completion and publication are independent of acceptance.
	j4, err := s.UpdateJob("job-1", j2.Revision, func(x *Job) error {
		x.Completion, x.Publication = contract.CompletionComplete, contract.PublicationPublished
		return nil
	})
	if err != nil || j4.Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("complete+published but unaccepted: %v %+v", err, j4)
	}
	mutErr := errors.New("boom")
	if _, err := s.UpdateJob("job-1", j4.Revision, func(*Job) error { return mutErr }); !errors.Is(err, mutErr) {
		t.Fatalf("mutate error: %v", err)
	}

	// Delete, then recreate: new incarnation and distinct revision.
	if err := s.DeleteJob("job-1", j2.Revision); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale delete: %v", err)
	}
	if err := s.DeleteJob("job-1", j4.Revision); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetJob("job-1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted: %v", err)
	}
	if _, err := s.UpdateJob("job-1", j4.Revision, func(*Job) error { return nil }); !errors.Is(err, ErrNotFound) {
		t.Fatalf("update deleted: %v", err)
	}
	r := mustJob(t, s, "job-1")
	if r.Incarnation == j.Incarnation || r.Revision == j.Revision {
		t.Fatalf("recreated job reuses identity: %+v", r)
	}
	mustJob(t, s, "job-0")
	list, err := s.ListJobs()
	if err != nil || len(list) != 2 || list[0].ID != "job-0" {
		t.Fatalf("list: %v %+v", err, list)
	}
}

func TestTransitionHook(t *testing.T) {
	s := newStore(t, Options{CheckTransition: func(from, to Job) error {
		if from.State == "intake" && to.State == "done" {
			return fmt.Errorf("intake cannot jump to done")
		}
		return nil
	}})
	j := mustJob(t, s, "j")
	if _, err := s.UpdateJob("j", j.Revision, func(x *Job) error { x.State = "done"; return nil }); !errors.Is(err, ErrTransition) {
		t.Fatalf("hook not enforced: %v", err)
	}
	if got, _ := s.GetJob("j"); got.Revision != j.Revision {
		t.Fatal("rejected transition was persisted")
	}
}

func TestEvidenceAtomicWithRevision(t *testing.T) {
	s := newStore(t, Options{})
	j := mustJob(t, s, "j")
	e1 := contract.NewEvidenceRef(contract.EvidenceTest, "out/test.log", contract.Digest([]byte("ok")), "abc")
	e2 := contract.NewEvidenceRef(contract.EvidenceReview, "out/review.md", "", "abc")
	j2, err := s.AddEvidence("j", j.Revision, e1, e2)
	if err != nil || len(j2.Evidence) != 2 {
		t.Fatalf("add: %v %+v", err, j2)
	}
	j3, err := s.AddEvidence("j", j2.Revision, e1)
	if err != nil || j3.Revision != j2.Revision {
		t.Fatalf("replayed evidence created a revision: %v", err)
	}
	bad := e1
	bad.Digest = "sha256:zz"
	if _, err := s.AddEvidence("j", j2.Revision, bad); !errors.Is(err, ErrInvalid) {
		t.Fatalf("invalid evidence accepted: %v", err)
	}
	if got, _ := s.GetJob("j"); len(got.Evidence) != 2 {
		t.Fatal("partial evidence persisted")
	}
}

// Competing writers from the same revision: exactly one wins.
func TestCompetingRevisionsOneWinner(t *testing.T) {
	s := newStore(t, Options{})
	j := mustJob(t, s, "race")
	var wins, conflicts atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := s.UpdateJob("race", j.Revision, func(x *Job) error {
				x.State = "s" + strconv.Itoa(i)
				return nil
			})
			switch {
			case err == nil:
				wins.Add(1)
			case errors.Is(err, ErrConflict):
				conflicts.Add(1)
			default:
				t.Error(err)
			}
		}(i)
	}
	wg.Wait()
	if wins.Load() != 1 || conflicts.Load() != 15 {
		t.Fatalf("wins=%d conflicts=%d", wins.Load(), conflicts.Load())
	}
}

// Read-modify-write loops across independent store handles lose no update.
func TestNoLostUpdates(t *testing.T) {
	root := t.TempDir()
	s0, _ := Open(root, Options{})
	mustJob(t, s0, "counter")
	const n = 40
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, err := Open(root, Options{}) // separate handle, as another process would
			if err != nil {
				t.Error(err)
				return
			}
			for {
				cur, err := s.GetJob("counter")
				if err != nil {
					t.Error(err)
					return
				}
				_, err = s.UpdateJob("counter", cur.Revision, func(x *Job) error {
					c, _ := strconv.Atoi(x.Attributes["count"])
					if x.Attributes == nil {
						x.Attributes = map[string]string{}
					}
					x.Attributes["count"] = strconv.Itoa(c + 1)
					return nil
				})
				if err == nil {
					return
				}
				if !errors.Is(err, ErrConflict) {
					t.Error(err)
					return
				}
			}
		}()
	}
	wg.Wait()
	got, _ := s0.GetJob("counter")
	if got.Attributes["count"] != strconv.Itoa(n) {
		t.Fatalf("lost updates: count=%s want %d", got.Attributes["count"], n)
	}
}

func TestInterruptedWritesAndRecovery(t *testing.T) {
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	s := newStore(t, Options{Now: func() time.Time { return now }, TempGrace: time.Minute})
	j := mustJob(t, s, "j")

	// Crash before link: an orphan temp file exists but state is unchanged.
	orphan := filepath.Join(s.Root(), dirTmp, "w-crash.tmp")
	if err := os.WriteFile(orphan, []byte(`{"partial`), 0o600); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-time.Hour)
	_ = os.Chtimes(orphan, old, old)
	fresh := filepath.Join(s.Root(), dirTmp, "w-inflight.tmp")
	_ = os.WriteFile(fresh, nil, 0o600)
	_ = os.Chtimes(fresh, now, now)
	if got, err := s.GetJob("j"); err != nil || got.Revision != j.Revision {
		t.Fatalf("orphan temp affected state: %v", err)
	}
	rep, err := s.Recover()
	if err != nil || rep.RemovedTemps != 1 || len(rep.Corrupt) != 0 {
		t.Fatalf("recover: %v %+v", err, rep)
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatal("recover removed an in-flight temp file")
	}

	// A torn revision (e.g. non-atomic copy or disk fault) is refused, not
	// skipped in favour of an older revision.
	dir := filepath.Join(s.Root(), dirJobs, "j")
	if err := os.WriteFile(filepath.Join(dir, seqName(2)), []byte(`{"schemaVersion":1,"seq":2,"dig`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetJob("j"); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("torn revision: %v", err)
	}
	rep, _ = s.Recover()
	if len(rep.Corrupt) != 1 || rep.Corrupt[0] != "jobs/j" {
		t.Fatalf("corrupt not reported: %+v", rep)
	}
	if _, err := s.UpdateJob("j", j.Revision, func(x *Job) error { x.State = "x"; return nil }); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("update over corrupt: %v", err)
	}
}

func TestTamperedDigestDetected(t *testing.T) {
	s := newStore(t, Options{})
	mustJob(t, s, "j")
	p := filepath.Join(s.Root(), dirJobs, "j", seqName(1))
	data, _ := os.ReadFile(p)
	data = []byte(strings.Replace(string(data), `"state":"intake"`, `"state":"accept"`, 1))
	_ = os.WriteFile(p, data, 0o600)
	if _, err := s.GetJob("j"); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("tampered record: %v", err)
	}
}

func TestUnsafeIDsAndPaths(t *testing.T) {
	s := newStore(t, Options{})
	for _, id := range []string{"", "../x", "a/b", `a\b`, "CON", "con", "nul.txt", "com1", "Job", "a..b", ".hidden", "x.", strings.Repeat("a", 65)} {
		if ValidJobID(id) {
			t.Errorf("ValidJobID(%q) = true", id)
		}
		if _, err := s.CreateJob(Job{ID: id, State: "intake"}); !errors.Is(err, ErrInvalid) {
			t.Errorf("CreateJob(%q): %v", id, err)
		}
	}
	for _, id := range []string{"a", "job-1", "v7.0_rc", "console"} {
		if !ValidJobID(id) {
			t.Errorf("ValidJobID(%q) = false", id)
		}
	}
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation needs privileges on Windows")
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(s.Root(), dirJobs, "evil")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateJob(Job{ID: "evil", State: "intake"}); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("symlinked job dir: %v", err)
	}
	if _, err := s.GetJob("evil"); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("symlinked job dir read: %v", err)
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Fatal("wrote through symlink")
	}
}

func TestActionJournalReplaySafety(t *testing.T) {
	root := t.TempDir()
	s, _ := Open(root, Options{})
	intent := contract.ActionIntent{Kind: contract.ActionCreatePR, Repository: "acme/app", Revision: "abc123", Job: "j", Destination: "dev"}
	a, created, err := s.RecordIntent(intent)
	if err != nil || !created || a.Status != ActionIntended || a.ID != intent.ID() {
		t.Fatalf("record: %v %+v", err, a)
	}
	if again, created, err := s.RecordIntent(intent); err != nil || created || again.Revision != a.Revision {
		t.Fatalf("replayed intent: %v created=%v", err, created)
	}
	if _, err := s.CompleteAttempt(a.ID, 0, nil); !errors.Is(err, ErrTransition) {
		t.Fatalf("complete before begin: %v", err)
	}

	b, err := s.BeginAttempt(a.ID)
	if err != nil || b.Status != ActionInFlight || b.Attempts != 1 {
		t.Fatalf("begin: %v %+v", err, b)
	}
	// Process "crashes" here (lost acknowledgment). A fresh handle must not
	// retry blindly.
	s2, _ := Open(root, Options{})
	if _, err := s2.BeginAttempt(a.ID); !errors.Is(err, ErrOutcomeUncertain) {
		t.Fatalf("retry after lost ack: %v", err)
	}
	rep, _ := s2.Recover()
	if len(rep.Uncertain) != 1 || rep.Uncertain[0] != a.ID {
		t.Fatalf("uncertain not reported: %+v", rep)
	}
	inflight, _ := s2.ListActions(ActionInFlight)
	if len(inflight) != 1 {
		t.Fatalf("list in-flight: %+v", inflight)
	}
	// External check says it was not applied: retry allowed as attempt 2.
	if _, err := s2.ReconcileUncertain(a.ID, false, nil); err != nil {
		t.Fatal(err)
	}
	c, err := s2.BeginAttempt(a.ID)
	if err != nil || c.Attempts != 2 {
		t.Fatalf("second attempt: %v %+v", err, c)
	}
	// The stale first attempt cannot complete over the second.
	if _, err := s.CompleteAttempt(a.ID, 1, nil); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale attempt completion: %v", err)
	}
	res := &ActionResult{ExternalRef: "https://example.invalid/pr/7"}
	d, err := s2.CompleteAttempt(a.ID, 2, res)
	if err != nil || d.Status != ActionSucceeded {
		t.Fatalf("complete: %v", err)
	}
	if again, err := s2.CompleteAttempt(a.ID, 2, res); err != nil || again.Revision != d.Revision {
		t.Fatalf("replayed completion: %v", err)
	}
	// Replayed event after success: no duplicate effect, result available.
	got, err := s.BeginAttempt(a.ID)
	if !errors.Is(err, ErrAlreadySucceeded) || got.Result == nil || got.Result.ExternalRef != res.ExternalRef {
		t.Fatalf("begin after success: %v %+v", err, got)
	}
	if _, err := s.CompleteAttempt(a.ID, 2, &ActionResult{ExternalRef: "other"}); !errors.Is(err, ErrTransition) {
		t.Fatalf("conflicting completion: %v", err)
	}
	if _, err := s.CompleteAttempt(a.ID, 2, &ActionResult{ExternalRef: "has space"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("free-text external ref: %v", err)
	}
}

func TestActionFailures(t *testing.T) {
	s := newStore(t, Options{})
	a, _, _ := s.RecordIntent(contract.ActionIntent{Kind: contract.ActionDeploy, Repository: "r", Revision: "x", Environment: "prod"})
	b, _ := s.BeginAttempt(a.ID)
	if _, err := s.FailAttempt(a.ID, b.Attempts, "token leaked here!", true); !errors.Is(err, ErrInvalid) {
		t.Fatalf("free-text failure code: %v", err)
	}
	if _, err := s.FailAttempt(a.ID, b.Attempts, "http_503", true); err != nil {
		t.Fatal(err)
	}
	b, _ = s.BeginAttempt(a.ID)
	if _, err := s.FailAttempt(a.ID, b.Attempts, "forbidden", false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.BeginAttempt(a.ID); !errors.Is(err, ErrActionFailed) {
		t.Fatalf("begin after terminal failure: %v", err)
	}
	if _, err := s.GetAction(contract.ActionID("act_bad")); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad id: %v", err)
	}
}

func TestConcurrentBeginExactlyOnce(t *testing.T) {
	root := t.TempDir()
	s0, _ := Open(root, Options{})
	a, _, _ := s0.RecordIntent(contract.ActionIntent{Kind: contract.ActionMerge, Repository: "r", Revision: "x"})
	var won, uncertain atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, _ := Open(root, Options{})
			_, err := s.BeginAttempt(a.ID)
			switch {
			case err == nil:
				won.Add(1)
			case errors.Is(err, ErrOutcomeUncertain):
				uncertain.Add(1)
			default:
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if won.Load() != 1 || uncertain.Load() != 11 {
		t.Fatalf("won=%d uncertain=%d", won.Load(), uncertain.Load())
	}
}

func TestPendingSurvivesJobDeletionAndResolves(t *testing.T) {
	s := newStore(t, Options{})
	j := mustJob(t, s, "supplied")
	src := contract.SourceRef{Kind: contract.SourceTicket, Ref: "jira:10042"}
	p, created, err := s.RecordPending(contract.PendingReconciliation{Feature: "F-12", Source: src})
	if err != nil || !created {
		t.Fatalf("record: %v", err)
	}
	// Idempotent across repeated intake / resume, original source kept.
	again, created, err := s.RecordPending(contract.PendingReconciliation{Feature: "F-12", Source: contract.SourceRef{Kind: contract.SourceTask, Ref: "other"}})
	if err != nil || created || again.Source != p.Source {
		t.Fatalf("replay: %v created=%v %+v", err, created, again)
	}
	if err := s.DeleteJob("supplied", j.Revision); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListPending()
	if err != nil || len(list) != 1 || list[0].Feature != "F-12" {
		t.Fatalf("pending lost with job: %v %+v", err, list)
	}
	n, err := s.NotePendingAttempt("F-12", contract.ReconcileOffline)
	if err != nil || n.Attempts != 1 || n.LastResult != contract.ReconcileOffline || n.LastAttemptAt == nil {
		t.Fatalf("attempt: %v %+v", err, n)
	}
	if _, err := s.NotePendingAttempt("F-12", "made_up"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("invalid result: %v", err)
	}
	if _, err := s.ResolvePending("F-12", PendingResolution{}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty resolution: %v", err)
	}
	if _, err := s.ResolvePending("F-12", PendingResolution{Initiative: "I-1", Classification: contract.ClassificationOperational}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("double disposition: %v", err)
	}
	r, err := s.ResolvePending("F-12", PendingResolution{Initiative: "I-3"})
	if err != nil || r.Source != src {
		t.Fatalf("resolve: %v %+v", err, r)
	}
	if again, err := s.ResolvePending("F-12", PendingResolution{Initiative: "I-3"}); err != nil || !again.ResolvedAt.Equal(r.ResolvedAt) {
		t.Fatalf("replayed resolve: %v", err)
	}
	if _, err := s.ResolvePending("F-12", PendingResolution{Initiative: "I-4"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("conflicting resolve: %v", err)
	}
	if list, _ := s.ListPending(); len(list) != 0 {
		t.Fatalf("resolved entry still listed: %+v", list)
	}
	if _, _, err := s.RecordPending(contract.PendingReconciliation{Feature: "F-12", Source: src}); !errors.Is(err, ErrPendingResolved) {
		t.Fatalf("re-record resolved: %v", err)
	}
	if _, err := s.GetPending("F-12"); !errors.Is(err, ErrPendingResolved) {
		t.Fatalf("get resolved: %v", err)
	}
	if res, err := s.GetPendingResolution("F-12"); err != nil || res.Initiative != "I-3" {
		t.Fatalf("get resolution: %v", err)
	}
	if _, err := s.GetPending("F-99"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown: %v", err)
	}
	if _, _, err := s.RecordPending(contract.PendingReconciliation{Feature: "../F-1", Source: src}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unsafe feature id: %v", err)
	}
}

func TestPendingConcurrentRecordExactlyOne(t *testing.T) {
	s := newStore(t, Options{})
	var created atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, c, err := s.RecordPending(contract.PendingReconciliation{Feature: "F-2", Source: contract.SourceRef{Kind: contract.SourceTask, Ref: "t" + strconv.Itoa(i)}})
			if err != nil {
				t.Error(err)
			}
			if c {
				created.Add(1)
			}
		}(i)
	}
	wg.Wait()
	list, _ := s.ListPending()
	if created.Load() != 1 || len(list) != 1 {
		t.Fatalf("created=%d list=%d", created.Load(), len(list))
	}
}

func TestPendingListOrder(t *testing.T) {
	s := newStore(t, Options{})
	for _, f := range []contract.FeatureID{"F-10", "F-2", "F-1"} {
		if _, _, err := s.RecordPending(contract.PendingReconciliation{Feature: f, Source: contract.SourceRef{Kind: contract.SourceTask, Ref: "x"}}); err != nil {
			t.Fatal(err)
		}
	}
	list, _ := s.ListPending()
	if list[0].Feature != "F-1" || list[1].Feature != "F-2" || list[2].Feature != "F-10" {
		t.Fatalf("order: %+v", list)
	}
}

func TestPendingListDoesNotReturnStructurallyInvalidRecord(t *testing.T) {
	const marker = "ghp_FAKEMARKERabcdefghijklmnopqrstuv"
	s := newStore(t, Options{})
	p := contract.PendingReconciliation{SchemaVersion: 1, Feature: "F-1", RecordedAt: time.Now(),
		Source: contract.SourceRef{Kind: contract.SourceDocument, Ref: "feature.md"}, LastResult: marker}
	dir, err := s.pendingDir(p.Feature, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.commit(dir, 1, false, p); err != nil {
		t.Fatal(err)
	}
	if got, err := s.ListPending(); len(got) != 0 || !errors.Is(err, ErrCorrupt) || strings.Contains(err.Error(), marker) {
		t.Fatalf("invalid saved record was reported: count=%d err=%v", len(got), err)
	}
}

func TestAnalyticsDedupAndPrivacy(t *testing.T) {
	s := newStore(t, Options{})
	c := startedOn(t, s)
	events := []Event{
		{Kind: EventSkillUsed, Job: "j1", Name: "grill-me"},
		{Kind: EventReviewRound, Job: "j1", Name: "gate-b", Round: 1},
		{Kind: EventFinding, Job: "j1", Name: "fnd:missing-test", Round: 1},
		{Kind: EventReviewRound, Job: "j1", Name: "gate-b", Round: 2},
		{Kind: EventFinding, Job: "j1", Name: "fnd:missing-test", Round: 2},
		{Kind: EventFinding, Job: "j2", Name: "fnd:missing-test", Round: 1},
		{Kind: EventFinding, Job: "j2", Name: "fnd:typo", Round: 1},
		{Kind: EventVerificationFailure, Job: "j1", Name: "npm-test", Round: 1},
		{Kind: EventRework, Job: "j1", Name: string(contract.ReworkRepair), Round: 1},
	}
	// Replay everything twice (resumed reviews, retried hooks).
	for pass := 0; pass < 2; pass++ {
		for _, e := range events {
			rec, err := s.RecordEvent(c, e)
			if err != nil {
				t.Fatal(err)
			}
			if rec != (pass == 0) {
				t.Fatalf("pass %d: recorded=%v for %+v", pass, rec, e)
			}
		}
	}
	sum, err := s.Summarize("")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]Counter{
		"finding/fnd:missing-test":      {Kind: EventFinding, Name: "fnd:missing-test", Count: 3, Jobs: 2, Recurring: true},
		"finding/fnd:typo":              {Kind: EventFinding, Name: "fnd:typo", Count: 1, Jobs: 1},
		"review_round/gate-b":           {Kind: EventReviewRound, Name: "gate-b", Count: 2, Jobs: 1},
		"rework/repair":                 {Kind: EventRework, Name: "repair", Count: 1, Jobs: 1},
		"skill_used/grill-me":           {Kind: EventSkillUsed, Name: "grill-me", Count: 1, Jobs: 1},
		"verification_failure/npm-test": {Kind: EventVerificationFailure, Name: "npm-test", Count: 1, Jobs: 1},
	}
	if len(sum.Counters) != len(want) {
		t.Fatalf("counters: %+v", sum.Counters)
	}
	for _, c := range sum.Counters {
		if w := want[string(c.Kind)+"/"+c.Name]; w != c {
			t.Errorf("counter %+v, want %+v", c, w)
		}
	}
	j2, _ := s.Summarize("j2")
	if len(j2.Counters) != 2 {
		t.Fatalf("job filter: %+v", j2.Counters)
	}

	for _, e := range []Event{
		{Kind: EventSkillUsed, Name: "please summarise my secret prompt"},
		{Kind: EventSkillUsed, Name: "AKIA/../../etc"},
		{Kind: EventSkillUsed, Name: "x\nnewline"},
		{Kind: EventRework, Name: "not-a-class"},
		{Kind: "telemetry", Name: "x"},
		{Kind: EventSkillUsed, Job: "../j", Name: "x"},
		{Kind: EventReviewRound, Name: "x", Round: -1},
	} {
		if _, err := s.RecordEvent(c, e); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted %+v: %v", e, err)
		}
	}

	// Stored files hold identifiers only and are private.
	dir := filepath.Join(s.Root(), dirAnalytics)
	files, err := filepath.Glob(filepath.Join(dir, c.Folder, noJob, "*.event.*"))
	if err != nil || len(files) != len(events) {
		t.Fatal(files, err)
	}
	for _, p := range files {
		data, _ := os.ReadFile(p)
		var fields map[string]any
		if err := unseal(data, &fields); err != nil {
			t.Fatal(p, err)
		}
		for k := range fields {
			switch k {
			case "kind", "job", "name", "round", "day":
			default:
				t.Errorf("unexpected field %q in %s", k, data)
			}
		}
		if day, _ := fields["day"].(string); len(day) != len("2006-01-02") {
			t.Errorf("day %q is more precise than a date", day)
		}
		if fi, _ := os.Stat(p); runtime.GOOS != "windows" && fi.Mode().Perm()&0o077 != 0 {
			t.Errorf("mode %v is not private", fi.Mode())
		}
	}
	if runtime.GOOS != "windows" {
		if fi, _ := os.Stat(dir); fi.Mode().Perm()&0o077 != 0 {
			t.Errorf("analytics dir mode %v", fi.Mode())
		}
	}
}

func TestCheckEvidence(t *testing.T) {
	repo := t.TempDir()
	content := []byte("PASS 12 tests\n")
	_ = os.MkdirAll(filepath.Join(repo, "out"), 0o755)
	_ = os.WriteFile(filepath.Join(repo, "out", "t.log"), content, 0o644)
	ok := contract.NewEvidenceRef(contract.EvidenceTest, "out/t.log", contract.Digest(content), "abc")
	if err := CheckEvidence(repo, ok); err != nil {
		t.Fatalf("valid evidence: %v", err)
	}
	if err := CheckEvidence(repo, contract.NewEvidenceRef(contract.EvidenceTest, "out/t.log", "", "abc")); !errors.Is(err, ErrEvidenceUnverifiable) {
		t.Fatalf("no digest: %v", err)
	}
	if err := CheckEvidence(repo, contract.NewEvidenceRef(contract.EvidenceReview, "https://ci.invalid/run/1", "", "")); !errors.Is(err, ErrEvidenceUnverifiable) {
		t.Fatalf("uri: %v", err)
	}
	if err := CheckEvidence(repo, contract.NewEvidenceRef(contract.EvidenceTest, "../x", "", "")); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("escape: %v", err)
	}
	_ = os.WriteFile(filepath.Join(repo, "out", "t.log"), []byte("FAIL\n"), 0o644)
	if err := CheckEvidence(repo, ok); !errors.Is(err, ErrEvidenceMismatch) {
		t.Fatalf("altered: %v", err)
	}
	_ = os.Remove(filepath.Join(repo, "out", "t.log"))
	if err := CheckEvidence(repo, ok); !errors.Is(err, ErrEvidenceMissing) {
		t.Fatalf("removed: %v", err)
	}
	if runtime.GOOS == "windows" {
		return
	}
	outside := t.TempDir()
	_ = os.WriteFile(filepath.Join(outside, "secret"), content, 0o600)
	_ = os.Symlink(filepath.Join(outside, "secret"), filepath.Join(repo, "out", "link"))
	if err := CheckEvidence(repo, contract.NewEvidenceRef(contract.EvidenceTest, "out/link", contract.Digest(content), "")); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("symlink escape: %v", err)
	}
}

func TestDeterministicReplayAcrossHandles(t *testing.T) {
	root := t.TempDir()
	fixed := func() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) }
	s1, _ := Open(root, Options{Now: fixed})
	j := mustJob(t, s1, "j")
	s2, _ := Open(root, Options{Now: fixed})
	got, err := s2.GetJob("j")
	if err != nil || got.Revision != j.Revision || got.Incarnation != j.Incarnation {
		t.Fatalf("reopen: %v", err)
	}
}
