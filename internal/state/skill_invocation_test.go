package state

import (
	"fmt"
	"strings"
	"sync"
	"testing"
)

func TestSkillInvocationIdentityAndValidation(t *testing.T) {
	s, err := Open(t.TempDir(), Options{})
	if err != nil {
		t.Fatal(err)
	}
	c := startedOn(t, s)
	old := Event{Kind: EventSkillUsed, Name: "skill", Round: 1}
	if ok, err := s.RecordEvent(c, old); !ok || err != nil {
		t.Fatalf("legacy: %v %v", ok, err)
	}
	if ok, err := s.RecordEvent(c, old); ok || err != nil {
		t.Fatalf("legacy replay: %v %v", ok, err)
	}
	e := Event{Kind: EventSkillUsed, Name: "skill", Invocation: strings.Repeat("a", 64)}
	for i, want := range []bool{true, false} {
		if ok, err := s.RecordEvent(c, e); ok != want || err != nil {
			t.Fatalf("invocation %d: %v %v", i, ok, err)
		}
	}
	conflict := e
	conflict.Name = "different"
	if ok, err := s.RecordEvent(c, conflict); ok || err != nil {
		t.Fatalf("conflicting replay: %v %v", ok, err)
	}
	e.Invocation = strings.Repeat("b", 64)
	if ok, err := s.RecordEvent(c, e); !ok || err != nil {
		t.Fatalf("different invocation: %v %v", ok, err)
	}
	for _, bad := range []Event{
		{Kind: EventSkillUsed, Name: "skill", Round: 1, Invocation: strings.Repeat("a", 64)},
		{Kind: EventSkillUsed, Name: "skill", Invocation: strings.Repeat("A", 64)},
		{Kind: EventSkillUsed, Name: "skill", Invocation: "abc"},
		{Kind: EventFinding, Name: "finding", Invocation: strings.Repeat("a", 64)},
	} {
		if bad.Validate() == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	sum, err := s.Summarize("")
	if err != nil || len(sum.Counters) != 1 || sum.Counters[0].Count != 3 {
		t.Fatalf("%+v %v", sum, err)
	}
}

func TestSkillInvocationConcurrentConflictingNames(t *testing.T) {
	s, err := Open(t.TempDir(), Options{})
	if err != nil {
		t.Fatal(err)
	}
	c := startedOn(t, s)
	var wg sync.WaitGroup
	results := make(chan bool, 32)
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ok, err := s.RecordEvent(c, Event{Kind: EventSkillUsed, Job: "job-1", Name: fmt.Sprintf("skill-%d", i), Invocation: strings.Repeat("c", 64)})
			if err != nil {
				t.Error(err)
			}
			results <- ok
		}(i)
	}
	wg.Wait()
	close(results)
	count := 0
	for ok := range results {
		if ok {
			count++
		}
	}
	sum, err := s.Summarize("job-1")
	if count != 1 || err != nil || len(sum.Counters) != 1 || sum.Counters[0].Count != 1 || sum.Corrupt != 0 {
		t.Fatalf("recorded %d, summary %+v, err %v", count, sum, err)
	}
	if ok, err := s.RecordEvent(c, Event{Kind: EventSkillUsed, Job: "job-2", Name: "skill", Invocation: strings.Repeat("c", 64)}); !ok || err != nil {
		t.Fatalf("separate job: %v %v", ok, err)
	}
}
