package engine

import (
	"context"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func TestProtectedTrackerRejectsCallerAuthority(t *testing.T) {
	for _, input := range []string{`{}`, `{"schemaVersion":1,"scope":{}}`, `{"schemaVersion":1,"grants":[]}`, `{"schemaVersion":1,"candidates":[]}`, `{"schemaVersion":1} {}`} {
		_, code, err := protectedTracker(context.Background(), nil, "/repo", "/state", []byte(input), true)
		if code != contract.ExitFailure || err == nil {
			t.Fatalf("accepted %s: %v %v", input, code, err)
		}
	}
	_, code, err := protectedTracker(context.Background(), nil, "/repo", "/state", []byte(`{"schemaVersion":1}`), true)
	if code != contract.ExitRefused || err == nil {
		t.Fatalf("nil client: %v %v", code, err)
	}
}
