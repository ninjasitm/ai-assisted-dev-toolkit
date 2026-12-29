package factoryui

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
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
	off(`["corrupt"]`)
	if err := os.Remove(settings[0]); err != nil {
		t.Fatal(err)
	}
	off(`["corrupt"]`)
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
