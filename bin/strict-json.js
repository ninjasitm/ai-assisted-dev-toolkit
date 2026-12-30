'use strict';

// V8 can quote input (and, on newer Node versions, omit the position).
// Report only an offset, using the JSONC parser to locate a rejected token
// when V8 does not say where it is. JSON.parse still decides what is valid.
function parseJson(text) {
  try { return JSON.parse(text); } catch (error) {
    let offset = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message)?.[1];
    if (offset === undefined && /^Unexpected end of JSON input/.test(error.message)) offset = text.length;
    if (offset === undefined) {
      try { require('./v7-setup.js').parseJsonc(text, { strict: true }); } catch (fallback) {
        offset = / at offset (\d+)$/.exec(fallback.message)?.[1];
      }
    }
    throw new SyntaxError(`invalid JSON at position ${offset ?? text.search(/\S|$/)}`);
  }
}

// JSON.parse alone keeps the last duplicate key; reject them at every object depth.
function strictJson(text) {
  const value = parseJson(text);
  const stack = [];
  const tokens = [...text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:]/g)];
  for (let i = 0; i < tokens.length; i++) {
    const [token] = tokens[i];
    if (token === '{' || token === '[') stack.push(new Set());
    else if (token === '}' || token === ']') stack.pop();
    else if (token[0] === '"' && tokens[i + 1]?.[0] === ':') {
      const key = JSON.parse(token);
      if (stack[stack.length - 1].has(key)) throw new Error(`Duplicate JSON key at position ${tokens[i].index}`);
      stack[stack.length - 1].add(key);
    }
  }
  return value;
}

const TOOLKIT_GROUPS = ['claude', 'codex', 'copilot', 'cursor', 'opencode', 'antigravity',
  'factory', 'prisma', 'bkt-cli', 'gh-cli', 'glab-cli', 'acli', 'linear-cli'];

function shown(value) {
  const text = JSON.stringify(value);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function toolkitRecord(text, root) {
  if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('settings file is too large');
  const config = strictJson(text);
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Invalid record: ${shown(config)}`);
  for (const [key, value] of Object.entries(config)) {
    if ((key === 'mode' && !['project', 'global'].includes(value)) ||
        (key === 'hooks' && typeof value !== 'boolean') ||
        (['exclude', 'only', 'denyRules', 'setupPluginHosts', 'notNeeded', 'placeholderDocs'].includes(key) && !Array.isArray(value))) {
      throw new Error(`Invalid setting ${shown(key)}: ${shown(value)}`);
    }
    if (key === 'exclude' || key === 'only') {
      for (const group of value) {
        if (!TOOLKIT_GROUPS.includes(group)) throw new Error(`Unknown group ${shown(group)} for --${key}. Valid groups: ${TOOLKIT_GROUPS.join(', ')}`);
      }
    }
    if (key === 'setupPluginHosts') {
      for (const host of value) {
        if (!['claude', 'codex', 'opencode'].includes(host)) throw new Error(`Invalid setting ${shown(key)}: ${shown(host)}`);
      }
    }
    if (key === 'notNeeded' && value.some((entry) => !['deploy.guide', 'design.guide'].includes(entry)))
      throw new Error(`Invalid setting ${shown(key)}: ${shown(value)}`);
    if (key === 'placeholderDocs') {
      if (value.length > 100) throw new Error(`Invalid setting ${shown(key)}: too many paths`);
      for (const file of value) {
        if (typeof file !== 'string' || !file || Buffer.byteLength(file) > 1024 ||
            /[\x00-\x1f\x7f-\x9f\u2028\u2029\\:*?[\]{}<>|"]/.test(file) ||
            file.split('/').some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part)))
          throw new Error(`Invalid setting ${shown(key)}: ${shown(file)}`);
        if (root) {
          const fs = require('fs'), path = require('path');
          let current = root;
          const parts = file.split('/');
          for (let i = 0; i < parts.length; i++) {
            current = path.join(current, parts[i]);
            let st;
            try { st = fs.lstatSync(current); } catch (_) { break; }
            if (st.isSymbolicLink()) break;
            if (i === parts.length - 1 && st.isDirectory())
              throw new Error(`Invalid setting ${shown(key)}: ${shown(file)}`);
            if (!st.isDirectory()) break;
          }
        }
      }
    }
  }
  return config;
}

module.exports = { parseJson, strictJson, toolkitRecord, TOOLKIT_GROUPS };
