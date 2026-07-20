// ============================================================
// Pryme Bridge — authentication
// ============================================================
// TWO jobs:
//
//  1. LOGIN — prove the person running this executable is a real Pryme user.
//     The bridge spins up a one-shot loopback HTTP listener, opens the system
//     browser at Pryme's /bridge/link page, and waits. That page runs inside
//     the user's authenticated Pryme session, asks the server for a signed JWT
//     (POST /api/bridge/token) and POSTs it back to the loopback listener.
//     The token never travels through a URL query string, so it never lands in
//     browser history or a server access log.
//
//  2. VALIDATION — check the JWT on every task request.
//     The bridge does NOT hold Pryme's signing secret (shipping a shared HMAC
//     secret inside a public download would be the whole security model handed
//     to an attacker). So validation is two-layer:
//        (a) structural, offline, every single request: header/claims/exp/aud/iss
//        (b) signature, online, against POST /api/bridge/verify — cached for
//            VERIFY_TTL_MS so a burst of tasks is one network round trip.
//     If Pryme is unreachable, a previously-verified token stays valid until
//     its cache entry expires, then requests fail closed.
// ============================================================

'use strict'

const http = require('http')
const crypto = require('crypto')
const { spawn } = require('child_process')
const config = require('./config')

const VERIFY_TTL_MS = 5 * 60 * 1000
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const EXPECTED_ISS = 'pryme'
const EXPECTED_AUD = 'pryme-bridge'

// ---------- JWT decoding (no dependency; we never *sign* here) ----------

function b64urlToBuf(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4))
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64')
}

function decodeJwt(token) {
  if (typeof token !== 'string') throw new Error('token is not a string')
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('malformed token')
  let header
  let payload
  try {
    header = JSON.parse(b64urlToBuf(parts[0]).toString('utf8'))
    payload = JSON.parse(b64urlToBuf(parts[1]).toString('utf8'))
  } catch {
    throw new Error('token is not valid JSON')
  }
  return { header, payload }
}

// Layer (a): everything checkable without the secret. Cheap, runs per request.
function checkStructure(token) {
  const { header, payload } = decodeJwt(token)
  if (header.alg !== 'HS256') throw new Error(`unexpected alg: ${header.alg}`)
  if (payload.iss !== EXPECTED_ISS) throw new Error('wrong issuer')
  if (payload.aud !== EXPECTED_AUD) throw new Error('wrong audience')
  if (!payload.sub) throw new Error('token has no subject')
  const now = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== 'number') throw new Error('token has no expiry')
  if (payload.exp <= now) throw new Error('token expired')
  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) throw new Error('token not yet valid')
  return payload
}

// ---------- Layer (b): remote signature verification, cached ----------

const verifyCache = new Map() // tokenHash -> { ok, payload, checkedAt, error }

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

async function verifySignature(token) {
  const key = hashToken(token)
  const hit = verifyCache.get(key)
  if (hit && Date.now() - hit.checkedAt < VERIFY_TTL_MS) {
    if (!hit.ok) throw new Error(hit.error || 'token rejected by Pryme')
    return hit.payload
  }
  const url = `${config.load().prymeUrl.replace(/\/$/, '')}/api/bridge/verify`
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    })
  } catch (err) {
    // Network failure is NOT proof the token is bad — but it is also not proof
    // it is good. A token verified inside the TTL already returned above; past
    // that we fail closed.
    throw new Error(`cannot reach Pryme to verify token: ${err.message}`)
  }
  let body = {}
  try {
    body = await res.json()
  } catch {
    /* keep {} */
  }
  if (!res.ok || !body.valid) {
    const error = body.error || `Pryme rejected the token (HTTP ${res.status})`
    verifyCache.set(key, { ok: false, error, checkedAt: Date.now() })
    throw new Error(error)
  }
  const payload = body.payload || {}
  verifyCache.set(key, { ok: true, payload, checkedAt: Date.now() })
  return payload
}

// The one entry point the server calls. Structural check always; signature
// check is awaited too, but the cache makes it free for repeat traffic.
async function validate(token) {
  const local = checkStructure(token)
  const remote = await verifySignature(token)
  return { ...local, ...remote }
}

function storedToken() {
  return config.load().token || null
}

// Best-effort "are we signed in" for the status UI — structural only, so it
// never blocks on the network.
function sessionSummary() {
  const token = storedToken()
  if (!token) return { signedIn: false }
  try {
    const payload = checkStructure(token)
    return {
      signedIn: true,
      email: payload.email || null,
      name: payload.name || null,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    }
  } catch (err) {
    return { signedIn: false, error: err.message }
  }
}

function signOut() {
  verifyCache.clear()
  config.save({ token: null, tokenIssuedAt: null })
}

// ---------- Login flow ----------

function openBrowser(url) {
  const platform = process.platform
  try {
    if (platform === 'win32') {
      // `start` is a cmd builtin; the empty "" is the (required) window title.
      spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore' }).unref()
    } else if (platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
    return true
  } catch {
    return false
  }
}

// Start the loopback listener, open the browser, resolve when the Pryme page
// posts a token back. Rejects on timeout so the CLI never hangs forever.
function login({ timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  const state = crypto.randomBytes(24).toString('hex')
  const prymeUrl = config.load().prymeUrl.replace(/\/$/, '')

  return new Promise((resolve, reject) => {
    let settled = false
    const server = http.createServer((req, res) => {
      const origin = req.headers.origin || ''
      const originOk =
        config.ALLOWED_ORIGINS.includes(origin) ||
        config.ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin))

      // The pairing page is served from Pryme's origin, so the POST is a
      // cross-origin request and needs an explicit CORS grant.
      if (originOk) {
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.setHeader('Access-Control-Allow-Headers', 'content-type')
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(originOk ? 204 : 403).end()
        return
      }
      if (req.method !== 'POST' || !originOk) {
        res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
        return
      }

      let raw = ''
      req.on('data', (c) => {
        raw += c
        if (raw.length > 64 * 1024) req.destroy()
      })
      req.on('end', () => {
        let body = {}
        try {
          body = JSON.parse(raw)
        } catch {
          /* keep {} */
        }
        if (body.state !== state) {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'state mismatch' }))
          return
        }
        try {
          const payload = checkStructure(body.token)
          config.save({ token: body.token, tokenIssuedAt: new Date().toISOString() })
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
          finish(null, { email: payload.email || null, name: payload.name || null })
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: err.message }))
        }
      })
    })

    const timer = setTimeout(() => finish(new Error('Login timed out — no response from the browser.')), timeoutMs)

    function finish(err, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        server.close()
      } catch {
        /* already closing */
      }
      if (err) reject(err)
      else resolve(value)
    }

    server.on('error', (err) => finish(err))
    // Port 0 = let the OS pick a free port; bound to loopback only.
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      const callback = encodeURIComponent(`http://127.0.0.1:${port}/callback`)
      const url = `${prymeUrl}/bridge/link?callback=${callback}&state=${state}`
      console.log('\n  Opening your browser to sign in to Pryme…')
      console.log(`  If it does not open, visit:\n  ${url}\n`)
      openBrowser(url)
    })
  })
}

module.exports = { validate, checkStructure, login, signOut, storedToken, sessionSummary, openBrowser }
