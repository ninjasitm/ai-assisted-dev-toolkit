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

// One line, trimmed, or null when input is closed or unreadable: that is never a yes.
function ask(question) {
  io.write(`${question} `);
  while (!rest.includes('\n')) {
    const more = io.read();
    if (!more) {
      io.write('\n');
      rest = '';
      return null;
    }
    rest += more;
  }
  const end = rest.indexOf('\n');
  const line = end < 0 ? rest : rest.slice(0, end);
  rest = end < 0 ? '' : rest.slice(end + 1);
  return line.trim();
}

// Default no.
const yes = (question) => /^y(es)?$/i.test(ask(`${question} [y/N]`) || '');

const terminal = () => io.isatty(0) && io.isatty(1);

// Preview, then ask: the default in a terminal unless a flag already says what to do.
const guided = (flags) => !flags.dryRun && flags.expect === undefined && !flags.apply && terminal();

// What the installer can settle before the agent starts. Only these words reach the prompt.
const SETTLED = { plugin: 'setup plugin registered', hooks: 'hooks on', merge: 'merge mode set to push-mr',
  autoPR: 'automatic pull requests on', retro: 'retro reports on', panel: 'Factory panel zip built' };
const DECLINED = { plugin: 'setup plugin', hooks: 'hooks', autoPR: 'automatic pull requests', retro: 'retro reports', panel: 'Factory panel' };

// The tools the combined setup plugin question covers, and whether hooks work there. A tool that gets hooks
// changes only its own line. Codex has no project scope and is asked on its own.
const PLUGIN_TOOLS = {
  opencode: { hooks: true },
  claude: { hooks: true },
};

// The one source of the closing prompt. `from` and `to` are checked versions; `from` is null for a fresh
// install and '' when an earlier version cannot be named.
function bootstrapPrompt({ from, to, settled = [], declined = [], pendingPR = false, source, packageRoot, panel }) {
  const lines = [
    'Read and follow .nitm/BOOTSTRAP.md to finish setting up the NITM toolkit in this project.',
    from === null ? `This is a fresh install of toolkit ${to}.`
      : from === to ? `This project is at toolkit ${to}.`
        : from ? `This project was upgraded from toolkit ${from} to ${to}.`
          : `This project was upgraded from an earlier toolkit to ${to}.`,
  ];
  if (packageRoot && source !== 'published') {
    const folder = JSON.stringify(packageRoot);
    const use = `use the package that ran this installer, ${folder}.`;
    lines.push('Toolkit source: ' + (source === 'missing' ? `version ${to} is not on npm; ${use}`
      : source === 'recorded' ? `this project registered the package that ran this installer; use ${folder}.`
        : `if npm can't supply version ${to}, ${use}`));
  }
  if (settled.length) lines.push(`Already settled by the installer, so don't ask about it again: ${settled.map((k) => SETTLED[k]).join(', ')}.`);
  if (pendingPR) lines.push('Automatic pull requests: the user said yes; turn them on with `node "$SOURCE_ROOT/bin/cli.js" engine run -- factory auto-pr on` once the Factory settings are filled in.');
  if (declined.length) lines.push(`Declined in the installer just now, so don't ask again: ${declined.map((k) => DECLINED[k]).join(', ')}.`);
  if (panel) lines.push(`Factory panel: run the final doctor from this project using the verified source before cleanup; if the final doctor still reports \`Suggestion: the Factory panel is …\` (missing or out of date), end your final reply in OpenChamber with [Install the Factory panel](${panel.link}); elsewhere, name the zip ${JSON.stringify(panel.file)} and tell me to use OpenChamber ${panel.step} (if the zip is gone, rebuild it before source cleanup with \`node "$SOURCE_ROOT/bin/cli.js" factory panel --link\` and use the new link or path); otherwise, including if doctor can't run, don't mention panel installation.`);
  return lines;
}

module.exports = { io, ask, yes, terminal, guided, bootstrapPrompt, PLUGIN_TOOLS };
