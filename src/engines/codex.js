// ============================================================
// Pryme Bridge — OpenAI Codex engine
// ============================================================
// Codex exposes two headless surfaces and the bridge speaks both:
//
//   MODE "exec" (default)
//     codex exec --json -            (the trailing `-` reads the prompt from
//     stdin, which is how the prompt stays off the command line)
//     One-shot, newline-delimited JSON events on stdout — the same contract
//     shape as `claude -p`, so both engines stream identically to Pryme.
//
//   MODE "app-server"
//     codex app-server
//     A long-lived JSON-RPC 2.0 peer over stdio. Richer (it supports
//     interactive turns) but a faster-moving surface, so exec is the default
//     and app-server is opt-in per task ({ mode: 'app-server' }).
//
// UNVERIFIED LOCALLY: Codex was not installed on the machine this was built on,
// so unlike the Claude path neither mode here has been exercised against a real
// binary. Both surface CLI errors verbatim rather than swallowing them, which
// is what makes a protocol drift diagnosable from Pryme.
// ============================================================

'use strict'

const { spawn } = require('child_process')
const { runCli, buildArgv } = require('./spawnCli')

const COMMAND = 'codex'
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TIMEOUT_MS = 30 * 60 * 1000

// Codex sandbox modes. An allow-list, not a pattern: this value decides how
// much of the disk the agent may write to.
const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access']

function timeoutFor(task) {
  return Math.min(task.timeoutMs || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
}

// ---------- MODE: exec ----------

function runExec(task, { onEvent, signal }) {
  if (task.sandbox && !SANDBOX_MODES.includes(task.sandbox)) {
    return Promise.reject(new Error(`Unknown sandbox mode: ${task.sandbox}`))
  }

  const argv = buildArgv(
    COMMAND,
    ['exec', '--json'],
    [
      { flag: '--model', value: task.model, name: 'model' },
      { flag: '--sandbox', value: task.sandbox, name: 'sandbox mode' },
    ]
  )
  argv.push('-') // read the prompt from stdin

  let result = null

  return runCli({
    argv,
    cwd: task.cwd,
    prompt: task.prompt,
    label: 'Codex',
    timeoutMs: timeoutFor(task),
    signal,
    onLine: (line) => {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        onEvent?.({ type: 'raw', text: line })
        return
      }
      // Codex labels its terminal message differently across versions; keep the
      // last message-ish payload rather than pinning one field name.
      const text = event.text ?? event.message ?? event.last_agent_message ?? null
      if (typeof text === 'string' && text) result = text
      onEvent?.(event)
    },
    onStderr: (text) => onEvent?.({ type: 'stderr', text }),
  }).then(({ exitCode }) => ({ ok: true, result, exitCode }))
}

// ---------- MODE: app-server (JSON-RPC 2.0 over stdio) ----------
//
// One process per task. Multiplexing one long-lived server would be more
// efficient, but then one task could observe another's conversation state; a
// process per task keeps the isolation boundary obvious.
//
// This mode drives stdin as a live channel rather than writing a prompt once,
// so it spawns directly instead of going through runCli.

function runAppServer(task, { onEvent, signal }) {
  const timeoutMs = timeoutFor(task)

  return new Promise((resolve, reject) => {
    let child
    try {
      // Constant command line, no interpolation; shell:true for the Windows
      // .cmd shim (see spawnCli.js).
      child = spawn(`${COMMAND} app-server`, {
        cwd: task.cwd,
        shell: true,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      reject(new Error(`could not start Codex app-server: ${err.message}`))
      return
    }

    let settled = false
    let nextId = 1
    let stderrTail = ''
    let streamed = null
    let buf = ''
    const pending = new Map()

    const timer = setTimeout(() => {
      finish(new Error(`Codex timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)

    function onAbort() {
      finish(new Error('cancelled'))
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    function finish(err, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      if (err) reject(err)
      else resolve(value)
    }

    function call(method, params) {
      const id = nextId++
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          onEvent?.({ type: 'raw', text: line })
          continue
        }
        // A response to one of our calls…
        if (msg.id != null && pending.has(msg.id)) {
          const slot = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.error) slot.reject(new Error(msg.error.message || 'Codex RPC error'))
          else slot.resolve(msg.result)
          continue
        }
        // …otherwise a server-initiated notification: that is the stream.
        onEvent?.({ type: msg.method || 'notification', ...(msg.params || {}) })
        const text = msg.params?.message ?? msg.params?.text ?? null
        if (typeof text === 'string' && text) streamed = text
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000)
      onEvent?.({ type: 'stderr', text: String(chunk) })
    })

    child.on('error', (err) => finish(new Error(`Codex failed to launch: ${err.message}`)))
    child.on('close', (code) => {
      if (code === 0) finish(null, { ok: true, result: streamed, exitCode: 0 })
      else finish(new Error(stderrTail.trim() || `Codex app-server exited with code ${code}`))
    })

    // Handshake, then one turn.
    ;(async () => {
      try {
        await call('initialize', {
          clientInfo: { name: 'pryme-bridge', title: 'Pryme Bridge', version: '0.1.0' },
        })
        const conv = await call('newConversation', { cwd: task.cwd, model: task.model || undefined })
        const conversationId = conv?.conversationId || conv?.conversation_id || conv?.id
        const turn = await call('sendUserTurn', {
          conversationId,
          items: [{ type: 'text', text: task.prompt }],
        })
        const text = turn?.message ?? turn?.text ?? streamed
        finish(null, { ok: true, result: typeof text === 'string' ? text : streamed, exitCode: 0 })
      } catch (err) {
        finish(err)
      }
    })()
  })
}

function run(task, opts = {}) {
  return task.mode === 'app-server' ? runAppServer(task, opts) : runExec(task, opts)
}

module.exports = { run, runExec, runAppServer, COMMAND, DEFAULT_TIMEOUT_MS }
