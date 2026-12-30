#!/usr/bin/env node
'use strict';

// Release contract: stage under bin/nitm-engine; anchor the manifest digest
// independently in reviewed release metadata, never in the target project.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const targets = ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64', 'windows-amd64', 'windows-arm64'];
const filename = target => `nitm-${target}${target.startsWith('windows-') ? '.exe' : ''}`;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const manifestName = 'manifest.json';
// The independently tested release tree covers these bytes; prepack also
// checks that npm's runtime directory contains every expected regular asset.
const runtimeFiles = ['README.md', 'analytics.mjs', 'hooks-config.cjs', 'opencode-adapter.mjs', 'package.json', 'server.js', 'sink.mjs', 'tui-entry.js', 'tui.js'];

function checkRuntimeAssets(directory) {
  if (!fs.lstatSync(directory).isDirectory() || JSON.stringify(fs.readdirSync(directory).sort()) !== JSON.stringify(runtimeFiles)) {
    throw new Error('Unexpected runtime inventory');
  }
  for (const name of runtimeFiles) {
    if (!fs.lstatSync(path.join(directory, name)).isFile()) throw new Error(`Expected a regular runtime file: ${name}`);
  }
}

function build({ source, output, goVersion, revision }) {
  if (!/^go\d+\.\d+(?:\.\d+)?$/.test(goVersion) || !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('A pinned Go version and 40-character lowercase source revision are required');
  }
  const env = { ...process.env, GOTOOLCHAIN: 'local', GOPROXY: 'off', GOWORK: 'off', GOFLAGS: '', CGO_ENABLED: '0' };
  const actual = execFileSync('go', ['env', 'GOVERSION'], { cwd: source, env, encoding: 'utf8' }).trim();
  if (actual !== goVersion) throw new Error(`Go version mismatch: expected ${goVersion}, got ${actual}`);
  let version;
  try { version = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).version; }
  catch (_) { /* an unstamped engine records no toolkit version */ }
  // Only pass a bounded, inert value to the linker; the engine checks exact version syntax.
  const stamp = typeof version === 'string' && version.length > 0 && version.length <= 64 && !/[^0-9A-Za-z.+-]/.test(version)
    ? ` -X github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine.toolkitVersion=${version}` : '';
  // Revision must be established by the release process against its reviewed checkout.
  fs.mkdirSync(output, { recursive: false });
  const artifacts = [];
  for (const target of targets) {
    const [GOOS, GOARCH] = target.split('-');
    const name = filename(target);
    execFileSync('go', ['build', '-trimpath', '-buildvcs=false', `-ldflags=-buildid=${stamp}`, '-o', path.resolve(output, name), './cmd/nitm'], {
      cwd: source, env: { ...env, GOOS, GOARCH }, stdio: 'inherit'
    });
    artifacts.push({ target, file: name, sha256: digest(fs.readFileSync(path.join(output, name))) });
  }
  const manifest = { schema: 1, goVersion, sourceRevision: revision, artifacts };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(output, manifestName), bytes, { flag: 'wx' });
  return digest(bytes);
}

function parseManifest(bytes) {
  const manifest = JSON.parse(bytes);
  if (manifest?.schema !== 1 || !/^go\d+\.\d+(?:\.\d+)?$/.test(manifest.goVersion) ||
      !/^[0-9a-f]{40}$/.test(manifest.sourceRevision) || !Array.isArray(manifest.artifacts) ||
      manifest.artifacts.length !== targets.length) throw new Error('Invalid manifest');
  for (let i = 0; i < targets.length; i++) {
    const entry = manifest.artifacts[i];
    if (!entry || entry.target !== targets[i] || entry.file !== filename(targets[i]) ||
        !/^[0-9a-f]{64}$/.test(entry.sha256)) throw new Error('Invalid artifact entry');
  }
  return manifest;
}

// `only` names the one target a trimmed bundle holds (the OpenChamber panel zip): the manifest and
// its pin are unchanged, the folder has exactly that artifact and it is checked like the others.
function verify({ directory, manifestSha256, only }) {
  if (!/^[0-9a-f]{64}$/.test(manifestSha256)) throw new Error('Trusted manifest SHA-256 is required');
  if (!fs.lstatSync(directory).isDirectory() || !fs.lstatSync(path.join(directory, manifestName)).isFile()) {
    throw new Error('Expected regular release assets');
  }
  const expected = [manifestName, ...(only ? [only] : targets).map(filename)].sort();
  if (JSON.stringify(fs.readdirSync(directory).sort()) !== JSON.stringify(expected)) throw new Error('Unexpected release inventory');
  const bytes = fs.readFileSync(path.join(directory, manifestName));
  if (digest(bytes) !== manifestSha256) throw new Error('Manifest digest mismatch');
  const manifest = parseManifest(bytes);
  for (const entry of manifest.artifacts) {
    if (only && entry.target !== only) continue;
    const file = path.join(directory, entry.file);
    if (!fs.lstatSync(file).isFile() || digest(fs.readFileSync(file)) !== entry.sha256) {
      throw new Error(`Artifact integrity mismatch: ${entry.file}`);
    }
  }
  return manifest;
}

function checkPackage(bin, trusted) {
  const pin = path.join(bin, 'nitm-engine.sha256');
  if (!fs.lstatSync(pin).isFile() || fs.readFileSync(pin, 'utf8') !== `${trusted}\n`) {
    throw new Error('Package pin must match the independently supplied NITM_MANIFEST_SHA256');
  }
  checkRuntimeAssets(path.join(bin, 'runtime-v7'));
  return verify({ directory: path.join(bin, 'nitm-engine'), manifestSha256: trusted });
}

if (require.main === module) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'build' && args.length === 4) {
      console.log(build({ source: args[0], output: args[1], goVersion: args[2], revision: args[3] }));
    } else if (command === 'verify' && args.length === 2) {
      verify({ directory: args[0], manifestSha256: args[1] });
      console.log('Verified all six artifacts');
    } else if (command === 'check-package' && !args.length) {
      checkPackage(path.join(__dirname, '..', 'bin'), process.env.NITM_MANIFEST_SHA256);
    } else {
      throw new Error('Usage: v7-dist.js build SOURCE NEW_OUTPUT GO_VERSION SOURCE_REVISION | verify DIRECTORY TRUSTED_MANIFEST_SHA256 | check-package');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { build, verify, parseManifest, checkPackage, checkRuntimeAssets, runtimeFiles, targets, filename, manifestName };
