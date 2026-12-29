package factoryui

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

type remover struct {
	fakeParent
	can     bool
	asked   []engine.SetupTopicRef
	removal *engine.SetupRemoval
}

func (p *remover) removes(context.Context) bool { return p.can }
func (p *remover) setupRemove(ctx context.Context, topics []engine.SetupTopicRef) ([]byte, *engine.SetupRemoval) {
	p.asked = topics
	if p.removal == nil {
		return nil, nil
	}
	return p.setupFacts(ctx), p.removal
}

var removeOne = `{"id":"prisma","digest":"` + defs + `"}`

const (
	removeAt  = "/api/evals/remove"
	previewAt = "/api/evals/remove/preview"
)

func askBody(project, topics string) string {
	return `{"project":"` + project + `","topics":[` + topics + `]}`
}

func confirmBody(project, digest, topics string) string {
	return `{"project":"` + project + `","digest":"` + digest + `","topics":[` + topics + `]}`
}

// project is what the report says it was made for.
func (r *rig) project() string {
	r.t.Helper()
	var got engine.SetupReport
	if res := r.do("GET", "/api/evals", "", nil); res.status != 200 || json.Unmarshal(res.body, &got) != nil || len(got.Project) != 64 {
		r.t.Fatalf("%d %s", res.status, res.body)
	}
	return got.Project
}

// handOut is what opening the dialog does.
func (r *rig) handOut(project, topics string) string {
	r.t.Helper()
	var got struct{ Digest string }
	if res := r.do("POST", previewAt, askBody(project, topics), nil); res.status != 200 || json.Unmarshal(res.body, &got) != nil || len(got.Digest) != 64 {
		r.t.Fatalf("%d %s", res.status, res.body)
	}
	return got.Digest
}

func TestRemoveRouteIsGuarded(t *testing.T) {
	r := newRig(t, false)
	p := &remover{can: true}
	r.s.useParent(p)
	project := r.project()
	body := confirmBody(project, defs, removeOne)
	for at, good := range map[string]string{removeAt: body, previewAt: askBody(project, removeOne)} {
		r.want(r.do("POST", at, good, func(q *http.Request) { q.Header.Del("X-Factory-Token") }), 401, "pair_required")
		r.want(r.do("POST", at, good, func(q *http.Request) { q.Header.Set("Origin", "http://evil.invalid") }), 403, "forbidden")
		r.want(r.do("POST", at, good, func(q *http.Request) { q.Header.Del("Origin") }), 403, "forbidden")
		r.want(r.do("POST", at, good, func(q *http.Request) { q.Host = "evil.invalid" }), 403, "forbidden")
		r.want(r.do("POST", at, good, func(q *http.Request) { q.Header.Set("Content-Type", "text/plain") }), 415, "media_type")
		r.want(r.do("GET", at, "", nil), 405, "method")
		r.want(r.do("POST", at, `{"topics":[],"a":"`+strings.Repeat("x", 3000)+`"}`, nil), 413, "too_large")
	}
	for _, bad := range []string{``, `"prisma"`, `{"id":"prisma"}`, removeOne + `,` + removeOne, `{"id":"../x","digest":"` + defs + `"}`,
		`{"id":"prisma","digest":"x"}`, `{"id":"prisma","digest":"` + defs + `","path":"/etc"}`} {
		r.want(r.do("POST", previewAt, askBody(project, bad), nil), 400, "invalid_request")
		r.want(r.do("POST", removeAt, confirmBody(project, defs, bad), nil), 400, "invalid_request")
	}
	for at, bad := range map[string]string{removeAt: askBody(project, removeOne), previewAt: body} {
		r.want(r.do("POST", at, bad, nil), 400, "invalid_request")
		r.want(r.do("POST", at, `{}`, nil), 400, "invalid_request")
	}
	r.want(r.do("POST", removeAt, confirmBody(project, "x", removeOne), nil), 400, "invalid_request")
	if p.asked != nil {
		t.Fatal("a refused request reached the parent")
	}
	// A helper that can't remove, or none, is refused.
	p.can = false
	r.want(r.do("POST", removeAt, confirmBody(project, r.handOut(project, removeOne), removeOne), nil), 503, "unavailable")
	r.s.useParent(nil)
	r.want(r.do("POST", removeAt, confirmBody(project, r.handOut(project, removeOne), removeOne), nil), 503, "unavailable")
}

func TestRemoveNeedsItsOwnConfirmation(t *testing.T) {
	one, two := newRig(t, false), newRig(t, false)
	p := &remover{can: true, removal: &engine.SetupRemoval{Failed: []string{}, Held: []string{}}}
	for _, r := range []*rig{one, two} {
		write(t, filepath.Join(r.main, "AGENTS.md"), "# Demo\n")
		p.fakeParent = fakeParent{facts: setupFacts(r.main), who: engine.SetupHelper{Package: "7.0.0", Definitions: defs}}
		r.s.useParent(p)
	}
	mine, other := one.project(), two.project()
	if mine == other {
		t.Fatal("two checkouts share a project")
	}
	refused := func(r *rig, body, code string) {
		t.Helper()
		p.asked = nil
		r.want(r.do("POST", removeAt, body, nil), 409, code)
		if p.asked != nil {
			t.Fatal("a refused request reached the parent")
		}
	}
	// Another project's list, at either step.
	one.want(one.do("POST", previewAt, askBody(other, removeOne), nil), 409, "other_project")
	digest := one.handOut(mine, removeOne)
	refused(two, confirmBody(mine, digest, removeOne), "other_project")
	refused(two, confirmBody(other, digest, removeOne), "expired") // never handed out here
	refused(one, confirmBody(mine, defs, removeOne), "expired")    // never handed out at all
	// Only for the items it was handed out for, and then it is spent.
	ui := `{"id":"ui","digest":"` + defs + `"}`
	for _, topics := range []string{ui, removeOne + `,` + ui, `{"id":"prisma","digest":"` + strings.Repeat("e", 64) + `"}`} {
		refused(one, confirmBody(mine, one.handOut(mine, removeOne), topics), "expired")
	}
	digest = one.handOut(mine, removeOne+`,`+ui)
	if res := one.do("POST", removeAt, confirmBody(mine, digest, ui+`,`+removeOne), nil); res.status != 200 || len(p.asked) != 2 {
		t.Fatalf("%d %s", res.status, res.body)
	}
	refused(one, confirmBody(mine, digest, removeOne+`,`+ui), "expired")
	// A few minutes only, and only for the session it was given to.
	digest = one.handOut(mine, removeOne)
	later := one.s.now
	one.s.now = func() time.Time { return later().Add(6 * time.Minute) }
	refused(one, confirmBody(mine, digest, removeOne), "expired")
	one.s.now = later
	digest = one.handOut(mine, removeOne)
	one.s.confirms.mu.Lock()
	found := one.s.confirms.issued[digest]
	found.token = "an earlier session"
	one.s.confirms.issued[digest] = found
	one.s.confirms.mu.Unlock()
	refused(one, confirmBody(mine, digest, removeOne), "expired")
}

func TestRemoveSharesTheCheckLockAndAnswersTruthfully(t *testing.T) {
	r := newRig(t, false)
	write(t, filepath.Join(r.main, "AGENTS.md"), "# Demo\n")
	p := &remover{can: true}
	p.fakeParent = fakeParent{facts: setupFacts(r.main), who: engine.SetupHelper{Package: "7.0.0", Definitions: defs}}
	r.s.useParent(p)
	project := r.project()
	send := func() (got engine.SetupReport) {
		res := r.do("POST", removeAt, confirmBody(project, r.handOut(project, removeOne), removeOne), nil)
		if res.status != 200 || json.Unmarshal(res.body, &got) != nil || got.Removal == nil {
			t.Fatalf("%d %s", res.status, res.body)
		}
		return got
	}
	p.removal = &engine.SetupRemoval{Failed: []string{"a/b.md"}}
	if got := send(); got.Removal.Unknown || got.Removal.Changed || len(got.Removal.Failed) != 1 || len(got.History) != 1 || len(p.asked) != 1 {
		t.Fatalf("%+v", got.Removal)
	}
	p.removal = nil
	if got := send(); !got.Removal.Unknown || got.Setup.Status != "unknown" || got.CheckedOn != nil {
		t.Fatalf("%+v", got.Removal)
	}
	p.block = make(chan struct{})
	done := make(chan response, 1)
	go func() { done <- r.do("POST", "/api/evals/check", "{}", nil) }()
	<-p.block
	r.want(r.do("POST", removeAt, confirmBody(project, r.handOut(project, removeOne), removeOne), nil), 409, "busy")
	p.block <- struct{}{}
	r.want(<-done, 200, "")
}

func TestProcessAsksItsParentToRemove(t *testing.T) {
	a, p := startAsker(t, false)
	io.WriteString(p.in, helloLine)
	if a.parent.removes(context.Background()) {
		t.Fatal("this parent said nothing about removing")
	}
	a, p = startAsker(t, false)
	io.WriteString(p.in, strings.Replace(helloLine, `"setup.facts"`, `"setup.facts","setup.remove"`, 1))
	if !a.parent.removes(context.Background()) {
		t.Fatal("no removal")
	}
	type answer struct {
		facts   string
		removal *engine.SetupRemoval
	}
	out := make(chan answer, 1)
	go func() {
		facts, removal := a.parent.setupRemove(context.Background(), []engine.SetupTopicRef{{ID: "ui", Digest: defs}})
		out <- answer{string(facts), removal}
	}()
	line := procLine(t, p.lines)
	if line.Op != "setup.remove" || line.Topics == nil || len(*line.Topics) != 1 || (*line.Topics)[0].ID != "ui" {
		t.Fatalf("%+v", line)
	}
	io.WriteString(p.in, `{"v":1,"type":"reply","id":"`+line.ID+`","ok":true,"facts":{"package":"7.0.0","definitions":"`+defs+`"},"removal":{"changed":false,"failed":[],"held":[]}}`+"\n")
	if got := <-out; got.facts == "" || got.removal == nil || got.removal.Changed {
		t.Fatalf("%+v", got)
	}
}
