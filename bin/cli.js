#!/usr/bin/env node
'use strict';

// nitm-ai-assisted-dev-toolkit CLI
// Scaffolds AI agent config into a target repo, then hands off to an AI agent
// to run the bootstrap flow (replace {{PLACEHOLDER}}s, calibrate agent tools).
// Use --env to tailor the scaffold + handoff to the user's harness.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const guided = require('./guided.js');
const { strictJson, toolkitRecord, TOOLKIT_GROUPS } = require('./strict-json.js');
const { hooksState } = require('./runtime-v7/hooks-config.cjs');
const factory = require('./factory-watch.js');
const factoryArchive = require('./factory-archive.js');
const factoryPrune = require('./factory-prune.js');
const relevance = require('./relevance.js');
const skillIntegrity = require('./skill-integrity.js');
const engineMod = require('./engine.js');
const setup = require('./v7-setup.js');
const setupPlugin = require('./setup-plugin.js');
const factoryPanel = require('./factory-panel.js');
const openCodeCommands = require('./opencode-commands.js');
const { isShippedTemplate, earlier, earlierAvailable, crlfDigest, preserveCRLF } = require('./template-origin.js');
const earlierUpgrade = require('./earlier-upgrade.js');
const { hostCommand } = require('./host-command.js');

const PKG_ROOT = path.join(__dirname, '..');
const SRC_DIR = path.join(PKG_ROOT, 'src');
const PKG_NAME = 'nitm-ai-assisted-dev-toolkit';
// The first release with --apply and the guided flow.
const APPLY_SINCE = '7.0.0';

// Platform config dirs per harness. Claude and Codex share `.agents` (universal skills).
const ENV_DIRS = {
  claude: ['.claude', '.agents'],
  codex: ['.codex', '.agents', path.join('.github', 'instructions')],
  copilot: ['.github', '.vscode'],
  cursor: ['.cursor'],
  // Shared reference sources, not other harnesses' active config/agent wrappers.
  opencode: ['.opencode', path.join('.agents', 'skills'),
    path.join('.claude', 'agents-snippets'), path.join('.claude', 'prompt-snippets'),
    path.join('.github', 'instructions')],
};
const ENV_INFO = {
  claude: { name: 'Claude Code', command: '/nitm:bootstrap' },
  codex: { name: 'OpenAI Codex', command: '$nitm-bootstrap' },
  copilot: { name: 'GitHub Copilot', command: '/nitm:bootstrap' },
  cursor: { name: 'Cursor', command: '/nitm-bootstrap' },
  opencode: { name: 'OpenCode', command: '/nitm:bootstrap' },
};
// Files/dirs copied for every environment (shared across harnesses).
const SHARED_ROOT = ['AGENTS.md', 'README.md', 'CLAUDE.md', 'DEPLOY.md', '.mcp.json'];
// `factory` is the job queue every harness reads and writes, so it is shared.
// Agent/skill bodies and prompt snippets are referenced by wrappers in every harness
// (e.g. `.claude/agents-snippets/*` from Cursor and Copilot agents), so they are shared too.
// `.claude/rules-snippets` is linked the same way from every harness's rules and instructions.
// Only `.agents/skills` is shared: `.agents/rules` is Claude/Codex ambient config.
const SHARED_DIRS = ['docs', 'templates', 'hooks', 'factory', path.join('.agents', 'skills'),
  path.join('.claude', 'agents-snippets'), path.join('.claude', 'prompt-snippets'),
  path.join('.claude', 'rules-snippets')];
// npm drops `.gitignore` files from packages, so templates ship them as `_gitignore`
// and install them under the real name.
const TEMPLATE_RENAMES = { '_gitignore': '.gitignore' };

// Files the CLI writes in the target repo besides template files.
const VERSION_FILE = '.toolkit-version';
const NITM_DIR = '.nitm';
const HANDOFF_FILE = path.join(NITM_DIR, 'BOOTSTRAP.md');
const CONFIG_FILE = path.join(NITM_DIR, 'toolkit.json');
const MANIFEST_FILE = path.join(NITM_DIR, 'manifest.json');

// Groups for --exclude / --only. Explicit closed lists: nothing is detected from the stack.
const HARNESS_GROUPS = Object.keys(ENV_DIRS);
const RECORDED_HARNESSES = [...HARNESS_GROUPS, 'antigravity'];
const FEATURE_GROUPS = ['factory', 'prisma', 'bkt-cli', 'gh-cli', 'glab-cli', 'acli', 'linear-cli'];
const SELECTABLE_GROUPS = TOOLKIT_GROUPS;
// Top-level dirs owned by one harness. SHARED_ROOT, SHARED_DIRS, `.agents/*` and
// `.github/instructions` are shared, so they carry no harness group.
const HARNESS_OWNED = {
  '.codex': 'codex', '.cursor': 'cursor', '.vscode': 'copilot', '.github': 'copilot',
  '.opencode': 'opencode', '.claude': 'claude',
};

// Known historical template hashes (sha256 of the installed file), by target path.
// Doctor and patch report stale copies that match; they never delete anything.
// `.opencode/plugins/ponytail.mjs`: the src/repo and src/monorepo template copy shipped
// through 3.0.23 (git 3.0.23:src/repo/.opencode/plugins/ponytail.mjs), removed in 4.0.0 (f57f44d).
// test/data/ponytail-3.0.23.mjs.fixture holds that exact content.
const KNOWN_HISTORICAL = {
  // Exact copies from the 6.0.0 release tag, not hashes reported by projects.
  'AGENTS.md': ['b86b407d6e7d45ef92ac2fa634250ceec5ad47edb101695e90ab8cbf372c1815'],
  '.opencode/agents/planner.md': ['9ced4ae106c997fb979d4b5639e737f61878da1c62abb25663429e21277d70bd'],
  '.opencode/opencode.jsonc': ['f888fe4722b30ba6fa2764a86606c3ad35be8bb79c34542233feaadc533672b8'],
  '.opencode/plugins/ponytail.mjs': ['3ca6fe6e560da71109af7e40ed04ca47aa22219e4c9edf674bf895acadce8605'],
  // ponytail-gain, ponytail-help, debugger and requesting-code-review, removed in 7.0.0.
  '.claude/commands/ponytail-gain.md': ['de51a6aa7ec39af3292024a83472e458316804450b76d21e9c931698086d212a', '2b91a0dffbe3a115b6f721b7c173426e855e7a8dd3a53940804f75b172358611', 'cde1746689d692b118e8781ac60359974f171704dc1976f4483c185540f7a2c8', '2841c63f9358f4a6a3ce4bddf3035e797fbf5c21e3c7ffdfcf54c9ab7f741db3'],
  '.claude/prompt-snippets/ponytail-gain.md': ['6355c4ac4eb02a59c3659f68ec722d5019fc6c57aa22c82d492e86ecfe279f90', '33514a67319e30072e1daeef336b4f4af8de31ef25595a23353f0719004189b2'],
  '.cursor/commands/ponytail-gain.md': ['0ffc8fb8575ebd786413875b4ddebe6f4eba0bb25608c8f9edef07a662702aac', '257567f2e2c0ce3d2a6752384f67c23e69101f4ff76ca6ba6f3758556749a9b9', 'c34ba038e0bd8ffab80f4e62a50151fcebb1a57b6da6c7852e403100eadc6def'],
  '.github/prompts/ponytail-gain.prompt.md': ['b41aba6e6b45dc5e90d2ec0a82456f0c1c1a7d7ae14cc2597f992b189600b006', 'bab33fdf6bf6f43bdd8fcfad0a431672affef70db81cb20c2b69b7e6fbb7c270', '36fa3d8cd9b483b4484e62897a787a513d556127ebeeec68c4a8b6f6a414cf79'],
  '.opencode/commands/ponytail-gain.md': ['66eff434a92e44d51466c4105e95bf1dfa112450e27df3e5c123acbf4b88c510', '69372c9b8112ae31ce67f375d20b35a7b121e6be4ab9e3f952298b89cd318cd8', '1782dad728ba3bd4776e7e1d6fac3d942238ae7bbf57b3dba97b3ea957d86aa1', 'c633c1ed340b6017bdec48188bab087c0dac4212dfc87e68cd4e3cad179b1f58', '67d01e745acfe25f243ad683d5294e8ed821e175dd7430de40e3c805326835a1'],
  '.agents/skills/ponytail-gain/SKILL.md': ['9e80b12766dc8d691a92540156cbcc30b341331ca5a81eacf09e4643d744e663', '24e01d1c9715cb136ba1c4f1e52a95940c0193558b876828e537736480d6408b'],
  '.claude/commands/ponytail-help.md': ['1da4c3afc735015c5113c3dbd34f424af3ee03189b7fafc1b1e2e365bef97c94', '3a9e6aa6fcfe891ba9cc3bfcd8f3dff22b5ec1705a8bd6ae93e77ccd2e9dd61e', '58e84990ec5c5ca23cea259a8d2d96c84199b6f9b24016d931c8f56616ac0778', '02bb36db7dd7bfe7625ae68b9189e145b5c934fdb90efc46d93b63e7b3e8f809'],
  '.claude/prompt-snippets/ponytail-help.md': ['2cc47d68acb3c69772fbd0348390bb34e3c38c893953927568ba524a354dc4eb', 'e30fba984252c53f03c1e2e6dbcff4445099af9433d324cba4e1668a44e47c59'],
  '.cursor/commands/ponytail-help.md': ['67b943ede1333ff5a0ecc57b8f748e47cbf8a9a5c6da6e18e62cbbba8c0bd0e3', '4109bf01beb313b9d9aff268b233bb714b65be3e6760995a3c7e04f320187f04', '8af53911f028e5825a169acfb0e8a35092a89d1f1bee8c3c7932c0c250f87f7d'],
  '.github/prompts/ponytail-help.prompt.md': ['99bd3345209e6ac80114d93c4341576ba621438f345295ab60cdc09c412572d6', '615b6b3139e6b0fa301693fd8a204320dccf8d3a981eeb2f17da4cba9e94754d', '63b79602a3918deeedcfd55de24a4e972625cc1f7f94f9da48bd984fc6b54ad8'],
  '.opencode/commands/ponytail-help.md': ['561600f5cd174fba831b831e54b00b6ea2deda23db5031e5a34a385d9d0efd47', '9ae95a82b3be38d7594e7af0362be3cc3c348674d9771658829f253260ac463a', '85c30fd342746126a3e7f01884b6ef9b4cf9b0468737b8ff93cb60408ef56b64', '5046b81968193ad46137cfcba3fcda34314d8eb98f758f09b5a28a97d0f7c2a3', 'f0f0f150a02ff689b3667872727bb2e0aa316e4f674dcd080cda2a4aa6fa392a'],
  '.agents/skills/ponytail-help/SKILL.md': ['984d68e978488b61bb63d52ff8870a17c471fd06d7111f87b567adbb4eb6db39', '23ee3856c727129f87ab850985f9e9ed6368f10449816aa7ff043bf2dd45ab4d'],
  '.agents/skills/debugger/SKILL.md': ['59df1ea5cdcae0fad0fe8770441d80422d710b3e9206063b1437ea37eb3bc221'],
  '.agents/skills/requesting-code-review/SKILL.md': ['11b5a278308c5d33b299f198fca7976dd29f08267b193795191b41e20be29e69', '5db036f56389ea1f69b9a5fd8d4b697ece24d0b57bb4e39637b9c5e83bddf646', '57a63af4c759eec393d3aeed15628c00cbb987ccf9b9d6710207de22cafa9b2e', '2da31af22a58938ab78f3ee6d5b4687fcca062b923b646459eb52ba72117ef97', '37c8d15b0df5b582f5c66c7d35b4b6949c3dfa8feafb55c09821206da7db54e5', '0073f2739c8c158e48e12a1a45837696a0c63c6dc973e74c1d9cca7f920fbd8c'],
  '.agents/skills/requesting-code-review/code-reviewer.md': ['7f5328dca12cb200005ae9d4386f63a9b0acb735ece57f82db206b4a3189ccae'],
  // factory-* agents and their snippets, removed in 5.1.0 (repo and monorepo versions of each file).
  // The .opencode/agents entries also carry the 5.0.0 hash (5.0.1 changed them).
  '.claude/agents/factory-spec-writer.agent.md': ['7d12cd197d71cd52d31d4e17f756abd984c012c786cff8c23465b637e2c1cb30'],
  '.cursor/agents/factory-spec-writer.agent.md': ['03c70de3a9b570972ff14e5dcd946b22948fb216e075452df46ccd4f4bd457cf'],
  '.github/agents/factory-spec-writer.agent.md': ['76f87fe65a7a552f4645d67b375c464943fe2d92bcbfac4a91d8880cb726b4b2'],
  '.opencode/agents/factory-spec-writer.md': ['591ba39990f2037f0093b2aaf5a178c269c5b4d723a8dcf61a6a3cbb350ce1cc', '2c778565cbe80f0d610e886f2c150ad9a6478a60c8e7653eb7ece8fe1b7d85d7'],
  '.claude/agents-snippets/factory-spec-writer.md': ['cdb34e0195981008c0962df78bcdbe2c53e04ef930e0d1d456e02162d4553528', '4644730e83f4ae5eb7b5b8b78021cb9cd9db81bdbc32fcfb745251a8326343b0'],
  '.claude/agents/factory-builder.agent.md': ['8cc3434f6ee7e1a24098f15428f0810bfe0421288992b1bf4783d4304e0ee999'],
  '.cursor/agents/factory-builder.agent.md': ['4e14b4588baf99bc98437bf85ce3fc67bf94a30fa0243c7e7cf67c716e75a852'],
  '.github/agents/factory-builder.agent.md': ['1f7998713df8f5163ea231ce37103cd8be5f757ffa8b8145888dbc889a202807'],
  '.opencode/agents/factory-builder.md': ['d35fde702d4e8f3876f5f3bbe3b1dd5c16b0f20b375a9b6c6ad0508e0a8b773e', '87e2d9bcc4b4bb387782e202c8b26a8c0a5ca63d86a3f1f0b018698f7fc56a6c'],
  '.claude/agents-snippets/factory-builder.md': ['08b757399ebb72b57df279cd47a9a681e285e9615151bc6354b58ceab12f45a3', '5526e25aee44ebcce73c868a65ad61221b63575466eb25f05c1f98cce5c1c36b'],
  '.claude/agents/factory-reviewer-code.agent.md': ['b61ff8ec33b5f0fc9890046e15d6e0886d45e9a472602e75d362537a4ef8f181'],
  '.cursor/agents/factory-reviewer-code.agent.md': ['303e314cdeb6637e6d76adc257a65095a14ff7b578f7dc8e653ccb804ce1c4ea'],
  '.github/agents/factory-reviewer-code.agent.md': ['cd729889637f543d79d4daf9e09df07633ff66835c0412dddb5443a729bdd278'],
  '.opencode/agents/factory-reviewer-code.md': ['bbe16860782736a8389dfb94647dfc4fb0cae1ad46617d34f4e896df29d73489', '681c93ed0432c93898f8f53f9ff78b13e6bb618f9bf8c3f0e6fb2b9083afa05e'],
  '.claude/agents-snippets/factory-reviewer-code.md': ['92a1726bdec0d94222b08654fa8db481e1710163fd06f439019ab737bdae55c8', '44097bf782912e34eb1d0946cb9ed42be8753fea13036db8edcbb9524b7be8b2'],
  '.claude/agents/factory-reviewer-security.agent.md': ['7685bb4a2433c7069bdf6f48b7264f46febfe905cd0a8315dd7cefeae2d77add'],
  '.cursor/agents/factory-reviewer-security.agent.md': ['8bfce3dfbaab8d4a9d7d2b9ec2fd067214028bd8578a53af3ae0933898b0cb2e'],
  '.github/agents/factory-reviewer-security.agent.md': ['96f0e8697dabb0567b67426214809de870e06df30c1058a4753ac3bf13cff456'],
  '.opencode/agents/factory-reviewer-security.md': ['55895e193aec20ffcb42a7c12553116f777c91db97e107f240ab15db0d85a7c0', '9302937a79f89c703c6fdb60cfbd65985cd00e52e580786d3be0a4fe8e8ae213'],
  '.claude/agents-snippets/factory-reviewer-security.md': ['8a4c5a411e47d5b1e50b18d40d177e931cc6bf20a96dfb4286a39719f863b37d'],
  '.claude/agents/factory-reviewer-ux.agent.md': ['4ff8769a04fcfee2214243b5f1099e69f8fefc8760261321c1cbeb9ab796cb85'],
  '.cursor/agents/factory-reviewer-ux.agent.md': ['00155aabea522cfa0f20a2c03d194e374958130ec8fc8bb88210ab6f2185fcfa'],
  '.github/agents/factory-reviewer-ux.agent.md': ['2965a81ebf7d455e07c9270fc5066480e34c8168c552d0fab6602b826caaed8d'],
  '.opencode/agents/factory-reviewer-ux.md': ['7175b4b5ca713a8b15c0909c84eb2bb6e29630ffeb90157f9e2df9b6a62a6649', 'c192cc5f1dffcfa8879a3d9ede7270e1098fa25dcd2f989627b217edc4b9446d'],
  '.claude/agents-snippets/factory-reviewer-ux.md': ['a16b188d275f3fba1527b3ef510f61ea3bada11594488720146a8560b17efb98', '6e114305e5d18b284d7f9ececa6b64d6f06c5a272ec2651dcdaea74e81e95554'],
  '.claude/agents/factory-reviewer-ui.agent.md': ['1107289a1429c795a7c9a8c16426692ca62593483c0ff8b6863a96de166f1cfc'],
  '.cursor/agents/factory-reviewer-ui.agent.md': ['388b66c8368d642ccbdcb35c55a0c994d510d85b9c04b3f926806d0c1bf824de'],
  '.github/agents/factory-reviewer-ui.agent.md': ['97aed62c6716fa96834985704dc0e34850842cbd92ceaa987acd70f42769e3dc'],
  '.opencode/agents/factory-reviewer-ui.md': ['b1e1a5544df1cdd54fedf0a65fd54007600e29ec54a423055858780b363c6d60', 'f93c2410ac2a9d3b358ac21085dd1804e111981b8d24495c411ba06dd6aa5495'],
  '.claude/agents-snippets/factory-reviewer-ui.md': ['7399863904241ab875cfb7862c683b1135eb4f8027a4a422e377b016007f7bf5', '0142ec37dc2306320d613b58505c31852c02f502b80c6070ff72b5eb77d8b2e1'],
  '.claude/agents/factory-approver.agent.md': ['2de2420de55a72268f24672a92a4df0d78e133b14a9ccf62ab4e2b0b8f1c090c'],
  '.cursor/agents/factory-approver.agent.md': ['5bc3df10f0784804bcd54fe4a3de60c6116c55d34eb85bc5be0f1417613bc25c'],
  '.github/agents/factory-approver.agent.md': ['2a061b34802eb9b5396b76d139bbea5dd21dd89b3e5af06cf09c53c7f6897d94'],
  '.opencode/agents/factory-approver.md': ['62dbfb689025bf79a2e8f86f7a5afb52a73e07e677ff384d26301d494c3ba21f', '35b3b45950ae1a36ebd8e8b7d46d8499ed427a138d422457a72de2f98c891b0c'],
  '.claude/agents-snippets/factory-approver.md': ['cacf515a661d25120824d38a81ef2a5753c3bfc5fce8732728cbdd394dda6857'],
};

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const PATCH_REVIEW_SCHEMA = 'nitm-patch-review/1';
// Project files by their posix key. Metadata keys are never skippable.
const VERSION_KEY = '.toolkit-version';
const MANIFEST_KEY = '.nitm/manifest.json';
const CONFIG_KEY = '.nitm/toolkit.json';
const RETIRED_KEY = '.nitm/retired.json';
const HANDOFF_KEY = '.nitm/BOOTSTRAP.md';
const MANDATORY_KEYS = [VERSION_KEY, MANIFEST_KEY, CONFIG_KEY];

const C = {
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};
function info(m) { console.log(`${C.cyan}•${C.reset} ${m}`); }
function ok(m) { console.log(`${C.green}✓${C.reset} ${m}`); }
function warn(m) { console.log(`${C.yellow}!${C.reset} ${m}`); }
function err(m) { console.log(`${C.red}✗${C.reset} ${m}`); }
function safe(text) { return String(text || '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 500); }

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function fileHash(p) { return sha256(fs.readFileSync(p)); }
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}
function packageVersion() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version;
}
function writeText(cwd, rel, text) {
  const to = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, text);
}
// 'unchanged' when the file already holds exactly `text`, otherwise 'write'.
function writeState(p, text) {
  return fs.existsSync(p) && fs.readFileSync(p, 'utf8') === text ? 'unchanged' : 'write';
}

// `io` is how the project is read (see relevance.js); doctor passes its bounded one.
function detectType(cwd, flags, io) {
  if (flags.monorepo) return 'monorepo';
  if (flags.repo) return 'repo';
  const exists = io ? io.exists : (rel) => fs.existsSync(path.join(cwd, rel));
  const pkg = io ? io.json('package.json') : readJson(path.join(cwd, 'package.json'));
  if (pkg && pkg.workspaces) return 'monorepo';
  if (exists('apps') && exists('packages')) {
    return 'monorepo';
  }
  return 'repo';
}

function walk(dir, base, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    const rel = base ? path.join(base, entry.name) : entry.name;
    if (entry.isDirectory()) walk(full, rel, out);
    else out.push(rel);
  }
}

function templateFiles(type, source = SRC_DIR) {
  const files = [];
  walk(path.join(source, type), '', files);
  return files;
}

// Path a template file is installed to (see TEMPLATE_RENAMES).
function installName(rel) {
  const renamed = TEMPLATE_RENAMES[path.basename(rel)];
  return renamed ? path.join(path.dirname(rel), renamed) : rel;
}

// Restrict the file set to the chosen environment (shared + that env's dirs).
// `env` is one harness or a list of them; with none that is known, every file is in scope.
function scopeFiles(files, env) {
  const own = [].concat(env || []).filter((e) => ENV_DIRS[e]).flatMap((e) => ENV_DIRS[e]);
  if (!own.length && ![].concat(env || []).includes('antigravity')) return files;
  const allowed = new Set([...SHARED_ROOT, ...SHARED_DIRS, ...own]);
  const dirs = [...SHARED_DIRS, ...own].map((dir) => path.normalize(dir));
  return files.filter((rel) => {
    const normalized = path.normalize(rel);
    const top = normalized.split(path.sep)[0];
    return allowed.has(top) || allowed.has(normalized)
      || dirs.some((dir) => normalized.startsWith(dir + path.sep));
  });
}

// ---- Group selection (--exclude / --only) ----

function inDir(rel, dir) {
  return rel === dir || rel.startsWith(dir + path.sep);
}

// The harness that owns a file, or null when the file is shared.
function harnessOf(rel) {
  const n = path.normalize(rel);
  if (SHARED_ROOT.includes(n) || SHARED_DIRS.some((d) => inDir(n, path.normalize(d)))) return null;
  if (inDir(n, path.join('.github', 'instructions'))) return null;
  return HARNESS_OWNED[n.split(path.sep)[0]] || null;
}

// Feature groups a file belongs to: a path segment or its file stem equals the group name
// (factory/, .agents/skills/gh-cli/, prisma-migrations.md).
function featuresOf(rel) {
  const n = path.normalize(rel);
  const segments = n.split(path.sep).map((s) => s.replace(/^\./, ''));
  const stem = path.basename(n).split('.')[0];
  return FEATURE_GROUPS.filter((g) => segments.includes(g) || segments.includes(`nitm-${g}`) || stem === g || stem.startsWith(g + '-') || stem === `nitm-${g}` || stem.startsWith(`nitm-${g}-`));
}

function groupsOf(rel) {
  const harness = harnessOf(rel);
  return harness ? [harness, ...featuresOf(rel)] : featuresOf(rel);
}

// Selection = { exclude, only } as lists of group names. Shared (untagged) files are always kept.
// Exclude drops files in any listed group. Only keeps tagged files in a listed group.
function selectionKeeps(rel, sel) {
  if (!sel) return true;
  const groups = groupsOf(rel);
  if (groups.some((g) => sel.exclude.includes(g))) return false;
  if (sel.only.length && groups.length && !groups.some((g) => sel.only.includes(g))) return false;
  return true;
}

function normalizeSelection(input) {
  const sel = { exclude: [], only: [] };
  for (const key of ['exclude', 'only']) {
    const list = (input && input[key]) || [];
    if (!Array.isArray(list)) throw new Error(`${key} must be a list of group names`);
    for (const g of list) {
      if (!SELECTABLE_GROUPS.includes(g)) {
        throw new Error(`Unknown group "${g}" for --${key}. Valid groups: ${SELECTABLE_GROUPS.join(', ')}`);
      }
    }
    sel[key] = [...new Set(list)].sort();
  }
  return sel;
}

function splitGroups(value) {
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

// A missing saved config means no selection. One that exists but does not parse is an error:
// treating it as empty would let patch add files the user excluded.
function configFrom(st, cwd) {
  if (st.kind === 'missing') return null;
  if (st.kind === 'unsafe') throw new Error(`${CONFIG_FILE} is not a regular file (${st.reason}). Fix or remove it; nothing was written.`);
  let config;
  try {
    config = toolkitRecord(st.buf.toString('utf8'), cwd);
  } catch (ex) {
    const what = ex instanceof SyntaxError ? 'exists but is not valid JSON' : 'has invalid or ambiguous settings';
    throw new Error(`${CONFIG_FILE} ${what} (${safe(ex.message)}). Fix or remove it; nothing was written.`);
  }
  return config;
}

function readConfigOrThrow(cwd) { return configFrom(pathState(cwd, CONFIG_KEY), cwd); }

// Explicit --exclude/--only replace the saved selection; without them the saved one applies.
// `configState` is a snapshot state of the saved config when the caller has one; otherwise it is read here.
function resolveSelection(cwd, flags, configState) {
  const hasExclude = flags.exclude !== undefined;
  const hasOnly = flags.only !== undefined;
  if (hasExclude && hasOnly) throw new Error('Use either --exclude or --only, not both');
  if (hasExclude || hasOnly) {
    return { selection: normalizeSelection({ exclude: flags.exclude, only: flags.only }), explicit: true };
  }
  const saved = configState ? configFrom(configState, cwd) : readConfigOrThrow(cwd);
  return { selection: normalizeSelection(saved), explicit: false };
}

function configText(sel, saved = null) {
  return JSON.stringify({ ...saved, exclude: sel.exclude, only: sel.only }, null, 2) + '\n';
}

// ---- Planning ----

// Typed state of one project path, read without following links. Each ancestor is lstat'ed and must be a
// directory; the final component is opened with O_NOFOLLOW and fstat'ed before its bytes are read. `kind` is
// missing, file or unsafe. `chain` records the identity of each existing ancestor directory, so a later write
// can tell that a directory the review relied on was replaced.
function identityOf(st) {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}:${st.nlink}`;
}

function readFileState(p, upto) {
  let fd;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (ex) {
    return { kind: 'unsafe', reason: `${upto} cannot be opened without following links (${ex.code || ex.message})` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { kind: 'unsafe', reason: `${upto} is not a regular file` };
    const buf = fs.readFileSync(fd);
    return { kind: 'file', buf, sha256: sha256(buf), mode: st.mode & 0o777, nlink: st.nlink, identity: identityOf(st) };
  } finally {
    fs.closeSync(fd);
  }
}

function pathState(cwd, key, reader) {
  const parts = key.split('/');
  const chain = [];
  let p = cwd;
  for (let i = 0; i < parts.length; i++) {
    p = path.join(p, parts[i]);
    const upto = parts.slice(0, i + 1).join('/');
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (ex) {
      if (ex.code === 'ENOENT') return { kind: 'missing', chain };
      if (ex.code === 'ENOTDIR') return { kind: 'unsafe', reason: `${upto} is under a file`, chain };
      throw ex;
    }
    if (st.isSymbolicLink()) return { kind: 'unsafe', reason: `${upto} is a symbolic link`, chain };
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return { kind: 'unsafe', reason: `${upto} is not a directory`, chain };
      chain.push({ upto, id: `${st.dev}:${st.ino}` });
      continue;
    }
    if (st.isDirectory()) return { kind: 'unsafe', reason: `${upto} is a directory`, chain };
    if (!st.isFile()) return { kind: 'unsafe', reason: `${upto} is not a regular file`, chain };
    if (reader) {
      const state = reader.read(key);
      if (state.kind !== 'file') return { kind: 'unsafe', reason: `${upto}: ${state.reason || 'changed during read'}`, chain };
      return { ...state, sha256: sha256(state.buf), chain };
    }
    return { ...readFileState(p, upto), chain };
  }
  return { kind: 'missing', chain };
}

// One read per path per review: every decision about a path uses the same typed state.
function makeSnapshot(cwd) {
  const cache = new Map();
  let configReader;
  return {
    get(key) {
      if (!cache.has(key)) {
        const reader = openCodeCommands.PROJECT_CONFIGS.includes(key)
          ? (configReader ||= require('./doctor-reader.js').createReader(cwd)) : undefined;
        cache.set(key, pathState(cwd, key, reader));
      }
      return cache.get(key);
    },
  };
}

// Same reviewed state, for a recheck: kind, bytes, mode, link count and identity of the target, and the
// identity of each ancestor directory the review found. Directories created by earlier writes are allowed.
function sameState(reviewed, now) {
  if (reviewed.kind !== now.kind) return false;
  if (reviewed.kind === 'unsafe') return reviewed.reason === now.reason;
  if (reviewed.kind === 'file' && (reviewed.identity !== now.identity || reviewed.sha256 !== now.sha256)) return false;
  return reviewed.chain.every((d, i) => Boolean(now.chain[i]) && now.chain[i].upto === d.upto && now.chain[i].id === d.id);
}

// Where a file waits, inside the project, between being moved away and being deleted.
const HOLDING = 'removing-';

// Puts a moved file back without replacing anything that has taken its place.
function putBack(held, target) {
  const found = fs.lstatSync(held);
  if (found.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(held), target);
  else if (!found.isFile()) throw new Error('not a file');
  else {
    try { fs.linkSync(held, target); } catch (error) {
      if (error.code === 'EEXIST') throw error;
      fs.copyFileSync(held, target, fs.constants.COPYFILE_EXCL); // a filesystem without hard links
    }
  }
  fs.unlinkSync(held);
}

// Removes one reviewed file, only while it is still exactly what was reviewed. It is moved into a new private
// folder first and checked there, so what replaced it a moment ago is put back and not deleted. What can't be
// put back stays there, and the error's `held` says where; a crash leaves it there too (see heldFiles).
function unlinkReviewed(cwd, key, reviewed, reader, beforeMove) {
  if (!sameState(reviewed, pathState(cwd, key, reader))) throw new Error(`${key} changed.`);
  const parts = key.split('/');
  const target = path.join(cwd, ...parts);
  const nitm = path.join(cwd, NITM_DIR);
  try { fs.mkdirSync(nitm); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!fs.lstatSync(nitm).isDirectory()) throw new Error(`${NITM_DIR} is not a folder of this project.`);
  const folder = fs.mkdtempSync(path.join(nitm, HOLDING)); // an unpredictable name, owner only (0700)
  const made = fs.lstatSync(folder, { bigint: true });
  const held = path.join(folder, ...parts);
  const holdingKey = path.relative(cwd, held).split(path.sep).join('/');
  const tidy = () => {
    for (let dir = path.dirname(held); dir.length >= folder.length; dir = path.dirname(dir)) {
      try { fs.rmdirSync(dir); } catch (_) { return; }
    }
  };
  try {
    fs.mkdirSync(path.dirname(held), { recursive: true, mode: 0o700 });
    if (beforeMove) beforeMove(holdingKey);
    // Directly before the move: still the folder just made, and nothing in the way.
    const now = fs.lstatSync(folder, { bigint: true });
    if (!now.isDirectory() || now.dev !== made.dev || now.ino !== made.ino || fs.existsSync(held)) throw new Error(`${key} changed.`);
    fs.renameSync(target, held);
  } catch (error) {
    tidy();
    throw error;
  }
  const left = (why) => Object.assign(new Error(`${key} ${why}`), { held: holdingKey });
  let same = false;
  try {
    const found = fs.lstatSync(held);
    same = found.isFile() && found.nlink === reviewed.nlink && reviewed.identity.startsWith(`${found.dev}:${found.ino}:`)
      && sha256(fs.readFileSync(held)) === reviewed.sha256;
    // Once more directly before deleting: a write through a handle opened earlier shows here.
    if (same) {
      const last = fs.lstatSync(held);
      same = last.size === found.size && last.mtimeMs === found.mtimeMs;
    }
  } catch (_) { same = false; /* put it back */ }
  if (!same) {
    try { putBack(held, target); } catch (_) { throw left('changed and could not be put back.'); }
    tidy();
    throw new Error(`${key} changed.`);
  }
  try { fs.unlinkSync(held); } catch (_) { throw left('could not be deleted.'); }
  tidy();
}

// Files an interrupted or refused removal left in a holding folder.
function heldFiles(cwd) {
  const found = [];
  const walk = (key) => {
    let entries;
    try { entries = fs.readdirSync(path.join(cwd, ...key.split('/')), { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (found.length >= 200) return;
      if (entry.isDirectory()) walk(`${key}/${entry.name}`);
      else found.push(`${key}/${entry.name}`);
    }
  };
  try {
    if (!fs.lstatSync(path.join(cwd, NITM_DIR)).isDirectory()) return found;
    for (const entry of fs.readdirSync(path.join(cwd, NITM_DIR), { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(HOLDING)) walk(`.nitm/${entry.name}`);
    }
  } catch (_) { /* nothing held */ }
  return found.sort();
}

// The template's bytes, read once. Every hash, action and write for that entry comes from this buffer.
function readSource(from) {
  const buf = fs.readFileSync(from);
  return { buf, hash: sha256(buf), mode: fs.statSync(from).mode & 0o777 };
}

function installEntry(e, force) {
  if (e.snap.kind === 'missing') return { ...e, action: 'add', same: false };
  const same = e.snap.sha256 === e.hash;
  if (e.key === 'DEPLOY.md') return { ...e, same, action: same ? 'skip' : 'review', reason: 'kept; project deployment instructions' };
  if (same) return { ...e, same, action: 'skip' };
  if (!force) return { ...e, action: 'conflict', reason: 'exists', same };
  // An overwrite keeps the setup plugin entry this installer added.
  const kept = setupPlugin.keptEntry(e.key, e.snap.buf, e.buf);
  return { ...e, ...(kept ? { write: kept.withEntry } : {}), action: 'overwrite', same };
}

// Patch decision for one template file that is not retired and not blocked.
function patchEntry(e) {
  const relevant = relevance.relevanceOf(e.key, e.facts);
  if (e.snap.kind === 'missing') {
    if (relevant.status === 'add') return { ...e, action: 'add', same: false };
    return { ...e, action: relevant.status === 'review' && !e.migrating ? 'review' : 'irrelevant', reason: relevant.reason };
  }
  // Strip only an exact, reversible installer insertion.
  const overlay = setupPlugin.keptEntry(e.key, e.snap.buf, e.buf);
  const kept = overlay?.exact ? overlay : null;
  const current = kept ? kept.stripped : e.snap.sha256;
  const crlf = crlfDigest(e.snap.buf);
  const same = current === e.hash || (!kept && crlf === e.hash);
  if (relevant.status === 'irrelevant' && !e.migrating) {
    return { ...e, action: 'irrelevant', same, present: true, reason: relevant.reason };
  }
  if (same) return { ...e, action: 'skip', same: true, reason: 'identical' };
  if (isShippedTemplate(e.key, current) || (!kept && isShippedTemplate(e.key, crlf))) {
    return { ...e, ...(kept || crlf ? { write: preserveCRLF(kept?.withEntry || e.buf, crlf) } : {}), action: 'update', same: false, reason: 'matches a shipped template' };
  }
  return { ...e, action: 'review', same: false, reason: 'kept, differs from template' };
}

// A write to a hard-linked file would also change its other names, so it is a conflict, never a write.
function guardLinks(e) {
  if (!['add', 'update', 'overwrite'].includes(e.action)) return e;
  if (e.snap.kind === 'file' && e.snap.nlink > 1) {
    return { ...e, action: 'conflict', reason: `hard-linked (${e.snap.nlink} names); writing it would change the other names` };
  }
  return e;
}

// One entry per template file the command touches. `action`:
//   add:        missing in the target and applies to this project (patch)
//   update:     patch refreshes only bytes matching a current or historical shipped template
//   overwrite:  install --force on an existing file
//   skip:       identical to the template, already current
//   review:     locally changed, or missing while relevance is undecided; kept and reported, never overwritten
//   irrelevant: does not apply to this project (missing: not added; present: kept, reported)
//   retired:    listed in .nitm/retired.json; never added, updated or overwritten
//   conflict:   a path blocked by a file or directory of another type, a symbolic link or a non-regular file,
//               a hard-linked file that a write would change, or install without --force on an existing file
// Each entry also carries `snap` (the typed state it was decided from), `buf` (the template bytes) and `mode`.
// `retired` and `facts` may be passed in; `snap` is a shared snapshot (see makeSnapshot).
function planFiles(type, cwd, { mode, force, env, selection, retired, facts, snap, projectFilter, migrating }) {
  const retiredConfig = retired || relevance.readRetired(cwd);
  const projectFacts = mode === 'patch' ? (facts || relevance.detectProject(cwd, retiredConfig)) : null;
  const view = snap || makeSnapshot(cwd);
  const rels = scopeFiles(templateFiles(type), env).filter((rel) => selectionKeeps(rel, selection) && (!projectFilter || projectFilter(rel)));
  const plan = rels.filter((rel) => !openCodeCommands.PROJECT_CONFIGS.includes(toKey(rel))).map((rel) => {
    const dest = installName(rel);
    const from = path.join(SRC_DIR, type, rel);
    const source = readSource(from);
    const key = dest.split(path.sep).join('/');
    const st = view.get(key);
    const base = { rel: dest, from, key, hash: source.hash, buf: source.buf, mode: source.mode, snap: st };
    const retirement = relevance.retiredFor(key, retiredConfig.entries);
    if (retirement) {
      return { ...base, action: 'retired', reason: `${retirement.reason} (retired ${retirement.date})` };
    }
    if (st.kind === 'unsafe') return { ...base, action: 'conflict', reason: `blocked by ${st.reason}` };
    if (mode === 'install') return guardLinks(installEntry(base, force));
    return guardLinks(patchEntry({ ...base, facts: projectFacts, migrating }));
  });
  if (scopeFiles([openCodeCommands.TEMPLATE_CONFIG], env).length) {
    const templateKey = openCodeCommands.TEMPLATE_CONFIG;
    const template = fs.readFileSync(path.join(SRC_DIR, type, templateKey), 'utf8');
    const source = openCodeCommands.values(template);
    const owned = openCodeCommands.entries('project', type, source);
    const incoming = Object.fromEntries(Object.entries(owned).filter(([name]) => {
      const key = `.opencode/commands/${name.slice(5)}.md`;
      return selectionKeeps(key, selection) && (!projectFilter || projectFilter(key, name)) &&
        !relevance.retiredFor(key, retiredConfig.entries);
    }));
    const edit = openCodeCommands.planConfig('project', (key) => view.get(key), incoming,
      { owned, source, template: selectionKeeps(templateKey, selection) || Object.keys(incoming).length ? template : undefined,
        root: cwd, own: require('./project-path.js').ownPaths(cwd),
        relevant: (name) => mode === 'install' ||
          relevance.relevanceOf(`.opencode/commands/${name.slice(5)}.md`, projectFacts).status === 'add' });
    const supplemental = edit && !edit.key.startsWith('.opencode/') &&
      rels.some((rel) => toKey(rel) === templateKey) && edit.states[templateKey].kind === 'missing' &&
      edit.states[openCodeCommands.PROJECT_CONFIGS[1]].kind === 'missing';
    for (const commandEdit of [edit, supplemental && { key: templateKey, snap: edit.states[templateKey],
      states: edit.states, incoming: {}, kept: [], changes: {}, write: Buffer.from(openCodeCommands.withoutCommands(template)) }].filter(Boolean)) {
      const { key, snap: st, write } = commandEdit;
      const retirement = relevance.retiredFor(key, retiredConfig.entries);
      const action = retirement ? 'retired' : write ? st.kind === 'missing' ? 'add' : 'update'
        : commandEdit.problem || commandEdit.kept.length ? 'review' : 'skip';
      plan.push({ rel: key, key, action, same: action === 'skip', snap: st, hash: write && sha256(write), mode: st.mode ?? 0o644,
        write, commandEdit, ...(retirement ? { reason: retirement.reason } : {}) });
    }
  }
  return plan;
}

const PLAN_ACTIONS = ['add', 'update', 'overwrite', 'skip', 'review', 'irrelevant', 'retired', 'conflict', 'skipped'];

function countActions(plan) {
  const counts = Object.fromEntries(PLAN_ACTIONS.map((a) => [a, 0]));
  for (const e of plan) counts[e.action]++;
  return counts;
}

function applyPlan(cwd, plan) {
  let copied = 0;
  for (const e of plan) {
    if (!['add', 'update', 'overwrite'].includes(e.action)) continue;
    const to = path.join(cwd, e.rel);
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
    } catch (ex) {
      throw new Error(`Failed to create directory for ${e.rel}: ${ex.message}`);
    }
    try {
      if (e.write) fs.writeFileSync(to, e.write);
      else fs.copyFileSync(e.from, to);
    } catch (ex) {
      throw new Error(`Failed to copy ${e.rel}: ${ex.message}`);
    }
    copied++;
  }
  return copied;
}

// Files the scaffold would write that already exist in the target repo.
function conflicts(type, cwd, env) {
  return planFiles(type, cwd, { mode: 'install', force: false, env, selection: null })
    .filter((e) => e.action === 'conflict')
    .map((e) => e.rel);
}

const PLAN_SECTIONS = [
  ['add', 'Would add'],
  ['update', 'Would update (matches a shipped template)'],
  ['overwrite', 'Would overwrite'],
  ['review', 'Needs review (not written)'],
  ['irrelevant', 'Not relevant to this project (not written)'],
  ['skipped', 'Skipped by --skip-path (not written)'],
  ['retired', 'Retired (never re-added)'],
  ['conflict', 'Conflicts'],
];

// The plan is shown before any write: what is added, updated, held back and why.
function printPlan(plan, dryRun) {
  const c = countActions(plan);
  const summary = `${c.add} add, ${c.update} update, ${c.overwrite} overwrite, ${c.review} need review, `
    + `${c.irrelevant} not relevant, ${c.skipped} skipped, ${c.retired} retired, ${c.skip} already current, ${c.conflict} conflict.`;
  info(dryRun ? `Dry run, nothing will be written: ${summary}` : `Plan: ${summary}`);
  for (const [action, label] of PLAN_SECTIONS) {
    // Present files that do not apply are kept silently here; doctor lists them as retirement candidates.
    const list = plan.filter((e) => e.action === action && !(action === 'irrelevant' && e.present));
    if (!list.length) continue;
    console.log(`  ${label} (${list.length}):`);
    for (const e of list) {
      console.log(`     - ${e.rel}${e.reason ? ` (${e.reason})` : ''}`);
      if (e.commandEdit && !['retired', 'skipped'].includes(action)) printCommandEdit(e.commandEdit);
    }
  }
}

function printCommandEdit(edit) {
  for (const [name, change] of Object.entries(edit.changes))
    info(`${edit.key}: ${change.after === null ? 'remove' : change.before === null ? 'add' : 'update'} ${name}`);
  for (const note of openCodeCommands.notice(edit)) info(`${edit.key}: ${note}`);
}

function printFacts(facts) {
  const yn = (v) => (v ? 'yes' : 'no');
  const tracker = facts.trackers === null
    ? `not detected (set "trackers" in ${relevance.RETIRED_FILE})`
    : `${facts.trackers.join(', ') || 'none'} (${facts.trackerSource})`;
  info(`Project facts: tracker ${tracker}; Playwright ${yn(facts.playwright)}; Prisma ${yn(facts.prisma)}; UI ${yn(facts.ui)}.`);
}

// Harness wrappers that inline policy or diverge from their snippet. Reported only; nothing is moved.
function printWrappers(wrappers) {
  if (!wrappers.length) return;
  warn(`${wrappers.length} harness wrapper(s) inline policy or diverge from their snippet. Propose moving the content into the snippet and keeping the wrapper a thin link (nothing changed):`);
  wrappers.forEach((w) => console.log(`     - ${w.rel} (${w.status}: ${w.reason})`));
}

// ---- Handoff, version, manifest, selection (the files written besides templates) ----

function envHeader(type, env) {
  if (!env || !ENV_INFO[env]) {
    return [
      '# Bootstrap handoff',
      '',
      'Ask your agent to read and follow `.nitm/BOOTSTRAP.md`. Claude Code, OpenCode and Copilot: `/nitm:bootstrap`; Cursor: `/nitm-bootstrap`; OpenAI Codex: `$nitm-bootstrap`.',
      'Calibrate tools per Agent Tool & Permission Calibration; verify with `npx nitm-ai-assisted-dev-toolkit doctor`.',
    ].join('\n');
  }
  const info = ENV_INFO[env];
  return [
    `# Bootstrap handoff — environment: ${info.name}`,
    '',
    `Bootstrap entry point: ${info.command}`,
    '',
    `Calibrate tools for ${info.name} per Agent Tool & Permission Calibration; verify with \`npx nitm-ai-assisted-dev-toolkit doctor --env ${env}\`.`,
  ].join('\n');
}

function handoffContent(type, env) {
  const bootSrc = path.join(SRC_DIR, type, '.claude', 'prompt-snippets', 'bootstrap.md');
  const body = fs.existsSync(bootSrc) ? fs.readFileSync(bootSrc, 'utf8') : '';
  return envHeader(type, env) + '\n\n' + body;
}

// Copies the current handoff to a new backup name. Existing backups are never overwritten:
// COPYFILE_EXCL fails on a taken name and we retry with a numeric suffix.
function backupHandoff(cwd) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = require('./project-path.js').ignoredBackupDir(cwd);
  for (let n = 0; ; n++) {
    const rel = path.join(dir, `BOOTSTRAP.${stamp}${n ? `-${n}` : ''}.md`);
    try {
      fs.copyFileSync(path.join(cwd, HANDOFF_FILE), path.join(cwd, rel), fs.constants.COPYFILE_EXCL);
      return rel;
    } catch (ex) {
      if (ex.code !== 'EEXIST') throw ex;
    }
  }
}

// Lenient read, for doctor's read-only report only. Patch and install use manifestOf: an unreadable manifest
// must not look empty, or the next write would drop the records it holds.
function readManifest(cwd) {
  const m = readJson(path.join(cwd, MANIFEST_FILE));
  return m && m.files && typeof m.files === 'object' ? m : { files: {} };
}

// Strict read of a manifest state: absent is empty; anything else must be a JSON object whose "files" map holds
// hash strings. Otherwise it throws before any write.
function manifestOf(st) {
  if (st.kind === 'missing') return {};
  if (st.kind === 'unsafe') throw new Error(`${MANIFEST_FILE} is not a regular file (${st.reason}). Fix or remove it; nothing was written.`);
  let m;
  try {
    m = strictJson(st.buf.toString('utf8'));
  } catch (ex) {
    throw new Error(`${MANIFEST_FILE} exists but is not valid JSON (${ex.message}). Fix or remove it; nothing was written.`);
  }
  if (!m || typeof m !== 'object' || Array.isArray(m) || !m.files || typeof m.files !== 'object' || Array.isArray(m.files)) {
    throw new Error(`${MANIFEST_FILE} must be a JSON object with a "files" map. Fix or remove it; nothing was written.`);
  }
  for (const [k, v] of Object.entries(m.files)) {
    if (typeof v !== 'string') throw new Error(`${MANIFEST_FILE}: "${k}" must map to a hash string. Fix or remove it; nothing was written.`);
  }
  return m.files;
}

// Manifest keys are template paths written with '/'. Anything absolute or escaping the target is ignored.
function safeManifestPath(key) {
  const rel = String(key).replace(/\\/g, '/');
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel) || rel.split('/').includes('..')) return null;
  return rel;
}

// `harnesses` is the choice install and patch record, for doctor and the app to read.
function manifestText(files, harnesses = [], previous = {}) {
  const sorted = Object.fromEntries(Object.keys(files).sort().map((k) => [k, files[k]]));
  return JSON.stringify({ ...previous, toolkit: packageVersion(), ...(harnesses.length ? { harnesses } : {}), files: sorted }, null, 2) + '\n';
}

// The recorded choice in a manifest state, or null when there is none.
function recordedHarnesses(st) {
  if (st.kind !== 'file') return null;
  let manifest;
  try {
    manifest = strictJson(st.buf.toString('utf8'));
  } catch (_) { throw new Error('The harness record is damaged.'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('The harness record is damaged.');
  if (!Object.hasOwn(manifest, 'harnesses')) return null;
  const values = manifest.harnesses;
  if (!Array.isArray(values) || values.some((h) => typeof h !== 'string' || !RECORDED_HARNESSES.includes(h)) ||
      new Set(values).size !== values.length) throw new Error('The harness record is damaged.');
  const found = RECORDED_HARNESSES.filter((h) => values.includes(h));
  return found.length ? found : null;
}

// What this run installs for (--env, else every harness, less the excluded ones) added to what was recorded.
function chosenHarnesses(st, env, selection) {
  const now = HARNESS_GROUPS.filter((h) => (!ENV_DIRS[env] || h === env)
    && !selection.exclude.includes(h) && (!selection.only.length || selection.only.includes(h)));
  if (!env && selection.only.includes('antigravity') && !selection.exclude.includes('antigravity')) now.push('antigravity');
  return [...new Set([...(recordedHarnesses(st) || []), ...now])].sort();
}

// The toolkit version this project was scaffolded or patched with, against the package version.
function toolkitVersionStatus(cwd, reader) {
  const pkg = packageVersion();
  const p = path.join(cwd, VERSION_FILE);
  let installed = null;
  if (reader) {
    const state = reader.read(VERSION_KEY);
    if (state.kind === 'unreadable') return { installed, package: pkg, status: 'unchecked' };
    if (state.kind === 'file') installed = state.buf.toString('utf8').trim();
  } else if (fs.existsSync(p)) installed = fs.readFileSync(p, 'utf8').trim();
  const status = installed === null ? 'missing' : installed === pkg ? 'match' : 'mismatch';
  return { installed, package: pkg, status };
}

// Known historical toolkit files still on disk. Matched by path AND content hash, so user files never match.
// Reported only. Nothing is deleted.
function findStale(cwd, type, view = makeSnapshot(cwd)) {
  const current = new Set(templateFiles(type).map(installName));
  const stale = [];
  for (const [key, hashes] of Object.entries(KNOWN_HISTORICAL)) {
    const rel = path.join(...key.split('/'));
    if (current.has(rel)) continue;
    const st = view.get(key);
    if (st.kind === 'file' && hashes.includes(st.sha256)) stale.push(rel);
  }
  return stale;
}

// Manifest-owned files whose content no longer matches what the toolkit recorded (edited by the user).
function customizedOwned(cwd, manifest = readManifest(cwd).files, reader) {
  const out = [];
  for (const [key, hash] of Object.entries(manifest)) {
    const rel = safeManifestPath(key);
    if (rel === null) continue;
    let bytes;
    if (reader) {
      const state = reader.read(rel);
      if (state.kind !== 'file') continue;
      bytes = state.buf;
    } else {
      const p = path.join(cwd, ...rel.split('/'));
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
      bytes = fs.readFileSync(p);
    }
    const kept = setupPlugin.keptEntry(rel, bytes);
    if ((kept ? kept.stripped : sha256(bytes)) !== hash) out.push(rel);
  }
  return out;
}

// Install's compatibility path: everything install writes besides template files (the handoff, with its
// backup when it differs, the install-time manifest and the saved selection). Patch never calls this; its checks
// live in buildPatchReview. Writes only when not dryRun.
function recordInstallState(cwd, { type, env, plan, selection, explicit, dryRun, force, journal }) {
  const reviewed = handoffPlan(type, env, { snap: makeSnapshot(cwd), skipped: false });
  const { content, before } = reviewed;
  const handoff = reviewed.decision === 'refresh' || (reviewed.decision === 'keep' && force && before.nlink === 1)
    ? 'replace' : reviewed.decision === 'conflict' ? 'keep' : reviewed.decision;
  const versionText = packageVersion() + '\n';
  const version = writeState(path.join(cwd, VERSION_FILE), versionText);
  const manifestBefore = pathState(cwd, MANIFEST_KEY);
  const files = { ...manifestOf(manifestBefore) };
  for (const e of plan) {
    if (e.commandEdit) continue; // The file still belongs to the user.
    if (['add', 'update', 'overwrite'].includes(e.action) || (e.action === 'skip' && e.same)) {
      files[e.rel.split(path.sep).join('/')] = e.hash;
    }
  }
  if (handoff !== 'keep') files[HANDOFF_KEY] = reviewed.release;
  const previous = manifestBefore.kind === 'file' ? strictJson(manifestBefore.buf.toString('utf8')) : undefined;
  const manifest = manifestText(files, chosenHarnesses(manifestBefore, env, selection), previous);
  const manifestState = writeState(path.join(cwd, MANIFEST_FILE), manifest);
  const configBefore = pathState(cwd, CONFIG_KEY);
  const saved = configFrom(configBefore, cwd);
  if (explicit && (configBefore.kind === 'unsafe' || (configBefore.kind === 'file' && configBefore.nlink > 1)))
    throw new Error('Unsafe project config; nothing was written to it.');
  const configContent = explicit ? configText(selection, saved) : null;
  const config = configContent !== null ? writeState(path.join(cwd, CONFIG_FILE), configContent) : null;
  const state = { handoff, version, manifest: manifestState, config, backup: null };
  if (journal) {
    state.writes = [
      ...(config === 'write' ? [[CONFIG_KEY, configContent, configBefore]] : []),
      ...(['replace', 'create'].includes(handoff) ? [[HANDOFF_KEY, content, before]] : []),
      ...(manifestState === 'write' ? [[MANIFEST_KEY, manifest, manifestBefore]] : []),
      ...(version === 'write' ? [[VERSION_KEY, versionText, pathState(cwd, VERSION_KEY)]] : []),
    ].map(([key, text, reviewed]) => ({ path: key, content: Buffer.from(text), sha256: sha256Text(text), mode: null, reviewed }));
    return state;
  }
  if (dryRun) return state;
  if (config === 'write') applyPatchReview(cwd, { writes: [{
    path: CONFIG_KEY, kind: 'config', content: Buffer.from(configContent), mode: null, reviewed: configBefore,
  }], guards: [] });
  if (handoff === 'replace' || handoff === 'create') {
    if (!sameState(before, pathState(cwd, HANDOFF_KEY))) throw new Error(`${HANDOFF_FILE} changed; it was kept.`);
    if (handoff === 'replace') state.backup = backupHandoff(cwd);
    writeText(cwd, HANDOFF_FILE, content);
  }
  if (manifestState === 'write') writeText(cwd, MANIFEST_FILE, manifest);
  // The version marker is written last: it only says the patch finished.
  if (version === 'write') writeText(cwd, VERSION_FILE, versionText);
  return state;
}

function printDryState(s) {
  const handoffWord = { create: 'create', replace: 'replace (old copy backed up)', unchanged: 'no change', keep: 'keep (customized or unsafe)' }[s.handoff];
  const word = (x) => (x === 'unchanged' ? 'no change' : 'write');
  info('Would also:');
  console.log(`    - ${HANDOFF_FILE}: ${handoffWord}`);
  console.log(`    - ${VERSION_FILE}: ${word(s.version)}`);
  console.log(`    - ${MANIFEST_FILE}: ${word(s.manifest)}`);
  if (s.config !== null) console.log(`    - ${CONFIG_FILE}: ${word(s.config)} (selection persisted for later patch)`);
}

function printStale(stale) {
  if (!stale.length) return;
  warn(`${stale.length} stale toolkit file(s) left in place (not deleted; remove by hand if unwanted):`);
  stale.forEach((f) => console.log('     - ' + f));
}

// Two references survive placeholder replacement and prose edits without
// mistaking a stray link for the toolkit's instructions. Match both layouts
// and the old Copilot table as well as the shared rule links in v7.
const ROOT_TOOLKIT_REFERENCE = /(?:\.github\/instructions\/(agent-conduct|subagent-workflow|coding-standards|documentation|testing)\.instructions|\.claude\/rules-snippets\/(agent-conduct|subagent-workflow|coding-standards|documentation|testing)|\b(coding-standards)\.instructions)\.md\b/g;

function hasToolkitAgents(text) {
  const references = Array.from(text.matchAll(ROOT_TOOLKIT_REFERENCE), ([, copilot, shared, table]) => copilot || shared || table);
  return new Set(references).size >= 2;
}

function printKeptAgents(cwd, flags, selection, writes = []) {
  if (writes.some((w) => w.path === 'AGENTS.md' && !w.backupOnly)) return;
  const commands = new Map();
  try {
    const reader = require('./doctor-reader.js').createReader(cwd);
    const agents = reader.read('AGENTS.md');
    if (agents.kind !== 'file' || hasToolkitAgents(agents.buf.toString('utf8'))) return;
    const currentSelection = selection?.only.length || flags.exclude !== undefined;
    const recorded = currentSelection ? null : recordedHarnesses(reader.read(MANIFEST_KEY));
    for (const [id, { command, name }] of Object.entries(ENV_INFO)) {
      if (ENV_INFO[flags.env] ? id !== flags.env :
        (recorded && !recorded.includes(id)) || selection?.exclude.includes(id) || (selection?.only.length && !selection.only.includes(id))) continue;
      if (!commands.has(command)) commands.set(command, []);
      commands.get(command).push(name);
    }
  } catch (_) { return; } // This notice cannot make the command fail.
  const kept = flags.dryRun ? 'will be kept' : 'was kept';
  const forms = [...commands].map(([command, names]) => commands.size === 1 ? command : `${command} (${names.join(', ')})`);
  const next = forms.length ? `run ${forms.join(' or ')}` : 'ask your agent to follow .nitm/BOOTSTRAP.md';
  console.log(`Your AGENTS.md ${kept}. Plain requests won't follow the toolkit's rules until you ${next}.`);
}

function printHandoff(state) {
  if (state.handoff === 'unchanged') info(`${HANDOFF_FILE} already up to date (not rewritten).`);
  if (state.handoff === 'keep') warn(`${HANDOFF_FILE} is customized or unsafe: kept as is.`);
  if (state.backup) info(`Previous ${HANDOFF_FILE} differed; backed up to ${state.backup}.`);
}

// Patch never backs up or replaces the handoff: it reports what it decided and why.
function printPatchHandoff(h) {
  if (h.decision === 'create') info(`${HANDOFF_KEY} created.`);
  if (h.decision === 'refresh') info(`${HANDOFF_KEY} refreshed to this release (it was toolkit-owned and unchanged).`);
  if (h.decision === 'unchanged') info(`${HANDOFF_KEY} already up to date (not rewritten).`);
  if (h.decision === 'keep') warn(`${HANDOFF_KEY} is customized or of unknown origin: kept as is. Nothing was written or backed up for it.`);
  if (h.decision === 'skipped') info(`${HANDOFF_KEY} was left out by --skip-path (not rewritten).`);
}

// ---- What an applied run ends with ----

// The toolkit version before this run: null for none, '' for a marker that names no version.
function priorVersion(cwd) {
  const st = pathState(cwd, VERSION_KEY);
  if (st.kind === 'missing') return null;
  const text = st.kind === 'file' ? st.buf.toString('utf8').trim() : '';
  return VERSION_RE.test(text) ? text : '';
}

// ---- The optional steps of a guided run. Nothing declined is saved, so every run offers what isn't set up. ----

const FACTORY_README = 'factory/README.md';
const SETTINGS_HEADING = '## Project settings';

function factorySetting(cwd, name) {
  const st = pathState(cwd, FACTORY_README);
  const settings = st.kind === 'file' ? st.buf.toString('utf8').split(SETTINGS_HEADING)[1] || '' : '';
  return new RegExp(`^\\|[ \\t]*${name}[ \\t]*\\|([^|\\n]*)\\|`, 'm').exec(settings)?.[1].trim() || '';
}

// Changes one row of the settings table, or adds it: a kept older table has no RETRO row.
function writeFactorySetting(cwd, name, value) {
  const st = pathState(cwd, FACTORY_README);
  const parts = st.kind === 'file' && st.nlink === 1 ? st.buf.toString('utf8').split(SETTINGS_HEADING) : [];
  if (parts.length !== 2) throw new Error(`${FACTORY_README} has no settings table that can be edited safely`);
  const row = `| ${name} | ${value} |`;
  const found = new RegExp(`^\\|[ \\t]*${name}[ \\t]*\\|[^|\\n]*\\|`, 'm');
  if (found.test(parts[1])) parts[1] = parts[1].replace(found, row);
  else {
    const rows = [...parts[1].matchAll(/^\|.*\|[ \t]*(\r?\n|$)/gm)];
    const last = rows[rows.length - 1];
    if (!last) throw new Error(`${FACTORY_README} has no settings table that can be edited safely`);
    const at = last.index + last[0].length;
    const eol = last[1] || '\n';
    parts[1] = parts[1].slice(0, at) + (last[1] ? '' : eol) + row + eol + parts[1].slice(at);
  }
  applyPatchReview(cwd, { writes: [{ path: FACTORY_README, kind: 'config', content: Buffer.from(parts.join(SETTINGS_HEADING)), mode: null, reviewed: st }], guards: [] });
}

// A remote on a forge the engine can open pull requests on.
function forgeRemote(cwd) {
  try {
    const out = execFileSync(...hostCommand('git', ['remote', '-v'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    return /(?:@|\/\/)(?:ssh\.|altssh\.)?(?:github\.|gitlab\.|bitbucket\.org|[\w-]+\.ghe\.com)/.test(out);
  } catch (_) {
    return false;
  }
}

const openchamberInstalled = (cwd) => Boolean(setupPlugin.resolveBin('openchamber', cwd))
  || [factoryPanel.dataDir(),
    ...(process.platform === 'darwin' ? ['/Applications/OpenChamber.app'] : [])].some((dir) => fs.existsSync(dir));
const panelCommand = `npx ${PKG_NAME} factory panel`;

// The tools found on this computer and whether each already has the plugin.
function pluginTools(cwd, flags, selection) {
  return pluginHosts(flags, selection).map((id) => {
    const host = setupPlugin.HOSTS[id];
    const bin = setupPlugin.resolveBin(id, cwd);
    if (!bin) return null;
    try {
      if (host.detect) host.detect(bin, cwd);
      const state = host.inspect({ cwd, spec: setupPluginSpec(), pathState, bin });
      const unknown = state.project.unknown || state.global.unknown;
      if (unknown) throw new Error(unknown);
      return { id, name: host.name, scope: state.project.present ? 'this project' : state.global.present ? 'all your projects' : null };
    } catch (ex) {
      info(`${host.name}: could not check the setup plugin (${ex.message}).`);
      return null;
    }
  }).filter(Boolean);
}

// Whether this exact version can be downloaded. Only a clear "no such version" is proof that it can't.
function npmState(cwd) {
  const npm = setupPlugin.resolveBin('npm', cwd);
  if (!npm) return 'unknown';
  let r;
  try {
    r = spawnSync(...hostCommand(npm, ['view', setupPluginSpec(), 'version'],
      { cwd: os.homedir(), encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }, process.platform, cwd));
  } catch (_) { return 'unknown'; }
  const version = packageVersion();
  if (!r.error && r.status === 0) return r.stdout.trim().replace(/^'|'$/g, '') === version ? 'published' : 'unknown';
  // A bare E404 may be a private registry or a proxy; only npm naming the version, or the public registry
  // not having the package at all, says it isn't there.
  const said = r.stderr || '';
  return said.includes(`No match found for version ${version}`) || said.includes(`No matching version found for ${setupPluginSpec()}`)
    || said.includes(`404 Not Found - GET https://registry.npmjs.org/${PKG_NAME} `)
    ? 'missing' : 'unknown';
}

// After a yes to the plugin: when this version may not be on npm, what each tool can still load. Returns the
// tools to register the usual way and those that get this package's own folder instead.
function sourceWarning(state, tools) {
  const spec = setupPluginSpec();
  info(state === 'missing' ? `${spec} is not on npm, so it can't be downloaded.`
    : `Could not check npm for ${spec} (offline?), so it may or may not be published.`);
  const names = tools.map((t) => t.name).join(' and ');
  info(`${names} can load this package's own folder instead: ${PKG_ROOT}`);
  if (PKG_ROOT.split(path.sep).includes('_npx')) info('This is an npm cache folder; if the folder is removed, the plugin stops working. Install globally or from a file and repeat.');
  const files = { opencode: 'your OpenCode config', claude: '.claude/settings.local.json' };
  info(`This works only on this computer, for this project. Changes ${tools.map((t) => files[t.id]).join(' and ')}.${tools.some((t) => t.id === 'opencode') ? ' Don\'t commit the OpenCode entry.' : ''}`);
  info(`Undo: npx ${PKG_NAME} patch --setup-plugin none.`);
}

function chooseSource(state, tools) {
  if (state === 'published') return { published: tools, folder: [] };
  sourceWarning(state, tools);
  const names = tools.map((t) => t.name).join(' and ');
  if (state === 'missing') {
    return { published: [], folder: guided.yes(`Use the local folder for ${names}?`) ? tools : [] };
  }
  const question = 'Use the local folder, the published version, or neither? [local/published/N]';
  let answer = (guided.ask(question) || '').toLowerCase();
  while (!['', 'n', 'no', 'local', 'published'].includes(answer)) {
    info('Type local or published, or press Enter for neither.');
    answer = (guided.ask(question) || '').toLowerCase();
  }
  if (answer === 'published') return { published: tools, folder: [] };
  return { published: [], folder: answer === 'local' ? tools : [] };
}

function pluginStep(cwd, flags, selection, out) {
  // --setup-plugin was part of the preview and its one confirmation.
  if (flags.setupPlugin) return;
  const run = `npx ${PKG_NAME}`;
  const tools = pluginTools(cwd, flags, selection);
  const done = tools.filter((t) => t.scope);
  if (done.length) {
    info(`Setup plugin: already set up (${done.map((t) => `${t.name}, ${t.scope}`).join('; ')}). Change it with: ${run} patch --setup-plugin project|global|none`);
    out.settled.add('plugin');
  }
  const missing = tools.filter((t) => !t.scope && guided.PLUGIN_TOOLS[t.id]);
  const hookTools = tools.filter((t) => guided.PLUGIN_TOOLS[t.id]?.hooks);
  const saved = readConfigOrThrow(cwd)?.hooks;
  const offerHooks = hookTools.length > 0 && saved === undefined;
  if (hookTools.length && saved === true) {
    info(`Hooks: on. Turn them off with: ${run} hooks off`);
    out.settled.add('hooks');
  }
  if (hookTools.length && saved === false) info(`Hooks: off, as saved. Turn them on with: ${run} hooks on`);

  if (missing.length || offerHooks) {
    console.log('');
    if (missing.length) {
      const files = { opencode: 'your OpenCode config', claude: '.claude/settings.json' };
      info(`Setup plugin: adds one setup skill and runs its code in ${missing.map((t) => t.name).join(' and ')}.`);
      info(`Changes ${missing.map((t) => files[t.id]).join(' and ')} (answer "all": your user settings). Undo: ${run} patch --setup-plugin none (after "all": ${undoForAll(missing.map((t) => t.id))}).`);
    }
    if (missing.some((t) => t.id === 'claude')) info(`A published ${packageVersion()} reaches Claude Code from the toolkit's GitHub default branch, whose version may differ.`);
    if (offerHooks) info(`Hooks check workflow steps, deliver app answers at once and show notices. They work in ${hookTools.map((t) => t.name).join(' and ')}. Changes .nitm/toolkit.json. Undo: ${run} hooks off.`);
    const question = missing.length
      ? `Add the NITM setup plugin to this project for ${missing.map((t) => t.name).join(' and ')}${offerHooks ? ' and turn on hooks' : ''}?`
      : 'For this project, turn on hooks?';
    const answer = guided.ask(`${question} [Y/n]`);
    const choice = answer === null ? null : /^(y(es)?)?$/i.test(answer) ? 'project' : /^all$/i.test(answer) ? 'global' : null;
    if (!choice) {
      if (missing.length) out.declined.add('plugin');
      if (offerHooks) out.declined.add('hooks');
    } else {
      const added = [];
      const register = (tools, scope, spec) => attempt(out, 'setup plugin', `${run} patch --setup-plugin ${scope}`, () => {
        if (!tools.length) return;
        const planned = planSetupPlugin(cwd, { ...flags, setupPlugin: scope }, { exclude: selection.exclude, only: tools.map((t) => t.id) }, spec || setupPluginSpec());
        const registered = applySetupPlugin(cwd, planned, new Map());
        added.push(...registered.results.filter((r) => r.ok && !r.skipped).map((r) => r.id));
        if (registered.results.some((r) => !r.ok)) throw new Error('see above');
      });
      if (missing.length) {
        out.npmState = npmState(cwd);
        const source = chooseSource(out.npmState, missing);
        register(source.published, choice);
        if (source.folder.length) {
          register(source.folder, 'project', PKG_ROOT);
          if (added.includes('opencode')) out.left.push("Don't commit the local-folder plugin entry in your OpenCode config: it works only on this computer.");
        }
        if (!added.length && !source.folder.length && !source.published.length) out.declined.add('plugin');
      }
      if (added.length) out.settled.add('plugin');
      missing.filter((t) => added.includes(t.id)).forEach((t) => out.restart.add(t.name));
      // Hooks need the plugin in a tool where they work.
      if (offerHooks && hookTools.some((t) => t.scope || added.includes(t.id))) {
        attempt(out, 'hooks', `${run} hooks on`, () => writeToolkitSetting(cwd, (next) => { next.hooks = true; }));
        if (readConfigOrThrow(cwd)?.hooks === true) {
          out.settled.add('hooks');
          hookTools.filter((t) => t.scope || added.includes(t.id)).forEach((t) => out.restart.add(t.name));
        }
      }
    }
  }

  const codex = tools.find((t) => t.id === 'codex' && !t.scope);
  if (codex) {
    console.log('');
    info('Setup plugin for Codex: runs its code in Codex. Changes your Codex config, for all projects. Undo: codex plugin remove nitm-setup@nitm-tools.');
    if (!guided.yes('Add the NITM setup plugin to all your Codex projects?')) out.declined.add('plugin');
    else {
      attempt(out, 'Codex setup plugin', `${run} patch --setup-plugin global --env codex`, () => {
        const planned = planSetupPlugin(cwd, { ...flags, setupPlugin: 'global' }, { exclude: selection.exclude, only: ['codex'] }, setupPluginSpec());
        if (applySetupPlugin(cwd, planned, new Map()).results.some((r) => !r.ok)) throw new Error('see above');
        out.settled.add('plugin');
      });
    }
  }
}

// Reads or records the engine's consent for automatic pull requests.
function autoPRConsent(cwd, action) {
  try {
    const engine = engineMod.resolveEngine();
    if (engine.status !== 'verified') return { error: `the engine can't run here (${engine.reason}).` };
    return JSON.parse(engineMod.runEngine(engine, ['factory', 'auto-pr', action, '--root', cwd], { cwd }).stdout);
  } catch (_) { return { error: 'the engine gave no answer.' }; }
}

function autoPRStep(cwd, out) {
  const command = `npx ${PKG_NAME} engine run -- factory auto-pr`;
  const consent = (action) => autoPRConsent(cwd, action);
  if (consent('status').autoPR === 'on') {
    info(`Automatic pull requests: on. Turn them off with: ${command} off`);
    out.settled.add('autoPR');
    return;
  }
  console.log('');
  info(`Automatic pull requests: sets MERGE_MODE in ${FACTORY_README} and saves your consent outside the project. Nothing is pushed now. Undo: ${command} off.`);
  if (!guided.yes('Let Factory push approved jobs and open pull requests by itself?')) {
    out.declined.add('autoPR');
    return;
  }
  attempt(out, 'automatic pull requests', `${command} on`, () => {
    writeFactorySetting(cwd, 'MERGE_MODE', 'push-mr');
    out.settled.add('merge');
    const result = consent('on');
    if (result.autoPR === 'on') {
      out.settled.add('autoPR');
      info(`Automatic pull requests: on for ${safe(result.to)}, into ${safe(result.base)}.`);
    } else {
      // The yes stands: the prompt hands it to bootstrap, so nothing is left for the user to run.
      if (pathState(cwd, HANDOFF_KEY).kind !== 'file') {
        out.left.push(`Automatic pull requests are not on yet: ${safe(result.error)} Once that is settled, run: ${command} on`);
      } else {
        out.pendingPR = true;
        out.left.push(`Automatic pull requests: bootstrap finishes this.${result.code === 'settings_incomplete' ? '' : ` Not on yet: ${safe(result.error)}`}`);
      }
    }
  });
}

function retroStep(cwd, out) {
  if (factorySetting(cwd, 'RETRO') === 'on') {
    info(`Retro reports: on for this project. To turn them off, set RETRO to off in ${FACTORY_README}.`);
    out.settled.add('retro');
    return;
  }
  console.log('');
  info(`Retro reports: sets RETRO to on in ${FACTORY_README}. Undo: set it to off.`);
  if (!guided.yes('Offer a short retrospective after Factory jobs you accept?')) {
    out.declined.add('retro');
    return;
  }
  attempt(out, 'retro reports', `npx ${PKG_NAME} patch`, () => {
    writeFactorySetting(cwd, 'RETRO', 'on');
    out.settled.add('retro');
  });
}

function panelStep(out) {
  console.log('');
  const state = factoryPanel.panelState();
  if (state === 'current') return info('Factory panel: already up to date in OpenChamber.');
  const update = state === 'older';
  info('Factory panel: runs with full account access. OpenChamber asks for approval. Undo: remove it under Settings > Extensions.');
  const answer = guided.ask(`${update ? 'Update the Factory panel in OpenChamber?' : 'Add the Factory panel to OpenChamber?'} [Y/n]`);
  if (answer === null || !/^(y(es)?)?$/i.test(answer)) {
    out.declined.add('panel');
    return;
  }
  attempt(out, 'Factory panel', panelCommand, () => {
    const { file, link } = factoryPanel.buildPanel();
    const step = `Settings > Extensions > Add${update ? ', choose Reinstall' : ''}, then approve it`;
    out.panel = { file, link, step };
    out.settled.add('panel');
    out.left.push(`In OpenChamber, add the Factory panel zip ${JSON.stringify(file)}: ${step}.`);
  });
}

// A failing step doesn't undo the upgrade or stop the others.
function attempt(out, label, command, step) {
  const code = process.exitCode;
  try { step(); } catch (ex) {
    out.left.push(`The ${label} step failed (${safe(ex.message)}). Repeat it with: ${command}`);
  }
  process.exitCode = code;
}

function optionalSteps(cwd, flags, selection) {
  const out = { left: [], settled: new Set(), declined: new Set(), restart: new Set() };
  if (pathState(cwd, VERSION_KEY).kind !== 'file') return out;
  const factoryHere = selectionKeeps(FACTORY_README, selection) && pathState(cwd, FACTORY_README).kind === 'file';
  const steps = [() => pluginStep(cwd, flags, selection, out)];
  if (factoryHere && forgeRemote(cwd)) steps.push(() => autoPRStep(cwd, out));
  if (factoryHere) steps.push(() => retroStep(cwd, out));
  if (factoryHere && openchamberInstalled(cwd)) steps.push(() => panelStep(out));
  for (const step of steps) attempt(out, 'optional', `npx ${PKG_NAME} patch`, step);
  return out;
}

// The optional steps this project hasn't set up, as commands. Reads files only: no host tool is run.
function optionalCommands(cwd, flags, selection) {
  let saved = null;
  try { saved = readConfigOrThrow(cwd); } catch (_) { return []; }
  const run = `npx ${PKG_NAME}`;
  const hosts = pluginHosts(flags, selection);
  const out = [];
  if (hosts.length && !flags.setupPlugin && !setupPlugin.recordedHosts(saved).length) {
    out.push(`Optional, the NITM setup plugin: ${run} patch --setup-plugin project (or global, for all your projects)`);
  }
  if (hosts.includes('opencode') && saved?.hooks === undefined) out.push(`Optional, the OpenCode hooks (after the plugin): ${run} hooks on`);
  if (selectionKeeps(FACTORY_README, selection) && pathState(cwd, FACTORY_README).kind === 'file') {
    const unset = [
      ...(forgeRemote(cwd) && autoPRConsent(cwd, 'status').autoPR !== 'on' ? ['automatic pull requests'] : []),
      ...(factorySetting(cwd, 'RETRO') === 'on' ? [] : ['retro reports']),
    ];
    if (unset.length) out.push(`Optional, Factory's ${unset.join(' and ')}: run ${run} patch in a terminal`);
    if (openchamberInstalled(cwd) && factoryPanel.panelState() !== 'current') {
      out.push(`Optional, the Factory panel for OpenChamber: ${panelCommand}`);
    }
  }
  return out;
}

// What only the user can do, then the bootstrap prompt, which is always the last thing printed. A run that
// wrote nothing says nothing, unless setup still has gaps; a guided run always says where things stand.
function printClosing(cwd, flags, { from, wrote, selection, restart, roadmap, always, settled = [] }) {
  // In a guided run the optional steps come first, so the checks below see what they set up.
  const steps = always ? optionalSteps(cwd, flags, selection) : null;
  if (!steps && readConfigOrThrow(cwd)?.hooks === true && settled.includes('plugin')) settled = [...settled, 'hooks'];
  let engine = null;
  try { engine = engineMod.resolveEngine(); } catch (_) { /* the checks below say they could not run */ }
  const checked = engine ? setupCheck(cwd, engine, flags) : { value: null, error: 'engine integrity could not be verified' };
  const check = checked.value;
  const gaps = check?.setup.gaps || [];
  const unknown = !check || check.setup.status === 'unknown';
  if (!always && !wrote && !gaps.length) {
    if (unknown) info(uncheckedNote(checked.error || 'setup status is unknown'));
    return;
  }
  const items = [...(steps ? steps.left : optionalCommands(cwd, flags, selection))];
  const reload = new Set([...(restart || []), ...(steps?.restart || [])]);
  if (reload.size) items.unshift(`Restart ${[...reload].sort().reverse().join(' and ')} to load the changed commands, plugin and hooks.`);
  if (roadmapConflict(roadmap)) items.push('Decide which side of the roadmap conflict to keep; bootstrap asks you.');
  for (const gap of gaps) items.push(`${gap.level === 'blocker' ? 'Bootstrap settles this with you' : 'Suggestion for bootstrap'}: ${safe(gap.title)}`);
  if (unknown) items.push(uncheckedNote(checked.error || 'setup status is unknown'));
  console.log('');
  if (!items.length) info('Left for you: nothing.');
  else {
    info('Left for you:');
    items.forEach((item) => console.log(`  - ${item}`));
  }
  if (pathState(cwd, HANDOFF_KEY).kind !== 'file') return info('Project installs end with a bootstrap prompt.');
  info('Paste this into a new chat with your AI agent:');
  console.log('');
  const all = [...new Set([...settled, ...(steps?.settled || [])])];
  const declined = [...(steps?.declined || [])].filter((key) => !all.includes(key));
  const source = steps?.npmState ?? (setupPlugin.recordedFolder(cwd, PKG_ROOT) ? 'recorded' : 'unknown');
  guided.bootstrapPrompt({ from, to: packageVersion(), settled: all, declined, pendingPR: steps?.pendingPR,
    source, packageRoot: PKG_ROOT, panel: steps?.panel }).forEach((line) => console.log(line));
}

// Whether a run changed something OpenCode only reads at start-up.
const touchesOpencode = (paths) => paths.some((p) => p.startsWith('.opencode/') || openCodeCommands.PROJECT_CONFIGS.includes(p));
// Tools to restart: OpenCode after a change to its files, and each tool whose registration changed or whose hooks were turned on.
const toRestart = (opencode, registered) => {
  const changed = (id) => Boolean(registered?.results.some((r) => r.id === id && r.ok && !r.skipped && (r.changed || registered.hooksOn)));
  return [...(opencode || changed('opencode') ? ['OpenCode'] : []), ...(changed('claude') ? ['Claude Code'] : [])];
};
const pluginSettled = (registered, flags) => (flags.setupPlugin && flags.setupPlugin !== 'none'
  && registered?.results.some((r) => r.ok && !r.skipped) ? ['plugin'] : []);
const needsInstall = (engineState) => Boolean(engineState.installation && engineState.installation.action !== 'reuse');

// ---- Setup plugin choice (see setup-plugin.js) ----

const setupPluginSpec = () => `${PKG_NAME}@${packageVersion()}`;

// Changes one setting of .nitm/toolkit.json and keeps the others. A file that can't be read, is damaged,
// linked or changes under the write is left as it is. Two commands within the same milliseconds can still lose one choice. `change` gets a copy and may refuse by throwing.
function writeToolkitSetting(cwd, change) {
  const before = pathState(cwd, CONFIG_KEY);
  const saved = configFrom(before, cwd);
  if (before.kind === 'file' && before.nlink > 1) throw new Error(`${CONFIG_FILE} is hard-linked.`);
  const next = { ...(saved || { exclude: [], only: [] }) };
  change(next, saved);
  const bytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
  if (before.kind === 'file' && before.buf.equals(bytes)) return;
  const target = path.join(cwd, CONFIG_KEY);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), `.nitm-${crypto.randomBytes(12).toString('hex')}`);
  let created = false;
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW, 0o600);
    created = true;
    try { writeAllSync(fd, bytes); fs.fchmodSync(fd, before.kind === 'file' ? before.mode : 0o666 & ~process.umask()); } finally { fs.closeSync(fd); }
    if (!sameState(before, pathState(cwd, CONFIG_KEY)) || !require('./project-path.js').ownPaths(cwd)(CONFIG_KEY))
      throw new Error(`${CONFIG_FILE} changed or is not owned by this project; nothing was written.`);
    fs.renameSync(tmp, target);
  } finally { if (created) try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
}

// Setup suggestions a project may decide it doesn't need. No blocker is one.
const NOT_NEEDED = { 'deploy.guide': 'DEPLOY.md', 'design.guide': 'DESIGN.md' };

function setNotNeeded(cwd, id, notNeeded = true) {
  if (!Object.hasOwn(NOT_NEEDED, id) || typeof notNeeded !== 'boolean') {
    throw new Error(`Use not-needed ${Object.keys(NOT_NEEDED).join(' or not-needed ')} [--undo].`);
  }
  if (pathState(cwd, VERSION_KEY).kind !== 'file') throw new Error('Not needed is for an installed project toolkit.');
  writeToolkitSetting(cwd, (next) => {
    const list = (next.notNeeded || []).filter((entry) => entry !== id);
    if (notNeeded) list.push(id);
    if (list.length) next.notNeeded = list.sort();
    else delete next.notNeeded;
  });
}

function cmdNotNeeded(cwd, flags) {
  const id = flags._[1];
  if (flags._.length !== 2 || Object.keys(flags).some((key) => key !== '_' && key !== 'undo')) setNotNeeded(cwd, null);
  setNotNeeded(cwd, id, !flags.undo);
  ok(flags.undo ? `Setup checks suggest ${NOT_NEEDED[id]} again.` : `Setup checks no longer suggest ${NOT_NEEDED[id]}.`);
  info(`Teammates get this if .nitm/toolkit.json is committed. Undo: npx ${PKG_NAME} not-needed ${id}${flags.undo ? '' : ' --undo'}`);
}

function cmdHooks(cwd, flags) {
  const action = flags._[1];
  if (flags._.length !== 2 || !['on', 'off', 'status'].includes(action) ||
      Object.keys(flags).some((key) => key !== '_')) throw new Error('Use hooks on, hooks off, or hooks status.');
  const before = pathState(cwd, CONFIG_KEY);
  const saved = configFrom(before, cwd);
  if (before.kind === 'file' && before.nlink > 1) throw new Error(`${CONFIG_FILE} is hard-linked.`);
  const marker = pathState(cwd, VERSION_KEY);
  if (marker.kind !== 'file') throw new Error('Hooks need an installed project toolkit.');
  const selection = normalizeSelection(saved);
  const manifest = pathState(cwd, MANIFEST_KEY);
  if (manifest.kind === 'unsafe') throw new Error('The harness record cannot be read safely.');
  const harnesses = recordedHarnesses(manifest);
  const [openCode, claude] = ['opencode', 'claude'].map((id) => !selection.exclude.includes(id) &&
    (!selection.only.length || selection.only.includes(id)) && (!harnesses || harnesses.includes(id)));
  if (action === 'on' && !openCode && !claude) throw new Error('Hooks need OpenCode or Claude Code among the project tools.');
  // A recorded no is not asked again.
  if (action !== 'status') writeToolkitSetting(cwd, (next) => { next.hooks = action === 'on'; });
  const state = setupPlugin.HOSTS.opencode.inspect({ cwd, spec: setupPluginSpec(), pathState });
  const scopes = [state.project, state.global];
  const unknown = scopes.some((scope) => scope.unknown);
  const registered = scopes.some((scope) => scope.present);
  const effective = hooksState(cwd);
  const inherited = action === 'status' && !saved && effective.source === 'main';
  const enabled = action === 'on' || (action === 'status' && (saved ? saved.hooks === true : effective.enabled));
  info(`Hooks: ${enabled ? 'on' : 'off'}${inherited ? ' (from the main checkout)' : ''}.${openCode ? ` Setup plugin: ${unknown ? 'could not check' : registered ? 'registered' : 'not registered'}${claude ? ' in OpenCode' : ''}.` : ''}`);
  const inClaude = claude && enabled ? setupPlugin.claudeHooks({ cwd }) : null;
  if (inClaude) info(`Hooks in Claude Code: ${inClaude.text}.`);
  if (action === 'on') {
    if (!effective.repository) info('Hooks need a Git repository to run.');
    info('They check workflow steps, deliver your app answers at once and show notices.');
    info('Teammates get them if .nitm/toolkit.json is committed. Restart ' + [openCode && 'OpenCode', claude && 'Claude Code'].filter(Boolean).join(' and ') + ' afterwards.');
    if (openCode && unknown) warn('Could not check setup plugin registration; check your OpenCode configuration.');
    else if ((openCode && !registered) || (inClaude?.present === false && /not registered/.test(inClaude.text))) info(`To add the setup plugin, run: npx ${PKG_NAME} patch --setup-plugin project`);
    for (const [index, scope] of openCode ? scopes.entries() : []) {
      const match = scope.entry && new RegExp(`^${PKG_NAME}@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)$`).exec(scope.entry);
      if (match && compareVersions(match[1], packageVersion()) < 0) {
        info(`To update the setup plugin, run: ${index === 0 ? `npx ${PKG_NAME} patch` : `opencode plugin add ${setupPluginSpec()}`}`);
        break;
      }
    }
  }
}

// Read-only. Null without --setup-plugin, so nothing is inspected or changed unless it was asked for.
function planSetupPlugin(cwd, flags, selection, spec) {
  if (!flags.setupPlugin) return null;
  let fallback;
  if (spec === undefined && flags.setupPlugin !== 'none') {
    const state = npmState(cwd);
    if (state !== 'published') {
      if (state === 'missing' && flags.setupPlugin === 'project') {
        fallback = state;
        spec = PKG_ROOT;
      } else {
        const reason = state === 'missing' ? `${setupPluginSpec()} is not on npm.`
          : `Could not check npm for ${setupPluginSpec()}.`;
        return { choice: flags.setupPlugin, spec: setupPluginSpec(), hosts: [], needsReview: false, reason,
          token: sha256(JSON.stringify({ choice: flags.setupPlugin, spec: setupPluginSpec(), state, cwd: fs.realpathSync(cwd) })) };
      }
    }
  }
  spec ||= setupPluginSpec();
  const planned = setupPlugin.plan({ cwd, spec, pathState, saved: readConfigOrThrow(cwd) }, flags.setupPlugin, pluginHosts(flags, selection));
  // A retired file is never written again. Removing an entry from one that is still there is allowed.
  const retired = relevance.readRetired(cwd).entries;
  const listed = setupPlugin.projectWrites(planned, 'add').find((file) => relevance.retiredFor(file, retired));
  if (listed) {
    throw new Error(`${listed} is listed in .nitm/retired.json, but --setup-plugin ${flags.setupPlugin} would write it. Remove that entry or choose another option. Nothing was written.`);
  }
  return { ...planned, fallback };
}

const pluginHosts = (flags, selection) => Object.keys(setupPlugin.HOSTS).filter((id) => (!flags.env || flags.env === id)
  && !selection.exclude.includes(id) && (!selection.only.length || selection.only.includes(id)));

// A setup plugin change runs only after the user saw it: by the token of a reviewed preview, or by saying yes
// to the preview just printed (the guided flow, which does not come here), or by --apply naming the choice.
function assertSetupPluginReviewed(planned, flags, token = planned && planned.token) {
  if (flags.expect !== undefined && flags.expect !== token) {
    throw new Error('Review token does not match the current files, configuration, flags or release. Nothing was written. Run --dry-run again.');
  }
  // --apply with an explicit --setup-plugin is the consent to that change.
  if (!planned || !planned.needsReview || flags.expect !== undefined || flags.apply) return;
  throw new Error('--setup-plugin changes tool or project configuration: run the same command with --dry-run, review it, then add --expect <token>, or run it in a terminal and confirm. Nothing was written.');
}

// The tools where hooks work that the steps add the plugin to; `results` narrows it to the ones that succeeded.
const hookHosts = (planned, results) => planned.hosts.filter((host) => guided.PLUGIN_TOOLS[host.id]?.hooks
  && host.steps.some((step) => step.action === 'add') && (!results || results.some((r) => r.id === host.id && r.ok)));
const addsHooks = (planned, results) => hookHosts(planned, results).length > 0;

// `none` only removes this project's registration; one for all projects is undone with each tool's own command.
const undoForAll = (ids) => ids.map((id) => setupPlugin.removeOwn(id, { global: { entry: setupPluginSpec() } })).join('; ');

function describePlugin(cwd, planned) {
  if (planned.reason) {
    info(`Setup plugin: ${planned.reason} Retry: npx ${PKG_NAME} patch --setup-plugin ${planned.choice}.`);
    return;
  }
  if (planned.fallback) {
    const tools = planned.hosts.filter((h) => guided.PLUGIN_TOOLS[h.id] && h.steps.some((s) => s.action === 'add'));
    if (tools.length) sourceWarning(planned.fallback, tools);
  }
  setupPlugin.describe(planned, info);
  if (planned.hosts.some((h) => h.steps.some((s) => s.action === 'add'))) {
    const adding = planned.hosts.filter((h) => h.steps.some((s) => s.action === 'add'));
    info(`  The plugin runs its code in each tool named above. Undo: ${planned.choice === 'global'
      ? undoForAll(adding.map((h) => h.id)) : `npx ${PKG_NAME} patch --setup-plugin none`}.`);
  }
  if (!addsHooks(planned)) return;
  info(readConfigOrThrow(cwd)?.hooks === false ? '  Hooks: off, as saved; they stay off.'
    : `  Hooks will be turned on for this project ("npx ${PKG_NAME} hooks off" turns them off).`);
}

// Runs after setup has written its files. A failure here is reported per tool and never undoes setup.
function applySetupPlugin(cwd, planned, wrote, globalWrote) {
  if (!planned) return null;
  if (planned.reason) {
    err(`Project setup is complete; setup plugin registration is not: ${planned.reason} Retry: npx ${PKG_NAME} patch --setup-plugin ${planned.choice}.`);
    process.exitCode = 1;
    return { results: [], changed: false, hooksOn: false };
  }
  const write = (key, content, reviewed) => applyPatchReview(cwd, { writes: [{ path: key, kind: 'config', content, mode: null, reviewed }], guards: [] });
  let results = [];
  let changed = planned.needsReview;
  let hooksOn = false;
  try {
    results = setupPlugin.apply({ cwd, spec: planned.spec, pathState, write, wrote, globalWrote }, planned);
    for (const r of results) (r.ok ? info : err)(`Setup plugin, ${r.name}: ${r.message}`);
    const st = pathState(cwd, CONFIG_KEY);
    const saved = configFrom(st, cwd);
    const addHooks = saved?.hooks === undefined && addsHooks(planned, results);
    const fields = addHooks ? { ...setupPlugin.savedFields(saved, planned, results), hooks: true }
      : setupPlugin.savedFields(saved, planned, results);
    if (fields) {
      if (st.kind === 'file' && st.nlink > 1) throw new Error(`${CONFIG_FILE} is hard-linked`);
      const content = Buffer.from(JSON.stringify({ ...(saved || { exclude: [], only: [] }), ...fields }, null, 2) + '\n');
      if (st.kind !== 'file' || !st.buf.equals(content)) {
        write(CONFIG_KEY, content, st);
        changed = true;
        hooksOn = addHooks;
        if (hooksOn) {
          const ids = hookHosts(planned, results).map((h) => h.id);
          info(`Hooks: on for this project (${results.filter((r) => !r.skipped && ids.includes(r.id)).map((r) => r.name).join(' and ')}).`);
        }
      }
    }
    if (results.some((r) => !r.ok)) {
      warn('Project setup is complete; setup plugin registration is not (see above).');
      process.exitCode = 1;
    }
  } catch (ex) {
    err(`Project setup is complete; the setup plugin step failed: ${ex.message}`);
    process.exitCode = 1;
  }
  return { results, changed, hooksOn };
}

// ---- Engine and roadmap setup (see v7-setup.js) ----

const ROADMAP_KEYS = ['docs/roadmap.json', 'docs/roadmap.md'];
const roadmapConflict = (roadmap) => roadmap?.code === 3 && roadmap.roadmap === 'conflict';

// A person at a terminal gets one line. Agents and scripts (no terminal) read the paths and digests, as does
// anyone reviewing a preview or a token, or asking with --verbose.
const wantsDetail = (flags) => Boolean(flags.verbose || flags.dryRun || flags.expect !== undefined || !guided.terminal());
let shownEngine;

const installationLine = (installation) => `Engine installation: ${installation.file} (sha256 ${installation.sha256}; ${engineMod.inspectInstalled(installation)}). No PATH changes.`;

function shortEngine(installation) {
  const line = `Engine ${packageVersion()} verified${installation && engineMod.inspectInstalled(installation) === 'create' ? '; it is installed under ~/.nitm/engines, PATH unchanged' : ''}.`;
  if (line !== shownEngine) ok(line);
  shownEngine = line;
}

// Runs before any write. Throws on a tampered engine bundle.
function enginePreflight(cwd, flags) {
  const engine = engineMod.resolveEngine();
  const detail = wantsDetail(flags);
  if (engine.status !== 'verified') info(`Engine ${engine.status}: ${engine.reason}.`);
  else if (detail) ok(`Engine verified: ${engine.target} sha256 ${engine.sha256.slice(0, 12)} (source ${engine.sourceRevision.slice(0, 12)}).`);
  const mode = flags.mode || (readConfigOrThrow(cwd) || {}).mode || 'project';
  const installation = engineMod.installedPlan(engine, packageVersion(), cwd, mode);
  if (detail && installation) info(installationLine(installation));
  if (!detail && engine.status === 'verified') shortEngine(installation);
  return { engine, installation, detail };
}

function engineDigest(c) {
  return c ? { identity: engineMod.identity(c.engine), installation: c.installation } : null;
}

function installEngine(engineState, recovering = false) {
  if (!engineState.installation) return;
  const current = engineMod.resolveEngine();
  if (canonicalJson(engineMod.identity(current)) !== canonicalJson(engineMod.identity(engineState.engine)))
    throw new Error('Engine changed after review. Nothing was written; preview again.');
  engineMod.installVerified(current, engineState.installation, undefined, { recovering });
  if (engineState.detail) ok(`Engine available: ${engineState.installation.file} (sha256 ${engineState.installation.sha256}). Verify the digest before use; PATH was not changed.`);
}

// After templates and metadata: the roadmap pair and, for install, usage statistics.
function finishSetup(cwd, engineState, dryRun, installing = false) {
  let roadmap;
  try {
    roadmap = setup.roadmapStep(cwd, engineState.engine, { write: !dryRun });
  } catch (ex) {
    roadmap = { status: 'failed', reason: ex.message, code: null, actions: [], wrote: [] };
  }
  if (roadmap.status === 'deferred') {
    info(`Roadmap: deferred (engine ${engineState.engine.status}); bootstrap creates ${ROADMAP_KEYS.join(' and ')} with a verified engine.`);
  } else if (roadmap.status === 'ok') {
    const did = roadmap.wrote.length ? `${dryRun ? 'would write' : 'wrote'} ${roadmap.wrote.join(', ')}`
      : roadmap.actions.length ? `${dryRun ? 'would' : 'needs'}: ${roadmap.actions.join('; ')}` : 'no change';
    info(`Roadmap (${roadmap.roadmap}): ${did}.`);
  } else {
    warn(`Roadmap needs resolution (${roadmap.roadmap || roadmap.reason}, exit ${roadmap.code}): nothing was overwritten. ${roadmap.actions.join('; ')}`);
    if (installing || !roadmapConflict(roadmap)) process.exitCode = 1;
  }
  const statistics = installing ? setup.statisticsStep(cwd, engineState.engine, { write: !dryRun }) : null;
  if (statistics) info(statistics);
  const dcp = printDcp(setup.detectInheritedDcp(cwd));
  return { roadmap, dcp, ...(statistics?.startsWith('Usage statistics would be turned on') ? { statistics: true } : {}) };
}

function printDcp(dcp) {
  for (const f of dcp.found) warn(`Inherited DCP registration in ${f.file} (${f.entries.join(', ')}): ${f.remediation}. Left unchanged.`);
  for (const u of dcp.unchecked) warn(`Could not check ${u.file} for DCP (${u.reason}); left unchanged.`);
  return dcp;
}

function printPatchOutcome(done, flags, wrote = false) {
  if (process.exitCode) return;
  const conflict = roadmapConflict(done?.roadmap);
  if (flags.dryRun) {
    if (conflict) info('The upgrade can be applied despite the roadmap conflict: run patch --expect <token> with the same source and flags (without --dry-run). Bootstrap resolves the roadmap.');
    return;
  }
  if (!wrote && !done.roadmap.wrote.length) {
    info('Nothing to do: no upgrade changes were needed.');
    return;
  }
  if (!conflict && flags.expect === undefined) return;
  ok(conflict ? 'Upgrade applied. The roadmap decision is still pending.' : 'Upgrade applied.');
}

// What to do before re-running doctor, for reasons where a plain re-run is unlikely to help.
const SETUP_FIXES = {
  'engine integrity could not be verified': 'Reinstall the package from the registry.',
  'engine timed out': 'Wait until the machine is less busy.',
  'engine executable or files missing or inaccessible': 'Check that the temporary directory is writable and allows running programs, or reinstall the package.',
  'engine returned malformed JSON': 'Reinstall the package from the registry.',
  'engine returned an incompatible setup report': 'Update or reinstall the package.',
  'engine reported an invalid or oversized response': 'If it happens again, report it with the package version.',
};

const SETUP_INPUT_LIMIT = 'setup facts exceed the 1 MiB input limit';
const SETUP_OUTPUT_LIMIT = 'engine exceeded the 1 MiB output limit';

function uncheckedNote(reason) {
  const note = `Setup checks: unchecked (${reason}).`;
  if (reason === SETUP_INPUT_LIMIT || reason === SETUP_OUTPUT_LIMIT) {
    return `${note} Report this limit with toolkit ${packageVersion()}.`;
  }
  const fix = SETUP_FIXES[reason];
  return `${note} ${fix ? `${fix} Then re-run` : 'Re-run'} doctor: npx ${PKG_NAME} doctor`;
}

// The engine's read-only setup checks and a safe reason when they cannot run.
function setupCheck(cwd, engine, flags) {
  if (engine.status !== 'verified') return { value: null, error: 'verified engine unavailable' };
  let facts, input;
  try {
    facts = require('./doctor-facts.js').setupFacts(cwd, flags);
    input = JSON.stringify(facts);
  } catch (_) {
    return { value: null, error: 'could not collect setup facts' };
  }
  if (Buffer.byteLength(input) + 1 > 1024 * 1024) return { value: null, error: SETUP_INPUT_LIMIT };
  let check;
  try {
    check = engineMod.runEngine(engine, ['setup', 'check', '--root', facts.root, ...(flags.env ? ['--transient'] : [])], { cwd, input: `${input}\n` });
  } catch (ex) {
    const code = ex.cause?.code || ex.code;
    const error = ex instanceof engineMod.EngineIntegrityError ? 'engine integrity could not be verified'
      : code === 'ETIMEDOUT' ? 'engine timed out'
      : code === 'ENOBUFS' ? SETUP_OUTPUT_LIMIT
      : ['EACCES', 'EPERM', 'ENOENT'].includes(code) ? 'engine executable or files missing or inaccessible'
      : 'engine execution failed';
    return { value: null, error };
  }
  // The engine's own fixed fallback (internal/engine/cli.go). Nothing else it prints is repeated.
  if (check.status !== 0 && check.stdout.trim() === '{"schemaVersion":1,"outcome":"failure","error":"invalid or oversized response"}')
    return { value: null, error: 'engine reported an invalid or oversized response' };
  if (check.status !== 0) return { value: null, error: Number.isInteger(check.status)
    ? `engine exited with code ${check.status}` : 'engine terminated without an exit code' };
  let value;
  try { value = JSON.parse(check.stdout); } catch (_) { return { value: null, error: 'engine returned malformed JSON' }; }
  if (!value || value.schemaVersion !== 1 ||
      !value.setup || !['passed', 'gaps', 'unknown'].includes(value.setup.status) ||
      !Array.isArray(value.setup.gaps) || !Array.isArray(value.setup.unchecked) ||
      value.setup.gaps.some((item) => !item || typeof item !== 'object') ||
      value.setup.unchecked.some((item) => !item || typeof item !== 'object'))
    return { value: null, error: 'engine returned an incompatible setup report' };
  return { value, error: null };
}

// Doctor's read-only view: engine status and roadmap validation (no writes).
function doctorEngine(cwd, flags = {}) {
  let engine;
  try { engine = engineMod.resolveEngine(); } catch (_) {
    const setupError = 'engine integrity could not be verified';
    info(uncheckedNote(setupError));
    return { status: 'integrity-failed', setup: null, setupError };
  }
  let report = { status: engine.status };
  if (engine.status !== 'verified') {
    info(`Engine ${engine.status}: ${engine.reason}. Roadmap not validated.`);
    report.setup = null;
    report.setupError = 'verified engine unavailable';
    info(uncheckedNote(report.setupError));
  } else {
    ok(`Engine verified: ${engine.target}.`);
    let r;
    try { r = engineMod.runEngine(engine, ['roadmap', 'validate', '--root', cwd], { cwd }); }
    catch (_) { r = { status: null, stdout: '' }; }
    let out = null;
    try { out = JSON.parse(r.stdout); } catch (_) { /* reported below */ }
    if (r.status === 0) ok(`Roadmap consistent (${ROADMAP_KEYS.join(', ')}).`);
    else {
      const details = out && [
        ...(Array.isArray(out.findings) ? out.findings.map((f) => f?.message) : []),
        out.message, ...(Array.isArray(out.requiredActions) ? out.requiredActions : []),
      ].filter((s) => typeof s === 'string' && s.trim()).slice(0, 5).map(safe);
      warn(`Roadmap validation: ${out ? [out.status || out.outcome, ...details].filter(Boolean).join('; ') : 'no JSON outcome'} (exit ${r.status}). Doctor does not write it.`);
    }
    report = { ...engineMod.identity(engine), roadmap: out && out.status, roadmapExit: r.status };
    const { value, error } = setupCheck(cwd, engine, flags);
    if (value) {
      info(`Setup checks: ${value.setup.status}.`);
      for (const item of value.setup.gaps) {
        warn(`  ${item.level === 'blocker' ? 'Must fix' : 'Suggestion'}: ${safe(item.title)}`);
        info(`    ${item.id === 'files.placeholders'
          ? 'Find each unfilled placeholder’s value in project files or ask for it (listed above).'
          : safe(item.prompt)}`);
      }
      for (const item of value.setup.unchecked) {
        info(`  Unchecked: ${safe(item.title)}: ${safe(item.reason)}`);
        const next = safe(item.next).trim();
        if (next) info(`    Next: ${next}`);
      }
    } else {
      report.setupError = error;
      info(uncheckedNote(error));
    }
    report.setup = value;
  }
  return { ...report, dcp: printDcp(setup.detectInheritedDcp(cwd)) };
}

const ENGINE_USAGE = 'Usage: nitm-ai-assisted-dev-toolkit engine verify | engine run -- <engine args> | engine extract --dest <absolute dir outside the project> | engine path';

// Where the verified engine is, for a session that never saw the installer report:
// one JSON line naming the private per-user copy, created as install does if missing.
function enginePath(cwd, { engine = engineMod.resolveEngine(), home = os.homedir() } = {}) {
  const above = [fs.realpathSync(cwd)];
  while (path.dirname(above[0]) !== above[0]) above.unshift(path.dirname(above[0]));
  above.reverse();
  const checkout = above.find((dir) => fs.existsSync(path.join(dir, '.git')) && dir !== path.resolve(home));
  const own = fs.realpathSync(PKG_ROOT);
  const holds = (dir) => own === dir || own.startsWith(dir + path.sep);
  // npx prefers a copy the project installed, and a project never supplies the engine.
  if (above.some((dir) => holds(path.join(dir, 'node_modules'))) || (checkout && holds(checkout)))
    throw new Error('This copy of the toolkit is inside the project, so its engine is not used. Run engine path from a directory outside the project.');
  if (engine.status !== 'verified') throw new Error(`Engine ${engine.status}: ${engine.reason}.`);
  const project = checkout || above[0];
  const version = packageVersion();
  let saved = null;
  try { saved = (readConfigOrThrow(project) || {}).mode; } catch (_) { /* no saved mode: project */ }
  let installed = '', shared = '';
  try { installed = fs.readFileSync(path.join(project, VERSION_FILE), 'utf8').trim(); } catch (_) { /* no project install */ }
  try {
    const { state } = require('./global.js').locations({ home });
    shared = String(JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8')).version || '');
  } catch (_) { /* no global install */ }
  // Global mode follows the global install; a project's own record otherwise.
  const fromGlobal = Boolean(shared) && (saved === 'global' || !installed);
  const recorded = fromGlobal ? shared : installed;
  if (recorded && recorded !== version) {
    const named = /^[0-9A-Za-z.+-]{1,40}$/.test(recorded) ? recorded : '<recorded version>';
    throw new Error(`${fromGlobal ? 'The global install' : 'This project'} records toolkit ${named}, but this is ${version}: run npx nitm-ai-assisted-dev-toolkit@${named} engine path.`);
  }
  const planFor = (mode) => engineMod.installedPlan(engine, version, checkout || PKG_ROOT, mode, home);
  const [first, second] = saved === 'global' ? ['global', 'project'] : ['project', 'global'];
  let plan = planFor(first);
  if (plan.action !== 'reuse') {
    const other = planFor(second);
    if (other.action === 'reuse') plan = other;
    else engineMod.installVerified(engine, plan, home);
  }
  console.log(JSON.stringify({ path: plan.file, sha256: plan.sha256, version }));
  return { path: plan.file, sha256: plan.sha256, version };
}

function cmdEngine(cwd, flags) {
  const sub = flags._[1];
  const extra = Object.keys(flags).filter((k) => k !== '_' && !(k === 'dest' && sub === 'extract'));
  if (extra.length) throw new Error(`--${extra[0]} is not an option of engine ${sub || ''}. ${ENGINE_USAGE}`);
  if (sub === 'run' && (flags._[2] !== '--' || flags._.length < 4)) throw new Error(ENGINE_USAGE);
  if (sub !== 'run' && (flags._.length !== 2 || !['verify', 'extract', 'path'].includes(sub))) throw new Error(ENGINE_USAGE);
  if (sub === 'path') return enginePath(cwd);
  const engine = engineMod.resolveEngine();
  if (engine.status !== 'verified') throw new Error(`Engine ${engine.status}: ${engine.reason}.`);
  if (sub === 'verify') {
    ok(`Engine verified: ${engine.target} sha256 ${engine.sha256} (manifest ${engine.manifestSha256}, source ${engine.sourceRevision}, ${engine.goVersion}).`);
    return engineMod.identity(engine);
  }
  if (sub === 'extract') {
    const r = engineMod.extract(engine, flags.dest, cwd);
    ok(`Wrote ${r.file} (sha256 ${r.sha256}). Re-check it before each use; the project never supplies it.`);
    return r;
  }
  // Pass-through: stdout is the engine's single JSON outcome and the exit code is its exit code.
  const r = engineMod.runEngine(engine, flags._.slice(3), { cwd, inherit: true });
  process.exitCode = r.status === null ? 1 : r.status;
  return r;
}

// ---- Commands ----

function cmdInstall(cwd, flags) {
  // Packaged skills are verified before any plan is built or file is written (dry run included).
  skillIntegrity.assertIntact(PKG_ROOT);
  const recovered = recoverProjectCommands(cwd, flags, 'install');
  if (recovered) return recovered;
  assertNotDowngrade(cwd, packageVersion());
  // A malformed manifest stops install before any template is written: the write would drop its records.
  const manifestState = pathState(cwd, MANIFEST_KEY);
  manifestOf(manifestState);
  recordedHarnesses(manifestState);
  // The engine bundle is checked before any write (dry run included).
  const engineState = enginePreflight(cwd, flags);
  const configBefore = pathState(cwd, CONFIG_KEY);
  if ((flags.exclude !== undefined || flags.only !== undefined) &&
      (configBefore.kind === 'unsafe' || (configBefore.kind === 'file' && configBefore.nlink > 1)))
    throw new Error('Unsafe project config. Nothing was written.');
  const type = detectType(cwd, flags);
  if (flags.env && !ENV_DIRS[flags.env]) warn(`Unknown --env "${flags.env}"; scaffolding all environments.`);
  const { selection, explicit } = resolveSelection(cwd, flags);
  const plugin = planSetupPlugin(cwd, flags, selection);
  const plan = planFiles(type, cwd, { mode: 'install', force: flags.force, env: flags.env, selection });
  const guide = guided.guided(flags);
  const from = priorVersion(cwd);
  const tokenOf = (files, pluginPlan) => installToken(cwd, { type, flags, selection, explicit, plan: files, engineState, plugin: pluginPlan });
  const token = tokenOf(plan, plugin);
  const counts = countActions(plan);
  const cf = plan.filter((e) => e.action === 'conflict');
  const existing = cf.filter((e) => e.reason === 'exists');
  const blocked = cf.filter((e) => e.reason !== 'exists');
  // A stale token is reported before anything the change behind it causes.
  if (!flags.dryRun && flags.expect !== undefined) assertSetupPluginReviewed(plugin, flags, token);
  if (existing.length && !blocked.length) {
    if (!flags.dryRun && guide && !flags.force && from !== null) {
      const review = buildPatchReview(cwd, flags, type, engineState, plugin);
      const differs = (e) => ['add', 'update'].includes(e.action) || (e.action === 'review' && e.snap.kind !== 'missing' && e.rel !== FACTORY_README);
      if (!review.conflicts.length && !review.plan.some(differs)) return cmdPatch(cwd, flags);
    }
    const manifest = manifestState.kind === 'file' ? strictJson(manifestState.buf.toString('utf8')) : null;
    const version = from || (typeof manifest?.toolkit === 'string' && VERSION_RE.test(manifest.toolkit) ? manifest.toolkit : '');
    const installed = from !== null || configBefore.kind === 'file' || manifestState.kind === 'file'
      || earlierUpgrade.detect(cwd, pathState, VERSION_KEY, MANIFEST_KEY);
    if (installed) {
      console.log(`This project already has toolkit${version ? ` ${version}` : ''}. Nothing was changed.`);
    } else {
      if (!plan.some((e) => e.key === 'AGENTS.md' && ['add', 'overwrite', 'update'].includes(e.action)))
        printKeptAgents(cwd, flags, selection);
      err(`Install aborted: ${existing.length} file(s) already exist in this project.`);
      existing.slice(0, 20).forEach((e) => console.log('     - ' + e.rel + (flags.dryRun ? ' (exists)' : '')));
      if (existing.length > 20) console.log(`     ...and ${existing.length - 20} more.`);
    }
    info(`To ${installed ? 'update the toolkit and ' : ''}preserve your edits, run: npx nitm-ai-assisted-dev-toolkit patch`);
    if (!installed) info('To overwrite your existing files, re-run with --force.');
    process.exitCode = 1;
    return { copied: 0, skipped: 0, conflicts: cf.length, dryRun: !!flags.dryRun, planned: counts, token: null };
  }
  info(`Detected project type: ${type}` + (flags.env ? `, environment: ${flags.env}` : ''));
  if (!plan.some((e) => e.key === 'AGENTS.md' && ['add', 'overwrite', 'update'].includes(e.action)))
    printKeptAgents(cwd, flags, selection);

  if (flags.dryRun) {
    printPlan(plan, true);
    printDryState(recordInstallState(cwd, { type, env: flags.env, plan, selection, explicit, dryRun: true, force: flags.force }));
    const done = finishSetup(cwd, engineState, true, true);
    if (plugin) describePlugin(cwd, plugin);
    if (!cf.length) info(`Review token: ${token}`);
    if (cf.length) process.exitCode = 1;
    if (!cf.length && roadmapConflict(done.roadmap)) warn('Preview exit 1: resolve the roadmap conflict above. Nothing was written.');
    return { copied: 0, skipped: 0, conflicts: cf.length, dryRun: true, planned: counts, setup: done, token: cf.length ? null : token };
  }
  if (blocked.length) {
    err(`Install aborted: ${blocked.length} path(s) are blocked by a file or directory of another type.`);
    blocked.slice(0, 20).forEach((e) => console.log(`     - ${e.rel} (${e.reason})`));
    throw new Error('install: path type conflicts block writes');
  }
  const writes = plan.some((e) => ['add', 'overwrite', 'update'].includes(e.action));
  if (guide) {
    printPlan(plan, true);
    const records = recordInstallState(cwd, { type, env: flags.env, plan, selection, explicit, dryRun: true, force: flags.force });
    printDryState(records);
    const preview = finishSetup(cwd, engineState, true, true);
    if (plugin) describePlugin(cwd, plugin);
    // Anything that would be written is asked about, the toolkit's own records included.
    const recording = ['create', 'replace'].includes(records.handoff)
      || [records.version, records.manifest, records.config].some((x) => x && x !== 'unchanged');
    if (!writes && !recording && !preview.statistics && from === packageVersion() && !preview.roadmap.wrote.length && !plugin?.needsReview && !needsInstall(engineState)) {
      info(`Nothing to change: already at ${packageVersion()}.`);
    } else {
      if (!guided.yes('Apply these changes?')) return declined(counts);
      assertStillReviewed(flags, token, (dry) => cmdInstall(cwd, dry));
    }
  } else {
    if (plugin) describePlugin(cwd, plugin);
    assertSetupPluginReviewed(plugin, flags, token);
  }
  installEngine(engineState);
  const changes = plan.filter((e) => ['add', 'overwrite', 'update'].includes(e.action));
  const edit = changes.find((e) => e.commandEdit)?.commandEdit;
  const stateOptions = { type, env: flags.env, plan, selection, explicit, dryRun: false, force: flags.force };
  let state, copied;
  if (edit) {
    state = recordInstallState(cwd, { ...stateOptions, journal: true });
    const files = changes.map((e) => ({ path: e.key, content: e.write || e.buf,
      sha256: e.write ? sha256(e.write) : e.hash, mode: e.mode, reviewed: e.snap,
      ...(e.commandEdit ? { commands: e.commandEdit.changes } : {}) }));
    const applied = applyProjectCommands(cwd, flags, 'install', [...files, ...state.writes], edit);
    if (state.handoff === 'replace') state.backup = path.join(applied.retainedBackup, 'project', HANDOFF_KEY);
    copied = files.length;
  } else {
    copied = applyPlan(cwd, plan);
    state = recordInstallState(cwd, stateOptions);
  }
  for (const e of plan) if (e.commandEdit && e.action !== 'retired') printCommandEdit(e.commandEdit);
  for (const e of plan.filter((entry) => entry.action === 'review')) info(`${e.rel}: review required (${e.reason}).`);
  ok(`Copied ${copied} file(s), skipped ${counts.skip} existing.`);
  printHandoff(state);
  const done = finishSetup(cwd, engineState, false, true);
  // A failure so far means no prompt; a roadmap conflict is what the prompt is there to resolve.
  const applied = !process.exitCode || roadmapConflict(done.roadmap);
  const wrote = new Map(plan.filter((e) => ['add', 'overwrite', 'update'].includes(e.action))
    .map((e) => [toKey(e.rel), e.write ? sha256(e.write) : e.hash]));
  const registered = applySetupPlugin(cwd, plugin, wrote);
  if (applied) {
    printClosing(cwd, flags, { from, wrote: true, selection, roadmap: done.roadmap, always: guide,
      restart: toRestart(touchesOpencode([...wrote.keys()]), registered), settled: pluginSettled(registered, flags) });
  }
  return { copied, skipped: counts.skip, conflicts: 0, dryRun: false, planned: counts, setup: done, plugin: registered?.results ?? null };
}

// ---- Install review ----

// A project install is reviewed as a whole: release, layout, flags, target, every file it
// reads or writes, and the plugin plan.
function installToken(cwd, { type, flags, selection, explicit, plan, engineState, plugin }) {
  const keys = [VERSION_KEY, MANIFEST_KEY, CONFIG_KEY, RETIRED_KEY, HANDOFF_KEY, ...ROADMAP_KEYS];
  return sha256Text(canonicalJson({
    schema: 'nitm-install-review/1',
    toolkit: packageVersion(),
    logic: logicIdentity(),
    checkout: fs.realpathSync(cwd),
    type,
    env: flags.env || null,
    force: Boolean(flags.force),
    selection: { explicit, exclude: selection.exclude, only: selection.only },
    engine: engineDigest(engineState),
    handoff: sha256Text(handoffContent(type, flags.env)),
    protected: Object.fromEntries(keys.map((k) => [k, digestOf(pathState(cwd, k))])),
    entries: plan.map((e) => ({ rel: toKey(e.rel), action: e.action, release: e.hash, mode: e.mode,
      before: digestOf(e.snap), commands: commandDigest(e.commandEdit) })),
    setupPlugin: plugin?.token,
  }));
}

// ---- Patch review: one plan for preview and apply ----
//
// `patch --dry-run` prints a Review token: a SHA-256 over everything a real patch depends on. It covers the
// release bytes it would write, the patch logic (bin/cli.js, bin/relevance.js, bin/skill-integrity.js), the
// flags, the project facts, and the typed state of every candidate (skipped and kept paths included) and of
// every protected path. `patch --expect <token>` rebuilds the same review and writes only when the token
// matches, and each write rechecks its target against the review immediately before it happens. There is no
// atomic multi-file apply: a concurrent change stops the run, leaves the earlier writes in place, and does not
// advance the version marker, which is written last.

const HANDOFF_TEXT = {
  create: 'create',
  refresh: 'refresh (toolkit-owned and unchanged; this release replaces it)',
  unchanged: 'no change (already this release)',
  keep: 'keep (customized or ownership unknown; not replaced, not backed up)',
  skipped: 'skipped by --skip-path (not written)',
  conflict: 'conflict',
};

const REVIEW_LOGIC_FILES = ['cli.js', 'strict-json.js', 'relevance.js', 'skill-integrity.js', 'global.js', 'project-path.js', 'template-origin.js', 'doctor-reader.js', 'engine.js', 'v7-setup.js', 'setup-plugin.js', 'earlier-upgrade.js', 'host-command.js', 'opencode-commands.js'];

function commandDigest(edit) {
  return edit && { states: Object.fromEntries(Object.entries(edit.states).map(([key, state]) => [key, digestOf(state)])),
    changes: edit.changes, incoming: edit.incoming, problem: edit.problem, kept: edit.kept };
}

function toKey(rel) { return String(rel).split(path.sep).join('/'); }
function sha256Text(text) { return sha256(Buffer.from(text)); }
function matchesSkip(key, s) { return key === s || key.startsWith(s + '/'); }

// Stable JSON: object keys sorted at every level, so the same state always digests to the same token.
function canonicalJson(value) {
  return JSON.stringify(value, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v));
}

// What the digest records about a typed state: its kind and facts, never a file's bytes or a directory id.
function digestOf(st) {
  const dirs = st.chain.map((d) => d.upto);
  if (st.kind === 'file') return { kind: 'file', sha256: st.sha256, mode: st.mode, nlink: st.nlink, dirs };
  if (st.kind === 'unsafe') return { kind: 'unsafe', reason: st.reason, dirs };
  return { kind: 'missing', dirs };
}

function logicIdentity() {
  const logic = Object.fromEntries(REVIEW_LOGIC_FILES.map((f) => [f, sha256(fs.readFileSync(path.join(__dirname, f)))]));
  for (const file of ['template-history.json', 'earlier-template-history.json.gz']) {
    const history = pathState(__dirname, file);
    logic[file] = history.kind === 'file' ? history.sha256 : history.kind;
  }
  // The engine verifier is release code too; a package copy without it records that it is absent.
  const st = pathState(path.dirname(engineMod.DIST), path.basename(engineMod.DIST));
  logic['scripts/v7-dist.js'] = st.kind === 'file' ? st.sha256 : st.kind;
  return logic;
}

// Every path a patch in this scope could touch, as posix keys: template files after install renames, the
// environment scope and (when given) the saved selection, plus the handoff.
function skipUniverse(type, env, selection, extra = []) {
  const names = scopeFiles(templateFiles(type).concat(extra), env)
    .filter((rel) => !selection || selectionKeeps(rel, selection))
    .map((rel) => toKey(installName(rel)));
  return [...new Set([...names, ...openCodeCommands.PROJECT_CONFIGS, HANDOFF_KEY])];
}

// A literal path: no globs, no absolute or climbing forms, no trailing or doubled separators.
function literalPathError(s) {
  if (!s || s.trim() !== s) return 'is empty or has surrounding spaces';
  if (/[\\\0]/.test(s)) return 'must be a literal repo-relative path with / separators';
  if (/[*?[\]{}!]/.test(s)) return 'globs are not supported; give a literal file or directory path';
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return 'must be repo-relative, not absolute';
  if (s.endsWith('/')) return 'must not end with /';
  if (s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return 'must be canonical: no empty, . or .. segments';
  }
  return null;
}

function describeSelection(sel) {
  return `exclude [${sel.exclude.join(', ')}], only [${sel.only.join(', ')}]`;
}

// Returns the validated, de-duplicated, sorted skip list. Whole-segment matching: `factory` skips factory/...
// and nothing else. Typos, globs, metadata, and paths the saved selection already leaves out fail here,
// before any write.
function validateSkipPaths(raw, type, env, selection, extra) {
  const all = skipUniverse(type, env, undefined, extra);
  const kept = skipUniverse(type, env, selection, extra);
  const out = new Set();
  for (const s of raw) {
    const problem = literalPathError(s);
    if (problem) throw new Error(`--skip-path "${s}" ${problem}.`);
    if (MANDATORY_KEYS.some((m) => m === s || m.startsWith(s + '/'))) {
      throw new Error(`--skip-path "${s}" would leave out patch metadata (${MANDATORY_KEYS.join(', ')}), which every patch checks. Nothing was written.`);
    }
    if (!all.some((u) => matchesSkip(u, s))) {
      throw new Error(`--skip-path "${s}" matches no template path or the handoff in this scope (typo, or outside --env). Nothing was written.`);
    }
    if (!kept.some((u) => matchesSkip(u, s))) {
      throw new Error(`--skip-path "${s}" matches only files the saved selection already leaves out (${describeSelection(selection)}). There is nothing to skip; remove it.`);
    }
    out.add(s);
  }
  return [...out].sort();
}

// Flag rules for patch and upgrade. Returns true when the review path (skip or token) is in use.
function assertReviewOptions(flags) {
  const skips = flags.skipPath || [];
  const hasExpect = flags.expect !== undefined;
  if (hasExpect && !/^[0-9a-f]{64}$/.test(flags.expect)) {
    throw new Error('--expect takes the Review token printed by patch --dry-run (64 lowercase hex characters).');
  }
  if (hasExpect && flags.dryRun) throw new Error('--expect applies to a real patch; a dry run only prints the Review token. Nothing was written.');
  if (skips.length && (flags.exclude !== undefined || flags.only !== undefined)) {
    throw new Error('--skip-path cannot be combined with --exclude/--only: those rewrite the saved selection. Run them in a separate command.');
  }
  if (skips.length && !flags.dryRun && !hasExpect) {
    throw new Error('--skip-path needs --expect <token>. Run the same command with --dry-run, review the plan, then apply with the Review token it prints.');
  }
  return skips.length > 0 || hasExpect;
}

// Options a command does not take are refused rather than ignored: a silently ignored flag can change what
// gets written. `--force` on patch is the documented legacy flag and has no effect (it never overwrites).
const NOT_FOR_COMMAND = {
  patch: ['version', 'all', 'yes', 'dir', 'interval', 'abandoned', 'dest'],
  upgrade: ['all', 'yes', 'dir', 'interval', 'abandoned', 'dest'],
};
function assertCommandFlags(cmd, flags) {
  const positional = (flags._ || []).slice(1);
  if (cmd === 'patch' && positional.length) throw new Error(`Unknown option for patch: ${positional[0]}`);
  if (cmd === 'upgrade') {
    const stray = positional.find((p) => p.startsWith('-'));
    if (stray) throw new Error(`Unknown option for upgrade: ${stray}`);
  }
  for (const f of NOT_FOR_COMMAND[cmd]) {
    if (flags[f] !== undefined && flags[f] !== false) throw new Error(`--${f} is not an option of ${cmd}. Nothing was written.`);
  }
  if (flags.repo && flags.monorepo) throw new Error('Use either --repo or --monorepo, not both. Nothing was written.');
  if (flags.env !== undefined && !ENV_DIRS[flags.env]) {
    throw new Error(`Unknown --env "${flags.env}". Valid: ${Object.keys(ENV_DIRS).join(', ')}. Nothing was written.`);
  }
}

function handoffPlan(type, env, { snap, skipped }) {
  const before = snap.get(HANDOFF_KEY);
  const canonical = handoffContent(type, env), crlf = crlfDigest(before.buf);
  const content = preserveCRLF(Buffer.from(canonical), crlf).toString('utf8');
  const release = sha256Text(content);
  let decision;
  let reason = null;
  if (skipped) {
    decision = 'skipped';
    reason = 'excluded by --skip-path';
  } else if (before.kind === 'missing') {
    decision = 'create';
  } else if (before.kind === 'unsafe') {
    decision = 'conflict';
    reason = before.reason;
  } else if (before.sha256 === release) {
    decision = 'unchanged';
  } else {
    // Recreate all exact handoffs this release can write, without using
    // project-provided placeholder values or hashes.
    const shipped = ['repo', 'monorepo'].flatMap((layout) =>
      [undefined, ...Object.keys(ENV_INFO)].map((harness) => sha256Text(handoffContent(layout, harness))));
    const owned = isShippedTemplate(HANDOFF_KEY, before.sha256, shipped) || isShippedTemplate(HANDOFF_KEY, crlf, shipped);
    decision = owned ? 'refresh' : 'keep';
    reason = owned ? 'matches a shipped handoff' : null;
  }
  if (decision === 'refresh' && before.nlink > 1) {
    decision = 'conflict';
    reason = `hard-linked (${before.nlink} names); writing it would change the other names`;
  }
  return {
    content, release, before, decision, reason,
    write: decision === 'create' || decision === 'refresh',
    record: decision === 'create' || decision === 'refresh' || decision === 'unchanged',
  };
}

// A metadata write, or null when the file already holds exactly these bytes (it is not rewritten). Unsafe
// targets are reported with the protected conflicts; a hard-linked target that would change is a conflict.
function metaWrite(st, key, kind, buf, conflicts) {
  if (st.kind === 'unsafe') return null;
  if (st.kind === 'file' && st.buf.equals(buf)) return null;
  if (st.kind === 'file' && st.nlink > 1) {
    conflicts.push({ rel: key, reason: `hard-linked (${st.nlink} names); writing it would change the other names` });
    return null;
  }
  return { path: key, kind, content: buf, sha256: sha256(buf), mode: null, reviewed: st };
}

// The complete patch decision for one project. Reads each path once, through one snapshot, and writes nothing.
function buildPatchReview(cwd, flags, type, engineState = null, plugin = null) {
  const env = flags.env;
  const snap = makeSnapshot(cwd);
  // Protected metadata and the handoff are read first, so every later decision uses these same states.
  const { selection, explicit } = resolveSelection(cwd, flags, snap.get(CONFIG_KEY));
  const savedConfig = configFrom(snap.get(CONFIG_KEY), cwd);
  const skipPaths = validateSkipPaths(flags.skipPath || [], type, env, selection,
    flags.migrating ? Object.keys(earlier.files).filter((key) => !key.startsWith('global:')) : []);
  const manifest = manifestOf(snap.get(MANIFEST_KEY));
  const skipped = (key) => skipPaths.some((s) => matchesSkip(key, s));
  // The retirement list is parsed from the snapshot taken above. An unsafe file is refused before it is read, and
  // the list that classifies the paths is the list whose bytes were reviewed.
  const retiredState = snap.get(RETIRED_KEY);
  if (retiredState.kind === 'unsafe') {
    throw new Error(`${relevance.RETIRED_FILE} is not a regular file (${retiredState.reason}). Fix or remove it; nothing was written.`);
  }
  const retired = relevance.parseRetired(retiredState.kind === 'missing' ? null : retiredState.buf.toString('utf8'));
  const facts = relevance.detectProject(cwd, retired);
  const plan = planFiles(type, cwd, { mode: 'patch', env, selection, retired, facts, snap, projectFilter: flags.projectFilter, migrating: flags.migrating });
  const conflicts = [];

  const entries = plan.map((e) => {
    const rel = toKey(e.rel);
    let action = e.action;
    let reason = e.reason || null;
    if (action !== 'retired' && skipped(rel)) {
      action = 'skipped';
      reason = 'excluded by --skip-path';
    }
    return { rel, action, reason, same: Boolean(e.same), present: e.present, release: e.hash, mode: e.mode, buf: e.buf, write: e.write, snap: e.snap, commandEdit: e.commandEdit };
  }).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const e of entries) if (e.action === 'conflict') conflicts.push({ rel: e.rel, reason: e.reason });

  const handoff = handoffPlan(type, env, { snap, skipped: skipped(HANDOFF_KEY) });
  if (handoff.decision === 'conflict') conflicts.push({ rel: HANDOFF_KEY, reason: handoff.reason });
  const protectedKeys = [MANIFEST_KEY, CONFIG_KEY, RETIRED_KEY, ...(flags.keepMarker ? [] : [VERSION_KEY])];
  for (const k of protectedKeys) {
    const st = snap.get(k);
    if (st.kind === 'unsafe') conflicts.push({ rel: k, reason: st.reason });
  }

  // Ordered writes: templates, the handoff, then metadata with the version marker last.
  const excluded = plugin ? setupPlugin.projectWrites(plugin).find(skipped) : undefined;
  if (excluded) {
    throw new Error(`--skip-path leaves out ${excluded}, but --setup-plugin ${flags.setupPlugin} would write it. Drop one of the two. Nothing was written.`);
  }

  const writes = [];
  for (const e of entries) {
    if (e.action === 'add' || e.action === 'update') {
      writes.push({
        path: e.rel, kind: e.commandEdit ? 'commands' : 'template', content: e.write || e.buf, sha256: e.write ? sha256(e.write) : e.release,
        mode: e.action === 'add' ? e.mode : null, reviewed: e.snap,
        ...(e.commandEdit ? { commands: e.commandEdit.changes } : {}),
      });
    }
  }
  if (handoff.write) {
    writes.push({ path: HANDOFF_KEY, kind: 'handoff', content: Buffer.from(handoff.content), sha256: handoff.release, mode: null, reviewed: handoff.before });
  }
  if (explicit) {
    const w = metaWrite(snap.get(CONFIG_KEY), CONFIG_KEY, 'config', Buffer.from(configText(selection, savedConfig)), conflicts);
    if (w) writes.push(w);
  }
  // The project's own setup plugin pin moves with the release, as part of this reviewed plan. A --setup-plugin
  // run plans its own change instead.
  const pluginNotes = [];
  const usesOpencode = (!env || env === 'opencode') && !selection.exclude.includes('opencode')
    && (!selection.only.length || selection.only.includes('opencode'));
  if (!flags.setupPlugin && usesOpencode) {
    const older = (a, b) => compareVersions(a.slice(a.lastIndexOf('@') + 1), b.slice(b.lastIndexOf('@') + 1)) < 0;
    const spec = setupPluginSpec();
    const keys = setupPlugin.recordedHosts(savedConfig).includes('opencode') ? setupPlugin.PROJECT_CONFIGS : [];
    for (const key of keys) {
      const st = snap.get(key);
      if (st.kind !== 'file' || st.nlink > 1 || skipped(key) || entries.some((e) => e.rel === key && e.action === 'retired')) continue;
      const planned = writes.find((w) => w.path === key);
      const next = setupPlugin.refreshEntry((planned ? planned.content : st.buf).toString('utf8'), spec, older);
      if (next === null) continue;
      if (!openCodeCommands.configWritable(st, path.join(cwd, key))) {
        pluginNotes.push(`${key}: OpenCode config is read-only or not writable; setup plugin pin kept.`);
        continue;
      }
      if (Buffer.byteLength(next) > require('./doctor-reader.js').MAX_FILE_BYTES) {
        pluginNotes.push(`${key}: updating the setup plugin pin would exceed the OpenCode config size limit; pin kept.`);
        continue;
      }
      if (flags.migrating) {
        pluginNotes.push(`${key}: older setup plugin pin kept for review.`);
        continue;
      }
      const content = Buffer.from(next);
      // `unpinned` is the write without the pin move, for a plain patch that nobody confirmed.
      if (planned) Object.assign(planned, { unpinned: { content: planned.content, sha256: planned.sha256 }, content, sha256: sha256(content) });
      else writes.push({ path: key, kind: 'config', unpinned: null, content, sha256: sha256(content), mode: null, reviewed: st });
      pluginNotes.push(`${key}: the setup plugin entry this project added moves to ${spec}, once confirmed.`);
    }
    const hint = setupPlugin.globalUpdateHint(spec, older);
    if (hint) pluginNotes.push(hint);
  }
  // Only files that now hold release bytes are recorded. Skipped, kept and conflicting entries keep their record.
  const files = { ...manifest };
  for (const e of entries) {
    if (e.commandEdit) continue;
    if (e.action === 'add' || e.action === 'update' || (e.action === 'skip' && e.same)) files[e.rel] = e.release;
  }
  if (handoff.record) files[HANDOFF_KEY] = handoff.release;
  const manifestState = snap.get(MANIFEST_KEY);
  const previous = manifestState.kind === 'file' ? strictJson(manifestState.buf.toString('utf8')) : undefined;
  const manifestWrite = metaWrite(manifestState, MANIFEST_KEY, 'manifest',
    Buffer.from(manifestText(files, chosenHarnesses(manifestState, env, selection), previous)), conflicts);
  if (manifestWrite) writes.push(manifestWrite);
  const versionWrite = !flags.keepMarker && metaWrite(snap.get(VERSION_KEY), VERSION_KEY, 'version', Buffer.from(packageVersion() + '\n'), conflicts);
  if (versionWrite) writes.push(versionWrite);

  // The protected inputs were read before the relevance and manifest reads above; any change in between stops here.
  for (const k of [...protectedKeys, HANDOFF_KEY]) {
    if (!sameState(snap.get(k), pathState(cwd, k))) {
      throw new Error(`${k} changed while the patch was being reviewed. Nothing was written; run patch --dry-run again.`);
    }
  }

  const digestInput = {
    schema: PATCH_REVIEW_SCHEMA,
    toolkit: packageVersion(),
    logic: logicIdentity(),
    checkout: fs.realpathSync(cwd),
    type,
    env: env || null,
    selection: { explicit, exclude: selection.exclude, only: selection.only },
    skipPaths,
    facts,
    protected: Object.fromEntries([...protectedKeys, HANDOFF_KEY].map((k) => [k, digestOf(snap.get(k))])),
    handoff: { decision: handoff.decision, release: handoff.release, reason: handoff.reason },
    entries: entries.map((e) => ({ rel: e.rel, action: e.action, reason: e.reason, release: e.release, mode: e.mode,
      before: digestOf(e.snap), commands: commandDigest(e.commandEdit) })),
    writes: writes.map((w) => ({ path: w.path, kind: w.kind, sha256: w.sha256, mode: w.mode })),
    conflicts,
    engine: engineDigest(engineState),
    ...(plugin ? { setupPlugin: plugin.token } : {}),
    roadmap: Object.fromEntries(ROADMAP_KEYS.map((k) => [k, digestOf(pathState(cwd, k))])),
  };
  // Protected inputs the marker depends on. Each is checked again just before the marker is written: a file we
  // wrote must hold the bytes we wrote, and a file we did not write must still hold its reviewed state.
  const guards = [MANIFEST_KEY, CONFIG_KEY, RETIRED_KEY, HANDOFF_KEY].map((k) => ({ path: k, reviewed: snap.get(k) }));
  return {
    plan: entries, handoff, writes, conflicts, facts, skipPaths, selection, explicit, guards, pluginNotes,
    token: sha256Text(canonicalJson(digestInput)),
  };
}

function printReview(review, dryRun) {
  printPlan(review.plan, dryRun);
  const h = review.handoff;
  info(`${HANDOFF_KEY}: ${HANDOFF_TEXT[h.decision]}${h.reason && h.decision !== 'keep' ? ` [${h.reason}]` : ''}`);
  info(`${dryRun ? 'Would write' : 'Writing'} ${review.writes.length} item(s), in this order (metadata last):`);
  if (!review.writes.length) console.log('    (none)');
  review.writes.forEach((w, i) => console.log(`    ${i + 1}. ${w.path} [${w.kind}] sha256 ${w.sha256.slice(0, 12)}`));
}

// Opens one reviewed target and checks that the descriptor is the reviewed file. A missing target is created
// with O_EXCL, so anything that appeared since the review makes the open fail (null). An existing regular file
// is opened without create or truncate; its descriptor must match the reviewed identity and hold the reviewed
// bytes. In both cases the path must still name the same file as the descriptor. Returns null on any mismatch.
const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;

// `opening.created` is set as soon as an exclusive create succeeds, so the caller knows the file now exists even
// if a later check fails.
function openReviewedTarget(to, reviewed, opening) {
  const created = reviewed.kind === 'missing';
  if (!created && reviewed.kind !== 'file') return null;
  let fd;
  try {
    fd = created
      ? fs.openSync(to, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW, 0o666)
      : fs.openSync(to, fs.constants.O_RDWR | NO_FOLLOW);
  } catch (ex) {
    if (['EEXIST', 'ENOENT', 'ELOOP'].includes(ex.code)) return null;
    throw ex;
  }
  if (created) opening.created = true;
  let keep = false;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (!created && (identityOf(st) !== reviewed.identity || sha256(fs.readFileSync(fd)) !== reviewed.sha256)) return null;
    let onPath;
    try {
      onPath = fs.lstatSync(to);
    } catch (ex) {
      if (ex.code === 'ENOENT') return null;
      throw ex;
    }
    if (!onPath.isFile() || onPath.dev !== st.dev || onPath.ino !== st.ino) return null;
    keep = true;
    return fd;
  } finally {
    if (!keep) fs.closeSync(fd);
  }
}

// Writes the whole buffer at offset 0 through the descriptor. A short write continues from where it stopped.
function writeAllSync(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off, off);
    if (!(n > 0)) throw new Error('no bytes were written');
    off += n;
  }
}

// Writes the reviewed bytes in order. Each target is rechecked against its reviewed state first, then opened once
// and written through that descriptor (see openReviewedTarget). The mode is set on the descriptor. A change stops
// the run with the earlier writes in place and the version marker still at its prior value. A failure after a
// target was opened can leave that file partly written; it is reported, not removed by path.
// Failure reporting. Before the version marker is touched, a failure means it was not advanced. From the first
// change to the marker onward (an exclusive create, or the first write/truncate/mode/close on it), the marker's
// state is unknown, so the message says so and does not claim it was not advanced. No rollback is attempted.
function applyPatchReview(cwd, review) {
  let done = 0;
  const total = review.writes.length;
  const stop = (why) => new Error(`${why} Stopped after ${done} of ${total} write(s); the version marker was not advanced. Run patch --dry-run again.`);
  const unconfirmed = (why) => new Error(`${why} Stopped after ${done} of ${total} write(s). The version marker state is unconfirmed: it was being changed, so it may or may not have advanced. Inspect ${VERSION_KEY} and run patch --dry-run again.`);
  const written = new Map(review.writes.map((w) => [w.path, w]));
  for (const w of review.writes) {
    if (w.kind === 'version') {
      for (const g of review.guards) {
        const now = pathState(cwd, g.path);
        const wrote = written.get(g.path);
        const same = wrote ? now.kind === 'file' && now.sha256 === wrote.sha256 : sameState(g.reviewed, now);
        if (!same) throw stop(`${g.path} changed during the writes.`);
      }
    }
    const marker = w.kind === 'version';
    if (!sameState(w.reviewed, pathState(cwd, w.path))) throw stop(`${w.path} changed after review.`);
    const to = path.join(cwd, ...w.path.split('/'));
    const opening = { created: false };
    let fd = null;
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (!require('./project-path.js').ownPaths(cwd)(w.path)) throw new Error('target is not owned by this project');
      fd = openReviewedTarget(to, w.reviewed, opening);
    } catch (ex) {
      const why = `Failed writing ${w.path} (${ex.message}).`;
      throw marker && opening.created ? unconfirmed(why) : stop(why);
    }
    if (fd === null) {
      const why = `${w.path} changed after review.`;
      throw marker && opening.created ? unconfirmed(why) : stop(why);
    }
    // From here on, a change to the marker has started when it is the marker. Every later failure is unconfirmed.
    let failure = null;
    try {
      writeAllSync(fd, w.content);
      fs.ftruncateSync(fd, w.content.length);
      if (w.mode !== null) fs.fchmodSync(fd, w.mode);
    } catch (ex) {
      failure = { what: 'Failed writing', ex };
    }
    try {
      fs.closeSync(fd);
    } catch (ex) {
      if (failure) failure.closeEx = ex;
      else failure = { what: 'Failed closing', ex };
    }
    if (failure) {
      const why = `${failure.what} ${w.path} (${failure.ex.message}).${failure.closeEx ? ` Closing it also failed (${failure.closeEx.message}).` : ''}`;
      throw marker ? unconfirmed(why) : stop(`${why} ${w.path} may be partly written and was not removed.`);
    }
    done++;
  }
}

// A pin move is applied only from a reviewed token or a yes. Otherwise the rest of the patch goes ahead.
const unconfirmedPins = (review, flags) => (flags.expect !== undefined ? []
  : review.writes.filter((w) => w.unpinned !== undefined).map((w) => w.path));

function leavePins(review, files) {
  if (!files.length) return;
  review.writes = review.writes.flatMap((w) => {
    if (w.unpinned === undefined) return [w];
    return w.unpinned ? [{ ...w, ...w.unpinned }] : [];
  });
  warn(`Setup plugin pin left as is in ${files}. To move it, run patch in a terminal and confirm, or use --dry-run and then --expect <token>.`);
}

function printConflicts(conflicts) {
  err(`${conflicts.length} path(s) conflict (blocked by another type, a symbolic link, a non-regular file, or a hard link):`);
  conflicts.forEach((c) => console.log(`     - ${c.rel} (${c.reason})`));
}

// Classifies every template file, shows one plan, and writes it only when the plan is not blocked. Existing
// files that differ are reported, never overwritten (not even with --force). A customised handoff is kept.
// With --skip-path the approved review token is required, and the write set is exactly the plan it covers.
function cmdPatch(cwd, flags) {
  // Packaged skills are verified before any plan is built or file is written (dry run included).
  skillIntegrity.assertIntact(PKG_ROOT);
  assertCommandFlags('patch', flags);
  assertReviewOptions(flags);
  const recovered = recoverProjectCommands(cwd, flags, 'patch');
  if (recovered) return recovered;
  assertNotDowngrade(cwd, packageVersion());
  if (flags.force) warn('--force has no effect on patch: patch never overwrites a file. Use install --force or upgrade --force to overwrite on purpose.');
  const engineState = enginePreflight(cwd, flags);
  const type = detectType(cwd, flags);
  const plugin = planSetupPlugin(cwd, flags, resolveSelection(cwd, flags).selection);
  const review = buildPatchReview(cwd, flags, type, engineState, plugin);
  const counts = countActions(review.plan);
  const stale = findStale(cwd, type);
  // Blocked and unsafe paths are not audited: their content is not trusted, so they are reported as conflicts only.
  const audited = review.plan.filter((e) => e.snap.kind === 'file' && e.action !== 'skipped' && e.action !== 'conflict');
  const wrappers = relevance.auditWrappers(cwd, audited);
  const blocked = review.conflicts.length > 0;
  printKeptAgents(cwd, flags, review.selection, review.writes);

  if (flags.dryRun) {
    printFacts(review.facts);
    printReview(review, true);
    review.pluginNotes.forEach((note) => info(note));
    if (plugin) describePlugin(cwd, plugin);
    printWrappers(wrappers);
    printStale(stale);
    if (blocked) {
      printConflicts(review.conflicts);
      process.exitCode = 1;
      warn('No Review token: resolve the conflicts above, or leave those paths out with --skip-path, then dry-run again.');
    } else {
      info(`Review token: ${review.token}`);
      info(review.skipPaths.length
        ? 'Apply with the same command plus --expect <token>. Skipped paths are not written.'
        : 'Apply with the same command. Add --expect <token> to bind the apply to this exact plan.');
    }
    const done = blocked ? null : finishSetup(cwd, engineState, true);
    printPatchOutcome(done, flags);
    return { setup: done, copied: 0, skipped: counts.skip, skippedByPath: counts.skipped, conflicts: review.conflicts.length, stale, wrappers, facts: review.facts, dryRun: true, planned: counts, token: blocked ? null : review.token };
  }
  if (blocked) {
    printFacts(review.facts);
    printPlan(review.plan, false);
    printConflicts(review.conflicts);
    err('Nothing was written. Resolve the conflicts, or leave those paths out with --skip-path, then dry-run again.');
    process.exitCode = 1;
    return { copied: 0, skipped: counts.skip, skippedByPath: counts.skipped, conflicts: review.conflicts.length, stale, wrappers, facts: review.facts, dryRun: false, planned: counts, token: review.token };
  }
  if (flags.expect !== undefined && flags.expect !== review.token) {
    throw new Error('Review token does not match the current files, flags or release. Nothing was written. Run patch --dry-run again and review the new token.');
  }
  const guide = guided.guided(flags);
  const from = priorVersion(cwd);
  printFacts(review.facts);
  if (!guide) leavePins(review, unconfirmedPins(review, flags));
  printReview(review, guide);
  review.pluginNotes.forEach((note) => info(note));
  let pending = true;
  if (guide) {
    const preview = finishSetup(cwd, engineState, true);
    if (plugin) describePlugin(cwd, plugin);
    printWrappers(wrappers);
    printStale(stale);
    pending = Boolean(review.writes.length || preview.roadmap.wrote.length || plugin?.needsReview || needsInstall(engineState));
    if (!pending) info(`Nothing to change: already at ${packageVersion()}.`);
    else {
      if (!guided.yes('Apply these changes?')) return declined(counts);
      assertStillReviewed(flags, review.token, (dry) => cmdPatch(cwd, dry));
    }
  } else {
    if (plugin) describePlugin(cwd, plugin);
    assertSetupPluginReviewed(plugin, flags, review.token);
  }
  installEngine(engineState);
  const edit = review.plan.find((e) => review.writes.some((w) => w.path === e.rel && w.commands))?.commandEdit;
  if (edit) applyProjectCommands(cwd, flags, 'patch', review.writes, edit, review.guards);
  else applyPatchReview(cwd, review);
  const copied = review.writes.filter((w) => w.kind === 'template').length;
  if (pending) ok(`Patched: ${copied} file(s) written, ${counts.skip} already current, ${counts.review} kept for review, ${counts.skipped} left out by --skip-path.`);
  if (!guide) {
    printWrappers(wrappers);
    printStale(stale);
  }
  if (pending) printPatchHandoff(review.handoff);
  const done = finishSetup(cwd, engineState, false);
  const applied = !process.exitCode;
  const registered = applySetupPlugin(cwd, plugin, new Map(review.writes.map((w) => [w.path, w.sha256])));
  const wrote = Boolean(review.writes.length || done.roadmap.wrote.length || registered?.changed || needsInstall(engineState));
  if (pending) printPatchOutcome(done, flags, wrote);
  if (applied) {
    printClosing(cwd, flags, { from, wrote, selection: review.selection, roadmap: done.roadmap, always: guide,
      restart: toRestart(touchesOpencode(review.writes.map((w) => w.path)), registered), settled: pluginSettled(registered, flags) });
  }
  return { setup: done, plugin: registered?.results ?? null, copied, skipped: counts.skip, skippedByPath: counts.skipped, conflicts: 0, stale, wrappers, facts: review.facts, dryRun: false, planned: counts, token: review.token };
}

const CHANGED_WHILE_WAITING = 'Files changed while waiting for your answer. Nothing was written; run it again.';

// After a yes, and before anything is written: the whole review is built again, as a silent dry run of the same
// command, and must give the token of the plan that was shown.
function assertStillReviewed(flags, token, command) {
  const { log, warn: warned, error } = console;
  const code = process.exitCode;
  let now;
  console.log = console.warn = console.error = () => {};
  try { now = command({ ...flags, dryRun: true }).token; } finally {
    Object.assign(console, { log, warn: warned, error });
    process.exitCode = code;
  }
  if (now !== token) throw new Error(CHANGED_WHILE_WAITING);
}

function declined(counts) {
  info('Nothing was changed.');
  // A preview may have reported a problem; saying no is not a failure.
  process.exitCode = 0;
  return { copied: 0, skipped: counts.skip, conflicts: 0, dryRun: false, declined: true, planned: counts };
}

function scanPlaceholders(cwd, relFiles, reader, unchecked = []) {
  const { scanPlaceholderDetails } = require('./doctor-facts.js');
  return [...new Set(scanPlaceholderDetails(cwd, relFiles, reader, unchecked).map(({ path: key }) => path.normalize(key)))];
}

// Read-only. Missing means a file that applies to the project and is absent. Retired paths, files that do
// not apply, and files whose relevance is still undecided are reported in their own sections.
function globalExclusions(selection, units, retired, facts, installing = false) {
  const names = [];
  for (const [key, unit] of Object.entries(units)) {
    if (!key.startsWith('skills/')) continue;
    const name = key.slice(7), rel = `.agents/skills/${name}/SKILL.md`;
    const present = Object.keys(unit.before || {}).length > 0 ||
      (installing && ['new', 'missing'].includes(unit.classification));
    const excluded = !selectionKeeps(rel, selection) || relevance.retiredFor(rel, retired.entries) ||
      relevance.relevanceOf(rel, facts).status === 'irrelevant';
    if (present && excluded) names.push(name);
  }
  return names;
}

function printGlobalExclusions(names) {
  for (const name of names) {
    info(`Excluded or retired skill still available globally: ${name}.`);
    if (name === 'factory') info('A skill deny rule alone does not hide global Factory commands or settings.');
  }
}

function reportGlobalExclusions(cwd, selection, units, installing = false) {
  const retired = relevance.readRetired(cwd);
  printGlobalExclusions(globalExclusions(selection, units, retired, relevance.detectProject(cwd, retired), installing));
}

// The calculation is bin/doctor-facts.js, shared with the app; this prints it and adds what only the CLI can ask.
function cmdDoctor(cwd, flags) {
  const start = fs.realpathSync(cwd);
  const root = require('./factory-ui.js').checkoutRoot(cwd);
  if (root !== start) info(`Checking checkout root: ${root}.`);
  cwd = root;
  const found = require('./doctor-facts.js').inspect(cwd, flags);
  const { type, selection, explicit, saved, global, facts, present, missingFiles, undecided, retiredFiles,
    notRelevant, placeholders, placeholderDetails, version, stale, customized, wrappers, dangling, unchecked, harnesses, unverified } = found;
  info(`Mode: ${saved.mode || 'project'}; harness scope: ${harnesses ? harnesses.join(', ') : 'not recorded'}.`);
  info(`Toolkit-added deny rules: ${JSON.stringify(saved.denyRules || [])}.`);
  if (global) {
    info(`Global root: ${global.root}; global content stays after switch-back.`);
    info(`Global version: ${global.version || 'missing'}; project version: ${version.installed || 'missing'}.`);
    if (global.pending) warn('Unfinished global write: pending.json; run a fresh preview for recovery.');
    for (const { key, state } of global.units) info(`Global ${key}: ${state === 'review' ? 'held for review' : state}.`);
    printGlobalExclusions(global.exclusions);
  }
  const result = { type, present, missingFiles, undecided, retired: retiredFiles, notRelevant, wrappers, facts,
    placeholders, version, stale, customized, selection, selectionSource: explicit ? 'flags' : toKey(CONFIG_FILE), dangling, unchecked };

  console.log('');
  printFacts(facts);
  if (unchecked.length) {
    warn(`${unchecked.length} path(s) could not be read safely, so they are not checked:`);
    unchecked.forEach((u) => console.log(`     - ${u.rel} (${u.reason})`));
  }
  if (unverified) {
    warn(`${unverified} harness-specific file(s) were not checked: no harness choice is recorded in ${MANIFEST_FILE}. Pass --env, or run patch to record it.`);
  }
  if (missingFiles.length === 0 && undecided.length === 0 && !unchecked.length && !unverified) ok(`All ${present} template files present.`);
  if (missingFiles.length) {
    warn(`${missingFiles.length} missing file(s):`);
    missingFiles.forEach((f) => console.log('     - ' + f));
  }
  if (undecided.length) {
    warn(`${undecided.length} file(s) not installed because relevance is undecided (run patch --dry-run for the reason):`);
    undecided.forEach((u) => console.log(`     - ${u.rel} (${u.reason})`));
  }
  if (retiredFiles.length) {
    info(`${retiredFiles.length} retired path(s), never re-added (${relevance.RETIRED_FILE}):`);
    retiredFiles.forEach((r) => console.log(`     - ${r.rel} (${r.reason})${r.present ? ' [still on disk, kept]' : ''}`));
  }
  if (notRelevant.length) {
    info(`${notRelevant.length} present file(s) do not apply to this project. Consider retiring them in ${relevance.RETIRED_FILE} (kept as is):`);
    notRelevant.forEach((f) => console.log('     - ' + f));
    info('To remove the unedited ones: npx nitm-ai-assisted-dev-toolkit remove-unneeded --dry-run');
  }
  if (wrappers.length) {
    warn(`${wrappers.length} harness wrapper(s) inline policy or diverge from their snippet (nothing changed):`);
    wrappers.forEach((w) => console.log(`     - ${w.rel} (${w.status}: ${w.reason})`));
  }
  if (dangling.length) {
    warn(`${dangling.length} link(s) to retired files lead nowhere (nothing changed):`);
    dangling.forEach((d) => console.log(`     - ${d.path} -> ${d.target}`));
  }
  if (selection.exclude.length || selection.only.length) {
    info(`Selection (${result.selectionSource}): exclude [${selection.exclude.join(', ')}], only [${selection.only.join(', ')}].`);
  }
  if (version.status === 'match') ok(`${VERSION_FILE} ${version.installed} matches toolkit ${version.package}.`);
  else if (version.status === 'unchecked') warn(`${VERSION_FILE} could not be checked (toolkit ${version.package}).`);
  else if (version.status === 'missing') warn(`${VERSION_FILE} is missing (toolkit ${version.package}). Doctor does not write it; the guided patch flow records it after preview and approval.`);
  else warn(`${VERSION_FILE} is ${version.installed}, toolkit is ${version.package}. Doctor does not write it; the guided patch flow records it after preview and approval.`);
  if (saved.placeholderDocs?.length) info(`Placeholder scan excludes configured paths: ${saved.placeholderDocs.join(', ')}.`);
  if (placeholders.length === 0) ok(`No unresolved {{PLACEHOLDER}} values found${unchecked.length ? ' in the files that could be read' : ''}.`);
  else {
    warn(`${placeholders.length} file(s) still contain {{PLACEHOLDER}} values (AI handoff replaces these):`);
    placeholderDetails.slice(0, 20).forEach((item) => console.log(/^[A-Za-z0-9._@/:+-]{1,120}$/.test(item.path)
      ? `     - {{${item.name}}} in ${item.path}` : '     - Placeholder in a path not shown here.'));
    if (placeholderDetails.length > 20) console.log(`     ...and ${placeholderDetails.length - 20} more.`);
  }
  printStale(stale);
  printHeld(heldFiles(cwd));
  if (customized.length) info(`${customized.length} toolkit-installed file(s) differ from the install record (your edits; kept).`);
  printKeptAgents(cwd, flags, selection);
  result.engine = doctorEngine(cwd, flags);
  result.setupPlugin = setupPlugin.status({ cwd, spec: setupPluginSpec(), pathState, saved: readConfigOrThrow(cwd) }, pluginHosts(flags, selection));
  info(result.setupPlugin);
  const hooksOn = readConfigOrThrow(cwd)?.hooks === true;
  info(`Hooks: ${hooksOn ? 'on' : 'off'}.${hooksOn && pluginHosts(flags, selection).includes('claude') ? ` In Claude Code: ${setupPlugin.claudeHooks({ cwd }).text}.` : ''}`);
  let panelDir = cwd;
  let panelSelection = selection;
  if (start !== root) {
    try {
      if (pathState(start, VERSION_KEY).kind === 'file') {
        panelDir = start;
        const nested = readConfigOrThrow(start);
        panelSelection = explicit ? selection : normalizeSelection(nested);
      }
    } catch (_) {
      // Nested metadata is only for the optional panel suggestion, not the checkout report.
      panelSelection = null;
    }
  }
  if (['passed', 'gaps'].includes(result.engine.setup?.setup.status) &&
      panelSelection && selectionKeeps(FACTORY_README, panelSelection) &&
      pathState(panelDir, FACTORY_README).kind === 'file' && openchamberInstalled(panelDir)) {
    const state = factoryPanel.panelState();
    if (state !== 'current') info(`Suggestion: the Factory panel is ${state === 'older' ? 'out of date' : 'missing'} in OpenChamber. Run ${panelCommand}.`);
  }
  console.log('');
  info('Run your AI agent on .nitm/BOOTSTRAP.md to finish configuration, then re-run doctor.');
  return result;
}

// ---- Upgrade ----

// A project set up by a newer release is never taken back to an older one.
function assertNotDowngrade(cwd, target) {
  const { installed } = toolkitVersionStatus(cwd);
  if (installed && VERSION_RE.test(installed) && compareVersions(installed, target) > 0) {
    throw new Error(`This project uses toolkit ${installed}; ${target} would be a downgrade. Nothing was written.`);
  }
}

// Semver-style ordering: X-anything sorts below X. Prerelease identifiers compare per semver
// (numeric identifiers numerically, below alphanumeric ones; a shorter set sorts first).
function compareVersions(a, b) {
  const split = (v) => {
    const i = v.indexOf('-');
    return { core: (i < 0 ? v : v.slice(0, i)).split('.').map(Number), pre: i < 0 ? null : v.slice(i + 1) };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  const ax = x.pre.split('.');
  const ay = y.pre.split('.');
  for (let i = 0; i < Math.max(ax.length, ay.length); i++) {
    if (ax[i] === undefined) return -1;
    if (ay[i] === undefined) return 1;
    const nx = /^\d+$/.test(ax[i]);
    const ny = /^\d+$/.test(ay[i]);
    if (nx && ny) {
      // By length, then text: a Number would round long identifiers.
      const [p, q] = [ax[i], ay[i]].map((id) => id.replace(/^0+(?=\d)/, ''));
      if (p.length !== q.length) return p.length - q.length;
      if (p !== q) return p < q ? -1 : 1;
    } else if (nx !== ny) {
      return nx ? -1 : 1;
    } else if (ax[i] !== ay[i]) {
      return ax[i] < ay[i] ? -1 : 1;
    }
  }
  return 0;
}

function currentVersion() {
  try { return packageVersion(); } catch (_) { return 'unknown'; }
}

// `upgrade [version]`, `upgrade nitm-ai-assisted-dev-toolkit@<version>` or `upgrade --version <version>`.
// Returns undefined when no version was given (the latest published release is used).
function parseUpgradeTarget(flags) {
  const positional = (flags._ || []).slice(1);
  if (positional.length > 1) throw new Error(`Unknown option for upgrade: ${positional[1]}`);
  if (positional.length && flags.version !== undefined) {
    throw new Error('Give the version once: as an argument or with --version');
  }
  let v = flags.version !== undefined ? flags.version : positional[0];
  if (v === undefined) return undefined;
  if (v.startsWith(PKG_NAME + '@')) v = v.slice(PKG_NAME.length + 1);
  if (!VERSION_RE.test(v)) {
    throw new Error(`Pin an exact version such as 7.0.0 (got "${v}"). Leave it out to use the latest published release.`);
  }
  return v;
}

// `spec` is only ever `nitm-ai-assisted-dev-toolkit` or `nitm-ai-assisted-dev-toolkit@<version>`, and the version is
// checked by the anchored VERSION_RE before this runs (parseUpgradeTarget and resolveUpgradeVersion).
// That makes the Windows shell path safe: npm.cmd needs a shell, and nothing reaching it can carry
// shell metacharacters. Everywhere else the call uses argv with no shell.
function npmQuery(spec, field) {
  const args = ['view', spec, field];
  const opts = { encoding: 'utf8', timeout: 60000, stdio: 'pipe' };
  try {
    return execFileSync(...hostCommand('npm', args, opts));
  } catch (_) {
    throw new Error('Could not reach npm to resolve the version (are you online?).');
  }
}

// Resolves the exact published version to install. Never returns a range or `latest`.
function resolveUpgradeVersion(requested, npmView = npmQuery) {
  // Validation comes first: no npm call may see a version that failed VERSION_RE.
  if (requested) {
    if (!VERSION_RE.test(requested)) throw new Error(`Pin an exact version such as 7.0.0 (got "${requested}").`);
    const published = npmView(`${PKG_NAME}@${requested}`, 'version').split('\n')
      .map((line) => line.trim().split(/\s+/).pop().replace(/^'|'$/g, ''));
    if (!published.includes(requested)) throw new Error(`${PKG_NAME}@${requested} is not published on npm.`);
    return requested;
  }
  const latest = npmView(PKG_NAME, 'dist-tags.latest').trim();
  if (!VERSION_RE.test(latest)) throw new Error(`npm returned no usable latest version ("${safe(latest).slice(0, 60)}").`);
  if (latest.split('+')[0].includes('-')) throw new Error(`npm's latest is a prerelease. To use it, pin it: upgrade ${latest}`);
  return latest;
}

// Upgrade runs the pinned package in patch mode: missing files are added and existing
// (possibly customised) files are kept. Only an explicit --force reaches `install --force`.
function upgradeArgs(flags, version) {
  if (!version) throw new Error('upgradeArgs needs a resolved, pinned version');
  const force = Boolean(flags && flags.force);
  const args = ['--yes', `${PKG_NAME}@${version}`, force ? 'install' : 'patch'];
  if (force) args.push('--force');
  // The layout is part of the write set: a monorepo or repo upgrade must not be re-detected by the pinned run.
  if (flags && flags.monorepo) args.push('--monorepo');
  else if (flags && flags.repo) args.push('--repo');
  if (flags && flags.env) args.push('--env', flags.env);
  if (flags && flags.exclude !== undefined) args.push('--exclude', flags.exclude.join(','));
  if (flags && flags.only !== undefined) args.push('--only', flags.only.join(','));
  if (flags && flags.dryRun) args.push('--dry-run');
  // An older release refuses a flag it doesn't know, and would not ask anyway.
  if (flags && flags.apply && compareVersions(version, APPLY_SINCE) >= 0) args.push('--apply');
  if (flags && flags.verbose) args.push('--verbose');
  for (const p of (flags && flags.skipPath) || []) args.push('--skip-path', p);
  if (flags && flags.expect !== undefined) args.push('--expect', flags.expect);
  if (flags && flags.mode !== undefined) args.push('--mode', flags.mode);
  if (flags && flags.globalUpdate) args.push('--global-update');
  if (flags && flags.setupPlugin) args.push('--setup-plugin', flags.setupPlugin);
  return args;
}

function cmdUpgrade(cwd, flags, deps = {}) {
  // Every refusal here happens before the npm lookup and before anything runs.
  assertCommandFlags('upgrade', flags);
  const requested = parseUpgradeTarget(flags);
  const reviewActive = assertReviewOptions(flags);
  // The review is bound to one release. A latest lookup could change between the dry run and the apply.
  if (reviewActive && requested === undefined) {
    throw new Error(`--skip-path and --expect need an exact pin, e.g. upgrade ${setup.MIN_VERSION}. A latest lookup could change the release between the dry run and the apply.`);
  }
  // With --setup-plugin, `--force` (install) is reviewed by the same token; --skip-path stays patch-only.
  if (reviewActive && flags.force && (!flags.setupPlugin || (flags.skipPath || []).length)) {
    throw new Error('--skip-path and --expect are patch options and cannot be combined with --force (install).');
  }
  // Reads the effective selection first: a corrupt saved config or a combined --exclude/--only stops here.
  resolveSelection(cwd, flags);
  // A malformed retirement list stops here too, before the npm lookup and before any write.
  relevance.readRetired(cwd);
  info(`Looking up ${requested ? `${PKG_NAME}@${requested}` : `the latest ${PKG_NAME}`} on npm...`);
  const target = resolveUpgradeVersion(requested, deps.npmView || npmQuery);
  // A prerelease of the minimum release (7.0.0-rc.1) counts as that release.
  if (compareVersions(target.split('-')[0], setup.MIN_VERSION) < 0) {
    throw new Error(`upgrade needs ${PKG_NAME} ${setup.MIN_VERSION} or later; got ${target}.`);
  }
  assertNotDowngrade(cwd, target);
  info(`Resolved ${PKG_NAME}@${target} (installed toolkit: ${currentVersion()}).`);
  if (flags.force) warn('--force: existing files will be overwritten with the latest templates. Back up your customisations first.');
  else info('Applying the patch plan: adds files that apply and updates files you never changed; edited files are kept. Pass --force to overwrite them.');
  info(`Running pinned ${PKG_NAME}@${target}${flags.dryRun ? ' (dry run, nothing written)' : ''}...`);
  const run = deps.spawn || spawnSync;
  // The pinned run may ask the user a question or download the setup plugin.
  const r = run(...hostCommand('npx', upgradeArgs(flags, target),
    { cwd, stdio: 'inherit', timeout: 900000, ...(deps.env && { env: deps.env }) }, deps.platform));
  if (r.error) {
    err('Upgrade failed: ' + r.error.message);
    process.exitCode = 1;
    return { version: target, status: null };
  }
  if (r.status === 0) {
    // A release with the guided flow ends with its own summary and prompt, which stay the last output.
    if (flags.dryRun) ok('Dry run complete; nothing was written.');
    else if (compareVersions(target, APPLY_SINCE) < 0) ok('Upgrade scaffold applied. Setup is not finished: hand off to your AI agent with .nitm/BOOTSTRAP.md, then re-run doctor.');
  } else if (flags.dryRun && r.status === 1) {
    err('Upgrade dry run found conflicts (exit 1); nothing was written. Resolve them, then re-run.');
    process.exitCode = 1;
  } else {
    err('Upgrade failed.');
    process.exitCode = 1;
  }
  return { version: target, status: r.status };
}

function cmdOmoStarter(cwd, flags) {
  const sub = flags._[1];
  if (sub !== 'install') {
    err('Usage: nitm-ai-assisted-dev-toolkit omo-slim-starter install');
    return;
  }
  if (flags.dryRun) {
    info(`Dry run: would run \`npx --yes nitm-opencode-starter install\` in ${cwd}. Nothing was run.`);
    return;
  }
  info('Delegating to the published starter: npx nitm-opencode-starter install');
  const r = spawnSync(...hostCommand('npx', ['--yes', 'nitm-opencode-starter', 'install'], { cwd, stdio: 'inherit', timeout: 120000 }));
  if (r.error) { err('Could not run starter: ' + r.error.message); return; }
  if (r.status === 0) {
    ok('Starter installed via nitm-opencode-starter.');
  } else {
    err('Could not run `npx nitm-opencode-starter install` (is it published / are you online?).');
    info('Install it manually: npx nitm-opencode-starter install');
  }
}

const FACTORY_USAGE = 'Usage: nitm-ai-assisted-dev-toolkit factory <status|watch|archive|prune> [--dir <path>] [--all] [--abandoned] [--interval <ms>] [--dry-run] [--yes]';
const FACTORY_SUB_USAGE = {
  archive: 'Usage: nitm-ai-assisted-dev-toolkit factory archive [--dir <path>] [--all] [--dry-run]',
  prune: 'Usage: nitm-ai-assisted-dev-toolkit factory prune [--dir <path>] [--all] [--abandoned] [--dry-run] [--yes] [--accept-unconfirmed <path>]',
};

function cmdFactory(cwd, flags) {
  const sub = flags._[1];
  // --abandoned changes what prune deletes; elsewhere it would be a silent no-op, so refuse it.
  if (flags.abandoned && sub !== 'prune') {
    err('--abandoned is only for factory prune');
    process.exitCode = 1;
    return;
  }
  if (flags.acceptUnconfirmed && sub !== 'prune') {
    err('--accept-unconfirmed is only for factory prune');
    process.exitCode = 1;
    return;
  }
  if (sub === 'ui') {
    if (process.argv.length !== 4) { err('Usage: nitm-ai-assisted-dev-toolkit factory ui'); process.exitCode = 1; return; }
    return require('./factory-ui.js').cmdFactoryUI(cwd).then((code) => { process.exitCode = code; });
  }
  if (sub === 'panel') {
    const options = {};
    const rest = process.argv.slice(4);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--link') options.link = true;
      else if (rest[i] === '--out' && rest[i + 1]) options.out = rest[++i];
      else {
        err('Usage: nitm-ai-assisted-dev-toolkit factory panel [--link] [--out <new file.zip>]');
        process.exitCode = 1;
        return;
      }
    }
    process.exitCode = factoryPanel.cmdFactoryPanel(options);
    return;
  }
  if (sub === 'status') return factory.cmdFactoryStatus(cwd, flags);
  if (sub === 'watch') return factory.cmdFactoryWatch(cwd, flags);
  if (sub === 'archive' || sub === 'prune') {
    const extra = flags._.slice(2);
    if (extra.length) {
      err(`Unknown option for factory ${sub}: ${extra[0]}`);
      err(FACTORY_SUB_USAGE[sub]);
      process.exitCode = 1;
      return;
    }
    return sub === 'archive'
      ? factoryArchive.cmdFactoryArchive(cwd, flags)
      : factoryPrune.cmdFactoryPrune(cwd, flags);
  }
  err(FACTORY_USAGE);
  process.exitCode = 1;
}

// Removes toolkit files the project doesn't need. In a terminal it asks first; anywhere else it needs the
// token of a preview.
function cmdRemoveUnneeded(cwd, flags) {
  const other = Object.keys(flags).filter((name) => !['_', 'dryRun', 'expect'].includes(name));
  if (other.length) throw new Error('remove-unneeded takes topic names, --dry-run and --expect only.');
  if (flags.dryRun && flags.expect !== undefined) throw new Error('--expect cannot be combined with --dry-run.');
  const unneeded = require('./remove-unneeded.js');
  const root = require('./factory-ui.js').checkoutRoot(cwd);
  const all = unneeded.current(root).topics;
  const names = flags._.slice(1);
  printHeld(heldFiles(root));
  if (!all.length && flags.expect === undefined) return info('Nothing to remove.');
  const unknown = names.filter((name) => !all.some((t) => t.id === name));
  if (unknown.length) {
    throw new Error(`Nothing to remove for ${unknown.join(', ')}. ${all.length ? `Topics: ${all.map((t) => t.id).join(', ')}.` : 'Nothing to remove.'} Nothing was removed.`);
  }
  const topics = names.length ? all.filter((t) => names.includes(t.id)) : all;
  const token = sha256Text(canonicalJson(topics.map(({ id, digest }) => ({ id, digest }))));
  if (flags.expect !== undefined && flags.expect !== token) {
    throw new Error('Review token does not match the current files. Nothing was removed. Run --dry-run again.');
  }
  for (const t of topics) {
    info(`${t.id}: ${t.files.length} file(s) to remove.`);
    t.files.forEach((file) => console.log(`     - ${file}${t.untracked.includes(file) ? ' [Not in Git]' : ''}`));
    if (!t.kept.length) continue;
    info('Edited files stay:');
    t.kept.forEach((file) => console.log('     - ' + file));
  }
  const files = topics.reduce((n, t) => n + t.files.length, 0);
  const lost = topics.reduce((n, t) => n + t.untracked.length, 0);
  if (topics.some((t) => t.unsure)) warn('Git may not be able to restore these.');
  else if (lost) warn(`Git can’t restore ${lost === files ? (lost === 1 ? 'this file' : 'these files') : `${lost} of these files`}.`);
  info('Nothing is staged or committed.');
  if (flags.dryRun) return info(`Review token: ${token}`);
  if (flags.expect === undefined) {
    if (!guided.terminal()) throw new Error('Without a terminal, run with --dry-run, review it, then add --expect <token>. Nothing was removed.');
    if (!guided.yes('Remove the files listed above?')) throw new Error('Not confirmed. Nothing was removed.');
  }
  const result = unneeded.remove(root, topics);
  if (result.changed) throw new Error('These files changed. Nothing was removed.');
  ok(`Removed ${result.removed.length} file(s).`);
  if (result.failed.length) {
    err(`Some files couldn’t be removed: ${result.failed.join(', ')}.`);
    process.exitCode = 1;
  }
  printHeld(result.held);
  return result;
}

function printHeld(held) {
  if (!held.length) return;
  warn('A removal left these files aside. Move each back to keep it, or delete it:');
  held.forEach((file) => console.log('     - ' + file));
}

function globalPreflight(checkLocation = true) {
  skillIntegrity.assertIntact(PKG_ROOT);
  const global = require('./global.js');
  if (checkLocation) global.locations();
  let output;
  try { output = execFileSync(...hostCommand('opencode', ['--version'], { encoding: 'utf8', timeout: 10000 })).trim(); }
  catch (_) { throw new Error('OpenCode V2 or later is required; opencode --version failed.'); }
  const version = /^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/.exec(output);
  if (!version || Number(version[1]) < 2) throw new Error('OpenCode V2 or later is required.');
  return global;
}

function cmdGlobalResolve(cwd, flags) {
  if (flags._.length !== 3 || flags._[1] !== 'resolve' ||
      Boolean(flags.merge) === Boolean(flags.keepMine) ||
      flags.mode !== undefined || flags.globalUpdate || flags.skipPath || flags.force ||
      flags.env !== undefined || flags.exclude !== undefined || flags.only !== undefined ||
      flags.repo || flags.monorepo || flags.all || flags.yes || flags.dir || flags.interval ||
      flags.version || flags.abandoned) {
    throw new Error('Use global resolve <item> with exactly one of --merge <path> or --keep-mine.');
  }
  const global = globalPreflight();
  const contextCheck = () => ({
    operation: 'resolve', checkout: fs.realpathSync(cwd), logic: logicIdentity(),
    config: digestOf(pathState(cwd, CONFIG_KEY)),
  });
  const options = {
    version: packageVersion(), item: flags._[2], merge: flags.merge,
    keepMine: flags.keepMine, context: contextCheck(), contextCheck, expect: flags.expect,
  };
  if (flags.dryRun) {
    if (flags.expect !== undefined) throw new Error('--expect cannot be combined with --dry-run.');
    const plan = global.resolvePreview(options);
    info('This change affects every OpenCode project of this user.');
    info(`Review token: ${plan.token}`);
    return plan;
  }
  return global.apply(options);
}

function applyGlobalProject(project, { state, readBlob, recordHold }) {
  const { ownPaths } = require('./project-path.js');
  const removalSkills = new Map();
  for (const w of project.writes) {
    const match = /^\.agents\/skills\/([^/]+)\//.exec(w.path);
    if (match && w.after === null && !w.partialSkill) {
      if (!removalSkills.has(match[1])) removalSkills.set(match[1], new Set());
      removalSkills.get(match[1]).add(w.path);
    }
  }
  for (const [name, paths] of removalSkills) {
    const own = ownPaths(project.root);
    const walk = (dir, key) => {
      if (!fs.existsSync(dir)) return;
      if (!own(key)) throw new Error(`${key} is in a nested repository, mount, or otherwise not owned by this project; it was kept.`);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = `${key}/${entry.name}`;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), child);
        else if (!entry.isFile() || !paths.has(child))
          throw new Error(`${child} was added to a skill planned for removal; inspect backups in ${state}.`);
      }
    };
    const key = `.agents/skills/${name}`;
    const root = path.join(project.root, key);
    if (fs.existsSync(root)) {
      if (!fs.lstatSync(root).isDirectory()) throw new Error(`${key} changed; inspect backups in ${state}.`);
      walk(root, key);
    }
  }
  for (const w of project.writes) {
    const before = pathState(project.root, w.path);
    const hash = before.kind === 'missing' ? null : before.sha256;
    if (hash === w.after) continue;
    if (w.path === VERSION_KEY) for (const guard of project.guards || []) {
      const current = pathState(project.root, guard.path);
      const write = project.writes.find((entry) => entry.path === guard.path);
      if (current.kind === 'unsafe' || (current.sha256 ?? null) !== (write ? write.after : guard.sha256))
        throw new Error(`${guard.path} changed during the writes; the version marker was not advanced.`);
    }
    const target = path.join(project.root, ...w.path.split('/'));
    const checkOwner = () => {
      if (!ownPaths(project.root)(w.path)) throw new Error(`${w.path} is in a nested repository, mount, or otherwise not owned by this project; it was kept.`);
      if (w.commands && !openCodeCommands.configWritable(before, target))
        throw new Error(`${w.path} is read-only or not writable; it was kept.`);
    };
    checkOwner();
    if (before.kind === 'unsafe' || hash !== w.before) throw new Error(`${w.path} changed; inspect backups in ${state}.`);
    if (w.before !== null) readBlob(w.before);
    if (w.after === null) {
      unlinkReviewed(project.root, w.path, before, undefined, (held) => {
        recordHold(held);
        checkOwner();
      });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = path.join(path.dirname(target), `.nitm-${crypto.randomBytes(12).toString('hex')}`);
    let created = false;
    try {
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW, 0o600);
      created = true;
      try {
        writeAllSync(fd, Buffer.from(w.bytes, 'base64'));
        fs.fchmodSync(fd, w.mode != null ? w.mode : before.kind === 'file' ? before.mode : 0o666 & ~process.umask());
      } finally { fs.closeSync(fd); }
      if (!sameState(before, pathState(project.root, w.path))) throw new Error(`${w.path} changed; inspect backups in ${state}.`);
      checkOwner();
      fs.renameSync(tmp, target);
    } finally { if (created) try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  }
}

function projectTransaction(cwd, writes, review, edit, guards) {
  return { root: fs.realpathSync(cwd), ...(review ? { review } : {}),
    ...(edit ? { config: { observed: Object.fromEntries(Object.entries(edit.states).map(([key, state]) =>
      [key, require('./global.js').commandState(state)])) } } : {}),
    ...(guards?.length ? { guards: guards.map(({ path, reviewed }) => ({ path, sha256: reviewed.sha256 ?? null })) } : {}),
    writes: writes.map((w) => ({
      path: w.path, before: w.reviewed.kind === 'missing' ? null : w.reviewed.sha256,
      beforeMode: w.reviewed.kind === 'file' ? w.reviewed.mode : null,
      after: w.sha256, bytes: w.content === null ? null : w.content.toString('base64'), mode: w.mode,
      backup: w.reviewed.kind === 'file' ? `blobs/${w.reviewed.sha256}` : null,
      ...(w.backupOnly ? { backupOnly: true } : {}),
      ...(w.partialSkill ? { partialSkill: true } : {}),
      ...(w.commands ? { commands: w.commands } : {}),
    })) };
}

function projectCommandOptions(cwd, flags, command) {
  const { expect, dryRun, verbose, _, ...inputs } = flags;
  return { projectState: fs.realpathSync(cwd), globalPlan: 'none', version: packageVersion(),
    context: { command, inputs, logic: logicIdentity() } };
}

function printRestore(applied, flags) {
  if (!applied.retainedBackup) return;
  info(`Restorable backup: ${applied.retainedBackup}`);
  if (!wantsDetail(flags)) {
    info('It is kept until you delete it. To restore it, see "Undoing an upgrade": github.com/ninjasitm/ai-assisted-dev-toolkit#undoing-an-upgrade');
    return;
  }
  info(require('./global.js').restoreInstructions);
  info('This backup is never pruned; delete it yourself when no longer needed.');
}

function applyProjectCommands(cwd, flags, command, writes, edit, guards) {
  const global = require('./global.js');
  const options = { ...projectCommandOptions(cwd, flags, command), project: projectTransaction(cwd, writes, null, edit, guards) };
  const preview = global.preview(options);
  const applied = global.apply({ ...options, expect: preview.token, projectStep: applyGlobalProject });
  printRestore(applied, flags);
  return applied;
}

function recoverProjectCommands(cwd, flags, command) {
  const global = require('./global.js');
  const root = fs.realpathSync(cwd);
  if (!global.pendingProject(root)) return null;
  const options = projectCommandOptions(root, flags, command);
  const preview = global.preview(options);
  info('Recovering an interrupted project install or patch.');
  printKeptAgents(root, flags, undefined, preview.project?.writes);
  if (flags.dryRun) {
    info(`Review token: ${preview.token}`);
    return preview;
  }
  const applied = global.apply({ ...options, expect: flags.expect, projectStep: applyGlobalProject });
  printRestore(applied, flags);
  const done = finishSetup(root, enginePreflight(root, flags), false, command === 'install');
  if (flags.setupPlugin) info('If setup plugin registration was interrupted, run the setup-plugin preview again.');
  if (command === 'patch') printPatchOutcome(done, flags, applied.project?.writes.some((w) => !w.backupOnly));
  return applied;
}

function legacyUpgrade(cwd) {
  const global = require('./global.js');
  const pending = global.pendingProject();
  if (pending?.context?.checkout === cwd && pending.context.migration) return pending.context.migration;
  const shared = global.legacyState();
  const project = earlierUpgrade.detect(cwd, pathState, VERSION_KEY, MANIFEST_KEY);
  if (!project && shared?.version !== '6.0.0') return null;
  return { project, global: shared?.version === '6.0.0' ? { version: shared.version, hash: shared.hash } : null };
}

function globalProjectFilter(selection, units) {
  const inventory = require('./global-inventory.json');
  const keeps = (h) => !selection.exclude.includes(h) && (!selection.only.length || selection.only.includes(h));
  const otherHarness = ['claude', 'codex', 'copilot', 'cursor'].some(keeps);
  const available = (unit) => unit && !unit.review &&
    !['unowned', 'missing', 'removed+missing', 'removed+edited', 'removed+unedited'].includes(unit.classification) &&
    (unit.classification === 'unedited' || Object.keys(unit.incoming || {}).every((name) => Object.hasOwn(unit.before || {}, name)));
  return (rel, name) => {
    const key = toKey(rel);
    if (name) return !(available(units[`commands/${name}`]) && available(units[`nitm/commands/${name.slice(5)}.md`]));
    if (key === '.opencode/opencode.jsonc') return false;
    const skill = /^\.agents\/skills\/([^/]+)\//.exec(key);
    if (skill && !otherHarness && inventory.skills.global.includes(skill[1]))
      return !available(units[`skills/${skill[1]}`]);
    const setting = /^\.opencode\/(agents|commands)\/([^/]+)\.md$/.exec(key);
    if (setting && inventory.settings.global[setting[1]].includes(setting[2]))
      return !available(units[`${setting[1]}/${setting[2]}.md`]);
    return true;
  };
}

function oldCommand(key, configKey = openCodeCommands.TEMPLATE_CONFIG) {
  for (const [pattern, tool, prefix, destination] of [
    [/^(?:\.opencode\/)?commands\/([a-z0-9-]+)\.md$/, 'OpenCode', '/nitm:', () => configKey],
    [/^\.claude\/commands\/([a-z0-9-]+)\.md$/, 'Claude Code', '/nitm:', (name) => `.claude/commands/nitm/${name}.md`],
    [/^\.cursor\/commands\/([a-z0-9-]+)\.md$/, 'Cursor', '/nitm-', (name) => `.cursor/commands/nitm-${name}.md`],
    [/^\.github\/prompts\/([a-z0-9-]+)\.prompt\.md$/, 'GitHub Copilot', '/nitm:', (name) => `.github/prompts/nitm-${name}.prompt.md`],
  ]) {
    const name = pattern.exec(key)?.[1];
    if (name) return { name, tool, newName: `${prefix}${name}`, newPath: destination(name) };
  }
}
function renamedCommand(key, layout, configKey = openCodeCommands.TEMPLATE_CONFIG) {
  const old = oldCommand(key, configKey);
  if (old && Object.hasOwn(openCodeCommands.entries('project', layout), `nitm:${old.name}`))
    return { newName: old.newName, newPath: old.newPath, ...(old.newPath === configKey ? { newEntry: `nitm:${old.name}` } : {}) };
}

function cmdGlobalProject(cwd, flags, command, migration = null) {
  if (migration?.global && !migration.project && !flags.mode) flags = { ...flags, mode: 'global' };
  if (!migration?.project?.keepMarker) assertNotDowngrade(cwd, packageVersion());
  const global = migration && !migration.global && flags.mode !== 'global'
    ? flags.env === 'opencode' ? globalPreflight(false) : require('./global.js')
    : globalPreflight();
  if (migration) skillIntegrity.assertIntact(PKG_ROOT);
  const pending = global.pendingProject();
  let engineApplied = false;
  const engineNow = () => {
    const engine = engineMod.resolveEngine();
    const installation = engineMod.installedPlan(engine, packageVersion(), cwd, flags.mode || (readConfigOrThrow(cwd) || {}).mode || 'project');
    const prior = pending && pending.context && pending.context.engine && pending.context.engine.installation;
    const expected = pending ? prior : (engineApplied && context.engine.installation);
    if (expected && installation && (pending || engineApplied)) {
      if (installation.action !== 'reuse' || installation.file !== expected.file || installation.sha256 !== expected.sha256)
        throw new Error('Reviewed engine installation changed; preview again.');
      installation.action = expected.action;
      if (expected.stage) installation.stage = expected.stage;
    }
    return { engine, installation };
  };
  const engineState = pending ? engineNow() : enginePreflight(cwd, flags);
  if (pending) {
    engineState.detail = wantsDetail(flags);
    if (engineState.detail && engineState.installation) info(installationLine(engineState.installation));
    else if (!engineState.detail && engineState.engine.status === 'verified') shortEngine(engineState.installation);
  }
  const roadmapNow = () => Object.fromEntries(ROADMAP_KEYS.map((k) => {
    const { dirs, ...state } = digestOf(pathState(cwd, k));
    return [k, state];
  }));
  const saved = readConfigOrThrow(cwd) || {};
  const targetMode = flags.mode || saved.mode || 'project';
  const switchingBack = targetMode === 'project';
  const globalPlan = migration ? (migration.global ? undefined : 'none') : switchingBack ? 'none' : undefined;
  const { selection } = resolveSelection(cwd, flags);
  const keeps = (h) => !selection.exclude.includes(h) && (!selection.only.length || selection.only.includes(h));
  if (!switchingBack && !keeps('opencode')) throw new Error('Global mode requires OpenCode in the saved harness scope.');
  if (command === 'patch') {
    assertCommandFlags('patch', flags);
    assertReviewOptions(flags);
  } else if (flags.skipPath) {
    throw new Error('--skip-path is only available for patch.');
  }
  const plugin = planSetupPlugin(cwd, flags, selection);
  const type = detectType(cwd, flags);
  const configState = pathState(cwd, CONFIG_KEY);
  const pendingConfig = pending && pending.project && pending.project.writes.find((w) => w.path === CONFIG_KEY);
  const priorMode = pendingConfig && configState.kind === 'file' && configState.sha256 === pendingConfig.after &&
    pending.context && pending.context.targetMode === targetMode ? pending.context.fromMode : (saved.mode || 'project');
  const context = {
    checkout: fs.realpathSync(cwd), command, type, env: flags.env || null,
    selection, fromMode: priorMode, targetMode, force: Boolean(flags.force), skipPaths: flags.skipPath || [], logic: logicIdentity(), version: packageVersion(),
    engine: engineDigest(engineState), roadmap: roadmapNow(),
    ...(migration ? { migration, jobs: pending?.context?.jobs || earlierUpgrade.openJobs(cwd, pathState) } : {}),
    ...(plugin ? { setupPlugin: plugin.token } : {}),
  };
  const options = { version: packageVersion(), globalPlan, legacy: migration?.global,
    commandFilter: (name) => selectionKeeps(`.opencode/commands/${name}.md`, selection),
    ...(plugin?.hosts.some((h) => h.id === 'opencode' && h.steps.some((s) => s.scope === 'global')) ?
      { commandConfigFallback: 'opencode.json' } : {}),
    ...(migration && pending ? { recoveryJobs: earlierUpgrade.openJobs(cwd, pathState) } : {}),
    ...(migration && !migration.global && globalPlan === 'none' ? { xdg: null } : {}), context, beforeWrite: () => {
    installEngine(engineState, Boolean(pending));
    engineApplied = true;
  }, contextCheck: () => ({
    ...context, logic: logicIdentity(), selection: resolveSelection(cwd, flags).selection,
    ...(plugin ? { setupPlugin: planSetupPlugin(cwd, flags, selection).token } : {}),
    engine: engineDigest(engineNow()), roadmap: roadmapNow(),
    ...(migration && !pending ? { jobs: earlierUpgrade.openJobs(cwd, pathState) } : {}),
    ...(migration?.global ? { migration: { ...migration, global: {
      version: global.legacyState(true)?.version, hash: global.legacyState(true)?.hash,
    } } } : {}),
  }) };
  const terminalData = (text) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const named = new Set();
  const namedInfo = (key, text) => { if (!named.has(key)) { named.add(key); info(terminalData(text)); } };
  const plainRelevance = (reason = '') => {
    const notes = {
      'no Playwright setup detected': "this project doesn't use Playwright",
      'no Prisma setup detected': "this project doesn't use Prisma",
      'no UI framework detected': 'no supported UI framework was found in this project',
      'no stack manifest found': "the toolkit couldn't tell whether this project has a UI",
      'a stack manifest could not be read': "the toolkit couldn't read this project's dependency files",
      'empty MCP template, no servers configured': "this file doesn't configure any MCP servers",
      'project tracker is none': "this project doesn't use an issue tracker",
    };
    const tracker = /^project tracker is (.+)$/.exec(reason);
    if (Object.hasOwn(notes, reason)) return notes[reason];
    if (tracker) return `this project uses ${tracker[1]} as its issue tracker`;
    if (reason.startsWith('tracker not detected;')) return "the toolkit couldn't identify this project's issue tracker";
    return '';
  };
  const reviewData = (plan) => {
    const receipt = plan.project?.writes.find((w) => w.path === earlierUpgrade.upgradeHandoff && !w.backupOnly);
    const report = receipt ? Buffer.from(receipt.bytes, 'base64').toString('utf8') : plan.project?.review?.printed;
    return report ? JSON.parse(report.split('\n```json\n')[1].split('\n```')[0]) : { files: [], skills: [] };
  };
  const showManaged = (text) => {
    const items = JSON.parse(text.slice(text.indexOf('\n') + 1));
    for (const item of items)
      namedInfo(item.path, `Managed skill kept: ${item.path} (${item.reason}).`);
    if (items.some((item) => earlierUpgrade.isSkillLink(item.reason)))
      namedInfo('old-skill-links', earlierUpgrade.skillLinkGuidance);
  };
  const finishReviewedSetup = (applied) => {
    printRestore(applied, flags);
    const current = { engine: engineDigest(engineNow()), roadmap: roadmapNow() };
    if (JSON.stringify(current.engine) !== JSON.stringify(context.engine) ||
        JSON.stringify(current.roadmap) !== JSON.stringify(context.roadmap))
      throw new Error('Engine or roadmap changed after review; setup stopped. Preview again.');
    const done = finishSetup(cwd, engineState, false, command === 'install');
    const ready = !process.exitCode || (command === 'install' && roadmapConflict(done.roadmap));
    const registered = applySetupPlugin(cwd, plugin, new Map((applied.project?.writes || []).filter((w) => w.after).map((w) => [w.path, w.after])),
      new Map(applied.writes.filter((w) => w.commands && w.after).map((w) => [path.join(applied.root, w.path), w.after])));
    if (migration && reviewData(applied).skills.length) {
      const list = applied.project?.review?.printed ? 'the list printed above' : earlierUpgrade.upgradeHandoff;
      info(`Your agent can offer shorter versions for review: read and follow the packaged .claude/prompt-snippets/bootstrap-skill-compression.md; the list is ${list}.`);
    }
    const projectWrites = (applied.project?.writes || []).filter((w) => !w.backupOnly);
    const wrote = Boolean(projectWrites.length || applied.writes.length || done.roadmap.wrote.length || registered?.changed ||
      (engineApplied && needsInstall(engineState)));
    if (command === 'patch' && !nothingToApply) printPatchOutcome(done, flags, wrote);
    if (ready) {
      printClosing(cwd, flags, { from, wrote, selection, roadmap: done.roadmap, always: guide,
        restart: toRestart(Boolean(applied.writes.length) || touchesOpencode(projectWrites.map((w) => w.path)), registered),
        settled: pluginSettled(registered, flags) });
    }
    return done;
  };
  if (plugin) describePlugin(cwd, plugin);
  const guide = guided.guided(flags);
  const marker = priorVersion(cwd);
  const from = migration?.project && marker === null ? '' : marker;
  // Null means the user said no. In a terminal the one question covers the whole reviewed transaction.
  let nothingToApply = false;
  const reviewedToken = (preview, summary) => {
    // --apply takes the plan as it stands, without showing it first.
    if (flags.apply) return flags.expect ?? preview.token;
    if (!guide) return flags.expect;
    info(summary);
    const dry = finishSetup(cwd, engineState, true, command === 'install');
    nothingToApply = !global.changesAnything(preview) && !plugin?.needsReview && !dry.statistics && !dry.roadmap.wrote.length && !needsInstall(engineState);
    if (nothingToApply) info(`Nothing to change: already at ${packageVersion()}.`);
    else if (!guided.yes('Apply these changes?')) {
      info('Nothing was changed.');
      process.exitCode = 0;
      return null;
    }
    return preview.token;
  };
  let writes, commandEdit, projectFacts;
  const describeMigration = (plan, previewing) => {
    const renames = new Map(), merges = new Map(), updated = [], added = [], removed = [], removedCommands = new Map();
    const targets = { debugger: 'systematic-debugging', 'requesting-code-review': 'code-review' };
    const line = (text) => console.log(`    ${terminalData(text)}`);
    const label = (scope, key) => scope === 'Project' && !plan.writes.length ? key : `${scope} ${key}`;
    const finalBytes = (root, key, change) => {
      if (change) return change.after === null ? null : Buffer.from(change.bytes, 'base64');
      try { return pathState(root, key).buf || null; } catch (_) { return null; }
    };
    const commandEntries = (buf) => {
      try { return openCodeCommands.values(buf?.toString('utf8') || '{}'); } catch (_) { return {}; }
    };
    const hasEntry = (entries, name) => /^\{/.test(entries[name] || '');
    let facts = projectFacts;
    if (!facts) try { facts = relevance.detectProject(cwd, relevance.readRetired(cwd)); } catch (_) { /* No relevance evidence. */ }
    const heading = (kind, items, noun, note = '') => {
      if (items) info(`${kind} (${items} ${noun}${items === 1 ? '' : 's'})${note ? ` — ${note}` : ':'}`);
    };
    const list = (items) => {
      if (flags.verbose || items.length <= 6) {
        for (const item of items) line(label(item.scope, item.path));
      } else {
        const folders = new Map();
        for (const { scope, path: key } of items) {
          const parts = key.split('/');
          const folder = parts.length === 1 ? '(root)' : parts.slice(0, parts[0].startsWith('.') ? Math.min(2, parts.length - 1) : 1).join('/');
          const name = label(scope, folder);
          folders.set(name, (folders.get(name) || 0) + 1);
        }
        for (const [folder, count] of folders) line(`${folder}: ${count}`);
      }
    };
    const fileGroup = (kind, items, note) => {
      heading(kind, items.length, 'file', note);
      list(items);
      for (const { scope, path, commands } of items) if (commands) {
        const counts = { adds: 0, updates: 0, removes: 0 };
        for (const change of Object.values(commands)) counts[change.before === null ? 'adds' : change.after === null ? 'removes' : 'updates']++;
        const changes = Object.entries(counts).filter(([, n]) => n).map(([action, n]) => `${action} ${n}`);
        if (changes.length) line(label(scope, `OpenCode config ${changes.join(', ')} /nitm: commands ${counts.adds === 0 ? 'in' : 'to'} ${path}; your other settings stay.`));
      }
    };
    for (const [scope, root, writes, config] of [
      ['Project', cwd, plan.project?.writes || [], commandEdit?.key],
      ['Global', plan.root, plan.writes, plan.config?.key],
    ]) {
      const entries = writes.filter((w) => !w.backupOnly);
      if (!entries.length) continue;
      const changes = new Map(entries.map((w) => [w.path, w]));
      const final = (key) => finalBytes(root, key, changes.get(key));
      const configs = scope === 'Project' ? openCodeCommands.PROJECT_CONFIGS : openCodeCommands.GLOBAL_CONFIGS;
      const configKey = config || entries.find((w) => w.commands)?.path || configs.find((key) => final(key)) || configs[0];
      const commands = commandEntries(final(configKey));
      const absorbed = new Set();
      for (const { path: key } of entries.filter((w) => w.after === null)) {
        const old = oldCommand(key, configKey);
        const replacement = renamedCommand(key, type, configKey);
        const name = replacement?.newName.slice(6);
        const destination = replacement?.newEntry ? hasEntry(commands, replacement.newEntry) &&
          (scope === 'Project' || final(`nitm/commands/${name}.md`)) : replacement && final(replacement.newPath);
        if (destination) {
          const row = renames.get(name) || { forms: new Map(), files: [] };
          renames.set(name, row);
          if (!row.forms.has(replacement.newName)) row.forms.set(replacement.newName, new Set());
          row.forms.get(replacement.newName).add(old.tool);
          if (scope === 'Project' && final(`.codex/skills/nitm-${name}/SKILL.md`))
            row.forms.set(`$nitm-${name}`, new Set(['Codex']));
          row.files.push(label(scope, `${key} → ${replacement.newPath}${replacement.newEntry ? ` (${replacement.newEntry})` : ''}`));
          if (!replacement.newEntry) absorbed.add(replacement.newPath);
          continue;
        }
        const skill = /^((?:\.agents\/)?skills\/)(debugger|requesting-code-review)\//.exec(key);
        const target = skill && `${skill[1]}${targets[skill[2]]}/SKILL.md`;
        if (target && changes.get(`${skill[1]}${skill[2]}/SKILL.md`)?.after === null && final(target)) {
          const files = merges.get(skill[2]) || [];
          merges.set(skill[2], files);
          files.push(label(scope, `${key} → ${target}`));
          absorbed.add(target);
          continue;
        }
        const relevant = scope === 'Project' && facts ? plainRelevance(relevance.relevanceOf(key, facts).reason) : '';
        const reason = /\/factory\/bundled\//.test(key) ? 'Factory no longer needs a copy'
          : relevant || (/(?:^|\/)ponytail-(?:gain|help)(?:[./]|$)/.test(key) ? 'retired in 7.0.0'
            : /(?:^|\/)skills\/(?:systematic-debugging|writing-skills)\/(?!SKILL\.md$)/.test(key) ? 'example or background file, no longer shipped'
            : /\/deployment\.(?:instructions\.)?md$/.test(key) && final('DEPLOY.md') ? 'deployment guidance now uses DEPLOY.md'
            : 'no longer shipped');
        if (old) {
          const row = removedCommands.get(old.name) || { reason, tools: new Set(), files: [] };
          row.tools.add(old.tool);
          row.files.push(label(scope, key));
          removedCommands.set(old.name, row);
        } else removed.push({ reason, text: label(scope, key) });
      }
      for (const w of entries) if (w.after !== null && !absorbed.has(w.path))
        (w.before === null ? added : updated).push({ scope, ...w });
    }
    const { files, skills } = reviewData(plan);
    const managed = plan.project?.review?.managed;
    const plain = [...new Map([...files, ...skills.flatMap((skill) => skill.files || [])].map((file) => [file.path, file])).values()];
    const separatelyManaged = managed ? JSON.parse(managed.slice(managed.indexOf('\n') + 1)).filter(({ path }) =>
      !plain.some((file) => file.path === path)) : [];
    const keeps = [...plain, ...separatelyManaged];
    heading('Renamed', renames.size, 'command', previewing ? 'These commands will be renamed.' : 'These commands were renamed.');
    for (const [name, { forms, files }] of [...renames].sort(([a], [b]) => a.localeCompare(b))) {
      const variants = [...forms].sort(([a], [b]) => {
        const order = (form) => form.startsWith('/nitm:') ? 0 : form.startsWith('/nitm-') ? 1 : 2;
        return order(a) - order(b);
      });
      line(`/${name} → ${variants.map(([form, tools]) => `${form} (${[...tools].sort().join(', ')})`).join(', ')}`);
      if (flags.verbose) files.forEach(line);
    }
    heading('Merged', merges.size, 'skill');
    for (const [name, files] of merges) {
      line(`${name} → ${targets[name]}`);
      if (flags.verbose) files.forEach(line);
    }
    const versions = [...new Set([migration.project?.version, migration.global?.version].filter(Boolean))];
    const version = versions.length && !versions.includes('unknown') ? `${versions.join(' / ')} → ${packageVersion()}` : `to ${packageVersion()}`;
    fileGroup(`Updated ${version}`, updated, 'Toolkit files you never changed get the new version.');
    fileGroup('Added', added);
    const removalCount = removed.length + removedCommands.size;
    heading('Removed', removalCount, 'item', 'Only files you never changed are removed.');
    const removalGroups = new Map();
    for (const { reason, text, files } of [...removed, ...[...removedCommands].map(([name, row]) =>
      ({ ...row, text: `/${name} (${[...row.tools].sort().join(', ')})` }))]) {
      if (!removalGroups.has(reason)) removalGroups.set(reason, []);
      removalGroups.get(reason).push(text, ...(flags.verbose && files ? files.map((file) => `  ${file}`) : []));
    }
    for (const [reason, entries] of removalGroups) {
      line(`${reason}:`);
      for (const entry of entries) line(`  ${entry}`);
    }
    const hint = plan.project?.review?.printed
      ? 'Bootstrap can review the files listed here; the existing .nitm/UPGRADE-REVIEW.md stays unchanged.'
      : 'Bootstrap goes through the review in .nitm/UPGRADE-REVIEW.md.';
    heading('Kept', keeps.length, 'file', `Nothing in these files changes now. ${hint}`);
    const alongside = new Set(), present = new Set(), keptCommands = new Set();
    for (const file of files.filter((file) => file.newName)) {
      const globalPath = '~/.config/opencode/';
      const inGlobal = file.path.startsWith(globalPath);
      const key = inGlobal ? file.path.slice(globalPath.length) : file.path;
      const next = inGlobal ? file.newPath.slice(globalPath.length) : file.newPath;
      const root = inGlobal ? plan.root : cwd;
      const edit = (inGlobal ? plan.writes : plan.project?.writes || []).find((w) => w.path === next && !w.backupOnly);
      const after = finalBytes(root, next, edit);
      if (file.newEntry ? !hasEntry(commandEntries(after), file.newEntry) : !after) continue;
      present.add(file.path);
      const entry = file.newEntry && edit?.commands?.[file.newEntry];
      if (!(file.newEntry ? entry?.before === null && entry.after !== null : edit?.before === null)) continue;
      let st;
      try { st = pathState(root, key); } catch (_) { continue; }
      const known = earlier.files[inGlobal ? `global:${key}` : key];
      if (st.kind === 'file' && known && !known.includes(st.sha256) && !known.includes(crlfDigest(st.buf))) {
        alongside.add(file.path);
        keptCommands.add(`/${file.newName.slice(6)} (you changed it) stays; the new ${file.newName} is added next to it.`);
      }
    }
    const details = (file) => {
      const missing = plainRelevance(file.newNotInstalled);
      const note = alongside.has(file.path) ? ''
        : present.has(file.path) ? ` (replacement ${file.newName} is available)`
        : missing ? ` (new command ${file.newName} not installed: ${missing})` : '';
      return `${file.path}${note}${file.reason ? ` (${file.reason})` : ''}`;
    };
    keptCommands.forEach(line);
    if (flags.verbose || plain.length <= 6) {
      for (const file of files) if (!file.reason) line(details(file));
      for (const skill of skills) {
        const companions = (skill.files || []).filter((file) => file.path !== skill.path);
        line(`Kept ${skill.kind} skill: ${skill.path} (${skill.bytes} bytes; ${companions.length} companion file(s)).`);
        if (flags.verbose) companions.forEach((file) => line(details(file)));
      }
    } else {
      list(plain.map((file) => ({ scope: file.path.startsWith('~/') ? 'Global' : 'Project', path: file.path.replace(/^~\/\.config\/opencode\//, '') })));
      for (const file of files.filter((file) => file.newNotInstalled)) line(details(file));
    }
    if (managed) showManaged(managed);
    const counts = { renamed: renames.size, merged: merges.size, updated: updated.length, added: added.length,
      removed: removalCount, kept: keeps.length };
    return `Upgrade totals: ${Object.values(counts).reduce((sum, n) => sum + n, 0)} items (${Object.entries(counts).map(([key, n]) => `${n} ${key}`).join(', ')}).`;
  };
  const describeTransaction = (plan, previewing) => {
    if (migration) {
      const summary = describeMigration(plan, previewing);
      for (const note of plan.config?.notices || []) info(`Global ${plan.config.key}: ${note}`);
      printKeptAgents(cwd, { ...flags, dryRun: previewing }, selection, plan.project?.writes);
      if (plan.globalPlan !== 'none') info(`Global state: ${path.join(plan.dir, 'state.json')}`);
      return summary;
    }
    const summarize = (entries) => {
      entries = entries.filter((w) => !w.backupOnly);
      const kinds = { add: 0, replace: 0, remove: 0 }, folders = {};
      for (const w of entries) {
        kinds[w.after === null ? 'remove' : w.before === null ? 'add' : 'replace']++;
        const folder = w.path.includes('/') ? w.path.split('/')[0] : '(root)';
        folders[folder] = (folders[folder] || 0) + 1;
      }
      return `${entries.length} (${kinds.add} add, ${kinds.replace} replace, ${kinds.remove} remove); folders: ${Object.entries(folders).map(([k, n]) => `${terminalData(k)} ${n}`).join(', ') || 'none'}`;
    };
    const summary = `Project writes: ${summarize(plan.project?.writes || [])}; global writes: ${summarize(plan.writes)}.${flags.verbose ? '' : ' --verbose lists every file.'}`;
    for (const [scope, entries] of [['Project', plan.project?.writes || []], ['Global', plan.writes]]) {
      for (const w of entries) if (!w.backupOnly && (flags.verbose || w.after === null || w.path === MANIFEST_KEY ||
          (w.commands && w.before === null)))
        info(`${scope} ${w.after === null ? 'remove' : w.before === null ? 'add' : 'replace'}: ${terminalData(w.path)}`);
      for (const w of entries) if (w.commands) for (const [name, change] of Object.entries(w.commands))
        info(`${scope} ${w.path}: ${change.after === null ? 'remove' : change.before === null ? 'add' : 'update'} ${name}`);
    }
    for (const note of plan.config?.notices || []) info(`Global ${plan.config.key}: ${note}`);
    printKeptAgents(cwd, flags, selection, plan.project?.writes);
    if (plan.globalPlan !== 'none') info(`Global state: ${path.join(plan.dir, 'state.json')}`);
    return summary;
  };
  if (migration) {
    if (migration.global) {
      info(`Old global state stays at ${global.legacyState(true)?.dir}.`);
    }
    info(`Earlier toolkit upgrade${flags.dryRun ? ' preview (nothing has been written)' : ''}. Restorable backups are kept until you delete them.`);
    if (!earlierAvailable) warn('Earlier template history is missing or unreadable; old files cannot be identified reliably and will be kept for review.');
    if (migration.project?.keepMarker) info(`${VERSION_KEY} could not be read safely and will be kept.`);
    else if (migration.project) {
      const marker = pathState(cwd, VERSION_KEY);
      if (marker.kind === 'file' && !VERSION_RE.test(marker.buf.toString('utf8').trim()))
        info(`${VERSION_KEY}: nonstandard marker notes will be in the backup for review.`);
    }
    const jobsDir = path.join(cwd, 'factory/jobs');
    let hasJobs = false;
    try {
      const own = require('./project-path.js').ownPaths(cwd);
      if (own('factory/jobs')) hasJobs = fs.readdirSync(jobsDir, { withFileTypes: true }).some((entry) =>
        entry.isDirectory() && own(`factory/jobs/${entry.name}/job.json`) &&
        pathState(cwd, `factory/jobs/${entry.name}/job.json`).kind !== 'missing');
    } catch (e) { if (!['ENOENT', 'ENOTDIR'].includes(e.code)) throw e; }
    if (hasJobs) info('Old Factory jobs stay in factory/jobs/ (archived jobs stay in factory/archive/).');
    (options.recoveryJobs || context.jobs).forEach((job) => info(`Open or unverified Factory job: ${job}`));
  }
  const preliminary = global.preview(options);
  if (preliminary.operation === 'recovery') {
    if (!migration || migration.global) info('This change affects every OpenCode project of this user.');
    const summary = !migration || flags.dryRun || guided.guided(flags) ? describeTransaction(preliminary, true) : null;
    if (flags.dryRun) {
      if (flags.expect !== undefined) throw new Error('--expect cannot be combined with --dry-run.');
      info(`Review token: ${preliminary.token}`);
      info(summary);
      const done = finishSetup(cwd, engineState, true, command === 'install');
      if (command === 'patch') printPatchOutcome(done, flags);
      return preliminary;
    }
    const expect = reviewedToken(preliminary, `An interrupted global change will be recovered first. ${summary}`);
    if (expect === null) return preliminary;
    if (guide) assertStillReviewed(flags, preliminary.token, (dry) => cmdGlobalProject(cwd, dry, command, migration));
    const applied = global.apply({ ...options, expect, projectStep: applyGlobalProject });
    if (migration) info(describeTransaction(applied, false));
    finishReviewedSetup(applied);
    return applied;
  }
  const reportedUnits = globalPlan === 'none' && (!migration || !switchingBack)
    ? global.preview({ ...options, globalPlan: undefined, readUnits: true }).units : preliminary.units;
  const keptFiles = [];
  const availableAfterUpdate = Object.fromEntries(Object.entries(reportedUnits).map(([key, unit]) =>
    [key, unit.classification === 'missing' || unit.classification === 'new'
      ? { ...unit, classification: 'unedited' } : unit]));
  for (const [key, unit] of Object.entries(reportedUnits)) {
    if (unit.kind === 'command') continue;
    if (migration?.global && (unit.review || ['edited-no-incoming', 'removed+edited', 'unowned'].includes(unit.classification))) {
      for (const file of Object.keys(unit.before)) {
        const relative = file ? `${key}/${file}` : key, root = global.locations().root;
        const record = earlierUpgrade.keptFile(relative, migration.global.version, Object.hasOwn(unit.incoming, file), root);
        const replacement = renamedCommand(relative, type, earlierUpgrade.homePath(path.join(root, preliminary.config?.key || 'opencode.jsonc')));
        if (replacement) Object.assign(record, replacement);
        keptFiles.push(record);
      }
    } else if (!migration?.global) {
      if (unit.review) info(`Global ${key}: held for review; use global resolve after approval.`);
      else if (['edited-no-incoming', 'removed+edited'].includes(unit.classification)) info(`Global ${key}: customized; kept.`);
    }
  }
  reportGlobalExclusions(cwd, selection, reportedUnits, !switchingBack);
  if (!migration || saved.denyRules?.length)
    info(`Existing toolkit-added deny rules stay unchanged: ${JSON.stringify(saved.denyRules || [])}.`);
  const projectFilter = switchingBack ? undefined : globalProjectFilter(selection, availableAfterUpdate);
  if (migration && !migration.project) writes = [];
  else if (command === 'patch' || switchingBack || fs.existsSync(path.join(cwd, CONFIG_KEY))) {
    const review = buildPatchReview(cwd, { ...flags, projectFilter, migrating: !!migration, keepMarker: migration?.project?.keepMarker }, type, engineState, plugin);
    projectFacts = review.facts;
    if (review.conflicts.length) throw new Error('Project conflicts block the global transaction.');
    review.pluginNotes.forEach((note) => info(note));
    writes = review.writes.filter((w) => w.path !== CONFIG_KEY);
    commandEdit = review.plan.find((e) => e.commandEdit && !['skipped', 'retired'].includes(e.action))?.commandEdit;
    for (const entry of review.plan) {
      if (entry.commandEdit && entry.action !== 'retired' && entry.action !== 'skipped')
        for (const note of openCodeCommands.notice(entry.commandEdit)) info(`Project ${entry.rel}: ${note}`);
      if (entry.action === 'review' && !migration)
        namedInfo(entry.rel, `Project ${entry.rel}: review required (${entry.reason})${/\/skills\/[^/]+\/SKILL\.md$/.test(`/${entry.rel}`) && entry.snap.buf ? `; ${entry.snap.buf.length} bytes` : ''}.`);
      if (entry.action === 'skip' && !entry.same) namedInfo(entry.rel, `Project ${entry.rel}: customized or unowned; kept.`);
    }
    if (migration) {
      for (const e of review.plan.filter((entry) => entry.action === 'review' && entry.snap.kind === 'file'))
        keptFiles.push(earlierUpgrade.keptFile(e.rel, migration.project.version, true));
      if (review.handoff.decision === 'keep') {
        const before = review.handoff.before;
        keptFiles.push(earlierUpgrade.keptFile(HANDOFF_KEY, migration.project.version, true));
        writes.push({ path: HANDOFF_KEY, content: before.buf, sha256: before.sha256, mode: null, reviewed: before, backupOnly: true });
      }
      const current = new Set(['repo', 'monorepo'].flatMap((layout) => templateFiles(layout).map((rel) => toKey(installName(rel)))));
      // Config containers stay where the operator put them, even when their entire old content was shipped.
      for (const key of openCodeCommands.PROJECT_CONFIGS) current.add(key);
      const retired = relevance.readRetired(cwd).entries;
      const scope = new Set(scopeFiles(Object.keys(earlier.files), flags.env).filter((key) => selectionKeeps(key, selection)));
      const { removals, kept } = earlierUpgrade.obsolete(cwd, current, earlier.files, pathState,
        (key) => !scope.has(key) || (flags.skipPath || []).some((s) => matchesSkip(key, s)) || relevance.retiredFor(key, retired));
      for (const key of kept) {
        const record = earlierUpgrade.keptFile(key, migration.project.version, false);
        const replacement = renamedCommand(key, type, commandEdit?.key);
        if (replacement) {
          Object.assign(record, replacement);
          const relevant = relevance.relevanceOf(key, review.facts);
          const planned = replacement.newEntry
            ? Object.hasOwn(commandEdit?.incoming || {}, replacement.newEntry) && !commandEdit.problem
            : review.plan.some((e) => e.rel === replacement.newPath && (e.snap.kind === 'file' || e.action === 'add'));
          if (!planned && relevant.status === 'irrelevant') record.newNotInstalled = relevant.reason;
        }
        keptFiles.push(record);
      }
      writes.unshift(...removals);
      if (review.handoff.decision === 'keep')
        namedInfo(HANDOFF_KEY, `${HANDOFF_KEY}: unknown or customized; kept and included in the upgrade backup.`);
      else info(`${HANDOFF_KEY}: ${HANDOFF_TEXT[review.handoff.decision]}.`);
    }
  } else {
    const files = { ...manifestOf(pathState(cwd, MANIFEST_KEY)) };
    const facts = relevance.detectProject(cwd, relevance.readRetired(cwd));
    const plan = planFiles(type, cwd, { mode: 'install', force: true, env: flags.env, selection, projectFilter })
      .map((e) => e.action === 'overwrite' ? guardLinks(patchEntry({ ...e, facts })) : e);
    commandEdit = plan.find((e) => e.commandEdit && e.action !== 'retired')?.commandEdit;
    if (plan.some((e) => e.action === 'conflict')) throw new Error('Project conflicts block the global transaction.');
    for (const e of plan) if (e.action === 'review') info(`Project ${e.key}: review required (${e.reason}).`);
    for (const e of plan) if (e.commandEdit && e.action !== 'retired')
      for (const note of openCodeCommands.notice(e.commandEdit)) info(`Project ${e.key}: ${note}`);
    writes = plan.filter((e) => ['add', 'overwrite', 'update'].includes(e.action)).map((e) => ({
      path: e.key, content: e.write || e.buf, sha256: e.write ? sha256(e.write) : e.hash, mode: e.mode, reviewed: e.snap,
      ...(e.commandEdit ? { commands: e.commandEdit.changes } : {}),
    }));
    for (const e of plan) if (!e.commandEdit && (['add', 'overwrite', 'update'].includes(e.action) || (e.action === 'skip' && e.same))) files[e.key] = e.hash;
    const handoff = handoffPlan(type, flags.env, { snap: makeSnapshot(cwd), skipped: false });
    if (handoff.decision === 'conflict') throw new Error('Unsafe project handoff.');
    if (handoff.decision === 'keep') info(`Project ${HANDOFF_KEY}: review required (customized or unowned; kept).`);
    if (handoff.record) files[HANDOFF_KEY] = handoff.release;
    const manifestState = pathState(cwd, MANIFEST_KEY);
    const harnesses = chosenHarnesses(manifestState, flags.env, selection);
    const previous = manifestState.kind === 'file' ? strictJson(manifestState.buf.toString('utf8')) : undefined;
    const metadata = [[MANIFEST_KEY, Buffer.from(manifestText(files, harnesses, previous))], [VERSION_KEY, Buffer.from(packageVersion() + '\n')]];
    if (handoff.write) metadata.unshift([HANDOFF_KEY, Buffer.from(handoff.content)]);
    for (const [key, bytes] of metadata) {
      const st = pathState(cwd, key);
      if (st.kind === 'unsafe' || (st.kind === 'file' && st.nlink > 1)) throw new Error(`Unsafe project metadata: ${key}`);
      if (st.kind !== 'file' || !st.buf.equals(bytes)) writes.push({ path: key, content: bytes, sha256: sha256(bytes), mode: null, reviewed: st });
    }
  }
  if (!switchingBack && (saved.mode || 'project') === 'project') {
    const candidates = planFiles(type, cwd, { mode: 'patch', env: flags.env, selection });
    const clean = (e) => e.snap.kind === 'file' && e.snap.nlink === 1 && isShippedTemplate(e.key, e.snap.sha256);
    const own = require('./project-path.js').ownPaths(fs.realpathSync(cwd));
    const unsafeSkills = new Set();
    const skips = flags.skipPath || [];
    for (const e of candidates) {
      const match = /^\.agents\/skills\/([^/]+)\//.exec(e.key);
      if (match && (!own(e.key) || !clean(e) ||
          skips.some((s) => matchesSkip(e.key, s)) || ['retired', 'irrelevant', 'review', 'conflict'].includes(e.action)))
        unsafeSkills.add(match[1]);
    }
    const known = new Set(candidates.map((e) => e.key));
    for (const name of require('./global-inventory.json').skills.global) {
      const base = `.agents/skills/${name}`;
      const walk = (dir, key) => {
        if (!fs.existsSync(dir)) return;
        if (!own(key)) { unsafeSkills.add(name); return; }
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const child = `${key}/${entry.name}`;
          if (entry.isDirectory()) walk(path.join(dir, entry.name), child);
          else if (!entry.isFile() || !known.has(child)) unsafeSkills.add(name);
        }
      };
      const root = path.join(cwd, base);
      if (fs.existsSync(root) && fs.lstatSync(root).isDirectory()) walk(root, base);
    }
    for (const e of candidates) {
      const skill = /^\.agents\/skills\/([^/]+)\//.exec(e.key);
      const setting = /^\.opencode\/(agents|commands)\/([^/]+)\.md$/.exec(e.key);
      const inventory = require('./global-inventory.json');
      if (!(skill && inventory.skills.global.includes(skill[1])) &&
          !(setting && inventory.settings.global[setting[1]].includes(setting[2]))) continue;
      if (!own(e.key)) {
        info(`Keep project copy ${e.key}: nested repository, mount, or otherwise not owned by this project.`);
        continue;
      }
      if (skips.some((s) => matchesSkip(e.key, s))) {
        info(`Keep skipped project copy: ${e.key}`);
        continue;
      }
      if (projectFilter(e.rel)) {
        if (/^\.agents\/skills\/|^\.opencode\/(agents|commands)\//.test(e.key) && e.snap.kind === 'file')
          info(`Keep project copy ${e.key}: another harness needs it or the global counterpart is unavailable or held.`);
        continue;
      }
      if (clean(e) && (!skill || !unsafeSkills.has(skill[1]))) {
        writes.push({ path: e.key, content: null, sha256: null, mode: null, reviewed: e.snap });
        info(`Remove clean project copy after backup: ${e.key}`);
      } else if (e.snap.kind === 'file') info(`Keep customized or unowned project copy: ${e.key}`);
    }
  }
  const written = new Set(writes.filter((w) => w.sha256 !== null).map((w) => w.path));
  const required = planFiles(type, cwd, { mode: 'patch', env: flags.env, selection });
  const globalFilter = globalProjectFilter(selection, availableAfterUpdate);
  for (const entry of migration && !migration.project ? [] : required) {
    if (entry.action === 'add' && entry.snap.kind === 'missing' && !written.has(entry.key) &&
        (switchingBack || globalFilter(entry.rel))) {
      throw new Error(`Needed content ${entry.key} would be absent; nothing was written.`);
    }
  }
  if (switchingBack && !migration?.global) info('Global content stays in place; no global content is copied or removed.');
  const config = Buffer.from(configText(selection, { ...saved, mode: targetMode }));
  const configBefore = pathState(cwd, CONFIG_KEY);
  if (configBefore.kind === 'unsafe' || (configBefore.kind === 'file' && configBefore.nlink > 1)) throw new Error('Unsafe project config.');
  if ((!migration || migration.project) && (configBefore.kind !== 'file' || !configBefore.buf.equals(config))) writes.push({ path: CONFIG_KEY, content: config, sha256: sha256(config), mode: null, reviewed: configBefore });
  const reviewOutput = {};
  if (migration) {
    const current = new Set(templateFiles(type).map((file) => toKey(installName(file))));
    const known = new Set([...Object.keys(earlier.files), ...current].flatMap((key) => {
      const match = /(?:^|[:/])skills\/([^/]+)\//.exec(key);
      return match ? [match[1]] : [];
    }));
    const scopes = [
      ...(migration.project ? [{ root: cwd, bases: ['.agents/skills', '.claude/skills', '.opencode/skills'],
        linkedBases: ['.cursor/skills', '.github/skills'],
        known, writes, current: (key) => current.has(key), version: migration.project.version }] : []),
      ...(migration.global ? [{ root: global.locations().root, bases: ['skills'], known, writes: preliminary.writes,
        current: (key) => { const [, name, ...file] = key.split('/'); return Object.hasOwn(preliminary.units[`skills/${name}`]?.incoming || {}, file.join('/')); },
        global: true, version: migration.global.version }] : []),
    ];
    const key = earlierUpgrade.upgradeHandoff, before = pathState(cwd, key);
    const { report: keptReport, managedText } = earlierUpgrade.handoff(keptFiles, earlierUpgrade.skillsToShorten(scopes, pathState, isShippedTemplate));
    const undo = writes.some((w) => w.commands) || preliminary.writes.some((w) => w.commands);
    let report = keptReport || (undo && migration.project ? '# Earlier toolkit upgrade review\n\n```json\n{"files":[],"skills":[]}\n```\n' : null);
    if (report) {
      reviewOutput.backupId = sha256Text(canonicalJson({ preview: preliminary.token, report, before: digestOf(before),
        writes: writes.map((w) => [w.path, w.sha256, w.mode, digestOf(w.reviewed)]) }));
      const backup = terminalData(earlierUpgrade.homePath(global.receiptBackup(preliminary.dir, reviewOutput.backupId)));
      report += `\nBackup directory: ${backup}\n\nSee \`restore.json\` in this directory to restore the files.`;
      if (undo) report += ` For OpenCode command changes, run \`${global.undoConfigCommand}\` using the backup directory above, then repeat with \`--expect <token>\`.`;
      if (keptFiles.some((file) => file.newName)) report += "\n\nFor a customized old command, carry the user's changes to `newPath` (to `newEntry` in that config when present), then remove the old command, only with the user's approval. If the new command is not installed, leave the old command alone unless the user asks to add the new one.\n";
      else report += '\n';
    }
    if (managedText) reviewOutput.managed = managedText;
    if (before.kind !== 'missing') {
      info(`Existing ${key} was kept.`);
      if (report) reviewOutput.printed = report;
    } else if (report) {
      const content = Buffer.from(report);
      const version = writes.findIndex((w) => w.path === VERSION_KEY);
      writes.splice(version < 0 ? writes.length : version, 0, { path: key, content, sha256: sha256(content), mode: 0o600, reviewed: before });
    }
  }
  options.project = projectTransaction(cwd, writes, Object.keys(reviewOutput).length ? reviewOutput : null, commandEdit);
  const plan = global.preview(options);
  const summary = !migration || flags.dryRun || guide ? describeTransaction(plan, true) : null;
  if (!migration || migration.global) info('This change affects every OpenCode project of this user.');
  if (flags.dryRun) {
    if (flags.expect !== undefined) throw new Error('--expect cannot be combined with --dry-run.');
    info(summary);
    if (!migration) info(`Review token: ${plan.token}`);
    const done = finishSetup(cwd, engineState, true, command === 'install');
    if (migration) info(`Review token: ${plan.token}`);
    if (command === 'patch') printPatchOutcome(done, flags);
    else if (roadmapConflict(done.roadmap)) warn('Preview exit 1: resolve the roadmap conflict above. Nothing was written.');
    if (migration && !process.exitCode && !roadmapConflict(done.roadmap))
      info('Review the changes, then rerun the same command with --expect <token> instead of --dry-run. Use --verbose to see every file.');
    return plan;
  }
  const expect = reviewedToken(plan, summary);
  if (expect === null) return plan;
  if (guide) assertStillReviewed(flags, plan.token, (dry) => cmdGlobalProject(cwd, dry, command, migration));
  const applied = global.apply({ ...options, expect, projectStep: applyGlobalProject });
  if (migration) info(guide ? summary : describeTransaction(applied, false));
  finishReviewedSetup(applied);
  return applied;
}

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Everything after `--` is passed through untouched (engine run).
    if (a === '--') { flags._.push(...argv.slice(i)); break; }
    if (a === '--monorepo') flags.monorepo = true;
    else if (a === '--repo') flags.repo = true;
    else if (a === '--force' || a === '-f') flags.force = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--verbose') flags.verbose = true;
    else if (a === '--yes') flags.yes = true;
    else if (a === '--apply' || a === '-y') flags.apply = true;
    else if (a === '--undo') flags.undo = true;
    else if (a === '--abandoned') flags.abandoned = true;
    else if (a === '--accept-unconfirmed') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} requires the path the refusal named`);
      if (flags.acceptUnconfirmed !== undefined && flags.acceptUnconfirmed !== v) throw new Error(`${a} was given two different paths; accept one at a time`);
      flags.acceptUnconfirmed = v;
    }
    else if (a === '--global-update') flags.globalUpdate = true;
    else if (a === '--keep-mine') flags.keepMine = true;
    else if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--setup-plugin' || a.startsWith('--setup-plugin=')) {
      const v = a === '--setup-plugin' ? argv[++i] : a.slice('--setup-plugin='.length);
      if (!setupPlugin.CHOICES.includes(v)) throw new Error(`--setup-plugin must be one of ${setupPlugin.CHOICES.join(', ')}.`);
      flags.setupPlugin = v;
    } else if (a === '--dir' || a === '--interval' || a === '--version' || a === '--mode' || a === '--merge' || a === '--dest') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} requires a value`);
      flags[a.slice(2)] = v;
    } else if (a.startsWith('--dir=') || a.startsWith('--interval=') || a.startsWith('--version=') || a.startsWith('--mode=') || a.startsWith('--merge=') || a.startsWith('--dest=')) {
      const eq = a.indexOf('=');
      const v = a.slice(eq + 1);
      if (!v) throw new Error(`${a.slice(0, eq)}= requires a value`);
      flags[a.slice(2, eq)] = v;
    } else if (a === '--exclude' || a === '--only') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} requires a value (e.g. ${a} factory,prisma)`);
      flags[a.slice(2)] = splitGroups(v);
    } else if (a.startsWith('--exclude=') || a.startsWith('--only=')) {
      const eq = a.indexOf('=');
      flags[a.slice(2, eq)] = splitGroups(a.slice(eq + 1));
    } else if (a === '--env') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error('--env requires a value (e.g. --env claude)');
      flags.env = v;
    } else if (a.startsWith('--env=')) {
      const v = a.slice(6);
      if (!v) throw new Error('--env= requires a value');
      flags.env = v;
    }
    else if (a === '--skip-path' || a === '--expect' || a === '--keep') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} requires a value`);
      addReviewFlag(flags, a, v);
    } else if (a.startsWith('--skip-path=') || a.startsWith('--expect=') || a.startsWith('--keep=')) {
      const eq = a.indexOf('=');
      const v = a.slice(eq + 1);
      if (!v) throw new Error(`${a.slice(0, eq)}= requires a value`);
      addReviewFlag(flags, a.slice(0, eq), v);
    }
    else flags._.push(a);
  }
  return flags;
}

// --skip-path repeats (one literal path per flag); --expect is given once.
function addReviewFlag(flags, name, v) {
  if (name === '--skip-path' || name === '--keep') {
    const list = name === '--keep' ? 'keep' : 'skipPath';
    flags[list] = [...(flags[list] || []), v];
    return;
  }
  if (flags.expect !== undefined) throw new Error('--expect may be given only once');
  flags.expect = v;
}

function usage() {
  console.log(`nitm-ai-assisted-dev-toolkit — scaffold AI agent config into any repo, then hand off to your AI agent.

Usage:
  In a terminal, install, patch and upgrade are guided: they show what would change, ask before writing
  (default no), then offer the optional steps that aren't set up. Run them again for any step you skipped.
  --apply (-y) applies at once without questions; so does a run without a terminal.
  Project installs end with a bootstrap prompt.

  npx nitm-ai-assisted-dev-toolkit install [--monorepo|--repo] [--env <claude|codex|copilot|cursor|opencode>] [--force] [--dry-run|--apply] [--exclude <groups>|--only <groups>]
      Scaffold AI config into the current repo (auto-detects repo vs monorepo),
      tailored to your harness, then hand off to your AI agent to run the bootstrap flow.
      If files already exist, install aborts (use --force to overwrite, or \`patch\` to add missing).
      --dry-run lists adds, overwrites, skips and conflicts; writes nothing; exits 1 if there are conflicts.

  npx nitm-ai-assisted-dev-toolkit patch [--monorepo|--repo] [--env <env>] [--exclude <groups>|--only <groups>] [--dry-run|--apply] [--skip-path <path>]... [--expect <token>]
      Classify every template file against the project, print the plan, then write it: add
      files that apply, update files you never changed. Files that differ from the template are
      kept and listed for review; files that do not apply (other trackers, Playwright, Prisma,
      empty MCP configs) and retired paths (.nitm/retired.json) are never added. Harness wrappers
      that inline policy are reported, not changed. Then re-emit the bootstrap handoff.
      A given --exclude/--only is saved to .nitm/toolkit.json and used by later patch/doctor runs.
      A customised .nitm/BOOTSTRAP.md is kept; an earlier-version upgrade also backs it up.
      --skip-path <path> (repeatable): leave out one literal file or directory for this run only, without
      changing the saved selection. A real patch with skips needs --expect <token>: run the same command with
      --dry-run first, review the plan, then apply with the Review token it prints.

  npx nitm-ai-assisted-dev-toolkit upgrade [version] [--env <env>] [--force] [--dry-run|--apply] [--exclude <groups>|--only <groups>]
      Upgrade to a pinned version: the given one (\`upgrade 7.0.0\`, \`upgrade nitm-ai-assisted-dev-toolkit@7.0.0\`,
      or \`--version 7.0.0\`; 7.0.0 or later) or the latest published release, resolved and printed before anything runs.
      Like \`patch\`, adds missing files and keeps your existing ones, then re-emits the bootstrap handoff.
      --force also overwrites existing files with the latest templates (back up customisations first).
      --dry-run runs the pinned version's dry run.

  npx nitm-ai-assisted-dev-toolkit upgrade-review [--monorepo|--repo] [--expect <token> [--skip-path <path>]... [--keep <path>]...]
      After upgrading from before 7.0.0: merge the files held in .nitm/UPGRADE-REVIEW.md into drafts and print one
      summary and a Review token. It changes nothing in the project; needs git. Apply with --expect <token>:
      --skip-path holds a file back (it stays listed), --keep keeps your file and takes it off the list.

  npx nitm-ai-assisted-dev-toolkit hooks on|off|status
      Enable, disable or check the OpenCode and Claude Code hooks for this project.

  npx nitm-ai-assisted-dev-toolkit not-needed deploy.guide|design.guide [--undo]
      Record in .nitm/toolkit.json that setup checks need not suggest DEPLOY.md or DESIGN.md.

  npx nitm-ai-assisted-dev-toolkit doctor [--monorepo|--repo] [--env <env>]
      Inspect the current install (read-only): missing files, retired paths (.nitm/retired.json,
       never counted as missing), files that do not apply to the project, files whose relevance is
       undecided, harness wrappers that inline policy, unresolved {{PLACEHOLDER}} values,
       .toolkit-version against the toolkit version, and stale toolkit files (reported, never deleted).

  npx nitm-ai-assisted-dev-toolkit remove-unneeded [topic...] [--dry-run|--expect <token>]
      Remove toolkit files this project doesn't need (Prisma, Playwright, interface rules, other trackers'
      guides, empty MCP files): all topics, or the ones named. Only files nobody edited; an edited, linked or
      added file keeps its whole group. Asks first in a terminal; elsewhere needs the token from --dry-run.
      Nothing is staged, committed or retired: patch adds the files again if the project comes to need them.

  npx nitm-ai-assisted-dev-toolkit engine verify | engine run -- <engine args> | engine extract --dest <dir> | engine path
      The standalone v7 engine shipped in this package. Every use first checks all six platform
      binaries against the packaged manifest pin; nothing is downloaded. run executes a private
      verified copy and passes stdout and the exit code through. extract writes a verified copy into
      an existing directory outside the project (never replacing a file) for Node-free use.

  npx nitm-ai-assisted-dev-toolkit global resolve <item> (--merge <path>|--keep-mine) [--dry-run|--expect <token>]
  npx nitm-ai-assisted-dev-toolkit undo-config <backup> [--expect <token>]
      Preview undo for OpenCode command entries; apply only with the printed Review token.
      Preview and resolve a global item held for review; apply requires its Review token.

  npx nitm-ai-assisted-dev-toolkit omo-slim-starter install
      Run \`npx nitm-opencode-starter install\` to scaffold the oh-my-opencode-slim
      starter (published to npm). Falls back to printing the command if unavailable.

  npx nitm-ai-assisted-dev-toolkit factory status [--dir <path>] [--all]
      Print one table of factory jobs (factory/jobs/<NNN-slug>/job.json), then exit.
      Closed jobs (merged, abandoned) are hidden and counted; --all shows them,
      plus archived jobs from factory/archive/ (marked [archived]).
      Read-only. Run /nitm:factory <feature> in your agent to create jobs.

  npx nitm-ai-assisted-dev-toolkit factory ui: open your Factory jobs in a browser on this computer

  npx nitm-ai-assisted-dev-toolkit factory panel [--link] [--out <new file.zip>]
      Build the Factory panel zip for this computer. Add it in OpenChamber Settings > Extensions
      and approve full account access; choose Reinstall to update. --link prints a link for chat.
      Does not install the panel or write to OpenChamber's settings.

  npx nitm-ai-assisted-dev-toolkit factory watch [--dir <path>] [--interval <ms>] [--all]
      Live terminal view of factory jobs. ↑/↓ or j/k select, Enter opens a job's
      markdown files, q quits. Closed jobs are hidden unless --all.
      Not a TTY? Behaves like \`factory status\`.

  npx nitm-ai-assisted-dev-toolkit factory archive [--dir <path>] [--all] [--dry-run]
      Move closed jobs (merged, abandoned) from factory/jobs/ to factory/archive/.
      Default: only jobs closed more than 7 days ago. --all: every closed job.
      --dry-run: list what would move, move nothing. Open jobs are never touched.
      Does not touch git or branches (/nitm:factory archive and /nitm:factory prune handle those).

  npx nitm-ai-assisted-dev-toolkit factory prune [--dir <path>] [--all] [--abandoned] [--dry-run] [--yes]
      PERMANENTLY delete closed jobs from factory/jobs/ and factory/archive/.
      Default: only merged jobs closed more than 7 days ago. --all: every merged job
      (no age limit). --abandoned: also delete abandoned jobs (same age rule).
      Without --yes it only lists what would be deleted. --dry-run always only
      lists, even with --yes. Open jobs are never touched. Deletes job folders only;
      git, docs and branches are not touched.

Options:
  --env <env>  Optional. Limit the scaffold to ONE harness:
               claude | codex | copilot | cursor | opencode
               Omit to scaffold ALL environments, including OpenAI Codex.
               Ask your agent to read and follow .nitm/BOOTSTRAP.md.
               Claude Code, OpenCode, Copilot: /nitm:bootstrap; Cursor: /nitm-bootstrap;
               Codex: $nitm-bootstrap.
  --exclude <groups>
               Comma-separated groups to leave out (install, patch, upgrade, doctor).
               Harnesses: claude | codex | copilot | cursor | opencode.
               Features: factory | prisma | bkt-cli | gh-cli | glab-cli | acli | linear-cli.
               Harness groups keep the shared files (AGENTS.md, docs/, hooks/, shared skills
               and snippets). Feature groups apply everywhere, including factory/ and shared
               skills such as .agents/skills/gh-cli. Pass --exclude "" to clear the saved selection.
               Cannot be combined with --only.
  --skip-path <path>
               patch/upgrade: leave out one literal repo-relative file or directory (whole segments, e.g.
               factory or AGENTS.md; no globs). Repeatable. Not written and not saved. Needs --expect for a real run.
  --expect <token>
               install/patch/upgrade/global resolve/undo-config: apply only the plan covered by this Review token.
  --dest <dir> engine extract: existing absolute directory outside the project
  --mode <project|global>
               Select project or global installation mode (install, patch, upgrade).
               Global writes and mode switches use --dry-run and --expect for reviewed writes.
               Global content stays when switching back to project mode.
  --global-update
               Include global content in a global-mode patch or upgrade.
  --setup-plugin <project|global|none>
               install/patch/upgrade: register the NITM setup plugin in each selected tool whose CLI is
               installed (OpenCode, Claude Code, Codex). project: for this project. global: adds one setup
               skill to all your projects (not the same as --mode global, which installs the workflow
               content globally). none: remove what this project added; a registration for all your
               projects is reported with the command to remove it. In a terminal it is part of the preview
               and the one question. Otherwise preview with --dry-run, then add --expect <token>, or give
               --apply. Adding the plugin also turns hooks on, unless the project saved them off.
               Codex has no project scope. Unset changes nothing without a terminal.
  --apply, -y  install/patch/upgrade: apply at once, no preview and no questions. Not with --dry-run; with
               --expect the token must still match.
  --only <groups>
               Keep only the listed groups. Untagged shared files are still kept, as with --exclude.
               Same group names as --exclude. Cannot be combined with --exclude.
  --monorepo   Force monorepo template
  --repo       Force single-repo template
  --force      Overwrite existing files (install, upgrade). patch never overwrites
  --dry-run    install/patch/upgrade: list what would change, write nothing.
               omo-slim-starter install: print the command only
               factory archive/prune: list only, change nothing
  --verbose    Earlier-version upgrade: list every planned write as well as the short preview.
  --version <v>
               upgrade: pinned version to install (exact, 7.0.0 or later)
  --dir <path> factory: jobs directory (default: ./factory/jobs)
  --interval <ms>
               factory watch: refresh interval (default: 2000, minimum: 100)
  --all        factory status/watch: include closed and archived jobs
               factory archive: include every closed job, not just those older than 7 days
               factory prune: include every merged job, not just those older than 7 days
  --abandoned  factory prune: also delete abandoned jobs (default: merged only)
  --yes        factory prune: actually delete (without it, prune only lists)
  -h, --help   Show this help
`);
}

function main() {
  const cwd = process.cwd();
  let cmd = process.argv[2]; // Fallback if parsing itself fails.
  try {
    const flags = parseFlags(process.argv.slice(2));
    cmd = flags._[0];
    if (flags.help) {
      usage();
      return;
    }
    if (flags.undo && cmd !== 'not-needed') throw new Error('--undo is only for not-needed.');
    if (flags.keep && cmd !== 'upgrade-review') throw new Error(`--keep is only for upgrade-review, not ${cmd || 'this command'}`);
    if (flags.skipPath && !['patch', 'upgrade', 'upgrade-review'].includes(cmd)) {
      throw new Error(`--skip-path is only for patch, upgrade and upgrade-review, not ${cmd || 'this command'}`);
    }
    if (flags.expect !== undefined && !['patch', 'upgrade', 'global', 'install', 'remove-unneeded', 'undo-config', 'upgrade-review'].includes(cmd)) {
      throw new Error(`--expect is not an option of ${cmd || 'this command'}`);
    }
    if (flags.apply && !['install', 'patch', 'upgrade'].includes(cmd)) throw new Error('--apply is only for install, patch and upgrade.');
    if (flags.apply && flags.dryRun) throw new Error('--apply cannot be combined with --dry-run. Nothing was written.');
    if (flags.mode !== undefined && !['project', 'global'].includes(flags.mode)) throw new Error('--mode must be project or global.');
    if (cmd !== 'global' && (flags.merge !== undefined || flags.keepMine)) throw new Error('--merge and --keep-mine are only for global resolve.');
    if (!['install', 'patch', 'upgrade'].includes(cmd) && (flags.mode !== undefined || flags.globalUpdate)) throw new Error('--mode and --global-update are not options of this command.');
    if (!['install', 'patch', 'upgrade'].includes(cmd) && flags.setupPlugin !== undefined) throw new Error('--setup-plugin is only for install, patch and upgrade.');
    if (cmd !== 'engine' && flags.dest !== undefined) throw new Error('--dest is only for engine extract.');
    if (cmd !== 'engine' && flags._.includes('--')) throw new Error('`--` is only for engine run.');
    switch (cmd) {
      case 'install': {
        const savedMode = (readConfigOrThrow(cwd) || {}).mode || 'project';
        const mode = flags.mode || savedMode;
        const pending = (flags.mode || savedMode === 'global') && require('./global').pendingProject();
        if (pending && pending.project && pending.context && pending.context.checkout === fs.realpathSync(cwd) && pending.context.command === cmd)
          return cmdGlobalProject(cwd, flags, cmd);
        if (mode === 'project' && savedMode === 'global') return cmdGlobalProject(cwd, flags, cmd);
        if (mode === 'global') return cmdGlobalProject(cwd, flags, cmd);
        if (flags.globalUpdate) throw new Error('--global-update requires global mode for install.');
        if (flags.expect !== undefined) assertReviewOptions(flags);
        return cmdInstall(cwd, flags);
      }
      case 'patch': {
        const checkout = fs.realpathSync(cwd);
        const migration = legacyUpgrade(checkout);
        if (migration) return cmdGlobalProject(cwd, flags, cmd, migration);
        if (flags.mode !== 'project' && pathState(cwd, VERSION_KEY).kind === 'missing' &&
          pathState(cwd, CONFIG_KEY).kind === 'missing' && require('./global').completedGlobalUpgrade(checkout)) {
          info('Earlier global-only upgrade is already complete; nothing to do.');
          return;
        }
        const savedMode = (readConfigOrThrow(cwd) || {}).mode || 'project';
        const mode = flags.mode || savedMode;
        const pending = (flags.mode || savedMode === 'global') && require('./global').pendingProject();
        if (pending && pending.project && pending.context && pending.context.checkout === fs.realpathSync(cwd) && pending.context.command === cmd)
          return cmdGlobalProject(cwd, flags, cmd);
        if (mode === 'project' && savedMode === 'global') return cmdGlobalProject(cwd, flags, cmd);
        if (mode === 'global' && savedMode !== 'global') return cmdGlobalProject(cwd, flags, cmd);
        if (mode === 'global' && flags.globalUpdate) return cmdGlobalProject(cwd, flags, cmd);
        if (flags.globalUpdate) throw new Error('--global-update requires global mode.');
        if (mode === 'global') {
          const global = globalPreflight();
          const statePath = global.locations().state;
          const st = pathState(statePath, 'state.json');
          let installed = null;
          if (st.kind === 'file') {
            try { installed = JSON.parse(st.buf.toString('utf8')).version; } catch (_) { /* preview reports invalid state */ }
          }
          const comparisonVersion = typeof installed === 'string' && VERSION_RE.test(installed) && compareVersions(installed, packageVersion()) > 0 ? installed : packageVersion();
          const preview = global.preview({ version: comparisonVersion, readUnits: true });
          const selection = resolveSelection(cwd, flags).selection;
          reportGlobalExclusions(cwd, selection, preview.units);
          info(`Toolkit-added deny rules: ${JSON.stringify((readConfigOrThrow(cwd) || {}).denyRules || [])}; config is not edited.`);
          if (selection.exclude.includes('opencode') || (selection.only.length && !selection.only.includes('opencode'))) throw new Error('Global mode requires OpenCode in the saved harness scope.');
          flags.projectFilter = globalProjectFilter(selection, preview.units);
          info(`Global content: ${!installed ? 'missing' : compareVersions(installed, packageVersion()) < 0 ? 'older' : compareVersions(installed, packageVersion()) > 0 ? 'newer' : 'same'}; not updated (use --global-update).`);
        }
        return cmdPatch(cwd, flags);
      }
      case 'upgrade': {
        if (legacyUpgrade(fs.realpathSync(cwd)) && flags.force) throw new Error('Earlier toolkit upgrade needs a reviewed patch, not --force. Nothing was changed.');
        return cmdUpgrade(cwd, flags);
      }
      case 'upgrade-review': return require('./upgrade-review.js').cmdUpgradeReview(cwd, flags);
      case 'hooks': return cmdHooks(cwd, flags);
      case 'not-needed': return cmdNotNeeded(cwd, flags);
      case 'doctor': return cmdDoctor(cwd, flags);
      case 'undo-config': {
        if (flags._.length !== 2) throw new Error('Use undo-config <backup> to preview, or add --expect <token> to apply.');
        assertReviewOptions(flags);
        const plan = require('./global.js').undoConfig(flags._[1], cwd, flags.expect);
        for (const line of [...plan.writes, ...plan.kept]) info(line);
        if (flags.expect === undefined) info(`Review token: ${plan.token}`);
        return plan;
      }
      case 'remove-unneeded': return cmdRemoveUnneeded(cwd, flags);
      case 'omo-slim-starter': return cmdOmoStarter(cwd, flags);
      case 'factory': return cmdFactory(cwd, flags);
      case 'global': return cmdGlobalResolve(cwd, flags);
      case 'engine': return cmdEngine(cwd, flags);
      default:
        // No command prints help and exits 0. An unknown command is an error: help, then exit 1.
        if (cmd) {
          err(`Unknown command: ${cmd}`);
          usage();
          process.exitCode = 1;
        } else {
          usage();
        }
    }
  } catch (e) {
    const installerCommand = ['install', 'patch', 'upgrade', 'global'].includes(cmd);
    err((installerCommand ? require('./global.js').explainPendingRefusal(e) : e).message);
    process.exitCode = 1;
  }
}

module.exports = {
  RECORDED_HARNESSES,
  setNotNeeded,
  selectionKeeps,
  manifestOf,
  pathState,
  sameState,
  unlinkReviewed,
  heldFiles,
  guardLinks,
  detectType,
  scopeFiles,
  templateFiles,
  installName,
  planFiles,
  conflicts,
  scanPlaceholders,
  recordedHarnesses,
  resolveSelection,
  configFrom,
  customizedOwned,
  hasToolkitAgents,
  globalProjectFilter,
  globalExclusions,
  packageVersion,
  envHeader,
  parseFlags,
  selectionKeeps,
  normalizeSelection,
  findStale,
  toolkitVersionStatus,
  readManifest,
  cmdInstall,
  cmdPatch,
  cmdDoctor,
  cmdUpgrade,
  upgradeArgs,
  parseUpgradeTarget,
  resolveUpgradeVersion,
  compareVersions,
  cmdOmoStarter,
  cmdFactory,
  ENV_DIRS,
  SHARED_ROOT,
  SHARED_DIRS,
  KNOWN_HISTORICAL,
  VERSION_FILE,
  HANDOFF_FILE,
  CONFIG_FILE,
  MANIFEST_FILE,
  RETIRED_FILE: relevance.RETIRED_FILE,
  readRetired: relevance.readRetired,
  detectProject: relevance.detectProject,
  relevanceOf: relevance.relevanceOf,
  auditWrappers: relevance.auditWrappers,
  countActions,
  validateSkipPaths,
  assertReviewOptions,
  cmdEngine,
  enginePath,
  enginePreflight,
  finishSetup,
};

if (require.main === module) main();
