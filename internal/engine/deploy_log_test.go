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
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestDeployLogQuestionsAndOpenDeploy(t *testing.T) {
	t.Setenv("OPENCODE_SESSION_ID", "ses_1")
	r := newPublish(t, github)
	git(t, r.main, "remote", "set-url", "origin", r.bare)
	in := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": r.head, "live": "none", "op": "started"}
	if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired || got["questions"] == nil {
		t.Fatalf("missing guide: %d %v", code, got)
	}
	for _, kind := range []string{"guide", "unmerged"} {
		ask := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": r.head, "op": "ask",
			"kind": kind, "choice": "deploy", "words": "Yes, do this deploy as shown."}
		if kind == "guide" {
			ask["choice"] = "without"
		}
		if got, code := r.command(ask, "deploy-log"); code != contract.ExitOK {
			t.Fatalf("answer %s: %d %v", kind, code, got)
		}
	}
	in["request"] = "Deploy to staging now."
	got, code := r.command(in, "deploy-log")
	if code != contract.ExitOK || got["id"] == nil {
		t.Fatalf("start: %d %v", code, got)
	}
	allow(t, r.gate("deploy", "vercel deploy", r.head))
	refused(t, r.gate("pr"), nextPublish)
	allow(t, r.gate("merge", "pr:5", r.head))
	refused(t, r.gate("push"), nextPublish)
	t.Setenv("OPENCODE_SESSION_ID", "ses_other")
	if duplicate, code := r.command(in, "deploy-log"); code != contract.ExitRefused {
		t.Fatalf("duplicate: %d %v", code, duplicate)
	}
	id := got["id"]
	if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "failed", "id": id,
		"evidence": "Worker timed out.", "health": "ok", "cause": "timeout"}, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("failed: %d %v", code, got)
	}
	refused(t, r.gate("deploy", "vercel deploy", r.head), "deploy-log")
	if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired || got["questions"] == nil {
		t.Fatalf("blind repeat: %d %v", code, got)
	}
	in["after"], in["retry"] = id, "Worker recovered."
	if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("retry: %d %v", code, got)
	}
}

func TestGateOpenDeployMatchesRequestedEffect(t *testing.T) {
	const guide = stagingGuide + "\n## Production\n- **Deploys:** app\n"
	r := mergeFixture(t, github, guide)
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	other := git(t, r.main, "rev-parse", "HEAD")
	staging := deployEntry{ID: "stage", Environment: "staging", Commit: r.head, Job: fjob, Session: "ses_1", Started: time.Now()}
	production := deployEntry{ID: "prod", Environment: "production", Commit: other, Session: "another_chat", Started: time.Now()}
	git(t, r.main, "tag", "-a", "stage-deploy", r.head, "-m", "Deploy the approved commit")
	tag := git(t, r.main, "rev-parse", "refs/tags/stage-deploy")
	twoChats := []deployEntry{staging, production}
	production.Session = "ses_1"
	two := []deployEntry{staging, production}
	one := []deployEntry{staging}
	jobless := staging
	jobless.Job = ""
	retry, healing, rollback := staging, staging, staging
	prodAlias := production
	prodAlias.Environment = "prod"
	retry.After, retry.Retry = "failed", true
	healing.After, healing.Commit = "failed", other
	rollback.After, rollback.Restore = "failed", true
	for _, tc := range []struct {
		name, action, target, sha string
		open                      []deployEntry
		allow                     bool
		hint                      string
	}{
		{"nitm merge", "publish", "", "", one, true, ""},
		{"pinned merge, different from main HEAD", "merge", "pr:1", r.head, one, true, ""},
		{"wrong commit", "merge", "pr:9", other, one, false, "nitm factory merge"},
		{"unpinned merge while jobless deploy is open", "merge", "pr:9", "", []deployEntry{jobless}, false, "--match-head-commit"},
		{"no open deploy and no pin", "merge", "pr:9", "", nil, false, "nitm factory merge"},
		{"wrong request", "merge", "pr:9", r.head, one, false, "nitm factory merge"},
		{"unnamed environment at HEAD", "deploy", "vercel deploy", r.head, one, true, ""},
		{"named environment", "deploy", "vercel deploy --target staging", r.head, one, true, ""},
		{"Vercel variable is not an environment", "deploy", "vercel deploy --env KEY=val", r.head, one, true, ""},
		{"Vercel inline variable is not an environment", "deploy", "vercel deploy --env=MODE=production", r.head, one, true, ""},
		{"fly variable is not an environment", "deploy", "fly deploy --env KEY=val", r.head, one, true, ""},
		{"environment only", "deploy", "deploy staging", "", one, true, ""},
		{"neither known", "deploy", "deploy", "", one, false, "deploy-log"},
		{"different revision and environment", "deploy", "deploy production", other, one, false, "deploy-log"},
		{"different env only", "deploy", "deploy production", "", one, false, "deploy-log"},
		{"Vercel production", "deploy", "vercel deploy --prod", r.head, one, false, "deploy-log"},
		{"Vercel production reservation", "deploy", "vercel deploy --prod", other, two, true, ""},
		{"Vercel prod reservation", "deploy", "vercel deploy --prod", other, []deployEntry{prodAlias}, true, ""},
		{"Wrangler environment", "deploy", "wrangler deploy -e production", r.head, one, false, "deploy-log"},
		{"Serverless stage", "deploy", "serverless deploy --stage=production", r.head, one, false, "deploy-log"},
		{"npm script namespace", "deploy", "npm run deploy:production", r.head, one, false, "deploy-log"},
		{"npm script alias", "deploy", "npm run deploy:prod", r.head, one, false, "deploy-log"},
		{"staging only: npm production", "deploy", "npm run deploy:production", r.head, one, false, "deploy-log"},
		{"staging only: npm prod", "deploy", "npm run deploy:prod", r.head, one, false, "deploy-log"},
		{"staging only: npm staging", "deploy", "npm run deploy:staging", r.head, one, true, ""},
		{"staging only: plain npm deployment", "deploy", "npm run deploy", r.head, one, true, ""},
		{"npm forwarded environment", "deploy", "npm run deploy -- --env production", r.head, one, false, "deploy-log"},
		{"make deploy target", "deploy", "make deploy-production", r.head, one, false, "deploy-log"},
		{"Wrangler accepts prod alias", "deploy", "wrangler deploy --env prod", other, two, true, ""},
		{"Serverless accepts prod alias", "deploy", "serverless deploy --stage prod", other, two, true, ""},
		{"both environments are distinct", "deploy", "wrangler deploy --env prod", other, two, false, "deploy-log"},
		{"both environments have a prod reservation", "deploy", "wrangler deploy --env prod", other, []deployEntry{prodAlias}, true, ""},
		{"deploy script argument", "deploy", "deploy.sh production", r.head, one, false, "deploy-log"},
		{"Kubernetes context", "deploy", "kubectl --context production apply -f app.yml", r.head, one, false, "deploy-log"},
		{"file and service are not an environment", "deploy", "kubectl apply -f production-config.yml service/production", r.head, one, true, ""},
		{"namespace is not an environment", "deploy", "kubectl -n prod apply -f preview.yaml", r.head, one, true, ""},
		{"ordinary hosting target substring", "deploy", "vercel deploy ./preview-production-dev-test", r.head, one, true, ""},
		{"ordinary make argument substring", "deploy", "make deploy-testdata", r.head, one, true, ""},
		{"annotated tag", "deploy", "git push origin refs/tags/stage-deploy", tag, one, true, ""},
		{"two deployments: staging first", "deploy", "deploy staging", r.head, two, true, ""},
		{"two deployments: production second", "deploy", "deploy production", other, two, true, ""},
		{"no borrowing commit across environments", "deploy", "deploy production", r.head, two, false, "deploy-log"},
		{"another chat cannot deploy", "deploy", "deploy production", other, twoChats, false, "chat that recorded"},
		{"retry the recorded commit", "deploy", "vercel deploy", r.head, []deployEntry{retry}, true, ""},
		{"deploy a healing commit", "deploy", "vercel deploy", other, []deployEntry{healing}, true, ""},
		{"rollback from the recorded checkout", "deploy", "vercel rollback", r.head, []deployEntry{rollback}, true, ""},
		{"rollback from a newer checkout", "deploy", "vercel rollback", other, []deployEntry{rollback}, false, "checkout of " + r.head},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if both, only := strings.HasPrefix(tc.name, "both "), strings.HasPrefix(tc.name, "staging only:"); both || only {
				alternate := stagingGuide
				if both {
					alternate = guide + "\n## Prod\n- **Deploys:** other app\n"
				}
				write(t, filepath.Join(r.main, "DEPLOY.md"), alternate)
				t.Cleanup(func() {
					write(t, filepath.Join(r.main, "DEPLOY.md"), "## Merging\n- **Merging into the default branch deploys to:** staging\n"+guide)
				})
			}
			if err := f.writeConsent(consents{Deploys: tc.open}); err != nil {
				t.Fatal(err)
			}
			got := r.gate(tc.action, tc.target, tc.sha)
			if tc.allow {
				allow(t, got)
			} else {
				refused(t, got, tc.hint)
			}
		})
	}
}

func TestGateAutonomousMergeThenDeploy(t *testing.T) {
	t.Setenv("OPENCODE_SESSION_ID", "ses_1")
	r := mergeFixture(t, github, "- **Pull requests in autonomous runs:** yes\n"+strings.Replace(stagingGuide, "runs:** ask", "runs:** yes", 1))
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Merge and deploy", "until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
		t.Fatalf("start run: %d %v", code, got)
	}
	req := map[string]any{"schemaVersion": 1, "op": "started", "environment": "staging", "commit": r.head, "job": fjob, "live": "none"}
	if got, code := r.command(req, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("reserve deploy: %d %v", code, got)
	}
	allow(t, r.gate("merge", "pr:1", r.head))
	got, code := r.command(nil, "merge", fjob)
	landed, _ := got["merged"].(string)
	if code != contract.ExitOK || landed == "" {
		t.Fatalf("merge: %d %v", code, got)
	}
	allow(t, r.gate("deploy", "deploy staging", landed))
}

func TestDeployLogAppAnswerBoundToContent(t *testing.T) {
	r := newPublish(t, github)
	guide := "## Staging\n- **Deploys:** app\n- **Starts when:** workflow\n- **First:** none\n- **Checks before:** tests\n- **Proof:** healthy commit\n- **In autonomous runs:** ask\n"
	write(t, r.main+"/DEPLOY.md", guide)
	git(t, r.main, "add", "DEPLOY.md")
	git(t, r.main, "commit", "-qm", "staging guide")
	git(t, r.main, "push", "origin", "main")
	live := git(t, r.main, "rev-parse", "HEAD")
	git(t, r.wt, "merge", "--no-edit", "main")
	const migration = "db/migrations/remove.sql"
	write(t, r.wt+"/"+migration, "DROP TABLE obsolete;\n")
	git(t, r.wt, "add", migration)
	git(t, r.wt, "commit", "-qm", "remove obsolete table")
	sha := git(t, r.wt, "rev-parse", "HEAD")
	// The fixture has only this planned production-like change between commits.
	in := map[string]any{"schemaVersion": 1, "op": "check", "environment": "staging", "commit": sha, "live": live}
	if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
		t.Fatalf("check: %d %v", code, got)
	}
	ask := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "data", "environment": "staging", "commit": sha, "job": fjob,
		"items": []string{migration}, "what": "Deletes obsolete data."}
	got, code := r.command(ask, "deploy-log")
	var d decision
	raw, _ := json.Marshal(got["decision"])
	if code != contract.ExitOK || json.Unmarshal(raw, &d) != nil || d.DecisionID == "" {
		t.Fatalf("ask: %d %v", code, got)
	}
	if _, code = r.command(map[string]any{"schemaVersion": 1, "request": "finish work",
		"until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
		t.Fatal(code)
	}
	if got, code = r.command(map[string]any{"schemaVersion": 1, "op": "answer", "job": fjob,
		"incarnation": d.Incarnation, "decisionID": d.DecisionID, "viewedDigest": d.ContentDigest, "replyID": "no",
		"answer": map[string]any{"selected": []string{"deploy"}, "feedback": "Go ahead."}}, "oracle"); code != contract.ExitRefused {
		t.Fatalf("Oracle answered confirmation: %d %v", code, got)
	}
	ask["words"], ask["actor"] = "Oracle says deploy.", "oracle"
	if got, code = r.command(ask, "deploy-log"); code != contract.ExitFailure {
		t.Fatalf("deploy-log accepted a claimed Oracle source: %d %v", code, got)
	}
	if got, code = r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
		t.Fatalf("Oracle satisfied the confirmation: %d %v", code, got)
	}
	r.answerFromBrowser("app-yes", &d, "deploy", "")
	git(t, r.wt, "commit", "--allow-empty", "-qm", "new commit same migration")
	in["commit"] = git(t, r.wt, "rev-parse", "HEAD")
	if got, code = r.command(in, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("same content: %d %v", code, got)
	}
	write(t, r.wt+"/"+migration, "DROP TABLE important;\n")
	git(t, r.wt, "add", migration)
	git(t, r.wt, "commit", "-qm", "different migration")
	in["commit"] = git(t, r.wt, "rev-parse", "HEAD")
	if got, code = r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
		t.Fatalf("changed content: %d %v", code, got)
	}
}

const stagingGuide = "## Staging\n- **Deploys:** app\n- **Starts when:** workflow\n- **First:** none\n- **Checks before:** tests\n- **Proof:** healthy commit\n- **In autonomous runs:** ask\n"

func (r *pubrig) deployGuide(guide string) string {
	r.t.Helper()
	write(r.t, r.main+"/DEPLOY.md", guide)
	git(r.t, r.main, "add", "DEPLOY.md")
	git(r.t, r.main, "commit", "-qm", "deployment guide")
	git(r.t, r.main, "push", "origin", "main")
	return git(r.t, r.main, "rev-parse", "HEAD")
}

func TestDeployStartRequiresReadyCommit(t *testing.T) {
	for _, remote := range []string{github, "git@gitlab.com:acme/app.git"} {
		t.Run(remote, func(t *testing.T) { testDeployStartRequiresReadyCommit(t, remote) })
	}
}

func TestDeployGitLabPagesAndManualChecks(t *testing.T) {
	for _, tc := range []struct {
		fault, detail string
		exit          contract.ExitCode
	}{
		{"gitlab-two-green-pages", "", contract.ExitOK},
		{"gitlab-optional-manual", "", contract.ExitOK},
		{"gitlab-manual", "release-approval", contract.ExitWaiting},
		{"gitlab-optional-failed", "", contract.ExitWaiting},
		{"gitlab-overflow", "20 pages", contract.ExitWaiting},
	} {
		t.Run(tc.fault, func(t *testing.T) {
			r := mergeFixture(t, "git@gitlab.com:acme/app.git", stagingGuide)
			req := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": r.head, "live": "none", "job": fjob,
				"op": "ask", "kind": "permission", "choice": "deploy"}
			if got, code := r.command(req, "deploy-log"); code != contract.ExitOK {
				t.Fatalf("authorize: %d %v", code, got)
			}
			r.fault(tc.fault)
			req["op"] = "started"
			got, code := r.command(req, "deploy-log")
			if code != tc.exit || !strings.Contains(fmt.Sprint(got["error"]), tc.detail) {
				t.Fatalf("exact commit deploy checks: %d %v", code, got)
			}
			if strings.Contains(r.calls(), "pipeline_id=") {
				t.Fatal("deploy skipped statuses outside the request pipeline")
			}
		})
	}
}

func TestDeployNoCIRequiresCommittedNone(t *testing.T) {
	for _, remote := range []string{github, "git@gitlab.com:acme/app.git"} {
		for _, committedNone := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/committed=%t", remote, committedNone), func(t *testing.T) {
				noCI := strings.Replace(stagingGuide, "Checks before:** tests", "Checks before:** none", 1)
				guide := stagingGuide
				if committedNone {
					guide = noCI
				}
				r := mergeFixture(t, remote, guide)
				write(t, r.main+"/DEPLOY.md", noCI) // An uncommitted declaration is not authorization.
				req := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": r.head, "live": "none", "job": fjob}
				req["op"], req["kind"], req["choice"] = "ask", "permission", "deploy"
				if got, code := r.command(req, "deploy-log"); code != contract.ExitOK {
					t.Fatalf("authorize: %d %v", code, got)
				}
				req["op"] = "started"
				clear := r.fault("no-exact-checks")
				if got, code := r.command(req, "deploy-log"); code != contract.ExitWaiting {
					t.Fatalf("visible request checks cannot be waived: %d %v", code, got)
				}
				clear()
				r.fault("no-checks")
				got, code := r.command(req, "deploy-log")
				if committedNone {
					if code != contract.ExitOK {
						t.Fatalf("committed none should permit a no-CI deploy: %d %v", code, got)
					}
					r.setPublicationTime(time.Now().Add(-6 * time.Minute))
					if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitOK {
						t.Fatalf("committed none should permit the deploying merge: %d %v", code, got)
					}
				} else if code != contract.ExitWaiting || !strings.Contains(fmt.Sprint(got["error"]), "Checks before") {
					t.Fatalf("wait should explain the committed none option: %d %v", code, got)
				}
			})
		}
	}
}

func TestDeployAnswerStoreExpiresGrantsButNotHolds(t *testing.T) {
	r := newPublish(t, github)
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-8 * 24 * time.Hour)
	c := consents{}
	for _, a := range []deployAnswer{
		{deployQuestion: deployQuestion{ID: "old-yes", Environment: "staging"}, Choice: "deploy", At: old},
		{deployQuestion: deployQuestion{ID: "old-hold", Environment: "production"}, Choice: "hold", At: old},
		{deployQuestion: deployQuestion{ID: "recent", Environment: "canary"}, Choice: "deploy", At: time.Now()},
		{deployQuestion: deployQuestion{ID: "recent", Environment: "canary"}, Choice: "hold", At: time.Now()},
	} {
		c.recordDeployAnswer(a)
	}
	if err := f.writeConsent(c); err != nil {
		t.Fatal(err)
	}
	got, err := f.readConsent()
	if err != nil || len(got.Answers) != 2 || got.Answers[0].ID != "old-hold" || got.Answers[1].Choice != "hold" {
		t.Errorf("prune only expired or superseded answers: %+v, %v", got.Answers, err)
	}
}

func TestDeployLandedWithoutChecksRequiresPassingMergedRequest(t *testing.T) {
	for _, remote := range []string{github, "git@gitlab.com:acme/app.git"} {
		t.Run(remote, func(t *testing.T) {
			guide := strings.Replace(stagingGuide, "Checks before:** tests", "Checks before:** none", 1)
			r := mergeFixture(t, remote, guide)
			git(t, r.wt, "commit", "--allow-empty", "-qm", "landed revision")
			landed := git(t, r.wt, "rev-parse", "HEAD")
			file := filepath.Join(r.forge, "requests.json")
			raw, err := os.ReadFile(file)
			var requests []fakeRequest
			if err != nil || json.Unmarshal(raw, &requests) != nil || len(requests) != 1 {
				t.Fatal("missing fake request", err)
			}
			requests[0].MergeSHA = landed
			raw, _ = json.Marshal(requests)
			write(t, file, string(raw))
			r.fault("landed-no-checks")
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			base, to, err := f.deploySource(ctx, true)
			if err != nil {
				t.Fatal(err)
			}
			req := deployInput{Environment: "staging", Commit: landed, Job: fjob}
			committed := f.guideAt(base)
			for _, fault := range []string{"association-empty", "association-unreadable", "association-cutoff"} {
				clear := r.fault(fault)
				err := f.deployReady(ctx, to, committed, req)
				clear()
				if err == nil || !strings.Contains(err.Error(), "associated") {
					t.Errorf("%s: expected association proof to block: %v", fault, err)
				}
			}
			for _, fault := range []string{"check-failed", "check-pending", "wrong-check-head", "review-rate-limit", "hidden-failure", "no-checks", ""} {
				clear := func() {}
				if fault != "" {
					clear = r.fault(fault)
				}
				err := f.deployReady(ctx, to, committed, req)
				clear()
				want := fault == "" || fault == "no-checks"
				if (err == nil) != want || err != nil && !strings.Contains(err.Error(), "request") {
					t.Errorf("%s: landed no-CI readiness: %v", fault, err)
				}
			}
			if err := f.deployReady(ctx, to, parseDeployGuide(stagingGuide), req); err == nil {
				t.Error("passing request checks must not replace landed checks without committed none")
			}
			clear := r.fault("wrong-landed-sha")
			if err := f.deployReady(ctx, to, committed, req); err == nil || !strings.Contains(err.Error(), "landed commit") {
				t.Errorf("wrong merge result was not identified: %v", err)
			}
			clear()
			requests[0].SHA = strings.Repeat("b", len(r.head))
			raw, _ = json.Marshal(requests)
			write(t, file, string(raw))
			if err := f.deployReady(ctx, to, committed, req); err == nil || !strings.Contains(err.Error(), "approved SHA") {
				t.Errorf("wrong approved head was not identified: %v", err)
			}
			requests[0].SHA, requests[0].MergeSHA = r.head, r.head
			raw, _ = json.Marshal(requests)
			write(t, file, string(raw))
			r.fault("association-empty")
			req.Commit = r.head
			if err := f.deployReady(ctx, to, committed, req); err == nil || !strings.Contains(err.Error(), "associated") {
				t.Errorf("fast-forward landing with passing exact checks lacked association proof: %v", err)
			}
		})
	}
}

func TestDeployNoChecksWithoutRequestRequiresRecordedLocalLanding(t *testing.T) {
	r := mergeFixture(t, github)
	guide := parseDeployGuide(strings.Replace(stagingGuide, "Checks before:** tests", "Checks before:** none", 1))
	git(t, r.wt, "push", "origin", "HEAD:main")
	landed := r.head
	j := r.job()
	if _, err := r.store().UpdateJob(j.ID, j.Revision, func(j *state.Job) error {
		delete(j.Factory, publicationKey)
		j.Factory["mergeSha"], _ = json.Marshal(landed)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	r.fault("no-checks")
	r.fault("association-empty")
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	_, to, err := f.deploySource(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	req := deployInput{Job: fjob, Environment: "staging", Commit: landed}
	if err := f.deployReady(ctx, to, guide, req); err != nil {
		t.Fatalf("recorded local landing: %v", err)
	}
	req.Commit = strings.Repeat("b", len(landed))
	if err := f.deployReady(ctx, to, guide, req); err == nil {
		t.Fatal("accepted unrelated commit as a local landing")
	}
}

func TestDeployExpiredUnansweredAppQuestionIsReissuedUnlessOpen(t *testing.T) {
	for _, open := range []bool{false, true} {
		t.Run(fmt.Sprint(open), func(t *testing.T) {
			r := mergeFixture(t, github, stagingGuide)
			req := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "job": fjob,
				"environment": "staging", "commit": r.head}
			ask := func() string {
				t.Helper()
				out, code := r.command(req, "deploy-log")
				if d, ok := out["decision"].(map[string]any); code == contract.ExitOK && ok && d["decisionID"] != nil {
					return fmt.Sprint(d["decisionID"])
				}
				t.Fatalf("ask: %d %v", code, out)
				return ""
			}
			first := ask()
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			c, err := f.readConsent()
			if err != nil || len(c.Answers) != 1 {
				t.Fatalf("first answer record: %v", err)
			}
			old := time.Now().Add(-8 * 24 * time.Hour)
			c.Answers[0].At = old
			if open {
				c.Deploys = []deployEntry{{ID: "open", Job: fjob, Environment: "staging", Commit: r.head, Started: time.Now()}}
			}
			j := r.job()
			if _, err := r.store().UpdateJob(j.ID, j.Revision, func(j *state.Job) error {
				list := readDecisions(*j)
				for i := range list {
					if list[i].DecisionID == first {
						list[i].PublishedAt = old.Format(time.RFC3339)
					}
				}
				writeDecisions(j, list)
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if err := f.writeConsent(c); err != nil {
				t.Fatal(err)
			}
			saved, err := f.readConsent()
			if err != nil || (len(saved.Answers) != 0) != open {
				t.Errorf("unanswered link retention: %d %v", len(saved.Answers), err)
			}
			if second := ask(); (second == first) != open {
				t.Errorf("wrong decision reuse: %s -> %s", first, second)
			}
		})
	}
}

func TestDeployConsentPressureAcrossWrites(t *testing.T) {
	r := mergeFixture(t, github, stagingGuide)
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	release, err := f.holdPublish()
	if err != nil {
		t.Fatal(err)
	}
	release()
	p, err := f.consentPath()
	if err != nil {
		t.Fatal(err)
	}
	for _, fill := range []string{"log", "permissions", "restrictions", "all"} {
		for _, op := range []string{"hold", "withdraw", "yes", "started", "verified"} {
			t.Run(fill+"/"+op, func(t *testing.T) {
				now := time.Now().UTC()
				old := now.Add(-time.Minute)
				c := consents{
					HoldAllSince: old.Add(-time.Minute),
					Deploys: []deployEntry{
						{ID: "old-result", Environment: "production", Commit: "old", Result: "verified", Started: old},
						{ID: "last-verified", Environment: "production", Commit: "good", Result: "verified", Started: old},
						{ID: "failure", Environment: "production", Commit: "bad", Result: "failed", Started: old},
						{ID: "open-restore", Environment: "production", Commit: "good", Restore: true, After: "failure", Started: old},
						{ID: "verify", Environment: "canary", Commit: r.head, Started: old},
					},
					Answers: []deployAnswer{
						{deployQuestion: deployQuestion{ID: "old-grant", Kind: "permission", Environment: "old"}, Choice: "deploy", At: old},
						{deployQuestion: deployQuestion{ID: "existing-hold", Kind: "permission", Environment: "blocked"}, Choice: "hold", At: old},
					},
				}
				if op == "withdraw" {
					c.Run = &autonomousRun{ID: "run", Store: f.runStore(), Session: runSessionID(), StartedAt: old,
						Until: now.Add(time.Hour), Allow: []string{"staging"}, Withdrawn: map[string]time.Time{"old-withdrawal": old}}
				}
				if op == "started" {
					c.Answers = append(c.Answers, deployAnswer{deployQuestion: deployQuestion{ID: "start-yes",
						Kind: "permission", Environment: "staging"}, Commit: r.head, Choice: "deploy", At: now})
				}
				raw, _ := json.Marshal(c)
				padding := (maxConsentBytes - len(raw) - 128)
				if fill == "all" {
					padding /= 3
				}
				if fill == "log" || fill == "all" {
					c.Deploys[0].Evidence = strings.Repeat("x", padding)
				}
				if fill == "permissions" || fill == "all" {
					c.Answers[0].Words = strings.Repeat("x", padding)
				}
				if fill == "restrictions" || fill == "all" {
					c.Answers[1].Words = strings.Repeat("x", padding)
				}
				raw, _ = json.Marshal(c)
				if err := writePrivate(filepath.Dir(p), p, raw); err != nil {
					t.Fatal(err)
				}
				note := strings.Repeat("x", 2048)
				req := map[string]any{"schemaVersion": 1, "op": op, "environment": "staging",
					"commit": r.head, "live": "none", "job": fjob, "request": note}
				args := []string{"deploy-log"}
				switch op {
				case "hold", "yes":
					delete(req, "job")
					req["op"], req["kind"], req["choice"] = "ask", "permission", "hold"
					if op == "yes" {
						req["choice"] = "deploy"
					}
				case "withdraw":
					args = []string{"autonomous", "on"}
					req = map[string]any{"schemaVersion": 1, "request": note, "until": now.Add(time.Hour)}
				case "verified":
					req["id"], req["evidence"] = "verify", note
				}
				if got, code := r.command(req, args...); code != contract.ExitOK {
					t.Errorf("write got stuck: %d %v %v", code, got["code"], got["error"])
				}
				saved, err := f.readConsent()
				if err != nil {
					t.Fatal(err)
				}
				for _, id := range []string{"open-restore", "failure", "last-verified", "verify"} {
					if !slices.ContainsFunc(saved.Deploys, func(d deployEntry) bool { return d.ID == id }) {
						t.Errorf("lost protected log entry %s", id)
					}
				}
				if !slices.ContainsFunc(saved.Answers, func(a deployAnswer) bool { return a.ID == "existing-hold" }) {
					t.Error("lost existing hold")
				}
				if fill == "log" || fill == "all" {
					if slices.ContainsFunc(saved.Deploys, func(d deployEntry) bool { return d.ID == "old-result" }) ||
						!saved.PrunedVerified["production"] || !slices.ContainsFunc(saved.Answers, func(a deployAnswer) bool { return a.ID == "old-grant" }) {
						t.Error("did not trim old history before evicting permissions")
					}
				}
				if op == "withdraw" && (saved.Run == nil || saved.Run.Withdrawn["staging"].IsZero() || saved.Run.Withdrawn["old-withdrawal"].IsZero()) {
					t.Error("lost a withdrawal")
				}
				want := op == "yes" || op == "started"
				if f.deployAllowed(saved, deployInput{Environment: "staging", Commit: r.head}, false) != want {
					t.Error("authorization changed beyond the requested write")
				}
			})
		}
	}
}

func TestDeployConsentProtectedOverflowReadableAndScopesStayBounded(t *testing.T) {
	r := mergeFixture(t, github, stagingGuide)
	t.Setenv("OPENCODE_SESSION_ID", "ses_scope")
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	c := consents{
		Run: &autonomousRun{ID: strings.Repeat("a", 32), Store: f.runStore(), Session: runSessionID(),
			StartedAt: now, Until: now.Add(time.Hour), Allow: []string{"staging", "merge"}},
		Deploys: []deployEntry{{ID: "open", Environment: "production", Commit: r.head, Session: "ses_1", Started: now}},
	}
	for i := range 33 {
		env := fmt.Sprintf("protected-%d", i)
		c.recordDeployAnswer(deployAnswer{deployQuestion: deployQuestion{ID: env, Environment: env, Kind: "permission"},
			Choice: "hold", At: now, Words: strings.Repeat("x", 64<<10)})
	}
	for i := range 8 {
		c.recordDeployAnswer(deployAnswer{deployQuestion: deployQuestion{ID: fmt.Sprint(i), Environment: "production", Kind: "permission"},
			Commit: fmt.Sprint(i), Run: fmt.Sprint(i), Choice: "hold", At: now.Add(time.Duration(i) * time.Nanosecond)})
	}
	if err := f.writeConsent(c); err != nil {
		t.Fatal(err)
	}
	p, _ := f.consentPath()
	if info, err := os.Stat(p); err != nil || info.Size() <= maxConsentBytes {
		t.Fatalf("fixture did not exceed the compaction target: %v", err)
	}
	if run, err := f.deliveryRun(); err != nil || run == nil || run.Session != "ses_scope" {
		t.Fatalf("answer delivery could not read overflow: %+v %v", run, err)
	}
	if view, err := ReadFactory(r.main, r.storeDir); err != nil || len(view.Jobs) != 1 {
		t.Fatalf("App view could not read the project: %v", err)
	}
	if gate := r.gate("deploy", "vercel deploy", r.head); gate.Decision == gateAllow || !strings.Contains(gate.Next, "needs permission") {
		t.Fatalf("plugin engine gate lost the stored hold: %+v", gate)
	}
	toggle := func(allow []string) {
		t.Helper()
		if out, code := r.command(map[string]any{"schemaVersion": 1, "request": "Update scope",
			"until": now.Add(time.Hour), "allow": allow}, "autonomous", "on"); code != contract.ExitOK {
			t.Fatalf("overflow update: %d %v", code, out["error"])
		}
	}
	toggle(nil)
	first, err := f.readConsent()
	if err != nil || first.Run.Withdrawn["staging"].IsZero() {
		t.Fatalf("first withdrawal: %v", err)
	}
	toggle([]string{"staging"})
	toggle(nil)
	saved, err := f.readConsent()
	if err != nil || len(saved.Run.Withdrawn) != len(first.Run.Withdrawn) || !saved.Run.Withdrawn["staging"].After(first.Run.Withdrawn["staging"]) {
		t.Fatalf("withdrawals did not replace the older value: %v", err)
	}
	production := 0
	for _, a := range saved.Answers {
		if a.Environment == "production" {
			production++
			if a.ID != "7" || a.Choice != "hold" {
				t.Errorf("retained a superseded hold: %s", a.ID)
			}
		}
	}
	if production != 1 {
		t.Errorf("retained %d holds for the same environment and kind", production)
	}
}

func TestDeployFullStoreSavesHoldAndWithdrawal(t *testing.T) {
	for _, action := range []string{"hold", "withdraw", "holds only"} {
		t.Run(action, func(t *testing.T) {
			r := mergeFixture(t, github, stagingGuide)
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			now := time.Now().UTC()
			c := consents{Deploys: []deployEntry{{ID: "started", Environment: "staging", Commit: r.head, Session: "ses_1", Started: now}}}
			if action == "withdraw" {
				c.Run = &autonomousRun{ID: "run", Store: f.runStore(), Session: runSessionID(), StartedAt: now, Until: now.Add(time.Hour), Allow: []string{"staging"}}
			}
			for i, id := range []string{"oldest", "newer"} {
				choice := "deploy"
				if action == "holds only" {
					choice = "hold"
				}
				c.recordDeployAnswer(deployAnswer{deployQuestion: deployQuestion{ID: id, Environment: id, Kind: "permission"},
					Choice: choice, At: now.Add(time.Duration(i-2) * time.Minute)})
			}
			raw, _ := json.Marshal(c)
			c.Answers[0].Words = strings.Repeat("x", maxConsentBytes-len(raw)-512)
			if err := f.writeConsent(c); err != nil {
				t.Fatal(err)
			}
			words := strings.Repeat("x", 2048)
			if action != "withdraw" {
				if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission",
					"environment": "staging", "commit": r.head, "choice": "hold", "words": words}, "deploy-log"); code != contract.ExitOK {
					t.Errorf("save hold: %d %v", code, got["code"])
				}
			} else if got, code := r.command(map[string]any{"schemaVersion": 1, "request": words, "until": now.Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
				t.Errorf("save withdrawal: %d %v %v", code, got["code"], got["error"])
			}
			got, err := f.readConsent()
			if action == "holds only" {
				if err != nil || !got.HoldAllSince.IsZero() || len(got.Deploys) != 1 || len(got.Answers) != 3 {
					t.Errorf("the scoped holds and log must remain intact: %v", err)
				}
			} else if err != nil || len(got.Answers) == 0 || got.Answers[0].ID != "newer" {
				t.Errorf("oldest grant was not evicted first: %v", err)
			}
			if gate := r.gate("deploy", "vercel deploy", r.head); gate.Decision == gateAllow {
				t.Error("the deployment remained authorized")
			}
		})
	}
}

func testDeployStartRequiresReadyCommit(t *testing.T, remote string) {
	t.Helper()
	r := mergeFixture(t, remote)
	r.deployGuide(stagingGuide)
	in := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": r.head, "live": "none", "op": "ask",
		"kind": "unmerged", "choice": "deploy", "words": "Yes, deploy this exact unmerged commit to staging."}
	if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("unmerged answer: %d %v", code, got)
	}
	in["op"], in["request"] = "started", "Deploy this to staging."
	faults := []string{"check-failed", "optional-failed", "check-pending", "no-checks", "objection", "wrong-check-head",
		"no-login", "hidden-failure", "second-page", "bad-check-json", "review-rate-limit", "check-timeout"}
	for _, fault := range faults {
		clear := r.fault(fault)
		prevTimeout := publishTimeout
		if fault == "check-timeout" {
			publishTimeout = 700 * time.Millisecond
		}
		got, code := r.command(in, "deploy-log")
		publishTimeout = prevTimeout
		clear()
		if code != contract.ExitWaiting || got["id"] != nil {
			t.Fatalf("expected wait for %s: %d %v", fault, code, got)
		}
	}
	if got, code := r.command(in, "deploy-log"); code != contract.ExitOK || got["id"] == nil {
		t.Fatalf("ready commit did not start: %d %v", code, got)
	}
}

func TestDeployForgeTextStaysData(t *testing.T) {
	payload := "--flag 'single' \"double\" $(printf must-not-run)\nsecond line"
	for _, remote := range []string{github, "git@gitlab.com:acme/app.git"} {
		t.Run(remote, func(t *testing.T) {
			r := mergeFixture(t, remote)
			r.deployGuide(stagingGuide)
			git(t, r.main, "commit", "--allow-empty", "-qm", payload)
			git(t, r.main, "push", "origin", "main")
			sha := git(t, r.main, "rev-parse", "HEAD")
			q := r.requests()[0]
			q.Title, q.Body, q.Head, q.SHA, q.MergeSHA = payload, payload, payload, sha, sha
			r.seed(q)
			in := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "environment": "staging", "commit": sha, "choice": "deploy"}
			if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
				t.Fatalf("permit: %d %v", code, got)
			}
			in["op"], in["live"] = "started", "none"
			if got, code := r.command(in, "deploy-log"); code != contract.ExitOK || strings.Contains(r.calls(), "must-not-run") {
				t.Fatalf("forge text did not stay data: %d %v", code, got)
			}
		})
	}
}

func TestDeployRespectsMergedGitLabObjection(t *testing.T) {
	for _, landed := range []bool{false, true} {
		r := mergeFixture(t, "git@gitlab.com:acme/app.git")
		base := r.deployGuide(stagingGuide)
		sha := r.head
		if landed {
			sha = base
		}
		q := r.requests()[0]
		q.MergeSHA = sha
		r.seed(q)
		in := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": sha, "live": "none", "op": "ask",
			"kind": "unmerged", "choice": "deploy", "words": "Yes, deploy this exact commit."}
		if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
			t.Fatalf("answer: %d %v", code, got)
		}
		in["op"], in["request"] = "started", "Deploy to staging."
		clear := r.fault("objection")
		got, code := r.command(in, "deploy-log")
		clear()
		if code != contract.ExitWaiting || got["id"] != nil {
			t.Errorf("landed=%v: merged objection did not stop deploy: %d %v", landed, code, got)
			continue
		}
		if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
			t.Errorf("landed=%v: merely closed approval did not allow deploy: %d %v", landed, code, got)
		}
	}
}

func TestDeployExplicitChoiceRequired(t *testing.T) {
	r := newPublish(t, github)
	base := r.deployGuide(stagingGuide)
	in := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": base, "live": "none",
		"op": "started", "request": "Yes, deploy now."}
	if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
		t.Fatalf("prose request authorized a deploy: %d %v", code, got)
	}
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy to staging", "allow": []string{"staging"},
		"until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
		t.Fatalf("on: %d %v", code, got)
	}
	in["op"], in["kind"], in["words"] = "ask", "permission", "No, hold it until tomorrow."
	if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("record: %d %v", code, got)
	}
	in["op"] = "started"
	if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired || got["questions"] == nil {
		t.Fatalf("free text let deploy through: %d %v", code, got)
	}
	got, code := r.command(nil, "autonomous", "status")
	raw, _ := json.Marshal(got["confirmations"])
	if code != contract.ExitOK || !bytes.Contains(raw, []byte(`"choices":[{"id":"deploy"`)) {
		t.Fatalf("open question did not offer choices: %d %s", code, raw)
	}
}

func TestDeployLogRejectsCredentialFields(t *testing.T) {
	r := newPublish(t, github)
	const token = "ghp_notarealcredential0123456789"
	for _, field := range []string{"evidence", "cause", "what", "words", "request"} {
		in := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "environment": "staging",
			"commit": r.head, "words": "Yes.", field: token}
		got, code := r.command(in, "deploy-log")
		raw, _ := json.Marshal(got)
		if code != contract.ExitRefused || bytes.Contains(raw, []byte(token)) || !bytes.Contains(raw, []byte(field)) {
			t.Errorf("%s: accepted or disclosed credential, code=%d", field, code)
		}
	}
	got, code := r.command(map[string]any{"schemaVersion": 1, "op": "check", "environment": "staging", "commit": r.head,
		"live": "none", "cleared": []deployClear{{Items: []string{"change.sql"}, Why: token}}}, "deploy-log")
	raw, _ := json.Marshal(got)
	if code != contract.ExitRefused || bytes.Contains(raw, []byte(token)) || !bytes.Contains(raw, []byte("why")) {
		t.Errorf("nested credential must be refused by field without echoing it, code=%d", code)
	}
}

func TestDeployAuthorizationAcrossCallers(t *testing.T) {
	for _, tc := range []struct {
		name                                                string
		hold, withdraw, renew, off, expired, anonymous, red bool
		want                                                bool
	}{
		{name: "yes", want: true},
		{name: "hold", hold: true},
		{name: "withdrawal", withdraw: true},
		{name: "newer yes", hold: true, withdraw: true, renew: true, want: true},
		{name: "withdrawn after off", withdraw: true, off: true},
		{name: "withdrawn after expiry", withdraw: true, expired: true},
		{name: "off", off: true},
		{name: "expiry", expired: true},
		{name: "anonymous withdrawal", withdraw: true, anonymous: true},
		{name: "anonymous extension keeps hold", hold: true, anonymous: true},
		{name: "newly red checks", red: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, key := range sessionVariables {
				t.Setenv(key, "")
			}
			if !tc.anonymous {
				t.Setenv("OPENCODE_SESSION_ID", "ses_1")
			}
			r := mergeFixture(t, github, stagingGuide)
			on := func(allow ...string) map[string]any {
				t.Helper()
				got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy staging",
					"until": time.Now().Add(time.Hour), "allow": allow}, "autonomous", "on")
				if code != contract.ExitOK {
					t.Fatalf("on: %d %v", code, got)
				}
				return got
			}
			first := on("staging")
			req := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": r.head,
				"job": fjob, "live": "none", "op": "started"}
			started, code := r.command(req, "deploy-log")
			if code != contract.ExitOK {
				t.Fatalf("initial start: %d %v", code, started)
			}
			choose := func(choice, commit string) {
				t.Helper()
				if ans, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission",
					"environment": "staging", "commit": commit, "choice": choice}, "deploy-log"); code != contract.ExitOK {
					t.Fatalf("%s: %d %v", choice, code, ans)
				}
			}
			if tc.hold {
				choose("hold", git(t, r.main, "rev-parse", "HEAD"))
			}
			if tc.withdraw {
				if second := on(); second["startedAt"] != first["startedAt"] {
					t.Errorf("extension changed the start: %v -> %v", first["startedAt"], second["startedAt"])
				}
			} else if tc.anonymous {
				if second := on("staging"); second["startedAt"] != first["startedAt"] {
					t.Errorf("anonymous extension changed the start")
				}
			}
			if tc.renew {
				choose("deploy", r.head)
			}
			if tc.off {
				if got, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
					t.Fatalf("off: %d %v", code, got)
				}
			}
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			c, err := f.readConsent()
			if err != nil {
				t.Fatal(err)
			}
			save := func(c consents) {
				t.Helper()
				if err := f.writeConsent(c); err != nil {
					t.Fatal(err)
				}
			}
			if tc.expired {
				c.Run.Until = time.Now().Add(-time.Second)
				save(c)
			}
			if tc.red {
				r.fault("hidden-failure")
			}
			if got := r.gate("deploy", "vercel deploy", r.head); (got.Decision == gateAllow) != (tc.want || tc.red) {
				t.Errorf("offline gate: %+v", got)
			}
			got, code := r.command(nil, "autonomous", "status")
			deploys, _ := got["deploys"].([]any)
			if code != contract.ExitOK || len(deploys) != 1 || deploys[0].(map[string]any)["ready"] != tc.want {
				t.Errorf("status: %d %v", code, deploys)
			}
			deploy := c.Deploys[0]
			c.Deploys = nil
			save(c)
			if got, code := r.command(req, "deploy-log"); (code == contract.ExitOK) != tc.want {
				t.Errorf("start: %d %v", code, got)
			}
			failed := deploy
			failed.Result, failed.Cause, failed.Health = "failed", "timeout", "ok"
			c.Deploys = []deployEntry{failed}
			save(c)
			req["after"], req["retry"] = failed.ID, "Transient error resolved."
			if got, code := r.command(req, "deploy-log"); (code == contract.ExitOK) != tc.want {
				t.Errorf("retry: %d %v", code, got)
			}
			c.Deploys = []deployEntry{deploy}
			save(c)
			if got, code := r.command(nil, "merge", fjob, "--yes", r.head); (code == contract.ExitOK) != tc.want {
				t.Errorf("merge: %d %v", code, got)
			}
		})
	}
}

func TestDeploymentRepairAcrossCommits(t *testing.T) {
	for _, tc := range []struct {
		name                                            string
		off, hold, oldYes, renew, restore, want, finish bool
	}{
		{name: "fix stopped after off", off: true},
		{name: "hold stops a different fix", hold: true},
		{name: "hold supersedes earlier exact yes for a different fix", off: true, hold: true, oldYes: true},
		{name: "new yes permits fix", off: true, hold: true, renew: true, want: true},
		{name: "restore after off", off: true, restore: true, want: true},
		{name: "hold stops restore", off: true, hold: true, restore: true},
		{name: "finish an already started restore after off", restore: true, want: true, finish: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("OPENCODE_SESSION_ID", "ses_1")
			r := newPublish(t, github)
			git(t, r.main, "remote", "set-url", "origin", r.bare)
			good := r.deployGuide(stagingGuide + "- **If it fails:** restore the last verified version\n")
			git(t, r.main, "commit", "--allow-empty", "-qm", "failed change")
			bad := git(t, r.main, "rev-parse", "HEAD")
			git(t, r.main, "commit", "--allow-empty", "-qm", "fix")
			fix := git(t, r.main, "rev-parse", "HEAD")
			git(t, r.main, "push", "origin", "main")
			if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy staging",
				"until": time.Now().Add(time.Hour), "allow": []string{"staging"}}, "autonomous", "on"); code != contract.ExitOK {
				t.Fatalf("on: %d %v", code, got)
			}
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			c, err := f.readConsent()
			if err != nil {
				t.Fatal(err)
			}
			c.Deploys = []deployEntry{
				{ID: "good", Environment: "staging", Commit: good, Started: time.Now().Add(-time.Minute), Result: "verified"},
				{ID: "bad", Environment: "staging", Commit: bad, Started: time.Now(), Result: "failed",
					Run: c.Run.StartedAt.Format(time.RFC3339Nano), Cause: "service failure", Health: "degraded"},
			}
			if err := f.writeConsent(c); err != nil {
				t.Fatal(err)
			}
			choice := func(decision, commit string) {
				t.Helper()
				if ans, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission",
					"environment": "staging", "choice": decision, "commit": commit}, "deploy-log"); code != contract.ExitOK {
					t.Fatalf("%s: %d %v", decision, code, ans)
				}
			}
			if tc.oldYes {
				choice("deploy", fix)
			}
			if tc.hold {
				choice("hold", bad)
			}
			if tc.off {
				if got, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
					t.Fatalf("off: %d %v", code, got)
				}
			}
			if tc.renew {
				choice("deploy", fix)
			}
			target := fix
			if tc.restore {
				target = good
			}
			req := map[string]any{"schemaVersion": 1, "op": "started", "environment": "staging",
				"commit": target, "after": "bad", "restore": tc.restore, "live": bad}
			got, code := r.command(req, "deploy-log")
			if (code == contract.ExitOK) != tc.want || tc.hold && tc.restore && got["live"] != bad {
				t.Fatalf("repair: %d %v", code, got)
			}
			if tc.want {
				if again, code := r.command(req, "deploy-log"); code != contract.ExitOK || again["alreadyStarted"] != true || again["id"] != got["id"] {
					t.Fatalf("repair replay: %d %v", code, again)
				}
				saved, err := f.readConsent()
				if err != nil || len(saved.Deploys) != 3 || saved.Deploys[2].Attempts != map[bool]int{false: 1, true: 0}[tc.restore] {
					t.Fatalf("repair replay changed attempt count: %v", err)
				}
			}
			if tc.finish {
				if got, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
					t.Fatalf("off: %d %v", code, got)
				}
				if gate := r.gate("deploy", "vercel deploy", good); gate.Decision != gateAllow {
					t.Errorf("started restore should finish after off: %+v", gate)
				}
				choice("hold", bad)
				if gate := r.gate("deploy", "vercel deploy", good); gate.Decision == gateAllow {
					t.Errorf("hold should stop the restore: %+v", gate)
				}
			}
		})
	}
}

func TestDeployRetainsHoldAfterUnrelatedAnswers(t *testing.T) {
	r := newPublish(t, github)
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	c := consents{Deploys: []deployEntry{{ID: "started", Environment: "staging", Commit: r.head, Session: "ses_1", Started: now}}}
	c.recordDeployAnswer(deployAnswer{deployQuestion: deployQuestion{ID: "staging-hold", Environment: "staging", Kind: "permission"},
		Commit: r.head, Choice: "hold", At: now})
	for i := range 51 {
		env := fmt.Sprintf("other-%d", i)
		c.recordDeployAnswer(deployAnswer{deployQuestion: deployQuestion{ID: env, Environment: env, Kind: "permission"},
			Commit: r.head, Choice: "deploy", At: now.Add(time.Duration(i+1) * time.Second)})
	}
	if err := f.writeConsent(c); err != nil {
		t.Fatal(err)
	}
	if gate := r.gate("deploy", "vercel deploy", r.head); gate.Decision == gateAllow {
		t.Errorf("unrelated answers erased a hold: %+v", gate)
	}
}

func TestDeploySlowGitDoesNotAuthorize(t *testing.T) {
	for _, action := range []string{"merge", "start", "permission", "already merged"} {
		t.Run(action, func(t *testing.T) {
			r := mergeFixture(t, github)
			realGit, err := exec.LookPath("git")
			if err != nil {
				t.Fatal(err)
			}
			req := deployInput{SchemaVersion: 1, Op: "ask", Environment: "staging", Commit: r.head,
				Kind: "data", Items: []string{"db.sql"}, Choice: "deploy"}
			// The stand-in delays only the read needed by this operation.
			pattern := `*" ls-tree "*" DEPLOY.md")`
			switch action {
			case "start":
				req.Op, req.Live = "started", "none"
				pattern = `*" rev-parse "*"^{commit}")`
			case "permission":
				pattern = `*" ls-tree "*" db.sql")`
			case "already merged":
				pattern = `*" rev-parse "*"^{tree}")`
			}
			shim := filepath.Join(r.bin, "git")
			script(t, shim, "case \" $*\" in "+pattern+" exec sleep 3;; esac\nexec '"+realGit+"' \"$@\"\n")
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			f.useGit(ctx, 200*time.Millisecond)
			var out map[string]any
			if action == "merge" || action == "already merged" {
				out, err = f.merge(ctx, fjob, r.head, "")
			} else {
				repr, _ := json.Marshal(req)
				out, err = f.deployLog(ctx, bytes.NewReader(repr))
			}
			if !errors.Is(err, ErrGitUnavailable) || !strings.Contains(err.Error(), "try again") {
				t.Fatalf("wanted retryable Git timeout: %v %v", out, err)
			}
			hasMerged := action == "already merged"
			if (out["merged"] != nil) != hasMerged || strings.Contains(r.calls(), `"PUT"`) != hasMerged || out["deploy"] != nil || out["choice"] != nil {
				t.Fatalf("unexpected effect: %v", out)
			}
			c, err := f.readConsent()
			if err != nil || len(c.Deploys) != 0 || action == "permission" && len(c.Answers) != 0 {
				t.Fatalf("recorded on timeout: %+v %v", c, err)
			}
			if hasMerged {
				if err := os.Remove(shim); err != nil {
					t.Fatal(err)
				}
				if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitOK || got["merged"] != r.head ||
					strings.Count(r.calls(), `"PUT"`) != 1 {
					t.Fatalf("retry must only verify: %d %v", code, got)
				}
			}
		})
	}
}

func TestDeployRetryAfterRunEnds(t *testing.T) {
	t.Setenv("OPENCODE_SESSION_ID", "ses_1")
	r := newPublish(t, github)
	git(t, r.main, "remote", "set-url", "origin", r.bare)
	base := r.deployGuide(stagingGuide)
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy to staging", "allow": []string{"staging"},
		"until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
		t.Fatalf("on: %d %v", code, got)
	}
	in := map[string]any{"schemaVersion": 1, "op": "started", "environment": "staging", "commit": base, "live": "none"}
	got, code := r.command(in, "deploy-log")
	if code != contract.ExitOK {
		t.Fatalf("start: %d %v", code, got)
	}
	in["after"], in["retry"] = got["id"], "Worker is healthy again."
	if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "failed", "id": in["after"],
		"evidence": "Worker timed out.", "health": "ok", "cause": "timeout"}, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("failed: %d %v", code, got)
	}
	if got, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
		t.Fatalf("off: %d %v", code, got)
	}
	if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
		t.Fatalf("the run's permission survived off: %d %v", code, got)
	}
	if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "environment": "staging",
		"commit": base, "choice": "deploy"}, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("authorize retry: %d %v", code, got)
	}
	retry, code := r.command(in, "deploy-log")
	if code != contract.ExitOK {
		t.Fatalf("authorized retry: %d %v", code, retry)
	}
	if same, code := r.command(in, "deploy-log"); code != contract.ExitOK || same["id"] != retry["id"] || same["alreadyStarted"] != true {
		t.Fatalf("unchanged retry replay: %d %v", code, same)
	}
	entry, _ := retry["deploy"].(map[string]any)
	if entry["attempts"] != float64(1) || entry["retried"] != true {
		t.Fatalf("unchanged retry must count once: %v", entry)
	}
}

func TestNeverBlocksEarlierChoiceAndRetry(t *testing.T) {
	for _, retry := range []bool{false, true} {
		r := newPublish(t, github)
		git(t, r.main, "remote", "set-url", "origin", r.bare)
		base := r.deployGuide(stagingGuide)
		if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy to staging", "allow": []string{"staging"},
			"until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
			t.Fatalf("on: %d %v", code, got)
		}
		in := map[string]any{"schemaVersion": 1, "op": "ask", "environment": "staging", "commit": base, "live": "none",
			"kind": "permission", "choice": "deploy"}
		if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
			t.Fatalf("earlier yes: %d %v", code, got)
		}
		in["op"] = "started"
		if retry {
			got, code := r.command(in, "deploy-log")
			if code != contract.ExitOK {
				t.Fatalf("start: %d %v", code, got)
			}
			in["after"], in["retry"] = got["id"], "Worker is healthy again."
			if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "failed", "id": in["after"],
				"evidence": "Worker timed out.", "health": "ok", "cause": "timeout"}, "deploy-log"); code != contract.ExitOK {
				t.Fatalf("failed: %d %v", code, got)
			}
		}
		r.deployGuide(strings.ReplaceAll(stagingGuide, "** ask", "** never"))
		if retry {
			if got, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
				t.Fatalf("off: %d %v", code, got)
			}
		}
		if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
			t.Errorf("retry=%v, never was bypassed: %d %v", retry, code, got)
		}
	}
}

func TestDeployRetiresPlannedAnswerAfterExactConfirmation(t *testing.T) {
	r := newPublish(t, github)
	git(t, r.main, "remote", "set-url", "origin", r.bare)
	base := r.deployGuide(stagingGuide)
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy to staging", "allow": []string{"staging"},
		"until": time.Now().Add(time.Hour)}, "autonomous", "on"); code != contract.ExitOK {
		t.Fatalf("on: %d %v", code, got)
	}
	const file = "db/migrations/remove.sql"
	in := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": base, "op": "ask",
		"kind": "data", "items": []string{file}, "what": "Delete obsolete data.", "planned": true, "choice": "deploy", "words": "Yes."}
	asked, code := r.command(in, "deploy-log")
	if code != contract.ExitOK {
		t.Fatalf("planned: %d %v", code, asked)
	}
	id := asked["question"].(map[string]any)["id"].(string)
	write(t, r.main+"/"+file, "DROP TABLE obsolete;\n")
	git(t, r.main, "add", file)
	git(t, r.main, "commit", "-qm", "migration")
	git(t, r.main, "push", "origin", "main")
	in["commit"], in["planned"] = git(t, r.main, "rev-parse", "HEAD"), false
	if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("exact confirmation: %d %v", code, got)
	}
	in["op"], in["live"] = "started", base
	start, code := r.command(in, "deploy-log")
	if code != contract.ExitOK {
		t.Fatalf("start: %d %v", code, start)
	}
	if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "verified", "id": start["id"],
		"evidence": "Healthy."}, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("verify: %d %v", code, got)
	}
	got, code := r.command(nil, "autonomous", "status")
	raw, _ := json.Marshal(got["continuable"])
	if code != contract.ExitOK || bytes.Contains(raw, []byte(id)) {
		t.Fatalf("used planned confirmation still continuable: %d %s", code, raw)
	}
}

func TestDeployPlannedAnswerBoundToFirstContent(t *testing.T) {
	r := newPublish(t, github)
	live := r.deployGuide(stagingGuide)
	git(t, r.wt, "merge", "--no-edit", "main")
	anchor := git(t, r.wt, "rev-parse", "HEAD")
	const migration = "db/migrations/remove.sql"
	ask := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "data", "environment": "staging", "commit": anchor,
		"items": []string{migration}, "what": "Deletes the obsolete table.", "planned": true, "choice": "deploy", "words": "Yes."}
	if got, code := r.command(ask, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("planned answer: %d %v", code, got)
	}
	for i, change := range []struct {
		sql  string
		want contract.ExitCode
	}{
		{"DROP TABLE obsolete;\n", contract.ExitOK},
		{"DROP TABLE obsolete;\n", contract.ExitOK},
		{"DROP TABLE important;\n", contract.ExitDecisionRequired},
	} {
		write(t, r.wt+"/"+migration, change.sql)
		git(t, r.wt, "add", migration)
		git(t, r.wt, "commit", "--allow-empty", "-qm", "migration revision")
		in := map[string]any{"schemaVersion": 1, "op": "check", "environment": "staging", "commit": git(t, r.wt, "rev-parse", "HEAD"), "live": live}
		in["job"] = fjob
		if i == 0 {
			if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
				t.Fatalf("unreviewed content must ask again: %d %v", code, got)
			}
			r.reviewed("planned-migration")
		}
		if got, code := r.command(in, "deploy-log"); code != change.want {
			t.Fatalf("%s: want %d, got %d %v", change.sql, change.want, code, got)
		}
		if i == 2 {
			in["commit"] = git(t, r.wt, "commit-tree", "HEAD^{tree}", "-p", anchor, "-m", "rewritten migration")
			if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
				t.Fatalf("rewritten first content: %d %v", code, got)
			}
			delete(in, "job")
			if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired {
				t.Fatalf("no durable first content record: %d %v", code, got)
			}
		}
	}
}

func TestDeployHoldOverridesRunAllow(t *testing.T) {
	r := newPublish(t, github)
	base := r.deployGuide(stagingGuide)
	if got, code := r.command(map[string]any{"schemaVersion": 1, "request": "Deploy to staging",
		"until": time.Now().Add(time.Hour), "allow": []string{"staging"}}, "autonomous", "on"); code != contract.ExitOK {
		t.Fatalf("on: %d %v", code, got)
	}
	in := map[string]any{"schemaVersion": 1, "environment": "staging", "commit": base, "live": "none", "op": "ask",
		"kind": "permission", "choice": "hold", "words": "Hold it"}
	if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("hold: %d %v", code, got)
	}
	in["op"] = "started"
	if got, code := r.command(in, "deploy-log"); code != contract.ExitDecisionRequired || got["questions"] == nil {
		t.Fatalf("started despite hold: %d %v", code, got)
	}
	in["op"], in["choice"], in["words"] = "ask", "deploy", "Yes, deploy it now."
	if got, code := r.command(in, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("new permission: %d %v", code, got)
	}
	if got, code := r.command(nil, "autonomous", "status"); code != contract.ExitOK || got["continuable"] == nil {
		t.Fatalf("new answer should be continuable: %d %v", code, got)
	}
	in["op"] = "started"
	for _, fault := range []string{"check-failed", "no-checks", "wrong-check-head"} {
		clear := r.fault(fault)
		got, code := r.command(in, "deploy-log")
		clear()
		if code != contract.ExitWaiting || got["id"] != nil {
			t.Fatalf("expected wait for %s without a PR: %d %v", fault, code, got)
		}
	}
	got, code := r.command(in, "deploy-log")
	if code != contract.ExitOK {
		t.Fatalf("new explicit yes should start: %d %v", code, got)
	}
	if done, code := r.command(map[string]any{"schemaVersion": 1, "op": "verified", "id": got["id"],
		"evidence": "Healthy commit."}, "deploy-log"); code != contract.ExitOK {
		t.Fatalf("verify: %d %v", code, done)
	}
	if status, code := r.command(nil, "autonomous", "status"); code != contract.ExitOK || status["continuable"] != nil {
		t.Fatalf("used answer should not be continuable: %d %v", code, status)
	}
}
