package engine

// Nothing is written, moved or deleted while something is mounted inside the
// store: os.Root stops links, not mounts.

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// mounting runs the test again where it may mount, and reports whether this is
// that run.
func mounting(t *testing.T) bool {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("bind mounts are Linux's")
	}
	if os.Getenv("NITM_TEST_MOUNT") != "" {
		return true
	}
	if out, err := exec.Command("unshare", "-rm", "true").CombinedOutput(); err != nil {
		t.Skipf("no unprivileged user and mount namespace here: %v %s", err, out)
	}
	cmd := exec.Command("unshare", "-rm", os.Args[0], "-test.run=^"+t.Name()+"$", "-test.v", "-test.timeout=20m")
	cmd.Env = append(os.Environ(), "NITM_TEST_MOUNT=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	return false
}

func mount(t *testing.T, source, target string) (unmount func()) {
	t.Helper()
	if out, err := exec.Command("mount", "--bind", source, target).CombinedOutput(); err != nil {
		t.Fatalf("mount: %v %s", err, out)
	}
	done := false
	unmount = func() {
		if !done {
			done = true
			if out, err := exec.Command("umount", target).CombinedOutput(); err != nil {
				t.Errorf("umount: %v %s", err, out)
			}
		}
	}
	t.Cleanup(unmount)
	return unmount
}

// mountOver copies dir elsewhere, with a file of the user's, and mounts that.
func mountOver(t *testing.T, dir, elsewhere string) (unmount func(), before string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(elsewhere, os.DirFS(dir)); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(elsewhere, "mine.txt"), "mine")
	return mount(t, elsewhere, dir), treeOf(t, elsewhere)
}

func TestNothingIsWrittenThroughAMount(t *testing.T) {
	if !mounting(t) {
		return
	}
	for name, run := range privateWriters {
		for _, level := range []string{"index", "sessions", "delivery", "bound", "jobs", "retired", "a b\tc\\d", "one job", "checkout"} {
			t.Run(name+" "+level, func(t *testing.T) {
				r, incarnation := reportingJob(t)
				dir := r.storeFolders(incarnation)[level]
				switch level {
				case "a b\tc\\d": // written in octal by the system
					dir = filepath.Join(r.storeDir, level)
				case "one job":
					dir = filepath.Join(r.storeDir, "jobs", fjob)
				case "checkout":
					if name != "resume" {
						t.Skip("does not write there")
					}
					dir = filepath.Join(r.main, "factory", "jobs", fjob)
				}
				elsewhere := filepath.Join(filepath.Dir(r.main), "elsewhere")
				record := r.job().Revision
				unmount, before := mountOver(t, dir, elsewhere)
				code, text := run(r, incarnation)
				if now := treeOf(t, elsewhere); now != before {
					t.Errorf("changed:\n%s\nwas\n%s", now, before)
				}
				if (code != "state_unsafe" && name != "bind") || code == "" || !strings.Contains(text, "umount") || !(strings.Contains(text, dir) || strings.Contains(text, `a b\tc\\d`)) {
					t.Errorf("%s: %s", code, text)
				}
				unmount()
				if r.job().Revision != record {
					t.Error("the job was changed")
				}
				if code, text := run(r, incarnation); code != "" {
					t.Error("after unmounting:", code, text)
				}
			})
		}
	}
	t.Run("wait", func(t *testing.T) {
		r := newFactory(t)
		r.create("awaiting-spec")
		d := r.publish("spec_confirmation")
		unmount, before := mountOver(t, r.storeDir+".delivery", filepath.Join(filepath.Dir(r.main), "elsewhere"))
		out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 50*time.Millisecond, time.Millisecond)
		if out.Code != "state_unsafe" || treeOf(t, filepath.Join(filepath.Dir(r.main), "elsewhere")) != before {
			t.Errorf("%+v", out)
		}
		unmount()
	})
}

// The reviewer's: a prune stopped at "record", then somebody else's folder at
// pruning/, with a file that reads as this engine's journal.
func TestFinishingAnEarlierPruneSeesAMount(t *testing.T) {
	if !mounting(t) {
		return
	}
	r := acceptedJob(t)
	incarnation := r.job().Incarnation
	cleanupStep = func(s string) error {
		if s == "record" {
			return os.ErrDeadlineExceeded
		}
		return nil
	}
	r.clean(pruneAll)
	cleanupStep = func(string) error { return nil }
	pruning := r.storeFolders(incarnation)["pruning"]
	elsewhere := filepath.Join(filepath.Dir(r.main), "elsewhere")
	unmount, before := mountOver(t, pruning, elsewhere)
	if _, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, pruneAll, r.preview(pruneAll).Digest); err == nil || !strings.Contains(err.Error(), pruning) {
		t.Error(err)
	}
	if now := treeOf(t, elsewhere); now != before {
		t.Errorf("changed:\n%s\nwas\n%s", now, before)
	}
	unmount()
	r.clean(pruneAll)
	if !absentPrivate(r.storeDir, (&factoryRun{stateDir: r.storeDir}).journalPath(incarnation, "record")) {
		t.Error("not finished after unmounting")
	}
}

func TestCleanupSeesAMountInTheStore(t *testing.T) {
	if !mounting(t) {
		return
	}
	for _, level := range []string{"index", "sessions", "delivery", "job delivery", "pruning", "retired", "jobs"} {
		for _, o := range []CleanupOptions{archiveAll, pruneAll} {
			r := acceptedJob(t)
			dir := r.storeFolders(r.job().Incarnation)[level]
			elsewhere := filepath.Join(filepath.Dir(r.main), "elsewhere")
			unmount, before := mountOver(t, dir, elsewhere)
			reply, _, _ := cleanupCommand(context.Background(), r.main, r.storeDir, []byte(request(map[string]any{"action": o.Action, "all": o.All, "abandoned": o.Abandoned, "digest": r.preview(o).Digest})))
			if len(reply.Result.Done)+len(reply.Result.Failed) != 0 || reply.Code != "state_unsafe" || !strings.Contains(reply.Error, " "+dir+",") {
				t.Errorf("%s %s: %+v", o.Action, level, reply)
			}
			if now := treeOf(t, elsewhere); now != before {
				t.Errorf("%s %s: changed:\n%s\nwas\n%s", o.Action, level, now, before)
			}
			unmount()
			if out := r.clean(o); len(out.Done) != 1 {
				t.Errorf("%s %s, after unmounting: %+v", o.Action, level, out)
			}
		}
	}
}

// The store, or the folder it is in, may be a mount of the user's.
func TestStoreOnAMount(t *testing.T) {
	if !mounting(t) {
		return
	}
	for _, at := range []string{"store", "parent"} {
		r := newFactory(t)
		base := filepath.Dir(r.main)
		disk, target := filepath.Join(base, "disk"), filepath.Join(base, "home")
		if at == "store" {
			target = filepath.Join(target, "state")
		}
		r.storeDir = filepath.Join(base, "home", "state")
		for _, dir := range []string{disk, target} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		unmount := mount(t, disk, target)
		r.mergedJob()
		r.boundTo("ses_1", fjob)
		for _, name := range []string{"report", "report end", "bind", "resume", "unbind", "resume"} {
			if code, text := privateWriters[name](r, r.job().Incarnation); code != "" {
				t.Fatal(at, name, code, text)
			}
		}
		r.answerFromBrowser("x1", r.publish("acceptance"), answerAccept, "")
		if out := r.clean(pruneAll); len(out.Done) != 1 {
			t.Errorf("%s: %+v", at, out)
		}
		unmount()
	}
}

// A system whose list of mounts does not read is refused, not trusted.
func TestUnreadableMountsAreRefused(t *testing.T) {
	r, incarnation := reportingJob(t)
	was := readMounts
	defer func() { readMounts = was }()
	readMounts = func() ([]string, error) { return nil, os.ErrPermission }
	revision := r.job().Revision
	for name, run := range privateWriters {
		if code, text := run(r, incarnation); (code != "state_unsafe" && name != "bind") || !strings.Contains(text, "mounted") {
			t.Errorf("%s: %s %s", name, code, text)
		}
	}
	if r.job().Revision != revision {
		t.Error("changed")
	}
	// A gate that only answers does not ask.
	readMounts = func() ([]string, error) { t.Error("the gate read the list"); return nil, nil }
	if _, exit := gate(r.main, r.storeDir, []byte(request(map[string]any{"sessionID": "ses_1", "action": "write", "paths": []string{"src/x"}}))); exit == contract.ExitFailure {
		t.Error("gate failed")
	}
}

// The mount appears while a delete runs, between two of its phases, and holds
// files with the names the next phase writes or removes.
func TestADeleteSeesAMountThatAppears(t *testing.T) {
	if !mounting(t) {
		return
	}
	for _, level := range []string{"index", "sessions", "delivery", "job delivery", "pruning", "retired", "jobs"} {
		for _, step := range cleanupSteps {
			t.Run(level+" "+step, func(t *testing.T) {
				r := acceptedJob(t)
				incarnation := r.job().Incarnation
				folders := r.storeFolders(incarnation)
				elsewhere := filepath.Join(filepath.Dir(r.main), "elsewhere")
				var unmount func()
				var before string
				digest := r.preview(pruneAll).Digest
				cleanupStep = func(s string) error {
					if s != step || unmount != nil {
						return nil
					}
					unmount, _ = mountOver(t, folders[level], elsewhere)
					switch level {
					case "index":
						write(t, filepath.Join(elsewhere, incarnation+".unbound"), "mine")
					case "pruning":
						for _, name := range []string{"jobs", "archive.emptied", "record"} {
							write(t, filepath.Join(elsewhere, incarnation+"."+name), fjob)
						}
					case "retired":
						write(t, filepath.Join(elsewhere, fjob), "mine")
					}
					before = treeOf(t, elsewhere)
					return nil
				}
				defer func() { cleanupStep = func(string) error { return nil } }()
				out, err := RunFactoryCleanup(context.Background(), r.main, r.storeDir, pruneAll, digest)
				if unmount == nil {
					t.Fatal("never reached")
				}
				if now := treeOf(t, elsewhere); now != before {
					t.Errorf("changed:\n%s\nwas\n%s", now, before)
				}
				if err != nil || len(out.Done) != 0 || len(out.Failed) != 1 || out.Failed[0].Reason != skipMount || out.Failed[0].Path != folders[level] {
					t.Errorf("%+v %v", out, err)
				}
				unmount()
				again := r.clean(pruneAll)
				if level == "pruning" && (step == "removing" || step == "unlinked") {
					// A file went and that could not be written down: the user is asked.
					if len(again.Failed) != 1 || again.Failed[0].Reason != skipUnsure {
						t.Fatalf("%+v", again)
					}
					o := pruneAll
					o.AcceptUnconfirmed = again.Failed[0].Path
					r.clean(o)
				}
				if _, err := r.store().GetJob(fjob); err == nil {
					t.Error("not deleted after unmounting")
				}
			})
		}
	}
}

// Whatever is wrong with the job's folder stops a command before it writes, and
// does not hide that job.json is mounted.
func TestNothingIsWrittenWhereTheJobFolderIsRefused(t *testing.T) {
	if !mounting(t) {
		return
	}
	for _, at := range []string{"factory", "factory/jobs", "factory/jobs/" + fjob} {
		for _, mounted := range []bool{true, false} {
			r, _ := reportingJob(t)
			mirror := filepath.Join(r.main, "factory", "jobs", fjob, "job.json")
			mine := filepath.Join(filepath.Dir(r.main), "mine.json")
			data, err := os.ReadFile(mirror)
			if err != nil {
				t.Fatal(err)
			}
			write(t, mine, string(data))
			git := filepath.Join(r.main, filepath.FromSlash(at), ".git")
			write(t, git, "gitdir: elsewhere")
			unmount := func() {}
			if mounted {
				unmount = mount(t, mine, mirror)
			}
			store := treeOf(t, filepath.Dir(r.storeDir))
			out, _ := r.as(r.main, map[string]any{"op": "resume"})
			if out.Code != "state_unsafe" || !strings.Contains(out.Error, git) {
				t.Errorf("%s: %s %s", at, out.Code, out.Error)
			}
			if treeOf(t, filepath.Dir(r.storeDir)) != store {
				t.Errorf("%s: the store changed", at)
			}
			kept(t, mine, string(data))
			kept(t, mirror, string(data))
			unmount()
			if err := os.Remove(git); err != nil {
				t.Fatal(err)
			}
			if out, _ := r.as(r.main, map[string]any{"op": "resume"}); out.Code != "" {
				t.Errorf("%s, put right: %s %s", at, out.Code, out.Error)
			}
		}
	}
}
