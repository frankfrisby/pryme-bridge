// ============================================================
// Pryme Bridge — engine detection
// ============================================================
// Answers one question for the Pryme web app: which coding agents can this
// machine actually run right now?
//
// Detection is deliberately "run it and see" rather than "is the file on
// PATH" — a `claude` shim that exists but errors on launch is not a usable
// engine, and reporting it as available would surface as a mystery failure
// halfway through a task instead of an honest "not installed" in the UI.
//
// Results are cached (CACHE_MS) because the Pryme client polls status and
// spawning two processes per poll is wasteful.
// ============================================================

'use strict'

const { execFile, exec } = require('child_process')
const os = require('os')

const CACHE_MS = 60 * 1000
const PROBE_TIMEOUT_MS = 8000

const ENGINES = [
  {
    id: 'claude',
    label: 'Claude Code',
    command: 'claude',
    versionArgs: ['--version'],
    installHint: 'npm install -g @anthropic-ai/claude-code',
  },
  {
    id: 'codex',
    label: 'OpenAI Codex',
    command: 'codex',
    versionArgs: ['--version'],
    installHint: 'npm install -g @openai/codex',
  },
]

// On Windows a bare `claude` is usually claude.cmd, which CreateProcess will
// not execute without a shell — so the probe goes through the shell there.
// Safe because the command line is a hard-coded constant, never user input.
const needsShell = os.platform() === 'win32'

const NEWLINE = String.fromCharCode(10)

// Probe failures arrive as multi-line shell noise; the UI wants one clause.
function firstLine(value) {
  return String(value).split(NEWLINE).map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' — ').slice(0, 160)
}

function probe(engine) {
  return new Promise((resolve) => {
    const opts = { timeout: PROBE_TIMEOUT_MS, windowsHide: true }
    // Node deprecates execFile(args, {shell:true}) because args are concatenated
    // unescaped. Here the argv is a hard-coded constant, but we still take the
    // non-deprecated path: build the string ourselves and use exec().
    const run = needsShell
      ? (cb) => exec([engine.command, ...engine.versionArgs].join(' '), opts, cb)
      : (cb) => execFile(engine.command, engine.versionArgs, opts, cb)
    run(
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            id: engine.id,
            label: engine.label,
            available: false,
            version: null,
            installHint: engine.installHint,
            reason: err.code === 'ENOENT' ? 'not found on PATH' : firstLine(err.message || err),
          })
          return
        }
        const raw = `${stdout || ''}${stderr || ''}`.trim()
        // CLIs print things like "1.2.3 (Claude Code)" — take the first token
        // that looks like a version, fall back to the whole first line.
        const match = raw.match(/\d+\.\d+\.\d+[\w.-]*/)
        resolve({
          id: engine.id,
          label: engine.label,
          available: true,
          version: match ? match[0] : raw.split('\n')[0].slice(0, 60) || 'unknown',
          installHint: engine.installHint,
          reason: null,
        })
      }
    )
  })
}

let cache = { at: 0, engines: null }

async function detectEngines({ force = false } = {}) {
  if (!force && cache.engines && Date.now() - cache.at < CACHE_MS) return cache.engines
  const engines = await Promise.all(ENGINES.map(probe))
  cache = { at: Date.now(), engines }
  return engines
}

async function isAvailable(id) {
  const engines = await detectEngines()
  return engines.some((e) => e.id === id && e.available)
}

module.exports = { detectEngines, isAvailable, ENGINES, needsShell }
