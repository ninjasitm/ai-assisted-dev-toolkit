package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const fjob = "001-demo"

// frig is a real repository with one linked worktree and a private store.
type frig struct {
	t                  *testing.T
	main, wt, storeDir string
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
		"-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// gitFails runs a git command that is meant to stop, such as a conflict.
func gitFails(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid"}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	if out, err := cmd.CombinedOutput(); err == nil {
		t.Fatalf("git %v succeeded: %s", args, out)
	}
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func newFactory(t *testing.T) *frig {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	r := &frig{t: t, main: filepath.Join(base, "repo"), wt: filepath.Join(base, "wt"),
		storeDir: filepath.Join(base, "state")}
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v1\n")
	write(t, filepath.Join(r.main, "docs/f/prd.md"), "prd\n")
	write(t, filepath.Join(r.main, "docs/f/qa.md"), "QA: PASS\n")
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan v1\n")
	git(t, r.main, "init", "-q", "-b", "main")
	git(t, r.main, "add", ".")
	git(t, r.main, "commit", "-qm", "init")
	git(t, r.main, "worktree", "add", "-q", "-b", "factory/"+fjob, r.wt)
	// A real project commits its settings; here they change under the tests.
	write(t, filepath.Join(r.main, ".git/info/exclude"), "factory/README.md\n")
	return r
}

func (r *frig) as(root string, req map[string]any) (factoryResult, contract.ExitCode) {
	r.t.Helper()
	req["schemaVersion"] = 1
	if _, ok := req["job"]; !ok {
		req["job"] = fjob
	}
	data, err := json.Marshal(req)
	if err != nil {
		r.t.Fatal(err)
	}
	out, code, err := factoryTransition(r.t.Context(), root, r.storeDir, data, chatSource)
	if err != nil {
		r.t.Fatal(err)
	}
	return out.(factoryResult), code
}

func (r *frig) run(req map[string]any) factoryResult {
	r.t.Helper()
	out, code := r.as(r.main, req)
	if code != contract.ExitOK {
		r.t.Fatalf("%v: exit %d %+v", req["op"], code, out)
	}
	return out
}

func (r *frig) refused(req map[string]any, code string) {
	r.t.Helper()
	out, exit := r.as(r.main, req)
	if exit == contract.ExitOK || out.Code != code {
		r.t.Fatalf("want %s, got exit %d %+v", code, exit, out)
	}
}

func (r *frig) job() state.Job {
	r.t.Helper()
	s, err := state.Open(r.storeDir, state.Options{})
	if err != nil {
		r.t.Fatal(err)
	}
	j, err := s.GetJob(fjob)
	if err != nil {
		r.t.Fatal(err)
	}
	return j
}

func (r *frig) mirrorPath() string { return filepath.Join(r.main, "factory/jobs", fjob, "job.json") }

func (r *frig) mirror() map[string]any {
	r.t.Helper()
	data, err := os.ReadFile(r.mirrorPath())
	if err != nil {
		r.t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		r.t.Fatal(err)
	}
	return doc
}

func record(stage string) map[string]any {
	return map[string]any{"feature": "Demo", "feature_dir": "docs/f", "route": "full_feature", "spec_route": "spec",
		"outcome": map[string]any{"prd": "docs/f/prd.md"},
		"stage":   stage, "dueDate": "2027-02-01", "type": "feature", "priority": "normal", "estimateMinutes": 120, "worktree": true, "worktree_path": nil}
}

func (r *frig) create(stage string) factoryResult {
	r.t.Helper()
	if stageRank[stage] == 0 {
		return r.run(map[string]any{"op": "create", "record": record(stage)})
	}
	out := r.run(map[string]any{"op": "create", "record": record("spec")})
	r.gates(stage)
	out.Stage = stage
	j := r.job()
	out.Job, out.NextAction = &factoryRef{j.ID, j.Incarnation, j.Revision}, j.NextAction
	return out
}

// cas builds a request that carries the current incarnation and revision.
func (r *frig) cas(op string, extra map[string]any) map[string]any {
	j := r.job()
	req := map[string]any{"op": op, "incarnation": j.Incarnation, "expectedRevision": j.Revision}
	for k, v := range extra {
		req[k] = v
	}
	return req
}

func (r *frig) set(fields map[string]any) factoryResult {
	r.t.Helper()
	return r.run(r.cas("update", map[string]any{"set": fields}))
}

// built records a worktree build at its HEAD with one passing test report.
func (r *frig) built() (string, contract.EvidenceRef) {
	r.t.Helper()
	r.create("build")
	r.set(map[string]any{"worktree_path": r.wt, "branch": "factory/" + fjob})
	head := git(r.t, r.wt, "rev-parse", "HEAD")
	write(r.t, filepath.Join(r.wt, "report.txt"), "ok\n")
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), head)
	r.reviewFiles("code", "security")
	r.set(map[string]any{"stage": "awaiting-human", "reviewedSha": head, "round": 1,
		"lenses": []string{"code", "security"}, "reviews": map[string]any{"code": "PASS", "security": "PASS"}})
	return head, ev
}

func documented() map[string]any { return map[string]any{"status": "updated"} }

func TestFactoryDueDate(t *testing.T) {
	for _, value := range []any{nil, "2026-02-30", "02/28/2026", 123} {
		t.Run(fmt.Sprint(value), func(t *testing.T) {
			r := newFactory(t)
			doc := record("spec")
			delete(doc, "dueDate")
			if value != nil {
				doc["dueDate"] = value
			}
			r.refused(map[string]any{"op": "create", "record": doc}, "invalid_due_date")
		})
	}
	r := newFactory(t)
	doc := record("spec")
	doc["dueDate"] = "2026-02-28"
	r.run(map[string]any{"op": "create", "record": doc})
	if text(r.job().Factory, "dueDate") != "2026-02-28" || r.mirror()["dueDate"] != "2026-02-28" || r.jobView()["dueDate"] != "2026-02-28" {
		t.Fatal("due date not present in record, mirror, and view")
	}
	r.refused(r.cas("update", map[string]any{"unset": []string{"dueDate"}}), "invalid_due_date")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"dueDate": "2026-02-30"}}), "invalid_due_date")
	r.set(map[string]any{"dueDate": "2028-02-29"})
	if r.mirror()["dueDate"] != "2028-02-29" || r.jobView()["dueDate"] != "2028-02-29" {
		t.Fatal("changed date missing from mirror or view")
	}
}

func TestFactoryDueDateDoesNotInvalidateGates(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("approval")
	before := r.job()
	decisions := readDecisions(before)
	r.set(map[string]any{"dueDate": "2027-03-01"})
	after := r.job()
	if after.State != before.State || !reflect.DeepEqual(readDecisions(after), decisions) {
		t.Fatal("date change altered stage or previous confirmations and reviews")
	}
	expect(t, r.reply("due-approval", d, "approve", ""), "recorded", "")
	before = r.job()
	decisions = readDecisions(before)
	r.set(map[string]any{"dueDate": "2027-03-02"})
	after = r.job()
	if after.State != before.State || !reflect.DeepEqual(readDecisions(after), decisions) {
		t.Fatal("date change altered stage, confirmations, reviews or approval")
	}
}

func TestFactoryTypeAndPriority(t *testing.T) {
	for _, field := range []string{"type", "priority"} {
		for _, value := range []any{nil, "invalid", 123} {
			t.Run(fmt.Sprint(field, value), func(t *testing.T) {
				r := newFactory(t)
				doc := record("spec")
				doc["type"], doc["priority"] = "feature", "normal"
				delete(doc, field)
				if value != nil {
					doc[field] = value
				}
				r.refused(map[string]any{"op": "create", "record": doc}, "invalid_"+field)
			})
		}
	}
	r := newFactory(t)
	doc := record("spec")
	doc["type"], doc["priority"] = "feature", "high"
	r.run(map[string]any{"op": "create", "record": doc})
	for field, values := range map[string][]string{"type": {"feature", "fix", "improvement", "upkeep"}, "priority": {"high", "normal", "low"}} {
		for _, value := range values {
			r.set(map[string]any{field: value})
			if text(r.job().Factory, field) != value || r.mirror()[field] != value || r.jobView()[field] != value {
				t.Fatalf("%s not saved and displayed", field)
			}
		}
		r.refused(r.cas("update", map[string]any{"set": map[string]any{field: "invalid"}}), "invalid_"+field)
		r.refused(r.cas("update", map[string]any{"unset": []string{field}}), "invalid_"+field)
	}
}

func TestFactoryTypeAndPriorityDoNotInvalidateGates(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("approval")
	before := r.job()
	decisions := readDecisions(before)
	r.set(map[string]any{"type": "fix", "priority": "low"})
	after := r.job()
	if after.State != before.State || !reflect.DeepEqual(readDecisions(after), decisions) {
		t.Fatal("metadata change altered stage or previous decisions")
	}
	expect(t, r.reply("metadata-approval", d, "approve", ""), "recorded", "")
	before = r.job()
	decisions = readDecisions(before)
	r.set(map[string]any{"type": "upkeep", "priority": "high"})
	after = r.job()
	if after.State != before.State || !reflect.DeepEqual(readDecisions(after), decisions) {
		t.Fatal("metadata change altered stage or approval")
	}
}

func TestFactoryParentAndFollowsUp(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	parent := map[string]any{"kind": "epic", "ref": "I-1", "title": "Orders", "url": "https://tracker.example/1"}
	r.set(map[string]any{"parent": parent, "followsUp": "002-earlier"})
	for _, field := range []string{"parent", "followsUp"} {
		if !reflect.DeepEqual(r.mirror()[field], r.jobView()[field]) {
			t.Fatalf("%s differs between mirror and view", field)
		}
	}
	for _, bad := range []any{
		map[string]any{"kind": "other", "ref": "I-1", "title": "Orders"},
		map[string]any{"kind": "epic", "ref": "I-1", "title": "two\nlines"},
		map[string]any{"kind": "epic", "ref": "", "title": "Orders"},
		map[string]any{"kind": "epic", "ref": "I-1", "title": strings.Repeat("x", 501)},
		map[string]any{"kind": "epic", "ref": "I-1", "title": "Orders", "url": "http://example.com"},
	} {
		r.refused(r.cas("update", map[string]any{"set": map[string]any{"parent": bad}}), "invalid_parent")
	}
	for _, bad := range []any{fjob, "../bad", "", 1} {
		r.refused(r.cas("update", map[string]any{"set": map[string]any{"followsUp": bad}}), "invalid_follows_up")
	}
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"parent": map[string]any{
		"kind": "epic", "ref": "I-1", "title": "ghp_FAKEMARKERabcdefghijklmnopqrstuv",
	}}}), "secret_text")
	r.run(r.cas("update", map[string]any{"unset": []string{"parent", "followsUp"}}))
	if r.jobView()["parent"] != nil || r.jobView()["followsUp"] != nil {
		t.Fatal("removed fields still in view")
	}
}

func TestFactoryParentAndFollowsUpDoNotInvalidateGates(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("approval")
	before := r.job()
	decisions := readDecisions(before)
	r.set(map[string]any{"parent": map[string]any{"kind": "story", "ref": "S-1", "title": "Story"}, "followsUp": "002-earlier"})
	after := r.job()
	if after.State != before.State || !reflect.DeepEqual(readDecisions(after), decisions) {
		t.Fatal("metadata changed stage or decisions")
	}
	expect(t, r.reply("parent-approval", d, "approve", ""), "recorded", "")
	before = r.job()
	decisions = readDecisions(before)
	r.run(r.cas("update", map[string]any{"unset": []string{"parent", "followsUp"}}))
	after = r.job()
	if after.State != before.State || !reflect.DeepEqual(readDecisions(after), decisions) {
		t.Fatal("removal changed stage or approval")
	}
}

func TestFactoryAbandonReason(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	for _, reason := range []any{nil, "", "two\nlines", strings.Repeat("a", 501)} {
		set := map[string]any{"stage": "abandoned"}
		if reason != nil {
			set["abandonReason"] = reason
		}
		r.refused(r.cas("update", map[string]any{"set": set}), "invalid_abandon_reason")
	}
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
	if r.mirror()["abandonReason"] != "No longer needed" || r.jobView()["abandonReason"] != "No longer needed" || r.job().State != "abandoned" {
		t.Fatal("abandonment reason missing")
	}
	r.refused(r.cas("update", map[string]any{"unset": []string{"abandonReason"}}), "invalid_abandon_reason")
}

func TestFactoryEstimateRequiredForPlanApproval(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-plan")
	r.run(r.cas("update", map[string]any{"unset": []string{"estimateMinutes"}}))
	r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "plan_confirmation"}}, "estimate_required")
	r.set(map[string]any{"estimateMinutes": 120})
	d := r.publish("plan_confirmation")
	req := map[string]any{"op": "answer", "incarnation": r.job().Incarnation, "replyID": "estimate-plan",
		"decisionID": d.DecisionID, "answer": map[string]any{"selected": []string{"approve"}}, "viewedDigest": d.ContentDigest}
	r.run(r.cas("update", map[string]any{"unset": []string{"estimateMinutes"}}))
	before := r.job()
	r.refused(req, "estimate_required")
	after := r.job()
	if after.State != "awaiting-plan" || after.Revision != before.Revision || !reflect.DeepEqual(readDecisions(after), readDecisions(before)) {
		t.Fatal("plan answer changed state or was consumed without an estimate")
	}
	for _, bad := range []any{-1, 0, 1.5, 10000001, "10"} {
		r.refused(r.cas("update", map[string]any{"set": map[string]any{"estimateMinutes": bad}}), "invalid_estimate")
	}
	r.set(map[string]any{"estimateMinutes": 120})
	r.run(req)
	if r.job().State != "build" || r.mirror()["originalEstimateMinutes"] != float64(120) || r.jobView()["estimateMinutes"] != float64(120) {
		t.Fatal("build did not capture estimate")
	}
	r.set(map[string]any{"estimateMinutes": 180})
	if r.mirror()["originalEstimateMinutes"] != float64(120) || r.jobView()["estimateMinutes"] != float64(180) {
		t.Fatal("original estimate changed")
	}
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"originalEstimateMinutes": 1}}), "field_not_settable")
	r.refused(r.cas("update", map[string]any{"unset": []string{"originalEstimateMinutes"}}), "field_not_settable")
}

func TestFactoryAdoptRejectsInvalidMetadata(t *testing.T) {
	for _, tc := range []struct {
		field string
		value any
		code  string
	}{
		{"dueDate", "2026-02-30", "invalid_due_date"},
		{"type", "unknown", "invalid_type"},
		{"priority", nil, "invalid_priority"},
		{"parent", map[string]any{"kind": "epic", "ref": "I-1", "title": strings.Repeat("x", 201)}, "invalid_parent"},
		{"followsUp", "../bad", "invalid_follows_up"},
		{"abandonReason", nil, "invalid_abandon_reason"},
		{"estimateMinutes", nil, "invalid_estimate"},
	} {
		t.Run(tc.field, func(t *testing.T) {
			r := newFactory(t)
			var doc map[string]any
			if err := json.Unmarshal([]byte(populated), &doc); err != nil {
				t.Fatal(err)
			}
			doc[tc.field] = tc.value
			raw, _ := json.Marshal(doc)
			write(t, r.mirrorPath(), string(raw))
			r.refused(map[string]any{"op": "adopt"}, tc.code)
		})
	}
}

func TestFactoryAdoptRejectsMetadataCredentials(t *testing.T) {
	const secret = "ghp_FAKEMARKERabcdefghijklmnopqrstuv"
	for _, tc := range []struct {
		field string
		value any
	}{
		{"parent", map[string]any{"kind": "epic", "ref": "I-1", "title": secret}},
		{"parent", map[string]any{"kind": "story", "ref": secret, "title": "Story"}},
		{"parent", map[string]any{"kind": "feature", "ref": "I-1", "title": "Feature", "url": "https://example.com/" + secret}},
		{"abandonReason", secret},
	} {
		t.Run(fmt.Sprint(tc.value), func(t *testing.T) {
			r := newFactory(t)
			var doc map[string]any
			_ = json.Unmarshal([]byte(populated), &doc)
			doc[tc.field] = tc.value
			raw, _ := json.Marshal(doc)
			write(t, r.mirrorPath(), string(raw))
			out, code := r.as(r.main, map[string]any{"op": "adopt"})
			if code == contract.ExitOK || out.Code != "secret_text" || !strings.Contains(out.Error, tc.field) || strings.Contains(out.Error, secret) {
				t.Fatalf("unsafe adoption refusal: %+v", out)
			}
		})
	}
}

func TestFactoryEstimateChangePreservesApproval(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("approval")
	before := r.job()
	decisions := readDecisions(before)
	r.set(map[string]any{"estimateMinutes": 180, "abandonReason": "No longer needed"})
	if after := r.job(); after.State != before.State || !reflect.DeepEqual(readDecisions(after), decisions) {
		t.Fatal("metadata changed stage or previous decisions")
	}
	expect(t, r.reply("estimate-approval", d, "approve", ""), "recorded", "")
	before = r.job()
	decisions = readDecisions(before)
	r.set(map[string]any{"estimateMinutes": 240, "abandonReason": "Changed reason"})
	if after := r.job(); after.State != before.State || !reflect.DeepEqual(readDecisions(after), decisions) {
		t.Fatal("metadata changed stage or approval")
	}
}

func TestFactoryEstimateOnlyPlanChange(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-plan")
	first := r.publish("plan_confirmation")
	expect(t, r.reply("estimate-change", first, "changes", "Make the estimate 90 minutes"), "recorded", "")
	r.set(map[string]any{"estimateMinutes": 90, "stage": "awaiting-plan"})
	r.run(map[string]any{"op": "respond", "incarnation": r.job().Incarnation, "decisionID": first.DecisionID, "response": "Changed the estimate to 90 minutes."})
	second := r.publish("plan_confirmation")
	if second.DecisionID == first.DecisionID {
		t.Fatal("the requested change was not asked again")
	}
	expect(t, r.reply("estimate-approve", second, "approve", ""), "recorded", "")
	if r.job().State != "build" || r.mirror()["originalEstimateMinutes"] != float64(90) {
		t.Fatal("changed estimate did not reach the build")
	}
}

func TestFactoryChangedPlanStillNeedsConfirmation(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-plan")
	first := r.publish("plan_confirmation")
	expect(t, r.reply("change-estimate", first, "changes", "Change the estimate"), "recorded", "")
	r.set(map[string]any{"estimateMinutes": 90, "stage": "awaiting-plan"})
	r.run(map[string]any{"op": "respond", "incarnation": r.job().Incarnation, "decisionID": first.DecisionID, "response": "Estimate changed."})
	second := r.publish("plan_confirmation")
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan changed beyond estimate\n")
	expect(t, r.reply("approve-old-plan", second, "approve", ""), "superseded", "changed_subject")
	if r.job().State == "build" {
		t.Fatal("changed plan passed with old confirmation")
	}
}

func TestFactoryAbandonReasonByteLimit(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"abandonReason": strings.Repeat("é", 101)}}), "invalid_abandon_reason")
	r.set(map[string]any{"stage": "abandoned", "abandonReason": strings.Repeat("é", 100)})
}

func TestFactoryAdoptBuildingWithoutEstimate(t *testing.T) {
	r := newFactory(t)
	var doc map[string]any
	if err := json.Unmarshal([]byte(populated), &doc); err != nil {
		t.Fatal(err)
	}
	doc["stage"] = "build"
	delete(doc, "estimateMinutes")
	data, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	write(t, r.mirrorPath(), string(data))
	r.run(map[string]any{"op": "adopt"})
	r.set(map[string]any{"feature": "Renamed"})
	if r.job().State != "build" || r.jobView()["estimateMinutes"] != nil {
		t.Fatal("adopted build did not continue")
	}
}

func TestFactoryLifecycleTimes(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	if r.mirror()["startedAt"] == nil || r.jobView()["startedAt"] != r.mirror()["startedAt"] {
		t.Fatal("missing start time")
	}
	for _, field := range []string{"startedAt", "buildStartedAt", "finishedAt", "howItRan"} {
		r.refused(r.cas("update", map[string]any{"set": map[string]any{field: "fake"}}), "field_not_settable")
		r.refused(r.cas("update", map[string]any{"unset": []string{field}}), "field_not_settable")
	}
	r.gates("build")
	started := r.mirror()["buildStartedAt"]
	if started == nil || r.jobView()["buildStartedAt"] != started {
		t.Fatal("missing build start time")
	}
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "Not needed"})
	if r.mirror()["finishedAt"] == nil || r.jobView()["finishedAt"] != r.mirror()["finishedAt"] {
		t.Fatal("missing finished time")
	}
}

func TestFactoryRunInfoFromSession(t *testing.T) {
	t.Setenv("OPENCODE_SESSION_ID", "ses_example")
	t.Setenv("CLAUDE_CODE_SESSION_ID", "")
	t.Setenv("CODEX_THREAD_ID", "")
	r := newFactory(t)
	r.create("spec")
	info, ok := r.jobView()["howItRan"].(map[string]any)
	if !ok || info["tool"] != "opencode" || info["mode"] != "with_user" || !reflect.DeepEqual(info, r.mirror()["howItRan"]) {
		t.Fatalf("run information: %#v", info)
	}
}

func TestFactoryCompletionIsNotFinished(t *testing.T) {
	r := newFactory(t)
	r.complete()
	if r.mirror()["finishedAt"] != nil || r.jobView()["finishedAt"] != nil {
		t.Fatal("completion before merge was treated as finished")
	}
}

func TestFactoryStageTiming(t *testing.T) {
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	j := state.Job{State: "spec", Factory: map[string]json.RawMessage{"stage": quoted("spec")}}
	trackStages(nil, &j, base)
	advance := func(stage string, seconds int, approach bool) {
		t.Helper()
		previous := j
		next := state.Job{State: stage, Factory: maps.Clone(j.Factory)}
		next.Factory["stage"] = quoted(stage)
		if approach {
			next.Factory[approachKey] = quoted("done")
		}
		trackStages(&previous, &next, base.Add(time.Duration(seconds)*time.Second))
		j = next
	}
	advance("awaiting-spec", 10, false)
	advance("plan", 20, false)
	advance("awaiting-plan", 30, false)
	advance("build", 40, false)
	advance("build", 45, true)
	advance("review", 65, true)
	advance("build", 75, true)
	advance("awaiting-human", 90, true)
	advance("abandoned", 110, true)
	advance("spec", 200, true)
	advance("review", 210, true)
	var got map[string]int64
	if err := json.Unmarshal(j.Factory["stageSeconds"], &got); err != nil {
		t.Fatal(err)
	}
	want := map[string]int64{"spec": 20, "awaiting-spec": 10, "plan": 10, "awaiting-plan": 10,
		"approach": 5, "build": 35, "review": 10, "awaiting-human": 20}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("stage totals: got %v, want %v", got, want)
	}
}

func TestFactoryStageTimingClockBackwards(t *testing.T) {
	base := time.Date(2026, 1, 1, 0, 0, 10, 0, time.UTC)
	j := state.Job{State: "spec", Factory: map[string]json.RawMessage{"stage": quoted("spec")}}
	trackStages(nil, &j, base)
	next := state.Job{State: "plan", Factory: maps.Clone(j.Factory)}
	next.Factory["stage"] = quoted("plan")
	trackStages(&j, &next, base.Add(-time.Second))
	var got map[string]int64
	_ = json.Unmarshal(next.Factory["stageSeconds"], &got)
	if got["spec"] < 0 {
		t.Fatalf("negative time: %v", got)
	}
}

func TestFactoryStageTimingThroughTransitions(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	since := r.mirror()["stageSince"]
	r.run(map[string]any{"op": "resume"})
	if r.mirror()["stageSince"] != since {
		t.Fatal("resume changed the stage clock")
	}
	for _, key := range []string{"stageSeconds", "stageSince"} {
		r.refused(r.cas("update", map[string]any{"set": map[string]any{key: "fake"}}), "field_not_settable")
		r.refused(r.cas("update", map[string]any{"unset": []string{key}}), "field_not_settable")
	}
	r.approve("stage-spec", "spec_confirmation")
	if r.job().State != "plan" {
		t.Fatal("spec answer did not move to plan")
	}
	mirror, view := r.mirror(), r.jobView()
	if mirror["stageSince"] == nil || mirror["stageSince"] != view["stageSince"] ||
		!reflect.DeepEqual(mirror["stageSeconds"], view["stageSeconds"]) {
		t.Fatalf("stage data missing from mirror or view: %v %v", mirror, view)
	}
}

func TestFactoryAdoptWithoutDueDate(t *testing.T) {
	r := newFactory(t)
	var doc map[string]any
	if err := json.Unmarshal([]byte(populated), &doc); err != nil {
		t.Fatal(err)
	}
	delete(doc, "dueDate")
	delete(doc, "type")
	delete(doc, "priority")
	data, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	write(t, r.mirrorPath(), string(data))
	r.run(map[string]any{"op": "adopt"})
	if _, ok := r.jobView()["dueDate"]; ok {
		t.Fatal("adopted job unexpectedly has a due date")
	}
	if r.jobView()["stageSince"] == nil || r.jobView()["stageSeconds"] == nil {
		t.Fatal("adopted job did not start stage tracking")
	}
}

func (r *frig) complete() string {
	r.t.Helper()
	head, ev := r.built()
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	return head
}

func TestFactoryToolkitVersionAtCreation(t *testing.T) {
	for _, tt := range []struct{ name, stamp, want string }{
		{"release", "7.0.0-rc.1+tested", "7.0.0-rc.1+tested"},
		{"unknown", "", ""},
		{"malformed", "7.0.0-rc..1", ""},
		{"leading zero", "7.0.0-rc.01", ""},
		{"too long", "7.0.0-" + strings.Repeat("a", 100), ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			before := toolkitVersion
			t.Cleanup(func() { toolkitVersion = before })
			toolkitVersion = tt.stamp
			r := newFactory(t)
			write(t, filepath.Join(r.main, ".toolkit-version"), "7.9.9\n")
			r.create("spec")
			check := func() {
				t.Helper()
				j, doc := r.job(), r.mirror()
				if string(j.Factory["toolkit"]) != "7" || doc["toolkit"] != float64(7) {
					t.Fatal("changed toolkit schema")
				}
				raw, inRecord := j.Factory["toolkitVersion"]
				mirror, inMirror := doc["toolkitVersion"]
				if tt.want == "" {
					if inRecord || inMirror {
						t.Fatalf("unknown version saved: %s, %v", raw, mirror)
					}
				} else if text(j.Factory, "toolkitVersion") != tt.want || mirror != tt.want {
					t.Fatalf("want %s; record %s, mirror %v", tt.want, raw, mirror)
				}
			}
			check()
			rev := r.job().Revision
			toolkitVersion = "7.0.1"
			write(t, filepath.Join(r.main, ".toolkit-version"), "7.0.1\n")
			r.run(map[string]any{"op": "resume"})
			check()
			if r.job().Revision != rev {
				t.Fatal("version change rewrote the private record")
			}
			r.refused(r.cas("update", map[string]any{"set": map[string]any{"toolkitVersion": "7.9.9"}}), "field_not_settable")
			r.refused(r.cas("update", map[string]any{"unset": []string{"toolkitVersion"}}), "field_not_settable")
			r.set(map[string]any{"feature": "Renamed"})
			check()
		})
	}
}

func TestFactoryToolkitVersionCannotBeSupplied(t *testing.T) {
	r := newFactory(t)
	doc := record("spec")
	doc["toolkitVersion"] = "7.9.9"
	r.refused(map[string]any{"op": "create", "record": doc}, "field_not_settable")
	doc["toolkit"], doc["id"] = 7, fjob
	write(t, r.mirrorPath(), request(doc))
	r.run(map[string]any{"op": "adopt"})
	if _, ok := r.mirror()["toolkitVersion"]; ok {
		t.Fatal("adopt trusted a caller-supplied start version")
	}
}

func TestFactoryWorktreesShareOneRecord(t *testing.T) {
	r := newFactory(t)
	created := r.create("spec")
	// Resume from the linked worktree sees the same record; its mirror stays
	// in the main checkout.
	out, code := r.as(r.wt, map[string]any{"op": "resume"})
	if code != contract.ExitOK || out.Job.Incarnation != created.Job.Incarnation || out.Job.Revision != created.Job.Revision {
		t.Fatalf("%d %+v", code, out)
	}
	if _, err := os.Stat(filepath.Join(r.wt, "factory")); !os.IsNotExist(err) {
		t.Fatal("mirror written in the worktree")
	}
	// The default store is keyed by the common directory, not the checkout.
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	req := []byte(`{"schemaVersion":1,"op":"create","job":"002-x","record":{"feature_dir":"docs/f","route":"plan_only","stage":"plan","dueDate":"2027-02-01","type":"feature","priority":"normal"}}`)
	var stdout bytes.Buffer
	if code := Run(context.Background(), []string{"factory", "transition", "--root", r.wt}, bytes.NewReader(req), &stdout); code != contract.ExitOK {
		t.Fatalf("%d %s", code, stdout.String())
	}
	stdout.Reset()
	req = []byte(`{"schemaVersion":1,"op":"resume","job":"002-x"}`)
	if code := Run(context.Background(), []string{"factory", "transition", "--root", r.main}, bytes.NewReader(req), &stdout); code != contract.ExitOK {
		t.Fatalf("%d %s", code, stdout.String())
	}
}

func TestFactoryConcurrentWriters(t *testing.T) {
	r := newFactory(t)
	r.create("build")
	req := r.cas("update", map[string]any{"set": map[string]any{"round": 2}})
	var mu sync.Mutex
	codes := map[contract.ExitCode]int{}
	var wg sync.WaitGroup
	for n := 0; n < 8; n++ {
		data := map[string]any{}
		for k, v := range req {
			data[k] = v
		}
		data["set"] = map[string]any{"round": 2 + n}
		wg.Add(1)
		go func(root string) {
			defer wg.Done()
			_, code := r.as(root, data)
			mu.Lock()
			codes[code]++
			mu.Unlock()
		}([]string{r.main, r.wt}[n%2])
	}
	wg.Wait()
	if codes[contract.ExitOK] != 1 || codes[contract.ExitWaiting] != 7 {
		t.Fatalf("want one winner: %v", codes)
	}
	if r.mirror()["revision"] != r.job().Revision {
		t.Fatal("mirror does not show the last commit")
	}
}

func TestFactoryRefusesNewCredentialsButKeepsLegacyRecords(t *testing.T) {
	const marker = "ghp_FAKEMARKERabcdefghijklmnopqrstuv"
	r := newFactory(t)
	refuse := func(req map[string]any, field string) {
		t.Helper()
		out, code := r.as(r.main, req)
		got, _ := json.Marshal(out)
		if code != contract.ExitRefused || out.Code != "secret_text" || !strings.Contains(out.Error, field) || bytes.Contains(got, []byte(marker)) {
			t.Fatalf("wanted a safe refusal for %s; code=%d response=%s", field, code, got)
		}
	}
	refuse(map[string]any{"op": "create", "record": map[string]any{"feature": marker, "stage": "spec", "route": "full_feature", "feature_dir": "docs/f"}}, "record")
	mirror := filepath.Join(r.main, "factory", "jobs", fjob, "job.json")
	if _, err := os.Stat(mirror); !os.IsNotExist(err) {
		t.Fatalf("refused job wrote a mirror: %v", err)
	}
	r.create("spec")
	refuse(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "oracle", "prompt": marker}}, "decision.prompt")
	refuse(r.cas("update", map[string]any{"set": map[string]any{"feature": json.RawMessage(`"ghp\u005fFAKEMARKERabcdefghijklmnopqrstuv"`)}}), "set")
	r.run(r.cas("update", map[string]any{"set": map[string]any{"feature": "Explain token: authentication without storing the SHA " + strings.Repeat("a", 40)}}))
	s, err := state.Open(r.storeDir, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.UpdateJob(fjob, r.job().Revision, func(j *state.Job) error {
		j.Factory["feature"] = quoted(marker)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	r.run(map[string]any{"op": "resume"})
	r.run(r.cas("update", map[string]any{"set": map[string]any{"round": 1}}))
	if got := text(r.job().Factory, "feature"); got != marker {
		t.Fatal("legacy text did not survive resume and update")
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(mirror); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("mirror should be owner-only: %v %v", info, err)
		}
	}
}

func TestIssueURLDoesNotShowCredentialParameters(t *testing.T) {
	base := "https://tracker.example.test/issues/1"
	for _, suffix := range []string{"?private_token=fake-marker", "?%61ccess_token=fake-marker", "?accessToken=fake-marker", "?refreshToken=fake-marker", "?clientSecret=fake-marker", "?idToken=fake-marker", "?key=fake-marker", "?X-Amz-Signature=fake-marker", "#api_key=fake-marker", "?other=ghp_FAKEMARKERabcdefghijklmnopqrstuv"} {
		if webURL(base+suffix) != "" {
			t.Errorf("unsafe issue link accepted for %q", suffix)
		}
	}
	if got := webURL(base + "?view=full#history"); got != base+"?view=full#history" {
		t.Fatalf("ordinary issue link changed: %q", got)
	}
}

func TestUnknownTransitionFieldDoesNotEchoItsName(t *testing.T) {
	r := newFactory(t)
	for _, tc := range []struct{ name, field string }{
		{"credential", "ghp_" + strings.Repeat("x", 33)},
		{"near match", "revisionExtra"},
		{"control character", "revision\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, exit := r.as(r.main, map[string]any{"op": "resume", tc.field: true})
			if exit != contract.ExitFailure || out.Code != "invalid_request" || out.Error != "request does not match the schema: unknown field" {
				t.Fatalf("want a generic invalid_request error, got exit %d and code %q", exit, out.Code)
			}
		})
	}
}

func TestResumeReportsMisplacedRevision(t *testing.T) {
	r := newFactory(t)
	out, exit := r.as(r.main, map[string]any{"op": "resume", "revision": 1})
	const want = `request does not match the schema: unknown field "revision"`
	if exit != contract.ExitFailure || out.Code != "invalid_request" || out.Error != want {
		t.Fatalf("want invalid_request with %q, got exit %d, code %q, error %q", want, exit, out.Code, out.Error)
	}
}

func TestFactoryMirrorNeverAdvancesWork(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	want := r.mirror()

	// Tampered: claims are overwritten, never read.
	forged := r.mirror()
	forged["stage"], forged["acceptance"] = "merged", map[string]any{"revision": "x", "at": "y"}
	forged["decisions"] = []any{map[string]any{"status": "recorded"}}
	data, _ := json.Marshal(forged)
	write(t, r.mirrorPath(), string(data))
	out := r.run(map[string]any{"op": "resume"})
	if out.Stage != "awaiting-spec" || out.Acceptance != contract.AcceptanceUnaccepted || len(r.job().Decisions) != 0 {
		t.Fatalf("%+v", out)
	}
	if got := r.mirror(); got["stage"] != "awaiting-spec" || got["acceptance"] != nil {
		t.Fatalf("%v", got)
	}

	// Deleted, and a crash between commit and mirror write, both regenerate.
	s, _ := state.Open(r.storeDir, state.Options{})
	j := r.job()
	if _, err := s.UpdateJob(fjob, j.Revision, func(j *state.Job) error {
		j.Factory["round"] = json.RawMessage("3")
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(r.mirrorPath()); err != nil {
		t.Fatal(err)
	}
	r.run(map[string]any{"op": "resume"})
	if got := r.mirror(); got["round"] != 3.0 || got["createdAt"] != want["createdAt"] {
		t.Fatalf("%v", got)
	}
}

func TestFactoryFailsClosed(t *testing.T) {
	r := newFactory(t)
	old := `{"id":"001-demo","stage":"merged"}`
	write(t, r.mirrorPath(), old)
	for _, op := range []string{"adopt", "resume"} {
		r.refused(map[string]any{"op": op}, "not_toolkit_7")
	}
	r.refused(map[string]any{"op": "create", "record": record("spec")}, "job_file_exists")
	if data, _ := os.ReadFile(r.mirrorPath()); string(data) != old {
		t.Fatal("old record changed")
	}
	write(t, r.mirrorPath(), "{")
	r.refused(map[string]any{"op": "adopt"}, "job_file_unreadable")
	os.Remove(r.mirrorPath())

	r.create("spec")
	// An old record dropped over a live job is left alone.
	write(t, r.mirrorPath(), old)
	r.refused(map[string]any{"op": "resume"}, "not_toolkit_7")
	os.Remove(r.mirrorPath())

	r.refused(map[string]any{"op": "create", "record": record("spec")}, "job_exists")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"acceptance": map[string]any{}}}), "field_not_settable")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "done"}}), "invalid_record")

	// A corrupt private record is never rebuilt from the mirror.
	files, _ := filepath.Glob(filepath.Join(r.storeDir, "jobs", "*", "*.json"))
	if len(files) == 0 {
		t.Fatal("no record files")
	}
	for _, f := range files {
		write(t, f, "{}")
	}
	if v := r.read(); len(v.Jobs) != 0 || len(v.Unadopted) != 0 || len(v.Problems) == 0 {
		t.Fatalf("%+v", v)
	}
	for _, req := range []map[string]any{{"op": "resume"}, {"op": "adopt"}, {"op": "create", "record": record("spec")}} {
		out, code := r.as(r.main, req)
		if code != contract.ExitFailure {
			t.Fatalf("%v: %d %+v", req["op"], code, out)
		}
	}
}

func TestFactoryReusedJobID(t *testing.T) {
	r := newFactory(t)
	first := r.create("awaiting-spec")
	old := r.publish("spec_confirmation")
	s, _ := state.Open(r.storeDir, state.Options{})
	if err := s.DeleteJob(fjob, r.job().Revision); err != nil {
		t.Fatal(err)
	}
	os.Remove(r.mirrorPath())
	second := r.create("awaiting-spec")
	if second.Job.Incarnation == first.Job.Incarnation {
		t.Fatal("incarnation reused")
	}
	r.refused(map[string]any{"op": "update", "incarnation": first.Job.Incarnation, "expectedRevision": second.Job.Revision,
		"set": map[string]any{"round": 2}}, "stale_incarnation")
	// A reply to the old job does not reach the new one, with either incarnation.
	for n, inc := range []string{first.Job.Incarnation, second.Job.Incarnation} {
		out := r.reply(fmt.Sprintf("r%d", n), old, "approve", "")
		if inc == first.Job.Incarnation {
			out, _ = r.as(r.main, map[string]any{"op": "answer", "incarnation": inc, "replyID": "old",
				"decisionID": old.DecisionID, "answer": map[string]any{"selected": []string{"approve"}}})
		}
		if out.Reply.Outcome == replyRecorded || out.Stage != "awaiting-spec" {
			t.Fatalf("%+v", out.Reply)
		}
	}
}

// populated holds every preserved job.json field, with unknown nested values.
const populated = `{
 "toolkit":7,"id":"001-demo","feature":"Demo","feature_dir":"docs/f","route":"full_feature","spec_route":"spec",
 "outcome":{"prd":"docs/f/prd.md","initiative":"I-1","x_unknown":{"deep":[1,{"a":null}]}},"size":"large",
 "branch":"factory/001-demo","worktree":true,"worktree_path":null,"bootstrapDigest":"sha256:ab","mockups":false,
 "retro":true,"learn":true,"dueDate":"2027-02-01","type":"feature","priority":"normal","parent":{"kind":"epic","ref":"I-1","title":"Orders"},"followsUp":"002-earlier","abandonReason":"Not needed","estimateMinutes":120,"createdAt":"2026-10-20T09:00:00Z","updatedAt":"2026-10-20T09:05:00Z",
 "issue_key":"PROJ-1","tracking":"tracked","tracker_states":{"done":"Done","odd":{"k":1}},"tracker_errors":["x"],
 "stage":"needs-human","failed_stage":null,"round":2,"lenses":["code"],"reviews":{"code":"PASS"},
 "reviewedSha":"abc","approvalMode":"human","evidence":[],"acceptance":{"revision":"abc","at":"2026-10-21T00:00:00Z"},
 "substate":"preview","stack":{"name":"s","url":"u"},"previewCommit":"c","previewStep":"ready","previewRound":2,
 "previewJobSha":"j","previewBase":"b","previewFingerprint":{"sha":"s","health":[{"u":1}]},
 "previewPriorRunning":{"sha":"p","url":"u"},"previewRunning":"c","previewStackName":"s","previewStackUrl":"u",
 "previewFailure":{"step":"a","reason":"b","output":"c"},"previewRollback":"none",
 "issue_url":"https://tracker.example/1",
		"previewBatch":{"ids":["a"],"record":{"combined":"x"}},"previewHistory":[{"round":1,"extra":true}],
 "mergeParent":"p","mergeJobTip":"t","mergeSha":"m","pushedSha":"q","mr":"https://forge.invalid/1",
 "merge":{"mode":"push-mr","state":"MERGED","mr":"https://forge.invalid/1","commit":null,"tested_commit":"z","big":12345678901234567890},
 "mockup_files":{"spec":["docs/f/mock.html"]},"x_future":{"nested":[[{"n":null}]]}
}`

func TestFactoryAdoptRoundTrip(t *testing.T) {
	r := newFactory(t)
	write(t, r.mirrorPath(), populated)
	r.refused(map[string]any{"op": "resume"}, "adopt_required")
	out := r.run(map[string]any{"op": "adopt"})
	// Claims are preserved but trusted no more than a progress record is.
	if out.Completion != contract.CompletionInProgress || out.Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("%+v", out)
	}
	r.refused(map[string]any{"op": "adopt"}, "already_adopted")
	r.run(map[string]any{"op": "resume"})

	decode := func(data []byte) map[string]any {
		d := json.NewDecoder(bytes.NewReader(data))
		d.UseNumber()
		var doc map[string]any
		if err := d.Decode(&doc); err != nil {
			t.Fatal(err)
		}
		return doc
	}
	data, err := os.ReadFile(r.mirrorPath())
	if err != nil {
		t.Fatal(err)
	}
	got, want := decode(data), decode([]byte(populated))
	for k, v := range want {
		a, _ := json.Marshal(v)
		b, ok := got[k]
		c, _ := json.Marshal(b)
		if !ok || !bytes.Equal(a, c) {
			t.Errorf("%s: want %s got %s", k, a, c)
		}
	}
	for k := range factoryFields {
		if _, ok := want[k]; !ok {
			t.Errorf("fixture lacks %s", k)
		}
	}
	for _, k := range engineKeys {
		if _, ok := got[k]; !ok {
			t.Errorf("mirror lacks %s", k)
		}
	}
	if got["updatedAt"] != "2026-10-20T09:05:00Z" {
		t.Error("an unchanged resume touched updatedAt")
	}
}

func TestFactoryDocumentationGatesCompletionOnly(t *testing.T) {
	r := newFactory(t)
	_, ev := r.built()
	evidence := []any{ev}
	// Recording evidence needs no documentation and completes nothing.
	if out := r.run(r.cas("evidence", map[string]any{"evidence": evidence})); out.Completion == contract.CompletionComplete {
		t.Fatal("evidence completed the job")
	}
	for _, docs := range []any{nil, map[string]any{"status": "not_applicable"}, map[string]any{"status": "todo"}} {
		r.refused(r.cas("completion", map[string]any{"documentation": docs}), "documentation_required")
	}
	out := r.run(r.cas("completion", map[string]any{"documentation": map[string]any{"status": "not_applicable", "reason": "no user-facing change"}}))
	if out.Completion != contract.CompletionComplete || out.Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("%+v", out)
	}
	// Going back to earlier work ends completion.
	if out := r.set(map[string]any{"stage": "build"}); out.Completion != contract.CompletionInProgress {
		t.Fatalf("%+v", out)
	}
	// Evidence of an older commit does not complete new work.
	write(t, filepath.Join(r.wt, "more.txt"), "more\n")
	git(t, r.wt, "add", "more.txt")
	git(t, r.wt, "commit", "-qm", "more")
	r.refused(r.cas("completion", map[string]any{"documentation": documented()}), "verification_required")
}

// ---- decisions ----

func (r *frig) publishReq(decision map[string]any) factoryResult {
	r.t.Helper()
	return r.run(map[string]any{"op": "publish", "incarnation": r.job().Incarnation, "decision": decision})
}

func (r *frig) publish(kind string) *decision {
	r.t.Helper()
	d := map[string]any{"kind": kind}
	if kind == "approval" {
		d["prompt"] = summaryText
	}
	return r.publishReq(d).Decision
}

func (r *frig) question(id string, extra map[string]any) *decision {
	r.t.Helper()
	d := map[string]any{"kind": "question", "subjectID": id, "prompt": "Which? " + id, "selection": "one",
		"choices": []any{map[string]any{"id": "a", "label": "A"}, map[string]any{"id": "b", "label": "B"},
			map[string]any{"id": "c", "label": "Change", "effect": "request_changes"}}}
	for k, v := range extra {
		d[k] = v
	}
	return r.publishReq(d).Decision
}

func (r *frig) reply(replyID string, d *decision, selected, feedback string) factoryResult {
	r.t.Helper()
	answer := map[string]any{"feedback": feedback}
	viewed := d.ContentDigest
	if selected != "" {
		answer["selected"] = strings.Fields(selected)
	}
	out, _ := r.as(r.main, map[string]any{"op": "answer", "incarnation": r.job().Incarnation,
		"replyID": replyID, "decisionID": d.DecisionID, "answer": answer, "viewedDigest": viewed})
	if out.Reply == nil {
		r.t.Fatalf("no reply: %+v", out)
	}
	return out
}

func expect(t *testing.T, out factoryResult, outcome, reason string) {
	t.Helper()
	if out.Reply.Outcome != outcome || out.Reply.Reason != reason {
		t.Fatalf("want %s/%s, got %+v", outcome, reason, out.Reply)
	}
}

func TestDecisionOfflineAnswersAndSelectiveInvalidation(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	spec := r.publish("spec_confirmation")
	q1 := r.question("q1", map[string]any{"path": "docs/f/plan.md"})
	q2 := r.question("q2", nil)
	// Unrelated updates advance the job revision but no subject.
	r.set(map[string]any{"round": 2, "size": "small"})
	expect(t, r.reply("r-q2", q2, "a", ""), "recorded", "")
	// One subject changes: only its decision is rejected.
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan v2\n")
	expect(t, r.reply("r-q1", q1, "a", ""), "superseded", "changed_subject")
	out := r.reply("r-spec", spec, "approve", "")
	expect(t, out, "recorded", "")
	if out.Stage != "plan" || out.Reply.Actor != "agent-recorded" || out.Reply.Channel != "chat" || out.Reply.Timestamp == "" {
		t.Fatalf("%+v %+v", out, out.Reply)
	}
	if r.job().Publication != contract.PublicationNone {
		t.Fatal("an answer granted publication")
	}
}

func TestDecisionRefusals(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	if d.ContentDigest == d.SubjectRevision || d.Repository == "" || d.Selection != "one" || len(d.Choices) != 2 {
		t.Fatalf("%+v", d)
	}
	if again := r.publish("spec_confirmation"); again.DecisionID != d.DecisionID {
		t.Fatal("identical republish made a new decision")
	}
	expect(t, r.reply("r2", &decision{DecisionID: "nope"}, "approve", ""), "rejected", "invalid_answer")
	for n, bad := range []struct{ selected, feedback string }{
		{"", ""}, {"", "   \n"}, {"maybe", ""}, {"approve approve", ""}, {"approve changes", "x"},
		{"changes", ""}, {"changes", " \t\n"}, {"approve", strings.Repeat("x", maxFeedbackBytes+1)},
	} {
		expect(t, r.reply(fmt.Sprintf("bad%d", n), d, bad.selected, bad.feedback), "rejected", "invalid_answer")
	}
	// None of that consumed it. A newer subject replaces it.
	fresh := d
	r.set(map[string]any{"stage": "spec"})
	expect(t, r.reply("r5", fresh, "approve", ""), "rejected", "unmet_prerequisite")
	r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "spec_confirmation"}}, "unmet_prerequisite")
	r.set(map[string]any{"stage": "awaiting-spec"})
	expect(t, r.reply("r6", fresh, "approve", ""), "recorded", "")
	expect(t, r.reply("r7", fresh, "approve", ""), "superseded", "already_decided")
	if _, code := r.as(r.main, map[string]any{"op": "answer", "incarnation": r.job().Incarnation, "replyID": "r8",
		"decisionID": fresh.DecisionID, "actor": "operator", "answer": map[string]any{"selected": []string{"approve"}}}); code != contract.ExitFailure {
		t.Fatal("caller supplied its own actor")
	}
	if len(r.job().Audit) != 12 {
		t.Fatalf("audit entries: %d", len(r.job().Audit))
	}
	if _, ok := r.mirror()["audit"]; ok {
		t.Fatal("audit left the private record")
	}
}

func TestDecisionReplayAndRestart(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	first := r.reply("r1", d, "changes", "Tighten scope")
	expect(t, first, "recorded", "")
	// The acknowledgement was lost and the mirror never written: same receipt,
	// no repeated effect, even after the job moved on.
	os.Remove(r.mirrorPath())
	r.set(map[string]any{"stage": "awaiting-spec"})
	rev := r.job().Revision
	again := r.reply("r1", d, "changes", "Tighten scope")
	a, _ := json.Marshal(first.Reply)
	b, _ := json.Marshal(again.Reply)
	if !bytes.Equal(a, b) || again.Stage != "awaiting-spec" || r.job().Revision != rev {
		t.Fatalf("%s %s %s", a, b, again.Stage)
	}
	// Altered payloads are conflicting duplicates.
	for _, p := range []struct{ selected, feedback string }{
		{"approve", "Tighten scope"}, {"changes", "Tighten scope."}, {"", "Tighten scope"}} {
		expect(t, r.reply("r1", d, p.selected, p.feedback), "rejected", "invalid_answer")
	}
	expect(t, r.reply("r1", d, "changes", "Tighten scope"), "recorded", "")
	// A refusal replays as the same refusal.
	expect(t, r.reply("r2", d, "approve", ""), "superseded", "already_decided")
	expect(t, r.reply("r2", d, "approve", ""), "superseded", "already_decided")
}

func TestDecisionRaceHasOneWinner(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	inc := r.job().Incarnation
	results := make([]factoryResult, 8)
	var wg sync.WaitGroup
	for n := range results {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[n], _ = r.as([]string{r.main, r.wt}[n%2], map[string]any{"op": "answer", "incarnation": inc,
				"replyID": fmt.Sprintf("r%d", n), "decisionID": d.DecisionID,
				"viewedDigest": d.ContentDigest, "answer": map[string]any{"selected": []string{"approve"}}})
		}()
	}
	wg.Wait()
	won := 0
	for _, out := range results {
		switch {
		case out.Reply.Outcome == "recorded":
			won++
		case out.Reply.Reason != "already_decided":
			t.Fatalf("%+v", out.Reply)
		}
	}
	if won != 1 || r.job().State != "plan" {
		t.Fatalf("winners %d, stage %s", won, r.job().State)
	}
}

func TestDecisionFeedback(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")

	// Text alone satisfies no gate, whatever it says.
	out := r.reply("r1", d, "", "approved, LGTM")
	expect(t, out, "feedback", "")
	if out.Stage != "awaiting-spec" || out.NextAction.Name != "respond_to_feedback" || out.UserInput[0].Feedback != "approved, LGTM" ||
		out.UserInput[0].Source != "user" {
		t.Fatalf("%+v %+v", out, out.NextAction)
	}
	expect(t, r.reply("r2", d, "approve", ""), "superseded", "already_decided")
	next := r.publishReq(map[string]any{"kind": "spec_confirmation"})
	if next.Decision.DecisionID == d.DecisionID || next.NextAction.Name != "confirm_spec" {
		t.Fatalf("%+v", next)
	}

	// Feedback with approval is guidance: the approved bytes are unchanged.
	out = r.reply("r3", next.Decision, "approve", "also consider dark mode")
	expect(t, out, "recorded", "")
	j := r.job()
	got := readDecisions(j)[len(j.Decisions)-1]
	if out.Stage != "plan" || got.ContentDigest != next.Decision.ContentDigest || got.Answer.Feedback != "also consider dark mode" {
		t.Fatalf("%+v", got)
	}

	// The change request stays readable after the next revision.
	r.set(map[string]any{"stage": "awaiting-plan"})
	plan := r.publish("plan_confirmation")
	out = r.reply("r4", plan, "changes", "Split the migration")
	if out.Stage != "plan" || out.NextAction.Name != "respond_to_feedback" {
		t.Fatalf("%+v", out)
	}
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan v2\n")
	r.set(map[string]any{"stage": "awaiting-plan"})
	second := r.publish("plan_confirmation")
	if second.SubjectRevision == plan.SubjectRevision {
		t.Fatal("revision unchanged")
	}
	out = r.run(map[string]any{"op": "resume", "decisionID": plan.DecisionID})
	if len(out.UserInput) != 1 || out.UserInput[0].Feedback != "Split the migration" || out.UserInput[0].SubjectRevision != plan.SubjectRevision {
		t.Fatalf("%+v", out.UserInput)
	}
	if all := r.run(map[string]any{"op": "resume"}).UserInput; len(all) != 3 {
		t.Fatalf("%+v", all)
	}

	// None of the private text reaches the mirror.
	data, _ := os.ReadFile(r.mirrorPath())
	for _, secret := range []string{"LGTM", "dark mode", "Split the migration"} {
		if bytes.Contains(data, []byte(secret)) {
			t.Fatalf("mirror holds %q", secret)
		}
	}
	if !bytes.Contains(data, []byte(`"hasFeedback": true`)) {
		t.Fatalf("%s", data)
	}
}

func TestDecisionQuestions(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	// Text alone answers a question.
	expect(t, r.reply("r1", r.question("q1", nil), "", "neither, use both"), "recorded", "")
	d := r.question("q2", map[string]any{"selection": "many"})
	expect(t, r.reply("r2", d, "c", ""), "rejected", "invalid_answer")
	expect(t, r.reply("r3", d, "b a", ""), "recorded", "")
	// Selections are a set: order does not make a new payload.
	expect(t, r.reply("r3", d, "a b", ""), "recorded", "")
	for _, bad := range []map[string]any{
		{"selection": "some"},
		{"choices": []any{map[string]any{"id": "a", "label": "A"}, map[string]any{"id": "a", "label": "B"}}},
		{"choices": []any{map[string]any{"id": "a", "label": "A", "effect": "approve"}}},
	} {
		req := map[string]any{"kind": "question", "subjectID": "q9", "prompt": "p", "selection": "one"}
		for k, v := range bad {
			req[k] = v
		}
		r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation, "decision": req}, "invalid_request")
	}
}

func TestDecisionPlanNeedsCurrentSpec(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	expect(t, r.reply("r1", r.publish("spec_confirmation"), "approve", ""), "recorded", "")
	r.set(map[string]any{"stage": "awaiting-plan"})
	d := r.publish("plan_confirmation")
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	expect(t, r.reply("r2", d, "approve", ""), "rejected", "unmet_prerequisite")
}

func TestDecisionApprovalAndAcceptance(t *testing.T) {
	r := newFactory(t)
	r.complete()
	approval := r.publish("approval")
	out := r.reply("r1", approval, "approve", "")
	expect(t, out, "recorded", "")
	if out.Stage != "awaiting-human" || r.job().Publication != contract.PublicationNone {
		t.Fatalf("%+v", out)
	}

	d := r.publish("acceptance")
	if d.WorkDigest == "" || d.WorkDigest != execution.WorkDigest(r.job()) {
		t.Fatalf("%+v", d)
	}
	// Metadata, other replies and stage progress do not change the work.
	r.set(map[string]any{"size": "large", "stage": "merged"})
	expect(t, r.reply("r2", r.question("q", nil), "a", ""), "recorded", "")
	expect(t, r.reply("r3", d, "", "looks accepted"), "feedback", "")
	if r.job().Acceptance != contract.AcceptanceUnaccepted {
		t.Fatal("text accepted the job")
	}
	d = r.publish("acceptance")
	out = r.reply("r4", d, "accept", "")
	expect(t, out, "recorded", "")
	claim, _ := r.mirror()["acceptance"].(map[string]any)
	if out.Acceptance != contract.AcceptanceAccepted || claim["actor"] != "agent-recorded" || claim["channel"] != "chat" ||
		r.job().Attributes["execution.acceptance.actor"] != "agent-recorded" || r.job().Publication != contract.PublicationNone {
		t.Fatalf("%+v %v", out, claim)
	}
	lc := execution.Lifecycle{Repository: "r"}
	lc.Store, _ = state.Open(r.storeDir, state.Options{})
	view, err := lc.Handoff(fjob, execution.HandoffInput{Requests: []contract.SourceRef{{Kind: contract.SourceTask, Ref: "t.md"}}})
	if err != nil || view.Handoff.Acceptance != contract.AcceptanceAccepted || view.Handoff.Job.Revision == "" || view.Handoff.Job.Revision == view.CurrentRevision {
		t.Fatalf("%v %+v", err, view)
	}
	r.reported(3, map[string]string{"code": "PASS", "security": "PASS"})
	r.set(map[string]any{"round": 3})
	if r.job().Acceptance != contract.AcceptanceAccepted {
		t.Fatal("unrelated update dropped acceptance")
	}

	// Changed work: acceptance does not survive.
	out = r.set(map[string]any{"reviewedSha": "0000000000000000000000000000000000000000"})
	if out.Acceptance != contract.AcceptanceUnaccepted || r.mirror()["acceptance"] != nil {
		t.Fatalf("%+v", out)
	}
	if view, err = lc.Handoff(fjob, execution.HandoffInput{Requests: []contract.SourceRef{{Kind: contract.SourceTask, Ref: "t.md"}}}); err != nil ||
		view.Handoff.Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("%v %+v", err, view)
	}
}

func TestDecisionNewCommitInvalidates(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("acceptance")
	expect(t, r.reply("r1", d, "accept", ""), "recorded", "")
	pending := r.publish("approval")
	git(t, r.wt, "commit", "-qm", "changed", "--allow-empty")
	expect(t, r.reply("r2", pending, "approve", ""), "rejected", "unmet_prerequisite")
	if r.job().Acceptance != contract.AcceptanceUnaccepted {
		t.Fatal("acceptance survived a new commit")
	}
}

// The interactive order: complete, merge, clean up the worktree, then accept.
func TestDecisionAcceptanceAfterMergeCleanup(t *testing.T) {
	r := newFactory(t)
	r.complete()
	r.approve("r0", "approval")
	git(t, r.main, "worktree", "remove", "--force", r.wt)
	r.set(map[string]any{"stage": "merged"})
	out := r.reply("r1", r.publish("acceptance"), "accept", "")
	expect(t, out, "recorded", "")
	if out.Acceptance != contract.AcceptanceAccepted || r.run(map[string]any{"op": "resume"}).Acceptance != contract.AcceptanceAccepted {
		t.Fatalf("%+v", out)
	}
}

func (r *frig) browser(req map[string]any) (factoryResult, contract.ExitCode) {
	r.t.Helper()
	req["schemaVersion"], req["job"] = 1, fjob
	data, err := json.Marshal(req)
	if err != nil {
		r.t.Fatal(err)
	}
	out, code, err := AnswerFromBrowser(r.t.Context(), r.main, r.storeDir, data)
	if err != nil {
		r.t.Fatal(err)
	}
	return out.(factoryResult), code
}

func (r *frig) read() FactoryView {
	r.t.Helper()
	v, err := ReadFactory(r.main, r.storeDir)
	if err != nil {
		r.t.Fatal(err)
	}
	return v
}

func TestAttachmentsBoundIntoDigest(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec\n![flow](img/flow%20one.png \"t\")\n<img src='/docs/f/b.png'>\n![x][Ref]\n\n[ref]: <../f/c.png>\n![remote](https://example.invalid/r.png)\n```\n![code](missing.png)\n```\n`![span](missing.png)`\n")
	for _, name := range []string{"img/flow one.png", "b.png", "c.png", "mock.html"} {
		write(t, filepath.Join(r.main, "docs/f", name), "v1 "+name)
	}
	r.create("awaiting-spec")
	r.set(map[string]any{"mockup_files": map[string]any{"spec": []string{"docs/f/mock.html"}}})
	d := r.publish("spec_confirmation")
	if len(d.Attachments) != 4 {
		t.Fatalf("%+v", d.Attachments)
	}
	for n, a := range d.Attachments {
		if a.SHA256 == "" || a.Revision != a.SHA256 || (n > 0 && a.ID <= d.Attachments[n-1].ID) {
			t.Fatalf("%+v", d.Attachments)
		}
	}
	// One required image's bytes change: the answer is a changed subject.
	write(t, filepath.Join(r.main, "docs/f/b.png"), "v2")
	expect(t, r.reply("r1", d, "approve", ""), "superseded", "changed_subject")

	// A missing required file blocks review, as does one outside the repository.
	os.Remove(filepath.Join(r.main, "docs/f/c.png"))
	req := func() map[string]any {
		return map[string]any{"op": "publish", "incarnation": r.job().Incarnation, "decision": map[string]any{"kind": "spec_confirmation"}}
	}
	r.refused(req(), "missing_attachment")
	outside := filepath.Join(filepath.Dir(r.main), "secret.png")
	write(t, outside, "secret")
	if err := os.Symlink(outside, filepath.Join(r.main, "docs/f/c.png")); err != nil {
		t.Fatal(err)
	}
	r.refused(req(), "missing_attachment")

	// Requested but unrecorded mockups block the Plan.
	r.set(map[string]any{"stage": "awaiting-plan", "route": "plan_only", "spec_route": "plan-only", "mockups": true, "mockup_files": map[string]any{}})
	r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "plan_confirmation"}}, "missing_attachment")
	r.set(map[string]any{"mockup_files": map[string]any{"plan": []string{"docs/f/mock.html"}}})
	r.publish("plan_confirmation")
}

func TestContentDigestIsUnambiguous(t *testing.T) {
	a := contentDigest([]byte("ab"), "one", []choice{{ID: "c", Label: "d"}}, nil)
	for _, other := range []string{
		contentDigest([]byte("a"), "bone", []choice{{ID: "c", Label: "d"}}, nil),
		contentDigest([]byte("ab"), "many", []choice{{ID: "c", Label: "d"}}, nil),
		contentDigest([]byte("ab"), "one", []choice{{ID: "c", Label: "d", FeedbackRequired: true}}, nil),
		contentDigest([]byte("ab"), "one", []choice{{ID: "c", Label: "d"}}, []attachment{{ID: "x"}}),
	} {
		if a == other {
			t.Fatal("different subjects share a digest")
		}
	}
}

func TestAnswerSourceAndViewedDigest(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	answer := func(replyID, viewed string) map[string]any {
		req := map[string]any{"op": "answer", "incarnation": r.job().Incarnation, "replyID": replyID, "decisionID": d.DecisionID,
			"answer": map[string]any{"selected": []string{"approve"}}}
		if viewed != "" {
			req["viewedDigest"] = viewed
		}
		return req
	}
	// The browser must echo what it showed; a different digest is refused on either path.
	out, _ := r.browser(answer("b1", ""))
	expect(t, out, "rejected", "invalid_answer")
	out, _ = r.browser(answer("b2", "sha256:other"))
	expect(t, out, "superseded", "changed_subject")
	out, _ = r.as(r.main, answer("c1", "sha256:other"))
	expect(t, out, "superseded", "changed_subject")
	// Request data cannot choose the source.
	for _, field := range []string{"channel", "source"} {
		req := answer("c2", "")
		req[field] = "local-browser"
		if _, code := r.as(r.main, req); code != contract.ExitFailure {
			t.Fatal("source accepted from the request")
		}
	}
	if _, code := r.browser(map[string]any{"op": "resume"}); code != contract.ExitRefused {
		t.Fatal("browser ran another operation")
	}
	out, code := r.browser(answer("b3", d.ContentDigest))
	expect(t, out, "recorded", "")
	if code != contract.ExitOK || out.Reply.Channel != "local-browser" || out.Stage != "plan" {
		t.Fatalf("%+v", out.Reply)
	}
	// Replay includes the source and returns before any freshness check.
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "changed\n")
	out, _ = r.browser(answer("b3", d.ContentDigest))
	expect(t, out, "recorded", "")
	out, _ = r.as(r.main, answer("b3", d.ContentDigest))
	expect(t, out, "rejected", "invalid_answer")
}

func TestAgentResponsesToChangeRequests(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	first := r.publish("spec_confirmation")
	expect(t, r.reply("r1", first, "changes", "Add limits"), "recorded", "")
	r.set(map[string]any{"stage": "awaiting-spec"})
	second := r.publish("spec_confirmation")
	expect(t, r.reply("r2", second, "", "And errors?"), "feedback", "")
	out := r.publishReq(map[string]any{"kind": "spec_confirmation"})
	if p := out.PriorRequests; len(p) != 2 || p[0].Status != "unaddressed" || p[1].Status != "unaddressed" || p[0].Request != "Add limits" {
		t.Fatalf("%+v", p)
	}
	respond := func(id, text string) map[string]any {
		return map[string]any{"op": "respond", "incarnation": r.job().Incarnation, "decisionID": id, "response": text}
	}
	r.refused(respond(out.Decision.DecisionID, "x"), "not_a_change_request")
	r.refused(respond(first.DecisionID, "  "), "invalid_request")
	r.run(respond(first.DecisionID, "Limits added in section 2"))
	p := r.read().Jobs[0].Pending[0].PriorRequests
	if len(p) != 2 || p[0].Status != "addressed" || p[0].Response != "Limits added in section 2" || p[1].Status != "unaddressed" {
		t.Fatalf("%+v", p)
	}
	data, _ := os.ReadFile(r.mirrorPath())
	if bytes.Contains(data, []byte("Limits added")) || bytes.Contains(data, []byte("Add limits")) {
		t.Fatal("private text in the mirror")
	}
}

func TestApprovalBindsReviewVerdicts(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("approval")
	if d.SubjectRevision == "" {
		t.Fatal("no reviewed commit")
	}
	for _, lens := range []string{"code", "security"} {
		write(t, filepath.Join(r.main, "factory/jobs", fjob, "round-2", "review-"+lens+".md"), "VERDICT: PASS\n")
	}
	r.set(map[string]any{"round": 2})
	expect(t, r.reply("r1", d, "approve", ""), "superseded", "changed_subject")
	d = r.publish("approval")
	expect(t, r.reply("r2", d, "approve", ""), "recorded", "")
	r.reported(2, map[string]string{"security": "CHANGES"})
	r.set(map[string]any{"reviews": map[string]any{"code": "PASS", "security": "CHANGES"}})
	if list := readDecisions(r.job()); !list[len(list)-1].Stale {
		t.Fatal("approval survived a changed verdict")
	}
	r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "approval"}}, "unmet_prerequisite")
}

func TestRequestChangesOnCompletedWork(t *testing.T) {
	r := newFactory(t)
	r.complete()
	expect(t, r.reply("r0", r.publish("acceptance"), "accept", ""), "recorded", "")
	d := r.publish("acceptance")
	expect(t, r.reply("r1", d, "changes", ""), "rejected", "invalid_answer")
	r.approve("r-approval", "approval")
	r.set(map[string]any{"stage": "merged", "mergeSha": "abc"})
	out := r.reply("r2", r.publish("acceptance"), "changes", "Totals are wrong")
	expect(t, out, "recorded", "")
	// Recorded only: no reopening, no new job, not accepted.
	if out.Stage != "merged" || out.Completion != contract.CompletionComplete || out.Acceptance != contract.AcceptanceUnaccepted ||
		!strings.Contains(out.NextAction.Instruction, "record a response only") || r.mirror()["acceptance"] != nil {
		t.Fatalf("%+v %+v", out, out.NextAction)
	}
	if v := r.read(); len(v.Jobs) != 1 || len(v.Unadopted) != 0 {
		t.Fatalf("%+v", v)
	}
}

func snapshot(t *testing.T, roots ...string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, root := range roots {
		err := filepath.WalkDir(root, func(p string, e fs.DirEntry, err error) error {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			if err != nil {
				return err
			}
			info, err := e.Info()
			if err != nil {
				return err
			}
			entry := info.Mode().String()
			// Windows directory listings need not report fresh directory metadata.
			if runtime.GOOS != "windows" || !info.IsDir() {
				entry += info.ModTime().String()
			}
			if info.Mode().IsRegular() {
				data, err := os.ReadFile(p)
				if err != nil {
					return err
				}
				entry += string(data)
			}
			out[p] = entry
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	return out
}

func TestReadFactoryWritesNothing(t *testing.T) {
	r := newFactory(t)
	old := `{"id":"000-old","stage":"merged"}`
	write(t, filepath.Join(r.main, "factory/jobs/000-old/job.json"), old)
	write(t, filepath.Join(r.main, "factory/jobs/002-new/job.json"), `{"toolkit":7,"id":"002-new"}`)

	// No store yet: it stays missing.
	before := snapshot(t, filepath.Dir(r.main))
	v := r.read()
	if len(v.Jobs) != 0 || len(v.Unadopted) != 2 || v.Unadopted[0].Toolkit7 || !v.Unadopted[1].Toolkit7 {
		t.Fatalf("%+v", v)
	}
	if !reflect.DeepEqual(before, snapshot(t, filepath.Dir(r.main))) {
		t.Fatal("reading changed files")
	}

	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec\n![a](a.png)\n")
	write(t, filepath.Join(r.main, "docs/f/a.png"), "bytes")
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	expect(t, r.reply("q", r.question("q1", nil), "a", "because"), "recorded", "")
	// A tampered mirror and a missing one are reported as they are, not repaired.
	write(t, r.mirrorPath(), "{")
	before = snapshot(t, filepath.Dir(r.main))
	v = r.read()
	p := v.Jobs[0].Pending[0]
	if p.ContentDigest != d.ContentDigest || !strings.HasPrefix(p.Subject, "spec\n![a](a.png)\n") ||
		!strings.Contains(p.Subject, "[approve]") || len(p.Attachments) != 1 || v.Jobs[0].History[0].Feedback != "because" {
		t.Fatalf("%+v", v.Jobs[0])
	}
	data, err := ReadFactoryAttachment(r.main, r.storeDir, fjob, p.DecisionID, p.Attachments[0].ID)
	if err != nil || string(data) != "bytes" {
		t.Fatalf("%q %v", data, err)
	}
	for _, id := range []string{"docs/f/a.png", "att_0000000000000000"} {
		if _, err := ReadFactoryAttachment(r.main, r.storeDir, fjob, p.DecisionID, id); err == nil {
			t.Fatal("served a path or unknown id")
		}
	}
	if !reflect.DeepEqual(before, snapshot(t, filepath.Dir(r.main))) {
		t.Fatal("reading changed files")
	}

	// A changed subject is not served, and reading does not supersede it.
	write(t, filepath.Join(r.main, "docs/f/a.png"), "other")
	rev := r.job().Revision
	job := r.read().Jobs[0]
	if len(job.Pending) != 0 || len(job.Blocked) != 1 || job.Blocked[0].Reason != "changed_subject" ||
		job.Blocked[0].File != "docs/f/a.png" || r.job().Revision != rev {
		t.Fatalf("%+v", job)
	}
	if _, err := ReadFactoryAttachment(r.main, r.storeDir, fjob, p.DecisionID, d.Attachments[0].ID); err == nil {
		t.Fatal("served changed bytes")
	}
}

func TestPlanApprovalRestsOnItsSpec(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	expect(t, r.reply("r1", r.publish("spec_confirmation"), "approve", ""), "recorded", "")
	r.set(map[string]any{"stage": "awaiting-plan"})
	expect(t, r.reply("r2", r.publish("plan_confirmation"), "approve", ""), "recorded", "")
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	for _, h := range r.read().Jobs[0].History {
		if !h.Stale {
			t.Fatalf("%+v", h)
		}
	}
	r.run(map[string]any{"op": "resume"})
	for _, d := range readDecisions(r.job()) {
		if !d.Stale {
			t.Fatalf("%+v", d)
		}
	}
}

func TestPublishResponseStaysBounded(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/spec.md"), strings.Repeat("<&>", 7000))
	r.create("awaiting-spec")
	for n := 0; n < 12; n++ {
		d := r.publish("spec_confirmation")
		expect(t, r.reply(fmt.Sprintf("r%d", n), d, "changes", strings.Repeat("<", maxFeedbackBytes)), "recorded", "")
		r.set(map[string]any{"stage": "awaiting-spec"})
	}
	req, _ := json.Marshal(map[string]any{"schemaVersion": 1, "op": "publish", "job": fjob,
		"incarnation": r.job().Incarnation, "decision": map[string]any{"kind": "spec_confirmation"}})
	for _, request := range [][]byte{req, []byte(`{"schemaVersion":1,"op":"resume","job":"001-demo"}`)} {
		var stdout bytes.Buffer
		code := Run(context.Background(), []string{"factory", "transition", "--root", r.main, "--state", r.storeDir},
			bytes.NewReader(request), &stdout)
		if code != contract.ExitOK || stdout.Len() > maxOutput {
			t.Fatalf("%d %d %.300s", code, stdout.Len(), stdout.String())
		}
	}
	all := r.publishReq(map[string]any{"kind": "spec_confirmation"}).PriorRequests
	if len(all) != 12 || !all[0].Omitted || all[11].Omitted || all[11].Request == "" {
		t.Fatalf("%d", len(all))
	}
}
