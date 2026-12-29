package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestDeployReaskIsolatesUnreadableOtherJob(t *testing.T) {
	for _, mode := range []string{"pending", "deleted-pending", "live", "unreadable-live", "unknown-hold", "saved-hold"} {
		t.Run(mode, func(t *testing.T) {
			r := newPublishJob(t, github)
			t.Setenv("OPENCODE_SESSION_ID", "ses_a")
			r.startRun()
			r.runBind("ses_a", fjob)
			r.run(map[string]any{"op": "create", "job": "other", "record": record("spec")})
			req := map[string]any{"schemaVersion": 1, "op": "ask", "job": fjob, "kind": "permission", "environment": "staging", "commit": r.head}
			got, code := r.command(req, "deploy-log")
			var d decision
			raw, _ := json.Marshal(got["decision"])
			if code != contract.ExitOK || json.Unmarshal(raw, &d) != nil || d.DecisionID == "" {
				t.Fatalf("ask A: %d %v", code, got)
			}
			r.own(&d, "ses_a")
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			if mode == "live" || mode == "unreadable-live" {
				r.answerFromBrowser("yes", &d, "deploy", "A's answer")
				if got := r.runDelivery("claim", "ses_a", "", nil); got["status"] != "granted" {
					t.Fatal(got)
				}
			} else if strings.HasSuffix(mode, "-hold") {
				r.answerFromBrowser("hold", &d, "hold", "Stop staging.")
				if mode == "saved-hold" {
					c, err := f.readConsent()
					if err != nil {
						t.Fatal(err)
					}
					if err := f.writeConsent(c); err != nil {
						t.Fatal(err)
					}
				}
			}
			jobDir := filepath.Join(r.storeDir, "jobs", fjob)
			if mode == "deleted-pending" {
				if err := f.store.DeleteJob(fjob, r.job().Revision); err != nil {
					t.Fatal(err)
				}
			} else if mode != "live" {
				entries, err := filepath.Glob(filepath.Join(jobDir, "*.json"))
				if err != nil || len(entries) == 0 {
					t.Fatalf("job revisions: %v %v", entries, err)
				}
				path := entries[len(entries)-1]
				raw, err := os.ReadFile(path)
				var envelope map[string]json.RawMessage
				if err != nil || json.Unmarshal(raw, &envelope) != nil || envelope["schemaVersion"] == nil {
					t.Fatalf("job envelope: %s %v", raw, err)
				}
				envelope["schemaVersion"] = json.RawMessage("99")
				bad, _ := json.Marshal(envelope)
				write(t, path, string(bad))
			}
			dirs := []string{jobDir, filepath.Dir(r.mirrorPath()), filepath.Dir(f.cellDir(state.Job{Incarnation: d.Incarnation}, d.DecisionID))}
			before := treeOf(t, dirs...)
			t.Setenv("OPENCODE_SESSION_ID", "ses_b")
			req["job"] = "other"
			got, code = r.command(req, "deploy-log")
			if mode == "live" {
				if code != contract.ExitWaiting || got["code"] != "answer_in_delivery" || got["choice"] != nil || got["words"] != nil {
					t.Errorf("live A must still defer B: %d %v", code, got)
				}
			} else {
				card, _ := got["decision"].(map[string]any)
				if code != contract.ExitOK || card["jobID"] != "other" || got["choice"] != "" || got["words"] != "" {
					t.Errorf("B must publish its own card without A's answer: %d %v", code, got)
				}
				status, code := r.command(nil, "autonomous", "status")
				confirmations, _ := status["confirmations"].([]any)
				staging := 0
				for _, item := range confirmations {
					if q, _ := item.(map[string]any); q["environment"] == "staging" {
						staging++
					}
				}
				if code != contract.ExitOK || staging != 1 {
					t.Errorf("status should list B's card only: %d %v", code, status)
				}
			}
			if mode == "deleted-pending" || mode == "unreadable-live" {
				c, err := f.readConsent()
				if err != nil {
					t.Fatal(err)
				}
				input := deployInput{Environment: "staging", Commit: git(t, r.main, "rev-parse", "HEAD")}
				if mode == "unreadable-live" {
					for i, a := range c.Answers {
						if a.Job == fjob {
							c.Answers[i].Choice = "deploy" // known never to have been a hold
						}
					}
				}
				c.Answers = append(c.Answers, deployAnswer{deployQuestion: deployQuestion{
					Kind: "permission", Environment: "staging"}, Commit: input.Commit, Choice: "deploy", At: time.Now()})
				if err := f.mayDeploy(context.Background(), c, input, deployCheck{intent: true}); err != nil {
					t.Errorf("a removed card or known non-hold for another commit blocked deployment: %v", err)
				}
			}
			if strings.HasSuffix(mode, "-hold") {
				c, err := f.readConsent()
				if err != nil {
					t.Fatal(err)
				}
				c.Answers = append(c.Answers, deployAnswer{deployQuestion: deployQuestion{
					Kind: "permission", Environment: "staging"}, Commit: r.head, Choice: "deploy", At: time.Now().Add(-time.Hour)})
				var failure *factoryError
				err = f.mayDeploy(context.Background(), c, deployInput{Environment: "staging", Commit: r.head}, deployCheck{intent: true, inherit: true})
				if !errors.As(err, &failure) || (mode == "unknown-hold" && !strings.Contains(err.Error(), fjob)) {
					t.Errorf("hold must block, identifying an unreadable job: %v", err)
				}
				if mode == "unknown-hold" {
					if err == nil || !strings.Contains(err.Error(), "new explicit answer") {
						t.Errorf("block should explain how to continue: %v", err)
					}
					req["choice"] = "deploy"
					req["commit"] = git(t, r.main, "rev-parse", "HEAD")
					if req["commit"] == r.head {
						t.Fatal("fixture needs a different commit for the new explicit answer")
					}
					if got, code := r.command(req, "deploy-log"); code != contract.ExitOK {
						t.Fatalf("renew permission: %d %v", code, got)
					}
					c, err = f.readConsent()
					if err != nil {
						t.Fatal(err)
					}
					if err := f.mayDeploy(context.Background(), c, deployInput{Environment: "staging", Commit: req["commit"].(string)}, deployCheck{intent: true}); err != nil {
						t.Errorf("new explicit answer did not settle the unreadable decision: %v", err)
					}
				}
			}
			if after := treeOf(t, dirs...); after != before {
				t.Error("asking on B changed A's files")
			}
		})
	}
}

func TestDeployHoldSurvivesOrdinaryCleanup(t *testing.T) {
	r := newPublishJob(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_a")
	req := map[string]any{"schemaVersion": 1, "op": "ask", "job": fjob, "kind": "permission", "environment": "staging", "commit": r.head}
	got, code := r.command(req, "deploy-log")
	var d decision
	raw, _ := json.Marshal(got["decision"])
	if code != contract.ExitOK || json.Unmarshal(raw, &d) != nil || d.DecisionID == "" {
		t.Fatalf("ask: %d %v", code, got)
	}
	r.own(&d, "ses_a")
	r.answerFromBrowser("hold", &d, "hold", "Stop staging.")
	r.run(map[string]any{"op": "resume", "decisionID": d.DecisionID})
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
	f, err := openReader(r.main, r.storeDir)
	if err != nil {
		t.Fatal(err)
	}
	p := func() consents {
		t.Helper()
		c, err := f.readConsent()
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	if c := p(); len(c.Answers) != 1 || c.Answers[0].Choice != "hold" {
		t.Fatalf("fixture hold is missing: %+v", c.Answers)
	}
	if got := r.clean(archiveAll); len(got.Done) != 1 {
		t.Fatalf("archive: %+v; plan: %+v", got, r.preview(archiveAll))
	}
	if c := p(); len(c.Answers) != 1 || c.Answers[0].Choice != "hold" {
		t.Errorf("archive lost the hold: %+v", c.Answers)
	}
	opts := pruneAll
	opts.Abandoned = true
	if got := r.clean(opts); len(got.Done) != 1 {
		t.Fatalf("prune: %+v; plan: %+v", got, r.preview(opts))
	}
	if c := p(); len(c.Answers) != 1 || c.Answers[0].Choice != "hold" {
		t.Errorf("prune lost the hold: %+v", c.Answers)
	}
}

func TestDeployResolutionDoesNotReviveEarlierGrants(t *testing.T) {
	for _, mode := range []string{"unreadable", "deleted", "restored", "active-run"} {
		t.Run(mode, func(t *testing.T) {
			r := newPublishJob(t, github)
			a, b := git(t, r.main, "rev-parse", "HEAD"), r.head
			if a == b {
				t.Fatal("fixture needs distinct commits")
			}
			if mode == "active-run" {
				r.startRun()
			}
			req := map[string]any{"schemaVersion": 1, "op": "ask", "kind": "permission", "environment": "staging", "commit": a, "choice": "deploy"}
			ask := func() map[string]any {
				t.Helper()
				out, code := r.command(req, "deploy-log")
				if code != contract.ExitOK {
					t.Fatalf("ask: %d %v", code, out)
				}
				return out
			}
			ask()
			req["commit"], req["job"] = b, fjob
			delete(req, "choice")
			var d decision
			raw, _ := json.Marshal(ask()["decision"])
			if json.Unmarshal(raw, &d) != nil || d.DecisionID == "" {
				t.Fatalf("ask B: %s", raw)
			}
			r.answerFromBrowser("hold-b", &d, "hold", "Hold staging.")
			j := r.job()
			entries, err := filepath.Glob(filepath.Join(r.storeDir, "jobs", fjob, "*.json"))
			if err != nil || len(entries) == 0 {
				t.Fatalf("job revisions: %v %v", entries, err)
			}
			path := entries[len(entries)-1]
			raw, err = os.ReadFile(path)
			var envelope map[string]json.RawMessage
			if err != nil || json.Unmarshal(raw, &envelope) != nil || envelope["schemaVersion"] == nil {
				t.Fatalf("job envelope: %s %v", raw, err)
			}
			envelope["schemaVersion"] = json.RawMessage("99")
			bad, _ := json.Marshal(envelope)
			write(t, path, string(bad))
			req["choice"] = "deploy"
			delete(req, "job")
			ask()
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "restored", "deleted":
				write(t, path, string(raw))
				if mode == "deleted" {
					if err := f.store.DeleteJob(j.ID, j.Revision); err != nil {
						t.Fatal(err)
					}
				}
			}
			allowed := func(commit string) bool {
				t.Helper()
				c, err := f.readConsent()
				if err != nil {
					t.Fatal(err)
				}
				return f.mayDeploy(context.Background(), c, deployInput{Environment: "staging", Commit: commit}, deployCheck{intent: true}) == nil
			}
			if allowed(a) || !allowed(b) {
				t.Error("earlier A must remain withdrawn and the new B must count")
			}
			req["commit"] = a
			delete(req, "choice")
			if got := ask(); got["choice"] != "" {
				t.Errorf("repeat ask returned A's withdrawn grant: %v", got)
			}
			req["choice"] = "deploy"
			ask()
			if !allowed(a) {
				t.Error("fresh permission for A did not count")
			}
		})
	}
}

func TestDeployReaskTakeoverFencesLateSettlement(t *testing.T) {
	for _, tc := range []struct{ name, session, history string }{
		{"named", "ses_new", "already received by chat ses_new"},
		{"terminal", "", "already received by the terminal"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newPublishJob(t, github)
			t.Setenv("OPENCODE_SESSION_ID", "ses_old")
			r.startRun()
			r.runBind("ses_old", fjob)
			req := map[string]any{"schemaVersion": 1, "op": "ask", "job": fjob, "kind": "permission", "environment": "staging", "commit": r.head}
			out, code := r.command(req, "deploy-log")
			var d decision
			raw, _ := json.Marshal(out["decision"])
			if code != contract.ExitOK || json.Unmarshal(raw, &d) != nil || d.DecisionID == "" {
				t.Fatalf("ask: %d %v", code, out)
			}
			r.own(&d, "ses_old")
			r.answerFromBrowser("app-yes", &d, "deploy", "Use staging.")
			grant := r.runDelivery("claim", "ses_old", "", nil)
			if grant["status"] != "granted" {
				t.Fatal(grant)
			}
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.change(r.job(), d.DecisionID, func(c *cell) bool {
				c.Until = time.Now().Add(-time.Second)
				return true
			}); err != nil {
				t.Fatal(err)
			}
			t.Setenv("OPENCODE_SESSION_ID", tc.session)
			if out, code := r.command(req, "deploy-log"); code != contract.ExitOK || out["choice"] != "deploy" {
				t.Fatalf("takeover: %d %v", code, out)
			}
			if out, _, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond); err != nil || len(out.UserInput) != 1 {
				t.Errorf("recipient cannot read recovered answer: %+v %v", out, err)
			}
			t.Setenv("OPENCODE_SESSION_ID", "ses_old")
			oldWait, _, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond)
			if err != nil || len(oldWait.UserInput) != 0 {
				t.Errorf("old recipient can still read recovered answer: %+v %v", oldWait, err)
			}
			history, code := r.command(req, "deploy-log")
			if code != contract.ExitOK || history["delivery"] != tc.history {
				t.Errorf("history credits the wrong recipient: %d %v", code, history)
			}
			if tc.session == "" {
				status, _ := r.command(nil, "autonomous", "status")
				raw, _ := json.Marshal([]any{status, oldWait, history})
				if strings.Contains(string(raw), `\u0000`) || strings.ContainsRune(string(raw), '\x00') ||
					len(oldWait.AnswersWaiting) != 1 || oldWait.AnswersWaiting[0].Session != "terminal" ||
					!strings.Contains(oldWait.Error, "terminal") {
					t.Errorf("terminal output contains an internal marker or omits its label: %s", raw)
				}
			}
			j := r.job()
			dir := f.slotDir("ses_old")
			_, slot, err := f.readVersion(dir)
			if err != nil {
				t.Fatal(err)
			}
			_, version, err := f.readCell(j, d.DecisionID)
			if err != nil {
				t.Fatal(err)
			}
			for _, op := range []string{"confirm", "release"} {
				fields := map[string]any{"deliveryID": grant["deliveryID"]}
				if op == "release" {
					fields["leaseUntil"] = grant["leaseUntil"]
				}
				if got := r.runDelivery(op, "ses_old", "", fields); got["status"] != "ended" {
					t.Errorf("late %s: %v", op, got)
				}
				if _, now, err := f.readVersion(dir); now != slot || err != nil {
					t.Errorf("late %s changed the session slot: %d -> %d, %v", op, slot, now, err)
				}
				if _, now, err := f.readCell(j, d.DecisionID); now != version || err != nil || r.job().Revision != j.Revision {
					t.Errorf("late %s changed the answer: %d -> %d, %v", op, version, now, err)
				}
			}
		})
	}
}

func TestDeployReaskWaitsForOutstandingDelivery(t *testing.T) {
	for _, mode := range []string{"lease", "waiter-gone", "waiter-replied", "picked-up", "unclaimed"} {
		t.Run(mode, func(t *testing.T) {
			r := newPublishJob(t, github)
			t.Setenv("OPENCODE_SESSION_ID", "ses_old")
			r.runBind("ses_old", fjob)
			req := map[string]any{"schemaVersion": 1, "op": "ask", "job": fjob, "kind": "permission", "environment": "staging", "commit": r.head}
			out, code := r.command(req, "deploy-log")
			var d decision
			raw, _ := json.Marshal(out["decision"])
			if code != contract.ExitOK || json.Unmarshal(raw, &d) != nil || d.DecisionID == "" {
				t.Fatalf("ask: %d %v", code, out)
			}
			r.own(&d, "ses_old")
			const words = "Use the morning window."
			r.answerFromBrowser("app-yes", &d, "deploy", words)
			var finish func()
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "lease":
				if got := r.runDelivery("claim", "ses_old", "", nil); got["status"] != "granted" {
					t.Fatal(got)
				}
				finish = func() {
					if _, err := f.change(r.job(), d.DecisionID, func(c *cell) bool {
						c.Until = time.Now().Add(-time.Second)
						return true
					}); err != nil {
						t.Fatal(err)
					}
				}
			case "picked-up":
				r.run(map[string]any{"op": "resume", "decisionID": d.DecisionID})
			case "unclaimed":
				// A waiter holds a stale snapshot but has not reserved the reply.
			default:
				if mode == "waiter-gone" {
					if err := makePrivate(f.stateDir, f.takerDir(r.job(), d.DecisionID)); err != nil {
						t.Fatal(err)
					}
					if _, err := f.change(r.job(), d.DecisionID, func(c *cell) bool {
						c.Holder, c.By, c.Open = heldByWait, newWaiter().By, true
						return true
					}); err != nil {
						t.Fatal(err)
					}
				} else {
					got, code, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, time.Second, time.Millisecond)
					if code != contract.ExitOK || err != nil || got.replied == nil {
						t.Fatalf("wait: %d %+v %v", code, got, err)
					}
					finish = sync.OnceFunc(got.replied)
					defer finish()
				}
			}
			t.Setenv("OPENCODE_SESSION_ID", "ses_new")
			if finish != nil {
				out, code = r.command(req, "deploy-log")
				if code != contract.ExitWaiting || out["choice"] != nil || out["words"] != nil ||
					!strings.Contains(fmt.Sprint(out["error"]), "being delivered to chat ses_old, ask again shortly") {
					t.Errorf("outstanding delivery was not deferred: %d %v", code, out)
				}
				finish()
			}
			out, code = r.command(req, "deploy-log")
			if code != contract.ExitOK || out["choice"] != "deploy" || out["words"] != words {
				t.Fatalf("recovery: %d %v", code, out)
			}
			if mode == "picked-up" || mode == "waiter-replied" {
				if out["delivery"] != "already received by chat ses_old" {
					t.Errorf("missing history indication: %v", out)
				}
			} else {
				if got := r.runDelivery("claim", "ses_old", "", nil); got["status"] == "granted" {
					t.Errorf("old chat can still claim the recovered answer: %v", got)
				}
				t.Setenv("OPENCODE_SESSION_ID", "ses_old")
				if mode == "unclaimed" {
					if held, err := f.takeForWait(r.job(), d, newWaiter()); err != nil || held != "sent" {
						t.Errorf("stale waiter was not fenced: %q %v", held, err)
					}
				}
				got, _, err := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond)
				if err != nil || len(got.UserInput) != 0 {
					t.Errorf("old chat can still read the recovered copy: %+v %v", got, err)
				}
				again, code := r.command(req, "deploy-log")
				if code != contract.ExitOK || again["delivery"] != "already received by chat ses_new" {
					t.Errorf("history named the wrong recipient: %d %v", code, again)
				}
			}
		})
	}
}

func TestDeployReaskRecoversOnlyTheSameCurrentAnswer(t *testing.T) {
	for _, mode := range []string{"answered", "pending", "environment", "commit", "kind", "withdrawn", "superseded", "expired", "dropped"} {
		t.Run(mode, func(t *testing.T) {
			r := newPublishJob(t, github)
			t.Setenv("OPENCODE_SESSION_ID", "ses_gone")
			base := r.deployGuide(stagingGuide)
			on := func(allow []string) {
				t.Helper()
				if out, code := r.command(map[string]any{"schemaVersion": 1, "request": "deploy staging",
					"until": time.Now().Add(time.Hour), "allow": allow}, "autonomous", "on"); code != contract.ExitOK {
					t.Fatalf("on: %d %v", code, out)
				}
			}
			on([]string{"staging"})
			req := map[string]any{"schemaVersion": 1, "op": "ask", "job": fjob, "kind": "permission", "environment": "staging", "commit": base}
			ask := func(req map[string]any) map[string]any {
				t.Helper()
				out, code := r.command(req, "deploy-log")
				if code != contract.ExitOK {
					t.Fatalf("ask: %d %v", code, out)
				}
				return out
			}
			var d decision
			raw, _ := json.Marshal(ask(req)["decision"])
			if err := json.Unmarshal(raw, &d); err != nil || d.DecisionID == "" {
				t.Fatalf("first question: %s %v", raw, err)
			}
			r.own(&d, "ses_gone")
			const words = "Use the staging window only."
			if mode != "pending" {
				r.answerFromBrowser("older-reply", &d, "deploy", words)
			}
			next := maps.Clone(req)
			if mode == "answered" || mode == "pending" {
				r.run(map[string]any{"op": "create", "job": "other", "record": record("spec")})
				next["job"] = "other" // confirmations belong to the project, not the job
			}
			f, err := openReader(r.main, r.storeDir)
			if err != nil {
				t.Fatal(err)
			}
			read := func() consents {
				t.Helper()
				c, err := f.readConsent()
				if err != nil {
					t.Fatal(err)
				}
				return c
			}
			switch mode {
			case "environment":
				next["environment"] = "production"
			case "commit":
				next["commit"] = r.head
			case "kind":
				next["kind"] = "unmerged"
			case "withdrawn":
				on(nil)
			case "superseded":
				hold := maps.Clone(req)
				hold["choice"], hold["words"] = "hold", "Wait until Monday."
				ask(hold)
			case "dropped":
				c := read()
				c.Answers = nil
				if err := f.writeConsent(c); err != nil {
					t.Fatal(err)
				}
			case "expired":
				c := read()
				c.Answers[0].At = time.Now().Add(-8 * 24 * time.Hour)
				j := r.job()
				if _, err := f.store.UpdateJob(j.ID, j.Revision, func(n *state.Job) error {
					list := readDecisions(*n)
					for i := range list {
						if list[i].DecisionID == d.DecisionID {
							list[i].Receipt.Timestamp = c.Answers[0].At.Format(time.RFC3339Nano)
						}
					}
					writeDecisions(n, list)
					return nil
				}); err != nil {
					t.Fatal(err)
				}
				if err := f.writeConsent(c); err != nil {
					t.Fatal(err)
				}
			}
			if out, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
				t.Fatalf("off: %d %v", code, out)
			}
			t.Setenv("OPENCODE_SESSION_ID", "ses_new")
			status := func() map[string]any {
				t.Helper()
				out, code := r.command(nil, "autonomous", "status")
				if code != contract.ExitOK {
					t.Fatalf("status: %d %v", code, out)
				}
				return out
			}
			if mode == "answered" {
				view := status()
				raw, _ := json.Marshal(view)
				notices, _ := view["answersWaiting"].([]any)
				var recovery bool
				for _, item := range notices {
					n, _ := item.(map[string]any)
					recovery = recovery || n["decisionID"] == d.DecisionID && n["session"] == "ses_gone" &&
						n["recovery"] == "If that chat is gone, ask the same question again from this chat."
				}
				if !recovery || strings.Contains(string(raw), words) {
					t.Errorf("status should suggest asking again without exposing the answer: %s", raw)
				}
			}
			before := read()
			out := ask(next)
			switch mode {
			case "answered":
				if out["choice"] != "deploy" || out["words"] != words || out["decision"] != nil {
					t.Errorf("already answered question was not recovered: %v", out)
				}
				view, _ := json.Marshal(status())
				if strings.Contains(string(view), d.DecisionID) {
					t.Error("recovered answer is still waiting for the old chat")
				}
				if !reflect.DeepEqual(before, read()) {
					t.Error("recovering words changed deployment consent")
				}
			case "pending":
				shown, _ := out["decision"].(map[string]any)
				if shown["decisionID"] != d.DecisionID {
					t.Fatalf("pending ask created another card: %v", out)
				}
				list := readDecisions(r.job())
				for i, q := range list {
					if q.DecisionID == d.DecisionID {
						if owner, err := f.owner(r.job(), list, i); owner != "ses_new" || err != nil {
							t.Errorf("pending question still belongs to %q: %v", owner, err)
						}
					}
				}
			case "superseded":
				if out["choice"] != "hold" || out["words"] != "Wait until Monday." {
					t.Errorf("did not return latest answer: %v", out)
				}
			default:
				if out["choice"] != "" || out["words"] != "" || out["decision"] == nil {
					t.Errorf("reused an inapplicable answer: %v", out)
				}
			}
		})
	}
}

func TestRunAnswersNewChatCanResumeOrdinaryAnswerAfterOff(t *testing.T) {
	r := newPublishJob(t, github)
	t.Setenv("OPENCODE_SESSION_ID", "ses_gone")
	r.startRun()
	r.runBind("ses_gone", fjob)
	d := r.runAsk(fjob, "ordinary", "ses_gone")
	r.answerJob(fjob, "ordinary-answer", d)
	if out, code := r.command(nil, "autonomous", "off"); code != contract.ExitOK {
		t.Fatalf("off: %d %v", code, out)
	}
	t.Setenv("OPENCODE_SESSION_ID", "ses_new")
	out := r.run(map[string]any{"op": "resume", "job": fjob, "decisionID": d.DecisionID})
	if len(out.UserInput) != 1 || out.UserInput[0].DecisionID != d.DecisionID {
		t.Fatalf("new chat could not resume the job's ordinary answer: %+v", out)
	}
}
