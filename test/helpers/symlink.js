'use strict';

const fs = require('node:fs');

module.exports = function symlink(t, target, link, type) {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES')) {
      t.skip(`Windows refused symlink creation: ${error.code}`);
      return false;
    }
    throw error;
  }
};
