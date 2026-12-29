'use strict';
// The restricted Git of a practice folder. Every operation takes typed fields and builds its own arguments.
// Git reads one configuration file, the exact text below: any other content refuses every operation, so no
// alias, filter, hook, external diff, signing program, editor, remote or include can be named anywhere.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { StopSession, ToolRefusal } = require('./profile');

const CONFIG = `[core]
	repositoryformatversion = 0
	filemode = true
	bare = false
	logallrefupdates = true
	hooksPath = /dev/null
	attributesFile = /dev/null
	excludesFile = /dev/null
	fsmonitor = false
	untrackedCache = false
	pager = cat
	editor = false
	autocrlf = false
	createObject = rename
[gc]
	auto = 0
[maintenance]
	auto = false
[commit]
	gpgSign = false
[tag]
	gpgSign = false
[submodule]
	recurse = false
[protocol]
	allow = never
`;
const NAME = 'Practice';
const EMAIL = 'practice@example.invalid';
const LIMIT = 40000; // bytes of output; a longer one says that it was cut

const ENV = {
  HOME: '/nonexistent', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EDITOR: 'false',
  GIT_AUTHOR_NAME: NAME, GIT_AUTHOR_EMAIL: EMAIL, GIT_COMMITTER_NAME: NAME, GIT_COMMITTER_EMAIL: EMAIL,
};

// Files that would let a repository point elsewhere, hide files or change what a commit means.
const FORBIDDEN = ['config.worktree', 'commondir', 'gitdir', 'worktrees', 'modules', 'hooks', 'shallow', 'info/attributes', 'info/exclude', 'info/grafts',
  'info/sparse-checkout', 'objects/info/alternates', 'objects/info/http-alternates', 'refs/replace', 'refs/remotes', 'MERGE_HEAD', 'rebase-merge', 'rebase-apply'];

/** Makes the practice folder's own repository, on "main", with one commit of everything in it. */
function createRepository(practice) {
  const git = (...a) => execFileSync('/usr/bin/git', ['-C', practice, ...a], { env: ENV, stdio: ['ignore', 'ignore', 'pipe'] });
  git('init', '-q', '--template=', '-b', 'main');
  fs.writeFileSync(path.join(practice, '.git', 'config'), CONFIG);
  git('add', '-A');
  git('commit', '-q', '-m', 'Start of the exercise');
}

function assertRepository(practice) {
  const dir = path.join(practice, '.git');
  const s = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!s || !s.isDirectory()) throw new ToolRefusal('refused: the practice folder is not its own repository');
  if (fs.lstatSync(path.join(dir, 'config')).size !== Buffer.byteLength(CONFIG) || fs.readFileSync(path.join(dir, 'config'), 'utf8') !== CONFIG) {
    throw new ToolRefusal('refused: the repository configuration changed');
  }
  for (const f of FORBIDDEN) if (fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })) throw new ToolRefusal(`refused: unexpected .git/${f}`);
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    for (const e of entries) {
      if (d === practice && e.name === '.git') continue;
      if (e.name.toLowerCase() === '.git') throw new ToolRefusal('refused: a second repository inside the practice folder');
      if (e.isDirectory()) walk(path.join(d, e.name));
    }
  };
  walk(practice);
}

/** One literal path inside the practice folder. An existing one is a regular file, or a folder where allowed. */
function literalPath(practice, p, { folders = false } = {}) {
  const parts = p.split('/');
  // eslint-disable-next-line no-control-regex
  if (!p || Buffer.byteLength(p) > 300 || /[\x00-\x1f\x7f\\]/.test(p) || !p.isWellFormed() || parts.some((x) => x === '' || x === '.' || x === '..')) {
    throw new ToolRefusal('refused: a path is relative to the practice folder, with no ".", "..", backslash or control character');
  }
  if (parts.some((x) => /^\.git(modules)?$/i.test(x))) throw new ToolRefusal('refused: Git\'s own files');
  let at = practice;
  for (const [n, x] of parts.entries()) {
    at = path.join(at, x);
    const s = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!s) break; // a deleted file; Git refuses one it does not know
    if (s.isSymbolicLink()) throw new StopSession('refused: the path reaches a link');
    const last = n === parts.length - 1;
    if (s.isDirectory() ? last && !folders : !last) throw new ToolRefusal('refused: the requested path is not a file');
    if (!s.isDirectory() && (!s.isFile() || s.nlink !== 1)) throw new StopSession('refused: the path reaches a linked or special file');
  }
  return p;
}

const REF = '^(?:HEAD|[A-Za-z0-9][A-Za-z0-9._/-]{0,99})(?:~[0-9]{1,3})?$';
const BRANCH = '^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$';
const text = (description, more) => ({ type: 'string', maxLength: 100, description, ...more });
const BASE = 'refs/heads/main'; // every practice repository starts here, and nothing can move it
const paths = (description) => ({ type: 'array', maxItems: 50, items: { type: 'string', maxLength: 300 }, description });

// git(args, { write }) runs one contained Git and gives { code, out }. write: true for the repository and files,
// 'objects' for new objects only: the index, files, branches and HEAD are then mounted read-only.
async function commit(git, ref) {
  const r = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  const sha = r.out.trim();
  if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) throw new ToolRefusal('refused: no such commit');
  return sha;
}

const OPERATIONS = {
  git_status: {
    description: 'git status --porcelain',
    properties: { untracked: text('--untracked-files', { enum: ['no', 'normal', 'all'] }), paths: paths('only these files or folders') },
    required: [],
    run: ({ untracked = 'normal', paths: list = [] }, { git, practice }) => git(['status', '--porcelain', '--ignore-submodules=all', `--untracked-files=${untracked}`, '--',
      ...list.map((p) => literalPath(practice, p, { folders: true }))]),
  },
  git_diff: {
    description: 'git diff: unstaged changes, staged ones (--cached), or base...head. New files are not shown until staged.',
    properties: { staged: { type: 'boolean', description: '--cached' }, base: text('commit or branch before "..."', { pattern: REF }), head: text('commit or branch after "...", HEAD if left out', { pattern: REF }),
      summary: { type: 'boolean', description: '--stat' }, paths: paths('only these files or folders') },
    required: [],
    run: async ({ staged, base, head, summary, paths: list = [] }, { git, practice }) => {
      if ((staged && base) || (head && !base)) throw new ToolRefusal('refused: give "staged", or "base" with an optional "head"');
      const range = base ? [`${await commit(git, base)}...${await commit(git, head || 'HEAD')}`] : [];
      return git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', ...(staged ? ['--cached'] : []), ...(summary ? ['--stat'] : []), ...range, '--',
        ...list.map((p) => literalPath(practice, p, { folders: true }))]);
    },
  },
  git_head: {
    description: 'git rev-parse HEAD and git branch --show-current; with "ref", git rev-parse of that commit or branch.',
    properties: { ref: text('commit or branch, such as main or HEAD~1', { pattern: REF }) },
    required: [],
    run: async ({ ref }, { git }) => {
      if (ref) return { code: 0, out: `${await commit(git, ref)}\n` };
      return { code: 0, out: `${await commit(git, 'HEAD')}\nbranch: ${(await git(['branch', '--show-current'])).out.trim() || 'none'}\n` };
    },
  },
  git_merge_check: {
    description: 'git merge-tree --write-tree main factory/<id>, for the job branch that is checked out: exit 0 without conflicts, 1 with them. Merges nothing.',
    properties: {},
    required: [],
    run: async (_, { git }) => {
      const branch = (await git(['symbolic-ref', '--quiet', 'HEAD'])).out.trim();
      if (!/^refs\/heads\/factory\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(branch)) throw new ToolRefusal('refused: no job branch (factory/<id>) is checked out');
      return git(['merge-tree', '--write-tree', await commit(git, BASE), await commit(git, branch)], { write: 'objects' });
    },
  },
  git_create_branch: {
    description: 'git switch -c <name> <from>, where <from> is the commit already checked out.',
    properties: { name: text('new branch', { pattern: BRANCH }), from: text('branch or commit it starts at', { pattern: REF }) },
    required: ['name', 'from'],
    run: async ({ name, from }, { git }) => {
      if (await commit(git, from) !== await commit(git, 'HEAD')) throw new ToolRefusal('refused: "from" is not what is checked out, so files would change');
      return git(['switch', '--no-overwrite-ignore', '--no-track', '-c', name], { write: true });
    },
  },
  git_stage: {
    description: 'git add -- <paths>',
    properties: { paths: paths('exact files') },
    required: ['paths'],
    run: ({ paths: list }, { git, practice }) => git(['add', '--', ...some(practice, list)], { write: true }),
  },
  git_commit: {
    description: 'git commit --only -m <message> -- <paths>',
    properties: { message: text('commit message', { maxLength: 2000 }), paths: paths('exact files, already tracked or staged') },
    required: ['message', 'paths'],
    run: ({ message, paths: list }, { git, practice }) => {
      // eslint-disable-next-line no-control-regex
      if (!message.trim() || /[\x00-\x09\x0b-\x1f\x7f]/.test(message)) throw new ToolRefusal('refused: a message is plain text');
      return git(['commit', '--no-verify', '--no-gpg-sign', '--only', `--message=${message}`, '--', ...some(practice, list)], { write: true });
    },
  },
};

function some(practice, list) {
  if (!list.length) throw new ToolRefusal('refused: name the exact files');
  return list.map((p) => literalPath(practice, p));
}

/** The arguments of one Git run in the practice folder. Reading takes no lock and writes nothing. */
const command = (practice, args, write) => ['/usr/bin/git', `--git-dir=${practice}/.git`, `--work-tree=${practice}`, '--no-pager', ...(write ? [] : ['--no-optional-locks']), ...args];

module.exports = { OPERATIONS, ENV, LIMIT, CONFIG, createRepository, assertRepository, literalPath, command };
