// The Claude Code side of the hooks. Each event is its own process, so everything
// that must outlive one is the engine's record, a transition marker, or a small
// private file under <user config>/nitm/claude. Policy is the engine's.
//
// A session is refused only when something says it has a job, its own or its chat's
// (jobState in recognition.mjs). A failure alone never refuses.

import { readdirSync, readSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import path from "node:path"

const require = createRequire(import.meta.url)
const { hooksState } = require("./runtime-v7/hooks-config.cjs")

const DEADLINE_MS = 7000 // Claude Code lets the call through after the hook's 10 s
const POLL_MS = 5000
const START_MS = 8000 // the session start hook speaks first
const WATCH_MS = 43_140_000 // just under the 12 hours in hooks/claude.json
const MAX_FAILURES = 5
const MAX_INPUT = 32 << 20 // of one event, which holds a whole new file
const START = 1 << 16 // what is read of a larger one
const MAX_LINE = 200
const PACKAGE = "nitm-ai-assisted-dev-toolkit"
const FILES = { Edit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" }
const SHELLS = ["Bash", "PowerShell", "Monitor"]

const UNREAD = "This call could not be read, so it was not run. Write it differently and try again."
const SWITCH_WAIT = "A finished job step could not be reported to the nitm engine, so this step was not run. Try it again; if it keeps failing, make sure the engine is installed."
const DOWN = "The job gate could not be checked. Make sure the nitm engine is installed, or ask the user to run `nitm factory unbind <job>` in their terminal."
const LARGE = "This call is too large to check (over 32 MB), so it was not run. Make the change in smaller steps, or ask the user to do it in their terminal."
const UNSAVED = "The start of this transition could not be saved, so the transition was not run."
const UNSURE = "this chat's Factory job could not be looked up, so it was treated as having none."

class Refusal extends Error {}

// One event. Above the limit only its start is kept, which names the chat and comes
// before anything the call contains; the rest is read and dropped.
async function readInput() {
  const chunks = []
  let size = 0, held = 0
  const take = (chunk) => {
    size += chunk.length
    if (size > MAX_INPUT && held >= START) return
    chunks.push(chunk)
    held += chunk.length
  }
  try {
    for (const buffer = Buffer.allocUnsafe(1 << 16); ;) {
      const read = readSync(0, buffer)
      if (!read) break
      take(Buffer.from(buffer.subarray(0, read)))
    }
  } catch (error) {
    if (error.code !== "EOF") for await (const chunk of process.stdin) take(chunk) // not every pipe can be read at once
  }
  const large = size > MAX_INPUT
  const input = large ? opening(Buffer.concat(chunks).toString("utf8", 0, START)) : JSON.parse(Buffer.concat(chunks).toString("utf8"))
  if (!input || typeof input !== "object" || !isText(input.session_id)) return undefined
  // A field of the wrong type is not used. Before a call that counts as unreadable.
  const odd = Object.entries(TYPES).filter(([name, fits]) => input[name] != null && !fits(input[name])).map(([name]) => name)
  const incomplete = !large && input.hook_event_name === "PreToolUse" && (input.tool_name === undefined || input.tool_input === undefined)
  return { ...input, ...Object.fromEntries(odd.map((name) => [name, undefined])), odd: odd.length > 0 || incomplete, large }
}

const isText = (value) => typeof value === "string" && value.length > 0 && value.length <= 256
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value)
const TYPES = {
  hook_event_name: isText, tool_name: isText, tool_use_id: isText, agent_id: isText, agent_type: isText, prompt_id: isText, source: isText,
  cwd: (value) => typeof value === "string", error: (value) => typeof value === "string", tool_input: isObject,
}
function opening(text) {
  const head = text.split('"tool_input"')[0]
  return Object.fromEntries([...head.matchAll(/"(session_id|hook_event_name|agent_id|tool_name)":\s*"([^"\\]{1,256})"/g)].map(([, name, value]) => [name, value]))
}

// Ends by itself: process.exit() can hang for good in Node (nodejs/node#64274), and
// then Claude Code never gets the exit code. Only something left open is cut off.
function leave(code) {
  process.exitCode = code
  setTimeout(() => process.exit(code), 250).unref()
}

// `home` and the times are for tests.
export async function main(mode, options = {}) {
  let input
  try { input = await readInput() } catch {}
  const directory = process.env.CLAUDE_PROJECT_DIR || input?.cwd
  if (!input || !hooksState(directory).enabled) return leave(0)
  const chat = { input, directory, options, job: false, unsure: false }
  if (mode === "watch") {
    let said
    try { said = await watch(Object.assign(chat, await prepare(chat, true))) } catch {}
    if (said) writeSync(2, `nitm: ${said}\n`)
    return leave(said ? 2 : 0) // 2 wakes Claude with what is on stderr
  }
  let timer
  const answer = (out) => {
    clearTimeout(timer)
    const { deny, lines = [] } = out ?? {}
    const text = lines.length ? clip(`nitm: ${lines.join(" ")}`, out.limit) : undefined
    if (deny || text) {
      writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name,
        ...(deny ? { permissionDecision: "deny", permissionDecisionReason: `nitm: ${deny}` } : {}), ...(text ? { additionalContext: text } : {}) } }))
    }
    leave(0)
  }
  // Out of time or broken: refused with evidence of a job, let through without.
  const giveUp = () => answer(input.hook_event_name === "PreToolUse" && chat.job ? { deny: DOWN } : undefined)
  timer = setTimeout(() => {
    giveUp()
    process.exit(0) // what is still running must not answer too
  }, options.deadlineMs ?? DEADLINE_MS)
  try {
    Object.assign(chat, await prepare(chat))
    if ((input.odd || input.large) && input.hook_event_name !== "PreToolUse") return answer()
    const handler = { PreToolUse: before, PostToolUse: after, PostToolUseFailure: after, PermissionDenied: denied, SessionStart: started, SessionEnd: (at) => drop(at, "watch") }[input.hook_event_name]
    answer(await handler?.(chat))
  } catch (error) {
    if (error instanceof Refusal) answer({ deny: error.message })
    else giveUp()
  }
}

function clip(text, limit = MAX_LINE) {
  while (Buffer.byteLength(text) > limit) text = text.slice(0, -1)
  return text
}

// What every event needs. Loaded only once the project has hooks on.
async function prepare({ input, directory, options }, waits = false) {
  const lib = await import("./recognition.mjs")
  const configDir = lib.userConfigDir()
  const main = input.session_id
  // The type of a call without an agent ID is the chat's own (`--agent`).
  const agent = input.agent_id
  let file
  // Checked once for a hook, which lives under a second, and each time by the waiter.
  const engine = async () => file = (!waits && file) || ((await import("./engine.mjs")).findEngine({ directory, home: options.home }) ?? null)
  return {
    lib, configDir, main, agent, engine,
    ids: agent ? [`${main}.${agent}`, main] : [main], // whose job counts, nearest first
    repo: lib.repoOf(directory),
    folder: ["claude", lib.short(main)],
    ask: async (args, cwd, request) => {
      const found = await engine()
      return found ? (await lib.askEngine({ file: found, args, cwd, request: { schemaVersion: 1, ...request } }))?.reply : undefined
    },
  }
}

// ---- private state ---------------------------------------------------------

// <config>/nitm/claude/<chat>. Not used at all unless it is this user's own.
const folder = (chat, create) => chat.lib.privateFolder(chat.configDir, chat.folder, create)
const keep = (chat, name, value) => chat.lib.writePrivate(chat.configDir, chat.folder, name, value)
const kept = (chat, prefix) => { try { return readdirSync(folder(chat)).filter((name) => name.startsWith(prefix)) } catch { return [] } }
const drop = (chat, name) => { try { rmSync(path.join(folder(chat), name), { force: true }) } catch {} }
const readKept = (chat, name) => { try { return JSON.parse(chat.lib.readSmall(path.join(folder(chat), name))) } catch { return undefined } }

// True the first time, until the next session start.
function once(chat, name) {
  try {
    writeFileSync(path.join(folder(chat, true), `said-${name}`), "", { flag: "wx", mode: 0o600 })
    return true
  } catch { return false }
}

// ---- evidence and binding ----------------------------------------------------

// What is known of the job of the chat, or of this subagent.
function know(chat, id, repo) {
  const known = chat.lib.jobState({ repo, configDir: chat.configDir, sessionID: id })
  if (known.state !== "none") chat.job = true
  else if (known.failed) chat.unsure = true
  return known
}

// Reports finished transitions the engine has not answered for, oldest first.
// Returns the last answer, or false while one is unanswered.
async function settle(chat, id, repo) {
  const { lib, configDir } = chat
  let said = true
  const open = lib.readMarkers(repo, configDir, id).filter(({ value }) => lib.reported(value))
  for (const { name, value } of open.sort((a, b) => a.value.number - b.value.number)) {
    const reply = await chat.ask(["factory", "delivery"], lib.mainOf(repo), { op: "bind", session: id, ...value.receipt, last: value.number })
    if (reply?.outcome !== "ok" && reply?.outcome !== "refused") return false
    said = reply.outcome
    lib.settleMarker(repo, configDir, id, name, said === "ok")
  }
  return said
}

// Tells the engine which chat asked a question, until it answers for good.
async function ownQuestions(chat) {
  for (const name of kept(chat, "own-")) {
    const { cwd, ...request } = readKept(chat, name) ?? {}
    if (typeof cwd !== "string") { drop(chat, name); continue }
    const reply = await chat.ask(["factory", "delivery"], cwd, request)
    if (reply?.outcome === "refused" || (reply?.outcome === "ok" && ["owner", "owned"].includes(reply.status))) drop(chat, name)
  }
}

// The job the engine has this chat (or subagent) on, or undefined.
async function boundJob(chat) {
  for (const id of chat.ids) {
    if (!chat.repo || know(chat, id, chat.repo).state !== "job") continue
    const file = await chat.engine()
    if (!file) return undefined
    const reply = await chat.lib.askGate({ file, cwd: chat.repo.root, request: { schemaVersion: 1, sessionID: id, action: "binding", paths: [] } })
    if (reply.decision === "allow") return reply
  }
}

// ---- PreToolUse ----------------------------------------------------------------

// The call in the shape the shared recognition reads, or null when it cannot matter.
function neutral({ tool_name: tool, tool_input: given }) {
  const input = given && typeof given === "object" ? given : {}
  if (FILES[tool]) return { tool: "write", input: { path: input[FILES[tool]] }, broken: typeof input[FILES[tool]] !== "string" }
  if (tool === "Agent") return { tool: "subagent", input: { agent: input.subagent_type } }
  if (!SHELLS.includes(tool)) return null
  // A Monitor can also watch a socket, without a command.
  if (typeof input.command !== "string") return { tool: "shell", input: {}, broken: tool !== "Monitor" }
  return { tool: "shell", input: { command: tool === "PowerShell" ? posixSpelling(input.command) : input.command } }
}

// PowerShell uses a backtick to escape or continue a line and a backslash in paths.
const posixSpelling = (command) => command.replace(/`\r?\n/g, " ").replace(/`(.)/g, "$1").replaceAll("\\", "/")

const transitions = (chat, call) => call.tool === "shell" && chat.lib.shellCommands(call.input.command, ".")
  .some(({ argv }) => chat.lib.factoryArgs(argv)?.[0] === "transition" && !chat.lib.harmless(argv))

async function before(chat) {
  const { input, lib, configDir, directory } = chat
  const call = neutral(input) ?? (input.odd ? { tool: "unknown", input: {} } : undefined)
  if (!call) return
  const cwd = typeof input.cwd === "string" ? input.cwd : directory
  const planOf = lib.createPlanner({ directory, configDir, baseOf: () => cwd, deployerOf: () => {
    const type = chat.agent && input.agent_type
    return type && chat.repo && lib.previewDeploy(chat.repo).deployAgent === type ? type : undefined
  } })
  let plan
  try {
    if (call.broken || input.odd || input.large) throw new Error("unreadable call")
    plan = await planOf(call)
  } catch (error) {
    // Its repository cannot be told, or what it does: not let past a job.
    const unreadable = error instanceof lib.Unreadable
    if (chat.ids.some((id) => know(chat, id, unreadable ? null : chat.repo).state !== "none")) throw new Refusal(unreadable ? error.message.replace(/^nitm: /, "") : input.large ? LARGE : UNREAD)
    if (unreadable) chat.unsure = true
  }
  if (plan?.denied) throw new Refusal(plan.denied)
  for (const step of plan?.calls ?? []) await check(chat, step)
  if (transitions(chat, call)) await begin(chat, call, cwd)
  if (chat.unsure && once(chat, "unsure")) return { lines: [UNSURE] }
}

async function check(chat, { repo, cwd, extra }) {
  const { input, lib } = chat
  const callID = input.tool_use_id && /^[\x21-\x7e]{1,256}$/.test(input.tool_use_id) ? input.tool_use_id : undefined
  for (const id of chat.ids) {
    let known = know(chat, id, repo)
    if (known.why === "untold") {
      if (!(await settle(chat, id, repo))) throw new Refusal(SWITCH_WAIT)
      known = know(chat, id, repo)
    }
    if (known.state === "none") continue
    const stopped = lib.stops(known, SWITCH_WAIT)
    if (stopped) throw new Refusal(stopped)
    const file = await chat.engine()
    if (!file) throw new Refusal(DOWN)
    const reply = await lib.askGate({ file, cwd, request: { schemaVersion: 1, sessionID: id, ...extra, call: callID } })
    if (reply.decision === "allow") return
    if (reply.decision === "unbound") continue
    if (reply.decision === "refuse") throw new Refusal(reply.next || "This step is not allowed yet. Resume the job to see the next one.")
    throw new Refusal(reply.next || DOWN)
  }
}

// A transition may put the chat on another job. The number the engine has for it
// and a marker on disk come first, so that a lost result is noticed.
async function begin(chat, call, cwd) {
  const { input, lib, configDir } = chat
  if (input.tool_name === "Monitor" || input.tool_input.run_in_background === true) {
    throw new Refusal("Run `nitm factory transition` in the foreground: its result has to be seen.")
  }
  const repo = lib.transitionRepo(call.input, cwd)
  if (!repo) return
  if (!input.tool_use_id) throw new Refusal(UNREAD)
  const [id] = chat.ids
  const unsaved = () => new Refusal(`${UNSAVED} ${lib.CHECK_PENDING}`)
  try { lib.readMarkers(repo, configDir, id) } catch { throw unsaved() }
  if (!(await settle(chat, id, repo))) throw new Refusal(SWITCH_WAIT)
  const reply = await chat.ask(["factory", "delivery"], repo.root, { op: "number", session: id })
  if (reply?.outcome !== "ok" || !Number.isSafeInteger(reply.number) || reply.number < 0) {
    throw new Refusal("The job of this chat could not be checked, so the transition was not run. Make sure the nitm engine is installed and try it again.")
  }
  // Claude Code tells of most ends, but not of Esc or a refused permission: the next
  // prompt does. Without prompt IDs every earlier one is taken to be over.
  const running = ({ value }) => !value.over && value.turn !== undefined && value.turn === input.prompt_id
  try { lib.beginMarker(repo, configDir, id, lib.markerOf(id, input.tool_use_id), { number: reply.number, cwd: repo.root, turn: input.prompt_id }, running) } catch {
    throw unsaved()
  }
}

// ---- PostToolUse, PostToolUseFailure and PermissionDenied ---------------------------

// The marker of this call. A command may have changed directory since, so the
// marker says which checkout the transition ran in.
function begun(chat) {
  const { lib, configDir, input, ids: [id] } = chat
  const name = lib.markerOf(id, input.tool_use_id ?? "")
  let stores = []
  try { stores = readdirSync(path.join(configDir, "nitm", "pending")) } catch {}
  for (const store of stores) {
    try {
      const value = JSON.parse(lib.readSmall(path.join(lib.privateFolder(configDir, ["pending", store, lib.short(id)]), name)))
      const repo = lib.repoOf(value.cwd)
      if (repo) return { name, repo, value }
    } catch {}
  }
  return { name }
}

const abandon = (chat) => {
  const { name, repo } = begun(chat)
  if (repo) chat.lib.removeMarker(repo, chat.configDir, chat.ids[0], name)
}

function denied(chat) { abandon(chat) }

// The result as the shared code reads it. Claude Code gives a failed command as
// text that starts with its exit code, and none for one that was cut off.
function resultOf({ hook_event_name: event, tool_response: response, error }) {
  const text = event === "PostToolUseFailure" ? error : typeof response === "string" ? response : undefined
  if (typeof text === "string") {
    const [, code, output] = /^Exit code (\d+)\r?\n?([\s\S]*)$/.exec(text) ?? []
    return { exitCode: code === undefined ? undefined : Number(code), output: output ?? "" }
  }
  if (typeof response?.stdout !== "string") return undefined
  return { exitCode: response.interrupted || response.backgroundTaskId ? undefined : 0, output: `${response.stdout}\n${response.stderr ?? ""}` }
}

async function after(chat) {
  const { input, lib } = chat
  const call = neutral(input)
  if (!call || call.broken) return
  if (call.tool === "write") {
    const name = path.basename(call.input.path).toLowerCase()
    if (!/^(prd|spec|plan)\.md$/.test(name) || !(await boundJob(chat))) return
    return { lines: [`${name} changed; approvals of the earlier version no longer count.`] }
  }
  const event = { tool: "shell", status: "completed", input: call.input, result: { output: resultOf(input) } }
  const done = lib.receipt(event)
  if (done) return finished(chat, call, done)
  if (lib.failedTransition(event)) return abandon(chat)
  if (transitions(chat, call)) {
    const { name, repo, value } = begun(chat) // over, and nobody saw how it ended
    if (repo) lib.writeMarker(repo, chat.configDir, chat.ids[0], name, { ...value, over: true })
    return
  }
  if (event.result.output?.exitCode === 0 && lib.shellCommands(call.input.command, "/").some((command) => lib.gitCommand(command)?.verb === "commit") && await boundJob(chat)) {
    return { lines: ["before completion, update the docs or record why none are needed."] }
  }
}

async function finished(chat, call, done) {
  const { input, lib, configDir, main, agent, ids: [id] } = chat
  const { name, repo = lib.transitionRepo(call.input, input.cwd ?? chat.directory), value } = begun(chat)
  if (!repo) return
  const receipt = { job: done.job, incarnation: done.incarnation }
  if (done.asked) {
    keep(chat, `own-${lib.short(done.asked)}`, { cwd: repo.root, op: "own", ...receipt, decisionID: done.asked, session: main, ...(agent && !done.deployQuestion ? { forChild: true } : {}) })
  }
  let said
  if (!done.deployQuestion) {
    // Saved before the engine hears of it. Without a number it is as old as can be.
    lib.writeMarker(repo, configDir, id, name, { ...value, number: value?.number ?? 0, cwd: repo.root, receipt })
    said = await settle(chat, id, repo)
  }
  await ownQuestions(chat)
  if (done.deployQuestion) return
  if (!said) return { lines: [SWITCH_WAIT] }
  if (said === "refused") return { lines: [lib.TWO_JOBS] }
  return { lines: [
    ...(done.stage ? [`job ${done.job} is at ${done.stage}${done.next ? `; next: ${done.next}` : ""}.`] : []),
    ...(done.acceptance === "accepted" ? [`job ${done.job} is accepted. Offer a retro.`] : []),
  ] }
}

// ---- SessionStart --------------------------------------------------------------------

const takeAnswer = ({ job, decisionID }) => `The user answered job ${job} in the Factory app. Run \`nitm factory wait ${job} --decision ${decisionID}\` to take the answer, then continue the job.`
const isReady = (chat, reply) => reply?.outcome === "ok" && reply.status === "ready" && chat.lib.isId(reply.job) && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(reply.decisionID ?? "")
const answered = ({ decisionID }) => `answer-${createHash("sha256").update(decisionID).digest("hex").slice(0, 32)}`
const look = (chat) => chat.ask(["factory", "delivery"], chat.repo.root, { op: "look", session: chat.main })

// Folders of chats nobody opened for a month.
function prune(chat) {
  try {
    const root = path.dirname(folder(chat, true))
    for (const name of readdirSync(root)) {
      if (/^[0-9a-f]{32}$/.test(name) && Date.now() - statSync(path.join(root, name)).mtimeMs > 30 * 86_400_000) rmSync(path.join(root, name), { recursive: true, force: true })
    }
  } catch {}
}

async function started(chat) {
  const { input, repo, directory, options } = chat
  const lines = []
  for (const name of kept(chat, "said-")) drop(chat, name)
  prune(chat)
  if (!repo) return
  const { projectToolkit } = await import("./engine.mjs")
  const home = options.home ?? (await import("node:os")).userInfo().homedir
  const { version } = projectToolkit(directory, home)
  if (version && !(await chat.engine())) {
    lines.push(`the engine of toolkit ${version} is not installed for this user, so job steps cannot be checked. The user can run \`npx ${PACKAGE}@${version} patch\`.`)
  }
  const plugin = require("../.claude-plugin/plugin.json").version
  if (version && older(plugin, version)) lines.push("this plugin is older than the project's toolkit. The user can run `claude plugin update nitm-setup@nitm-tools`.")
  await ownQuestions(chat)
  if (know(chat, chat.main, repo).why === "untold") await settle(chat, chat.main, repo)
  const { why } = know(chat, chat.main, repo)
  const job = await boundJob(chat)
  if (why === "lost") lines.push(chat.lib.LOST)
  if (job) {
    lines.push(`job ${job.job} is bound. Run \`/nitm:factory start ${job.job}\` before changing files.`)
    const reply = await look(chat)
    if (isReady(chat, reply)) {
      lines.push(takeAnswer(reply))
      once(chat, answered(reply))
    }
  } else if (input.source !== "resume" && exists(path.join(repo.root, "CHANGELOG.md"))) lines.push("recent changes are under [Unreleased] in CHANGELOG.md.")
  if (chat.unsure && once(chat, "unsure")) lines.push(UNSURE)
  return { lines, limit: 1000 }
}

const exists = (file) => { try { return statSync(file).isFile() } catch { return false } }
const older = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(/[-+]/)[0].split(".").map(Number))
  const i = x.findIndex((n, k) => n !== y[k])
  return i >= 0 && x[i] < y[i]
}

// ---- Stop and SessionStart, in the background ------------------------------------------

// Waits for the answer to an open question. It only tells Claude to run `nitm factory
// wait`, which takes the answer: were it taken here, a wake that never arrives
// would lose it. Each answer is told once, and again at the next session start.
async function watch(chat) {
  const { input, repo, options, main, directory } = chat
  const parent = process.ppid, until = Date.now() + (options.watchMs ?? WATCH_MS)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const unowned = () => kept(chat, "own-").length > 0
  if (!repo || (know(chat, main, repo).state === "none" && !unowned())) return
  // The newest waiter of a chat is the only one.
  const token = randomBytes(8).toString("hex")
  keep(chat, "watch", token)
  if (input.hook_event_name === "SessionStart") await sleep(options.startMs ?? START_MS)
  const goesOn = () => Date.now() < until && readKept(chat, "watch") === token && alive(parent) && hooksState(directory).enabled
  let failures = 0
  for (; goesOn(); await sleep((options.pollMs ?? POLL_MS) * (failures < MAX_FAILURES ? 1 : 12))) {
    // Until a finished switch is told, the engine would answer for the job before it.
    if (know(chat, main, repo).why === "untold" && !(await settle(chat, main, repo))) continue
    // Nor does it tell of a question it has no owner for.
    await ownQuestions(chat)
    const asked = unowned(), reply = await look(chat)
    if (isReady(chat, reply)) {
      if (once(chat, answered(reply))) return takeAnswer(reply)
      // Named before and not taken yet: another question may still be answered.
      failures = 0
      continue
    }
    failures = reply?.outcome === "ok" && !asked ? 0 : failures + 1
    if (!asked && (failures ? failures >= MAX_FAILURES : reply.status !== "pending")) return
  }
}

// Claude Code started this process itself. Windows keeps the ID of a dead parent.
function alive(parent) {
  if (process.ppid !== parent) return false
  try { process.kill(parent, 0) } catch (error) { return error?.code === "EPERM" }
  return true
}
