package engine

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSetupTransientAndRecordedScope(t *testing.T) {
	s := newSetup(t, "codex", "cursor")
	s.put(".nitm/manifest.json", `{"files":{},"harnesses":["codex","cursor"]}`)
	before := s.check()
	s.set("selection.harnesses", []any{"codex"})
	result, _, err := setupCommand(context.Background(), []string{"check", "--root", s.root, "--state", s.state, "--transient"}, strings.NewReader(string(s.raw())))
	if err != nil || result.(SetupReport).Harness != "Codex" {
		t.Fatalf("transient check: %#v %v", result, err)
	}
	after := s.read(nil)
	if after.Harness != before.Harness || len(after.History) != len(before.History) {
		t.Fatalf("transient check overwrote the saved scope: %#v", after)
	}
	s.put(".nitm/manifest.json", `{"files":{},"harnesses":["codex"]}`)
	if got := s.read(nil); !got.Setup.Stale {
		t.Fatalf("changed recorded harnesses were not stale: %#v", got)
	}
	for _, manifest := range []string{
		`{"files":{},"harnesses":"notclaude"}`,
		`{"files":{},"harnesses":["codex",42]}`,
		`{"files":{},"harnesses":["codex","codex"]}`,
		`{"files":{},"harnesses":["codex"],"harnesses":["codex","cursor"]}`,
		`{"files":{}}`,
	} {
		s.put(".nitm/manifest.json", manifest)
		if got := s.read(nil); !got.Setup.Stale {
			t.Fatalf("damaged or absent selection was not stale: %s", manifest)
		}
	}
	s.put(".nitm/manifest.json", `{"files":{},"harnesses":["codex","cursor"]}`)
	s.put(".nitm/toolkit.json", `{"exclude":["cursor"],"only":[]}`)
	if got := s.read(nil); !got.Setup.Stale {
		t.Fatal("a changed effective selection was not stale")
	}
}

func TestSetupAntigravityRecordedScope(t *testing.T) {
	s := newSetup(t, "antigravity")
	r := s.check()
	if !slices.Contains(uncheckedIDs(r), "harness.unsupported") {
		t.Fatalf("unsupported harness must remain unchecked: %+v", r.Setup)
	}
	if got := s.read(nil); got.Setup.Stale {
		t.Fatalf("unchanged antigravity scope was marked stale: %+v", got)
	}
}

func TestSetupHarnessInventoryMatchesNode(t *testing.T) {
	output, err := exec.Command("node", "-e", `process.stdout.write(JSON.stringify(require("../../bin/cli.js").RECORDED_HARNESSES))`).Output()
	if err != nil {
		t.Fatal(err)
	}
	var node []string
	if err := json.Unmarshal(output, &node); err != nil {
		t.Fatal(err)
	}
	engine := make([]string, 0, len(setupHarnesses))
	for name := range setupHarnesses {
		engine = append(engine, name)
	}
	slices.Sort(node)
	slices.Sort(engine)
	if !slices.Equal(node, engine) {
		t.Fatalf("Node %v != engine %v", node, engine)
	}
}

func TestSetupRecordedHarnessesMatchNode(t *testing.T) {
	s := newSetup(t, "codex")
	for _, input := range []string{
		`{"files":{},"harnesses":["codex"],"harnesses":["claude"]}`,
		`{"files":{},"harnesses":["codex"],"harn\u0065sses":["claude"]}`,
		`{"files":{"a":"x","a":"y"},"harnesses":["codex"]}`,
		`{"files":{},"harnesses":"notclaude"}`,
		`{"files":{},"harnesses":["codex",42]}`,
		`{"files":{},"harnesses":["codex","codex"]}`,
		`{"files":{},"harnesses":["unknown"]}`,
		`{"files":{},"harnesses":[]}`,
		`{"files":{},"harnesses":["antigravity"]}`,
		`{"files":{},"harnesses":[`,
	} {
		s.put(".nitm/manifest.json", input)
		got, valid := recordedSetupHarnesses(s.root)
		script := `try {const h=require("../../bin/cli.js").recordedHarnesses({kind:"file",buf:Buffer.from(process.argv[1])}); process.stdout.write(JSON.stringify({valid:true,names:h||[]}));} catch (_) {process.stdout.write(JSON.stringify({valid:false,names:[]}));}`
		output, err := exec.Command("node", "-e", script, input).Output()
		if err != nil {
			t.Fatal(err)
		}
		var node struct {
			Valid bool     `json:"valid"`
			Names []string `json:"names"`
		}
		if err := json.Unmarshal(output, &node); err != nil {
			t.Fatal(err)
		}
		if valid != node.Valid || valid && !slices.Equal(sorted(got), sorted(node.Names)) {
			t.Fatalf("%s: Go (%v,%v), Node (%v,%v)", input, got, valid, node.Names, node.Valid)
		}
	}
}

func TestSetupHistoryCountsRequiredUnchecked(t *testing.T) {
	saved := &savedSetup{Runs: []savedRun{
		{ID: 1, Unchecked: []string{"harness.none", "entry.outside"}},
		{ID: 2, Unchecked: []string{}},
		{ID: 3}, // a pre-field record has no trustworthy count
		{ID: 4, Unchecked: []string{"future.unknown"}},
	}}
	report := setupReport("/orders", saved, nil)
	if report.History[0].Unchecked == nil || *report.History[0].Unchecked != 1 ||
		report.History[1].Unchecked == nil || *report.History[1].Unchecked != 0 ||
		report.History[2].Unchecked != nil || report.History[3].Unchecked != nil {
		t.Fatalf("history unchecked counts: %+v", report.History)
	}
}

// Missing or odd evidence is never a pass: every required input of every tool,
// taken away, made unreadable and filled with nonsense.
func TestSetupNeverPassesWithoutEvidence(t *testing.T) {
	const skill, snippet = ".agents/skills/plan-it/SKILL.md", ".claude/prompt-snippets/plan.md"
	shared := []string{".toolkit-version", "AGENTS.md", skill, "input.json"}
	inputs := map[string][]string{
		"claude":   append([]string{"CLAUDE.md", ".claude/commands/plan.md", snippet, "package.json"}, shared...),
		"codex":    shared,
		"copilot":  append([]string{".github/prompts/plan.prompt.md", snippet, "package.json"}, shared...),
		"cursor":   append([]string{".cursor/commands/plan.md", snippet, "package.json"}, shared...),
		"opencode": append([]string{".opencode/commands/plan.md", snippet, "package.json", "opencode.json"}, shared...),
	}
	breaks := map[string]func(*srig, string){
		"missing": func(s *srig, p string) { os.Remove(p) },
		"a link": func(s *srig, p string) {
			if os.Rename(p, p+".real") != nil || os.Symlink(p+".real", p) != nil {
				s.t.Skip("no links here")
			}
		},
		"a folder":  func(s *srig, p string) { os.Remove(p); os.Mkdir(p, 0o755) },
		"empty":     func(s *srig, p string) { write(s.t, p, "") },
		"blank":     func(s *srig, p string) { write(s.t, p, " \n\n") },
		"not text":  func(s *srig, p string) { write(s.t, p, "\xff\xfe\x00\x01") },
		"too large": func(s *srig, p string) { write(s.t, p, strings.Repeat("x", maxSetupFile+1)) },
	}
	for h, files := range inputs {
		for _, rel := range files {
			for name, change := range breaks {
				t.Run(h+"/"+rel+"/"+name, func(t *testing.T) {
					s := newSetup(t, h)
					s.put("input.json", "{}")
					s.put("opencode.json", `{"plugins":["nitm-ai-assisted-dev-toolkit@7.0.0"]}`)
					s.set("inputs.files", []any{map[string]any{"path": "input.json", "sha256": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"}})
					s.set("hooks", map[string]any{"requested": true, "opencode": "2.6.7"})
					if r := s.check(); r.Setup.Status != "passed" {
						t.Fatalf("whole: %+v", r.Setup)
					}
					change(s, filepath.Join(s.root, filepath.FromSlash(rel)))
					if r := s.read(nil); r.Setup.Status == "passed" {
						t.Fatal("the saved pass still shows")
					}
					if r := s.check(); r.Setup.Status == "passed" {
						t.Fatalf("passed: %+v", r.Setup.Passed)
					}
				})
			}
		}
	}
}

func TestSetupNeverPassesOnOddSettings(t *testing.T) {
	for harness, c := range map[string]struct {
		at    string
		texts []string
	}{
		"opencode": {"opencode.json", []string{`null`, `[]`, `{"skills":null}`, `{"skills":{"a":1}}`, `{"skills":[1]}`, `{"permissions":null}`,
			`{"permissions":[{"action":"skill"}]}`, `{"permissions":[null]}`, `{"permission":{"skill":"deny"}}`, `{"instructions":null}`, `{"instructions":"AGENTS.md"}`,
			`{"skills":[],"skills":["x"]}`}},
		"claude": {".claude/settings.json", []string{`{`, `null`, `{"permissions":null}`, `{"permissions":[]}`, `{"permissions":{"deny":"Skill"}}`, `{"permissions":{"deny":null}}`}},
	} {
		for _, text := range c.texts {
			s := newSetup(t, harness)
			s.put(c.at, text)
			if r := s.check(); r.Setup.Status == "passed" {
				t.Errorf("%s %s passed", c.at, text)
			}
		}
	}
	for _, text := range []string{`null`, `[]`, `{"plugins":null}`, `{"plugins":["nitm-ai-assisted-dev-toolkit@7.0.0",null]}`, `{"plugins":["nitm-ai-assisted-dev-toolkit@7.0.0",{"package":1}]}`} {
		s := newSetup(t, "opencode")
		s.set("hooks", map[string]any{"requested": true, "opencode": "2.6.7"})
		s.put("opencode.json", text)
		if r := s.check(); r.Setup.Status == "passed" {
			t.Errorf("%s passed", text)
		}
	}
	// Facts that name nothing to check prove nothing.
	s := newSetup(t, "codex")
	s.set("skills", []any{})
	s.wantUnchecked("skills.unlisted")
	s = newSetup(t, "cursor")
	s.set("commands", []any{})
	s.wantUnchecked("commands.unlisted")
	s = newSetup(t, "codex")
	s.put(".nitm/toolkit.json", "{")
	s.wantUnchecked("selection")
	s = newSetup(t, "codex")
	s.put(".toolkit-version", "7.0.1\n")
	s.wantUnchecked("files.changed")
}

// Finding 2, and what Node lists as missing is never dropped.
func TestSetupMissingEntryIsABlocker(t *testing.T) {
	for _, h := range []string{"claude", "codex", "copilot", "cursor", "opencode"} {
		s := newSetup(t, h)
		os.Remove(filepath.Join(s.root, "AGENTS.md"))
		s.set("files.missing", []any{"AGENTS.md"})
		r := s.check()
		if r.Setup.Status != "gaps" || len(r.Setup.Gaps) == 0 {
			t.Fatalf("%s: %+v", h, r.Setup)
		}
	}
	s := newSetup(t, "claude")
	os.Remove(filepath.Join(s.root, "AGENTS.md"))
	s.wantGap("entry.missing", "blocker")
}

// Findings 3 and 4.
func TestSetupDeclarationsAreText(t *testing.T) {
	const at = ".agents/skills/plan-it/SKILL.md"
	s := newSetup(t, "claude")
	s.put(at, "no frontmatter\n")
	s.wantGap("skills.invalid", "blocker")
	for _, v := range []string{"null", "~", "Null", "true", "False", "yes", "off", "12", "-1.5e3", "0x1f", ".inf", ".NaN", "2026-12-28",
		"[a]", "{a: b}", "- x", "? x", "!!str x", "&a x", "\n  a: b", "\n  - a", "a\n- b", "'it''s", "a: b", ">2\n  x"} {
		s := newSetup(t, "codex")
		s.put(at, "---\nname: plan-it\ndescription: "+v+"\n---\n")
		if r := s.check(); r.Setup.Status == "passed" {
			t.Errorf("description: %s passed", v)
		}
	}
	for _, v := range []string{`"null"`, "'12'", "Yes, it plans.", "3 ways to plan", ">-\n  12", "plain - text"} {
		s := newSetup(t, "codex")
		s.put(at, "---\nname: plan-it\ndescription: "+v+"\n---\n")
		if r := s.check(); r.Setup.Status != "passed" {
			t.Errorf("description: %s: %+v", v, r.Setup)
		}
	}
}

// Finding 1: a target is read into the check once, however often it is named.
func TestSetupRepeatedLinksCostOnce(t *testing.T) {
	s := newSetup(t, "claude")
	s.put(".claude/prompt-snippets/plan.md", strings.Repeat("word `npm run check` \n", 45000))
	s.put(".claude/commands/plan.md", strings.Repeat("[plan](../prompt-snippets/plan.md)\n", 25000))
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	r := s.check()
	runtime.ReadMemStats(&after)
	if used := after.TotalAlloc - before.TotalAlloc; used > 400<<20 {
		t.Fatalf("%d MiB for two small files", used>>20)
	}
	if r.Setup.Status != "passed" || time.Since(start) > 4*time.Second {
		t.Fatalf("%v %+v", time.Since(start), r.Setup)
	}
	// Many different names are bounded too, and what was left out is unknown.
	var links strings.Builder
	for i := range 40000 {
		links.WriteString("@docs/" + strings.Repeat("a", i%7) + string(rune('a'+i%26)) + strings.Repeat("b", i%11) + time.Duration(i).String() + ".md\n")
	}
	s.put("CLAUDE.md", "@AGENTS.md\n"+links.String())
	if r = s.check(); r.Setup.Status == "passed" {
		t.Fatal("an unfinished check passed")
	}
}

// Finding 5.
func TestSetupDamagedRecordIsNeverAPass(t *testing.T) {
	s := newSetup(t, "codex")
	s.set("files.placeholders", []any{map[string]any{"path": "AGENTS.md", "name": "DEV_PORT"}})
	s.check()
	dir, _ := setupDir(s.root, s.state)
	at := filepath.Join(dir, "setup.json")
	data, _ := os.ReadFile(at)
	fresh := func() map[string]any {
		var m map[string]any
		if json.Unmarshal(data, &m) != nil {
			t.Fatal(string(data))
		}
		return m
	}
	try := func(name string, m map[string]any) {
		text, _ := json.Marshal(m)
		write(t, at, string(text))
		if r := s.read(nil); r.Setup != nil && r.Setup.Status == "passed" {
			t.Errorf("%s: passed", name)
		}
	}
	try("untouched", fresh())
	for key := range fresh() {
		m := fresh()
		delete(m, key)
		try("without "+key, m)
		m[key] = nil
		try("null "+key, m)
	}
	for key := range fresh()["findings"].(map[string]any) {
		m := fresh()
		delete(m["findings"].(map[string]any), key)
		try("without findings."+key, m)
		m[key] = nil
		m["findings"].(map[string]any)[key] = []any{}
		delete(m, key)
		try("empty findings."+key, m)
	}
	m := fresh()
	f := m["findings"].(map[string]any)
	f["gaps"].([]any)[0].(map[string]any)["id"] = "nobody.knows"
	try("unknown gap", m)
	m = fresh()
	delete(m["prints"].(map[string]any), "f:AGENTS.md")
	try("print gone", m)
	m = fresh()
	m["findings"].(map[string]any)["gaps"] = []any{}
	m["runs"].([]any)[0].(map[string]any)["gaps"] = []any{}
	try("gap gone from both", m)
}

// Finding 7.
func TestSetupGlobalEvidence(t *testing.T) {
	rig := func() (*srig, string) {
		s := newSetup(t, "opencode")
		home, _ := os.UserHomeDir()
		s.set("mode", "global")
		s.set("skills", []any{map[string]any{"name": "tdd", "path": "skills/tdd/SKILL.md", "scope": "global", "sha256": nil}})
		s.set("global", map[string]any{"version": "7.0.0", "pending": false, "units": []any{
			map[string]any{"key": "skills/tdd", "state": "intact"}, map[string]any{"key": "agents/red.md", "state": "intact"}}})
		write(t, filepath.Join(home, ".config/opencode/skills/tdd/SKILL.md"), "---\nname: tdd\ndescription: T.\n---\n")
		write(t, filepath.Join(home, setupGlobalState, "state.json"), `{"version":"7.0.0","units":{}}`)
		if r := s.check(); r.Setup.Status != "passed" {
			t.Fatalf("whole: %+v", r.Setup)
		}
		return s, filepath.Join(home, setupGlobalState)
	}
	unit := func(key, state string) []any {
		return []any{map[string]any{"key": "skills/tdd", "state": "intact"}, map[string]any{"key": key, "state": state}}
	}
	s, _ := rig()
	s.set("global.units", unit("agents/red.md", "missing"))
	s.wantGap("global.missing", "blocker")
	s.set("global.units", unit("skills/not-chosen", "missing"))
	if r := s.check(); r.Setup.Status != "passed" {
		t.Fatalf("a skill nobody chose is not needed: %+v", r.Setup)
	}
	s.set("global.units", []any{})
	s.wantUnchecked("global.units")
	s, _ = rig()
	home, _ := os.UserHomeDir()
	write(t, filepath.Join(home, ".config/opencode/opencode.jsonc"), `{"commands":{"nitm:tasks":{"template":"task prompt"}}}`)
	s.set("commands", []any{map[string]any{"name": "nitm:tasks", "harness": "opencode", "path": "opencode.jsonc", "scope": "global"}})
	s.set("global.units", unit("commands/nitm:tasks", "intact"))
	if r := s.check(); r.Setup.Status != "passed" {
		t.Fatalf("the config entry has its own inventory key: %+v", r.Setup)
	}
	s, _ = rig()
	s.set("global.version", nil)
	s.wantUnchecked("global.record")
	for _, text := range []string{"", "{", "[]", "null", `{"units":{}}`, `{"version":"6.0.0","units":{}}`, `{"version":"7.0.0"}`} {
		s, dir := rig()
		write(t, filepath.Join(dir, "state.json"), text)
		s.wantUnchecked("global.record")
	}
	s, dir := rig()
	os.Remove(filepath.Join(dir, "state.json"))
	s.wantUnchecked("global.record")
	s, dir = rig()
	write(t, filepath.Join(dir, "pending.json"), "{}")
	if !s.read(nil).Setup.Stale {
		t.Fatal("an unfinished update must be noticed")
	}
	s.wantUnchecked("global.pending")
}

// Finding 8: an erase during a check wins.
func TestSetupEraseIsFinal(t *testing.T) {
	for _, had := range []bool{false, true} {
		s := newSetup(t, "codex")
		if had {
			s.check()
		}
		setupBeforeSave = func() {
			if err := EraseSetup(s.root, s.state); err != nil {
				t.Error(err)
			}
		}
		r := s.check()
		setupBeforeSave = func() {}
		if r.Setup.Status != "passed" || len(r.History) != 0 {
			t.Fatalf("%+v", r)
		}
		if r = s.read(nil); r.Setup != nil || len(r.History) != 0 {
			t.Fatalf("erased history came back: %+v", r)
		}
		if r = s.check(); len(r.History) != 1 {
			t.Fatal("the next check is kept")
		}
	}
}

// Finding 9.
func TestSetupScopeCoversWhatApplies(t *testing.T) {
	one := map[string]any{"name": "plan-it", "path": ".agents/skills/plan-it/SKILL.md", "scope": "project", "sha256": nil}
	two := map[string]any{"name": "gone", "path": ".agents/skills/gone/SKILL.md", "scope": "project", "sha256": nil}
	s := newSetup(t, "cursor")
	s.set("skills", []any{one, two})
	s.check()
	s.set("skills", []any{two, one})
	if h := s.check().History[1]; h.ChecksChanged {
		t.Fatal("order says nothing")
	}
	s.set("skills", []any{one})
	if h := s.check().History[2]; !h.ChecksChanged || len(h.Fixed) != 0 {
		t.Fatalf("leaving a skill out is no improvement: %+v", h)
	}
	cmd := s.facts["commands"].([]any)[0]
	s.set("commands", []any{cmd, map[string]any{"name": "more", "harness": "cursor", "path": ".cursor/commands/more.md", "scope": "project"}})
	if h := s.check().History[3]; !h.ChecksChanged {
		t.Fatal("other commands are another scope")
	}
}

// A part nobody decided on, or an optional Factory, is no blocker.
func TestSetupOptionalPartsAreNoBlockers(t *testing.T) {
	s := newSetup(t, "cursor")
	add := func(name string) {
		s.facts["skills"] = append(s.facts["skills"].([]any), map[string]any{"name": name, "path": ".agents/skills/" + name + "/SKILL.md", "scope": "project", "sha256": nil})
	}
	add("gh-cli")
	s.set("files.undecided", []any{".agents/skills/gh-cli/SKILL.md"})
	add("factory")
	s.facts["commands"] = append(s.facts["commands"].([]any), map[string]any{"name": "factory", "harness": "cursor", "path": ".cursor/commands/factory.md", "scope": "project"})
	s.set("files.missing", []any{".agents/skills/factory/SKILL.md", ".cursor/commands/factory.md"})
	if r := s.check(); r.Setup.Status != "passed" || !slices.Equal(gapIDs(r), []string{"files.undecided"}) {
		t.Fatalf("%+v", r.Setup)
	}
}

// Issue 38: a link to a retired file is a suggestion, unless a chosen command or
// skill is nothing without that file.
func TestSetupLinksToRetiredFiles(t *testing.T) {
	const skill, target = ".agents/skills/plan-it/SKILL.md", ".agents/skills/gh-cli/SKILL.md"
	front := "---\nname: plan-it\ndescription: P.\n---\n"
	link := func(from string) []any { return []any{map[string]any{"path": from, "target": target}} }
	for _, c := range []struct{ from, text, want string }{
		{"AGENTS.md", "Follow [gh](" + target + ").\n", "links.retired"},
		{skill, front + "See also `" + target + "`.\n", "links.retired"},
		{skill, front + "Read and follow `" + target + "` first.\n", "links.needed"},
		{".cursor/commands/plan.md", "Plan it. More in [gh](../../" + target + ").\n", "links.retired"},
		{".cursor/commands/plan.md", "**CRITICAL: READ:** [gh](../../" + target + ")\n", "links.needed"},
	} {
		s := newSetup(t, "cursor")
		s.put(c.from, c.text)
		s.set("files.dangling", link(c.from))
		r := s.check()
		status := map[string]string{"links.retired": "passed", "links.needed": "gaps"}[c.want]
		if r.Setup.Status != status || !slices.Equal(gapIDs(r), []string{c.want}) {
			t.Errorf("%s %q: %+v", c.from, c.text, r.Setup)
		}
		s.put(target, strings.Replace(front, "plan-it", "gh-cli", 1))
		s.wantUnchecked("files.changed")
	}
	s := newSetup(t, "cursor")
	s.set("files.dangling", times(link("AGENTS.md")[0], maxSetupList))
	s.wantUnchecked("incomplete")
	s.set("files.dangling", times(link("AGENTS.md")[0], maxSetupList+1))
	s.wantUnchecked("facts")
	s.set("files.dangling", link("../AGENTS.md"))
	s.wantUnchecked("facts")
}

// What the installer really writes, with the facts Node really sends: the only
// thing to fix is the placeholders a person fills in, and then it passes.
func TestSetupFreshInstalls(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("needs node")
	}
	module, _ := filepath.Abs("../../bin/doctor-facts.js")
	cli, _ := filepath.Abs("../../bin/cli.js")
	script := `const [cli, facts, root, env, type] = process.argv.slice(1);
console.log = () => {};
if (type) require(cli).cmdInstall(root, { env: env || undefined, [type]: true });
const out = require(facts).setupFacts(root, { env: env || undefined });
// A source checkout ships no packaged engine; everything else is what Node sends.
if (out.factory.engine === 'missing') out.factory.engine = 'verified';
process.stdout.write(JSON.stringify(out));`
	for _, kind := range []string{"repo", "monorepo"} {
		for _, env := range []string{"claude", "codex", "copilot", "cursor", "opencode", ""} {
			t.Run(kind+"/"+env, func(t *testing.T) {
				newSetup(t) // a home of its own
				root, _ := filepath.EvalSymlinks(t.TempDir())
				write(t, filepath.Join(root, "package.json"), "{\"name\":\"x\"}\n")
				write(t, filepath.Join(root, ".git/HEAD"), "ref: refs/heads/main\n")
				run := func(install string) SetupReport {
					out, err := exec.Command(node, "-e", script, cli, module, root, env, install).Output()
					if err != nil {
						t.Fatal(err)
					}
					r, err := CheckSetup(context.Background(), root, t.TempDir(), out)
					if err != nil {
						t.Fatal(err)
					}
					return r
				}
				for _, g := range run(kind).Setup.Gaps {
					if g.Level == "blocker" && g.ID != "files.placeholders" {
						t.Errorf("%+v", g)
					}
				}
				err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
					if err == nil && d.Type().IsRegular() {
						data, _ := os.ReadFile(p)
						return os.WriteFile(p, []byte(strings.NewReplacer("{{", "", "}}", "").Replace(string(data))), 0o644)
					}
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				// A calibrated project still keeps reusable examples. Add a
				// shipped guide back unchanged before asking the actual helper.
				guide := ".agents/skills/writing-plans/SKILL.md"
				example, err := os.ReadFile(filepath.Join("../../src", kind, filepath.FromSlash(guide)))
				if err != nil {
					t.Fatal(err)
				}
				write(t, filepath.Join(root, filepath.FromSlash(guide)), string(example))
				if r := run(""); r.Setup.Status != "passed" {
					t.Errorf("gaps %+v\nunchecked %+v", r.Setup.Gaps, r.Setup.Unchecked)
				}
				if env == "claude" {
					write(t, filepath.Join(root, "AGENTS.md"), "# Orders\nCurrent feature: {{FEATURE_NAME}}\n")
					r := run("")
					i := slices.Index(gapIDs(r), "files.placeholders")
					if i < 0 || r.Setup.Gaps[i].Level != "blocker" || !strings.Contains(r.Setup.Gaps[i].Detail, "{{FEATURE_NAME}} in AGENTS.md") {
						t.Errorf("live placeholder was not a blocker: %+v", r.Setup)
					}
				}
			})
		}
	}
}
