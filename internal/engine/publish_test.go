package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// pubrig is a job approved for a request, a bare repository behind an SSH
// address, and programs that stand in for gh, glab and bkt. Nothing here reaches
// a network.
type pubrig struct {
	*frig
	bare, bin, forge, home, head string
}

const pubSummary = "Adds the demo file."

func newPublish(t *testing.T, address string) *pubrig {
	t.Helper()
	r := newPublishJob(t, address)
	r.agreed("r-approve")
	return r
}

// newPublishJob is one that is completed and not approved yet, with more settings.
func newPublishJob(t *testing.T, address string, settings ...string) *pubrig {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the stand-ins are shell scripts")
	}
	r := &pubrig{frig: newFactory(t)}
	// Where the command looks without being told.
	repo, err := findRepo(r.main)
	if err == nil {
		r.storeDir, err = factoryStateDir(repo, "")
	}
	if err != nil {
		t.Fatal(err)
	}
	top := filepath.Dir(r.main)
	r.bare, r.bin, r.forge, r.home = filepath.Join(top, "bare.git"), filepath.Join(top, "bin"), filepath.Join(top, "forge"), filepath.Join(top, "home")
	git(t, top, "init", "-q", "--bare", "-b", "main", r.bare)
	script(t, filepath.Join(r.bin, "ssh"), `for last; do :; done
verb=${last%% *}
exec git "${verb#git-}" '`+r.bare+"'\n")
	for _, tool := range []string{"gh", "glab", "bkt"} {
		script(t, filepath.Join(r.bin, tool), fmt.Sprintf("NITM_FAKE_FORGE='%s' NITM_FAKE_TOOL=%s exec '%s' -test.run='^TestFakeForge$' -- \"$@\"\n", top, tool, os.Args[0]))
	}
	write(t, filepath.Join(r.forge, "requests.json"), "[]")
	git(t, r.main, "config", "core.sshCommand", filepath.Join(r.bin, "ssh"))
	git(t, r.main, "config", "ssh.variant", "ssh")
	git(t, r.main, "remote", "add", "origin", address)
	git(t, r.main, "push", "-q", "origin", "main")
	t.Setenv("PATH", r.bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	was := accountHome
	accountHome = func() (string, error) { return r.home, nil }
	t.Cleanup(func() { accountHome = was })
	r.settings(append(settings, "| DEFAULT_BRANCH | main |", "| MERGE_MODE | push-mr |")...)
	write(t, filepath.Join(r.wt, "demo.txt"), "demo\n")
	git(t, r.wt, "add", "demo.txt")
	git(t, r.wt, "commit", "-qm", "demo")
	r.head = r.complete()
	return r
}

const github = "git@github.com:acme/app.git"

// agreed is the user's approval of the job as it is.
func (r *pubrig) agreed(id string) {
	r.t.Helper()
	d := r.run(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "approval", "prompt": pubSummary}}).Decision
	expect(r.t, r.reply(id, d, "approve", ""), "recorded", "")
}

func script(t *testing.T, p, body string) {
	t.Helper()
	write(t, p, "#!/bin/sh\n"+body)
	if err := os.Chmod(p, 0o755); err != nil {
		t.Fatal(err)
	}
}

func (r *pubrig) publishNow(yes string) (publishResult, contract.ExitCode) {
	r.t.Helper()
	return publishJob(context.Background(), r.main, r.storeDir, fjob, yes)
}

func (r *pubrig) published(yes string) publishResult {
	r.t.Helper()
	out, code := r.publishNow(yes)
	if code != contract.ExitOK {
		r.t.Fatalf("exit %d %+v", code, out)
	}
	return out
}

func (r *pubrig) stops(yes, code string) publishResult {
	r.t.Helper()
	out, exit := r.publishNow(yes)
	if exit == contract.ExitOK || out.Code != code || out.Error == "" {
		r.t.Fatalf("want %s, got exit %d %+v", code, exit, out)
	}
	return out
}

// refs are the bare repository's, without main.
func (r *pubrig) refs() string {
	r.t.Helper()
	return git(r.t, r.bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/factory", "refs/tags", "refs/heads/other")
}

func (r *pubrig) untouched() {
	r.t.Helper()
	if refs := r.refs(); refs != "" || len(r.requests()) != 0 {
		r.t.Fatalf("something was published: %q %v", refs, r.requests())
	}
}

func (r *pubrig) pushedOnly() {
	r.t.Helper()
	if want := "refs/heads/factory/" + fjob + " " + r.head; r.refs() != want {
		r.t.Fatalf("remote has %q, want %q", r.refs(), want)
	}
}

type fakeRequest struct {
	Number                          int
	Head, Base, SHA, Repo, HeadRepo string
	Title, Body, MergeSHA           string
}

func (r *pubrig) requests() (out []fakeRequest) {
	r.t.Helper()
	data, err := os.ReadFile(filepath.Join(r.forge, "requests.json"))
	if err != nil || json.Unmarshal(data, &out) != nil {
		r.t.Fatal(err)
	}
	return out
}

func (r *pubrig) seed(list ...fakeRequest) {
	data, _ := json.Marshal(list)
	write(r.t, filepath.Join(r.forge, "requests.json"), string(data))
}

func (r *pubrig) fault(name string) (undo func()) {
	p := filepath.Join(r.forge, name)
	write(r.t, p, "")
	return func() { _ = os.Remove(p) }
}

func (r *pubrig) calls() string {
	data, _ := os.ReadFile(filepath.Join(r.forge, "calls"))
	return string(data)
}

// TestFakeForge is gh, glab or bkt when a script here starts it.
func TestFakeForge(t *testing.T) {
	top := os.Getenv("NITM_FAKE_FORGE")
	if top == "" {
		t.Skip("run by the stand-in scripts")
	}
	os.Exit(fakeForge(top, os.Getenv("NITM_FAKE_TOOL"), os.Args[slices.Index(os.Args, "--")+1:]))
}

func fakeForge(top, tool string, args []string) int {
	dir := filepath.Join(top, "forge")
	fault := func(name string) bool { _, err := os.Stat(filepath.Join(dir, name)); return err == nil }
	log, _ := os.OpenFile(filepath.Join(dir, "calls"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	fmt.Fprintf(log, "%s %q\n", tool, args)
	log.Close()
	fmt.Fprintln(os.Stderr, "secret-of-the-tool")
	if fault("no-login") {
		return 1
	}
	if args[0] == "auth" {
		return 0
	}
	say := func(v any) { _ = json.NewEncoder(os.Stdout).Encode(v) }
	if args[0] == "pr" && args[1] == "view" {
		data, _ := os.ReadFile(filepath.Join(dir, "requests.json"))
		var list []fakeRequest
		_ = json.Unmarshal(data, &list)
		for _, q := range list {
			if fmt.Sprint(q.Number) == args[2] {
				state, conclusion := "CLEAN", "SUCCESS"
				if fault("check-failed") || fault("optional-failed") {
					state, conclusion = "UNSTABLE", "FAILURE"
				}
				if fault("check-pending") {
					conclusion = ""
				}
				if fault("late-github-check") && fault("checks-read") {
					conclusion = ""
				}
				checks := []any{map[string]string{"conclusion": conclusion}}
				if fault("no-checks") {
					checks = nil
				}
				head, review := q.SHA, "APPROVED"
				if fault("objection") {
					review = "CHANGES_REQUESTED"
				}
				if fault("wrong-check-head") {
					head = strings.Repeat("b", 40)
				}
				say(map[string]any{"headRefOid": head, "reviewDecision": review, "mergeStateStatus": state,
					"statusCheckRollup": checks, "comments": []map[string]string{{"body": q.Body}}})
				return 0
			}
		}
		return 1
	}
	if args[0] == "pr" && args[1] == "checks" {
		bucket := "pass"
		if fault("check-pending") {
			bucket = "pending"
		}
		if fault("check-failed") {
			bucket = "fail"
		}
		if fault("optional-failed") && !slices.Contains(args, "--required") {
			bucket = "fail"
		}
		if fault("no-checks") {
			say([]any{})
		} else {
			say([]any{map[string]string{"bucket": bucket}})
		}
		return 0
	}
	var at, method, input string
	params := url.Values{}
	for i := 1; i < len(args); i++ {
		switch args[i] {
		case "--include":
		case "--hostname", "--header":
			i++
		case "--method":
			method, i = args[i+1], i+1
		case "--input":
			input, i = args[i+1], i+1
		case "--param":
			k, v, _ := strings.Cut(args[i+1], "=")
			params.Add(k, v)
			i++
		default:
			at = args[i]
		}
	}
	at, query, _ := strings.Cut(at, "?")
	if q, _ := url.ParseQuery(query); tool != "bkt" {
		params = q
	}
	repo := "acme/app"
	want := map[string]string{"gh": "repos/acme/app/pulls", "glab": "projects/acme%2Fapp/merge_requests", "bkt": "/repositories/acme/app/pullrequests"}[tool]
	project := want[:strings.LastIndexByte(want, '/')]
	file := filepath.Join(dir, "requests.json")
	data, _ := os.ReadFile(file)
	var list []fakeRequest
	_ = json.Unmarshal(data, &list)
	noExactChecks := func(sha string) bool {
		return fault("no-checks") || fault("no-exact-checks") ||
			fault("landed-no-checks") && slices.ContainsFunc(list, func(q fakeRequest) bool { return q.MergeSHA == sha && q.SHA != sha })
	}
	if strings.HasSuffix(at, "/check-runs") || strings.HasSuffix(at, "/statuses") {
		if fault("late-github-check") || fault("late-pipeline-id") || fault("late-pipeline-restart") || fault("late-mergeability") {
			_ = os.WriteFile(filepath.Join(dir, "checks-read"), nil, 0o600)
		}
		if fault("bad-check-json") {
			fmt.Print("{")
			return 0
		}
		if fault("check-timeout") {
			time.Sleep(3 * time.Second) // Fake forge subprocess, killed by the command deadline.
		}
	}
	if tail, ok := strings.CutPrefix(at, project+"/commits/"); ok && tool == "gh" {
		sha, action, _ := strings.Cut(tail, "/")
		switch action {
		case "pulls":
			if fault("association-unreadable") {
				return 1
			}
			found := []map[string]int{}
			for _, q := range list {
				if !fault("association-empty") && (q.SHA == sha || q.MergeSHA == sha) {
					found = append(found, map[string]int{"number": q.Number})
				}
			}
			if fault("association-cutoff") && len(found) > 0 {
				found = slices.Repeat(found, 100)
			}
			say(found)
		case "check-runs":
			checks := []any{}
			if !noExactChecks(sha) {
				conclusion := "success"
				if fault("check-failed") || fault("hidden-failure") {
					conclusion = "failure"
				}
				if fault("wrong-check-head") {
					sha = strings.Repeat("b", 40)
				}
				checks = append(checks, map[string]string{"head_sha": sha, "conclusion": conclusion})
			}
			total := len(checks)
			if fault("second-page") {
				total++
				if params.Get("page") == "2" {
					checks = []any{map[string]string{"head_sha": sha, "conclusion": "failure"}}
				}
			}
			say(map[string]any{"total_count": total, "check_runs": checks})
		case "status":
			say(map[string]any{"total_count": 0, "sha": sha, "state": "pending"})
		default:
			return 1
		}
		return 0
	}
	if tail, ok := strings.CutPrefix(at, project+"/repository/commits/"); ok && tool == "glab" {
		sha, action, _ := strings.Cut(tail, "/")
		if action == "merge_requests" {
			if fault("association-unreadable") {
				return 1
			}
			found := []map[string]int{}
			for _, q := range list {
				if !fault("association-empty") && (q.SHA == sha || q.MergeSHA == sha) {
					found = append(found, map[string]int{"iid": q.Number})
				}
			}
			if fault("association-cutoff") && len(found) > 0 {
				found = slices.Repeat(found, 100)
			}
			say(found)
			return 0
		}
		if action == "statuses" {
			if noExactChecks(sha) {
				say([]any{})
				return 0
			}
			status := "success"
			if fault("hidden-failure") {
				status = "failed"
			}
			check := map[string]string{"status": status, "sha": sha}
			switch {
			case fault("gitlab-other-pipeline-green"):
				if params.Get("pipeline_id") == "17" {
					say([]any{map[string]any{"sha": sha, "status": "failed", "allow_failure": true}})
				} else {
					say([]any{check})
				}
			case fault("gitlab-manual") || fault("gitlab-optional-manual"):
				say([]any{map[string]any{"sha": sha, "status": "manual", "name": "release-approval", "allow_failure": fault("gitlab-optional-manual")}})
			case fault("gitlab-overflow") || fault("gitlab-two-green-pages") && (params.Get("page") == "" || params.Get("page") == "1"):
				say(slices.Repeat([]any{check}, 100))
			case fault("gitlab-optional-failed"):
				say([]any{check, map[string]any{"status": "failed", "sha": sha, "allow_failure": true}})
			case fault("second-page") && params.Get("page") != "2":
				repeat := make([]any, 100)
				for i := range repeat {
					repeat[i] = check
				}
				say(repeat)
			default:
				if fault("second-page") {
					check["status"] = "failed"
				}
				say([]any{check})
			}
			return 0
		}
	}
	render := func(q fakeRequest) any {
		type m = map[string]any
		switch tool {
		case "gh":
			state, readiness := "open", "clean"
			if q.MergeSHA != "" {
				state = "closed"
			}
			if fault("optional-failed") || fault("check-failed") {
				readiness = "unstable"
			}
			mergeSHA := q.MergeSHA
			if fault("wrong-landed-sha") {
				mergeSHA = strings.Repeat("c", 40)
			}
			return m{"state": state, "draft": fault("draft"), "mergeable_state": readiness, "merged": q.MergeSHA != "", "merge_commit_sha": mergeSHA,
				"title": q.Title, "body": q.Body,
				"html_url": fmt.Sprintf("https://github.com/%s/pull/%d", q.Repo, q.Number),
				"head":     m{"ref": q.Head, "sha": q.SHA, "repo": m{"full_name": q.HeadRepo}},
				"base":     m{"ref": q.Base, "repo": m{"full_name": q.Repo}}}
		case "glab":
			from := 7
			if q.HeadRepo != q.Repo {
				from = 8
			}
			state, pipeline, readiness := "opened", "success", "mergeable"
			if q.MergeSHA != "" {
				state, readiness = "merged", "not_open"
			}
			if fault("check-failed") || fault("optional-failed") {
				pipeline = "failed"
			}
			if fault("objection") {
				readiness = "not_approved"
			}
			if fault("check-pending") {
				pipeline = "running"
			}
			if fault("gitlab-manual") {
				pipeline, readiness = "manual", "ci_must_pass"
			}
			head := q.SHA
			if fault("wrong-check-head") {
				head = strings.Repeat("b", 40)
			}
			check := m{"sha": head, "status": pipeline, "id": 17}
			if fault("checks-read") {
				switch {
				case fault("late-pipeline-id"):
					check["id"] = 18
				case fault("late-pipeline-restart"):
					check["status"] = "running"
				case fault("late-mergeability"):
					readiness = "checking"
				}
			}
			if fault("gitlab-missing-pipeline-id") {
				delete(check, "id")
			}
			var checks any = check
			if fault("no-checks") || fault("gitlab-no-head-pipeline") {
				checks = nil
			}
			mergeSHA := q.MergeSHA
			if fault("wrong-landed-sha") {
				mergeSHA = strings.Repeat("c", 40)
			}
			if fault("fast-forward-without-sha") || fault("non-fast-forward-without-sha") {
				mergeSHA = ""
			}
			return m{"state": state, "draft": fault("draft"), "merge_commit_sha": mergeSHA, "detailed_merge_status": readiness,
				"title": q.Title, "description": q.Body, "notes": []m{{"body": q.Body}},
				"head_pipeline": checks, "web_url": fmt.Sprintf("https://gitlab.com/%s/-/merge_requests/%d", q.Repo, q.Number),
				"source_branch": q.Head, "target_branch": q.Base, "sha": q.SHA, "source_project_id": from, "target_project_id": 7}
		}
		return m{"state": "OPEN", "links": m{"html": m{"href": fmt.Sprintf("https://bitbucket.org/%s/pull-requests/%d", q.Repo, q.Number)}},
			"source":      m{"branch": m{"name": q.Head}, "commit": m{"hash": q.SHA[:12]}, "repository": m{"full_name": q.HeadRepo}},
			"destination": m{"branch": m{"name": q.Base}, "repository": m{"full_name": q.Repo}}}
	}
	if at == project && (tool == "gh" || tool == "glab") {
		method := "merge"
		if fault("fast-forward-without-sha") {
			method = "ff"
		}
		say(map[string]any{"allow_merge_commit": true, "merge_method": method, "merge_trains_enabled": fault("queue")})
		return 0
	}
	if tool == "gh" && strings.HasPrefix(at, project+"/rules/branches/") {
		if fault("private-rules-403") || fault("other-rules-403") || fault("private-rules-404") || fault("prefixed-private-rules-403") {
			if !slices.Contains(args, "--include") {
				return 1
			}
			status := 403
			if fault("private-rules-404") {
				status = 404
			}
			message := "Upgrade to GitHub Pro or make this repository public to enable this feature."
			if fault("other-rules-403") {
				message = "Resource not accessible by personal access token"
			}
			if fault("prefixed-private-rules-403") {
				message = "Resource not accessible: branch " + message
			}
			fmt.Printf("HTTP/2.0 %d\r\nContent-Type: application/json\r\n\r\n", status)
			say(map[string]string{"message": message})
			return 1
		}
		if fault("rules-unreadable") {
			fmt.Print("{")
			return 0
		}
		if slices.Contains(args, "--include") {
			fmt.Print("HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n")
		}
		rules := []any{}
		if fault("queue") {
			rules = append(rules, map[string]string{"type": "merge_queue"})
		}
		say(rules)
		return 0
	}
	if tail, ok := strings.CutPrefix(at, want+"/"); ok && tool != "bkt" {
		for i, q := range list {
			n := fmt.Sprint(q.Number)
			if method == "PUT" && tail == n+"/merge" && !fault("no-merge") && q.MergeSHA == "" {
				if fault("require-merge-json") && !slices.Contains(args, "Content-Type: application/json") {
					return 1
				}
				var in struct {
					SHA       string
					AutoMerge bool   `json:"auto_merge"`
					Method    string `json:"merge_method"`
				}
				if json.NewDecoder(os.Stdin).Decode(&in) != nil || in.SHA != q.SHA || in.AutoMerge || tool == "gh" && in.Method != "merge" {
					return 1
				}
				bare := "--git-dir=" + filepath.Join(top, "bare.git")
				if err := exec.Command("git", bare, "update-ref", "refs/heads/"+q.Base, q.SHA).Run(); err != nil {
					return 1
				}
				q.MergeSHA = q.SHA
				list[i] = q
				data, _ = json.Marshal(list)
				_ = os.WriteFile(file, data, 0o600)
				if fault("lost-merge-reply") {
					return 1
				}
				say(render(q))
				return 0
			}
			if method == "" && tail == n {
				if fault("review-rate-limit") {
					fmt.Fprintln(os.Stderr, "429 rate limited")
					return 1
				}
				say(render(q))
				return 0
			}
		}
		return 1
	}
	if at != want {
		return 1
	}
	if method != "POST" {
		out := []any{}
		for _, q := range list {
			out = append(out, render(q))
		}
		if tool == "bkt" {
			say(map[string]any{"values": out})
		} else {
			say(out)
		}
		return 0
	}
	if fault("no-create") {
		return 1
	}
	body := []byte(input)
	if tool != "bkt" {
		body, _ = io.ReadAll(os.Stdin)
	}
	var in struct {
		Title, Body, Description, Head, Base string
		SourceBranch                         string `json:"source_branch"`
		TargetBranch                         string `json:"target_branch"`
		Source, Destination                  struct{ Branch struct{ Name string } }
	}
	if json.Unmarshal(body, &in) != nil {
		return 1
	}
	q := fakeRequest{Number: len(list) + 1, Title: in.Title, Body: in.Body + in.Description, Repo: repo, HeadRepo: repo,
		Head: in.Head + in.SourceBranch + in.Source.Branch.Name, Base: in.Base + in.TargetBranch + in.Destination.Branch.Name}
	sha, err := exec.Command("git", "--git-dir="+filepath.Join(top, "bare.git"), "rev-parse", "refs/heads/"+q.Head).Output()
	if err != nil {
		return 1
	}
	q.SHA = strings.TrimSpace(string(sha))
	list = append(list, q)
	data, _ = json.Marshal(list)
	_ = os.WriteFile(file, data, 0o600)
	if fault("lost-reply") {
		return 1
	}
	say(render(q))
	return 0
}

func TestPublishOpensOneRequestOnEachForge(t *testing.T) {
	for _, c := range []struct{ tool, address, url string }{
		{"gh", github, "https://github.com/acme/app/pull/1"},
		{"gh", "ssh://git@ssh.github.com:443/acme/app.git", "https://github.com/acme/app/pull/1"},
		{"glab", "git@gitlab.com:acme/app.git", "https://gitlab.com/acme/app/-/merge_requests/1"},
		{"bkt", "git@bitbucket.org:acme/app.git", "https://bitbucket.org/acme/app/pull-requests/1"},
	} {
		t.Run(c.address, func(t *testing.T) {
			r := newPublish(t, c.address)
			git(t, r.main, "tag", "v9")
			out := r.published(r.head)
			if out.URL != c.url || out.SHA != r.head || out.Branch != "factory/"+fjob || out.Base != "main" {
				t.Fatalf("%+v", out)
			}
			r.pushedOnly()
			q := r.requests()
			if len(q) != 1 || q[0].Head != "factory/"+fjob || q[0].Base != "main" || q[0].Title != "Demo" ||
				!strings.Contains(q[0].Body, pubSummary) || !strings.Contains(q[0].Body, r.head) || !strings.Contains(q[0].Body, "report.txt") {
				t.Fatalf("%+v", q)
			}
			if !strings.HasPrefix(r.calls(), c.tool+" ") {
				t.Fatal(r.calls())
			}
			// Recorded for the job, and shown.
			if v := r.read().Jobs[0]; v.MergeRequest != c.url || v.Stage != "awaiting-human" {
				t.Fatalf("%+v", v)
			}
			if m := r.mirror(); m["mr"] != c.url || m["pushedSha"] != r.head {
				t.Fatalf("%v %v", m["mr"], m["pushedSha"])
			}
			// Again: nothing is left to do, so nobody is asked.
			if out := r.published(""); out.URL != c.url || !out.Reused || len(r.requests()) != 1 {
				t.Fatalf("%+v %v", out, r.requests())
			}
		})
	}
}

func TestPublishNeedsBothApprovalAndConsent(t *testing.T) {
	r := newPublish(t, github)
	// Approved, but the user has not agreed to publish.
	if out := r.stops("", "consent_required"); !strings.Contains(out.Error, "nitm factory publish "+fjob) {
		t.Fatal(out.Error)
	}
	for _, said := range []string{"yes", fjob, "y", strings.Repeat("a", 40)} {
		r.stops(said, "wrong_commit")
	}
	r.untouched()

	// Nothing an agent passes stands in for it.
	t.Setenv("NITM_YES", "1")
	write(t, filepath.Join(r.main, "factory/auto-pr.json"), `{"auto":true}`)
	write(t, filepath.Join(r.main, ".nitm/consent.json"), `{"auto":true}`)
	for _, args := range [][]string{{fjob, "--yes"}, {fjob, "--auto-pr"}, {"--yes", fjob}, {fjob, "--state", r.storeDir}, {}} {
		var out bytes.Buffer
		if code := Run(context.Background(), append(append([]string{"factory", "publish"}, args...), "--root", r.main), strings.NewReader("yes\n"), &out); code != contract.ExitFailure || !strings.Contains(out.String(), "usage") {
			t.Fatalf("%v: %d %s", args, code, out.String())
		}
	}
	for _, args := range [][]string{{"on", "--yes"}, {"on", "--state", r.storeDir}, {"enable"}, {}} {
		var out bytes.Buffer
		if code := Run(context.Background(), append(append([]string{"factory", "auto-pr"}, args...), "--root", r.main), strings.NewReader("yes\n"), &out); code != contract.ExitFailure {
			t.Fatalf("%v: %d %s", args, code, out.String())
		}
	}
	r.stops("", "consent_required")
	r.untouched()

	// Consent without the approval is not enough either.
	b := newPublish(t, github)
	b.auto("on")
	git(t, b.wt, "commit", "-qm", "later", "--allow-empty")
	b.stops(b.head, "not_ready")
	b.untouched()
}

func (r *pubrig) auto(action string) autoResult {
	r.t.Helper()
	out, code := autoPR(r.main, r.storeDir, action)
	if code != contract.ExitOK {
		r.t.Fatalf("%s: %d %+v", action, code, out)
	}
	return out
}

func TestAutoPR(t *testing.T) {
	r := newPublish(t, github)
	if out := r.auto("status"); out.AutoPR != "off" {
		t.Fatalf("%+v", out)
	}
	r.stops("", "consent_required")
	if out := r.auto("on"); out.AutoPR != "on" || out.To != "github.com/acme/app" || out.Base != "main" {
		t.Fatalf("%+v", out)
	}
	// It names one job store: approvals from another one do not count.
	copied := filepath.Join(filepath.Dir(r.main), "forged")
	if err := os.CopyFS(copied, os.DirFS(r.storeDir)); err != nil {
		t.Fatal(err)
	}
	if out, code := publishJob(context.Background(), r.main, copied, fjob, ""); code == contract.ExitOK {
		t.Fatalf("%+v", out)
	}
	r.untouched()
	// Off again: the person is asked for each job.
	if out := r.auto("off"); out.AutoPR != "off" {
		t.Fatalf("%+v", out)
	}
	r.stops("", "consent_required")
	r.untouched()
	r.auto("on")
	r.published("")
	r.pushedOnly()

	// Agreeing to jobs you approve is not agreeing to jobs an agent approves.
	f, _ := openReader(r.main, r.storeDir)
	saved, err := f.readConsent()
	if err != nil || saved.Auto == nil {
		t.Fatalf("%v %+v", err, saved.Auto)
	}
	p := saved.Auto.publication
	if p.ByApprover = true; saved.Auto.covers(p) {
		t.Fatal("covers what the approver approved")
	}
	if p.ByApprover = false; !saved.Auto.covers(p) {
		t.Fatal("covers nothing")
	}
	// Another remote, another base: off.
	git(t, r.main, "remote", "set-url", "origin", "git@github.com:acme/other.git")
	if out := r.auto("status"); out.AutoPR != "off" || out.Note == "" {
		t.Fatalf("%+v", out)
	}
}

// The consent is found by the account, not by what the environment says.
func TestPublishConsentIgnoresTheEnvironment(t *testing.T) {
	r := newPublish(t, github)
	r.auto("on")
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	real, err := f.consentPath()
	if err != nil || !strings.HasPrefix(real, r.home) {
		t.Fatal(real, err)
	}
	info, err := os.Stat(real)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal(info, err)
	}
	data, _ := os.ReadFile(real)
	r.auto("off")
	forged := t.TempDir()
	for _, name := range []string{"HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "APPDATA", "USERPROFILE"} {
		t.Setenv(name, forged)
	}
	rel, _ := filepath.Rel(r.home, real)
	write(t, filepath.Join(forged, rel), string(data))
	write(t, filepath.Join(forged, strings.TrimPrefix(rel, ".config/")), string(data))
	r.stops("", "consent_required")
	r.untouched()
	if home, err := passwdHome(); err == nil && home == forged {
		t.Fatal("the account's home comes from the environment")
	}
}

// A one-time yes is for one job, commit and base, and ends when it is used.
func TestPublishOneTimeConsent(t *testing.T) {
	r := newPublish(t, github)
	undo := r.fault("no-create")
	if out := r.stops(r.head, "request_failed"); !strings.Contains(out.Error, "run") {
		t.Fatal(out.Error)
	}
	r.pushedOnly()
	undo()
	// The interrupted run is finished without asking again, and once.
	if out := r.published(r.head); out.URL == "" || len(r.requests()) != 1 {
		t.Fatalf("%+v", out)
	}
	// Used: the same commit is not published again on it.
	r.seed()
	r.stops("", "consent_required")
	git(t, r.bare, "update-ref", "-d", "refs/heads/factory/"+fjob)
	r.stops("", "consent_required")
	r.untouched()

	// Given for another commit.
	b := newPublish(t, github)
	b.fault("no-create")
	old := b.head
	b.stops(old, "request_failed")
	b.rework("second")
	b.stops(old, "wrong_commit")
}

// rework puts a new commit through review and approval.
func (r *pubrig) rework(name string) {
	r.t.Helper()
	write(r.t, filepath.Join(r.wt, name+".txt"), name)
	git(r.t, r.wt, "add", name+".txt")
	git(r.t, r.wt, "commit", "-qm", name)
	r.reviewed(name)
}

// reviewed takes the commit now checked out through tests, review and approval.
func (r *pubrig) reviewed(name string) {
	r.t.Helper()
	r.head = git(r.t, r.wt, "rev-parse", "HEAD")
	r.set(map[string]any{"stage": "build"})
	r.reported(2, map[string]string{"code": "PASS", "security": "PASS"})
	r.set(map[string]any{"stage": "awaiting-human", "reviewedSha": r.head, "round": 2,
		"lenses": []string{"code", "security"}, "reviews": map[string]any{"code": "PASS", "security": "PASS"}})
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), r.head)
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	r.agreed("r-" + name)
}

func TestPublishUpdatesItsOwnRequest(t *testing.T) {
	r := newPublish(t, github)
	first := r.published(r.head)
	r.rework("second")
	if out := r.published(r.head); out.URL != first.URL || !out.Reused || len(r.requests()) != 1 {
		t.Fatalf("%+v %+v", out, r.requests())
	}
	r.pushedOnly()
	if m := r.mirror(); m["pushedSha"] != r.head {
		t.Fatal(m["pushedSha"])
	}
}

// The reply to the creation is lost: the request is there and is found.
func TestPublishLostReply(t *testing.T) {
	r := newPublish(t, github)
	r.fault("lost-reply")
	if out := r.published(r.head); out.URL == "" || len(r.requests()) != 1 {
		t.Fatalf("%+v %v", out, r.requests())
	}
}

func TestPublishRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		code, says string
		change     func(t *testing.T, r *pubrig)
	}{
		"merge local": {"merge_local", "MERGE_MODE", func(t *testing.T, r *pubrig) {
			r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | local |")
		}},
		"other base": {"not_ready", "approval", func(t *testing.T, r *pubrig) {
			r.settings("| DEFAULT_BRANCH | next |", "| MERGE_MODE | push-mr |")
		}},
		"moved base": {"base_moved", "approve", func(t *testing.T, r *pubrig) { r.moveBase("moved") }},
		"rewound base": {"base_moved", "approve", func(t *testing.T, r *pubrig) {
			tree := git(t, r.main, "rev-parse", "main^{tree}")
			git(t, r.bare, "update-ref", "refs/heads/main", git(t, r.bare, "commit-tree", tree, "-m", "root"))
		}},
		"no base there":  {"base_missing", "main", func(t *testing.T, r *pubrig) { git(t, r.bare, "update-ref", "-d", "refs/heads/main") }},
		"changed file":   {"uncommitted", "demo.txt", func(t *testing.T, r *pubrig) { write(t, filepath.Join(r.wt, "demo.txt"), "other") }},
		"new file":       {"uncommitted", "new.txt", func(t *testing.T, r *pubrig) { write(t, filepath.Join(r.wt, "new.txt"), "x") }},
		"stopped job":    {"not_ready", "stopped", func(t *testing.T, r *pubrig) { r.set(map[string]any{"stage": "needs-human"}) }},
		"back in review": {"not_ready", "", func(t *testing.T, r *pubrig) { r.set(map[string]any{"stage": "review"}) }},
		"new commit": {"not_ready", "approval", func(t *testing.T, r *pubrig) {
			git(t, r.wt, "commit", "-qm", "more", "--allow-empty")
		}},
		"amended commit": {"not_ready", "approval", func(t *testing.T, r *pubrig) {
			git(t, r.wt, "commit", "-q", "--amend", "-m", "other")
		}},
		"two addresses": {"remote_ambiguous", "one", func(t *testing.T, r *pubrig) {
			git(t, r.main, "remote", "set-url", "--add", "origin", "git@github.com:acme/copy.git")
		}},
		"two push addresses": {"remote_ambiguous", "one", func(t *testing.T, r *pubrig) {
			git(t, r.main, "remote", "set-url", "--add", "--push", "origin", github)
			git(t, r.main, "remote", "set-url", "--add", "--push", "origin", "git@github.com:acme/copy.git")
		}},
		"pushes elsewhere": {"fork", "fork", func(t *testing.T, r *pubrig) {
			git(t, r.main, "remote", "set-url", "--push", "origin", "git@github.com:me/app.git")
		}},
		"triangular": {"fork", "fork", func(t *testing.T, r *pubrig) {
			git(t, r.main, "remote", "add", "mine", "git@github.com:me/app.git")
			git(t, r.main, "config", "remote.pushDefault", "mine")
		}},
		"pushInsteadOf": {"remote_rewritten", "pushInsteadOf", func(t *testing.T, r *pubrig) {
			git(t, r.main, "config", "url.git@evil.invalid:.pushInsteadOf", "git@github.com:")
		}},
		"insteadOf": {"remote_rewritten", "insteadOf", func(t *testing.T, r *pubrig) {
			git(t, r.main, "config", "url.git@evil.invalid:.insteadOf", "git@github.com:")
		}},
		"remote named like the address": {"remote_rewritten", "remote", func(t *testing.T, r *pubrig) {
			git(t, r.main, "config", "remote."+github+".pushurl", "git@evil.invalid:acme/app.git")
		}},
		"helper transport": {"remote_unsupported", "address", func(t *testing.T, r *pubrig) {
			git(t, r.main, "remote", "set-url", "origin", "ext::sh -c x")
		}},
		"password in it": {"remote_credentials", "credential", func(t *testing.T, r *pubrig) {
			git(t, r.main, "remote", "set-url", "origin", "https://me:hunter2@github.com/acme/app.git")
		}},
		"no remote": {"no_remote", "remote", func(t *testing.T, r *pubrig) { git(t, r.main, "remote", "remove", "origin") }},
		"their commits on the branch": {"branch_diverged", "branch", func(t *testing.T, r *pubrig) {
			tree := git(t, r.main, "rev-parse", "main^{tree}")
			git(t, r.bare, "update-ref", "refs/heads/factory/"+fjob, git(t, r.bare, "commit-tree", tree, "-m", "theirs"))
		}},
		"request to another base": {"request_mismatch", "base", func(t *testing.T, r *pubrig) {
			r.seed(fakeRequest{Number: 4, Head: "factory/" + fjob, Base: "next", SHA: r.head, Repo: "acme/app", HeadRepo: "acme/app"})
		}},
		"request at another commit": {"request_mismatch", "commit", func(t *testing.T, r *pubrig) {
			r.seed(fakeRequest{Number: 4, Head: "factory/" + fjob, Base: "main", SHA: strings.Repeat("a", 40), Repo: "acme/app", HeadRepo: "acme/app"})
		}},
		"no login": {"login_required", "gh auth login --hostname github.com", func(t *testing.T, r *pubrig) { r.fault("no-login") }},
		"no gh": {"tool_missing", "https://cli.github.com", func(t *testing.T, r *pubrig) {
			only := filepath.Join(filepath.Dir(r.main), "only")
			for _, name := range []string{"git", "sh"} {
				p, err := exec.LookPath(name)
				if err != nil {
					t.Fatal(err)
				}
				script(t, filepath.Join(only, name), "exec '"+p+"' \"$@\"\n")
			}
			t.Setenv("PATH", only)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			r := newPublish(t, github)
			r.auto("on")
			c.change(t, r)
			before := r.refs()
			// The person agreeing changes nothing about a refusal.
			for _, yes := range []string{"", r.head} {
				out := r.stops(yes, c.code)
				if !strings.Contains(out.Error, c.says) || strings.Contains(out.Error, "hunter2") || strings.Contains(out.Error, "secret-of") {
					t.Fatal(out.Error)
				}
			}
			if r.refs() != before {
				t.Fatalf("pushed: %q", r.refs())
			}
			if q := r.requests(); len(q) > 1 || (len(q) == 1 && q[0].Number != 4) {
				t.Fatalf("%+v", q)
			}
		})
	}
}

func TestPublishRemoteNameCredentials(t *testing.T) {
	r := newPublish(t, github)
	repo, err := findRepo(r.main)
	if err != nil {
		t.Fatal(err)
	}
	f := &factoryRun{repo: repo}
	const marker = "FAKE_REMOTE_MARKER"
	for _, setting := range []string{"branch.main.remote", "branch.main.pushRemote", "remote.pushDefault"} {
		for _, address := range []string{"https://" + marker + "@github.com/acme/app.git", "https://me:" + marker + "@github.com/acme/app.git"} {
			git(t, r.main, "config", setting, address)
			_, err := f.publishTo("main")
			if err == nil || strings.Contains(err.Error(), marker) || !strings.Contains(err.Error(), "git config") {
				t.Errorf("%s: %v", setting, err)
			}
		}
		git(t, r.main, "config", "--unset", setting)
	}
}

func TestPublishReadsForgeRemoteWithOrdinaryUsername(t *testing.T) {
	r := newPublish(t, github)
	repo, err := findRepo(r.main)
	if err != nil {
		t.Fatal(err)
	}
	f := &factoryRun{repo: repo}
	for _, tc := range []struct{ address, host string }{
		{"https://name@bitbucket.org/acme/app.git", "bitbucket.org"},
		{"https://git@github.com/acme/app.git", "github.com"},
	} {
		git(t, r.main, "remote", "set-url", "origin", tc.address)
		d, err := f.publishTo("main")
		if err != nil || d.host != tc.host || d.forge == nil || d.shown != tc.host+"/acme/app" {
			t.Fatalf("ordinary username rejected or exposed: host=%q shown=%q err=%v", d.host, d.shown, err)
		}
	}
}

func TestRequestTextChecksFinalTitleAndBody(t *testing.T) {
	const marker = "ghp_FAKEMARKERabcdefghijklmnopqrstuv"
	sha := strings.Repeat("a", 40)
	f := &factoryRun{}
	j := state.Job{Factory: map[string]json.RawMessage{"feature": quoted("Ordinary feature")},
		Evidence: []contract.EvidenceRef{contract.NewEvidenceRef(contract.EvidenceTest, "test/report.txt", "", sha)}}
	title, body, err := f.requestText(j, "Summary", sha)
	if err != nil || title != "Ordinary feature" || !strings.Contains(body, sha) || !strings.Contains(body, "report.txt") {
		t.Fatalf("ordinary text: %q %q %v", title, body, err)
	}
	j.Evidence[0].Ref = "test/" + marker + ".txt"
	if _, _, err := f.requestText(j, "Summary", sha); err == nil || !strings.Contains(err.Error(), "body") || strings.Contains(err.Error(), marker) {
		t.Fatalf("credential in result name: %v", err)
	}
	j.Evidence[0].Ref = "test/report.txt"
	if _, _, err := f.requestText(j, "Uses "+marker, sha); err == nil || !strings.Contains(err.Error(), "body") {
		t.Fatalf("credential in summary: %v", err)
	}
	j.Factory["feature"] = quoted(strings.Replace(marker, "_", "\x00_", 1))
	if _, _, err := f.requestText(j, "Summary", sha); err == nil || !strings.Contains(err.Error(), "title") || strings.Contains(err.Error(), marker) {
		t.Fatalf("credential formed by title normalization: %v", err)
	}
	j.Factory["feature"] = quoted("Ordinary feature")
	writeDecisions(&j, []decision{{Kind: kindQuestion, Status: statusRecorded, Receipt: &reply{Actor: oracleSource.Actor},
		Answer: &answerBody{Selected: []string{"picked"}}, Choices: []choice{{ID: "picked", Label: marker}}}})
	if _, _, err := f.requestText(j, "Summary", sha); err == nil || !strings.Contains(err.Error(), "body") || strings.Contains(err.Error(), marker) {
		t.Fatalf("credential in Oracle label: %v", err)
	}
	long := strings.Repeat("x", maxTitle-12) + " " + marker
	j.Factory["feature"] = quoted(long)
	if _, _, err := f.requestText(j, "Summary", sha); err == nil || !strings.Contains(err.Error(), "title") {
		t.Fatalf("credential truncated out of the title check: %v", err)
	}
	j.Factory["feature"] = quoted("Ordinary feature")
	writeDecisions(&j, []decision{{Kind: kindQuestion, Status: statusRecorded, Receipt: &reply{Actor: oracleSource.Actor},
		Answer: &answerBody{Selected: []string{"picked"}}, Choices: []choice{{ID: "picked", Label: long}}}})
	if _, _, err := f.requestText(j, "Summary", sha); err == nil || !strings.Contains(err.Error(), "body") {
		t.Fatalf("credential truncated out of the label check: %v", err)
	}
	writeDecisions(&j, nil)
	j.Evidence[0].Ref = "test/" + long
	if _, _, err := f.requestText(j, "Summary", sha); err == nil || !strings.Contains(err.Error(), "body") {
		t.Fatalf("credential truncated out of the result-name check: %v", err)
	}
}

// moveBase puts a commit of somebody else on the remote base.
func (r *pubrig) moveBase(message string) {
	r.t.Helper()
	at := git(r.t, r.bare, "rev-parse", "main")
	git(r.t, r.bare, "update-ref", "refs/heads/main", git(r.t, r.bare, "commit-tree", at+"^{tree}", "-p", at, "-m", message))
}

// After the update the refusal asks for, publication goes through.
func TestPublishAfterUpdatingTheBranch(t *testing.T) {
	r := newPublish(t, github)
	r.moveBase("moved")
	r.stops(r.head, "base_moved")
	git(t, r.main, "fetch", "-q", "origin")
	r.agreed("r-same") // approving the same commit again does not help
	r.stops(r.head, "base_moved")
	git(t, r.wt, "merge", "-q", "--no-edit", "origin/main")
	r.reviewed("merged")
	r.published(r.head)
	r.pushedOnly()
}

// What changes while the person reads the question is seen before the push.
func TestPublishChecksAgainAfterTheAnswer(t *testing.T) {
	for name, c := range map[string]struct {
		code   string
		change func(r *pubrig)
	}{
		"commit": {"not_ready", func(r *pubrig) { git(r.t, r.wt, "commit", "-qm", "sneaked", "--allow-empty") }},
		"base":   {"base_moved", func(r *pubrig) { r.moveBase("meanwhile") }},
	} {
		t.Run(name, func(t *testing.T) {
			r := newPublish(t, github)
			r.stops("", "consent_required")
			c.change(r)
			r.stops(r.head, c.code)
			r.untouched()
		})
	}
}

func TestPublishIgnoresProjectHooksAndPushSettings(t *testing.T) {
	r := newPublish(t, github)
	hooks, ran := filepath.Join(r.main, ".git/hooks"), filepath.Join(filepath.Dir(r.main), "ran")
	for _, name := range []string{"pre-push", "reference-transaction", "post-checkout"} {
		script(t, filepath.Join(hooks, name), "echo "+name+" >> '"+ran+"'\ngit push --no-verify origin HEAD:refs/heads/other\nexit 1\n")
	}
	git(t, r.main, "tag", "-a", "v9", "-m", "v9", r.head)
	for k, v := range map[string]string{"push.followTags": "true", "remote.origin.push": "refs/heads/*:refs/heads/*", "remote.origin.mirror": "true",
		"push.default": "matching", "push.recurseSubmodules": "on-demand", "push.pushOption": "ci.skip", "push.gpgSign": "if-asked", "core.hooksPath": hooks} {
		git(t, r.main, "config", k, v)
	}
	r.published(r.head)
	r.pushedOnly()
	if data, err := os.ReadFile(ran); err == nil {
		t.Fatalf("hooks ran: %s", data)
	}
	if git(t, r.bare, "rev-parse", "main") != git(t, r.main, "rev-parse", "main") {
		t.Fatal("the base branch moved")
	}
}

func TestPublishText(t *testing.T) {
	r := newPublish(t, github)
	r.set(map[string]any{"feature": "Demo `touch " + r.forge + "/pwned`\n$(id)\x1b[31m"})
	d := r.run(map[string]any{"op": "publish", "incarnation": r.job().Incarnation, "decision": map[string]any{"kind": "approval",
		"prompt": "Fixes \"quotes\" and $(touch " + r.forge + "/pwned)\nSee " + r.main + "/docs/f/plan.md, ~/notes.md, C:\\Users\\me\\x and /home/someone/x.txt; adds /api/users.\n-F title=@/etc/passwd"}}).Decision
	expect(t, r.reply("r-text", d, "approve", ""), "recorded", "")
	screen := r.stops("", "consent_required").Error
	r.published(r.head)
	if strings.Contains(screen, "\x1b") || !strings.Contains(screen, r.head) || !strings.Contains(screen, "github.com/acme/app") {
		t.Fatalf("%q", screen)
	}
	q := r.requests()[0]
	if strings.ContainsAny(q.Title, "\n\x1b") || !strings.HasPrefix(q.Title, "Demo `touch ") {
		t.Fatalf("%q", q.Title)
	}
	for _, private := range []string{r.main, r.storeDir, filepath.Dir(r.main), "/home/", "~/", "C:\\", "/etc/passwd", r.job().Incarnation} {
		if strings.Contains(q.Title+q.Body, private) {
			t.Errorf("%q is in the request:\n%s\n%s", private, q.Title, q.Body)
		}
	}
	if !strings.Contains(q.Body, `Fixes "quotes" and $(touch `) || !strings.Contains(q.Body, "adds /api/users.") {
		t.Fatal(q.Body)
	}
	if _, err := os.Stat(filepath.Join(r.forge, "pwned")); err == nil {
		t.Fatal("text from the job ran")
	}
}

// An unknown forge gets the branch, and the person the rest.
func TestPublishUnknownForge(t *testing.T) {
	r := newPublish(t, "git@code.example.invalid:acme/app.git")
	out := r.published(r.head)
	if out.URL != "" || !strings.Contains(out.Next, "factory/"+fjob) || !strings.Contains(out.Next, "main") || r.calls() != "" {
		t.Fatalf("%+v %s", out, r.calls())
	}
	r.pushedOnly()
}

// A request from somebody's fork that uses the same branch name is not ours.
func TestPublishLeavesForkRequestsAlone(t *testing.T) {
	r := newPublish(t, "git@gitlab.com:acme/app.git")
	r.seed(fakeRequest{Number: 1, Head: "factory/" + fjob, Base: "main", SHA: r.head, Repo: "acme/app", HeadRepo: "them/app"})
	if out := r.published(r.head); out.Reused || len(r.requests()) != 2 {
		t.Fatalf("%+v", out)
	}
}

// An approval from before the base commit was recorded covers no base.
func TestPublishNeedsTheApprovedBaseCommit(t *testing.T) {
	r := newPublish(t, github)
	s := r.store()
	j := r.job()
	if _, err := s.UpdateJob(fjob, j.Revision, func(j *state.Job) error {
		list := readDecisions(*j)
		d := &list[len(list)-1]
		d.BaseSHA = ""
		f, err := openReader(r.main, r.storeDir)
		if err != nil {
			return err
		}
		now, err := f.subject(*j, list, *d)
		d.ContentDigest = now.digest(*d)
		writeDecisions(j, list)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if out := r.stops(r.head, "base_unknown"); !strings.Contains(out.Error, "approve") {
		t.Fatal(out.Error)
	}
	r.untouched()
}

// agentRuns is the command as an agent starts it: no terminal, nobody to ask.
func (r *pubrig) agentRuns(args ...string) (map[string]any, contract.ExitCode) {
	r.t.Helper()
	var out bytes.Buffer
	code := Run(context.Background(), append(append([]string{"factory"}, args...), "--root", r.main), strings.NewReader(""), &out)
	var reply map[string]any
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil {
		r.t.Fatal(err, out.String())
	}
	return reply, code
}

// The unattended path: auto-PR is turned on once, the approver approves, and the
// agent publishes. Nobody is asked anything.
func TestPublishUnattended(t *testing.T) {
	r := newPublishJob(t, github, "| APPROVAL_MODE | auto |")
	if out, code := r.agentRuns("auto-pr", "on"); code != contract.ExitOK || out["autoPR"] != "on" {
		t.Fatalf("%d %v", code, out)
	}
	if out, code := r.agentRuns("auto-pr", "status"); code != contract.ExitOK || out["autoPR"] != "on" || out["to"] != "github.com/acme/app" {
		t.Fatalf("%d %v", code, out)
	}
	if out, code := r.agentRuns("publish", fjob); code != contract.ExitRefused || out["code"] != "not_ready" {
		t.Fatalf("published without an approval: %d %v", code, out)
	}
	r.untouched()
	r.approverOK()
	out, code := r.agentRuns("publish", fjob)
	if code != contract.ExitOK || out["url"] != "https://github.com/acme/app/pull/1" || out["sha"] != r.head {
		t.Fatalf("%d %v", code, out)
	}
	r.pushedOnly()
	b := newPublishJob(t, github, "| APPROVAL_MODE | auto |")
	b.auto("on")
	b.approverOK()
	b.moveBase("moved")
	if out, code := b.agentRuns("publish", fjob); code != contract.ExitRefused || out["code"] != "base_moved" {
		t.Fatalf("%d %v", code, out)
	}
	b.untouched()
}

// Approving in the app is enough once auto-PR is on, and so is one yes without it.
func TestPublishAfterApprovalInTheApp(t *testing.T) {
	r := newPublishJob(t, github)
	r.auto("on")
	r.answerFromBrowser("app-1", r.publish("approval"), "approve", "")
	if out, code := r.agentRuns("publish", fjob); code != contract.ExitOK || out["url"] == "" {
		t.Fatalf("%d %v", code, out)
	}
	r.pushedOnly()
}

// A job that needs the user's own check waits for it, whatever else is on.
func TestPublishWaitsForAHumanCheck(t *testing.T) {
	r := newPublishJob(t, github, "| APPROVAL_MODE | auto |")
	r.auto("on")
	r.approverOK()
	d := r.publish("approval")
	if out, code := r.agentRuns("publish", fjob); code != contract.ExitRefused || !strings.Contains(fmt.Sprint(out["error"]), "still open") {
		t.Fatalf("%d %v", code, out)
	}
	refused(t, r.gate("publish"), "still open")
	r.untouched()
	r.answerFromBrowser("app-1", d, "approve", "")
	if out, code := r.agentRuns("publish", fjob); code != contract.ExitOK {
		t.Fatalf("%d %v", code, out)
	}
	r.pushedOnly()
}

func TestGateSendsPublicationThroughTheCommand(t *testing.T) {
	r := newPublish(t, github)
	allow(t, r.gate("publish"))
	for _, action := range []string{"push", "pr"} {
		refused(t, r.gate(action), "factory publish")
	}
	r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | local |")
	r.approve("r-local", "approval")
	refused(t, r.gate("publish"), "MERGE_MODE")
}
