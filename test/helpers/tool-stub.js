'use strict';

const fs = require('node:fs');
const path = require('node:path');

module.exports = function toolStub(directory, name, source) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
  if (process.platform === 'win32') {
    fs.writeFileSync(`${file}.cmd`, `@"${process.execPath}" "%~dp0${name}" %*\r\n`);
  }
  return process.platform === 'win32' ? `${file}.cmd` : file;
};
