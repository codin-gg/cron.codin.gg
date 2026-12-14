import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BADGE_COLORS,
  buildGlobalBadge,
  buildTargetBadge,
  escapeXml,
  formatLagShort,
  formatPctShort
} from '../src/badge.js'

test('SVG badges enforce zero rx rounded corners, shape-rendering="crispEdges", and XML escaping', () => {
  assert.equal(escapeXml('<a&"b\'>'), '&lt;a&amp;&quot;b&apos;&gt;')
  assert.equal(formatLagShort(null), null)
  assert.equal(formatLagShort(14), '14s')
  assert.equal(formatLagShort(120), '2m')
  assert.equal(formatLagShort(125), '2m5s')
  assert.equal(formatPctShort(null), null)
  assert.equal(formatPctShort(100), '100%')
  assert.equal(formatPctShort(98.4), '98.4%')

  const healthySvg = buildTargetBadge({
    active: true,
    metrics: { health: 'healthy', deliveryRatioPct: 100, p50LagSeconds: 12 }
  })
  assert.match(healthySvg, /shape-rendering="crispEdges"/)
  assert.doesNotMatch(healthySvg, /\brx=/)
  assert.match(healthySvg, new RegExp(BADGE_COLORS.healthy))
  assert.match(healthySvg, /100% · 12s/)

  const degradedSvg = buildTargetBadge({
    active: true,
    metrics: { health: 'degraded', deliveryRatioPct: 96.5, p50LagSeconds: 75 }
  })
  assert.match(degradedSvg, new RegExp(BADGE_COLORS.degraded))
  assert.match(degradedSvg, /96\.5% · 1m15s/)

  const failingSvg = buildTargetBadge({
    active: true,
    lastBadgeLabel: '422 YAML',
    metrics: { health: 'failing', deliveryRatioPct: null, p50LagSeconds: null }
  })
  assert.match(failingSvg, new RegExp(BADGE_COLORS.failing))
  assert.match(failingSvg, /422 yaml/)

  const pausedSvg = buildTargetBadge({ active: false })
  assert.match(pausedSvg, /paused/)

  const dispatchedOnlySvg = buildTargetBadge({
    active: true,
    lastOutcome: 'dispatched',
    metrics: { health: 'healthy', deliveryRatioPct: null, p50LagSeconds: null }
  })
  assert.match(dispatchedOnlySvg, /204 ok/)

  const pendingSvg = buildTargetBadge({ active: true, metrics: { health: 'pending' } })
  assert.match(pendingSvg, /pending/)

  const globalReady = buildGlobalBadge({ activeTargets: 4, overallHealth: 'pending' })
  assert.match(globalReady, /4 targets · ready/)

  const globalLive = buildGlobalBadge({
    activeTargets: 4,
    overallHealth: 'healthy',
    deliveryRatioPct: 100,
    medianLagSeconds: 15
  })
  assert.match(globalLive, /100% · 15s/)
})
