package engine

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestScenario1503AnalyticsReplayKeepsOnlyIdentities(t *testing.T) {
	binary := scenarioEngine(t)
	r := newFactory(t).counting()
	r.create("spec")
	j := r.job()
	run := func(command, input string, want int) string {
		t.Helper()
		args := append(strings.Fields(command), "--root", r.wt, "--state", r.storeDir)
		cmd := exec.Command(binary, args...)
		cmd.Stdin = strings.NewReader(input)
		out, err := cmd.Output()
		exit := 0
		if e, ok := err.(*exec.ExitError); ok {
			exit = e.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		if exit != want || !json.Valid(out) {
			t.Fatalf("%s: exit %d, want %d: %s", command, exit, want, out)
		}
		return string(out)
	}
	for _, e := range []struct {
		kind, name string
		round      int
	}{
		{"finding", "same_finding", 1}, {"finding", "same_finding", 2},
		{"verification_failure", "lint", 1}, {"verification_failure", "lint", 2},
	} {
		input := fmt.Sprintf(`{"schemaVersion":1,"job":%q,"kind":%q,"name":%q,"round":%d}`, j.ID, e.kind, e.name, e.round)
		for _, want := range []string{`"recorded":true`, `"recorded":false`, `"recorded":false`} {
			if reply := run("analytics record", input, 0); !strings.Contains(reply, want) {
				t.Fatalf("first and replay must differ: %s", reply)
			}
		}
	}
	batch := fmt.Sprintf(`{"schemaVersion":1,"generation":%q,"observations":[
		{"job":%q,"incarnation":%q,"id":"skill_1","at":%q,"type":"skill","name":"tdd"},
		{"job":%q,"incarnation":%q,"id":"skill_2","at":%q,"type":"skill","name":"tdd"},
		{"job":%q,"incarnation":%q,"id":"notice_1","at":%q,"type":"reminder","name":"docs"}]}`,
		r.given(), j.ID, j.Incarnation, time.Now().UTC().Format(time.RFC3339),
		j.ID, j.Incarnation, time.Now().UTC().Format(time.RFC3339), j.ID, j.Incarnation, time.Now().UTC().Format(time.RFC3339))
	for range 3 {
		run("analytics batch", batch, 0)
	}
	const private = "PRIVATE report body from /home/synthetic/credentials.txt"
	run("analytics record", fmt.Sprintf(`{"schemaVersion":1,"job":%q,"kind":"finding","name":"lint","round":3,"body":%q}`, j.ID, private), 1)
	run("analytics record", fmt.Sprintf(`{"schemaVersion":1,"job":%q,"kind":"verification_failure","name":%q,"round":3}`, j.ID, private), 1)
	// Only identifier-derived rows and counts are kept; distinct rounds and
	// distinct tool IDs still count independently.
	has(t, sums(r.analytics()), map[string]float64{
		"repeat same_finding": 1, "failed lint": 2, "skill tdd": 2, "reminder docs": 1,
	})
	for path, data := range tree(t, r.kept()) {
		for _, forbidden := range []string{"PRIVATE", "credentials.txt", `"body"`, "skill_1", "notice_1"} {
			if strings.Contains(data, forbidden) || strings.Contains(path, forbidden) {
				t.Fatalf("non-identifier or raw tool ID in analytics file %s", path)
			}
		}
	}
}
