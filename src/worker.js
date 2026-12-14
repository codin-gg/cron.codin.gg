// Dumb external metronome for cron.codin.gg (Cloudflare Workers Cron Trigger).
// Supports BOTH:
//   1. Zero-expiry GitHub App auth (`GH_APP_ID` + `GH_APP_PRIVATE_KEY`, PKCS#1 or PKCS#8 PEM)
//      via standard WebCrypto (`crypto.subtle`) — zero expiring PATs to rotate.
//   2. 1-secret PAT fallback (`CRON_PING_TOKEN`) for solo forks without a GitHub App.

const USER_AGENT = 'Mozilla/5.0 (compatible; cron.codin.gg-metronome/1.0; +https://cron.codin.gg)'

// RFC 5208 AlgorithmIdentifier for rsaEncryption (1.2.840.113549.1.1.1) + version 0
const PKCS8_RSA_HEADER = new Uint8Array([
  0x02, 0x01, 0x00,
  0x30, 0x0d,
  0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00
])

function encodeDerLength (len) {
  if (len < 0x80) return [len]
  const bytes = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return [0x80 | bytes.length, ...bytes]
}

function base64UrlEncodeBytes (bytes) {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i])
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlEncodeJson (obj) {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(obj)))
}

export function pemToPkcs8Der (rawPem) {
  const normalized = String(rawPem || '').trim().replace(/\\n/g, '\n')
  const isPkcs1 = normalized.includes('-----BEGIN RSA PRIVATE KEY-----')
  const isPkcs8 = normalized.includes('-----BEGIN PRIVATE KEY-----')
  if (!isPkcs1 && !isPkcs8) {
    throw new Error('Worker GH_APP_PRIVATE_KEY must be a PKCS#1 or PKCS#8 PEM key')
  }

  const b64 = normalized
    .replace(/-----BEGIN (?:RSA )?PRIVATE KEY-----/g, '')
    .replace(/-----END (?:RSA )?PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '')

  const bin = atob(b64)
  const der = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    der[i] = bin.charCodeAt(i)
  }

  if (isPkcs8) return der

  // Wrap PKCS#1 RSAPrivateKey DER inside PKCS#8 PrivateKeyInfo SEQUENCE for WebCrypto
  const octetHeader = new Uint8Array([0x04, ...encodeDerLength(der.length)])
  const seqBodyLen = PKCS8_RSA_HEADER.length + octetHeader.length + der.length
  const seqHeader = new Uint8Array([0x30, ...encodeDerLength(seqBodyLen)])

  const pkcs8 = new Uint8Array(seqHeader.length + seqBodyLen)
  let offset = 0
  for (const chunk of [seqHeader, PKCS8_RSA_HEADER, octetHeader, der]) {
    pkcs8.set(chunk, offset)
    offset += chunk.length
  }
  return pkcs8
}

export async function mintWorkerInstallationToken ({
  appId,
  privateKeyPem,
  owner,
  repo,
  fetchImpl = globalThis.fetch,
  nowEpochSec = Math.floor(Date.now() / 1000)
}) {
  const pkcs8 = pemToPkcs8Der(privateKeyPem)
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  )

  const header = base64UrlEncodeJson({ alg: 'RS256', typ: 'JWT' })
  const payload = base64UrlEncodeJson({
    iat: nowEpochSec - 60,
    exp: nowEpochSec + 540,
    iss: String(appId).trim()
  })
  const signingInput = `${header}.${payload}`
  const sigBuf = await globalThis.crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  )
  const jwt = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuf))}`

  const commonHeaders = {
    authorization: `Bearer ${jwt}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': USER_AGENT
  }

  const installRes = await fetchImpl(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
    { method: 'GET', headers: commonHeaders }
  )
  if (installRes.status !== 200) {
    throw new Error(`Worker failed to resolve App installation on ${owner}/${repo} (HTTP ${installRes.status})`)
  }
  const { id: installationId } = await installRes.json()

  const tokenRes = await fetchImpl(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {
      method: 'POST',
      headers: { ...commonHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        repositories: [repo],
        permissions: { actions: 'write' }
      })
    }
  )
  if (tokenRes.status !== 201) {
    throw new Error(`Worker failed to mint installation token for ${owner}/${repo} (HTTP ${tokenRes.status})`)
  }
  const { token } = await tokenRes.json()
  return token
}

export async function triggerBrainDispatch (env = {}, fetchImpl = globalThis.fetch) {
  const rawOwner = env.GH_OWNER || 'codin-gg'
  const rawRepo = env.GH_REPO || 'cron.codin.gg'
  const rawWorkflow = env.GH_WORKFLOW || 'deploy.yml'
  const ref = env.GH_REF || 'main'

  let bearerToken = typeof env.CRON_PING_TOKEN === 'string' ? env.CRON_PING_TOKEN.trim() : ''
  if (!bearerToken && env.GH_APP_ID && env.GH_APP_PRIVATE_KEY) {
    bearerToken = await mintWorkerInstallationToken({
      appId: env.GH_APP_ID,
      privateKeyPem: env.GH_APP_PRIVATE_KEY,
      owner: rawOwner,
      repo: rawRepo,
      fetchImpl
    })
  }

  if (!bearerToken) {
    throw new Error('Missing GH_APP_ID/GH_APP_PRIVATE_KEY or CRON_PING_TOKEN in Worker environment')
  }

  const url = `https://api.github.com/repos/${encodeURIComponent(rawOwner)}/${encodeURIComponent(rawRepo)}/actions/workflows/${encodeURIComponent(rawWorkflow)}/dispatches`
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearerToken}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': USER_AGENT
    },
    body: JSON.stringify({ ref })
  })

  if (res.status !== 204) {
    const detail = (await res.text()).slice(0, 300)
    console.error(`cron.codin.gg metronome received HTTP ${res.status}: ${detail}`)
    return { ok: false, status: res.status, detail }
  }

  return { ok: true, status: 204 }
}

export default {
  async scheduled (_controller, env, ctx) {
    const promise = triggerBrainDispatch(env)
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise)
    }
    return promise
  }
}
