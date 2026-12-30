// Interception for the v7 OpenCode plugin: which job the session is bound to, and
// the one `nitm factory gate` question. What a call touches is told by the code it
// shares with the Claude Code hooks (plugins/nitm-setup/lib/recognition.mjs).

import { createHash } from "node:crypto"
import path from "node:path"
import {
  askEngine, askGate, beginMarker, createPlanner, factoryArgs, GATE_MS, isId, isMarker, jobState, LOST, markerOf, recordOf, removeMarker, repoOf,
  settleMarker, shellCommands, short, transitionRepo, Unreadable, userConfigDir,
} from "../../plugins/nitm-setup/lib/recognition.mjs"

export * from "../../plugins/nitm-setup/lib/recognition.mjs"

const LOOKUP_MS = 500
const UNREAD_MS = 10_000

export const within = (ms, promise) => {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms) })])
    .finally(() => clearTimeout(timer))
}

export async function* storageKeys(storage, prefix, ms) {
  const cursors = new Set()
  let after
  do {
    const page = await within(ms, storage.scan({ prefix, after, limit: 100 }))
    for (const { key } of page.entries) {
      if (typeof key !== "string" || !key.startsWith(prefix)) throw new Error("invalid storage key")
      yield key
    }
    after = page.next
    if (after == null || after === "") return
    if (typeof after !== "string" || cursors.has(after)) throw new Error("invalid storage cursor")
    cursors.add(after)
  } while (true)
}

// ---- binding ------------------------------------------------------------------

const MAX_SESSIONS = 512

const bounded = (map, key, value) => {
  if (!map.has(key) && map.size >= MAX_SESSIONS) map.delete(map.keys().next().value)
  map.set(key, value)
}

const isNumber = (value) => Number.isSafeInteger(value) && value >= 0
// Without the number it began with, a receipt cannot be told from an old one.
const receiptOf = (hint) => isId(hint?.job) && isId(hint.incarnation) && isNumber(hint.last) ? { job: hint.job, incarnation: hint.incarnation, last: hint.last } : {}
const journalSession = (key) => { const id = key.split("/")[1]; return isId(id) ? id : undefined }
const absolute = (value) => typeof value === "string" && path.isAbsolute(value)
const decisionID = (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
const hasFields = (value, fields) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every((key) => fields.includes(key))
export const questionOf = (value, key = `own/${value?.decisionID}`) =>
  hasFields(value, ["cwd", "publisher", "job", "incarnation", "decisionID", "last"]) &&
  absolute(value.cwd) && isId(value.publisher) && isId(value.job) && isId(value.incarnation) &&
  decisionID(value.decisionID) && key === `own/${value.decisionID}` && (value.last === undefined || isNumber(value.last)) ? value : undefined
const switchOf = (value, session) =>
  hasFields(value, ["cwd", "job", "incarnation", "last", "notice", "question", "repair", "marker"]) &&
  (value.marker === undefined || isMarker(value.marker)) &&
  absolute(value.cwd) && receiptOf(value).job && (value.question === undefined ||
    (questionOf(value.question) && value.question.publisher === session && value.question.job === value.job && value.question.incarnation === value.incarnation)) &&
  (value.notice === undefined || (hasFields(value.notice, ["stage", "next"]) && Object.values(value.notice).every((id) => id === undefined || isId(id)))) &&
  (value.repair === undefined || (Array.isArray(value.repair) && value.repair.length &&
    value.repair.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))))
const BLOCKED = "binding-blocked/"
const WARNING = "binding-warning/"
const warningKey = (session) => `${WARNING}${session ?? "_"}`
const MAX_DAMAGED = 64

// Session facts, and a hint per session: the last transition receipt known for it,
// with the session's number from before that transition. Which job a session works
// on is the engine's record alone; a hint is sent along, never decided on and never
// removed, so all it says is that the session could be bound. `tell` reports a
// finished transition to the engine, the only thing that changes its record. A child inherits its parent's binding; a fork has no parentID in
// OpenCode, so it stays unbound. A hint is null when there is none and undefined
// when that could not be read. Every host call is bounded.
export function createSessions(ctx, { configDir = userConfigDir(), tell = async () => undefined, published = () => {}, damaged = () => {}, timeoutMs = GATE_MS } = {}) {
  const infos = new Map()
  const parents = new Map() // session -> its parent or null; that never changes
  const hints = new Map()
  const misses = new Map()
  const records = new Set() // engine records and bindings seen: one that vanishes is still asked about
  const numbers = new Map() // running transition -> the session's number before it
  const switches = new Map() // storage key -> a switch the engine has not answered for
  const unsavedQuestions = new Map() // deploy-log asks without a binding journal
  const reports = new Map() // session -> the report running for it
  const unread = new Map() // session -> when its saved switches could not be read
  const flights = new Map()
  const share = (key, work) => {
    if (!flights.has(key)) flights.set(key, work().finally(() => flights.delete(key)))
    return flights.get(key)
  }
  // Of two hints the one from the later number; a new receipt also wins a tie.
  function keep(sessionID, hint, tie = false) {
    const known = hints.get(sessionID)
    const lead = (hint.last ?? -1) - (known?.last ?? -1)
    if (known && (tie ? lead < 0 : lead <= 0)) return known
    misses.delete(sessionID)
    hints.set(sessionID, hint)
    return hint
  }
  function info(sessionID) {
    if (infos.has(sessionID)) return Promise.resolve(infos.get(sessionID))
    return share(`info/${sessionID}`, async () => {
      try {
        const reply = await within(LOOKUP_MS, ctx.session.get({ sessionID }))
        const found = reply?.data ?? reply
        if (!found?.location?.directory) return undefined
        bounded(infos, sessionID, found)
        bounded(parents, sessionID, typeof found.parentID === "string" ? found.parentID : null)
        return found
      } catch {}
    })
  }
  // Read each time: another window may have bound the session since.
  async function hint(sessionID, strict = false) {
    let saved
    try { saved = await within(LOOKUP_MS, ctx.storage.get(`binding/${sessionID}`)) }
    catch (error) { if (strict) throw error; return hints.get(sessionID) }
    if (saved === undefined || saved === null) {
      if (hints.has(sessionID)) return hints.get(sessionID)
      bounded(misses, sessionID, true)
      return null
    }
    return isId(saved.job) && isId(saved.incarnation) ? keep(sessionID, { ...saved, restored: true }) : hints.get(sessionID)
  }
  const save = async (key, value) => {
    // A storage set replaces an entire value; the switch and its question
    // share that write, never a partially populated pair of fields or keys.
    try { await within(LOOKUP_MS, ctx.storage.set(key, value)); return true } catch { return false }
  }
  const saveQuestion = (key, question) => share(key, async () => {
    if (!(await save(key, question))) {
      bounded(unsavedQuestions, key, question)
      return false
    }
    unsavedQuestions.delete(key)
    published(question)
    return true
  })
  const read = (key) => within(LOOKUP_MS, ctx.storage.get(key))
  const remove = (key) => within(LOOKUP_MS, ctx.storage.remove(key))
  const keys = (prefix) => storageKeys(ctx.storage, prefix, LOOKUP_MS)
  async function readEntry(key) {
    const value = await read(key)
    if (value != null) return value
    // Some hosts return null for a removed key. Only an extant null is damage.
    for await (const found of keys(key)) {
      if (found !== key) continue
      if (value === undefined) throw new Error("could not read intent")
      return value
    }
  }
  async function quarantine(key, value, session) {
    const id = createHash("sha256").update(JSON.stringify([key, value])).digest("hex")
    const archive = `damaged/${id}`
    const fresh = (await read(archive)) == null
    // Keep the stop separate from the bounded diagnostic copies. Never evict
    // an active stop just because another damaged record was found.
    // One that names no session stops nobody: the disk says who has a job.
    if (session && !(await save(`${BLOCKED}${session}/${id}`, true))) throw new Error("could not mark damaged intent")
    if (fresh) {
      if (!(await save(warningKey(session), true))) throw new Error("could not queue damage warning")
      const saved = []
      for await (const old of keys("damaged/")) if (old !== archive) saved.push(old)
      for (const old of saved.slice(0, Math.max(0, saved.length - MAX_DAMAGED + 1))) await remove(old)
      if (!(await save(archive, { key, value }))) throw new Error("could not preserve damaged intent")
      damaged(session)
    }
    await remove(key)
    switches.delete(key)
  }
  // Question keys from older windows do not identify their publishers. Also
  // look for switch keys that no per-session scan would ever see.
  function audit() {
    return share("intent-audit", async () => {
      const bad = []
      for await (const key of keys("bind/")) {
        const session = journalSession(key)
        if (session && key.split("/")[2]) continue
        const value = await readEntry(key)
        if (value !== undefined) bad.push([key, value, session])
      }
      for await (const key of keys("own/")) {
        const value = await readEntry(key)
        if (value !== undefined && !questionOf(value, key)) bad.push([key, value, isId(value?.publisher) ? value.publisher : undefined])
      }
      for (const [key, value, session] of bad) {
        if (session) await quarantine(key, value, session)
        else await quarantine(key, value).catch(() => {})
      }
      try {
        for await (const key of keys(WARNING)) {
          const session = key.slice(WARNING.length)
          if (session === "_" || isId(session)) damaged(session === "_" ? undefined : session)
        }
      } catch {} // A warning read is advisory; the stop itself is durable.
    })
  }
  async function handoff(key, change) {
    const { question, ...switchOnly } = change.intent
    if (question) {
      if (!(await save(`own/${question.decisionID}`, question)) || !(await save(key, switchOnly))) return false
      change.intent = switchOnly
      published(question)
    }
    return true
  }
  // Tells the engine about finished transitions, oldest first, until it answers for
  // each. They are kept in storage, for other windows and past a restart. False
  // while one is unanswered: the engine's record is then behind.
  async function report(sessionID, preferred) {
    const prefix = `bind/${sessionID}/`
    const open = new Map()
    await audit()
    try {
      for await (const key of storageKeys(ctx.storage, prefix, LOOKUP_MS)) {
        const intent = await readEntry(key)
        // Another window may already have finished and removed this key.
        if (intent !== undefined) open.set(key, { intent })
      }
    } catch { return false }
    for (const [key, change] of switches) if (key.startsWith(prefix)) open.set(key, change)
    for (const [key, change] of open) {
      if (switchOf(change.intent, sessionID)) continue
      await quarantine(key, change.intent, sessionID)
      open.delete(key)
    }
    const blocked = []
    const blockedPrefix = `${BLOCKED}${sessionID}/`
    for await (const key of keys(blockedPrefix)) blocked.push(key.slice(blockedPrefix.length))
    const canRepair = (change) => blocked.every((id) => change?.intent.repair?.includes(id))
    const recovery = blocked.length && (canRepair(open.get(preferred)) ? [preferred, open.get(preferred)] :
      [...open].find(([, change]) => canRepair(change)))
    if (blocked.length && !recovery) return { blocked }
    let known = open.size ? await hint(sessionID, true) : null
    for (const [key, change] of recovery ? [recovery] : [...open].sort(([, a], [, b]) => a.intent.last - b.intent.last)) {
      const { intent } = change
      const receipt = receiptOf(intent)
      if (change.saving && !(await change.saving)) {
        change.saving = save(key, intent)
        if (!(await change.saving)) return false
      }
      if (!change.said) {
        try {
          const reply = await tell(intent.cwd, { op: "bind", session: sessionID, ...receipt })
          if (reply?.outcome === "ok" || reply?.outcome === "refused") change.said = reply.outcome
        } catch {}
      }
      // Ownership is separate from binding. A root can own what it published
      // even if the binding record could not be read. A child still checks its
      // root before asking. Keep the question in at least one durable queue.
      if (!(await handoff(key, change))) return false
      if (!change.said) return recovery ? { blocked } : false
      // Keep a restart hint even if the process died before saving one. It
      // isn't authority, but discovers idle sessions without a run event.
      if (!(known?.last > receipt.last)) {
        const { stage, next } = intent.notice ?? {}
        known = keep(sessionID, { ...receipt, stage, next, ...(change.said === "refused" ? { released: true } : {}) }, true)
        if (!(await save(`binding/${sessionID}`, known))) return false
      }
      if (recovery && change.said === "ok") {
        // A fresh explicit binding supersedes switches saved before recovery.
        // Keep their questions; only the engine decides if they still matter.
        for (const [olderKey, older] of open) {
          if (olderKey === key) continue
          await older.saving
          if (!(await handoff(olderKey, older))) return false
          await remove(olderKey)
          const at = repoOf(older.intent.cwd)
          if (at) try { removeMarker(at, configDir, sessionID, older.intent.marker) } catch {}
          switches.delete(olderKey)
        }
        for (const id of blocked) await remove(`${blockedPrefix}${id}`)
      }
      await remove(key)
      switches.delete(key)
      const repo = repoOf(intent.cwd)
      if (repo) {
        if (change.said === "ok") records.add(recordOf(repo, configDir, sessionID))
        try { settleMarker(repo, configDir, sessionID, intent.marker, change.said === "ok") } catch {} // it only asks again
      }
      if (recovery && change.said !== "ok") return { blocked }
      if (recovery) {
        const remaining = []
        for await (const marker of keys(blockedPrefix)) remaining.push(marker.slice(blockedPrefix.length))
        if (remaining.length) return { blocked: remaining }
      }
    }
    return ![...switches.keys()].some((key) => key.startsWith(prefix))
  }
  // Finished switches still to be told: this process's, and what storage has from
  // before it or from another window, also of versions that left no marker. A failed
  // read is not repeated for each step.
  async function journal(sessionID) {
    const prefix = `bind/${sessionID}/`
    const entries = [...switches].filter(([key]) => key.startsWith(prefix)).map(([, { intent }]) => intent)
    if (Date.now() - unread.get(sessionID) < UNREAD_MS) return { entries, failed: true }
    try {
      const saved = await share(`journal/${sessionID}`, async () => {
        const found = []
        for await (const key of keys(prefix)) found.push(await read(key).catch(() => null) ?? {})
        for await (const _ of keys(`${BLOCKED}${sessionID}/`)) found.push({})
        return found
      })
      return { entries: [...entries, ...saved] }
    } catch {
      bounded(unread, sessionID, Date.now())
      return { entries, failed: true }
    }
  }
  // One at a time for a session; a later one sees what the earlier left.
  function prepare(sessionID, preferred) {
    const run = (reports.get(sessionID) ?? Promise.resolve()).then(() => report(sessionID, preferred)).catch(() => false)
    reports.set(sessionID, run)
    void run.finally(() => { if (reports.get(sessionID) === run) reports.delete(sessionID) }).catch(() => {})
    return within(timeoutMs, run).catch(() => false)
  }
  const settle = async (sessionID) => (await prepare(sessionID)) === true
  // Reminders need no fresh read, and none for a job the user released.
  const shown = (found) => found?.released ? null : found
  const recall = async (sessionID) => shown(hints.get(sessionID) ?? (misses.has(sessionID) ? null : await share(`hint/${sessionID}`, () => hint(sessionID))))
  return {
    info, audit, prepare,
    warned: (session) => remove(warningKey(session)).catch(() => {}),
    hint,
    cached: (sessionID) => infos.get(sessionID),
    pending: () => [...new Set([...switches.keys()].map((key) => key.split("/")[1]))],
    // What is known of the session's own job here (jobState).
    async know(sessionID, repo) {
      const { entries, failed } = await journal(sessionID)
      const file = repo && recordOf(repo, configDir, sessionID)
      const known = jobState({ repo, configDir, sessionID, journal: entries,
        seen: repo ? records.has(file) : [...records].some((name) => path.basename(name) === short(sessionID)) })
      if (known.record && repo) records.add(file)
      return { ...known, failed: known.failed || failed === true }
    },
    // The parent, null for a root, undefined when OpenCode did not say.
    async parentOf(sessionID) {
      if (!parents.has(sessionID)) await info(sessionID)
      return parents.get(sessionID)
    },
    // A finished launch names its child, so nothing has to be looked up later.
    adopted(sessionID, parentID) { if (!parents.has(sessionID)) bounded(parents, sessionID, parentID) },
    // What to send the engine about a session that may have a job here, null for
    // an ordinary one, false when a switch could not be reported.
    async couldBeBound(sessionID, repo) {
      if (!repo || (await this.know(sessionID, repo)).state === "none") return null
      const state = await prepare(sessionID)
      if (state?.blocked) return { damaged: true }
      if (!state) return false
      // Without a hint the engine's record says it all.
      const found = await hint(sessionID)
      return found ? receiptOf(found) : {}
    },
    // For reminders: the hint of the session or of the nearest parent with one.
    async resolve(sessionID) {
      for (let id = sessionID, depth = 0; typeof id === "string" && depth < 8; depth++) {
        const binding = await recall(id)
        if (binding) return { sessionID: id, binding }
        const found = binding === null ? await info(id) : undefined
        if (!found) return undefined
        id = found.parentID
      }
      return null
    },
    // The same from memory; undefined when that is not enough.
    peek(sessionID) {
      for (let id = sessionID, depth = 0; depth < 8; depth++) {
        const binding = shown(hints.get(id))
        if (binding) return { sessionID: id, binding }
        const found = hints.has(id) || misses.has(id) ? infos.get(id) : undefined
        if (!found) return undefined
        if (!found.parentID) return null
        id = found.parentID
      }
      return null
    },
    began: ({ sessionID, id }, number, repo, repair, marker) => bounded(numbers, `${sessionID}\n${id}`, { number, repo, repair, marker }),
    running: ({ name }) => [...numbers.values()].some(({ marker, idle }) => marker === name && !idle),
    // Its run is over, so no transition of it is running any more.
    ended(sessionID) { for (const [key, started] of numbers) if (key.startsWith(`${sessionID}\n`)) started.idle = true },
    // The number a finished transition began with, once.
    beganWith({ sessionID, id }) {
      const key = `${sessionID}\n${id}`
      const started = numbers.get(key)
      numbers.delete(key)
      return started
    },
    // A transition that visibly changed nothing leaves nothing to report.
    abandoned(event) {
      const { repo, marker } = this.beganWith(event) ?? {}
      if (repo) try { removeMarker(repo, configDir, event.sessionID, marker) } catch {}
    },
    settle,
    // A finished transition: in memory at once, then saved and told to the engine.
    registerQuestion(question) {
      return !question || saveQuestion(`own/${question.decisionID}`, question)
    },
    async retryQuestions() {
      const saved = await Promise.all([...unsavedQuestions].map(([key, question]) => saveQuestion(key, question)))
      return saved.every(Boolean)
    },
    // "ok" when the session is on that job, "refused" when it is not, undefined
    // when the engine did not say.
    async bind(sessionID, receipt, cwd, question, repair, marker) {
      const { stage, next } = receipt
      const intent = { cwd, ...receiptOf(receipt), notice: { stage, next }, ...(question ? { question } : {}), ...(repair ? { repair } : {}), ...(marker ? { marker } : {}) }
      const key = `bind/${sessionID}/${receipt.last}-${receipt.job}-${receipt.incarnation}${question ? `/${question.decisionID}` : ""}`
      const change = { intent, saving: save(key, intent) }
      switches.set(key, change)
      const state = await prepare(sessionID, key)
      return state === true ? change.said : state?.blocked ? "damaged" : undefined
    },
    // The engine says the user released this job: no more reminders of it.
    released(sessionID, incarnation) {
      const known = hints.get(sessionID)
      if (known?.incarnation === incarnation) known.released = true
    },
    forget(sessionID) { infos.delete(sessionID) },
    clear() { for (const state of [infos, parents, hints, misses, records, unread, numbers, switches, unsavedQuestions]) state.clear() },
  }
}

const refusal = (next) => new Error(`nitm: ${next}`)
const UNREAD = "Whether this session has a job could not be checked, so this step was not run. Try it again; if it keeps failing, restart OpenCode or ask the user to do it in their terminal."
export const damageMessage = (session) => session ?
  `Damaged Factory intent for ${session}. Run /nitm:factory start <job> again.` :
  "A damaged Factory intent did not name a session. It was set aside and stops nothing."
export const SWITCH_WAIT = "The Factory binding could not be checked: storage could not be read or a job switch could not be reported. Try it again when storage and the engine are available."

// The execute.before check. Throwing refuses the call. Only a call that could
// need the gate looks anything up, and `engine` is only reached for a session with
// evidence of a job in that repository, its own or a parent's. The engine decides
// which job that is and answers in the same step; when it cannot, the call is
// refused. Without evidence the call runs, and `unsure` hears of a failed lookup.
export function createInterceptor({ sessions, directory, engine, spawn, timeoutMs, configDir = userConfigDir(), unsure = () => {} }) {
  const down = new Set()
  const launches = new Map() // allowed deploy-agent launch, until its child is known
  const deployers = new Map() // child session -> the deploy agent it runs
  const running = new Map() // subagent call -> its session, until its child is known
  const planOf = createPlanner({ directory, configDir, baseOf, deployerOf: ({ sessionID }) => deployers.get(sessionID) })
  // True to let the call through, false when the engine has the session unbound.
  async function gate(sessionID, receipt, { cwd, extra }, callID) {
    let reply
    try {
      const { file } = await engine()
      reply = await askGate({ file, cwd, request: { schemaVersion: 1, sessionID, ...receipt, ...extra, call: callID }, spawn, timeoutMs })
    } catch {
      reply = { decision: "error" }
    }
    if (reply.decision === "error") down.add(sessionID)
    else down.delete(sessionID)
    if (reply.decision === "allow") return true
    if (reply.decision === "unbound") {
      sessions.released(sessionID, receipt.incarnation)
      return false
    }
    throw refusal(reply.next || (reply.decision === "refuse" ? "This step is not allowed yet. Resume the job to see the next one."
      : `The job gate could not be checked. Make sure the nitm engine is installed, or ask the user to run \`nitm factory unbind ${receipt.job ?? "<job>"}\` in their terminal.`))
  }
  // The session and its known parents, and whether that is all of them.
  async function line(sessionID) {
    const ids = []
    for (let id = sessionID; typeof id === "string" && ids.length < 8;) {
      ids.push(id)
      id = await sessions.parentOf(id)
      if (id === undefined) return { ids, complete: false }
    }
    return { ids, complete: true }
  }
  // An unknown session could be the child a job session is running right now.
  async function orphaned(repo) {
    for (const parent of new Set(running.values())) {
      for (const id of (await line(parent)).ids) if ((await sessions.know(id, repo)).state !== "none") return true
    }
    return false
  }
  async function mayHaveJob(sessionID, repo) {
    const { ids, complete } = await line(sessionID)
    const found = []
    for (const id of ids) found.push(await sessions.know(id, repo))
    if (found.some(({ state }) => state !== "none") || (!complete && await orphaned(repo))) return true
    if (!complete || found.some(({ failed }) => failed)) unsure(sessionID)
    return false
  }
  // Asks about the session, then about each parent, until one is bound.
  async function check(sessionID, call, callID) {
    let id = sessionID
    for (let depth = 0; depth < 8 && typeof id === "string"; depth++) {
      const receipt = await sessions.couldBeBound(id, call.repo)
      if (receipt === false) throw refusal(SWITCH_WAIT)
      if (receipt?.damaged) throw refusal(damageMessage(id))
      const known = call.repo ? await sessions.know(id, call.repo) : { state: "none" }
      if (known.why === "lost") throw refusal(LOST)
      if (receipt && await gate(id, receipt, call, callID)) return
      if (!receipt && known.failed) unsure(sessionID)
      id = await sessions.parentOf(id)
      if (id === undefined) {
        if (await orphaned(call.repo)) throw refusal(UNREAD)
        unsure(sessionID)
      }
    }
  }
  // A transition may put the session on another job. Its number is read first, so
  // that the switch cannot be mistaken for one from before somebody else's.
  async function begin(event) {
    // Any other command is told apart before anything is looked up.
    if (event.tool !== "shell" || !shellCommands(event.input?.command, ".").some(({ argv }) => factoryArgs(argv)?.[0] === "transition")) return
    const repo = transitionRepo(event.input, await baseOf(event.sessionID))
    if (!repo) return
    // An earlier switch still to be told would otherwise come after this one.
    const prepared = await sessions.prepare(event.sessionID)
    if (!prepared) throw refusal(SWITCH_WAIT)
    let reply
    try {
      const { file } = await engine()
      reply = (await askEngine({ file, args: ["factory", "delivery"], cwd: repo.root, spawn, timeoutMs,
        request: { schemaVersion: 1, op: "number", session: event.sessionID } }))?.reply
    } catch {}
    if (reply?.outcome !== "ok" || !isNumber(reply.number)) {
      throw refusal("The job of this session could not be checked, so the transition was not run. Try it again; if it keeps failing, continue in a new session with `/nitm:factory start <job>`.")
    }
    const marker = markerOf(event.sessionID, event.id)
    try { beginMarker(repo, configDir, event.sessionID, marker, { number: reply.number, cwd: repo.root }, sessions.running) } catch {
      throw refusal("The start of this transition could not be saved, so the transition was not run. Make the nitm folder in the user's configuration directory private (mode 700) and writable, and try it again.")
    }
    sessions.began(event, reply.number, repo, prepared.blocked, marker)
  }
  async function baseOf(sessionID) {
    const found = await sessions.info(sessionID)
    if (found) return found.location.directory
    if (await mayHaveJob(sessionID, repoOf(directory, true))) throw new Unreadable("The session directory")
    return directory
  }

  return {
    // True while the engine is failing for this session's job.
    down: (sessionID) => down.has(sessionID),
    // The child of an allowed launch is the one session that deploys under that name.
    after(event) {
      if (event?.tool !== "subagent") return
      const key = `${event.sessionID}\n${event.id}`
      const agent = launches.get(key)
      launches.delete(key)
      running.delete(key)
      const child = event.status === "completed" ? event.result?.output?.sessionID : undefined
      if (typeof child === "string" && child !== event.sessionID) sessions.adopted(child, event.sessionID)
      if (agent && typeof child === "string" && child !== event.sessionID) bounded(deployers, child, agent)
    },
    // Its run is over.
    ended(sessionID) {
      deployers.delete(sessionID)
      sessions.ended(sessionID)
      for (const [key, parent] of running) if (parent === sessionID) running.delete(key)
    },
    async before(event) {
      const tool = event?.tool
      if (tool !== "edit" && tool !== "write" && tool !== "patch" && tool !== "shell" && tool !== "subagent") return
      let plan
      try {
        // A continued child keeps nothing from an earlier launch.
        if (tool === "subagent") deployers.delete(event.input?.sessionID)
        plan = await planOf(event)
      } catch (error) {
        // A call that could not be read is not let past a job.
        const unreadable = error instanceof Unreadable
        if (await mayHaveJob(event.sessionID, unreadable ? null : repoOf(directory))) throw unreadable ? error : refusal(UNREAD)
        if (unreadable) unsure(event.sessionID)
      }
      if (plan?.denied) throw refusal(plan.denied)
      const callID = /^[\x21-\x7e]{1,256}$/.test(event.id) && typeof event.id === "string" ? event.id : undefined
      for (const call of plan?.calls ?? []) await check(event.sessionID, call, callID)
      await begin(event)
      if (tool !== "subagent") return
      const key = `${event.sessionID}\n${event.id}`
      if (plan?.launch) bounded(launches, key, plan.launch)
      if (typeof event.input?.sessionID !== "string") bounded(running, key, event.sessionID)
    },
  }
}
