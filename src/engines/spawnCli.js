// ============================================================
// Pryme Bridge — shared CLI runner
// ============================================================
// Both engines are the same shape: spawn a coding-agent CLI, stream its
// newline-delimited JSON, resolve on the terminal event. This module owns that
// plumbing so the engine files only describe their own protocol.
//
// TWO Windows facts drive the design:
//
//  1. `claude` and `codex` resolve to .cmd shims. Since the CVE-2024-27980 fix,
//     Node refuses to spawn a .cmd with shell:false — it throws EINVAL. So the
//     child MUST go through a shell on Windows.
//
//  2. A shell means anything on the command line is parsed by cmd.exe.
//
// The prompt is by far the largest attacker-influenced input, so it does not go
// on the command line at all — it is written to the child's stdin. Every other
// option is matched against a strict allow-list pattern before it is appended,
// and anything that fails is rejected rather than escaped. Nothing
// unvalidated ever reaches the shell.
// ============================================================

'use strict'

const { spawn } = require('child_process')
const os = require('os')

const isWindows = os.platform() === 'win32'

// Reject rather than escape. Escaping cmd.exe correctly is famously
// error-prone, and no legitimate model name or tool name needs a character
// outside this set.
const SAFE_VALUE = /^[A-Za-z0-9._:@/\-]+$/

function safeArg(name, value) {
  const str = String(value)
  if (!SAFE_VALUE.test(str)) {
    throw new Error(`Invalid ${name}: only letters, digits and . _ : @ / \ - are allowed`)
  }
  return str
}

// Build the argv, validating every caller-supplied token.
//   spec: [{ flag: '--model', value: task.model }, …] — entries with a nullish
//         value are dropped.
function buildArgv(command, fixed, spec) {
  const argv = [command, ...fixed]
  for (const { flag, value, name } of spec) {
    if (value === undefined || value === null || value === '') continue
    argv.push(flag, safeArg(name || flag.replace(/^--?/, ''), value))
  }
  return argv
}

// Run a CLI to completion.
//   argv       validated tokens — argv[0] is the command
//   prompt     written to stdin, never to the command line
//   onLine     called with each complete stdout line
//   onStderr   called with each stderr chunk
// Resolves { exitCode } or rejects with the stderr tail.
function runCli({ argv, cwd, prompt, env, timeoutMs, onLine, onStderr, signal, label }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      // shell:true is required on Windows (see header) and harmless elsewhere
      // now that every token is validated and the prompt goes via stdin.
      child = spawn(argv.join(' '), {
        cwd,
        shell: true,
        windowsHide: true,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      reject(new Error(`could not start ${label}: ${err.message}`))
      return
    }

    let settled = false
    let stdoutBuf = ''
    let stderrTail = ''

    const timer = setTimeout(() => {
      finish(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`))
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }, timeoutMs)

    function onAbort() {
      try {
        child.kill('SIGTERM')
      } catch {
        /* already gone */
      }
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
      if (err) reject(err)
      else resolve(value)
    }

    // A chunk can split a line, so hold anything without a trailing newline.
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim()
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (line) onLine(line)
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      // Keep only the tail: a failing CLI can emit megabytes of stack trace.
      stderrTail = (stderrTail + chunk).slice(-4000)
      onStderr?.(String(chunk))
    })

    child.on('error', (err) => finish(new Error(`${label} failed to launch: ${err.message}`)))

    child.on('close', (code) => {
      if (stdoutBuf.trim()) onLine(stdoutBuf.trim())
      if (code === 0) finish(null, { exitCode: 0 })
      else finish(new Error(stderrTail.trim() || `${label} exited with code ${code}`))
    })

    // The prompt: stdin only.
    try {
      child.stdin.end(prompt)
    } catch (err) {
      finish(new Error(`could not send the prompt to ${label}: ${err.message}`))
    }
  })
}

module.exports = { runCli, buildArgv, safeArg, isWindows, SAFE_VALUE }
