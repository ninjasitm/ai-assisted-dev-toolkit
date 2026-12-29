package engine

// What delivery still owes someone keeps its job.

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// changesAsked is a merged job whose acceptance was answered with a change
// request, which is only recorded.
func changesAsked(t *testing.T) (*frig, *decision) {
	r := newFactory(t)
	r.mergedJob()
	ask := r.publish("acceptance")
	r.answerFromBrowser("r1", ask, answerChanges, "please")
	return r, ask
}

func (r *frig) edit(change func(j *state.Job)) {
	r.t.Helper()
	if _, err := r.store().UpdateJob(fjob, r.job().Revision, func(n *state.Job) error { change(n); return nil }); err != nil {
		r.t.Fatal(err)
	}
}

func (r *frig) keptFor(reason string) {
	r.t.Helper()
	for _, o := range []CleanupOptions{archiveAll, pruneAll} {
		if p := r.preview(o); planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Reason != reason {
			r.t.Errorf("%s: %+v", o.Action, p)
		}
	}
}

func TestCleanupChangeRequestMustBeAboutTheMergeAsItStands(t *testing.T) {
	for name, change := range map[string]func(j *state.Job){
		"stale": func(j *state.Job) {
			list := readDecisions(*j)
			list[len(list)-1].Stale = true
			writeDecisions(j, list)
		},
		"reopened": func(j *state.Job) { j.Completion = "in_progress" },
		"completed again": func(j *state.Job) {
			j.Attributes[attrDoneRevision] = "0000000000000000000000000000000000000000"
		},
	} {
		t.Run(name, func(t *testing.T) {
			r, _ := changesAsked(t)
			if p := r.preview(pruneAll); planned(p) != fjob {
				t.Fatalf("a current one is only recorded: %+v", p)
			}
			r.edit(change)
			// A stale answer may instead leave the acceptance owed again.
			if p := r.preview(pruneAll); planned(p) != "" {
				t.Fatalf("%+v", p)
			}
		})
	}
	t.Run("branch moved", func(t *testing.T) {
		r, _ := changesAsked(t)
		git(t, r.main, "checkout", "-q", "factory/"+fjob)
		git(t, r.main, "commit", "-qm", "later", "--allow-empty")
		git(t, r.main, "checkout", "-q", "main")
		r.keptFor(skipNotPicked)
	})
}

// A delivery that began and is not known to have arrived keeps the job, also
// where the answer on its own would not.
func TestCleanupKeepsAnOfferedDelivery(t *testing.T) {
	for name, offered := range map[string]cell{
		"open":      {Holder: heldBySession, By: "ses_1", Grants: 1},
		"uncertain": {Holder: heldBySession, By: "ses_1", Grants: 2, Unsettled: true},
		"sent":      {Holder: heldBySession, By: "ses_1", Grants: 1, Sent: true},
		"given up":  {Grants: maxGrants},
		"waiting":   {Holder: heldByWait},
	} {
		for _, stage := range []string{"merged", "abandoned"} {
			t.Run(name+" "+stage, func(t *testing.T) {
				r, ask := changesAsked(t)
				if stage == "abandoned" {
					r.edit(func(j *state.Job) { j.State = "abandoned" })
					write(t, r.mirrorPath(), `{"id":"`+fjob+`","incarnation":"`+r.job().Incarnation+`","stage":"abandoned","toolkit":7}`)
				}
				o := pruneAll
				o.Abandoned = true
				if p := r.preview(o); planned(p) != fjob {
					t.Fatalf("nothing offered yet: %+v", p)
				}
				f := &factoryRun{stateDir: r.storeDir, store: r.store()}
				if _, err := f.change(r.job(), ask.DecisionID, func(c *cell) bool { *c = offered; return true }); err != nil {
					t.Fatal(err)
				}
				if p := r.preview(o); planned(p) != "" || len(p.Skipped) != 1 || p.Skipped[0].Reason != skipNotPicked {
					t.Fatalf("%+v", p)
				}
			})
		}
	}
}

// A job marked between an answer and its delivery is given to nobody.
func TestCleanupMarkedJobGrantsNoDelivery(t *testing.T) {
	r := newFactory(t)
	r.create("build")
	ask := r.question("q1", nil)
	claim := func(op string) deliveryResult {
		t.Helper()
		data, _ := json.Marshal(map[string]any{"schemaVersion": 1, "op": op, "session": "ses_1", "job": fjob,
			"incarnation": r.job().Incarnation, "decisionID": ask.DecisionID})
		if op == "claim" {
			data, _ = json.Marshal(map[string]any{"schemaVersion": 1, "op": op, "session": "ses_1", "job": fjob,
				"incarnation": r.job().Incarnation})
		}
		got, _, err := deliver(r.main, r.storeDir, data)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got := claim("own"); got.Status != "owner" {
		t.Fatalf("%+v", got)
	}
	r.answerFromBrowser("r1", ask, "a", "")
	r.edit(func(j *state.Job) {
		if j.Attributes == nil {
			j.Attributes = map[string]string{}
		}
		j.Attributes[attrArchived] = "2020-01-01T00:00:00Z"
	})
	if got := claim("claim"); got.Status != "none" || got.DeliveryID != "" {
		t.Fatalf("%+v", got)
	}
}

// A session or gate that read the job before it was deleted may report it
// afterwards. Nothing of the job comes back.
func TestCleanupLateAnalyticsEventStaysDeleted(t *testing.T) {
	r := newFactory(t).counting()
	r.jobNamed("merged", "merged")
	j, err := r.store().GetJob("merged")
	if err != nil {
		t.Fatal(err)
	}
	r.clean(pruneAll)
	observeOne(r.store(), collecting(r.store()), j, "", "other")
	observeOne(r.store(), collecting(r.store()), j, "", "")
	for p := range r.tree() {
		if strings.Contains(p, j.Incarnation) && p != "index/"+j.Incarnation+".unbound" {
			t.Error("came back:", p)
		}
	}
}

func TestCleanupArchiveKeepsAnalytics(t *testing.T) {
	r := newFactory(t).counting()
	r.jobNamed("merged", "merged")
	j, err := r.store().GetJob("merged")
	if err != nil {
		t.Fatal(err)
	}
	observeOne(r.store(), collecting(r.store()), j, "c", "other")
	r.analytics()
	count := func() int { return len(r.data("*/*")) }
	before := count()
	r.clean(archiveAll)
	if before == 0 || count() != before {
		t.Fatal(before, count())
	}
}
