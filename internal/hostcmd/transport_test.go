//go:build linux || darwin

package hostcmd

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Every test here uses an in-memory transport; nothing is executed.

type fixture struct {
	t                        *testing.T
	project, config, dir     string
	state, hostJSON, command string
	cfg                      map[string]any
}

func realTemp(t *testing.T) string {
	t.Helper()
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// t.TempDir honours the umask, which may leave it group writable.
	must(t, os.Chmod(d, 0o700))
	return d
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	base := realTemp(t)
	home := filepath.Join(base, "home")
	must(t, os.MkdirAll(home, 0o700))
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	config, err := os.UserConfigDir()
	must(t, err)
	f := &fixture{t: t, project: filepath.Join(base, "project"), config: config}
	f.dir = filepath.Join(config, "nitm")
	f.state = filepath.Join(f.dir, "protected-state")
	f.hostJSON = filepath.Join(f.dir, "host.json")
	f.command = filepath.Join(base, "bin", "host-command")
	must(t, os.MkdirAll(f.project, 0o700))
	must(t, os.MkdirAll(f.state, 0o700))
	must(t, os.Chmod(config, 0o700))
	must(t, os.Chmod(f.dir, 0o700))
	must(t, os.MkdirAll(filepath.Dir(f.command), 0o700))
	f.writeCommand([]byte("not executed by these tests\n"))
	sum := sha256.Sum256([]byte("not executed by these tests\n"))
	f.cfg = map[string]any{
		"version": 1, "protection": ProtectionModel, "repository": "example/repo",
		"workflowRefs": []string{"workflow@main"}, "environments": []string{"production"},
		"command":        map[string]any{"path": f.command, "sha256": hex.EncodeToString(sum[:])},
		"timeoutSeconds": 5,
	}
	f.writeConfig()
	must(t, os.WriteFile(filepath.Join(f.dir, "policy.json"), []byte(`{"version":1,"allowed":[]}`), 0o600))
	return f
}

func (f *fixture) writeCommand(body []byte) {
	f.t.Helper()
	_ = os.Chmod(f.command, 0o700)
	must(f.t, os.WriteFile(f.command, body, 0o700))
	must(f.t, os.Chmod(f.command, 0o700))
}

func (f *fixture) writeConfig() {
	f.t.Helper()
	raw, err := json.Marshal(f.cfg)
	must(f.t, err)
	f.writeRaw(raw)
}

func (f *fixture) writeRaw(raw []byte) {
	f.t.Helper()
	must(f.t, os.WriteFile(f.hostJSON, raw, 0o600))
	must(f.t, os.Chmod(f.hostJSON, 0o600))
}

func noRun(t *testing.T) runFunc {
	return func(context.Context, string, string, []string, []byte) ([]byte, error) {
		t.Fatal("command invoked")
		return nil, nil
	}
}

func (f *fixture) open(run runFunc) (*Client, error) {
	return openWith(f.project, f.state, run)
}

func reply(id, op string, ok bool, body string) []byte {
	key := "response"
	if !ok {
		key = "error"
	}
	return []byte(`{"protocol":"` + Protocol + `","id":"` + id + `","op":"` + op + `","ok":` + map[bool]string{true: "true", false: "false"}[ok] + `,"` + key + `":` + body + `}`)
}

func envelope(t *testing.T, stdin []byte) requestEnvelope {
	t.Helper()
	var e requestEnvelope
	if !uniqueJSON(stdin) || decodeStrict(stdin, &e) != nil {
		t.Fatalf("bad envelope %s", stdin)
	}
	return e
}

func TestOpenVerifiesWithoutInvoking(t *testing.T) {
	f := newFixture(t)
	c, err := f.open(noRun(t))
	must(t, err)
	if c.Repository != "example/repo" || !reflect.DeepEqual(c.WorkflowRefs, []string{"workflow@main"}) || !reflect.DeepEqual(c.Environments, []string{"production"}) {
		t.Fatalf("identity %+v", c)
	}
	st, err := os.Stat(c.privateDir)
	must(t, err)
	if st.Mode().Perm() != 0o700 || filepath.Dir(c.privateDir) != f.dir {
		t.Fatalf("private dir %v %s", st.Mode(), c.privateDir)
	}
	cst, err := os.Stat(c.copyPath)
	must(t, err)
	if cst.Mode().Perm() != 0o500 {
		t.Fatalf("copy mode %v", cst.Mode())
	}
	dir := c.privateDir
	must(t, c.Close())
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("private copy kept after Close")
	}
	must(t, c.Close())
	if err := c.Call(context.Background(), "hello", struct{}{}, &struct{}{}); !errors.Is(err, ErrRefused) {
		t.Fatalf("call after close: %v", err)
	}
	// Open twice yields independent copies.
	a, err := f.open(noRun(t))
	must(t, err)
	b, err := f.open(noRun(t))
	must(t, err)
	if a.copyPath == b.copyPath {
		t.Fatal("shared private copy")
	}
	a.Close()
	b.Close()
}

func TestOpenRefusesInvalidPolicyBeforeCommand(t *testing.T) {
	cases := map[string]func(*fixture){
		"missing": func(f *fixture) {
			must(t, os.Remove(filepath.Join(f.dir, "policy.json")))
		},
		"malformed": func(f *fixture) {
			must(t, os.WriteFile(filepath.Join(f.dir, "policy.json"), []byte(`{"version":1,"allowed":null}`), 0o600))
		},
		"invalid selector": func(f *fixture) {
			must(t, os.WriteFile(filepath.Join(f.dir, "policy.json"), []byte(`{"version":2,"allowed":[],"selectors":[{"scope":{},"protectedRevision":true,"artifactFromFacts":false,"params":{}}]}`), 0o600))
		},
		"writable by others": func(f *fixture) {
			must(t, os.Chmod(filepath.Join(f.dir, "policy.json"), 0o666))
		},
		"symlink": func(f *fixture) {
			path := filepath.Join(f.dir, "policy.json")
			must(t, os.Remove(path))
			must(t, os.Symlink(f.hostJSON, path))
		},
		"directory": func(f *fixture) {
			path := filepath.Join(f.dir, "policy.json")
			must(t, os.Remove(path))
			must(t, os.Mkdir(path, 0o700))
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			mutate(f)
			client, err := f.open(noRun(t))
			if client != nil {
				client.Close()
			}
			if !errors.Is(err, ErrRefused) {
				t.Fatalf("expected refusal, got %v", err)
			}
		})
	}
}

func TestOpenRefusesConfig(t *testing.T) {
	cases := map[string]func(f *fixture) error{
		"unknown key":      func(f *fixture) error { f.cfg["extra"] = 1; return ErrRefused },
		"missing key":      func(f *fixture) error { delete(f.cfg, "environments"); return ErrRefused },
		"null":             func(f *fixture) error { f.cfg["environments"] = nil; return ErrRefused },
		"version":          func(f *fixture) error { f.cfg["version"] = 2; return ErrRefused },
		"protection":       func(f *fixture) error { f.cfg["protection"] = "local"; return ErrUnsupported },
		"no workflow refs": func(f *fixture) error { f.cfg["workflowRefs"] = []string{}; return ErrRefused },
		"dup workflow":     func(f *fixture) error { f.cfg["workflowRefs"] = []string{"a", "a"}; return ErrRefused },
		"empty env name":   func(f *fixture) error { f.cfg["environments"] = []string{""}; return ErrRefused },
		"space repo":       func(f *fixture) error { f.cfg["repository"] = "a b"; return ErrRefused },
		"empty repo":       func(f *fixture) error { f.cfg["repository"] = ""; return ErrRefused },
		"timeout zero":     func(f *fixture) error { f.cfg["timeoutSeconds"] = 0; return ErrRefused },
		"timeout big":      func(f *fixture) error { f.cfg["timeoutSeconds"] = maxTimeout + 1; return ErrRefused },
		"relative path": func(f *fixture) error {
			f.cfg["command"].(map[string]any)["path"] = "bin/host-command"
			return ErrRefused
		},
		"unclean path": func(f *fixture) error {
			f.cfg["command"].(map[string]any)["path"] = filepath.Dir(f.command) + "/./host-command"
			return ErrRefused
		},
		"upper sha": func(f *fixture) error {
			c := f.cfg["command"].(map[string]any)
			c["sha256"] = strings.ToUpper(c["sha256"].(string))
			return ErrRefused
		},
		"pin mismatch": func(f *fixture) error {
			f.cfg["command"].(map[string]any)["sha256"] = strings.Repeat("0", 64)
			return ErrRefused
		},
		"command extra key": func(f *fixture) error { f.cfg["command"].(map[string]any)["args"] = []string{}; return ErrRefused },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			want := mutate(f)
			f.writeConfig()
			if _, err := f.open(noRun(t)); !errors.Is(err, want) {
				t.Fatalf("got %v want %v", err, want)
			}
		})
	}
	raws := map[string]func(raw string) string{
		"duplicate key": func(raw string) string { return strings.Replace(raw, `"version":1`, `"version":1,"version":1`, 1) },
		"trailing":      func(raw string) string { return raw + "{}" },
		"not object":    func(string) string { return "[]" },
	}
	for name, mutate := range raws {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			raw, _ := json.Marshal(f.cfg)
			f.writeRaw([]byte(mutate(string(raw))))
			if _, err := f.open(noRun(t)); !errors.Is(err, ErrRefused) {
				t.Fatalf("got %v", err)
			}
		})
	}
}

func TestOpenRefusesUnsafeFilesAndRoots(t *testing.T) {
	cases := map[string]func(f *fixture) (project, state string){
		"host.json group readable": func(f *fixture) (string, string) { must(t, os.Chmod(f.hostJSON, 0o640)); return f.project, f.state },
		"host.json symlink": func(f *fixture) (string, string) {
			real := f.hostJSON + ".real"
			must(t, os.Rename(f.hostJSON, real))
			must(t, os.Symlink(real, f.hostJSON))
			return f.project, f.state
		},
		"host.json missing":    func(f *fixture) (string, string) { must(t, os.Remove(f.hostJSON)); return f.project, f.state },
		"nitm dir not private": func(f *fixture) (string, string) { must(t, os.Chmod(f.dir, 0o750)); return f.project, f.state },
		"state not private":    func(f *fixture) (string, string) { must(t, os.Chmod(f.state, 0o750)); return f.project, f.state },
		"state world writable": func(f *fixture) (string, string) {
			must(t, os.Chmod(f.state, 0o777))
			return f.project, f.state
		},
		"state missing": func(f *fixture) (string, string) { must(t, os.Remove(f.state)); return f.project, f.state },
		"state is file": func(f *fixture) (string, string) {
			must(t, os.Remove(f.state))
			must(t, os.WriteFile(f.state, nil, 0o600))
			return f.project, f.state
		},
		"state symlink": func(f *fixture) (string, string) {
			must(t, os.Remove(f.state))
			other := filepath.Join(filepath.Dir(f.project), "elsewhere")
			must(t, os.MkdirAll(other, 0o700))
			must(t, os.Symlink(other, f.state))
			return f.project, f.state
		},
		"state elsewhere": func(f *fixture) (string, string) {
			other := filepath.Join(filepath.Dir(f.project), "state")
			must(t, os.MkdirAll(other, 0o700))
			return f.project, other
		},
		"state unclean":    func(f *fixture) (string, string) { return f.project, f.state + "/." },
		"relative project": func(f *fixture) (string, string) { return "project", f.state },
		"relative state":   func(f *fixture) (string, string) { return f.project, "protected-state" },
		"project missing":  func(f *fixture) (string, string) { return f.project + "-missing", f.state },
		"project is state": func(f *fixture) (string, string) { return f.state, f.state },
		"project inside state": func(f *fixture) (string, string) {
			p := filepath.Join(f.state, "project")
			must(t, os.MkdirAll(p, 0o700))
			return p, f.state
		},
		"project contains state": func(f *fixture) (string, string) { return f.dir, f.state },
		"project contains config": func(f *fixture) (string, string) {
			return filepath.Dir(f.project), f.state
		},
		"project symlink into state": func(f *fixture) (string, string) {
			link := filepath.Join(filepath.Dir(f.project), "link")
			must(t, os.Symlink(f.state, link))
			return link, f.state
		},
		"command group writable": func(f *fixture) (string, string) { must(t, os.Chmod(f.command, 0o720)); return f.project, f.state },
		"command dir writable": func(f *fixture) (string, string) {
			must(t, os.Chmod(filepath.Dir(f.command), 0o777))
			return f.project, f.state
		},
		"command symlink": func(f *fixture) (string, string) {
			real := f.command + ".real"
			must(t, os.Rename(f.command, real))
			must(t, os.Symlink(real, f.command))
			return f.project, f.state
		},
		"command not regular": func(f *fixture) (string, string) {
			must(t, os.Remove(f.command))
			must(t, os.Mkdir(f.command, 0o700))
			return f.project, f.state
		},
		"command inside project": func(f *fixture) (string, string) {
			p := filepath.Join(f.project, "host-command")
			body, _ := os.ReadFile(f.command)
			must(t, os.WriteFile(p, body, 0o700))
			f.cfg["command"].(map[string]any)["path"] = p
			f.writeConfig()
			return f.project, f.state
		},
		"command inside config": func(f *fixture) (string, string) {
			p := filepath.Join(f.dir, "host-command")
			body, _ := os.ReadFile(f.command)
			must(t, os.WriteFile(p, body, 0o700))
			f.cfg["command"].(map[string]any)["path"] = p
			f.writeConfig()
			return f.project, f.state
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			project, state := mutate(f)
			c, err := openWith(project, state, noRun(t))
			if err == nil {
				c.Close()
				t.Fatal("accepted")
			}
			if strings.Contains(err.Error(), f.config) || strings.Contains(err.Error(), "/") {
				t.Fatalf("leaked path: %v", err)
			}
		})
	}
	t.Run("config inside project", func(t *testing.T) {
		f := newFixture(t)
		t.Setenv("XDG_CONFIG_HOME", filepath.Join(f.project, "config"))
		if _, err := os.UserConfigDir(); err != nil {
			t.Skip(err)
		}
		c, _ := os.UserConfigDir()
		if !strings.HasPrefix(c, f.project) {
			t.Skip("platform config dir ignores XDG_CONFIG_HOME")
		}
		must(t, os.MkdirAll(filepath.Join(c, "nitm", "protected-state"), 0o700))
		if _, err := openWith(f.project, filepath.Join(c, "nitm", "protected-state"), noRun(t)); err == nil {
			t.Fatal("accepted config inside project")
		}
	})
}

func TestCallEnvelopeEnvironmentAndReply(t *testing.T) {
	f := newFixture(t)
	home := os.Getenv("HOME")
	t.Setenv("NITM_SECRET_TOKEN", "should-not-leak")
	var c *Client
	var ids []string
	run := func(ctx context.Context, path, dir string, env []string, stdin []byte) ([]byte, error) {
		if path != c.copyPath || dir != c.privateDir {
			t.Fatalf("ran %s in %s", path, dir)
		}
		want := []string{"PATH=/usr/bin:/bin", "LC_ALL=C", "HOME=" + home, "NITM_HOSTCMD_PROTOCOL=" + Protocol}
		if !reflect.DeepEqual(env, want) {
			t.Fatalf("env %q", env)
		}
		if d, ok := ctx.Deadline(); !ok || time.Until(d) > 5*time.Second {
			t.Fatal("deadline not bounded by configured timeout")
		}
		e := envelope(t, stdin)
		if e.Protocol != Protocol || e.Op != "observe" || e.Repository != "example/repo" || string(e.Request) != `{"action":"a1"}` || len(e.ID) != 32 {
			t.Fatalf("envelope %+v", e)
		}
		ids = append(ids, e.ID)
		return reply(e.ID, e.Op, true, `{"state":"done"}`), nil
	}
	var err error
	c, err = f.open(run)
	must(t, err)
	defer c.Close()
	for i := 0; i < 2; i++ {
		var out struct {
			State string `json:"state"`
		}
		must(t, c.Call(context.Background(), "observe", map[string]string{"action": "a1"}, &out))
		if out.State != "done" {
			t.Fatal(out)
		}
	}
	if len(ids) != 2 || ids[0] == ids[1] {
		t.Fatalf("ids not unique: %v", ids)
	}
	for op := range ops {
		if !ops[op] {
			t.Fatal(op)
		}
	}
	if len(ops) != 8 {
		t.Fatalf("operation set %v", ops)
	}
}

func TestCallRefusesBadArguments(t *testing.T) {
	f := newFixture(t)
	c, err := f.open(noRun(t))
	must(t, err)
	defer c.Close()
	ctx := context.Background()
	var out struct{}
	for name, call := range map[string]func() error{
		"unknown op":    func() error { return c.Call(ctx, "exec", struct{}{}, &out) },
		"empty op":      func() error { return c.Call(ctx, "", struct{}{}, &out) },
		"nil response":  func() error { return c.Call(ctx, "facts", struct{}{}, nil) },
		"non pointer":   func() error { return c.Call(ctx, "facts", struct{}{}, out) },
		"typed nil":     func() error { return c.Call(ctx, "facts", struct{}{}, (*struct{})(nil)) },
		"array request": func() error { return c.Call(ctx, "facts", []int{1}, &out) },
		"null request":  func() error { return c.Call(ctx, "facts", nil, &out) },
		"bad request":   func() error { return c.Call(ctx, "facts", map[string]any{"f": func() {}}, &out) },
		"huge request": func() error {
			return c.Call(ctx, "facts", map[string]string{"x": strings.Repeat("a", maxRequest)}, &out)
		},
		"cancelled": func() error {
			cctx, cancel := context.WithCancel(ctx)
			cancel()
			return c.Call(cctx, "facts", struct{}{}, &out)
		},
		"nil client": func() error { return (*Client)(nil).Call(ctx, "facts", struct{}{}, &out) },
	} {
		if err := call(); !errors.Is(err, ErrRefused) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestCallRechecksBeforeEveryInvocation(t *testing.T) {
	cases := map[string]func(f *fixture, c *Client){
		"original changed": func(f *fixture, c *Client) { f.writeCommand([]byte("drifted\n")) },
		"original removed": func(f *fixture, c *Client) { must(t, os.Remove(f.command)) },
		"original perms":   func(f *fixture, c *Client) { must(t, os.Chmod(f.command, 0o722)) },
		"config changed": func(f *fixture, c *Client) {
			f.cfg["environments"] = []string{"production", "staging"}
			f.writeConfig()
		},
		"config same content rewritten loosely": func(f *fixture, c *Client) { must(t, os.Chmod(f.hostJSON, 0o644)) },
		"copy changed": func(f *fixture, c *Client) {
			must(t, os.Chmod(c.copyPath, 0o700))
			must(t, os.WriteFile(c.copyPath, []byte("swapped\n"), 0o700))
			must(t, os.Chmod(c.copyPath, 0o500))
		},
		"copy removed": func(f *fixture, c *Client) { must(t, os.Remove(c.copyPath)) },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			c, err := f.open(noRun(t))
			must(t, err)
			defer c.Close()
			mutate(f, c)
			if err := c.Call(context.Background(), "apply", struct{}{}, &struct{}{}); !errors.Is(err, ErrRefused) {
				t.Fatalf("got %v", err)
			}
		})
	}
}

func TestCallRejectsMalformedReplies(t *testing.T) {
	f := newFixture(t)
	var produce func(id string) []byte
	c, err := f.open(func(_ context.Context, _, _ string, _ []string, stdin []byte) ([]byte, error) {
		return produce(envelope(t, stdin).ID), nil
	})
	must(t, err)
	defer c.Close()
	type resp struct {
		State string `json:"state"`
	}
	cases := map[string]struct {
		make func(id string) []byte
		want error
	}{
		"empty":    {func(string) []byte { return nil }, ErrProtocol},
		"not json": {func(string) []byte { return []byte("ok") }, ErrProtocol},
		"wrong id": {func(string) []byte { return reply(strings.Repeat("0", 32), "apply", true, `{}`) }, ErrProtocol},
		"wrong op": {func(id string) []byte { return reply(id, "observe", true, `{}`) }, ErrProtocol},
		"wrong protocol": {func(id string) []byte {
			return bytes.Replace(reply(id, "apply", true, `{}`), []byte(Protocol), []byte("nitm-hostcmd/2"), 1)
		}, ErrProtocol},
		"extra key": {func(id string) []byte {
			return bytes.Replace(reply(id, "apply", true, `{}`), []byte(`{"protocol"`), []byte(`{"x":1,"protocol"`), 1)
		}, ErrProtocol},
		"both bodies": {func(id string) []byte {
			return bytes.Replace(reply(id, "apply", true, `{}`), []byte(`"ok":true`), []byte(`"ok":true,"error":{"code":"refused"}`), 1)
		}, ErrProtocol},
		"duplicate key":  {func(id string) []byte { return reply(id, "apply", true, `{"state":"a","state":"b"}`) }, ErrProtocol},
		"unknown field":  {func(id string) []byte { return reply(id, "apply", true, `{"state":"a","extra":1}`) }, ErrProtocol},
		"null response":  {func(id string) []byte { return reply(id, "apply", true, `null`) }, ErrProtocol},
		"array response": {func(id string) []byte { return reply(id, "apply", true, `[]`) }, ErrProtocol},
		"wrong type":     {func(id string) []byte { return reply(id, "apply", true, `{"state":1}`) }, ErrProtocol},
		"ok not bool": {func(id string) []byte {
			return bytes.Replace(reply(id, "apply", true, `{}`), []byte(`"ok":true`), []byte(`"ok":"true"`), 1)
		}, ErrProtocol},
		"trailing": {func(id string) []byte { return append(reply(id, "apply", true, `{}`), []byte("{}")...) }, ErrProtocol},
		"oversize": {func(id string) []byte {
			return reply(id, "apply", true, `{"state":"`+strings.Repeat("a", maxResponse)+`"}`)
		}, ErrProtocol},
		"refused":       {func(id string) []byte { return reply(id, "apply", false, `{"code":"refused"}`) }, ErrRefused},
		"conflict":      {func(id string) []byte { return reply(id, "apply", false, `{"code":"conflict"}`) }, ErrConflict},
		"not found":     {func(id string) []byte { return reply(id, "apply", false, `{"code":"not_found"}`) }, ErrNotFound},
		"unavailable":   {func(id string) []byte { return reply(id, "apply", false, `{"code":"unavailable"}`) }, ErrUnavailable},
		"unknown code":  {func(id string) []byte { return reply(id, "apply", false, `{"code":"boom"}`) }, ErrProtocol},
		"error message": {func(id string) []byte { return reply(id, "apply", false, `{"code":"refused","message":"secret"}`) }, ErrProtocol},
		"error with resp": {func(id string) []byte {
			return bytes.Replace(reply(id, "apply", false, `{"code":"refused"}`), []byte(`"ok":false`), []byte(`"ok":false,"response":{}`), 1)
		}, ErrProtocol},
	}
	for name, tc := range cases {
		produce = tc.make
		var out resp
		err := c.Call(context.Background(), "apply", struct{}{}, &out)
		if !errors.Is(err, tc.want) {
			t.Errorf("%s: got %v want %v", name, err, tc.want)
		}
		if err != nil && strings.Contains(err.Error(), "secret") {
			t.Errorf("%s leaked host text", name)
		}
	}
}

func TestCallSanitizesTransportFailures(t *testing.T) {
	f := newFixture(t)
	mode := "error"
	c, err := f.open(func(ctx context.Context, _, _ string, _ []string, stdin []byte) ([]byte, error) {
		e := envelope(t, stdin)
		switch mode {
		case "error":
			return reply(e.ID, e.Op, true, `{}`), errors.New("exit status 3: /secret/path token=abc")
		case "timeout":
			<-ctx.Done()
			return reply(e.ID, e.Op, true, `{}`), nil
		}
		return nil, nil
	})
	must(t, err)
	defer c.Close()
	for _, m := range []string{"error", "timeout"} {
		mode = m
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		err := c.Call(ctx, "current", struct{}{}, &struct{}{})
		cancel()
		if !errors.Is(err, ErrUnavailable) || strings.Contains(err.Error(), "secret") || strings.Contains(err.Error(), "token") {
			t.Fatalf("%s: %v", m, err)
		}
	}
}

// TestClientWithCIRunIdentity integrates the strict transport with
// CI.RunIdentity, which owns the hello handshake.
func TestClientWithCIRunIdentity(t *testing.T) {
	f := newFixture(t)
	rev := strings.Repeat("a", 40)
	good := `{"repository":"example/repo","revision":"` + rev + `","workflowRef":"workflow@main","environment":"production","runId":"run-1","protected":true}`
	body := good
	hellos := 0
	c, err := f.open(func(_ context.Context, _, _ string, _ []string, stdin []byte) ([]byte, error) {
		e := envelope(t, stdin)
		if e.Op != "hello" || string(e.Request) != `{}` {
			t.Fatalf("unexpected %s %s", e.Op, e.Request)
		}
		hellos++
		return reply(e.ID, e.Op, true, body), nil
	})
	must(t, err)
	defer c.Close()
	if hellos != 0 {
		t.Fatal("Open sent hello")
	}
	ctx := context.Background()
	id, err := NewCI(c, f.project, f.state, true).RunIdentity(ctx)
	must(t, err)
	if id.Repository != "example/repo" || id.Revision != rev || id.WorkflowRef != "workflow@main" || id.Environment != "production" || !id.Protected {
		t.Fatalf("identity %+v", id)
	}
	for name, b := range map[string]string{
		"extra field":      strings.Replace(good, `"protected":true`, `"protected":true,"operator":"x"`, 1),
		"duplicate field":  strings.Replace(good, `"protected":true`, `"protected":false,"protected":true`, 1),
		"other repository": strings.Replace(good, "example/repo", "example/other", 1),
		"other workflow":   strings.Replace(good, "workflow@main", "workflow@dev", 1),
		"other env":        strings.Replace(good, `"production"`, `"staging"`, 1),
		"unprotected":      strings.Replace(good, `"protected":true`, `"protected":false`, 1),
		"missing revision": strings.Replace(good, `"revision":"`+rev+`",`, ``, 1),
	} {
		body = b
		if _, err := NewCI(c, f.project, f.state, true).RunIdentity(ctx); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

// TestCallAppliesShapeToReplies checks the shape pass is wired into Call.
func TestCallAppliesShapeToReplies(t *testing.T) {
	f := newFixture(t)
	var body string
	c, err := f.open(func(_ context.Context, _, _ string, _ []string, stdin []byte) ([]byte, error) {
		e := envelope(t, stdin)
		return reply(e.ID, e.Op, true, body), nil
	})
	must(t, err)
	defer c.Close()
	good, _ := json.Marshal(canonical(reflect.TypeOf(currentResponse{}), 0))
	body = string(good)
	var out currentResponse
	must(t, c.Call(context.Background(), "current", struct{}{}, &out))
	if len(out.Facts.StandingRules) != 1 || out.Facts.StandingRules[0].RevokedAt != nil {
		t.Fatalf("decoded %+v", out.Facts)
	}
	for name, b := range map[string]string{
		"missing revokedAt": strings.Replace(body, `"revokedAt":null,"selector"`, `"selector"`, 1),
		"alias Identity":    strings.Replace(body, `"identity"`, `"Identity"`, 1),
		"alias repository":  strings.Replace(body, `"repository"`, `"REPOSITORY"`, 1),
	} {
		if b == body {
			t.Fatalf("%s: mutation did not apply", name)
		}
		body = b
		if err := c.Call(context.Background(), "current", struct{}{}, &out); !errors.Is(err, ErrProtocol) {
			t.Errorf("%s: %v", name, err)
		}
		body = string(good)
	}
}
