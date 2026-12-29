// Finds the engine the installer keeps for this user. Claude Code gets only the
// plugin folder, so there is no packaged engine to use. The project supplies one
// thing, its toolkit version: never a path or a command, and PATH isn't searched.

import { createHash } from "node:crypto"
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { userInfo } from "node:os"
import path from "node:path"
import { mainOf, repoOf } from "./recognition.mjs"

const { toolkitRecord } = createRequire(import.meta.url)("./strict-json.js")
const OS = { linux: "linux", darwin: "darwin", win32: "windows" }
const ARCH = { x64: "amd64", arm64: "arm64" }
const VERSION = /^\d+\.\d+\.\d+[0-9A-Za-z.+-]{0,48}$/

// A small ordinary file, never through a link.
function small(file, limit = 1 << 20) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit) throw new Error("not a small file")
    return readFileSync(fd, "utf8")
  } finally { closeSync(fd) }
}
const attempt = (work) => { try { return work() } catch { return undefined } }

// The toolkit version this project records, and whether it uses the global install.
export function projectToolkit(directory, home) {
  const repo = repoOf(directory)
  const places = []
  for (let dir = path.resolve(directory); ; dir = path.dirname(dir)) {
    places.push(dir)
    if (!repo || attempt(() => lstatSync(path.join(dir, ".git"))) || path.dirname(dir) === dir) break
  }
  if (repo) places.push(mainOf(repo))
  const first = (read) => { for (const dir of places) { const found = attempt(() => read(dir)); if (found) return found } }
  const installed = first((dir) => small(path.join(dir, ".toolkit-version"), 256).trim())
  const mode = first((dir) => toolkitRecord(small(path.join(dir, ".nitm", "toolkit.json"))).mode)
  const shared = attempt(() => JSON.parse(small(path.join(home, ".local", "state", "nitm-ai-assisted-dev-toolkit", "state.json"), 64 << 20)).version)
  const global = Boolean(shared) && (mode === "global" || !installed)
  const version = global ? shared : installed
  return { global, version: typeof version === "string" && VERSION.test(version) ? version : undefined }
}

// Every folder from the home down has to be this user's own, and no link.
function trusted(home, file, platform) {
  const uid = process.getuid?.()
  let current = home
  const parts = path.relative(home, file).split(path.sep)
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part)
    const stat = lstatSync(current), leaf = index === parts.length - 1
    if (stat.isSymbolicLink() || (leaf ? !stat.isFile() : !stat.isDirectory()) || (uid !== undefined && stat.uid !== uid) ||
        (platform !== "win32" && ((stat.mode & 0o022) || (leaf && !(stat.mode & 0o100))))) return false
  }
  return true
}

// The verified engine's path, or undefined. `home` is the account's home folder:
// a project's settings can change HOME for what Claude Code runs.
export function findEngine({ directory, home = userInfo().homedir, platform = process.platform, arch = process.arch }) {
  const { global, version } = projectToolkit(directory, home)
  if (!version || !OS[platform] || !ARCH[arch]) return undefined
  const root = path.join(home, ...(global ? [".config", "opencode", "nitm", "engines"] : [".nitm", "engines"]), version, `${OS[platform]}-${ARCH[arch]}`)
  const name = platform === "win32" ? "nitm.exe" : "nitm"
  const found = (attempt(() => readdirSync(root)) ?? []).filter((sum) => /^[0-9a-f]{64}$/.test(sum))
    .map((sum) => ({ sum, file: path.join(root, sum, name), at: attempt(() => lstatSync(path.join(root, sum, name)).mtimeMs) }))
    .filter(({ at }) => at !== undefined).sort((a, b) => b.at - a.at)
  return found.find(({ sum, file }) => attempt(() => trusted(home, file, platform) &&
    createHash("sha256").update(readFileSync(file)).digest("hex") === sum))?.file
}
