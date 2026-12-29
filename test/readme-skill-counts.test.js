require('./helpers/tmp-clean.js');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
require('./helpers/no-real-hosts.js');
const inventory = require('../bin/global-inventory.json');

test('README and AGENTS.md skill counts match the inventory', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const global = inventory.skills.global.length;
  const local = inventory.skills.project.length;
  const readme = read('README.md');
  assert.ok(readme.includes(`${global} portable skills (of ${global + local}; the other ${local} are project-only)`));
  assert.ok(readme.includes(`**${global + local} pre-installed universal skills**`));
  assert.ok(read('AGENTS.md').includes(`${global + local} pre-installed universal skills`));
});
