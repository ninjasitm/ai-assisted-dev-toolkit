//go:build unix

package engine

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"
)

// Gates and job commits look once at a lock an erase has, and the report says
// something is missing. The time allowed is for a loaded machine; the old wait
// was 50 ms each.
func TestAnalyticsNeverWaitsForTheLock(t *testing.T) {
	r := newFactory(t).counting()
	r.create("spec")
	f, err := os.OpenFile(filepath.Join(r.kept(), "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil || syscall.Flock(int(f.Fd()), syscall.LOCK_EX) != nil {
		t.Fatal(err)
	}
	quickest := time.Hour
	for i := range 20 {
		start := time.Now()
		r.refusedCall("ses_1", fmt.Sprint(i), "src/x")
		quickest = min(quickest, time.Since(start))
	}
	if quickest > 25*time.Millisecond {
		t.Errorf("a gate took %v", quickest)
	}
	start := time.Now()
	r.set(map[string]any{"stage": "awaiting-spec"})
	if took := time.Since(start); took > 3*time.Second {
		t.Errorf("a job step took %v", took)
	}
	// Nor does a report.
	if got := r.analytics(); !slices.Contains(got.Warnings, "partial") || !hasRow(got, "stage spec") || hasRow(got, "blocked spec_unconfirmed") {
		t.Fatalf("%v %v", got.Warnings, sums(got))
	}
	f.Close()
	r.refusedCall("ses_1", "1", "src/x")
	if got := r.analytics(); !hasRow(got, "blocked spec_unconfirmed") {
		t.Fatal(sums(got))
	}
}
