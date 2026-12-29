// The pinned decision bar and what became of an answer. Picking never submits.
import { esc, button, chip, card, cards, clock, copyBlock, delivery, kindOf, resumeLine, actions, byWhom, askedBy, WHO } from './ui.js';

export const LIMIT = 4096; // bytes, as the engine counts them
export const bytes = (text) => new TextEncoder().encode(text).length;

// Only confirming and approving need the content on screen.
export const needsContent = (d) => ['spec', 'plan', 'approval'].includes(kindOf(d));
// The one thing left after "Leave it stopped".
export const isOptional = (d) => !d.counted && d.choices?.length === 1 && d.choices[0].effect === 'retry';

// Where approved work goes isn't kept with the answer, so it is noted when the answer is sent.
let notes = null;
export const useStore = (store) => { notes = store; };
export const noteMerge = (d) => { if (kindOf(d) === 'approval') notes?.set(`merge|${d.decisionID}`, { base: d.base, mergeMode: d.mergeMode }); };
function mergeStep(entry) {
  const { base, mergeMode } = notes?.get(`merge|${entry.decisionID}`) ?? {};
  if (mergeMode === 'local' && base) return `The agent will merge it into ${base} on this computer.`;
  if (mergeMode === 'push-mr') return `The agent will open a pull request into ${base || 'the base branch'}, if you also allow publishing.`;
  return 'The agent will take the merge step for this exact work.';
}

// What a choice is called and what it does. The engine's ids and effects decide; its label is the fallback.
export function choiceText(job, d, c) {
  const kind = kindOf(d);
  if (c.effect === 'approve') {
    if (kind === 'spec') return { label: 'Confirm Spec', effect: 'The agent writes the Plan. Nothing is built yet.' };
    if (kind === 'plan') return { label: 'Confirm Plan', effect: 'The agent reviews the approach, then builds if it passes.' };
    if (d.mergeMode === 'local' && d.base) return { label: c.label, effect: `The agent merges it into ${d.base} on this computer. Nothing is pushed or deployed.` };
    if (d.mergeMode === 'push-mr') return { label: c.label, effect: `Lets the agent open a request into ${d.base || 'the base branch'}. It publishes only if you also allow that.` };
    return { label: c.label, effect: 'Approves this exact work for the merge step your project is set up for.' };
  }
  if (c.effect === 'request_changes') {
    if (kind === 'approval') return { label: c.label, effect: 'The agent reworks it and asks you to approve again.' };
    if (kind === 'acceptance') return { label: c.label, effect: job.merged ? 'Records your request only. The merged work stays unchanged. You can start a follow-up.' : 'The agent reworks it and asks you again.' };
    if (kind === 'question') return { label: c.label, effect: 'Say what should change.' };
    return { label: c.label, effect: 'Sends your edits. You get a new version to confirm.' };
  }
  if (c.effect === 'accept') return { label: c.label, effect: 'Records it. Nothing is merged or deployed by this.' };
  if (c.effect === 'retry') return { label: c.label.replace(/ \(.*\)$/, ''), effect: c.id === 'retry_one_round' ? 'Allows one more review round. No approval is skipped.' : 'Picks up where it failed. No approval is skipped.' };
  if (c.effect === 'leave') return { label: c.label, effect: 'Nothing runs. Work and files are kept.' };
  return { label: c.label, effect: '' };
}

// What the current draft would do, the Send label, and why it can't be sent yet.
export function plan(job, d, draft, gate) {
  const text = draft.feedback.trim();
  const optional = isOptional(d);
  const picked = optional ? d.choices : (d.choices ?? []).filter((c) => draft.selected.includes(c.id));
  const wantsChanges = picked.some((c) => c.feedbackRequired || c.effect === 'request_changes');
  const question = kindOf(d) === 'question';
  let label = 'Send answer';
  let effect = optional ? choiceText(job, d, d.choices[0]).effect : '';
  if (picked.length) {
    if (!question) label = choiceText(job, d, picked[0]).label;
  } else if (text) {
    if (question) effect = 'Your words answer the question.';
    else { label = 'Send feedback'; effect = 'Asks without confirming or approving anything. The agent replies and asks you again.'; }
  }
  const guidance = Boolean(text && picked.length && !wantsChanges && needsContent(d));
  let blocked = '';
  if (gate.stale) blocked = gate.stale;
  else if (gate.changed) blocked = 'Read the new version first.';
  else if (gate.failed) blocked = `“${gate.failed}” didn’t load. Retry it first.`;
  else if (bytes(draft.feedback) > LIMIT) blocked = 'Your text is too long. Shorten it.';
  else if (wantsChanges && !text) blocked = 'Describe the changes first.';
  else if (kindOf(d) === 'stuck' && !picked.length) blocked = 'Choose Try again or Leave it stopped.';
  else if (!picked.length && !text) blocked = 'Choose an option or add feedback.';
  else if (picked.length && !wantsChanges && needsContent(d) && gate.loading) blocked = 'Still loading what you’re deciding on.';
  return { label, effect, blocked, guidance, wantsChanges };
}

const fieldLabel = (d, wantsChanges) => (wantsChanges ? 'What should change?' : kindOf(d) === 'stuck' ? 'Tell the agent what to do differently (optional)' : 'Feedback (optional)');
const untouched = (draft) => !draft.selected.length && !draft.feedback;
const counter = (draft) => (bytes(draft.feedback) > LIMIT * 0.75 ? `${bytes(draft.feedback).toLocaleString('en')} of ${LIMIT.toLocaleString('en')} bytes` : '');

export function bar(job, d, draft, gate, feedbackOpen) {
  const view = plan(job, d, draft, gate);
  const optional = isOptional(d);
  const type = d.selection === 'many' ? 'checkbox' : 'radio';
  const open = feedbackOpen || Boolean(draft.feedback) || view.wantsChanges || !d.choices?.length;
  const id = esc(d.decisionID);
  const choices = (d.choices ?? []).map((c) => {
    const text = choiceText(job, d, c);
    return `<label class="card compact choice"><input type="${type}" name="choice" value="${esc(c.id)}" data-focus="choice-${esc(c.id)}" ${draft.selected.includes(c.id) ? 'checked' : ''}><span class="card-text"><span class="card-title">${esc(text.label)}</span>${text.effect ? `<span class="card-meta">${esc(text.effect)}</span>` : ''}</span></label>`;
  }).join('');
  return `<div class="bar"><form data-decision="${id}" novalidate aria-labelledby="question">
    ${gate.changed ? `<div class="bar-note" role="alert"><p><strong>This changed while you were reading.</strong> Your choice was cleared and your text is kept.</p>${actions(button('I’ve read the new version', 'data-action="reviewed" data-focus="reviewed"', 'primary'))}</div>` : ''}
    ${optional || !choices ? '' : `<fieldset class="choices"><legend class="sr">${type === 'checkbox' ? 'Choose any that apply' : 'Choose one'}</legend>${choices}</fieldset>`}
    <div class="more" data-role="more" ${open ? '' : 'hidden'}>
      <label class="field" for="fb-${id}" data-role="fb-label">${fieldLabel(d, view.wantsChanges)}</label>
      <textarea id="fb-${id}" data-focus="feedback" rows="2" aria-describedby="why-${id} count-${id}" ${view.wantsChanges ? 'required' : ''}>${esc(draft.feedback)}</textarea>
      <p class="count" id="count-${id}" data-role="count">${counter(draft)}</p>
    </div>
    <p class="effect" data-role="effect" aria-live="polite">${esc(view.effect)}</p>
    <p class="effect quiet" data-role="guidance" ${view.guidance ? '' : 'hidden'}>Your note is guidance. It doesn’t change this version.</p>
    <div class="send-line acts">
      <p class="why${untouched(draft) ? ' sr' : ''}" id="why-${id}" data-role="why">${esc(view.blocked)}</p>
      ${type === 'radio' && !optional && choices ? button('Clear', `data-action="clear" data-focus="clear" ${draft.selected.length ? '' : 'hidden'}`, 'link') : ''}
      ${button('Add feedback', `data-action="feedback" data-focus="add-feedback" aria-expanded="false" ${open ? 'hidden' : ''}`, 'ghost')}
      <button type="button" class="btn primary" data-action="send" data-focus="send" aria-disabled="${Boolean(view.blocked)}" aria-describedby="why-${id}"><span data-role="send">${esc(view.label)}</span></button>
    </div>
    <p class="error" role="alert" data-role="error"></p>
  </form></div>`;
}

// Update the labels in place so typing never rebuilds the form.
export function sync(job, d, draft, formEl, gate, keepError = false) {
  const view = plan(job, d, draft, gate);
  const find = (role) => formEl.querySelector(`[data-role="${role}"]`);
  const set = (role, text) => { const el = find(role); if (el.textContent !== text) el.textContent = text; };
  set('fb-label', fieldLabel(d, view.wantsChanges));
  set('effect', view.effect);
  set('send', view.label);
  set('why', view.blocked);
  find('why').classList.toggle('sr', untouched(draft));
  set('count', counter(draft));
  if (!keepError) set('error', '');
  if (view.wantsChanges || draft.feedback) {
    find('more').hidden = false;
    formEl.querySelector('[data-action="feedback"]').hidden = true;
  }
  formEl.querySelector('textarea').required = view.wantsChanges;
  find('guidance').hidden = !view.guidance;
  formEl.querySelector('[data-action="send"]').setAttribute('aria-disabled', String(Boolean(view.blocked)));
  const clear = formEl.querySelector('[data-action="clear"]');
  if (clear) clear.hidden = !draft.selected.length;
}

// Earlier change requests and what the agent did, shown open: they are what this version is judged by.
export function requests(list) {
  if (!list?.length) return '';
  const missed = list.filter((r) => !r.response).length;
  const by = new Set(list.map(byWhom));
  const who = by.size > 1 || by.has('unknown') ? '' : `${WHO[[...by][0]].replace('You', 'you')} `;
  const items = list.map((r) => card({ compact: true, title: askedBy(r), next: `“${r.request ?? ''}”`,
    body: `<span class="card-next"><strong>What the agent did</strong> ${r.response ? esc(r.response) : `${chip('No response recorded', 'warn')} Check this version yourself, or request the change again.`}</span>` }));
  return `<section class="part requests"><h3>Changes ${who}asked for: ${list.length}${missed ? `, ${missed} without a response` : ''}</h3>${cards(items)}</section>`;
}

// What became of the choice, from the recorded ids.
function code(entry) {
  if (entry.outcome === 'feedback') return 'feedback';
  const chosen = entry.selected ?? [];
  if (kindOf(entry) === 'question') return 'answered';
  if (chosen.includes('changes')) return 'changes';
  if (chosen.includes('leave')) return 'leave';
  if (chosen.some((id) => id.startsWith('retry'))) return 'retry';
  if (chosen.includes('accept')) return 'accept';
  if (chosen.includes('approve')) return 'approve';
  return 'answered';
}

const VERB = { spec: 'confirmed the Spec', plan: 'confirmed the Plan', approval: 'approved the reviewed work' };
export function decided(entry) {
  const verb = { approve: VERB[kindOf(entry)] ?? 'approved this', accept: 'accepted this work', retry: 'told the agent to try again', leave: 'left this job stopped', changes: 'asked for changes', feedback: 'sent feedback', answered: 'answered' }[code(entry)];
  const at = clock(entry.at);
  const when = at ? ` at ${at}` : '';
  const by = byWhom(entry);
  if (by === 'oracle') return `Oracle ${verb}${when}${entry.channel === 'autonomous' ? `${at ? ',' : ''} during your autonomous run` : ''}.`;
  if (by === 'unknown') return `${WHO.unknown} ${verb}${when}.`;
  const where = entry.channel === 'local-browser' || entry.channel === 'openchamber' ? 'here' : entry.channel === 'chat' ? 'in your agent chat' : 'in your agent';
  return `You ${verb} ${where}${when}.`;
}

export function effectOf(job, entry) {
  switch (code(entry)) {
    case 'retry': return 'The agent will try again from where it stopped. No approval is skipped.';
    case 'leave': return 'Nothing runs. The work and files are kept, and the job stays listed as stuck.';
    case 'changes':
      if (kindOf(entry) === 'acceptance' && job.merged) return 'The finished work stays merged. Nothing is reopened or undone, and no job has been started.';
      return 'The agent makes a new version and asks you again. Nothing is confirmed or approved yet.';
    case 'feedback': return 'Nothing was confirmed or approved. The agent replies and asks you again.';
    case 'answered': return 'The job carries on with that answer.';
    case 'accept': return `${byWhom(entry) === 'user' ? 'Your' : 'The'} acceptance is recorded. It did not merge or deploy anything.`;
    default:
      if (kindOf(entry) === 'approval') return mergeStep(entry);
      return { spec: 'The agent writes the Plan next. Nothing is built yet.', plan: 'The agent reviews the approach, then builds if it passes. Nothing is merged or published by this.' }[kindOf(entry)]
        ?? 'The job carries on.';
  }
}

export function outcomeCard(job, entry, nextJob) {
  const kind = kindOf(entry);
  const where = delivery(job, entry);
  const followUp = code(entry) === 'changes' && kind === 'acceptance' && job.merged;
  const next = nextJob ? button('Next decision', `data-open="${esc(nextJob)}" data-focus="next"`, 'primary') : '';
  const sent = where.resume
    ? `${chip(where.label, where.tone)}${copyBlock('resume', resumeLine(job), 'If your agent doesn’t continue, run this.', 'Copy', followUp ? '' : next)}`
    : `<p>${chip(where.label, where.tone)}</p>`;
  return `<section class="outcome" tabindex="-1" data-focus="outcome" aria-labelledby="outcome-h">
    <h3 id="outcome-h">${esc(decided(entry))}</h3>
    ${kind === 'question' && entry.selectedLabels?.length ? `<p>${{ user: 'Your answer', oracle: 'Oracle’s answer', unknown: 'The answer' }[byWhom(entry)]}: ${esc(entry.selectedLabels.join('; '))}.</p>` : ''}
    ${entry.feedback ? `<p class="quiet">${WHO[byWhom(entry)]} wrote:</p><blockquote>${esc(entry.feedback)}</blockquote>` : ''}
    <p>${esc(effectOf(job, entry))}</p>
    ${sent}
    ${followUp ? copyBlock('followup', `/nitm:factory start\nParent job: ${job.id}\n\n${entry.feedback ?? ''}`, 'To start the follow-up, copy all of this into your agent in this project.', 'Copy', next) : ''}
    ${!followUp && !where.resume && next ? actions(next) : ''}</section>`;
}
