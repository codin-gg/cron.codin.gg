import crypto from 'node:crypto'
import { toInstant } from './cron.js'
import { buildInstallationLookupUrl, buildInstallationTokenUrl, USER_AGENT } from './validate.js'

export function normalizePemKey (rawPem) {
  if (typeof rawPem !== 'string' || !rawPem.trim()) {
    throw new Error('GitHub App private key must be a non-empty PEM string')
  }
  const normalized = rawPem.trim().replace(/\\n/g, '\n')
  if (
    !normalized.includes('-----BEGIN RSA PRIVATE KEY-----') &&
    !normalized.includes('-----BEGIN PRIVATE KEY-----')
  ) {
    throw new Error('GitHub App private key must be a PKCS#1 or PKCS#8 PEM key')
  }
  return normalized
}

export function createAppJwt ({ appId, privateKeyPem, nowInstant = Temporal.Now.instant() }) {
  const iss = String(appId ?? '').trim()
  if (!iss) {
    throw new Error('GitHub App ID (iss) must be non-empty')
  }
  const pem = normalizePemKey(privateKeyPem)
  const nowSec = Math.floor(toInstant(nowInstant).epochMilliseconds / 1000)

  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    iat: nowSec - 60,
    exp: nowSec + 540,
    iss
  })).toString('base64url')

  const signingInput = `${header}.${payload}`
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), pem)
    .toString('base64url')

  return {
    jwt: `${signingInput}.${signature}`,
    expiresAtEpochSec: nowSec + 540
  }
}

function classifyAuthHttpFailure (status, context) {
  if (status === 401 || status === 403) {
    return {
      ok: false,
      status,
      category: 'unauthorized',
      message: `${context} rejected credentials (HTTP ${status})`
    }
  }
  if (status === 404 || status === 422) {
    return {
      ok: false,
      status,
      category: 'not_found',
      message: `GitHub App is not installed or lacks repository access (${context}, HTTP ${status})`
    }
  }
  return {
    ok: false,
    status,
    category: 'transient_error',
    message: `${context} failed transiently (HTTP ${status})`
  }
}

export function createAuthProvider (options = {}) {
  const env = options.env ?? process.env
  const appId = (options.appId ?? env.GH_APP_ID ?? '').toString().trim()
  const rawPrivateKey = (options.privateKey ?? env.GH_APP_PRIVATE_KEY ?? '').toString().trim()
  const dispatchToken = (options.dispatchToken ?? env.GH_DISPATCH_TOKEN ?? '').toString().trim()
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  const userAgent = options.userAgent ?? USER_AGENT
  const getNow = options.nowInstant
    ? () => toInstant(typeof options.nowInstant === 'function' ? options.nowInstant() : options.nowInstant)
    : () => Temporal.Now.instant()

  if ((appId && !rawPrivateKey) || (!appId && rawPrivateKey)) {
    throw new Error('Both GH_APP_ID and GH_APP_PRIVATE_KEY must be provided together for GitHub App auth')
  }

  if (!appId && !rawPrivateKey) {
    if (dispatchToken) {
      return {
        mode: 'pat',
        async getTokenForRepo () {
          return {
            ok: true,
            mode: 'pat',
            token: dispatchToken,
            installationId: null
          }
        }
      }
    }

    return {
      mode: 'none',
      async getTokenForRepo () {
        return {
          ok: false,
          status: null,
          category: 'unconfigured',
          message: 'No GitHub App credentials (GH_APP_ID/GH_APP_PRIVATE_KEY) or GH_DISPATCH_TOKEN configured'
        }
      }
    }
  }

  const privateKeyPem = normalizePemKey(rawPrivateKey)
  const installationIdByOwner = new Map()
  const tokenByRepo = new Map()
  let cachedJwt = null

  function getValidAppJwt () {
    const nowInstant = getNow()
    const nowSec = Math.floor(nowInstant.epochMilliseconds / 1000)
    if (cachedJwt && cachedJwt.expiresAtEpochSec - nowSec > 60) {
      return cachedJwt.jwt
    }
    cachedJwt = createAppJwt({ appId, privateKeyPem, nowInstant })
    return cachedJwt.jwt
  }

  async function resolveInstallationId (owner, repo, appJwt) {
    const ownerKey = owner.toLowerCase()
    if (installationIdByOwner.has(ownerKey)) {
      return { ok: true, installationId: installationIdByOwner.get(ownerKey) }
    }

    const url = buildInstallationLookupUrl({ owner, repo })
    let res
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${appJwt}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': userAgent
        }
      })
    } catch (err) {
      return {
        ok: false,
        status: null,
        category: 'transient_error',
        message: `Failed to query GitHub App installation for ${owner}/${repo}: ${err?.message || 'network error'}`
      }
    }

    if (res.status !== 200) {
      return classifyAuthHttpFailure(res.status, `GET /repos/${owner}/${repo}/installation`)
    }

    const data = await res.json()
    if (!Number.isSafeInteger(data?.id) || data.id <= 0) {
      return {
        ok: false,
        status: 502,
        category: 'transient_error',
        message: `Malformed installation payload for ${owner}/${repo}`
      }
    }

    installationIdByOwner.set(ownerKey, data.id)
    return { ok: true, installationId: data.id }
  }

  async function getTokenForRepo ({ owner, repo }) {
    const repoKey = `${owner.toLowerCase()}/${repo.toLowerCase()}`
    if (tokenByRepo.has(repoKey)) {
      return tokenByRepo.get(repoKey)
    }

    const appJwt = getValidAppJwt()
    const installRes = await resolveInstallationId(owner, repo, appJwt)
    if (!installRes.ok) {
      return installRes
    }

    const tokenUrl = buildInstallationTokenUrl(installRes.installationId)
    let res
    try {
      res = await fetchImpl(tokenUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${appJwt}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'content-type': 'application/json',
          'user-agent': userAgent
        },
        body: JSON.stringify({
          repositories: [repo],
          permissions: { actions: 'write' }
        })
      })
    } catch (err) {
      return {
        ok: false,
        status: null,
        category: 'transient_error',
        message: `Failed to mint installation token for ${owner}/${repo}: ${err?.message || 'network error'}`
      }
    }

    if (res.status !== 201) {
      return classifyAuthHttpFailure(res.status, `POST /app/installations/${installRes.installationId}/access_tokens (${owner}/${repo})`)
    }

    const payload = await res.json()
    if (typeof payload?.token !== 'string' || !payload.token) {
      return {
        ok: false,
        status: 502,
        category: 'transient_error',
        message: `Empty installation token returned for ${owner}/${repo}`
      }
    }

    const result = {
      ok: true,
      mode: 'github_app',
      token: payload.token,
      installationId: installRes.installationId
    }
    tokenByRepo.set(repoKey, result)
    return result
  }

  return {
    mode: 'github_app',
    getTokenForRepo
  }
}
