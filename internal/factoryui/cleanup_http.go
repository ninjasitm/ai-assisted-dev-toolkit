package factoryui

// Archive and delete of closed jobs. The engine decides which jobs qualify and
// acts only while the list the person confirmed still holds.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

const (
	maxCleanupBytes    = 256
	maxCleanupResponse = 1 << 20
)

var (
	errListChanged   = apiError{409, "changed", "The list changed. Preview again."}
	errCleanupFailed = apiError{503, "unavailable", "Could not clean up. Refresh and preview again."}
	errListLarge     = apiError{413, "too_large", "Too many jobs to list here. Use the command line."}
)

// parseCleanup requires exactly the named fields, each of its own type.
func parseCleanup(data []byte, confirmed bool) (o engine.CleanupOptions, sum string, ok bool) {
	keys := []string{"action", "all", "abandoned"}
	if confirmed {
		keys = append(keys, "digest")
	}
	body, ok := object(data, keys...)
	if !ok || len(body) != len(keys) {
		return o, "", false
	}
	var isAll, isAbandoned bool
	o.Action, _ = body["action"].(string)
	o.All, isAll = body["all"].(bool)
	o.Abandoned, isAbandoned = body["abandoned"].(bool)
	sum, _ = body["digest"].(string)
	ok = (o.Action == "archive" || o.Action == "prune") && isAll && isAbandoned && (!confirmed || digest.MatchString(sum))
	return o, sum, ok
}

func (s *server) cleanupPreview(ctx context.Context, w http.ResponseWriter, data []byte) {
	o, _, ok := parseCleanup(data, false)
	if !ok {
		fail(w, errInvalid)
		return
	}
	plan, err := engine.PlanFactoryCleanup(ctx, s.root, "", o)
	sendCleanup(w, plan, err)
}

func (s *server) cleanup(ctx context.Context, w http.ResponseWriter, data []byte) {
	o, sum, ok := parseCleanup(data, true)
	if !ok {
		fail(w, errInvalid)
		return
	}
	result, err := engine.RunFactoryCleanup(ctx, s.root, "", o, sum)
	sendCleanup(w, result, err)
}

func sendCleanup(w http.ResponseWriter, v any, err error) {
	if errors.Is(err, engine.ErrGitUnavailable) {
		fail(w, errGitUnavailable)
		return
	}
	if errors.Is(err, engine.ErrCleanupChanged) {
		fail(w, errListChanged)
		return
	}
	if text := engine.CleanupRefused(err); text != "" {
		fail(w, apiError{503, "state_unsafe", text})
		return
	}
	if err != nil {
		fail(w, errCleanupFailed)
		return
	}
	data, err := json.Marshal(v)
	switch {
	case err != nil:
		fail(w, errInternal)
	case len(data) > maxCleanupResponse:
		fail(w, errListLarge)
	default:
		sendBytes(w, 200, "application/json", data)
	}
}
