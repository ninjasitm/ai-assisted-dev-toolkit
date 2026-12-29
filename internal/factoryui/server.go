// Package factoryui serves the local Factory app for one checkout. It shows
// private documents and records the user's answers, so every request is
// checked before anything is read, only POST /api/answer, POST /api/cleanup,
// POST /api/evals/remove, POST /api/evals/not-needed, POST /api/analytics/on and PUT /api/preferences write (the analytics report,
// the setup checks and exercises also save their own private records), and
// nothing is logged.
// Only evals/remove and evals/not-needed change files of the project, and the
// parent does it.
package factoryui

import (
	"encoding/json"
	"errors"
	"mime"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

const (
	maxHeaderBytes = 16 << 10
	maxViewBytes   = 64 << 20
)

type server struct {
	root, main string
	launcher   bool

	// Seams for tests.
	now         func() time.Time
	read        func() (engine.FactoryView, error)
	preferences func(http.ResponseWriter, *http.Request, string)
	maxView     int

	mu       sync.Mutex
	code     string // unused pairing code
	expires  time.Time
	token    string // the only valid token
	failures []time.Time

	setup    setupRoutes
	practice practiceRoutes
	confirms confirmations
}

func newServer(root, main string, launcher bool) (*server, error) {
	if root == "" || main == "" {
		return nil, errors.New("no checkout")
	}
	s := &server{root: root, main: main, launcher: launcher, now: time.Now, maxView: maxViewBytes}
	s.read = func() (engine.FactoryView, error) { return engine.ReadFactory(root, "") }
	s.preferences = servePreferences
	s.practice = newPracticeRoutes()
	return s, nil
}

type apiError struct {
	status        int
	code, message string
}

var (
	errInvalid     = apiError{400, "invalid_request", "The request is not valid."}
	errPair        = apiError{401, "pair_required", "Press Enter in the terminal for a new link."}
	errForbidden   = apiError{403, "forbidden", "This request is not allowed."}
	errNotFound    = apiError{404, "not_found", "Not found. Refresh."}
	errMethod      = apiError{405, "method", "This method is not allowed."}
	errChanged     = apiError{409, "changed", "This changed. Refresh before you continue."}
	errTooLarge    = apiError{413, "too_large", "The request or file is too large."}
	errViewLarge   = apiError{413, "too_large", "Too many jobs to show. Archive or prune closed jobs, then retry."}
	errMediaType   = apiError{415, "media_type", "Send JSON."}
	errSlowDown    = apiError{429, "slow_down", "Too many attempts. Wait a minute."}
	errInternal    = apiError{500, "internal", "Something failed. Retry."}
	errUnavailable = apiError{503, "unavailable", "Could not read this job. Retry."}
)

// fail writes a fixed message: never a path, an input or an engine error.
func fail(w http.ResponseWriter, e apiError) {
	send(w, e.status, map[string]any{"error": map[string]string{"code": e.code, "message": e.message}})
}

func send(w http.ResponseWriter, status int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		status, data = 500, []byte(`{"error":{"code":"internal","message":"Something failed. Retry."}}`)
	}
	sendBytes(w, status, "application/json", data)
}

func sendBytes(w http.ResponseWriter, status int, kind string, data []byte) {
	w.Header().Set("Content-Type", kind)
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// A panic would otherwise be logged with whatever it carries.
	defer func() {
		if recover() != nil {
			fail(w, errInternal)
		}
	}()
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")

	if headerSize(r) > maxHeaderBytes {
		fail(w, errTooLarge)
		return
	}
	// The exact address this connection reached: no other name for it.
	local, ok := r.Context().Value(http.LocalAddrContextKey).(*net.TCPAddr)
	if !ok || !local.IP.IsLoopback() || r.Host != local.String() {
		fail(w, errForbidden)
		return
	}
	write := r.Method == http.MethodPost || r.Method == http.MethodPut
	if origin := r.Header.Values("Origin"); s.launcher && len(origin) > 0 ||
		!s.launcher && (write && len(origin) == 0 || len(origin) > 1 || len(origin) == 1 && origin[0] != "http://"+r.Host) {
		fail(w, errForbidden)
		return
	}
	// No query, escapes or absolute form: one spelling per route. One route
	// takes a number.
	if newsURI.MatchString(r.RequestURI) {
		s.route(w, r)
		return
	}
	if r.RequestURI != r.URL.Path || strings.ContainsAny(r.RequestURI, "%?#\\") {
		fail(w, errInvalid)
		return
	}
	s.route(w, r)
}

func headerSize(r *http.Request) int {
	n := len(r.Host) + len(r.RequestURI)
	for k, values := range r.Header {
		for _, v := range values {
			n += len(k) + len(v)
		}
	}
	return n
}

// route dispatches a request whose Host, Origin and path form are accepted.
func (s *server) route(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if path == "/api" || strings.HasPrefix(path, "/api/") {
		if path != "/api/pair" && !s.authorized(r) {
			fail(w, errPair)
			return
		}
	} else if path == "/health" {
		if s.launcher && !s.authorized(r) {
			fail(w, errPair)
			return
		}
		s.get(w, r, func() { send(w, 200, map[string]bool{"ok": true}) })
		return
	} else {
		kind, ok := staticFiles[path]
		if !ok || s.launcher {
			fail(w, errNotFound)
			return
		}
		s.get(w, r, func() { serveStatic(w, path, kind) })
		return
	}

	parts := strings.Split(strings.TrimPrefix(path, "/api/"), "/")
	switch {
	case path == "/api/pair" && !s.launcher:
		s.post(w, r, maxPairBytes, s.pair)
	case path == "/api/answer":
		s.post(w, r, maxAnswerBytes, func(w http.ResponseWriter, data []byte) { s.answer(r.Context(), w, data) })
	case path == "/api/cleanup/preview":
		s.post(w, r, maxCleanupBytes, func(w http.ResponseWriter, data []byte) { s.cleanupPreview(r.Context(), w, data) })
	case path == "/api/cleanup":
		s.post(w, r, maxCleanupBytes, func(w http.ResponseWriter, data []byte) { s.cleanup(r.Context(), w, data) })
	case path == "/api/preferences":
		switch r.Method {
		case http.MethodGet:
			s.get(w, r, func() { s.preferences(w, r, s.main) })
		case http.MethodPut:
			s.withBody(w, r, maxPreferenceBytes, func([]byte) { s.preferences(w, r, s.main) })
		default:
			fail(w, errMethod)
		}
	case path == "/api/analytics/on":
		s.post(w, r, 1024, func(w http.ResponseWriter, data []byte) {
			if _, ok := object(data); !ok {
				fail(w, errInvalid)
				return
			}
			result, _, err := engine.EnableAnalytics(s.root)
			if err != nil {
				fail(w, analyticsError(err))
				return
			}
			if value, ok := result.(map[string]any); ok && value["left"] != nil {
				fail(w, unfinishedErase(value))
				return
			}
			s.sendView(w, result)
		})
	case len(parts) == 3 && parts[0] == "analytics":
		s.get(w, r, func() { s.analytics(r.Context(), w, parts[1], parts[2]) })
	case path == "/api/evals":
		s.get(w, r, func() { s.evals(r.Context(), w) })
	case path == "/api/evals/check":
		s.post(w, r, maxSetupBody, func(w http.ResponseWriter, data []byte) { s.evalsCheck(r.Context(), w, data) })
	case path == "/api/evals/remove/preview":
		s.post(w, r, maxRemoveBody, s.evalsRemovePreview)
	case path == "/api/evals/remove":
		s.post(w, r, maxRemoveBody, func(w http.ResponseWriter, data []byte) { s.evalsRemove(r.Context(), w, data) })
	case path == "/api/evals/not-needed":
		s.post(w, r, maxSetupBody, func(w http.ResponseWriter, data []byte) { s.evalsMark(r.Context(), w, data) })
	case path == "/api/evals/exercise":
		if r.URL.RawQuery != "" {
			s.get(w, r, func() { s.exerciseNews(r.Context(), w, r.URL.Query().Get("after")) })
			return
		}
		s.post(w, r, maxExerciseBody, func(w http.ResponseWriter, data []byte) { s.exercise(r.Context(), w, data) })
	case len(parts) >= 5 && parts[0] == "evals" && parts[1] == "exercise" && parts[3] == "jobs":
		s.get(w, r, func() { s.exerciseJob(w, r, parts[2], parts[4:]) })
	case path == "/api/jobs":
		s.get(w, r, func() { s.jobs(w) })
	case len(parts) == 2 && parts[0] == "jobs" && parts[1] != "" && parts[1] != "." && parts[1] != "..":
		s.get(w, r, func() { s.job(w, s.project(), parts[1]) })
	case len(parts) == 4 && parts[0] == "jobs" && parts[2] == "artifacts":
		s.get(w, r, func() { s.artifact(w, r, s.project(), parts[1], parts[3]) })
	case len(parts) == 6 && parts[0] == "jobs" && parts[2] == "decisions" && parts[4] == "inputs":
		s.get(w, r, func() { s.input(w, r, s.project(), parts[1], parts[3], parts[5]) })
	default:
		fail(w, errNotFound)
	}
}

// get runs a read: GET only, with no body.
func (s *server) get(w http.ResponseWriter, r *http.Request, run func()) {
	switch {
	case r.Method != http.MethodGet:
		fail(w, errMethod)
	case r.ContentLength != 0:
		fail(w, errInvalid)
	default:
		run()
	}
}

func (s *server) post(w http.ResponseWriter, r *http.Request, limit int64, run func(http.ResponseWriter, []byte)) {
	if r.Method != http.MethodPost {
		fail(w, errMethod)
		return
	}
	s.withBody(w, r, limit, func(data []byte) { run(w, data) })
}

// withBody reads a bounded JSON body, and leaves it readable on r.
func (s *server) withBody(w http.ResponseWriter, r *http.Request, limit int64, run func([]byte)) {
	kind, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if charset, ok := params["charset"]; err != nil || kind != "application/json" || len(r.Header.Values("Content-Type")) != 1 ||
		len(params) > 1 || len(params) == 1 && (!ok || !strings.EqualFold(charset, "utf-8")) {
		fail(w, errMediaType)
		return
	}
	data, ok := readBody(w, r, limit)
	if ok {
		run(data)
	}
}
