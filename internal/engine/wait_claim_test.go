package engine

// One text goes to one waiter: its own retry gets it again, another never does.

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// waiterIs makes this process, and those it starts, waits of one agent session.
// "" is a harness that names none.
func waiterIs(t *testing.T, session string) {
	t.Helper()
	for _, name := range sessionVariables {
		t.Setenv(name, "")
	}
	t.Setenv(sessionVariables[0], session)
}

func (r *frig) waitProcess(decisionID string) func() map[string]any {
	r.t.Helper()
	return r.process("", "factory", "wait", fjob, "--decision", decisionID, "--timeout", "20s", "--interval", "5ms")
}

// covered waits until n processes hold the lock of the decision's waiters.
func (r *frig) covered(d *decision) {
	r.t.Helper()
	f := &factoryRun{stateDir: r.storeDir}
	for n := 0; !waiterHeld(f.cellDir(r.job(), d.DecisionID)); n++ {
		if n > 1000 {
			r.t.Fatal("no waiter appeared")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// Agents that wait at the same time, each a process: one of them gets the text.
func TestWaitGivesOneTextToOneAgent(t *testing.T) {
	if waiterState(t.TempDir()) == lockUnknown {
		t.Skip("no locks here")
	}
	for _, text := range []string{"repair", "answer"} {
		for name, sessions := range map[string][]string{
			"two sessions":    {"ses_1", "ses_2", "ses_3", "ses_4"},
			"one session":     {"ses_1", "ses_1", "ses_1", "ses_1"},
			"unnamed session": {"", "", "", ""},
		} {
			t.Run(text+" "+name, func(t *testing.T) {
				r, d := blockedSpec(t)
				if text == "answer" {
					r.set(map[string]any{"stage": "awaiting-spec"})
				}
				var waits []func() map[string]any
				for _, s := range sessions {
					waiterIs(t, s)
					waits = append(waits, r.waitProcess(d.DecisionID))
				}
				r.covered(d)
				time.Sleep(700 * time.Millisecond) // until every one of them watches
				if text == "answer" {
					r.answerFromBrowser("a1", d, "approve", "")
				} else {
					r.told("c1")
				}
				got, id := []string{}, ""
				for n, wait := range waits {
					switch out := wait(); out["code"] {
					case "answered":
						got, id = append(got, sessions[n]), out["decisionID"].(string)
					case "delivered_elsewhere":
						if out["userInput"] != nil {
							t.Errorf("the text went along: %v", out)
						}
					default:
						t.Errorf("%v", out)
					}
				}
				if len(got) != 1 {
					t.Fatalf("%d agents got one text", len(got))
				}
				// Its reply was lost and it asks again, from a new process.
				again := func(session, want string) {
					t.Helper()
					waiterIs(t, session)
					if out := r.waitProcess(d.DecisionID)(); out["code"] != want || (want == "answered" && out["decisionID"] != id) {
						t.Errorf("%q: %v", session, out)
					}
				}
				again("ses_other", "delivered_elsewhere")
				again("", "delivered_elsewhere")
				if got[0] != "" {
					again(got[0], "answered")
					again(got[0], "answered")
				}
				// Refused or not, resume always reads it.
				if out := r.run(map[string]any{"op": "resume"}); len(out.UserInput) != 1 || out.UserInput[0].DecisionID != id {
					t.Fatalf("%+v", out.UserInput)
				}
			})
		}
	}
}

// Whoever has the answer may resume before another wait looks again.
func TestWaitDoesNotGetWhatAnotherAlreadyPickedUp(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	waiterIs(t, "ses_2")
	done := make(chan factoryResult, 1)
	go func() {
		out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 20*time.Second, 1500*time.Millisecond)
		done <- out
	}()
	r.covered(d)
	time.Sleep(200 * time.Millisecond)
	r.answerFromBrowser("a1", d, "approve", "")
	waiterIs(t, "ses_1")
	if out := r.waitProcess(d.DecisionID)(); out["code"] != "answered" {
		t.Fatal(out)
	}
	r.run(map[string]any{"op": "resume"})
	if out := result(t, done); out.Code != "delivered_elsewhere" || len(out.UserInput) != 0 {
		t.Fatalf("%+v", out)
	}
}

// Only a waiter for the decision itself makes its notice deliverable.
func TestNoticeIsDeliverableOnlyToItsOwnWaiter(t *testing.T) {
	r, d := blockedSpec(t)
	q := r.question("q1", nil)
	ctx, stop := context.WithCancel(context.Background())
	other := r.waiting(ctx, q.DecisionID, 20*time.Second)
	if n := r.theBlocked().Notice; n.Deliverable {
		t.Errorf("a waiter for another decision: %+v", n)
	}
	if n := r.read().Jobs[0]; n.Delivery.Receiver != "waiting" {
		t.Errorf("%+v", n.Delivery)
	}
	own := r.waiting(ctx, d.DecisionID, 20*time.Second)
	r.covered(d)
	if n := r.theBlocked().Notice; !n.Deliverable {
		t.Errorf("its own waiter: %+v", n)
	}
	b := r.told("c1")
	if out := result(t, own); out.Code != "answered" || out.UserInput[0].Feedback != b.Repair {
		t.Errorf("%+v", out)
	}
	if n := r.theBlocked().Notice; n.Deliverable || n.Status != "sent" {
		t.Errorf("its waiter is gone: %+v", n)
	}
	stop()
	result(t, other)
	// Read, so the next wait is for the decisions: for all of them.
	r.run(map[string]any{"op": "resume"})
	ctx, stop = context.WithCancel(context.Background())
	all := r.waiting(ctx, "", 20*time.Second)
	if n := r.theBlocked().Notice; !n.Deliverable {
		t.Errorf("a waiter for all: %+v", n)
	}
	stop()
	result(t, all)
}

// A wait that read its job before it was deleted leaves nothing of it behind.
func TestWaitForADeletedJobLeavesNothing(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	f := &factoryRun{stateDir: r.storeDir, store: r.store()}
	j := r.job()
	if err := os.RemoveAll(waiterDir(r.storeDir, fjob)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.holdDecision(j, d.DecisionID); !over(err) {
		t.Fatal(err)
	}
	if _, err := os.Stat(f.cellDir(j, d.DecisionID)); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

// A wait that died right after its claim: its session's retries get the text,
// one at a time, however close together they run and whenever one dies again.
func TestWaitCrashGivesTheTextToOneRetry(t *testing.T) {
	if waiterState(t.TempDir()) == lockUnknown {
		t.Skip("no locks here")
	}
	for _, text := range []string{"repair", "answer"} {
		t.Run(text, func(t *testing.T) {
			r, d := blockedSpec(t)
			if text == "answer" {
				r.set(map[string]any{"stage": "awaiting-spec"})
				r.answerFromBrowser("a1", d, "approve", "")
			} else {
				r.told("c1")
			}
			waiterIs(t, "ses_1")
			// start runs a wait whose reply nobody reads.
			start := func(claimed string) *exec.Cmd {
				t.Helper()
				cmd := exec.Command(os.Args[0], "factory", "wait", fjob, "--decision", d.DecisionID, "--timeout", "20s",
					"--interval", "5ms", "--root", r.main, "--state", r.storeDir)
				cmd.Env = append(os.Environ(), "NITM_HELPER=1", "NITM_CLAIMED="+claimed)
				if err := cmd.Start(); err != nil {
					t.Fatal(err)
				}
				return cmd
			}
			appears := func(p string) {
				t.Helper()
				for n := 0; !exists(p); n++ {
					if n > 2000 {
						t.Fatal("nobody claimed it")
					}
					time.Sleep(5 * time.Millisecond)
				}
			}
			one := func(when string, outs ...map[string]any) {
				t.Helper()
				got := 0
				for _, out := range outs {
					switch out["code"] {
					case "answered":
						got++
					case "delivered_elsewhere":
						if out["userInput"] != nil {
							t.Errorf("%s: the text went along: %v", when, out)
						}
					default:
						t.Errorf("%s: %v", when, out)
					}
				}
				if got != 1 {
					t.Errorf("%s: %d waits got one text", when, got)
				}
			}
			if _ = start("die").Wait(); t.Failed() {
				return
			}

			// Two retries started together; the first to claim is slow to reply.
			hold := filepath.Join(t.TempDir(), "go")
			t.Setenv("NITM_CLAIMED", hold)
			a, b := r.waitProcess(d.DecisionID), r.waitProcess(d.DecisionID)
			appears(hold + ".held")
			time.Sleep(500 * time.Millisecond) // the other one looks as well
			write(t, hold, "")
			one("together", a(), b())

			// One that starts between another's claim and its reply.
			hold = filepath.Join(t.TempDir(), "go")
			t.Setenv("NITM_CLAIMED", hold)
			a = r.waitProcess(d.DecisionID)
			appears(hold + ".held")
			t.Setenv("NITM_CLAIMED", "")
			b = r.waitProcess(d.DecisionID)
			time.Sleep(500 * time.Millisecond)
			write(t, hold, "")
			one("one after the other", a(), b())

			// The same, but the first is killed: the one that waits gets it.
			hold = filepath.Join(t.TempDir(), "go")
			dying := start(hold)
			appears(hold + ".held")
			b = r.waitProcess(d.DecisionID)
			time.Sleep(500 * time.Millisecond)
			_ = dying.Process.Kill()
			_ = dying.Wait()
			one("killed", b())

			// Another crash, and a retry after it: at once.
			_ = start("die").Wait()
			one("after a crash", r.waitProcess(d.DecisionID)())
			waiterIs(t, "ses_2")
			if out := r.waitProcess(d.DecisionID)(); out["code"] != "delivered_elsewhere" {
				t.Errorf("another session: %v", out)
			}
		})
	}
}
