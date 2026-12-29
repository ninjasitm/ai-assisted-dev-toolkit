package engine

// An in-place job is merged from the default branch, so the gate the bound
// hook asks there must read the approved commit, not that checkout's files.

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// boundHook returns the OpenCode plugin's interceptor for a session bound to
// the job, asking a built engine about one shell command in the main checkout.
func boundHook(t *testing.T, r *frig) func(command string) string {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil || runtime.GOOS != "linux" {
		t.Skip("needs node and the default Linux state location")
	}
	bin := filepath.Join(t.TempDir(), "nitm")
	if out, err := exec.Command("go", "build", "-o", bin, "../../cmd/nitm").CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	adapter, err := filepath.Abs("../../bin/runtime-v7/opencode-adapter.mjs")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	if r.storeDir, err = factoryStateDir(gitRepo{Checkout: r.main, Main: r.main, Common: filepath.Join(r.main, ".git")}, ""); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(t.TempDir(), "ask.mjs")
	write(t, script, `
`+boundSession(adapter)+`const interceptor = createInterceptor({ sessions, directory, engine: async () => ({ file: engine }), timeoutMs: 5000 })
try {
  await interceptor.before({ tool: "shell", sessionID: "ses_1", input: { command: process.env.COMMAND } })
  console.log("allowed")
} catch (error) {
  console.log(error.message)
}
`)
	return func(command string) string {
		t.Helper()
		r.boundTo("ses_1", fjob)
		cmd := exec.Command(node, script, bin, r.main, fjob, r.job().Incarnation)
		cmd.Env = append(os.Environ(), "COMMAND="+command)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
}

// inPlace takes a job built on its branch in the main checkout up to
// completion. unsaved is a Spec confirmed but never committed.
func inPlace(t *testing.T, r *frig, unsaved bool, settings ...string) (head string) {
	t.Helper()
	git(t, r.main, "worktree", "remove", "--force", r.wt)
	git(t, r.main, "switch", "-q", "factory/"+fjob)
	// The branch's documents differ from the default branch's.
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	git(t, r.main, "commit", "-qam", "docs")
	if unsaved {
		write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v3, never committed\n")
	}
	rec := record("awaiting-spec")
	rec["worktree"] = false
	r.run(map[string]any{"op": "create", "record": rec})
	r.approve("s1", "spec_confirmation")
	r.set(map[string]any{"stage": "awaiting-plan"})
	r.approve("p1", "plan_confirmation")
	r.approach("PASS", 1)
	r.set(map[string]any{"stage": "build", "branch": "factory/" + fjob})
	write(t, filepath.Join(r.main, "report.txt"), "ok\n")
	write(t, filepath.Join(r.main, "work.txt"), "work\n")
	git(t, r.main, "add", "report.txt", "work.txt")
	git(t, r.main, "commit", "-qm", "work")
	head = git(t, r.main, "rev-parse", "HEAD")
	r.reviewFiles("code", "security")
	r.set(map[string]any{"stage": "awaiting-human", "reviewedSha": head, "round": 1,
		"lenses": []string{"code", "security"}, "reviews": map[string]any{"code": "PASS", "security": "PASS"}})
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), head)
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	r.settings(settings...)
	return head
}

// away switches the main checkout off the job branch, keeping nothing unsaved.
func away(t *testing.T, r *frig) {
	t.Helper()
	git(t, r.main, "checkout", "-q", "--", "docs")
	git(t, r.main, "switch", "-q", "main")
}

// moved adds a commit to the job branch without checking it out.
func moved(t *testing.T, r *frig, head string) {
	t.Helper()
	next := git(t, r.main, "commit-tree", "-p", head, "-m", "later", head+"^{tree}")
	git(t, r.main, "update-ref", "refs/heads/factory/"+fjob, next)
}

func TestInPlaceMergeThroughTheBoundHook(t *testing.T) {
	r := newFactory(t)
	hook := boundHook(t, r)
	head := inPlace(t, r, false, "| DEFAULT_BRANCH | main |", localSettings)
	r.approve("a1", "approval")
	away(t, r)
	merge := "git merge --no-ff --no-overwrite-ignore " + head + " -m merge"
	if got := hook(merge); got != "allowed" {
		t.Fatal(got)
	}
	git(t, r.main, "branch", "other", head+"^")
	if got := hook("git merge --no-ff other"); got == "allowed" {
		t.Fatal("another source merged")
	}
	moved(t, r, head)
	for _, command := range []string{merge, "git merge --no-ff factory/" + fjob} {
		if got := hook(command); got == "allowed" {
			t.Fatal("a moved branch merged: " + command)
		}
	}
}

func TestInPlaceUncommittedConfirmedDocumentIsRefused(t *testing.T) {
	r := newFactory(t)
	hook := boundHook(t, r)
	head := inPlace(t, r, true, "| DEFAULT_BRANCH | main |", localSettings)
	r.approve("a1", "approval")
	away(t, r)
	if got := hook("git merge --no-ff " + head); !strings.Contains(got, "Confirm the current Spec") {
		t.Fatal("the commit holds another Spec than the confirmed one: " + got)
	}
}

func TestInPlacePreviewMergeThroughTheBoundHook(t *testing.T) {
	r := newFactory(t)
	hook := boundHook(t, r)
	head := inPlace(t, r, false, previewSetting()...)
	r.approverOK()
	r.set(map[string]any{"stage": "needs-human", "substate": "preview", "previewStep": "merge", "previewJobSha": head})
	away(t, r)
	merge := "git merge --no-ff --no-overwrite-ignore " + head + " -m preview"
	if got := hook(merge); got != "allowed" {
		t.Fatal(got)
	}
	git(t, r.main, "merge", "-q", "--no-ff", "-m", "preview", head)
	r.set(map[string]any{"previewStep": "deploy", "previewCommit": git(t, r.main, "rev-parse", "HEAD")})
	if got := hook("make up"); got != "allowed" {
		t.Fatal(got)
	}
	moved(t, r, head)
	if got := hook("make up"); got == "allowed" {
		t.Fatal("deployed after the branch moved")
	}
}

func TestInPlaceMergedJobIsRecordedAndAccepted(t *testing.T) {
	r := newFactory(t)
	head := inPlace(t, r, false, "| DEFAULT_BRANCH | main |", localSettings)
	r.approve("a1", "approval")
	away(t, r)
	git(t, r.main, "merge", "-q", "--no-ff", "-m", "merge", head)
	r.set(map[string]any{"stage": "merged", "merge": map[string]any{"mode": "local", "commit": git(t, r.main, "rev-parse", "HEAD")}})
	git(t, r.main, "branch", "-qd", "factory/"+fjob)
	expect(t, r.reply("a2", r.publish("acceptance"), "accept", ""), "recorded", "")
}
