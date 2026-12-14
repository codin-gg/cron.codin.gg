import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import { createAppJwt, createAuthProvider, normalizePemKey } from '../src/auth.js'

const pkcs1Pair = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
})

const pkcs8Pair = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
})

function verifyJwtRs256 (jwt, publicKeyPem) {
  const parts = jwt.split('.')
  assert.equal(parts.length, 3)
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
    publicKeyPem,
    Buffer.from(parts[2], 'base64url')
  )
  assert.equal(ok, true)
  return { header, payload }
}

test('createAppJwt signs valid RS256 JWTs with both PKCS#1 and PKCS#8 PEM keys', () => {
  const now = Temporal.Instant.from('2026-12-14T12:00:00Z')
  const nowSec = Math.floor(now.epochMilliseconds / 1000)

  // PKCS#1 with single-line \n escaped secret format
  const escapedPkcs1 = pkcs1Pair.privateKey.replace(/\n/g, '\\n')
  const { jwt: jwt1 } = createAppJwt({
    appId: '102938',
    privateKeyPem: escapedPkcs1,
    nowInstant: now
  })
  const decoded1 = verifyJwtRs256(jwt1, pkcs1Pair.publicKey)
  assert.deepEqual(decoded1.header, { alg: 'RS256', typ: 'JWT' })
  assert.equal(decoded1.payload.iss, '102938')
  assert.equal(decoded1.payload.iat, nowSec - 60)
  assert.equal(decoded1.payload.exp, nowSec + 540)

  // PKCS#8 multiline PEM
  const { jwt: jwt2 } = createAppJwt({
    appId: 554433,
    privateKeyPem: pkcs8Pair.privateKey,
    nowInstant: now
  })
  const decoded2 = verifyJwtRs256(jwt2, pkcs8Pair.publicKey)
  assert.equal(decoded2.payload.iss, '554433')

  assert.throws(() => normalizePemKey(''), /non-empty PEM string/)
  assert.throws(() => normalizePemKey('not-a-pem'), /PKCS#1 or PKCS#8/)
  assert.throws(() => createAppJwt({ appId: '', privateKeyPem: pkcs1Pair.privateKey }), /must be non-empty/)
})

test('createAuthProvider supports PAT fallback, none mode, and rejects partial App config', async () => {
  assert.throws(
    () => createAuthProvider({ env: { GH_APP_ID: '123' } }),
    /must be provided together/
  )

  const patAuth = createAuthProvider({ env: { GH_DISPATCH_TOKEN: 'ghp_solo_fork_token' } })
  assert.equal(patAuth.mode, 'pat')
  const patRes = await patAuth.getTokenForRepo({ owner: 'alice', repo: 'demo' })
  assert.deepEqual(patRes, {
    ok: true,
    mode: 'pat',
    token: 'ghp_solo_fork_token',
    installationId: null
  })

  const noneAuth = createAuthProvider({ env: {} })
  assert.equal(noneAuth.mode, 'none')
  const noneRes = await noneAuth.getTokenForRepo({ owner: 'alice', repo: 'demo' })
  assert.equal(noneRes.ok, false)
  assert.equal(noneRes.category, 'unconfigured')
})

test('createAuthProvider caches installation_id per owner, scopes tokens per repo, and handles errors cleanly', async () => {
  const calls = []
  let currentNow = Temporal.Instant.from('2026-12-14T12:00:00Z')

  const provider = createAuthProvider({
    appId: '777',
    privateKey: pkcs1Pair.privateKey,
    nowInstant: () => currentNow,
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null })

      if (url.endsWith('/repos/codin-gg/status.codin.gg/installation')) {
        return { status: 200, async json () { return { id: 4242 } } }
      }
      if (url.endsWith('/app/installations/4242/access_tokens')) {
        const body = JSON.parse(init.body)
        if (body.repositories[0] === 'uninstalled-repo') {
          return { status: 422, async json () { return {} } }
        }
        return {
          status: 201,
          async json () { return { token: `ghs_scoped_${body.repositories[0]}` } }
        }
      }
      if (url.endsWith('/repos/ivoputzer/ivoputzer/installation')) {
        return { status: 404, async json () { return {} } }
      }
      if (url.endsWith('/repos/bad/auth/installation')) {
        return { status: 401, async json () { return {} } }
      }
      if (url.endsWith('/repos/bad/payload/installation')) {
        return { status: 200, async json () { return { id: 'invalid' } } }
      }
      if (url.endsWith('/repos/empty/token/installation')) {
        return { status: 200, async json () { return { id: 9090 } } }
      }
      if (url.endsWith('/app/installations/9090/access_tokens')) {
        return { status: 201, async json () { return { token: '' } } }
      }
      if (url.endsWith('/repos/five/hundred/installation')) {
        return { status: 503, async json () { return {} } }
      }
      throw new Error('network unreachable')
    }
  })

  assert.equal(provider.mode, 'github_app')

  // First repo under codin-gg resolves installation 4242 and mints single-repo token
  const r1 = await provider.getTokenForRepo({ owner: 'codin-gg', repo: 'status.codin.gg' })
  assert.equal(r1.ok, true)
  assert.equal(r1.token, 'ghs_scoped_status.codin.gg')
  assert.equal(r1.installationId, 4242)

  // Calling again on same repo uses token cache (0 additional HTTP calls)
  const r1Cached = await provider.getTokenForRepo({ owner: 'codin-gg', repo: 'status.codin.gg' })
  assert.equal(r1Cached.token, 'ghs_scoped_status.codin.gg')
  assert.equal(calls.length, 2)

  // Second repo under codin-gg reuses cached installation 4242 (skips GET /installation!)
  // and also re-mints JWT after clock advances 9 minutes
  currentNow = currentNow.add({ minutes: 9 })
  const r2 = await provider.getTokenForRepo({ owner: 'codin-gg', repo: 'drift.codin.gg' })
  assert.equal(r2.ok, true)
  assert.equal(r2.token, 'ghs_scoped_drift.codin.gg')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2].body, {
    repositories: ['drift.codin.gg'],
    permissions: { actions: 'write' }
  })

  // Uninstalled repo under same org gets 422 -> not_found cleanly
  const rUnselected = await provider.getTokenForRepo({ owner: 'codin-gg', repo: 'uninstalled-repo' })
  assert.equal(rUnselected.ok, false)
  assert.equal(rUnselected.category, 'not_found')

  // Uninstalled owner/repo (404) does not throw
  const r404 = await provider.getTokenForRepo({ owner: 'ivoputzer', repo: 'ivoputzer' })
  assert.equal(r404.ok, false)
  assert.equal(r404.category, 'not_found')
  assert.equal(r404.status, 404)

  // 401 unauthorized, malformed installation, empty token, 503, and network exception
  const r401 = await provider.getTokenForRepo({ owner: 'bad', repo: 'auth' })
  assert.equal(r401.category, 'unauthorized')

  const rBadPayload = await provider.getTokenForRepo({ owner: 'bad', repo: 'payload' })
  assert.equal(rBadPayload.category, 'transient_error')

  const rEmptyTok = await provider.getTokenForRepo({ owner: 'empty', repo: 'token' })
  assert.equal(rEmptyTok.category, 'transient_error')

  const r503 = await provider.getTokenForRepo({ owner: 'five', repo: 'hundred' })
  assert.equal(r503.category, 'transient_error')

  const rNet = await provider.getTokenForRepo({ owner: 'net', repo: 'fail' })
  assert.equal(rNet.category, 'transient_error')

  // Network error during POST /access_tokens
  const tokenFailProvider = createAuthProvider({
    appId: '777',
    privateKey: pkcs1Pair.privateKey,
    fetchImpl: async url => {
      if (url.endsWith('/installation')) {
        return { status: 200, async json () { return { id: 123 } } }
      }
      throw new Error('reset by peer')
    }
  })
  const tokNetErr = await tokenFailProvider.getTokenForRepo({ owner: 'a', repo: 'b' })
  assert.equal(tokNetErr.ok, false)
  assert.equal(tokNetErr.category, 'transient_error')
})
