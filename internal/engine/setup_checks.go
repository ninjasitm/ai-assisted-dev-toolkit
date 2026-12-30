package engine

// The setup checks. Each looks at files as data: nothing here runs, imports or
// fetches anything a project names.

import (
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
)

const setupToolkit = "nitm-ai-assisted-dev-toolkit"

// maxSetupItems bounds what one finding names, and the search for repeats.
const maxSetupItems = 1000

type setupCheck struct {
	*setupFiles
	facts                   *setupFacts
	out                     setupFindings
	ran                     []string
	configs                 []map[string]json.RawMessage // OpenCode's, that could be read
	badConfig               bool
	gone                    map[[2]string]bool // links links() judged: from, to
	claudeDeny              []string
	claudeReadsSharedSkills bool
	bytes                   *int
	notNeeded               []string // suggestions the project marked
}

func add(list *[]setupFinding, id string, items ...string) {
	i := slices.IndexFunc(*list, func(f setupFinding) bool { return f.ID == id })
	if i < 0 {
		*list = append(*list, setupFinding{ID: id, Items: []string{}})
		i = len(*list) - 1
	}
	for _, item := range items {
		if f := &(*list)[i]; len(f.Items) < maxSetupItems && !slices.Contains(f.Items, item) {
			f.Items = append(f.Items, item)
		}
	}
}

func (c *setupCheck) gap(id string, items ...string)  { add(&c.out.Gaps, id, items...) }
func (c *setupCheck) open(id string, items ...string) { add(&c.out.Unchecked, id, items...) }

// checked says these were looked at; those without a finding passed.
func (c *setupCheck) checked(ids ...string) { c.ran = append(c.ran, ids...) }

// unproven drops a required check that can't be proven here; it is shown as
// unchecked and never as passed.
func (c *setupCheck) unproven(id string) {
	c.out.Required = slices.DeleteFunc(c.out.Required, func(r string) bool { return r == id })
}

func (c *setupCheck) has(harness string) bool {
	return slices.Contains(c.facts.Selection.Harnesses, harness)
}

var commandTools = []string{"claude", "copilot", "cursor", "opencode"} // Codex has no project commands

// required is every check that must hold here, worked out apart from the checks
// themselves, so one that was skipped is noticed.
func (c *setupCheck) required() []string {
	ids := []string{"selection", "harness", "version.major", "entry.missing", "entry.empty", "entry.link", "files.missing",
		"files.placeholders", "links.needed", "skills.missing", "skills.invalid", "skills.duplicate", "skills.denied",
		"commands.missing", "commands.empty", "commands.link", "commands.script", "upgrade.review"}
	if c.facts.Factory.Requested {
		ids = append(ids, "factory.parts", "factory.engine")
	}
	if c.facts.Hooks.Requested && c.has("opencode") {
		ids = append(ids, "hooks.supported", "hooks.registration")
	}
	if c.facts.Global != nil {
		ids = append(ids, "global.missing")
	}
	return ids
}

// run checks everything and leaves no list out, so the record is complete.
func (c *setupCheck) run() {
	c.out = setupFindings{Gaps: []setupFinding{}, Unchecked: []setupFinding{}, Passed: []string{}, NotRelevant: []setupUnneeded{}, Required: []string{}}
	c.runAll()
	for _, list := range [][]setupFinding{c.out.Gaps, c.out.Unchecked} {
		for _, f := range list {
			slices.Sort(f.Items) // some were found through maps
		}
	}
}

func (c *setupCheck) runAll() {
	f := c.facts
	if f == nil {
		c.open("facts")
		return
	}
	if f.Selection.State != "ok" {
		c.open("selection")
		return
	}
	c.out.NotRelevant = append(c.out.NotRelevant, f.NotRelevant...)
	c.out.Required = c.required()
	// No saved selection means the default one; a broken file means neither.
	config, ok := c.settings(".nitm/toolkit.json")
	if !ok || !validPlaceholderDocs(c.root, config["placeholderDocs"]) {
		c.open("selection")
	}
	var marks []string
	if decodeSetting(config["notNeeded"], &marks) {
		c.notNeeded = marks
	}
	c.checked("selection")
	if c.has("antigravity") {
		c.unproven("harness")
	} else {
		c.checked("harness")
	}
	if len(f.Selection.Harnesses) == 0 {
		c.open("harness.none")
	}
	if c.has("antigravity") {
		c.open("harness.unsupported")
	}
	c.version()
	c.upgradeReview()
	c.inputs()
	c.readConfigs()
	c.instructions()
	c.links()
	c.skills()
	c.commands()
	c.factory()
	c.filesFound()
	c.hooks()
	c.global()
	if c.cut || c.ctx.Err() != nil {
		c.open("time")
	}
	c.guides() // optional reads never consume the required checks' budget
	c.roadmap()
	c.marked()
	for _, id := range c.ran {
		group, _, _ := strings.Cut(id, ".")
		failed := slices.ContainsFunc(c.out.Gaps, func(g setupFinding) bool { return g.ID == id })
		// Something unread in a group leaves the rest of it unproven.
		unread := slices.ContainsFunc(c.out.Unchecked, func(g setupFinding) bool {
			other, _, _ := strings.Cut(g.ID, ".")
			return other == group && setupUnchecked[g.ID].required
		})
		if !failed && !unread {
			c.out.Passed = append(c.out.Passed, id)
		}
	}
}

func (c *setupCheck) upgradeReview() {
	// Anything there, a link too, means the review isn't done.
	if !c.missing(inProject + ".nitm/UPGRADE-REVIEW.md") {
		c.gap("upgrade.review")
	}
	c.checked("upgrade.review")
}

// roadmap asks the roadmap's own reader, after proving its files are plain ones
// of a bounded size. It writes nothing; a stale Markdown file is left to sync.
func (c *setupCheck) roadmap() {
	for _, rel := range []string{roadmap.JSONPath, roadmap.MarkdownPath, "docs/roadmap-notes.md"} {
		if c.unread(inProject + rel) {
			c.open("roadmap.state.unread")
			return
		}
	}
	report, err := roadmap.OpenContext(c.ctx, c.root).Inspect()
	if err != nil {
		c.open("roadmap.state.unread")
		return
	}
	switch report.Status {
	case roadmap.StatusStale:
	case roadmap.StatusConsistent:
		notes, _ := c.file(inProject + "docs/roadmap-notes.md")
		if report.Roadmap != nil && len(report.Roadmap.Initiatives) == 0 && !blank(notes) {
			c.gap("roadmap.state")
		}
		c.checked("roadmap.state")
	default:
		c.gap("roadmap.state")
	}
}

// marked moves what the project doesn't need out of the findings.
func (c *setupCheck) marked() {
	for _, id := range []string{"deploy.guide", "design.guide"} {
		if !slices.Contains(c.notNeeded, id) {
			continue
		}
		open := func(f setupFinding) bool { return f.ID == id || f.ID == id+".unread" }
		if !slices.ContainsFunc(c.out.Gaps, open) && !slices.ContainsFunc(c.out.Unchecked, open) {
			continue
		}
		c.out.Gaps = slices.DeleteFunc(c.out.Gaps, open)
		c.out.Unchecked = slices.DeleteFunc(c.out.Unchecked, open)
		c.ran = slices.DeleteFunc(c.ran, func(ran string) bool { return ran == id })
		c.out.NotNeeded = append(c.out.NotNeeded, id)
	}
}

// ReadSetupMark checks the current project choice after an interrupted reply.
func ReadSetupMark(ctx context.Context, root, id string) (marked, known bool) {
	if !ValidSetupMark(id) {
		return false, false
	}
	c := setupCheck{setupFiles: newSetupFiles(ctx, root)}
	config, ok := c.settings(".nitm/toolkit.json")
	if !ok || !validPlaceholderDocs(root, config["placeholderDocs"]) {
		return false, false
	}
	raw, present := config["notNeeded"]
	if !present {
		return false, true
	}
	var marks []string
	if !decodeSetting(raw, &marks) || slices.ContainsFunc(marks, func(mark string) bool { return !ValidSetupMark(mark) }) {
		return false, false
	}
	return slices.Contains(marks, id), true
}

// UncheckedSetupMark shows the saved choice without claiming any check ran.
func UncheckedSetupMark(root, id string, marked bool) SetupReport {
	c := setupCheck{}
	c.open("incomplete")
	if marked && ValidSetupMark(id) {
		c.out.NotNeeded = append(c.out.NotNeeded, id)
	}
	return setupReport(root, nil, c.out.render())
}

func (c *setupCheck) version() {
	const file = ".toolkit-version"
	if g := c.facts.Global; g != nil && g.Version != nil {
		c.versionIs(*g.Version)
	}
	if c.facts.Installed == nil {
		c.open("version.unknown")
		return
	}
	data, _ := c.file(inProject + file)
	if c.unread(inProject + file) {
		c.open("files.unread", file)
	} else if strings.TrimSpace(string(data)) != *c.facts.Installed {
		c.open("files.changed", file)
	}
	c.versionIs(*c.facts.Installed)
	c.checked("version.major", "version.update")
}

func (c *setupCheck) versionIs(installed string) {
	switch order, major := compareSetupVersions(installed, c.facts.Package); {
	case order > 0:
		c.open("version.newer")
	case major:
		c.gap("version.major")
	case order < 0:
		c.gap("version.update")
	}
}

// compareSetupVersions orders two valid versions. A prerelease comes before its
// release; between two prereleases of one release, only equality is known.
func compareSetupVersions(a, b string) (order int, major bool) {
	x, y := setupVersion.FindStringSubmatch(a), setupVersion.FindStringSubmatch(b)
	for i := 1; i <= 3; i++ {
		m, _ := strconv.Atoi(x[i])
		n, _ := strconv.Atoi(y[i])
		if m != n {
			if m < n {
				return -1, i == 1
			}
			return 1, i == 1
		}
	}
	switch {
	case x[4] == y[4]:
		return 0, false
	case x[4] == "":
		return 1, false
	}
	return -1, false
}

// inputs compares what Node read with what is there now.
func (c *setupCheck) inputs() {
	compare := func(p place, sum *string, name string) {
		want := printMissing
		if sum != nil {
			want = *sum
		}
		switch got := c.look(p); {
		case got == printUnread:
			c.open("files.unread", name)
		case got != want:
			c.open("files.changed", name)
		}
	}
	for _, in := range c.facts.Inputs.Files {
		compare(inProject+in.Path, in.SHA256, in.Path)
	}
	if g := c.facts.Global; g != nil {
		for _, config := range g.Configs {
			compare(inGlobal+config.Path, config.SHA256, config.Path)
		}
	}
	if shared := c.facts.Inputs.GitCommon; shared != nil {
		compare(gitCommon, shared.SHA256, ".git")
	}
	for _, dir := range c.facts.Inputs.Dirs {
		if c.look(listing+dir) == printUnread {
			c.open("files.unread", dir)
		}
	}
}

func isFactoryPart(p string) bool {
	return strings.Contains("/"+p, "/skills/factory/") || strings.HasPrefix(path.Base(p), "factory.") || strings.HasPrefix(p, "factory/")
}

// filesFound turns Node's lists into findings. It runs last: a missing file that
// another check named already is one problem, not two.
func (c *setupCheck) filesFound() {
	f := c.facts
	for _, p := range f.Files.Missing {
		skill := ""
		if path.Base(p) == "SKILL.md" {
			skill = path.Base(path.Dir(p))
		}
		named := slices.ContainsFunc(c.out.Gaps, func(g setupFinding) bool {
			return slices.Contains(g.Items, p) || g.ID == "skills.missing" && slices.Contains(g.Items, skill)
		})
		switch {
		case p == "DEPLOY.md" || isFactoryPart(p) || named: // dedicated checks report these
		case c.unread(inProject + p):
			c.open("files.unread", p)
		case !c.missing(inProject + p):
			c.open("files.changed", p)
		default:
			c.gap("files.missing", p)
		}
	}
	for _, item := range f.Files.Placeholders {
		if item.Path != "DEPLOY.md" {
			c.gap("files.placeholders", "{{"+item.Name+"}} in "+item.Path)
		}
	}
	for id, list := range map[string][]string{"files.undecided": f.Files.Undecided, "files.stale": f.Files.Stale,
		"files.held": f.Files.Left} {
		if len(list) > 0 {
			c.gap(id, list...)
		}
	}
	for _, w := range f.Files.Wrappers {
		c.gap("files.wrappers", w.Path)
	}
	if len(f.Files.Unchecked) > 0 {
		c.open("files.unread", f.Files.Unchecked...)
	}
	c.checked("files.missing", "files.placeholders", "files.undecided", "files.wrappers", "files.stale", "files.held")
}

var deployPlaceholder = regexp.MustCompile(`\{\{[A-Z][A-Z0-9_]*\}\}`)

func (c *setupCheck) guides() {
	if c.facts.Guides.Deploy {
		const mergeDestinations = "Merging into the default branch deploys to"
		at := inProject + "DEPLOY.md"
		data, ok := c.file(at)
		switch {
		case c.unread(at) || !plainText(data):
			c.open("deploy.guide.unread")
		case !ok:
			c.gap("deploy.guide", guideMissing)
		default:
			g := parseDeployGuide(string(data))
			// Setup can call more text unfinished without changing what an
			// existing deploy guide authorizes or the gate understands.
			for _, section := range g {
				for name, value := range section {
					if strings.HasPrefix(strings.TrimSpace(value), "not known yet") || deployPlaceholder.MatchString(value) {
						section[name] = ""
					}
				}
			}
			mergeTargets := g["merging"][mergeDestinations]
			envs := slices.DeleteFunc(slices.Sorted(maps.Keys(g)), func(name string) bool { return oneOf(name, "rules", "merging") })
			if mergeTargets == "" {
				c.gap("deploy.guide", "Merging target")
			}
			if len(envs) == 0 && !strings.EqualFold(mergeTargets, "none") {
				c.gap("deploy.guide", "Deployment environments")
			}
			for _, env := range envs {
				for _, field := range g.missing(env) {
					if oneOf(env, "staging", "production") {
						field += " in " + env
					}
					c.gap("deploy.guide", field)
				}
			}
			if mergeTargets != "" && !strings.EqualFold(mergeTargets, "none") {
				for target := range strings.SplitSeq(strings.ToLower(mergeTargets), ",") {
					if g[strings.TrimSpace(target)] == nil {
						c.gap("deploy.guide", "Merging names an environment without a section")
					}
				}
			}
			c.checked("deploy.guide")
		}
	}
	if len(c.facts.Guides.Design) > 0 {
		unread, empty := false, false
		for _, rel := range c.facts.Guides.Design {
			at := inProject + rel
			data, ok := c.file(at)
			switch {
			case c.unread(at) || !plainText(data):
				unread = true
			case ok && !blank(data):
				c.checked("design.guide")
				return
			case ok:
				empty = true
			}
		}
		if c.linkedDesign() {
			c.checked("design.guide")
			return
		}
		switch {
		case unread:
			c.open("design.guide.unread")
		case empty:
			c.gap("design.guide")
		default:
			c.gap("design.guide", guideMissing)
		}
	}
}

var designDoc = regexp.MustCompile(`(?i)design[^/]*\.mdc?$`)

// linkedDesign reports a design document of the project that AGENTS.md links
// to. Dot folders hold tool and toolkit files, which are no such document.
func (c *setupCheck) linkedDesign() bool {
	data, _ := c.file(inProject + "AGENTS.md")
	for _, line := range strings.Split(string(data), "\n") {
		for _, to := range linkedFrom("AGENTS.md", line) {
			if !designDoc.MatchString(to) || !setupPath(to) || strings.HasPrefix(to, ".") || strings.Contains(to, "/.") {
				continue
			}
			if text, ok := c.file(inProject + to); ok && plainText(text) && !blank(text) {
				return true
			}
		}
	}
	return false
}

// leadLine is how the toolkit's thin files hand over to the text they stand for.
var leadLine = regexp.MustCompile(`(?i)^(read and follow|follow|\*\*critical: read:?\*\*:?)\s`)

// links judges the links to retired files that are gone. One is only in the way
// when a chosen command or skill hands over to it.
func (c *setupCheck) links() {
	c.gone = map[[2]string]bool{}
	list := c.facts.Files.Dangling
	if len(list) >= maxSetupList {
		c.open("incomplete") // cut short, so the worst may not be in it
	}
	for _, l := range list {
		at := inProject + l.Path
		text, ok := c.file(at)
		switch {
		case c.unread(at):
			c.open("files.unread", l.Path)
			continue
		case !ok || !c.missing(inProject+l.Target):
			c.open("files.changed", l.Path)
			continue
		}
		c.gone[[2]string{l.Path, l.Target}] = true
		if c.chosen(l.Path) && handsOver(l.Path, string(text), l.Target) {
			c.gap("links.needed", l.Path)
		} else {
			c.gap("links.retired", l.Path)
		}
	}
	c.checked("links.needed", "links.retired")
}

// chosen reports whether p is a selected command or skill of this project.
func (c *setupCheck) chosen(p string) bool {
	return slices.ContainsFunc(c.facts.Skills, func(s setupSkill) bool { return s.Scope == "project" && s.Path == p }) ||
		slices.ContainsFunc(c.facts.Commands, func(s setupWorkflow) bool {
			return s.Scope == "project" && s.Path == p && c.has(s.Harness)
		})
}

func handsOver(rel, text, target string) bool {
	for _, line := range strings.Split(text, "\n") {
		if line = strings.TrimSpace(line); leadLine.MatchString(line) && (slices.Contains(linkedFrom(rel, line), target) ||
			strings.Contains(line, "`"+target+"`") || strings.Contains(line, "`"+target+"/`")) {
			return true
		}
	}
	return false
}

// ---- Instructions loaded every time ----

const maxImportDepth = 5

var (
	importMark      = regexp.MustCompile(`(?:^|\s)@([^\s` + "`" + `]+)`)
	setupCode       = regexp.MustCompile("`[^`]*`")
	sharedSkillPath = regexp.MustCompile(`(?:^|[\s` + "`" + `('"])((?:\.\.?/)*\.agents/skills)(?:/|[\s` + "`" + `)'".,;:]|$)`)
	skillDirection  = regexp.MustCompile(`(?i)\b(?:read|use|open|consult|load|follow|see)\b`)
	skillNegation   = regexp.MustCompile(`(?i)\b(?:(?:can)?not|never|avoid|\w+n['’]t)\b`)
)

// ambient collects one tool's always-loaded files, each once.
type ambient struct {
	c      *setupCheck
	seen   map[string]bool
	bytes  int
	unread bool
	skills bool
}

func (a *ambient) load(rel string) (string, bool) {
	data, ok := a.c.file(inProject + rel)
	if a.c.unread(inProject+rel) || !plainText(data) {
		a.c.open("entry.unread", rel)
		a.unread = true
	}
	if ok && !a.seen[rel] {
		a.seen[rel] = true
		a.bytes += len(data)
	}
	return string(data), ok
}

// imports follows Claude's @path lines outside code.
func (a *ambient) imports(rel, text string, depth int) {
	fenced := false
	for _, line := range strings.Split(text, "\n") {
		if t := strings.TrimSpace(line); strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
			fenced = !fenced
			continue
		}
		if fenced {
			continue
		}
		for _, m := range sharedSkillPath.FindAllStringSubmatchIndex(line, -1) {
			target := line[m[2]:m[3]]
			lead := line[:m[2]]
			lead = lead[strings.LastIndexAny(lead, ".!?;\n")+1:]
			if (target == ".agents/skills" || path.Join(path.Dir(rel), target) == ".agents/skills") &&
				skillDirection.MatchString(lead) && !skillNegation.MatchString(lead) {
				a.skills = true
			}
		}
		if !strings.Contains(line, "@") {
			continue
		}
		for _, m := range importMark.FindAllStringSubmatch(setupCode.ReplaceAllString(line, "``"), -1) {
			target := strings.TrimRight(m[1], ".,;:!?)\"'")
			to := path.Join(path.Dir(rel), target)
			if strings.HasPrefix(target, "~") || path.IsAbs(target) || to == ".." || strings.HasPrefix(to, "../") {
				if strings.Contains(target, "/") {
					a.c.open("entry.outside")
				}
				continue
			}
			if !setupPath(to) || a.seen[to] || depth == 0 || path.Ext(target) == "" && !strings.Contains(target, "/") {
				continue
			}
			next, ok := a.load(to)
			if ok {
				a.imports(to, next, depth-1)
			} else if a.c.missing(inProject+to) && path.Ext(target) == ".md" {
				a.c.gap("entry.import", to)
			}
		}
	}
}

// folder loads the files below dir that keep accepts, by their frontmatter.
func (a *ambient) folder(dir, suffix string, deep int, keep func(frontmatter) bool) {
	for _, e := range a.c.list(dir) {
		rel := dir + "/" + e.Name()
		switch {
		case e.IsDir() && deep > 0:
			a.folder(rel, suffix, deep-1, keep)
		case strings.HasSuffix(e.Name(), suffix) && setupPath(rel):
			data, ok := a.c.file(inProject + rel)
			if front, _ := readFrontmatter(string(data)); !ok || keep(front) {
				a.load(rel)
			}
		}
	}
	if a.c.unread(listing + dir) {
		a.c.open("entry.unread", dir)
		a.unread = true
	}
}

func (c *setupCheck) instructions() {
	const agents = "AGENTS.md"
	most, known := 0, false
	for _, h := range c.facts.Selection.Harnesses {
		a := &ambient{c: c, seen: map[string]bool{}}
		entry := agents
		switch h {
		case "claude":
			entry = "CLAUDE.md"
			text, ok := a.load(entry)
			if !ok && c.missing(inProject+entry) {
				if own, found := a.load(".claude/CLAUDE.md"); found {
					entry, text, ok = ".claude/CLAUDE.md", own, true
				}
			}
			if ok {
				a.imports(entry, text, maxImportDepth)
				c.claudeReadsSharedSkills = a.skills
				if c.missing(inProject + agents) {
					// Its own text may be all there is; an import of nothing is not.
					if strings.Contains(text, "@"+agents) {
						c.gap("entry.missing", agents)
					}
				} else if !a.seen[agents] && !c.unread(inProject+agents) {
					if strings.Contains(text, agents) {
						c.gap("entry.mention")
					} else {
						c.gap("entry.link")
					}
				}
			}
			if local, found := a.load("CLAUDE.local.md"); found {
				a.imports("CLAUDE.local.md", local, maxImportDepth)
			}
			a.folder(".claude/rules", ".md", 3, func(f frontmatter) bool { _, scoped := f["paths"]; return !scoped })
			c.checked("entry.mention", "entry.import")
		case "codex":
			if _, own := a.load("AGENTS.override.md"); own {
				entry = "AGENTS.override.md"
			} else {
				a.load(agents)
			}
		case "copilot":
			a.load(agents)
			a.load(".github/copilot-instructions.md")
			a.folder(".github/instructions", ".instructions.md", 3, func(f frontmatter) bool {
				return oneOf(f["applyTo"].text, "**", "**/*")
			})
		case "cursor":
			a.load(agents)
			a.folder(".cursor/rules", ".mdc", 3, func(f frontmatter) bool { return f["alwaysApply"].text == "true" })
		case "opencode":
			a.load(agents)
			c.configuredInstructions(a)
		default:
			continue
		}
		if c.missing(inProject + entry) {
			c.gap("entry.missing", entry)
		}
		for _, rel := range []string{entry, agents} {
			if data, ok := c.file(inProject + rel); ok && a.seen[rel] && blank(data) {
				c.gap("entry.empty", rel)
			}
		}
		if !a.unread {
			known = true
			most = max(most, a.bytes)
		}
	}
	if known {
		c.bytes = &most
	}
	c.checked("entry.missing", "entry.empty", "entry.link")
}

func blank(data []byte) bool     { return len(bytes.TrimSpace(data)) == 0 }
func plainText(data []byte) bool { return utf8.Valid(data) && !bytes.ContainsRune(data, 0) }

func (c *setupCheck) configuredInstructions(a *ambient) {
	for _, config := range c.configs {
		var list []string
		if raw, ok := config["instructions"]; !ok {
			continue
		} else if !decodeSetting(raw, &list) {
			c.open("entry.unread")
			continue
		}
		for _, item := range list {
			rel := strings.TrimPrefix(item, "./")
			dir, pattern := path.Split(rel)
			dir = strings.TrimSuffix(dir, "/")
			switch {
			case !setupPath(rel) || strings.Contains(rel, "://") || strings.ContainsAny(dir, "*?[{") || strings.ContainsAny(pattern, "[{"):
				c.open("entry.outside")
			case !strings.ContainsAny(pattern, "*?"):
				a.load(rel)
			case dir != "":
				for _, e := range c.list(dir) {
					if ok, _ := path.Match(pattern, e.Name()); ok && !e.IsDir() && setupPath(dir+"/"+e.Name()) {
						a.load(dir + "/" + e.Name())
					}
				}
				if c.unread(listing + dir) {
					c.open("entry.unread", dir)
				}
			}
		}
	}
}

// ---- Frontmatter ----

type frontValue struct {
	text  string
	known bool // text is what a YAML reader would give
}

type frontmatter map[string]frontValue

var frontKey = regexp.MustCompile(`^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$`)

// readFrontmatter reads the top-level keys between the first --- lines. ok is
// false when there are none, they never end or a key repeats. It knows only
// plain, quoted and block text; any other value is not known.
func readFrontmatter(text string) (frontmatter, bool) {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	if lines[0] != "---" {
		return nil, false
	}
	end := slices.Index(lines[1:], "---") + 1
	if end == 0 {
		return nil, false
	}
	front := frontmatter{}
	for i := 1; i < end; i++ {
		m := frontKey.FindStringSubmatch(lines[i])
		if m == nil {
			if t := strings.TrimSpace(lines[i]); t == "" || strings.HasPrefix(t, "#") {
				continue
			}
			return nil, false
		}
		if _, twice := front[m[1]]; twice {
			return nil, false
		}
		var more []string
		listed := false
		for i+1 < end && (strings.HasPrefix(lines[i+1], " ") || strings.HasPrefix(lines[i+1], "\t") ||
			strings.HasPrefix(lines[i+1], "- ") || lines[i+1] == "") {
			i++
			listed = listed || strings.HasPrefix(lines[i], "- ")
			more = append(more, strings.TrimSpace(lines[i]))
		}
		value := frontScalar(strings.TrimSpace(m[2]), strings.TrimSpace(strings.Join(more, " ")))
		value.known = value.known && !listed
		front[m[1]] = value
	}
	return front, true
}

// notText is a plain value that YAML, of either version, may read as something
// other than text.
var notText = regexp.MustCompile(`(?i)^(~|null|true|false|yes|no|on|off|y|n|[-+]?\.(inf|nan)|[-+]?[0-9][0-9_.,:]*(e[-+]?[0-9]+)?|[-+]?\.[0-9_]+(e[-+]?[0-9]+)?|0[xob][0-9a-f_]+|\d{4}-\d{1,2}-\d{1,2}([t ].*)?)$`)

var blockText = regexp.MustCompile(`^[|>][+-]?$`)

func frontScalar(first, more string) frontValue {
	switch {
	case first == "":
		// A nested map or list, or text that starts on the next line.
		return frontValue{"", more == ""}
	case first[0] == '|' || first[0] == '>':
		return frontValue{more, blockText.MatchString(first)}
	case first[0] == '"' || first[0] == '\'':
		body, rest, closed := strings.Cut(first[1:], first[:1])
		rest = strings.TrimSpace(rest)
		return frontValue{strings.TrimSpace(body), closed && more == "" && !strings.Contains(body, `\`) && (rest == "" || rest[0] == '#')}
	case first[0] == '#':
		return frontValue{"", more == ""}
	case strings.ContainsRune("[]{}&*!%@`,", rune(first[0])) || strings.ContainsRune("-?:", rune(first[0])) && (len(first) == 1 || first[1] == ' '):
		return frontValue{first, false}
	}
	text, _, _ := strings.Cut(strings.ReplaceAll(first, "\t", " "), " #")
	text = strings.TrimSpace(text + " " + more)
	return frontValue{text, !strings.Contains(text, ": ") && !strings.HasSuffix(text, ":") && !notText.MatchString(text)}
}

// ---- Settings ----

var openCodeConfigs = []string{"opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"}

// plainJSON turns JSONC into JSON: no comments, no trailing commas.
func plainJSON(data []byte) []byte {
	var out []byte
	comma := -1 // a comma nothing has followed yet
	for i := 0; i < len(data); i++ {
		switch b := data[i]; {
		case b == '"':
			start := i
			for i++; i < len(data) && data[i] != '"'; i++ {
				if data[i] == '\\' {
					i++
				}
			}
			out, comma = append(out, data[start:min(i+1, len(data))]...), -1
		case b == '/' && i+1 < len(data) && data[i+1] == '/':
			for i < len(data) && data[i] != '\n' {
				i++
			}
			out = append(out, '\n')
		case b == '/' && i+1 < len(data) && data[i+1] == '*':
			end := bytes.Index(data[i+2:], []byte("*/"))
			if end < 0 {
				return nil
			}
			i += end + 3
			out = append(out, ' ')
		default:
			if (b == '}' || b == ']') && comma >= 0 {
				out[comma] = ' '
			}
			if b == ',' {
				comma = len(out)
			} else if b != ' ' && b != '\t' && b != '\r' && b != '\n' {
				comma = -1
			}
			out = append(out, b)
		}
	}
	return out
}

// settings reads one JSON or JSONC object; ok is true when there is no file.
func (c *setupCheck) settings(rel string) (map[string]json.RawMessage, bool) {
	data, found := c.file(inProject + rel)
	if !found {
		return nil, c.missing(inProject + rel)
	}
	data = plainJSON(data)
	var out map[string]json.RawMessage
	// The same strictness as for facts: a repeated key has no one meaning.
	d := json.NewDecoder(bytes.NewReader(data))
	if _, err := setupTree(d, 0); err != nil || !utf8.Valid(data) || json.Unmarshal(data, &out) != nil || out == nil {
		return nil, false
	}
	return out, true
}

// decodeSetting reads one setting; null is not a value of any of them.
func decodeSetting(raw json.RawMessage, v any) bool {
	return string(bytes.TrimSpace(raw)) != "null" && json.Unmarshal(raw, v) == nil
}

func validPlaceholderDocs(root string, raw json.RawMessage) bool {
	if raw == nil {
		return true
	}
	var files []string
	if !decodeSetting(raw, &files) || len(files) > 100 {
		return false
	}
	for _, file := range files {
		if !setupPath(file) || strings.ContainsAny(file, `:*?[]{}<>|"`) ||
			strings.ContainsFunc(file, func(r rune) bool { return r < 32 || r >= 127 && r <= 159 || r == 0x2028 || r == 0x2029 }) {
			return false
		}
		for part := range strings.SplitSeq(file, "/") {
			if strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
				return false
			}
		}
		if _, st, err := setupChain(root, file); err == nil && st.IsDir() {
			return false
		}
	}
	return true
}

// claudeDenials reads what Claude's project settings deny.
func (c *setupCheck) claudeDenials() (deny []string) {
	for _, rel := range []string{".claude/settings.json", ".claude/settings.local.json"} {
		config, ok := c.settings(rel)
		var rules map[string]json.RawMessage
		var list []string
		if raw, set := config["permissions"]; set {
			ok = decodeSetting(raw, &rules)
			if raw, set := rules["deny"]; set {
				ok = ok && decodeSetting(raw, &list)
			}
		}
		if !ok {
			c.open("skills.config", rel)
		}
		deny = append(deny, list...)
	}
	return deny
}

func (c *setupCheck) readConfigs() {
	if c.has("claude") {
		c.claudeDeny = c.claudeDenials()
	}
	if !c.has("opencode") {
		return
	}
	for _, rel := range openCodeConfigs {
		config, ok := c.settings(rel)
		if !ok {
			c.badConfig = true
			c.open("skills.config", rel)
		} else if config != nil {
			c.configs = append(c.configs, config)
			// The form before version 2: what it denies is not known here.
			if _, old := config["permission"]; old {
				c.open("skills.config", rel)
			}
		}
	}
}

// ---- Skills ----

var setupSkillRoots = map[string][]string{
	"claude":   {".claude/skills"},
	"codex":    {".agents/skills"},
	"copilot":  {".github/skills", ".claude/skills", ".agents/skills"},
	"cursor":   {".cursor/skills", ".agents/skills"},
	"opencode": {".opencode/skills", ".agents/skills", ".claude/skills"},
}

type skillCopy struct {
	at     place
	folder string
	name   string // as declared; the folder's when that is not known
}

// skillsIn finds the skills of a project folder.
func (c *setupCheck) skillsIn(root string) (found []skillCopy) {
	for _, e := range c.list(root) {
		dir := root + "/" + e.Name()
		if !setupPath(dir) || !e.IsDir() && e.Type()&(fs.ModeSymlink|fs.ModeIrregular) == 0 {
			continue
		}
		at := inProject + dir + "/SKILL.md"
		if c.unread(at) {
			c.open("skills.unread", dir)
		}
		if data, ok := c.file(at); ok {
			copy := skillCopy{at, e.Name(), e.Name()}
			if front, ok := readFrontmatter(string(data)); ok && front["name"].known && front["name"].text != "" {
				copy.name = front["name"].text
			}
			found = append(found, copy)
		}
	}
	if c.unread(listing + root) {
		c.open("skills.unread", root)
	}
	return found
}

// declared checks one SKILL.md: valid, or known to be wrong, or unknown.
func (c *setupCheck) declared(s skillCopy) (valid, known bool) {
	data, _ := c.file(s.at)
	front, ok := readFrontmatter(string(data))
	if !ok {
		return false, true
	}
	name, said := front["name"]
	about, described := front["description"]
	if !said || !described {
		return false, true
	}
	if !name.known || !about.known {
		return false, false
	}
	return name.text == s.folder && about.text != "" && utf8.RuneCountInString(about.text) <= 1024, true
}

func (c *setupCheck) configuredRoots() (roots []string) {
	for _, config := range c.configs {
		raw, ok := config["skills"]
		if !ok {
			continue
		}
		var list []string
		if !decodeSetting(raw, &list) {
			c.open("skills.config")
			continue
		}
		for _, item := range list {
			root := strings.TrimSuffix(strings.TrimPrefix(item, "./"), "/")
			if !setupPath(root) || strings.HasPrefix(root, "~") || strings.Contains(root, ":") {
				c.open("skills.outside")
				continue
			}
			roots = append(roots, root)
		}
	}
	return roots
}

// optional reports a listed part whose absence is no problem: nobody decided
// that it applies, or it belongs to a Factory nobody asked for.
func (c *setupCheck) optional(p, scope string) bool {
	if scope != "project" || !c.missing(inProject+p) {
		return false
	}
	return slices.Contains(c.facts.Files.Undecided, p) || isFactoryPart(p) && !c.facts.Factory.Requested
}

func (c *setupCheck) skills() {
	selected := map[string]setupSkill{}
	if len(c.facts.Skills) == 0 {
		c.open("skills.unlisted")
	}
	for _, s := range c.facts.Skills {
		if c.optional(s.Path, s.Scope) {
			continue
		}
		selected[s.Name] = s
		p := inProject + s.Path
		if s.Scope == "global" {
			p = inGlobal + s.Path
			if !c.has("opencode") {
				c.open("skills.unlisted", s.Name)
			}
		}
		if c.unread(p) {
			c.open("skills.unread", s.Name)
		}
		// Whatever a tool lists by itself, the shipped file is what it is told to read.
		if _, ok := c.file(p); ok {
			switch valid, known := c.declared(skillCopy{p, s.Name, s.Name}); {
			case !known:
				c.open("skills.format", p[2:])
			case !valid:
				c.gap("skills.invalid", p[2:])
			}
		}
	}
	for _, h := range c.facts.Selection.Harnesses {
		roots := slices.Clone(setupSkillRoots[h])
		if len(roots) == 0 {
			continue
		}
		if h == "opencode" {
			roots = append(roots, c.configuredRoots()...)
		}
		copies := map[string][]skillCopy{}
		seen := map[place]bool{}
		for _, root := range roots {
			for _, s := range c.skillsIn(root) {
				if !seen[s.at] {
					seen[s.at] = true
					copies[s.name] = append(copies[s.name], s)
					if s.folder != s.name && selected[s.folder].Name != "" {
						copies[s.folder] = append(copies[s.folder], s)
					}
				}
			}
		}
		for name, s := range selected {
			if s.Scope != "global" || h != "opencode" {
				continue
			}
			if _, ok := c.file(inGlobal + s.Path); ok {
				copies[name] = append(copies[name], skillCopy{inGlobal + s.Path, path.Base(path.Dir(s.Path)), name})
			}
		}
		for name, s := range selected {
			if s.Scope == "global" && h != "opencode" {
				continue
			}
			if len(copies[name]) > 0 {
				continue
			}
			_, shipped := c.file(inProject + s.Path)
			switch {
			case h == "claude" && shipped:
				if !c.claudeReadsSharedSkills {
					c.gap("skills.claude")
				}
			case c.unread(inProject+s.Path) || c.unread(inGlobal+s.Path) && s.Scope == "global":
			default:
				c.gap("skills.missing", name)
			}
		}
		for name, list := range copies {
			_, chosen := selected[name]
			for _, s := range list {
				valid, known := c.declared(s)
				switch {
				case valid:
				case !known && chosen:
					c.open("skills.format", s.at[2:])
				case known && (chosen || selected[s.folder].Name != ""):
					c.gap("skills.invalid", s.at[2:])
				case known:
					c.gap("skills.other", s.at[2:])
				}
				if chosen && c.look(s.at) != c.look(list[0].at) {
					c.gap("skills.duplicate", list[0].at[2:], s.at[2:])
				}
			}
			if chosen {
				c.denied(h, name)
			}
		}
	}
	c.checked("skills.missing", "skills.invalid", "skills.duplicate", "skills.denied", "skills.other")
	if c.has("claude") {
		c.checked("skills.claude")
	}
}

type permissionRule struct{ Action, Resource, Effect string }

func (r permissionRule) odd() bool {
	return r.Action == "" || r.Resource == "" || !oneOf(r.Effect, "allow", "ask", "deny")
}

// denied reads the project's own rules only; the last matching one of a file
// decides.
func (c *setupCheck) denied(harness, name string) {
	switch harness {
	case "opencode":
		for _, config := range c.configs {
			raw, ok := config["permissions"]
			if !ok {
				continue
			}
			var rules []permissionRule
			if !decodeSetting(raw, &rules) || slices.ContainsFunc(rules, permissionRule.odd) {
				c.open("skills.config")
				continue
			}
			deny := false
			for _, r := range rules {
				if wildcard(r.Action, "skill") && wildcard(r.Resource, name) {
					deny = r.Effect == "deny"
				}
			}
			if deny {
				c.gap("skills.denied", name)
			}
		}
	case "claude":
		for _, rule := range c.claudeDeny {
			if rule == "Skill" || strings.HasPrefix(rule, "Skill(") && wildcard(strings.TrimSuffix(rule[6:], ")"), name) {
				c.gap("skills.denied", name)
			}
		}
	}
}

// wildcard matches * and ? in time proportional to both lengths.
func wildcard(pattern, s string) bool {
	if len(pattern) > 256 {
		return false
	}
	p, i, star, mark := 0, 0, -1, 0
	for i < len(s) {
		switch {
		case p < len(pattern) && pattern[p] == '*':
			star, mark = p, i
			p++
		case p < len(pattern) && (pattern[p] == '?' || pattern[p] == s[i]):
			p++
			i++
		case star >= 0:
			mark++
			p, i = star+1, mark
		default:
			return false
		}
	}
	return strings.Trim(pattern[p:], "*") == ""
}

// ---- Commands ----

var (
	markdownLink = regexp.MustCompile(`\]\(([^)\s]+)\)`)
	followLine   = regexp.MustCompile("^Read and follow `([^`]+)`")
	scriptName   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$`)
)

// maxCommandText bounds the text of all commands together, far above what any
// project has.
const maxCommandText = 16 << 20

// commandTexts reads each file the commands lead to once.
type commandTexts struct {
	c     *setupCheck
	seen  map[place]bool
	total int
	known map[string]bool
	run   []string // shell lines, each once
}

// take returns the text at p the first time it is asked for.
func (t *commandTexts) take(p place) string {
	data, ok := t.c.file(p)
	if !ok || t.seen[p] {
		return ""
	}
	t.seen[p] = true
	if t.total += len(data); t.total > maxCommandText || !plainText(data) {
		t.c.open("commands.unread", p[2:])
		return ""
	}
	if blank(data) {
		t.c.gap("commands.empty", p[2:])
	}
	text := string(data)
	for _, code := range codeOf(text) {
		if !t.known[code] {
			t.known[code] = true
			t.run = append(t.run, code)
		}
	}
	return text
}

func (c *setupCheck) commands() {
	for _, h := range commandTools {
		if c.has(h) && !(h == "opencode" && len(c.facts.Absent) > 0) && !slices.ContainsFunc(c.facts.Commands, func(s setupWorkflow) bool { return s.Harness == h }) {
			c.open("commands.unlisted")
		}
	}
	texts := &commandTexts{c: c, seen: map[place]bool{}, known: map[string]bool{}}
	for _, cmd := range c.facts.Commands {
		if !c.has(cmd.Harness) || c.optional(cmd.Path, cmd.Scope) {
			continue
		}
		at := inProject + cmd.Path
		if cmd.Scope == "global" {
			at = inGlobal + cmd.Path
		}
		if c.missing(at) {
			c.gap("commands.missing", cmd.Path)
			continue
		} else if c.unread(at) {
			c.open("commands.unread", cmd.Path)
			continue
		}
		text := texts.take(at)
		if cmd.Scope != "project" {
			continue
		}
		followed := map[string]bool{}
		for _, line := range strings.Split(text, "\n") {
			for _, to := range linkedFrom(cmd.Path, line) {
				if !followed[to] && !c.gone[[2]string{cmd.Path, to}] {
					followed[to] = true
					c.follow(texts, to)
				}
			}
		}
	}
	if c.has("opencode") {
		for _, name := range c.facts.Absent {
			c.gap("commands.missing", name)
		}
	}
	var scripts *setupScripts
	for _, code := range texts.run {
		c.script(&scripts, code)
	}
	c.checked("commands.missing", "commands.empty", "commands.link")
	if slices.ContainsFunc(c.out.Unchecked, func(f setupFinding) bool { return f.ID == "commands.unsupported" }) {
		c.unproven("commands.script")
	} else {
		c.checked("commands.script")
	}
}

// linkedFrom returns the files a line of the command at rel leads to.
func linkedFrom(rel, line string) (targets []string) {
	for _, m := range markdownLink.FindAllStringSubmatch(line, -1) {
		if to, _, _ := strings.Cut(m[1], "#"); to != "" && !strings.Contains(m[1], ":") {
			targets = append(targets, path.Join(path.Dir(rel), to))
		}
	}
	if m := followLine.FindStringSubmatch(line); m != nil {
		targets = append(targets, m[1])
	}
	return targets
}

func (c *setupCheck) follow(texts *commandTexts, to string) {
	at := inProject + to
	switch {
	case !setupPath(to):
		c.open("commands.unread")
	case c.missing(at):
		c.gap("commands.link", to)
	case !c.unread(at):
		texts.take(at)
	// A folder is a fine thing to link to, except where a text is expected.
	case path.Ext(to) == ".md" || c.unread(listing+to) || c.missing(listing+to):
		c.open("commands.unread", to)
	}
}

// codeOf returns the shell lines a Markdown text shows as code.
func codeOf(text string) (code []string) {
	fenced := false
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~") {
			fenced = !fenced
			continue
		}
		if fenced {
			code = append(code, strings.TrimPrefix(line, "$ "))
			continue
		}
		for _, span := range setupCode.FindAllString(line, -1) {
			code = append(code, strings.Trim(span, "` "))
		}
	}
	return code
}

type setupScripts struct {
	root map[string]bool
	by   map[string]map[string]bool // by package name and by folder
}

// readScripts reads the script names of the root package and its declared
// workspaces, one folder deep.
func (c *setupCheck) readScripts() *setupScripts {
	type manifest struct {
		Name       string
		Scripts    map[string]json.RawMessage
		Workspaces json.RawMessage
	}
	read := func(dir string) (m manifest, names map[string]bool) {
		rel := path.Join(dir, "package.json")
		data, ok := c.file(inProject + rel)
		if !ok && !c.missing(inProject+rel) || ok && json.Unmarshal(data, &m) != nil {
			c.open("commands.scripts", rel)
		}
		names = map[string]bool{}
		for name := range m.Scripts {
			names[name] = true
		}
		return m, names
	}
	top, names := read("")
	s := &setupScripts{root: names, by: map[string]map[string]bool{}}
	var patterns []string
	if json.Unmarshal(top.Workspaces, &patterns) != nil {
		var nested struct{ Packages []string }
		_ = json.Unmarshal(top.Workspaces, &nested)
		patterns = nested.Packages
	}
	if data, ok := c.file(inProject + "pnpm-workspace.yaml"); ok {
		for _, line := range strings.Split(string(data), "\n") {
			if item, ok := strings.CutPrefix(strings.TrimSpace(line), "- "); ok {
				patterns = append(patterns, strings.Trim(strings.TrimSpace(item), `"'`))
			}
		}
	}
	for _, pattern := range patterns[:min(len(patterns), 64)] {
		dirs := []string{strings.TrimPrefix(pattern, "./")}
		if parent, ok := strings.CutSuffix(dirs[0], "/*"); ok && setupPath(parent) {
			dirs = nil
			for _, e := range c.list(parent) {
				if e.IsDir() {
					dirs = append(dirs, parent+"/"+e.Name())
				}
			}
		}
		for _, dir := range dirs {
			if !setupPath(dir) || strings.ContainsAny(dir, "*?![{") {
				continue
			}
			m, names := read(dir)
			s.by[dir] = names
			if m.Name != "" {
				s.by[m.Name] = names
			}
		}
	}
	return s
}

func scriptFlag(manager, flag string) string {
	switch {
	case manager == "npm" && oneOf(flag, "-w", "--workspace"),
		manager == "pnpm" && oneOf(flag, "--filter", "-F"):
		return "workspace"
	case manager == "pnpm" && oneOf(flag, "-w", "--workspace-root"):
		return "root"
	case oneOf(manager, "npm", "pnpm", "bun") && flag == "--if-present":
		return "optional"
	case oneOf(flag, "-s", "--silent"):
		return "silent"
	}
	return ""
}

// script checks one shell line that runs a package script.
func (c *setupCheck) script(s **setupScripts, code string) {
	steps := strings.Split(code, "&&")
	moved := slices.ContainsFunc(steps, func(step string) bool { return strings.HasPrefix(strings.TrimSpace(step), "cd ") })
	for _, step := range steps {
		parts := strings.Fields(step)
		if len(parts) == 0 || !oneOf(parts[0], "npm", "pnpm", "yarn", "bun") {
			continue
		}
		manager, words := parts[0], parts[1:]
		script, selector := "", ""
		explicit, optional, unsupported := false, false, false
		selectors := 0
		for i := 0; i < len(words) && words[i] != "--"; i++ {
			flag, value, joined := strings.Cut(words[i], "=")
			kind := scriptFlag(manager, flag)
			switch {
			case script != "" && manager != "npm":
				i = len(words)
			case manager == "yarn" && words[i] == "workspace" && script == "" && !explicit && selector == "":
				if i+1 >= len(words) {
					unsupported = true
					break
				}
				i++
				selector = words[i]
			case kind == "workspace" && (script == "" || manager == "npm"):
				selectors++
				if !joined && i+1 < len(words) && words[i+1] != "--" {
					i++
					value = words[i]
				}
				selector = value
				unsupported = unsupported || value == ""
			case kind != "" && (script == "" || manager == "npm"):
				if kind == "optional" {
					optional = true
				}
				if kind == "root" {
					selectors++
					selector = ""
				}
			case strings.HasPrefix(flag, "-"):
				unsupported = true
			case words[i] == "run" && script == "" && !explicit:
				explicit = true
			case script != "":
			default:
				script = words[i]
				if manager == "npm" && !explicit && !oneOf(script, "test", "start") {
					i = len(words)
				}
			}
		}
		if manager == "npm" && !explicit && script != "" && !oneOf(script, "test", "start") && !unsupported {
			continue
		}
		legacy := false
		for _, word := range words {
			if word == "--" {
				break
			}
			legacy = legacy || oneOf(word, "test", "start")
			if unsupported && word == "run" {
				explicit = true
			}
		}
		if !explicit && !legacy {
			continue
		}
		switch {
		case moved || strings.ContainsAny(code, "|;$<>()\\*") || strings.Contains(strings.ReplaceAll(code, "&&", ""), "&"), unsupported || selectors > 1:
			c.open("commands.unsupported")
		case optional:
			continue
		case !scriptName.MatchString(script):
			c.open("commands.unsupported")
		default:
			if *s == nil {
				*s = c.readScripts()
			}
			names := (*s).root
			if selector != "" {
				names = (*s).by[strings.TrimPrefix(selector, "./")]
			}
			if names == nil {
				c.open("commands.unsupported")
			} else if !names[script] && (manager == "npm" || manager == "pnpm" && (explicit || oneOf(script, "test", "start"))) {
				c.gap("commands.script", script)
			} else if !names[script] {
				c.open("commands.unsupported")
			}
		}
	}
}

// ---- Factory and hooks ----

func (c *setupCheck) factory() {
	f := c.facts
	if !f.Factory.Requested {
		return
	}
	whole := !slices.ContainsFunc(f.Files.Missing, isFactoryPart)
	i := slices.IndexFunc(f.Skills, func(s setupSkill) bool { return s.Name == "factory" })
	if i < 0 {
		whole = false
	} else if at := f.Skills[i]; at.Scope == "global" {
		whole = whole && !c.missing(inGlobal+at.Path)
	} else {
		whole = whole && !c.missing(inProject+at.Path)
	}
	for _, h := range commandTools {
		if c.has(h) && !slices.ContainsFunc(f.Commands, func(s setupWorkflow) bool {
			return s.Harness == h && factoryCommandName(s.Name)
		}) {
			whole = false
		}
	}
	if !whole {
		c.gap("factory.parts")
	}
	switch f.Factory.Engine {
	case "verified":
	case "missing", "refused":
		c.gap("factory.engine")
	default:
		c.open("factory.unverified")
	}
	c.checked("factory.parts", "factory.engine")
}

func factoryCommandName(name string) bool {
	switch name {
	case "factory", "/factory", "nitm:factory", "/nitm:factory", "nitm-factory", "/nitm-factory", "$nitm-factory":
		return true
	default:
		return false
	}
}

func (c *setupCheck) hooks() {
	if !c.facts.Hooks.Requested || !c.has("opencode") {
		return
	}
	if v := c.facts.Hooks.OpenCode; v == nil {
		c.open("hooks.version")
		c.unproven("hooks.supported")
	} else {
		if order, _ := compareSetupVersions(*v, "2.0.0"); order < 0 {
			c.gap("hooks.supported")
		}
		c.checked("hooks.supported")
	}
	c.checked("hooks.registration")
	if c.badConfig {
		c.open("hooks.config")
		return
	}
	on, folder := false, c.installedFolder()
	for _, config := range c.configs {
		raw, ok := config["plugins"]
		if !ok {
			continue
		}
		var list []json.RawMessage
		if !decodeSetting(raw, &list) {
			c.open("hooks.config")
			return
		}
		for _, item := range list {
			var spec string
			if !decodeSetting(item, &spec) {
				var entry struct{ Package string }
				if !decodeSetting(item, &entry) || entry.Package == "" {
					c.open("hooks.config")
					return
				}
				spec = entry.Package
			}
			name, off := strings.CutPrefix(spec, "-")
			if registry, _, _ := strings.Cut(name, "@"); registry == setupToolkit || folder != "" && name == folder {
				on = !off
			}
		}
	}
	if !on {
		c.gap("hooks.registration")
	}
}

// installedFolder is the package folder the installer registered here because
// this version is not on npm, from its private record, or "".
func (c *setupCheck) installedFolder() string {
	var record map[string]struct{ OpenCode string }
	data, ok := c.file(localPlugins)
	if !ok || json.Unmarshal(data, &record) != nil {
		return ""
	}
	folder := record[c.root].OpenCode
	if !filepath.IsAbs(folder) { // also when nothing is recorded for this project
		return ""
	}
	if info, err := os.Stat(filepath.Join(folder, "package.json")); err != nil || !info.Mode().IsRegular() {
		return ""
	}
	return folder
}

// global checks the toolkit's own record of what it shares between projects
// against what Node read from it.
func (c *setupCheck) global() {
	g := c.facts.Global
	if g == nil {
		return
	}
	if g.Pending || !c.missing(globalOpen) {
		c.open("global.pending")
	}
	var record struct {
		Version *string                    `json:"version"`
		Units   map[string]json.RawMessage `json:"units"`
	}
	data, ok := c.file(globalList)
	if !ok || json.Unmarshal(data, &record) != nil || record.Units == nil || record.Version == nil || g.Version == nil || *record.Version != *g.Version {
		c.open("global.record")
	}
	states := map[string]string{}
	for _, u := range g.Units {
		states[u.Key] = u.State
		switch {
		case u.State == "review" || u.State == "unowned":
			c.open("global.units", u.Key)
		case u.State == "missing" && (strings.HasPrefix(u.Key, "agents/") || strings.HasPrefix(u.Key, "rules/")):
			c.gap("global.missing", u.Key) // skills and commands are looked at one by one
		}
	}
	for _, s := range c.facts.Skills {
		if key := path.Dir(s.Path); s.Scope == "global" && states[key] == "" {
			c.open("global.units", key)
		}
	}
	for _, s := range c.facts.Commands {
		if s.Scope != "global" {
			continue
		}
		key := s.Path
		if s.Harness == "opencode" && oneOf(key, "opencode.jsonc", "opencode.json") {
			key = "commands/" + strings.TrimPrefix(s.Name, "/")
		}
		if states[key] == "" && states[strings.TrimSuffix(key, ".md")] == "" {
			c.open("global.units", key)
		}
	}
	c.checked("global.missing")
}
