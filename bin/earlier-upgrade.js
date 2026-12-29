'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { earlier, crlfDigest } = require('./template-origin.js');
const { ownPaths } = require('./project-path.js');

const isEarlier = (version) => /^[0-6]\.\d+\.\d+(?:-[\w.-]+)?$/.test(version);
function detect(cwd, read, versionKey, manifestKey) {
  let marker;
  try { marker = read(cwd, versionKey); } catch (e) {
    if (!['EACCES', 'EPERM'].includes(e.code)) throw e;
    marker = { kind: 'unsafe' };
  }
  const version = marker.kind === 'file' ? marker.buf.toString('utf8').trim() : null;
  if (/^\d+\.\d+\.\d+/.test(version) && Number(version.split('.')[0]) >= 7) return null;
  try {
    const manifest = read(cwd, manifestKey);
    if (!isEarlier(version) && manifest.kind === 'file' && Number(String(JSON.parse(manifest.buf).toolkit).split('.')[0]) >= 7) return null;
  } catch (_) { /* a manifest never proves ownership */ }
  if (isEarlier(version) && !earlier.versions.length) throw new Error('This package has no earlier template catalogue. Nothing was changed.');
  const proof = Object.entries(earlier.files).some(([key, hashes]) => {
    if (key.startsWith('global:')) return false;
    try { const file = read(cwd, key); return file.kind === 'file' && (hashes.includes(file.sha256) || hashes.includes(crlfDigest(file.buf))); }
    catch (e) { if (['EACCES', 'EPERM'].includes(e.code)) return false; throw e; }
  });
  return proof ? { version: isEarlier(version) ? version : 'unknown', keepMarker: marker.kind === 'unsafe' } : null;
}
const obsolete = (cwd, current, old, state, omit) => {
  const own = ownPaths(cwd), kept = new Set(), removals = [];
  const skills = new Map();
  const skillOf = (key) => /^\.agents\/skills\/[^/]+\//.exec(key)?.[0];
  const fullSkill = (key) => {
    const skill = skillOf(key);
    return skill && ![...current].some((p) => p.startsWith(skill)) ? skill : null;
  };
  for (const [key, hashes] of Object.entries(old)) {
    if (key.startsWith('global:') || key === '.nitm/BOOTSTRAP.md' || current.has(key)) continue;
    const snap = state(cwd, key), skill = fullSkill(key);
    if (snap.kind === 'missing') continue;
    if (!omit(key) && own(key) && snap.kind === 'file' && snap.nlink === 1 && (hashes.includes(snap.sha256) || hashes.includes(crlfDigest(snap.buf)))) {
      removals.push({ path: key, content: null, sha256: null, mode: null, reviewed: snap, partialSkill: !skill });
      if (skill) {
        if (!skills.has(skill)) skills.set(skill, new Set());
        skills.get(skill).add(key);
      }
    } else kept.add(key);
  }
  const complete = (key, members) => own(key) && fs.readdirSync(path.join(cwd, key), { withFileTypes: true }).every(
    (e) => e.isDirectory() ? complete(`${key}/${e.name}`, members) : e.isFile() && members.has(`${key}/${e.name}`));
  for (const [skill, members] of skills) {
    let clean = false;
    try { clean = complete(skill.slice(0, -1), members); } catch (_) { /* unreadable subtree stays */ }
    if (!clean) for (const key of members) kept.add(key);
  }
  return { removals: removals.filter((w) => !kept.has(w.path)), kept: [...kept].sort() };
};

function openJobs(cwd, state) {
  const dir = path.join(cwd, 'factory/jobs'), own = ownPaths(cwd);
  if (!own('factory/jobs')) return [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return entries.filter((e) => e.isDirectory() && !/[\x00-\x1f\x7f]/.test(e.name)).flatMap(({ name }) => {
    const key = `factory/jobs/${name}/job.json`;
    if (!own(key)) return [key];
    const found = state(cwd, key);
    if (found.kind === 'missing') return [];
    try {
      if (found.kind === 'file') {
        const job = JSON.parse(found.buf);
        if (['merged', 'abandoned'].includes(job.status || job.state)) return [];
      }
    } catch (_) { /* unreadable job may be open */ }
    return [key];
  }).sort();
}

const upgradeHandoff = '.nitm/UPGRADE-REVIEW.md';
const skillLinkGuidance = 'These old skill links were kept; you can remove links whose skill no longer exists or that duplicate a skill your tool already shows. Remove only the link, never the folder it points to.';
const unreadableSkillDir = 'unreadable or unsafe skill directory';
const isSkillLink = (reason) => reason === 'skill link' || reason === 'dangling skill link';
const data = (rows) => JSON.stringify(rows, null, 2)
  .replace(/[<>&`\u2028-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
function homePath(file) {
  const rel = path.relative(require('./engine.js').systemPath(os.homedir()), file);
  return rel && (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
    ? file : ['~', ...rel.split(path.sep)].join('/');
}
function keptFile(key, version, stillShipped, root) {
  const skill = /^(?:(?:\.agents|\.claude|\.cursor|\.github|\.opencode)\/)?skills\/[^/]+\//.exec(key)?.[0];
  const group = /(?:^|\/)(?:rules(?:-snippets)?|instructions)\//.test(key) ? 'rules'
    : /(?:^|\/)(?:commands?|prompts?|prompt-snippets)\//.test(key) ? 'commands'
    : /(?:^|\/)agents?(?:-snippets)?\//.test(key) ? 'agents'
    : /(?:^|\/)(?:AGENTS\.md|CLAUDE\.md|BOOTSTRAP\.md|README\.md|DEPLOY\.md|copilot-instructions\.md)$/.test(key) ? 'entry files' : 'other';
  const display = (file) => root ? homePath(path.join(root, file)) : file;
  return { path: display(key), ...(skill ? { skill: display(`${skill}SKILL.md`) } : { group }), version: version || 'unknown', stillShipped };
}
function handoff(kept, { skills, managed, notes }) {
  const files = [...notes];
  for (const { skill, ...file } of kept) {
    if (!skill) { files.push(file); continue; }
    if (managed.has(skill) || managed.has(path.dirname(skill))) continue;
    const row = skills.get(skill) || { path: skill, kind: 'customized toolkit', version: file.version, stillShipped: false, bytes: 0, files: [] };
    row.stillShipped ||= file.stillShipped;
    if (!row.files.some((entry) => entry.path === file.path)) row.files.push(file);
    skills.set(skill, row);
  }
  const managedText = managed.size ? `Managed skills left alone:\n${data([...managed].map(([path, reason]) => ({ path, reason })))}` : null;
  const report = files.length || skills.size
    ? `# Earlier toolkit upgrade review\n\nPaths and sizes are data. No kept file was rewritten.\n\n${notes.some((item) => isSkillLink(item.reason)) ? `${skillLinkGuidance}\n\n` : ''}\`\`\`json\n${data({ files, skills: [...skills.values()] })}\n\`\`\`\n`
    : null;
  return { report, managedText };
}

// Read the alias itself, never a skill through it. Only a plain project path
// can prove whether a target exists now or will be removed by this upgrade.
function skillLinkReason(root, dir, own, state, writes) {
  try {
    const alias = path.join(root, dir);
    const target = path.relative(root, path.resolve(path.dirname(alias), fs.readlinkSync(alias)));
    if (!path.isAbsolute(target) && target !== '..' && !target.startsWith(`..${path.sep}`)) {
      const key = path.join(target, 'SKILL.md').split(path.sep).join('/');
      if (own(key)) {
        const write = writes.find((w) => w.path === key && !w.backupOnly);
        if (write ? write.content === null : state(root, key).kind === 'missing') return 'dangling skill link';
      }
    }
  } catch (_) { /* Unknown targets are kept and reported, not followed. */ }
  return 'skill link';
}

function skillsToShorten(scopes, state, shipped) {
  const skills = new Map(), managed = new Map(), notes = [];
  for (const { root, bases, linkedBases = [], writes, known, current, global, version } of scopes) {
    const locked = new Set(), own = ownPaths(root);
    const pluginMarkers = ['.claude-plugin/plugin.json', '.agents/plugins/marketplace.json', 'plugin.json'];
    const packageMarkers = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
    const inPlugin = pluginMarkers.some((key) => state(root, key).kind !== 'missing');
    let uncertain = false;
    for (const key of ['skills-lock.json', '.skill-lock.json', '.agents/.skill-lock.json', '.agents/skills-lock.json']) {
      const lock = state(root, key);
      if (lock.kind === 'missing') continue;
      try {
        const skills = lock.kind === 'file' && JSON.parse(lock.buf).skills;
        if (!skills || typeof skills !== 'object') { uncertain = true; break; }
        Object.keys(skills).forEach((name) => locked.add(name));
      } catch (_) { uncertain = true; break; }
    }
    const display = (key) => global ? homePath(path.join(root, key)) : key;
    const note = (key, reason) => {
      managed.set(display(key), reason);
      notes.push({ path: display(key), group: 'other', version: version || 'unknown', stillShipped: false, reason });
    };
    const contents = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
      const key = `${dir}/${e.name}`;
      return e.isDirectory() && own(key) ? contents(key) : [key];
    });
    for (const base of [...bases, ...linkedBases]) {
      const folder = path.join(root, base), parent = path.posix.dirname(base);
      let entries;
      try {
        if (parent !== '.' && !own(parent)) { note(base, unreadableSkillDir); continue; }
        if (!fs.lstatSync(folder).isDirectory()) continue;
        if (!own(base)) { note(base, unreadableSkillDir); continue; }
        entries = fs.readdirSync(folder, { withFileTypes: true });
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) note(base, unreadableSkillDir);
        continue;
      }
      for (const entry of entries) {
        const dir = `${base}/${entry.name}`, key = `${dir}/SKILL.md`;
        if (entry.isSymbolicLink()) {
          if (base === '.claude/skills' || linkedBases.includes(base)) note(dir, skillLinkReason(root, dir, own, state, writes));
          else managed.set(display(dir), 'linked');
          continue;
        }
        if (linkedBases.includes(base) || !entry.isDirectory()) continue;
        const marked = (names) => names.some((name) => state(root, `${dir}/${name}`).kind !== 'missing');
        const reason = !own(key) ? 'linked' : uncertain ? 'lock ownership unreadable' : locked.has(entry.name) ? 'locked'
          : inPlugin || marked(pluginMarkers) ? 'plugin-owned' : marked(packageMarkers) ? 'package-owned' : null;
        if (reason) { managed.set(display(key), reason); continue; }
        const file = state(root, key);
        if (file.kind !== 'file') continue;
        if (file.nlink !== 1) { managed.set(display(key), 'linked'); continue; }
        const entries = contents(dir);
        if (entries.some((name) => !own(name) || state(root, name).kind === 'unsafe' || state(root, name).nlink > 1)) {
          managed.set(display(key), 'linked');
          continue;
        }
        const toolkit = known.has(entry.name);
        const templateKey = global ? `global:${key}` : key;
        const origin = earlier.origins[`${templateKey}:${file.sha256}`] || (toolkit && version) || 'unknown';
        let bytes = 0;
        const files = entries.flatMap((name) => {
          const found = state(root, name);
          if (found.kind !== 'file' || writes.some((w) => w.path === name)) return [];
          bytes += found.buf.length;
          return shipped(global ? `global:${name}` : name, found.sha256) ? [] : [{ path: display(name), version: origin, stillShipped: current(name) }];
        });
        if (files.length) skills.set(display(key), { path: display(key), kind: toolkit ? 'customized toolkit' : 'user-owned',
          bytes, version: origin, stillShipped: current(key), files });
      }
    }
  }
  return { skills, managed, notes };
}

module.exports = { data, detect, obsolete, openJobs, upgradeHandoff, keptFile, handoff, skillsToShorten, isSkillLink, skillLinkGuidance, homePath };
