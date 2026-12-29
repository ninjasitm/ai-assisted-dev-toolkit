package factoryui

import (
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

func (r *rig) pair(code string) response {
	r.t.Helper()
	return r.do("POST", "/api/pair", `{"code":"`+code+`"}`, func(q *http.Request) { q.Header.Del("X-Factory-Token") })
}

func (r *rig) renew() string {
	r.t.Helper()
	v, err := r.s.renew()
	if err != nil || len(v) != 43 {
		r.t.Fatalf("%q %v", v, err)
	}
	return v
}

func TestPairingIsSingleUseExpiresAndRevokes(t *testing.T) {
	r := newRig(t, false)
	r.want(r.do("GET", "/api/jobs", "", nil), 200, "")

	code := r.renew()
	r.want(r.do("GET", "/api/jobs", "", nil), 401, "pair_required") // the old tab
	res := r.pair(code)
	r.want(res, 200, "")
	if len(res.body) > 256 {
		t.Fatal("pair response too large")
	}
	r.want(r.pair(code), 401, "pair_required") // replay

	old := r.renew()
	next := r.renew()
	r.want(r.pair(old), 401, "pair_required") // revoked code
	r.want(r.pair(next), 200, "")

	now := time.Now()
	r.s.now = func() time.Time { return now }
	code = r.renew()
	now = now.Add(5*time.Minute + time.Second)
	r.want(r.pair(code), 401, "pair_required")
	code = r.renew()
	now = now.Add(5*time.Minute - time.Second)
	r.want(r.pair(code), 200, "")
	r.want(r.pair(""), 401, "pair_required")
}

func TestPairingRaceHasOneWinner(t *testing.T) {
	r := newRig(t, false)
	code := r.renew()
	var wg sync.WaitGroup
	status := make([]int, 8)
	for n := range status {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			status[n] = r.pair(code).status
		}(n)
	}
	wg.Wait()
	won := 0
	for _, s := range status {
		if s == 200 {
			won++
		} else if s != 401 {
			t.Fatal(status)
		}
	}
	if won != 1 {
		t.Fatal(status)
	}
}

func TestPairingIsRateLimited(t *testing.T) {
	r := newRig(t, false)
	now := time.Now()
	r.s.now = func() time.Time { return now }
	code := r.renew()
	for n := 0; n < 10; n++ {
		r.want(r.pair("wrong"), 401, "pair_required")
	}
	r.want(r.pair("wrong"), 429, "slow_down")
	r.want(r.pair(code), 429, "slow_down")
	now = now.Add(time.Minute + time.Second)
	r.want(r.pair(code), 200, "")
}

func TestPairInputIsStrict(t *testing.T) {
	r := newRig(t, false)
	code := r.renew()
	for _, body := range []string{"", "[]", `"x"`, "null", `{}`, `{"code":1}`, `{"Code":"` + code + `"}`,
		`{"code":"` + code + `","code":"` + code + `"}`, `{"code":"` + code + `","x":1}`,
		`{"code":"` + code + `"} {}`, "{\"code\":\"\xff\"}"} {
		r.want(r.do("POST", "/api/pair", body, nil), 400, "invalid_request")
	}
	r.want(r.do("POST", "/api/pair", `{"code":"`+strings.Repeat("a", 300)+`"}`, nil), 413, "too_large")
	r.want(r.do("POST", "/api/pair", `{}`, func(q *http.Request) { q.Header.Set("Content-Type", "text/plain") }), 415, "media_type")
	r.want(r.do("POST", "/api/pair", `{}`, func(q *http.Request) { q.Header.Del("Origin") }), 403, "forbidden")
	r.want(r.pair(code), 200, "") // none of that used the code
}

func TestTokenIsRequired(t *testing.T) {
	r := newRig(t, false)
	good := r.token
	for _, target := range []string{"/api/jobs", "/api/jobs/" + testJob, "/api/preferences", "/api/nothing"} {
		for _, token := range []string{"", "x", good + "x", good[:42]} {
			r.token = token
			r.want(r.do("GET", target, "", nil), 401, "pair_required")
		}
		r.token = good
		r.want(r.do("GET", target, "", func(q *http.Request) { q.Header.Add("X-Factory-Token", good) }), 401, "pair_required")
	}
}

func TestHostAndOriginAreExact(t *testing.T) {
	r := newRig(t, false)
	port := r.origin[strings.LastIndex(r.origin, ":"):]
	for _, host := range []string{"localhost" + port, "127.0.0.1", "127.0.0.1:1", "evil.example", "127.0.0.1" + port + ".evil.example", "[::1]" + port} {
		for _, target := range []string{"/", "/health", "/api/jobs"} {
			r.want(r.do("GET", target, "", func(q *http.Request) { q.Host = host }), 403, "forbidden")
		}
	}
	for _, origin := range []string{"null", "http://localhost" + port, "https" + r.origin[4:], r.origin + "/", "http://evil.example", ""} {
		for _, target := range []string{"/api/pair", "/api/answer"} {
			r.want(r.do("POST", target, `{}`, func(q *http.Request) { q.Header["Origin"] = []string{origin} }), 403, "forbidden")
		}
		r.want(r.do("GET", "/api/jobs", "", func(q *http.Request) { q.Header["Origin"] = []string{origin} }), 403, "forbidden")
	}
	r.want(r.do("POST", "/api/answer", `{}`, func(q *http.Request) { q.Header.Del("Origin") }), 403, "forbidden")
	res := r.do("OPTIONS", "/api/jobs", "", func(q *http.Request) { q.Header.Set("Origin", r.origin) })
	r.want(res, 405, "method")
	if res.header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("CORS")
	}
}

func TestLauncherMode(t *testing.T) {
	r := newRig(t, true)
	if len(r.token) != 43 {
		t.Fatal("launcher token")
	}
	r.want(r.do("GET", "/health", "", nil), 200, "")
	r.want(r.do("GET", "/api/jobs", "", nil), 200, "")
	for _, target := range []string{"/", "/app.css", "/preview.html", "/app/browser.js"} {
		r.want(r.do("GET", target, "", nil), 404, "not_found")
	}
	r.want(r.do("POST", "/api/pair", `{"code":"`+r.token+`"}`, nil), 404, "not_found")
	for _, target := range []string{"/health", "/api/jobs"} {
		r.want(r.do("GET", target, "", func(q *http.Request) { q.Header.Set("Origin", r.origin) }), 403, "forbidden")
	}
	r.want(r.do("POST", "/api/answer", `{}`, func(q *http.Request) { q.Header.Set("Origin", r.origin) }), 403, "forbidden")
	r.want(r.do("POST", "/api/answer", r.answer("l-1", "approve"), nil), 200, "")
	r.token = ""
	r.want(r.do("GET", "/health", "", nil), 401, "pair_required")
}
