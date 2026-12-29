package factoryui

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

// marker is a parent that stores a mark, or refuses to.
type marker struct {
	fakeParent
	got     []setupMark
	refuses bool
}

func (p *marker) marks(context.Context) bool { return true }
func (p *marker) setupMark(_ context.Context, m setupMark) ([]byte, bool) {
	p.got = append(p.got, m)
	if p.refuses {
		return nil, false
	}
	return []byte(p.facts), true
}

func TestSetupMarkRoute(t *testing.T) {
	r := newRig(t, false)
	write(t, filepath.Join(r.main, "AGENTS.md"), "# Demo\n")
	write(t, filepath.Join(r.main, ".toolkit-version"), "7.0.0\n")
	write(t, filepath.Join(r.main, ".nitm/manifest.json"), `{"harnesses":["codex"]}`)
	p := &marker{fakeParent: fakeParent{facts: setupFacts(r.main), who: engine.SetupHelper{Package: "7.0.0", Definitions: defs}}}
	r.s.useParent(p)
	project := report(t, r.do("GET", "/api/evals", "", nil)).Project
	body := `{"project":"` + project + `","id":"design.guide","notNeeded":true}`
	const path = "/api/evals/not-needed"

	r.want(r.do("POST", path, body, func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")
	r.want(r.do("POST", path, body, func(q *http.Request) { q.Header.Set("Origin", "http://evil.invalid") }), 403, "forbidden")
	r.want(r.do("POST", path, body, func(q *http.Request) { q.Header.Del("Origin") }), 403, "forbidden")
	r.want(r.do("GET", path, "", nil), 405, "method")
	for _, bad := range []string{`{}`, `{"project":"` + project + `","id":"version.major","notNeeded":true}`,
		`{"project":"` + project + `","id":"design.guide","notNeeded":"yes"}`,
		`{"project":"` + project + `","id":"design.guide"}`,
		strings.Replace(body, `}`, `,"root":"/etc"}`, 1)} {
		r.want(r.do("POST", path, bad, nil), 400, "invalid_request")
	}
	r.want(r.do("POST", path, strings.Replace(body, project, strings.Repeat("0", 64), 1), nil), 409, "other_project")
	if len(p.got) != 0 {
		t.Fatalf("%+v", p.got)
	}
	if got := report(t, r.do("POST", path, body, nil)); got.Setup == nil || len(p.got) != 1 || p.got[0] != (setupMark{"design.guide", true}) {
		t.Fatalf("%+v %+v", p.got, got.Setup)
	}
	p.refuses = true
	r.want(r.do("POST", path, body, nil), 409, "not_saved")
	// The parent can lose its reply after saving; the bounded checkout read is authoritative.
	write(t, filepath.Join(r.main, ".nitm/toolkit.json"), `{"notNeeded":["design.guide"]}`)
	if got := report(t, r.do("POST", path, body, nil)); got.Setup == nil || got.Setup.Status != "unknown" ||
		len(got.Setup.NotNeeded) != 1 || got.Setup.NotNeeded[0].ID != "design.guide" || got.CheckedOn != nil {
		t.Fatalf("saved choice without a fresh check: %+v", got.Setup)
	}
	r.s.useParent(&fakeParent{})
	r.want(r.do("POST", path, body, nil), 503, "unavailable")
}
