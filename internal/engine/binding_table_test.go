package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// Which job a session works on, for every state and every use of it. Job A
// allows writes, job B does not. The plugin and the engine are both real; the
// words are explained in testdata/binding-driver.mjs.
const bindingTable = `
state              | gate    | claim | send  | own     | bind    | restart      | child   | second
never bound        | none    | none  | none  | refused | B       | none none    | none    | none
bound              | A       | A     | A     | owner   | B       | A A          | A       | A
switched           | B       | B     | B     | owner   | unclear | B B          | B       | B
two at once        | unclear | none  | none  | owner   | B       | unclear none | unclear | unclear
unreported         | B       | B     | B     | owner   | B       | B B          | B       | B
switch lost        | unclear | A     | A     | owner   | B       | unclear A    | unclear | unclear
journal only       | B       | none  | none  | owner   | B       | B none       | B       | B
released           | unbound | none  | none  | refused | B       | unbound none | unbound | unbound
entry lost         | A       | A     | A     | owner   | B       | A none       | A       | A
storage unreadable | stop B  | stop B | stop B | stop owner | stop B | stop B     | stop B  | stop B
record unreadable  | stop    | retry | retry | owner   | stop    | stop retry   | stop    | stop
engine missing     | stop    | retry | retry | retry   | stop    | stop retry   | stop    | stop
`

func TestBindingTable(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	row := func(line string) []string {
		cells := strings.Split(line, "|")
		for n := range cells {
			cells[n] = strings.TrimSpace(cells[n])
		}
		return cells
	}
	lines := strings.Split(strings.TrimSpace(bindingTable), "\n")
	head := row(lines[0])
	slots := make(chan struct{}, 6)
	check := func(t *testing.T, state, use, want string) {
		t.Helper()
		if got := bindingCell(t, node, state, use); got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
	for _, line := range lines[1:] {
		cells := row(line)
		for n, want := range cells[1:] {
			state, use := cells[0], head[n+1]
			t.Run(state+"/"+use, func(t *testing.T) {
				t.Parallel()
				slots <- struct{}{}
				defer func() { <-slots }()
				if state == "storage unreadable" && use == "second" {
					t.Run("normal", func(t *testing.T) { check(t, state, use, want) })
					t.Run("late_duplicate", func(t *testing.T) { check(t, state, "second late", "stop unclear B") })
					return
				}
				check(t, state, use, want)
			})
		}
	}
}

// atDefault keeps the store where the plugin looks for it under config.
func (r *frig) atDefault() (config string) {
	config = filepath.Join(filepath.Dir(r.main), "cfg")
	r.storeDir = filepath.Join(config, "nitm", "factory", fmt.Sprintf("%x", sha256.Sum256([]byte(filepath.Join(r.main, ".git")))))
	return config
}

const nextJob = "002-next"

// twoJobs is job A at build, which allows writes, and job B, which does not.
func twoJobs(t *testing.T) *frig {
	r := newFactory(t)
	r.atDefault()
	r.create("build")
	r.run(map[string]any{"op": "create", "job": nextJob, "record": record("spec")})
	return r
}

// receiptOf is a transition of job begun when the session's number was last.
func (r *frig) receiptOf(job string, last int) map[string]any {
	return map[string]any{"job": job, "incarnation": r.otherJob(job).Incarnation, "last": last}
}

func (r *frig) number(session string) int {
	r.t.Helper()
	n, ok := r.delivery(request(map[string]any{"op": "number", "session": session}))["number"].(float64)
	if !ok {
		r.t.Fatal("no number")
	}
	return int(n)
}

func (r *frig) bindWith(session string, receipt map[string]any) any {
	r.t.Helper()
	fields := map[string]any{"op": "bind", "session": session}
	for k, v := range receipt {
		fields[k] = v
	}
	got := r.delivery(request(fields))
	if got["status"] != nil {
		return got["status"]
	}
	return got["code"]
}

// boundTo is a whole switch: the number, a transition, the binding.
func (r *frig) boundTo(session, job string) {
	r.t.Helper()
	if got := r.bindWith(session, r.receiptOf(job, r.number(session))); got != "bound" {
		r.t.Fatal(job, got)
	}
}

func bindingCell(t *testing.T, node, state, use string) string {
	r := twoJobs(t)
	ids := map[string]string{}
	replaced := r.ask(fjob, "replaced").DecisionID
	jobs := []string{nextJob, fjob}
	first := r.receiptOf(fjob, 1)
	if state == "two at once" {
		jobs, first = []string{fjob, nextJob}, r.receiptOf(nextJob, 1)
	}
	for _, job := range jobs {
		d := r.ask(job, "answered")
		if state != "never bound" && state != "journal only" {
			r.boundTo("ses_1", job)
			fields := r.receiptOf(job, 0)
			fields["op"], fields["session"], fields["decisionID"] = "own", "ses_1", d.DecisionID
			if got := r.delivery(request(fields)); got["status"] != "owner" {
				t.Fatal(got)
			}
		}
		r.answerJob(job, "r-"+job, d)
		ids[deliveryID(r.otherJob(job), d.DecisionID)] = map[string]string{fjob: "A", nextJob: "B"}[job]
	}
	plugin, err := filepath.Abs("../../bin/runtime-v7")
	if err != nil {
		t.Fatal(err)
	}
	f := &factoryRun{stateDir: r.storeDir}
	journal := r.receiptOf(nextJob, 0)
	input, _ := json.Marshal(map[string]any{
		"journal": journal, "plugin": plugin, "engine": os.Args[0], "store": r.storeDir, "repo": r.main,
		"config": filepath.Join(filepath.Dir(r.main), "cfg"), "env": map[string]string{"NITM_HELPER": "1", "GORACE": "atexit_sleep_ms=0"},
		"state": state, "use": use, "ids": ids, "first": first, "replaced": replaced, "a": r.receiptOf(fjob, len(jobs)), "b": r.receiptOf(nextJob, 2),
		"question": r.ask(fjob, "open").DecisionID,
		"record":   f.boundDir("ses_1"), "release": indexPath(r.storeDir, r.job().Incarnation) + ".unbound",
	})
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "testdata/binding-driver.mjs")
	cmd.Stdin, cmd.Stderr = bytes.NewReader(input), os.Stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("driver: %v %s", err, out)
	}
	return string(out)
}

func (r *frig) gateAs(session string, receipt map[string]any) gateReply {
	r.t.Helper()
	fields := map[string]any{"sessionID": session, "action": "write", "paths": []string{"src/x"}}
	for k, v := range receipt {
		fields[k] = v
	}
	out, _ := gate(r.wt, r.storeDir, []byte(request(fields)))
	return out
}

// The session's number is good for one switch, and only a finished transition
// makes one.
func TestBindingNumberIsUsedOnce(t *testing.T) {
	r := twoJobs(t)
	r.boundTo("ses_a", fjob)
	a, b := r.receiptOf(fjob, 0), r.receiptOf(nextJob, 1)
	// Whatever a question says, it switches nothing.
	r.claimHere("ses_a", nextJob, r.otherJob(nextJob).Incarnation)
	if got := r.gateAs("ses_a", b); got.Decision != gateAllow || r.number("ses_a") != 1 {
		t.Fatal("a question switched the session:", got)
	}
	if got := r.bindWith("ses_a", b); got != "bound" {
		t.Fatal(got)
	}
	// The reply was lost, so it is sent again: the same answer, and no new number.
	for range 2 {
		if got := r.bindWith("ses_a", b); got != "bound" || r.number("ses_a") != 2 {
			t.Fatal("repeated:", got, r.number("ses_a"))
		}
	}
	for _, old := range []map[string]any{a, r.receiptOf(fjob, 7)} {
		if got := r.gateAs("ses_a", old); got.Decision != gateRefuse {
			t.Errorf("the job it left decided: %+v", got)
		}
	}
	// Nor does an invented job use the number up.
	for name, bad := range map[string]map[string]any{
		"another incarnation": {"job": fjob, "incarnation": "made-up", "last": 2},
		"no such job":         {"job": "nobody", "incarnation": "made-up", "last": 2},
		"another job's":       {"job": fjob, "incarnation": r.otherJob(nextJob).Incarnation, "last": 2},
	} {
		if got := r.bindWith("ses_a", bad); got != "not_bound" || r.number("ses_a") != 2 {
			t.Error(name, got)
		}
	}
	// A record that vanished is not permission.
	for _, receipt := range []map[string]any{nil, r.receiptOf(fjob, 4)} {
		if got := r.gateAs("ses_gone", receipt); got.Decision != gateError {
			t.Error(got)
		}
	}
	// One file however many switches.
	for range 5 {
		r.boundTo("ses_a", fjob)
		r.boundTo("ses_a", nextJob)
	}
	files, err := os.ReadDir((&factoryRun{stateDir: r.storeDir}).boundDir("ses_a"))
	if err != nil || len(files) != 1 || r.number("ses_a") != 12 {
		t.Fatal(files, err)
	}
}

// Two transitions began at once and put the session on different jobs: it works
// on neither until a transition that began afterwards says which.
func TestBindingUnclearUntilResumed(t *testing.T) {
	for _, number := range []int{1, 5} { // 5: the engine's record was lost
		r := twoJobs(t)
		r.boundTo("ses_a", nextJob)
		if got := r.bindWith("ses_a", r.receiptOf(fjob, 1)); got != "bound" {
			t.Fatal(got)
		}
		q := r.ask(fjob, "q")
		// B lost; told again, by it or by any other late one, nothing changes.
		for _, late := range []map[string]any{r.receiptOf(nextJob, number), r.receiptOf(nextJob, number), r.receiptOf(fjob, 0)} {
			if got := r.bindWith("ses_a", late); got != "unclear" || r.number("ses_a") != 3 {
				t.Fatal(got, r.number("ses_a"))
			}
		}
		for _, receipt := range []map[string]any{nil, r.receiptOf(fjob, 1), r.receiptOf(nextJob, 1)} {
			if got := r.gateAs("ses_a", receipt); got.Decision != gateRefuse || got.Next != gateUnclear {
				t.Fatalf("%+v", got)
			}
		}
		if got := r.claimHere("ses_a", fjob, r.job().Incarnation); got.Status != "none" || got.Job != "" {
			t.Fatalf("%+v", got)
		}
		// Its child's question waits for the user, too.
		child := r.delivery(request(map[string]any{"op": "own", "session": "ses_a", "job": fjob, "incarnation": r.job().Incarnation,
			"decisionID": q.DecisionID, "forChild": true}))
		if child["outcome"] != "failure" {
			t.Fatal(child)
		}
		r.boundTo("ses_a", fjob)
		if got := r.gateAs("ses_a", nil); got.Decision != gateAllow {
			t.Fatalf("a resume did not settle it: %+v", got)
		}
	}
}

// Many finish at once from one number, for two jobs. No order lets one of them
// pass under the other's rules.
func TestBindingOneSwitchPerNumber(t *testing.T) {
	r := twoJobs(t)
	jobs := []string{fjob, nextJob}
	for round := range 5 {
		session := fmt.Sprintf("ses_%d", round)
		var wg sync.WaitGroup
		for n := range 12 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				fields := r.receiptOf(jobs[n%2], 0)
				fields["op"], fields["session"] = "bind", session
				deliver(r.main, r.storeDir, []byte(request(fields)))
			}()
		}
		wg.Wait()
		if got := r.gateAs(session, nil); got.Next != gateUnclear || r.number(session) != 2 {
			t.Fatalf("round %d: %+v", round, got)
		}
	}
}

// A writer that stalled while others switched must not think it was first, now
// that the numbers it could collide with are gone.
func TestBindingStalledWriter(t *testing.T) {
	r := twoJobs(t)
	for range 3 {
		r.boundTo("ses_a", fjob)
		r.boundTo("ses_a", nextJob)
	}
	f := &factoryRun{stateDir: r.storeDir}
	if err := f.rebind(f.boundDir("ses_a"), 2, receipt{Job: fjob}); !errors.Is(err, errTaken) {
		t.Fatal(err)
	}
	if got := r.gateAs("ses_a", nil); got.Decision != gateRefuse || got.Next == gateUnclear || r.number("ses_a") != 6 {
		t.Fatalf("%+v", got)
	}
}

// Registering a question says who asked. It never puts a session on a job.
func TestBindingOwnNeverSwitches(t *testing.T) {
	r := twoJobs(t)
	r.boundTo("ses_a", nextJob)
	fields := r.receiptOf(fjob, 1)
	fields["op"], fields["session"], fields["decisionID"] = "own", "ses_a", r.ask(fjob, "q").DecisionID
	if got := r.delivery(request(fields)); got["status"] != "owner" {
		t.Fatal(got)
	}
	fields["session"], fields["last"] = "ses_new", 0
	r.delivery(request(fields))
	if got := r.gateAs("ses_a", nil); got.Decision != gateRefuse || r.number("ses_a") != 1 || r.number("ses_new") != 0 {
		t.Fatal(got, r.number("ses_a"), r.number("ses_new"))
	}
}

// A window that switches the session, or a user who releases it, while a gate
// is being decided is part of that decision.
func TestBindingChangedDuringTheGate(t *testing.T) {
	r := twoJobs(t)
	a := r.receiptOf(fjob, 0)
	r.boundTo("ses_a", fjob)
	once := func(change func()) {
		gateDecided = func() { gateDecided = func() {}; change() }
	}
	t.Cleanup(func() { gateDecided = func() {} })
	once(func() { r.boundTo("ses_a", nextJob) })
	if got := r.gateAs("ses_a", a); got.Decision != gateRefuse {
		t.Fatalf("an allow for the job it left: %+v", got)
	}
	release := indexPath(r.storeDir, r.otherJob(nextJob).Incarnation) + ".unbound"
	once(func() { write(t, release, "") })
	if got := r.gateAs("ses_a", a); got.Decision != gateUnbound {
		t.Fatalf("%+v", got)
	}
	// Released, and then moved on before the answer.
	once(func() { r.boundTo("ses_a", fjob) })
	if got := r.gateAs("ses_a", a); got.Decision != gateAllow {
		t.Fatalf("%+v", got)
	}
	once(func() {
		r.run(map[string]any{"op": "resume", "job": nextJob})
		r.boundTo("ses_a", nextJob)
	})
	if got := r.gateAs("ses_a", a); got.Decision != gateRefuse {
		t.Fatalf("%+v", got)
	}
}

// An answer granted while the session moves away goes back, for the next time.
func TestBindingChangedDuringTheGrant(t *testing.T) {
	r, d := answeredQuestion(t)
	r.run(map[string]any{"op": "create", "job": nextJob, "record": record("spec")})
	deliveryGranted = func() { deliveryGranted = func() {}; r.boundTo("ses_a", nextJob) }
	t.Cleanup(func() { deliveryGranted = func() {} })
	if got := r.claimHere("ses_a", fjob, r.job().Incarnation); got.Status != "pending" {
		t.Fatalf("%+v", got)
	}
	r.boundTo("ses_a", fjob)
	got := r.claimHere("ses_a", nextJob, r.otherJob(nextJob).Incarnation)
	if got.Status != "granted" || got.Job != fjob || got.DecisionID != d.DecisionID {
		t.Fatalf("the engine names the job, not the window: %+v", got)
	}
}

// Whoever asked owns the question, also when it has since moved on; a root owns
// its child's only while it works on that job.
func TestBindingOwn(t *testing.T) {
	r := twoJobs(t)
	own := func(session string, forChild bool, d *decision) any {
		fields := r.receiptOf(fjob, 0)
		if fields["forChild"] = forChild; forChild {
			delete(fields, "last")
		}
		fields["op"], fields["session"], fields["decisionID"] = "own", session, d.DecisionID
		got := r.delivery(request(fields))
		if got["status"] != nil {
			return got["status"]
		}
		return got["code"]
	}
	r.boundTo("ses_a", nextJob)
	if got := own("ses_a", false, r.ask(fjob, "q1")); got != "owner" {
		t.Error(got)
	}
	if got := r.gateAs("ses_a", nil); got.Decision != gateRefuse {
		t.Error("an old receipt moved the session:", got)
	}
	q := r.ask(fjob, "q2")
	for _, root := range []string{"ses_a", "ses_never"} {
		if got := own(root, true, q); got != "not_bound" {
			t.Error(root, got)
		}
	}
	r.boundTo("ses_a", fjob)
	if got := own("ses_a", true, q); got != "owner" {
		t.Error(got)
	}
}

func TestWaitStopsWithoutItsLock(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	r.publish("spec_confirmation")
	holdWaiterLock = func(string) (func(), error) { return nil, os.ErrPermission }
	t.Cleanup(func() { holdWaiterLock = holdWaiter })
	began := time.Now()
	out, exit, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, "", 20*time.Second, time.Millisecond)
	if out.Code != "claim_failed" || exit != contract.ExitWaiting || time.Since(began) > 5*time.Second {
		t.Fatalf("%+v", out)
	}
	// Looking once needs no lock.
	if out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, "", 0, time.Millisecond); out.Code != "pending" {
		t.Fatalf("%+v", out)
	}
	if _, err := holdWaiter(filepath.Join(t.TempDir(), "missing")); err == nil && waiterState(t.TempDir()) != lockUnknown {
		t.Fatal("a lock nobody holds")
	}
}
