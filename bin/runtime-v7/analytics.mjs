// Best-effort local observations. The only tool-hook work here is bounded
// bookkeeping; host lookups, repository checks and engine calls run off-hook.
import { spawn as nodeSpawn } from "node:child_process"
import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { askEngine } from "./opencode-adapter.mjs"

const minute = 60_000
const cap = 128
const hex = /^[a-f0-9]{32}$/
const jobID = /^(?!.*\.\.)(?!(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/
const identity = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/
const skillID = /^[a-z0-9][a-z0-9_.:-]{0,63}$/
const matches = (re, value) => typeof value === "string" && re.test(value)
const safe = value => matches(identity, value) && !value.includes("..") && !/^[a-z]:/i.test(value)
const label = (value, slash = false) => typeof value === "string" && value.length <= 128 &&
  (slash ? /^[^/]+(?:\/[^/]+)?$/.test(value) && value.split("/").every(safe) : safe(value)) ? value : "other"
const whole = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12
const windowSize = n => whole(n) && n > 0
const utc = n => Number.isFinite(n) && n > 0 && n < 253402300800000 ? new Date(n).toISOString() : undefined
const missing = error => error?.code === "ENOENT" || error?.code === "ENOTDIR"
const remember = (map, key, value) => {
  if (!map.has(key) && map.size === cap) map.delete(map.keys().next().value)
  map.set(key, value)
}

// Same Git common-directory identity as the adapter, without synchronous
// filesystem calls on the chat's event loop.
async function metadata(file, signal) {
  const fd = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = await fd.stat()
    if (!info.isFile() || info.size > 4096) throw new Error("Invalid Git metadata")
    const bytes = Buffer.alloc(4097)
    let size = 0
    while (size < bytes.length && !signal.aborted) {
      const { bytesRead } = await fd.read(bytes, size, bytes.length - size)
      if (!bytesRead) return bytes.toString("utf8", 0, size)
      size += bytesRead
    }
    throw new Error("Invalid Git metadata")
  } finally { await fd.close() }
}

async function repository(directory, signal) {
  try {
    for (let root = await realpath(directory); !signal.aborted; root = path.dirname(root)) {
      let git = path.join(root, ".git")
      const info = await lstat(git).catch(error => { if (!missing(error)) throw error })
      if (!info) {
        if (path.dirname(root) === root) return
        continue
      }
      if (info.isFile()) {
        const link = (await metadata(git, signal)).trim()
        if (!link.startsWith("gitdir: ")) return
        git = path.resolve(root, link.slice(8))
      } else if (!info.isDirectory()) return
      const common = await metadata(path.join(git, "commondir"), signal)
        .catch(error => { if (!missing(error)) throw error; return "." })
      return { root, common: await realpath(path.resolve(git, common.trim())) }
    }
  } catch {}
}

export function createAnalytics({ ctx, snapshot = () => undefined, spawn = nodeSpawn, timeoutMs = 2_000, batchSize = 64, intervalMs = minute, refreshMs = 5_000, startedAt = Date.now() }) {
  const off = new AbortController()
  const work = [], ready = []
  const starts = new Map(), tools = new Map(), sent = new Map(), forks = new Map()
  let timer, scheduled, running, repo, generation = "", lastAsk = -Infinity
  let file, lastCheck = -Infinity, refresh = false
  let epoch = 0, models, modelEpoch = 0
  batchSize = Math.max(1, Math.min(64, batchSize))
  timeoutMs = Math.max(1, Math.min(2_000, timeoutMs))

  // SDK calls take RequestOptions.signal. The local timeout also settles when
  // a host implementation ignores cancellation; no work is scheduled after it.
  function read(fn) {
    if (off.signal.aborted) return
    return new Promise(resolve => {
      const controller = new AbortController()
      const finish = value => {
        clearTimeout(deadline)
        off.signal.removeEventListener("abort", cancel)
        resolve(value)
      }
      const cancel = () => { controller.abort(); finish(undefined) }
      const deadline = setTimeout(cancel, timeoutMs)
      off.signal.addEventListener("abort", cancel, { once: true })
      Promise.resolve().then(() => controller.signal.aborted ? undefined : fn(controller.signal)).then(finish, () => finish(undefined))
    })
  }

  async function call(args, cwd, request) {
    if (!file || off.signal.aborted) return
    return askEngine({ file, args, cwd, request, timeoutMs, spawn: (...parameters) => {
      const child = spawn(...parameters)
      const stop = () => { try { child.kill("SIGKILL") } catch {} }
      off.signal.addEventListener("abort", stop, { once: true })
      child.once("close", () => off.signal.removeEventListener("abort", stop))
      if (off.signal.aborted) stop()
      return child
    } })
  }

  // The live hook takes a snapshot or drops the observation. The engine later
  // confirms that exact owner and job, never walking a newer parent chain.
  function capture(session) {
    const b = snapshot(session)
    if (!b || !safe(b.owner) || !matches(jobID, b.job) || !safe(b.job) || !matches(hex, b.incarnation) ||
        typeof b.checkout !== "string" || typeof b.directory !== "string" || (forks.has(session) && b.owner !== session)) return
    return { owner: b.owner, parent: b.parent, directory: b.directory, checkout: b.checkout, job: b.job, incarnation: b.incarnation }
  }
  const same = (a, b) => a && b && Object.keys(a).every(k => a[k] === b[k])

  async function verified(b) {
    const checkout = await read(signal => repository(b.checkout, signal))
    if (!checkout || checkout.common !== repo.common) return false
    if (b.directory !== b.checkout && (await read(signal => repository(b.directory, signal)))?.common !== repo.common) return false
    const checked = await call(["factory", "gate"], checkout.root, { schemaVersion: 1, sessionID: b.owner, action: "binding", paths: [] })
    return checked?.code === 0 && checked.reply?.decision === "allow" && checked.reply.job === b.job && checked.reply.incarnation === b.incarnation
  }

  async function limit(provider, model) {
    if (provider === "other" || model === "other") return
    if (!models) {
      const version = modelEpoch
      const reply = await read(signal => ctx.model.list(undefined, { signal }))
      if (version !== modelEpoch || off.signal.aborted) return
      models = new Map()
      const entries = reply?.data ?? reply
      if (Array.isArray(entries)) for (const item of entries.slice(0, 4096)) {
        const n = windowSize(item?.limit?.input) ? item.limit.input : item?.limit?.context
        if (windowSize(n) && label(item?.providerID) !== "other" && label(item?.id, true) !== "other") models.set(`${item.providerID}/${item.id}`, n)
      }
    }
    return models.get(`${provider}/${model}`)
  }

  async function accept(item) {
    if (item.epoch !== epoch || item.generation !== generation) return
    const { job, incarnation } = item.bound
    const key = `${incarnation}/${item.type}/${item.id}`
    if (sent.has(key) || !(await verified(item.bound))) return
    const observation = { type: item.type, job, incarnation, id: item.id, at: item.at }
    if (item.type === "step") {
      observation.tokens = item.tokens
      observation.provider = item.provider
      observation.model = item.model
      const n = await limit(item.provider, item.model)
      if (n !== undefined) observation.limit = n
      if (item.cost !== undefined) observation.cost = item.cost
    } else if (item.name) observation.name = item.name
    if (item.epoch !== epoch || item.generation !== generation || off.signal.aborted) return
    remember(sent, key, true)
    if (ready.length < cap) ready.push({ observation, queued: item.queued, generation: item.generation })
  }

  function reset(g) {
    generation = g
    starts.clear()
    tools.clear()
    ready.length = work.length = 0
    if (!g) {
      sent.clear()
      forks.clear()
      models = undefined
    }
  }

  async function send(probe) {
    const batch = probe ? [] : ready.splice(0, batchSize)
    const observations = batch.map(item => item.observation)
    const request = observations.length ? { schemaVersion: 1, generation: batch[0].generation, observations }
      : { schemaVersion: 1, observations }
    lastAsk = Date.now()
    if (Buffer.byteLength(JSON.stringify(request)) > 65_536) return
    const result = await call(["analytics", "batch", "--root", repo.root], repo.root, request)
    const g = result?.reply?.generation
    if (result?.code !== 0 || (g !== "" && !matches(hex, g)) || result.reply.enabled !== Boolean(g)) {
      if (probe) reset("")
      return
    }
    lastCheck = Date.now()
    if (generation !== g) reset(g)
  }

  const stale = () => Date.now() - lastCheck >= refreshMs
  const probing = () => !generation || refresh || (stale() && (ready.length > 0 || work.length > 0))
  const due = () => probing() ? lastAsk + (generation ? refreshMs : intervalMs)
    : work.length || ready.length >= batchSize ? 0 : ready.length ? ready[0].queued + intervalMs : Infinity
  async function drive() {
    repo ??= await read(signal => repository(ctx.location?.directory, signal))
    if (!repo) { off.abort(); return }
    while (!off.signal.aborted && due() <= Date.now()) {
      if (probing()) { refresh = false; await send(true) }
      else if (ready.length >= batchSize || (!work.length && ready.length)) await send(false)
      else if (work.length) {
        try { await accept(work.shift()) } catch {} // no retries
      } else break
    }
  }
  function wake() {
    if (!file || off.signal.aborted || running) return
    const when = due()
    if (!Number.isFinite(when) && when !== -Infinity) return
    if (timer && scheduled <= when) return
    clearTimeout(timer)
    scheduled = when
    timer = setTimeout(() => {
      timer = undefined
      running = drive().catch(() => {}).finally(() => { running = undefined; wake() })
    }, Math.max(0, when - Date.now()))
    timer.unref?.()
  }
  function fresh() {
    if (!generation || off.signal.aborted) return false
    if (!stale()) return true
    refresh = true
    wake()
    return false
  }
  function queue(item) {
    if (work.length === cap) {
      epoch++ // never match a terminal event across a dropped start
      work.length = 0
      starts.clear()
      tools.clear()
      return
    }
    work.push({ ...item, generation, epoch, queued: Date.now() })
    wake()
  }
  const toolKey = e => `${e.sessionID}/${e.id}`
  function finishTool(e, reminder) {
    if (!fresh() || !safe(e.sessionID) || !safe(e.id)) return
    const key = toolKey(e)
    const start = tools.get(key)
    if (!reminder) tools.delete(key)
    if (!start || e.status !== "completed" || start.generation !== generation) return
    const name = reminder ? "docs" : e.tool === "skill" ? start.skill : undefined
    const bound = capture(e.sessionID)
    if (matches(skillID, name) && same(start.bound, bound)) queue({ bound, id: e.id, at: utc(Date.now()), name, type: reminder ? "reminder" : "skill" })
  }

  return {
    useEngine(verifiedFile) {
      if (off.signal.aborted || file || typeof verifiedFile !== "string" || !verifiedFile) return
      file = verifiedFile
      wake()
    },
    before(e) {
      if (!fresh() || !safe(e.sessionID) || !safe(e.id)) return
      const bound = capture(e.sessionID)
      const skill = e.tool === "skill" && matches(skillID, e.input?.id) && safe(e.input.id) ? e.input.id : undefined
      if (bound) remember(tools, toolKey(e), { bound, generation, skill })
    },
    after(e) { finishTool(e, false) },
    reminder(e) { finishTool(e, true) },
    event(e) {
      if (typeof e?.type !== "string") return
      if (e.type === "model.updated" && generation && !off.signal.aborted) { modelEpoch++; models = undefined; return }
      if (!fresh()) return
      if (e.type === "session.moved" || e.type === "session.forked") {
        if (e.type === "session.forked" && safe(e.data?.sessionID)) remember(forks, e.data.sessionID, e.created)
        epoch++
        work.length = 0
        ready.length = 0
        starts.clear()
        tools.clear()
        return
      }
      const d = e.data
      const session = d?.sessionID
      const at = utc(e.created)
      if (!at || e.created < startedAt || e.created < (forks.get(session) ?? 0) || !safe(session)) return
      const location = typeof e.location?.directory === "string" ? e.location.directory : undefined
      const bound = capture(session)
      if (location && bound?.directory !== location) return
      const rememberStart = (key, extra) => {
        starts.delete(key)
        if (bound) remember(starts, key, { bound, created: e.created, ...extra })
      }
      const finish = key => {
        const start = starts.get(key)
        starts.delete(key)
        return start && e.created >= start.created && same(start.bound, bound) ? start : undefined
      }
      if (e.type.startsWith("session.step.")) {
        if (!safe(d.assistantMessageID)) return
        const key = `${session}/${d.assistantMessageID}`
        if (Buffer.byteLength(key) > 256) return
        if (e.type === "session.step.started") {
          return rememberStart(key, { provider: label(d.model?.providerID), model: label(d.model?.id, true) })
        }
        if (e.type === "session.step.failed") return void starts.delete(key)
        if (e.type !== "session.step.ended") return
        const start = finish(key)
        if (!start) return
        const { input, output, cache } = d.tokens ?? {}
        const tokens = { input, output, cacheRead: cache?.read, cacheWrite: cache?.write }
        if (!Object.values(tokens).every(whole) || !["stop", "length", "tool-calls", "content-filter"].includes(d.finish)) return
        const cost = typeof d.cost === "number" && Number.isFinite(d.cost) && d.cost >= 0 && d.cost <= 1e6 ? d.cost : undefined
        return queue({ bound, at, type: "step", id: key, tokens, cost, provider: start.provider, model: start.model })
      }
      if (!["auto", "manual"].includes(d.reason)) return
      const key = `${session}/compaction/${d.reason}`
      if (e.type === "session.compaction.started") return rememberStart(key)
      if (e.type === "session.compaction.failed") return void starts.delete(key)
      if (e.type === "session.compaction.ended" && finish(key) && safe(e.id)) queue({ bound, at, type: "compaction", id: e.id })
    },
    async dispose() {
      off.abort()
      clearTimeout(timer)
      work.length = ready.length = 0
      starts.clear()
      tools.clear()
      forks.clear()
      await running
    },
  }
}
