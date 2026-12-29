package engine

// Requests on GitHub, GitLab and Bitbucket Cloud, through the `api` command of
// gh, glab and bkt with the user's own login. This never sees a token, and what
// it sends is JSON, never part of a command. bkt takes it as an argument, as it
// has no other way.

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// forgeRequest is an open pull or merge request, whichever forge it is on.
type forgeRequest struct {
	Head, Base, SHA, URL string
	Own                  bool // its branch is in this repository, not in a fork
}

type forge struct {
	tool, install, login string
	host, path           string // the repository
	page                 string // what the address of its requests starts with
	list                 []string
	create               []string // without the body
	status               []string
	bodyArgument         bool
	body                 func(title, text, head, base string) any
	read                 func(data []byte) ([]forgeRequest, error) // a list
	readOne              func(data []byte) (forgeRequest, error)
}

func forgeOf(host, path string) *forge {
	first, _, _ := strings.Cut(host, ".")
	two := strings.Count(path, "/") == 1
	owner, _, _ := strings.Cut(path, "/")
	switch {
	case two && (host == "github.com" || first == "github" || strings.HasSuffix(host, ".ghe.com")):
		at := "repos/" + path + "/pulls"
		return &forge{tool: "gh", install: "https://cli.github.com", login: "gh auth login --hostname " + host, host: host, path: path,
			page:   "https://" + host + "/" + path + "/pull/",
			list:   []string{"api", "--hostname", host, at + "?state=open&per_page=100&head=" + url.QueryEscape(owner+":") + "%s"},
			create: []string{"api", "--hostname", host, "--method", "POST", "--input", "-", at},
			status: []string{"auth", "status", "--hostname", host},
			body: func(title, text, head, base string) any {
				return map[string]any{"title": title, "body": text, "head": head, "base": base}
			},
			read: many(githubRequest(path)), readOne: one(githubRequest(path))}
	case host == "gitlab.com" || first == "gitlab":
		at := "projects/" + url.PathEscape(path) + "/merge_requests"
		return &forge{tool: "glab", install: "https://gitlab.com/gitlab-org/cli", login: "glab auth login --hostname " + host, host: host, path: path,
			page:   "https://" + host + "/" + path + "/-/merge_requests/",
			list:   []string{"api", "--hostname", host, at + "?state=opened&per_page=100&source_branch=%s"},
			create: []string{"api", "--hostname", host, "--method", "POST", "--header", "Content-Type: application/json", "--input", "-", at},
			status: []string{"auth", "status", "--hostname", host},
			body: func(title, text, head, base string) any {
				return map[string]any{"title": title, "description": text, "source_branch": head, "target_branch": base}
			},
			read: many(gitlabRequest), readOne: one(gitlabRequest)}
	case two && host == "bitbucket.org":
		at := "/repositories/" + path + "/pullrequests"
		type m = map[string]any
		return &forge{tool: "bkt", install: "https://github.com/avivsinai/bitbucket-cli", host: host, path: path,
			login:  "bkt auth login https://bitbucket.org --kind cloud --web` and `bkt context create cloud --host api.bitbucket.org --workspace " + owner + " --set-active",
			page:   "https://" + host + "/" + path + "/pull-requests/",
			list:   []string{"api", at, "--param", "state=OPEN", "--param", "pagelen=50", "--param", `q=source.branch.name="%s"`},
			create: []string{"api", at, "--method", "POST", "--input"}, bodyArgument: true,
			status: []string{"auth", "status"},
			body: func(title, text, head, base string) any {
				return m{"title": title, "description": text, "source": m{"branch": m{"name": head}}, "destination": m{"branch": m{"name": base}}}
			},
			read: func(data []byte) ([]forgeRequest, error) {
				var page struct{ Values json.RawMessage }
				if json.Unmarshal(data, &page) != nil || page.Values == nil {
					return nil, errNoRequest
				}
				return many(bitbucketRequest(path))(page.Values)
			},
			readOne: one(bitbucketRequest(path))}
	}
	return nil
}

var errNoRequest = errors.New("the reply is not a request")

func one[T any](to func(T) forgeRequest) func([]byte) (forgeRequest, error) {
	return func(data []byte) (forgeRequest, error) {
		var v T
		if json.Unmarshal(data, &v) != nil {
			return forgeRequest{}, errNoRequest
		}
		return to(v), nil
	}
}

func many[T any](to func(T) forgeRequest) func([]byte) ([]forgeRequest, error) {
	return func(data []byte) (out []forgeRequest, err error) {
		var list []T
		if json.Unmarshal(data, &list) != nil || list == nil {
			return nil, errNoRequest
		}
		for _, v := range list {
			out = append(out, to(v))
		}
		return out, nil
	}
}

type githubSide struct {
	Ref, SHA string
	Repo     struct {
		FullName string `json:"full_name"`
	}
}

type githubJSON struct {
	HTMLURL    string `json:"html_url"`
	Head, Base githubSide
}

func githubRequest(path string) func(githubJSON) forgeRequest {
	return func(v githubJSON) forgeRequest {
		return forgeRequest{v.Head.Ref, v.Base.Ref, v.Head.SHA, v.HTMLURL,
			strings.EqualFold(v.Head.Repo.FullName, path) && strings.EqualFold(v.Base.Repo.FullName, path)}
	}
}

type gitlabJSON struct {
	WebURL       string `json:"web_url"`
	SourceBranch string `json:"source_branch"`
	TargetBranch string `json:"target_branch"`
	SHA          string `json:"sha"`
	From         int64  `json:"source_project_id"`
	To           int64  `json:"target_project_id"`
}

func gitlabRequest(v gitlabJSON) forgeRequest {
	return forgeRequest{v.SourceBranch, v.TargetBranch, v.SHA, v.WebURL, v.From != 0 && v.From == v.To}
}

type bitbucketSide struct {
	Branch     struct{ Name string }
	Commit     struct{ Hash string }
	Repository struct {
		FullName string `json:"full_name"`
	}
}

type bitbucketJSON struct {
	Links               struct{ HTML struct{ Href string } }
	Source, Destination bitbucketSide
}

func bitbucketRequest(path string) func(bitbucketJSON) forgeRequest {
	return func(v bitbucketJSON) forgeRequest {
		return forgeRequest{v.Source.Branch.Name, v.Destination.Branch.Name, v.Source.Commit.Hash, v.Links.HTML.Href,
			strings.EqualFold(v.Source.Repository.FullName, path) && strings.EqualFold(v.Destination.Repository.FullName, path)}
	}
}

// at reports that the request is at commit sha, which Bitbucket shortens.
func (q forgeRequest) at(sha string) bool {
	return len(q.SHA) >= 7 && sha != "" && strings.HasPrefix(sha, q.SHA)
}

// run starts the forge's program outside the project, so that no file of it is
// read as that program's settings.
func (g *forge) run(ctx context.Context, input string, args ...string) (string, error) {
	home, err := accountHome()
	if err != nil {
		return "", err
	}
	env := []string{"GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_PROMPT=1", "GLAB_NO_PROMPT=1", "GLAB_CHECK_UPDATE=false", "NO_COLOR=1"}
	for _, v := range os.Environ() {
		name, _, _ := strings.Cut(v, "=")
		switch name {
		case "GH_REPO", "GH_FORCE_TTY", "CLICOLOR_FORCE", "NO_COLOR", "NO_PROMPT":
		default:
			env = append(env, v)
		}
	}
	if info, err := os.Stat(home); err != nil || !info.IsDir() {
		home = os.TempDir()
	}
	return tool(ctx, home, env, input, g.tool, args...)
}

// ready refuses before anything is pushed when the forge's program is missing.
func (g *forge) ready() error {
	if _, err := exec.LookPath(g.tool); err != nil {
		return refuse("tool_missing", "`"+g.tool+"` is not installed; get it from "+g.install+", log in with `"+g.login+"`, then run this again")
	}
	return nil
}

func (g *forge) failed(ctx context.Context) error {
	if _, err := g.run(ctx, "", g.status...); err != nil {
		return refuse("login_required", "`"+g.tool+"` is not logged in to "+g.host+"; the user runs `"+g.login+"`, then run this again")
	}
	next := "check the login's access to it"
	if g.tool == "bkt" {
		next = "check that its active context is Bitbucket Cloud (`bkt context list`) and the login's access to it"
	}
	return waiting("forge_failed", "`"+g.tool+"` could not read the requests of "+g.host+"/"+g.path+"; "+next+", then run this again")
}

// open is the open request for branch in this repository, or nil. was and now are
// the commits its branch can be at.
func (g *forge) open(ctx context.Context, branch, base, was, now string) (*forgeRequest, error) {
	name := branch
	if g.tool != "bkt" { // bkt escapes it itself
		name = url.QueryEscape(branch)
	}
	args := make([]string, len(g.list))
	for i, a := range g.list {
		args[i] = strings.ReplaceAll(a, "%s", name)
	}
	out, err := g.run(ctx, "", args...)
	if err != nil {
		return nil, g.failed(ctx)
	}
	list, err := g.read([]byte(out))
	if err != nil {
		return nil, g.failed(ctx)
	}
	var found *forgeRequest
	for _, q := range list {
		if q.Head != branch || !q.Own {
			continue // a fork may use the same name
		}
		switch {
		case q.Base != base:
			return nil, refuse("request_mismatch", "an open request for this branch goes to another base than "+base+"; close it or change its base on the forge, then run this again")
		case !g.owns(q.URL):
			return nil, refuse("request_mismatch", "the open request for this branch is in another repository than "+g.host+"/"+g.path+"; correct the remote's address, then run this again")
		case !q.at(was) && !q.at(now):
			return nil, refuse("request_mismatch", "the open request for this branch is at another commit; wait until the forge shows the pushed commit or close the request, then run this again")
		case found != nil:
			return nil, refuse("request_mismatch", "several requests for this branch are open; close all but one, then run this again")
		}
		found = &q
	}
	return found, nil
}

func (g *forge) owns(address string) bool {
	return webURL(address) != "" && len(address) > len(g.page) && strings.EqualFold(address[:len(g.page)], g.page)
}

type mergeRequest struct {
	forgeRequest
	State, BaseSHA, MergeSHA, Readiness      string
	Draft, Merged, CheckVisible, CheckFailed bool
	PipelineID                               int64
	PipelineStatus                           string
}

func (g *forge) requestNumber(address string) string {
	n, ok := strings.CutPrefix(address, g.page)
	if number, err := strconv.ParseUint(n, 10, 64); !ok || number == 0 || err != nil {
		return ""
	}
	return n
}

func (g *forge) requestEndpoint(n string) (project, request string) {
	if g.tool == "gh" {
		project = "repos/" + g.path
		return project, project + "/pulls/" + n
	}
	project = "projects/" + url.PathEscape(g.path)
	return project, project + "/merge_requests/" + n
}

func (g *forge) mergeAPI(ctx context.Context, endpoint, method string, body any, result any) error {
	args := []string{"api", "--hostname", g.host, endpoint}
	input := ""
	if method != "" {
		raw, _ := json.Marshal(body)
		input = string(raw)
		args = append(args, "--method", method, "--input", "-")
		if g.tool == "glab" {
			args = append(args, "--header", "Content-Type: application/json")
		}
	}
	s, err := g.run(ctx, input, args...)
	if err == nil && result != nil {
		err = json.Unmarshal([]byte(s), result)
	}
	return err
}

func (g *forge) getMergeRequest(ctx context.Context, number string) (mergeRequest, error) {
	_, endpoint := g.requestEndpoint(number)
	if g.tool == "gh" {
		var v struct {
			githubJSON
			State          string
			MergeCommitSHA string `json:"merge_commit_sha"`
			MergeState     string `json:"mergeable_state"`
			Draft, Merged  bool
		}
		err := g.mergeAPI(ctx, endpoint, "", nil, &v)
		return mergeRequest{forgeRequest: githubRequest(g.path)(v.githubJSON), State: v.State, BaseSHA: v.Base.SHA, MergeSHA: v.MergeCommitSHA,
			Readiness: v.MergeState, Draft: v.Draft, Merged: v.Merged}, err
	}
	var v struct {
		gitlabJSON
		State               string
		Draft               bool
		WorkInProgress      bool   `json:"work_in_progress"`
		DetailedMergeStatus string `json:"detailed_merge_status"`
		MergeCommitSHA      string `json:"merge_commit_sha"`
		SquashCommitSHA     string `json:"squash_commit_sha"`
		HeadPipeline        *struct {
			ID          int64
			SHA, Status string
		} `json:"head_pipeline"`
	}
	err := g.mergeAPI(ctx, endpoint, "", nil, &v)
	if err == nil && v.State == "merged" && v.MergeCommitSHA == "" {
		v.MergeCommitSHA = v.SquashCommitSHA
		if v.MergeCommitSHA == "" {
			if method, _ := g.mergeMethod(ctx, number, v.TargetBranch); method == "ff" {
				v.MergeCommitSHA = v.SHA
			}
		}
	}
	q := mergeRequest{forgeRequest: gitlabRequest(v.gitlabJSON), State: v.State, MergeSHA: v.MergeCommitSHA, Readiness: v.DetailedMergeStatus,
		Draft: v.Draft || v.WorkInProgress, Merged: v.State == "merged", CheckVisible: v.HeadPipeline != nil}
	if p := v.HeadPipeline; p != nil {
		q.CheckFailed = p.SHA != q.SHA || p.Status != "success"
		if p.SHA == q.SHA && p.ID > 0 {
			q.PipelineID, q.PipelineStatus = p.ID, p.Status
		}
	}
	return q, err
}

func gitlabObjection(state string) bool {
	return state == "not_approved" || state == "requested_changes" || state == "discussions_not_resolved"
}

// githubChecks keeps the head pinned separately: the checks CLI is read-only and
// may return nonzero even with valid JSON for failing or pending checks.
func (g *forge) githubChecks(ctx context.Context, number string) ([]string, error) {
	raw, err := g.run(ctx, "", "pr", "checks", number, "--repo", g.host+"/"+g.path, "--json", "bucket", "--required")
	var checks []struct{ Bucket string }
	if json.Unmarshal([]byte(raw), &checks) != nil || checks == nil {
		return nil, errNoRequest
	}
	out := make([]string, 0, len(checks))
	for _, c := range checks {
		out = append(out, c.Bucket)
	}
	// The bucket is authoritative for the check; the transport must still have
	// returned its whole response.
	if len(out) == 0 && err != nil {
		return nil, err
	}
	return out, nil
}

func (g *forge) githubReadiness(ctx context.Context, n string, q mergeRequest, reviewsOnly bool) (visible, failed bool, err error) {
	var v struct {
		HeadRefOID, ReviewDecision, MergeStateStatus string
		StatusCheckRollup                            []struct{ State, Status, Conclusion string }
	}
	raw, err := g.run(ctx, "", "pr", "view", n, "--repo", g.host+"/"+g.path,
		"--json", "headRefOid,reviewDecision,mergeStateStatus,statusCheckRollup")
	if err != nil || json.Unmarshal([]byte(raw), &v) != nil {
		return false, false, waiting("checks_unreadable", "GitHub did not show the checks and reviews of the request")
	}
	if v.HeadRefOID != q.SHA {
		return false, false, refuse("wrong_commit", "GitHub reports checks for a different request head")
	}
	if v.ReviewDecision == "CHANGES_REQUESTED" || !q.Merged && (v.ReviewDecision == "REVIEW_REQUIRED" ||
		v.MergeStateStatus != "CLEAN" && v.MergeStateStatus != "HAS_HOOKS" && v.MergeStateStatus != "UNSTABLE") {
		return false, false, waiting("not_ready", "GitHub reports an unsatisfied review or branch protection")
	}
	if reviewsOnly {
		return false, false, nil
	}
	for _, c := range v.StatusCheckRollup {
		state := c.State + c.Conclusion
		if passingCheck(state) {
			continue
		}
		switch state {
		case "FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE":
			failed = true
		default:
			return false, false, waiting("checks_pending", "wait for the forge's checks on the approved commit")
		}
	}
	return len(v.StatusCheckRollup) != 0, failed, nil
}

func (g *forge) mergeMethod(ctx context.Context, n, base string) (string, error) {
	project, _ := g.requestEndpoint(n)
	if g.tool == "gh" {
		raw, err := g.run(ctx, "", "api", "--hostname", g.host, "--include", project+"/rules/branches/"+url.PathEscape(base))
		head, body, ok := strings.Cut(raw, "\r\n\r\n")
		if !ok {
			head, body, ok = strings.Cut(raw, "\n\n")
		}
		line, _, _ := strings.Cut(head, "\n")
		status := strings.Fields(line)
		var rules []struct{ Type string }
		if !ok || len(status) < 2 || !strings.HasPrefix(status[0], "HTTP/") ||
			!(status[1] == "200" && err == nil && json.Unmarshal([]byte(body), &rules) == nil && rules != nil ||
				status[1] == "403" && githubPrivateRulesUnavailable(body)) {
			return "", waiting("rules_unknown", "the forge did not show this branch's merge rules")
		}
		for _, r := range rules {
			if r.Type == "merge_queue" {
				return "", refuse("merge_queue", "a merge queue cannot land only the approved commit; the user merges on the forge")
			}
		}
		var v struct {
			Merge  bool `json:"allow_merge_commit"`
			Squash bool `json:"allow_squash_merge"`
			Rebase bool `json:"allow_rebase_merge"`
		}
		if g.mergeAPI(ctx, project, "", nil, &v) == nil {
			switch {
			case v.Merge:
				return "merge", nil
			case v.Squash:
				return "squash", nil
			case v.Rebase:
				return "rebase", nil
			}
		}
	} else {
		var v struct {
			Method string `json:"merge_method"`
			Squash string `json:"squash_option"`
			Trains bool   `json:"merge_trains_enabled"`
		}
		if g.mergeAPI(ctx, project, "", nil, &v) == nil {
			switch {
			case v.Trains:
				return "", refuse("merge_queue", "a merge train cannot land only the approved commit; the user merges on the forge")
			case v.Squash == "always" || v.Method == "ff" && (v.Squash == "default_on" || v.Squash == "default_off"):
				return "squash", nil
			case v.Method == "merge" || v.Method == "rebase_merge" || v.Method == "ff":
				return v.Method, nil
			}
		}
	}
	return "", waiting("merge_method_unknown", "the forge did not report an available merge method")
}

func githubPrivateRulesUnavailable(body string) bool {
	var reply struct{ Message string }
	if json.Unmarshal([]byte(body), &reply) != nil {
		return false
	}
	return strings.EqualFold(strings.Join(strings.Fields(reply.Message), " "),
		"Upgrade to GitHub Pro or make this repository public to enable this feature.")
}

func (g *forge) mergePinned(ctx context.Context, n, sha, method string) error {
	_, endpoint := g.requestEndpoint(n)
	body := map[string]any{"sha": sha}
	if g.tool == "gh" {
		body["merge_method"] = method
	} else {
		body["squash"] = method == "squash"
		body["auto_merge"] = false
	}
	return g.mergeAPI(ctx, endpoint+"/merge", "PUT", body, nil)
}

// make opens the request. The reply may be lost after it was made, so a failure is
// not the last word: the caller looks again.
func (g *forge) make(ctx context.Context, title, text, branch, base string) (*forgeRequest, error) {
	body, err := json.Marshal(g.body(title, text, branch, base))
	if err != nil {
		return nil, err
	}
	args, input := append([]string{}, g.create...), string(body)
	if g.bodyArgument {
		args, input = append(args, input), ""
	}
	out, err := g.run(ctx, input, args...)
	if err != nil {
		return nil, err
	}
	q, err := g.readOne([]byte(out))
	if err != nil || q.Head != branch || q.Base != base || !q.Own || !g.owns(q.URL) {
		return nil, errNoRequest
	}
	return &q, nil
}
