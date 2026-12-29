package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func spread(d []time.Duration) string {
	slices.Sort(d)
	at := func(q int) time.Duration { return d[len(d)*q/100].Round(time.Microsecond) }
	return fmt.Sprintf("median %v (p25 %v, p75 %v, p95 %v)", at(50), at(25), at(75), at(95))
}

func TestAnalyticsQuietYearSpeed(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	job := r.job()
	col := collecting(r.store())
	now := time.Now().UTC()
	for _, daysAgo := range []int{47, 281, 610} {
		at := now.AddDate(0, 0, -daysAgo)
		id := digestID(fmt.Sprint(daysAgo))
		if stored, err := col.AddBatch(context.Background(), time.Second, job.Incarnation, dayOf(at.Unix()), id,
			[]logged{{ID: id, At: at.Unix(), Metric: "skill", Key: "tdd"}}); err != nil || !stored {
			t.Fatal(stored, err)
		}
	}
	if err := col.Maintain(context.Background(), time.Second, now, thingOf); err != nil {
		t.Fatal(err)
	}
	var durations []time.Duration
	for range 11 {
		start := time.Now()
		report, err := ReadAnalytics(context.Background(), r.main, r.storeDir, "year", "latest")
		durations = append(durations, time.Since(start))
		if err != nil || sums(report)["skill tdd"] != 3 || slices.Contains(report.Warnings, "partial") {
			t.Fatal(err, report)
		}
	}
	t.Log(spread(durations))
	if median := durations[len(durations)/2]; median > time.Second {
		t.Fatalf("quiet year median %v exceeds 1s", median)
	}
}

// fill puts n files of the plugin's and the gate's into the data in use, spread
// over the last two years: a tenth refusals, the rest batches of size bytes.
func (r *frig) fill(folder string, incarnations []string, n, size int) {
	r.t.Helper()
	now := time.Now().UTC()
	step := logged{Metric: loggedStep, Key: "anthropic/claude-sonnet-5-6", Tokens: &[4]int64{1200, 340, 52000, 900}, Cost: 0.0231, Context: 1}
	for i := range n {
		dir := filepath.Join(r.kept(), folder, incarnations[i*len(incarnations)/n]) // one job after another
		_ = os.MkdirAll(dir, 0o700)
		at := now.AddDate(0, 0, -(i*730)/n)
		name, body := at.Format("2006-01-02")+".other."+digestID(fmt.Sprint(i)), ""
		if i%10 != 0 {
			var list []logged
			for k, length := 0, 0; length < size; k++ {
				step.ID, step.At = digestID(fmt.Sprint(i, k)), at.Unix()
				one, _ := json.Marshal(step)
				list, length = append(list, step), length+len(one)
			}
			data, _ := json.Marshal(list)
			name, body = at.Format("2006-01-02")+".batch."+digestID(fmt.Sprint(i)), contract.Digest(data)+"\n"+string(data)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			r.t.Fatal(err)
		}
	}
}

// Measures, with NITM_SPEED=1: gate and commit with analytics on against off,
// the two taking turns. The plugin runs each gate as a process of its own, so
// that is measured beside the gate alone.
func TestAnalyticsSpeed(t *testing.T) {
	if os.Getenv("NITM_SPEED") == "" {
		t.Skip("set NITM_SPEED=1 to measure")
	}
	nitm := filepath.Join(t.TempDir(), "nitm.exe")
	if out, err := exec.Command("go", "build", "-o", nitm, "../../cmd/nitm").CombinedOutput(); err != nil {
		t.Skipf("%v\n%s", err, out)
	}
	for _, files := range []int{0, 20000, 50000} {
		var rigs [2]*frig // off, on
		var jobs [2]state.Job
		for i := range rigs {
			rigs[i] = newFactory(t).counting()
			rigs[i].create("spec")
			jobs[i] = rigs[i].job()
			rigs[i].fill(collecting(rigs[i].opened()).Folder, []string{jobs[i].Incarnation}, files, 1200)
		}
		if err := rigs[0].opened().SetAnalytics(false); err != nil {
			t.Fatal(err)
		}
		var gates, processes, commits [2][]time.Duration
		for n := range 400 {
			for k := range 2 {
				i := (n + k) % 2
				r := rigs[i]
				req, _ := json.Marshal(map[string]any{"schemaVersion": 1, "sessionID": "s", "job": fjob, "incarnation": jobs[i].Incarnation,
					"action": "write", "paths": []string{"src/x"}, "call": fmt.Sprint(n)})
				start := time.Now()
				got, _ := gate(r.wt, r.storeDir, req)
				gates[i] = append(gates[i], time.Since(start))
				refusedReply(t, got)
				if n%2 == 0 {
					req, _ := json.Marshal(map[string]any{"schemaVersion": 1, "sessionID": "s", "job": fjob, "incarnation": jobs[i].Incarnation,
						"action": "write", "paths": []string{"src/x"}, "call": fmt.Sprint("p", n)})
					cmd := exec.Command(nitm, "factory", "gate", "--root", r.wt, "--state", r.storeDir)
					cmd.Stdin = bytes.NewReader(req)
					start := time.Now()
					out, _ := cmd.Output()
					processes[i] = append(processes[i], time.Since(start))
					if want, _ := json.Marshal(got); !bytes.Equal(bytes.TrimSpace(out), want) {
						t.Fatalf("%s, not %s", out, want)
					}
				}
				if n%4 != 0 {
					continue
				}
				s := r.store()
				j := jobs[i]
				start = time.Now()
				j, err := s.UpdateJob(j.ID, j.Revision, func(j *state.Job) error { j.Attributes = map[string]string{"n": fmt.Sprint(n)}; return nil })
				commits[i] = append(commits[i], time.Since(start))
				if err != nil {
					t.Fatal(err)
				}
				jobs[i] = j
			}
		}
		t.Logf("%d files\n gate   off %s\n gate   on  %s\n process off %s\n process on  %s\n commit off %s\n commit on  %s", files, spread(gates[0]), spread(gates[1]), spread(processes[0]), spread(processes[1]), spread(commits[0]), spread(commits[1]))
	}
}

// heavy fills in days of use, eight hours a day at one batch a minute with
// steps in each, and lets maintenance add up the past ones.
func (r *frig) heavy(col *state.Collection, incarnations []string, days, steps int) (size int64, took time.Duration) {
	r.t.Helper()
	now, n := time.Now().UTC(), 0
	models := []string{"anthropic/claude-opus-5-6", "anthropic/claude-sonnet-5-6", "openai/gpt-large"}
	for ago := days - 1; ago >= 0; ago-- {
		dir := filepath.Join(r.kept(), col.Folder, incarnations[ago*len(incarnations)/days])
		_ = os.MkdirAll(dir, 0o700)
		at := now.AddDate(0, 0, -ago)
		var list []logged
		for minute := range 480 {
			for range steps {
				n++
				list = append(list, logged{ID: digestID(fmt.Sprint("s", n)), At: at.Unix(), Metric: loggedStep, Key: models[n%len(models)],
					Tokens: &[4]int64{int64(n % 9000), int64(n % 4000), int64(n % 180000), int64(n % 7000)}, Cost: float64(n%997) / 10000, Context: 1 + n%2})
			}
			// To save time here, a past day's are in one file from the start.
			if ago < 2 || minute == 479 {
				data, _ := json.Marshal(list)
				write(r.t, filepath.Join(dir, at.Format("2006-01-02")+".batch."+digestID(fmt.Sprint(n))), contract.Digest(data)+"\n"+string(data))
				list = nil
			}
		}
		for i := range 20 {
			write(r.t, filepath.Join(dir, at.Format("2006-01-02")+".other."+digestID(fmt.Sprint(ago, i))), "")
		}
		if ago%30 == 0 {
			start := time.Now()
			if err := col.Maintain(context.Background(), time.Second, at, thingOf); err != nil {
				r.t.Fatal(err)
			}
			took = max(took, time.Since(start))
		}
	}
	for _, p := range r.data("*/*") {
		if info, err := os.Stat(p); err == nil {
			size += info.Size()
		}
	}
	return size, took
}

// Measures reports for a heavy user, with nothing in memory if
// NITM_SPEED_EVICT names a program that sees to it.
func TestAnalyticsYearSpeed(t *testing.T) {
	if os.Getenv("NITM_SPEED") == "" {
		t.Skip("set NITM_SPEED=1 to measure")
	}
	r := newFactory(t).counting()
	r.create("spec")
	s := r.store()
	first, incarnations := r.job(), []string{}
	const jobs, revisions = 50, 40
	for n := range jobs {
		j, err := s.CreateJob(state.Job{ID: fmt.Sprintf("%03d-x", n+2), State: "spec", Route: first.Route, Factory: first.Factory})
		if err != nil {
			t.Fatal(err)
		}
		incarnations = append(incarnations, j.Incarnation)
		for k := range revisions - 1 {
			if j, err = s.UpdateJob(j.ID, j.Revision, func(j *state.Job) error { j.State = []string{"spec", "plan", "build", "review"}[k%4]; return nil }); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, days := range []int{0, 365, 730} { // a year is shown beside the one before
		if err := errors.Join(s.EraseAnalytics(), s.SetAnalytics(true)); err != nil {
			t.Fatal(err)
		}
		size, took := r.heavy(collecting(s), incarnations, days, 6)
		out := fmt.Sprintf("%d days, %d files, %.0f MB, %d revisions; a month added up in at most %v", days, len(r.data("*/*")), float64(size)/1e6, jobs*revisions, took)
		for _, span := range []string{"week", "year"} {
			var took []time.Duration
			for range 7 {
				if evict := os.Getenv("NITM_SPEED_EVICT"); evict != "" {
					_ = exec.Command(evict, r.storeDir).Run()
				}
				start := time.Now()
				got, err := ReadAnalytics(context.Background(), r.main, r.storeDir, span, "latest")
				took = append(took, time.Since(start))
				if err != nil || slices.Contains(got.Warnings, "partial") {
					t.Fatal(err, got.Warnings)
				}
			}
			out += "\n " + span + " " + spread(took)
		}
		t.Log(out)
	}
}
