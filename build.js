// ============================================================
// Pryme Bridge — build script
// ============================================================
// Compiles src/index.js into a single self-contained executable per platform
// with `pkg`, so the user downloads one file and double-clicks it. No Node
// install, no npm, no PATH surgery.
//
//   node build.js                          all four targets
//   node build.js --targets node18-win-x64 just one
//
// Output: dist/pryme-bridge-<platform>[.exe] plus dist/SHA256SUMS.txt, which
// is what a "verify your download" instruction on the Pryme download page
// would point at.
//
// NOTE: `ws` is pure JS, so there is no native module to bundle. If a native
// dependency is ever added, pkg cannot inline it — it would have to ship
// alongside the executable.
// ============================================================

'use strict'

const { execFileSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const ROOT = __dirname
const DIST = path.join(ROOT, 'dist')

const DEFAULT_TARGETS = [
  'node18-win-x64',
  'node18-macos-x64',
  'node18-macos-arm64',
  'node18-linux-x64',
]

// pkg names its output <name>-<target>; map that to something a user can read
// in their Downloads folder.
const FRIENDLY = {
  'node18-win-x64': 'pryme-bridge-windows.exe',
  'node18-macos-x64': 'pryme-bridge-macos-intel',
  'node18-macos-arm64': 'pryme-bridge-macos-apple-silicon',
  'node18-linux-x64': 'pryme-bridge-linux',
}

function arg(name) {
  const idx = process.argv.indexOf(`--${name}`)
  return idx === -1 ? null : process.argv[idx + 1]
}

function run(cmd, args) {
  console.log(`> ${cmd} ${args.join(' ')}`)
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' })
}

function main() {
  const targets = (arg('targets') || DEFAULT_TARGETS.join(',')).split(',').map((t) => t.trim()).filter(Boolean)

  fs.rmSync(DIST, { recursive: true, force: true })
  fs.mkdirSync(DIST, { recursive: true })

  console.log(`Building pryme-bridge for: ${targets.join(', ')}\n`)
  run('npx', ['pkg', 'src/index.js', '--targets', targets.join(','), '--out-path', 'dist', '--compress', 'GZip'])

  // pkg emits index-<target>; rename to the friendly names.
  for (const target of targets) {
    const platform = target.split('-')[1]
    const produced = fs
      .readdirSync(DIST)
      .find((f) => f.startsWith('index') && (targets.length === 1 || f.includes(platform)))
    if (!produced) continue
    const friendly = FRIENDLY[target] || `pryme-bridge-${target}`
    fs.renameSync(path.join(DIST, produced), path.join(DIST, friendly))
    console.log(`  ${produced} -> ${friendly}`)
  }

  // Checksums. Downloads of an executable that runs coding agents on your
  // machine deserve a way to verify what you got.
  const sums = fs
    .readdirSync(DIST)
    .filter((f) => f !== 'SHA256SUMS.txt')
    .sort()
    .map((f) => {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(DIST, f))).digest('hex')
      return `${hash}  ${f}`
    })
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS.txt'), sums.join('\n') + '\n')

  console.log(`\nDone. ${sums.length} file(s) in dist/:\n${sums.join('\n')}`)
}

main()
