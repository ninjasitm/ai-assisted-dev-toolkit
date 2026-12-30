// Effects for the v7 OpenCode plugin: shell environment and the
// short pointers appended to a successful tool result. All of it is optional:
// callers swallow every error.

import { existsSync } from "node:fs"
import path from "node:path"
import { damageMessage, failedTransition, fileTargets, gitCommand, mainOf, questionOf, receipt, repoOf, transitionRepo, shellCommands, storageKeys, SWITCH_WAIT, within, worktreeRoot } from "./opencode-adapter.mjs"

const MAX_POINTER = 200
const MAX_KEYS = 2048
const MAX_SESSIONS = 256
const STORE_MS = 1000
const POLL_MS = 5000 // then doubling while there is still something to wait for
const SEND_MS = 5000
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const DENIED = /^(PATH|HOME|SHELL|ENV|IFS|PS4|BASH_ENV|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|RUBYLIB|PERL5OPT|PERL5LIB|CLASSPATH|JAVA_TOOL_OPTIONS|GOFLAGS|GOPROXY)$|^(LD_|DYLD_|BASH_FUNC_|NPM_CONFIG_|XDG_|GIT_)|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|KEY|AUTH|COOKIE|SESSION/

// The project's own list of constants (plugin option `env`), minus anything
// that could change what runs or carry a secret.
export function envValues(env) {
  if (!env || typeof env !== "object" || Array.isArray(env)) return {}
  return Object.fromEntries(Object.entries(env).slice(0, 64).filter(([name, value]) =>
    ENV_NAME.test(name) && !DENIED.test(name) && typeof value === "string" && Buffer.byteLength(value) <= 1024 && !/[\0\r\n]/.test(value)))
}

function envNotice(config, env) {
  if (config === undefined) return
  if (!config || typeof config !== "object" || Array.isArray(config)) return ["plugin option `env` ignored: expected an object."]
  const names = Object.keys(config)
  const refused = names.filter((name) => !Object.hasOwn(env, name))
  if (!refused.length) return
  const lines = names.length > 64 ? ["plugin option `env` exceeds the 64-entry limit."] : []
  const line = (group) => `plugin option \`env\` ignored ${group}: not allowed.`
  let group = ""
  for (const name of refused) {
    const shown = name.length && name.length <= 128 && !/[^A-Za-z0-9_.-]/.test(name) ? name : "an unusual name"
    const next = group ? `${group}, ${shown}` : shown
    if (`nitm: ${line(next)}`.length <= MAX_POINTER) group = next
    else {
      lines.push(line(group))
      group = shown
    }
  }
  lines.push(line(group))
  return lines
}

const clip = (text) => {
  let out = text.slice(0, MAX_POINTER)
  while (Buffer.byteLength(out) > MAX_POINTER) out = out.slice(0, -1)
  return out
}

const bounded = (entries, key, value) => {
  if (entries.size >= MAX_KEYS) entries.delete(entries.keys().next().value)
  if (value === undefined) entries.add(key)
  else entries.set(key, value)
}

export function createEffects({ ctx, sessions, gateDown = () => false, retry = () => {}, reminded = () => {} }) {
  const env = envValues(ctx.options?.env)
  const badEnv = envNotice(ctx.options?.env, env)
  const pending = new Map() // session -> Map(key -> line or report)
  const sent = new Set() // session + key already queued
  const steps = new Map()
  const compacting = new Set()
  const advised = new Set()
  let limits
  let unknownDamage = false

  // Queued once per session and key until `again` clears it.
  function point(session, key, text) {
    const id = `${session}\n${key}`
    if (sent.has(id)) return
    bounded(sent, id)
    if (!pending.has(session)) {
      // Sessions that never succeed again must not pile up.
      if (pending.size >= MAX_SESSIONS) pending.delete(pending.keys().next().value)
      pending.set(session, new Map())
    }
    const pointer = (line) => clip(`nitm: ${line}`)
    pending.get(session).set(key, Array.isArray(text) ? text.map(pointer) : pointer(text))
  }
  const again = (session, key) => sent.delete(`${session}\n${key}`)
  const rearmContext = (session) => {
    advised.delete(session)
    const queue = pending.get(session)
    if (queue?.delete("context") && !queue.size) pending.delete(session)
  }

  const recovery = (binding) =>
    `job ${binding.job} is bound${binding.next ? ` (next: ${binding.next})` : ""}. Resume it with \`nitm factory transition\` before changing files.`

  async function start(session) {
    const info = await sessions.info(session)
    if (badEnv && info && info.location.directory === ctx.location?.directory) point(session, "env", badEnv)
    const found = await sessions.resolve(session)
    if (found?.binding.restored) point(session, "recovery", recovery(found.binding))
    if (info && !info.parentID && existsSync(path.join(worktreeRoot(info.location.directory), "CHANGELOG.md"))) {
      point(session, "orientation", "recent changes are under [Unreleased] in CHANGELOG.md.")
    }
    return found
  }

  // The engine says whether the session is on the job now. The tool result waits
  // for that, so that nothing is announced for a job it is not on.
  async function record(event, done) {
    const session = event.sessionID
    const { acceptance, asked, ...found } = done
    const began = sessions.beganWith(event)
    const binding = { ...found, last: began?.number ?? 0 } // none: as old as can be
    const info = sessions.cached(session)
    const repo = began?.repo ?? transitionRepo(event.input, info?.location.directory ?? ctx.location?.directory ?? ".")
    if (!repo) return
    const question = asked && { cwd: repo.root, job: done.job, incarnation: done.incarnation, decisionID: asked, publisher: session }
    if (done.deployQuestion) {
      if (!(await sessions.registerQuestion(question))) retry()
      return
    }
    const said = await sessions.bind(session, binding, mainOf(repo), question, began?.repair, began?.marker)
    if (said === "damaged") {
      point(session, "damaged", damageMessage(session))
      return
    }
    if (!said) {
      point(session, "switch-wait", SWITCH_WAIT)
      retry()
    }
    if (said === "refused") {
      pending.delete(session)
      again(session, "unclear")
      point(session, "unclear", "it is unclear which job this session works on. Run `/nitm:factory start <job>` for the one you want; until then steps that need its approval are refused.")
    }
    if (said !== "ok") return
    if (began?.repair) {
      await sessions.warned(session)
      pending.get(session)?.delete("damaged")
      again(session, "damaged")
      retry()
    }
    pending.get(session)?.delete("unclear")
    bounded(sent, `${session}\nrecovery`)
    if (binding.stage) point(session, `stage:${done.job}:${binding.stage}`, `job ${done.job} is at ${binding.stage}${done.next ? `; next: ${done.next}` : ""}.`)
    if (acceptance === "accepted") point(session, `accepted:${done.job}`, `job ${done.job} is accepted. Offer a retro.`)
  }

  function observe(event, found) {
    const session = event.sessionID
    if (event.tool === "shell") {
      if (found && event.result?.output?.exitCode === 0 &&
          shellCommands(event.input?.command, "/").some((command) => gitCommand(command)?.verb === "commit")) {
        again(session, "docs")
        point(session, "docs", "before completion, update the docs or record why none are needed.")
      }
    } else if (found) {
      for (const file of fileTargets(event.tool, event.input)) {
        const name = path.basename(file).toLowerCase()
        if (/^(prd|spec|plan)\.md$/.test(name)) {
          again(session, `stale:${name}`)
          point(session, `stale:${name}`, `${name} changed; approvals of the earlier version no longer count.`)
        }
      }
    }
  }

  // One ordinary pointer of at most 200 bytes; an env report shows all its
  // bounded lines together. Anything that does not fit waits for the next result.
  function deliver(event) {
    const queue = pending.get(event.sessionID)
    if (!queue?.size || event.codemode || !event.result || gateDown(event.sessionID)) return
    const content = event.result.content
    if (content !== undefined && typeof content !== "string" && !Array.isArray(content)) return
    let line = ""
    let report
    let docs = false
    for (const [key, text] of queue) {
      if (Array.isArray(text)) {
        if (line) break
        report = text
        queue.delete(key)
        break
      }
      const next = line ? `${line} ${text.slice("nitm: ".length)}` : text
      if (Buffer.byteLength(next) > MAX_POINTER) break
      line = next
      queue.delete(key)
      if (key === "docs") docs = true
      if (key === "damaged" || key === "unknown-damage") void sessions.warned(key === "damaged" ? event.sessionID : undefined)
    }
    if (!queue.size) pending.delete(event.sessionID)
    const lines = report ?? [line]
    event.result.content = typeof content === "string" ? `${content}\n${lines.join("\n")}` : (content ?? []).concat(lines.map((text) => ({ type: "text", text })))
    if (docs) reminded(event)
  }

  async function limit(model) {
    if (!limits) {
      const reply = await within(1000, ctx.model.list())
      limits = new Map()
      for (const m of reply?.data ?? reply ?? []) {
        const windows = [m.limit?.input, m.limit?.context].filter((n) => Number.isSafeInteger(n) && n > 0)
        if (windows.length) limits.set(`${m.providerID}/${m.id}`, Math.min(...windows))
      }
    }
    return limits.get(model)
  }

  return {
    env(event) {
      if (event?.env) Object.assign(event.env, env)
    },
    start,
    damaged(session) {
      if (session) point(session, "damaged", damageMessage(session))
      else unknownDamage = true
    },
    unsure(session) {
      point(session, "unsure", "this chat's Factory job could not be looked up, so it was treated as having none.")
    },
    waiting(session, waiting) {
      if (waiting) point(session, "switch-wait", `Automatic continuation paused. ${SWITCH_WAIT}`)
      else {
        pending.get(session)?.delete("switch-wait")
        again(session, "switch-wait")
      }
    },
    answerPointer(session, job, id) {
      point(session, `answer:${id}`, `Job ${job} has an answer. Finish this step, then resume ${job}.`)
    },
    queued: () => pending.size,
    // Waits only after a transition; lookups and storage run behind other results.
    // The closing plugin only journals a published question for the next instance.
    async preserveQuestion(event) {
      const done = receipt(event)
      if (done?.asked) await record(event, done)
    },
    async after(event) {
      const session = event.sessionID
      const known = sessions.peek(session)
      const ready = start(session).catch(() => null)
      if (event.status !== "completed") return void sessions.beganWith(event)
      const done = receipt(event)
      if (done) await record(event, done)
      else if (failedTransition(event)) sessions.abandoned(event)
      else if (sessions.beganWith(event)) {} // its result was not seen; its marker stays
      else if (known !== undefined) observe(event, known)
      else void ready.then((found) => observe(event, found)).catch(() => {})
      if (unknownDamage && !event.codemode && event.result) {
        point(session, "unknown-damage", damageMessage())
        unknownDamage = false
      }
      deliver(event)
    },
    // Server events arrive for every project; only this location needs effects.
    async event(event) {
      const data = event?.data ?? {}
      // Run events are for answer delivery; looking the session up here would be waste.
      if (event?.type?.startsWith("session.execution.")) return
      if (event?.type === "model.updated") return void (limits = undefined)
      const session = data.sessionID
      if (typeof session !== "string") return
      if (event.type === "session.moved" || event.type === "session.deleted") sessions.forget(session)
      if (event.type === "session.deleted") return void steps.delete(session)
      const info = await sessions.info(session)
      if (info?.location.directory !== ctx.location?.directory) return
      switch (event.type) {
        case "session.forked": {
          const parent = await sessions.resolve(data.parentID)
          if (parent) point(session, "fork", `this fork is not bound to job ${parent.binding.job}. Run /nitm:factory to resume it here.`)
          return
        }
        case "session.step.started":
          steps.delete(session)
          if (data.model && typeof data.assistantMessageID === "string" && data.assistantMessageID) {
            bounded(steps, session, { message: data.assistantMessageID, model: `${data.model.providerID}/${data.model.id}` })
          }
          return
        case "session.step.failed":
        case "session.step.ended": {
          const step = steps.get(session)
          const message = data.assistantMessageID
          if (typeof message !== "string" || !message || step?.message !== message) return
          steps.delete(session)
          // Silent when native help is on or running, or the window is unknown.
          if (event.type === "session.step.failed" || compacting.has(session) || ctx.options?.nativeAssist === true) return
          const t = data.tokens
          const used = t?.input + t?.cache?.read + t?.cache?.write
          const window = await limit(step.model)
          if (!window || !Number.isSafeInteger(used) || used < 0 || used > window) return
          // A clear drop re-arms the warning; a wobble around 90% does not.
          if (used <= window * 0.8) return rearmContext(session)
          if (used < window * 0.9 || advised.has(session)) return
          bounded(advised, session)
          again(session, "context")
          return point(session, "context", "context is over 90% full. Finish this unit of work, then compact or hand off.")
        }
        case "session.compaction.started":
          return void bounded(compacting, session)
        case "session.compaction.failed":
          return void compacting.delete(session)
        case "session.compaction.ended": {
          compacting.delete(session)
          steps.delete(session)
          rearmContext(session)
          const found = await sessions.resolve(session)
          again(session, "recovery")
          if (found) point(session, "recovery", recovery(found.binding))
          else if (existsSync(path.join(worktreeRoot(info.location.directory), "CHANGELOG.md"))) {
            again(session, "orientation")
            point(session, "orientation", "recent changes are under [Unreleased] in CHANGELOG.md.")
          }
        }
      }
    },
    dispose() {
      for (const state of [pending, sent, steps, compacting, advised]) state.clear()
    },
  }
}

// ---- answers from the local Factory app ---------------------------------------

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const DELIVERY_ID = /^msg_nitm[0-9a-f]{32}$/
const REPORT_MS = 5 * 60_000 // the engine forgets a session report after ten
const RETRY = ["retry", "retry_one_round"]

// After a run the person (or anything else) interrupted, only "Try again" on a
// stop may continue the session.
const mayResume = (answer, outcome) => outcome !== "interrupted" ||
  (answer.kind === "stuck" && (answer.selected ?? []).some((choice) => RETRY.includes(choice)))

const busy = (info) => info.time?.busy && !(info.time.idle >= info.time.busy)

// Continues a session once its question is answered in the app. Only an
// unacknowledged publication is saved here; the engine owns who asked and who
// delivers (`factory delivery`). An unclear reply means ask again, more slowly.
export function createAnswers({ ctx, sessions, call, hasConsent = () => false, waiting = () => {}, pollMs = POLL_MS, sendMs = SEND_MS }) {
  // The engine grants within seconds of an answer on every system: where it
  // cannot read a waiter's lock (Windows) it only waits a little longer.
  const slowest = pollMs * 4
  const unclear = pollMs * 60
  const live = new Map() // session -> what is being done for it
  const reported = new Map() // session -> { at, job, incarnation, cwd }
  const registering = new Map()
  const peeks = new Map()
  const turns = new Set()
  let disposed = false
  let restoring
  let reading
  let restoreDelay = 0
  const read = async (session) => {
    try {
      const reply = await within(STORE_MS, ctx.session.get({ sessionID: session }))
      const info = reply?.data ?? reply
      return info?.location ? info : undefined
    } catch {}
  }
  const entryOf = (session) => {
    if (!live.has(session)) live.set(session, { runs: 0, delay: 0, unowned: new Map() })
    return live.get(session)
  }
  const pause = (session) => {
    const entry = live.get(session)
    if (!entry) return
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  // An entry lasts only while something is running, scheduled or still to own.
  const tidy = (session, entry) => {
    if (!entry.checking && !entry.timer && !entry.unowned.size && live.get(session) === entry) live.delete(session)
  }
  const later = (session, limit = slowest) => {
    pause(session)
    const entry = live.get(session)
    if (disposed || !entry) return
    entry.delay = Math.min(limit, entry.delay ? entry.delay * 2 : pollMs)
    entry.timer = setTimeout(() => void check(session).catch(() => {}), entry.delay)
    entry.timer.unref?.()
  }
  const switchWait = (session) => { waiting(session, true); later(session, unclear); return withdraw(session) }

  // Tells the engine this session can receive, or no longer can. False unless
  // the engine agrees; `not_bound` means it works on another job, or on none.
  async function report(session, { cwd, job, incarnation }, bound, decisionID) {
    let reply
    try { reply = await call(["factory", "session"], cwd, { schemaVersion: 1, job, incarnation, sessionID: session, bound, ...(decisionID ? { decisionID } : {}) }) } catch {}
    if (decisionID) return reply?.outcome === "ok"
    if (reply?.code === "not_bound") {
      reported.delete(session)
    } else if (reply?.outcome === "ok") {
      if (bound) reported.set(session, { at: Date.now(), cwd, job, incarnation })
      else reported.delete(session)
    } else {
      // It may or may not have landed: keep it, to report again or withdraw.
      reported.set(session, { at: 0, cwd, job, incarnation })
    }
    return reply?.outcome === "ok"
  }
  const withdraw = async (session) => {
    const was = reported.get(session)
    // Forgotten before the call, so checks that overlap withdraw once.
    if (reported.delete(session)) await report(session, was, false)
  }
  const drop = (session) => {
    pause(session)
    return withdraw(session)
  }

  const ask = async (cwd, request) => {
    try { return await call(["factory", "delivery"], cwd, { schemaVersion: 1, ...request }) } catch {}
  }
  const delivery = async (cwd, request) => {
    const reply = await ask(cwd, request)
    return reply?.outcome === "ok" ? reply : undefined
  }

  // Only a root session can be continued; undefined while that cannot be told.
  async function rootOf(session) {
    let id = session
    for (let depth = 0; depth < 8; depth++) {
      const info = await sessions.info(id)
      if (!info) return undefined
      if (!info.parentID) return id
      id = info.parentID
    }
  }
  // The first session to publish a question owns it. A child's question goes to
  // its root, if the engine has the root on that job. Repeated until the engine
  // answers for good: a refusal is final, anything else may pass.
  function own(entry) {
    return entry.owning ??= tellOwners(entry).finally(() => { entry.owning = undefined })
  }
  async function tellOwners(entry) {
    for (const question of entry.unowned.values()) {
      if (disposed) return
      const { cwd, publisher, ...asked } = question
      const root = await rootOf(publisher)
      if (disposed || root === undefined) continue
      if (root !== publisher) {
        // The engine compares with the root's job, so that has to be up to date.
        if (!(await sessions.settle(root))) { waiting(root, true); continue }
        asked.forChild = true
      }
      if (disposed) return
      const reply = await ask(cwd, { op: "own", ...asked, session: root })
      if (!disposed && (reply?.outcome === "refused" ||
          (reply?.outcome === "ok" && ["owner", "owned"].includes(reply.status)))) {
        entry.unowned.delete(asked.decisionID)
        try { await within(STORE_MS, ctx.storage.remove(`own/${asked.decisionID}`)) } catch {}
        if (!disposed && asked.forChild && reply.status === "owner") {
          // The child's completion won't check its root for an answer.
          const receiving = entryOf(root)
          if (receiving.checking) receiving.again = true
          else later(root)
        }
      }
    }
  }

  // One look at a time for a session; one asked for meanwhile follows it.
  async function check(session) {
    if (disposed) return
    pause(session)
    const entry = entryOf(session)
    if (entry.checking) {
      entry.again = true
      return entry.checking
    }
    entry.checking = (async () => {
      do {
        entry.again = false
        const run = entry.runs
        // True once a new run has begun: its end checks again.
        await look(session, entry, () => disposed || entry.runs !== run).catch((error) => {
          if (!entry.unowned.size) throw error
          later(session, unclear)
        })
      } while (entry.again && !disposed)
    })().finally(() => {
      entry.checking = undefined
      tidy(session, entry)
    })
    return entry.checking
  }

  async function look(session, entry, stale) {
    // Cheapest first: a session with no job costs a storage read at most.
    let repo
    try { repo = repoOf(ctx.location?.directory, true) } catch { return switchWait(session) }
    const receipt = await sessions.couldBeBound(session, repo)
    if (receipt === false) return switchWait(session)
    if (receipt?.damaged) { later(session, unclear); return withdraw(session) }
    const unbound = receipt === null
    if (unbound && !hasConsent(ctx.location?.directory)) {
      await own(entry)
      return entry.unowned.size ? later(session, unclear) : drop(session)
    }
    if (receipt === undefined) return later(session, unclear)
    waiting(session, false)
    const info = await read(session)
    if (stale()) return
    if (!info) {
      await withdraw(session)
      return later(session, unclear)
    }
    // Another project's session is left to its own plugin instance.
    if (info.location.directory !== ctx.location?.directory) {
      entry.unowned.clear()
      return drop(session)
    }
    // Owning a question does not wake the session; only delivery requires idle.
    await own(entry)
    if (stale()) return
    // Resuming would run even an archived session, so it is excluded here.
    if (info.parentID || info.time?.archived || info.revert) return entry.unowned.size ? later(session, unclear) : drop(session)
    // Running, here or in another process: the end of that run checks again.
    if (busy(info)) return entry.unowned.size ? later(session) : undefined
    const cwd = worktreeRoot(info.location.directory)
    if (!(await sessions.settle(session))) return switchWait(session)
    if (stale()) return
    const interrupted = info.outcome === "interrupted"
    const reply = await delivery(cwd, { op: unbound ? "claim-run" : "claim", session, ...receipt, ...(interrupted ? { afterInterrupt: true } : {}) })
    // The job the engine has the session on, whatever this window believed.
    const { job, incarnation } = reply ?? {}
    const binding = { cwd, job, incarnation }
    const named = ID.test(job ?? "") && ID.test(incarnation ?? "")
    const mine = reply?.status === "granted" && named &&
      ID.test(reply.decisionID ?? "") && reply.answer?.decisionID === reply.decisionID && DELIVERY_ID.test(reply.deliveryID ?? "")
    const settle = (op) => delivery(cwd, { op, session, deliveryID: reply.deliveryID })
    // Whatever was granted and will not be sent now is given back. The engine
    // refunds only this lease, not a previous attempt that may have arrived.
    const giveBack = async () => {
      if (reply?.status === "granted" && DELIVERY_ID.test(reply.deliveryID ?? "") && Number.isFinite(Date.parse(reply.leaseUntil))) {
        await delivery(cwd, { op: "release", session, deliveryID: reply.deliveryID, leaseUntil: reply.leaseUntil })
      }
    }
    if (stale()) return giveBack()
    // A session that changed jobs no longer receives for the earlier one.
    const was = reported.get(session)
    if (was && named && reply?.status !== "granted" && (was.job !== job || was.incarnation !== incarnation)) await withdraw(session)
    if (reply?.status === "none") {
      if (!entry.unowned.size) return drop(session)
      await withdraw(session)
      return later(session, unclear)
    }
    if (reply?.status === "pending") {
      // Not promised after an interruption, where most answers will not resume,
      // nor while the engine says why it cannot deliver.
      if (interrupted || reply.code) await withdraw(session)
      else if (named && !(Date.now() - reported.get(session)?.at < REPORT_MS)) {
        await report(session, binding, true)
      }
      return stale() ? undefined : later(session)
    }
    if (!mine || !(Date.parse(reply.leaseUntil) > Date.now())) {
      await giveBack()
      return later(session, unclear)
    }
    const now = await read(session)
    if (now && now.location.directory !== ctx.location?.directory) {
      await giveBack()
      return drop(session)
    }
    // Last, the engine's word that the session is still on this job: nothing is
    // awaited between its answer and the send.
    if (!(await sessions.settle(session))) {
      waiting(session, true)
      await giveBack()
      return switchWait(session)
    }
    if (!(await report(session, binding, true, reply.decisionID))) {
      await giveBack()
      return later(session, unclear)
    }
    if (stale()) return giveBack()
    if (!now || busy(now) || now.time?.archived || now.revert || !mayResume(reply.answer, now.outcome) ||
        !(Date.parse(reply.leaseUntil) > Date.now())) {
      await giveBack()
      return later(session)
    }
    // Only a call that throws before returning never left. Anything later may
    // come after the message was taken: keep the delivery and send the same ID.
    let sending
    try {
      // OpenCode admits an ID once and never wakes a session for a repeat.
      sending = ctx.session.synthetic({
        sessionID: session,
        id: reply.deliveryID,
        text: `The user answered job ${job} in the Factory app. Resume it from its record with \`/nitm:factory start ${job}\`.`,
        description: "Factory answer received",
        delivery: "queue",
      })
    } catch {
      await giveBack()
      await withdraw(session)
      return later(session, unclear)
    }
    try {
      await within(sendMs, Promise.resolve(sending))
    } catch {
      await withdraw(session)
      return later(session, unclear)
    }
    // Unconfirmed, the lease lapses and the same ID is sent again, to no effect.
    if (!(await settle("confirm"))) return later(session, unclear)
    return drop(session)
  }

  return {
    async peek(session, pointer) {
      if (disposed || typeof session !== "string" || (peeks.get(session)?.next ?? 0) > Date.now()) return
      const probe = { next: Date.now() + 15_000 }
      if (peeks.size >= MAX_SESSIONS) peeks.delete(peeks.keys().next().value)
      peeks.set(session, probe)
      const info = await sessions.info(session)
      if (!info || info.parentID || (!turns.has(session) && !busy(info)) || info.location.directory !== ctx.location?.directory || peeks.get(session) !== probe) return
      const reply = await delivery(worktreeRoot(info.location.directory), { op: "peek", session })
      if (disposed || peeks.get(session) !== probe) return
      if (reply?.status === "no_run") probe.next = Infinity
      if (reply?.status === "ready" && ID.test(reply.job ?? "") && ID.test(reply.decisionID ?? "")) pointer(session, reply.job, reply.decisionID)
    },
    retryRestore() {
      if (disposed || restoring) return
      restoreDelay = Math.min(slowest, restoreDelay ? restoreDelay * 2 : pollMs)
      restoring = setTimeout(() => {
        restoring = undefined
        void this.restore().catch(() => {})
      }, restoreDelay)
      restoring.unref?.()
    },
    unowned({ decisionID }) {
      if (disposed) return
      if (!registering.has(decisionID)) registering.set(decisionID, (async () => {
        // Restore and live bind can both notice the handoff. Recheck after
        // taking the local flight: one of them may already have retired it.
        const key = `own/${decisionID}`
        const question = questionOf(await within(STORE_MS, ctx.storage.get(key)), key)
        if (disposed) return
        if (!question) return this.retryRestore()
        const owner = (await rootOf(question.publisher)) ?? question.publisher
        const entry = entryOf(owner)
        entry.unowned.set(decisionID, question)
        await own(entry)
        if (entry.unowned.size) later(owner)
        tidy(owner, entry)
        return owner
      })().finally(() => registering.delete(decisionID)))
      return registering.get(decisionID)
    },
    tracked: () => live.size,
    // After a restart: switches, then questions the engine has not yet taken, then answers given
    // while the server was closed, once for each bound session.
    async restore() {
      if (disposed) return
      if (reading) return this.retryRestore()
      const look = (session) => check(session).catch(() => later(session, unclear))
      reading = (async () => {
        await sessions.audit()
        if (!disposed && !(await sessions.retryQuestions())) this.retryRestore()
        const switches = new Set(sessions.pending())
        for await (const key of storageKeys(ctx.storage, "bind/", STORE_MS)) switches.add(key.split("/")[1])
        for (const session of switches) {
          if (disposed) return
          const state = await sessions.prepare(session)
          if (!state) { waiting(session, true); this.retryRestore(); continue }
          if (state.blocked) continue
          waiting(session, false)
        }
        for await (const key of storageKeys(ctx.storage, "own/", STORE_MS)) {
          if (disposed) return
          const owner = await this.unowned({ decisionID: key.slice("own/".length) })
          if (live.get(owner)?.unowned.size) await look(owner)
        }
        for await (const key of storageKeys(ctx.storage, "binding/", STORE_MS)) {
          if (disposed) return
          await look(key.slice("binding/".length))
        }
        const cwd = ctx.location?.directory
        if (!disposed && hasConsent(cwd)) {
          const run = await delivery(worktreeRoot(cwd), { op: "run" })
          if (!run || (run.session !== undefined && (typeof run.session !== "string" || !ID.test(run.session)))) return this.retryRestore()
          if (run.session) await look(run.session)
        }
        if (!restoring) restoreDelay = 0
      })().catch(() => {
        // Not read is not the same as none: ask again.
        this.retryRestore()
      }).finally(() => { reading = undefined })
      return reading
    },
    async event(event) {
      const session = event?.data?.sessionID
      if (typeof session !== "string") return
      if (event.type === "session.execution.started") {
        bounded(turns, session)
        peeks.delete(session)
        const entry = live.get(session)
        if (entry) entry.runs++
        return pause(session)
      }
      if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed" ||
          (event.type === "session.execution.interrupted" && event.data.reason !== "shutdown")) {
        turns.delete(session)
        peeks.delete(session)
        const entry = live.get(session)
        if (entry) entry.delay = 0
        await check(session)
      }
    },
    // Withdraws what was reported, so the app does not promise a delivery.
    async dispose() {
      disposed = true
      peeks.clear()
      turns.clear()
      clearTimeout(restoring)
      for (const session of live.keys()) pause(session)
      await Promise.allSettled([reading, ...registering.values(), ...[...live.values()].flatMap(({ checking, owning }) => [checking, owning])])
      await Promise.allSettled([...reported].map(([session, binding]) => report(session, binding, false)))
    },
  }
}
