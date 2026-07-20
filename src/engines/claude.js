// ============================================================
// Pryme Bridge — Claude Code engine
// ============================================================
// Drives the Claude Code CLI in headless mode:
//
//   claude -p --output-format stream-json --verbose      (prompt via stdin)
//
// `stream-json` emits one JSON object per line as the agent works, which is
// exactly the shape the bridge wants: each line becomes a `progress` frame on
// the WebSocket, so Pryme can render the run live instead of waiting for one
// blob at the end. The final `result` line carries the answer, the cost and the
// session id.
//
// The prompt is piped to stdin rather than passed as an argument — see
// spawnCli.js for why that is the security-relevant choice on Windows.
// ============================================================

'use strict'

const { runCli, buildArgv } = require('./spawnCli')

const COMMAND = 'claude'
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TIMEOUT_MS = 30 * 60 * 1000

function run(task, { onEvent, signal } = {}) {
  const argv = buildArgv(
    COMMAND,
    ['-p', '--output-format', 'stream-json', '--verbose'],
    [
      { flag: '--model', value: task.model, name: 'model' },
      { flag: '--max-turns', value: Number.isFinite(task.maxTurns) ? task.maxTurns : null, name: 'max-turns' },
      { flag: '--resume', value: task.resume, name: 'session id' },
      {
        flag: '--allowedTools',
        value: Array.isArray(task.allowedTools) && task.allowedTools.length ? task.allowedTools.join(',') : null,
        name: 'allowed tools',
      },
    ]
  )

  let result = null
  let sessionId = null
  let costUsd = null
  let engineError = null

  return runCli({
    argv,
    cwd: task.cwd,
    prompt: task.prompt,
    label: 'Claude Code',
    timeoutMs: Math.min(task.timeoutMs || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
    env: { CLAUDE_CODE_ENTRYPOINT: 'pryme-bridge' },
    signal,
    onLine: (line) => {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        // Not JSON — surface it as raw text rather than dropping it silently.
        onEvent?.({ type: 'raw', text: line })
        return
      }
      if (event.session_id) sessionId = event.session_id
      if (event.type === 'result') {
        result = event.result ?? null
        if (typeof event.total_cost_usd === 'number') costUsd = event.total_cost_usd
        // Claude Code reports its own failures (auth, quota, refusals) inside a
        // successful process exit. Without this, an "Invalid authentication
        // credentials" run would reach Pryme as a completed task whose answer
        // happens to be an error message.
        if (event.is_error) engineError = event.result || 'Claude Code reported an error'
      }
      onEvent?.(event)
    },
    onStderr: (text) => onEvent?.({ type: 'stderr', text }),
  }).then(
    ({ exitCode }) => {
      if (engineError) throw new Error(engineError)
      return { ok: true, result, sessionId, costUsd, exitCode }
    },
    (err) => {
      // Claude Code writes the real reason (auth, quota, refusal) into the
      // result event and then exits non-zero with an empty stderr. Preferring
      // the streamed message turns "exited with code 1" into something the
      // user can act on.
      throw new Error(engineError || err.message)
    }
  )
}

module.exports = { run, COMMAND, DEFAULT_TIMEOUT_MS }
