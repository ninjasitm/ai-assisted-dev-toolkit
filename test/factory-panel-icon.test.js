'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// OpenChamber draws the icon as a one-colour mask from a blob URL: only opacity counts and nothing else can load.
test('the panel icon is the NITM logo as a self-contained square mask', () => {
  const svg = read('extensions/factory/panel/icon.svg');
  const [, w, h] = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  assert.equal(w, h);
  const [, data] = svg.match(/<image [^>]*href="data:image\/png;base64,([A-Za-z0-9+/=]+)"/);
  const png = Buffer.from(data, 'base64');
  assert.equal(png.readUInt32BE(0), 0x89504e47);
  assert.ok([4, 6].includes(png[25]), 'the picture needs an alpha channel');
  assert.equal(png.readUInt32BE(16), Number(w));
  assert.deepEqual(svg.match(/(?:href|src|url)\s*[=(]\s*"?(?!data:)[^"\s]+/g), null);
  assert.ok(svg.length < 10000);
});
