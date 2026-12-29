// Unsent answers, kept by the client (tab storage in the browser, memory in the panel) until received.
const keyOf = (view, job, d) => [view?.projectName ?? '', job.id, job.incarnation, d.subjectID].join('|');
const empty = (d) => ({ decisionID: d.decisionID, digest: d.contentDigest, selected: [], feedback: '', sent: null });

export function read(client, view, job, d) {
  const stored = client.drafts.get(keyOf(view, job, d));
  if (!stored) return empty(d);
  // The subject moved on: keep the words, drop the choice.
  if (stored.digest !== d.contentDigest) return { ...empty(d), feedback: stored.feedback, moved: true };
  return stored;
}
export function write(client, view, job, d, draft) {
  const key = keyOf(view, job, d);
  if (!draft.feedback && !draft.selected.length && !draft.sent) client.drafts.delete(key);
  else client.drafts.set(key, { ...draft, decisionID: d.decisionID, digest: d.contentDigest });
}
// A reply may only change the draft its own submission left; a newer version shares the key. `next` of
// nothing removes it.
export function settle(client, view, job, d, replyID, next) {
  const stored = client.drafts.get(keyOf(view, job, d));
  if (stored?.decisionID !== d.decisionID || stored.digest !== d.contentDigest || stored.sent?.replyID !== replyID) return;
  if (next) write(client, view, job, d, next);
  else client.drafts.delete(keyOf(view, job, d));
}
export const has = (client, view, job, d) => client.drafts.get(keyOf(view, job, d)) !== null;
