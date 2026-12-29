package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const guideFile = "DEPLOY.md"

func deployChoices(kind string) []choice {
	if kind == "guide" {
		return []choice{{ID: "setup", Label: "Set it up"}, {ID: "without", Label: "Deploy without it"}, {ID: "hold", Label: "Hold it"}}
	}
	return []choice{{ID: "deploy", Label: "Deploy it"}, {ID: "hold", Label: "Hold it"}}
}

func deployQuestionID(q deployQuestion, keys []string) string {
	return "deploy:" + contract.Digest([]byte(q.Environment+"\x00"+q.Kind+"\x00"+strings.Join(keys, "\x00")))
}

func (f *factoryRun) deployQuestion(req deployInput, kind, what string, items []string) (deployQuestion, []string) {
	q := deployQuestion{Kind: kind, Environment: req.Environment, Items: items, Choices: deployChoices(kind)}
	q.Text = fmt.Sprintf("%s\nEnvironment: %s\nCommit: %s\nItems: %s\nYour yes also starts this deploy when everything else is ready.",
		what, req.Environment, req.Commit, strings.Join(items, ", "))
	keys := f.deployKeys(req, q)
	idKeys := keys
	if req.Planned {
		idKeys = append(slices.Clone(keys), req.Commit, strings.TrimSpace(what))
	}
	q.ID = deployQuestionID(q, idKeys)
	return q, keys
}

func (f *factoryRun) deployKeys(req deployInput, q deployQuestion) []string {
	switch q.Kind {
	case "guide", "unmerged", "again", "repair", "permission":
		return []string{req.Commit}
	}
	r := f.repo
	r.At = req.Commit
	keys := []string{}
	for _, name := range q.Items {
		key := name
		if q.Kind != "others" && !req.Planned {
			object, _, _ := r.entry(name)
			key += ":" + object
		}
		if name == "unknown live commit" {
			key += ":" + req.Commit
		}
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

func (f *factoryRun) askDeploy(c consents, req deployInput, g deployGuide) (map[string]any, error) {
	out := map[string]any{}
	switch req.Kind {
	case "data", "setup", "others":
		if len(req.Items) == 0 {
			return out, invalid("invalid_question", "name the exact files or commits the user is deciding on")
		}
	case "guide", "permission", "unmerged", "again", "repair":
	default:
		return out, invalid("invalid_question", "name a deploy question kind")
	}
	for _, name := range req.Items {
		if !contract.ValidRepoPath(name) || (req.Kind == "others" && !objectName.MatchString(name)) {
			return out, invalid("invalid_question", "items must be repository paths or full commit names")
		}
	}
	if req.Planned && req.Kind != "data" && req.Kind != "setup" {
		return out, invalid("invalid_question", "only file changes can be planned")
	}
	if req.Planned && strings.TrimSpace(req.What) == "" {
		return out, invalid("invalid_question", "describe the planned effect")
	}
	if req.Planned {
		r := f.repo
		r.At = req.Commit
		exists := slices.ContainsFunc(req.Items, func(path string) bool { return !r.absent(path) })
		if err := r.gitFailure(); err != nil {
			return out, err
		}
		if exists {
			return out, invalid("invalid_question", "the planned file already exists; ask about its exact content instead")
		}
	}
	if req.Kind == "guide" && req.What == "" {
		req.What = "Set up DEPLOY.md, or deploy without it this time. Unknown: " + strings.Join(g.missing(req.Environment), ", ") + "."
	}
	q, keys := f.deployQuestion(req, req.Kind, req.What, req.Items)
	if err := f.repo.gitFailure(); err != nil {
		return out, err
	}
	if req.Choice != "" && !slices.ContainsFunc(q.Choices, func(c choice) bool { return c.ID == req.Choice }) {
		return out, invalid("invalid_question", "choose one of this question's answers")
	}
	if req.Choice == "" && req.Words == "" {
		if reused, err := f.reuseDeployAsk(c, req, q); err != nil {
			return out, err
		} else if reused != nil {
			return reused, nil
		}
	}
	a := deployAnswer{deployQuestion: q, Commit: req.Commit, Job: req.Job, Words: req.Words, Choice: req.Choice, Keys: keys,
		At: time.Now().UTC(), Planned: req.Planned, Effect: strings.TrimSpace(req.What)}
	if c.Run.active(f.runStore()) {
		a.Run = c.Run.StartedAt.Format(time.RFC3339Nano)
	}
	if req.Kind == "guide" {
		if data, ok := readArtifact(f.repo.Main, guideFile); ok {
			draft := parseDeployGuide(string(data))
			if (req.Environment == "merge" && draft["merging"]["Merging into the default branch deploys to"] != "") ||
				(req.Environment != "merge" && len(draft.missing(req.Environment)) == 0) {
				a.Guide = contract.Digest(data)
			}
		}
	}
	if req.Job != "" && req.Choice == "" && req.Words == "" {
		j, err := f.jobOf(req.Job)
		if err != nil {
			return out, err
		}
		f.req = factoryRequest{Job: req.Job, Incarnation: j.Incarnation, Decision: &decisionRequest{
			Kind: kindQuestion, SubjectID: q.ID, Prompt: q.Text, Selection: "one", Choices: q.Choices}}
		published, err := f.publish(j)
		if err != nil {
			return out, err
		}
		a.Decision = f.out.Decision.DecisionID
		out["job"] = factoryRef{published.ID, published.Incarnation, published.Revision}
		out["decision"] = f.out.Decision
	}
	if a.Choice == "hold" || deployYes(a.Choice) {
		resolved := false
		for i, p := range c.Answers {
			if p.Environment == a.Environment && !p.UncertaintyResolved {
				_, _, err := f.readDeployReply(p, false)
				if err != nil && !errors.Is(err, state.ErrNotFound) {
					c.Answers[i].UncertaintyResolved, resolved = true, true
				}
			}
		}
		if resolved {
			if c.ResolvedHolds == nil {
				c.ResolvedHolds = map[string]time.Time{}
			}
			c.ResolvedHolds[a.Environment] = a.At
			a.At = a.At.Add(time.Nanosecond) // the new answer follows the withdrawal
			a.Run = ""                       // the resolving yes is for this commit only
		}
	}
	c.recordDeployAnswer(a)
	out["question"], out["choice"], out["words"] = q, a.Choice, a.Words
	return out, f.writeConsent(c)
}

func (c *consents) recordDeployAnswer(a deployAnswer) {
	// Only replace the same question in the same scope; older unrelated answers still apply.
	c.Answers = append(slices.DeleteFunc(c.Answers, func(p deployAnswer) bool {
		return p.ID == a.ID && p.Run == a.Run &&
			(a.Choice == "hold" || deployYes(a.Choice) || p.Choice == "" && p.Decision == a.Decision)
	}), a)
}

func (f *factoryRun) pruneDeployAnswers(c *consents) {
	cutoff := time.Now().Add(-7 * 24 * time.Hour)
	type scope struct{ environment, kind string }
	latest := map[scope]int{}
	answers := make([]deployAnswer, 0, len(c.Answers))
	for _, a := range c.Answers {
		choice, at := f.loadDeployReply(a, false)
		if choice == "hold" {
			// The hold outlives the App decision's current question or job.
			a.Choice, a.At = choice, at
			key := scope{a.Environment, a.Kind}
			if i, ok := latest[key]; !ok || !at.Before(answers[i].At) {
				latest[key] = len(answers)
			}
		} else if at.Before(cutoff) && (a.Decision == "" || choice != "") {
			continue
		}
		answers = append(answers, a)
	}
	kept := answers[:0]
	for i, a := range answers {
		if a.Choice != "hold" || latest[scope{a.Environment, a.Kind}] == i {
			kept = append(kept, a)
		}
	}
	c.Answers = kept
}

func (f *factoryRun) deployAnswer(a deployAnswer) string {
	answer, _ := f.deployReply(a)
	return answer
}

func (f *factoryRun) deployReply(a deployAnswer) (string, time.Time) {
	return f.loadDeployReply(a, true)
}

func (f *factoryRun) loadDeployReply(a deployAnswer, current bool) (string, time.Time) {
	choice, at, _ := f.readDeployReply(a, current)
	return choice, at
}

// A recorded hold is durable even when its original App job is unreadable.
// An unreadable linked decision is not equivalent to an unanswered one.
func (f *factoryRun) readDeployReply(a deployAnswer, current bool) (string, time.Time, error) {
	if a.Decision == "" || a.Choice != "" {
		return a.Choice, a.At, nil
	}
	j, err := f.jobOf(a.Job)
	if err == nil {
		list := readDecisions(j)
		for _, d := range list {
			if d.DecisionID == a.Decision && d.SubjectID == a.ID && d.Status == statusRecorded && d.input().Source == "user" &&
				d.Answer != nil && len(d.Answer.Selected) == 1 {
				if current {
					if _, err := f.current(j, list, d); err != nil {
						continue
					}
				}
				at := a.At
				if d.Receipt != nil {
					if parsed, err := time.Parse(time.RFC3339Nano, d.Receipt.Timestamp); err == nil {
						at = parsed
					}
				}
				return d.Answer.Selected[0], at, nil
			}
		}
	}
	return "", a.At, err
}

func deployYes(choice string) bool { return choice == "deploy" || choice == "without" }

func (f *factoryRun) deployAllowed(c consents, req deployInput, fallback bool) bool {
	return f.mayDeploy(context.Background(), c, req, deployCheck{intent: true, inherit: fallback}) == nil
}

func (f *factoryRun) deployStatus(ctx context.Context, out map[string]any, c consents, r *autonomousRun) {
	source := sync.OnceValues(func() (deploySourceCheck, error) {
		base, to, err := f.deploySource(ctx, true)
		return deploySourceCheck{to, f.guideAt(base)}, err
	})
	type view struct {
		deployEntry
		Ready   *bool  `json:"ready,omitempty"`
		Blocked string `json:"blocked,omitempty"`
	}
	var deploys []view
	for _, d := range c.Deploys {
		v := view{deployEntry: d}
		if d.Result == "" {
			commit := d.Commit
			if d.MergeCommit != "" {
				commit = d.MergeCommit
			}
			err := f.mayDeploy(ctx, c, deployInput{Environment: d.Environment, Commit: commit, Job: d.Job}, deployCheck{use: true, source: source})
			ready := err == nil
			v.Ready = &ready
			if err != nil {
				v.Blocked = err.Error()
			}
		}
		deploys = append(deploys, v)
	}
	out["deploys"] = boundedDeployRows(out, deploys)
	run := r.StartedAt.Format(time.RFC3339Nano)
	names := slices.Clone(r.Allow)
	handled := map[string]bool{}
	pending := map[string]bool{}
	var open, answered, continuable []any
	for _, q := range c.Answers {
		answer, at, err := f.readDeployReply(q, true)
		if err != nil {
			continue
		}
		if q.Run == run {
			key := q.Kind + ":" + q.Environment
			if answer == "" {
				pending[key] = true
			} else {
				handled[key] = true
			}
			if q.Kind == "permission" && !slices.Contains(names, q.Environment) {
				names = append(names, q.Environment)
			}
		}
		if answer == "" {
			q.Choices = deployChoices(q.Kind)
			open = append(open, q.deployQuestion)
			continue
		}
		if q.Decision != "" {
			j, err := f.jobOf(q.Job)
			if err != nil {
				continue
			}
			list := readDecisions(j)
			i := slices.IndexFunc(list, func(d decision) bool { return d.DecisionID == q.Decision })
			if i < 0 {
				continue
			}
			route, err := f.answerForChat(j, list, i)
			if err != nil || !route.permits(runSessionID()) {
				continue
			}
		}
		v := map[string]any{"question": q.deployQuestion, "choice": answer, "words": q.Words, "commit": q.Commit}
		answered = append(answered, v)
		if deployYes(answer) && !slices.ContainsFunc(c.Deploys, func(d deployEntry) bool {
			if d.Environment != q.Environment || d.Started.Before(at) {
				return false
			}
			switch q.Kind {
			case "permission":
				return q.Commit == d.Commit || q.Run != "" && q.Run == d.Run
			case "data", "setup":
				if q.Planned {
					return !slices.ContainsFunc(q.Items, func(item string) bool { return !slices.Contains(d.Confirmed[q.Kind], item) })
				}
				return slices.Equal(q.Keys, f.deployKeys(deployInput{Commit: d.Commit}, q.deployQuestion))
			default:
				return q.Commit == d.Commit
			}
		}) && f.mayDeploy(ctx, c, deployInput{Environment: q.Environment, Commit: q.Commit, Job: q.Job}, deployCheck{source: source}) == nil {
			continuable = append(continuable, v)
		}
	}
	var questions []deployQuestion
	for _, q := range r.Questions {
		if !handled[q.ID] || q.Kind == "permission" {
			questions = append(questions, q)
			if !pending[q.ID] {
				open = append(open, q)
			}
		}
	}
	out["allow"] = slices.DeleteFunc(names, func(env string) bool {
		return !f.deployAllowed(c, deployInput{Environment: env}, false)
	})
	out["questions"], out["confirmations"], out["answeredConfirmations"], out["continuable"] =
		boundedDeployRows(out, questions), boundedDeployRows(out, open), boundedDeployRows(out, answered), boundedDeployRows(out, continuable)
}

// Retention and the CLI display have separate budgets. Omit older or oversized
// rows from the display, not from the authority used above.
func boundedDeployRows[T any](out map[string]any, rows []T) []T {
	left := maxOutput / 6
	var shown []T
	for i := len(rows) - 1; i >= 0; i-- {
		raw, err := json.Marshal(rows[i])
		if err != nil || len(raw)+1 > left {
			out["deployStatusTruncated"] = true
			continue
		}
		left -= len(raw) + 1
		shown = append(shown, rows[i])
	}
	slices.Reverse(shown)
	return shown
}

func (f *factoryRun) effectiveGuide(c consents, g deployGuide, environment string) deployGuide {
	if environment == "merge" && g["merging"]["Merging into the default branch deploys to"] != "" ||
		environment != "merge" && len(g.missing(environment)) == 0 {
		return g
	}
	if data, ok := readArtifact(f.repo.Main, guideFile); ok {
		digest := contract.Digest(data)
		if slices.ContainsFunc(c.Answers, func(a deployAnswer) bool {
			answer := f.deployAnswer(a)
			return a.Environment == environment && a.Kind == "guide" && a.Guide == digest && answer == "setup"
		}) {
			return parseDeployGuide(string(data))
		}
	}
	return g
}

func (f *factoryRun) deployConfirmed(c consents, req deployInput, q deployQuestion, keys []string) bool {
	var heldAt time.Time
	for _, a := range c.Answers {
		if a.Choice == "hold" && a.Environment == q.Environment && a.Kind == q.Kind && a.At.After(heldAt) {
			heldAt = a.At
		}
	}
	for i := len(c.Answers) - 1; i >= 0; i-- {
		a := c.Answers[i]
		if a.Environment != q.Environment {
			continue
		}
		answer, at := f.deployReply(a)
		if (deployYes(answer) || answer == "setup") && !heldAt.IsZero() && !at.After(heldAt) {
			continue
		}
		if q.Kind == "setup" && a.Kind == "guide" && answer == "setup" &&
			a.Guide != "" && slices.Equal(q.Items, []string{guideFile}) {
			r := f.repo
			r.At = req.Commit
			if data, ok := r.read(guideFile); ok && a.Guide == contract.Digest(data) {
				return true
			}
		}
		if a.Kind != q.Kind {
			continue
		}
		if (q.Kind == "guide" || q.Kind == "again" || q.Kind == "repair") && slices.ContainsFunc(c.Deploys, func(d deployEntry) bool {
			return d.Environment == req.Environment && d.Started.After(a.At) && (q.Kind != "guide" || d.Result == "verified" && !d.Restore)
		}) {
			continue
		}
		if q.Kind == "guide" && answer == "without" && slices.ContainsFunc(c.Deploys, func(p deployEntry) bool {
			return p.ID == req.After && p.Environment == req.Environment && p.Result == "failed" && a.At.Before(p.Started)
		}) {
			return true
		}
		if a.Planned {
			if !f.plannedAnswerMatches(req, a, q.Items) {
				continue
			}
		} else if slices.ContainsFunc(keys, func(key string) bool { return !slices.Contains(a.Keys, key) }) {
			continue
		}
		return deployYes(answer)
	}
	return (q.Kind == "data" || q.Kind == "setup") && f.planDeployConfirmed(req, q.Items)
}

func (f *factoryRun) plannedAnswerMatches(req deployInput, a deployAnswer, items []string) bool {
	job := a.Job
	if job == "" {
		job = req.Job
	}
	if job == "" || strings.TrimSpace(a.Effect) == "" {
		return false
	}
	j, err := f.jobOf(job)
	if err != nil {
		return false
	}
	first := firstDeployApproval(readDecisions(j), a.At)
	return first != "" && f.contains(context.Background(), first, a.Commit) &&
		f.plannedDeployMatches(req.Commit, first, items, a.Items)
}

// An approval is a durable record of the first reviewed work. The candidate's
// history is not evidence: an amend can make a replacement look like the first.
func firstDeployApproval(list []decision, after time.Time) string {
	if after.IsZero() {
		return ""
	}
	for _, d := range list {
		if d.Kind != kindApproval || !d.selected(effectApprove) || d.Receipt == nil {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, d.Receipt.Timestamp)
		if err != nil {
			return ""
		}
		if !at.Before(after) {
			if objectName.MatchString(d.SubjectRevision) {
				return d.SubjectRevision
			}
			return ""
		}
	}
	return ""
}

func (f *factoryRun) plannedDeployMatches(commit, first string, items, planned []string) bool {
	if first == "" {
		return false
	}
	old, next := f.repo, f.repo
	old.At, next.At = first, commit
	return !slices.ContainsFunc(items, func(item string) bool {
		blob, _, ok := old.entry(item)
		target, _, found := next.entry(item)
		return !slices.Contains(planned, item) || !ok || !found || blob != target
	})
}

func (f *factoryRun) planDeployConfirmed(req deployInput, items []string) bool {
	if req.Job == "" || f.store == nil {
		return false
	}
	j, err := f.jobOf(req.Job)
	if err != nil {
		return false
	}
	list := readDecisions(j)
	d, err := f.confirmed(j, list, kindPlan)
	if err != nil || d.input().Source != "user" || d.Receipt == nil {
		return false
	}
	after, _ := time.Parse(time.RFC3339Nano, d.Receipt.Timestamp)
	first := firstDeployApproval(list, after)
	if first == "" {
		return false
	}
	r, _, err := f.location(j)
	if err != nil {
		return false
	}
	doc, ok := r.read(d.Path)
	if !ok || !slices.ContainsFunc(d.Inputs, func(in boundInput) bool {
		return in.Name == d.Path && in.SHA256 == contract.Digest(doc)
	}) {
		return false
	}
	var planned []string
	for _, item := range items {
		if slices.ContainsFunc(strings.Split(string(doc), "\n"), func(line string) bool {
			effect, found := strings.CutPrefix(line, "- **Before deploying:** `"+item+"` to "+req.Environment+": ")
			return found && strings.TrimSpace(effect) != ""
		}) {
			planned = append(planned, item)
		}
	}
	return f.plannedDeployMatches(req.Commit, first, items, planned)
}
