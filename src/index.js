#!/usr/bin/env node
// ============================================================
// Pryme Bridge — CLI entry point
// ============================================================
//   pryme-bridge                start the bridge (logs in first if needed)
//   pryme-bridge login          (re)connect this machine to a Pryme account
//   pryme-bridge logout         forget the stored token
//   pryme-bridge status         print engines / account / granted directories
//   pryme-bridge allow <dir>    grant a working directory
//   pryme-bridge revoke <dir>   withdraw a working directory
//
// Double-clicking the executable runs the bare `pryme-bridge` path: it logs in
// if there is no token, starts the server, and opens the status page. That is
// the whole install experience — no Node, no npm, no config file to edit.
// ============================================================

'use strict'

const config = require('./config')
const auth = require('./auth')
const { detectEngines } = require('./detect')
const server = require('./server')

function line(s = '') {
  console.log(s)
}

async function printStatus() {
  const snap = await server.snapshot()
  line()
  line(`  Pryme Bridge v${snap.bridgeVersion}`)
  line(`  Account:  ${snap.signedIn ? `connected (${snap.account.email || 'unknown'})` : 'not connected — run: pryme-bridge login'}`)
  line('  Engines:')
  for (const e of snap.engines) {
    line(`    ${e.available ? '✓' : '✗'} ${e.label.padEnd(14)} ${e.available ? `v${e.version}` : e.reason}`)
    if (!e.available) line(`      install: ${e.installHint}`)
  }
  line('  Working directories:')
  if (!snap.roots.length) line('    (none granted — run: pryme-bridge allow <dir>)')
  for (const r of snap.roots) line(`    ${r}`)
  line(`  Config:   ${config.configPath()}`)
  line()
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)

  if (command === 'status') {
    await printStatus()
    return
  }

  if (command === 'login') {
    const who = await auth.login()
    line(`\n  Connected to Pryme as ${who.email || who.name || 'your account'}.\n`)
    return
  }

  if (command === 'logout') {
    auth.signOut()
    line('\n  Signed out. The stored token has been removed.\n')
    return
  }

  if (command === 'allow') {
    const dir = rest[0]
    if (!dir) throw new Error('Usage: pryme-bridge allow <directory>')
    const real = config.allowRoot(dir)
    line(`\n  Granted: ${real}\n`)
    return
  }

  if (command === 'revoke') {
    const dir = rest[0]
    if (!dir) throw new Error('Usage: pryme-bridge revoke <directory>')
    config.revokeRoot(dir)
    line(`\n  Revoked: ${dir}\n`)
    return
  }

  if (command && command !== 'start') {
    throw new Error(`Unknown command: ${command}`)
  }

  // ---- default: start ----
  if (!auth.storedToken()) {
    line('\n  This machine is not connected to a Pryme account yet.')
    await auth.login()
  }

  const engines = await detectEngines({ force: true })
  const usable = engines.filter((e) => e.available)
  const { port } = await server.start()

  line()
  line(`  Pryme Bridge v${server.VERSION} is running.`)
  line(`  Listening on ws://127.0.0.1:${port}`)
  line(`  Status page: http://127.0.0.1:${port}`)
  if (usable.length) line(`  Engines: ${usable.map((e) => `${e.label} v${e.version}`).join(', ')}`)
  else line('  Engines: none detected — install Claude Code or Codex, then restart the bridge.')
  const roots = config.load().allowedRoots
  if (!roots.length) {
    line('  No working directories granted yet. Tasks will be refused until you run:')
    line('    pryme-bridge allow <directory>')
  }
  line('  Press Ctrl+C to stop.')
  line()

  // Open the status page so a double-click gives the user a visible window.
  if (process.env.PRYME_BRIDGE_NO_OPEN !== '1') auth.openBrowser(`http://127.0.0.1:${port}`)

  const shutdown = () => {
    line('\n  Shutting down.')
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error(`\n  Error: ${err.message}\n`)
  // A double-clicked executable closes its window instantly on exit, taking the
  // error message with it. Hold it open long enough to read.
  if (process.stdout.isTTY && process.platform === 'win32') {
    setTimeout(() => process.exit(1), 15000)
  } else {
    process.exit(1)
  }
})
