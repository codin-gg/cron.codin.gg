import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import worker, { mintWorkerInstallationToken, pemToPkcs8Der, triggerBrainDispatch } from '../src/worker.js'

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

test('triggerBrainDispatch supports zero-expiry WebCrypto GitHub App RS256 auth (PKCS#1 and PKCS#8)', async () => {
  assert.throws(() => pemToPkcs8Der('invalid'), /PKCS#1 or PKCS#8/)

  for (const pair of [pkcs1Pair, pkcs8Pair]) {
    let seenAppJwt = null
    let seenDispatchAuth = null

    const res = await triggerBrainDispatch(
      {
        GH_APP_ID: '998877',
        GH_APP_PRIVATE_KEY: pair.privateKey.replace(/\n/g, '\\n')
      },
      async (url, init) => {
        if (url.endsWith('/repos/codin-gg/cron.codin.gg/installation')) {
          seenAppJwt = init.headers.authorization.replace('Bearer ', '')
          return { status: 200, async json () { return { id: 555 } } }
        }
        if (url.endsWith('/app/installations/555/access_tokens')) {
          assert.deepEqual(JSON.parse(init.body), {
            repositories: ['cron.codin.gg'],
            permissions: { actions: 'write' }
          })
          return { status: 201, async json () { return { token: 'ghs_worker_minted' } } }
        }
        if (url.endsWith('/actions/workflows/deploy.yml/dispatches')) {
          seenDispatchAuth = init.headers.authorization
          return { status: 204, async text () { return '' } }
        }
        throw new Error(`Unexpected URL: ${url}`)
      }
    )

    assert.deepEqual(res, { ok: true, status: 204 })
    assert.equal(seenDispatchAuth, 'Bearer ghs_worker_minted')

    // Cryptographically verify the WebCrypto-signed RS256 JWT against the public key
    const parts = seenAppJwt.split('.')
    assert.equal(parts.length, 3)
    const validSig = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      pair.publicKey,
      Buffer.from(parts[2], 'base64url')
    )
    assert.equal(validSig, true)
  }

  // Error branches during installation lookup and token exchange
  await assert.rejects(
    () => mintWorkerInstallationToken({
      appId: '1',
      privateKeyPem: pkcs1Pair.privateKey,
      owner: 'codin-gg',
      repo: 'cron.codin.gg',
      fetchImpl: async () => ({ status: 404 })
    }),
    /HTTP 404/
  )

  await assert.rejects(
    () => mintWorkerInstallationToken({
      appId: '1',
      privateKeyPem: pkcs1Pair.privateKey,
      owner: 'codin-gg',
      repo: 'cron.codin.gg',
      fetchImpl: async url => (
        url.endsWith('/installation')
          ? { status: 200, async json () { return { id: 10 } } }
          : { status: 422 }
      )
    }),
    /HTTP 422/
  )
})

test('triggerBrainDispatch supports CRON_PING_TOKEN fallback and logs non-204 failures', async () => {
  await assert.rejects(() => triggerBrainDispatch({}), /Missing GH_APP_ID\/GH_APP_PRIVATE_KEY or CRON_PING_TOKEN/)

  let seen = null
  const res204 = await triggerBrainDispatch(
    { CRON_PING_TOKEN: 'ghp_ping_secret' },
    async (url, init) => {
      seen = { url, init }
      return { status: 204, async text () { return '' } }
    }
  )
  assert.deepEqual(res204, { ok: true, status: 204 })
  assert.equal(
    seen.url,
    'https://api.github.com/repos/codin-gg/cron.codin.gg/actions/workflows/deploy.yml/dispatches'
  )
  assert.deepEqual(JSON.parse(seen.init.body), { ref: 'main' })

  const origErr = console.error
  const errLogs = []
  console.error = msg => errLogs.push(msg)
  try {
    const res403 = await triggerBrainDispatch(
      {
        CRON_PING_TOKEN: 'ghp_expired',
        GH_OWNER: 'alice',
        GH_REPO: 'cron-fork',
        GH_WORKFLOW: 'tick.yml',
        GH_REF: 'prod'
      },
      async () => ({ status: 403, async text () { return 'Bad credentials' } })
    )
    assert.equal(res403.ok, false)
    assert.equal(res403.status, 403)
    assert.match(errLogs[0], /HTTP 403: Bad credentials/)
  } finally {
    console.error = origErr
  }
})

test('worker.scheduled wires ctx.waitUntil cleanly', async () => {
  const origFetch = globalThis.fetch
  let waited = false
  globalThis.fetch = async () => ({ status: 204, async text () { return '' } })
  try {
    const out = await worker.scheduled(
      {},
      { CRON_PING_TOKEN: 'ghp_ok' },
      { waitUntil (p) { waited = p instanceof Promise } }
    )
    assert.equal(waited, true)
    assert.equal(out.ok, true)
  } finally {
    globalThis.fetch = origFetch
  }
})
