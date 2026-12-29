package factoryui

import (
	"fmt"
	"sync"
	"testing"
)

// Two windows can answer the same decision differently at the same moment.
func TestConflictingAnswersHaveOneWinner(t *testing.T) {
	r := newRig(t, false)
	const windows = 12
	results := make([]int, windows)
	var wg sync.WaitGroup
	for i := range windows {
		f := r.fields(fmt.Sprintf("window-%d", i), "approve")
		if i%2 == 0 {
			f["answer"] = map[string]any{"selected": []string{"changes"}, "feedback": "no"}
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = r.do("POST", "/api/answer", encode(f), nil).status
		}()
	}
	wg.Wait()
	won := 0
	for _, status := range results {
		switch status {
		case 200:
			won++
		case 409:
		default:
			t.Fatalf("unexpected results %v", results)
		}
	}
	if won != 1 || len(r.job().History) != 1 {
		t.Fatalf("results %v, history %v", results, r.job().History)
	}
}
