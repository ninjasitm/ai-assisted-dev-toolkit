package engine

// nitm factory publish pushes the branch of an approved job and opens a pull or
// merge request for it. It needs the approval of exactly the commit and base, and
// the person's consent (publish_consent.go). It looks first and changes nothing
// until everything holds; then it looks again, pushes, and opens the request.
// Every step finds what an earlier run did, so running it again finishes it.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/secrettext"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	nextMergeLocal = "MERGE_MODE is local: this project's approved work is merged here and never pushed. To publish instead, set MERGE_MODE to push-mr and approve the job again."
	publicationKey = "publication"
	maxTitle       = 200
)

type publishResult struct {
	SchemaVersion int              `json:"schemaVersion"`
	Outcome       contract.Outcome `json:"outcome"`
	Code          string           `json:"code,omitempty"`
	Error         string           `json:"error,omitempty"`
	Job           string           `json:"job,omitempty"`
	SHA           string           `json:"sha,omitempty"`
	Branch        string           `json:"branch,omitempty"`
	Base          string           `json:"base,omitempty"`
	BaseSHA       string           `json:"baseSha,omitempty"`
	To            string           `json:"to,omitempty"`
	URL           string           `json:"url,omitempty"`
	// Reused says the request was open already.
	Reused bool   `json:"reused,omitempty"`
	Next   string `json:"next,omitempty"`
}

func publishFailure(err error) (contract.ExitCode, string, string) {
	var fe *factoryError
	switch {
	case err == nil:
		return contract.ExitOK, "", ""
	case errors.As(err, &fe):
		return fe.exit, fe.code, fe.text
	}
	return contract.ExitFailure, "failed", "the publication failed on this computer; check the job records and run it again"
}

func publishJob(ctx context.Context, root, stateDir, job, yes string) (publishResult, contract.ExitCode) {
	out, err := runPublish(ctx, root, stateDir, job, yes)
	var exit contract.ExitCode
	exit, out.Code, out.Error = publishFailure(err)
	out.SchemaVersion, out.Outcome, out.Job = contract.SchemaVersion, exit.Outcome(), job
	return out, exit
}

// approvedWork is what an approval lets out, and where to.
type approvedWork struct {
	publication
	branch, title, text string
	to                  destination
}

func runPublish(ctx context.Context, root, stateDir, job, yes string) (out publishResult, err error) {
	if !state.ValidJobID(job) {
		return out, invalid("invalid_request", "that is not a job id")
	}
	f, err := openReader(root, stateDir)
	if err != nil {
		return out, invalid("not_a_repository", "the project's job records cannot be opened from here")
	}
	if isPractice(f.repo) {
		return out, errPracticeCommand
	}
	f.useGit(ctx, commandGitTimeout)
	f.req.Job = job
	j, w, err := f.approvedWork(ctx)
	if err != nil {
		return out, err
	}
	out = publishResult{SHA: w.SHA, Branch: w.branch, Base: w.Base, BaseSHA: w.BaseSHA, To: w.to.shown}
	if yes != "" && yes != w.SHA {
		return out, refuse("wrong_commit", "--yes must name the exact approved commit shown here")
	}
	release, err := f.holdPublish()
	if err != nil {
		return out, err
	}
	defer release()

	at, open, err := f.look(ctx, w)
	if err != nil {
		return out, err
	}
	if at != w.SHA || (open == nil && w.to.forge != nil) {
		if err = f.consent(w, yes); err != nil {
			return out, err
		}
		// The question may have been open for a long time.
		again, now, err := f.approvedWork(ctx)
		if err != nil {
			return out, err
		}
		if now.publication != w.publication || again.Incarnation != j.Incarnation || now.to.address != w.to.address {
			return out, refuse("changed_meanwhile", "the job, its approval or the remote changed while this ran; run it again")
		}
		w = now
		if at, open, err = f.look(ctx, w); err != nil {
			return out, err
		}
		if at != w.SHA {
			pushErr := f.push(ctx, w.to, w.SHA, w.branch)
			// What is there counts, not what the push said.
			base, at, err := f.remoteHeads(ctx, w.to, w.Base, w.branch)
			if err != nil {
				return out, err
			}
			if at != w.SHA {
				if errors.Is(pushErr, ErrGitUnavailable) {
					return out, pushErr
				}
				if pushErr == nil {
					return out, waiting("push_changed", "the remote branch changed right after the push; look at "+w.branch+" on "+w.to.shown+", then run this again")
				}
				return out, waiting("push_failed", w.to.shown+" did not take the push; check that you may push "+w.branch+" there, then run this again")
			}
			if base != w.BaseSHA {
				return out, refuse("base_moved", "the branch was pushed, but "+w.Base+" moved meanwhile, so no request was opened; "+nextBaseMoved)
			}
		}
		if open == nil && w.to.forge != nil {
			if open, err = w.to.forge.make(ctx, w.title, w.text, w.branch, w.Base); err != nil {
				if open, _ = w.to.forge.open(ctx, w.branch, w.Base, w.SHA, w.SHA); open == nil {
					return out, waiting("request_failed", "the branch is pushed, but `"+w.to.forge.tool+"` did not open the request; check that its login may open one, then run this again")
				}
			}
		} else {
			out.Reused = open != nil
		}
	} else {
		out.Reused = open != nil
	}
	if open != nil {
		out.URL = webURL(open.URL)
	} else {
		out.Next = "This forge is not GitHub, GitLab or Bitbucket Cloud: open the request there yourself, from " + w.branch + " into " + w.Base + " on " + w.to.shown + "."
	}
	err = f.recordPublication(j, w, out.URL)
	if gitErr := f.repo.gitFailure(); gitErr != nil {
		err = gitErr
	}
	return out, err
}

const nextBaseMoved = "fetch, bring it into the job's branch, rerun tests and review, and approve again"

// approvedWork checks everything about the job that this computer knows.
func (f *factoryRun) approvedWork(ctx context.Context) (j state.Job, w approvedWork, err error) {
	defer func() {
		if gitErr := f.repo.gitFailure(); gitErr != nil {
			err = gitErr
		}
	}()
	if j, err = f.jobOf(f.req.Job); errors.Is(err, state.ErrNotFound) || (err == nil && j.Factory == nil) {
		return j, w, invalid("job_not_found", "there is no such job in this project")
	} else if err != nil {
		return j, w, err
	}
	if cleaned(j) {
		return j, w, errCleaned()
	}
	if closedStage(j.State) {
		return j, w, refuse("job_closed", "this job is finished and publishes nothing; start a new job")
	}
	list := readDecisions(j)
	base, mode, next := f.destination()
	if next == "" && mode == "local" {
		return j, w, refuse("merge_local", nextMergeLocal)
	}
	if next = f.gatePublish(j, list); next != "" {
		return j, w, refuse("not_ready", next)
	}
	w.branch = "factory/" + j.ID
	if _, err := f.repo.git("check-ref-format", "refs/heads/"+base); err != nil || strings.HasPrefix(base, "-") || strings.EqualFold(base, w.branch) {
		return j, w, refuse("settings_incomplete", "DEFAULT_BRANCH in factory/README.md is not a branch this can open a request into; correct it")
	}
	if text(j.Factory, "branch") != w.branch {
		return j, w, refuse("wrong_branch", "only the job's own branch "+w.branch+" is published, and the record names another; push and open the request yourself")
	}
	sha := text(j.Factory, "reviewedSha")
	summary, baseSHA, byApprover, oracleAt := f.approval(j, list)
	if baseSHA == "" {
		return j, w, refuse("base_unknown", "this approval does not say which commit of "+base+" it covers: it is from an earlier build, or that branch was not known here. Run `git fetch`, publish the approval again and have the user approve it")
	}
	if tip, err := f.repo.rev("refs/heads/" + w.branch); err != nil || tip != sha {
		return j, w, refuse("not_ready", nextMoved)
	}
	if name, err := f.unsaved(ctx, j, sha); err != nil {
		return j, w, err
	} else if name != "" {
		return j, w, refuse("uncommitted", "the job's checkout has a change that is not in the approved commit ("+plainLine(name)+"); remove it, or commit it and review and approve again")
	}
	if w.to, err = f.publishTo(base); err != nil {
		return j, w, err
	}
	w.publication = f.publicationTo(w.to, base)
	w.Job, w.Incarnation, w.SHA, w.BaseSHA, w.ByApprover = j.ID, j.Incarnation, sha, baseSHA, byApprover
	w.OracleAt = oracleAt
	if w.title, w.text, err = f.requestText(j, summary, sha); err != nil {
		return j, w, err
	}
	return j, w, nil
}

// approval is the summary and base commit of the approval that holds. gatePublish
// has found one: the user's, or in auto mode the approver's.
func (f *factoryRun) approval(j state.Job, list []decision) (summary, baseSHA string, byApprover bool, oracleAt string) {
	if d, err := f.confirmed(j, list, kindApproval); err == nil {
		if d.input().Source == "oracle" {
			return d.Prompt, d.BaseSHA, true, d.Receipt.Timestamp
		}
		return d.Prompt, d.BaseSHA, false, ""
	}
	var a approverRecord
	_ = json.Unmarshal(j.Factory[autoApprovalKey], &a)
	return a.Prompt, a.BaseSHA, true, ""
}

// unsaved is a file in the job's checkout that differs from the commit. Evidence
// that is recorded for it, and the Factory's own files, are no part of the work.
func (f *factoryRun) unsaved(ctx context.Context, j state.Job, sha string) (string, error) {
	r, gone, err := f.location(j)
	if err != nil || gone {
		return "", refuse("not_ready", nextMoved)
	}
	if r.At != "" {
		return "", nil // the checkout is on another branch; the commit is all there is
	}
	at := factoryRun{repo: r}
	ctx, cancel := context.WithTimeout(ctx, commandGitTimeout)
	defer cancel()
	out, err := at.network(ctx, "--work-tree="+r.Checkout, "-C", r.Checkout, "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none", "--",
		":/", ":(top,exclude)factory/jobs", ":(top,exclude)factory/archive", ":(top,exclude).nitm/factory-ui.json")
	if err != nil {
		if errors.Is(err, ErrGitUnavailable) {
			return "", err
		}
		return "", invalid("git_failed", "the job's checkout cannot be read; run `git status` there")
	}
	for _, entry := range strings.Split(out, "\x00") {
		if len(entry) < 4 {
			continue
		}
		name := entry[3:]
		evidence := slices.ContainsFunc(currentEvidence(j.Evidence, sha), func(e contract.EvidenceRef) bool { return e.Ref == name })
		if !strings.HasPrefix(entry, "?? ") || !evidence {
			return name, nil
		}
	}
	return "", nil
}

// look is what the remote and the forge have now: the commit at the job's branch,
// and its open request.
func (f *factoryRun) look(ctx context.Context, w approvedWork) (at string, open *forgeRequest, err error) {
	if g := w.to.forge; g != nil {
		if err := g.ready(); err != nil {
			return "", nil, err
		}
	}
	base, at, err := f.remoteHeads(ctx, w.to, w.Base, w.branch)
	switch {
	case err != nil:
		return "", nil, err
	case base == "":
		return "", nil, refuse("base_missing", "the branch "+w.Base+" is not on "+w.to.shown+"; correct DEFAULT_BRANCH or the remote, then approve again")
	case base != w.BaseSHA:
		return "", nil, refuse("base_moved", "the branch "+w.Base+" on "+w.to.shown+" is not at the commit that was approved; "+nextBaseMoved)
	case at != "" && at != w.SHA && !f.contains(ctx, w.SHA, at):
		if err := f.repo.gitFailure(); err != nil {
			return "", nil, err
		}
		return "", nil, refuse("branch_diverged", "the branch "+w.branch+" on "+w.to.shown+" has commits this job does not; bring them in and review again, or have the user delete that branch")
	}
	if w.to.forge != nil {
		open, err = w.to.forge.open(ctx, w.branch, w.Base, at, w.SHA)
	}
	return at, open, err
}

// consent finds the person's consent to exactly w, or asks for it.
func (f *factoryRun) consent(w approvedWork, yes string) error {
	saved, err := f.readConsent()
	if err != nil {
		return err
	}
	if yes == w.SHA || saved.cover(w.publication) {
		return nil
	}
	return &factoryError{contract.ExitDecisionRequired, "consent_required", fmt.Sprintf(
		"Publish %s to %s, into %s at %s? Ask in chat, then run `nitm factory publish %s --yes %s`.",
		w.SHA, w.to.shown, w.Base, w.BaseSHA, w.Job, w.SHA)}
}

type publicationRecord struct {
	SHA, URL, Base string
	At             time.Time
}

func readPublication(j state.Job) (p publicationRecord) {
	_ = json.Unmarshal(j.Factory[publicationKey], &p)
	return p
}

// recordPublication puts what was published in the job's record.
func (f *factoryRun) recordPublication(j state.Job, w approvedWork, address string) error {
	same := func(doc map[string]json.RawMessage) bool {
		var p struct{ SHA, URL, Base string }
		return json.Unmarshal(doc[publicationKey], &p) == nil && p.SHA == w.SHA && p.URL == address && p.Base == w.Base &&
			text(doc, "pushedSha") == w.SHA && text(doc, "mr") == address
	}
	failed := waiting("record_failed", "it is published, but the job's record could not be updated; run this again to record it")
	for range retries {
		now, err := f.store.GetJob(j.ID)
		if err != nil || now.Incarnation != j.Incarnation {
			return failed
		}
		if !same(now.Factory) {
			now, err = f.commit(now, func(n *state.Job) error {
				n.Factory["pushedSha"] = quoted(w.SHA)
				delete(n.Factory, "mr")
				if address != "" {
					n.Factory["mr"] = quoted(address)
				}
				n.Factory[publicationKey], _ = json.Marshal(map[string]string{"branch": w.branch, "sha": w.SHA, "base": w.Base,
					"baseSha": w.BaseSHA, "url": address, "at": time.Now().UTC().Format(time.RFC3339Nano)})
				return nil
			})
			if errors.Is(err, state.ErrConflict) {
				continue
			}
			if err != nil {
				return failed
			}
		}
		if _, err = f.writeMirror(now, consentMirrorWait); err != nil {
			return failed
		}
		return nil
	}
	return failed
}

// ---- text ----

var (
	// secretText is what common credentials look like. It cannot know them all.
	secretText = secrettext.MatchString
	// localPath is a path of a computer, not one of a website or repository.
	localPath = regexp.MustCompile(`(?i)(^|[\s"'` + "`" + `(<\[=@:,;|])(?:file:///?|(?:/(?:home|users|root|tmp|var|etc|opt|mnt|media|private|srv|run|usr|volumes|workspaces?|proc|dev)(?:/|\b)|~[a-z0-9_-]*/|[a-z]:[\\/]|\\\\)[^\s"'` + "`" + `)>\]|]*)[^\s"'` + "`" + `)>\],;|]*`)
)

const hiddenPath = "[local path]"

// public hides this computer's paths in s and refuses what looks like a
// credential: the person approved a text, so it is not changed silently in a way
// that matters.
func checkPublicText(part, s string) error {
	if secretText(s) {
		return refuse("text_unsafe", "the pull request "+part+" seems to hold a credential; remove it from the source before publishing")
	}
	return nil
}

func (f *factoryRun) public(part, s string) (string, error) {
	if err := checkPublicText(part, s); err != nil {
		return "", err
	}
	home, _ := accountHome()
	for _, dir := range []string{f.repo.Checkout, f.repo.Main, f.repo.Common, f.stateDir, home} {
		if len(dir) < 4 {
			continue
		}
		for _, form := range []string{dir, filepath.ToSlash(dir)} {
			s = regexp.MustCompile(regexp.QuoteMeta(form)+`[^\s"'`+"`"+`)>\],;|]*`).ReplaceAllLiteralString(s, hiddenPath)
		}
	}
	return localPath.ReplaceAllString(s, "${1}"+hiddenPath), nil
}

// plainLine is s on one line, without anything a terminal would act on.
func plainLine(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return ' '
		}
		if !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > maxTitle {
		s = string(r[:maxTitle-1]) + "…"
	}
	return s
}

// requestText is the request's title and text: the job's name, the summary that
// was approved, the names of its test results and the reviewed commit.
func (f *factoryRun) requestText(j state.Job, summary, sha string) (title, body string, err error) {
	name := text(j.Factory, "feature")
	if err = checkPublicText("title", name); err != nil {
		return "", "", err
	}
	if title = plainLine(name); title == "" {
		title = "Factory job " + j.ID
	}
	if title, err = f.public("title", title); err != nil {
		return "", "", err
	}
	if err = checkPublicText("body", summary); err != nil {
		return "", "", err
	}
	summary = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' || unicode.IsPrint(r) || unicode.IsSpace(r) {
			return r
		}
		return -1
	}, strings.ReplaceAll(summary, "\r\n", "\n"))
	var b strings.Builder
	var rawErr error
	checkBody := func(s string) {
		if rawErr == nil {
			rawErr = checkPublicText("body", s)
		}
	}
	bodyLine := func(s string) string {
		checkBody(s)
		return plainLine(s)
	}
	b.WriteString(strings.TrimSpace(summary) + "\n\nTest evidence:\n")
	for _, e := range currentEvidence(j.Evidence, sha) {
		if isResult(e) {
			checkBody(e.Ref)
			b.WriteString("- " + plainLine(path.Base(e.Ref)) + "\n")
		}
	}
	b.WriteString("\nReviewed commit: " + sha + "\n")
	oracle := false
	for _, d := range readDecisions(j) {
		if d.Status == statusRecorded && d.input().Source == "oracle" && !d.Stale {
			oracle = true
			labels := selectedLabels(d)
			for _, label := range labels {
				checkBody(label)
			}
			b.WriteString("\nDecided by Oracle: " + bodyLine(d.Kind) + " (" + plainLine(strings.Join(labels, ", ")) + ").")
		}
	}
	if oracle {
		for _, row := range f.humanQARows(j) {
			b.WriteString("\nHuman check not run: " + bodyLine(row))
		}
	}
	if rawErr != nil {
		return "", "", rawErr
	}
	if body, err = f.public("body", b.String()); err != nil {
		return "", "", err
	}
	return title, body, nil
}
