package engine

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// reported is a job with one session report, and the folder it is in.
func reported(t *testing.T) (r *frig, dir, report string) {
	r = newFactory(t)
	r.create("spec")
	dir = indexPath(r.storeDir, r.job().Incarnation) + ".sessions"
	report = strings.TrimPrefix(contract.Digest([]byte("ses_1")), "sha256:")
	write(t, filepath.Join(dir, report), "2026-01-01T00:00:00Z")
	return r, dir, report
}

func (r *frig) unbind() {
	r.t.Helper()
	if out, code, err := unbind(r.main, r.storeDir, fjob, true, strings.NewReader(fjob+"\n"), io.Discard); err != nil || code != contract.ExitOK {
		r.t.Fatal(out, err)
	}
	if !released(r.storeDir, r.job().Incarnation) {
		r.t.Fatal("not released")
	}
}

func TestUnbindRemovesOnlySessionReports(t *testing.T) {
	r, dir, _ := reported(t)
	r.unbind()
	if exists(dir) {
		t.Fatal("the reports are still there")
	}

	r, dir, report := reported(t)
	write(t, filepath.Join(dir, "mine.txt"), "mine")
	write(t, filepath.Join(dir, "sub", report), "mine")
	r.unbind()
	if exists(filepath.Join(dir, report)) {
		t.Fatal("the report is still there")
	}
	kept(t, filepath.Join(dir, "mine.txt"), "mine")
	kept(t, filepath.Join(dir, "sub", report), "mine")
}

func TestUnbindFollowsNoLink(t *testing.T) {
	r, dir, report := reported(t)
	outside := filepath.Join(filepath.Dir(r.main), "outside")
	write(t, filepath.Join(outside, report), "mine")
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, dir); err != nil {
		t.Skip(err)
	}
	r.unbind()
	kept(t, filepath.Join(outside, report), "mine")
	if !exists(dir) {
		t.Fatal("the link is not the engine's to remove")
	}
}

func TestUnbindLeavesAMount(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("bind mounts are Linux's")
	}
	if os.Getenv("NITM_TEST_MOUNT") == "" {
		if exec.Command("unshare", "-rm", "true").Run() != nil {
			t.Skip("no unprivileged mount namespace here")
		}
		cmd := exec.Command("unshare", "-rm", os.Args[0], "-test.run=^TestUnbindLeavesAMount$", "-test.v")
		cmd.Env = append(os.Environ(), "NITM_TEST_MOUNT=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		return
	}
	for _, at := range []string{"", "sub"} {
		r, dir, report := reported(t)
		outside, target := filepath.Join(filepath.Dir(r.main), "outside"), filepath.Join(dir, at)
		write(t, filepath.Join(outside, report), "mine")
		if err := os.MkdirAll(target, 0o700); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("mount", "--bind", outside, target).CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, out)
		}
		store, record := treeOf(t, filepath.Dir(dir)), r.job().Revision
		out, _, err := unbind(r.main, r.storeDir, fjob, true, strings.NewReader(fjob+"\n"), io.Discard)
		if err != nil || out.Code != "state_unsafe" || !strings.Contains(out.Error, target) {
			t.Errorf("%q: %+v %v", at, out, err)
		}
		if now := treeOf(t, filepath.Dir(dir)); now != store || r.job().Revision != record {
			t.Errorf("%q: changed:\n%s\nwas\n%s", at, now, store)
		}
		kept(t, filepath.Join(outside, report), "mine")
		if out, err := exec.Command("umount", target).CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, out)
		}
	}
}
