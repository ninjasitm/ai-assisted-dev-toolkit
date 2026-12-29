package engine

import (
	"strings"
	"testing"
)

// The tool call's ID says which call a refusal is counted for, and nothing else.
func TestGateCall(t *testing.T) {
	r := twoJobs(t)
	r.boundTo("ses_a", fjob)
	r.boundTo("ses_b", nextJob)
	ask := func(session string, id any) gateReply {
		t.Helper()
		return r.gateAs(session, map[string]any{"call": id})
	}
	for _, id := range []any{"call_1", "", strings.Repeat("x", 5000), 7, nil, []string{"a"}, map[string]any{"a": 1}} {
		if got := ask("ses_a", id); got.Decision != gateAllow {
			t.Errorf("%.20v: %+v", id, got)
		}
		if got := ask("ses_b", id); got.Decision != gateRefuse {
			t.Errorf("%.20v: %+v", id, got)
		}
	}
	id := func(session, raw string) string {
		return gateRequest{SessionID: session, Call: []byte(raw)}.identity()
	}
	if id("a", `"c1"`) != id("a", `"c1"`) || id("a", `"c1"`) == id("a", `"c2"`) || id("a", `"c1"`) == id("b", `"c1"`) {
		t.Error("one identity per call and session")
	}
	for _, raw := range []string{"", "null", "7", `""`, `"` + strings.Repeat("x", 257) + `"`} {
		if id("a", raw) != "" {
			t.Errorf("%.20s: is no ID", raw)
		}
	}
}
