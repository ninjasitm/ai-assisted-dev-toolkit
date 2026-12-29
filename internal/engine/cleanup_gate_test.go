package engine

import (
	"path/filepath"
	"testing"
)

// The completion gate refuses what the completion command would refuse.
func TestGateCompletionNeedsPassingQA(t *testing.T) {
	r := newFactory(t)
	_, ev := r.built()
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	allow(t, r.gate("complete"))
	write(t, filepath.Join(r.wt, "docs/f/qa.md"), "QA: FAIL\n")
	refused(t, r.gate("complete"), "qa.md")
}

func TestGateCompletionNeedsABuiltJob(t *testing.T) {
	r := newFactory(t)
	_, ev := r.built()
	r.run(r.cas("evidence", map[string]any{"evidence": []any{ev}}))
	r.set(map[string]any{"stage": "awaiting-plan"})
	refused(t, r.gate("complete"), "has been built")
}
