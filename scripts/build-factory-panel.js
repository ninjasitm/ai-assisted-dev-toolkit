#!/usr/bin/env node
'use strict';

// Builds the Factory panel: one classic script, made by the SDK's own `openchamber-guest-bundle`,
// plus the page and its stylesheet. OpenChamber never compiles an extension, so the built files are
// committed. Only maintainers and CI need the tools; users never do.
//
//   node scripts/build-factory-panel.js --tools <dir>          build and run `openchamber-guest-check`
//   node scripts/build-factory-panel.js --tools <dir> --check  rebuild, compare with what ships, check
//   node scripts/build-factory-panel.js --verify               no tools: compare recorded hashes
//
// <dir> is an isolated folder, never this repository:
//   npm install --prefix <dir> --ignore-scripts --save-exact <the pins below>

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { layout } = require('../bin/factory-panel.js');

// The one place the SDK version (and the Bun that runs its tools) is pinned.
const PINS = { '@openchamber/sdk': '2.12.1', bun: '1.5.0' };
const ROOT = path.join(__dirname, '..');
const PANEL = 'extensions/factory/panel';
const WEB = 'internal/factoryui/web';
const OUTPUTS = ['main.js', 'app.css', 'index.html'];
const RECORD = 'build.json';

// Line endings must not change a hash: a Windows checkout may convert them.
const text = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');

function page() {
  let html = text(`${WEB}/index.html`);
  const swap = (from, to) => {
    if (!from.test(html)) throw new Error(`${WEB}/index.html no longer matches ${from}; update the panel build.`);
    html = html.replace(from, to);
  };
  swap(/<script type="module" src="\/app\/browser\.js"><\/script>\n/, '');
  swap(/href="\/app\.css"/, 'href="app.css"');
  // The brand colours and fonts are the standalone app's: the panel uses the host's.
  swap(/(<link rel="preload"[^>]*>\n)+/, '');
  swap(/<link rel="stylesheet" href="\/brand\.css">\n/, '');
  swap(/<a class="skip" href="#main">Skip to content<\/a>/, '<button type="button" class="skip" data-action="skip">Skip to content</button>');
  swap(/<\/body>/, '<script src="main.js"></script>\n</body>');
  return html;
}

// Every file that can reach the bundle or the page, hashed: a new one counts as a change.
function sources() {
  const inside = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? inside(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]));
  const files = [`${PANEL}/entry.js`, ...inside('extensions/factory/src'), ...inside(`${WEB}/app`),
    `${WEB}/index.html`, `${WEB}/app.css`, 'scripts/build-factory-panel.js'];
  return Object.fromEntries(files.sort().map((file) => [file, sha(text(file))]));
}

// Runs one of the SDK's commands with the pinned Bun. The binary is called directly because the
// `bun` package only links it from an install script, which the tools folder does not run.
function sdk(tools, script, args, env = {}) {
  const modules = path.resolve(tools, 'node_modules');
  for (const [name, version] of Object.entries(PINS)) {
    let found = 'nothing';
    try { found = JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8')).version; } catch { /* reported below */ }
    if (found !== version) throw new Error(`${name}@${version} is needed in ${modules}, found ${found}.`);
  }
  const platform = `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch === 'arm64' ? 'aarch64' : process.arch}`;
  const bun = [platform, `${platform}-musl`]
    .map((name) => path.join(modules, '@oven', name, 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun'))
    .find((file) => fs.existsSync(file));
  if (!bun) throw new Error(`No Bun binary for ${platform} in ${modules}.`);
  const result = spawnSync(bun, ['--no-install', path.join(modules, '@openchamber/sdk', 'scripts', script), ...args],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, NODE_PATH: modules, ...env } });
  if (result.status !== 0) throw new Error(`${script} failed:\n${result.stdout || ''}${result.stderr || result.error}`);
}

const check = (tools, folder) => sdk(tools, 'check-guest.ts', [folder]);

async function build(tools) {
  // A copy in the repository would be bundled instead of the pinned one.
  if (fs.existsSync(path.join(ROOT, 'node_modules', '@openchamber'))) throw new Error('Remove node_modules/@openchamber from the repository first.');
  const modules = path.resolve(tools, 'node_modules');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-panel-build-'));
  let script;
  try {
    const out = path.join(temporary, 'main.js');
    sdk(tools, 'bundle-guest.ts', [path.join(ROOT, PANEL, 'entry.js'), out]);
    script = fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }

  // The SDK's licence and those of what it depends on: the bundler does not say which it took.
  const names = ['@openchamber/sdk', ...Object.keys(JSON.parse(fs.readFileSync(path.join(modules, '@openchamber/sdk', 'package.json'), 'utf8')).dependencies || {})];
  const notices = names.map((name) => {
    const licence = fs.readFileSync(path.join(modules, name, 'LICENSE'), 'utf8').replace(/\r\n/g, '\n').trim();
    return `${name}${PINS[name] ? ` ${PINS[name]}` : ''}\n\n${licence.replace(/\*\//g, '* /')}`;
  });
  const banner = `/*! Built by scripts/build-factory-panel.js. Do not edit.\n\nLicences of the SDK and its dependencies:\n\n${notices.join('\n\n')}\n*/\n`;

  const files = { 'main.js': banner + script, 'app.css': text(`${WEB}/app.css`), 'index.html': page() };
  const record = {
    tools: PINS,
    sources: sources(),
    outputs: Object.fromEntries(OUTPUTS.map((name) => [name, sha(files[name])])),
  };
  return { ...files, [RECORD]: `${JSON.stringify(record, null, 2)}\n` };
}

// The SDK's own check, on the extension folder and on what `factory panel` puts in its zip.
function checkPackages(tools) {
  check(tools, path.join(ROOT, 'extensions/factory'));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-panel-zip-'));
  try {
    for (const [name, data] of layout()) {
      fs.mkdirSync(path.dirname(path.join(temporary, name)), { recursive: true });
      fs.writeFileSync(path.join(temporary, name), data);
    }
    check(tools, temporary);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// What is out of date, judged from the recorded hashes alone.
function verify() {
  let record;
  try { record = JSON.parse(text(`${PANEL}/${RECORD}`)); } catch { return [`${PANEL}/${RECORD} is missing`]; }
  const current = sources();
  const stale = Object.keys({ ...record.sources, ...current }).filter((file) => record.sources[file] !== current[file]);
  return [...stale, ...OUTPUTS.filter((name) => {
    try { return sha(text(`${PANEL}/${name}`)) !== record.outputs[name]; } catch { return true; }
  }).map((name) => `${PANEL}/${name}`)];
}

async function main(args) {
  if (args.includes('--verify')) {
    const stale = verify();
    if (stale.length) throw new Error(`The built panel does not match: ${stale.join(', ')}. Rebuild it.`);
    return console.log('The built panel matches its sources.');
  }
  const at = args.indexOf('--tools');
  const tools = at >= 0 ? args[at + 1] : process.env.FACTORY_PANEL_TOOLS;
  if (!tools) {
    const pins = Object.entries(PINS).map(([name, version]) => `${name}@${version}`).join(' ');
    throw new Error(`Pass --tools <dir>. Fill it with:\n  npm install --prefix <dir> --ignore-scripts --save-exact ${pins}`);
  }
  const files = await build(tools);
  if (args.includes('--check')) {
    const stale = Object.entries(files).filter(([name, value]) => {
      try { return text(`${PANEL}/${name}`) !== value; } catch { return true; }
    }).map(([name]) => name);
    if (stale.length) throw new Error(`A rebuild differs from what ships: ${stale.join(', ')}.`);
    checkPackages(tools);
    return console.log('A rebuild matches what ships and passes openchamber-guest-check.');
  }
  for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(ROOT, PANEL, name), value);
  checkPackages(tools);
  return console.log(`Built ${PANEL}: ${Object.keys(files).join(', ')}. openchamber-guest-check passed.`);
}

module.exports = { build, verify, check, PINS };
if (require.main === module) main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
