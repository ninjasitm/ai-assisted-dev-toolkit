// What a tool call touches and what the disk says about its session, shared by the
// OpenCode runtime (bin/runtime-v7) and the Claude Code hooks. Policy is the
// engine's; this file only decides what to ask. Recognition is limited to file-tool
// paths and plain shell commands: opaque scripts and aliases are not covered.

import { spawn as nodeSpawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs"
import { homedir, userInfo } from "node:os"
import path from "node:path"

const MAX_BYTES = 64 * 1024
export const GATE_MS = 1000
const missing = (error) => error.code === "ENOENT" || error.code === "ENOTDIR"
export class Unreadable extends Error {
  constructor(subject) { super(`nitm: ${subject} could not be read, so this step was not run. Restore access and try it again.`) }
}
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// RegExp.test turns a missing value into "undefined", which matches.
export const isId = (value) => typeof value === "string" && ID.test(value)

// ---- paths ----------------------------------------------------------------

// Real location of a path that may not exist yet, following dangling links.
export function canonical(file, depth = 0) {
  try {
    return realpathSync(file)
  } catch {
    const parent = path.dirname(file)
    if (parent === file || depth > 40) return file
    try {
      if (lstatSync(file).isSymbolicLink()) return canonical(path.resolve(parent, readlinkSync(file)), depth + 1)
    } catch {}
    return path.join(canonical(parent, depth + 1), path.basename(file))
  }
}

const under = (root, file) => {
  const rel = path.relative(root, file)
  return rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : null
}

export function worktreeRoot(directory) {
  for (let dir = directory; ; dir = path.dirname(dir)) {
    try { lstatSync(path.join(dir, ".git")); return dir } catch (error) { if (!missing(error)) throw error }
    if (path.dirname(dir) === dir) return directory
  }
}

// The checkout a path is in and the Git common directory it shares with every
// other checkout of that repository, or null outside Git.
export function repoOf(directory, strict = false) {
  try {
    const root = worktreeRoot(canonical(directory))
    return { root, common: canonical(gitDirs(root).common) }
  } catch (error) {
    if (strict && !missing(error)) throw new Unreadable("The Git checkout")
    return null
  }
}

// Go's os.UserConfigDir, where the engine keeps job, approval and consent records.
export function userConfigDir(env = process.env, platform = process.platform, home = homedir()) {
  if (platform === "win32") return env.APPDATA || path.join(home, "AppData", "Roaming")
  if (platform === "darwin") return path.join(home, "Library", "Application Support")
  return path.isAbsolute(env.XDG_CONFIG_HOME || "") ? env.XDG_CONFIG_HOME : path.join(home, ".config")
}

export const tilde = (file) => file === "~" || file.startsWith("~/") ? homedir() + file.slice(1) : file
const expand = (file, base) => path.resolve(base, tilde(file))
// Like `expand`, but a relative directory stays relative until a base is known.
const move = (file, from) => path.isAbsolute(tilde(file)) ? tilde(file) : path.join(from, tilde(file))

export const mainOf = (repo) => path.basename(repo.common) === ".git" ? path.dirname(repo.common) : repo.root

// What the project configures as its local preview deploy, read as the engine
// reads it from the main checkout. Which deploys are allowed is the engine's.
export function previewDeploy(repo) {
  let text
  try { text = readFileSync(path.join(mainOf(repo), "factory", "README.md"), "utf8") }
  catch (error) { if (missing(error)) return {}; throw new Unreadable("The Factory preview settings") }
  try {
    const table = text.split("## Project settings").slice(1).join("## Project settings")
    const rows = table.split("\n").map((line) => line.trim().split("|")).filter((cells) => cells.length >= 4)
    const setting = (name) => rows.find((cells) => cells[1].trim() === name)?.slice(2, -1).join("|").trim().replace(/^`+|`+$/g, "") ?? ""
    const preview = JSON.parse(setting("PREVIEW_MERGE"))
    return preview.enabled === false || setting("MERGE_MODE") === "push-mr" ? {} : preview
  } catch {
    return {}
  }
}

const storeOf = (repo, configDir) => path.join(configDir, "nitm", "factory", createHash("sha256").update(repo.common).digest("hex"))

// A cheap hint only; the engine reads and authorizes the actual run.
export function hasRunConsent(cwd) {
  try {
    const repo = repoOf(cwd)
    return !!repo && existsSync(path.join(`${storeOf(repo, userConfigDir({}, process.platform, userInfo().homedir))}.consent`, "publish.json"))
  } catch { return false }
}

// Where the engine records which job a session works on (delivery.go, boundDir).
export const short = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32)
export const recordOf = (repo, configDir, sessionID) => path.join(`${storeOf(repo, configDir)}.delivery`, "bound", short(sessionID))

// ---- private files -------------------------------------------------------------

// <config>/nitm or a folder below it that only this user can use, or null when it isn't
// there. Throws for a link, another owner or a looser mode. Windows has no such
// modes here: the user profile's own permissions are the protection.
export function privateFolder(configDir, parts, create = false) {
  let dir = configDir
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const part of ["nitm", ...parts]) {
    dir = path.join(dir, part)
    if (create) try { mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error.code !== "EEXIST") throw error }
    let stat
    try { stat = lstatSync(dir) } catch (error) { if (error.code === "ENOENT") return null; throw error }
    const uid = process.getuid?.()
    if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || stat.mode & 0o077))) throw new Error("not a private folder")
  }
  return dir
}

// A small ordinary file, never through a link.
const SMALL = 64 * 1024
export function readSmall(file, limit = SMALL) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit) throw new Error("not a small file")
    return readFileSync(fd, "utf8")
  } finally { closeSync(fd) }
}

export function writePrivate(configDir, parts, name, value) {
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > SMALL) throw new Error("too large to read back")
  const dir = privateFolder(configDir, parts, true)
  const temporary = path.join(dir, `.${randomBytes(8).toString("hex")}`)
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 })
    renameSync(temporary, path.join(dir, name))
  } finally { rmSync(temporary, { force: true }) }
}

// ---- what is known about a session's job ------------------------------------------

// A transition leaves a marker on disk before it runs: { number, cwd, turn }, then
// `over` when it ended without a visible result, or `receipt` when it is done and
// the engine has still to be told. A marker goes only by its own outcome, or by the
// success of a transition begun after it was over (`clears`). One that still runs
// is never cleared by another.
const pendingOf = (repo, configDir, sessionID) => ["pending", path.basename(storeOf(repo, configDir)), short(sessionID)]
export const markerOf = (sessionID, callID) => short(`${sessionID}\n${callID}`)
export const isMarker = (name) => typeof name === "string" && /^[0-9a-f]{32}$/.test(name)
export const reported = ({ receipt, number } = {}) => isId(receipt?.job) && isId(receipt.incarnation) && Number.isSafeInteger(number) && number >= 0

export const writeMarker = (repo, configDir, sessionID, name, value) => writePrivate(configDir, pendingOf(repo, configDir, sessionID), name, value)

function readMarker(file) {
  try {
    const value = JSON.parse(readSmall(file))
    return value && typeof value === "object" ? value : {}
  } catch (error) { return error.code === "ENOENT" ? undefined : {} }
}

// The session's markers as { name, value }; a damaged one has the value {}.
export function readMarkers(repo, configDir, sessionID) {
  const dir = privateFolder(configDir, pendingOf(repo, configDir, sessionID))
  return (dir ? readdirSync(dir) : []).filter(isMarker).map((name) => ({ name, value: readMarker(path.join(dir, name)) })).filter(({ value }) => value)
}

export function removeMarker(repo, configDir, sessionID, name) {
  const dir = isMarker(name) && privateFolder(configDir, pendingOf(repo, configDir, sessionID))
  if (dir) rmSync(path.join(dir, name), { force: true })
}

// `running` tells of an earlier marker whether its transition may still be running.
export function beginMarker(repo, configDir, sessionID, name, value, running) {
  const clears = readMarkers(repo, configDir, sessionID).filter((marker) => marker.name !== name && !reported(marker.value) && !running(marker)).map((marker) => marker.name)
  writeMarker(repo, configDir, sessionID, name, { ...value, ...(clears.length ? { clears } : {}) })
}

// The engine answered for this transition; `bound` when the session is on its job.
export function settleMarker(repo, configDir, sessionID, name, bound) {
  const dir = isMarker(name) && privateFolder(configDir, pendingOf(repo, configDir, sessionID))
  if (!dir) return
  const { clears } = readMarker(path.join(dir, name)) ?? {}
  if (bound && Array.isArray(clears)) for (const earlier of clears.filter(isMarker)) {
    // Taken aside before it is judged: a result that arrives meanwhile is kept.
    const aside = path.join(dir, `.${randomBytes(8).toString("hex")}`), file = path.join(dir, earlier)
    try { renameSync(file, aside) } catch (error) { if (error.code === "ENOENT") continue; throw error }
    if (reported(readMarker(aside))) try { linkSync(aside, file) } catch (error) { if (error.code !== "EEXIST") throw error }
    rmSync(aside, { force: true })
  }
  rmSync(path.join(dir, name), { force: true })
}

// The one answer to "does this session have a job here?", for both tools:
//   none     nothing says so: nothing is refused, whatever is broken
//   job      the engine has a record of it: ask the engine
//   unclear  why "untold": a finished switch the engine has not answered for
//            why "lost": a switch whose result nobody saw, so the engine's record
//            may name the wrong job; no answer of the engine's counts until it is settled
//            why "unread": there is a job, and the rest cannot be read
// `journal` is what the OpenCode storage has of finished switches ({ cwd, marker }),
// `seen` that the record was there before. Without a repository (it cannot be told)
// all count. `failed` says that something could not be read; that alone is no job.
export function jobState({ repo, configDir, sessionID, journal = [], seen = false }) {
  const has = (file) => { try { lstatSync(file); return true } catch (error) { if (missing(error)) return false; throw error } }
  const names = (dir) => { try { return readdirSync(dir) } catch (error) { if (missing(error)) return []; throw error } }
  let failed = false
  const attempt = (work, otherwise) => { try { return work() } catch { failed = true; return otherwise } }
  const factory = path.join(configDir, "nitm", "factory"), id = short(sessionID)
  const record = attempt(() => repo ? has(recordOf(repo, configDir, sessionID))
    : names(factory).some((name) => name.endsWith(".delivery") && has(path.join(factory, name, "bound", id))), false)
  const markers = attempt(() => repo ? readMarkers(repo, configDir, sessionID)
    : names(path.join(configDir, "nitm", "pending")).flatMap((name) => names(path.join(configDir, "nitm", "pending", name, id)).filter(isMarker).map((marker) => ({ name: marker, value: {} }))), [])
  const saved = journal.filter(({ cwd }) => !repo || typeof cwd !== "string" || (repoOf(cwd)?.common ?? repo.common) === repo.common)
  const told = saved.map(({ marker }) => marker)
  const why = saved.length || markers.some(({ value }) => reported(value)) ? "untold"
    : markers.some(({ name }) => !told.includes(name)) ? "lost"
      : failed && (record || seen) ? "unread" : undefined
  return { state: why ? "unclear" : record || seen ? "job" : "none", why, record, failed }
}

// Why gated steps wait while the job is unclear, whatever the engine answers, in both
// tools; undefined when it is not. `untold` is the tool's own words for that case.
export const stops = ({ state, why }, untold) => state !== "unclear" ? undefined : { lost: LOST, untold }[why] ?? `The state of this chat's Factory job could not be read, so this step was not run. ${CHECK_PENDING}`
export const CHECK_PENDING = "Check that `nitm/pending`, the `nitm` folder it is in and its subfolders are yours, private and writable (700 on Unix), then retry."
export const TWO_JOBS = "Two jobs started at once. File changes, pushes, publishing and deployments are paused; other commands still work. Run `/nitm:factory start <job>` for the job you want, then retry."
export const LOST = "A Factory step in this chat is still running, or ended before its result was seen, so it is unclear which job this chat works on. File changes, pushes, publishing and deploys wait until that is settled; other commands still work. Run `/nitm:factory start <job>` to continue a job. If this chat should have none, use a new chat."

// Every file a patch names, including both ends of a move. Headers are trimmed
// by OpenCode's parser, so leading space is accepted here too.
export function patchTargets(text) {
  if (typeof text !== "string") return []
  return [...text.matchAll(/^[ \t]*\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm)]
    .map((match) => match[1].trim()).filter(Boolean)
}

export function fileTargets(tool, input) {
  if (tool === "patch") return patchTargets(input?.patchText)
  return (tool === "edit" || tool === "write") && typeof input?.path === "string" ? [input.path] : []
}

// ---- shell ----------------------------------------------------------------

// Simple commands of a shell line. Quotes, comments and heredoc bodies are
// honoured so that text mentioning a command is not mistaken for one. Each
// command notes whether its output is `piped` on or `captured` by a substitution.
export function shellSegments(source) {
  const segments = []
  scan(0, "", false)
  return segments

  // Reads from `start` to the unmatched `close` and returns where that is.
  // Substitutions are read the same way, also inside double quotes.
  function scan(start, close, captured) {
    const heredocs = []
    let words = [], word = null, quote = null, heredocNext = false, depth = 0, i = start
    const endWord = () => {
      if (word === null) return
      if (heredocNext) { heredocs.push(word); heredocNext = false } else words.push(word)
      word = null
    }
    const endSegment = (piped = false) => {
      endWord()
      if (words.length) segments.push(Object.assign(words, { piped, captured }))
      words = []
    }
    for (; i < source.length; i++) {
      const c = source[i]
      if (quote === "'") {
        if (c === quote) quote = null
        else word += c
      } else if (c === "\\") {
        const next = source[i + 1] ?? ""
        if (quote && !'"\\$`\n'.includes(next)) word += c
        else {
          i++
          if (next !== "\n" || quote) word = (word ?? "") + next
        }
      } else if ((c === "$" && source[i + 1] === "(") || (c === "`" && close !== "`")) {
        const end = scan(i + (c === "$" ? 2 : 1), c === "$" ? ")" : "`", true)
        word = (word ?? "") + source.slice(i, end + 1)
        i = end
      } else if (c === close && !depth && (!quote || c === "`")) {
        break
      } else if (quote) {
        if (c === quote) quote = null
        else word += c
      } else if (c === "'" || c === '"') {
        quote = c
        word ??= ""
      } else if (c === "#" && word === null) {
        while (i + 1 < source.length && source[i + 1] !== "\n") i++
      } else if (c === "<" && source[i + 1] === "<") {
        endWord()
        if (source[i + 2] === "<") i += 2
        else {
          i += source[i + 2] === "-" ? 2 : 1
          heredocNext = true
        }
      } else if (c === "\n") {
        endSegment()
        while (heredocs.length) {
          const end = heredocs.shift()
          let line
          do {
            const stop = source.indexOf("\n", i + 1)
            line = source.slice(i + 1, stop < 0 ? source.length : stop)
            i = stop < 0 ? source.length : stop
          } while (line.trim() !== end && i < source.length)
        }
      } else if (c === " " || c === "\t" || c === "\r" || c === "<" || c === ">") {
        endWord()
      } else if (";&|()".includes(c)) {
        if (c === "&" && (source[i - 1] === ">" || source[i + 1] === ">")) continue
        if (c === "(") depth++
        if (c === ")") depth--
        endSegment(c === "|" && source[i + 1] !== "|" && source[i - 1] !== "|")
      } else word = (word ?? "") + c
    }
    endSegment()
    return i
  }
}

const WRAPPERS = new Set(["command", "exec", "nohup", "sudo", "env", "time", "timeout", "nice", "xargs", "npx", "bunx", "node", "then", "do", "else", "if", "!", "{"])
const PACKAGE = /^(-p|--package)$/
// Wrapper options whose next word is their value.
const WRAPPER_VALUE = {
  sudo: /^(-[ugpCDrtUh]|--(user|group|prompt|chdir))$/, env: /^-[uC]$/, nice: /^-n$/, timeout: /^-[ks]$/,
  xargs: /^-[nILPEdsa]$/, npx: PACKAGE, bunx: PACKAGE, npm: PACKAGE, pnpm: PACKAGE, yarn: PACKAGE,
}
const program = (word) => path.basename(word).replace(/\.(exe|cmd)$/i, "").replace(/(?<=.)@[\w.^~*-]+$/, "")

// The words without assignments and wrappers, the program named without its path or version.
function unwrap(argv) {
  for (;;) {
    const head = argv[0]
    if (head === undefined) return []
    const runner = /^(pnpm|yarn|npm)$/.test(head) && /^(dlx|exec)$/.test(argv[1] ?? "")
    if (/^[A-Za-z_]\w*=/.test(head)) argv = argv.slice(1)
    else if (runner || WRAPPERS.has(program(head))) {
      const name = program(head)
      argv = argv.slice(runner ? 2 : 1)
      while (argv.length && (argv[0].startsWith("-") || (name === "timeout" && /^\d/.test(argv[0])))) {
        argv = argv.slice(WRAPPER_VALUE[name]?.test(argv[0]) ? 2 : 1)
      }
    } else return [program(head), ...argv.slice(1)]
  }
}

// Commands as { argv, cwd }, with wrappers removed, `sh -c` and `sh file` opened
// and `cd` followed.
export function shellCommands(source, cwd, depth = 0) {
  const commands = []
  if (typeof source !== "string" || depth > 3) return commands
  for (const segment of shellSegments(source)) {
    const argv = unwrap(segment)
    if (!argv.length) continue
    const [name] = argv
    const shell = /^(sh|bash|zsh|dash)$/.test(name)
    const flag = shell || name === "script" ? argv.findIndex((a) => /^-[a-z]*c$/.test(a)) : -1
    // `sh -n file` only checks syntax; otherwise the file is what runs.
    const file = shell && !argv.some((a) => /^-[a-z]*n[a-z]*$/.test(a))
      ? argv.findIndex((a, i) => i > 0 && !a.startsWith("-") && argv[i - 1] !== "-o") : -1
    if (name === "cd" && argv[1]) cwd = move(argv[1], cwd)
    else if (flag > 0) commands.push(...shellCommands(argv[flag + 1], cwd, depth + 1))
    else if (name === "eval") commands.push(...shellCommands(argv.slice(1).join(" "), cwd, depth + 1))
    else if (file > 0) commands.push({ argv: [program(argv[file]), ...argv.slice(file + 1)], cwd })
    else commands.push({ argv, cwd })
  }
  return commands
}

// The words after `nitm factory`, for the binary, the npm package or its cli.js.
export function factoryArgs(argv) {
  return /^(nitm|cli\.js|nitm-ai-assisted-dev-toolkit)$/.test(argv[0]) && argv[1] === "factory" ? argv.slice(2) : null
}

// Why an agent may never run this command, or null.
export function forbidden(commands) {
  for (const { argv } of commands) {
    const [verb] = factoryArgs(argv) ?? []
    if (verb === "ui" || verb === "unbind") {
      return `\`nitm factory ${verb}\` is for the user only. Ask them to run it in their own terminal.`
    }
  }
  return null
}

// git's global options, then the subcommand; `-C` moves the command.
export function gitCommand({ argv, cwd }) {
  if (argv[0] !== "git") return null
  let i = 1
  for (; i < argv.length && argv[i].startsWith("-"); i++) {
    if (argv[i] === "-C" && argv[i + 1]) cwd = move(argv[++i], cwd)
    else if (argv[i] === "-c") i++
    else if (argv[i].startsWith("--git-dir=")) cwd = path.dirname(move(argv[i].slice(10), cwd))
    else if (argv[i] === "--git-dir" && argv[i + 1]) cwd = path.dirname(move(argv[++i], cwd))
  }
  return { verb: argv[i], args: argv.slice(i + 1), cwd }
}

// Options whose next word is free text or a value, never a flag or subcommand.
const TEXT_OPTION = /^(-m|-b|--message|--title|--body|--description)$/
const VALUE_OPTION = /^(-n|--namespace|--context|--kubeconfig|-f|--filename|-t|--token|-S|--scope|--cwd|-A|--local-config|--project|--profile|--region|--stage|-c|--config|-e|--env)$/

const positional = (argv) => argv.slice(1).filter((word, i) => !word.startsWith("-") && !VALUE_OPTION.test(argv[i]))

// Help and dry runs change nothing. `-h` and dry-run flags count only for the
// commands known to define them that way; a custom deploy script may not.
export function harmless(argv) {
  const end = argv.indexOf("--")
  const flags = argv.slice(0, end < 0 ? argv.length : end).filter((word, i) => word.startsWith("-") && !TEXT_OPTION.test(argv[i - 1] ?? ""))
  const has = (pattern) => flags.some((flag) => pattern.test(flag))
  const [name] = argv
  const words = positional(argv)
  const custom = /^deploy/.test(name)
  if (has(/^--help$/) || (!custom && has(/^-h$/)) || (/^(terraform|tofu)$/.test(name) && has(/^-help$/))) return true
  const dry = has(/^--dry-run(=(true|client|server))?$/)
  if (name === "git") return words.includes("push") && (dry || has(/^-[ufqvd46]*n[ufqvdn46]*$/)) && !has(/^--no-dry-run$/)
  if (name === "gh") return dry && words[0] === "pr" && /^(create|new)$/.test(words[1])
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) return dry && words[0] === "publish"
  if (name === "make" || name === "just") return dry || has(/^(-n|--just-print|--recon)$/)
  return dry && /^(kubectl|helm|wrangler|firebase)$/.test(name)
}

function deploys(argv) {
  const [name] = argv
  const words = positional(argv)
  const [a = "", b = ""] = words
  const reads = () => words.includes("list") || words.includes("describe")
  if (a === "help") return false
  if (name === "vercel") return a === "" ? !argv.includes("--version") && !argv.includes("-v") : /^(deploy|promote|redeploy|rollback)$|^[./]/.test(a)
  if (/^(netlify|fly|flyctl|firebase|serverless|sls|cdk|sam|railway|supabase)$/.test(name)) return (words.includes("deploy") || words.includes("functions:deploy")) && !reads()
  if (name === "wrangler") return words.includes("deploy") || words.includes("publish")
  if (name === "kubectl") return (a === "apply" && b !== "view-last-applied") || (a === "rollout" && /^(restart|undo|resume|pause)$/.test(b))
  if (name === "helm") return a === "install" || a === "upgrade"
  if (name === "terraform" || name === "tofu") return a === "apply"
  if (name === "docker") return a === "stack" && b === "deploy"
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) return a === "publish" || /^deploy(:|$)/.test(a === "run" ? b : a)
  if (name === "make" || name === "just") return /^deploy([-:]|$)/.test(a)
  return /^deploy([-_.].*)?$/.test(name) || (name === "gcloud" && words.includes("deploy") && !reads())
}

// ---- git refs, read from disk ----------------------------------------------

function gitDirs(cwd) {
  const root = worktreeRoot(cwd)
  let dir = path.join(root, ".git")
  if (statSync(dir).isFile()) dir = path.resolve(root, readFileSync(dir, "utf8").replace(/^gitdir:\s*/, "").trim())
  let common = dir
  try { common = path.resolve(dir, readFileSync(path.join(dir, "commondir"), "utf8").trim()) } catch (error) { if (!missing(error)) throw error }
  return { dir, common }
}

export function gitRef(cwd, name = "HEAD") {
  const { dir, common } = gitDirs(cwd)
  const head = readFileSync(path.join(dir, "HEAD"), "utf8").trim()
  const branch = head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : "HEAD"
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(name)) return { branch, sha: name }
  const wanted = name === "HEAD" ? (branch === "HEAD" ? head : `refs/heads/${branch}`)
    : [`refs/heads/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`, name]
  if (/^[0-9a-f]{40,64}$/.test(wanted)) return { branch, sha: wanted }
  let packed = ""
  try { packed = readFileSync(path.join(common, "packed-refs"), "utf8") } catch {}
  for (const ref of [wanted].flat()) {
    if (!ref.startsWith("refs/") || ref.includes("..")) continue
    let sha
    try { sha = readFileSync(path.join(common, ref), "utf8").trim() } catch (error) {
      if (!missing(error)) throw error
      sha = packed.split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0]
    }
    if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha ?? "")) return { branch, sha }
  }
  return { branch, sha: null }
}

// ---- gate actions -----------------------------------------------------------

// Repository options the forge tools accept anywhere on the line.
const FORGE_OPTION = /^(-R|--repo|--hostname|--workspace|--project|--context)$/

// The command without options that would hide its subcommand; `make -C` moves it.
function plain({ argv, cwd }) {
  if (/^(gh|glab|bkt)$/.test(argv[0])) {
    argv = argv.filter((word, i) => !FORGE_OPTION.test(word) && !FORGE_OPTION.test(argv[i - 1] ?? "") && !/^(--repo=|-R.)/.test(word))
  } else if (argv[0] === "make" || argv[0] === "just") {
    const kept = []
    for (let i = 0; i < argv.length; i++) {
      const joined = /^(?:-C|--directory=)(.+)$/.exec(argv[i])
      if (joined) cwd = move(joined[1], cwd)
      else if ((argv[i] === "-C" || argv[i] === "--directory") && argv[i + 1]) cwd = move(argv[++i], cwd)
      else kept.push(argv[i])
    }
    argv = kept
  }
  return { argv, cwd }
}

// `gh api` and its equivalents creating or merging a request.
const pinnedSHA = values => values.length === 1 && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(values[0]) ? values[0] : undefined

function apiAction({ argv, cwd }) {
  if (!/^(gh|glab|bkt)$/.test(argv[0]) || argv[1] !== "api") return null
  let method, fields = false, endpoint = "", opaque = false
  const pins = []
  for (let i = 2; i < argv.length; i++) {
    const word = argv[i]
    const joined = /^(?:-X|--method=)(.+)$/.exec(word)
    if (joined) method = joined[1]
    else if (word === "-X" || word === "--method") method = argv[++i]
    else if (/^(-[fFd]|--field|--raw-field|--input|--data)/.test(word)) {
      fields = true
      const [, flag, joined] = /^(-[fFd]|--field|--raw-field|--input|--data)(.*)$/.exec(word)
      const value = joined ? joined.replace(/^=/, "") : argv[++i]
      if (/^(--input|--data|-d)$/.test(flag)) opaque = true
      else if (value?.startsWith("sha=")) pins.push(value.slice(4))
    } else if (/^(-H|--header|-q|--jq|-t|--template|--cache|-p|--preview)$/.test(word)) i++
    else if (!word.startsWith("-")) endpoint ||= word.split("?")[0].replace(/\/$/, "")
  }
  if (!/^(post|put)$/i.test(method ?? (fields ? "post" : "get"))) return null
  const merge = /(?:^|\/)(?:pulls|merge_requests|pullrequests)\/([^/]+)\/merge$|(?:^|\/)merges$/.exec(endpoint)
  if (merge) return { action: "merge", cwd, target: `pr:${merge[1] ?? "current"}`,
    revision: opaque || argv[0] === "bkt" || !/^[1-9]\d*$/.test(merge[1] ?? "") ? undefined : pinnedSHA(pins) }
  return /(^|\/)(pulls|merge_requests|pullrequests)$/.test(endpoint) ? { action: "pr", cwd } : null
}

function forgeMerge({ argv, cwd }) {
  const flag = argv[0] === "gh" ? "--match-head-commit" : argv[0] === "glab" ? "--sha" : null
  let request
  const pins = []
  for (let i = 3; i < argv.length; i++) {
    const word = argv[i], [key] = word.split("=")
    if (word === "--") { request ??= argv[i + 1]; break }
    if (key === flag) pins.push(word === key ? argv[++i] : word.slice(key.length + 1))
    else if (/^(-[btsSR]|--body|--body-file|--subject|--message|--author-email|--squash-message)$/.test(word)) i++
    else if (!word.startsWith("-")) request ??= word
  }
  return { action: "merge", cwd, target: `pr:${request ?? "current"}`, revision: pinnedSHA(pins) }
}

// Recognized push, PR, merge, publish and deploy commands, each with the
// directory it runs in. `preview` is the configured deploy command's words; a
// command that starts with them deploys, and the engine wants it exact.
const expansion = /[*?[\]{}$`]/
const literalTag = (ref) => ref.startsWith("refs/tags/") && !expansion.test(ref) && !/[\x00-\x20\x7f~^:\\]|\.\.|[.]$/.test(ref)
  && ref.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))

export function shellActions(commands, preview) {
  const actions = []
  for (const given of commands) {
    const command = plain(given)
    const { argv, cwd } = command
    if (harmless(argv)) continue
    const git = gitCommand(command)
    const [, a, b] = argv
    const factory = factoryArgs(argv)
    const api = apiAction(command)
    const forge = argv[0] === "gh" && a === "pr" || argv[0] === "glab" && a === "mr" || argv[0] === "bkt" && a === "pr"
    if (api) actions.push(api)
    else if (git?.verb === "push") {
      const [remote, spec] = git.args
      const refs = spec?.split(":")
      const tag = git.args.length === 2 && remote && !remote.startsWith("-") && !expansion.test(remote)
        && !argv.slice(1, -git.args.length - 1).some((arg) => /^(-c|--config-env)/.test(arg))
        && refs.length <= 2 && refs.every(literalTag)
      actions.push(tag ? { action: "deploy", cwd: git.cwd, ref: refs[0], target: given.argv.join(" ") }
        : { action: "push", cwd: git.cwd })
    }
    else if (git?.verb === "merge" && !git.args.some((x) => /^--(abort|quit|continue)$/.test(x))) {
      const source = git.args.filter((x, i) => !x.startsWith("-") && !/^(-m|-F|-s|-X|--strategy|--message|--file)$/.test(git.args[i - 1] ?? ""))
      actions.push({ action: "merge", cwd: git.cwd, ref: source.at(-1) ?? "@{upstream}" })
    } else if (["publish", "merge"].includes(factory?.[0])) actions.push({ action: "publish", cwd })
    else if (forge && /^(create|new)$/.test(b)) actions.push({ action: "pr", cwd })
    else if (forge && /^(merge|accept)$/.test(b)) actions.push(forgeMerge(command))
    else if (deploys(argv) || preview?.every((word, i) => word === argv[i])) actions.push({ action: "deploy", cwd, ref: "HEAD", target: given.argv.join(" ") })
  }
  return actions
}

// Merge and deploy carry their exact destination and the full commit; the engine
// refuses one whose commit cannot be read without running git.
function subject({ action, cwd, ref, target, revision }) {
  if (!ref) return { action, ...(target !== undefined ? { target: target.slice(0, 512) } : {}), ...(revision ? { revision } : {}) }
  let found
  try { found = gitRef(cwd, ref) } catch {}
  return { action, target: (target ?? (found?.sha ? found.branch : ref)).slice(0, 512), ...(found?.sha ? { revision: found.sha } : {}) }
}

// Whether nothing this command prints can reach the tool output.
const silent = (words) => {
  if (words.captured || words.piped) return true
  const argv = words[0] === "export" ? words.slice(1) : words
  return argv[0] === "cd" || argv.every((word) => /^[A-Za-z_]\w*=/.test(word))
}

const parsed = (line) => { try { return JSON.parse(line) } catch {} }

// The output of a completed command whose `nitm factory` step is the only one that
// can print, so that other text cannot pose as its reply.
function transitionOutput(event, verbs) {
  const output = event?.result?.output
  const command = event?.input?.command
  if (event?.tool !== "shell" || event.status !== "completed" || typeof output?.output !== "string" || typeof command !== "string") return null
  const segments = shellSegments(command)
  const last = segments.pop()
  const args = last && !last.piped && !last.captured ? factoryArgs(unwrap(last)) : null
  if (!verbs.includes(args?.[0]) || args.some((word) => word === "--help" || word === "-h") || !segments.every(silent)) return null
  return { args, output }
}

// Whether a lone transition ended without changing anything: the engine said so,
// or the shell could not start it. A killed or silent one may have worked.
export function failedTransition(event) {
  const { output } = transitionOutput(event, ["transition"]) ?? {}
  if (!Number.isInteger(output?.exitCode) || output.exitCode === 0) return false
  if (output.exitCode === 126 || output.exitCode === 127) return true
  const outcomes = output.output.split("\n").map(parsed).filter((reply) => reply?.schemaVersion === 1).map((reply) => reply.outcome)
  return outcomes.length > 0 && outcomes.every((outcome) => outcome === "refused" || outcome === "failure")
}

// The job named by a completed transition receipt, the only one in the output.
export function receipt(event) {
  const { args, output } = transitionOutput(event, ["transition", "deploy-log"]) ?? {}
  if (output?.exitCode !== 0) return null
  const replies = output.output.split("\n").map(parsed)
    .filter((reply) => reply?.schemaVersion === 1 && reply.job?.id !== undefined && reply.job?.incarnation !== undefined)
  const [reply] = replies
  if (replies.length !== 1 || reply.outcome !== "ok" || !isId(reply.job.id) || !isId(reply.job.incarnation)) return null
  return {
    ...(args[0] === "deploy-log" ? { deployQuestion: true } : {}),
    job: reply.job.id, incarnation: reply.job.incarnation,
    stage: isId(reply.stage) ? reply.stage : undefined,
    next: isId(reply.nextAction?.name) ? reply.nextAction.name : undefined,
    acceptance: reply.acceptance,
    // The question this command published, if it did.
    asked: reply.decision?.status === "pending" && isId(reply.decision.decisionID) ? reply.decision.decisionID : undefined,
  }
}

// ---- gate -----------------------------------------------------------------------

// One engine run: no shell, one JSON object each way, one second, 64 KiB.
// Resolves { code, reply }, or null when there is no clean JSON answer.
export function askEngine({ file, args, cwd, request, spawn = nodeSpawn, timeoutMs = GATE_MS }) {
  return new Promise((resolve) => {
    const input = JSON.stringify(request)
    let child, timer, stopped = false
    const done = (reply) => {
      clearTimeout(timer)
      resolve(reply)
    }
    const kill = () => {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      if (!child) return done(null)
      // Keep the engine copy and its working directory until the child closes.
      timer = setTimeout(() => done(null), 1000)
      try { child.kill("SIGKILL") } catch {}
    }
    try {
      child = spawn(file, args, { cwd, shell: false, stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
      const chunks = []
      let size = 0
      timer = setTimeout(kill, timeoutMs)
      child.on("error", () => done(null))
      child.stdout.on("data", (chunk) => {
        if (stopped) return
        size += chunk.length
        if (size > MAX_BYTES) kill()
        else chunks.push(chunk)
      })
      child.on("close", (code) => {
        if (stopped) return done(null)
        try {
          const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          done(reply?.schemaVersion === 1 ? { code, reply } : null)
        } catch {
          done(null)
        }
      })
      child.stdin.on("error", () => {})
      child.stdin.end(input)
    } catch {
      kill()
    }
  })
}

// Anything but a clean, exact decision is an error.
export async function askGate(options) {
  const failed = { decision: "error" }
  const fits = (request) => Buffer.byteLength(JSON.stringify(request)) <= MAX_BYTES
  // Only Analytics reads the call's ID, so it never makes a request too large.
  const { call, ...bare } = options.request
  if (!fits(bare)) return { decision: "refuse", next: "Split this change: it names too many files to check." }
  const answer = await askEngine({ ...options, request: fits(options.request) ? options.request : bare, args: ["factory", "gate"] })
  if (!answer) return failed
  const { code, reply } = answer
  const binding = options.request.action === "binding" && reply.decision === "allow"
  const keys = Object.keys(reply).every((k) => k === "schemaVersion" || k === "decision" || k === "next" ||
    (binding && (k === "job" || k === "incarnation")))
  const decision = ["allow", "refuse", "unbound"].includes(reply.decision) ? code === 0 : reply.decision === "error" && code !== 0
  const next = reply.next === undefined || (typeof reply.next === "string" && reply.next.length <= 1024)
  return keys && decision && next && (!binding || (isId(reply.job) && isId(reply.incarnation))) ? reply : failed
}

// ---- planning ---------------------------------------------------------------------

// The gate questions of one call, or null, or { denied }. `event` is
// { tool: "write" | "edit" | "patch" | "shell" | "subagent", input, sessionID };
// `baseOf` gives the session's directory and `deployerOf` the deploy agent it runs as.
export function createPlanner({ directory, configDir, baseOf, deployerOf = () => undefined }) {
  async function fileCalls(event) {
    const targets = fileTargets(event.tool, event.input)
    if (!targets.length) return null
    const base = targets.some((target) => !path.isAbsolute(tilde(target))) ? await baseOf(event.sessionID) : directory
    const records = canonical(path.join(configDir, "nitm"))
    const written = targets.map((target) => {
      const file = expand(target, base)
      return { file, real: canonical(file) }
    })
    if (written.some(({ real }) => real === records || under(records, real))) return { denied: "Job, approval and consent records are written only by `nitm factory`." }
    // Both names, so the engine sees a protected link and what it points to.
    const names = written.flatMap(({ file, real }) => [path.join(canonical(path.dirname(file)), path.basename(file)), real])
    const repos = new Map() // directory -> repoOf
    const checkouts = new Map() // root -> its repo and paths
    for (const name of names) {
      const dir = path.dirname(name)
      if (!repos.has(dir)) repos.set(dir, repoOf(dir, true))
      const repo = repos.get(dir)
      const rel = repo && under(repo.root, name)
      if (!rel) continue
      if (!checkouts.has(repo.root)) checkouts.set(repo.root, { repo, paths: new Set() })
      checkouts.get(repo.root).paths.add(rel)
    }
    return { calls: [...checkouts.values()].map(({ repo, paths }) => ({ repo, cwd: repo.root, extra: { action: "write", paths: [...paths] } })) }
  }

  async function shellCalls(event) {
    const source = typeof event.input?.command === "string" ? event.input.command.trim() : ""
    // Parsed once, with directories still relative; ordinary commands stop here.
    const commands = shellCommands(source, ".")
    const denied = forbidden(commands)
    if (denied) return { denied }
    const repo = commands.length ? repoOf(directory, true) : null
    const configured = repo && previewDeploy(repo).deployCommand
    const spaced = (text) => text.replace(/[ \t]+/g, " ").trim()
    // Run as written, the configured command is the deploy, however many steps it
    // has. Only a one-command setting can also be told apart with more arguments.
    const whole = source && typeof configured === "string" && spaced(source) === spaced(configured)
    const preview = typeof configured === "string" ? shellCommands(configured, ".") : []
    const agent = deployerOf(event)
    const recognized = (whole ? [{ action: "deploy", cwd: ".", ref: "HEAD", target: source }]
      : shellActions(commands, preview.length === 1 ? plain(preview[0]).argv : undefined))
      // The launched deploy agent's commands are that deploy.
      .map((action) => agent && action.action === "deploy" ? { ...action, target: `agent:${agent}` } : action)
    if (!recognized.length) return null
    const start = expand(event.input?.workdir ?? ".", await baseOf(event.sessionID))
    const calls = new Map()
    for (const given of recognized) {
      const action = { ...given, cwd: path.resolve(start, given.cwd) }
      const repo = repoOf(action.cwd, true)
      if (!repo) continue
      // A deploy builds the directory it runs in, so the engine is asked there.
      const call = { repo, cwd: action.action === "deploy" ? action.cwd : repo.root, extra: { paths: [], ...subject(action) } }
      calls.set(JSON.stringify(call), call)
    }
    return { calls: [...calls.values()] }
  }

  // Launching the configured deploy agent is the other way to deploy.
  async function launchCalls(event) {
    const agent = event.input?.agent
    const repo = typeof agent === "string" ? repoOf(directory, true) : null
    if (!repo || previewDeploy(repo).deployAgent !== agent) return null
    // The agent works where this session is; the engine wants the main checkout.
    const base = await baseOf(event.sessionID)
    const cwd = repoOf(base)?.common === repo.common ? base : mainOf(repo)
    const extra = { paths: [], ...subject({ action: "deploy", cwd: mainOf(repo), ref: "HEAD", target: `agent:${agent}` }) }
    return { launch: agent, calls: [{ repo, cwd, extra }] }
  }

  return (event) => event.tool === "shell" ? shellCalls(event) : event.tool === "subagent" ? launchCalls(event) : fileCalls(event)
}

// The checkout the command's `nitm factory transition` runs in, or null.
export function transitionRepo(input, base) {
  const from = path.resolve(base, typeof input?.workdir === "string" ? tilde(input.workdir) : ".")
  const ran = shellCommands(input?.command, from).findLast(({ argv }) => ["transition", "deploy-log"].includes(factoryArgs(argv)?.[0]) && !harmless(argv))
  return ran ? repoOf(ran.cwd, true) : null
}
