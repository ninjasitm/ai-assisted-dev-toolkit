'use strict';

const fs = require('node:fs');
const path = require('node:path');

function outside(file, cwd, platform) {
  const normal = (value) => platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const inside = (a, b) => normal(a) === normal(b) || normal(a).startsWith(normal(b) + path.sep);
  const real = platform === 'win32' ? fs.realpathSync.native : fs.realpathSync;
  return !inside(file, cwd) && !inside(real(file), real(cwd));
}
const pathName = (env) => Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
function searchPath(cwd, env, platform) {
  const windows = platform === 'win32';
  return (env[windows ? pathName(env) : 'PATH'] || '').split(windows ? ';' : path.delimiter)
    .map((dir) => windows ? dir.replace(/^"(.*)"$/, '$1') : dir)
    .filter((dir) => path.isAbsolute(dir) && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir) && (() => {
      try { return outside(dir, cwd, platform); } catch (_) { return false; }
    })());
}

// Never use a shell's implicit current-directory lookup, nor a project-local PATH entry or symlink.
function findOnPath(name, cwd, env = process.env, platform = process.platform) {
  for (const dir of searchPath(cwd, env, platform)) for (const ext of platform === 'win32' ? ['.exe', '.cmd'] : ['']) {
    const file = path.join(dir, name + ext);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile() && outside(file, cwd, platform)) return file;
    } catch (_) { /* not here */ }
  }
  return null;
}

function hostCommand(name, args, options = {}, platform = process.platform, project = options.cwd || process.cwd()) {
  if (platform !== 'win32') return [name, args, options];
  const env = options.env || process.env;
  const file = path.isAbsolute(name) ? name : findOnPath(name, project, env, platform);
  if (!file || !outside(file, project, platform)) throw new Error(`${name} was not found outside the project.`);
  if (/\.exe$/i.test(file)) return [file, args, options];
  if (!/\.cmd$/i.test(file) || /["%!\r\n]/.test(file) || args.some((arg) => !/^[\w@.+:/\\, ~-]*$/.test(arg)))
    throw new Error('Unsafe Windows command or arguments; nothing was run.');
  const trusted = searchPath(project, env, platform).join(';');
  const paths = Object.fromEntries(Object.keys(env).filter((key) => key.toUpperCase() === 'PATH').map((key) => [key, trusted]));
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH'));
  const quoted = args.map(arg => !arg || arg.includes(' ') ? `"${arg.replace(/\\+$/, '$&$&')}"` : arg);
  return [`"${file}"`, quoted, { ...options, shell: true, env: { ...clean, ...paths, NoDefaultCurrentDirectoryInExePath: '1' } }];
}

module.exports = { findOnPath, hostCommand };
