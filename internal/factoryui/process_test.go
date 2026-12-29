package factoryui

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// procStub stands in for the server: what the process does does not depend on
// the routes.
type procStub struct {
	renewals atomic.Int32
	fail     bool
}

func (s *procStub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/slow" {
		time.Sleep(time.Minute)
	}
	_, _ = io.WriteString(w, "ok")
}

func (s *procStub) renew() (string, error) {
	if s.fail {
		return "", errors.New("no randomness at /secret/path")
	}
	return fmt.Sprintf("secret-%d", s.renewals.Add(1)), nil
}

func procOpen(string, string, bool) (uiServer, error) { return &procStub{}, nil }

type procRun struct {
	in    *io.PipeWriter
	lines chan string
	done  chan error
}

func procStart(t *testing.T, root string, launcher bool, open func(string, string, bool) (uiServer, error)) procRun {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	p := procRun{inW, make(chan string, 16), make(chan error, 1)}
	go func() {
		p.done <- run(context.Background(), root, launcher, inR, outW, open)
		outW.Close()
	}()
	go func() {
		lines := bufio.NewScanner(outR)
		for lines.Scan() {
			p.lines <- lines.Text()
		}
		close(p.lines)
	}()
	t.Cleanup(func() { inW.Close() })
	return p
}

func procLine(t *testing.T, lines <-chan string) processLine {
	t.Helper()
	select {
	case text, ok := <-lines:
		var line processLine
		if !ok || len(text) > 1024 || json.Unmarshal([]byte(text), &line) != nil || line.V != 1 {
			t.Fatalf("bad line %q", text)
		}
		return line
	case <-time.After(10 * time.Second):
		t.Fatal("no line")
		return processLine{}
	}
}

func (p procRun) stopped(t *testing.T) error {
	t.Helper()
	select {
	case err := <-p.done:
		if extra, ok := <-p.lines; ok {
			t.Fatal("extra output", extra)
		}
		return err
	case <-time.After(2 * time.Second):
		t.Fatal("still running after two seconds")
		return nil
	}
}

func procAddress(t *testing.T, raw string) string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "0" || u.Port() == "" {
		t.Fatal("not a loopback address", raw)
	}
	return u.Host
}

func procClosed(t *testing.T, address string) {
	t.Helper()
	if c, err := net.DialTimeout("tcp4", address, time.Second); err == nil {
		c.Close()
		t.Fatal("the port is still open")
	}
}

func procServes(t *testing.T, address string) {
	t.Helper()
	client := http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	res, err := client.Get("http://" + address + "/health")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
}

func TestProcessTerminalLinksAndStop(t *testing.T) {
	root, _ := prefsGit(t)
	p := procStart(t, root, false, procOpen)
	first := procLine(t, p.lines)
	address := procAddress(t, first.URL)
	if first.Type != "link" || first.URL != "http://"+address+"/#secret-1" || first.Token != "" || first.Origin != "" {
		t.Fatalf("%+v", first)
	}
	procServes(t, address)
	io.WriteString(p.in, "unknown\nrenew\n")
	if next := procLine(t, p.lines); next.URL != "http://"+address+"/#secret-2" {
		t.Fatalf("%+v", next)
	}
	io.WriteString(p.in, "stop\n")
	if err := p.stopped(t); err != nil {
		t.Fatal(err)
	}
	procClosed(t, address)
}

func TestProcessLauncher(t *testing.T) {
	root, _ := prefsGit(t)
	p := procStart(t, root, true, procOpen)
	ready := procLine(t, p.lines)
	address := procAddress(t, ready.Origin)
	if ready.Type != "ready" || ready.Origin != "http://"+address || ready.Token != "secret-1" || ready.URL != "" {
		t.Fatalf("%+v", ready)
	}
	io.WriteString(p.in, "renew\n") // no renewal: stopped() refuses a second line
	p.in.Close()
	if err := p.stopped(t); err != nil {
		t.Fatal(err)
	}
	procClosed(t, address)
}

func TestProcessEndsWithItsInput(t *testing.T) {
	root, _ := prefsGit(t)
	for name, end := range map[string]func(procRun){
		"end of input":   func(p procRun) { p.in.Close() },
		"broken input":   func(p procRun) { p.in.CloseWithError(errors.New("broken")) },
		"endless line":   func(p procRun) { go io.WriteString(p.in, strings.Repeat("x", maxLine+1)) },
		"stop with CRLF": func(p procRun) { io.WriteString(p.in, "stop\r\n") },
	} {
		t.Run(name, func(t *testing.T) {
			p := procStart(t, root, false, procOpen)
			address := procAddress(t, procLine(t, p.lines).URL)
			end(p)
			if err := p.stopped(t); err != nil {
				t.Fatal(err)
			}
			procClosed(t, address)
		})
	}
}

func TestProcessStopsDespiteOpenRequests(t *testing.T) {
	root, _ := prefsGit(t)
	p := procStart(t, root, false, procOpen)
	address := procAddress(t, procLine(t, p.lines).URL)
	var open []net.Conn
	for _, request := range []string{"GET /slow HTTP/1.1\r\nHost: x\r\n\r\n", "GET /half HTTP/1.1\r\nHos"} {
		c, err := net.Dial("tcp4", address)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		io.WriteString(c, request)
		open = append(open, c)
	}
	time.Sleep(100 * time.Millisecond)
	p.in.Close()
	if err := p.stopped(t); err != nil {
		t.Fatal(err)
	}
	procClosed(t, address)
	for _, c := range open {
		c.SetReadDeadline(time.Now().Add(time.Second))
		if _, err := io.ReadAll(c); errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatal("a connection stayed open")
		}
	}
}

func TestProcessStartupErrors(t *testing.T) {
	root, _ := prefsGit(t)
	notRepo := filepath.Join(t.TempDir(), "no checkout here")
	if err := os.Mkdir(notRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		root, code, message string
		open                func(string, string, bool) (uiServer, error)
	}{
		"not a checkout": {notRepo, "not_a_repository", "Open a Git checkout.", procOpen},
		"missing folder": {filepath.Join(notRepo, "gone"), "not_a_repository", "Open a Git checkout.", procOpen},
		"server fails": {root, "unavailable", "Factory UI could not start.",
			func(string, string, bool) (uiServer, error) { return nil, errors.New("at /secret/path") }},
		"no secret": {root, "unavailable", "Factory UI could not start.",
			func(string, string, bool) (uiServer, error) { return &procStub{fail: true}, nil }},
	} {
		for _, launcher := range []bool{false, true} {
			p := procStart(t, c.root, launcher, c.open)
			line := procLine(t, p.lines)
			if line != (processLine{V: 1, Type: "error", Code: c.code, Message: c.message}) {
				t.Fatalf("%s: %+v", name, line)
			}
			if p.stopped(t) == nil {
				t.Fatal(name, "succeeded")
			}
		}
	}
}

func TestProcessServesALinkedWorktree(t *testing.T) {
	main, linked := prefsGit(t)
	sub := filepath.Join(linked, "a folder")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	var gotRoot, gotMain string
	p := procStart(t, sub, false, func(root, m string, _ bool) (uiServer, error) {
		gotRoot, gotMain = root, m
		return &procStub{}, nil
	})
	procLine(t, p.lines)
	p.in.Close()
	if err := p.stopped(t); err != nil {
		t.Fatal(err)
	}
	if gotRoot != sub || gotMain != main {
		t.Fatal(gotRoot, gotMain)
	}
}

func TestProcessNeedsPipes(t *testing.T) {
	root, _ := prefsGit(t)
	file, err := os.Create(filepath.Join(t.TempDir(), "file"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	null, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	for name, c := range map[string]struct{ in, out *os.File }{
		"input from a file": {file, w}, "no input": {null, w}, "output to a file": {r, file}, "no output": {r, null},
	} {
		if run(context.Background(), root, true, c.in, c.out, procOpen) == nil {
			t.Fatal(name, "accepted")
		}
	}
	data, _ := os.ReadFile(file.Name())
	if strings.Contains(string(data), "secret") || strings.Contains(string(data), "ready") {
		t.Fatal(string(data))
	}
}

// TestProcessHelper is the child and parent processes of the tests below.
func TestProcessHelper(t *testing.T) {
	switch os.Getenv("NITM_UI_HELPER") {
	case "serve":
		if run(context.Background(), ".", os.Getenv("NITM_UI_LAUNCHER") == "1", os.Stdin, os.Stdout, procOpen) != nil {
			os.Exit(1)
		}
		os.Exit(0)
	case "parent":
		child := exec.Command(os.Args[0], "-test.run=^TestProcessHelper$")
		child.Env = append(os.Environ(), "NITM_UI_HELPER=serve")
		child.Stdin, child.Stdout = os.Stdin, os.Stdout
		if child.Start() != nil {
			os.Exit(1)
		}
		time.Sleep(time.Minute)
		os.Exit(1)
	}
}

type procChild struct {
	cmd    *exec.Cmd
	in     *os.File
	lines  chan string
	stderr *strings.Builder
}

// procSpawn starts a helper with real pipes. lines closes when the last
// process holding the output has gone.
func procSpawn(t *testing.T, kind string, launcher bool) procChild {
	t.Helper()
	root, _ := prefsGit(t)
	inR, inW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	c := procChild{exec.Command(os.Args[0], "-test.run=^TestProcessHelper$"), inW, make(chan string, 16), &strings.Builder{}}
	c.cmd.Dir = root
	c.cmd.Env = append(os.Environ(), "NITM_UI_HELPER="+kind)
	if launcher {
		c.cmd.Env = append(c.cmd.Env, "NITM_UI_LAUNCHER=1")
	}
	c.cmd.Stdin, c.cmd.Stdout, c.cmd.Stderr = inR, outW, c.stderr
	if err := c.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	inR.Close()
	outW.Close()
	go func() {
		lines := bufio.NewScanner(outR)
		for lines.Scan() {
			c.lines <- lines.Text()
		}
		outR.Close()
		close(c.lines)
	}()
	t.Cleanup(func() {
		inW.Close() // ends a serving process even when the test failed
		c.cmd.Process.Kill()
		c.cmd.Wait()
	})
	return c
}

func TestProcessStopsOnSignals(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows cannot send these signals to one process")
	}
	for _, signal := range []os.Signal{os.Interrupt, syscall.SIGTERM, syscall.SIGHUP} {
		t.Run(signal.String(), func(t *testing.T) {
			c := procSpawn(t, "serve", true)
			address := procAddress(t, procLine(t, c.lines).Origin)
			if err := c.cmd.Process.Signal(signal); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- c.cmd.Wait() }()
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("still running")
			}
			procClosed(t, address)
			if c.stderr.Len() != 0 {
				t.Fatal("wrote to stderr", c.stderr)
			}
		})
	}
}

func TestProcessStopsWhenItsParentIsKilled(t *testing.T) {
	c := procSpawn(t, "parent", false)
	address := procAddress(t, procLine(t, c.lines).URL)
	procServes(t, address)
	// stdin stays open here, so only the parent check can end the child.
	if err := c.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	select {
	case line, open := <-c.lines:
		if open {
			t.Fatal("extra output", line)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("still running two seconds after its parent")
	}
	procClosed(t, address)
}

// Stopping can overtake the goroutine that serves: the port must be closed by
// the time run returns all the same.
func TestProcessClosesItsPortWhenStoppedAtOnce(t *testing.T) {
	root, _ := prefsGit(t)
	for range 200 {
		var out strings.Builder
		if err := run(context.Background(), root, true, strings.NewReader(""), &out, procOpen); err != nil {
			t.Fatal(err)
		}
		var ready processLine
		if err := json.Unmarshal([]byte(out.String()), &ready); err != nil {
			t.Fatal(out.String(), err)
		}
		procClosed(t, procAddress(t, ready.Origin))
	}
}
