package factoryui

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

const planBody = `{"action":"prune","all":false,"abandoned":true}`

var runBody = `{"action":"prune","all":true,"abandoned":false,"digest":"sha256:` + strings.Repeat("a", 64) + `"}`

func TestCleanupRefusals(t *testing.T) {
	for _, launcher := range []bool{false, true} {
		r := newRig(t, launcher)
		before := r.snapshot()
		for target, body := range map[string]string{"/api/cleanup/preview": planBody, "/api/cleanup": runBody} {
			bad := []string{"", "[]", "{}", body + "{}", strings.Replace(body, `"action":"prune",`, "", 1),
				strings.Replace(body, "prune", "merge", 1), strings.Replace(body, `"all":`, `"All":`, 1),
				strings.Replace(body, "{", `{"x":1,`, 1), strings.Replace(body, "{", `{"action":"prune",`, 1),
				strings.Replace(body, "false", "0", 1), strings.Replace(body, "false", "null", 1),
				strings.Replace(body, "sha256:a", "sha256:z", 1)}
			if target == "/api/cleanup" {
				bad = append(bad, planBody)
			} else {
				bad = append(bad, runBody)
			}
			for _, b := range bad {
				if b != body {
					r.want(r.do("POST", target, b, nil), 400, "invalid_request")
				}
			}
			r.want(r.do("POST", target, body+strings.Repeat(" ", 256), nil), 413, "too_large")
			r.want(r.do("POST", target, body, func(q *http.Request) { q.Header.Set("Content-Type", "text/plain") }), 415, "media_type")
			r.want(r.do("POST", target, body, func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")
			r.want(r.do("POST", target, body, func(q *http.Request) { q.Header.Set("Origin", "http://evil.example") }), 403, "forbidden")
			r.want(r.do("POST", target, body, func(q *http.Request) { q.Host = "evil.example" }), 403, "forbidden")
			if !launcher {
				r.want(r.do("POST", target, body, func(q *http.Request) { q.Header.Del("Origin") }), 403, "forbidden")
			}
			r.want(r.do("GET", target, "", nil), 405, "method")
		}
		r.unchanged(before)
	}
}

// abandon closes a job the way an agent does.
func (r *rig) abandon(id, incarnation string) {
	r.t.Helper()
	revision := r.transition(map[string]any{"op": "resume", "job": id}).Job.Revision
	r.transition(map[string]any{"op": "update", "job": id, "incarnation": incarnation,
		"expectedRevision": revision, "set": map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"}})
}

func (r *rig) preview(action string, all bool) (plan engine.CleanupPlan, ids []string) {
	r.t.Helper()
	res := r.do("POST", "/api/cleanup/preview", encode(engine.CleanupOptions{Action: action, All: all, Abandoned: action == "prune"}), nil)
	r.want(res, 200, "")
	if err := json.Unmarshal(res.body, &plan); err != nil || strings.Contains(string(res.body), r.base) {
		r.t.Fatalf("%v %s", err, res.body)
	}
	for _, j := range plan.Jobs {
		ids = append(ids, j.ID)
	}
	slices.Sort(ids)
	return plan, ids
}

func (r *rig) confirm(plan engine.CleanupPlan) response {
	r.t.Helper()
	return r.do("POST", "/api/cleanup", encode(map[string]any{"action": plan.Action, "all": plan.All,
		"abandoned": plan.Abandoned, "digest": plan.Digest}), nil)
}

func (r *rig) done(plan engine.CleanupPlan, want []string) {
	r.t.Helper()
	res := r.confirm(plan)
	r.want(res, 200, "")
	var out engine.CleanupResult
	err := json.Unmarshal(res.body, &out)
	slices.Sort(out.Done)
	if err != nil || !slices.Equal(out.Done, want) || len(out.Failed) != 0 || strings.Contains(string(res.body), r.base) {
		r.t.Fatalf("%v %s", err, res.body)
	}
}

func (r *rig) folders(place string) (ids []string) {
	entries, _ := os.ReadDir(filepath.Join(r.main, "factory", place))
	for _, e := range entries {
		ids = append(ids, e.Name())
	}
	return ids
}

func TestCleanupActsOnExactlyTheListedJobs(t *testing.T) {
	r := newRig(t, false) // 001-demo stays open
	two, three, four := r.create("002-two"), r.create("003-three"), r.create("004-four")
	r.abandon("002-two", two)
	r.abandon("003-three", three)
	before := r.snapshot()
	if _, ids := r.preview("archive", false); len(ids) != 0 {
		t.Fatal("listed a job closed today", ids)
	}
	stale, ids := r.preview("archive", true)
	if !slices.Equal(ids, []string{"002-two", "003-three"}) {
		t.Fatal(ids)
	}
	r.preview("prune", true)
	r.unchanged(before)

	r.abandon("004-four", four)
	before = r.snapshot()
	r.want(r.confirm(stale), 409, "changed")
	// On Windows the first confirm leaves an empty serialization lock.
	if runtime.GOOS == "windows" {
		config, _ := os.UserConfigDir()
		paths, err := filepath.Glob(filepath.Join(config, "nitm", "factory", "*", "cleanup.lock"))
		if err != nil || len(paths) != 1 {
			t.Fatalf("cleanup lock: %v %v", paths, err)
		}
		p := paths[0]
		if info, err := os.Lstat(p); err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
			t.Fatalf("cleanup lock was not an empty file: %v %v", info, err)
		}
		before[p] = r.snapshot()[p]
	}
	r.unchanged(before)

	plan, ids := r.preview("archive", true)
	want := []string{"002-two", "003-three", "004-four"}
	if !slices.Equal(ids, want) {
		t.Fatal(ids)
	}
	r.done(plan, want)
	if !slices.Equal(r.folders("archive"), want) || !slices.Equal(r.folders("jobs"), []string{testJob}) {
		t.Fatal(r.folders("archive"), r.folders("jobs"))
	}
	r.want(r.confirm(plan), 409, "changed") // never twice

	// One more closed job, not archived, is deleted along with the archived ones.
	five := r.create("005-five")
	r.abandon("005-five", five)
	want = append(want, "005-five")
	before = r.snapshot()
	plan, ids = r.preview("prune", true)
	if !slices.Equal(ids, want) {
		t.Fatal(ids)
	}
	r.unchanged(before)
	r.done(plan, want)
	if len(r.folders("archive")) != 0 || !slices.Equal(r.folders("jobs"), []string{testJob}) {
		t.Fatal(r.folders("archive"), r.folders("jobs"))
	}
	for _, id := range want {
		r.want(r.do("GET", "/api/jobs/"+id, "", nil), 404, "not_found")
	}
	if _, ids := r.preview("prune", true); len(ids) != 0 || r.job().Incarnation != r.incarnation || len(r.job().Pending) != 1 {
		t.Fatal("records left, or the open job changed", ids)
	}
}

func TestProcessStartDoesNotWaitForArchive(t *testing.T) {
	root, _ := prefsGit(t)
	old := autoArchive
	cancelled := make(chan struct{})
	autoArchive = func(ctx context.Context, _, _ string) {
		<-ctx.Done() // stuck until the process stops it
		close(cancelled)
	}
	defer func() { autoArchive = old }()
	p := procStart(t, root, true, procOpen)
	procLine(t, p.lines)
	started := time.Now()
	p.in.Close()
	if err := p.stopped(t); err != nil || time.Since(started) > 2*time.Second {
		t.Fatal(err, time.Since(started))
	}
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("not cancelled")
	}
}
