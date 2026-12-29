package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestMergeHelpNamesItsFlags(t *testing.T) {
	var out bytes.Buffer
	code := Run(context.Background(), []string{"factory", "merge", "--help"}, strings.NewReader(""), &out)
	var help struct{ Error string }
	if code != contract.ExitFailure || json.Unmarshal(out.Bytes(), &help) != nil ||
		!strings.Contains(help.Error, "factory merge <job> [--yes <commit>] [--anyway <commit>]") {
		t.Fatalf("%d %s", code, &out)
	}
}

func mergeFixture(t *testing.T, remote string, deployments ...string) *pubrig {
	t.Helper()
	r := newPublishJob(t, remote)
	guide := "## Merging\n- **Merging into the default branch deploys to:** none\n"
	if len(deployments) == 1 {
		guide = "## Merging\n- **Merging into the default branch deploys to:** staging\n" + deployments[0]
	}
	write(t, r.main+"/DEPLOY.md", guide)
	git(t, r.main, "add", "DEPLOY.md")
	git(t, r.main, "commit", "-qm", "Guide")
	git(t, r.main, "push", "origin", "main")
	git(t, r.wt, "merge", "--no-edit", "main")
	r.reviewed("guide")
	r.published(r.head)
	return r
}

func TestMergeConsentLatestExactChoice(t *testing.T) {
	for _, env := range []string{"merge", "staging"} {
		t.Run(env, func(t *testing.T) {
			r := mergeFixture(t, github, stagingGuide)
			if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "environment": "staging", "commit": r.head, "choice": "deploy"}, "deploy-log"); code != contract.ExitOK {
				t.Fatalf("permit: %d %v", code, got)
			}
			start := map[string]any{"schemaVersion": 1, "op": "started", "environment": "staging",
				"commit": r.head, "job": fjob, "live": "none", "request": "Deploy after merging."}
			if got, code := r.command(start, "deploy-log"); code != contract.ExitOK {
				t.Fatalf("start: %d %v", code, got)
			}
			if got, code := r.command(map[string]any{"schemaVersion": 1, "op": "ask", "environment": env,
				"commit": r.head, "kind": "permission", "choice": "hold", "words": "Hold it"}, "deploy-log"); code != contract.ExitOK {
				t.Fatalf("hold: %d %v", code, got)
			}
			want := contract.ExitDecisionRequired
			if env == "merge" {
				want = contract.ExitOK
			}
			if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != want {
				t.Fatalf("merge: want %d, got %d %v", want, code, got)
			}
		})
	}
}

func TestMergeGitLabJSONAndFastForward(t *testing.T) {
	for _, fault := range []string{"require-merge-json", "fast-forward-without-sha", "non-fast-forward-without-sha"} {
		t.Run(fault, func(t *testing.T) {
			r := mergeFixture(t, "git@gitlab.com:acme/app.git")
			r.fault(fault)
			got, code := r.command(nil, "merge", fjob, "--yes", r.head)
			if fault == "non-fast-forward-without-sha" {
				if code != contract.ExitRefused || got["merged"] != nil {
					t.Fatalf("unproven GitLab merge: %d %v", code, got)
				}
			} else if code != contract.ExitOK || got["merged"] != r.head {
				t.Fatalf("GitLab merge: %d %v", code, got)
			}
		})
	}
}

func TestMergePinsCommitAndIsIdempotent(t *testing.T) {
	for _, remote := range []string{github, "git@gitlab.com:acme/app.git"} {
		t.Run(remote, func(t *testing.T) {
			r := mergeFixture(t, remote)
			if got, code := r.command(nil, "merge", fjob); code != contract.ExitDecisionRequired {
				t.Fatalf("merge without decision: %d %v", code, got)
			}
			if got, code := r.command(nil, "merge", fjob, "--yes", strings.Repeat("b", 40)); code != contract.ExitRefused {
				t.Fatalf("incorrect SHA: %d %v", code, got)
			}
			r.fault("lost-merge-reply")
			for i := 0; i < 2; i++ {
				got, code := r.command(nil, "merge", fjob, "--yes", r.head)
				if code != contract.ExitOK || got["merged"] == nil {
					t.Fatalf("merge %d: %d %v", i, code, got)
				}
			}
			if base, head := git(t, r.bare, "rev-parse", "main^{tree}"), git(t, r.wt, "rev-parse", "HEAD^{tree}"); base != head {
				t.Fatalf("wrong merged tree: %s != %s", base, head)
			}
			if strings.Count(r.calls(), `"PUT"`) != 1 {
				t.Fatal(r.calls())
			}
		})
	}
}

func TestMergeReadinessAndBitbucket(t *testing.T) {
	r := mergeFixture(t, github)
	for fault, expected := range map[string]contract.ExitCode{
		"draft": contract.ExitWaiting, "check-failed": contract.ExitWaiting,
		"check-pending": contract.ExitWaiting, "no-checks": contract.ExitWaiting,
		"optional-failed": contract.ExitDecisionRequired, "queue": contract.ExitRefused,
	} {
		clear := r.fault(fault)
		if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != expected {
			t.Fatalf("%s: got %d, want %d (%v)", fault, code, expected, got)
		}
		clear()
	}
	clear := r.fault("optional-failed")
	if got, code := r.command(nil, "merge", fjob, "--yes", r.head, "--anyway", "No, wait for the check."); code != contract.ExitDecisionRequired {
		t.Fatalf("prose answered the optional failure: %d %v", code, got)
	}
	clear()
	r.moveBase("move")
	if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitRefused || got["code"] != "base_moved" {
		t.Fatalf("moved base: %d %v", code, got)
	}
	if strings.Contains(r.calls(), `"PUT"`) {
		t.Fatal(r.calls())
	}
	b := mergeFixture(t, "git@bitbucket.org:acme/app.git")
	prior := b.calls()
	if got, code := b.command(nil, "merge", fjob, "--yes", b.head); code != contract.ExitRefused || got["code"] != "cannot_pin_merge" || b.calls() != prior {
		t.Fatalf("unpinned forge: %d %v", code, got)
	}
}

func TestMergeOrdinaryChecksExactCommit(t *testing.T) {
	for _, remote := range []string{github, "git@gitlab.com:acme/app.git"} {
		t.Run(remote, func(t *testing.T) {
			r := mergeFixture(t, remote)
			r.fault("hidden-failure")
			args := []string{"merge", fjob, "--yes", r.head}
			if got, code := r.command(nil, args...); code == contract.ExitOK || got["merged"] != nil || strings.Contains(r.calls(), `"PUT"`) {
				t.Fatalf("green rollup masked an exact check failure: %d %v", code, got)
			}
			if remote == github {
				if got, code := r.command(nil, append(args, "--anyway", r.head)...); code != contract.ExitOK {
					t.Fatalf("explicit optional failure waiver: %d %v", code, got)
				}
			}
		})
	}
}

func TestMergeGitHubPrivateRulesFeatureUnavailable(t *testing.T) {
	for _, tc := range []struct {
		fault string
		code  string
	}{
		{"private-rules-403", ""},
		{"other-rules-403", "rules_unknown"},
		{"prefixed-private-rules-403", "rules_unknown"},
		{"private-rules-404", "rules_unknown"},
		{"rules-unreadable", "rules_unknown"},
	} {
		t.Run(tc.fault, func(t *testing.T) {
			r := mergeFixture(t, github)
			r.fault(tc.fault)
			got, code := r.command(nil, "merge", fjob, "--yes", r.head)
			if tc.code == "" {
				if code != contract.ExitOK || got["merged"] == nil {
					t.Fatalf("unavailable private rules blocked merge: %d %v", code, got)
				}
			} else if code != contract.ExitWaiting || got["code"] != tc.code || strings.Contains(r.calls(), `"PUT"`) {
				t.Fatalf("unexpected handling of unreadable rules: %d %v", code, got)
			}
		})
	}
}

func TestMergeGitLabOptionalFailureRequiresExactWaiver(t *testing.T) {
	r := mergeFixture(t, "git@gitlab.com:acme/app.git")
	r.fault("gitlab-optional-failed")
	args := []string{"merge", fjob, "--yes", r.head}
	got, code := r.command(nil, args...)
	if code != contract.ExitDecisionRequired || got["code"] != "optional_check_failed" || strings.Contains(r.calls(), `"PUT"`) {
		t.Fatalf("optional failure did not prompt: %d %v", code, got)
	}
	if got, code := r.command(nil, append(args, "--anyway", r.head)...); code != contract.ExitOK || got["merged"] == nil {
		t.Fatalf("exact optional failure waiver did not merge: %d %v", code, got)
	}
}

func TestMergeGitLabOptionalFailureCannotWaiveOtherChecks(t *testing.T) {
	for _, fault := range []string{"hidden-failure", "check-pending", "check-failed"} {
		t.Run(fault, func(t *testing.T) {
			r := mergeFixture(t, "git@gitlab.com:acme/app.git")
			r.fault("gitlab-optional-failed")
			r.fault(fault)
			got, code := r.command(nil, "merge", fjob, "--yes", r.head, "--anyway", r.head)
			if code != contract.ExitWaiting || strings.Contains(r.calls(), `"PUT"`) {
				t.Fatalf("optional waiver bypassed %s: %d %v", fault, code, got)
			}
		})
	}
}

func TestMergeGitLabPinsAndPagesHeadPipelineChecks(t *testing.T) {
	for _, tc := range []struct {
		fault, wantCode, detail string
		exit                    contract.ExitCode
	}{
		{"gitlab-other-pipeline-green", "optional_check_failed", "", contract.ExitDecisionRequired},
		{"gitlab-optional-manual", "", "", contract.ExitOK},
		{"gitlab-manual", "checks_pending", "release-approval", contract.ExitWaiting},
		{"gitlab-two-green-pages", "", "", contract.ExitOK},
		{"gitlab-overflow", "checks_unreadable", "20 pages", contract.ExitWaiting},
		{"gitlab-missing-pipeline-id", "checks_unreadable", "pipeline", contract.ExitWaiting},
	} {
		t.Run(tc.fault, func(t *testing.T) {
			r := mergeFixture(t, "git@gitlab.com:acme/app.git")
			r.fault(tc.fault)
			got, code := r.command(nil, "merge", fjob, "--yes", r.head)
			if code != tc.exit || tc.wantCode != "" && got["code"] != tc.wantCode ||
				!strings.Contains(fmt.Sprint(got["error"]), tc.detail) {
				t.Fatalf("head pipeline checks: %d %v", code, got)
			}
			if code != contract.ExitOK && strings.Contains(r.calls(), `"PUT"`) {
				t.Fatal("waiting or unapproved checks attempted to merge")
			}
			if tc.fault == "gitlab-overflow" && strings.Contains(r.calls(), "&page=21") {
				t.Fatal("read beyond the 20-page limit")
			}
		})
	}
}

func TestMergeWithoutCIWaitsForTheSamePublicationGracePeriod(t *testing.T) {
	for _, remote := range []string{github, "git@gitlab.com:acme/app.git"} {
		t.Run(remote, func(t *testing.T) {
			r := mergeFixture(t, remote)
			clear := r.fault("no-checks")
			args := []string{"merge", fjob, "--yes", r.head}
			if got, code := r.command(nil, args...); code != contract.ExitWaiting {
				t.Fatalf("fresh publication: %d %v", code, got)
			}
			r.setPublicationTime(time.Now().Add(-6 * time.Minute))
			clear()
			clear = r.fault("no-exact-checks")
			if got, code := r.command(nil, args...); code != contract.ExitWaiting || strings.Contains(r.calls(), `"PUT"`) {
				t.Fatalf("request checks are visible but exact checks are missing: %d %v", code, got)
			}
			clear()
			r.fault("no-checks")
			if got, code := r.command(nil, args...); code != contract.ExitOK || got["merged"] == nil {
				t.Fatalf("mature no-CI publication: %d %v", code, got)
			}
		})
	}
}

func TestMergeRechecksForgeImmediatelyBeforeMutation(t *testing.T) {
	for _, tc := range []struct{ remote, fault string }{
		{github, "late-github-check"},
		{"git@gitlab.com:acme/app.git", "late-pipeline-id"},
		{"git@gitlab.com:acme/app.git", "late-pipeline-restart"},
		{"git@gitlab.com:acme/app.git", "late-mergeability"},
	} {
		t.Run(tc.fault, func(t *testing.T) {
			r := mergeFixture(t, tc.remote)
			r.fault(tc.fault)
			got, code := r.command(nil, "merge", fjob, "--yes", r.head, "--anyway", r.head)
			if code != contract.ExitWaiting || got["code"] != "checks_pending" || strings.Contains(r.calls(), `"PUT"`) {
				t.Fatalf("changed readiness after initial checks allowed merge: %d %v", code, got)
			}
		})
	}
}

func TestMergeGitLabExactChecksWithoutHeadPipeline(t *testing.T) {
	r := mergeFixture(t, "git@gitlab.com:acme/app.git")
	r.fault("gitlab-no-head-pipeline")
	r.setPublicationTime(time.Now().Add(-6 * time.Minute))
	if got, code := r.command(nil, "merge", fjob, "--yes", r.head); code != contract.ExitOK || got["merged"] == nil {
		t.Fatalf("passing exact checks without a head pipeline should permit merge: %d %v", code, got)
	}
}

func (r *pubrig) setPublicationTime(at time.Time) {
	r.t.Helper()
	j := r.job()
	p := readPublication(j)
	p.At = at
	if _, err := r.store().UpdateJob(fjob, j.Revision, func(j *state.Job) error {
		j.Factory[publicationKey], _ = json.Marshal(p)
		return nil
	}); err != nil {
		r.t.Fatal(err)
	}
}

func TestMergeRechecksPermissionAfterForgeReads(t *testing.T) {
	r := mergeFixture(t, github)
	// Change consent during the last forge reads rather than relying on timing.
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	c := consents{Run: &autonomousRun{ID: "run", StartedAt: time.Now(), Until: time.Now().Add(time.Hour),
		Store: f.runStore(), Allow: []string{"merge"}}}
	if err := f.writeConsent(c); err != nil {
		t.Fatal(err)
	}
	p, err := f.consentPath()
	if err != nil {
		t.Fatal(err)
	}
	c.Run.Until = time.Now().Add(-time.Second)
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	expired := filepath.Join(filepath.Dir(p), "expired.json")
	if err := writePrivate(filepath.Dir(p), expired, raw); err != nil {
		t.Fatal(err)
	}
	script(t, filepath.Join(r.bin, "gh"), fmt.Sprintf(
		`case "$*" in *'/rules/branches/'*) mv '%s' '%s' || exit 1;; esac
NITM_FAKE_FORGE='%s' NITM_FAKE_TOOL=gh exec '%s' -test.run='^TestFakeForge$' -- "$@"
`, expired, p, filepath.Dir(r.main), os.Args[0]))
	if got, code := r.command(nil, "merge", fjob); code != contract.ExitDecisionRequired ||
		got["code"] != "consent_required" || !strings.Contains(r.calls(), "/rules/branches/") || strings.Contains(r.calls(), `"PUT"`) {
		t.Fatalf("merge used permission from an ended run: %d %v", code, got)
	}
}
