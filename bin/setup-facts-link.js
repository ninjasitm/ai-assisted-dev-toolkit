'use strict';

const path = require('path');
const { Worker } = require('worker_threads');

const MAX_LINE = 1024 * 1024;
const DEADLINE = 7000;
const MODULE = path.join(__dirname, 'doctor-facts.js');
const PRACTICE = path.join(__dirname, 'practice-link.js');
const REMOVER = path.join(__dirname, 'remove-unneeded.js');
const OPS = ['setup.facts', 'setup.remove', 'setup.mark'];
const CLI = path.join(__dirname, 'cli.js');
const MAX_TOPICS = 16;

// The topics of a removal: names and digests only, never a path.
const validTopics = (topics) => Array.isArray(topics) && topics.length > 0 && topics.length <= MAX_TOPICS &&
  topics.every((t) => t && typeof t === 'object' && Object.keys(t).length === 2 &&
    typeof t.id === 'string' && /^[a-z]+(:[a-z]+)?$/.test(t.id) && typeof t.digest === 'string' && /^[a-f0-9]{64}$/.test(t.digest)) &&
  new Set(topics.map((t) => t.id)).size === topics.length;
const VERSION = require('../package.json').version;
const EMPTY_DEFINITIONS = '0'.repeat(64);

// A worker keeps a synchronous or stuck facts calculation off the pipe's event loop.
const WORKER = `
const { parentPort, workerData } = require('worker_threads');
(async () => {
  let fn;
  let removal;
  if (workerData.topics) {
    try {
      const { changed, failed, held } = require(workerData.remover).remove(workerData.root, workerData.topics,
        { onDelete: () => parentPort.postMessage({ deleting: true }) });
      removal = { changed, failed, held };
    } catch (_) { return parentPort.postMessage({ code: 'failed' }); }
  }
  if (workerData.mark) {
    try { require(workerData.cli).setNotNeeded(workerData.root, workerData.mark.id, workerData.mark.notNeeded); }
    catch (_) { return parentPort.postMessage({ code: 'refused' }); }
    parentPort.postMessage({ marked: true });
  }
  try {
    if (workerData.source) fn = (0, eval)('(' + workerData.source + ')');
    else {
      const mod = require(workerData.module);
      fn = mod.facts || mod.setupFacts;
    }
  } catch (_) { return parentPort.postMessage({ code: 'unavailable', removal }); }
  if (typeof fn !== 'function') return parentPort.postMessage({ code: 'unavailable', removal });
  try { parentPort.postMessage({ facts: await fn(workerData.root), removal }); }
  catch (_) { parentPort.postMessage({ code: 'failed', removal }); }
})();
`;

// practice: what bin/practice-link.js needs to run exercises. Without it none are offered.
function setupFactsLink(child, { root, facts, definitions, onLine, onError, practice, timeout = DEADLINE } = {}) {
  let exercises = null; // made at the first request for one
  let ended = null;
  let buffered = Buffer.alloc(0);
  let helloSent = false;
  let closed = false;
  const workers = new Set();
  const ids = new Set();
  const send = (line) => {
    if (closed || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(`${JSON.stringify(line)}\n`);
  };
  const hello = () => {
    if (helloSent || closed) return;
    helloSent = true;
    let digest = definitions;
    if (!digest) {
      try { digest = require(MODULE).definitions(); } catch (_) { digest = EMPTY_DEFINITIONS; }
    }
    if (!/^[a-f0-9]{64}$/.test(digest)) digest = EMPTY_DEFINITIONS;
    let ops = OPS;
    if (practice) try { ops = [...OPS, ...require(PRACTICE).OPS]; } catch (_) { /* an incomplete package has none */ }
    send({ v: 1, type: 'hello', ops, package: VERSION, definitions: digest });
  };
  const reply = (id, code, value, removal, saved) => {
    const line = { v: 1, type: 'reply', id, ok: !code, ...(code ? { code } : { facts: value }),
      ...(removal ? { removal } : {}), ...(saved ? { saved } : {}) };
    let text;
    try { text = JSON.stringify(line); } catch (_) { return reply(id, 'failed', null, null, saved); }
    if (Buffer.byteLength(text) + 1 > MAX_LINE) return reply(id, 'failed', null, null, saved);
    if (!closed && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(`${text}\n`);
  };
  // One of these never waits for another, nor for the facts: Stop has to get through.
  const exercise = async ({ id, op, data }) => {
    let result;
    try {
      exercises = exercises || require(PRACTICE).createPractice(practice);
      result = await exercises.handle(op, data);
    } catch (_) { result = { ok: false, code: 'failed' }; }
    send({ ...result, v: 1, type: 'reply', id });
  };
  const request = (message) => {
    const id = message.id;
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return onError();
    if (ids.has(id)) return;
    ids.add(id);
    if (!helloSent) return reply(id, 'failed');
    if (message.v !== 1 || message.type !== 'request' || typeof message.op !== 'string') return reply(id, 'failed');
    if (practice && message.op.startsWith('exercise.')) return void exercise(message);
    if (!OPS.includes(message.op)) return reply(id, 'unsupported');
    const removing = message.op === 'setup.remove';
    if (removing && !validTopics(message.topics)) return reply(id, 'failed');
    const marking = message.op === 'setup.mark';
    if (marking && !(message.mark && typeof message.mark.id === 'string' && typeof message.mark.notNeeded === 'boolean')) {
      return reply(id, 'failed');
    }
    if (workers.size) return reply(id, 'failed');
    let worker;
    try {
      worker = new Worker(WORKER, { eval: true, stdout: true, stderr: true,
        workerData: { root, module: MODULE, source: facts && facts.toString(), remover: REMOVER, topics: removing ? message.topics : null,
          cli: CLI, mark: marking ? message.mark : null } });
      worker.stdout.resume();
      worker.stderr.resume();
    } catch (_) { return reply(id, 'failed'); }
    workers.add(worker);
    let done = false;
    let saved = false;
    const finish = (code, value, removal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      workers.delete(worker);
      const ended = worker.terminate();
      const respond = () => reply(id, code, value, removal, saved);
      // If a mark timed out before acknowledging its write, let it stop before
      // the app rereads the file. A confirmed mark needn't wait for refresh.
      if (marking && !saved && code === 'failed') ended.then(respond, respond);
      else respond();
    };
    const timer = setTimeout(() => finish('failed'), timeout);
    worker.on('message', (result) => {
      // Stopping a removal halfway would leave nobody knowing what is left, so from here there is no deadline.
      if (result.deleting) return clearTimeout(timer);
      if (result.marked) { saved = true; return; }
      return finish(result.code || (!result.facts || typeof result.facts !== 'object' ? 'failed' : undefined), result.facts, result.removal);
    });
    worker.once('error', () => finish('failed'));
    worker.once('exit', () => finish('failed'));
  };
  // Resolves once everything an exercise started has ended.
  const close = () => {
    if (closed) return ended;
    closed = true;
    for (const worker of workers) worker.terminate();
    workers.clear();
    ended = exercises ? exercises.close().catch(() => {}) : Promise.resolve();
    return ended;
  };
  child.once('close', close);
  child.stdout.on('data', (chunk) => {
    if (closed) return;
    buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
    let end;
    while ((end = buffered.indexOf(10)) !== -1) {
      if (end + 1 > MAX_LINE) { close(); onError(); return; }
      const line = buffered.subarray(0, end).toString('utf8');
      buffered = buffered.subarray(end + 1);
      let message;
      try { message = JSON.parse(line); } catch (_) { close(); onError(); return; }
      if (message && (message.type === 'request' || message.id !== undefined)) request(message);
      else onLine(message);
      if (closed) return;
    }
    if (buffered.length >= MAX_LINE) { close(); onError(); }
  });
  // For while the process exits, when nothing can be waited for: OpenCode then ends by itself.
  const drop = () => { if (exercises) exercises.drop(); };
  return { hello, close, drop };
}

module.exports = { setupFactsLink };
