'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('the package includes notices for the attributed MIT projects', () => {
  const root = path.join(__dirname, '..');
  const pack = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: root, encoding: 'utf8', timeout: 120000, shell: process.platform === 'win32' });
  assert.equal(pack.status, 0, pack.stderr);
  assert.ok(JSON.parse(pack.stdout)[0].files.some((file) => file.path === 'THIRD-PARTY-NOTICES.md'));
  const notices = fs.readFileSync(path.join(root, 'THIRD-PARTY-NOTICES.md'), 'utf8');
  for (const project of ['obra/superpowers', 'mattpocock/skills', 'DietrichGebert/ponytail', 'affaan-m/ECC']) {
    const section = notices.split(`## ${project}\n`)[1]?.split('\n## ')[0];
    assert.ok(section, `missing ${project}`);
    assert.match(section, /Copyright \(c\) \d{4} [^\n]+/);
  }
  for (const copyright of [
    'Copyright 2009 The Go Authors.',
    'Copyright (c) 2014 - 2022 Knut Sveidqvist',
    'Copyright (c) 2026 kepano',
    'Copyright 2020 The Inter Project Authors (https://github.com/rsms/inter)',
    'Copyright 2020 The Archivo Project Authors (https://github.com/Omnibus-Type/Archivo)',
    'Copyright (c) 2025 Bohdan Triapitsyn',
    'Copyright (c) 2025 Colin McDonnell',
  ]) assert.ok(notices.includes(copyright), `missing ${copyright}`);
  const fontLicense = fs.readFileSync(path.join(root, 'internal/factoryui/web/fonts/LICENSE-Inter.txt'), 'utf8');
  assert.ok(notices.includes(fontLicense.slice(fontLicense.indexOf('SIL OPEN FONT LICENSE Version 1.1')).trim()));
  const mermaid = fs.readFileSync(path.join(root, 'internal/factoryui/web/vendor/LICENSE-mermaid.txt'), 'utf8');
  const mit = mermaid.slice(mermaid.indexOf('Permission is hereby'), mermaid.indexOf('\n\nThird-party notices')).trim();
  assert.ok(notices.includes(mit), 'missing MIT license');
  for (const entry of ['d3-selection@3.0.0', 'd3-shape@3.2.0', 'dagre-d3-es@7.0.14',
    'khroma@2.1.0', 'dompurify@3.4.17', 'langium@4.4.0', 'chevrotain@13.2.0',
    '@braintree/sanitize-url@7.1.2', '@iconify/utils@3.0.2', 'roughjs@4.6.6',
    'dayjs@1.11.21', 'stylis@4.3.6', 'marked@16.3.0', 'lodash-es@4.18.1',
    'ts-dedent@2.2.0']) {
    assert.ok(notices.includes(entry), `missing bundled dependency ${entry}`);
  }
  const inventory = notices.split('## Mermaid build dependencies\n')[1].split('\n### ISC license')[0];
  const entries = inventory.split('\n').filter((line) => line.startsWith('- `'));
  assert.ok(entries.length >= 70);
  for (const line of entries) {
    assert.match(line, /^- `[^`]+@\d[^`]*` — (?:MIT|ISC|BSD-3-Clause|Apache-2\.0|Unlicense)(?: \+ (?:MIT|ISC|BSD-3-Clause|Apache-2\.0|Unlicense))* — .*(?:[Cc]opyright|\(c\)|[Pp]ublic domain)/);
  }
  for (const heading of ['## MIT License', '### ISC license',
    '### BSD-3-Clause (Mermaid dependencies)', '### Unlicense', '### Apache-2.0 license']) {
    assert.ok(notices.includes(heading), `missing ${heading}`);
  }
  assert.ok(notices.includes('Permission to use, copy, modify, and/or distribute this software for any purpose'));
  assert.ok(notices.includes('Apache License\n                           Version 2.0, January 2004'));
  assert.ok(notices.includes('END OF TERMS AND CONDITIONS'));
  assert.ok(notices.includes('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND'));
  assert.ok(notices.includes('This is free and unencumbered software released into the public domain.'));
  assert.ok(notices.includes('Neither the name of the author nor the names of contributors'));
  assert.ok(notices.includes('Copyright 2002 Cynthia Brewer, Mark Harrower, and The Pennsylvania State University'));
  assert.ok(notices.includes(`Copyright 2009 The Go Authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google LLC nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`));
});
