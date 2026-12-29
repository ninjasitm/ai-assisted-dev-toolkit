package factoryui

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestAnalyticsReportRoute(t *testing.T) {
	r := newRig(t, false)
	var list map[string]any
	res := r.do("GET", "/api/jobs", "", nil)
	r.want(res, 200, "")
	if json.Unmarshal(res.body, &list) != nil || list["analytics"] != true {
		t.Fatalf("%s", res.body)
	}
	// Off until someone turns it on; lost settings say so.
	off := func(warnings string) {
		t.Helper()
		if res := r.do("GET", "/api/analytics/week/latest", "", nil); !bytes.Contains(res.body, []byte(`"enabled":false,"warnings":`+warnings+`,`)) || !bytes.Contains(res.body, []byte(`"rows":[]`)) {
			t.Fatalf("%s", res.body)
		}
	}
	analytics := func(command string) {
		t.Helper()
		var out bytes.Buffer
		if code := engine.Run(context.Background(), []string{"analytics", command, "--root", r.main}, strings.NewReader(""), &out); code != contract.ExitOK {
			t.Fatalf("%s", out.Bytes())
		}
	}
	off(`[]`)
	analytics("on")
	config, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	settings, _ := filepath.Glob(filepath.Join(config, "nitm", "factory", "*", "analytics", "settings"))
	if len(settings) != 1 {
		t.Fatal(settings)
	}
	write(t, settings[0], "damaged")
	r.want(r.do("GET", "/api/analytics/week/latest", "", nil), 409, "analytics_settings")
	if err := os.Remove(settings[0]); err != nil {
		t.Fatal(err)
	}
	r.want(r.do("GET", "/api/analytics/week/latest", "", nil), 409, "analytics_settings")
	analytics("off")
	off(`[]`)
	analytics("on")
	for _, span := range []string{"day", "week", "month", "year"} {
		res := r.do("GET", "/api/analytics/"+span+"/latest", "", nil)
		r.want(res, 200, "")
		var report struct {
			Range, End, Today string
			Enabled           bool
			Rows              [][]any
			Now               struct{ Open []int }
		}
		if json.Unmarshal(res.body, &report) != nil || report.Range != span || !report.Enabled || report.End >= report.Today || len(report.Now.Open) != 1 {
			t.Fatalf("%s", res.body)
		}
	}
	for _, bad := range []string{"/api/analytics/decade/latest", "/api/analytics/day/2999-01-01", "/api/analytics/day/yesterday"} {
		r.want(r.do("GET", bad, "", nil), 400, "invalid_request")
	}
	r.want(r.do("POST", "/api/analytics/day/latest", "{}", nil), 405, "method")
	r.want(r.do("GET", "/api/analytics/day/latest", "", func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")
	r.want(r.do("GET", "/api/analytics/day/latest", "", func(q *http.Request) { q.Header.Set("Origin", "http://evil.invalid") }), 403, "forbidden")
}

func TestAnalyticsOnRoute(t *testing.T) {
	r := newRig(t, false)
	r.want(r.do("GET", "/api/analytics/on", "", nil), 405, "method")
	r.want(r.do("POST", "/api/analytics/on", "{}", func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")
	r.want(r.do("POST", "/api/analytics/on", "{}", func(q *http.Request) { q.Header.Set("Origin", "http://evil.invalid") }), 403, "forbidden")
	r.want(r.do("POST", "/api/analytics/on", `{ "unexpected": true }`, nil), 400, "invalid_request")
	r.want(r.do("POST", "/api/analytics/on", strings.Repeat("x", 1025), nil), 413, "too_large")
	r.want(r.do("POST", "/api/analytics/on", "{}", nil), 200, "")
	res := r.do("GET", "/api/analytics/week/latest", "", nil)
	if !bytes.Contains(res.body, []byte(`"enabled":true`)) {
		t.Fatalf("%s", res.body)
	}
}

func TestAnalyticsFailures(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code string
	}{
		{state.ErrBusy, "analytics_not_ready"},
		{fs.ErrPermission, "analytics_permission"},
		{syscall.ENOSPC, "analytics_disk_full"},
		{state.ErrUnsafePath, "analytics_unsafe"},
		{state.ErrAnalyticsLost, "analytics_settings"},
		{errors.New("mysterious failure"), "analytics_unknown"},
	} {
		if got := analyticsError(tc.err); got.code != tc.code {
			t.Errorf("%v: %s", tc.err, got.code)
		}
	}
}

func TestAnalyticsOnUnfinishedErase(t *testing.T) {
	r := newRig(t, false)
	r.want(r.do("POST", "/api/analytics/on", "{}", nil), 200, "")
	config, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	settings, _ := filepath.Glob(filepath.Join(config, "nitm", "factory", "*", "analytics", "settings"))
	if len(settings) != 1 {
		t.Fatal(settings)
	}
	data, err := os.ReadFile(settings[0])
	if err != nil {
		t.Fatal(err)
	}
	var record struct {
		Folder string `json:"folder"`
	}
	parts := bytes.SplitN(data, []byte("\n"), 2)
	if len(parts) != 2 || json.Unmarshal(parts[1], &record) != nil || record.Folder == "" {
		t.Fatal("settings invalid")
	}
	dir := filepath.Join(filepath.Dir(settings[0]), record.Folder)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "mine"), "kept")
	var out bytes.Buffer
	_ = engine.Run(context.Background(), []string{"analytics", "erase", "--root", r.main}, strings.NewReader(""), &out)
	res := r.do("POST", "/api/analytics/on", "{}", nil)
	r.want(res, 409, "analytics_erase_unfinished")
	if !bytes.Contains(res.body, []byte(record.Folder+"/mine")) {
		t.Fatalf("missing leftover path: %s", res.body)
	}
}

func TestAnalyticsReportUnsafeAndUnreadable(t *testing.T) {
	r := newRig(t, false)
	r.want(r.do("POST", "/api/analytics/on", "{}", nil), 200, "")
	config, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	settings, _ := filepath.Glob(filepath.Join(config, "nitm", "factory", "*", "analytics", "settings"))
	if len(settings) != 1 {
		t.Fatal(settings)
	}
	t.Run("unreadable", func(t *testing.T) {
		real := readAnalyticsUI
		t.Cleanup(func() { readAnalyticsUI = real })
		readAnalyticsUI = func(context.Context, string, string, string, string) (engine.AnalyticsReport, error) {
			return engine.AnalyticsReport{}, &os.PathError{Op: "open", Path: settings[0], Err: fs.ErrPermission}
		}
		r.want(r.do("GET", "/api/analytics/week/latest", "", nil), 403, "analytics_permission")
	})
	if err := os.Remove(settings[0]); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(settings[0], 0700); err != nil {
		t.Fatal(err)
	}
	r.want(r.do("GET", "/api/analytics/week/latest", "", nil), 409, "analytics_unsafe")
}

func TestAnalyticsUnknownRedactsUntruncatedSecret(t *testing.T) {
	secret := "ghp_012345678901234567890123456789"
	got := analyticsError(errors.New(strings.Repeat("a", 190) + " " + secret))
	if strings.Contains(got.message, "ghp_") || !strings.Contains(got.message, "withheld") {
		t.Fatal(got.message)
	}
}
