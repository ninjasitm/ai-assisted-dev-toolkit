package engine

// The facts Node's doctor calculates and sends. They are data from another
// process about a project nobody vouches for: one exact shape, bounded, or
// nothing at all.

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// MaxSetupFacts bounds the facts and the line that carries them.
const MaxSetupFacts = 1 << 20

const (
	setupSchema    = 1
	maxSetupList   = 2000
	maxSetupInputs = 6000
	maxSetupDirs   = 500
	maxSetupPath   = 1024
	maxSetupDepth  = 8
)

type setupFacts struct {
	Schema      int     `json:"schema"`
	Definitions string  `json:"definitions"`
	Root        string  `json:"root"`
	Package     string  `json:"package"`
	Installed   *string `json:"installed"`
	Type        string  `json:"type"`
	Mode        string  `json:"mode"`
	Selection   struct {
		State     string   `json:"state"`
		Harnesses []string `json:"harnesses"`
		Exclude   []string `json:"exclude"`
		Only      []string `json:"only"`
	} `json:"selection"`
	Files struct {
		Missing      []string `json:"missing"`
		Undecided    []string `json:"undecided"`
		Placeholders []struct {
			Path string `json:"path"`
			Name string `json:"name"`
		} `json:"placeholders"`
		Wrappers []struct {
			Path   string `json:"path"`
			Status string `json:"status"`
		} `json:"wrappers"`
		Stale      []string `json:"stale"`
		Customized []string `json:"customized"`
		Unchecked  []string `json:"unchecked"`
		Dangling   []struct {
			Path   string `json:"path"`
			Target string `json:"target"`
		} `json:"dangling"`
		// Left is what an interrupted removal left aside.
		Left []string `json:"left,omitempty"`
	} `json:"files"`
	Guides struct {
		Deploy bool     `json:"deploy"`
		Design []string `json:"design"`
	} `json:"guides"`
	NotRelevant []setupUnneeded `json:"notRelevant"`
	Skills      []setupSkill    `json:"skills"`
	Commands    []setupWorkflow `json:"commands"`
	// Absent names shipped OpenCode commands that no settings define.
	Absent  []string `json:"absent,omitempty"`
	Factory struct {
		Requested bool   `json:"requested"`
		Engine    string `json:"engine"`
	} `json:"factory"`
	Hooks struct {
		Requested bool    `json:"requested"`
		OpenCode  *string `json:"opencode"`
	} `json:"hooks"`
	Global *setupGlobal `json:"global"`
	Inputs struct {
		Files []struct {
			Path   string  `json:"path"`
			SHA256 *string `json:"sha256"`
		} `json:"files"`
		Dirs []string `json:"dirs"` // "." is the project itself
		// GitCommon is the config a linked worktree shares, with no digest when
		// there is none. It is outside the project, so only its digest is sent;
		// the engine finds the file itself.
		GitCommon *struct {
			SHA256 *string `json:"sha256"`
		} `json:"gitCommon,omitempty"`
	} `json:"inputs"`
}

// setupUnneeded is a part the project doesn't need that can be removed: the
// files that may go, those edited or added that stay, those Git can't restore,
// and the digest a removal has to repeat.
type setupUnneeded struct {
	ID        string   `json:"id"`
	Files     []string `json:"files"`
	Kept      []string `json:"kept"`
	Untracked []string `json:"untracked"`
	Unsure    bool     `json:"unsure"` // Git may not be able to restore them
	Digest    string   `json:"digest"`
}

// SetupTopicRef is one part to remove, as it was shown. It names no file.
type SetupTopicRef struct {
	ID     string `json:"id"`
	Digest string `json:"digest"`
}

// ValidSetupTopics reports whether topics is a removal that may be asked for.
func ValidSetupTopics(topics []SetupTopicRef) bool {
	seen := map[string]bool{}
	for _, t := range topics {
		if setupTopics[t.ID][0] == "" || !setupDigest.MatchString(t.Digest) || seen[t.ID] {
			return false
		}
		seen[t.ID] = true
	}
	return len(topics) > 0
}

// SetupRemoval is what became of a removal.
type SetupRemoval struct {
	Changed bool     `json:"changed"` // the files were not as shown, so nothing was removed
	Failed  []string `json:"failed"`  // files still there
	Held    []string `json:"held"`    // where files that couldn't be put back are now
	Unknown bool     `json:"unknown"` // nobody can say what was removed
}

// DecodeSetupRemoval reads the parent's account of a removal, or returns nil.
func DecodeSetupRemoval(data []byte) *SetupRemoval {
	var r struct {
		Changed *bool    `json:"changed"`
		Failed  []string `json:"failed"`
		Held    []string `json:"held"`
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&r) != nil || r.Changed == nil || r.Failed == nil || r.Held == nil ||
		len(r.Failed) > maxSetupList || len(r.Held) > maxSetupList ||
		slices.ContainsFunc(slices.Concat(r.Failed, r.Held), func(p string) bool { return !setupPath(p) }) {
		return nil
	}
	return &SetupRemoval{Changed: *r.Changed, Failed: r.Failed, Held: r.Held}
}

type setupSkill struct {
	Name   string  `json:"name"`
	Path   string  `json:"path"`
	Scope  string  `json:"scope"`
	SHA256 *string `json:"sha256"`
}

type setupWorkflow struct {
	Name    string `json:"name"`
	Harness string `json:"harness"`
	Path    string `json:"path"`
	Scope   string `json:"scope"`
}

type setupGlobal struct {
	Version *string `json:"version"`
	Pending bool    `json:"pending"`
	Configs []struct {
		Path   string  `json:"path"`
		SHA256 *string `json:"sha256"`
	} `json:"configs,omitempty"`
	Units []struct {
		Key   string `json:"key"`
		State string `json:"state"`
	} `json:"units"`
}

var (
	errSetupFacts    = errors.New("the setup facts are not valid")
	setupDigest      = regexp.MustCompile(`^[0-9a-f]{64}$`)
	setupVersion     = regexp.MustCompile(`^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(-[0-9A-Za-z.-]{1,64})?(\+[0-9A-Za-z.-]{1,64})?$`)
	setupName        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	setupGlobalSkill = regexp.MustCompile(`^skills/[A-Za-z0-9][A-Za-z0-9._-]{0,63}/SKILL\.md$`)
	setupGlobalOther = regexp.MustCompile(`^commands/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md$`)
	setupGlobalKey   = regexp.MustCompile(`^(skills|agents|commands|rules)/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

var setupHarnesses = map[string]string{"claude": "Claude Code", "codex": "Codex", "copilot": "GitHub Copilot",
	"cursor": "Cursor", "opencode": "OpenCode", "antigravity": "Antigravity"}

var setupCommands = map[string]bool{
	"bootstrap": true, "bootstrap-patch": true, "bootstrap-upgrade": true, "constitution": true,
	"create-skill": true, "specify": true, "plan": true, "tasks": true, "assign-tasks": true,
	"implement": true, "implement-feature": true, "implement-fixes": true, "playwright-test": true,
	"review": true, "review-pr": true, "review-staged": true, "commit-push": true,
	"release-notes": true, "factory": true, "autonomously": true,
}
var setupGlobalCommands = map[string]bool{
	"autonomously": true, "factory": true, "implement": true, "review-pr": true,
	"review-staged": true, "specify": true, "tasks": true,
}

func validSetupGlobalKey(key string) bool {
	if setupGlobalKey.MatchString(key) || key == "opencode.json" || key == "opencode.jsonc" {
		return true
	}
	if strings.HasPrefix(key, "nitm/commands/") && strings.HasSuffix(key, ".md") {
		name := strings.TrimSuffix(strings.TrimPrefix(key, "nitm/commands/"), ".md")
		return setupGlobalCommands[name]
	}
	if name, ok := strings.CutPrefix(key, "commands/nitm:"); ok {
		return setupGlobalCommands[name]
	}
	return false
}

func validSetupCommand(c setupWorkflow, global bool) bool {
	if setupHarnesses[c.Harness] == "" || (c.Scope != "project" && (c.Scope != "global" || !global)) || !setupPath(c.Path) {
		return false
	}
	name := strings.TrimPrefix(c.Name, "/")
	if strings.HasPrefix(name, "nitm:") || strings.HasPrefix(name, "nitm-") || strings.HasPrefix(name, "$nitm-") {
		base := strings.TrimPrefix(strings.TrimPrefix(strings.TrimPrefix(name, "$nitm-"), "nitm-"), "nitm:")
		if !setupCommands[base] {
			return false
		}
		switch c.Harness {
		case "claude":
			return name == "nitm:"+base && c.Scope == "project" && c.Path == ".claude/commands/nitm/"+base+".md"
		case "cursor":
			return name == "nitm-"+base && c.Scope == "project" && c.Path == ".cursor/commands/nitm-"+base+".md"
		case "copilot":
			return name == "nitm:"+base && c.Scope == "project" && c.Path == ".github/prompts/nitm-"+base+".prompt.md"
		case "codex":
			return c.Name == "$nitm-"+base && c.Scope == "project" && c.Path == ".codex/skills/nitm-"+base+"/SKILL.md"
		case "opencode":
			return name == "nitm:"+base && (c.Scope == "project" || setupGlobalCommands[base]) &&
				(c.Path == "opencode.jsonc" || c.Path == "opencode.json" ||
					c.Scope == "project" && (c.Path == ".opencode/opencode.jsonc" || c.Path == ".opencode/opencode.json") ||
					c.Scope == "global" && setupGlobalCommands[base] && c.Path == "nitm/commands/"+base+".md")
		}
		return false
	}
	if strings.HasPrefix(c.Path, ".claude/commands/nitm/") || strings.HasPrefix(c.Path, ".cursor/commands/nitm-") ||
		strings.HasPrefix(c.Path, ".github/prompts/nitm-") || strings.HasPrefix(c.Path, ".codex/skills/nitm-") ||
		strings.HasPrefix(c.Path, "nitm/commands/") || c.Path == "opencode.jsonc" || c.Path == "opencode.json" ||
		c.Path == ".opencode/opencode.jsonc" || c.Path == ".opencode/opencode.json" {
		return false
	}
	return setupName.MatchString(name) && (c.Scope == "project" || setupGlobalOther.MatchString(c.Path))
}

func decodeSetupFacts(data []byte, root string) (*setupFacts, error) {
	if len(data) > MaxSetupFacts || !utf8.Valid(data) {
		return nil, errSetupFacts
	}
	d := json.NewDecoder(bytes.NewReader(data))
	tree, err := setupTree(d, 0)
	if err != nil {
		return nil, errSetupFacts
	}
	var f setupFacts
	if _, end := d.Token(); end != io.EOF || !setupShape(tree, reflect.TypeOf(f)) || json.Unmarshal(data, &f) != nil || !f.valid(root) {
		return nil, errSetupFacts
	}
	return &f, nil
}

// setupTree reads one value and refuses a repeated key.
func setupTree(d *json.Decoder, depth int) (any, error) {
	t, err := d.Token()
	if err != nil {
		return nil, err
	}
	open, ok := t.(json.Delim)
	if !ok {
		return t, nil
	}
	if depth >= maxSetupDepth {
		return nil, errSetupFacts
	}
	m, list := map[string]any{}, []any{}
	for d.More() {
		key := ""
		if open == '{' {
			t, err := d.Token()
			if err != nil {
				return nil, err
			}
			key, _ = t.(string)
			if _, seen := m[key]; seen {
				return nil, errSetupFacts
			}
		}
		v, err := setupTree(d, depth+1)
		if err != nil {
			return nil, err
		}
		if open == '{' {
			m[key] = v
		} else {
			list = append(list, v)
		}
	}
	if _, err := d.Token(); err != nil {
		return nil, err
	}
	if open == '{' {
		return m, nil
	}
	return list, nil
}

// setupShape requires every object to hold exactly the fields of its struct,
// spelled the same, and null only where t is a pointer. One marked omitempty may
// be left out. The decoder checks the scalars.
func setupShape(v any, t reflect.Type) bool {
	if t.Kind() == reflect.Pointer {
		return v == nil || setupShape(v, t.Elem())
	}
	if v == nil {
		return false
	}
	switch t.Kind() {
	case reflect.Struct:
		m, ok := v.(map[string]any)
		if !ok {
			return false
		}
		known := 0
		for i := range t.NumField() {
			name, optional := strings.CutSuffix(t.Field(i).Tag.Get("json"), ",omitempty")
			field, present := m[name]
			if !present && optional {
				continue
			}
			if !present || !setupShape(field, t.Field(i).Type) {
				return false
			}
			known++
		}
		return known == len(m)
	case reflect.Slice:
		list, ok := v.([]any)
		if !ok {
			return false
		}
		for _, item := range list {
			if !setupShape(item, t.Elem()) {
				return false
			}
		}
	}
	return true
}

func setupPath(p string) bool {
	return len(p) <= maxSetupPath && contract.ValidRepoPath(p) && !strings.ContainsFunc(p, func(r rune) bool { return r == 0 })
}

func oneOf(v string, allowed ...string) bool { return slices.Contains(allowed, v) }

// Node and Go can spell the same Windows checkout differently (case or an 8.3 alias).
func sameSetupRoot(received, root string) bool {
	if received == root {
		return true
	}
	if runtime.GOOS != "windows" || !filepath.IsAbs(received) ||
		!strings.EqualFold(filepath.VolumeName(received), filepath.VolumeName(root)) {
		return false
	}
	a, err := os.Stat(received)
	if err != nil || !a.IsDir() {
		return false
	}
	b, err := os.Stat(root)
	return err == nil && b.IsDir() && os.SameFile(a, b)
}

func (f *setupFacts) valid(root string) bool {
	version := func(v *string) bool { return v == nil || setupVersion.MatchString(*v) }
	sum := func(v *string) bool { return v == nil || setupDigest.MatchString(*v) }
	if f.Schema != setupSchema || !sameSetupRoot(f.Root, root) || !setupDigest.MatchString(f.Definitions) || !version(&f.Package) ||
		!version(f.Installed) || !version(f.Hooks.OpenCode) || !oneOf(f.Type, "repo", "monorepo") ||
		!oneOf(f.Mode, "project", "global") || (f.Mode == "global") != (f.Global != nil) ||
		!oneOf(f.Selection.State, "ok", "unreadable") ||
		!oneOf(f.Factory.Engine, "verified", "missing", "refused", "unsupported", "unchecked") {
		return false
	}
	for _, list := range [][]string{f.Files.Missing, f.Files.Undecided, f.Files.Stale,
		f.Files.Customized, f.Files.Unchecked, f.Files.Left} {
		if len(list) > maxSetupList || slices.ContainsFunc(list, func(p string) bool { return !setupPath(p) }) {
			return false
		}
	}
	if len(f.Files.Placeholders) > maxSetupList || len(f.Guides.Design) > maxSetupList ||
		slices.ContainsFunc(f.Guides.Design, func(p string) bool {
			return !setupPath(p) || filepath.Base(p) != "DESIGN.md" ||
				f.Type == "repo" && !oneOf(p, "DESIGN.md", "docs/DESIGN.md")
		}) {
		return false
	}
	for _, item := range f.Files.Placeholders {
		if !setupPath(item.Path) || !placeholderName.MatchString(item.Name) {
			return false
		}
	}
	for _, list := range [][]string{f.Selection.Exclude, f.Selection.Only, f.Selection.Harnesses} {
		if len(list) > 64 {
			return false
		}
	}
	bad := func(name string) bool { return !setupName.MatchString(name) }
	if slices.ContainsFunc(f.Selection.Exclude, bad) || slices.ContainsFunc(f.Selection.Only, bad) ||
		slices.ContainsFunc(f.Selection.Harnesses, func(h string) bool { return setupHarnesses[h] == "" }) {
		return false
	}
	seen := map[string]bool{}
	for _, t := range f.NotRelevant {
		if setupTopics[t.ID][0] == "" || seen[t.ID] || !setupDigest.MatchString(t.Digest) || len(t.Files) == 0 {
			return false
		}
		seen[t.ID] = true
		for _, list := range [][]string{t.Files, t.Kept, t.Untracked} {
			if len(list) > maxSetupList || slices.ContainsFunc(list, func(p string) bool { return !setupPath(p) }) {
				return false
			}
		}
	}
	if len(f.Files.Wrappers) > maxSetupList || len(f.Files.Dangling) > maxSetupList || len(f.Skills) > maxSetupList || len(f.Commands) > maxSetupList ||
		len(f.Inputs.Files) > maxSetupInputs || len(f.Inputs.Dirs) > maxSetupDirs {
		return false
	}
	for _, w := range f.Files.Wrappers {
		if !setupPath(w.Path) || !oneOf(w.Status, "inlined", "diverged") {
			return false
		}
	}
	for _, l := range f.Files.Dangling {
		if !setupPath(l.Path) || !setupPath(l.Target) {
			return false
		}
	}
	scoped := func(path, scope string, global *regexp.Regexp) bool {
		return scope == "project" && setupPath(path) || scope == "global" && f.Global != nil && global.MatchString(path)
	}
	for _, s := range f.Skills {
		if bad(s.Name) || !scoped(s.Path, s.Scope, setupGlobalSkill) || !sum(s.SHA256) {
			return false
		}
	}
	for _, c := range f.Commands {
		if !validSetupCommand(c, f.Global != nil) {
			return false
		}
	}
	if len(f.Absent) > len(setupCommands) || slices.ContainsFunc(f.Absent, func(name string) bool {
		base, ok := strings.CutPrefix(name, "nitm:")
		return !ok || !setupCommands[base]
	}) {
		return false
	}
	for _, in := range f.Inputs.Files {
		if !setupPath(in.Path) || !sum(in.SHA256) {
			return false
		}
	}
	if slices.ContainsFunc(f.Inputs.Dirs, func(p string) bool { return p != "." && !setupPath(p) }) ||
		f.Inputs.GitCommon != nil && !sum(f.Inputs.GitCommon.SHA256) {
		return false
	}
	if g := f.Global; g != nil {
		if len(g.Units) > maxSetupList || !version(g.Version) {
			return false
		}
		configs := map[string]bool{}
		for _, config := range g.Configs {
			if !oneOf(config.Path, "opencode.json", "opencode.jsonc") || configs[config.Path] || !sum(config.SHA256) {
				return false
			}
			configs[config.Path] = true
		}
		for _, u := range g.Units {
			if !validSetupGlobalKey(u.Key) || !oneOf(u.State, "intact", "customized", "missing", "review", "unowned") {
				return false
			}
		}
	}
	return true
}
