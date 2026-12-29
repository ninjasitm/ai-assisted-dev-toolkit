#!/usr/bin/env bash
# check-parity.sh — Verify shared content parity across template variants.
# Compares assign-tasks and bootstrap files across cursor/claude/github × repo/monorepo.
# Exit code 0 = all in sync, 1 = drift detected.

set -euo pipefail
cd "$(git rev-parse --show-toplevel 2>/dev/null || { cd "$(dirname "$0")/.." && pwd; })"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
NC='\033[0m'

errors=0

# --- Helper ---
check_identical() {
  local label="$1" base="$2" target="$3"
  if [[ ! -f "$base" ]]; then
    printf "${RED}MISSING${NC} %s (base)\n" "$base"
    ((errors += 1))
    return
  fi
  if [[ ! -f "$target" ]]; then
    printf "${RED}MISSING${NC} %s\n" "$target"
    ((errors += 1))
    return
  fi
  if diff -q "$base" "$target" >/dev/null 2>&1; then
    printf "${GREEN}  OK${NC}  %s\n" "$label"
  else
    printf "${RED}DRIFT${NC} %s\n" "$label"
    diff --unified=1 "$base" "$target" | head -20 || true
    echo "  ..."
    ((errors += 1))
  fi
}

extract_section() {
  local file="$1" section="$2"
  awk -v header="## ${section}" '
    $0 == header {
      in_section = 1
    }
    in_section {
      if (seen_header && $0 ~ /^## / && $0 != header) {
        exit
      }
      print
      seen_header = 1
    }
  ' "$file"
}

check_section_match() {
  local label="$1" base="$2" target="$3" section="$4"
  if [[ ! -f "$base" || ! -f "$target" ]]; then
    printf "${YELLOW}SKIP${NC}  %s (file missing)\n" "$label"
    return
  fi
  local base_section target_section
  base_section=$(extract_section "$base" "$section")
  target_section=$(extract_section "$target" "$section")
  if [[ -z "$base_section" || -z "$target_section" ]]; then
    printf "${RED}MISSING${NC} %s [%s] (section header not found)\n" "$label" "$section"
    ((errors += 1))
    return
  fi
  if [[ "$base_section" == "$target_section" ]]; then
    printf "${GREEN}  OK${NC}  %s [%s]\n" "$label" "$section"
  else
    printf "${RED}DRIFT${NC} %s [%s]\n" "$label" "$section"
    diff <(printf '%s\n' "$base_section") <(printf '%s\n' "$target_section") | head -15 || true
    echo "  ..."
    ((errors += 1))
  fi
}

# Compare body text of two files after stripping frontmatter and markdown link targets.
# This allows tool-specific frontmatter and link paths to differ across tools.
check_body_match() {
  local label="$1" base="$2" target="$3"
  if [[ ! -f "$base" ]]; then
    printf "${RED}MISSING${NC} %s (base)\n" "$base"
    ((errors += 1))
    return
  fi
  if [[ ! -f "$target" ]]; then
    printf "${RED}MISSING${NC} %s\n" "$target"
    ((errors += 1))
    return
  fi
  # Extract body (skip frontmatter between first two `---` lines)
  # Then normalize: strip markdown link targets, trim trailing whitespace
  local base_body target_body
  base_body=$(awk 'BEGIN{c=0} /^---$/{c++; next} c>=2' "$base" \
    | sed -E 's/\]\([^)]*\)/](#)/g' \
    | sed -E 's/[[:space:]]+$//')
  target_body=$(awk 'BEGIN{c=0} /^---$/{c++; next} c>=2' "$target" \
    | sed -E 's/\]\([^)]*\)/](#)/g' \
    | sed -E 's/[[:space:]]+$//')
  if [[ "$base_body" == "$target_body" ]]; then
    printf "${GREEN}  OK${NC}  %s\n" "$label"
  else
    printf "${RED}DRIFT${NC} %s\n" "$label"
    diff <(printf '%s\n' "$base_body") <(printf '%s\n' "$target_body") | head -20 || true
    echo "  ..."
    ((errors += 1))
  fi
}

echo "=== Assign-Tasks Parity ==="
echo ""

# Cursor repo is the canonical source for cursor/claude variants
BASE_AT="src/repo/.cursor/commands/nitm-assign-tasks.md"
BASE_AT_CLAUDE="src/repo/.claude/commands/nitm/assign-tasks.md"

check_body_match "repo: cursor ↔ claude (body)" \
  "$BASE_AT" "src/repo/.claude/commands/nitm/assign-tasks.md"

check_identical "repo ↔ monorepo: cursor" \
  "$BASE_AT" "src/monorepo/.cursor/commands/nitm-assign-tasks.md"

check_identical "repo ↔ monorepo: claude" \
  "$BASE_AT_CLAUDE" "src/monorepo/.claude/commands/nitm/assign-tasks.md"

# GitHub prompt variants share PM sections but differ in formatting
BASE_GH="src/repo/.github/prompts/nitm-assign-tasks.prompt.md"

check_identical "repo ↔ monorepo: github prompt" \
  "$BASE_GH" "src/monorepo/.github/prompts/nitm-assign-tasks.prompt.md"

# Cross-format: check shared sections between cursor and github prompt
check_body_match "cursor ↔ github prompt (body)" \
  "$BASE_AT" "$BASE_GH"

echo ""
echo "=== Skills Parity ==="
echo ""

check_identical "target CI continuation guide" \
  "src/repo/docs/guides/ci-continuation.md" \
  "src/monorepo/docs/guides/ci-continuation.md"

for skill in issue-tracker $(node -p "require('./bin/global-inventory.json').skills.global.join(' ')"); do
  check_identical "skill: $skill repo ↔ monorepo" \
    "src/repo/.agents/skills/$skill/SKILL.md" \
    "src/monorepo/.agents/skills/$skill/SKILL.md"
done

while IFS=/ read -r kind name; do
  # Namespaced commands are JSONC entries; ponytail files are checked below.
  [[ "$kind" == commands ]] && continue
  check_identical "global setting: $kind/$name repo ↔ monorepo" \
    "src/repo/.opencode/$kind/$name.md" "src/monorepo/.opencode/$kind/$name.md"
done < <(node -e "for (const [k, v] of Object.entries(require('./bin/global-inventory.json').settings.global)) if (k !== 'commands') for (const n of v) console.log(k + '/' + n)")
# OpenCode commands are opencode.jsonc entries now (checked above), not files: the commands kind is skipped here.

if ! node scripts/check-command-parity.js; then
  ((errors += 1))
fi

for skill in $(node -p "require('./bin/global-inventory.json').skills.global.join(' ')"); do
  if ! diff -qr "src/repo/.agents/skills/$skill" "src/monorepo/.agents/skills/$skill" >/dev/null; then
    printf "${RED}DRIFT${NC} skill folder: %s\n" "$skill"
    ((errors += 1))
  fi
done

echo ""
echo "=== Ponytail Parity ==="
echo ""

for skill in ponytail ponytail-audit ponytail-debt ponytail-review; do
  check_identical "skill: $skill repo ↔ monorepo" \
    "src/repo/.agents/skills/$skill/SKILL.md" \
    "src/monorepo/.agents/skills/$skill/SKILL.md"
done

for snippet in ponytail ponytail-audit ponytail-debt ponytail-review; do
  check_identical "prompt-snippet: $snippet repo ↔ monorepo" \
    "src/repo/.claude/prompt-snippets/$snippet.md" \
    "src/monorepo/.claude/prompt-snippets/$snippet.md"
done

for cmd in ponytail ponytail-audit ponytail-debt ponytail-review; do
  check_identical "opencode-command: $cmd repo ↔ monorepo" \
    "src/repo/.opencode/commands/$cmd.md" \
    "src/monorepo/.opencode/commands/$cmd.md"
done

# Note: only ponytail.mdc exists (not 4 variants) — the .cursor/commands/ directory
# has the 4 command variants instead.
check_identical "cursor-rule: ponytail repo ↔ monorepo" \
  "src/repo/.cursor/rules/ponytail.mdc" \
  "src/monorepo/.cursor/rules/ponytail.mdc"

for config in src/repo/.opencode/opencode.jsonc src/monorepo/.opencode/opencode.jsonc; do
  if grep -Fq 'ponytail' "$config"; then
    printf "${RED}FOUND${NC} ponytail plugin registered in template (operator installs it globally): %s\n" "$config"
    ((errors += 1))
  else
    printf "${GREEN}  OK${NC}  ponytail plugin not registered: %s\n" "$config"
  fi
done

for root in .opencode src/repo/.opencode src/monorepo/.opencode; do
  for extension in js mjs ts; do
    plugin="$root/plugins/ponytail.$extension"
    if [[ -e "$plugin" ]]; then
      printf "${RED}FOUND${NC} local ponytail plugin: %s\n" "$plugin"
      ((errors += 1))
    else
      printf "${GREEN}  OK${NC}  local ponytail plugin removed: %s\n" "$plugin"
    fi
  done
done

check_identical "agent-rule: ponytail repo ↔ monorepo" \
  "src/repo/.agents/rules/ponytail.md" \
  "src/monorepo/.agents/rules/ponytail.md"

# .js files for the runtime hooks, .sh and .ps1 for statusline
for hook in ponytail-activate.js ponytail-config.js ponytail-instructions.js ponytail-mode-tracker.js ponytail-runtime.js ponytail-statusline.sh ponytail-statusline.ps1; do
  check_identical "hook: $hook repo ↔ monorepo" \
    "src/repo/hooks/$hook" \
    "src/monorepo/hooks/$hook"
done

echo ""
echo "=== Ponytail Wrapper Parity ==="
echo ""

# Rules snippet
check_identical "rules-snippet: ponytail repo ↔ monorepo" \
  "src/repo/.claude/rules-snippets/ponytail.md" \
  "src/monorepo/.claude/rules-snippets/ponytail.md"

# OpenCode rules
check_identical "opencode-rule: ponytail repo ↔ monorepo" \
  "src/repo/.opencode/rules/ponytail.md" \
  "src/monorepo/.opencode/rules/ponytail.md"

# Claude commands
for cmd in ponytail ponytail-audit ponytail-debt ponytail-review; do
  check_identical "claude-command: $cmd repo ↔ monorepo" \
    "src/repo/.claude/commands/$cmd.md" \
    "src/monorepo/.claude/commands/$cmd.md"
done

# Cursor commands
for cmd in ponytail ponytail-audit ponytail-debt ponytail-review; do
  check_identical "cursor-command: $cmd repo ↔ monorepo" \
    "src/repo/.cursor/commands/$cmd.md" \
    "src/monorepo/.cursor/commands/$cmd.md"
done

# GitHub prompts
for cmd in ponytail ponytail-audit ponytail-debt ponytail-review; do
  check_identical "github-prompt: $cmd repo ↔ monorepo" \
    "src/repo/.github/prompts/$cmd.prompt.md" \
    "src/monorepo/.github/prompts/$cmd.prompt.md"
done

# opencode.jsonc
# opencode.jsonc: the nitm commands are entries, not files. An entry may differ between the layouts only when its
# layout-specific command file differs too (monorepo bootstrap and review wording).
OPENCODE_NODE='
const fs = require("fs");
const [a, b] = process.argv.slice(2);
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1")).commands;
const A = read(a), B = read(b);
const want = "bootstrap bootstrap-patch bootstrap-upgrade constitution create-skill specify plan tasks assign-tasks implement implement-feature implement-fixes playwright-test review review-pr review-staged commit-push release-notes factory autonomously".split(" ").map((n) => "nitm:" + n).sort();
const bad = [];
for (const [side, obj] of [["repo", A], ["monorepo", B]]) {
  const keys = Object.keys(obj).filter((k) => k.startsWith("nitm:")).sort();
  if (JSON.stringify(keys) !== JSON.stringify(want)) bad.push(side + ": nitm entries are not the 20 commands");
}
for (const k of want) {
  if (JSON.stringify(A[k]) === JSON.stringify(B[k])) continue;
  const name = k.slice(5);
  const f = (root) => `${root}/.claude/commands/nitm/${name}.md`;
  const same = fs.existsSync(f("src/repo")) && fs.existsSync(f("src/monorepo")) &&
    fs.readFileSync(f("src/repo")).equals(fs.readFileSync(f("src/monorepo")));
  if (same || !fs.existsSync(f("src/monorepo"))) bad.push(k + " differs but its layout command file does not");
}
if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
'
if node - "src/repo/.opencode/opencode.jsonc" "src/monorepo/.opencode/opencode.jsonc" <<<"$OPENCODE_NODE"; then
  printf "  OK  opencode.jsonc: 20 nitm entries in both layouts; differing entries have layout command files\n"
else
  printf "${RED}DRIFT${NC} opencode.jsonc nitm entries\n"
  ((errors += 1))
fi

echo ""
echo "=== orient-to-recent-work Parity ==="
echo ""

check_identical "skill: orient-to-recent-work repo ↔ monorepo" \
  "src/repo/.agents/skills/orient-to-recent-work/SKILL.md" \
  "src/monorepo/.agents/skills/orient-to-recent-work/SKILL.md"

check_identical "cursor-rule: orient-to-recent-work repo ↔ monorepo" \
  "src/repo/.cursor/rules/orient-to-recent-work.mdc" \
  "src/monorepo/.cursor/rules/orient-to-recent-work.mdc"

echo ""
echo "=== AGENTS.md PM Section Parity ==="
echo ""

check_section_match "AGENTS.md repo ↔ monorepo" \
  "src/repo/AGENTS.md" "src/monorepo/AGENTS.md" "Project Management"

echo ""
echo "=== Factory Parity ==="
echo ""

# Role briefs are adapted per template (spec, build, review-code, review-ux and review-ui
# differ), so those only need to exist in both. review-security and approve are identical.
for role in prd spec build review-code review-security review-ux review-ui approve; do
  for layout in repo monorepo; do
    if [[ ! -f "src/$layout/.agents/skills/factory/roles/$role.md" ]]; then
      printf "${RED}MISSING${NC} src/%s/.agents/skills/factory/roles/%s.md\n" "$layout" "$role"
      ((errors += 1))
    fi
  done
done
check_identical "role brief: review-security repo ↔ monorepo" \
  "src/repo/.agents/skills/factory/roles/review-security.md" \
  "src/monorepo/.agents/skills/factory/roles/review-security.md"
check_identical "role brief: approve repo ↔ monorepo" \
  "src/repo/.agents/skills/factory/roles/approve.md" \
  "src/monorepo/.agents/skills/factory/roles/approve.md"

# Adapted files (SKILL.md, role briefs, factory/README.md) differ by design and are only checked above.
check_identical "claude-command: autonomously repo ↔ monorepo" \
  "src/repo/.claude/commands/nitm/autonomously.md" "src/monorepo/.claude/commands/nitm/autonomously.md"
check_identical "prompt-snippet: autonomously repo ↔ monorepo" \
  "src/repo/.claude/prompt-snippets/autonomously.md" "src/monorepo/.claude/prompt-snippets/autonomously.md"
check_identical "cursor-command: autonomously repo ↔ monorepo" \
  "src/repo/.cursor/commands/nitm-autonomously.md" "src/monorepo/.cursor/commands/nitm-autonomously.md"
check_identical "github-prompt: autonomously repo ↔ monorepo" \
  "src/repo/.github/prompts/nitm-autonomously.prompt.md" "src/monorepo/.github/prompts/nitm-autonomously.prompt.md"
check_identical "autonomous-mode run.md repo ↔ monorepo" \
  "src/repo/.agents/skills/autonomous-mode/run.md" "src/monorepo/.agents/skills/autonomous-mode/run.md"
check_identical "claude-command: factory repo ↔ monorepo" \
  "src/repo/.claude/commands/nitm/factory.md" "src/monorepo/.claude/commands/nitm/factory.md"
check_identical "prompt-snippet: factory repo ↔ monorepo" \
  "src/repo/.claude/prompt-snippets/factory.md" "src/monorepo/.claude/prompt-snippets/factory.md"
check_identical "cursor-command: factory repo ↔ monorepo" \
  "src/repo/.cursor/commands/nitm-factory.md" "src/monorepo/.cursor/commands/nitm-factory.md"
check_identical "github-prompt: factory repo ↔ monorepo" \
  "src/repo/.github/prompts/nitm-factory.prompt.md" "src/monorepo/.github/prompts/nitm-factory.prompt.md"

check_identical "factory-state: _gitignore repo ↔ monorepo" \
  "src/repo/factory/_gitignore" "src/monorepo/factory/_gitignore"

if diff -r src/repo/.agents/skills/factory src/monorepo/.agents/skills/factory >/dev/null; then
  printf "${GREEN}  OK${NC}  factory skill tree repo ↔ monorepo\n"
else
  printf "${RED}DIFFERS${NC} factory skill tree repo ↔ monorepo\n"
  ((errors += 1))
fi
for asset in templates/prd.template.md .claude/rules-snippets/outcome-planning.md .claude/rules-snippets/roadmap-tracking.md DEPLOY.md .github/instructions/deployment.instructions.md; do
  check_identical "$asset repo ↔ monorepo" "src/repo/$asset" "src/monorepo/$asset"
done

for snippet in bootstrap-engine bootstrap-manual bootstrap-fallback bootstrap-roadmap bootstrap-tracker bootstrap-runner bootstrap-opencode bootstrap-skill-compression bootstrap-upgrade-review; do
  check_identical "prompt-snippet: $snippet repo ↔ monorepo" \
    "src/repo/.claude/prompt-snippets/$snippet.md" \
    "src/monorepo/.claude/prompt-snippets/$snippet.md"
done

echo ""
echo "=== Implement Loop Functional QA Parity ==="
echo ""

check_section_match "implement loop repo ↔ monorepo" \
  "src/repo/.claude/prompt-snippets/implement.md" "src/monorepo/.claude/prompt-snippets/implement.md" "Functional QA"

echo ""
echo "=== Orphaned References ==="
echo ""

orphans=0
for pattern in "TRACKER_SKILL_REPO" "TRACKER_SKILL_NAME" 'npx -y skills find'; do
  hits=$(grep -rl "$pattern" src/ 2>/dev/null || true)
  if [[ -n "$hits" ]]; then
    printf "${RED}FOUND${NC} orphaned '%s' in:\n" "$pattern"
    echo "$hits" | sed 's/^/  /'
    ((orphans += 1))
  fi
done

if [[ "$orphans" -eq 0 ]]; then
  printf "${GREEN}  OK${NC}  No orphaned references found\n"
fi

# Skills are installed one named skill at a time (bootstrap-extras.md, External skills). A wildcard install recommendation
# would pull in a whole repository. The rule text may still mention `--skill '*'` without "skills add".
wildcard=$(grep -rEn "skills add [^\`]*--skill '\*'" src/ 2>/dev/null || true)
if [[ -n "$wildcard" ]]; then
  printf "${RED}FOUND${NC} wildcard skill install (name one skill per install):\n"
  echo "$wildcard" | sed 's/^/  /'
  ((orphans += 1))
else
  printf "${GREEN}  OK${NC}  No wildcard skill installs recommended\n"
fi

echo ""
if [[ "$errors" -eq 0 && "$orphans" -eq 0 ]]; then
  printf "${GREEN}All checks passed.${NC}\n"
  exit 0
else
  printf "${RED}%d issue(s) detected.${NC}\n" "$((errors + orphans))"
  exit 1
fi
