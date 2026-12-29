package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// given is the generation a plugin gets by sending an empty batch.
func (r *frig) given() string {
	r.t.Helper()
	var reply struct{ Generation string }
	if err := json.Unmarshal([]byte(r.cli("analytics batch", `{"schemaVersion":1,"observations":[]}`, contract.ExitOK)), &reply); err != nil {
		r.t.Fatal(err)
	}
	return reply.Generation
}

func (r *frig) compacted(generation, id string, at time.Time) string {
	r.t.Helper()
	field := ""
	if generation != "" {
		field = fmt.Sprintf(`"generation":%q,`, generation)
	}
	j := r.job()
	return r.cli("analytics batch", fmt.Sprintf(`{"schemaVersion":1,%s"observations":[{"type":"compaction","job":%q,"incarnation":%q,"id":%q,"at":%q}]}`,
		field, j.ID, j.Incarnation, id, at.UTC().Format(time.RFC3339)), contract.ExitOK)
}

// What a plugin queued counts only for the generation it was given, whatever
// its clock says.
func TestAnalyticsBatchGeneration(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	first := r.given()
	if len(first) != 32 || r.given() != first {
		t.Fatalf("no generation to give: %q", first)
	}
	if got := r.compacted(first, "a", time.Now()); !strings.Contains(got, `"recorded":1`) || !strings.Contains(got, first) {
		t.Fatal(got)
	}
	last := first
	for _, commands := range [][]string{{"on"}, {"off", "on"}, {"erase", "on"}} {
		for _, c := range commands {
			r.cli("analytics "+c, "", contract.ExitOK)
			if now := r.given(); now == last || (now == "") != (c != "on") {
				t.Fatalf("%s: %q after %q", c, now, last)
			}
		}
		for _, late := range []string{last, first, "", strings.Repeat("0", 32), "x"} {
			if got := r.compacted(late, "b"+late, time.Now().Add(time.Minute)); !strings.Contains(got, `"recorded":0,"duplicate":0,"dropped":1`) {
				t.Fatalf("%v, %q: %s", commands, late, got)
			}
		}
		last = r.given()
	}
	if got := r.compacted(last, "c", time.Now()); !strings.Contains(got, `"recorded":1`) {
		t.Fatal(got)
	}
	has(t, sums(r.analytics()), map[string]float64{"compaction ": 1})
}

// A job step belongs to what was collected when it was saved. Nothing here
// waits for a clock.
func TestAnalyticsRevisionsKeepTheirGeneration(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.cli("analytics erase", "", contract.ExitOK)
	r.cli("analytics on", "", contract.ExitOK)
	r.publish("spec_confirmation") // at once, and it counts
	r.cli("analytics off", "", contract.ExitOK)
	r.set(map[string]any{"round": 3})
	r.cli("analytics on", "", contract.ExitOK)
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
	got := sums(r.analytics())
	has(t, got, map[string]float64{"request spec_confirmation": 1, "abandoned ": 1})
	if len(got) != 2 {
		t.Fatalf("history came back: %v", got)
	}
}

func (r *frig) refusedCall(session, call, path string) {
	r.t.Helper()
	req := map[string]any{"schemaVersion": 1, "sessionID": session, "job": fjob, "incarnation": r.job().Incarnation, "action": "write", "paths": []string{path}}
	if call != "" {
		req["call"] = call
	}
	data, _ := json.Marshal(req)
	got, _ := gate(r.wt, r.storeDir, data)
	refusedReply(r.t, got)
}

// A tool call is one refusal however often and however late it asks again, and
// another call is another one however soon.
func TestAnalyticsOneRefusalPerToolCall(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	r.refusedCall("ses_1", "call_1", "src/x")
	for i := range 65 {
		r.compacted(r.given(), fmt.Sprint(i), time.Now())
	}
	r.refusedCall("ses_1", "call_1", "src/x")
	r.set(map[string]any{"round": 2}) // the job moved on, the call is the same
	r.refusedCall("ses_1", "call_1", "src/y")
	has(t, sums(r.analytics()), map[string]float64{"blocked spec_unconfirmed": 1})
	r.refusedCall("ses_1", "call_2", "src/x")
	r.refusedCall("ses_2", "call_1", "src/x")
	got := r.analytics()
	has(t, sums(got), map[string]float64{"blocked spec_unconfirmed": 3})
	if data, _ := json.Marshal(got.Sources); strings.Contains(string(data), `"repeatsUnknown":true`) {
		t.Fatalf("%s", data)
	}
	// Without an ID every request counts, and the report says what that means.
	r.refusedCall("ses_1", "", "src/x")
	r.refusedCall("ses_1", "", "src/x")
	got = r.analytics()
	has(t, sums(got), map[string]float64{"blocked spec_unconfirmed": 5})
	if data, _ := json.Marshal(got.Sources); !strings.Contains(string(data), `"repeatsUnknown":true`) {
		t.Fatalf("%s", data)
	}
}

// A batch cut short anywhere is a gap, never another number.
func TestAnalyticsCutOffBatch(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	gen := r.given()
	r.compacted(gen, "a", time.Now())
	r.cli("analytics batch", r.seenNow(r.job(), "step", "s", `,"provider":"p","model":"m","cost":12.5,"tokens":{"input":1234,"output":56,"cacheRead":78,"cacheWrite":9}`), contract.ExitOK)
	files := r.data("*/*.batch.*")
	if len(files) != 2 {
		t.Fatal(files)
	}
	want := sums(r.analytics())
	for _, f := range files {
		whole, _ := os.ReadFile(f)
		for cut := range len(whole) {
			write(t, f, string(whole[:cut]))
			got := r.analytics()
			if !slices.Contains(got.Warnings, "partial") {
				t.Fatalf("cut at %d of %d: %v", cut, len(whole), got.Warnings)
			}
			for k, v := range sums(got) {
				if want[k] != v {
					t.Fatalf("cut at %d: %q is %v, not %v", cut, k, v, want[k])
				}
			}
		}
		write(t, f, string(whole))
	}
	if got := r.analytics(); len(got.Warnings) != 0 {
		t.Fatal(got.Warnings)
	}
}

// Asked again on another day or after a restart, a call is still one refusal,
// on the first day.
func TestAnalyticsOneRefusalAcrossDays(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	now := time.Now().UTC()
	for _, ago := range []int{2, 0, 1, 2} {
		for _, reason := range []string{"spec_unconfirmed", "other"} {
			if err := collecting(r.opened()).Refuse(now.AddDate(0, 0, -ago), r.job().Incarnation, reason, digestID("call\x00a")); err != nil {
				t.Fatal(err)
			}
		}
	}
	got := r.analytics()
	if len(got.Rows) == 0 || fmt.Sprint(got.Rows[0]) != fmt.Sprint([]any{now.AddDate(0, 0, -2).Format("2006-01-02"), "blocked", "other", 0, 1.0}) || sums(got)["blocked spec_unconfirmed"] != 0 {
		t.Fatal(got.Rows)
	}
	// So is an observation or event that was sent again.
	for range 2 {
		r.compacted(r.given(), "x", now)
		r.compacted(r.given(), fmt.Sprint(now.UnixNano()), now)
	}
	has(t, sums(r.analytics()), map[string]float64{"compaction ": 2})
}

// The report knows the routes a job can have. Another one is not dropped in
// silence.
func TestAnalyticsRoutes(t *testing.T) {
	for _, route := range []contract.Route{"", contract.RouteResume, contract.RouteAmend, contract.RouteSuppliedTask, contract.RouteExplore,
		contract.RouteFixMaintenance, contract.RoutePlanOnly, contract.RouteFullFeature, contract.RouteAdjustment, contract.RouteOther, "x"} {
		raw, _ := json.Marshal(route)
		taken := checkFields(map[string]json.RawMessage{"stage": []byte(`"spec"`), "feature_dir": []byte(`"docs/f"`), "route": raw}) == nil
		if shown := validRow(state.Count{At: 1, Metric: "merged", Key: string(route), Value: 1}); shown != (taken || route == "") {
			t.Errorf("%q: a job can have it: %v, the report shows it: %v", route, taken, shown)
		}
	}
	r := newFactory(t).counting()
	r.create("spec")
	s, j := r.store(), r.job()
	if _, err := s.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
		n.State, n.Route = "merged", contract.RouteExplore
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	got := r.analytics()
	has(t, sums(got), map[string]float64{"merged ": 1})
	if !slices.Contains(got.Warnings, "partial") {
		t.Fatal(got.Warnings)
	}
}

// Erase does not claim more than it did.
func TestAnalyticsEraseSaysWhatIsLeft(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	folder := collecting(r.opened()).Folder
	mine := filepath.Join(r.kept(), folder, "mine.txt")
	write(t, mine, "mine\n")
	got := r.cli("analytics erase", "", contract.ExitFailure)
	if !strings.Contains(got, `"erased":false`) || !strings.Contains(got, `"analytics/`+folder+`/mine.txt"`) || !strings.Contains(got, `"enabled":false`) {
		t.Fatal(got)
	}
	kept(t, mine, "mine\n")
	// Collection must stay off until the pending erase can finish.
	if got := r.cli("analytics on", "", contract.ExitFailure); !strings.Contains(got, `"enabled":false`) || !strings.Contains(got, `"analytics/`+folder+`/mine.txt"`) {
		t.Fatal(got)
	}
	if got := r.analytics(); got.Enabled || len(got.Rows) != 0 {
		t.Fatalf("%+v", got)
	}
	kept(t, mine, "mine\n")
	if err := os.Remove(mine); err != nil {
		t.Fatal(err)
	}
	r.cli("analytics on", "", contract.ExitOK)
	if got := r.analytics(); !got.Enabled || len(got.Rows) != 0 {
		t.Fatalf("%+v", got)
	}
	if got := r.cli("analytics erase", "", contract.ExitOK); !strings.Contains(got, `"erased":true`) || strings.Contains(got, `"left"`) {
		t.Fatal(got)
	}
}

// Setup turns analytics on for a new user only, and a dry run says the same
// without writing.
func TestAnalyticsSetup(t *testing.T) {
	settings := func(r *frig) string { return filepath.Join(r.kept(), "settings") }
	do := func(commands ...string) func(r *frig) error {
		return func(r *frig) error {
			for _, c := range commands {
				r.cli("analytics "+c, "", contract.ExitOK)
			}
			return nil
		}
	}
	for name, c := range map[string]struct {
		reach   func(r *frig) error
		enabled bool
	}{
		"off":               {do("on", "off"), false},
		"erased":            {do("on", "erase"), false},
		"erased only":       {do("erase"), false},
		"on":                {do("on"), true},
		"by setup":          {do("setup"), true},
		"by setup, off":     {do("setup", "off"), false},
		"damaged":           {func(r *frig) error { do("on")(r); return os.WriteFile(settings(r), []byte("x"), 0o600) }, false},
		"missing":           {func(r *frig) error { do("on")(r); return os.Remove(settings(r)) }, false},
		"missing after off": {func(r *frig) error { do("on", "off")(r); return os.Remove(settings(r)) }, false},
		"missing, erased":   {func(r *frig) error { do("on", "erase")(r); return os.Remove(settings(r)) }, false},
		"a link": {func(r *frig) error {
			do("on")(r)
			return errors.Join(os.Rename(settings(r), settings(r)+"2"), os.Symlink(settings(r)+"2", settings(r)))
		}, false},
		"analytics is a file": {func(r *frig) error { r.opened(); return os.WriteFile(r.kept(), nil, 0o600) }, false},
	} {
		r := newFactory(t)
		if err := c.reach(r); err != nil {
			t.Fatal(name, err)
		}
		before := r.tree()
		for _, command := range []string{"analytics setup --dry-run", "analytics setup"} {
			got := r.cli(command, "", contract.ExitOK)
			if !strings.Contains(got, `"changed":false,"enabled":`+fmt.Sprint(c.enabled)) {
				t.Errorf("%s, %s: %s", name, command, got)
			}
			if after := r.tree(); !maps.Equal(before, after) {
				t.Errorf("%s: %s wrote", name, command)
			}
		}
	}
	// Off is for one project: another one is still new.
	r := newFactory(t)
	other, err := state.Open(r.storeDir+"2", state.Options{})
	if err = errors.Join(err, other.SetAnalytics(true), other.SetAnalytics(false)); err != nil {
		t.Fatal(err)
	}
	before := r.tree()
	if got := r.cli("analytics setup --dry-run", "", contract.ExitOK); !strings.Contains(got, `"changed":true,"enabled":true`) || !maps.Equal(before, r.tree()) {
		t.Fatal(got)
	}
	for _, changed := range []string{"true", "false"} {
		if got := r.cli("analytics setup", "", contract.ExitOK); !strings.Contains(got, `"changed":`+changed+`,"enabled":true`) {
			t.Fatal(got)
		}
	}
}

// Reports and refusals while past days are added up: the numbers stay, and
// a refusal is counted or the report says that one is missing.
func TestAnalyticsWhileMerging(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	inc, col, now := r.job().Incarnation, collecting(r.opened()), time.Now().UTC()
	add := func(n int, ids ...string) {
		at := now.AddDate(0, 0, -3)
		var list []logged
		var names []string
		for _, id := range ids {
			names = append(names, digestID(id))
			list = append(list, logged{ID: digestID(id), At: at.Unix(), Metric: loggedStep, Key: "p/m", Tokens: &[4]int64{1, 2, 3, 4}, Cost: 0.5})
		}
		if ok, err := col.AddBatch(context.Background(), time.Second, inc, at.Format("2006-01-02"), state.BatchID(names), list); !ok {
			t.Fatal(n, err)
		}
	}
	for i := range 200 {
		add(i, fmt.Sprint(i), fmt.Sprint(i+1))
	}
	want := sums(r.analytics())
	if want["tokens p/m:input"] != 201 {
		t.Fatal(want)
	}
	stop, reports, refused := make(chan struct{}), 0, 0
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			got, err := ReadAnalytics(context.Background(), r.main, r.storeDir, "week", "latest")
			if err != nil || sums(got)["tokens p/m:input"] != 201 || sums(got)["cost p/m"] != 100.5 {
				t.Errorf("%v %v %v", err, sums(got), got.Warnings)
				return
			}
			reports++
		}
	}()
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			data, _ := json.Marshal(map[string]any{"schemaVersion": 1, "sessionID": "s", "job": fjob, "incarnation": inc, "action": "write", "paths": []string{"src/x"}, "call": fmt.Sprint(refused)})
			if got, _ := gate(r.wt, r.storeDir, data); got.Decision != gateRefuse {
				t.Errorf("%+v", got)
				return
			}
			refused++
		}
	}()
	for i := range 20 {
		add(1000+i, fmt.Sprint(i), fmt.Sprint(i+50), fmt.Sprint(i+100)) // seen before, in other company
		if err := col.Maintain(context.Background(), 5*time.Second, now.AddDate(0, 0, i), thingOf); err != nil {
			t.Error(err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	close(stop)
	wg.Wait()
	got := r.analytics()
	counted := int(sums(got)["blocked spec_unconfirmed"])
	if counted != refused && !(counted < refused && slices.Contains(got.Warnings, "partial")) || reports == 0 || refused == 0 {
		t.Errorf("%d of %d refusals counted, %d reports, %v", counted, refused, reports, got.Warnings)
	}
	t.Logf("%d of %d refusals counted, %d reports", counted, refused, reports)
	if files := r.data("*/*.batch.*"); len(files) > 1 {
		t.Error("not added up:", len(files))
	}
}

// The report names the first day with nothing dropped, only when it matters to
// the days it shows.
func TestAnalyticsAutonomousAnswersAreNotHumanWait(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	now := time.Now().UTC().Truncate(time.Second)
	s, j := r.store(), r.job()
	if _, err := s.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
		writeDecisions(n, []decision{
			{DecisionID: "oracle", Kind: "spec_confirmation", PublishedAt: now.Add(-time.Hour).Format(time.RFC3339),
				Status: statusRecorded, Receipt: &reply{Channel: "autonomous", Outcome: replyRecorded, Timestamp: now.Format(time.RFC3339)}},
			{DecisionID: "human", Kind: "spec_confirmation", PublishedAt: now.Add(-time.Minute).Format(time.RFC3339),
				Status: statusRecorded, Receipt: &reply{Channel: "factory", Outcome: replyRecorded, Timestamp: now.Format(time.RFC3339)}},
		})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	got := sums(r.analytics())
	var answers float64
	for k, n := range got {
		if strings.HasPrefix(k, "answer ") {
			answers += n
		}
	}
	if answers != 1 || got["wait spec_confirmation"] != 60 || got["request spec_confirmation"] != 2 {
		t.Fatal(got)
	}
}

func TestAnalyticsCompleteFrom(t *testing.T) {
	r := newFactory(t).counting()
	day := func(ago int) string { return time.Now().UTC().AddDate(0, 0, -ago).Format("2006-01-02") }
	if got := r.analytics(); got.Sources.CompleteFrom != "" || slices.Contains(got.Warnings, "partial") {
		t.Fatal(got.Sources, got.Warnings)
	}
	mark := func(ago int) string {
		return filepath.Join(r.kept(), collecting(r.store()).Folder, "days", day(ago)+".complete")
	}
	write(t, mark(300), "")
	if got := r.analytics(); got.Sources.CompleteFrom != "" || slices.Contains(got.Warnings, "partial") {
		t.Fatal(got.Sources, got.Warnings)
	}
	write(t, mark(3), "")
	if got := r.analytics(); got.Sources.CompleteFrom != day(3) || !slices.Contains(got.Warnings, "partial") {
		t.Fatal(got.Sources, got.Warnings)
	}
}

// What a report keeps of a job's history gives the same numbers as the
// revisions, and one that is stale, damaged or not sound is not believed.
func TestAnalyticsKeptHistory(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	revise := func(n int) {
		for k := range n {
			j := r.job()
			if _, err := r.store().UpdateJob(j.ID, j.Revision, func(j *state.Job) error {
				j.State = []string{"spec", "plan", "build", "review"}[k%4]
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			time.Sleep(50 * time.Millisecond) // some of it over a second
		}
	}
	revise(25)
	plain := func() map[string]float64 {
		for _, p := range r.data("*/*.cache.*") {
			if err := os.Remove(p); err != nil {
				t.Fatal(err)
			}
		}
		return sums(r.analytics())
	}
	want := plain()
	files := r.data("*/*.cache.*")
	if len(files) != 1 || len(want) == 0 {
		t.Fatal(files, want)
	}
	good, _ := os.ReadFile(files[0])
	_, body, _ := bytes.Cut(good, []byte("\n"))
	sealed := func(s string) string { return contract.Digest([]byte(s)) + "\n" + s }
	for name, data := range map[string]string{
		"kept": string(good), "cut short": string(good[:len(good)/2]), "empty": "", "changed": strings.Replace(string(good), "1", "2", 1),
		"text": sealed(strings.Replace(string(body), `"stage"`, `"/home/secret"`, 1)), "a list": sealed("[]"),
	} {
		write(t, files[0], data)
		got := r.analytics()
		if !maps.Equal(sums(got), want) || len(got.Warnings) != 0 {
			t.Errorf("%s: %v %v, not %v", name, sums(got), got.Warnings, want)
		}
	}
	// It is used, and the job goes on from it.
	write(t, files[0], string(good))
	var kept keptHistory
	job := r.job()
	if from := collecting(r.store()).Kept(job.Incarnation, seqOf(job.Revision), &kept, func() bool { return true }); from != seqOf(job.Revision) {
		t.Fatal(from)
	}
	for _, n := range []int{3, 12} {
		revise(n)
		if got := sums(r.analytics()); len(got) == 0 || !maps.Equal(got, plain()) {
			t.Fatal(n, got)
		}
	}
}

// The same batches in two stores, one of which adds up its days: every report
// says the same of both, to the last digit, whatever arrived when.
func TestAnalyticsSumsAreExact(t *testing.T) {
	zone := time.Local
	defer func() { time.Local = zone }()
	seed := uint64(time.Now().UnixNano())
	t.Log("seed", seed)
	for round, zone := range []*time.Location{time.UTC, time.FixedZone("ahead", 14*3600), time.FixedZone("behind", -11*3600)} {
		time.Local = zone
		rnd := rand.New(rand.NewPCG(seed, uint64(round)))
		now := time.Now().UTC()
		raw, summed := newFactory(t).counting(), newFactory(t).counting()
		var jobs [2][]state.Job
		for i, r := range []*frig{raw, summed} {
			r.create("spec")
			first := r.job()
			jobs[i] = []state.Job{first}
			for n := range 2 {
				j, err := r.store().CreateJob(state.Job{ID: fmt.Sprintf("%03d-x", n+2), State: "spec", Route: first.Route, Factory: first.Factory})
				if err != nil {
					t.Fatal(err)
				}
				jobs[i] = append(jobs[i], j)
			}
		}
		const days = 75 // more than two month ends
		midnight := now.Truncate(24 * time.Hour)
		type sent struct {
			job     int
			list    []logged
			arrives int // days ago
		}
		var all []sent
		var made []logged
		var madeFor []int
		for n := range 700 {
			job := rnd.IntN(3)
			start := midnight.AddDate(0, 0, -1-rnd.IntN(days))
			if rnd.IntN(3) == 0 { // the last or first day of a month
				start = time.Date(start.Year(), start.Month(), 1-rnd.IntN(2), 0, 0, 0, 0, time.UTC)
			}
			var list []logged
			for k := range 1 + rnd.IntN(6) {
				// Around midnight, and some batches over several days.
				at := start.Add(time.Duration(rnd.IntN(3)*24)*time.Hour + time.Duration([]int{-1, 0, 1, rnd.IntN(86400)}[rnd.IntN(4)])*time.Second)
				if at.After(now) {
					at = midnight.Add(-time.Second)
				}
				l := logged{ID: digestID(fmt.Sprint(n, "/", k)), At: at.Unix(), Metric: loggedStep, Key: []string{"a/b", "a/c", unknownModel}[rnd.IntN(3)],
					Tokens: &[4]int64{rnd.Int64N(1e6), rnd.Int64N(1e4), rnd.Int64N(1e9), 0}, Cost: rnd.Float64() * []float64{0, 1e-7, 1e-3, 10}[rnd.IntN(4)], Context: rnd.IntN(3)}
				if rnd.IntN(4) == 0 {
					l = logged{ID: l.ID, At: l.At, Metric: "skill", Key: "tdd"}
				}
				list = append(list, l)
			}
			for range rnd.IntN(3) { // sent again, in other company
				if k := rnd.IntN(len(made) + 1); k < len(made) && madeFor[k] == job {
					list = append(list, made[k])
				}
			}
			for _, l := range list {
				made, madeFor = append(made, l), append(madeFor, job)
			}
			newest := int64(0)
			for _, l := range list {
				newest = max(newest, l.At)
			}
			late := []int{0, 0, 0, 1, 2, 5, 20}[rnd.IntN(7)]
			all = append(all, sent{job, list, max(0, int(midnight.Sub(time.Unix(newest, 0)).Hours()/24)-late)})
		}
		slices.SortStableFunc(all, func(a, b sent) int { return b.arrives - a.arrives })
		compare := func(when string) {
			t.Helper()
			for range 6 {
				end := now.AddDate(0, 0, -rnd.IntN(days))
				if rnd.IntN(2) == 0 {
					end = time.Date(end.Year(), end.Month(), 1-rnd.IntN(2), 0, 0, 0, 0, time.UTC)
				}
				span := []string{"day", "week", "month", "year"}[rnd.IntN(4)]
				var texts [2]string
				for i, r := range []*frig{raw, summed} {
					got, err := ReadAnalytics(context.Background(), r.main, r.storeDir, span, end.Format("2006-01-02"))
					if err != nil {
						t.Fatal(err)
					}
					data, _ := json.Marshal([]any{got.Rows, got.Warnings, got.Sources, len(got.Jobs)})
					texts[i] = string(data)
				}
				if texts[0] != texts[1] {
					t.Fatalf("%s, %s to %s:\n%s\n%s", when, span, end, texts[0], texts[1])
				}
			}
		}
		var removed map[string][]byte
		maintain := func(at time.Time) {
			removed = map[string][]byte{}
			for _, p := range summed.data("*/*.batch.*") {
				removed[p], _ = os.ReadFile(p)
			}
			if err := collecting(summed.store()).Maintain(context.Background(), time.Second, at, thingOf); err != nil {
				t.Fatal(err)
			}
			for p := range removed {
				if _, err := os.Lstat(p); err == nil {
					delete(removed, p)
				}
			}
		}
		at := days + 5
		for _, one := range all {
			for ; at > one.arrives; at-- {
				maintain(now.AddDate(0, 0, -at))
				if len(removed) > 0 && rnd.IntN(4) == 0 {
					compare("on the way")
					// Stopped before the batches were removed, all or some.
					for p, data := range removed {
						if rnd.IntN(2) == 0 {
							write(t, p, string(data))
						}
					}
					compare("stopped")
				}
			}
			var ids []string
			newest := int64(0)
			for _, l := range one.list {
				ids, newest = append(ids, l.ID), max(newest, l.At)
			}
			for i, r := range []*frig{raw, summed} {
				if _, err := collecting(r.store()).AddBatch(context.Background(), time.Second, jobs[i][one.job].Incarnation, dayOf(newest), state.BatchID(ids), one.list); err != nil {
					t.Fatal(err)
				}
			}
		}
		compare("before the last")
		maintain(now)
		maintain(now.AddDate(0, 0, 3)) // the last days too
		compare("at the end")
		if left := summed.data("*/*.batch.*"); len(left) != 0 || len(summed.data("*/*.sum.*")) < days {
			t.Fatal(left)
		}

		// A sum that is damaged, lost, put in another's place or there twice.
		year := func(r *frig) AnalyticsReport {
			got, err := ReadAnalytics(context.Background(), r.main, r.storeDir, "year", "latest")
			if err != nil {
				t.Fatal(err)
			}
			return got
		}
		want := sums(year(summed))
		files := summed.data("*/*.sum.*")
		for n := range 48 {
			p := files[rnd.IntN(len(files))]
			good, _ := os.ReadFile(p)
			other := files[(slices.Index(files, p)+1)%len(files)]
			otherGood, _ := os.ReadFile(other)
			extra := ""
			switch n % 6 {
			case 0:
				write(t, p, string(good[:rnd.IntN(len(good))]))
			case 1:
				k := rnd.IntN(len(good))
				write(t, p, string(good[:k])+string(good[k]^1)+string(good[k+1:]))
			case 2:
				if err := os.Remove(p); err != nil {
					t.Fatal(err)
				}
			case 3:
				write(t, p, string(otherGood))
			case 4: // the same things on another day
				day := filepath.Base(p)[:10]
				extra = filepath.Join(filepath.Dir(p), "2"+strings.Replace(filepath.Base(p)[1:], day[1:], dayOf(now.Unix())[1:], 1))
				if extra == p {
					continue
				}
				write(t, extra, string(good))
			case 5: // the same things under another valid job
				for _, j := range jobs[1] {
					if j.Incarnation != filepath.Base(filepath.Dir(p)) {
						extra = filepath.Join(filepath.Dir(filepath.Dir(p)), j.Incarnation, filepath.Base(p))
						break
					}
				}
				if _, err := os.Lstat(extra); !errors.Is(err, os.ErrNotExist) {
					t.Fatal(extra, err)
				}
				write(t, extra, string(good))
			}
			got := year(summed)
			if !slices.Contains(got.Warnings, "partial") {
				t.Fatalf("%d: %s is wrong and not a word: %v", n, p, got.Warnings)
			}
			for k, v := range sums(got) {
				if v > want[k]+1e-6 {
					t.Fatalf("%d: %q is %v, over %v", n, k, v, want[k])
				}
			}
			if extra != "" {
				os.Remove(extra)
			}
			write(t, p, string(good))
		}
		compare("all back")
	}
}
