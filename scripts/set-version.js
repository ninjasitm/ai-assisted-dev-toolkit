#!/usr/bin/env node
'use strict';

// Every shipped version pin, set from one value.
//
//   node scripts/set-version.js 7.0.0-rc.1   set them all
//   node scripts/set-version.js --check      fail if any differs from package.json
//
// Not pins, and left alone: the CHANGELOG and the oldest release `upgrade` accepts (MIN_VERSION and
// the bootstrap guides).

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// One word and numbers after the dash, so the ".tgz" of a file name is never taken in.
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[A-Za-z][0-9A-Za-z-]*(?:\.\d+)*)?`;
const NAME = JSON.parse(read('package.json')).name;
const JSON_PIN = new RegExp(String.raw`("version":\s*")(${VERSION})(?=")`);
// The setup skill names no other version at all; the guides only pin after the package name.
const SKILL_PIN = new RegExp(String.raw`()(?<![\d.])(${VERSION})`, 'g');
const DOC_PIN = new RegExp(String.raw`(${NAME}@)(${VERSION})`, 'g');

const PINS = [
  ['package.json', JSON_PIN],
  ['extensions/factory/package.json', JSON_PIN],
  ['plugins/nitm-setup/plugin.json', JSON_PIN],
  ['plugins/nitm-setup/.claude-plugin/plugin.json', JSON_PIN],
  ['.antigravity-plugin/plugin.json', JSON_PIN],
  ['plugins/nitm-setup/skills/nitm-project-setup/SKILL.md', SKILL_PIN],
  ['README.md', DOC_PIN],
  ['INSTALL.md', DOC_PIN],
];

function main([value]) {
  const check = value === '--check';
  if (!check && !new RegExp(`^${VERSION}$`).test(value || '')) {
    console.error('Usage: node scripts/set-version.js <X.Y.Z or X.Y.Z-rc.N> | --check');
    return 1;
  }
  const want = check ? JSON.parse(read('package.json')).version : value;
  const wrong = [];
  const writes = [];
  for (const [file, pin] of PINS) {
    const text = read(file);
    const found = pin.global ? [...text.matchAll(pin)] : [pin.exec(text)].filter(Boolean);
    if (!found.length && pin !== DOC_PIN) wrong.push(`${file}: no version found`);
    for (const match of found) if (check && match[2] !== want) wrong.push(`${file}: ${match[2]}, not ${want}`);
    writes.push([file, text.replace(pin, (_, before) => `${before}${want}`)]);
  }
  if (wrong.length) {
    console.error([...new Set(wrong)].join('\n'));
    return 1;
  }
  if (check) console.log(`Every version pin is ${want}.`);
  else {
    for (const [file, text] of writes) fs.writeFileSync(path.join(ROOT, file), text);
    console.log(`Set ${writes.length} files to ${want}. Now add its CHANGELOG section.`);
  }
  return 0;
}

process.exitCode = main(process.argv.slice(2));
