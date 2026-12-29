// Interception for the v7 OpenCode plugin: what a tool call touches, which job
// the session is bound to, and the one `nitm factory gate` question. Policy is
// the engine's; this file only decides what to ask. Recognition is limited to
// edit/write/patch paths and plain shell commands: opaque scripts and aliases
// are not covered.

import { spawn as nodeSpawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import path from "node:path"

const MAX_BYTES = 64 * 1024
const GATE_MS = 1000
const LOOKUP_MS = 500 // a lookup and its one retry fit in a second
const missing = (error) => error.code === "ENOENT" || error.code === "ENOTDIR"
class Unreadable extends Error {
  constructor(subject) { super(`nitm: ${subject} could not be read, so this step was not run. Restore access and try it again.`) }
}
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// RegExp.test turns a missing value into "undefined", which matches.
const isId = (value) => typeof value === "string" && ID.test(value)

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

const tilde = (file) => file === "~" || file.startsWith("~/") ? homedir() + file.slice(1) : file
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
const short = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32)
const recordOf = (repo, configDir, sessionID) => path.join(`${storeOf(repo, configDir)}.delivery`, "bound", short(sessionID))

// ---- evidence ---------------------------------------------------------------

// A transition leaves a marker on disk before it runs. It goes once the engine
// has answered for the switch or the transition visibly failed, so one that is
// left says that the session may have a job nobody reported.
const pendingDir = (repo, configDir, sessionID) =>
  path.join(configDir, "nitm", "pending", path.basename(storeOf(repo, configDir)), short(sessionID))
export const markerOf = (sessionID, callID) => short(`${sessionID}\n${callID}`)
const isMarker = (name) => typeof name === "string" && /^[0-9a-f]{32}$/.test(name)

export function writeMarker(repo, configDir, sessionID, name, value) {
  const dir = pendingDir(repo, configDir, sessionID)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = path.join(dir, `.${randomBytes(8).toString("hex")}`)
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 })
    renameSync(temporary, path.join(dir, name))
  } finally { rmSync(temporary, { force: true }) }
}

// The session's markers as { name, value }; a damaged one has the value {}.
export function readMarkers(repo, configDir, sessionID) {
  const dir = pendingDir(repo, configDir, sessionID)
  let names
  try { names = readdirSync(dir) } catch (error) { if (missing(error)) return []; throw error }
  return names.filter(isMarker).map((name) => {
    try {
      const value = JSON.parse(readFileSync(path.join(dir, name), "utf8"))
      return { name, value: value && typeof value === "object" ? value : {} }
    } catch { return { name, value: {} } }
  })
}

export const removeMarker = (repo, configDir, sessionID, name) => {
  if (isMarker(name)) rmSync(path.join(pendingDir(repo, configDir, sessionID), name), { force: true })
}

// The engine answered for a switch that began at `last`. When the session is on
// that job, every transition begun no later is settled too: its own report could
// only be an older one now.
export function settleMarkers(repo, configDir, sessionID, { name, last, bound }) {
  removeMarker(repo, configDir, sessionID, name)
  if (!bound) return
  for (const marker of readMarkers(repo, configDir, sessionID)) {
    if (!(marker.value.number > last)) removeMarker(repo, configDir, sessionID, marker.name)
  }
}

// Whether the disk says this session may have a job in this repository. Throws
// when that cannot be read.
export function onDisk(repo, configDir, sessionID) {
  try { lstatSync(recordOf(repo, configDir, sessionID)); return true } catch (error) { if (!missing(error)) throw error }
  return readMarkers(repo, configDir, sessionID).length > 0
}

// The same for a checkout whose repository cannot be told: any repository counts.
export function onDiskAnywhere(configDir, sessionID) {
  const names = (dir) => { try { return readdirSync(dir) } catch (error) { if (missing(error)) return []; throw error } }
  const has = (file) => { try { lstatSync(file); return true } catch (error) { if (missing(error)) return false; throw error } }
  const factory = path.join(configDir, "nitm", "factory"), pending = path.join(configDir, "nitm", "pending")
  return names(factory).some((name) => name.endsWith(".delivery") && has(path.join(factory, name, "bound", short(sessionID)))) ||
    names(pending).some((name) => names(path.join(pending, name, short(sessionID))).some(isMarker))
}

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

// The checkout the command's `nitm factory transition` runs in, or null.
export function transitionRepo(input, base) {
  const from = path.resolve(base, typeof input?.workdir === "string" ? tilde(input.workdir) : ".")
  const ran = shellCommands(input?.command, from).findLast(({ argv }) => ["transition", "deploy-log"].includes(factoryArgs(argv)?.[0]) && !harmless(argv))
  return ran ? repoOf(ran.cwd, true) : null
}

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
          switches.delete(olderKey)
        }
        for (const id of blocked) await remove(`${blockedPrefix}${id}`)
      }
      await remove(key)
      switches.delete(key)
      const repo = repoOf(intent.cwd)
      if (repo) {
        if (change.said === "ok") records.add(recordOf(repo, configDir, sessionID))
        try { settleMarkers(repo, configDir, sessionID, { name: intent.marker, last: receipt.last, bound: change.said === "ok" }) } catch {} // it only asks again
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
    // Whether the session itself may have a job in this repository, or in any when
    // that cannot be told; undefined when the disk could not be read. A failure
    // is never evidence.
    evidence(sessionID, repo) {
      const held = [...switches].some(([key, { intent }]) => journalSession(key) === sessionID && (!repo || repoOf(intent.cwd)?.common === repo.common))
      if (held || (repo ? records.has(recordOf(repo, configDir, sessionID)) : [...records].some((file) => path.basename(file) === short(sessionID)))) return true
      try {
        const found = repo ? onDisk(repo, configDir, sessionID) : onDiskAnywhere(configDir, sessionID)
        if (found && repo) try { lstatSync(recordOf(repo, configDir, sessionID)); records.add(recordOf(repo, configDir, sessionID)) } catch {}
        return found
      } catch { return undefined }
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
      if (!repo || !this.evidence(sessionID, repo)) return null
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
    clear() { for (const state of [infos, parents, hints, misses, records, numbers, switches, unsavedQuestions]) state.clear() },
  }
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
      if ((await line(parent)).ids.some((id) => sessions.evidence(id, repo))) return true
    }
    return false
  }
  async function mayHaveJob(sessionID, repo) {
    const { ids, complete } = await line(sessionID)
    const found = ids.map((id) => sessions.evidence(id, repo))
    if (found.includes(true) || (!complete && await orphaned(repo))) return true
    if (!complete || found.includes(undefined)) unsure(sessionID)
    return false
  }
  // Asks about the session, then about each parent, until one is bound.
  async function check(sessionID, call, callID) {
    let id = sessionID
    for (let depth = 0; depth < 8 && typeof id === "string"; depth++) {
      const receipt = await sessions.couldBeBound(id, call.repo)
      if (receipt === false) throw refusal(SWITCH_WAIT)
      if (receipt?.damaged) throw refusal(damageMessage(id))
      if (receipt && await gate(id, receipt, call, callID)) return
      if (!receipt && sessions.evidence(id, call.repo) === undefined) unsure(sessionID)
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
    try { writeMarker(repo, configDir, event.sessionID, marker, { number: reply.number }) } catch {
      throw refusal("The start of this transition could not be saved, so the transition was not run. Make the nitm folder in the user's configuration directory writable and try it again.")
    }
    sessions.began(event, reply.number, repo, prepared.blocked, marker)
  }
  async function baseOf(sessionID) {
    const found = await sessions.info(sessionID)
    if (found) return found.location.directory
    if (await mayHaveJob(sessionID, repoOf(directory, true))) throw new Unreadable("The session directory")
    return directory
  }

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
    const agent = deployers.get(event.sessionID)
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
    // A continued child keeps nothing from an earlier launch.
    deployers.delete(event.input?.sessionID)
    const agent = event.input?.agent
    const repo = typeof agent === "string" ? repoOf(directory, true) : null
    if (!repo || previewDeploy(repo).deployAgent !== agent) return null
    // The agent works where this session is; the engine wants the main checkout.
    const base = await baseOf(event.sessionID)
    const cwd = repoOf(base)?.common === repo.common ? base : mainOf(repo)
    const extra = { paths: [], ...subject({ action: "deploy", cwd: mainOf(repo), ref: "HEAD", target: `agent:${agent}` }) }
    return { launch: agent, calls: [{ repo, cwd, extra }] }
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
      for (const [key, parent] of running) if (parent === sessionID) running.delete(key)
    },
    async before(event) {
      const tool = event?.tool
      if (tool !== "edit" && tool !== "write" && tool !== "patch" && tool !== "shell" && tool !== "subagent") return
      let plan
      try {
        plan = await (tool === "shell" ? shellCalls(event) : tool === "subagent" ? launchCalls(event) : fileCalls(event))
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
