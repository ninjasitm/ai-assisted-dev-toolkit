package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/testhome"
)

// With NITM_HELPER set the test binary is the engine, so a test can race real
// processes and let one die.
func TestMain(m *testing.M) {
	// Ordinary tests, child processes included, must not fail on a slow runner's
	// Git; production keeps the 500ms gitTimeout.
	gateGitTimeout = commandGitTimeout
	// The engine as installed, in the home its caller gave it.
	if os.Getenv("NITM_HELPER") == "in-place" {
		home := os.Getenv("HOME")
		accountHome = func() (string, error) { return home, nil }
		os.Exit(int(Run(context.Background(), os.Args[1:], os.Stdin, os.Stdout)))
	}
	os.Exit(testhome.Run(func() int {
		// Consent ignores HOME in production. Keep all test writes in the
		// disposable account home, including test-binary CLI subprocesses.
		home := os.Getenv("HOME")
		accountHome = func() (string, error) { return home, nil }
		if os.Getenv("NITM_HELPER") != "" {
			if ms, err := strconv.Atoi(os.Getenv("NITM_LEASE_MS")); err == nil {
				leaseFor = time.Duration(ms) * time.Millisecond
			}
			switch hold := os.Getenv("NITM_CLAIMED"); hold {
			case "":
			case "die":
				waitClaimed = func() { os.Exit(9) }
			default: // until that file is there
				waitClaimed = func() {
					_ = os.WriteFile(hold+".held", nil, 0o600)
					for !exists(hold) {
						time.Sleep(2 * time.Millisecond)
					}
				}
			}
			return int(Run(context.Background(), os.Args[1:], os.Stdin, os.Stdout))
		}
		// Only tests may assign a chat identity to their stand-ins.
		for _, name := range sessionVariables {
			_ = os.Unsetenv(name)
		}
		return m.Run()
	}))
}

// process starts the engine in its own process; the result is its one reply.
func (r *frig) process(stdin string, args ...string) func() map[string]any {
	r.t.Helper()
	cmd := exec.Command(os.Args[0], append(args, "--root", r.main, "--state", r.storeDir)...)
	cmd.Env = append(os.Environ(), "NITM_HELPER=1")
	cmd.Stdin = strings.NewReader(stdin)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Start(); err != nil {
		r.t.Fatal(err)
	}
	return func() map[string]any {
		r.t.Helper()
		_ = cmd.Wait()
		var reply map[string]any
		if err := json.Unmarshal(out.Bytes(), &reply); err != nil {
			r.t.Fatalf("%q: %v", out.String(), err)
		}
		return reply
	}
}

func request(fields map[string]any) string {
	fields["schemaVersion"] = 1
	data, _ := json.Marshal(fields)
	return string(data)
}

func (r *frig) ownRequest(d *decision, session string) string {
	return request(map[string]any{"op": "own", "job": fjob, "incarnation": r.job().Incarnation,
		"decisionID": d.DecisionID, "session": session})
}

// delivery runs one delivery operation in its own process.
func (r *frig) delivery(stdin string) map[string]any {
	r.t.Helper()
	return r.process(stdin, "factory", "delivery")()
}

func (r *frig) own(d *decision, session string) any {
	r.t.Helper()
	got := r.delivery(r.ownRequest(d, session))
	if got["status"] != nil {
		return got["status"]
	}
	return got["code"]
}

func (r *frig) claim(session string) map[string]any {
	r.t.Helper()
	return r.delivery(request(map[string]any{"op": "claim", "session": session, "job": fjob, "incarnation": r.job().Incarnation}))
}

func (r *frig) finish(op, session string, id any) any {
	r.t.Helper()
	return r.delivery(request(map[string]any{"op": op, "session": session, "deliveryID": id}))["status"]
}

func (r *frig) releaseLease(session string, id, until any) any {
	r.t.Helper()
	return r.delivery(request(map[string]any{"op": "release", "session": session, "deliveryID": id, "leaseUntil": until}))["status"]
}

func TestDeliveryOneOwner(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	for n := range 10 {
		d := r.question(fmt.Sprintf("q%d", n), nil)
		var started []func() map[string]any
		for s := range 6 {
			started = append(started, r.process(r.ownRequest(d, fmt.Sprintf("ses_%d", s)), "factory", "delivery"))
		}
		var owners []int
		for s, wait := range started {
			switch got := wait()["status"]; got {
			case "owner":
				owners = append(owners, s)
			case "owned":
			default:
				t.Fatal(got)
			}
		}
		if len(owners) != 1 {
			t.Fatalf("round %d: owners %v", n, owners)
		}
		if got := r.own(d, fmt.Sprintf("ses_%d", owners[0])); got != "owner" {
			t.Fatal("asking again:", got)
		}
	}
}

func TestUnownedAnswerCanBeRecoveredByWaiting(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	r.boundTo("ses_a", fjob)
	d := r.question("q", nil)
	r.answerFromBrowser("r1", d, "a", "")
	if got := r.claimHere("ses_a", fjob, r.job().Incarnation); got.Status != "none" {
		t.Fatalf("binding alone must not establish ownership: %+v", got)
	}
	if out, _, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, time.Second, time.Millisecond); err != nil || out.Code != "answered" {
		t.Fatalf("manual pickup: %s %v", out.Code, err)
	}
}

func TestDeliveryWaitOrClaimNeverBoth(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	byWait, byClaim := 0, 0
	for n := range 40 {
		d := r.question(fmt.Sprintf("q%d", n), nil)
		r.own(d, "ses_a")
		r.answerFromBrowser(fmt.Sprintf("r%d", n), d, "a", "")
		wait := []string{"factory", "wait", fjob, "--decision", d.DecisionID, "--timeout", "20s", "--interval", "5ms"}
		var waiter, claimer func() map[string]any
		claim := request(map[string]any{"op": "claim", "session": "ses_a", "job": fjob, "incarnation": r.job().Incarnation})
		// Either one starts first.
		if n%2 == 0 {
			claimer = r.process(claim, "factory", "delivery")
			// A live waiter stops a claim, so give some claims a real head start.
			time.Sleep(time.Duration(n%16*5) * time.Millisecond)
			waiter = r.process("", wait...)
		} else {
			waiter = r.process("", wait...)
			time.Sleep(time.Duration(n%8) * time.Millisecond)
			claimer = r.process(claim, "factory", "delivery")
		}
		got := claimer()
		granted := got["status"] == "granted" && got["decisionID"] == d.DecisionID
		if granted && r.finish("confirm", "ses_a", got["deliveryID"]) != "confirmed" {
			t.Fatal("confirm")
		}
		answered := waiter()["code"]
		switch {
		case granted && answered == "delivered_elsewhere":
			byClaim++
		case !granted && answered == "answered":
			byWait++
		default:
			t.Fatalf("round %d: claim %v, wait %v", n, got, answered)
		}
		r.run(map[string]any{"op": "resume"})
	}
	t.Logf("wait delivered %d, claim delivered %d", byWait, byClaim)
	if byWait == 0 || byClaim == 0 {
		t.Fatal("the race never went both ways")
	}
}

func TestDeliveryWaiterHoldsAndReturnsIt(t *testing.T) {
	waiterIs(t, "ses_a")
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	r.own(d, "ses_a")
	// A live waiter, before any answer.
	ch := r.waiting(context.Background(), "", 20*time.Second)
	r.answerFromBrowser("r1", d, "approve", "")
	result(t, ch)
	// It has the answer: still not the session's, and never terminal.
	if got := r.claim("ses_a"); got["status"] != "pending" {
		t.Fatal(got)
	}
	// A waiter run again gets it again.
	if out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, time.Second, time.Millisecond); out.Code != "answered" {
		t.Fatal(out.Code)
	}
	r.run(map[string]any{"op": "resume"})
	if got := r.claim("ses_a"); got["status"] != "none" {
		t.Fatal(got)
	}
}

func TestDeliveryCrashAfterGrantAndRelease(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	if got := r.claim("ses_a"); got["status"] != "none" {
		t.Fatal("nobody owns it:", got)
	}
	r.own(d, "ses_a")
	if got := r.claim("ses_a"); got["status"] != "pending" {
		t.Fatal(got)
	}
	r.answerFromBrowser("r1", d, "approve", "")
	if got := r.claim("ses_b"); got["status"] != "none" {
		t.Fatal(got)
	}
	t.Setenv("NITM_LEASE_MS", "1500")
	first := r.claim("ses_a") // the process ends without confirming
	if first["status"] != "granted" || first["answer"].(map[string]any)["outcome"] != "recorded" {
		t.Fatal(first)
	}
	if got := r.claim("ses_a"); got["status"] != "pending" {
		t.Fatal("leased:", got)
	}
	time.Sleep(1600 * time.Millisecond)
	again := r.claim("ses_a")
	if again["status"] != "granted" || again["deliveryID"] != first["deliveryID"] {
		t.Fatal(again)
	}
	// Only the holder can give or confirm, and a repeat grant is not given back:
	// the first may have been sent.
	if got := r.releaseLease("ses_b", again["deliveryID"], again["leaseUntil"]); got != "ended" {
		t.Fatal(got)
	}
	if got := r.releaseLease("ses_a", again["deliveryID"], again["leaseUntil"]); got != "held" {
		t.Fatal(got)
	}
	time.Sleep(1600 * time.Millisecond)
	third := r.claim("ses_a")
	if third["deliveryID"] != first["deliveryID"] || r.finish("confirm", "ses_a", third["deliveryID"]) != "confirmed" {
		t.Fatal(third)
	}
	time.Sleep(1600 * time.Millisecond)
	if got := r.claim("ses_a"); got["status"] != "none" {
		t.Fatal("sent once:", got)
	}
	r.run(map[string]any{"op": "resume"})
	if got := r.releaseLease("ses_a", third["deliveryID"], third["leaseUntil"]); got != "ended" {
		t.Fatal(got)
	}
}

func TestDeliverySuccessorKeepsItsOwner(t *testing.T) {
	r := newFactory(t)
	r.built()
	r.set(map[string]any{"stage": "needs-human"})
	stop := r.publishReq(map[string]any{"kind": "stuck", "prompt": "timed out"}).Decision
	r.own(stop, "ses_a")
	r.answerFromBrowser("r1", stop, "leave", "")
	list := readDecisions(r.job())
	retry := &list[len(list)-1]
	if !retry.RetryOnly {
		t.Fatal("no successor")
	}
	// A later process finds the owner; nothing asks for the Leave.
	if got := r.claim("ses_a"); got["status"] != "pending" {
		t.Fatal(got)
	}
	if got := r.own(retry, "ses_b"); got != "owned" {
		t.Fatal(got)
	}
	r.answerFromBrowser("r2", retry, "retry", "")
	got := r.delivery(request(map[string]any{"op": "claim", "session": "ses_a", "afterInterrupt": true,
		"job": fjob, "incarnation": r.job().Incarnation}))
	if got["status"] != "granted" || got["decisionID"] != retry.DecisionID {
		t.Fatal(got)
	}
}

func TestDeliveryRepublicationKeepsItsOwner(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	first := r.publish("spec_confirmation")
	r.own(first, "ses_a")
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	second := r.publish("spec_confirmation")
	if second.DecisionID == first.DecisionID {
		t.Fatal("not republished")
	}
	if got := r.own(first, "ses_a"); got != "no_such_decision" {
		t.Fatal(got)
	}
	if got := r.own(second, "ses_b"); got != "owned" {
		t.Fatal(got)
	}
	// After an interruption only a retry is sent, and nothing else is dropped.
	r.answerFromBrowser("r1", second, "approve", "")
	got := r.delivery(request(map[string]any{"op": "claim", "session": "ses_a", "afterInterrupt": true,
		"job": fjob, "incarnation": r.job().Incarnation}))
	if got["status"] != "pending" {
		t.Fatal(got)
	}
	if got := r.claim("ses_a"); got["decisionID"] != second.DecisionID {
		t.Fatal(got)
	}
}

func TestDeliveryNothingForClosedOrAccepted(t *testing.T) {
	r := newFactory(t)
	r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	accept := r.publish("acceptance")
	r.own(accept, "ses_a")
	r.answerFromBrowser("r1", accept, "accept", "")
	if got := r.claim("ses_a"); got["status"] != "none" {
		t.Fatal("accepted work:", got)
	}
	q := r.question("q1", nil)
	r.own(q, "ses_a")
	r.answerFromBrowser("r2", q, "a", "")
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
	if got := r.claim("ses_a"); got["status"] != "none" {
		t.Fatal("abandoned:", got)
	}

	released := newFactory(t)
	released.create("awaiting-spec")
	d := released.publish("spec_confirmation")
	released.own(d, "ses_a")
	released.answerFromBrowser("r1", d, "approve", "")
	p := indexPath(released.storeDir, released.job().Incarnation)
	write(t, p+".unbound", "")
	if got := released.claim("ses_a"); got["status"] != "none" {
		t.Fatal("unbound:", got)
	}
	if got := released.own(d, "ses_a"); got != "unbound" {
		t.Fatal(got)
	}
}

// treeOf is every file under the directories, for "nothing changed".
func treeOf(t *testing.T, dirs ...string) string {
	t.Helper()
	var b strings.Builder
	for _, dir := range dirs {
		_ = filepath.WalkDir(dir, func(p string, e fs.DirEntry, err error) error {
			if err == nil && e.Type().IsRegular() {
				data, _ := os.ReadFile(p)
				fmt.Fprintf(&b, "%s %s\n", p, contract.Digest(data))
			}
			return nil
		})
	}
	return b.String()
}

func TestDeliveryUnreadableIsPendingAndTouchesNothingElse(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	r.answerFromBrowser("r1", d, "approve", "")
	gate := r.gate("plan") // first: a gate call is itself counted on disk
	record := treeOf(t, r.storeDir, filepath.Join(r.main, "factory"))
	// Owning, claiming and giving back leave the job record alone.
	own := r.ownRequest(d, "ses_a")
	r.delivery(own)
	got := r.claim("ses_a")
	r.releaseLease("ses_a", got["deliveryID"], got["leaseUntil"])
	if now := treeOf(t, r.storeDir, filepath.Join(r.main, "factory")); now != record {
		t.Fatal(now)
	}
	all := treeOf(t, filepath.Dir(r.storeDir))
	r.read()
	waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond)
	if treeOf(t, filepath.Dir(r.storeDir)) != all {
		t.Fatal("viewing changed a file")
	}

	// A delivery record nobody can read.
	c := &factoryRun{stateDir: r.storeDir}
	_, version, _ := c.readCell(r.job(), d.DecisionID)
	write(t, filepath.Join(c.cellDir(r.job(), d.DecisionID), strconv.Itoa(version+1)), "{")
	if got := r.claim("ses_a"); got["status"] != "pending" {
		t.Fatal(got)
	}
	if got := r.own(d, "ses_a"); got != "unavailable" {
		t.Fatal(got)
	}
	if out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, time.Second, time.Millisecond); out.Code != "claim_failed" {
		t.Fatal(out.Code)
	}
	if after := r.gate("plan"); after != gate {
		t.Fatalf("delivery changed a gate: %+v %+v", gate, after)
	}
}

// claimHere claims in this process, so a test can set the lock and the grace.
func (r *frig) claimHere(session, job, incarnation string) deliveryResult {
	r.t.Helper()
	out, _, err := deliver(r.main, r.storeDir, []byte(request(map[string]any{"op": "claim", "session": session,
		"job": job, "incarnation": incarnation})))
	if err != nil {
		r.t.Fatal(err)
	}
	return out
}

func answeredQuestion(t *testing.T) (*frig, *decision) {
	t.Helper()
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.question("q", nil)
	r.own(d, "ses_a")
	r.answerFromBrowser("r1", d, "a", "")
	return r, d
}

// A first grant that was not sent is free at once, for a waiter or again.
func TestDeliveryFirstGrantIsGivenBack(t *testing.T) {
	r, _ := answeredQuestion(t)
	inc := r.job().Incarnation
	first := r.claimHere("ses_a", fjob, inc)
	if got := r.releaseLease("ses_a", first.DeliveryID, first.LeaseUntil); got != "released" {
		t.Fatal(got)
	}
	if got := r.claimHere("ses_a", fjob, inc); got.Status != "granted" || got.DeliveryID != first.DeliveryID {
		t.Fatalf("%+v", got)
	}
}

func TestDeliveryClaimSeesLiveWaiter(t *testing.T) {
	r, _ := answeredQuestion(t)
	if waiterState(waiterDir(r.storeDir, fjob)) == lockUnknown {
		t.Skip("no locks here")
	}
	release, err := holdWaiter(waiterDir(r.storeDir, fjob))
	if err != nil {
		t.Fatal(err)
	}
	if got := r.claimHere("ses_a", fjob, r.job().Incarnation); got.Status != "pending" {
		t.Fatalf("a waiter is live: %+v", got)
	}
	release()
	if got := r.claimHere("ses_a", fjob, r.job().Incarnation); got.Status != "granted" {
		t.Fatalf("%+v", got)
	}
}

// Not knowing whether a waiter is live is never permission.
func TestDeliveryUnknownWaiterStaysPending(t *testing.T) {
	r, _ := answeredQuestion(t)
	waiterProbe = func(string) int { return lockUnknown }
	t.Cleanup(func() { waiterProbe = waiterState })
	got := r.claimHere("ses_a", fjob, r.job().Incarnation)
	if got.Status != "pending" || got.Code != "waiter_unknown" || !strings.Contains(got.Error, "/nitm:factory start "+fjob) {
		t.Fatalf("%+v", got)
	}
	if v := r.read().Jobs[0]; v.Delivery.Receiver != "unknown" || v.Delivery.Waiter != "" {
		t.Fatalf("the app must offer resume: %+v", v.Delivery)
	}
}

// A grant nobody settled may have been sent: no waiter gets it, no release
// gives it back, and the retries end where the user can see it.
func TestDeliveryUnsettledStaysWithTheSession(t *testing.T) {
	r, d := answeredQuestion(t)
	leaseFor = 20 * time.Millisecond
	t.Cleanup(func() { leaseFor = 30 * time.Second })
	inc := r.job().Incarnation
	first := r.claimHere("ses_a", fjob, inc)
	time.Sleep(40 * time.Millisecond)
	out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 100*time.Millisecond, time.Millisecond)
	if out.Code != "delivered_elsewhere" {
		t.Fatal("waiter after a lapsed lease:", out.Code)
	}
	again := r.claimHere("ses_a", fjob, inc)
	if again.Status != "granted" || again.DeliveryID != first.DeliveryID {
		t.Fatalf("%+v", again)
	}
	if got := r.releaseLease("ses_a", again.DeliveryID, again.LeaseUntil); got != "held" {
		t.Fatal("a repeat grant was given back:", got)
	}
	grants := 1 // the second lease was released cleanly
	for range 3 * maxGrants {
		time.Sleep(25 * time.Millisecond)
		if got := r.claimHere("ses_a", fjob, inc); got.Status == "granted" {
			grants++
		} else if got.Status != "none" {
			t.Fatalf("%+v", got)
		}
	}
	if grants != maxGrants {
		t.Fatal("grants:", grants)
	}
	write(t, indexPath(r.storeDir, inc)+".sessions/s", time.Now().UTC().Format(time.RFC3339))
	if v := r.read().Jobs[0]; v.Delivery.Receiver != "unknown" || v.Delivery.Waiter != "" {
		t.Fatalf("the app must offer resume: %+v", v.Delivery)
	}
}

func TestDeliveryCleanReleasesDoNotExhaustUncertainSendBudget(t *testing.T) {
	r, d := answeredQuestion(t)
	inc := r.job().Incarnation
	for n := range maxGrants + 1 {
		got := r.claimHere("ses_a", fjob, inc)
		if got.Status != "granted" || got.DecisionID != d.DecisionID {
			t.Fatalf("claim %d after clean releases: %+v", n+1, got)
		}
		if released := r.releaseLease("ses_a", got.DeliveryID, got.LeaseUntil); released != "released" {
			t.Fatalf("release %d: %s", n+1, released)
		}
	}
}

func TestDeliveryCleanRepeatRefundsOnlyItsOwnLease(t *testing.T) {
	r, d := answeredQuestion(t)
	old := leaseFor
	leaseFor = 25 * time.Millisecond
	t.Cleanup(func() { leaseFor = old })
	j := r.job()
	first := r.claimHere("ses_a", fjob, j.Incarnation)
	time.Sleep(40 * time.Millisecond) // an earlier attempt may have sent
	next := r.claimHere("ses_a", fjob, j.Incarnation)
	if first.Status != "granted" || next.Status != "granted" || first.DeliveryID != next.DeliveryID {
		t.Fatalf("expected two leases for one message: %+v %+v", first, next)
	}
	release := func(g deliveryResult) {
		t.Helper()
		if got := r.delivery(request(map[string]any{"op": "release", "session": "ses_a",
			"deliveryID": g.DeliveryID, "leaseUntil": g.LeaseUntil})); got["status"] != "held" {
			t.Fatalf("earlier uncertain send must remain held: %v", got)
		}
	}
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	grants := func(want int) {
		t.Helper()
		if c, _, err := f.readCell(j, d.DecisionID); err != nil || c.Grants != want || c.Holder != heldBySession {
			t.Fatalf("want %d attempts and prior uncertainty: %+v %v", want, c, err)
		}
	}
	release(first)
	grants(2)
	release(next)
	release(next)
	grants(1)
}

func TestDeliveryRefusesReleaseWithoutLease(t *testing.T) {
	r, _ := answeredQuestion(t)
	j := r.job()
	first := r.claimHere("ses_a", fjob, j.Incarnation)
	r.delivery(request(map[string]any{"op": "release", "session": "ses_a", "deliveryID": first.DeliveryID, "leaseUntil": first.LeaseUntil}))
	next := r.claimHere("ses_a", fjob, j.Incarnation)
	if next.Status != "granted" {
		t.Fatal(next)
	}
	if got := r.delivery(request(map[string]any{"op": "release", "session": "ses_a", "deliveryID": first.DeliveryID})); got["code"] != "invalid_request" {
		t.Errorf("release without an exact lease was not rejected: %v", got)
	}
	if got := r.claimHere("ses_a", fjob, j.Incarnation); got.Status != "pending" {
		t.Fatalf("release without an exact lease cleared the new grant: %+v", got)
	}
}

func TestDeliveryClaimIsForOneJob(t *testing.T) {
	r, _ := answeredQuestion(t)
	r.run(map[string]any{"op": "create", "job": "other", "record": record("spec")})
	other := r.run(map[string]any{"op": "publish", "job": "other", "incarnation": r.otherJob("other").Incarnation,
		"decision": map[string]any{"kind": "question", "subjectID": "q", "prompt": "?", "selection": "one",
			"choices": []any{map[string]any{"id": "a", "label": "A"}, map[string]any{"id": "b", "label": "B"}}}}).Decision
	inc := r.otherJob("other").Incarnation
	r.delivery(request(map[string]any{"op": "own", "job": "other", "incarnation": inc, "decisionID": other.DecisionID, "session": "ses_a"}))
	data := request(map[string]any{"op": "answer", "job": "other", "incarnation": inc, "replyID": "r2",
		"decisionID": other.DecisionID, "viewedDigest": other.ContentDigest, "answer": map[string]any{"selected": []string{"a"}}})
	if _, code, err := AnswerFromBrowser(t.Context(), r.main, r.storeDir, []byte(data)); err != nil || code != contract.ExitOK {
		t.Fatal(code, err)
	}
	// The older answer belongs to the first job; the session now works on the other.
	if got := r.claimHere("ses_a", "other", inc); got.Status != "granted" || got.Job != "other" {
		t.Fatalf("%+v", got)
	}
}

func (r *frig) otherJob(id string) state.Job {
	r.t.Helper()
	j, err := r.store().GetJob(id)
	if err != nil {
		r.t.Fatal(err)
	}
	return j
}

// Addendum A: one outstanding lease per session, however many processes ask.
func TestDeliveryOneLeasePerSession(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	for n := range 2 {
		d := r.question(fmt.Sprintf("q%d", n), nil)
		r.own(d, "ses_a")
		r.answerFromBrowser(fmt.Sprintf("r%d", n), d, "a", "")
	}
	claim := request(map[string]any{"op": "claim", "session": "ses_a", "job": fjob, "incarnation": r.job().Incarnation})
	for round := range 2 {
		var started []func() map[string]any
		for range 8 {
			started = append(started, r.process(claim, "factory", "delivery"))
		}
		var ids []any
		for _, wait := range started {
			if got := wait(); got["status"] == "granted" {
				ids = append(ids, got["deliveryID"])
			} else if got["status"] != "pending" {
				t.Fatal(got)
			}
		}
		if len(ids) != 1 {
			t.Fatalf("round %d: %d grants at once", round, len(ids))
		}
		if got := r.finish("confirm", "ses_a", ids[0]); got != "confirmed" {
			t.Fatal(got)
		}
	}
}

// A harness that cannot send into a chat itself (Claude Code) only learns that an
// answer is there; the chat takes it with `factory wait`.
func TestDeliveryLookOnlyReads(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	r.own(d, "ses_a")
	look := func(session string) map[string]any {
		return r.delivery(request(map[string]any{"op": "look", "session": session, "job": fjob, "incarnation": r.job().Incarnation}))
	}
	if got := look("ses_a"); got["status"] != "pending" {
		t.Fatalf("open question: %v", got)
	}
	r.answerFromBrowser("r1", d, "approve", "")
	for range 2 {
		if got := look("ses_a"); got["status"] != "ready" || got["decisionID"] != d.DecisionID || got["job"] != fjob || got["answer"] != nil {
			t.Fatalf("answered: %v", got)
		}
	}
	if got := look("ses_b"); got["status"] == "ready" {
		t.Fatalf("another chat: %v", got)
	}
	if got := r.delivery(request(map[string]any{"op": "peek", "session": "ses_a"})); got["status"] != "no_run" {
		t.Fatalf("peek outside a run: %v", got)
	}
	// Looking took nothing: the chat still gets it, once.
	t.Setenv("CLAUDE_CODE_SESSION_ID", "ses_a")
	if got := r.process("", "factory", "wait", fjob, "--decision", d.DecisionID, "--timeout", "5s")(); got["outcome"] != "ok" {
		t.Fatalf("wait: %v", got)
	}
	if got := look("ses_a"); got["status"] == "ready" {
		t.Fatalf("taken: %v", got)
	}
}
