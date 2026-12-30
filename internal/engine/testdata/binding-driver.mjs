// One cell of TestBindingTable: the OpenCode plugin against the real engine,
// with a stand-in host. The cell on stdin, one word on stdout:
//   A, B      that job decided, or that job's answer was sent
//   none      nothing was asked (gate) or sent and nothing is retried (claim)
//   unbound   the engine was asked and released the call
//   unclear   refused: two transitions put the session on different jobs
//   stop      refused: the binding could not be told
//   retry     not done now, asked again later
//   owner, refused  what the engine said about owning a question
// "restart" gives two words: who decides, and whose answer arrives without any
// event, only because the new instance read the bound sessions from storage.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const cell = JSON.parse(fs.readFileSync(0, "utf8"))
const { createPlugin } = await import(pathToFileURL(path.join(cell.plugin, "server.js")).href)
const recognition = await import(pathToFileURL(path.join(cell.plugin, "opencode-adapter.mjs")).href)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const env = { ...process.env, ...cell.env }
const args = (list) => [...list, "--state", cell.store]

const storage = new Map(["never bound", "journal only"].includes(cell.state) ? [] : [["binding/ses_1", cell.first]])
const info = (id, extra) => [id, { id, location: { directory: cell.repo }, outcome: "succeeded", time: { busy: 1, idle: 2 }, ...extra }]
const sessions = new Map([info("ses_1"), info("ses_child", { parentID: "ses_1" })])
const seen = { owns: [], claims: 0, failedClaims: 0, starts: 0, sent: [], grants: [], confirmed: false, none: false }
const instances = new Set(), children = new Set()
let closing = false
let storageDown = false, engineDown = false, onLookup, storageFault, onSave, onBind

function tell(change, want) {
  const reply = spawnSync(cell.engine, args(["factory", "delivery"]), { cwd: cell.repo, env,
    input: JSON.stringify({ schemaVersion: 1, op: "bind", session: "ses_1", ...change }) })
  if (!`${reply.stdout}`.includes(`"${want}"`)) throw new Error(`${reply.stdout}`)
}

// What the row says happened to the binding.
function arise() {
  if (cell.state === "switched") tell(cell.b, "bound")
  // Both began at the same number.
  if (cell.state === "two at once") { tell(cell.a, "bound"); tell(cell.b, "unclear") }
  // The engine could not be told of B, nor of an earlier question, since replaced.
  if (cell.state === "unreported") {
    storage.set("bind/ses_1/2-b", { ...cell.b, cwd: cell.repo })
    storage.set(`own/${cell.replaced}`, { cwd: cell.repo, job: cell.a.job, incarnation: cell.a.incarnation, last: 2, decisionID: cell.replaced, publisher: "ses_1" })
  }
  if (["switched", "two at once", "unreported"].includes(cell.state)) storage.set("binding/ses_1", cell.b)
  // B's transition began and nobody saw its result: the engine still has A.
  if (cell.state === "switch lost") recognition.writeMarker(recognition.repoOf(cell.repo), cell.config, "ses_1", recognition.markerOf("ses_1", "lost"), { number: 2 })
  // Saved by a version from before the markers, which never told the engine.
  if (cell.state === "journal only") storage.set("bind/ses_1/0-b", { ...cell.journal, cwd: cell.repo })
  if (cell.state === "released") fs.writeFileSync(cell.release, "")
  if (cell.state === "entry lost") storage.clear()
  if (cell.state === "storage unreadable") storageDown = true
  if (cell.state === "record unreadable") fs.writeFileSync(path.join(cell.record, "99"), "{")
  if (cell.state === "engine missing") engineDown = true
}

function run(list, options, instance) {
  if (closing) throw new Error("driver is closing")
  const child = spawn(cell.engine, args(list), { ...options, env })
  const closed = new Promise((resolve) => child.once("close", resolve))
  children.add(closed)
  void closed.then(() => children.delete(closed))
  if (list[1] === "gate") instance.gates++
  let op, request, reply, out = ""
  const end = child.stdin.end.bind(child.stdin)
  child.stdin.end = (input) => {
    request = JSON.parse(input)
    op = request.op
    if (request.action === "binding") instance.discoveries.push(request.sessionID)
    if (op === "claim") seen.claims++
    if (op === "bind" && onBind) {
      const forward = () => !child.stdin.destroyed && !child.stdin.writableEnded && end(input)
      onBind(instance, request, forward, closed.then(() => reply))
      return child.stdin
    }
    return end(input)
  }
  child.stdout.on("data", (chunk) => (out += chunk))
  child.on("close", () => {
    if (list[0] === "analytics") return // Analytics may cancel its child on disposal.
    if (op === "bind" && !out && !child.stdin.writableEnded) return // A held report may time out.
    reply = JSON.parse(out)
    if (op === "own") seen.owns.push(reply.status ?? (reply.outcome === "refused" ? "refused" : "failed"))
    if (op === "claim" && reply.outcome !== "ok") seen.failedClaims++
    if (op === "claim" && reply.status === "none") seen.none = true
    if (reply.status === "granted") seen.grants.push(cell.ids[reply.deliveryID])
    if (op === "confirm" && reply.outcome === "ok") seen.confirmed = true
  })
  return child
}

async function boot() {
  const instance = { gates: 0, discoveries: [] }
  const hooks = {}
  const listeners = []
  const hook = (domain) => async (name, fn) => ((hooks[`${domain} ${name}`] = fn), {})
  const reach = (method, work) => async (...given) => {
    if (storageDown || storageFault?.(method, ...given)) throw new Error("storage is down")
    return work(...given)
  }
  const dispose = await createPlugin({
    engine: () => {
      if (engineDown) { seen.starts++; throw new Error("no engine") }
      return { file: "engine" }
    },
    spawn: (...given) => { if (engineDown) { seen.starts++; throw new Error("no engine") } return run(given[1], given[2], instance) },
    pollMs: 20, timeoutMs: 10_000, configDir: cell.config,
  }).setup({
    location: { directory: cell.repo },
    options: {},
    tool: { hook: hook("tool") },
    shell: { hook: hook("shell") },
    model: { list: async () => [] },
    session: {
      list: async ({ cursor }) => {
        const ids = [...sessions.keys()].sort().filter((id) => !cursor || id > cursor)
        return { data: ids.slice(0, 1).map((id) => sessions.get(id)), cursor: { next: ids.length > 1 ? ids[0] : undefined } }
      },
      get: async ({ sessionID }) => {
        const found = sessions.get(sessionID)
        // The last look at the session before the send.
        if (seen.grants.length && onLookup) { onLookup(); onLookup = undefined }
        return found
      },
      synthetic: async ({ id }) => { seen.sent.push(cell.ids[id]) },
    },
    storage: {
      get: reach("get", (key) => storage.get(key)),
      set: reach("set", (key, value) => { storage.set(key, value); onSave?.(key) }),
      remove: reach("remove", (key) => { storage.delete(key) }),
      scan: reach("scan", ({ prefix, after }) => {
        const keys = [...storage.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
        return { entries: keys.slice(0, 1).map((key) => ({ key })), next: keys.length > 1 ? keys[0] : undefined }
      }),
    },
    event: { subscribe: () => (async function* () { for (;;) yield await new Promise((resolve) => listeners.push(resolve)) })() },
  })
  // A transition as OpenCode runs it; `finish` is the end of the command.
  const begin = async (sessionID) => {
    const call = { tool: "shell", input: { command: "nitm factory transition" }, sessionID, id: "c" }
    await hooks["tool execute.before"](call)
    return ({ job, incarnation }, decisionID) => hooks["tool execute.after"]({ ...call, status: "completed",
      result: { content: [], output: { exitCode: 0, output: JSON.stringify({ schemaVersion: 1, outcome: "ok", job: { id: job, incarnation, revision: "r" },
        ...(decisionID ? { decision: { decisionID, status: "pending" } } : {}) }) } },
    })
  }
  instances.add(dispose)
  return Object.assign(instance, { hooks, dispose: () => instances.delete(dispose) ? dispose() : undefined, begin,
    ended: (sessionID = "ses_1") => listeners.splice(0).forEach((push) => push({ id: "e", type: "session.execution.succeeded", data: { sessionID } })) })
}

async function probe(instance, sessionID = "ses_1", unreadable = false, refusals) {
  const { hooks } = instance
  const before = instance.gates
  const said = []
  for (const [tool, input] of [["write", { path: "src/x" }], ["shell", { command: "git push" }]]) {
    try {
      await hooks["tool execute.before"]({ tool, input, sessionID, id: tool })
      said.push("ran")
    } catch (error) { said.push(error.message) }
  }
  if (unreadable) for (const message of said) assert.match(message, /storage.*(cannot be read|could not be read).*try (it |this step )?again/i)
  if (refusals) assert.deepEqual(said, refusals, "write and push refusals")
  if (said.some((text) => /could not be checked|cannot be read|could not be read/.test(text))) return said.includes("ran") ? said.join() : "stop"
  if (said.every((text) => /unclear which job/.test(text))) return "unclear"
  if (said.every((text) => text === "ran")) return instance.gates > before ? "unbound" : "none"
  if (!/factory publish/.test(said[1])) return said.join()
  return said[0] === "ran" ? "A" : "B"
}

const until = async (done, ms = 5000) => { for (const end = Date.now() + ms; !done() && Date.now() < end;) await sleep(10) }
// What the idle session received, and whether anybody is still trying.
async function received() {
  const retries = () => seen.failedClaims + seen.starts
  await until(() => seen.sent.length || seen.none || retries() >= 2, 3000)
  return seen.sent.join() || (seen.none || retries() < 2 ? "none" : "retry")
}
const delivered = (plugin) => { plugin.ended(); return received() }
// While it runs, nothing is delivered to the session.
const busy = (on) => sessions.get("ses_1").time = on ? { busy: 3, idle: 2 } : { busy: 1, idle: 2 }

const uses = {
  async gate() { arise(); return probe(await boot()) },
  async child() { arise(); return probe(await boot(), "ses_child") },
  // Both windows run at once on one storage. A switch is made through the first.
  async second() {
    const [first, second] = await Promise.all([boot(), boot()])
    await Promise.all([probe(first), probe(second)])
    if (cell.state === "switched") await (await first.begin("ses_1"))(cell.b)
    else if (cell.state === "two at once") {
      const [a, b] = [await first.begin("ses_1"), await second.begin("ses_1")]
      await a(cell.a)
      await b(cell.b)
    }
    else arise()
    const said = await Promise.all([probe(second), probe(first)])
    return said[0] === said[1] ? said[0] : said.join(" but ")
  },
  async restart() {
    busy(true)
    const first = await boot()
    await probe(first)
    await first.dispose()
    if (seen.claims) throw new Error("claimed while running")
    arise()
    busy(false)
    const again = await boot()
    return `${await probe(again)} ${await received()}`
  },
  async bind() {
    const plugin = await boot()
    // "switched": A's transition began first and its receipt comes last.
    const late = cell.state === "switched" && await plugin.begin("ses_1")
    arise()
    if (late) await late(cell.a)
    else {
      const finish = await plugin.begin("ses_1").catch((error) => { if (!/could not be checked/.test(error.message)) throw error })
      await finish?.(cell.b)
    }
    return probe(plugin)
  },
  async claim() { arise(); return delivered(await boot()) },
  async send() { onLookup = arise; return delivered(await boot()) },
  // The row's change happens while the publishing command runs.
  async own() {
    busy(true)
    const plugin = await boot()
    const finish = await plugin.begin(cell.state === "never bound" ? "ses_child" : "ses_1")
    arise()
    await finish(cell.a, cell.question)
    busy(false)
    const tries = () => seen.owns.length + seen.starts
    await until(tries)
    plugin.ended()
    await until(() => tries() >= 3, 1000)
    const said = [...new Set(seen.owns.filter((x) => x !== "failed"))]
    return said.length ? said.join() : tries() >= 3 ? "retry" : "none"
  },
}

async function replayTogether(first, second, late) {
  const order = late ? ["A1", "B1", "A2"] : ["A1", "A2", "B1"]
  const held = new Map(), replies = []
  let running = false
  const releaseRest = () => {
    for (const { forward } of held.values()) forward()
    held.clear()
  }
  const advance = () => {
    if (running) return
    if (replies.length === order.length) return releaseRest()
    // Both windows must submit A before either can remove it from the journal.
    if (!replies.length && !held.has("A2")) return
    const next = order[replies.length], call = held.get(next)
    if (!call) return
    held.delete(next)
    running = true
    call.forward()
    void call.reply.then((result) => {
      replies.push([result?.outcome, result?.status ?? result?.code])
      running = false
      advance()
    })
  }
  onBind = (instance, request, forward, reply) => {
    if (request.session === "ses_1" && request.last === cell.a.last) {
      const job = request.job === cell.a.job ? "A" : request.job === cell.b.job ? "B" : ""
      if (job) {
        held.set(`${job}${instance === first ? 1 : 2}`, { forward, reply })
        advance()
        return
      }
    }
    forward()
  }
  try {
    await Promise.all([probe(first), probe(second)])
  } finally {
    onBind = undefined
    releaseRest()
  }
  assert.deepEqual(replies, [["ok", "bound"], ["ok", "bound"], late ? ["refused", "unclear"] : ["ok", "bound"]], order.join(" → "))
}

const unclearRefusal = "nitm: It is unclear which job this session works on: two were started at the same time. Run `/nitm:factory start <job>` for the one you want, then try again."
const bRefusals = [
  "nitm: Confirm the current Spec: set stage awaiting-spec, publish spec_confirmation and record the user's answer. The engine read docs/f/spec.md in the main checkout.",
  "nitm: A bound job does not push or open requests directly: use `nitm factory publish`, or the user does it in their terminal.",
]

async function unreadable() {
  busy(true)
  const first = await boot()
  if (cell.use === "own") {
    const finish = await first.begin("ses_1")
    // Lose the first instance immediately after the first durable write.
    let cut
    onSave = (key) => {
      if (!key.startsWith("bind/")) return
      cut = structuredClone(storage)
      onSave = undefined
      storageDown = true
    }
    await finish(cell.a, cell.question)
    assert.ok(cut)
    await first.dispose()
    storage.clear()
    for (const [key, value] of cut) storage.set(key, value)
    const restarted = await boot()
    assert.equal(await probe(restarted, "ses_1", true), "stop")
    assert.deepEqual(seen.owns, [])
    storageDown = false
    await until(() => seen.owns.length)
    await sleep(200)
    assert.deepEqual(seen.owns, ["owner"])
    assert.equal(seen.claims, 0, "the publishing session is still running")
    return "stop owner"
  }
  const late = cell.use === "second late", twoWindows = cell.use === "second" || late
  let plugin = twoWindows ? await boot() : first
  // Two receipts on different pages. Reading only the first still leaves the
  // session incorrectly on A. The final receipt deliberately has no new hint.
  const a = "bind/ses_1/2-a", b = "bind/ses_1/3-b"
  const pending = () => {
    storage.set(a, { ...cell.a, cwd: cell.repo })
    storage.set(b, { ...cell.b, cwd: cell.repo })
  }
  const fault = () => {
    pending()
    if (cell.use === "restart" || cell.use === "gate") storageDown = true
    else storageFault = (method, key) => twoWindows ? method === "scan" && key.after === a : method === "get" && key === b
  }
  const session = cell.use === "child" ? "ses_child" : "ses_1"
  if (cell.use === "send") onLookup = fault
  else fault()
  if (cell.use === "restart") {
    await first.dispose()
    busy(false)
    plugin = await boot()
  }
  if (cell.use === "claim" || cell.use === "send") {
    busy(false)
    plugin.ended()
    if (cell.use === "send") await until(() => !onLookup)
    await sleep(200)
    assert.deepEqual(seen.sent, [], "no stale answer while storage is unreadable")
    assert.equal(seen.claims, cell.use === "send" ? 1 : 0)
    let message = ""
    for (const end = Date.now() + 5000; !message && Date.now() < end; await sleep(20)) {
      const result = { content: [] }
      await plugin.hooks["tool execute.after"]({ tool: "read", input: {}, result, status: "completed", sessionID: session })
      message = result.content.map((part) => part.text).find((text) => /automatic continuation paused/i.test(text)) ?? ""
    }
    assert.match(message, /automatic continuation paused.*storage.*try it again/i)
  } else if (cell.use === "bind") {
    await assert.rejects(plugin.begin(session), /storage.*(cannot be read|could not be read).*try (it |this step )?again/i)
  } else {
    assert.equal(await probe(plugin, session, true), "stop")
    if (twoWindows) assert.equal(await probe(first, session, true), "stop")
  }
  storageDown = false
  storageFault = undefined
  if (twoWindows) {
    await replayTogether(first, plugin, late)
    if (late) {
      for (const window of [first, plugin]) assert.equal(await probe(window, session, false, [unclearRefusal, unclearRefusal]), "unclear")
      assert.equal(seen.claims, 0, "no claims while the binding is unclear")
      await (await first.begin(session))(cell.b)
    }
    for (const window of [first, plugin]) assert.equal(await probe(window, session, false, bRefusals), "B")
    assert.equal(seen.claims, 0, "the session is still running")
    return late ? "stop unclear B" : "stop B"
  }
  if (["claim", "send", "restart"].includes(cell.use)) {
    await until(() => seen.confirmed)
    assert.equal(seen.confirmed, true)
    assert.deepEqual(seen.sent, ["B"], "automatic recovery sends only one answer, for B")
    assert.deepEqual(seen.grants, cell.use === "send" ? ["A", "B"] : ["B"])
    if (cell.use === "restart") assert.equal(await probe(plugin, session), "B")
  } else {
    assert.equal(await probe(plugin, session), "B")
    if (cell.use === "bind") assert.equal(typeof await plugin.begin(session), "function")
    assert.equal(seen.claims, 0, "the session is still running")
  }
  return "stop B"
}

async function damagedRestart() {
  const session = "ses_damage"
  sessions.set(...info(session, { time: { busy: 3, idle: 2 } }))
  busy(true)
  let plugin = await boot()
  await (await plugin.begin(session))(cell.a)
  const [, kind, page] = cell.use.split(" ")
  const first = kind === "bind" ? `bind/${session}/a` : "own/a-valid"
  const last = kind === "bind" ? `bind/${session}/z` : "own/z-damaged"
  const damaged = kind === "bind" ? { cwd: cell.repo } : { publisher: session, decisionID: "z-damaged" }
  if (page === "second") storage.set(first, kind === "bind" ? { ...cell.a, last: 0, cwd: cell.repo } :
    { ...cell.a, cwd: cell.repo, publisher: "ses_1", decisionID: "a-valid" })
  storage.set(last, damaged)
  const gate = () => plugin.hooks["tool execute.before"]({ tool: "write", input: { path: "src/x" }, sessionID: session, id: "w" })
  const paused = /ses_damage.*\/nitm:factory start <job>/
  await assert.rejects(gate(), paused)
  assert.deepEqual([...storage].find(([key]) => key.startsWith("damaged/"))?.[1], { key: last, value: damaged })
  await plugin.dispose()
  plugin = await boot()
  await assert.rejects(gate(), paused)
  assert.equal(await probe(plugin, "ses_1"), "A")
  if (kind === "bind" && page === "first") {
    const late = await plugin.begin(session)
    const reply = spawnSync(cell.engine, args(["factory", "delivery"]), { cwd: cell.repo, env,
      input: JSON.stringify({ schemaVersion: 1, op: "bind", session, ...cell.b, last: 1 }) })
    assert.equal(JSON.parse(reply.stdout).status, "bound")
    await late(cell.a)
    await assert.rejects(gate(), paused)
  }
  await (await plugin.begin(session))(cell.b)
  assert.equal(await probe(plugin, session), "B")
  await plugin.dispose()
  plugin = await boot()
  assert.equal(await probe(plugin, session), "B")
  assert.equal(storage.has(last), false)
  assert.equal(storage.has(first), false)
  return "verified"
}

async function unknownDamage() {
  sessions.clear()
  for (const id of ["ses_fresh", "ses_existing", "ses_1", "ses_unreadable"]) {
    sessions.set(...info(id, { time: { busy: 3, idle: 2 } }))
  }
  const bad = path.join(path.dirname(cell.record), createHash("sha256").update("ses_unreadable").digest("hex").slice(0, 32))
  fs.mkdirSync(bad)
  fs.writeFileSync(path.join(bad, "1"), "{")
  let plugin = await boot()
  const gate = (sessionID, command) => plugin.hooks["tool execute.before"](command ?
    { tool: "shell", input: { command }, sessionID } : { tool: "write", input: { path: "src/x" }, sessionID })
  const warning = async () => {
    const result = { content: [] }
    await plugin.hooks["tool execute.after"]({ tool: "read", status: "completed", sessionID: "ses_fresh", result })
    return result.content.map(({ text }) => text).join("\n")
  }
  await gate("ses_existing")
  storage.set("binding/ses_existing", cell.a) // a hint is not an engine binding
  storage.set("own/no-session", { decisionID: "no-session", cwd: cell.repo })
  sessions.get("ses_existing").time = { busy: 1, idle: 2 }
  plugin.ended("ses_existing")
  for (const session of ["ses_fresh", "ses_existing"]) {
    await gate(session)
    const calls = plugin.gates
    await gate(session)
    assert.equal(plugin.gates, calls, `${session}: nothing says it has a job`)
  }
  await assert.rejects(gate("ses_1", "git push"), /factory publish/)
  await assert.rejects(gate("ses_unreadable"), /could not be checked|cannot be read/i)
  assert.equal(seen.claims, 0)
  assert.match(await warning(), /damaged Factory intent did not name a session/i)
  assert.equal(await warning(), "")
  assert.deepEqual(plugin.discoveries, [], "the engine is not asked about sessions without evidence")
  await plugin.dispose()
  plugin = await boot()
  for (const session of ["ses_fresh", "ses_existing", "ses_later"]) {
    if (!sessions.has(session)) sessions.set(...info(session, { time: { busy: 3, idle: 2 } }))
    await gate(session)
  }
  assert.equal(plugin.gates, 0)
  assert.equal(await warning(), "")
  await assert.rejects(gate("ses_1", "git push"), /factory publish/)
  await assert.rejects(gate("ses_unreadable"), /could not be checked|cannot be read/i)
  await plugin.dispose()
  fs.rmSync(bad, { recursive: true })
  plugin = await boot()
  await gate("ses_unreadable")
  assert.ok(![...storage.keys()].some((key) => key.startsWith("binding-unknown") || key.startsWith("binding-check/")))
  busy(false)
  plugin.ended()
  await until(() => seen.confirmed)
  assert.deepEqual(seen.sent, ["A"])
  return "verified"
}
try {
  const result = await (cell.use === "unknown damage" ? unknownDamage() :
    cell.use.startsWith("damaged ") ? damagedRestart() :
    cell.state === "storage unreadable" ? unreadable() : uses[cell.use]())
  process.stdout.write(result)
} finally {
  await Promise.allSettled([...instances].map((dispose) => dispose()))
  closing = true
  await Promise.all(children)
}
process.exit(0)
