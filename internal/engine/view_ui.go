package engine

// Read-only projections the Factory app needs beyond the engine's own view.
// Nothing here is stored, and no gate reads it.

import (
	"encoding/json"
	"net/url"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// FactoryRoots returns the main checkout and the Git common directory of the
// repository at root, both canonical, so a server can key on one repository
// from any of its worktrees.
func FactoryRoots(root string) (main, common string, err error) {
	r, err := findRepo(root)
	if err != nil {
		return "", "", err
	}
	if isPractice(r) {
		return "", "", errPractice // the app is never opened on an exercise
	}
	return r.Main, r.Common, nil
}

func projectName(main string) string {
	if name := filepath.Base(main); name != string(filepath.Separator) && name != "." {
		return name
	}
	return ""
}

const maxURLBytes = 2048

// webURL is s when it is an https address without credentials, of bounded
// length.
func webURL(s string) string {
	if len(s) > maxURLBytes || secretText(s) {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		secretText(u.Path) || secretText(u.Fragment) {
		return ""
	}
	for _, query := range []string{u.RawQuery, u.Fragment} {
		values, err := url.ParseQuery(query)
		if err != nil {
			return ""
		}
		for key, vals := range values {
			if secretLinkKey.MatchString(key) || secretText(key) || slices.ContainsFunc(vals, secretText) {
				return ""
			}
		}
	}
	return u.String()
}

var secretLinkKey = regexp.MustCompile(`(?i)^(?:.*[_-])?(?:(?:access|refresh|id)?token|(?:api[_-]?)?key|(?:client)?secret|passw(?:or)?d|auth|authorization|signature|sig)$`)

// shownNext shows the approach review as the next step of a build that only
// waits for it.
func (f *factoryRun) shownNext(j state.Job, list []decision) *contract.NextAction {
	if j.State == "build" && j.NextAction != nil && j.NextAction.Name == "build" &&
		f.missing(j, list, "build") == "" && !f.approachPassed(j, list) {
		return &contract.NextAction{Name: "review_approach"}
	}
	return j.NextAction
}

func selectedLabels(d decision) (out []string) {
	for _, id := range d.Answer.Selected {
		if n := slices.IndexFunc(d.Choices, func(c choice) bool { return c.ID == id }); n >= 0 {
			out = append(out, d.Choices[n].Label)
		}
	}
	return out
}

// requiresPickup is false for an answer already held, for one that asks
// nothing more (leaving a job stopped, accepting finished work, asking a change
// of merged work, which is only recorded) and for an abandoned job.
func requiresPickup(j state.Job, d decision) bool {
	return delivery(d) == "saved" && j.State != "abandoned" &&
		!(d.Kind == kindStuck && d.selected(effectLeave)) &&
		!(d.Kind == kindAcceptance && (d.selected(effectAccept) || d.selected(effectChanges) && merged(j)))
}

var (
	htmlFile     = regexp.MustCompile(`(?i)\.html?$`)
	documentFile = regexp.MustCompile(`(?i)\.(md|markdown|html?)$`)
	imageFile    = regexp.MustCompile(`(?i)\.(png|jpe?g|gif|webp|svg|avif)$`)
)

var reportVerdict = regexp.MustCompile(`^VERDICT: ([A-Z][A-Z_-]{0,31})$`)

// reviewReport reads a report's round and lens from its name and its verdict
// from its first line.
func reviewReport(job, name string, data []byte) (round int, lens, verdict string) {
	dir, file := path.Split(name)
	number, ok := strings.CutPrefix(path.Base(dir), "round-")
	lens, isReview := strings.CutPrefix(strings.TrimSuffix(file, ".md"), "review-")
	round, err := strconv.Atoi(number)
	if !ok || !isReview || err != nil || round < 1 || path.Dir(path.Clean(dir)) != "factory/jobs/"+job {
		return 0, "", ""
	}
	first, _, _ := strings.Cut(string(data), "\n")
	if m := reportVerdict.FindStringSubmatch(strings.TrimSpace(first)); m != nil {
		verdict = m[1]
	}
	return round, lens, verdict
}

// delivered is what acceptance is about: the summary the merged work was
// approved with, its merge commit and its test results. The summary is the
// user's approval of that commit, else the approver's while it still covers the
// work; there is none otherwise.
func (f *factoryRun) delivered(j state.Job, list []decision) (summary, commit string, tests []string) {
	reviewed := text(j.Factory, "reviewedSha")
	d, ok := newest(list, func(d decision) bool { return d.Kind == kindApproval && d.SubjectRevision == reviewed })
	var a approverRecord
	switch {
	case ok && d.selected(effectApprove):
		summary = d.Prompt
	case json.Unmarshal(j.Factory[autoApprovalKey], &a) == nil && a.Verdict == "APPROVE":
		subject := approvalSubject(a.Prompt, a.BaseSHA)
		if s, err := f.workSubject(j, list, subject); err == nil && s.digest(subject) == a.SubjectDigest {
			summary = a.Prompt
		}
	}
	var merge struct{ Commit string }
	_ = json.Unmarshal(j.Factory["merge"], &merge)
	if commit = merge.Commit; commit == "" {
		commit = text(j.Factory, "mergeSha")
	}
	if !objectName.MatchString(commit) {
		commit = ""
	}
	for _, e := range currentEvidence(j.Evidence, j.Attributes[attrDoneRevision]) {
		if isResult(e) {
			tests = append(tests, e.Ref)
		}
	}
	return summary, commit, tests
}
