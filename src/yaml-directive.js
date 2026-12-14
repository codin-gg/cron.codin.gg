import { estimateMinIntervalMinutes, parseCron } from './cron.js'
import { buildWorkflowRawUrl, COMMUNITY_MIN_INTERVAL_MINUTES, USER_AGENT } from './validate.js'

export const CRON_DIRECTIVE_RE = /^\s*(?:workflow_dispatch\s*:.*?)?#\s*cron:\s*["']?([^"'\r\n#]+?)["']?\s*$/m

export function extractCronDirective (yamlText, options = {}) {
  const minIntervalMinutes = options.minIntervalMinutes ?? COMMUNITY_MIN_INTERVAL_MINUTES
  if (typeof yamlText !== 'string') {
    return { found: false, raw: null, cron: null, valid: false, error: null }
  }

  const match = CRON_DIRECTIVE_RE.exec(yamlText)
  if (!match) {
    return { found: false, raw: null, cron: null, valid: false, error: null }
  }

  const rawExpr = match[1].trim()
  try {
    const parsed = parseCron(rawExpr)
    const minInterval = estimateMinIntervalMinutes(parsed)
    if (minInterval < minIntervalMinutes) {
      return {
        found: true,
        raw: rawExpr,
        cron: null,
        valid: false,
        error: `YAML # cron "${parsed.expression}" fires every ${minInterval}m, below ${minIntervalMinutes}m floor`
      }
    }
    return {
      found: true,
      raw: rawExpr,
      cron: parsed.expression,
      valid: true,
      error: null
    }
  } catch (err) {
    return {
      found: true,
      raw: rawExpr,
      cron: null,
      valid: false,
      error: err.message
    }
  }
}

function resolveFallbackCron (workflowEntry, lastSyncedCron, minIntervalMinutes) {
  if (typeof lastSyncedCron === 'string') {
    try {
      const parsed = parseCron(lastSyncedCron)
      if (estimateMinIntervalMinutes(parsed) >= minIntervalMinutes) {
        return { cron: parsed.expression, source: 'yaml_comment' }
      }
    } catch {
      // Fall back to manifest cron below
    }
  }
  return { cron: workflowEntry.cron, source: 'manifest' }
}

export async function syncWorkflowCronDirective (target, workflowEntry, options = {}) {
  const minIntervalMinutes = options.minIntervalMinutes ?? COMMUNITY_MIN_INTERVAL_MINUTES
  const cachedEtag = options.cachedEtag ?? null
  const lastSyncedCron = options.lastSyncedCron ?? null

  if (!workflowEntry.syncFromYamlComment) {
    return {
      cron: workflowEntry.cron,
      source: 'manifest',
      etag: cachedEtag,
      status: 'disabled',
      warning: null
    }
  }

  const file = workflowEntry.file || (typeof workflowEntry.workflow === 'string' ? workflowEntry.workflow : null)
  if (!file) {
    const fallback = resolveFallbackCron(workflowEntry, lastSyncedCron, minIntervalMinutes)
    return {
      cron: fallback.cron,
      source: fallback.source,
      etag: cachedEtag,
      status: 'missing_file_path',
      warning: 'Workflow uses numeric ID without a YAML file path for comment discovery'
    }
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  const url = buildWorkflowRawUrl({
    owner: target.owner,
    repo: target.repo,
    branch: target.branch,
    file
  })

  const headers = {
    'user-agent': options.userAgent || USER_AGENT,
    accept: 'text/plain'
  }
  if (cachedEtag) {
    headers['if-none-match'] = cachedEtag
  }

  let res
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (err) {
    const fallback = resolveFallbackCron(workflowEntry, lastSyncedCron, minIntervalMinutes)
    return {
      cron: fallback.cron,
      source: fallback.source,
      etag: cachedEtag,
      status: 'fetch_error',
      warning: err?.message || 'Network timeout fetching workflow YAML'
    }
  }

  const nextEtag = res.headers?.get?.('etag') || cachedEtag

  if (res.status === 304) {
    const fallback = resolveFallbackCron(workflowEntry, lastSyncedCron, minIntervalMinutes)
    return {
      cron: fallback.cron,
      source: fallback.source,
      etag: nextEtag,
      status: 'not_modified',
      warning: null
    }
  }

  if (res.status !== 200) {
    const fallback = resolveFallbackCron(workflowEntry, lastSyncedCron, minIntervalMinutes)
    return {
      cron: fallback.cron,
      source: fallback.source,
      etag: cachedEtag,
      status: 'http_error',
      httpStatus: res.status,
      warning: `Raw workflow fetch returned HTTP ${res.status}`
    }
  }

  const yamlText = await res.text()
  const extracted = extractCronDirective(yamlText, { minIntervalMinutes })

  if (extracted.valid) {
    return {
      cron: extracted.cron,
      source: 'yaml_comment',
      etag: nextEtag,
      status: 'synced',
      warning: null
    }
  }

  if (!extracted.found) {
    return {
      cron: workflowEntry.cron,
      source: 'manifest',
      etag: nextEtag,
      status: 'no_directive',
      warning: null
    }
  }

  const fallback = resolveFallbackCron(workflowEntry, lastSyncedCron, minIntervalMinutes)
  return {
    cron: fallback.cron,
    source: fallback.source,
    etag: nextEtag,
    status: 'invalid_directive',
    warning: extracted.error
  }
}
