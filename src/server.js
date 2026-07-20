// ============================================================
// Pryme Bridge — WebSocket + status server
// ============================================================
// One HTTP server on 127.0.0.1:9876 doing two things:
//
//   GET  /            a plain status page (this is the "is it running?" UI)
//   GET  /health      unauthenticated liveness JSON — the Pryme web app uses it
//                     to show connected/disconnected without opening a socket
//   WS   /            the task channel
//
// Bound to loopback only. Nothing on the network can reach it; the threat model
// is other software (and other browser tabs) on the same machine, which is why
// origin validation and JWT validation both apply even though "it's localhost".
//
// PROTOCOL (client -> bridge), every message JSON, every task message signed:
//   { type: 'status',  token }
//   { type: 'task',    token, id, engine: 'claude'|'codex', prompt, cwd, ... }
//   { type: 'cancel',  token, id }
//   { type: 'ping' }
//
// PROTOCOL (bridge -> client):
//   { type: 'ready',     bridgeVersion, engines, roots, signedIn }
//   { type: 'status',    engines, roots, signedIn }
//   { type: 'started',   id, engine }
//   { type: 'progress',  id, event }      one per streamed engine event
//   { type: 'completed', id, result, costUsd, sessionId, durationMs }
//   { type: 'error',     id?, error, code }
//   { type: 'pong' }
// ============================================================

'use strict'

const http = require('http')
const path = require('path')
const fs = require('fs')
const { WebSocketServer } = require('ws')

const config = require('./config')
const auth = require('./auth')
const { detectEngines } = require('./detect')
const claudeEngine = require('./engines/claude')
const codexEngine = require('./engines/codex')

const VERSION = '0.1.0'

const ENGINE_IMPLS = { claude: claudeEngine, codex: codexEngine }

// Rate limits. Deliberately tight — a coding agent run is an expensive, side
// effecting operation, not an API read.
const RATE_WINDOW_MS = 60 * 1000
const MAX_TASKS_PER_WINDOW = 10
const MAX_CONCURRENT_TASKS = 2
const MAX_MESSAGE_BYTES = 256 * 1024
const MAX_PROMPT_CHARS = 100 * 1000

function originAllowed(origin) {
  if (!origin) return false
  if (config.ALLOWED_ORIGINS.includes(origin)) return true
  return config.ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin))
}

// Working-directory isolation. A task may only run inside a directory the user
// explicitly granted. realpath first, so `granted/../../etc` and a symlink
// pointing out of the root are both caught — comparing the raw strings would
// not catch either.
function resolveCwd(requested) {
  const roots = config.load().allowedRoots
  if (!roots.length) {
    const err = new Error('No working directories have been granted. Run: pryme-bridge allow <dir>')
    err.code = 'NO_ROOTS'
    throw err
  }
  const target = requested ? path.resolve(requested) : roots[0]
  let real
  try {
    real = fs.realpathSync(target)
  } catch {
    const err = new Error(`Directory does not exist: ${target}`)
    err.code = 'BAD_CWD'
    throw err
  }
  const inside = roots.some((root) => real === root || real.startsWith(root + path.sep))
  if (!inside) {
    const err = new Error(`Directory is outside every granted root: ${real}`)
    err.code = 'FORBIDDEN_CWD'
    throw err
  }
  return real
}

async function snapshot() {
  const engines = await detectEngines()
  const cfg = config.load()
  const session = auth.sessionSummary()
  return {
    bridgeVersion: VERSION,
    engines,
    roots: cfg.allowedRoots,
    signedIn: session.signedIn,
    account: session.signedIn ? { email: session.email, name: session.name, expiresAt: session.expiresAt } : null,
  }
}

// ---------- per-connection state ----------

class Client {
  constructor(ws, origin) {
    this.ws = ws
    this.origin = origin
    this.taskTimes = []
    this.running = new Map() // taskId -> AbortController
  }

  send(msg) {
    if (this.ws.readyState === this.ws.OPEN) {
      try {
        this.ws.send(JSON.stringify(msg))
      } catch {
        /* socket died mid-send; the close handler cleans up */
      }
    }
  }

  // Sliding-window limiter. Returns null when allowed, an error string when not.
  rateLimit() {
    const now = Date.now()
    this.taskTimes = this.taskTimes.filter((t) => now - t < RATE_WINDOW_MS)
    if (this.taskTimes.length >= MAX_TASKS_PER_WINDOW) {
      return `Rate limit: max ${MAX_TASKS_PER_WINDOW} tasks per minute`
    }
    if (this.running.size >= MAX_CONCURRENT_TASKS) {
      return `Too many tasks in flight (max ${MAX_CONCURRENT_TASKS})`
    }
    this.taskTimes.push(now)
    return null
  }

  cancelAll() {
    for (const controller of this.running.values()) {
      try {
        controller.abort()
      } catch {
        /* nothing to abort */
      }
    }
    this.running.clear()
  }
}

// ---------- task handling ----------

function validateTask(msg) {
  const errors = []
  if (!msg.id || typeof msg.id !== 'string') errors.push('task id is required')
  if (!ENGINE_IMPLS[msg.engine]) errors.push(`unknown engine: ${msg.engine}`)
  if (typeof msg.prompt !== 'string' || !msg.prompt.trim()) errors.push('prompt is required')
  if (typeof msg.prompt === 'string' && msg.prompt.length > MAX_PROMPT_CHARS) {
    errors.push(`prompt exceeds ${MAX_PROMPT_CHARS} characters`)
  }
  return errors
}

async function handleTask(client, msg, identity) {
  const errors = validateTask(msg)
  if (errors.length) {
    client.send({ type: 'error', id: msg.id, code: 'BAD_REQUEST', error: errors.join('; ') })
    return
  }

  const engines = await detectEngines()
  const engineInfo = engines.find((e) => e.id === msg.engine)
  if (!engineInfo?.available) {
    client.send({
      type: 'error',
      id: msg.id,
      code: 'ENGINE_UNAVAILABLE',
      error: `${msg.engine} is not installed on this machine. Install it with: ${engineInfo?.installHint || 'see docs'}`,
    })
    return
  }

  let cwd
  try {
    cwd = resolveCwd(msg.cwd)
  } catch (err) {
    client.send({ type: 'error', id: msg.id, code: err.code || 'BAD_CWD', error: err.message })
    return
  }

  const limited = client.rateLimit()
  if (limited) {
    client.send({ type: 'error', id: msg.id, code: 'RATE_LIMITED', error: limited })
    return
  }

  const controller = new AbortController()
  client.running.set(msg.id, controller)
  const startedAt = Date.now()
  client.send({ type: 'started', id: msg.id, engine: msg.engine, cwd })
  console.log(`[task ${msg.id}] ${msg.engine} in ${cwd} (${identity.email || identity.sub})`)

  const task = {
    prompt: msg.prompt,
    cwd,
    model: msg.model,
    maxTurns: msg.maxTurns,
    allowedTools: msg.allowedTools,
    resume: msg.resume,
    mode: msg.mode,
    sandbox: msg.sandbox,
    timeoutMs: msg.timeoutMs,
  }

  try {
    const out = await ENGINE_IMPLS[msg.engine].run(task, {
      signal: controller.signal,
      onEvent: (event) => client.send({ type: 'progress', id: msg.id, event }),
    })
    client.send({
      type: 'completed',
      id: msg.id,
      result: out.result,
      costUsd: out.costUsd ?? null,
      sessionId: out.sessionId ?? null,
      durationMs: Date.now() - startedAt,
    })
    console.log(`[task ${msg.id}] done in ${Date.now() - startedAt}ms`)
  } catch (err) {
    const cancelled = /cancelled/i.test(err.message)
    client.send({
      type: 'error',
      id: msg.id,
      code: cancelled ? 'CANCELLED' : 'ENGINE_ERROR',
      error: err.message,
    })
    console.log(`[task ${msg.id}] ${cancelled ? 'cancelled' : 'failed'}: ${err.message}`)
  } finally {
    client.running.delete(msg.id)
  }
}

// ---------- HTTP + WS wiring ----------

function statusHtml(snap) {
  const rows = snap.engines
    .map(
      (e) =>
        `<tr><td>${e.label}</td><td class="${e.available ? 'ok' : 'no'}">${
          e.available ? `available · v${e.version}` : `not found — ${e.reason || 'not installed'}`
        }</td></tr>`
    )
    .join('')
  const roots = snap.roots.length
    ? snap.roots.map((r) => `<li><code>${r}</code></li>`).join('')
    : '<li class="no">none granted — run <code>pryme-bridge allow &lt;dir&gt;</code></li>'
  return `<!doctype html><meta charset="utf-8"><title>Pryme Bridge</title>
<style>
 body{font:14px/1.6 -apple-system,Segoe UI,system-ui,sans-serif;background:#0b0b0d;color:#e8e8ea;margin:0;padding:40px}
 .wrap{max-width:640px;margin:0 auto}
 h1{font-size:20px;margin:0 0 4px}
 .sub{color:#8a8a94;margin:0 0 28px}
 .card{background:#151518;border:1px solid #26262c;border-radius:14px;padding:18px 20px;margin-bottom:16px}
 h2{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#8a8a94;margin:0 0 10px}
 table{width:100%;border-collapse:collapse} td{padding:4px 0}
 .ok{color:#3fd07f} .no{color:#ff6b6b}
 ul{margin:0;padding-left:18px} code{color:#c9c9d1}
 .pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px}
 .pill.on{background:#12331f;color:#3fd07f} .pill.off{background:#331414;color:#ff6b6b}
</style>
<div class="wrap">
 <h1>Pryme Bridge</h1>
 <p class="sub">v${snap.bridgeVersion} · listening on 127.0.0.1:${config.PORT}</p>
 <div class="card"><h2>Pryme account</h2>
  <span class="pill ${snap.signedIn ? 'on' : 'off'}">${snap.signedIn ? 'Connected' : 'Disconnected'}</span>
  ${snap.account ? `<p style="margin:10px 0 0">${snap.account.email || ''}</p>` : '<p style="margin:10px 0 0">Run <code>pryme-bridge login</code> to connect.</p>'}
 </div>
 <div class="card"><h2>Engines</h2><table>${rows}</table></div>
 <div class="card"><h2>Granted working directories</h2><ul>${roots}</ul></div>
</div>`
}

function start({ port = config.PORT } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`)
    if (url.pathname === '/health') {
      // Unauthenticated on purpose, and deliberately thin: it answers "is the
      // bridge running" and nothing else. No paths, no account, no engine
      // detail — that all requires a validated token over the socket.
      const origin = req.headers.origin
      if (originAllowed(origin)) res.setHeader('Access-Control-Allow-Origin', origin)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, service: 'pryme-bridge', version: VERSION }))
      return
    }
    if (url.pathname === '/') {
      const snap = await snapshot()
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(statusHtml(snap))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
  })

  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: ({ origin, req }, done) => {
      if (originAllowed(origin)) return done(true)
      console.warn(`[ws] rejected connection from origin: ${origin || '(none)'} ${req.socket.remoteAddress}`)
      return done(false, 403, 'Origin not allowed')
    },
  })

  wss.on('connection', (ws, req) => {
    const client = new Client(ws, req.headers.origin)
    console.log(`[ws] connected from ${client.origin}`)

    // Register the message listener SYNCHRONOUSLY, before any await. Building
    // the ready snapshot probes both engines, which can take seconds on a cold
    // start; awaiting it first means anything the client sends on open is
    // emitted with no listener attached and silently dropped — the task just
    // never happens.
    ws.on('message', async (data) => {
      let msg
      try {
        msg = JSON.parse(data.toString())
      } catch {
        client.send({ type: 'error', code: 'BAD_JSON', error: 'Message was not valid JSON' })
        return
      }

      if (msg.type === 'ping') {
        client.send({ type: 'pong' })
        return
      }

      // Everything past this point needs a valid Pryme token — including a
      // plain status read, because the engine list and granted paths describe
      // the user's machine.
      let identity
      try {
        identity = await auth.validate(msg.token)
      } catch (err) {
        client.send({ type: 'error', id: msg.id, code: 'UNAUTHORIZED', error: err.message })
        return
      }

      if (msg.type === 'status') {
        client.send({ type: 'status', ...(await snapshot()) })
        return
      }
      if (msg.type === 'cancel') {
        const controller = client.running.get(msg.id)
        if (controller) controller.abort()
        else client.send({ type: 'error', id: msg.id, code: 'NOT_RUNNING', error: 'No such task in flight' })
        return
      }
      if (msg.type === 'task') {
        await handleTask(client, msg, identity)
        return
      }
      client.send({ type: 'error', code: 'BAD_REQUEST', error: `Unknown message type: ${msg.type}` })
    })

    // Now the greeting, which the client can safely receive at any point.
    snapshot().then(
      (snap) => client.send({ type: 'ready', ...snap }),
      (err) => client.send({ type: 'error', code: 'STATUS_FAILED', error: err.message })
    )

    ws.on('close', () => {
      // A disconnected tab cannot read results, so leaving its agents running
      // would just burn tokens and mutate files nobody is watching.
      client.cancelAll()
      console.log('[ws] disconnected')
    })
    ws.on('error', (err) => console.warn('[ws] socket error:', err.message))
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(port, '127.0.0.1', () => resolve({ server, wss, port }))
  })
}

module.exports = { start, snapshot, resolveCwd, originAllowed, VERSION }
