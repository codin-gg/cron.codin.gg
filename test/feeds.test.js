import assert from 'node:assert/strict'
import test from 'node:test'
import { buildAtomFeed, buildJsonFeed, deriveIncidents } from '../src/feeds.js'

test('deriveIncidents emits dispatch rejections, missed slot windows, and recoveries without duplicate spam', () => {
  const now = '2026-12-14T09:00:20Z'
  const key = 'codin-gg-status::cron.yml'

  // 1. Rejection + missed slots
  const firstBatch = deriveIncidents({
    previousIncidents: [],
    previousSchedules: {
      [key]: { lastOutcome: 'dispatched', metrics: { health: 'healthy' } }
    },
    nextSchedules: {
      [key]: {
        targetId: 'codin-gg-status',
        owner: 'codin-gg',
        repo: 'status.codin.gg',
        branch: 'main',
        workflow: 'cron.yml',
        lastOutcome: 'misconfigured_workflow',
        lastBadgeLabel: '422 YAML',
        lastMessage: 'Missing workflow_dispatch trigger',
        lastAttemptedSlotIso: '2026-12-14T09:00:00Z',
        dispatchedThisTick: true,
        newlyMissedSlots: ['2026-12-14T08:30:00Z', '2026-12-14T08:45:00Z'],
        metrics: { health: 'failing' }
      }
    },
    nowInstant: now
  })

  assert.equal(firstBatch.length, 2)
  assert.equal(firstBatch[0].type, 'dispatch_rejected')
  assert.equal(firstBatch[1].type, 'slots_missed')

  // 2. Subsequent quiet tick without state change does not duplicate rejection
  const quietTick = deriveIncidents({
    previousIncidents: firstBatch,
    previousSchedules: {
      [key]: {
        lastOutcome: 'misconfigured_workflow',
        lastAttemptedSlotIso: '2026-12-14T09:00:00Z',
        metrics: { health: 'failing' }
      }
    },
    nextSchedules: {
      [key]: {
        targetId: 'codin-gg-status',
        owner: 'codin-gg',
        repo: 'status.codin.gg',
        branch: 'main',
        workflow: 'cron.yml',
        lastOutcome: 'misconfigured_workflow',
        lastAttemptedSlotIso: '2026-12-14T09:00:00Z',
        dispatchedThisTick: false,
        newlyMissedSlots: [],
        metrics: { health: 'failing' }
      }
    },
    nowInstant: '2026-12-14T09:05:20Z'
  })
  assert.equal(quietTick.length, 2)

  // 3. Recovery transition back to 204 healthy
  const recovered = deriveIncidents({
    previousIncidents: quietTick,
    previousSchedules: {
      [key]: { lastOutcome: 'misconfigured_workflow', metrics: { health: 'failing' } }
    },
    nextSchedules: {
      [key]: {
        targetId: 'codin-gg-status',
        owner: 'codin-gg',
        repo: 'status.codin.gg',
        branch: 'main',
        workflow: 'cron.yml',
        lastOutcome: 'dispatched',
        lastDispatchedSlotIso: '2026-12-14T09:15:00Z',
        dispatchedThisTick: true,
        newlyMissedSlots: [],
        metrics: { health: 'healthy' }
      }
    },
    nowInstant: '2026-12-14T09:15:18Z'
  })
  assert.equal(recovered.length, 3)
  assert.equal(recovered[0].type, 'recovered')
})

test('buildAtomFeed and buildJsonFeed emit spec-compliant RFC 4287 Atom 1.0 and JSON Feed 1.1', () => {
  const incidents = [
    {
      id: 'urn:cron.codin.gg:rejection:demo:1',
      type: 'dispatch_rejected',
      severity: 'critical',
      targetId: 'codin-gg-status',
      title: '[422 YAML] Dispatch rejected for codin-gg/status.codin.gg & <test>',
      summary: 'Branch "main" rejected workflow_dispatch.',
      url: 'https://cron.codin.gg/#target-codin-gg-status',
      publishedAt: '2026-12-14T09:00:20Z'
    }
  ]

  const atom = buildAtomFeed(incidents, { updatedAt: '2026-12-14T09:00:20Z' })
  assert.match(atom, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/)
  assert.match(atom, /&amp; &lt;test&gt;/)
  assert.match(atom, /<entry>/)

  const jf = buildJsonFeed(incidents)
  assert.equal(jf.version, 'https://jsonfeed.org/version/1.1')
  assert.equal(jf.items.length, 1)
  assert.deepEqual(jf.items[0].tags, ['dispatch_rejected', 'critical', 'codin-gg-status'])
})
