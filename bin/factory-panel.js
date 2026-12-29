'use strict';

// `factory panel`: writes the OpenChamber extension as one zip that holds everything its service
// needs, with the engine for this computer only (all six exceed OpenChamber's 40 MB limit).
// OpenChamber copies a zip into its own data folder, so where it is installed is OpenChamber's choice.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const engineMod = require('./engine.js');

const ROOT = path.join(__dirname, '..');
const EXTENSION = ['package.json', 'service/main.js', 'panel/index.html', 'panel/main.js', 'panel/app.css', 'panel/icon.svg'];
// OpenChamber's limits for an extension archive.
const MAX_ZIPPED = 20 * 1024 * 1024;
const MAX_UNPACKED = 40 * 1024 * 1024;
const MAX_FILES = 500;

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// A plain zip: deflated entries with sizes in the local headers, no extras, a fixed timestamp.
function zip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const label = Buffer.from(name);
    // Version 2.0, no flags, deflate, 1980-01-01 00:00, CRC, sizes, name length, no extra.
    const common = Buffer.alloc(26);
    [20, 0, 8, 0, 0x21].forEach((value, i) => common.writeUInt16LE(value, i * 2));
    [crc32(data), packed.length, data.length].forEach((value, i) => common.writeUInt32LE(value, 10 + i * 4));
    common.writeUInt16LE(label.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), common, label, packed]);
    const entry = Buffer.alloc(14);
    entry.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00'), common, entry, label]));
    parts.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

// Everything in the zip but the engine program, as [name in the zip, bytes]. Without a packaged
// engine (a source checkout) the manifest and pin are left out.
function layout() {
  const read = (file) => fs.readFileSync(path.join(ROOT, file));
  const shipped = JSON.parse(read('package.json')).files;
  const source = [];
  const walk = (rel) => {
    const full = path.join(ROOT, rel);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) throw new Error(`Package data is a symbolic link: ${rel}`);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) {
        if (rel === 'bin' && (name === 'nitm-engine' || name === 'nitm-engine.sha256')) continue;
        walk(`${rel}/${name}`);
      }
    } else if (st.isFile()) source.push([rel, read(rel), st.mode & 0o111 ? 0o700 : 0o600]);
    else throw new Error(`Package data is not a regular file: ${rel}`);
  };
  for (const dir of ['bin', 'src']) {
    if (!shipped.includes(dir)) throw new Error(`Package does not ship ${dir}; cannot build the panel.`);
    walk(dir);
  }
  for (const name of shipped.filter((file) => file.startsWith('bin/') || file.startsWith('src/'))) {
    if (!fs.lstatSync(path.join(ROOT, name)).isFile()) throw new Error(`Package file is missing: ${name}`);
  }
  for (const [name, bytes] of source.filter(([file]) => file.startsWith('bin/') && file.endsWith('.js'))) {
    for (const match of bytes.toString('utf8').matchAll(/require\(['"](\.{1,2}\/[^'"]+)['"]\)/g)) {
      try { require.resolve(path.resolve(ROOT, path.dirname(name), match[1])); }
      catch (_) { throw new Error(`Package dependency is missing: ${name} -> ${match[1]}`); }
    }
  }
  const packageFile = read('extensions/factory/package.json');
  const data = Buffer.from(JSON.stringify({ files: [
    ...source.map(([name, bytes, mode]) => [name, mode, bytes.toString('base64')]),
    ['package.json', 0o600, packageFile.toString('base64')],
  ] }));
  const compressed = zlib.gzipSync(data, { level: 9 });
  return [
    ...EXTENSION.map((file) => [file, read(`extensions/factory/${file}`)]),
    ['bin/engine.js', read('bin/engine.js')],
    ['service/toolkit.json.gz', compressed],
    ['service/toolkit.sha256', Buffer.from(`${crypto.createHash('sha256').update(compressed).digest('hex')}\n`)],
    // The diagram library goes beside the service, which hands it to the panel.
    ['service/mermaid.tiny.js.gz', read('internal/factoryui/web/vendor/mermaid.tiny.js.gz')],
    ['service/LICENSE-mermaid.txt', read('internal/factoryui/web/vendor/LICENSE-mermaid.txt')],
    ...['scripts/v7-dist.js', 'bin/nitm-engine.sha256', 'bin/nitm-engine/manifest.json']
      .filter((file) => !file.includes('nitm-engine') || fs.existsSync(path.join(ROOT, file)))
      .map((file) => [file, read(file)]),
  ];
}

// The panel files must be the ones the release recorded. Line endings do not count, as in the build.
function checkPanel(files) {
  const refused = (file) => new engineMod.EngineIntegrityError(`Panel integrity check failed: ${file} is not the released file. Nothing was written.`);
  let outputs;
  try {
    ({ outputs } = JSON.parse(fs.readFileSync(path.join(ROOT, 'extensions/factory/panel/build.json'), 'utf8')));
  } catch {
    throw refused('panel/build.json');
  }
  for (const name of ['main.js', 'app.css', 'index.html']) {
    const data = files.find(([file]) => file === `panel/${name}`)[1];
    const hash = crypto.createHash('sha256').update(data.toString('utf8').replace(/\r\n/g, '\n')).digest('hex');
    if (hash !== outputs?.[name]) throw refused(`panel/${name}`);
  }
}

function archive(engine) {
  const program = fs.readFileSync(engine.file);
  if (crypto.createHash('sha256').update(program).digest('hex') !== engine.sha256) {
    throw new engineMod.EngineIntegrityError('Engine integrity check failed: it changed after verification. Nothing was written.');
  }
  const files = [...layout(), [`bin/nitm-engine/${path.basename(engine.file)}`, program]];
  checkPanel(files);
  const bytes = zip(files);
  if (files.length > MAX_FILES || bytes.length > MAX_ZIPPED || files.reduce((n, [, data]) => n + data.length, 0) > MAX_UNPACKED) {
    throw new Error('The panel is larger than OpenChamber accepts. Nothing was written.');
  }
  return bytes;
}

// Parentheses and quotes are encoded too, so the link survives inside Markdown.
const encode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// `out` is a new .zip file; without it the zip goes into a new private temporary folder.
function cmdFactoryPanel({ link = false, out } = {}) {
  const say = (text) => process.stdout.write(`${text}\n`);
  const fail = (text) => { process.stderr.write(`${text}\n`); return 1; };
  if (out !== undefined && !/\.zip$/i.test(out)) return fail('--out needs a file name ending in .zip.');
  let engine;
  let file;
  let made;
  try {
    engine = engineMod.resolveEngine();
    if (engine.status !== 'verified') return fail(`factory panel needs the packaged engine, which is ${engine.status}: ${engine.reason}.`);
    const bytes = archive(engine);
    if (out === undefined) {
      made = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nitm-factory-panel-'));
      file = path.join(made, `factory-panel-${require('../package.json').version}-${engine.target}.zip`);
    } else {
      file = path.resolve(out);
    }
    fs.writeFileSync(file, bytes, { flag: 'wx' });
  } catch (ex) {
    if (made) fs.rmSync(made, { recursive: true, force: true });
    if (ex.code === 'EEXIST') return fail(`${file} already exists; it was not replaced.`);
    return fail(ex.message);
  }
  say(`Factory panel for OpenChamber, for ${engine.target}:\n\n  ${file}\n`);
  say(`In OpenChamber: Settings > Extensions > Add, give it this file, then approve it.
It asks for full account access: its service runs as you.

To update: run this command with the new version and add the new zip. OpenChamber does not check
zips for updates. It says the extension is already installed: choose Reinstall, then approve again.

The zip works only on ${engine.target}: run this on the computer that runs the OpenChamber server.
OpenChamber keeps its own copy, so delete this file once the panel is installed.`);
  if (link) say(`\nLink for OpenChamber chat:\n\n  openchamber://extensions/install?path=${encode(file)}`);
  return 0;
}

module.exports = { cmdFactoryPanel, layout };
