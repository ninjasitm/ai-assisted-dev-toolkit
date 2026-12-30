package engine

// How the setup check reads a project: regular files of a bounded size, below
// one of two fixed folders, through no link. Everything looked at leaves a
// print, so a later look can tell whether anything changed.

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

const (
	maxSetupFile  = 1 << 20
	maxSetupTotal = 128 << 20 // everything one check reads
	maxGitConfig  = 1 << 18
	maxSetupDir   = 2000  // entries of one folder
	maxSetupLooks = 20000 // files and folders one check looks at

	printMissing = ""  // nothing is there
	printUnread  = "!" // something is, and it was not read
)

// A place is what a print is about. Its first letter says what is read:
// f and d are a file and a folder of the project, F a file of the global
// OpenCode folder, and S one of the toolkit's own records about that folder. G
// is the Git config a linked worktree shares with its main checkout.
type place = string

const (
	inProject    = "f:"
	inGlobal     = "F:"
	listing      = "d:"
	globalList   = "S:state.json"
	gitCommon    = "G:config"
	globalOpen   = "S:pending.json"      // there while an update is unfinished
	localPlugins = "S:local-plugin.json" // package folders the installer registered
)

var (
	setupGlobalDir   = ".config/opencode"
	setupGlobalState = ".local/state/nitm-ai-assisted-dev-toolkit"
)

type setupFiles struct {
	ctx        context.Context
	root, home string
	read       int64
	cut        bool // something was not looked at any more
	prints     map[place]string
	text       map[place][]byte
	entries    map[place][]fs.DirEntry
}

func newSetupFiles(ctx context.Context, root string) *setupFiles {
	home, err := os.UserHomeDir()
	if err == nil {
		home, err = filepath.EvalSymlinks(home)
	}
	if err != nil {
		home = ""
	}
	return &setupFiles{ctx: ctx, root: root, home: home, prints: map[place]string{},
		text: map[place][]byte{}, entries: map[place][]fs.DirEntry{}}
}

// look takes the print of p, once.
func (s *setupFiles) look(p place) string {
	if sum, ok := s.prints[p]; ok {
		return sum
	}
	if len(s.prints) >= maxSetupLooks || s.ctx.Err() != nil {
		s.cut = true
		return printUnread
	}
	base, rel, limit := s.root, p[2:], int64(maxSetupFile)
	switch p[:2] {
	case gitCommon[:2]:
		base, limit = setupGitCommon(s.root), maxGitConfig
	case inGlobal:
		base, rel = s.home, setupGlobalDir+"/"+rel
	case globalList[:2]:
		base, rel = s.home, setupGlobalState+"/"+rel
	}
	sum := printUnread
	switch {
	case base == "":
	case p[:2] == listing:
		entries, err := setupList(base, rel)
		if errors.Is(err, fs.ErrNotExist) {
			sum = printMissing
		} else if err == nil {
			h := sha256.New()
			for _, e := range entries {
				fmt.Fprintf(h, "%s\x00%s\x00", e.Name(), e.Type())
			}
			s.entries[p], sum = entries, fmt.Sprintf("%x", h.Sum(nil))
		}
	default:
		data, err := setupRead(base, rel, min(limit, maxSetupTotal-s.read))
		if errors.Is(err, fs.ErrNotExist) {
			sum = printMissing
		} else if err == nil {
			s.read += int64(len(data))
			s.text[p], sum = data, fmt.Sprintf("%x", sha256.Sum256(data))
		}
	}
	s.prints[p] = sum
	return sum
}

// file returns the content of p; ok is false when it is missing or unread.
func (s *setupFiles) file(p place) (data []byte, ok bool) {
	sum := s.look(p)
	return s.text[p], sum != printMissing && sum != printUnread
}

func (s *setupFiles) missing(p place) bool { return s.look(p) == printMissing }
func (s *setupFiles) unread(p place) bool  { return s.look(p) == printUnread }

// list returns a project folder's entries, none when it is missing or unread.
func (s *setupFiles) list(rel string) []fs.DirEntry {
	s.look(listing + rel)
	return s.entries[listing+rel]
}

// setupGitCommon is the Git folder root shares as a linked worktree, or "" when
// that is not proven: root names a folder below <common>/worktrees, and that
// folder names both <common> and root.
func setupGitCommon(root string) string {
	r, err := findRepo(root)
	if err != nil || r.Checkout != root || filepath.Dir(r.GitDir) != filepath.Join(r.Common, "worktrees") {
		return ""
	}
	return r.Common
}

// setupChain looks at every component of rel below base and refuses a link.
// The last one may be of any other kind.
func setupChain(base, rel string) (full string, info fs.FileInfo, err error) {
	full = base
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		full = filepath.Join(full, part)
		if info, err = os.Lstat(full); err != nil {
			if errors.Is(err, syscall.ENOTDIR) {
				err = fs.ErrNotExist
			}
			return full, nil, err
		}
		if info.Mode()&(fs.ModeSymlink|fs.ModeIrregular) != 0 || i < len(parts)-1 && !info.IsDir() {
			return full, nil, errSetupUnsafe
		}
	}
	return full, info, nil
}

var errSetupUnsafe = errors.New("not a plain file or folder")

// setupOpen opens rel and proves, after the fact, that no link led there.
func setupOpen(base, rel string, dir bool) (*os.File, fs.FileInfo, error) {
	if path.Clean(rel) != rel || path.IsAbs(rel) || strings.HasPrefix(rel, "..") {
		return nil, nil, errSetupUnsafe
	}
	full, info, err := setupChain(base, rel)
	if err != nil {
		return nil, nil, err
	}
	if info.IsDir() != dir || !dir && !info.Mode().IsRegular() {
		return nil, nil, errSetupUnsafe
	}
	f, err := os.OpenFile(full, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	opened, err := f.Stat()
	if err == nil {
		if _, info, err = setupChain(base, rel); err == nil && !os.SameFile(info, opened) {
			err = errSetupUnsafe
		}
	}
	if err != nil {
		f.Close()
		return nil, nil, errSetupUnsafe
	}
	return f, opened, nil
}

func setupRead(base, rel string, limit int64) ([]byte, error) {
	f, info, err := setupOpen(base, rel, false)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, errSetupUnsafe
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err == nil && int64(len(data)) > limit {
		err = errSetupUnsafe
	}
	return data, err
}

func setupList(base, rel string) ([]fs.DirEntry, error) {
	f, _, err := setupOpen(base, rel, true)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	entries, err := f.ReadDir(maxSetupDir + 1)
	if err != nil && err != io.EOF || len(entries) > maxSetupDir {
		return nil, errSetupUnsafe
	}
	slices.SortFunc(entries, func(a, b fs.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
	return entries, nil
}

// changed reports whether any of the prints is no longer true.
func (s *setupFiles) changed(prints map[place]string) bool {
	for p, sum := range prints {
		if len(p) < 3 || !oneOf(p[:2], inProject, inGlobal, listing) && !oneOf(p, globalList, globalOpen, localPlugins, gitCommon) || s.look(p) != sum {
			return true
		}
	}
	return false
}
