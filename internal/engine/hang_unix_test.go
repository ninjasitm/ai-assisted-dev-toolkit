//go:build linux || darwin

package engine

// Nothing a repository or the private state holds may make a gate hang.

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// within fails when call has not returned in time.
func within(t *testing.T, limit time.Duration, call func()) {
	t.Helper()
	done := make(chan struct{})
	go func() { defer close(done); call() }()
	select {
	case <-done:
	case <-time.After(limit):
		t.Fatal("hung")
	}
}

func fifo(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(path)
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	// Let a reader that is stuck finish, so the test run can.
	t.Cleanup(func() {
		if f, err := os.OpenFile(path, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			f.Close()
		}
	})
}

func TestGitDoesNotWaitForAGrandchild(t *testing.T) {
	bin := t.TempDir()
	// git exits, and something it started keeps the output open.
	script := `#!/bin/sh
printf partial
(
  until [ -f "$NITM_STUB_RELEASE" ]; do sleep .02; done
  if (trap '' PIPE; printf late) 2>/dev/null; then
    echo open > "$NITM_STUB_RESULT"
  else
    echo closed > "$NITM_STUB_RESULT"
  fi
) &
echo $! > "$NITM_STUB_PID"
exit "$NITM_STUB_STATUS"
`
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	for _, tt := range []struct {
		name, reason string
		limit        time.Duration
		timeout      time.Duration
		status       string
	}{
		{"pipe grace", "output pipe stayed open", 4 * time.Second, commandGitTimeout, "0"},
		{"nonzero pipe grace", "output pipe stayed open", 4 * time.Second, commandGitTimeout, "1"},
		{"short read", "deadline exceeded", time.Second, gitTimeout, "0"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			pidfile, release, result := filepath.Join(dir, "pid"), filepath.Join(dir, "release"), filepath.Join(dir, "result")
			t.Setenv("NITM_STUB_PID", pidfile)
			t.Setenv("NITM_STUB_RELEASE", release)
			t.Setenv("NITM_STUB_RESULT", result)
			t.Setenv("NITM_STUB_STATUS", tt.status)
			t.Cleanup(func() {
				if _, err := os.Stat(result); err == nil {
					return
				}
				if data, err := os.ReadFile(pidfile); err == nil {
					if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && pid > 0 {
						_ = syscall.Kill(pid, syscall.SIGKILL)
					}
				}
			})
			repo := gitRepo{GitDir: bin, Common: bin, check: &gitCheck{ctx: t.Context(), timeout: tt.timeout}}
			within(t, tt.limit, func() {
				if out, err := repo.git("rev-parse", "HEAD"); !errors.Is(err, ErrGitUnavailable) ||
					!strings.Contains(err.Error(), tt.reason) || out != "" {
					t.Errorf("want unavailable Git (%s), got %q, %v", tt.reason, out, err)
				}
			})
			write(t, release, "")
			for until := time.Now().Add(time.Second); ; {
				if data, err := os.ReadFile(result); err == nil && len(data) > 0 {
					if strings.TrimSpace(string(data)) != "closed" {
						t.Fatalf("descendant could still write to the pipe: %q", data)
					}
					break
				}
				if time.Now().After(until) {
					t.Fatal("descendant did not report the pipe state")
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

func TestGitDrainsOutputAfterExit(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte("#!/bin/sh\nprintf first; (sleep .3; printf last) &\nexit \"$NITM_STUB_STATUS\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	for _, status := range []int{0, 1} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			t.Setenv("NITM_STUB_STATUS", strconv.Itoa(status))
			repo := gitRepo{GitDir: bin, Common: bin, check: &gitCheck{ctx: t.Context(), timeout: commandGitTimeout}}
			out, err := repo.output("rev-parse", "HEAD")
			var exit *exec.ExitError
			if string(out) != "firstlast" || (status == 0 && err != nil) ||
				(status != 0 && (!errors.As(err, &exit) || exit.ExitCode() != status)) {
				t.Fatalf("wanted complete output and exit %d, got %q, %v", status, out, err)
			}
		})
	}
}

func TestGitHeadUnavailable(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	repo := gitRepo{GitDir: bin, Common: bin}
	if _, err := repo.head(); !errors.Is(err, ErrGitUnavailable) || !strings.Contains(err.Error(), "Git executable not found") {
		t.Fatalf("missing Git was reported as missing HEAD: %v", err)
	}
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte("#!/bin/sh\nexec /bin/sleep 3\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	within(t, 2*time.Second, func() {
		if _, err := repo.head(); !errors.Is(err, ErrGitUnavailable) || !strings.Contains(err.Error(), "deadline exceeded") {
			t.Errorf("slow Git was reported as missing HEAD: %v", err)
		}
	})
}

func TestCompletionReportsGitSignalWithoutOutput(t *testing.T) {
	r := newFactory(t)
	_, ev := r.built()
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte("#!/bin/sh\nprintf 'secret-stdout'\nprintf 'secret-stderr' >&2\nkill -TERM $$\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	before := r.job().Revision
	out, code := r.as(r.main, r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	if code != contract.ExitWaiting || out.Code != "git_unavailable" ||
		!strings.Contains(out.Error, "terminated by a signal") || strings.Contains(out.Error, "secret-") ||
		strings.Contains(out.Error, bin) || r.job().Revision != before {
		t.Fatalf("expected a sanitized Git signal and unchanged record: exit %d, %+v", code, out)
	}
}

func TestPublishAcceptanceWithSlowGit(t *testing.T) {
	r := newFactory(t)
	r.mergedJob()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	script := `#!/bin/sh
case " $* " in
  *" ls-tree "*" docs/f/qa.md ")
    if [ "$NITM_GIT_FAULT" = unavailable ]; then exit 126; fi
    sleep .8 ;;
esac
exec "$NITM_REAL_GIT" "$@"
`
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NITM_REAL_GIT", realGit)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	j := r.job()
	req := map[string]any{"op": "publish", "incarnation": j.Incarnation, "decision": map[string]any{"kind": "acceptance"}}
	t.Setenv("NITM_GIT_FAULT", "unavailable")
	out, code := r.as(r.main, req)
	if code != contract.ExitWaiting || out.Code != "git_unavailable" || !strings.Contains(out.Error, "exit 126") ||
		out.Decision != nil || r.job().Revision != j.Revision {
		t.Fatalf("unavailable Git must leave acceptance unpublished: exit %d %+v", code, out)
	}
	t.Setenv("NITM_GIT_FAULT", "")
	out, code = r.as(r.main, req)
	if code != contract.ExitOK || out.Decision == nil {
		t.Fatalf("Git should have time to read the committed QA file: exit %d %+v", code, out)
	}
}

func TestReadFactoryRetriesWithoutWaitingForSlowGit(t *testing.T) {
	r := newFactory(t)
	r.complete()
	r.publish("approval")
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte("#!/bin/sh\nexec /bin/sleep 3\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	within(t, 2*time.Second, func() {
		view, err := ReadFactory(r.main, r.storeDir)
		if !errors.Is(err, ErrGitUnavailable) || len(view.Jobs) != 0 {
			t.Errorf("view did not return a retryable Git error: %v %+v", err, view)
		}
	})
}

func TestCleanupKeepsJobWhenGitCannotCheckItsBranch(t *testing.T) {
	r := newFactory(t)
	r.mergedJob()
	r.answerFromBrowser("r1", r.publish("acceptance"), answerChanges, "a note")
	plan := r.preview(pruneAll)
	if len(plan.Jobs) != 1 {
		t.Fatalf("expected cleanup to offer the job: %+v", plan)
	}
	j := r.job()
	t.Setenv("PATH", t.TempDir())
	out, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, pruneAll, plan.Digest)
	if !errors.Is(err, ErrGitUnavailable) || len(out.Done) != 0 || r.job().Revision != j.Revision {
		t.Fatalf("no Git answer must leave the job alone: %+v %v", out, err)
	}
	if _, err := os.Stat(filepath.Join(r.main, "factory", "jobs", fjob, "job.json")); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupAutoArchiveWithSlowerGit(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("merged", "merged")
	later(t, 8*24*time.Hour)
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	script := `#!/bin/sh
case " $* " in
  *" worktree list "*)
    if [ ! -f "$NITM_GIT_ONCE" ]; then : > "$NITM_GIT_ONCE"; sleep .8; fi ;;
esac
exec "$NITM_REAL_GIT" "$@"
`
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NITM_REAL_GIT", realGit)
	t.Setenv("NITM_GIT_ONCE", filepath.Join(bin, "once"))
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	AutoArchive(context.Background(), r.main, r.storeDir)
	if _, err := os.Stat(filepath.Join(r.main, "factory", "archive", "merged", "job.json")); err != nil {
		t.Fatal(err)
	}
}

func TestGateAllowsDeployWithSlowGit(t *testing.T) {
	r := newFactory(t)
	_, merge := r.previewed("| DEFAULT_BRANCH | main |", localSettings,
		`| PREVIEW_MERGE | {"stack": {"url": "http://localhost:1"}, "deployAgent": "deploy-preview"} |`)
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	hits := filepath.Join(bin, "hits")
	script := `#!/bin/sh
case " $* " in
  *" status --porcelain --untracked-files=no "*)
    printf 'hit\n' >> "$NITM_SLOW_GIT_HITS" && sleep .8 || exit 126 ;;
esac
exec "$NITM_REAL_GIT" "$@"
`
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NITM_REAL_GIT", realGit)
	t.Setenv("NITM_SLOW_GIT_HITS", hits)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	got := r.gate("deploy", "agent:deploy-preview", merge)
	if data, err := os.ReadFile(hits); err != nil || string(data) != "hit\n" {
		t.Errorf("want one slow Git status read, got %q, %v", data, err)
	}
	allow(t, got)
}

func TestGateAndWaitReportSlowGitAsRetryable(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("approval")
	req := []byte(request(map[string]any{"sessionID": "ses_1", "job": fjob,
		"incarnation": r.job().Incarnation, "action": "complete", "paths": []string{}}))
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte("#!/bin/sh\nexec /bin/sleep 3\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	if got, code := gateWithGitTimeout(r.wt, r.storeDir, req, gitTimeout); code != contract.ExitFailure || got.Decision != gateError || !strings.Contains(got.Next, "deadline exceeded") {
		t.Errorf("gate should ask for a retry: exit %d %+v", code, got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	out, code, err := waitFor(ctx, r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond)
	if err != nil || code != contract.ExitWaiting || out.Code != "git_unavailable" || out.DecisionID != d.DecisionID {
		t.Errorf("wait should keep the same decision pending for retry: exit %d %+v %v", code, out, err)
	}
}

func TestPointerFilesMustBeSmallRegularFiles(t *testing.T) {
	for _, name := range []string{"commondir", "gitdir"} {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t)
			repo, err := findRepo(r.wt)
			if err != nil {
				t.Fatal(err)
			}
			fifo(t, filepath.Join(repo.GitDir, name))
			within(t, 2*time.Second, func() {
				if _, err := findRepo(r.wt); err == nil {
					t.Error("a pipe was accepted")
				}
			})
		})
	}
	r := newFactory(t)
	repo, _ := findRepo(r.wt)
	long := repo.Common + strings.Repeat("\n", 1<<16)
	write(t, filepath.Join(repo.GitDir, "commondir"), long)
	if _, err := findRepo(r.wt); err == nil {
		t.Fatal("an oversized pointer was accepted")
	}
}

func TestPrivateStatePipesDoNotHang(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	j := r.job()
	f := &factoryRun{stateDir: r.storeDir}

	fifo(t, filepath.Join(indexPath(r.storeDir, j.Incarnation)+".sessions", "s"))
	within(t, 2*time.Second, func() { f.receiver(j) })

	fifo(t, filepath.Join(f.cellDir(j, d.DecisionID), "1"))
	within(t, 2*time.Second, func() {
		if _, _, err := f.readCell(j, d.DecisionID); err == nil {
			t.Error("a pipe was a delivery record")
		}
	})
	if err := os.RemoveAll(f.cellDir(j, d.DecisionID)); err != nil {
		t.Fatal(err)
	}
	fifo(t, f.cellDir(j, d.DecisionID))
	within(t, 2*time.Second, func() {
		if _, _, err := f.readCell(j, d.DecisionID); err == nil {
			t.Error("a pipe was a delivery directory")
		}
	})

	// The owner of an incarnation whose job is gone.
	fifo(t, indexPath(r.storeDir, "lost"))
	within(t, 2*time.Second, func() {
		gate(r.main, r.storeDir, []byte(request(map[string]any{"sessionID": "s", "job": "002-lost", "incarnation": "lost",
			"action": "build", "paths": []string{}})))
	})

	dir := filepath.Join(t.TempDir(), "job")
	fifo(t, dir)
	within(t, 2*time.Second, func() {
		if waiterState(dir) != lockUnknown {
			t.Error("a pipe was lockable")
		}
		if _, err := holdWaiter(dir); err == nil {
			t.Error("a pipe was locked for a waiter")
		}
	})
}
