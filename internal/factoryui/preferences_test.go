package factoryui

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const (
	prefsDefaultReply = `{"writable":true,"preferences":{"theme":"system","view":"list","showClosed":false,"collapsed":[],"needsView":"list"}}`
	prefsChanged      = `{"theme":"dark","view":"board","showClosed":true,"collapsed":["review","approach","needs-cant"],"needsView":"board"}`
	prefsChangedPatch = `{"theme":"dark","view":"board","showClosed":true,"fold":{"review":true,"approach":true,"needs-cant":true},"needsView":"board"}`
)

func prefsCall(t *testing.T, main, method, contentType, body string) (int, string) {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	r := httptest.NewRequest(method, "/api/preferences", reader)
	if contentType != "" {
		r.Header.Set("Content-Type", contentType)
	}
	w := httptest.NewRecorder()
	servePreferences(w, r, main)
	return w.Code, w.Body.String()
}

func prefsPut(t *testing.T, main, body string) (int, string) {
	t.Helper()
	return prefsCall(t, main, http.MethodPut, "application/json", body)
}

// prefsTree lists every path under dir.
func prefsTree(t *testing.T, dir string) []string {
	t.Helper()
	var all []string
	err := filepath.Walk(dir, func(path string, _ os.FileInfo, err error) error {
		rel, _ := filepath.Rel(dir, path)
		all = append(all, filepath.ToSlash(rel))
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return all
}

func prefsWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func prefsSpaced(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "my checkout é")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestPreferencesDefaultsNeverWrite(t *testing.T) {
	main := prefsSpaced(t)
	if code, body := prefsCall(t, main, http.MethodGet, "", ""); code != 200 || body != prefsDefaultReply {
		t.Fatal(code, body)
	}
	// Asking for what is already shown changes nothing.
	if code, body := prefsPut(t, main, `{"theme":"system"}`); code != 200 || body != prefsDefaultReply {
		t.Fatal(code, body)
	}
	if got := prefsTree(t, main); !slices.Equal(got, []string{".", ".nitm", ".nitm/factory-ui.lock"}) {
		t.Fatal("wrote", got)
	}
}

func TestPreferencesRoundTripWritesOneFile(t *testing.T) {
	main := prefsSpaced(t)
	want := `{"writable":true,"preferences":` + prefsChanged + `}`
	if code, body := prefsPut(t, main, prefsChangedPatch); code != 200 || body != want {
		t.Fatal(code, body)
	}
	if _, body := prefsCall(t, main, http.MethodGet, "", ""); body != want {
		t.Fatal(body)
	}
	if got := prefsTree(t, main); !slices.Equal(got, []string{".", ".nitm", ".nitm/factory-ui.json", ".nitm/factory-ui.lock"}) {
		t.Fatal("wrote", got)
	}
	path := filepath.Join(main, ".nitm", "factory-ui.json")
	if data, _ := os.ReadFile(path); string(data) != prefsChanged+"\n" {
		t.Fatal(string(data))
	}
	old := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	prefsPut(t, main, prefsChangedPatch)
	if info, _ := os.Stat(path); !info.ModTime().Equal(old) {
		t.Fatal("rewrote unchanged settings")
	}
	// The last write wins, over an existing file.
	next := `{"theme":"light","view":"list","showClosed":false,"collapsed":[],"needsView":"list"}`
	if code, _ := prefsPut(t, main, `{"theme":"light","view":"list","showClosed":false,"fold":{"review":false,"approach":false,"needs-cant":false},"needsView":"list"}`); code != 200 {
		t.Fatal(code)
	}
	if data, _ := os.ReadFile(path); string(data) != next+"\n" {
		t.Fatal(string(data))
	}
}

// A file from before Needs you had a board still reads, as a list.
func TestPreferencesWithoutNeedsView(t *testing.T) {
	p, err := parsePreferences([]byte(`{"theme":"dark","view":"board","showClosed":true,"collapsed":["needs-decide","needs-stuck","needs-resume","needs-answered"]}`))
	if err != nil || p.NeedsView != "list" || len(p.Collapsed) != 4 {
		t.Fatal(p, err)
	}
}

// A phone's own List or Board is kept beside the desktop's, and only once chosen.
func TestPreferencesKeepThePhonesChoiceApart(t *testing.T) {
	main := prefsSpaced(t)
	sent := strings.TrimSuffix(prefsChanged, "}") + `,"phoneView":"list","phoneNeedsView":"board"}`
	want := `{"writable":true,"preferences":` + sent + `}`
	patch := strings.TrimSuffix(prefsChangedPatch, "}") + `,"phoneView":"list","phoneNeedsView":"board"}`
	if code, body := prefsPut(t, main, patch); code != 200 || body != want {
		t.Fatal(code, body)
	}
	if code, body := prefsCall(t, main, http.MethodGet, "", ""); code != 200 || body != want {
		t.Fatal(code, body)
	}
}

func TestPreferencesIndependentClientsMergeChanges(t *testing.T) {
	for _, reverse := range []bool{false, true} {
		t.Run(fmt.Sprint(reverse), func(t *testing.T) {
			main := prefsSpaced(t)
			prefsCall(t, main, http.MethodGet, "", "")
			prefsCall(t, main, http.MethodGet, "", "")
			desktop := `{"view":"board","fold":{"review":true}}`
			phone := `{"phoneView":"board","fold":{"build":true}}`
			if reverse {
				desktop, phone = phone, desktop
			}
			for _, change := range []string{desktop, phone} {
				if code, body := prefsPut(t, main, change); code != 200 {
					t.Fatal(code, body)
				}
			}
			_, body := prefsCall(t, main, http.MethodGet, "", "")
			for _, want := range []string{`"view":"board"`, `"phoneView":"board"`, `"review"`, `"build"`} {
				if !strings.Contains(body, want) {
					t.Fatalf("missing %s: %s", want, body)
				}
			}
			if code, body := prefsPut(t, main, `{"fold":{"review":false}}`); code != 200 || !strings.Contains(body, `"build"`) || strings.Contains(body, `"review"`) {
				t.Fatal(code, body)
			}
		})
	}
}

func TestPreferencesProcessHelper(t *testing.T) {
	main := os.Getenv("NITM_PREF_TEST_MAIN")
	if main == "" {
		return
	}
	start := os.Getenv("NITM_PREF_TEST_START")
	for until := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		if _, err := os.Stat(start); err == nil {
			break
		}
		if time.Now().After(until) {
			t.Fatal("start signal did not arrive")
		}
	}
	for i := 0; i < 30; i++ {
		if code, body := prefsPut(t, main, os.Getenv("NITM_PREF_TEST_PATCH")); code != 200 {
			t.Fatal(code, body)
		}
	}
}

func TestPreferencesHeldLockHelper(t *testing.T) {
	main := os.Getenv("NITM_PREF_HOLD_MAIN")
	if main == "" {
		return
	}
	release, err := holdPreferences(main)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	prefsWrite(t, os.Getenv("NITM_PREF_HOLD_READY"), "ready")
	time.Sleep(time.Minute)
}

func TestPreferencesLockReleasedAfterCrash(t *testing.T) {
	main, ready := prefsSpaced(t), filepath.Join(t.TempDir(), "ready")
	cmd := exec.Command(os.Args[0], "-test.run=^TestPreferencesHeldLockHelper$")
	cmd.Env = append(os.Environ(), "NITM_PREF_HOLD_MAIN="+main, "NITM_PREF_HOLD_READY="+ready)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	for until := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		if time.Now().After(until) {
			t.Fatal("child never acquired the lock")
		}
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil {
		t.Fatal("child did not crash")
	}
	if code, body := prefsPut(t, main, `{"view":"board"}`); code != 200 {
		t.Fatal(code, body)
	}
}

func TestPreferencesSeparateProcessesMerge(t *testing.T) {
	main, barrier := prefsSpaced(t), filepath.Join(t.TempDir(), "start")
	patches := []string{`{"view":"board","fold":{"review":true}}`, `{"phoneView":"board","fold":{"build":true}}`}
	children := make([]*exec.Cmd, 0, len(patches))
	for _, patch := range patches {
		cmd := exec.Command(os.Args[0], "-test.run=^TestPreferencesProcessHelper$")
		cmd.Env = append(os.Environ(), "NITM_PREF_TEST_MAIN="+main, "NITM_PREF_TEST_START="+barrier, "NITM_PREF_TEST_PATCH="+patch)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		children = append(children, cmd)
	}
	prefsWrite(t, barrier, "go")
	for _, cmd := range children {
		if err := cmd.Wait(); err != nil {
			t.Fatal(err)
		}
	}
	_, got := prefsCall(t, main, http.MethodGet, "", "")
	for _, want := range []string{`"view":"board"`, `"phoneView":"board"`, `"review"`, `"build"`} {
		if !strings.Contains(got, want) {
			t.Fatalf("lost %s: %s", want, got)
		}
	}
}

func TestPreferencesBusyLockDoesNotWrite(t *testing.T) {
	main := prefsSpaced(t)
	dir := filepath.Join(main, prefsDir)
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(filepath.Join(dir, "factory-ui.lock"), os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if ok, err := state.TryFileLock(file); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if code, _ := prefsPut(t, main, `{"view":"board"}`); code == 200 {
		t.Fatal("saved while the lock was held")
	}
	if _, err := os.Stat(filepath.Join(dir, prefsFile)); !os.IsNotExist(err) {
		t.Fatal("wrote while the lock was held")
	}
}

func TestPreferencesLockFileSafety(t *testing.T) {
	t.Run("leftover", func(t *testing.T) {
		main := prefsSpaced(t)
		prefsWrite(t, filepath.Join(main, prefsDir, prefsLockFile), "")
		if code, body := prefsPut(t, main, `{"view":"board"}`); code != 200 {
			t.Fatal(code, body)
		}
	})
	for _, link := range []string{"symbolic", "hard"} {
		t.Run(link, func(t *testing.T) {
			main, outside := prefsSpaced(t), filepath.Join(t.TempDir(), "outside")
			prefsWrite(t, outside, "unchanged")
			dir := filepath.Join(main, prefsDir)
			if err := os.Mkdir(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			var err error
			if link == "symbolic" {
				err = os.Symlink(outside, filepath.Join(dir, prefsLockFile))
			} else {
				if runtime.GOOS == "windows" {
					t.Skip("link count is not reported on Windows")
				}
				err = os.Link(outside, filepath.Join(dir, prefsLockFile))
			}
			if err != nil {
				t.Skip(err)
			}
			if code, _ := prefsPut(t, main, `{"view":"board"}`); code != 409 {
				t.Fatal("unsafe lock accepted", code)
			}
			if b, err := os.ReadFile(outside); err != nil || string(b) != "unchanged" {
				t.Fatal("changed linked file", err)
			}
		})
	}
}

var prefsBad = map[string]string{
	"bad needs view":  `{"theme":"dark","view":"board","showClosed":true,"collapsed":[],"needsView":"grid"}`,
	"null needs view": `{"theme":"dark","view":"board","showClosed":true,"collapsed":[],"needsView":null}`,
	"bad phone view":  `{"theme":"dark","view":"board","showClosed":true,"collapsed":[],"phoneView":"grid"}`,
	"empty phone":     `{"theme":"dark","view":"board","showClosed":true,"collapsed":[],"phoneNeedsView":""}`,
	"phone for other": `{"theme":"dark","view":"board","showClosed":true,"phoneView":"list"}`,
	"needs for other": `{"theme":"dark","view":"board","showClosed":true,"needsView":"list"}`,
	"not json":        `theme: dark`,
	"empty":           ``,
	"array":           `[]`,
	"null":            `null`,
	"unknown key":     `{"theme":"dark","view":"board","showClosed":true,"collapsed":[],"x":1}`,
	"missing key":     `{"theme":"dark","view":"board","showClosed":true}`,
	"duplicate key":   `{"theme":"dark","theme":"dark","view":"board","showClosed":true,"collapsed":[]}`,
	"other case":      `{"Theme":"dark","view":"board","showClosed":true,"collapsed":[]}`,
	"bad theme":       `{"theme":"blue","view":"board","showClosed":true,"collapsed":[]}`,
	"bad view":        `{"theme":"dark","view":"grid","showClosed":true,"collapsed":[]}`,
	"bad bool":        `{"theme":"dark","view":"board","showClosed":"yes","collapsed":[]}`,
	"null bool":       `{"theme":"dark","view":"board","showClosed":null,"collapsed":[]}`,
	"null list":       `{"theme":"dark","view":"board","showClosed":true,"collapsed":null}`,
	"null stage":      `{"theme":"dark","view":"board","showClosed":true,"collapsed":[null]}`,
	"unknown stage":   `{"theme":"dark","view":"board","showClosed":true,"collapsed":["planned"]}`,
	"repeated stage":  `{"theme":"dark","view":"board","showClosed":true,"collapsed":["build","build"]}`,
	"trailing data":   prefsChanged + `{}`,
	"byte order mark": "\xef\xbb\xbf" + prefsChanged,
	"invalid utf8":    "{\"theme\":\"\xff\",\"view\":\"board\",\"showClosed\":true,\"collapsed\":[]}",
}

func TestPreferencesLeaveUnknownFilesAlone(t *testing.T) {
	bad := map[string]string{"too large": prefsChanged + strings.Repeat(" ", maxPreferenceBytes)}
	for name, content := range prefsBad {
		bad[name] = content
	}
	for name, content := range bad {
		main := prefsSpaced(t)
		path := filepath.Join(main, ".nitm", "factory-ui.json")
		prefsWrite(t, path, content)
		want := strings.Replace(prefsDefaultReply, "true", "false", 1)
		if code, body := prefsCall(t, main, http.MethodGet, "", ""); code != 200 || body != want {
			t.Fatal(name, code, body)
		}
		if code, body := prefsPut(t, main, prefsChangedPatch); code != 409 || !strings.Contains(body, `"code":"changed"`) || strings.Contains(body, main) {
			t.Fatal(name, code, body)
		}
		if data, _ := os.ReadFile(path); string(data) != content {
			t.Fatal(name, "was changed")
		}
	}
}

func TestPreferencesNeverThroughLinks(t *testing.T) {
	outside := t.TempDir()
	// A valid file: only the link makes it unusable.
	target := filepath.Join(outside, "factory-ui.json")
	prefsWrite(t, target, prefsChanged)
	symlink := func(t *testing.T, old, new string) {
		if err := os.Symlink(old, new); err != nil {
			t.Skip("symbolic links need a privilege here:", err)
		}
	}
	mkdir := func(t *testing.T, path string) {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cases := map[string]func(t *testing.T, dir, file string){
		"linked file": func(t *testing.T, dir, file string) { mkdir(t, dir); symlink(t, target, file) },
		"dangling link": func(t *testing.T, dir, file string) {
			mkdir(t, dir)
			symlink(t, filepath.Join(outside, "absent"), file)
		},
		"linked folder":         func(t *testing.T, dir, file string) { symlink(t, outside, dir) },
		"dangling folder":       func(t *testing.T, dir, file string) { symlink(t, filepath.Join(outside, "none"), dir) },
		"folder is a file":      func(t *testing.T, dir, file string) { prefsWrite(t, dir, "x") },
		"settings are a folder": func(t *testing.T, dir, file string) { mkdir(t, file) },
		"hard link": func(t *testing.T, dir, file string) {
			if runtime.GOOS == "windows" {
				t.Skip("the link count is not reported on Windows")
			}
			mkdir(t, dir)
			other := filepath.Join(dir, "other")
			prefsWrite(t, other, prefsChanged)
			if err := os.Link(other, file); err != nil {
				t.Skip(err)
			}
		},
		"junction": func(t *testing.T, dir, file string) {
			if runtime.GOOS != "windows" {
				t.Skip("junctions are a Windows link")
			}
			if out, err := exec.Command("cmd", "/c", "mklink", "/J", dir, outside).CombinedOutput(); err != nil {
				t.Skip(string(out))
			}
		},
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			main := prefsSpaced(t)
			dir := filepath.Join(main, ".nitm")
			setup(t, dir, filepath.Join(dir, "factory-ui.json"))
			before := prefsTree(t, main)
			if code, body := prefsCall(t, main, http.MethodGet, "", ""); code != 200 || !strings.HasPrefix(body, `{"writable":false,"preferences":{"theme":"system"`) {
				t.Fatal(code, body)
			}
			if code, body := prefsPut(t, main, `{"theme":"light"}`); code != 409 {
				t.Fatal(code, body)
			}
			if info, err := os.Lstat(dir); err == nil && info.IsDir() {
				before = append(before, ".nitm/factory-ui.lock")
				slices.Sort(before)
			}
			if got := prefsTree(t, main); !slices.Equal(got, before) {
				t.Fatal("changed", got)
			}
			if got := prefsTree(t, outside); !slices.Equal(got, []string{".", "factory-ui.json"}) {
				t.Fatal("wrote outside", got)
			}
			if data, _ := os.ReadFile(target); string(data) != prefsChanged {
				t.Fatal("wrote through a link")
			}
		})
	}
}

// Method, media type and size are the server's checks; the settings file is
// safe even without them.
func TestPreferencesRefuseBadRequests(t *testing.T) {
	main := prefsSpaced(t)
	for name, body := range prefsBad {
		if name == "phone for other" || name == "needs for other" || name == "missing key" {
			continue // Partial updates are valid; these remain invalid as files.
		}
		if code, reply := prefsPut(t, main, body); code != 400 || !strings.Contains(reply, "invalid_request") {
			t.Fatal(name, code, reply)
		}
	}
	for _, body := range []string{`{}`, `{"fold":{}}`, `{"fold":[]}`, `{"fold":{"bad":true}}`, `{"fold":{"build":null}}`,
		`{"fold":{"build":true,"build":false}}`, `{"fold":{"build":1}}`, `{"view":"board","view":"list"}`,
		`{"theme":"blue"}`, `{"view":"grid"}`, `{"needsView":"grid"}`, `{"phoneView":""}`,
		`{"phoneNeedsView":"grid"}`, `{"showClosed":"yes"}`, `{"showClosed":null}`, `{"unknown":true}`} {
		if code, _ := prefsPut(t, main, body); code != 400 {
			t.Fatalf("invalid patch %s: %d", body, code)
		}
	}
	if code, _ := prefsPut(t, main, prefsChanged+strings.Repeat(" ", maxPreferenceBytes)); code != 400 {
		t.Fatal(code)
	}
	for _, method := range []string{http.MethodPost, http.MethodDelete} {
		if code, _ := prefsCall(t, main, method, "application/json", prefsChanged); code != 405 {
			t.Fatal(method, code)
		}
	}
	if got := prefsTree(t, main); !slices.Equal(got, []string{"."}) {
		t.Fatal("wrote", got)
	}
}

// prefsGit makes a repository with one linked worktree, both in spaced paths.
func prefsGit(t *testing.T) (main, linked string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	main, linked = filepath.Join(base, "main checkout"), filepath.Join(base, "linked tree")
	for _, args := range [][]string{
		{"init", "-q", main},
		{"-C", main, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x"},
		{"-C", main, "worktree", "add", "-q", "-b", "linked", linked},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatal(string(out))
		}
	}
	return main, linked
}

func TestPreferencesLiveInTheMainCheckout(t *testing.T) {
	main, linked := prefsGit(t)
	found, _, err := engine.FactoryRoots(linked)
	if err != nil || found != main {
		t.Fatal(found, err)
	}
	before := prefsTree(t, linked)
	if code, body := prefsPut(t, found, prefsChangedPatch); code != 200 {
		t.Fatal(code, body)
	}
	if _, err := os.Stat(filepath.Join(main, ".nitm", "factory-ui.json")); err != nil {
		t.Fatal(err)
	}
	if got := prefsTree(t, linked); !slices.Equal(got, before) {
		t.Fatal("wrote in the linked worktree", got)
	}
}
