package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

type matrixRow struct {
	taker   string // who is there for the answer: "plugin" or a `factory wait`
	asker   string // who published: the root session or its child
	jobs    int    // with 2, an older answer waits on a job the session left
	send    string // "unsent", "lost", "uncertain", "never", or "child-only" completion with a normal send
	restart bool   // the plugin is restarted on the way
}

func (m matrixRow) String() string {
	return fmt.Sprintf("%s/%s/%djobs/%s/restart=%v", m.taker, m.asker, m.jobs, m.send, m.restart)
}

// Every way an answer travels from the app to an agent arrives exactly once, or
// ends where the app offers resume. The plugin and the engine are both real.
func TestDeliveryMatrix(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	rows := []matrixRow{{"plugin", "root", 1, "never", false}, {"plugin", "child", 1, "child-only", false}}
	for _, asker := range []string{"root", "child"} {
		for _, jobs := range []int{1, 2} {
			for _, restart := range []bool{false, true} {
				rows = append(rows, matrixRow{"waiter", asker, jobs, "", restart})
				for _, send := range []string{"sent", "unsent", "lost", "uncertain"} {
					rows = append(rows, matrixRow{"plugin", asker, jobs, send, restart})
				}
			}
		}
	}
	// Processes start slowly under load; a few rows at a time keeps leases honest.
	slots := make(chan struct{}, 6)
	for _, row := range rows {
		t.Run(row.String(), func(t *testing.T) {
			t.Parallel()
			slots <- struct{}{}
			defer func() { <-slots }()
			runMatrixRow(t, node, row)
		})
	}
}

// ask publishes a question on a job, owned by nobody yet.
func (r *frig) ask(job, subject string) *decision {
	r.t.Helper()
	return r.run(map[string]any{"op": "publish", "job": job, "incarnation": r.otherJob(job).Incarnation,
		"decision": map[string]any{"kind": "question", "subjectID": subject, "prompt": "?", "selection": "one",
			"choices": []any{map[string]any{"id": "a", "label": "A"}, map[string]any{"id": "b", "label": "B"}}}}).Decision
}

func (r *frig) answerJob(job, replyID string, d *decision) {
	r.t.Helper()
	data := request(map[string]any{"op": "answer", "job": job, "incarnation": r.otherJob(job).Incarnation, "replyID": replyID,
		"decisionID": d.DecisionID, "viewedDigest": d.ContentDigest, "answer": map[string]any{"selected": []string{"a"}}})
	if out, code, err := AnswerFromBrowser(r.t.Context(), r.main, r.storeDir, []byte(data)); err != nil || code != contract.ExitOK {
		r.t.Fatal(code, err, out)
	}
}

func runMatrixRow(t *testing.T, node string, row matrixRow) {
	r := newFactory(t)
	config := r.atDefault()
	r.create("awaiting-spec")
	incarnation := r.job().Incarnation
	if row.jobs == 2 {
		r.run(map[string]any{"op": "create", "job": "earlier", "record": record("spec")})
		d := r.ask("earlier", "old")
		r.delivery(request(map[string]any{"op": "own", "job": "earlier", "incarnation": r.otherJob("earlier").Incarnation,
			"decisionID": d.DecisionID, "session": "ses_1"}))
		r.answerJob("earlier", "r-old", d)
	}
	asker := "ses_1"
	if row.asker == "child" {
		asker = "ses_child"
		r.boundTo("ses_1", fjob) // a child's question goes to its root on that job
	}
	// The plugin takes two ready answers, asked for by two instances at once.
	questions, instances, expect := 2, 2, 2
	lease, ms := "1500", 20_000
	switch {
	case row.taker == "waiter":
		questions, instances, expect, ms = 1, 1, 0, 1500
	case row.send == "never":
		questions, instances, expect, lease, ms = 1, 1, maxGrants, "1000", 90_000
	case row.send == "child-only":
		questions, instances, expect = 1, 1, 1
	}
	var asked []*decision
	var receipts []any
	for n := range questions {
		d := r.ask(fjob, fmt.Sprintf("q%d", n))
		asked = append(asked, d)
		receipts = append(receipts, map[string]any{"session": asker, "job": fjob, "incarnation": incarnation, "decisionID": d.DecisionID})
	}

	var waited func() map[string]any
	if row.taker == "waiter" {
		waited = r.process("", "factory", "wait", fjob, "--decision", asked[0].DecisionID, "--timeout", "30s", "--interval", "1s")
		if waiterState(waiterDir(r.storeDir, fjob)) != lockUnknown {
			for n := 0; !waiterHeld(waiterDir(r.storeDir, fjob)); n++ {
				if n > 1000 {
					t.Fatal("the waiter never started")
				}
				time.Sleep(5 * time.Millisecond)
			}
		}
	}
	for n, d := range asked {
		r.answerJob(fjob, fmt.Sprintf("r%d", n), d)
	}

	plugin, err := filepath.Abs("../../bin/runtime-v7")
	if err != nil {
		t.Fatal(err)
	}
	input, _ := json.Marshal(map[string]any{
		"plugin": plugin, "engine": os.Args[0], "state": r.storeDir, "repo": r.main, "config": config,
		"env":      map[string]string{"NITM_HELPER": "1", "NITM_LEASE_MS": lease, "GORACE": "atexit_sleep_ms=0"},
		"bindings": map[string]any{"ses_1": map[string]any{"job": fjob, "incarnation": incarnation, "last": 0}},
		"receipts": receipts, "send": row.send, "restart": row.restart, "instances": instances, "expect": expect, "ms": ms,
	})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "testdata/delivery-driver.mjs")
	cmd.Stdin, cmd.Stderr = bytes.NewReader(input), os.Stderr
	out, err := cmd.Output()
	var saw struct {
		Attempts, Overlaps, Open int
		Admitted                 map[string]string
	}
	if err != nil || json.Unmarshal(out, &saw) != nil {
		t.Fatalf("driver: %v %s", err, out)
	}

	if saw.Overlaps != 0 {
		t.Errorf("%d leases open beside another", saw.Overlaps)
	}
	want := map[string]bool{}
	for _, d := range asked {
		want[deliveryID(r.job(), d.DecisionID)] = true
	}
	for id, session := range saw.Admitted {
		if !want[id] || session != "ses_1" {
			t.Errorf("sent %s to %s: another job's answer or not the root", id, session)
		}
	}
	// A second waiter is what would deliver an answer twice.
	again := func(d *decision) string {
		out, _, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 100*time.Millisecond, time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		return out.Code
	}
	switch {
	case row.taker == "waiter":
		if got := waited()["code"]; got != "answered" || saw.Attempts != 0 {
			t.Errorf("waiter %v, plugin sends %d", got, saw.Attempts)
		}
	case row.send == "never":
		// A grant abandoned before its send also counts, so fewer sends can happen.
		if saw.Attempts < maxGrants/2 || saw.Attempts > maxGrants || len(saw.Admitted) != 1 {
			t.Errorf("attempts %d, admitted %d", saw.Attempts, len(saw.Admitted))
		}
		if got := again(asked[0]); got != "delivered_elsewhere" {
			t.Error("waiter:", got)
		}
		if v := r.read().Jobs[0]; v.Delivery.Receiver != "unknown" {
			t.Errorf("the app must offer resume: %+v", v.Delivery)
		}
	default:
		attempts := map[string]int{"sent": 2, "unsent": 3, "lost": 3, "uncertain": 3, "child-only": 1}[row.send]
		if len(saw.Admitted) != expect || saw.Attempts != attempts || saw.Open != 0 {
			t.Errorf("admitted %d, attempts %d (want %d), unsettled %d", len(saw.Admitted), saw.Attempts, attempts, saw.Open)
		}
		for _, d := range asked {
			if got := again(d); got != "delivered_elsewhere" {
				t.Error("waiter after the send:", got)
			}
		}
	}
}
