package factoryui

// Every record here is made by the real engine, through the same command an
// agent uses, in a throwaway repository and private configuration directory.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

const testJob = "001-demo"

type rig struct {
	t                  *testing.T
	base, main         string
	s                  *server
	web                *httptest.Server
	origin, token      string
	incarnation        string
	decisionID, digest string
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// repository makes a committed checkout whose private records stay in a
// temporary configuration directory.
func repository(t *testing.T) (base, main string) {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"XDG_CONFIG_HOME", "HOME", "AppData"} {
		t.Setenv(k, filepath.Join(base, "config"))
	}
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	main = filepath.Join(base, "repo")
	write(t, filepath.Join(main, "docs/f/spec.md"), "spec v1\n![a](a.png)\n<script>x</script>\n")
	write(t, filepath.Join(main, "docs/f/a.png"), "image bytes")
	write(t, filepath.Join(main, "docs/f/plan.md"), "plan v1\n")
	write(t, filepath.Join(main, "docs/f/prd.md"), "prd\n")
	for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"add", "."},
		{"-c", "maintenance.auto=false", "-c", "user.name=t", "-c", "user.email=t@invalid", "commit", "-qm", "init"}} {
		if out, err := exec.Command("git", append([]string{"-C", main}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	return base, main
}

type transitionResult struct {
	Outcome  string
	Job      struct{ Incarnation, Revision string }
	Decision struct{ DecisionID, ContentDigest string }
}

func (r *rig) transition(req map[string]any) transitionResult {
	r.t.Helper()
	req["schemaVersion"] = 1
	if req["job"] == nil {
		req["job"] = testJob
	}
	data, _ := json.Marshal(req)
	var out bytes.Buffer
	code := engine.Run(context.Background(), []string{"factory", "transition", "--root", r.main}, bytes.NewReader(data), &out)
	var res transitionResult
	if err := json.Unmarshal(out.Bytes(), &res); err != nil || code != contract.ExitOK {
		r.t.Fatalf("%v: exit %d %s", req["op"], code, out.String())
	}
	return res
}

func (r *rig) create(id string) string {
	r.t.Helper()
	return r.transition(map[string]any{"op": "create", "job": id, "record": map[string]any{
		"feature": "Demo", "feature_dir": "docs/f", "route": "full_feature", "stage": "awaiting-spec", "dueDate": "2027-02-01", "type": "feature", "priority": "normal", "estimateMinutes": 120,
		"outcome": map[string]any{"prd": "docs/f/prd.md"}}}).Job.Incarnation
}

// newRig serves a repository holding one job with a pending Spec confirmation.
func newRig(t *testing.T, launcher bool) *rig {
	t.Helper()
	r := &rig{t: t}
	r.base, r.main = repository(t)
	r.incarnation = r.create(testJob)
	write(t, filepath.Join(r.main, "factory/jobs", testJob, "intake.md"), "goal\n")
	d := r.transition(map[string]any{"op": "publish", "incarnation": r.incarnation,
		"decision": map[string]any{"kind": "spec_confirmation"}}).Decision
	r.decisionID, r.digest = d.DecisionID, d.ContentDigest
	r.serve(launcher)
	return r
}

func (r *rig) serve(launcher bool) {
	r.t.Helper()
	s, err := newServer(r.main, r.main, launcher)
	if err != nil {
		r.t.Fatal(err)
	}
	r.s, r.web = s, httptest.NewServer(s)
	r.t.Cleanup(r.web.Close)
	r.origin = r.web.URL
	secret, err := s.renew()
	if err != nil {
		r.t.Fatal(err)
	}
	if launcher {
		r.token = secret
		return
	}
	res := r.do("POST", "/api/pair", `{"code":"`+secret+`"}`, nil)
	var body struct{ Token string }
	if res.status != 200 || json.Unmarshal(res.body, &body) != nil || body.Token == "" || body.Token == secret {
		r.t.Fatalf("pair: %d %s", res.status, res.body)
	}
	r.token = body.Token
}

type response struct {
	status int
	header http.Header
	body   []byte
}

func (r response) code() string {
	var e struct{ Error struct{ Code string } }
	_ = json.Unmarshal(r.body, &e)
	return e.Error.Code
}

// do sends what the real client sends; mutate changes it.
func (r *rig) do(method, target, body string, mutate func(*http.Request)) response {
	r.t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, r.web.URL+target, reader)
	if err != nil {
		r.t.Fatal(err)
	}
	if method == "POST" || method == "PUT" {
		req.Header.Set("Content-Type", "application/json")
		if !r.s.launcher {
			req.Header.Set("Origin", r.origin)
		}
	}
	if r.token != "" {
		req.Header.Set("X-Factory-Token", r.token)
	}
	if strings.Contains(target, "/artifacts/") || strings.Contains(target, "/inputs/") {
		req.Header.Set("X-Factory-Incarnation", r.incarnation)
	}
	if mutate != nil {
		mutate(req)
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		r.t.Fatal(err)
	}
	return response{res.StatusCode, res.Header, data}
}

func (r *rig) want(res response, status int, code string) {
	r.t.Helper()
	if res.status != status || res.code() != code {
		r.t.Fatalf("want %d %q, got %d %s", status, code, res.status, res.body)
	}
	if status >= 400 && code != "" {
		if len(res.body) > 4096 || bytes.Contains(res.body, []byte(r.base)) || res.header.Get("Cache-Control") != "no-store" {
			r.t.Fatalf("unsafe error: %v %s", res.header, res.body)
		}
	}
}

// snapshot is every file under the repository and the private records.
func (r *rig) snapshot() map[string]string {
	r.t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(r.base, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		out[p] = info.Mode().String()
		// Windows directory listings need not report fresh directory metadata.
		if runtime.GOOS != "windows" || !info.IsDir() {
			out[p] += fmt.Sprint(info.ModTime().UnixNano())
		}
		if info.Mode().IsRegular() {
			data, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			out[p] += string(data)
		}
		return nil
	})
	if err != nil {
		r.t.Fatal(err)
	}
	return out
}

func (r *rig) unchanged(before map[string]string) {
	r.t.Helper()
	if after := r.snapshot(); !reflect.DeepEqual(before, after) {
		for p := range after {
			if before[p] != after[p] {
				r.t.Log("changed:", p)
			}
		}
		r.t.Fatal("files changed")
	}
}
