package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func decisionRequired(code, text string) error {
	return &factoryError{contract.ExitDecisionRequired, code, text}
}

func mergeWait(err error) error {
	var e *factoryError
	if errors.As(err, &e) && e.exit == contract.ExitRefused {
		switch e.code {
		case "base_moved", "base_unknown", "branch_diverged":
			return err
		default:
			return waiting(e.code, e.text)
		}
	}
	return err
}

func (f *factoryRun) merge(ctx context.Context, job, yes, anyway string) (map[string]any, error) {
	out := map[string]any{"job": job}
	if !state.ValidJobID(job) {
		return out, invalid("invalid_request", "name the job whose pull request will merge")
	}
	release, err := f.holdPublish()
	if err != nil {
		return out, err
	}
	defer release()
	j, err := f.jobOf(job)
	if err != nil {
		return out, waiting("job_not_found", "open the job's approved request first")
	}
	p := readPublication(j)
	base, mode, _ := f.destination()
	if mode != "push-mr" {
		return out, waiting("request_missing", "publish the approved job before merging it on the forge")
	}
	to, err := f.publishTo(base)
	if err != nil {
		return out, mergeWait(err)
	}
	g := to.forge
	if g == nil || g.tool == "bkt" {
		return out, refuse("cannot_pin_merge", "this forge cannot pin a merge to the approved commit; the user merges on the forge")
	}
	if p.URL == "" {
		return out, waiting("request_missing", "publish the approved job before merging it on the forge")
	}
	if err = g.ready(); err != nil {
		return out, mergeWait(err)
	}
	n := g.requestNumber(p.URL)
	if n == "" {
		return out, waiting("request_missing", "the recorded request is not on the job's current forge")
	}
	q, err := g.getMergeRequest(ctx, n)
	if err != nil {
		return out, mergeWait(g.failed(ctx))
	}
	sha := text(j.Factory, "reviewedSha")
	out["sha"], out["to"], out["base"], out["url"] = sha, to.shown, base, p.URL
	if !q.Own || q.URL != p.URL || q.Base != base || q.Head != "factory/"+job || q.SHA != sha || p.SHA != sha || yes != "" && yes != sha {
		return out, refuse("wrong_commit", "the request or --yes doesn't name exactly the approved branch and commit")
	}
	c, err := f.readConsent()
	if err != nil {
		return out, err
	}
	if !q.Merged {
		f.req.Job = job
		_, w, err := f.approvedWork(ctx)
		if err != nil {
			return out, mergeWait(err)
		}
		if at, open, err := f.look(ctx, w); err != nil {
			return out, mergeWait(err)
		} else if at != sha || open == nil || open.URL != p.URL || q.BaseSHA != "" && q.BaseSHA != w.BaseSHA {
			return out, refuse("wrong_commit", "the request head or its approved base moved; "+nextBaseMoved)
		}
		out["baseSha"] = w.BaseSHA
		committed := f.guideAt(w.BaseSHA)
		if err := f.repo.gitFailure(); err != nil {
			return out, err
		}
		guide := f.effectiveGuide(c, committed, "merge")
		envs := guide["merging"]["Merging into the default branch deploys to"]
		out["deploysTo"] = envs
		req := deployInput{Environment: "merge", Commit: sha, Job: job}
		if envs == "" && !f.deployConfirmed(c, req, deployQuestion{Kind: "guide", Environment: "merge"}, []string{sha}) {
			return out, decisionRequired("merge_environment_unknown", "What does merging deploy? Set up DEPLOY.md, or decide whether to merge without it.")
		}
		var answer deployAnswer
		if yes != "" {
			q, keys := f.deployQuestion(req, "permission", "Merge the approved commit?", nil)
			answer = deployAnswer{deployQuestion: q, Commit: sha, Choice: "deploy", At: time.Now().UTC(), Keys: keys}
		}
		checkPermission := func() error {
			if c.Run.active(f.runStore()) && !validRunDirective(committed.runDirective("merge")) {
				return decisionRequired("consent_required", "DEPLOY.md does not allow merging in an autonomous run.")
			}
			trial := c
			if yes != "" {
				trial.Answers = append(slices.Clone(c.Answers), answer)
			}
			if err := f.mayDeploy(ctx, trial, req, deployCheck{intent: true}); err != nil {
				if errors.Is(err, ErrGitUnavailable) {
					return err
				}
				return decisionRequired("consent_required", fmt.Sprintf("Merge %s into %s on %s? After the user's yes, run `nitm factory merge %s --yes %s`.", sha, base, to.shown, job, sha))
			}
			return nil
		}
		if err := checkPermission(); err != nil {
			return out, err
		}
		method, err := g.mergeMethod(ctx, n, base)
		if err != nil {
			return out, err
		}
		if err = g.mergeReady(ctx, n, &q, p.At, anyway, false); err != nil {
			return out, err
		}
		at, branch, err := f.remoteHeads(ctx, to, base, q.Head)
		if err != nil {
			return out, err
		}
		if at != w.BaseSHA || branch != sha {
			return out, refuse("base_moved", "the approved head or base moved before merging; "+nextBaseMoved)
		}
		var deployments []deployInput
		if !strings.EqualFold(strings.TrimSpace(envs), "none") {
			for _, env := range strings.Split(strings.ToLower(envs), ",") {
				if env = strings.TrimSpace(env); env != "" {
					deployments = append(deployments, deployInput{Environment: env, Commit: sha, Job: job})
				}
			}
		}
		if len(deployments) == 0 {
			if err := g.commitChecks(ctx, g.commitEndpoint(sha), sha, q.PipelineID); err != nil &&
				!(errors.Is(err, errNoCommitChecks) && noMergeCI(q, p.At)) {
				var failure *factoryError
				switch {
				case errors.Is(err, errOptionalCommitCheck):
					err = optionalCheckAnswer(sha, anyway)
				case g.tool == "gh" && errors.As(err, &failure) && failure.code == "checks_failed":
					err = g.optionalMergeCheck(ctx, n, sha, anyway)
				}
				if err != nil {
					return out, err
				}
			}
		}
		session := deploySession()
		check := deployCheck{use: true, actor: &session, source: func() (deploySourceCheck, error) { return deploySourceCheck{to, committed}, nil }}
		for _, d := range deployments {
			if err := f.mayDeploy(ctx, c, d, check); err != nil {
				return out, err
			}
		}
		if c, err = f.readConsent(); err != nil {
			return out, err
		}
		if err := checkPermission(); err != nil {
			return out, err
		}
		for _, d := range deployments {
			if err := f.mayDeploy(ctx, c, d, deployCheck{use: true, actor: &session}); err != nil {
				return out, err
			}
		}
		if yes != "" {
			c.recordDeployAnswer(answer)
			if err := f.writeConsent(c); err != nil {
				return out, err
			}
		}
		if err := g.recheckMerge(ctx, n, q, p.At, anyway); err != nil {
			return out, err
		}
		// The forge can still change readiness in the interval between this read and the merge.
		// On loss of a reply only the request's re-read proves it merged.
		_ = g.mergePinned(ctx, n, sha, method)
		if q, err = g.getMergeRequest(ctx, n); err != nil || !q.Merged {
			return out, waiting("merge_not_confirmed", "the forge has not confirmed the merge; check its reviews, checks and merge protections")
		}
	}
	if !objectName.MatchString(q.MergeSHA) || q.SHA != sha || !q.Own || q.Base != base {
		return out, refuse("merge_unreadable", "the forge did not show a readable merge of this commit")
	}
	out["merged"] = q.MergeSHA
	if _, err := f.repo.rev(q.MergeSHA); err != nil {
		if errors.Is(err, ErrGitUnavailable) {
			return out, err
		}
		if _, err := f.network(ctx, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", to.address, q.MergeSHA); err != nil {
			if errors.Is(err, ErrGitUnavailable) {
				return out, err
			}
			return out, refuse("merge_unreadable", "Git could not read the merge commit")
		}
	}
	landed, err := f.repo.git("--no-replace-objects", "rev-parse", q.MergeSHA+"^{tree}")
	approved, other := f.repo.git("--no-replace-objects", "rev-parse", sha+"^{tree}")
	if err := f.repo.gitFailure(); err != nil {
		return out, err
	}
	if err != nil || other != nil || landed == "" || approved == "" {
		return out, refuse("merge_unreadable", "Git could not read the trees being compared")
	}
	if landed != approved {
		return out, decisionRequired("other_work_included", "The landed tree contains different work. Show the user the difference before any deploy.")
	}
	changed := false
	for i := range c.Deploys {
		d := &c.Deploys[i]
		if d.Result == "" && d.Job == job && d.Commit == sha && d.MergeCommit != q.MergeSHA {
			d.MergeCommit, changed = q.MergeSHA, true
		}
	}
	if changed {
		return out, f.writeConsent(c)
	}
	return out, nil
}

func noMergeCI(q mergeRequest, published time.Time) bool {
	return !q.CheckVisible && !published.IsZero() && time.Since(published) >= 5*time.Minute
}

func (g *forge) recheckMerge(ctx context.Context, n string, checked mergeRequest, published time.Time, anyway string) error {
	latest, err := g.getMergeRequest(ctx, n)
	changed := waiting("checks_pending", "the request or its readiness changed after the checks were read; try again when it is ready")
	if err != nil {
		return waiting("checks_pending", "the forge did not confirm the request is still ready; try again when it can be read")
	}
	if latest.forgeRequest != checked.forgeRequest || latest.BaseSHA != checked.BaseSHA ||
		latest.State != checked.State || latest.Merged || latest.Draft {
		return changed
	}
	if g.tool == "glab" {
		if latest.CheckVisible != checked.CheckVisible || latest.PipelineID != checked.PipelineID ||
			latest.CheckVisible && latest.PipelineStatus != "success" {
			return waiting("checks_pending", "the GitLab pipeline changed after the checks were read; try again when it has finished")
		}
		if latest.Readiness != "mergeable" {
			return changed
		}
		return nil
	}
	if latest.Readiness != checked.Readiness || g.mergeReady(ctx, n, &latest, published, anyway, false) != nil ||
		latest.CheckVisible != checked.CheckVisible || latest.CheckFailed != checked.CheckFailed {
		return changed
	}
	return nil
}

func (g *forge) mergeReady(ctx context.Context, n string, q *mergeRequest, published time.Time, anyway string, deploy bool) error {
	const blocked = "the request is not ready: its checks, reviews, or protections are not satisfied"
	if q.Draft || !(q.State == "open" || q.State == "opened" || deploy && q.Merged) {
		return waiting("not_ready", "the request must be open and not a draft")
	}
	if g.tool == "glab" {
		if !deploy && q.CheckVisible && q.PipelineID == 0 && !q.CheckFailed {
			return waiting("checks_unreadable", "GitLab did not identify the request's pipeline for the approved commit")
		}
		if err := g.gitlabManualPipelineWait(ctx, *q, deploy); err != nil {
			return err
		}
		if q.CheckFailed || q.Readiness != "mergeable" && !(deploy && q.Merged) {
			return waiting("not_ready", blocked)
		}
	} else {
		if !q.Merged && q.Readiness != "clean" && q.Readiness != "has_hooks" && q.Readiness != "unstable" {
			return waiting("not_ready", blocked)
		}
		visible, failed, err := g.githubReadiness(ctx, n, *q, false)
		if err != nil {
			return err
		}
		q.CheckVisible, q.CheckFailed = visible, failed
		if q.Readiness == "unstable" || failed {
			if deploy {
				return waiting("checks_failed", "all checks on the exact commit must pass before deploying")
			}
			if err := g.optionalMergeCheck(ctx, n, q.SHA, anyway); err != nil {
				return err
			}
		}
	}
	if !deploy && !q.CheckVisible && !noMergeCI(*q, published) {
		return waiting("checks_pending", "give checks five minutes to appear on the published commit")
	}
	return nil
}

func (g *forge) optionalMergeCheck(ctx context.Context, n, sha, anyway string) error {
	required, err := g.githubChecks(ctx, n)
	if err != nil || slices.ContainsFunc(required, func(s string) bool { return s != "pass" && s != "skipping" }) {
		return waiting("checks_required", "the request is not ready: its checks, reviews, or protections are not satisfied")
	}
	return optionalCheckAnswer(sha, anyway)
}

func optionalCheckAnswer(sha, anyway string) error {
	if anyway != sha {
		return decisionRequired("optional_check_failed", "An optional check failed. Ask the user whether to merge anyway, then give the approved commit to --anyway.")
	}
	return nil
}
