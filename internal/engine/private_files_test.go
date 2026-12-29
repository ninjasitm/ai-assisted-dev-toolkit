package engine

// The engine's own files stay in the store: a folder of it that is, or becomes,
// a link to somewhere else is refused, and nothing there is touched.

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func TestPrivateReplaceRefusesSwappedFiles(t *testing.T) {
	for _, swapped := range []string{"temporary", "target"} {
		t.Run(swapped, func(t *testing.T) {
			dir := t.TempDir()
			target := filepath.Join(dir, "settings")
			write(t, target, "old")
			name := target
			err := writePrivateWith(dir, target, []byte("new"), func(retry func() error) error {
				// Simulate a swap after the first rename attempt was blocked.
				if swapped == "temporary" {
					names, err := filepath.Glob(filepath.Join(dir, "tmp-*"))
					if err != nil || len(names) != 1 {
						t.Fatalf("expected one temporary file: %v, %v", names, err)
					}
					name = names[0]
				}
				if err := os.Rename(name, name+".old"); err != nil {
					t.Fatal(err)
				}
				write(t, name, "replacement")
				return retry()
			})
			if !errors.Is(err, state.ErrUnsafePath) {
				t.Fatalf("wanted ownership refusal, got %v", err)
			}
			if data, err := os.ReadFile(name); err != nil || string(data) != "replacement" {
				t.Fatalf("replacement: %q, %v", data, err)
			}
			if swapped == "temporary" {
				if data, err := os.ReadFile(target); err != nil || string(data) != "old" {
					t.Fatalf("target: %q, %v", data, err)
				}
			}
		})
	}
}

func windowsRenameDenied(err error) bool {
	const sharingViolation = syscall.Errno(32)
	return runtime.GOOS == "windows" && (errors.Is(err, os.ErrPermission) || errors.Is(err, sharingViolation))
}

// storeFolders are the folders the engine keeps for a job, by name.
func (r *frig) storeFolders(incarnation string) map[string]string {
	index := indexPath(r.storeDir, incarnation)
	return map[string]string{
		"index": filepath.Dir(index), "sessions": index + ".sessions",
		"delivery": r.storeDir + ".delivery", "job delivery": filepath.Join(r.storeDir+".delivery", incarnation),
		"pruning": filepath.Join(r.storeDir, "pruning"), "retired": filepath.Join(r.storeDir, "retired"),
		"jobs": filepath.Join(r.storeDir, "jobs"), "bound": filepath.Join(r.storeDir+".delivery", "bound"),
	}
}

// linkAway moves a folder of the store to elsewhere and links to it from its old
// place: whoever follows the link finds every name expected there.
func linkAway(t *testing.T, dir, elsewhere string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(dir, elsewhere); err != nil && os.IsNotExist(err) {
		err = os.MkdirAll(elsewhere, 0o700)
		if err != nil {
			t.Fatal(err)
		}
	} else if err != nil {
		if windowsRenameDenied(err) {
			t.Skipf("Windows prevents renaming the open directory: %v", err)
		}
		t.Fatal(err)
	}
	write(t, filepath.Join(elsewhere, "mine.txt"), "mine")
	if err := os.Symlink(elsewhere, dir); err != nil {
		t.Skip(err)
	}
}

// The reviewer's reproduction: the index is swapped while a prune runs, and the
// folder it then leads to holds a file with the marker's name.
func TestPruneDoesNotFollowASwappedIndex(t *testing.T) {
	r := acceptedJob(t)
	index := indexPath(r.storeDir, r.job().Incarnation)
	outside := filepath.Join(filepath.Dir(r.main), "outside")
	write(t, filepath.Join(outside, filepath.Base(index)+".unbound"), "mine")
	cleanupStep = func(s string) error {
		if s != "delivery" {
			return nil
		}
		if err := os.Rename(filepath.Dir(index), filepath.Dir(index)+".aside"); err != nil {
			t.Fatal(err)
		}
		return os.Symlink(outside, filepath.Dir(index))
	}
	defer func() { cleanupStep = func(string) error { return nil } }()
	out := r.clean(pruneAll)
	kept(t, filepath.Join(outside, filepath.Base(index)+".unbound"), "mine")
	if len(out.Done) != 0 || len(out.Failed) != 1 || out.Failed[0].Path != filepath.Dir(index) || out.Failed[0].Reason != skipMismatch {
		t.Fatalf("%+v", out)
	}
}

// A run that finds a linked folder before it has to use it must also stop.
func TestCleanupFollowsNoLinkInTheStore(t *testing.T) {
	for _, level := range []string{"index", "sessions", "delivery", "job delivery", "pruning", "retired", "jobs"} {
		for _, o := range []CleanupOptions{pruneAll, archiveAll} {
			for _, step := range append([]string{""}, cleanupSteps...) {
				if o.Action == cleanupArchive && step != "" && step != "marked" {
					continue
				}
				t.Run(o.Action+" "+level+" "+step, func(t *testing.T) {
					r := acceptedJob(t)
					j := r.job()
					dir := r.storeFolders(j.Incarnation)[level]
					write(t, indexPath(r.storeDir, j.Incarnation)+".sessions/"+strings.Repeat("a", 64), "x")
					elsewhere, before := filepath.Join(filepath.Dir(r.main), "elsewhere"), ""
					swap := func() {
						linkAway(t, dir, elsewhere)
						before = treeOf(t, elsewhere)
					}
					digest := r.preview(o).Digest
					if step == "" {
						swap()
					}
					cleanupStep = func(s string) error {
						if s == step && before == "" {
							swap()
						}
						return nil
					}
					defer func() { cleanupStep = func(string) error { return nil } }()
					_, _ = RunFactoryCleanup(context.Background(), r.main, r.storeDir, o, digest)
					if before != "" && treeOf(t, elsewhere) != before {
						t.Errorf("the linked folder changed:\n%s\nwas\n%s", treeOf(t, elsewhere), before)
					}
				})
			}
		}
	}
}

// writers are the other commands that write the engine's own files.
var privateWriters = map[string]func(r *frig, incarnation string) (code, text string){
	"resume": func(r *frig, _ string) (string, string) {
		out, _ := r.as(r.main, map[string]any{"op": "resume"})
		return out.Code, out.Error
	},
	"unbind": func(r *frig, _ string) (string, string) {
		out, _, _ := unbind(r.main, r.storeDir, fjob, true, strings.NewReader(fjob+"\n"), io.Discard)
		return out.Code, out.Error
	},
	"report": func(r *frig, incarnation string) (string, string) {
		out, _, _ := reportSession(r.main, r.storeDir, []byte(request(map[string]any{"job": fjob, "incarnation": incarnation, "sessionID": "ses_1", "bound": true})))
		return out.Code, out.Error
	},
	"report end": func(r *frig, incarnation string) (string, string) {
		out, _, _ := reportSession(r.main, r.storeDir, []byte(request(map[string]any{"job": fjob, "incarnation": incarnation, "sessionID": "ses_1", "bound": false})))
		return out.Code, out.Error
	},
	"bind": func(r *frig, incarnation string) (string, string) {
		out, _, _ := deliver(r.main, r.storeDir, []byte(request(map[string]any{"op": "bind", "session": "ses_2", "job": fjob, "incarnation": incarnation, "last": 0})))
		return out.Code, out.Error
	},
}

// needsFolder is which of the folders each of them writes in.
var needsFolder = map[string][]string{
	"resume": {"index", "jobs"}, "unbind": {"index"}, "report": {"index", "sessions"}, "report end": {"index", "sessions"},
	"bind": {"delivery", "bound"},
}

func reportingJob(t *testing.T) (*frig, string) {
	r := newFactory(t)
	r.create("spec")
	r.boundTo("ses_1", fjob)
	incarnation := r.job().Incarnation
	if code, text := privateWriters["report"](r, incarnation); code != "" {
		t.Fatal(code, text)
	}
	return r, incarnation
}

func TestNoWriterFollowsALinkInTheStore(t *testing.T) {
	for name, run := range privateWriters {
		for _, level := range []string{"index", "sessions", "delivery", "bound", "jobs"} {
			// A link to another folder of the store is refused as well.
			for _, to := range []string{"outside", "store/inside"} {
				t.Run(name+" "+level+" "+to, func(t *testing.T) {
					r, incarnation := reportingJob(t)
					elsewhere := filepath.Join(filepath.Dir(r.main), strings.Replace(to, "store", filepath.Base(r.storeDir), 1))
					linkAway(t, r.storeFolders(incarnation)[level], elsewhere)
					before := treeOf(t, elsewhere)
					code, text := run(r, incarnation)
					if now := treeOf(t, elsewhere); now != before {
						t.Errorf("the linked folder changed:\n%s\nwas\n%s", now, before)
					}
					if slices.Contains(needsFolder[name], level) && code == "" {
						t.Error("reported as done")
					}
					if name != "bind" && level != "jobs" && slices.Contains(needsFolder[name], level) && (code != "state_unsafe" || !strings.Contains(text, "is a link")) {
						t.Errorf("%s: %s", code, text)
					}
				})
			}
		}
	}
}

// A link the user made on the way to the store is theirs to use.
func TestStoreBehindTheUsersOwnLinks(t *testing.T) {
	for _, linked := range []string{"home", "store"} {
		t.Run(linked, func(t *testing.T) {
			r := newFactory(t)
			base := filepath.Dir(r.main)
			real := filepath.Join(base, "disk")
			if err := os.MkdirAll(filepath.Join(real, "state"), 0o700); err != nil {
				t.Fatal(err)
			}
			at, to := filepath.Join(base, "home"), real
			if linked == "store" {
				at, to = filepath.Join(base, "linked"), filepath.Join(real, "state")
				r.storeDir = at
			} else {
				r.storeDir = filepath.Join(at, "state")
			}
			if err := os.Symlink(to, at); err != nil {
				t.Skip(err)
			}
			r.mergedJob()
			r.boundTo("ses_1", fjob)
			incarnation := r.job().Incarnation
			for _, name := range []string{"report", "report end", "bind", "resume", "unbind", "resume"} {
				if code, text := privateWriters[name](r, incarnation); code != "" {
					t.Fatal(name, code, text)
				}
			}
			d := r.publish("acceptance")
			if out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 1, 1); out.Code != "timeout" {
				t.Fatalf("%+v", out)
			}
			r.answerFromBrowser("x1", d, answerAccept, "")
			if out := r.clean(pruneAll); !slices.Contains(out.Done, fjob) {
				t.Fatalf("%+v", out)
			}
			if exists(filepath.Join(real, "index", incarnation)) || !exists(filepath.Join(real, "index", incarnation+".unbound")) {
				t.Fatal("not where the link leads")
			}
		})
	}
}

// Between opening a folder and using it, another is put in its place: a link to
// one with the same names in it.
func TestAFolderSwappedAfterItWasOpenedIsLeftAlone(t *testing.T) {
	defer func() { privateOpened = func(string) {} }()
	// swapAt runs do and swaps level at its nth use. It reports whether there was one.
	swapAt := func(t *testing.T, r *frig, dir string, nth int, do func()) bool {
		decoy, before, seen := filepath.Join(filepath.Dir(r.main), "decoy"), "", 0
		privateOpened = func(p string) {
			if before != "" || !inside(dir, p) || p == dir {
				return
			}
			if seen++; seen != nth {
				return
			}
			if err := os.CopyFS(decoy, os.DirFS(dir)); err != nil {
				t.Fatal(err)
			}
			write(t, filepath.Join(decoy, "mine.txt"), "mine")
			before = treeOf(t, decoy)
			if err := os.Rename(dir, dir+".aside"); err != nil {
				if windowsRenameDenied(err) {
					t.Skipf("Windows prevents renaming the open directory: %v", err)
				}
				t.Fatal(err)
			}
			if err := os.Symlink(decoy, dir); err != nil {
				t.Skip(err)
			}
		}
		do()
		privateOpened = func(string) {}
		if before != "" && treeOf(t, decoy) != before {
			t.Errorf("use %d: the swapped folder changed:\n%s\nwas\n%s", nth, treeOf(t, decoy), before)
		}
		return before != ""
	}
	for name, run := range privateWriters {
		for _, level := range needsFolder[name] {
			if level == "jobs" {
				continue // the state package's
			}
			t.Run(name+" "+level, func(t *testing.T) {
				for nth := 1; ; nth++ {
					r, incarnation := reportingJob(t)
					if !swapAt(t, r, r.storeFolders(incarnation)[level], nth, func() { run(r, incarnation) }) {
						if nth == 1 {
							t.Fatal("never used")
						}
						return
					}
				}
			})
		}
	}
	for _, level := range []string{"index", "sessions", "job delivery", "pruning", "retired", "jobs"} {
		t.Run("prune "+level, func(t *testing.T) {
			// The early uses, then some of the many of the journal.
			for nth := 1; ; nth *= 2 {
				r := acceptedJob(t)
				j := r.job()
				f := &factoryRun{stateDir: r.storeDir, store: r.store()}
				if _, err := f.change(j, "earlier", func(c *cell) bool { c.Owner = "ses_1"; return true }); err != nil {
					t.Fatal(err)
				}
				write(t, indexPath(r.storeDir, j.Incarnation)+".sessions/"+strings.Repeat("a", 64), "x")
				digest := r.preview(pruneAll).Digest
				if !swapAt(t, r, r.storeFolders(j.Incarnation)[level], nth, func() {
					_, _ = RunFactoryCleanup(context.Background(), r.main, r.storeDir, pruneAll, digest)
				}) {
					if nth == 1 {
						t.Fatal("never used")
					}
					return
				}
			}
		})
	}
}

// Where else the engine may touch files, and why that is not the store. New code
// that keeps something in the store calls private_files.go instead of being added.
var otherFiles = map[string]string{
	"factory.go replaceMirror":                 "job.json in the checkout",
	"factory.go readMirror":                    "job.json in the checkout",
	"factory.go readArtifact":                  "a document in the checkout",
	"cleanup.go archiveOne":                    "factory/archive in the checkout",
	"cleanup.go jobFolder":                     "factory/ in the checkout",
	"cleanup_delete.go moveFolder":             "a job's folder in the checkout",
	"cleanup_delete.go pruneFolder":            "a job's folder in the checkout",
	"cleanup_delete.go fileSum":                "reads a listed file",
	"cleanup_leftover.go staleMirror":          "job.json in the checkout",
	"cleanup_leftover.go isMirror":             "job.json in the checkout",
	"cleanup_leftover.go dropStaleMirror":      "job.json in the checkout",
	"cleanup_mount_linux.go mountPoints":       "the system's list of mounts",
	"gitrepo.go gitPath":                       "Git's own files",
	"lock_unix.go openDir":                     "opens a folder to lock it, and changes nothing",
	"lock_windows.go waiterState":              "asks about a lock, and changes nothing",
	"setup_files.go setupOpen":                 "a file in the checkout",
	"tracker.go openTrackerStore":              "a store of its own in the temporary folder",
	"view.go ReadFactory":                      "factory/jobs in the checkout",
	"../state/action.go ListActions":           "lists, and changes nothing",
	"../state/evidence.go Recover":             "lists; it removes through InFolder",
	"../state/job.go ListJobsWithIncompatible": "lists, and changes nothing",
	"../state/pending.go ListPending":          "lists, and changes nothing",
	"../state/read.go ReadRegular":             "reads, and changes nothing",
	"../state/store.go latestSeq":              "lists, and changes nothing",
	"../state/store.go syncDir":                "flushes a folder, and changes nothing",
	"../state/store.go Open":                   "makes the store's own folder, which the user may have put behind a link",
	"../state/store.go createExclusive":        "links between two folders that InFolder checked, and cannot leave the store",
	"analytics.go observeBlocked":              "asks whether there is a report, and changes nothing",
}

// touching are the functions that reach a file by its path.
var touching = map[string][]string{
	"os": {"Chmod", "Chown", "Chtimes", "CopyFS", "Create", "CreateTemp", "Lchown", "Link", "Mkdir", "MkdirAll", "MkdirTemp", "Open",
		"OpenFile", "OpenInRoot", "OpenRoot", "ReadDir", "ReadFile", "Remove", "RemoveAll", "Rename", "Symlink", "Truncate", "WriteFile"},
	"syscall": {"Chmod", "Creat", "CreateFile", "DeleteFile", "Link", "Mkdir", "MoveFile", "Open", "RemoveDirectory", "Rename", "Rmdir",
		"Symlink", "Truncate", "Unlink"},
	"ioutil":      {"ReadDir", "ReadFile", "TempDir", "TempFile", "WriteFile"},
	"filereplace": {"Rename", "Replace"},
	"state":       {"ReadRegular"},
}

func TestOnlyThisFileTouchesTheStore(t *testing.T) {
	names, err := filepath.Glob("*.go")
	if err != nil || len(names) == 0 {
		t.Fatal(err)
	}
	stores, err := filepath.Glob("../state/*.go")
	if err != nil || len(stores) == 0 {
		t.Fatal(err)
	}
	names = append(names, stores...)
	used := map[string]bool{}
	for _, name := range names {
		name = filepath.ToSlash(name)
		if name == "../state/rooted.go" || strings.HasPrefix(name, "../state/analytics") {
			continue // InFolder itself; the statistics have their own checks
		}
		if strings.HasSuffix(name, "_test.go") || name == "private_files.go" {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), name, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		packages := map[string]string{} // by the name this file gives them
		for _, i := range file.Imports {
			p := strings.Trim(i.Path.Value, `"`)
			as := path.Base(p)
			if i.Name != nil {
				as = i.Name.Name
			}
			packages[as] = path.Base(p)
			if as == "." {
				t.Errorf("%s imports %s without a name", name, p)
			}
		}
		for _, d := range file.Decls {
			where := name + " (outside a function)"
			if f, ok := d.(*ast.FuncDecl); ok {
				where = name + " " + f.Name.Name
			}
			ast.Inspect(d, func(n ast.Node) bool {
				call, ok := n.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				pkg, ok := call.X.(*ast.Ident)
				if !ok || !slices.Contains(touching[packages[pkg.Name]], call.Sel.Name) {
					return true
				}
				used[where] = true
				if otherFiles[where] == "" {
					t.Errorf("%s calls %s.%s: a file of the store goes through private_files.go", where, pkg.Name, call.Sel.Name)
				}
				return true
			})
		}
	}
	for where := range otherFiles {
		if !used[where] {
			t.Errorf("%s touches no file any more: take it off the list", where)
		}
	}
}

// Jobs are cleaned, and a preview's digest made, in the order of this list.
func TestListPrivateIsSorted(t *testing.T) {
	store := filepath.Join(t.TempDir(), "store")
	for _, n := range []string{"m", "b", "z", "a", "k", "c", "y", "d", "x", "e"} {
		write(t, filepath.Join(store, "jobs", n), "")
	}
	list, err := listPrivate(store, filepath.Join(store, "jobs"))
	if err != nil || len(list) != 10 || !slices.IsSortedFunc(list, func(a, b os.DirEntry) int { return strings.Compare(a.Name(), b.Name()) }) {
		t.Fatal(list, err)
	}
}
