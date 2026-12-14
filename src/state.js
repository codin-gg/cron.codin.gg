import { toInstant } from './cron.js'
import { assertAllowedOrigin, USER_AGENT } from './validate.js'

export const SCHEMA_VERSION = 1
export const DEFAULT_LIVE_STATE_URL = 'https://cron.codin.gg/api/v1/state.json'

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function defaultSleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function formatFetchError (err) {
  const base = err?.message || 'request failed'
  const causeCode = err?.cause?.code
  const causeMsg = err?.cause?.message
  if (causeCode && causeMsg) return `${base} (${causeCode}: ${causeMsg})`
  if (causeCode) return `${base} (${causeCode})`
  if (causeMsg && causeMsg !== base) return `${base} (${causeMsg})`
  return base
}

export function createEmptyState (nowInstant = Temporal.Now.instant()) {
  const iso = toInstant(nowInstant).toString()
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: iso,
    summary: {
      activeTargets: 0,
      activeSchedules: 0,
      deliveryRatioPct: null,
      medianLagSeconds: null,
      p95LagSeconds: null,
      nativeScheduleDeliveryRatioPct: null,
      nativeScheduleMedianLagSeconds: null,
      overallHealth: 'pending'
    },
    etags: {
      yaml: {},
      runs: {}
    },
    schedules: {},
    incidents: []
  }
}

export function normalizeHydratedState (raw, nowInstant = Temporal.Now.instant()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Hydrated state payload must be a JSON object')
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Unsupported hydrated state schemaVersion: ${raw.schemaVersion}`)
  }

  const base = createEmptyState(nowInstant)
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
    summary: (raw.summary && typeof raw.summary === 'object' && !Array.isArray(raw.summary))
      ? { ...base.summary, ...raw.summary }
      : base.summary,
    etags: {
      yaml: (raw.etags?.yaml && typeof raw.etags.yaml === 'object') ? { ...raw.etags.yaml } : {},
      runs: (raw.etags?.runs && typeof raw.etags.runs === 'object') ? { ...raw.etags.runs } : {}
    },
    schedules: (raw.schedules && typeof raw.schedules === 'object' && !Array.isArray(raw.schedules))
      ? { ...raw.schedules }
      : {},
    incidents: Array.isArray(raw.incidents) ? [...raw.incidents] : []
  }
}

function appendCacheBuster (urlString, epochMs, extraAllowedOrigins = []) {
  const safeBase = assertAllowedOrigin(urlString, extraAllowedOrigins)
  const parsed = new URL(safeBase)
  parsed.searchParams.set('cb', String(epochMs))
  return parsed.toString()
}

function isRetryableStatus (status) {
  return status === 429 || status === 502 || status === 503 || status === 504
}

export async function detectUnbootstrappedPages ({
  githubRepository,
  githubToken,
  fetchImpl = globalThis.fetch,
  nowInstant = Temporal.Now.instant(),
  timeoutMs = 10_000,
  userAgent = USER_AGENT
}) {
  if (typeof githubRepository !== 'string' || !REPO_SLUG_RE.test(githubRepository)) {
    return null
  }
  const [owner, repo] = githubRepository.split('/')
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': userAgent
  }
  if (typeof githubToken === 'string' && githubToken.trim()) {
    headers.authorization = `Bearer ${githubToken.trim()}`
  }

  // 1. Check whether any github-pages deployment has ever been created for this repo
  const deploymentsUrl = assertAllowedOrigin(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/deployments?environment=github-pages&per_page=1`
  )
  try {
    const depRes = await fetchImpl(deploymentsUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (depRes.status === 200) {
      const deployments = await depRes.json()
      if (Array.isArray(deployments) && deployments.length === 0) {
        return { reason: 'no_pages_deployments_yet', fallbackState: null }
      }
    }
  } catch {
    // Fall through to /pages check
  }

  // 2. Check whether Pages is unprovisioned, custom domain is not yet attached in repo Settings,
  //    or custom-domain TLS is pending Let's Encrypt issuance
  const pagesUrl = assertAllowedOrigin(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pages`
  )
  let customDomainUnready = false
  try {
    const pagesRes = await fetchImpl(pagesUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (pagesRes.status === 404) {
      return { reason: 'pages_not_provisioned', fallbackState: null }
    }
    if (pagesRes.status === 200) {
      const info = await pagesRes.json()
      if (!info?.cname || info?.https_certificate?.state !== 'approved') {
        customDomainUnready = true
      }
    }
  } catch {
    // Unable to verify unbootstrapped state; caller will fail closed
  }

  if (!customDomainUnready) {
    return null
  }

  // While custom domain is unset in repo Settings or TLS is still provisioning,
  // attempt to hydrate existing state from https://<owner>.github.io/<repo>/api/v1/state.json
  // so no state is lost before falling back to an empty bootstrap state.
  const ghIoOrigin = `https://${owner.toLowerCase()}.github.io`
  const ghIoStateUrl = `${ghIoOrigin}/${encodeURIComponent(repo)}/api/v1/state.json?cb=${toInstant(nowInstant).epochMilliseconds}`
  try {
    assertAllowedOrigin(ghIoStateUrl, [ghIoOrigin])
    const ghIoRes = await fetchImpl(ghIoStateUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: 'application/json',
        'cache-control': 'no-cache, no-store, max-age=0',
        'user-agent': userAgent
      }
    })
    if (ghIoRes.status === 200) {
      const parsed = await ghIoRes.json()
      return { reason: 'hydrated_github_io_fallback', fallbackState: parsed }
    }
  } catch {
    // Fall back to empty cold start while custom-domain TLS finishes provisioning
  }

  return { reason: 'pages_tls_provisioning', fallbackState: null }
}

export async function hydrateLiveState (options = {}) {
  const env = options.env ?? process.env
  const nowInstant = toInstant(options.nowInstant ?? Temporal.Now.instant())
  const stateUrl = options.stateUrl ?? env.LIVE_STATE_URL ?? DEFAULT_LIVE_STATE_URL
  const allowColdStart = options.allowColdStart !== undefined
    ? Boolean(options.allowColdStart)
    : (env.ALLOW_COLD_START === '1' || env.ALLOW_COLD_START === 'true')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  const retryDelayMs = options.retryDelayMs ?? 1500
  const sleepFn = options.sleepFn ?? defaultSleep
  const extraAllowedOrigins = options.extraAllowedOrigins ?? []
  const userAgent = options.userAgent ?? USER_AGENT

  const requestUrl = appendCacheBuster(stateUrl, nowInstant.epochMilliseconds, extraAllowedOrigins)

  let lastError = null
  let hadNetworkFailure = false
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res
    try {
      res = await fetchImpl(requestUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: 'application/json',
          'cache-control': 'no-cache, no-store, max-age=0',
          pragma: 'no-cache',
          'user-agent': userAgent
        }
      })
    } catch (err) {
      hadNetworkFailure = true
      lastError = new Error(`Live state hydration network error: ${formatFetchError(err)}`)
      if (attempt === 1) {
        await sleepFn(retryDelayMs)
        continue
      }
      break
    }

    if (res.status === 404) {
      return {
        coldStart: true,
        reason: 'http_404',
        state: createEmptyState(nowInstant)
      }
    }

    if (res.status === 200) {
      let parsed
      try {
        parsed = await res.json()
        const normalized = normalizeHydratedState(parsed, nowInstant)
        return {
          coldStart: false,
          reason: 'hydrated_live',
          state: normalized
        }
      } catch (err) {
        lastError = new Error(`Corrupt live state JSON from ${stateUrl}: ${err.message}`)
        break
      }
    }

    if (isRetryableStatus(res.status) && attempt === 1) {
      await sleepFn(retryDelayMs)
      continue
    }

    lastError = new Error(`Live state hydration failed with HTTP ${res.status} from ${stateUrl}`)
    break
  }

  if (allowColdStart) {
    return {
      coldStart: true,
      reason: 'allow_cold_start_override',
      warning: lastError?.message ?? 'Fallback cold start',
      state: createEmptyState(nowInstant)
    }
  }

  // Automatic bootstrap detection on first deploy / custom-domain TLS provisioning:
  // Only permits cold start if GitHub's API confirms 0 prior github-pages deployments
  // or a custom-domain certificate not yet in "approved" state. Once live, fails closed.
  if (hadNetworkFailure) {
    const bootstrap = await detectUnbootstrappedPages({
      githubRepository: options.githubRepository ?? env.GITHUB_REPOSITORY,
      githubToken: options.githubToken ?? env.GITHUB_TOKEN,
      fetchImpl,
      nowInstant,
      timeoutMs,
      userAgent
    })
    if (bootstrap) {
      if (bootstrap.fallbackState) {
        return {
          coldStart: false,
          reason: bootstrap.reason,
          warning: lastError?.message ?? null,
          state: normalizeHydratedState(bootstrap.fallbackState, nowInstant)
        }
      }
      return {
        coldStart: true,
        reason: bootstrap.reason,
        warning: lastError?.message ?? null,
        state: createEmptyState(nowInstant)
      }
    }
  }

  throw lastError ?? new Error(`Live state hydration failed from ${stateUrl}`)
}
