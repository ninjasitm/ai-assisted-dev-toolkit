package engine

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A workspace pattern such as "*" depends on the folders at the top.
func TestSetupRootListing(t *testing.T) {
	helper := &SetupHelper{Package: "7.0.0", Definitions: setupDefs}
	s := newSetup(t, "codex")
	s.set("inputs.dirs", []any{"."})
	if r := s.check(); r.Setup.Status != "passed" || s.read(helper).Setup.Stale {
		t.Fatalf("%+v", r.Setup)
	}
	s.put("web/package.json", "{}")
	if !s.read(helper).Setup.Stale {
		t.Fatal("a new package at the top was not noticed")
	}
	for _, bad := range []string{"", "./", "./apps", "..", "/"} {
		s.set("inputs.dirs", []any{bad})
		if ids := uncheckedIDs(s.check()); !slices.Equal(ids, []string{"facts"}) {
			t.Fatalf("%q: %v", bad, ids)
		}
	}
	s.set("inputs.dirs", []any{})
	s.set("files.missing", []any{"."}) // only a listing may be of the top
	if ids := uncheckedIDs(s.check()); !slices.Equal(ids, []string{"facts"}) {
		t.Fatal(ids)
	}
}

const gitConfig = "[remote \"origin\"]\n\turl = https://github.com/a/b\n"

// linked makes the checkout a linked worktree and returns the shared folder.
func (s *srig) linked() (common string) {
	s.t.Helper()
	common = filepath.Join(filepath.Dir(s.root), "main", ".git")
	admin := filepath.Join(common, "worktrees", "orders")
	if err := os.RemoveAll(filepath.Join(s.root, ".git")); err != nil {
		s.t.Fatal(err)
	}
	s.put(".git", "gitdir: "+admin+"\n")
	write(s.t, filepath.Join(common, "HEAD"), "ref: refs/heads/main\n")
	write(s.t, filepath.Join(common, "config"), gitConfig)
	write(s.t, filepath.Join(admin, "HEAD"), "ref: refs/heads/x\n")
	write(s.t, filepath.Join(admin, "commondir"), "../..\n")
	write(s.t, filepath.Join(admin, "gitdir"), filepath.Join(s.root, ".git")+"\n")
	s.set("inputs.gitCommon", map[string]any{"sha256": fmt.Sprintf("%x", sha256.Sum256([]byte(gitConfig)))})
	return common
}

func TestSetupLinkedWorktree(t *testing.T) {
	helper := &SetupHelper{Package: "7.0.0", Definitions: setupDefs}
	s := newSetup(t, "codex")
	common := s.linked()
	if r := s.check(); r.Setup.Status != "passed" || s.read(helper).Setup.Stale {
		t.Fatalf("%+v", r.Setup)
	}
	write(t, filepath.Join(common, "config"), gitConfig+"# moved\n")
	if !s.read(helper).Setup.Stale {
		t.Fatal("a changed remote was not noticed")
	}
	s.wantUnchecked("files.changed")

	// No config is a fact too.
	s = newSetup(t, "codex")
	os.Remove(filepath.Join(s.linked(), "config"))
	s.wantUnchecked("files.changed")
	s.set("inputs.gitCommon", map[string]any{"sha256": nil})
	if r := s.check(); r.Setup.Status != "passed" {
		t.Fatalf("%+v", r.Setup)
	}

	for name, spoil := range map[string]func(s *srig, common, admin string){
		"names another checkout": func(s *srig, _, admin string) { write(t, filepath.Join(admin, "gitdir"), "/elsewhere/.git\n") },
		"names an existing other": func(s *srig, common, admin string) {
			write(t, filepath.Join(filepath.Dir(common), "x", ".git"), "x")
			write(t, filepath.Join(admin, "gitdir"), filepath.Join(filepath.Dir(common), "x", ".git")+"\n")
		},
		"no way back":   func(s *srig, _, admin string) { os.Remove(filepath.Join(admin, "gitdir")) },
		"no common dir": func(s *srig, _, admin string) { os.Remove(filepath.Join(admin, "commondir")) },
		"other common dir": func(s *srig, common, admin string) {
			other := filepath.Join(filepath.Dir(filepath.Dir(common)), "other")
			write(t, filepath.Join(other, "HEAD"), "ref: refs/heads/main\n")
			write(t, filepath.Join(other, "config"), gitConfig)
			write(t, filepath.Join(admin, "commondir"), other+"\n")
		},
		"too large": func(s *srig, common, _ string) {
			write(t, filepath.Join(common, "config"), strings.Repeat("#", maxGitConfig+1))
		},
		"a folder": func(s *srig, common, _ string) {
			os.Remove(filepath.Join(common, "config"))
			write(t, filepath.Join(common, "config", "x"), "")
		},
		"a link": func(s *srig, common, _ string) {
			if os.Rename(filepath.Join(common, "config"), filepath.Join(common, "c")) != nil || os.Symlink("c", filepath.Join(common, "config")) != nil {
				t.Skip("no links here")
			}
		},
		"a plain checkout": func(s *srig, _, _ string) {
			os.Remove(filepath.Join(s.root, ".git"))
			s.put(".git/HEAD", "ref: refs/heads/main\n")
			s.put(".git/config", gitConfig)
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSetup(t, "codex")
			common := s.linked()
			s.check()
			spoil(s, common, filepath.Join(common, "worktrees", "orders"))
			if r := s.read(helper); r.Setup != nil && !r.Setup.Stale {
				t.Error("the saved result still stands")
			}
			s.wantUnchecked("files.unread")
		})
	}
}

// The field may be left out or null; anything else is not a fact.
func TestSetupGitCommonShape(t *testing.T) {
	s := newSetup(t, "codex")
	s.set("inputs.gitCommon", nil)
	if r := s.check(); r.Setup.Status != "passed" {
		t.Fatalf("%+v", r.Setup)
	}
	for _, bad := range []any{"x", map[string]any{}, map[string]any{"sha256": "x"}, map[string]any{"sha256": nil, "path": "/etc/passwd"}} {
		s.set("inputs.gitCommon", bad)
		if ids := uncheckedIDs(s.check()); !slices.Equal(ids, []string{"facts"}) {
			t.Fatalf("%v: %v", bad, ids)
		}
	}
}
