// Runs the OpenCode plugin against the real engine for TestDeliveryMatrix, with
// a stand-in host. One row on stdin, what the host saw on stdout.
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const row = JSON.parse(fs.readFileSync(0, "utf8"))
const childOnly = row.send === "child-only"
const { createPlugin } = await import(pathToFileURL(path.join(row.plugin, "server.js")).href)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const admitted = new Map() // message ID -> session; the host takes an ID once
const open = new Map() // delivery ID -> lease end, as the engine granted it
const settling = new Set() // asked to settle: the engine may have freed it already
const seen = { attempts: 0, overlaps: 0 }
const owned = new Set() // a repeated reply for one question must not count for the next
const ownership = new Map() // decision -> count and latest attempt, not raw output or paths
let nothingSince = false // "none" after the last grant
const storage = new Map(Object.entries(row.bindings).map(([session, binding]) => [`binding/${session}`, binding]))
const sessions = new Map([["ses_1", {}], ["ses_child", { parentID: "ses_1" }]].map(([id, extra]) =>
  [id, { id, location: { directory: row.repo }, outcome: "succeeded", time: { busy: 1, idle: childOnly && id === "ses_1" ? 2 : 0 }, ...extra }]))

function engine(file, args, options) {
  const child = spawn(row.engine, [...args, "--state", row.state], { ...options, env: { ...process.env, ...row.env } })
  if (args[1] !== "delivery") return child
  let own
  const end = child.stdin.end.bind(child.stdin)
  child.stdin.end = (input) => {
    const asked = JSON.parse(input)
    if (asked.op === "confirm" || asked.op === "release") settling.add(asked.deliveryID)
    if (asked.op === "own") {
      own = { pending: true }
      ownership.set(asked.decisionID, { count: (ownership.get(asked.decisionID)?.count ?? 0) + 1, last: own })
    }
    return end(input)
  }
  child.on("error", ({ code }) => {
    if (own) Object.assign(own, { pending: false, error: /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : "spawn error" })
  })
  let out = ""
  child.stdout.on("data", (chunk) => (out += chunk))
  child.on("close", (exit, signal) => {
    if (own) Object.assign(own, { pending: false, exit, ...(signal ? { signal } : {}) })
    let reply
    try { reply = JSON.parse(out) } catch {}
    if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
      if (own) own.reply = out ? "invalid JSON" : "no reply"
      return
    }
    if (own) own.reply = Object.fromEntries(["outcome", "status", "code"].flatMap((key) =>
      typeof reply?.[key] === "string" && /^[a-z][a-z_]{0,31}$/.test(reply[key]) ? [[key, reply[key]]] : []))
    if (reply.status === "owner") owned.add(reply.decisionID)
    if (reply.status === "granted") {
      nothingSince = false
      settling.delete(reply.deliveryID)
      for (const [id, until] of open) if (id !== reply.deliveryID && until > Date.now() && !settling.has(id)) seen.overlaps++
      open.set(reply.deliveryID, Date.parse(reply.leaseUntil))
    }
    if (reply.status === "confirmed" || reply.status === "released") open.delete(reply.deliveryID)
    if (reply.status === "none") nothingSince = true
  })
  return child
}

let instances = []
async function boot() {
  const hooks = {}
  const listeners = []
  const hook = (domain) => async (name, fn) => ((hooks[`${domain} ${name}`] = fn), {})
  const dispose = await createPlugin({ engine: () => ({ file: "engine" }), spawn: engine, pollMs: 20, sendMs: 100,
    timeoutMs: 10_000, configDir: row.config }).setup({
    location: { directory: row.repo },
    options: {},
    tool: { hook: hook("tool") },
    shell: { hook: hook("shell") },
    model: { list: async () => [] },
    session: { get: async ({ sessionID }) => sessions.get(sessionID), synthetic },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => { storage.set(key, value) },
      remove: async (key) => { storage.delete(key) },
      scan: async ({ prefix }) => ({ entries: [...storage].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
    },
    event: { subscribe: () => (async function* () { for (;;) yield await new Promise((resolve) => listeners.push(resolve)) })() },
  })
  return {
    hooks, dispose,
    ended: (sessionID = "ses_1") => listeners.splice(0).forEach((push) =>
      push({ id: "e", type: "session.execution.succeeded", data: { sessionID } })),
  }
}
const bootAll = async () => { instances = await Promise.all(Array.from({ length: row.instances }, boot)) }
let restarting
const restart = () => (restarting ??= (async () => {
  await Promise.all(instances.map((instance) => instance.dispose()))
  await bootAll()
})())

// Not async: "unsent" throws before there is anything to await.
function synthetic({ id, sessionID }) {
  const attempt = ++seen.attempts
  if (row.restart && attempt === 1 && row.send !== "sent") setTimeout(restart, 10)
  if (row.send === "unsent" && attempt === 1) throw new Error("never left")
  if (!admitted.has(id)) admitted.set(id, sessionID)
  // Taken, but the reply is an error, or never comes.
  if (row.send === "lost" && attempt === 1) return Promise.reject(new Error("response lost"))
  if (row.send === "never" || (row.send === "uncertain" && attempt === 1)) return new Promise(() => {})
  // The resumed run ends.
  if (!childOnly) setTimeout(() => instances.forEach((instance) => instance.ended()), 30)
  return Promise.resolve()
}

await bootAll()
if (childOnly) {
  // Finish the idle root's startup poll before the child asks.
  for (const from = Date.now(); !nothingSince; await sleep(20)) {
    if (Date.now() - from > row.ms) throw new Error("the idle root never checked at startup")
  }
}
for (const receipt of row.receipts) {
  const output = JSON.stringify({ schemaVersion: 1, outcome: "ok", job: { id: receipt.job, incarnation: receipt.incarnation, revision: "r" },
    decision: { decisionID: receipt.decisionID, status: "pending" } })
  const call = { tool: "shell", input: { command: "nitm factory transition" }, sessionID: receipt.session, id: receipt.decisionID }
  await instances[0].hooks["tool execute.before"](call)
  await instances[0].hooks["tool execute.after"]({ ...call, status: "completed", result: { output: { exitCode: 0, output }, content: [] } })
  // Owned before anything restarts.
  for (const from = Date.now(); !owned.has(receipt.decisionID); await sleep(20)) {
    if (Date.now() - from > row.ms) {
      throw new Error(`the question has no owner: own ${JSON.stringify(ownership.get(receipt.decisionID) ?? { count: 0 })}`)
    }
  }
}
// The publishing tools are done. Only now can a reply wake the chat and trigger a restart.
for (const session of sessions.values()) session.time.idle = 2
if (row.restart && row.send === "sent") await restart()
else instances.forEach((instance) => instance.ended(childOnly ? "ses_child" : "ses_1"))
if (row.restart && row.send === "") setTimeout(restart, 200)

const done = () => row.send === "never" ? seen.attempts > 0 && nothingSince
  : row.expect > 0 && admitted.size >= row.expect && open.size === 0
const started = Date.now()
while (!done() && Date.now() - started < row.ms) await sleep(20)
// Long enough for a delivery nobody should make.
await sleep(400)
await Promise.all(instances.map((instance) => instance.dispose()))
process.stdout.write(JSON.stringify({ ...seen, admitted: Object.fromEntries(admitted), open: open.size }))
process.exit(0)
