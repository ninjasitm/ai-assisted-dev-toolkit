package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func (r *frig) kept() string { return filepath.Join(r.storeDir, "analytics") }

func (r *frig) seenNow(j state.Job, kind, id, extra string) string {
	return fmt.Sprintf(`{"schemaVersion":1,"generation":%q,"observations":[{"type":%q,"job":%q,"incarnation":%q,"id":%q,"at":%q%s}]}`,
		r.given(), kind, j.ID, j.Incarnation, id, time.Now().UTC().Format(time.RFC3339), extra)
}

func hasRow(rep AnalyticsReport, key string) bool { _, ok := sums(rep)[key]; return ok }

// Finding 1: a name that looks like another job's identity is not that job's.
func TestAnalyticsPurgeOwnsByField(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	gone := r.job()
	r.run(map[string]any{"op": "create", "job": "002-other", "record": record("spec")})
	other, err := r.store().GetJob("002-other")
	if err != nil {
		t.Fatal(err)
	}
	r.cli("analytics batch", r.seenNow(other, "skill", "c1", `,"name":"`+gone.Incarnation+`"`), contract.ExitOK)
	r.cli("analytics record", `{"schemaVersion":1,"kind":"verification_failure","job":"002-other","name":"`+gone.Incarnation+`","round":1}`, contract.ExitOK)
	shared := filepath.Join(r.storeDir, "tmp", "w-1.tmp")
	write(t, shared, gone.Incarnation)
	if err := r.store().PurgeAnalytics(gone.Incarnation); err != nil {
		t.Fatal(err)
	}
	has(t, sums(r.analytics()), map[string]float64{"skill " + gone.Incarnation: 1, "failed " + gone.Incarnation: 1})
	if _, err := os.Stat(shared); err != nil {
		t.Fatal("removed a commit in flight:", err)
	}
}

// Finding 2.
func TestAnalyticsEraseIsFinal(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.cli("analytics erase", "", contract.ExitOK)
	r.cli("analytics on", "", contract.ExitOK)
	// The step ends now, but it began before the erase.
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
	got := r.analytics()
	has(t, sums(got), map[string]float64{"abandoned ": 1})
	for k := range sums(got) {
		if k != "abandoned " {
			t.Errorf("%q came back", k)
		}
	}
	// A cutoff that does not read hides history instead of showing it.
	_ = filepath.WalkDir(r.kept(), func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() && filepath.Base(filepath.Dir(p)) != "gone" {
			write(t, p, "x")
		}
		return nil
	})
	if got := r.analytics(); len(got.Rows) != 0 {
		t.Fatalf("shown without a cutoff: %v", got.Rows)
	}
	r.cli("analytics on", "", contract.ExitOK)
	if got := r.analytics(); !got.Enabled || len(got.Rows) != 0 {
		t.Fatalf("%+v", got)
	}
}

func TestAnalyticsShortPause(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.cli("analytics off", "", contract.ExitOK)
	r.publish("spec_confirmation")
	r.cli("analytics on", "", contract.ExitOK)
	if got := r.analytics(); hasRow(got, "request spec_confirmation") {
		t.Fatal("counted while off")
	}
}

// Finding 3.
func TestAnalyticsControlFollowsNoLink(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	outside := filepath.Join(t.TempDir(), "mine")
	write(t, outside, "mine")
	for _, command := range []string{"off", "on", "erase", "on", "erase"} {
		_ = filepath.WalkDir(r.kept(), func(p string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				if err := os.Remove(p); err != nil || os.Symlink(outside, p) != nil {
					t.Skip("no links here")
				}
			}
			return nil
		})
		for _, name := range []string{"settings", "lock", "known"} {
			_ = os.Symlink(outside, filepath.Join(r.kept(), name))
		}
		_, _, _ = switchAnalytics(r.storeDir, command)
		_, _ = ReadAnalytics(context.Background(), r.main, r.storeDir, "week", "latest")
		if data, _ := os.ReadFile(outside); string(data) != "mine" {
			t.Fatalf("%s wrote through a link: %q", command, data)
		}
	}
}

// Finding 4.
func TestAnalyticsReportHoldsNoText(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	r.compacted(r.given(), "x", time.Now())
	files := r.data("*/*.batch.*")
	if len(files) != 1 {
		t.Fatal(files)
	}
	at := time.Now().Unix()
	for name, l := range map[string]logged{
		"key":    {Metric: "skill", Key: "/home/me/secret plan"},
		"metric": {Metric: "/home/me/secret plan"},
		"model":  {Metric: loggedStep, Key: "/home/me/secret plan", Tokens: &[4]int64{1, 1, 1, 1}},
		"value":  {Metric: loggedStep, Key: "p/secret", Tokens: &[4]int64{-5, -5, -5, -5}, Cost: -1},
	} {
		l.ID, l.At = digestID(name), at
		data, _ := json.Marshal([]logged{l})
		write(t, files[0], contract.Digest(data)+"\n"+string(data))
		got := r.analytics()
		text, _ := json.Marshal(got)
		if name != "value" && strings.Contains(string(text), "secret") || strings.Contains(string(text), `"feature"`) || strings.Contains(string(text), "Demo") ||
			!slices.Contains(got.Warnings, "corrupt") {
			t.Errorf("%s: %s", name, text)
		}
		for k, v := range sums(got) {
			if v < 0 {
				t.Errorf("%s: %q is %v", name, k, v)
			}
		}
	}
}

// Finding 5.
func TestAnalyticsGateFailuresShow(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	col := collecting(r.opened())
	if err := os.Remove(filepath.Join(r.kept(), "lock")); err != nil || os.Mkdir(filepath.Join(r.kept(), "lock"), 0o700) != nil {
		t.Fatal(err)
	}
	refusedReply(t, r.writes("src/x"))
	if got := r.analytics(); !slices.Contains(got.Warnings, "partial") {
		t.Fatal(got.Warnings)
	}
	if col == nil {
		t.Fatal("collection is off")
	}
}

func TestAnalyticsOverBudgetCoverage(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	_ = r.opened().NoteMissed(time.Now(), state.ErrFull)
	if got := r.analytics(); !slices.Contains(got.Warnings, "limit") || !slices.Contains(got.Warnings, "partial") {
		t.Fatal(got.Warnings)
	}
}

func TestAnalyticsReportAfterBudgetRecovery(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	col, job := collecting(r.opened()), r.job()
	now := time.Now().UTC()
	today, yesterday := dayOf(now.Unix()), dayOf(now.AddDate(0, 0, -1).Unix())
	if err := col.Maintain(context.Background(), time.Second, now, thingOf); err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(r.kept(), col.Folder, job.Incarnation, yesterday+".batch."+digestID("old"))
	write(t, old, "")
	if err := os.Truncate(old, 64<<20); err != nil {
		t.Fatal(err)
	}
	put := func() (bool, error) {
		entry := logged{ID: digestID("new"), At: now.Unix(), Metric: "skill", Key: "tdd"}
		return col.AddBatch(context.Background(), time.Second, job.Incarnation, today, digestID("new"), []logged{entry})
	}
	if ok, err := put(); ok || !errors.Is(err, state.ErrFull) {
		t.Fatal("expected a refusal:", ok, err)
	}
	if err := col.Maintain(context.Background(), time.Second, now, thingOf); err != nil {
		t.Fatal(err)
	}
	if ok, err := put(); !ok || err != nil {
		t.Fatal("recording did not resume:", ok, err)
	}
	got := r.analytics()
	if !slices.Contains(got.Warnings, "partial") || got.Sources.CompleteFrom != today {
		t.Fatal(got.Warnings, got.Sources.CompleteFrom, "want", today)
	}
}

// Finding 6.
func TestAnalyticsStepCounters(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	for _, tokens := range []string{`{}`, `{"input":1}`, `{"input":1,"output":1,"cacheRead":1}`, `{"input":1,"output":1,"cacheRead":1,"cacheWrite":null}`} {
		r.cli("analytics batch", r.seenNow(r.job(), "step", "s"+tokens, `,"tokens":`+tokens), contract.ExitFailure)
	}
	provider, model := strings.Repeat("p", 128), strings.Repeat("m", 128)
	full := `"tokens":{"input":999999999999,"output":999999999999,"cacheRead":999999999999,"cacheWrite":999999999999}`
	got := r.cli("analytics batch", r.seenNow(r.job(), "step", "s1", `,"provider":"`+provider+`","model":"`+model+`","cost":0.123456,`+full), contract.ExitOK)
	if !strings.Contains(got, `"recorded":1`) {
		t.Fatal(got)
	}
	has(t, sums(r.analytics()), map[string]float64{"tokens " + provider + "/" + model + ":cache_write": 999999999999, "context unmeasured": 1})
}

func TestAnalyticsIntakeLabels(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	j := r.job()
	for i, tc := range []struct {
		name, provider, model, label, want, secret string
	}{
		{name: "model key", provider: "anthropic", model: "sk-proj-SyntheticExample1234567890", want: "tokens anthropic/other:input", secret: "sk-proj-SyntheticExample1234567890"},
		{name: "provider key", provider: "ghp_AAAAAAAAAAAAAAAAAAAAAAAAA", model: "qwen3:32b", want: "tokens other/qwen3:32b:input", secret: "ghp_AAAAAAAAAAAAAAAAAAAAAAAAA"},
		{name: "skill key", label: "glpat-synthetic123456789", want: "skill other", secret: "glpat-synthetic123456789"},
		{name: "reported check key", label: "xoxb-synthetic123456789", want: "failed other", secret: "xoxb-synthetic123456789"},
		{name: "anthropic", provider: "anthropic", model: "claude-opus-5-6", want: "tokens anthropic/claude-opus-5-6:input"},
		{name: "OpenRouter", provider: "openrouter", model: "z-ai/glm-5.3:free", want: "tokens openrouter/z-ai/glm-5.3:free:input"},
		{name: "local", provider: "ollama", model: "qwen3:32b", want: "tokens ollama/qwen3:32b:input"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := sums(r.analytics())[tc.want]
			switch tc.name {
			case "reported check key":
				r.cli("analytics record", fmt.Sprintf(`{"schemaVersion":1,"kind":"verification_failure","job":%q,"name":%q,"round":1}`, j.ID, tc.label), contract.ExitOK)
			case "skill key":
				r.cli("analytics batch", r.seenNow(j, "skill", fmt.Sprint(i), fmt.Sprintf(`,"name":%q`, tc.label)), contract.ExitOK)
			default:
				r.cli("analytics batch", r.seenNow(j, "step", fmt.Sprint(i), fmt.Sprintf(`,"provider":%q,"model":%q,"tokens":{"input":1,"output":0,"cacheRead":0,"cacheWrite":0}`, tc.provider, tc.model)), contract.ExitOK)
			}
			if got := sums(r.analytics())[tc.want]; got != before+1 {
				t.Errorf("expected %q to increase by one; got %v → %v", tc.want, before, got)
			}
			if tc.secret != "" {
				for _, glob := range []string{"*/*.batch.*", "*/*.event.*"} {
					for _, p := range r.data(glob) {
						data, err := os.ReadFile(p)
						if err != nil || strings.Contains(string(data), tc.secret) {
							t.Errorf("secret was stored or file was unreadable: %v", err)
						}
					}
				}
			}
		})
	}
}

// Finding 7.
func TestAnalyticsNeverBlocksJobs(t *testing.T) {
	for name, spoil := range map[string]func(dir string) error{
		"a file":   func(dir string) error { return os.WriteFile(dir, nil, 0o600) },
		"a link":   func(dir string) error { return os.Symlink(t.TempDir(), dir) },
		"missing":  func(string) error { return nil },
		"lock":     func(dir string) error { return os.MkdirAll(filepath.Join(dir, "lock"), 0o700) },
		"settings": func(dir string) error { return os.MkdirAll(filepath.Join(dir, "settings"), 0o700) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t).counting()
			r.create("spec")
			if err := os.RemoveAll(r.kept()); err != nil {
				t.Fatal(err)
			}
			if err := spoil(r.kept()); err != nil {
				t.Skip(err)
			}
			r.set(map[string]any{"stage": "awaiting-spec"})
			refusedReply(t, r.writes("src/x"))
			if v, err := ReadFactory(r.main, r.storeDir); err != nil || len(v.Jobs) != 1 {
				t.Fatalf("%v %+v", err, v)
			}
		})
	}
	r := newFactory(t).counting()
	r.create("spec")
	r.cli("analytics record", `{"schemaVersion":1,"kind":"finding","job":"001-demo","name":"x","round":1}`, contract.ExitOK)
	r.cli("analytics off", "", contract.ExitOK)
	if got := r.cli("analytics summary", "", contract.ExitOK); strings.Contains(got, `"name"`) || !strings.Contains(got, `"enabled":false`) {
		t.Fatal(got)
	}
}

// Finding 8: a report that is given up stops inside a job.

// revise adds n revisions to the job without going through the engine.
func (r *frig) revise(n int) state.Job {
	r.t.Helper()
	s, j := r.store(), r.job()
	for i := range n {
		var err error
		if j, err = s.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
			n.Attributes = map[string]string{"n": j.Revision + fmt.Sprint(i)}
			return nil
		}); err != nil {
			r.t.Fatal(err)
		}
	}
	return j
}

func TestAnalyticsCancelsInsideAJob(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	j := r.revise(20)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	col := collecting(r.store())
	if c, done, _ := countHistory(ctx, r.store(), col, j); done || len(c.Counts) > 0 {
		t.Error("read on after it was given up", c)
	}
	got, err := ReadAnalytics(ctx, r.main, r.storeDir, "week", "latest")
	if err != nil || !slices.Contains(got.Warnings, "partial") {
		t.Fatalf("%v %v", err, got.Warnings)
	}
	if again := r.analytics(); len(again.Warnings) != 0 {
		t.Fatal(again.Warnings)
	}
}
