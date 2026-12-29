'use strict';

const fs = require('node:fs');
const path = require('node:path');

const HOSTS = ['opencode', 'claude', 'codex'];
const TOOLS = ['git', 'go'];

function toolDirs(currentPath, isFile = file => {
  try { return fs.statSync(file).isFile(); } catch (_) { return false; }
}) {
  const found = {};
  for (const entry of (currentPath || '').split(';')) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!/^(?:[a-z]:[\\/]|\\\\)/i.test(dir)) continue;
    for (const tool of TOOLS) {
      if (!found[tool] && isFile(path.win32.join(dir, `${tool}.exe`))) found[tool] = dir;
    }
  }
  return found;
}

function isolatedPath({ platform, currentPath, fake, node, git, go, system, ci, pathExt = '', exists = fs.existsSync }) {
  if (platform !== 'win32') return currentPath;
  if (!fake || !node || !system) throw new Error('Windows test isolation requires fake, Node and system directories.');
  const tools = { git, go };
  for (const tool of TOOLS) {
    if (!tools[tool] && ci) throw new Error(`Windows CI test isolation requires ${tool}.exe on the original PATH.`);
  }
  const dirs = [...new Set([fake, node, ...TOOLS.map(tool => tools[tool]).filter(Boolean), system])];
  const extensions = new Set(['', '.exe', '.cmd', '.bat', '.com', ...pathExt.toLowerCase().split(';').filter(ext => /^\.[a-z0-9]+$/.test(ext))]);
  for (const dir of dirs) {
    if (dir === fake) continue;
    for (const host of HOSTS) {
      for (const ext of extensions) {
        if (exists(path.win32.join(dir, host + ext))) {
          throw new Error(`Windows test isolation refused: real ${host}${ext} is reachable in ${dir}.`);
        }
      }
    }
  }
  return dirs.join(';');
}

function windowsPath(fake) {
  const root = process.env.SystemRoot || process.env.WINDIR;
  if (!root) throw new Error('Windows test isolation requires SystemRoot.');
  const system = path.win32.join(root, 'System32');
  const tools = toolDirs(process.env.PATH);
  return isolatedPath({ platform: process.platform, currentPath: process.env.PATH, fake,
    node: path.win32.dirname(process.execPath), ...tools, system, ci: Boolean(process.env.CI), pathExt: process.env.PATHEXT });
}

module.exports = { isolatedPath, toolDirs, windowsPath };
