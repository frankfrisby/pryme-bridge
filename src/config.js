// ============================================================
// Pryme Bridge — configuration + persistent state
// ============================================================
// The bridge is a downloadable single-file executable, so it has no .env and
// no install step. Everything it needs lives in ONE JSON file under the user's
// home directory:
//
//   ~/.pryme-bridge/config.json
//     { token, tokenIssuedAt, prymeUrl, allowedRoots: [...] }
//
// The file holds a signed Pryme JWT, so it is written with 0600 permissions
// (best-effort on Windows, where mode bits are advisory).
// ============================================================

'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')

const DEFAULT_PRYME_URL = 'https://pryme-app.vercel.app'

// The WebSocket + status port. Fixed (not random) because the Pryme web client
// has to know where to look without any pairing step.
const PORT = 9876

// Origins allowed to open a WebSocket to the bridge. Anything not on this list
// is rejected before the connection is upgraded — this is the primary defence
// against a random tab on the internet driving the user's Claude Code.
const ALLOWED_ORIGINS = [
  // Production today. pryme.app is listed ahead of a custom domain existing so
  // the bridge keeps working the day DNS is cut over, without a re-download.
  'https://pryme-app.vercel.app',
  'https://pryme.app',
  'https://www.pryme.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]

// Vercel preview + branch deployments of THIS project. Matched by pattern
// because the deployment hash changes on every push. The `-prymebackbone`
// suffix is the team scope: without it the pattern would also match any other
// team's project that happened to be called pryme-app.
const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/pryme-[a-z0-9]+-prymebackbone\.vercel\.app$/i,
  /^https:\/\/pryme-app-[a-z0-9-]+-prymebackbone\.vercel\.app$/i,
]

function configDir() {
  return path.join(os.homedir(), '.pryme-bridge')
}

function configPath() {
  return path.join(configDir(), 'config.json')
}

function defaults() {
  return {
    token: null,
    tokenIssuedAt: null,
    prymeUrl: process.env.PRYME_URL || DEFAULT_PRYME_URL,
    // Empty by default: the bridge can run tasks in NO directory until the user
    // explicitly grants one. Fail-closed beats a convenient default of $HOME.
    allowedRoots: [],
  }
}

let cache = null

function load() {
  if (cache) return cache
  const base = defaults()
  try {
    const raw = fs.readFileSync(configPath(), 'utf8')
    const parsed = JSON.parse(raw)
    cache = { ...base, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
  } catch {
    cache = base
  }
  // An env override always wins — makes `PRYME_URL=http://localhost:3000` work
  // for development without editing the saved config.
  if (process.env.PRYME_URL) cache.prymeUrl = process.env.PRYME_URL
  if (!Array.isArray(cache.allowedRoots)) cache.allowedRoots = []
  return cache
}

function save(patch = {}) {
  const next = { ...load(), ...patch }
  cache = next
  try {
    fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 })
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2), { mode: 0o600 })
  } catch (err) {
    console.error('[config] could not persist config:', err.message)
  }
  return next
}

// Grant a working directory. Stored resolved + real-pathed so the symlink
// escape check in server.js compares like with like.
function allowRoot(dir) {
  const resolved = path.resolve(dir)
  let real = resolved
  try {
    real = fs.realpathSync(resolved)
  } catch {
    throw new Error(`Directory does not exist: ${resolved}`)
  }
  const roots = load().allowedRoots.slice()
  if (!roots.includes(real)) roots.push(real)
  save({ allowedRoots: roots })
  return real
}

function revokeRoot(dir) {
  const resolved = path.resolve(dir)
  const roots = load().allowedRoots.filter((r) => r !== resolved)
  save({ allowedRoots: roots })
}

module.exports = {
  PORT,
  ALLOWED_ORIGINS,
  ALLOWED_ORIGIN_PATTERNS,
  DEFAULT_PRYME_URL,
  configPath,
  configDir,
  load,
  save,
  allowRoot,
  revokeRoot,
}
