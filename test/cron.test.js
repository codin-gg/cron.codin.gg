import assert from 'node:assert/strict'
import test from 'node:test'
import {
  estimateMinIntervalMinutes,
  latestSlotInWindow,
  matchesInstant,
  nextSlot,
  parseCron,
  previousSlot,
  recentSlots,
  toInstant,
  truncateToMinute
} from '../src/cron.js'

test('parseCron parses wildcards, lists, ranges, steps, and Sunday=0/7', () => {
  const parsed = parseCron('  3,18,33,48  0-12/6  1-5  */3  0,7 ')
  assert.equal(parsed.expression, '3,18,33,48 0-12/6 1-5 */3 0,7')
  assert.deepEqual(parsed.minutes, [3, 18, 33, 48])
  assert.deepEqual(parsed.hours, [0, 6, 12])
  assert.deepEqual(parsed.daysOfMonth, [1, 2, 3, 4, 5])
  assert.deepEqual(parsed.months, [1, 4, 7, 10])
  assert.deepEqual(parsed.daysOfWeek, [0])
  assert.equal(parsed.domWildcard, false)
  assert.equal(parsed.dowWildcard, false)
  assert.equal(parseCron(parsed), parsed)
})

test('parseCron supports offset step syntax N/S and rejects malformed expressions', () => {
  const offsetStep = parseCron('4/15 * * * *')
  assert.deepEqual(offsetStep.minutes, [4, 19, 34, 49])

  assert.throws(() => parseCron(null), /must be a string/)
  assert.throws(() => parseCron('   '), /must not be empty/)
  assert.throws(() => parseCron('* * * *'), /exactly 5 fields/)
  assert.throws(() => parseCron('* * * * * *'), /exactly 5 fields/)
  assert.throws(() => parseCron(',5 * * * *'), /empty segment/)
  assert.throws(() => parseCron('1,,2 * * * *'), /empty list item/)
  assert.throws(() => parseCron('*/1/2 * * * *'), /Invalid step syntax/)
  assert.throws(() => parseCron('*/0 * * * *'), /Step must be >= 1/)
  assert.throws(() => parseCron('1-2-3 * * * *'), /Invalid range/)
  assert.throws(() => parseCron('10-5 * * * *'), /exceeds end/)
  assert.throws(() => parseCron('60 * * * *'), /out of bounds/)
  assert.throws(() => parseCron('* 24 * * *'), /out of bounds/)
  assert.throws(() => parseCron('* * 0 * *'), /out of bounds/)
  assert.throws(() => parseCron('* * * 13 *'), /out of bounds/)
  assert.throws(() => parseCron('* * * * 8'), /out of bounds/)
  assert.throws(() => parseCron('abc * * * *'), /Invalid integer/)
  assert.throws(() => parseCron('0 0 31 2 *'), /impossible calendar date/)
})

test('toInstant and truncateToMinute handle Temporal.Instant and ISO strings', () => {
  const inst = toInstant('2026-12-14T07:15:42.987Z')
  assert.equal(toInstant(inst), inst)
  assert.equal(truncateToMinute(inst).toString(), '2026-12-14T07:15:00Z')
  assert.throws(() => toInstant(12345), /Expected a Temporal\.Instant/)
})

test('matchesInstant honours POSIX DOM/DOW union vs wildcard intersection', () => {
  // 2026-12-14 is a Monday (dow=1, dom=14); 2026-12-15 is Tuesday (dow=2, dom=15)
  const unionExpr = '0 9 15 * 1'
  assert.equal(matchesInstant(unionExpr, '2026-12-14T09:00:00Z'), true)
  assert.equal(matchesInstant(unionExpr, '2026-12-15T09:00:00Z'), true)
  assert.equal(matchesInstant(unionExpr, '2026-12-16T09:00:00Z'), false)

  // Only DOW restricted
  assert.equal(matchesInstant('0 9 * * 1', '2026-12-14T09:00:00Z'), true)
  assert.equal(matchesInstant('0 9 * * 1', '2026-12-15T09:00:00Z'), false)

  // Only DOM restricted
  assert.equal(matchesInstant('0 9 15 * *', '2026-12-15T09:00:00Z'), true)
  assert.equal(matchesInstant('0 9 15 * *', '2026-12-14T09:00:00Z'), false)

  // Non-matching minute/hour/month
  assert.equal(matchesInstant('15 9 * 12 *', '2026-12-14T09:00:00Z'), false)
  assert.equal(matchesInstant('0 10 * 12 *', '2026-12-14T09:00:00Z'), false)
  assert.equal(matchesInstant('0 9 * 11 *', '2026-12-14T09:00:00Z'), false)
})

test('latestSlotInWindow resolves exact half-open (now - W, now] window without boundary overlap', () => {
  // Runner wakes up 19s after 07:15:00Z
  assert.equal(
    latestSlotInWindow('*/15 * * * *', '2026-12-14T07:15:19Z', 15)?.toString(),
    '2026-12-14T07:15:00Z'
  )

  // Hourly job at :00 checked at exact 07:15:00Z with 15m window must NOT re-match 07:00:00Z
  assert.equal(
    latestSlotInWindow('0 * * * *', '2026-12-14T07:15:00Z', 15),
    null
  )

  // Hourly job at :00 checked at 07:14:59Z with 15m window DOES still match 07:00:00Z
  assert.equal(
    latestSlotInWindow('0 * * * *', '2026-12-14T07:14:59Z', 15)?.toString(),
    '2026-12-14T07:00:00Z'
  )

  assert.throws(() => latestSlotInWindow('*/5 * * * *', '2026-12-14T07:15:00Z', 0), /windowMinutes/)
})

test('nextSlot, previousSlot, and recentSlots jump accurately across hours, months, and leap years', () => {
  assert.equal(
    nextSlot('*/15 * * * *', '2026-12-14T07:15:19Z').toString(),
    '2026-12-14T07:30:00Z'
  )
  assert.equal(
    nextSlot('30 2 * 3 *', '2026-12-14T07:15:00Z').toString(),
    '2027-03-01T02:30:00Z'
  )
  // Leap year Feb 29 jump (2026 -> 2028)
  assert.equal(
    nextSlot('0 12 29 2 *', '2026-03-01T00:00:00Z').toString(),
    '2028-02-29T12:00:00Z'
  )
  // Hour rollover when current hour matches but past last matching minute
  assert.equal(
    nextSlot('0,30 8,10 * * *', '2026-12-14T08:45:00Z').toString(),
    '2026-12-14T10:00:00Z'
  )
  // Day rollover when past last matching hour
  assert.equal(
    nextSlot('15 8,10 * * *', '2026-12-14T11:00:00Z').toString(),
    '2026-12-15T08:15:00Z'
  )

  // previousSlot inclusive vs exclusive & month/hour rollbacks
  assert.equal(
    previousSlot('*/15 * * * *', '2026-12-14T07:15:00Z', { inclusive: true }).toString(),
    '2026-12-14T07:15:00Z'
  )
  assert.equal(
    previousSlot('*/15 * * * *', '2026-12-14T07:15:00Z', { inclusive: false }).toString(),
    '2026-12-14T07:00:00Z'
  )
  assert.equal(
    previousSlot('30 14 * 3 *', '2026-12-14T07:15:00Z').toString(),
    '2026-03-31T14:30:00Z'
  )
  assert.equal(
    previousSlot('15,45 10,14 * * *', '2026-12-14T14:05:00Z').toString(),
    '2026-12-14T10:45:00Z'
  )
  assert.equal(
    previousSlot('15,45 10,14 * * *', '2026-12-14T08:00:00Z').toString(),
    '2026-12-13T14:45:00Z'
  )
  assert.equal(
    previousSlot('15 10 * * 1', '2026-12-16T12:00:00Z').toString(),
    '2026-12-14T10:15:00Z'
  )

  const recent = recentSlots('*/15 * * * *', '2026-12-14T01:00:00Z', 4)
  assert.deepEqual(
    recent.map(s => s.toString()),
    [
      '2026-12-14T00:15:00Z',
      '2026-12-14T00:30:00Z',
      '2026-12-14T00:45:00Z',
      '2026-12-14T01:00:00Z'
    ]
  )
  assert.throws(() => recentSlots('*/15 * * * *', '2026-12-14T01:00:00Z', 0), /count must be an integer/)
})

test('estimateMinIntervalMinutes catches cross-hour and cross-day cadence bypasses', () => {
  assert.equal(estimateMinIntervalMinutes('* * * * *'), 1)
  assert.equal(estimateMinIntervalMinutes('*/5 * * * *'), 5)
  assert.equal(estimateMinIntervalMinutes('*/15 * * * *'), 15)
  assert.equal(estimateMinIntervalMinutes('0 * * * *'), 60)
  assert.equal(estimateMinIntervalMinutes('0 */6 * * *'), 360)
  assert.equal(estimateMinIntervalMinutes('0 2 * * *'), 1440)

  // Cross-hour wrap bypass: 00:58 -> 01:02 is 4 minutes!
  assert.equal(estimateMinIntervalMinutes('2,58 * * * *'), 4)
  // Restricted to a single hour per day: 00:02 and 00:58 -> 56 minutes
  assert.equal(estimateMinIntervalMinutes('2,58 0 * * *'), 56)
  // Cross-midnight wrap on consecutive weekdays: Monday 23:58 -> Tuesday 00:02 = 4 minutes!
  assert.equal(estimateMinIntervalMinutes('2,58 0,23 * * 1,2'), 4)
  // Rare leap-day schedule (>= 4 years)
  assert.ok(estimateMinIntervalMinutes('0 0 29 2 *') >= 1440 * 365 * 4)
})
