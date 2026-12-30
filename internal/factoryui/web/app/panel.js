// The side panel: one decision or job on one page, or one of its files.
// Recorded files are never written into the page as markup: they are put into slots as inert nodes.
import { esc, card, cards, button, chip, ago, clock, answers, awaiting, titleOf, kindOf, lensName, STAGES, CLOSED, WAITING, actions, repairBlock, fileRepair, refusals, unsent, byWhom, askedBy, WHO } from './ui.js';
import { icon } from './icons.js';
import { bar, outcomeCard, requests, decided, needsContent, isOptional } from './decision.js';
import { documentView, markdown, imageSources, loadDocument, releaseDocument, reveal } from './viewer.js';
import { statusChip, reviewChips, nextText } from './views/jobs.js';
import { duration, longDate } from './views/charts.js';

// ---------- Files ----------

const IMAGE_LIMIT = 12;
function dataURL(bytes, name) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/${/\.png$/i.test(name) ? 'png' : 'jpeg'};base64,${btoa(text)}`;
}
// A path written in a file, resolved against that file. Anything outside the repository is not looked up.
function beside(file, src) {
  if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(src)) return null;
  const parts = src.startsWith('/') ? [] : file.split('/').slice(0, -1);
  for (const piece of src.split(/[?#]/)[0].split('/')) {
    if (piece === '..') { if (!parts.length) return null; parts.pop(); } else if (piece && piece !== '.') parts.push(piece);
  }
  return parts.join('/');
}
async function recordedImages(client, job, ref, doc) {
  const sources = doc.kind === 'md' ? imageSources(doc.body)
    : [...new DOMParser().parseFromString(doc.body, 'text/html').querySelectorAll('img[src]')].map((img) => img.getAttribute('src'));
  const pending = ref.decisionID ? job.pending?.find((d) => d.decisionID === ref.decisionID) : null;
  const known = pending?.inputs ?? job.artifacts ?? [];
  const images = {};
  doc.shows = [];
  // In Markdown, only one shown at a readable size stands in for its own box.
  const readable = new Set(doc.kind === 'md' ? imageSources(doc.body, true) : sources);
  for (const src of [...new Set(sources)].slice(0, IMAGE_LIMIT)) {
    const name = beside(ref.name, src);
    const found = known.find((entry) => entry.name === name && /\.(png|jpe?g)$/i.test(entry.name));
    if (!found) continue;
    // One that can't be read is shown as not loaded; the preview checks the bytes itself.
    try {
      const url = dataURL(await client.document({ job: job.id, incarnation: job.incarnation, decisionID: ref.decisionID, id: found.id }), found.name);
      // Counted as shown only once the browser can draw it: its own box is left out on the strength of this.
      const image = new Image();
      image.src = url;
      await image.decode();
      images[src] = url;
      if (readable.has(src)) doc.shows.push(found.name);
    }
    catch { /* left out */ }
  }
  return images;
}

export function createDocs(client, onChange) {
  const cache = new Map();
  const tries = new Map();
  let rev = 0;
  const keyOf = (job, ref) => [job.id, job.incarnation, ref.decisionID ?? '', ref.id].join('|');
  const changed = () => { rev += 1; onChange(); };
  return {
    rev: () => rev,
    // The loaded file, or null while it is on its way.
    get(job, ref) {
      const key = keyOf(job, ref);
      if (cache.has(key)) return cache.get(key).doc;
      const entry = { doc: null };
      cache.set(key, entry);
      loadDocument(client, { job: job.id, incarnation: job.incarnation, decisionID: ref.decisionID, id: ref.id }, { name: ref.name })
        .then(async (doc) => {
          if (doc.kind === 'html' || doc.kind === 'md') doc.images = await recordedImages(client, job, ref, doc);
          if (cache.get(key) !== entry) return releaseDocument(doc);
          if (doc.kind === 'failed') tries.set(key, (tries.get(key) ?? 0) + 1);
          entry.doc = { ...doc, key, tries: tries.get(key) ?? 0 };
          return changed();
        });
      return null;
    },
    // An image that arrived but couldn't be drawn.
    broken(src) {
      for (const [key, entry] of cache) {
        if (entry.doc?.src !== src || entry.doc.kind !== 'image') continue;
        releaseDocument(entry.doc);
        tries.set(key, (tries.get(key) ?? 0) + 1);
        entry.doc = { ...entry.doc, kind: 'failed', src: undefined, reason: 'The image couldn’t be drawn.', tries: tries.get(key) };
        changed();
      }
    },
    retry(id) {
      for (const [key, entry] of cache) if (entry.doc?.id === id && entry.doc.kind === 'failed') cache.delete(key);
      changed();
    },
    clear() {
      for (const entry of cache.values()) releaseDocument(entry.doc);
      cache.clear();
      tries.clear();
    },
  };
}

export const staleReason = (state) => (state.stale ? state.error?.code ?? 'offline' : '');

// The decision this page is about.
export function currentDecision(job, ui) {
  const pending = job?.pending ?? [];
  return pending.find((d) => d.decisionID === ui.pick) ?? pending.find((d) => d.counted) ?? pending[0] ?? null;
}

const LOCAL = /\.(png|jpe?g)$/i;
// What has to be on screen before confirming or approving.
const shownInFull = (d, input) => {
  if (kindOf(d) === 'spec') return ['spec', 'image'].includes(input.role) || (input.role === 'mockup' && LOCAL.test(input.name));
  if (kindOf(d) === 'plan') return ['plan', 'tasks', 'image'].includes(input.role) || (input.role === 'mockup' && LOCAL.test(input.name));
  if (kindOf(d) === 'approval' || kindOf(d) === 'acceptance') return input.role === 'evidence';
  return input.role === 'file';
};
const refOf = (d, input) => ({ id: input.id, name: input.name, decisionID: d.decisionID });

// Images already on screen, in place, in one of the Markdown files shown in full.
function shownInPlace(docs, job, d) {
  const names = new Set();
  for (const input of d.inputs ?? []) {
    if (!shownInFull(d, input) || !/\.(md|markdown)$/i.test(input.name)) continue;
    for (const name of docs.get(job, refOf(d, input))?.shows ?? []) names.add(name);
  }
  return names;
}

// Whether everything being decided on is on screen. `gone` names a file that can't be shown at all.
export function gateFor(docs, job, d, ui, stale) {
  // `stale` is why nothing can be sent right now, or nothing.
  const gate = { stale: !stale ? '' : stale === 'stale' ? 'Updating. Try again in a moment.' : 'Not connected. Your text is kept.', changed: Boolean(ui.seen && ui.seen.id === job.id && ui.seen.subject === d.subjectID && ui.seen.digest !== d.contentDigest), loading: false, failed: '', gone: '' };
  if (!needsContent(d)) return gate;
  const inPlace = shownInPlace(docs, job, d);
  for (const input of d.inputs ?? []) {
    if (!shownInFull(d, input) || inPlace.has(input.name)) continue;
    const doc = docs.get(job, refOf(d, input));
    if (!doc) gate.loading = true;
    else if (doc.kind === 'missing' || (doc.kind === 'failed' && doc.tries > 1)) gate.gone ||= input.name;
    else if (doc.kind === 'failed') gate.failed ||= doc.title;
    else if (doc.kind === 'image' && !ui.loaded.has(doc.src)) gate.loading = true;
  }
  return gate;
}

// ---------- Pieces ----------

const part = (title, body) => (body ? `<section class="part"><h3>${title}</h3>${body}</section>` : '');
const short = (sha) => String(sha ?? '').slice(0, 10);
const baseName = (name) => String(name).split('/').at(-1);

// A file card says it can be opened with an eye: a cue only, the whole card is the button.
const eye = `<span class="eye" aria-hidden="true">${icon('view')}</span>`;
const fileCard = ({ id, name, available, status = '', next = '' }) => card({ compact: true, title: baseName(name), status, next, meta: name === baseName(name) ? '' : name, attrs: `data-doc="${esc(id)}" data-focus="doc-${esc(id)}"`, end: available === false ? '' : eye });

function slot(ctx, node) {
  ctx.slots.push(node);
  return `<div class="slot" data-slot="${ctx.slots.length - 1}"></div>`;
}

// A file shown in full: its card, then what's in it.
function inline(ctx, job, ref) {
  const doc = ctx.docs.get(job, ref);
  let body;
  if (!doc) body = '<p class="quiet" role="status">Loading…</p>';
  else if (doc.kind === 'missing' || doc.kind === 'failed') {
    body = `<div class="notice">${icon('unavailable')}<div><strong>“${esc(baseName(ref.name))}” couldn’t load</strong><p>${esc(doc.reason)}</p>${doc.kind === 'failed' ? actions(button('Retry', `data-retry="${esc(doc.id)}" data-focus="retry-${esc(doc.id)}"`, 'primary')) : ''}</div></div>`;
  } else body = slot(ctx, () => documentView(doc, null, 1).body);
  // The header card opens the file; the text under it stays selectable. A file that didn't load opens nothing.
  const open = doc?.kind === 'missing' || doc?.kind === 'failed' ? {} : { attrs: `data-doc="${esc(ref.id)}" data-focus="doc-${esc(ref.id)}"`, end: eye };
  const name = baseName(ref.name);
  return `<section class="content-doc">${cards([card({ compact: true, title: name, meta: ref.name === name ? '' : ref.name, ...open })])}${body}</section>`;
}

// What an answer rests on that nothing else on the page shows, as label and value. No rows, no section.
const facts = (rows) => (rows.length ? `<dl class="facts">${rows.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join('')}</dl>` : '');
// An approval's record also says whether the Spec and Plan were confirmed, and whether merging deploys a preview.
function approvalNotes(d) {
  const subject = String(d.subject ?? '');
  // Only the engine's own lines, which come before the agent's summary and the evidence.
  const record = subject.split(/^(?:Evidence|Changes):$/m)[0];
  const missing = ['Spec', 'Plan'].filter((name) => new RegExp(`^${name}: not confirmed$`, 'm').test(record));
  const warning = missing.length ? `<div class="notice">${icon('info')}<div><p>${chip('Check first', 'warn')} The ${missing.join(' and the ')} ${missing.length > 1 ? 'are' : 'is'} not confirmed for this work.</p></div></div>` : '';
  return warning + facts(/^Preview: /m.test(record) ? [['Preview', 'Deployed and checked as part of the merge step']] : []);
}
const version = (d) => (d.subjectRevision ? `<p class="quiet">Version <code>${esc(short(String(d.subjectRevision).replace(/^sha256:/, '')))}</code></p>` : '');
function subjectNode(subject) {
  const node = document.createElement('pre');
  node.className = 'code subject';
  node.textContent = reveal(subject ?? '');
  return node;
}

const summaryOf = (ctx, d) => (d.changeSummary ? slot(ctx, () => {
  const node = document.createElement('div');
  node.className = 'prose summary';
  node.append(markdown(d.changeSummary));
  return node;
}) : '<p class="quiet">No summary was recorded.</p>');

function reviewCard(job, artifact, title) {
  const verdict = artifact.verdict;
  return card({ compact: true, title, status: verdict ? (verdict === 'PASS' ? chip('Passed', 'good') : chip('Changes asked', 'warn')) : '',
    meta: artifact.name, attrs: `data-doc="${esc(artifact.id)}" data-focus="doc-${esc(artifact.id)}"`, end: artifact.available === false ? '' : eye });
}

// ---------- What you are deciding on ----------

// Who confirmed the latest Spec and Plan among `kinds`. With no record it reads as before: the user.
function confirmed(job, kinds) {
  const list = answers(job);
  const found = kinds.map((kind) => list.find((h) => h.kind === kind && h.selected?.includes('approve'))).filter(Boolean);
  const by = new Set(found.map(byWhom));
  if (!by.size) return 'you confirmed';
  return by.size > 1 || by.has('unknown') ? 'was confirmed' : `${WHO[[...by][0]].replace('You', 'you')} confirmed`;
}

function content(ctx, job, d) {
  const inputs = d.inputs ?? [];
  const inPlace = shownInPlace(ctx.docs, job, d);
  const full = inputs.filter((input) => shownInFull(d, input) && !inPlace.has(input.name));
  const rest = inputs.filter((input) => !shownInFull(d, input) && input.role !== 'review');
  const shown = full.map((input) => inline(ctx, job, refOf(d, input))).join('');
  const linked = (title) => part(title, rest.length ? cards(rest.map(fileCard)) : '');
  const kind = kindOf(d);
  if (kind === 'spec') return `${version(d)}${shown}${linked('Also part of this Spec')}`;
  if (kind === 'plan') return `${version(d)}${shown}${linked(confirmed(job, ['spec_confirmation']) === 'was confirmed' ? 'For the confirmed Spec' : `For the Spec ${confirmed(job, ['spec_confirmation'])}`)}`;
  if (kind === 'approval') {
    const byID = new Map((job.artifacts ?? []).map((a) => [a.id, a]));
    const reviews = inputs.filter((input) => input.role === 'review').map((input) => {
      const known = byID.get(input.id);
      const lens = known?.lens;
      return reviewCard(job, { ...input, verdict: lens ? job.verdicts?.[lens] : known?.verdict }, lens ? `${lensName(lens)} review` : 'Review report');
    });
    const sha = d.reviewedSha || d.subjectRevision;
    return `${approvalNotes(d)}${part('What changed', summaryOf(ctx, d))}
      <p class="quiet">Reviewed commit <code>${esc(short(sha))}</code> · round ${esc(job.round)}${d.base ? ` · ${d.mergeMode === 'local' ? 'will merge into' : 'goes to'} <code>${esc(d.base)}</code>` : ''}</p>
      ${part('Review results', reviews.length ? cards(reviews) : `<p class="chips">${reviewChips(job) || chip('No verdicts recorded')}</p>`)}
      ${part('Test evidence', shown || '<p class="quiet">No test evidence is bound to this approval.</p>')}
      ${linked(`Built to what ${confirmed(job, ['spec_confirmation', 'plan_confirmation'])}`)}`;
  }
  if (kind === 'acceptance') {
    const work = (job.artifacts ?? []).filter((x) => ['document', 'mockup'].includes(x.kind));
    const commit = d.mergedCommit ? ['Merged commit', d.mergedCommit] : d.reviewedSha ? ['Reviewed commit', d.reviewedSha] : null;
    const listed = d.testEvidence ?? [];
    const evidence = listed.map((name) => {
      const input = inputs.find((i) => i.name === name);
      if (!input) return `<p><code>${esc(name)}</code></p>`;
      return shownInFull(d, input) ? inline(ctx, job, refOf(d, input)) : cards([fileCard(refOf(d, input))]);
    }).join('');
    const other = inputs.filter((input) => !listed.includes(input.name) && input.role !== 'review');
    const extra = other.map((input) => (shownInFull(d, input) ? inline(ctx, job, refOf(d, input)) : cards([fileCard(input)]))).join('');
    return `${part('What was delivered', summaryOf(ctx, d))}
      ${commit ? `<p class="quiet">${commit[0]} <code>${esc(short(commit[1]))}</code></p>` : ''}
      ${part('Test evidence', evidence || '<p class="quiet">No test evidence is recorded for this.</p>')}
      ${part('Documents', work.length ? cards(work.map((x) => fileCard({ ...x, status: x.available === false ? chip('Unavailable', 'warn') : '' }))) : '')}
      ${part('Other files', extra)}`;
  }
  const why = kind !== 'stuck' ? '' : facts([
    ...(job.failedStage ? [['Stopped during', esc(STAGES[job.failedStage] ?? job.failedStage)]] : []),
    ...(reviewChips(job) ? [['Reviews', `<span class="chips">${reviewChips(job)}</span>${job.round ? ` round ${esc(job.round)}` : ''}`]] : []),
  ]);
  // Without the engine's own wording, the recorded subject is the only place the question is.
  if (!d.prompt) return `${why}${slot(ctx, () => subjectNode(d.subject))}${shown}${linked('Attached')}`;
  return `<p class="ask">${esc(reveal(d.prompt))}</p>${why}${shown}${linked('Attached')}`;
}

const HEADING = {
  spec: 'Confirm the Spec (what it will do)', plan: 'Confirm the Plan', approval: 'Approve the finished work?',
  acceptance: 'Accept the finished work?', question: 'The agent has a question', stuck: 'This job stopped. Try again?',
};

// ---------- Job details ----------

function historyEntry(entry) {
  return card({ compact: true, title: decided(entry), status: entry.status === 'superseded' || entry.stale ? chip('Replaced') : '',
    next: entry.feedback ? `“${entry.feedback}”` : '', body: entry.response ? `<span class="card-next"><strong>What the agent did</strong> ${esc(entry.response)}</span>` : '', meta: ago(entry.at) });
}

// The files already on screen above, by ID: the digest of the version shown, or null for the job's file as it is now.
function onScreen(ctx, job, d, html) {
  const inputs = d?.inputs ?? [];
  const seen = new Map();
  const add = (id) => seen.set(id, inputs.find((input) => input.id === id)?.sha256 ?? null);
  for (const [, id] of html.matchAll(/data-doc="([^"]*)"/g)) add(id);
  // Recorded images drawn inside a file shown in full, or a mockup's preview, are on screen too.
  let loading = false;
  for (const input of inputs) {
    if (!/\.(md|markdown|html?)$/i.test(input.name) || !seen.has(input.id) || !shownInFull(d, input)) continue;
    const doc = ctx.docs.get(job, refOf(d, input));
    loading ||= !doc;
    for (const name of doc?.shows ?? []) for (const image of inputs) if (image.name === name) add(image.id);
  }
  return { seen, loading };
}

// The job's files that aren't shown above. The same file in another version is not the same file.
function artifactsOf(ctx, job, d, html) {
  const { seen, loading } = onScreen(ctx, job, d, html);
  const shown = (a) => seen.has(a.id) && (seen.get(a.id) === null || seen.get(a.id) === a.sha256);
  const all = (job.artifacts ?? []).filter((a) => !shown(a));
  const bound = new Set((d?.inputs ?? []).map((input) => input.id));
  // A newer version of a file shown above opens as itself, not as the version the decision holds.
  const own = (a) => (bound.has(a.id) ? { ...a, id: `${a.id}~now` } : a);
  const status = (a) => (a.available === false ? chip('Unavailable', 'warn') : '');
  const list = (items) => (items.length ? cards(items.map((a) => fileCard({ ...own(a), status: status(a) }))) : '');
  const reviews = all.filter((a) => a.round && a.lens);
  // Wait for the previews before listing recorded images, so a card doesn't appear and then go.
  const previews = all.some((a) => a.kind === 'image')
    ? all.filter((a) => a.kind === 'mockup' && /\.html?$/i.test(a.name)).map((a) => ctx.docs.get(job, { id: a.id, name: a.name })) : [];
  const inPreview = (a) => a.kind === 'image' && (loading || previews.includes(null) || previews.some((doc) => doc.shows?.includes(a.name)));
  const images = all.filter((a) => !reviews.includes(a) && !inPreview(a) && (a.kind === 'mockup' || LOCAL.test(a.name)));
  const evidence = all.filter((a) => a.kind === 'evidence' && !images.includes(a));
  const files = all.filter((a) => !reviews.includes(a) && !images.includes(a) && !evidence.includes(a) && a.kind !== 'image');
  const rounds = [...new Set(reviews.map((a) => a.round))].sort((a, b) => b - a)
    .map((n) => `<h4>Round ${esc(n)}</h4>${cards(reviews.filter((a) => a.round === n).map((a) => reviewCard(job, own(a), `${lensName(a.lens)} review`)))}`).join('');
  const listed = `${part('Files', list(files))}${part('Reviews by round', rounds)}${part('QA and evidence', list(evidence))}${part('Mockups and images', list(images))}`;
  // Images still waiting for the previews above: say nothing rather than that there are none.
  if (listed || (loading && all.some((a) => a.kind === 'image'))) return listed;
  return `<p class="quiet">${seen.size ? 'No other files' : 'No files yet'}</p>`;
}

// Both newest first.
function activityOf(job) {
  const history = answers(job);
  const asked = (job.requestedChanges ?? []).length ? cards([...job.requestedChanges].reverse().map((r) => card({ compact: true, title: askedBy(r), next: `“${r.request ?? ''}”`,
    body: `<span class="card-next"><strong>What the agent did</strong> ${r.response ? esc(r.response) : 'No response recorded'}</span>` }))) : '';
  return `${part('Change requests', asked)}${part('Decisions', history.length ? cards(history.map(historyEntry)) : '')}` || '<p class="quiet">No decisions yet</p>';
}

function jobFacts(ctx, job) {
  const rows = [];
  const add = (name, value) => { if (value) rows.push([name, esc(value)]); };
  const date = (value) => /^\d{4}-\d{2}-\d{2}/.test(value ?? '') ? longDate(value.slice(0, 10)) : '';
  const minutes = (value) => Number.isFinite(value) && value > 0 ? duration(value * 60) : '';
  const elapsedTime = (seconds) => seconds < 60 ? 'less than a minute' : duration(seconds);
  add('Due', date(job.dueDate));
  add('Type', job.type);
  add('Priority', job.priority);
  if (job.parent) {
    const label = `${job.parent.kind}: ${job.parent.title} (${job.parent.ref})`;
    rows.push(['Part of', source(job.parent.url, label, label, 'parent')]);
  }
  if (job.followsUp) {
    const found = ctx.state.view?.jobs?.some((item) => item.id === job.followsUp);
    rows.push(['Follows up on', found ? button(job.followsUp, `data-open="${esc(job.followsUp)}" data-focus="follow-up"`) : esc(job.followsUp)]);
  }
  const estimate = minutes(job.estimateMinutes);
  const original = minutes(job.originalEstimateMinutes);
  add('Estimate', estimate && original && job.estimateMinutes !== job.originalEstimateMinutes ? `${estimate} (first ${original})` : estimate || (original && `first ${original}`));
  add('Started', date(job.startedAt));
  const elapsed = (Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000;
  const finished = date(job.finishedAt);
  add('Finished', finished && Number.isFinite(elapsed) && elapsed >= 0 ? `${finished} (${elapsedTime(elapsed)})` : finished);
  if (job.howItRan) add('How it ran', [job.howItRan.tool, job.howItRan.mode === 'with_user' ? 'with user' : job.howItRan.mode].filter(Boolean).join(' · '));
  add('Why abandoned', job.abandonReason);
  const stages = { ...job.stageSeconds };
  const current = !CLOSED.includes(job.stage) && clock(job.stageSince) ? (job.trackedStage ?? job.stage) : '';
  if (current && !(current in stages)) stages[current] = 0;
  const time = Object.entries(stages).filter(([stage, seconds]) => STAGES[stage] && Number.isFinite(seconds) && seconds >= 0)
    .map(([stage, seconds]) => {
      const value = stage === current
      ? `${seconds > 0 ? `${elapsedTime(seconds)} before, again ` : ''}since ${clock(job.stageSince)}`
      : elapsedTime(seconds);
      const tone = stage.startsWith('awaiting-') ? 'need' : stage === 'needs-human' ? 'bad' : 'info';
      return `<li class="chip" data-tone="${tone}">${esc(STAGES[stage])} <strong>${esc(value)}</strong></li>`;
    }).join('');
  if (time) rows.push(['Time per stage', `<ul class="stage-times">${time}</ul>`]);
  return rows.length ? `<dl class="facts job-stats">${rows.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join('')}</dl>` : '';
}

// What is behind the decision: the job's line, then its activity and its files. `html` is what is shown above.
function details(ctx, job, d, html) {
  const reviewed = (job.artifacts ?? []).some((a) => a.round && a.lens) || ['approval', 'stuck'].includes(d && kindOf(d));
  const line = `<p class="chips"><span class="id">${esc(job.id)}</span>${job.branch ? `<span class="id">${esc(job.branch)}</span>` : ''}${reviewed ? '' : reviewChips(job)}<span class="quiet">updated ${esc(ago(job.updatedAt))}</span></p>`;
  const tabs = [['activity', 'Activity', activityOf(job)], ['artifacts', 'Artifacts', artifactsOf(ctx, job, d, html)]];
  const chosen = ctx.ui.tab.get(job.id) ?? 'activity';
  return `${line}${jobFacts(ctx, job)}<nav class="segmented job-tabs" aria-label="Job sections">${tabs.map(([id, name]) => button(name, `data-jobtab="${id}" data-focus="jobtab-${id}"${id === chosen ? ' aria-current="page"' : ''}`)).join('')}</nav>
    ${tabs.find(([id]) => id === chosen)[2]}`;
}

// ---------- The page ----------

// Recorded links open through the client. Without one, the key is shown as text; nothing is guessed.
function source(url, label, key = label, focus = '') {
  if (!label) return '';
  if (/^https:\/\//.test(url ?? '')) return button(label, `data-external="${esc(url)}" data-focus="source-${esc(focus)}" aria-label="${esc(label)} (opens in a new tab)"`);
  return `<span class="no-source">${esc(key)}</span>`;
}

export function head(job, ui) {
  const request = job?.mergeRequest;
  const requestLabel = request && (/^https:/.test(request) ? 'Pull request' : `Request ${request}`);
  const links = job ? source(job.issueURL, job.issueKey ? `Issue ${job.issueKey}` : job.issueURL && 'Issue', job.issueKey, 'issue') + source(request, requestLabel, requestLabel, 'request') : '';
  return `<div class="panel-head">
    <div class="panel-sources">${ui.canBack ? button('Back', 'data-action="back" data-focus="back"') : ''}${links}</div>
    <div class="panel-window">
      ${button(ui.full ? 'Exit full screen' : 'Full screen', 'data-action="full" data-focus="full"', 'ghost')}
      ${button('Close', 'data-action="close" data-focus="close"', 'ghost')}
    </div></div>`;
}
export const frame = (top, body, pinned = '') => `${top}<div class="panel-body" data-scroll><div class="page">${body}</div></div>${pinned}`;

// The file named by the route, with the decision it belongs to when it is bound to one.
export function findFile(job, ui, id) {
  const d = currentDecision(job, ui);
  const input = d?.inputs?.find((i) => i.id === id);
  if (input) return refOf(d, input);
  const artifact = job.artifacts?.find((a) => a.id === id || `${a.id}~now` === id);
  return artifact ? { id: artifact.id, name: artifact.name } : null;
}

function documentPage(ctx, job, id) {
  const ref = findFile(job, ctx.ui, id);
  if (!ref) return '<h2 id="panel-title" tabindex="-1">This file isn’t available</h2><p>It is no longer part of this job.</p>';
  const doc = ctx.docs.get(job, ref);
  const title = `<h2 id="panel-title" tabindex="-1">${esc(baseName(ref.name))}</h2>${ref.name === baseName(ref.name) ? '' : `<p><code>${esc(ref.name)}</code></p>`}`;
  if (!doc) return `<div class="doc-head">${title}</div><p class="quiet" role="status">Loading…</p>`;
  const view = documentView(doc, ctx.ui.view, ctx.ui.zoom);
  const tools = view.tools.childNodes.length ? `<div class="doc-tools" role="group" aria-label="View">${slot(ctx, () => view.tools)}</div>` : '';
  return `<div class="doc-head">${title}${tools}</div><div class="doc-main">${slot(ctx, () => view.body)}</div>`;
}

// `ctx` is { docs, ui, state, hidden, draft(job, d), nextJob }. Returns { html, slots }.
export function panel(ctx, job, route) {
  const { ui, state, hidden } = ctx;
  ctx.slots = [];
  const done = (html) => ({ html, slots: ctx.slots });
  const retry = (focus) => state.error?.reopen ? '' : actions(button('Retry', `data-action="refresh" data-focus="${focus}"`, 'primary'));
  if (!job) {
    const known = state.view?.jobs.some((j) => j.id === route.item);
    const gone = ctx.exercise ? ctx.exercise === 'over' : state.view && !known;
    return done(frame(head(null, ui), `<h2 id="panel-title" tabindex="-1">${!gone ? 'Loading…' : ctx.exercise ? 'This exercise has ended' : 'This job isn’t available'}</h2>${gone ? `<p>${ctx.exercise ? 'Its decisions can no longer be opened.' : 'It may have been removed from this project.'}</p>` : state.error ? `<p>${esc(state.error.message)}</p>${retry('retry')}` : ''}`));
  }
  const top = head(job, ui);
  if (route.doc) return done(frame(top, documentPage(ctx, job, route.doc)));

  const d = currentDecision(job, ui);
  const stale = ctx.showStale ? `<p class="chips">${chip(state.checkedAt ? `Not updating since ${clock(state.checkedAt)}` : 'Not updating', 'warn')}<span>${esc(state.error?.message ?? '')} Answering is off until it reconnects.</span></p>${retry('refresh')}` : '';
  // `lead` is what the screen the job was opened from wants said first.
  const title = `<h2 id="panel-title" tabindex="-1">${esc(titleOf(job))}</h2>${stale}`;
  // Opened from Analytics, the job also shows where its time went, with a line near the top leading there.
  const { link = '', section = '' } = ctx.time ?? {};
  // Background: it follows the choices, or ends the scrolling part while they are pinned (see `settle`).
  const more = (d2, above) => `<div class="job-more job-details">${details(ctx, job, d2, above)}</div>`;
  const blocked = (job.blocked ?? []).map((b) => `<div class="notice">${icon('unavailable')}<div><p>${chip('Can’t answer yet', 'warn')}${unsent(b) ? '' : ` ${esc(WAITING[kindOf(b)])}`}</p>${repairBlock(job, b, b.repair, b.notice)}</div></div>`).join('');
  const refused = (shown) => refusals(job, shown).map((why) => `<div class="notice" role="alert">${icon('info')}<div><p>${esc(why)}</p></div></div>`).join('');
  const last = answers(job)[0];
  // The answer just given stays on top, as does "Leave it stopped" above the retry it leaves behind.
  // Until the record holds it, say so: an older answer must not stand in for it.
  const sent = ctx.sent?.(job) ?? {};
  const own = ui.answered.has(job.id) && sent.mine ? answers(job).find((entry) => entry.decisionID === sent.mine) : null;
  const shownEntry = own ?? (last && (!d || isOptional(d) || ui.answered.has(job.id)) ? last : null);
  const waiting = sent.id && (!d || isOptional(d) || (sent.mine === sent.id && ui.answered.has(job.id)));
  const receipt = waiting
    ? '<section class="outcome" tabindex="-1" data-focus="outcome" role="status"><h3>Saved. Refreshing…</h3></section>'
    : shownEntry ? outcomeCard(job, shownEntry, !d || !d.counted ? ctx.nextJob : null) : '';

  if (!d) {
    const now = nextText(job, hidden);
    const finished = CLOSED.includes(job.stage) && !blocked && !(job.pending ?? []).some((p) => p.counted);
    return done(frame(top, `${title}${link}${blocked}${refused(blocked)}${receipt}${blocked || waiting || (receipt && awaiting(job)) ? '' : `<p class="chips">${statusChip(job, hidden)}${now ? `<span>${esc(now)}</span>` : finished ? '<strong>Nothing needed from you</strong>' : ''}</p>`}${section}${more(null, '')}`));
  }
  const gate = gateFor(ctx.docs, job, d, ui, staleReason(state));
  const others = (job.pending ?? []).filter((other) => other !== d && other.counted);
  const reply = (d.priorRequests ?? []).at(-1)?.response;
  // How long it has been waiting, wherever the job was opened from.
  const version = d.changeSummary || needsContent(d) ? `<span class="version">Published ${esc(ago(d.publishedAt))}</span>`
    : d.counted ? `<span class="version">Waiting since ${esc(ago(d.publishedAt))}</span>` : '';
  const kind = kindOf(d);
  const above = content(ctx, job, d);
  // What Oracle would answer, left for the user: it is read, and chooses and fills in nothing.
  const advice = typeof d.advice === 'string' && d.advice.trim()
    ? `<div class="notice">${icon('review')}<div><strong>Oracle’s advice</strong><p class="typed">${esc(reveal(d.advice))}</p></div></div>` : '';
  const gone = gate.gone ? `<div class="notice">${icon('unavailable')}<div><p>${chip('Can’t answer yet', 'warn')} “${esc(baseName(gate.gone))}” can’t be shown.</p>${fileRepair(job, d, gate.gone)}</div></div>` : '';
  const body = `${title}${link}${blocked}${refused(blocked + gone)}${receipt}
    <div class="question-line"><h3 class="question" id="question">${esc(kind === 'acceptance' && job.merged ? 'Accept the merged work?' : HEADING[kind])}</h3>${version}</div>
    ${gone}
    ${reply ? `<div class="notice">${icon('review')}<div><strong>The agent replied</strong><p>${esc(reply)}</p></div></div>` : ''}
    ${requests(d.priorRequests)}
    ${above}
    ${advice}
    ${others.length ? part('Also waiting on this job', cards(others.map((o) => card({ compact: true, iconName: kindOf(o), title: WAITING[kindOf(o)], attrs: `data-pick="${esc(o.decisionID)}" data-focus="pick-${esc(o.decisionID)}"` })))) : ''}
    ${section}${more(d, above)}`;
  return done(frame(top, body, gate.gone ? '' : bar(job, d, ctx.draft(job, d), gate, ui.feedback.has(d.decisionID))));
}
