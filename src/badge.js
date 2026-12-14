// BRAND.md §2.3 & §3: Crisp 90-degree flat-square SVG badges (zero rx, shape-rendering="crispEdges").

export const BADGE_COLORS = Object.freeze({
  labelBg: '#18181b',
  healthy: '#16a34a',
  degraded: '#d97706',
  failing: '#dc2626',
  pending: '#71717a',
  inactive: '#71717a'
})

export function escapeXml (value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function measureTextWidth (text) {
  // Crisp monospace/Verdana 11px width approximation with comfortable horizontal padding
  const chars = String(text).length
  return Math.max(36, Math.round(chars * 6.8 + 14))
}

export function formatLagShort (seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return null
  if (seconds < 60) return `${Math.round(seconds)}s`
  const mins = Math.floor(seconds / 60)
  const rem = Math.round(seconds % 60)
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`
}

export function formatPctShort (pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return null
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`
}

export function renderCrispBadgeSvg ({ label, value, color, title }) {
  const safeLabel = String(label || 'cron')
  const safeValue = String(value || 'pending')
  const fill = color || BADGE_COLORS.pending
  const accessibleTitle = title || `${safeLabel}: ${safeValue}`

  const labelWidth = measureTextWidth(safeLabel)
  const valueWidth = measureTextWidth(safeValue)
  const totalWidth = labelWidth + valueWidth

  const labelCenter = Math.round(labelWidth / 2)
  const valueCenter = labelWidth + Math.round(valueWidth / 2)

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${escapeXml(accessibleTitle)}">`,
    `  <title>${escapeXml(accessibleTitle)}</title>`,
    '  <g shape-rendering="crispEdges">',
    `    <rect width="${labelWidth}" height="20" fill="${BADGE_COLORS.labelBg}"/>`,
    `    <rect x="${labelWidth}" width="${valueWidth}" height="20" fill="${fill}"/>`,
    '  </g>',
    '  <g fill="#ffffff" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,DejaVu Sans Mono,monospace" font-size="11">',
    `    <text x="${labelCenter}" y="14">${escapeXml(safeLabel)}</text>`,
    `    <text x="${valueCenter}" y="14" font-weight="700">${escapeXml(safeValue)}</text>`,
    '  </g>',
    '</svg>\n'
  ].join('\n')
}

export function buildTargetBadge (scheduleRecord) {
  const label = 'cron'
  if (!scheduleRecord || scheduleRecord.active === false) {
    return renderCrispBadgeSvg({
      label,
      value: 'paused',
      color: BADGE_COLORS.inactive,
      title: 'cron: paused'
    })
  }

  const health = scheduleRecord.metrics?.health ?? 'pending'
  const pct = formatPctShort(scheduleRecord.metrics?.deliveryRatioPct)
  const lag = formatLagShort(scheduleRecord.metrics?.p50LagSeconds)

  if (health === 'failing') {
    const errLabel = scheduleRecord.lastBadgeLabel && scheduleRecord.lastBadgeLabel !== '204 OK'
      ? scheduleRecord.lastBadgeLabel.toLowerCase()
      : (pct ? `${pct} failing` : 'failing')
    return renderCrispBadgeSvg({
      label,
      value: errLabel,
      color: BADGE_COLORS.failing
    })
  }

  if (pct) {
    const value = lag ? `${pct} · ${lag}` : pct
    const color = health === 'degraded' ? BADGE_COLORS.degraded : BADGE_COLORS.healthy
    return renderCrispBadgeSvg({ label, value, color })
  }

  if (scheduleRecord.lastOutcome === 'dispatched') {
    return renderCrispBadgeSvg({
      label,
      value: '204 ok',
      color: BADGE_COLORS.healthy
    })
  }

  return renderCrispBadgeSvg({
    label,
    value: 'pending',
    color: BADGE_COLORS.pending
  })
}

export function buildGlobalBadge (summary = {}) {
  const label = 'cron.codin.gg'
  const health = summary.overallHealth ?? 'pending'
  const pct = formatPctShort(summary.deliveryRatioPct)
  const lag = formatLagShort(summary.medianLagSeconds)
  const activeCount = summary.activeTargets ?? 0

  const color = BADGE_COLORS[health] ?? BADGE_COLORS.pending
  let value
  if (pct) {
    value = lag ? `${pct} · ${lag}` : `${pct} · ${activeCount} targets`
  } else {
    value = activeCount > 0 ? `${activeCount} targets · ready` : 'pending'
  }

  return renderCrispBadgeSvg({ label, value, color })
}
