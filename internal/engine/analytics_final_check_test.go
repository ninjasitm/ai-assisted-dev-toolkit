package engine

import (
	"errors"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"io/fs"
	"testing"
)

func TestAnalyticsFinalCheckErrors(t *testing.T) {
	for _, err := range []error{state.ErrAnalyticsLost, state.ErrCorrupt, fs.ErrPermission, state.ErrUnsafePath} {
		if got := analyticsFinalCheck(err, true); !errors.Is(got, err) {
			t.Errorf("lost %v: %v", err, got)
		}
		if got := analyticsFinalCheck(err, false); got != nil {
			t.Errorf("changed terminal: %v", got)
		}
	}
	if got := analyticsFinalCheck(state.ErrAnalyticsOff, true); got != nil {
		t.Errorf("off: %v", got)
	}
}
