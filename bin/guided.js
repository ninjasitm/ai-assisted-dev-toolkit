'use strict';

// The guided installer's questions. Only a terminal is asked; tests replace `io` or pipe the answers into a
// preloaded terminal.

const fs = require('fs');
const tty = require('tty');

const io = {
  isatty: (fd) => tty.isatty(fd),
  read() {
    const buf = Buffer.alloc(1024);
    for (;;) {
      try { return buf.toString('utf8', 0, fs.readSync(0, buf, 0, buf.length, null)); } catch (ex) {
        if (ex.code !== 'EAGAIN') return '';
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  },
  write: (text) => process.stdout.write(text),
};

// Input read past the line being answered. A terminal gives one line per read; a pipe gives them all.
let rest = '';

// One line, trimmed. Closed or unreadable input is an empty answer.
function ask(question) {
  io.write(`${question} `);
  while (!rest.includes('\n')) {
    const more = io.read();
    if (!more) {
      io.write('\n');
      break;
    }
    rest += more;
  }
  const end = rest.indexOf('\n');
  const line = end < 0 ? rest : rest.slice(0, end);
  rest = end < 0 ? '' : rest.slice(end + 1);
  return line.trim();
}

// Default no.
const yes = (question) => /^y(es)?$/i.test(ask(`${question} [y/N]`));

const terminal = () => io.isatty(0) && io.isatty(1);

// Preview, then ask: the default in a terminal unless a flag already says what to do.
const guided = (flags) => !flags.dryRun && flags.expect === undefined && !flags.apply && terminal();

module.exports = { io, ask, yes, terminal, guided };
