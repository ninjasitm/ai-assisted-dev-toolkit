package engine

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

type deploySourceCheck struct {
	to    destination
	guide deployGuide
}

type deployCheck struct {
	use, intent, inherit, repairRun bool
	source                          func() (deploySourceCheck, error)
	actor                           *string // nil when reporting readiness, not using the reservation
}

// mayDeploy is shared by the reservation, its later use, and read-only views.
// A nil source means local policy only; the hook must not call the forge.
func (f *factoryRun) mayDeploy(ctx context.Context, c consents, req deployInput, check deployCheck) error {
	if f.repo.check == nil {
		f.useGit(ctx, gitTimeout)
	}
	if err := f.repo.gitFailure(); err != nil {
		return err
	}
	open := c.openDeploy(req.Environment)
	if check.use {
		if open == nil {
			return decisionRequired("deploy_not_started", "Record the deploy to "+named(req.Environment, "this environment")+" with `nitm factory deploy-log` first.")
		}
		if check.actor != nil && *check.actor != open.Session {
			return refuse("deploy_open", "Run it in the chat that recorded `started`.")
		}
		if req.Commit != open.Commit && req.Commit != open.MergeCommit || req.Job != "" && req.Job != open.Job ||
			time.Since(open.Started) < 0 || time.Since(open.Started) >= 3*time.Hour {
			return deployOpenError(open)
		}
		check.inherit = open.Run == "" || open.Restore
		check.repairRun = open.Run != ""
	} else if !check.intent && open != nil {
		return deployOpenError(open)
	}

	run := c.Run
	active := run.active(f.runStore())
	allowed := check.inherit && (!active || check.use)
	var latest, withdrawn time.Time
	if run != nil && run.Store == f.runStore() {
		withdrawn = run.Withdrawn[req.Environment]
		allowed = allowed && withdrawn.IsZero() || active && slices.Contains(run.Allow, req.Environment)
	}
	if heldAt := c.deployHoldSince(req.Environment); !heldAt.IsZero() {
		allowed = false
		if withdrawn.Before(heldAt) {
			withdrawn = heldAt
		}
	}
	held := "The deploy to " + named(req.Environment, "this environment") + " needs permission. Resolve its decision before continuing."
	if active && slices.ContainsFunc(run.Questions, func(q deployQuestion) bool {
		return q.Kind == "permission" && q.Environment == req.Environment
	}) {
		return decisionRequired("deploy_held", held)
	}
	for _, answer := range c.Answers {
		if answer.Environment != req.Environment {
			continue
		}
		choice, at, err := f.readDeployReply(answer, true)
		if err != nil {
			if errors.Is(err, state.ErrNotFound) || answer.UncertaintyResolved {
				continue
			}
			return waiting("deploy_answer_unreadable", "The deploy decision for job "+answer.Job+" cannot be read; restore it or record a new explicit answer for "+named(req.Environment, "this environment")+".")
		}
		exact := req.Commit != "" && answer.Commit == req.Commit || check.use && answer.Commit == open.Commit
		inRun := active && answer.Kind == "permission" && answer.Run == run.StartedAt.Format(time.RFC3339Nano)
		if at.Before(latest) || choice == "setup" || choice != "hold" && !exact && !inRun ||
			deployYes(choice) && !at.After(withdrawn) {
			continue
		}
		latest, allowed = at, deployYes(choice)
	}
	if err := f.repo.gitFailure(); err != nil {
		return err
	}
	if !allowed {
		return decisionRequired("deploy_held", held)
	}
	if check.source != nil {
		src, err := check.source()
		if err != nil {
			if errors.Is(err, ErrGitUnavailable) {
				return err
			}
			return waiting("base_unknown", "the default branch or its remote could not be read before deploying")
		}
		if err := f.repo.gitFailure(); err != nil {
			return err
		}
		if (active || check.repairRun) && !validRunDirective(src.guide.runDirective(req.Environment)) {
			return decisionRequired("deploy_held", "DEPLOY.md does not allow this environment in an autonomous run.")
		}
		return f.deployReady(ctx, src.to, src.guide, req)
	}
	return nil
}

func (f *factoryRun) deployReady(ctx context.Context, to destination, committed deployGuide, req deployInput) error {
	if to.host == "" {
		return nil // The guide's own checks apply to a project without a forge.
	}
	g := to.forge
	if g == nil || g.tool == "bkt" {
		return waiting("checks_unreadable", "this forge's checks and reviews cannot be verified before deploying")
	}
	if err := g.ready(); err != nil {
		return mergeWait(err)
	}
	commit := g.commitEndpoint(req.Commit)
	association := commit + "/pulls"
	if g.tool == "glab" {
		association = commit + "/merge_requests"
	}
	// Look up requests even when `started` did not name a Factory job.
	var associated []struct{ Number, IID int }
	if g.mergeAPI(ctx, association+"?per_page=100", "", nil, &associated) != nil || associated == nil || len(associated) >= 100 {
		return waiting("checks_unreadable", "the forge did not show a complete list of requests associated with the deploy commit")
	}
	var recorded string
	var publication publicationRecord
	var job state.Job
	if req.Job != "" {
		var err error
		job, err = f.jobOf(req.Job)
		if err != nil {
			return waiting("checks_unreadable", "the deploy job's request cannot be read")
		}
		publication = readPublication(job)
		if publication.URL != "" {
			recorded = g.requestNumber(publication.URL)
			if recorded == "" {
				return waiting("checks_unreadable", "the deploy job's request is on another forge")
			}
		}
	}
	numbers := map[string]bool{}
	for _, q := range associated {
		n := max(q.Number, q.IID)
		if n <= 0 {
			return waiting("checks_unreadable", "the forge did not identify the deploy commit's request")
		}
		numbers[strconv.Itoa(n)] = true
	}
	recordedAssociated := numbers[recorded]
	if recorded != "" {
		if publication.SHA == req.Commit {
			numbers[recorded] = true // Also check a recorded open request for its approved head.
		} else if !recordedAssociated {
			return waiting("request_not_associated", "the forge does not show the recorded request as associated with the landed commit yet; right after a merge this can take a minute, so try again")
		}
	}
	visible, approvedOpenHead := false, false
	landedRequest := recorded != "" && publication.SHA != req.Commit
	landedHeads := map[string]mergeRequest{}
	for n := range numbers {
		q, err := g.getMergeRequest(ctx, n)
		if err != nil || g.requestNumber(q.URL) != n {
			return waiting("checks_unreadable", "the deploy commit's request cannot be read")
		}
		if g.tool == "glab" && gitlabObjection(q.Readiness) {
			return waiting("not_ready", "GitLab reports an unresolved objection on the deploy request")
		}
		if q.Merged {
			landedHeads[n] = q
			if n == recorded {
				if !recordedAssociated {
					return waiting("request_not_associated", "the recorded merged request is not associated with the landed commit")
				}
				landedRequest = true
			}
		}
		if q.SHA != req.Commit {
			if n == recorded && q.SHA != publication.SHA {
				return waiting("wrong_approved_head", "The request head does not match the recorded approved SHA.")
			}
			if !q.Merged {
				return waiting("checks_pending", "the request's checks are on a different commit")
			}
			if g.tool == "gh" {
				if _, _, err := g.githubReadiness(ctx, n, q, true); err != nil {
					return mergeWait(err)
				}
			}
			continue // Use the approved head only for the committed no-CI exception.
		}
		if err = g.mergeReady(ctx, n, &q, time.Time{}, "", true); err != nil {
			return mergeWait(err)
		}
		if !q.Merged && n == recorded && recordedAssociated && q.URL == publication.URL && q.SHA == text(job.Factory, "reviewedSha") {
			approvedOpenHead = true
		}
		visible = visible || q.CheckVisible && !q.Merged
	}
	exact := g.commitChecks(ctx, commit, req.Commit, 0)
	if exact != nil && !errors.Is(exact, errNoCommitChecks) || exact == nil && !landedRequest {
		return exact
	}
	if exact == nil || !visible && committed[req.Environment]["Checks before"] == "none" {
		matched := approvedOpenHead // A no-CI open request can reserve a deploy on merge of its exact approved head.
		for n, q := range landedHeads {
			if q.MergeSHA != req.Commit {
				return waiting("wrong_landed_commit", "The merged request did not produce the requested landed commit.")
			}
			j := job
			p := publication
			if req.Job == "" {
				id, _ := strings.CutPrefix(q.Head, "factory/")
				j, _ = f.jobOf(id)
				p = readPublication(j)
			}
			if !objectName.MatchString(q.SHA) || q.SHA != p.SHA || q.SHA != text(j.Factory, "reviewedSha") || p.URL != q.URL {
				return waiting("wrong_approved_head", "The merged request head does not match the recorded approved SHA for that request.")
			}
			failed := q.CheckFailed
			if g.tool == "gh" {
				var err error
				_, failed, err = g.githubReadiness(ctx, n, q, false)
				failed = failed || err != nil
			} else if err := g.gitlabManualPipelineWait(ctx, q, true); err != nil {
				return err
			}
			if !failed {
				err := g.commitChecks(ctx, g.commitEndpoint(q.SHA), q.SHA, 0)
				var detail *factoryError
				if g.tool == "glab" && err != nil && !errors.Is(err, errNoCommitChecks) && errors.As(err, &detail) {
					return waiting(detail.code, "The merged request's approved head: "+detail.text)
				}
				failed = err != nil && !errors.Is(err, errNoCommitChecks)
			}
			if failed {
				return waiting("checks_pending", "The merged request's checks failed, are still running, or could not be verified on its approved head.")
			}
			matched = matched || recorded == "" || n == recorded && recordedAssociated
		}
		if matched {
			return nil
		}
		if recorded != "" {
			return waiting("request_not_associated", "no associated merged request proves the recorded request produced the landed commit")
		}
		if req.Job != "" && len(associated) == 0 {
			_, landed, _ := f.delivered(job, readDecisions(job))
			if landed != "" && landed == req.Commit {
				base, err := f.deployBase(ctx)
				if err != nil {
					return err
				}
				reviewed := text(job.Factory, "reviewedSha")
				landedTree, landedErr := f.repo.git("--no-replace-objects", "rev-parse", landed+"^{tree}")
				approvedTree, approvedErr := f.repo.git("--no-replace-objects", "rev-parse", reviewed+"^{tree}")
				if objectName.MatchString(reviewed) && landedErr == nil && approvedErr == nil && landedTree != "" &&
					landedTree == approvedTree && f.contains(ctx, base, landed) {
					return nil
				}
				if err := f.repo.gitFailure(); err != nil {
					return err
				}
			}
		}
		return waiting("landing_unproven", "no associated merged request or recorded local merge proves this is the job's landed commit")
	}
	return waiting("checks_pending", "No checks are visible on the exact commit. Wait for them, or for an environment without CI, have the user commit `- **Checks before:** none` in DEPLOY.md on the default branch. Visible checks still need to pass on the approved head of a merged request; open requests need exact checks.")
}

func (g *forge) commitEndpoint(sha string) string {
	project, _ := g.requestEndpoint("")
	if g.tool == "glab" {
		project += "/repository"
	}
	return project + "/commits/" + sha
}

var errNoCommitChecks = waiting("checks_pending", "no checks are visible on the exact commit")
var errOptionalCommitCheck = errors.New("optional check failed on the exact commit")

func (g *forge) gitlabManualPipelineWait(ctx context.Context, q mergeRequest, deploy bool) error {
	if q.PipelineStatus != "manual" && q.PipelineStatus != "blocked" {
		return nil
	}
	id := q.PipelineID
	if deploy {
		id = 0
	}
	if err := g.commitChecks(ctx, g.commitEndpoint(q.SHA), q.SHA, id); err != nil &&
		!errors.Is(err, errNoCommitChecks) && !errors.Is(err, errOptionalCommitCheck) {
		return err
	}
	return waiting("checks_pending", "the exact GitLab pipeline is blocked; a person needs to start its required manual job")
}

func (g *forge) gitlabCommitChecks(ctx context.Context, endpoint, sha string, pipelineID int64) error {
	const pageSize, maxPages = 100, 20
	endpoint += "/statuses?per_page=" + strconv.Itoa(pageSize)
	// Child pipelines affect readiness only through GitLab's parent pipeline status.
	if pipelineID > 0 {
		endpoint += "&pipeline_id=" + strconv.FormatInt(pipelineID, 10)
	}
	optionalFailed, requiredFailed, unfinished := false, false, false
	manual := ""
	for page := 1; page <= maxPages; page++ {
		var checks []struct {
			Status, SHA, Name string
			AllowFailure      bool `json:"allow_failure"`
		}
		unreadable := waiting("checks_unreadable", "GitLab did not show all checks for the exact commit")
		if g.mergeAPI(ctx, endpoint+"&page="+strconv.Itoa(page), "", nil, &checks) != nil || checks == nil || len(checks) > pageSize {
			return unreadable
		}
		if page == 1 && len(checks) == 0 {
			return errNoCommitChecks
		}
		for _, c := range checks {
			if c.SHA != sha {
				return unreadable
			}
			switch {
			case c.Status == "success" || c.Status == "skipped" || c.Status == "manual" && c.AllowFailure:
			case c.Status == "manual":
				manual = "a required manual GitLab job"
				if c.Name != "" {
					manual = "manual GitLab job " + strconv.QuoteToASCII(c.Name[:min(100, len(c.Name))])
				}
			case c.Status == "failed" && c.AllowFailure && pipelineID > 0:
				optionalFailed = true
			case c.Status == "failed" || c.Status == "canceled":
				requiredFailed = true
			default:
				unfinished = true
			}
		}
		if len(checks) < pageSize {
			switch {
			case manual != "":
				return waiting("checks_pending", "a person must start "+manual+" on the exact commit")
			case requiredFailed:
				return waiting("checks_pending", "a GitLab check on the exact commit failed or was canceled; fix or rerun it")
			case unfinished:
				return waiting("checks_pending", "wait for the GitLab checks on the exact commit to complete")
			case optionalFailed:
				return errOptionalCommitCheck
			default:
				return nil
			}
		}
	}
	return waiting("checks_unreadable", "could not verify that the exact commit's GitLab checks end within 20 pages")
}

func (g *forge) commitChecks(ctx context.Context, endpoint, sha string, pipelineID int64) error {
	unreadable := waiting("checks_unreadable", "the forge did not show all checks for the exact commit")
	blocked := waiting("checks_pending", "wait for the checks on the exact commit to complete")
	if g.tool == "glab" {
		return g.gitlabCommitChecks(ctx, endpoint, sha, pipelineID)
	}
	var checks struct {
		Total int `json:"total_count"`
		Runs  []struct {
			Head       string `json:"head_sha"`
			Conclusion string
		} `json:"check_runs"`
	}
	var statuses struct {
		Total      int `json:"total_count"`
		State, SHA string
		Statuses   []struct{ State string }
	}
	if g.mergeAPI(ctx, endpoint+"/check-runs?filter=latest&per_page=100", "", nil, &checks) != nil ||
		g.mergeAPI(ctx, endpoint+"/status?per_page=100", "", nil, &statuses) != nil ||
		checks.Runs == nil || checks.Total != len(checks.Runs) || statuses.SHA != sha || statuses.Total != len(statuses.Statuses) {
		return unreadable
	}
	if statuses.Total == 0 && checks.Total == 0 {
		return errNoCommitChecks
	}
	failed := false
	for _, c := range checks.Runs {
		state := strings.ToUpper(c.Conclusion)
		if c.Head != sha || !passingCheck(state) && !failedCheck(state) {
			return blocked
		}
		failed = failed || failedCheck(state)
	}
	if statuses.Total > 0 {
		if statuses.State != "success" && statuses.State != "failure" && statuses.State != "error" {
			return blocked
		}
		failed = failed || statuses.State != "success"
		for _, s := range statuses.Statuses {
			switch s.State {
			case "success":
			case "failure", "error":
				failed = true
			default:
				return blocked
			}
		}
	}
	if failed {
		return waiting("checks_failed", "checks failed on the exact commit")
	}
	return nil
}

func passingCheck(state string) bool {
	return state == "SUCCESS" || state == "SKIPPED" || state == "NEUTRAL"
}

func failedCheck(state string) bool {
	switch state {
	case "FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE":
		return true
	}
	return false
}
