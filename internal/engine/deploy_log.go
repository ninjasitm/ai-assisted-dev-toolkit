package engine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"path"
	"reflect"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

type deployInput struct {
	SchemaVersion                           int
	Op, ID, Environment, Commit, Live       string
	Kind, What, Words, Choice, Job, Request string
	Cause, Health, Evidence, After, Retry   string
	Items                                   []string
	Planned, Restore                        bool
	Cleared                                 []deployClear
}

type deployClear struct {
	Items []string `json:"items"`
	Why   string   `json:"why"`
}

type deployEntry struct {
	ID              string              `json:"id"`
	Environment     string              `json:"environment"`
	Commit          string              `json:"commit"`
	Job             string              `json:"job,omitempty"`
	Session         string              `json:"session,omitempty"`
	Live            string              `json:"live,omitempty"`
	After           string              `json:"after,omitempty"`
	Started         time.Time           `json:"started"`
	Result          string              `json:"result,omitempty"`
	Run             string              `json:"run,omitempty"`
	Request         string              `json:"request,omitempty"`
	Cause           string              `json:"cause,omitempty"`
	Health          string              `json:"health,omitempty"`
	Evidence        string              `json:"evidence,omitempty"`
	Retry           bool                `json:"retry,omitempty"`
	Restore         bool                `json:"restore,omitempty"`
	Attempts        int                 `json:"attempts,omitempty"`
	Retried         bool                `json:"retried,omitempty"`
	Cleared         []deployClear       `json:"cleared,omitempty"`
	MergeCommit     string              `json:"mergeCommit,omitempty"`
	Confirmed       map[string][]string `json:"confirmed,omitempty"`
	OutcomeJob      string              `json:"outcomeJob,omitempty"`
	OutcomeDecision string              `json:"outcomeDecision,omitempty"`
	OutcomeAccepted bool                `json:"outcomeAccepted,omitempty"`
	OutcomeAt       time.Time           `json:"outcomeAt,omitzero"`
	OutcomeWords    string              `json:"outcomeWords,omitempty"`
}

type deployAnswer struct {
	deployQuestion
	Commit, Job, Decision, Words, Choice, Run string
	Guide                                     string
	Effect                                    string
	Keys                                      []string
	Planned                                   bool
	UncertaintyResolved                       bool `json:",omitempty"`
	At                                        time.Time
}

func (c consents) openDeploy(environment string) *deployEntry {
	for i := len(c.Deploys) - 1; i >= 0; i-- {
		d := &c.Deploys[i]
		if d.Result == "" && (environment == "" || d.Environment == environment) {
			return d
		}
	}
	return nil
}

func validDeployEnvironment(s string) bool {
	return s != "" && len(s) <= 100 && strings.TrimSpace(s) == s && strings.ToLower(s) == s &&
		!strings.ContainsFunc(s, unicode.IsControl)
}

func deploySession() string {
	session := runSessionID()
	if len(session) > 256 || strings.ContainsFunc(session, unicode.IsSpace) || strings.ContainsFunc(session, unicode.IsControl) || secretText(session) {
		return ""
	}
	return session
}

func deployOpenError(d *deployEntry) error {
	owner := "an unidentified chat"
	if d.Session != "" {
		owner = "chat " + d.Session
	}
	return refuse("deploy_open", named(d.Environment, "An environment")+" commit "+d.Commit+" is already being deployed by "+owner+
		" since "+d.Started.Format(time.RFC3339)+"; wait for its result, record verified or failed from evidence with deploy ID "+
		d.ID+", or ask the user if the outcome is unknown.")
}

func checkDeploySecrets(req any) error {
	return checkCredentialInput(req, secretText)
}

func checkCredentialInput(req any, matches func(string) bool) error {
	if field := inputCredential(reflect.ValueOf(req), "", matches); field != "" {
		return refuse("secret_text", field+" appears to contain a credential; remove it and retry")
	}
	return nil
}

// Report structure, never the text or user-supplied map key that matched.
func inputCredential(v reflect.Value, field string, matches func(string) bool) string {
	if v.IsValid() && v.Type() == reflect.TypeFor[json.RawMessage]() {
		var decoded any
		if json.Unmarshal(v.Bytes(), &decoded) == nil {
			return inputCredential(reflect.ValueOf(decoded), field, matches)
		}
		return ""
	}
	switch v.Kind() {
	case reflect.String:
		if matches(v.String()) {
			return field
		}
	case reflect.Struct:
		for i := range v.NumField() {
			spec := v.Type().Field(i)
			name, _, _ := strings.Cut(spec.Tag.Get("json"), ",")
			if name == "" {
				name = strings.ToLower(spec.Name[:1]) + spec.Name[1:]
			}
			if found := inputCredential(v.Field(i), strings.TrimPrefix(field+"."+name, "."), matches); found != "" {
				return found
			}
		}
	case reflect.Array, reflect.Slice:
		for i := range v.Len() {
			if found := inputCredential(v.Index(i), field+"[]", matches); found != "" {
				return found
			}
		}
	case reflect.Map:
		for entry := v.MapRange(); entry.Next(); {
			for _, part := range []reflect.Value{entry.Key(), entry.Value()} {
				if found := inputCredential(part, field+"[entry]", matches); found != "" {
					return found
				}
			}
		}
	case reflect.Interface, reflect.Pointer:
		return inputCredential(v.Elem(), field, matches)
	}
	return ""
}

func (f *factoryRun) deployLog(ctx context.Context, in io.Reader) (map[string]any, error) {
	out := map[string]any{}
	var req deployInput
	if contract.Decode(in, &req) != nil || len(req.Items) > 50 || len(req.Cleared) > 50 ||
		len(req.Words)+len(req.What)+len(req.Request)+len(req.Cause)+len(req.Evidence)+len(req.Retry) > 8<<10 {
		return out, invalid("invalid_request", "give a valid deploy-log request")
	}
	if err := checkDeploySecrets(req); err != nil {
		return out, err
	}
	if req.Op != "check" {
		release, err := f.holdPublish()
		if err != nil {
			return out, err
		}
		defer release()
	}
	c, err := f.readConsent()
	if err != nil {
		return out, err
	}
	op := req.Op
	session := deploySession()
	if op == "ask" && req.Kind == "outcome" {
		return f.askDeployOutcome(c, req)
	}
	if op == "verified" || op == "failed" {
		unknown := op == "failed" && req.Health == "unknown"
		for i := range c.Deploys {
			d := &c.Deploys[i]
			if d.ID == req.ID && (d.Result == "" || d.uncertainOutcome() && !unknown && c.latestDeploy(d.Environment) == d) &&
				strings.TrimSpace(req.Evidence) != "" &&
				(op == "verified" || (strings.TrimSpace(req.Cause) != "" && slices.Contains([]string{"ok", "degraded", "down", "unknown"}, req.Health))) {
				if unknown && (session == "" || session != d.Session) {
					if err := f.requireDeployOutcome(d); err != nil {
						return out, err
					}
				}
				d.Result, d.Evidence, d.Cause, d.Health = op, req.Evidence, req.Cause, req.Health
				out["deploy"] = d
				return out, f.writeConsent(c)
			}
		}
		return out, invalid("invalid_result", "name the open deploy, evidence and, if failed, cause and health")
	}
	env := req.Environment
	if !validDeployEnvironment(env) || !objectName.MatchString(req.Commit) {
		return out, invalid("invalid_request", "give a lower-case environment and a full commit")
	}
	if op == "started" {
		if open := c.openDeploy(env); open != nil {
			if session != "" && session == open.Session && req.Commit == open.Commit && req.Job == open.Job &&
				req.After == open.After && req.Restore == open.Restore && (strings.TrimSpace(req.Retry) != "") == open.Retry {
				out["id"], out["deploy"], out["alreadyStarted"] = open.ID, open, true
				return out, nil
			}
			return out, deployOpenError(open)
		}
	}
	if sha, err := f.repo.rev(req.Commit); errors.Is(err, ErrGitUnavailable) {
		return out, err
	} else if sha != req.Commit {
		return out, refuse("commit_unreadable", "the deploy's commit cannot be read")
	}
	out["environment"], out["commit"] = env, req.Commit
	base, to, baseErr := f.deploySource(ctx, op == "started")
	g := f.guideAt(base)
	if errors.Is(baseErr, ErrGitUnavailable) {
		return out, baseErr
	}
	if err := f.repo.gitFailure(); err != nil {
		return out, err
	}
	if op == "ask" {
		answer, err := f.askDeploy(c, req, g)
		if answer != nil {
			return answer, err
		}
		return out, err
	}
	committed := g
	g = f.effectiveGuide(c, g, env)
	if op != "check" && op != "started" {
		return out, invalid("invalid_request", "op must be check, ask, started, verified or failed")
	}
	d := deployEntry{Environment: env, Commit: req.Commit, Job: req.Job, Session: session, Live: req.Live, After: req.After, Started: time.Now().UTC(),
		Request: req.Request, Retry: strings.TrimSpace(req.Retry) != "", Cleared: req.Cleared}
	r := c.Run
	active := r.active(f.runStore())
	if active {
		d.Run = r.StartedAt.Format(time.RFC3339Nano)
	}
	repairPermission := false
	var questions []deployQuestion
	ask := func(kind, what string, items ...string) bool {
		q, keys := f.deployQuestion(req, kind, what, items)
		if kind != "permission" && f.deployConfirmed(c, req, q, keys) {
			return true
		}
		questions = append(questions, q)
		return false
	}
	last := c.latestDeploy(env)
	if last != nil && last.Restore && last.Result == "verified" {
		if i := slices.IndexFunc(c.Deploys, func(d deployEntry) bool { return d.ID == last.After }); i >= 0 {
			last = &c.Deploys[i]
		}
	}
	if last != nil && last.Result == "failed" {
		if last.uncertainOutcome() {
			if err := f.requireDeployOutcome(last); err != nil {
				return out, err
			}
		}
		restore := req.Restore && req.After == last.ID && g[env]["If it fails"] != "" && slices.ContainsFunc(c.Deploys, func(p deployEntry) bool {
			return p.Environment == env && p.Commit == req.Commit && p.Result == "verified"
		}) && !slices.ContainsFunc(c.Deploys, func(p deployEntry) bool {
			return p.After == last.ID && p.Restore
		})
		retry := d.Retry && req.Commit == last.Commit && !last.Retried
		fix := !d.Retry && req.Commit != last.Commit && last.Cause != "unknown" && f.contains(ctx, req.Commit, last.Commit)
		switch {
		case restore:
			d.Restore, d.Attempts, d.Retried = true, last.Attempts, last.Retried
		case req.After == last.ID && !req.Restore && last.Attempts < 3 && (retry || fix):
			d.Attempts, d.Retried = last.Attempts+1, last.Retried || retry
		default:
			ask("repair", "Decide the next step after the failed deploy "+last.ID+".")
		}
		if req.After == last.ID && (restore || retry || fix) && d.Request == "" {
			d.Request = last.Request
		}
		repairPermission = req.After == last.ID && (d.Restore || last.Run == "" && (retry || fix))
	} else if req.Restore || req.After != "" || d.Retry {
		ask("repair", "Decide the next step: no failed deploy supports this repair.")
	}
	if missing := g.missing(env); len(missing) > 0 {
		ask("guide", "Set up DEPLOY.md, or deploy without it this time. Unknown: "+strings.Join(missing, ", ")+".")
	}
	if op == "started" {
		if !f.contains(ctx, base, req.Commit) && !f.mergeDeployJob(ctx, req, g) {
			ask("unmerged", "Deploy this commit before it is merged?")
		}
		if !d.Restore {
			if slices.ContainsFunc(c.Deploys, func(p deployEntry) bool {
				return p.Environment == env && p.Commit == req.Commit && p.Result == "verified"
			}) {
				ask("again", "Deploy this already verified commit again?")
			} else if c.PrunedVerified[env] {
				ask("again", "Confirm this deployment: older verified results for this environment were trimmed.")
			}
		}
	}
	if !d.Restore {
		items, err := f.deployDiff(req, g)
		if err := f.repo.gitFailure(); err != nil {
			return out, err
		}
		if err != nil {
			return out, err
		}
		for _, kind := range []string{"data", "setup", "others"} {
			for _, a := range c.Answers {
				if a.Kind == kind && a.Environment == env && (a.Commit == req.Commit || a.Planned && slices.ContainsFunc(a.Items, func(name string) bool {
					r := f.repo
					r.At = req.Commit
					_, _, exists := r.entry(name)
					return exists
				})) {
					items[kind] = append(items[kind], a.Items...)
				}
			}
			slices.Sort(items[kind])
			for _, item := range slices.Compact(items[kind]) {
				if op == "started" && slices.ContainsFunc(req.Cleared, func(c deployClear) bool {
					return kind == "data" && strings.TrimSpace(c.Why) != "" && slices.Contains(c.Items, item)
				}) {
					if !slices.ContainsFunc(c.Answers, func(a deployAnswer) bool {
						return a.Environment == env && a.Kind == kind && slices.Contains(a.Items, item)
					}) {
						continue
					}
				}
				if ask(kind, "Confirm "+item+" for "+env+".", item) && op == "started" {
					if d.Confirmed == nil {
						d.Confirmed = map[string][]string{}
					}
					d.Confirmed[kind] = append(d.Confirmed[kind], item)
				}
			}
		}
	}
	if err := f.repo.gitFailure(); err != nil {
		return out, err
	}
	if op == "started" {
		if baseErr != nil {
			return out, waiting("base_unknown", "the default branch or its remote could not be read before deploying")
		}
		check := deployCheck{inherit: repairPermission, repairRun: last != nil && req.After == last.ID && last.Run != ""}
		if len(questions) == 0 {
			check.source = func() (deploySourceCheck, error) { return deploySourceCheck{to, committed}, nil }
		}
		if err := f.mayDeploy(ctx, c, req, check); err != nil {
			var failure *factoryError
			if !errors.As(err, &failure) || failure.code != "deploy_held" {
				return out, err
			}
			ask("permission", err.Error())
			if d.Restore {
				out["live"] = req.Live
				if req.Live == "" {
					out["live"] = "unknown"
				}
			}
		}
	}
	if len(questions) > 0 {
		out["questions"] = questions
		return out, &factoryError{contract.ExitDecisionRequired, "decision_required", "Decide the open deploy questions before starting."}
	}
	if op == "check" {
		return out, nil
	}
	if d.ID, err = newID(); err != nil {
		return out, err
	}
	c.Deploys = append(c.Deploys, d)
	if err := f.writeConsent(c); err != nil {
		return out, err
	}
	out["id"], out["deploy"] = d.ID, d
	return out, nil
}

func (f *factoryRun) mergeDeployJob(ctx context.Context, req deployInput, guide deployGuide) bool {
	envs := strings.Split(strings.ToLower(guide["merging"]["Merging into the default branch deploys to"]), ",")
	if !state.ValidJobID(req.Job) || !slices.ContainsFunc(envs, func(s string) bool { return strings.TrimSpace(s) == req.Environment }) {
		return false
	}
	saved := f.req.Job
	f.req.Job = req.Job
	defer func() { f.req.Job = saved }()
	_, w, err := f.approvedWork(ctx)
	return err == nil && req.Commit == w.SHA
}

func (f *factoryRun) deployDiff(req deployInput, g deployGuide) (map[string][]string, error) {
	items := map[string][]string{}
	switch req.Live {
	case "none":
		return items, nil
	case "unknown":
		items["setup"] = []string{"unknown live commit"}
		return items, nil
	}
	if sha, err := f.repo.rev(req.Live); err != nil || sha != req.Live || !objectName.MatchString(sha) {
		return nil, refuse("commit_unreadable", "the running commit cannot be read")
	}
	files, err := f.repo.output("--no-replace-objects", "diff", "--name-only", "-z", "--no-renames", req.Live, req.Commit, "--")
	if err != nil {
		return nil, refuse("commit_unreadable", "the deploy changes cannot be read")
	}
	for _, file := range strings.Split(strings.TrimRight(string(files), "\x00"), "\x00") {
		p := strings.ToLower(file)
		if strings.Contains(p, "migration") || strings.HasSuffix(p, ".sql") || strings.HasPrefix(path.Base(p), "schema.") {
			items["data"] = append(items["data"], file)
		}
		switch {
		case p == "deploy.md", p == ".gitlab-ci.yml", strings.Contains(p, "docker"), strings.HasPrefix(p, ".github/workflows/"),
			strings.HasPrefix(p, "infra/"), strings.HasPrefix(p, "terraform/"), strings.HasSuffix(p, ".tf"),
			p == "vercel.json", p == "netlify.toml", p == "fly.toml", p == "render.yaml", strings.HasPrefix(p, "k8s/"),
			file != "" && slices.ContainsFunc(slices.Collect(maps.Values(g[req.Environment])), func(s string) bool {
				return s == file || strings.Contains(s, "`"+file+"`") || strings.Contains(s, "("+file+")")
			}):
			items["setup"] = append(items["setup"], file)
		}
	}
	if req.Environment == "production" {
		commits, err := f.repo.git("--no-replace-objects", "log", "--format=%H%x09%ae", req.Live+".."+req.Commit, "--")
		if err != nil {
			return nil, refuse("commit_unreadable", "the production changes cannot be read")
		}
		email, _ := f.repo.git("config", "--get", "user.email")
		for _, line := range strings.Split(commits, "\n") {
			sha, author, _ := strings.Cut(line, "\t")
			if objectName.MatchString(sha) && !strings.EqualFold(author, email) && !f.ownDeployCommit(sha) {
				items["others"] = append(items["others"], sha)
			}
		}
	}
	return items, nil
}

func (f *factoryRun) ownDeployCommit(sha string) bool {
	if f.store != nil {
		jobs, _ := f.store.ListJobs()
		return slices.ContainsFunc(jobs, func(j state.Job) bool {
			var merge struct{ Commit string }
			_ = json.Unmarshal(j.Factory["merge"], &merge)
			reviewed := text(j.Factory, "reviewedSha")
			if sha == reviewed || sha == merge.Commit || sha == text(j.Factory, "mergeSha") {
				return true
			}
			approval, _ := latest(readDecisions(j), kindApproval)
			return objectName.MatchString(approval.BaseSHA) && approval.SubjectRevision == reviewed &&
				f.contains(context.Background(), reviewed, sha) && !f.contains(context.Background(), approval.BaseSHA, sha)
		})
	}
	return false
}
