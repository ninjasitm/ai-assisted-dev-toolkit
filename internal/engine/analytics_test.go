package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// counting turns analytics on, as only an explicit call does.
func (r *frig) counting() *frig {
	r.t.Helper()
	if err := r.opened().SetAnalytics(true); err != nil {
		r.t.Fatal(err)
	}
	return r
}

func (r *frig) opened() *state.Store {
	r.t.Helper()
	s, err := state.Open(r.storeDir, state.Options{})
	if err != nil {
		r.t.Fatal(err)
	}
	return s
}

// data lists the files analytics holds in the folder in use, below it.
func (r *frig) data(pattern string) []string {
	r.t.Helper()
	col, err := r.opened().Collection()
	if err != nil {
		r.t.Fatal(err)
	}
	files, _ := filepath.Glob(filepath.Join(r.kept(), col.Folder, pattern))
	return files
}

func (r *frig) analytics() AnalyticsReport {
	r.t.Helper()
	out, err := ReadAnalytics(context.Background(), r.main, r.storeDir, "week", time.Now().UTC().Format("2006-01-02"))
	if err != nil {
		r.t.Fatal(err)
	}
	return out
}

// sums adds the report's rows by "metric key".
func sums(report AnalyticsReport) map[string]float64 {
	out := map[string]float64{}
	for _, row := range report.Rows {
		out[fmt.Sprintf("%v %v", row[1], row[2])] += row[4].(float64)
	}
	return out
}

func has(t *testing.T, got map[string]float64, want map[string]float64) {
	t.Helper()
	for k, v := range want {
		if n, ok := got[k]; !ok || n != v {
			t.Errorf("%q = %v (%v), want %v in %v", k, n, ok, v, got)
		}
	}
}

func (r *frig) cli(command, input string, want contract.ExitCode) string {
	r.t.Helper()
	var out bytes.Buffer
	args := append(strings.Fields(command), "--root", r.wt, "--state", r.storeDir)
	if code := Run(context.Background(), args, strings.NewReader(input), &out); code != want {
		r.t.Fatalf("%s: exit %d, want %d: %s", command, code, want, out.String())
	}
	return out.String()
}

func TestAnalyticsFromJobRecords(t *testing.T) {
	r := newFactory(t).counting()
	r.mergedJob()
	r.answerFromBrowser("r9", r.publish(kindAcceptance), answerAccept, "")
	got := r.analytics()
	has(t, sums(got), map[string]float64{
		"merged full_feature": 1, "review code:PASS": 1, "review security:PASS": 1, "round ": 1,
		"request spec_confirmation": 1, "request plan_confirmation": 1,
		"answer spec_confirmation:approve": 1, "answer plan_confirmation:approve": 1,
	})
	for _, k := range []string{"lead ", "stage awaiting-spec", "stage approach", "wait spec_confirmation"} {
		if _, ok := sums(got)[k]; !ok {
			t.Errorf("no %q in %v", k, sums(got))
		}
	}
	if len(got.Jobs) != 1 || got.Jobs[0].Archived || len(got.Now.Open) != 0 {
		t.Fatalf("%+v %+v", got.Jobs, got.Now)
	}
	// Reading twice counts nothing twice.
	want := sums(got)
	has(t, sums(r.analytics()), want)

	// Archiving keeps history.
	if out := r.clean(CleanupOptions{Action: cleanupArchive, All: true}); len(out.Done) != 1 {
		t.Fatalf("%+v", out)
	}
	got = r.analytics()
	has(t, sums(got), want)
	if len(got.Jobs) != 1 || !got.Jobs[0].Archived || len(got.Warnings) != 0 {
		t.Fatalf("%+v %v", got.Jobs, got.Warnings)
	}
}

func TestAnalyticsPurge(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	r.set(map[string]any{"stage": "awaiting-spec"})
	refusedReply(t, r.writes("src/x"))
	r.cli("analytics record", `{"schemaVersion":1,"kind":"verification_failure","job":"001-demo","name":"lint","round":1}`, contract.ExitOK)
	j := r.job()
	s := r.store()
	// Another job's counts stay.
	r.run(map[string]any{"op": "create", "job": "002-other", "record": record("spec")})
	other, err := s.GetJob("002-other")
	if err != nil {
		t.Fatal(err)
	}
	r.run(map[string]any{"op": "update", "job": other.ID, "incarnation": other.Incarnation, "expectedRevision": other.Revision, "set": map[string]any{"stage": "awaiting-spec"}})
	held := func() (out []string) {
		_ = filepath.WalkDir(filepath.Join(r.storeDir, "analytics"), func(p string, d fs.DirEntry, err error) error {
			if err == nil && d.Type().IsRegular() {
				data, _ := os.ReadFile(p)
				if strings.Contains(p+string(data), j.Incarnation) {
					out = append(out, p)
				}
			}
			return nil
		})
		return out
	}
	r.analytics()
	if len(held()) != 2 { // a refusal and an event
		t.Fatal(held())
	}
	r.cli("analytics off", "", contract.ExitOK)
	for range 2 {
		if err := s.PurgeAnalytics(j.Incarnation); err != nil {
			t.Fatal(err)
		}
	}
	r.cli("analytics on", "", contract.ExitOK)
	// Late writers of every kind bring nothing back.
	observeOne(s, collecting(s), j, "late", "other")
	if got := r.compacted(r.given(), "late", time.Now()); !strings.Contains(got, `"dropped":1`) {
		t.Fatal(got)
	}
	r.cli("analytics record", `{"schemaVersion":1,"kind":"finding","job":"001-demo","name":"late","round":1}`, contract.ExitOK)
	got := r.analytics()
	if files := held(); len(files) != 0 {
		t.Fatal(files)
	}
	if len(got.Jobs) != 1 || got.Jobs[0].ID != "002-other" || len(got.Rows) == 0 {
		t.Fatalf("%+v %v", got.Jobs, got.Rows)
	}
	oldGeneration := r.given()
	r.cli("analytics erase", "", contract.ExitOK)
	if s.Purged(j.Incarnation) || len(held()) != 0 {
		t.Fatal("erase retained deleted job data")
	}
	r.cli("analytics on", "", contract.ExitOK)
	if got := r.compacted(oldGeneration, "old-generation", time.Now()); !strings.Contains(got, `"dropped":1`) {
		t.Fatal(got)
	}
	r.cli("analytics off", "", contract.ExitOK)
	if err := s.PurgeAnalytics(other.Incarnation); err != nil {
		t.Fatal("erased analytics blocked a delete:", err)
	}
	if err := s.PurgeAnalytics("../x"); !errors.Is(err, state.ErrInvalid) {
		t.Fatal(err)
	}
	// A store that cannot be read is reported; a link is not followed.
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(r.kept(), strings.Repeat("a", 32))); err != nil {
		t.Skip(err)
	}
	if err := s.PurgeAnalytics(j.Incarnation); !errors.Is(err, state.ErrUnsafePath) {
		t.Fatal(err)
	}
}

func TestAnalyticsStopsAbandonedAndAdopted(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	r.set(map[string]any{"stage": "needs-human", "failed_stage": "spec"})
	r.publishReq(map[string]any{"kind": "stuck", "prompt": "private reason"})
	got := r.analytics()
	has(t, sums(got), map[string]float64{"stopped ": 1, "request stuck": 1})
	if len(got.Now.Open) != 1 || len(got.Now.Stopped) != 1 || len(got.Now.Pending) != 1 || got.Now.Pending[0][1] != "stuck" {
		t.Fatalf("%+v", got.Now)
	}
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
	has(t, sums(r.analytics()), map[string]float64{"abandoned ": 1})
	if _, ok := sums(r.analytics())["lead "]; ok {
		t.Fatal("an abandoned job has no time to merge")
	}
	data, _ := json.Marshal(r.analytics())
	if strings.Contains(string(data), "private reason") || strings.Contains(string(data), r.main) {
		t.Fatalf("%s", data)
	}

	// Adopting starts observation; what was already so is not history.
	a := newFactory(t).counting()
	write(t, a.mirrorPath(), `{"toolkit":7,"id":"001-demo","stage":"merged","route":"other","feature":"Old","feature_dir":"docs/f","createdAt":"2020-01-01T00:00:00Z","round":1,"lenses":["code"],"reviews":{"code":"PASS"}}`)
	a.run(map[string]any{"op": "adopt"})
	if got := a.analytics(); len(got.Rows) != 0 {
		t.Fatal(got.Rows)
	}
}

func TestAnalyticsOffOnErase(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	r.set(map[string]any{"stage": "awaiting-spec"})
	if len(r.analytics().Rows) == 0 {
		t.Fatal("nothing counted")
	}
	r.cli("analytics off", "", contract.ExitOK)
	if got := r.analytics(); got.Enabled || len(got.Rows) != 0 {
		t.Fatalf("%+v", got)
	}
	r.publish("spec_confirmation")
	if got := r.cli("analytics record", `{"schemaVersion":1,"kind":"finding","job":"001-demo","name":"x","round":1}`, contract.ExitOK); !strings.Contains(got, `"recorded":false`) {
		t.Fatal(got)
	}
	r.cli("analytics on", "", contract.ExitOK)
	if !r.analytics().Enabled {
		t.Fatal("still off")
	}
	r.cli("analytics erase", "", contract.ExitOK)
	r.cli("analytics on", "", contract.ExitOK)
	got := r.analytics()
	if len(got.Rows) != 0 || len(got.Warnings) != 1 || got.Warnings[0] != "reset" {
		t.Fatalf("erased history came back: %+v %v", got.Rows, got.Warnings)
	}
	if r.job().State != "awaiting-spec" {
		t.Fatal("erase touched the job")
	}
}

func TestAnalyticsOffDoesNotStoreBufferedObservations(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	gen, now := r.given(), time.Now()
	if got := r.compacted(gen, "before-off", now); !strings.Contains(got, `"recorded":1`) {
		t.Fatal(got)
	}
	r.cli("analytics off", "", contract.ExitOK)
	got := r.compacted(gen, "buffered-at-off", now)
	if !strings.Contains(got, `"enabled":false`) || !strings.Contains(got, `"recorded":0`) || !strings.Contains(got, `"dropped":1`) {
		t.Fatal(got)
	}
	r.cli("analytics on", "", contract.ExitOK)
	if files := r.data("*/*.batch.*"); len(files) != 1 || sums(r.analytics())["compaction "] != 1 {
		t.Fatal("off-period observation was stored:", files)
	}
}

func TestAnalyticsBatch(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	inc := r.job().Incarnation
	now := time.Now().UTC().Format(time.RFC3339)
	one := func(kind, id, extra string) string {
		return fmt.Sprintf(`{"type":%q,"job":"001-demo","incarnation":%q,"id":%q,"at":%q%s}`, kind, inc, id, now, extra)
	}
	gen := r.given()
	batch := func(items ...string) string {
		return `{"schemaVersion":1,"generation":"` + gen + `","observations":[` + strings.Join(items, ",") + `]}`
	}
	step := one("step", "ses_child/msg_1", `,"provider":"anthropic","model":"large-1","limit":1000,"cost":0.25,"tokens":{"input":100,"output":5,"cacheRead":800,"cacheWrite":0}`)
	all := batch(step, step, one("step", "ses_1/msg_2", `,"provider":"a b","model":"/etc/passwd","cost":0,"tokens":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0}`),
		one("compaction", "evt_1", ""), one("skill", "call_1", `,"name":"code-review"`), one("reminder", "call_2", `,"name":"docs"`))
	if got := r.cli("analytics batch", all, contract.ExitOK); !strings.Contains(got, `"recorded":5,"duplicate":1,"dropped":0`) {
		t.Fatal(got)
	}
	if got := r.cli("analytics batch", all, contract.ExitOK); !strings.Contains(got, `"recorded":0,"duplicate":6`) {
		t.Fatal(got)
	}
	report := r.analytics()
	has(t, sums(report), map[string]float64{
		"tokens anthropic/large-1:input": 100, "tokens anthropic/large-1:output": 5, "tokens anthropic/large-1:cache_read": 800,
		"cost anthropic/large-1": 0.25, "unpriced unknown": 1, "tokens unknown:input": 1,
		"context steps": 1, "context near": 1, "compaction ": 1, "skill code-review": 1, "reminder docs": 1,
	})
	if report.Sources.PluginDays[0] != 1 {
		t.Fatal(report.Sources)
	}
	for _, bad := range []string{
		batch(one("prompt", "1", "")),
		batch(one("skill", "1", `,"name":"../secret"`)),
		batch(one("skill", "1", `,"name":"`+strings.Repeat("a", 65)+`"`)),
		batch(one("reminder", "1", `,"name":"commit"`)),
		batch(one("compaction", "1", `,"text":"secret"`)),
		batch(one("compaction", "1", `,"model":"m"`)),
		batch(one("step", "1", `,"tokens":{"input":-1,"output":0,"cacheRead":0,"cacheWrite":0}`)),
		batch(one("step", "1", `,"tokens":{"input":1.5,"output":0,"cacheRead":0,"cacheWrite":0}`)),
		batch(one("compaction", strings.Repeat("a", 257), "")),
		batch(step, one("prompt", "1", "")),
		`{"schemaVersion":2,"observations":[]}`,
	} {
		r.cli("analytics batch", bad, contract.ExitFailure)
	}
	// No such job, a replaced one, and times that cannot be counted.
	old := strings.Replace(one("compaction", "9", ""), inc, strings.Repeat("0", 32), 1)
	later := strings.Replace(one("compaction", "10", ""), now, time.Now().Add(time.Hour).UTC().Format(time.RFC3339), 1)
	ancient := strings.Replace(one("compaction", "11", ""), now, "2020-01-01T00:00:00Z", 1)
	if got := r.cli("analytics batch", batch(old, later, ancient), contract.ExitOK); !strings.Contains(got, `"dropped":3`) {
		t.Fatal(got)
	}
	// Nothing private is on disk: ids are only digests.
	_ = filepath.WalkDir(filepath.Join(r.storeDir, "analytics"), func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			data, _ := os.ReadFile(p)
			if info, _ := d.Info(); runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
				t.Errorf("%s is %v", p, info.Mode())
			}
			if strings.Contains(string(data), "ses_child") || strings.Contains(string(data), "passwd") || strings.Contains(p, "ses_") {
				t.Errorf("%s: %s", p, data)
			}
		}
		return nil
	})
	// An observation queued before an erase is refused after it.
	r.cli("analytics erase", "", contract.ExitOK)
	r.cli("analytics on", "", contract.ExitOK)
	if got := r.cli("analytics batch", all, contract.ExitOK); !strings.Contains(got, `"dropped":6`) {
		t.Fatal(got)
	}
}

func TestAnalyticsReportedEvents(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	for _, e := range []string{
		`"kind":"finding","name":"missing_error_state","round":1`, `"kind":"finding","name":"missing_error_state","round":2`,
		`"kind":"finding","name":"missing_error_state","round":2`, `"kind":"verification_failure","name":"lint","round":1`,
		`"kind":"rework","name":"spec_change","round":1`,
	} {
		r.cli("analytics record", `{"schemaVersion":1,"job":"001-demo",`+e+`}`, contract.ExitOK)
	}
	r.cli("analytics record", `{"schemaVersion":1,"job":"001-demo","kind":"rework","name":"spec_change","round":2,"incarnation":"`+strings.Repeat("0", 32)+`"}`, contract.ExitRefused)
	got := r.analytics()
	want := map[string]float64{"repeat missing_error_state": 1, "failed lint": 1, "rework spec_change": 1}
	if len(sums(got)) == 0 || !got.Sources.Reported {
		t.Fatal(got)
	}
	has(t, sums(got), want)
}

func TestAnalyticsBlockedByTheGate(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	refusedReply(t, r.writes("src/x"))
	refusedReply(t, r.writes("src/y"))
	got := r.analytics()
	has(t, sums(got), map[string]float64{"blocked spec_unconfirmed": 2})
	if got.Sources.PluginDays[0] != 1 {
		t.Fatal(got.Sources)
	}
}

func refusedReply(t *testing.T, got gateReply) {
	t.Helper()
	if got.Decision != gateRefuse {
		t.Fatalf("%+v", got)
	}
}

func TestAnalyticsNeverChangesACommand(t *testing.T) {
	// A file, a link and a read-only directory where analytics should be.
	for name, spoil := range map[string]func(dir string) error{
		"data is a file": func(dir string) error { return os.WriteFile(dir, nil, 0o600) },
		"data is a link": func(dir string) error { return os.Symlink(os.TempDir(), dir) },
		"read only":      func(dir string) error { return os.Chmod(filepath.Dir(dir), 0o500) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t).counting()
			if err := spoil(filepath.Join(r.kept(), collecting(r.opened()).Folder)); err != nil {
				t.Skip(err)
			}
			t.Cleanup(func() { _ = os.Chmod(r.kept(), 0o700) })
			r.create("spec")
			r.set(map[string]any{"stage": "awaiting-spec"})
			refusedReply(t, r.writes("src/x"))
			if r.job().State != "awaiting-spec" {
				t.Fatal(r.job().State)
			}
		})
	}
}

func TestAnalyticsAtOnce(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	gen := r.given()
	inc := r.job().Incarnation
	now := time.Now().UTC().Format(time.RFC3339)
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, err := state.Open(r.storeDir, state.Options{})
			if err != nil {
				t.Error(err)
				return
			}
			_, _, err = observe(s, fmt.Appendf(nil, `{"schemaVersion":1,"generation":%q,"observations":[{"type":"compaction","job":"001-demo","incarnation":%q,"id":"same","at":%q},{"type":"compaction","job":"001-demo","incarnation":%q,"id":"%d","at":%q}]}`, gen, inc, now, inc, i, now))
			if err != nil {
				t.Error(err)
			}
			if _, err := ReadAnalytics(context.Background(), r.wt, r.storeDir, "day", "latest"); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	has(t, sums(r.analytics()), map[string]float64{"compaction ": 9})
}
