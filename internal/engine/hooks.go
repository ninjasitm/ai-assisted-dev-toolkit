package engine

// What the harness plugin asks: may a bound session do this, and may the user
// release it. The gate only reads; unbind needs a person at a terminal.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	maxGateBytes = 64 << 10
	maxGatePaths = 1024
	timeSlack    = time.Second

	gateAllow   = "allow"
	gateRefuse  = "refuse"
	gateUnbound = "unbound"
	gateError   = "error"
)

func parseTime(s string) (time.Time, error) { return time.Parse(time.RFC3339Nano, s) }

// ---- binding index -------------------------------------------------------

// The index sits beside the per-repository stores, so a binding can be
// recognised from any repository:
//
//	<incarnation>            the repository that owns the job
//	<incarnation>.unbound    the user released its sessions
//	<incarnation>.sessions/  sessions the plugin reported as bound
func indexPath(stateDir, incarnation string) string {
	return filepath.Join(filepath.Dir(stateDir), "index", incarnation)
}

// writeIndex records the owner and lifts an earlier release.
func (f *factoryRun) writeIndex(j state.Job) error {
	return f.privately(j, func() error {
		p := indexPath(f.stateDir, j.Incarnation)
		if err := removePrivate(f.stateDir, p+".unbound"); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return writePrivate(f.stateDir, p, []byte(contract.Digest([]byte(f.repo.Common))))
	})
}

func released(stateDir, incarnation string) bool {
	_, err := lstatPrivate(stateDir, indexPath(stateDir, incarnation)+".unbound")
	return err == nil
}

// ---- gate ----------------------------------------------------------------

type gateRequest struct {
	SchemaVersion int      `json:"schemaVersion"`
	SessionID     string   `json:"sessionID"`
	Job           string   `json:"job,omitempty"`
	Incarnation   string   `json:"incarnation,omitempty"`
	Last          *int     `json:"last,omitempty"`
	Action        string   `json:"action"`
	Paths         []string `json:"paths"`
	Target        string   `json:"target,omitempty"`
	Revision      string   `json:"revision,omitempty"`
	// Call is the harness's ID of the tool call, for Analytics alone. Raw, so
	// that no value of it can fail the request.
	Call json.RawMessage `json:"call,omitempty"`
}

// identity tells one tool call from another, so that a repeated request counts
// once. It is "" without a usable call ID: a repeat cannot be told then.
func (in gateRequest) identity() string {
	var id string
	if json.Unmarshal(in.Call, &id) != nil || id == "" || len(id) > 256 {
		return ""
	}
	return in.SessionID + "\x00" + id
}

type gateReply struct {
	SchemaVersion int    `json:"schemaVersion"`
	Decision      string `json:"decision"`
	Next          string `json:"next,omitempty"`
	Job           string `json:"job,omitempty"`
	Incarnation   string `json:"incarnation,omitempty"`
}

var gateActions = setOf("binding write spec plan build transition complete push pr publish merge preview deploy")

func gateSays(decision, next string) (gateReply, contract.ExitCode) {
	exit := contract.ExitOK
	if decision == gateError {
		exit = contract.ExitFailure
	}
	return gateReply{SchemaVersion: contract.SchemaVersion, Decision: decision, Next: next}, exit
}

// An existing but empty, damaged or inaccessible binding is not absence.
func (f *factoryRun) bindingAbsent(session string) bool {
	dir := f.boundDir(session)
	for _, p := range []string{f.stateDir + ".delivery", filepath.Dir(dir), dir} {
		info, err := os.Lstat(p)
		if errors.Is(err, fs.ErrNotExist) {
			return true
		}
		if err != nil || !info.IsDir() {
			return false
		}
	}
	return false
}

var nameParts = regexp.MustCompile(`^[A-Za-z0-9._@+-]{1,64}(?:/[A-Za-z0-9._@+-]{1,64})*$`)

func refusalName(name string) bool { return len(name) <= 120 && nameParts.MatchString(name) }

// named is a file, branch or environment name for a refusal. The project wrote it
// and an agent reads it, so one that is not a short path of plain names is left out.
func named(name, what string) string {
	if refusalName(name) {
		return name
	}
	return what
}

func verdictOf(next string) (gateReply, contract.ExitCode) {
	if next == "" {
		return gateSays(gateAllow, "")
	}
	return gateSays(gateRefuse, next)
}

// inCheckout reports whether dir or a parent holds a .git entry.
func inCheckout(dir string) bool {
	for {
		if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
			return true
		}
		if filepath.Dir(dir) == dir {
			return false
		}
		dir = filepath.Dir(dir)
	}
}

const nextAsked = "The user's approval of this job is still open: wait for their answer with `nitm factory wait`."

const nextPublish = "A bound job does not push or open requests directly: use `nitm factory publish`, or the user does it in their terminal."

// gateClosed releases ordinary work once a job is merged or abandoned. What it
// still refuses: project configuration, generated records, and every effect.
func (f *factoryRun) gateClosed(action string, paths []string) string {
	switch action {
	case "transition", "spec", "plan", "build", "complete":
		return ""
	case "write":
		for _, given := range paths {
			if !filepath.IsLocal(filepath.FromSlash(given)) {
				return "A file path leaves the checkout; use a path inside it."
			}
			names := []string{path.Clean(given)}
			if real, ok := f.resolved(given); ok {
				names = append(names, real)
			}
			for _, rel := range names {
				lower := strings.ToLower(rel)
				if protected(rel) || (strings.HasPrefix(lower, "factory/jobs/") && path.Base(lower) == "job.json") {
					return named(rel, "This file") + " is project configuration or a generated record; this finished job cannot change it."
				}
			}
		}
		return ""
	}
	return "This job is finished: it publishes, merges and deploys nothing. Start a new job, or the user runs `nitm factory unbind`."
}

const (
	gateMismatch = "The nitm plugin and engine disagree about the gate request; update them together."
	gateLost     = "Restore the private job record, or ask the user to run `nitm factory unbind` for this job in their terminal."
	gateNoRecord = "This session's job binding cannot be read. Continue in a new session with `/nitm:factory start <job>`."
	gateUnclear  = "It is unclear which job this session works on: two were started at the same time. Run `/nitm:factory start <job>` for the one you want, then try again."
)

// gateDecided lets a test change the binding between a decision and its check.
var gateDecided = func() {}

var gateGitTimeout = gitTimeout

// gate answers one question about a session working in root, for the job the
// engine has it bound to.
func gate(root, stateDir string, data []byte) (gateReply, contract.ExitCode) {
	return gateWithGitTimeout(root, stateDir, data, gateGitTimeout)
}

func gateWithGitTimeout(root, stateDir string, data []byte, timeout time.Duration) (gateReply, contract.ExitCode) {
	var in gateRequest
	if len(data) > maxGateBytes || contract.Decode(bytes.NewReader(data), &in) != nil ||
		!(receipt{in.Job, in.Incarnation, in.Last}).wellFormed() || in.SessionID == "" || len(in.SessionID) > 256 ||
		(in.Action == "binding" && in.Job != "") ||
		!gateActions[in.Action] || in.Paths == nil || len(in.Paths) > maxGatePaths {
		return gateSays(gateError, gateMismatch)
	}
	f := &factoryRun{}
	dir, err := filepath.Abs(root)
	if err == nil {
		f.dir, _ = filepath.EvalSymlinks(dir)
	}
	if f.repo, err = findRepo(root); err != nil {
		if in.Action == "binding" || inCheckout(root) {
			return gateSays(gateError, "This Git checkout cannot be read; repair it first.")
		}
		return gateSays(gateAllow, "") // not a checkout of any repository
	}
	f.useGit(context.Background(), timeout)
	if f.stateDir, err = factoryStateDir(f.repo, stateDir); err != nil {
		return gateSays(gateError, gateLost)
	}
	if f.store, err = state.OpenExisting(f.stateDir, state.Options{PrepareJob: trackStages}); err != nil {
		if !errors.Is(err, state.ErrNotFound) {
			return gateSays(gateError, gateLost)
		}
		f.store = nil
	}
	col := collecting(f.store) // for Analytics alone
	for range 8 {
		f.memo = map[string]checked{}
		b, version, err := f.bound(in.SessionID, receipt{in.Job, in.Incarnation, in.Last})
		if err != nil || (b.Job == "" && version == 0) {
			if err == nil && in.Action == "binding" && in.Job == "" && f.bindingAbsent(in.SessionID) {
				return gateSays(gateUnbound, "")
			}
			return gateSays(gateError, gateNoRecord)
		}
		if b.unclear(version) {
			return gateSays(gateRefuse, gateUnclear)
		}
		reply, exit, j := f.decide(in, b)
		gateDecided()
		if !f.unmoved(in.SessionID, b, version, reply.Decision == gateUnbound) {
			continue
		}
		if err := f.repo.gitFailure(); err != nil {
			return gateSays(gateError, err.Error())
		}
		// Only the plugin asks, so a call is a day it was watching; a refusal is
		// counted by a fixed reason. Neither changes the answer.
		if j.Factory != nil {
			switch reply.Decision {
			case gateRefuse:
				observeOne(f.store, col, j, in.identity(), blockReason(in.Action, reply.Next))
			case gateAllow:
				observeOne(f.store, col, j, "", "")
			}
		}
		return reply, exit
	}
	return gateSays(gateError, "This session changed jobs while the step was checked; try it again.")
}

// decide is the answer for a session bound to b. The job is empty when none was
// judged.
func (f *factoryRun) decide(in gateRequest, b receipt) (gateReply, contract.ExitCode, state.Job) {
	none := func(decision, next string) (gateReply, contract.ExitCode, state.Job) {
		reply, exit := gateSays(decision, next)
		return reply, exit, state.Job{}
	}
	if released(f.stateDir, b.Incarnation) {
		return none(gateUnbound, "")
	}
	j, err := f.jobOf(b.Job)
	if errors.Is(err, contract.ErrUnsupportedVersion) {
		return none(gateError, incompatibleJobMessage(b.Job))
	}
	if err != nil && !errors.Is(err, state.ErrNotFound) {
		return none(gateError, gateLost)
	}
	if err != nil || j.Incarnation != b.Incarnation {
		owner, ownerErr := readPrivate(f.stateDir, indexPath(f.stateDir, b.Incarnation), 256)
		if in.Action != "binding" && ownerErr == nil && string(owner) != contract.Digest([]byte(f.repo.Common)) {
			return none(gateAllow, "") // bound to a job of an unrelated repository
		}
		return none(gateError, gateLost)
	}
	if j.Factory == nil {
		return none(gateError, gateLost)
	}
	if in.Action == "binding" {
		return gateReply{SchemaVersion: contract.SchemaVersion, Decision: gateAllow, Job: b.Job, Incarnation: b.Incarnation}, contract.ExitOK, state.Job{}
	}
	reply, exit := f.gateJob(in, j)
	return reply, exit, j
}

// gateJob is what job j says about the action.
func (f *factoryRun) gateJob(in gateRequest, j state.Job) (gateReply, contract.ExitCode) {
	if !isPractice(f.repo) && (in.Action == "deploy" || in.Action == "merge" && strings.HasPrefix(in.Target, "pr:")) {
		p, preview := f.preview()
		if c, err := f.readConsent(); err == nil && c.openDeploy("") != nil && in.Target != "" && len(in.Target) <= 1024 &&
			!(in.Action == "deploy" && preview && p.deployTarget(in.Target)) {
			revision := in.Revision
			var envs []string
			var guide deployGuide
			if in.Action == "deploy" {
				data, _ := readArtifact(f.repo.Main, "DEPLOY.md")
				guide = parseDeployGuide(string(data))
				envs = deployTargetEnvironments(in.Target, guide)
				// The adapter reads tag refs directly, so an annotated tag
				// arrives as its object ID rather than the commit it names.
				if objectName.MatchString(revision) && !slices.ContainsFunc(c.Deploys, func(d deployEntry) bool {
					return d.Commit == revision || d.MergeCommit == revision
				}) {
					if sha, err := f.repo.rev(revision); err == nil {
						revision = sha
					}
				}
			}
			var blocked error
			var wrongCheckout *deployEntry
			for _, d := range c.Deploys {
				if d.Result != "" {
					continue
				}
				if revision != "" && revision != d.Commit && revision != d.MergeCommit {
					if in.Action == "deploy" && d.Session == in.SessionID && matchesDeployEnvironments(envs, d.Environment, guide) {
						wrongCheckout = &d
					}
					continue
				}
				if in.Action == "merge" {
					if revision == "" || !f.deployRequestMatches(d.Job, in.Target) {
						continue
					}
				} else if revision == "" && len(envs) == 0 || !matchesDeployEnvironments(envs, d.Environment, guide) {
					continue
				}
				commit := revision
				if commit == "" {
					commit = d.Commit
				}
				if err := f.mayDeploy(context.Background(), c, deployInput{Environment: d.Environment, Commit: commit}, deployCheck{use: true, actor: &in.SessionID}); err != nil {
					if errors.Is(err, ErrGitUnavailable) {
						return gateSays(gateError, err.Error())
					}
					blocked = err
					continue
				}
				return gateSays(gateAllow, "")
			}
			if blocked != nil {
				return gateSays(gateRefuse, blocked.Error())
			}
			if in.Action == "merge" {
				return gateSays(gateRefuse, "Name the request and pin the open deploy's commit with `gh pr merge --match-head-commit` or `glab mr merge --sha`, or use `nitm factory merge` for the approved job.")
			}
			if wrongCheckout != nil {
				return gateSays(gateRefuse, "The open deploy to "+named(wrongCheckout.Environment, "an environment")+" is for "+wrongCheckout.Commit+
					". Run from a checkout of "+wrongCheckout.Commit+" or record the intended deploy with `nitm factory deploy-log`; to roll back, record the last verified commit as a restore.")
			}
			return gateSays(gateRefuse, "Use the commit and environment of the open deploy, or record the intended deploy with `nitm factory deploy-log` first.")
		}
	}
	if cleaned(j) {
		// Launching work is refused; the session may still edit and move on.
		switch in.Action {
		case "spec", "plan", "build", "complete":
			return gateSays(gateRefuse, "This job is archived and takes no more work.")
		}
	}
	if closedStage(j.State) {
		return verdictOf(f.gateClosed(in.Action, in.Paths))
	}
	list := readDecisions(j)
	switch in.Action {
	case "write":
		return verdictOf(f.gateWrite(j, list, in.Paths))
	case "spec":
		return verdictOf(f.gateSpec(j))
	case "plan":
		return verdictOf(f.gatePlan(j, list))
	case "build":
		return verdictOf(f.gateImplement(j, list))
	case "transition":
		if stageRank[j.State] >= 2 && !f.disposed(j) {
			return verdictOf(nextInitiative)
		}
		return gateSays(gateAllow, "")
	case "complete":
		return verdictOf(f.gateComplete(j, list))
	case "push", "pr":
		return verdictOf(nextPublish)
	case "publish":
		// `nitm factory publish` also needs the user's private consent.
		return verdictOf(f.gatePublish(j, list))
	}
	if in.Target == "" || len(in.Target) > 1024 || (in.Revision != "" && !objectName.MatchString(in.Revision)) {
		return gateSays(gateError, gateMismatch)
	}
	if in.Action == "merge" && strings.HasPrefix(in.Target, "pr:") {
		return verdictOf(f.gateMerge(j, list, in.Action, in.Target, in.Revision))
	}
	if in.Revision == "" {
		return gateSays(gateRefuse, "Name the branch or full commit for this "+in.Action+" so the job can check it.")
	}
	if in.Action == "deploy" {
		return verdictOf(f.gateDeploy(j, in.Target, in.Revision))
	}
	return verdictOf(f.gateMerge(j, list, in.Action, in.Target, in.Revision))
}

func canonicalDeployEnv(env string, guide deployGuide) string {
	if env == "prod" && (guide["prod"] == nil || guide["production"] == nil) {
		return "production"
	}
	return env
}

func matchesDeployEnvironments(named []string, reserved string, guide deployGuide) bool {
	return !slices.ContainsFunc(named, func(env string) bool {
		return canonicalDeployEnv(env, guide) != canonicalDeployEnv(reserved, guide)
	})
}

func (f *factoryRun) deployRequestMatches(job, target string) bool {
	if job == "" {
		return true // No request was recorded for this deployment.
	}
	j, err := f.jobOf(job)
	if err != nil {
		return false
	}
	address := readPublication(j).URL
	return address == "" || target == "pr:"+path.Base(address) || target == "pr:"+address
}

// The adapter supplies a command, not a provider-verified environment. Match
// explicit environment selectors; do not guess from implicit tool defaults.
func deployTargetEnvironments(target string, guide deployGuide) (envs []string) {
	words := strings.Fields(target)
	if len(words) == 0 {
		return nil
	}
	tool := path.Base(words[0])
	scriptTool := slices.Contains([]string{"npm", "pnpm", "yarn", "bun"}, tool)
	known := func(env string) {
		env = canonicalDeployEnv(strings.ToLower(env), guide)
		if env == "prod" || env == "production" {
			envs = append(envs, env)
			return
		}
		for name, section := range guide {
			if section != nil && name != "rules" && name != "merging" && canonicalDeployEnv(name, guide) == env {
				envs = append(envs, env)
				break
			}
		}
	}
	if len(words) > 1 && scriptTool {
		script := words[1]
		if script == "run" && len(words) > 2 {
			script = words[2]
		}
		if env, ok := strings.CutPrefix(script, "deploy:"); ok {
			known(env)
		}
	}
	if len(words) > 1 && strings.HasPrefix(tool, "deploy.") {
		known(words[1])
	}
	for i, word := range words[1:] {
		flag, env, assigned := strings.Cut(word, "=")
		switch {
		case word == "--":
			if !scriptTool {
				return envs
			}
		case (tool == "make" || tool == "just") && strings.HasPrefix(word, "deploy-") &&
			!slices.Contains([]string{"-C", "--directory", "-f", "--file", "--makefile", "-I", "--include-dir"}, words[i]):
			known(strings.TrimPrefix(word, "deploy-"))
		case tool == "kubectl" && flag == "--context":
			if !assigned && i+2 < len(words) {
				env = words[i+2]
			}
			known(env)
		case (words[0] == "vercel" || words[0] == "netlify") && (word == "--prod" || words[0] == "vercel" && word == "--production"):
			envs = append(envs, "production")
		case tool != "vercel" && flag == "--env" || flag == "--environment" || flag == "--stage" || flag == "--config-env" ||
			words[0] == "vercel" && flag == "--target" || (words[0] == "wrangler" || words[0] == "railway") && flag == "-e" ||
			(words[0] == "serverless" || words[0] == "sls") && flag == "-s":
			if !assigned && i+2 < len(words) {
				env = words[i+2]
			}
			if env != "" && !strings.HasPrefix(env, "-") && !(flag == "--env" && strings.Contains(env, "=")) {
				envs = append(envs, strings.ToLower(env))
			}
		case len(words) == 2 && words[0] == "deploy" && !strings.HasPrefix(word, "-"):
			envs = append(envs, strings.ToLower(word))
		}
	}
	return envs
}

// gatePublish is what publication needs beyond the user's private consent.
func (f *factoryRun) gatePublish(j state.Job, list []decision) string {
	if stoppedDoc(j.Factory) {
		return nextStopped
	}
	if next := f.missing(j, list, "merged"); next != "" {
		return next
	}
	if !effectStages[j.State] {
		return nextStage
	}
	// The approver's word is not enough where the user was asked as well.
	if _, err := f.confirmed(j, list, kindApproval); err != nil &&
		slices.ContainsFunc(list, func(d decision) bool { return d.Kind == kindApproval && d.Status == statusPending }) {
		return nextAsked
	}
	_, mode, next := f.destination()
	if next == "" && mode == "local" {
		return nextMergeLocal
	}
	return next
}

// destination is the configured base and merge mode, or what is missing.
func (f *factoryRun) destination() (base, mode, next string) {
	base, mode = f.setting("DEFAULT_BRANCH"), f.setting("MERGE_MODE")
	if base == "" || (mode != "local" && mode != "push-mr") {
		next = "Factory settings are incomplete: factory/README.md needs DEFAULT_BRANCH and MERGE_MODE (local or push-mr)."
	}
	return base, mode, next
}

func (f *factoryRun) gateSpec(j state.Job) string {
	return f.prdUnconfirmed(j, readDecisions(j))
}

func (f *factoryRun) gatePlan(j state.Job, list []decision) string {
	if !specRequired(j) {
		return ""
	}
	if _, err := f.confirmed(j, list, kindSpec); err != nil {
		return f.confirmFirst(j, nextSpec, "spec.md")
	}
	return ""
}

// gateImplement is what implementation needs: the confirmed Spec and Plan and
// a passing approach review.
func (f *factoryRun) gateImplement(j state.Job, list []decision) string {
	if stoppedDoc(j.Factory) {
		return nextStopped
	}
	if next := f.missing(j, list, "build"); next != "" {
		return next
	}
	if !f.approachPassed(j, list) {
		return nextApproach
	}
	return ""
}

// Harness and Factory configuration. A change needs to be part of the
// confirmed Plan, by name.
var protectedPaths = []string{
	"factory/README.md", "factory/worktree-bootstrap.md",
	"opencode.json", "opencode.jsonc", ".opencode/",
	".claude/settings.json", ".claude/settings.local.json", ".codex/",
	".mcp.json", ".vscode/mcp.json", ".cursor/mcp.json",
}

func protected(rel string) bool {
	// Case-insensitive filesystems reach the same file by any spelling.
	lower := strings.ToLower(rel)
	return slices.ContainsFunc(protectedPaths, func(p string) bool {
		p = strings.ToLower(p)
		return lower == p || (strings.HasSuffix(p, "/") && strings.HasPrefix(lower, p))
	})
}

// planNames reports that the confirmed Plan or its task list names exactly
// rel, not a longer path that contains it.
func (f *factoryRun) planNames(j state.Job, list []decision, rel string) bool {
	plan, err := f.confirmed(j, list, kindPlan)
	if err != nil {
		return false
	}
	s, err := f.current(j, list, plan)
	if err != nil {
		return false
	}
	names := strings.FieldsFunc(string(s.source), func(r rune) bool {
		return unicode.IsSpace(r) || strings.ContainsRune("`\"'()[]{}<>,;:|*=", r)
	})
	return slices.ContainsFunc(names, func(name string) bool {
		return path.Clean(strings.TrimRight(name, ".!?")) == rel
	})
}

// resolved is the location rel really names, relative to the checkout or the
// main checkout; ok is false when it is outside both.
func (f *factoryRun) resolved(rel string) (string, bool) {
	p := filepath.Join(f.repo.Checkout, filepath.FromSlash(rel))
	rest := ""
	for depth := 0; depth < 64; depth++ {
		real, err := filepath.EvalSymlinks(p)
		if err == nil {
			p = filepath.Join(real, rest)
			break
		}
		if filepath.Dir(p) == p {
			return "", false
		}
		p, rest = filepath.Dir(p), filepath.Join(filepath.Base(p), rest)
	}
	for _, root := range []string{f.repo.Checkout, f.repo.Main} {
		if out, err := filepath.Rel(root, p); err == nil && filepath.IsLocal(out) {
			return filepath.ToSlash(out), true
		}
	}
	return "", false
}

func (f *factoryRun) gateWrite(j state.Job, list []decision, paths []string) string {
	dir := text(j.Factory, "feature_dir")
	var outcome struct{ PRD string }
	_ = json.Unmarshal(j.Factory["outcome"], &outcome)
	implementation, seen := false, map[string]bool{}
	for _, given := range paths {
		if !filepath.IsLocal(filepath.FromSlash(given)) {
			return "A file path leaves the checkout; use a path inside it."
		}
		names := []string{path.Clean(given)}
		if real, ok := f.resolved(given); ok {
			names = append(names, real)
		}
		for _, rel := range names {
			if seen[rel] {
				continue
			}
			seen[rel] = true
			lower := strings.ToLower(rel)
			switch {
			case strings.HasPrefix(lower, "factory/jobs/") && path.Base(lower) == "job.json":
				return "job.json is written only by `nitm factory transition`."
			case protected(rel):
				if stoppedDoc(j.Factory) {
					return nextStopped
				}
				if !f.planNames(j, list, rel) {
					return named(rel, "This file") + " is project configuration. It can change only when the confirmed Plan names it."
				}
			case strings.HasPrefix(rel, "factory/jobs/"):
			case rel == dir+"/spec.md":
				if next := f.gateSpec(j); next != "" {
					return next
				}
			case rel == dir+"/plan.md" || rel == dir+"/tasks.md":
				if next := f.gatePlan(j, list); next != "" {
					return next
				}
			case strings.HasPrefix(rel, dir+"/") || rel == outcome.PRD || rel == "docs/roadmap.json" || rel == "docs/roadmap.md":
			default:
				implementation = true
			}
		}
	}
	if implementation {
		return f.gateImplement(j, list)
	}
	return ""
}

func (f *factoryRun) gateComplete(j state.Job, list []decision) string {
	if next := f.missing(j, list, "review"); next != "" {
		return next
	}
	switch j.State {
	case "build", "review", "approve", "awaiting-human", "needs-human", "merged":
	default:
		return "Completion needs a job that has been built."
	}
	r, _, err := f.location(j)
	if err == nil {
		if next := r.qaProblem(text(j.Factory, "feature_dir")); next != "" {
			return next
		}
		var head string
		if head, err = r.head(); err == nil && verified(r.read, head, j.Evidence) {
			return ""
		}
	}
	return "Run the tests on the current commit and record the evidence before completion."
}

// previewing reports that job j is in an eligible preview of exactly sha: the
// approver approved this commit and its evidence as they are now.
func (f *factoryRun) previewing(j state.Job, sha string) bool {
	_, active := f.preview()
	list := readDecisions(j)
	return active && j.State == "needs-human" && text(j.Factory, "substate") == "preview" &&
		text(j.Factory, "previewStep") != "" && text(j.Factory, "previewJobSha") == sha &&
		text(j.Factory, "reviewedSha") == sha && f.eligible(j, list) == "" && f.approverPassed(j, list)
}

// batch is the other jobs previewed together with j.
func (f *factoryRun) batch(j state.Job) (others []state.Job) {
	var batch struct{ IDs []string }
	_ = json.Unmarshal(j.Factory["previewBatch"], &batch)
	for _, id := range batch.IDs {
		if id == j.ID {
			continue
		}
		other, err := f.store.GetJob(id)
		if err != nil || other.Factory == nil {
			other = state.Job{ID: id}
		}
		others = append(others, other)
	}
	return others
}

func (f *factoryRun) gateMerge(j state.Job, list []decision, action, target, revision string) string {
	if strings.HasPrefix(target, "pr:") {
		if readPublication(j).URL != "" {
			return "Merge this job with `nitm factory merge " + j.ID + "`, or the user merges on the forge."
		}
		return "Merging a pull or merge request is the user's step on the forge."
	}
	if stoppedDoc(j.Factory) && !(action == "merge" && target == "factory/"+j.ID) {
		return nextStopped
	}
	// Updating the job's own branch publishes nothing.
	if own := "factory/" + j.ID; action == "merge" && target == own && text(j.Factory, "branch") == own {
		return ""
	}
	base, mode, incomplete := f.destination()
	if incomplete != "" {
		return incomplete
	}
	if target != base {
		return "Only " + named(base, "the default branch") + " or this job's branch can be a merge target."
	}
	if mode == "push-mr" {
		return "MERGE_MODE is push-mr: the default branch is merged on the forge, not here."
	}
	if f.previewing(j, revision) {
		return ""
	}
	// A batch preview merges each member's pinned commit.
	for _, other := range f.batch(j) {
		if other.Factory != nil && f.previewing(other, revision) {
			return ""
		}
	}
	if action == "preview" {
		return "This commit is not in an eligible preview."
	}
	if next := f.missing(j, list, "merged"); next != "" {
		return next
	}
	if !effectStages[j.State] {
		return nextStage
	}
	if revision != text(j.Factory, "reviewedSha") {
		return "Merge the approved commit " + text(j.Factory, "reviewedSha") + " by its full SHA."
	}
	return ""
}

// gateDeploy allows only the local preview deploy of a commit the preview
// recorded. Every other deploy is the user's.
func (f *factoryRun) gateDeploy(j state.Job, target, revision string) string {
	const refused = "Only the configured preview deploy of the previewed commit is allowed here; other deploys are the user's step. Record this deploy first with `nitm factory deploy-log`; it tells you what to ask the user."
	const stale = "Only the configured preview deploy of an approved, unchanged preview is allowed: get a current approver verdict first."
	p, active := f.preview()
	if !active || j.State != "needs-human" || text(j.Factory, "substate") != "preview" || text(j.Factory, "previewStep") == "" {
		return refused
	}
	base, _, incomplete := f.destination()
	if incomplete != "" || !p.deployTarget(target) {
		return refused
	}
	// A deploy builds the directory it runs in, so that is what is checked.
	if f.dir != f.repo.Main {
		return "The configured preview deploy runs only from the root of the main checkout: run it there."
	}
	if !f.holds(base, revision) {
		return refused
	}
	if next := f.untracked(); next != "" {
		return next
	}
	var prior struct{ SHA string }
	var batch struct{ Record struct{ Combined string } }
	var fingerprint struct{ SHA string }
	_ = json.Unmarshal(j.Factory["previewPriorRunning"], &prior)
	_ = json.Unmarshal(j.Factory["previewBatch"], &batch)
	_ = json.Unmarshal(j.Factory["previewFingerprint"], &fingerprint)
	members := append(f.batch(j), j)
	// Putting back what ran before a recorded failure needs no approval, as
	// long as none of the previewed work is in it.
	if text(j.Factory, "previewStep") == "failure" && revision == prior.SHA && f.without(members, revision) {
		return ""
	}
	if !slices.Contains([]string{text(j.Factory, "previewCommit"), text(j.Factory, "previewRunning"), batch.Record.Combined, prior.SHA, fingerprint.SHA}, revision) {
		return refused
	}
	approved := map[string]bool{}
	for _, member := range members {
		if member.Factory == nil || !f.previewing(member, text(member.Factory, "previewJobSha")) {
			return stale
		}
		approved[text(member.Factory, "previewJobSha")] = true
	}
	return f.merges(revision, approved)
}

// holds reports that the main checkout, which a deploy builds, is on base at
// revision with no uncommitted change to a tracked file.
func (f *factoryRun) holds(base, revision string) bool {
	r, err := findRepo(f.repo.Main)
	r.check = f.repo.check
	if err != nil || r.branch() != base {
		return false
	}
	if head, err := r.head(); err != nil || head != revision {
		return false
	}
	// The UI's own settings file is the one allowed change.
	dirty, err := r.git("--work-tree="+r.Checkout, "status", "--porcelain", "--untracked-files=no", "--",
		":/", ":(top,exclude).nitm/factory-ui.json")
	return err == nil && strings.TrimSpace(dirty) == ""
}

// untracked names the files a deploy would build that no commit has. The
// Factory's own records and its UI settings are not build inputs.
func (f *factoryRun) untracked() string {
	out, err := f.repo.git("-C", f.repo.Main, "--work-tree="+f.repo.Main, "ls-files", "-z", "--others", "--exclude-standard", "--",
		":/", ":(top,exclude)factory/jobs", ":(top,exclude)factory/archive", ":(top,exclude).nitm/factory-ui.json")
	if err != nil {
		return "The preview deploy is refused: untracked files in the main checkout could not be listed."
	}
	names := strings.FieldsFunc(out, func(r rune) bool { return r == 0 })
	if len(names) == 0 {
		return ""
	}
	shown, size := []string{}, 0
	for _, name := range names {
		if !refusalName(name) {
			continue
		}
		name = strconv.Quote(name)
		if size += len(name) + 2; size > 700 {
			break
		}
		shown = append(shown, name)
	}
	list := strings.Join(shown, ", ")
	if more := len(names) - len(shown); more > 0 && len(shown) == 0 {
		list = fmt.Sprintf("%d (see `git status -uall`)", more)
	} else if more > 0 {
		list += fmt.Sprintf(" and %d more (see `git status -uall`)", more)
	}
	return "The preview deploy would build untracked files: " + list + ". Move them out of the main checkout, or ask the user what they are."
}

// merges says why revision is not exactly the clean preview merges of the
// approved commits, one each, on top of what was there; "" when it is.
func (f *factoryRun) merges(revision string, approved map[string]bool) string {
	const other = "Only the configured preview deploy of the previewed commit is allowed here; other deploys are the user's step."
	const repair = " Do not deploy. Tell the user: once they restore the default branch, rework the job, bring the default branch into its branch, then review and preview it again."
	for at := revision; len(approved) > 0; {
		line, err := f.repo.git("rev-list", "--parents", "-n", "1", at)
		parents := strings.Fields(line)
		if err != nil || len(parents) != 3 || !approved[parents[2]] {
			return other
		}
		tree, err := f.repo.git("rev-parse", "--verify", "-q", at+"^{tree}")
		if err != nil {
			return other
		}
		clean, err := f.repo.git("--work-tree="+f.repo.Main, "merge-tree", "--write-tree", "--no-messages", parents[1], parents[2])
		var exit *exec.ExitError
		switch {
		case errors.As(err, &exit) && exit.ExitCode() == 1:
			return "The preview deploy is refused: this merge needed conflict resolution, which nobody reviewed." + repair
		case err != nil:
			return "The preview deploy is refused: the merge could not be compared with a clean one (this needs Git 2.38 or later)."
		case clean != tree:
			return "The preview deploy is refused: this commit is not the clean merge of its two parents." + repair
		}
		delete(approved, parents[2])
		at = parents[1]
	}
	return ""
}

// without reports that no previewed commit is part of revision.
func (f *factoryRun) without(members []state.Job, revision string) bool {
	for _, member := range members {
		sha := ""
		if member.Factory != nil {
			sha = text(member.Factory, "previewJobSha")
		}
		if !objectName.MatchString(sha) {
			return false
		}
		base, err := f.repo.git("merge-base", sha, revision)
		if err != nil || strings.TrimSpace(base) == sha {
			return false
		}
	}
	return true
}

// ---- unbind and session reports ------------------------------------------

type hookResult struct {
	SchemaVersion int              `json:"schemaVersion"`
	Outcome       contract.Outcome `json:"outcome"`
	Code          string           `json:"code,omitempty"`
	Error         string           `json:"error,omitempty"`
	Job           string           `json:"job,omitempty"`
}

func hook(exit contract.ExitCode, code, message, job string) (hookResult, contract.ExitCode, error) {
	return hookResult{contract.SchemaVersion, exit.Outcome(), code, message, job}, exit, nil
}

// hookFailed says what err does when it is a refusal, else message.
func hookFailed(err error, message, job string) (hookResult, contract.ExitCode, error) {
	var fe *factoryError
	if errors.As(err, &fe) {
		return hook(fe.exit, fe.code, fe.text, job)
	}
	return hook(contract.ExitFailure, "failed", message, job)
}

// incarnationOf reads the job's incarnation from the record, or from job.json
// when the record is lost.
func (f *factoryRun) incarnationOf() (string, bool) {
	if f.store != nil {
		if j, err := f.store.GetJob(f.req.Job); err == nil {
			return j.Incarnation, true
		}
	}
	data, err := f.readMirror()
	if err != nil {
		return "", false
	}
	doc, _ := parseMirror(data)
	incarnation := text(doc, "incarnation")
	return incarnation, replyIDPattern.MatchString(incarnation)
}

// unbind releases the sessions bound to a job. Only a person at a terminal who
// types the job id can do it; no flag replaces that.
func unbind(root, stateDir, job string, terminal bool, in io.Reader, prompt io.Writer) (hookResult, contract.ExitCode, error) {
	if !terminal {
		return hook(contract.ExitRefused, "terminal_required", "run this yourself in an interactive terminal", job)
	}
	if !state.ValidJobID(job) {
		return hook(contract.ExitFailure, "invalid_request", "not a valid job id", "")
	}
	f, err := openReader(root, stateDir)
	if err != nil {
		return hook(contract.ExitFailure, "not_a_repository", "the job record cannot be opened from here", job)
	}
	if stateDir, err = factoryStateDir(f.repo, stateDir); err != nil {
		return hook(contract.ExitFailure, "state_unsafe", "the state directory is not usable", job)
	}
	f.req.Job = job
	incarnation, ok := f.incarnationOf()
	if !ok {
		return hook(contract.ExitFailure, "job_not_found", "no such job", job)
	}
	fmt.Fprintf(prompt, "Release every session bound to job %s? Its gates stop until the job is resumed.\nType the job id to confirm: ", job)
	line, _ := bufio.NewReader(io.LimitReader(in, 256)).ReadString('\n')
	if strings.TrimSpace(line) != job {
		return hook(contract.ExitRefused, "not_confirmed", "the typed text is not the job id; nothing changed", job)
	}
	// Asked now: the user may have taken a while.
	if err := storeUnmounted(stateDir); err != nil {
		return hookFailed(err, "", job)
	}
	p := indexPath(stateDir, incarnation)
	if err := writePrivate(stateDir, p+".unbound", nil); err != nil {
		return hookFailed(err, "the release could not be saved", job)
	}
	f.forgetSessions(p + ".sessions")
	return hook(contract.ExitOK, "", "", job)
}

// forgetSessions removes the reports in dir, then dir if that leaves it empty.
// Anything else there, or a link or mount on the way, stays: the release already
// holds without this.
func (f *factoryRun) forgetSessions(dir string) {
	entries, _ := listPrivate(f.stateDir, dir)
	for _, e := range entries {
		if e.Type().IsRegular() && sessionReportName.MatchString(e.Name()) {
			_ = f.removeOwned(filepath.Join(dir, e.Name()))
		}
	}
	if f.private(dir) == nil {
		_ = removePrivate(f.stateDir, dir)
	}
}

var sessionReportName = regexp.MustCompile(`^[0-9a-f]{64}$`)

type sessionReport struct {
	SchemaVersion int    `json:"schemaVersion"`
	Job           string `json:"job"`
	Incarnation   string `json:"incarnation"`
	SessionID     string `json:"sessionID"`
	Bound         bool   `json:"bound"`
}

// reportSession records that the plugin holds, or dropped, a binding. It is a
// hint for the view and grants nothing.
func reportSession(root, stateDir string, data []byte) (hookResult, contract.ExitCode, error) {
	var in struct {
		sessionReport
		DecisionID string `json:"decisionID,omitempty"`
	}
	if err := contract.Decode(bytes.NewReader(data), &in); err != nil {
		return hook(contract.ExitFailure, "invalid_request", decodeFault(err), "")
	}
	if len(data) > maxGateBytes || !state.ValidJobID(in.Job) || in.SessionID == "" || len(in.SessionID) > 256 ||
		(in.DecisionID != "" && (!in.Bound || !replyIDPattern.MatchString(in.DecisionID))) {
		return hook(contract.ExitFailure, "invalid_request", "request does not match the schema", "")
	}
	f, err := openReader(root, stateDir)
	if err != nil || f.store == nil {
		return hook(contract.ExitFailure, "job_not_found", "no such job", in.Job)
	}
	if stateDir, err = factoryStateDir(f.repo, stateDir); err != nil {
		return hook(contract.ExitFailure, "state_unsafe", "the state directory is not usable", in.Job)
	}
	j, err := f.store.GetJob(in.Job)
	if err != nil || j.Incarnation != in.Incarnation || cleaned(j) || released(stateDir, j.Incarnation) {
		return hook(contract.ExitRefused, "not_bound", "there is no such binding", in.Job)
	}
	if in.Bound {
		// Asked right before a send: the binding as it is now.
		b, _, err := f.bound(in.SessionID, receipt{})
		mine := err == nil && b.same(receipt{Job: j.ID, Incarnation: j.Incarnation})
		if in.DecisionID != "" {
			mine = false
			if err == nil {
				mine, err = f.receivesNow(in.SessionID, j, in.DecisionID, b)
			}
			if err != nil {
				return hookFailed(err, "the answer's receiver could not be checked", in.Job)
			}
		}
		if !mine || released(stateDir, j.Incarnation) {
			return hook(contract.ExitRefused, "not_bound", "the session does not work on this job", in.Job)
		}
		if in.DecisionID != "" && b.Job != j.ID {
			// Checking a cross-job answer is not a heartbeat on that job.
			return hook(contract.ExitOK, "", "", in.Job)
		}
	}
	if !in.Bound {
		err = f.privately(j, func() error { return removePrivate(f.stateDir, f.reportPath(j, in.SessionID)) })
		if errors.Is(err, fs.ErrNotExist) {
			err = nil
		}
	} else {
		err = f.saveReport(j, in.SessionID)
	}
	if over(err) {
		return hook(contract.ExitRefused, "not_bound", "there is no such binding", in.Job)
	}
	if err != nil {
		return hookFailed(err, "the report could not be saved", in.Job)
	}
	return hook(contract.ExitOK, "", "", in.Job)
}

func (f *factoryRun) reportPath(j state.Job, session string) string {
	return filepath.Join(indexPath(f.stateDir, j.Incarnation)+".sessions", strings.TrimPrefix(contract.Digest([]byte(session)), "sha256:"))
}

func (f *factoryRun) saveReport(j state.Job, session string) error {
	return f.privately(j, func() error {
		return writePrivate(f.stateDir, f.reportPath(j, session), []byte(time.Now().UTC().Format(time.RFC3339)))
	})
}

// sessionFresh is how long a session report says anything.
const sessionFresh = 10 * time.Minute

// receiver is the honest signal of who can take an answer now.
func (f *factoryRun) receiver(j state.Job) DeliveryView {
	out := DeliveryView{Receiver: "unknown"}
	dir := f.stateDir
	if released(dir, j.Incarnation) || f.undeliverable(j) {
		return out
	}
	run, err := f.deliveryRun()
	if err != nil {
		return out
	}
	list := readDecisions(j)
	exclusive := false
	for i, d := range list {
		if d.Status != statusPending && !requiresPickup(j, d) {
			continue
		}
		route, err := f.answerReceiver(run, j, list, i)
		if err != nil {
			return DeliveryView{Receiver: "unknown"}
		}
		if !route.exclusive {
			continue
		}
		exclusive = true
		if route.session == "" {
			continue
		}
		b, _, err := f.bound(route.session, receipt{})
		if err != nil || b.Job == "" || released(dir, b.Incarnation) ||
			!route.receives(route.session, b.same(receipt{Job: j.ID, Incarnation: j.Incarnation})) {
			continue
		}
		if current, err := f.jobOf(b.Job); err == nil && current.Incarnation == b.Incarnation && !cleaned(current) {
			name := strings.TrimPrefix(contract.Digest([]byte(route.session)), "sha256:")
			if at := f.sessionSeen(current, name); at != "" {
				out.Receiver, out.SessionSeenAt = "session", max(at, out.SessionSeenAt)
			}
		}
	}
	if exclusive {
		return out // the job-level waiter lock does not identify its chat
	}
	if at := f.sessionsSeen(j); at != "" {
		out.Receiver, out.SessionSeenAt = "session", at
	}
	switch waiterState(waiterDir(dir, j.ID)) {
	case lockHeld:
		out.Receiver = "waiting"
	case lockUnknown:
		// Nothing is delivered while this cannot be told, so offer resume.
		return DeliveryView{Receiver: "unknown"}
	}
	return out
}
