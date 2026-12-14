import { escapeXml } from './badge.js'
import { toInstant } from './cron.js'

export const DEFAULT_SITE_URL = 'https://cron.codin.gg'
export const MAX_FEED_INCIDENTS = 50

const REJECTION_OUTCOMES = new Set([
  'unauthorized',
  'not_found',
  'misconfigured_workflow',
  'transient_error'
])

export function deriveIncidents ({
  previousIncidents = [],
  previousSchedules = {},
  nextSchedules = {},
  nowInstant = Temporal.Now.instant(),
  siteUrl = DEFAULT_SITE_URL,
  maxIncidents = MAX_FEED_INCIDENTS
}) {
  const nowIso = toInstant(nowInstant).toString()
  const baseUrl = siteUrl.replace(/\/+$/, '')
  const fresh = []

  for (const [key, next] of Object.entries(nextSchedules)) {
    const prev = previousSchedules[key] ?? {}
    const repoSlug = `${next.owner}/${next.repo}`
    const wfLabel = `${repoSlug} (${next.workflow})`
    const targetUrl = `${baseUrl}/#target-${encodeURIComponent(next.targetId)}`

    // 1. New or changed dispatch rejection (401/403/404/422/5xx)
    if (
      REJECTION_OUTCOMES.has(next.lastOutcome) &&
      (prev.lastOutcome !== next.lastOutcome || prev.lastAttemptedSlotIso !== next.lastAttemptedSlotIso) &&
      next.dispatchedThisTick
    ) {
      fresh.push({
        id: `urn:cron.codin.gg:rejection:${key}:${next.lastAttemptedSlotIso || nowIso}:${next.lastOutcome}`,
        type: 'dispatch_rejected',
        severity: next.lastOutcome === 'transient_error' ? 'warning' : 'critical',
        targetId: next.targetId,
        scheduleKey: key,
        title: `[${next.lastBadgeLabel || next.lastOutcome}] Dispatch rejected for ${wfLabel}`,
        summary: `${wfLabel} on branch "${next.branch}" returned ${next.lastBadgeLabel || next.lastOutcome} for slot ${next.lastAttemptedSlotIso || nowIso}: ${next.lastMessage || 'Dispatch failed'}.`,
        url: targetUrl,
        publishedAt: nowIso
      })
    }

    // 2. Newly observed missed slot windows (e.g. external metronome outage)
    if (Array.isArray(next.newlyMissedSlots) && next.newlyMissedSlots.length > 0) {
      const count = next.newlyMissedSlots.length
      const firstMissed = next.newlyMissedSlots[0]
      const lastMissed = next.newlyMissedSlots[count - 1]
      fresh.push({
        id: `urn:cron.codin.gg:missed:${key}:${lastMissed}`,
        type: 'slots_missed',
        severity: 'warning',
        targetId: next.targetId,
        scheduleKey: key,
        title: `Missed ${count} scheduled slot${count === 1 ? '' : 's'} for ${wfLabel}`,
        summary: `${count} cron window${count === 1 ? '' : 's'} (${firstMissed} to ${lastMissed}) elapsed without dispatch; historical backfill skipped per no-stampede invariant.`,
        url: targetUrl,
        publishedAt: nowIso
      })
    }

    // 3. Recovery transition back to healthy
    const prevFailing = prev.metrics?.health === 'failing' || prev.metrics?.health === 'degraded' || REJECTION_OUTCOMES.has(prev.lastOutcome)
    const nowHealthy = next.metrics?.health === 'healthy' && next.lastOutcome === 'dispatched'
    if (prevFailing && nowHealthy) {
      fresh.push({
        id: `urn:cron.codin.gg:recovered:${key}:${next.lastDispatchedSlotIso || nowIso}`,
        type: 'recovered',
        severity: 'operational',
        targetId: next.targetId,
        scheduleKey: key,
        title: `[RECOVERED] ${wfLabel} resumed healthy workflow_dispatch delivery`,
        summary: `${wfLabel} accepted HTTP 204 workflow_dispatch for slot ${next.lastDispatchedSlotIso || nowIso}.`,
        url: targetUrl,
        publishedAt: nowIso
      })
    }
  }

  const seenIds = new Set()
  const merged = []
  for (const item of [...fresh, ...previousIncidents]) {
    if (!item || typeof item.id !== 'string' || seenIds.has(item.id)) continue
    seenIds.add(item.id)
    merged.push(item)
    if (merged.length >= maxIncidents) break
  }

  return merged
}

export function buildAtomFeed (incidents = [], options = {}) {
  const siteUrl = (options.siteUrl ?? DEFAULT_SITE_URL).replace(/\/+$/, '')
  const updatedAt = toInstant(options.updatedAt ?? Temporal.Now.instant()).toString()
  const title = options.title ?? 'cron.codin.gg — Workflow Dispatch Telemetry & Incident Feed'
  const subtitle = options.subtitle ?? 'Dispatch rejections (403/404/422), missed cron slot windows, and recoveries across allowlisted GitHub Actions pipelines.'

  const entriesXml = incidents.map(item => [
    '  <entry>',
    `    <id>${escapeXml(item.id)}</id>`,
    `    <title>${escapeXml(item.title)}</title>`,
    `    <updated>${escapeXml(item.publishedAt)}</updated>`,
    `    <published>${escapeXml(item.publishedAt)}</published>`,
    `    <link rel="alternate" type="text/html" href="${escapeXml(item.url)}"/>`,
    `    <category term="${escapeXml(item.type || 'incident')}"/>`,
    `    <summary type="text">${escapeXml(item.summary)}</summary>`,
    '  </entry>'
  ].join('\n')).join('\n')

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${escapeXml(`${siteUrl}/feed.xml`)}</id>`,
    `  <title>${escapeXml(title)}</title>`,
    `  <subtitle>${escapeXml(subtitle)}</subtitle>`,
    `  <updated>${escapeXml(updatedAt)}</updated>`,
    '  <author>',
    '    <name>CODIN.GG</name>',
    '    <uri>https://codin.gg</uri>',
    '  </author>',
    `  <link rel="self" type="application/atom+xml" href="${escapeXml(`${siteUrl}/feed.xml`)}"/>`,
    `  <link rel="alternate" type="text/html" href="${escapeXml(`${siteUrl}/`)}"/>`,
    `  <icon>${escapeXml(`${siteUrl}/favicon-32x32.png`)}</icon>`,
    entriesXml,
    '</feed>\n'
  ].filter(Boolean).join('\n')
}

export function buildJsonFeed (incidents = [], options = {}) {
  const siteUrl = (options.siteUrl ?? DEFAULT_SITE_URL).replace(/\/+$/, '')
  const title = options.title ?? 'cron.codin.gg — Workflow Dispatch Telemetry & Incident Feed'
  const description = options.subtitle ?? 'Dispatch rejections (403/404/422), missed cron slot windows, and recoveries across allowlisted GitHub Actions pipelines.'

  return {
    version: 'https://jsonfeed.org/version/1.1',
    title,
    home_page_url: `${siteUrl}/`,
    feed_url: `${siteUrl}/feed.json`,
    description,
    icon: `${siteUrl}/favicon.svg`,
    favicon: `${siteUrl}/favicon-32x32.png`,
    language: 'en-US',
    authors: [
      {
        name: 'CODIN.GG',
        url: 'https://codin.gg'
      }
    ],
    items: incidents.map(item => ({
      id: item.id,
      url: item.url,
      title: item.title,
      content_text: item.summary,
      date_published: item.publishedAt,
      tags: [item.type, item.severity, item.targetId].filter(Boolean)
    }))
  }
}
