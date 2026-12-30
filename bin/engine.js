'use strict';

// Verified acquisition of the standalone v7 engine (FR-11). The release build stages the six
// platform binaries and manifest.json under bin/nitm-engine/ (scripts/v7-dist.js contract) and
// packages the manifest's SHA-256 as bin/nitm-engine.sha256, outside the bundle. Nothing here
// downloads anything: the only executable source is the installed npm package, and a binary runs
// only from a private copy whose bytes were just checked against the pinned manifest.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// The release contract (targets, file names, manifest rules) lives in scripts/v7-dist.js, packaged
// with bin/. Loaded on first use, so a package without a bundle never needs it.
const DIST = path.join(__dirname, '..', 'scripts', 'v7-dist.js');
const dist = () => require(DIST);
const BUNDLE_DIR = 'nitm-engine';
const PIN_FILE = 'nitm-engine.sha256';
const OS_NAMES = { linux: 'linux', darwin: 'darwin', win32: 'windows' };
const ARCH_NAMES = { x64: 'amd64', arm64: 'arm64' };

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// macOS exposes two system directories through aliases. Do not resolve any
// user-controlled components below them: installation still checks each one.
function systemPath(input, platform = process.platform) {
  const absolute = (platform === 'darwin' ? path.posix : path).resolve(input);
  const alias = platform === 'darwin' && /^\/(?:tmp|var)(?=\/|$)/.exec(absolute)?.[0];
  if (alias && fs.realpathSync(alias) === `/private${alias}`) return `/private${absolute}`;
  return absolute;
}

class EngineIntegrityError extends Error {}
const refuse = (why) => new EngineIntegrityError(`Engine integrity check failed: ${why}. Nothing was written; reinstall the package from the registry.`);

function hostTarget(platform = process.platform, arch = process.arch) {
  const target = `${OS_NAMES[platform]}-${ARCH_NAMES[arch]}`;
  return dist().targets.includes(target) ? target : null;
}

function exists(p) {
  try { fs.lstatSync(p); return true; } catch (ex) { if (ex.code === 'ENOENT') return false; throw ex; }
}

// Regular file read without following a final symbolic link.
function readRegular(p, label) {
  let fd;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (ex) {
    throw refuse(`${label} cannot be opened without following links (${ex.code || ex.message})`);
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw refuse(`${label} is not a regular file`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// dist.verify() checks the exact inventory, the pinned manifest digest and all six artifacts as
// regular files. The selected binary is checked again when it is copied for use (materialize).
function verifyBundle(directory, manifestSha256, only) {
  try {
    return dist().verify({ directory, manifestSha256, only });
  } catch (ex) {
    throw refuse(ex.message);
  }
}

// The one target a single-engine bundle was built for, or null if it is not one.
function builtFor(dir) {
  const names = fs.readdirSync(dir).filter((name) => name !== dist().manifestName);
  return (names.length === 1 && dist().targets.find((target) => dist().filename(target) === names[0])) || null;
}

// status: verified | unavailable (neither bundle nor pin packaged) | unsupported (no artifact for
// this host) | foreign (a single-engine bundle for another host). Anything partial, malformed or mismatched throws EngineIntegrityError.
// `single` is for the panel zip, which carries one engine. A package must hold all six.
function resolveEngine({ binDir = __dirname, platform = process.platform, arch = process.arch, single = false } = {}) {
  const dir = path.join(binDir, BUNDLE_DIR);
  const pinPath = path.join(binDir, PIN_FILE);
  const hasDir = exists(dir);
  const hasPin = exists(pinPath);
  if (!hasDir && !hasPin) {
    return { status: 'unavailable', reason: 'this package carries no engine bundle (development tree or pre-v7 build)' };
  }
  if (!hasPin) throw refuse(`${BUNDLE_DIR}/ is present without the packaged ${PIN_FILE} trust pin`);
  if (!hasDir) throw refuse(`${PIN_FILE} is present but ${BUNDLE_DIR}/ is missing`);
  if (!fs.lstatSync(dir).isDirectory()) throw refuse(`${BUNDLE_DIR} is not a directory`);
  const pin = readRegular(pinPath, PIN_FILE).toString('utf8');
  if (!/^[0-9a-f]{64}\n$/.test(pin)) throw refuse(`${PIN_FILE} must be 64 lowercase hex characters and a newline`);
  const manifestSha256 = pin.trim();
  const only = single ? builtFor(dir) : undefined;
  if (only === null) throw refuse(`${BUNDLE_DIR}/ must hold the manifest and one engine`);
  const manifest = verifyBundle(dir, manifestSha256, only);
  const target = hostTarget(platform, arch);
  const base = { manifestSha256, sourceRevision: manifest.sourceRevision, goVersion: manifest.goVersion };
  if (only && only !== target) return { status: 'foreign', reason: `this bundle's engine is for ${only}`, ...base };
  if (!target) return { status: 'unsupported', reason: `no engine artifact for ${platform}/${arch}`, ...base };
  const entry = manifest.artifacts.find((a) => a.target === target);
  return { status: 'verified', target, file: path.join(dir, entry.file), sha256: entry.sha256, ...base };
}

// Engine identity for review tokens: never the local path.
function identity(engine) {
  if (!engine || engine.status !== 'verified') return engine ? { status: engine.status } : null;
  return { status: 'verified', target: engine.target, sha256: engine.sha256, manifestSha256: engine.manifestSha256 };
}

// Copies the verified bytes into a fresh private directory and checks the copy before use.
function materialize(engine, prefix = 'nitm-engine-') {
  if (!engine || engine.status !== 'verified') throw new Error('No verified engine for this host.');
  const bytes = readRegular(engine.file, path.basename(engine.file));
  if (digest(bytes) !== engine.sha256) throw refuse(`artifact changed after verification: ${path.basename(engine.file)}`);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const file = path.join(dir, path.basename(engine.file));
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o700);
    try { fs.writeSync(fd, bytes); } finally { fs.closeSync(fd); }
    if (digest(readRegular(file, 'engine copy')) !== engine.sha256) throw refuse('private engine copy does not match');
    return { file, cleanup };
  } catch (ex) {
    cleanup();
    throw ex;
  }
}

// Runs the verified engine once. `input` is written to stdin; stdout is captured unless inherit.
function runEngine(engine, args, { input = '', cwd = process.cwd(), inherit = false, timeout = 120000 } = {}) {
  const copy = materialize(engine);
  try {
    const r = spawnSync(copy.file, args, inherit
      ? { cwd, stdio: 'inherit', timeout }
      : { cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout, maxBuffer: 1 << 20 });
    if (r.error) throw new Error(`Engine did not run (${r.error.code || r.error.message}).`, { cause: r.error });
    return { status: r.status, stdout: r.stdout || '' };
  } finally {
    copy.cleanup();
  }
}

// Operator-chosen standalone copy for Node-free use (CI, manual installs). The destination must be
// an existing directory outside the project; an existing file is never replaced.
function extract(engine, dest, projectRoot) {
  if (!engine || engine.status !== 'verified') throw new Error('No verified engine for this host.');
  if (!dest || !path.isAbsolute(dest)) throw new Error('--dest must be an absolute directory path.');
  const real = fs.realpathSync(dest);
  if (!fs.statSync(real).isDirectory()) throw new Error('--dest must be an existing directory.');
  const project = fs.realpathSync(projectRoot);
  const rel = path.relative(project, real);
  if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) {
    throw new Error('--dest must be outside the project: a project-local engine copy is never trusted.');
  }
  const name = engine.target.startsWith('windows-') ? 'nitm.exe' : 'nitm';
  const file = path.join(real, name);
  const copy = materialize(engine);
  try {
    fs.copyFileSync(copy.file, file, fs.constants.COPYFILE_EXCL);
  } catch (ex) {
    if (ex.code === 'EEXIST') throw new Error(`${file} already exists; it was not replaced.`);
    throw ex;
  } finally {
    copy.cleanup();
  }
  fs.chmodSync(file, 0o755);
  if (digest(readRegular(file, name)) !== engine.sha256) throw refuse(`${file} does not match after copy`);
  return { file, sha256: engine.sha256 };
}

// The installer uses an immutable, content-addressed per-user copy; no PATH is changed.
function installedPlan(engine, version, projectRoot, mode = 'project', home = os.homedir()) {
  if (!engine || engine.status !== 'verified') return null;
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version) ||
      !/^[a-z]+-(amd64|arm64)$/.test(engine.target) || !/^[a-f0-9]{64}$/.test(engine.sha256))
    throw new Error('Invalid engine installation identity.');
  home = systemPath(home);
  const root = mode === 'global' ? path.join(home, '.config', 'opencode', 'nitm', 'engines')
    : path.join(home, '.nitm', 'engines');
  const file = path.join(root, version, engine.target, engine.sha256,
    engine.target.startsWith('windows-') ? 'nitm.exe' : 'nitm');
  const project = fs.realpathSync(projectRoot);
  const rel = path.relative(project, file);
  if (!rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)))
    throw new Error('Engine installation must be outside the project.');
  const plan = { file, sha256: engine.sha256 };
  plan.action = inspectInstalled(plan, home);
  if (plan.action === 'recover') {
    const stage = recoveryStage(file, fs.lstatSync(file));
    if (!stage) throw new Error('Engine staging link changed during review.');
    plan.stage = stage.dir;
  }
  return plan;
}

function recoveryStage(file, target) {
  const parent = path.dirname(file);
  const candidates = [];
  for (const name of fs.readdirSync(parent)) {
    if (!/^\.nitm-stage-[a-f0-9]{32}-[A-Za-z0-9]{6}$/.test(name)) continue;
    const dir = path.join(parent, name), entry = path.join(dir, path.basename(file));
    let ds, st;
    try { ds = fs.lstatSync(dir); st = fs.lstatSync(entry); } catch (ex) {
      if (ex.code === 'ENOENT' || ex.code === 'ENOTDIR') continue;
      throw ex;
    }
    if (!ds.isDirectory() || ds.isSymbolicLink() || !st.isFile() || st.isSymbolicLink() ||
        (typeof process.getuid === 'function' && ds.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (ds.mode & 0o077)) ||
        st.dev !== target.dev || st.ino !== target.ino || st.nlink !== 2 ||
        fs.readdirSync(dir).length !== 1) continue;
    candidates.push({ dir, entry });
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function inspectInstalled(plan, home = os.homedir()) {
  const absoluteHome = systemPath(home);
  const relative = path.relative(absoluteHome, plan.file);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative))
    throw new Error('Unsafe engine installation path.');
  let current = path.parse(absoluteHome).root;
  let missing = false, recover = false;
  const parts = plan.file.slice(current.length).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (missing) continue;
    let st;
    try { st = fs.lstatSync(current); } catch (ex) {
      if (ex.code !== 'ENOENT') throw ex;
      missing = true;
      continue;
    }
    const leaf = i === parts.length - 1;
    const insideHome = current === absoluteHome || current.startsWith(absoluteHome + path.sep);
    if (st.isSymbolicLink() || (leaf ? !st.isFile() : !st.isDirectory()) ||
        (insideHome && typeof process.getuid === 'function' && st.uid !== process.getuid()) ||
        (process.platform !== 'win32' && insideHome && !leaf && (st.mode & 0o022)) ||
        (leaf && (process.platform !== 'win32' && ((st.mode & 0o022) || !(st.mode & 0o100)))))
      throw new Error(`Unsafe engine installation path: ${current}`);
    if (leaf) {
      if (digest(readRegular(current, 'installed engine')) !== plan.sha256)
        throw new Error(`Installed engine digest mismatch: ${current}`);
      if (st.nlink !== 1) {
        if (st.nlink !== 2 || !recoveryStage(current, st))
          throw new Error(`Unsafe engine installation hard links: ${current}`);
        recover = true;
      }
    }
  }
  return missing ? 'create' : recover ? 'recover' : 'reuse';
}

function installVerified(engine, plan, home = os.homedir(), { recovering = false } = {}) {
  const action = inspectInstalled(plan, home);
  if (action !== plan.action && !(recovering && ['create', 'recover'].includes(plan.action) && action === 'reuse'))
    throw new Error('Engine installation changed after review. Nothing was written; preview again.');
  if (action === 'reuse') return plan;
  if (action === 'recover') {
    const stage = recoveryStage(plan.file, fs.lstatSync(plan.file));
    if (!stage || stage.dir !== plan.stage || inspectInstalled(plan, home) !== 'recover')
      throw new Error('Engine installation changed after review; preview again.');
    fs.unlinkSync(stage.entry);
    fs.rmdirSync(stage.dir);
    if (inspectInstalled(plan, home) !== 'reuse') throw new Error('Engine recovery verification failed.');
    return plan;
  }
  const bytes = readRegular(engine.file, path.basename(engine.file));
  if (digest(bytes) !== plan.sha256 || engine.sha256 !== plan.sha256)
    throw refuse('artifact changed after verification');
  const base = systemPath(home);
  let dir = base;
  for (const part of path.relative(base, path.dirname(plan.file)).split(path.sep)) {
    dir = path.join(dir, part);
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (ex) { if (ex.code !== 'EEXIST') throw ex; }
    inspectInstalled(plan, home);
  }
  if (inspectInstalled(plan, home) !== 'create')
    throw new Error('Engine installation changed after review. Nothing was written; preview again.');
  // Unlike mkdtemp, mkdir supports long Windows paths through Node's namespace handling.
  const nonce = crypto.randomBytes(19).toString('hex');
  const stage = path.join(path.dirname(plan.file), `.nitm-stage-${nonce.slice(0, 32)}-${nonce.slice(32)}`);
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    const temp = path.join(stage, path.basename(plan.file));
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o700);
    try {
      fs.writeFileSync(fd, bytes);
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o700);
    } finally { fs.closeSync(fd); }
    if (digest(readRegular(temp, 'staged engine')) !== plan.sha256) throw refuse('staged engine does not match');
    if (inspectInstalled(plan, home) !== 'create') throw new Error('Engine installation changed after review; preview again.');
    fs.linkSync(temp, plan.file);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  if (inspectInstalled(plan, home) !== 'reuse') throw new Error('Engine installation verification failed.');
  return plan;
}

module.exports = {
  DIST, BUNDLE_DIR, PIN_FILE, EngineIntegrityError,
  hostTarget, verifyBundle, resolveEngine, identity, materialize, runEngine, extract, systemPath,
  installedPlan, inspectInstalled, installVerified,
};
