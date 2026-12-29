'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { gunzipSync } = require('zlib');

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isText = (bytes, text) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) && Buffer.from(text).equals(bytes);
function crlfDigest(bytes) {
  if (!bytes) return null;
  const text = bytes.toString('utf8');
  if (!text.includes('\r\n') || !isText(bytes, text)) return null;
  const lf = text.replace(/\r\n/g, '\n');
  return lf.includes('\r') || /(?<!\r)\n/.test(text) ? null : hash(Buffer.from(lf));
}
function preserveCRLF(bytes, crlf) {
  if (!crlf || !bytes) return bytes;
  const text = bytes.toString('utf8');
  return isText(bytes, text) && !text.replace(/\r\n/g, '').includes('\r')
    ? Buffer.from(text.replace(/(?<!\r)\n/g, '\r\n')) : bytes;
}
let sources;
const hashes = new Map();
const historyFile = path.join(__dirname, 'template-history.json');
const history = fs.existsSync(historyFile) ? JSON.parse(fs.readFileSync(historyFile)) : {};
const earlierFile = path.join(__dirname, 'earlier-template-history.json.gz');
let earlier, earlierAvailable = false;
try {
  earlier = JSON.parse(gunzipSync(fs.readFileSync(earlierFile)));
  if (!Array.isArray(earlier.versions) || !earlier.files || typeof earlier.files !== 'object' || !earlier.origins || typeof earlier.origins !== 'object')
    throw new Error('Invalid earlier template history');
  earlierAvailable = true;
} catch (_) {
  earlier = { versions: [], files: {}, origins: {} };
}
function rawHashes(key, cli) {
  if (!sources) {
    sources = new Map();
    for (const type of ['repo', 'monorepo']) {
      for (const rel of cli.templateFiles(type)) {
        const target = cli.installName(rel).split(path.sep).join('/');
        if (!sources.has(target)) sources.set(target, []);
        sources.get(target).push(path.join(__dirname, '..', 'src', type, rel));
      }
    }
  }
  if (!hashes.has(key)) hashes.set(key, (sources.get(key) || []).map((file) => hash(fs.readFileSync(file))));
  return hashes.get(key);
}

// Only package bytes (including exact rendered variants), or release hashes
// compiled into the package. A project's manifest is never an input.
function isShippedTemplate(key, digest, shipped) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return false;
  const cli = require('./cli.js');
  const historical = cli.KNOWN_HISTORICAL;
  if (Object.hasOwn(historical, key) && historical[key].includes(digest)) return true;
  if (Object.hasOwn(earlier.files, key) && earlier.files[key].includes(digest)) return true;
  if (Object.values(history).some((release) => Object.hasOwn(release, key) && release[key].includes(digest))) return true;
  for (const candidate of shipped || rawHashes(key, cli)) if (candidate === digest) return true;
  return false;
}

function isShippedCommand(scope, name, digest) {
  return isShippedTemplate(`config-command:${scope}:${name}`, digest, []);
}

module.exports = { isShippedTemplate, isShippedCommand, earlier, earlierAvailable, crlfDigest, preserveCRLF };
