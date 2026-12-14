const FIELD_SPECS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 }
]

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const MINUTE_MS = 60_000

function parseStrictInt (token, fieldName) {
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid integer "${token}" in cron ${fieldName} field`)
  }
  return Number.parseInt(token, 10)
}

function parseField (rawField, spec) {
  if (!rawField || rawField.startsWith(',') || rawField.endsWith(',')) {
    throw new Error(`Invalid empty segment in cron ${spec.name} field`)
  }

  const isWildcard = rawField === '*'
  const values = new Set()
  const parts = rawField.split(',')

  for (const part of parts) {
    if (!part) {
      throw new Error(`Invalid empty list item in cron ${spec.name} field`)
    }

    const slashParts = part.split('/')
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax "${part}" in cron ${spec.name} field`)
    }

    const [rangePart, stepPart] = slashParts
    let step = 1
    if (stepPart !== undefined) {
      step = parseStrictInt(stepPart, spec.name)
      if (step < 1) {
        throw new Error(`Step must be >= 1 in cron ${spec.name} field`)
      }
    }

    let start
    let end
    if (rangePart === '*') {
      start = spec.min
      end = spec.max
    } else if (rangePart.includes('-')) {
      const dashParts = rangePart.split('-')
      if (dashParts.length !== 2 || !dashParts[0] || !dashParts[1]) {
        throw new Error(`Invalid range "${part}" in cron ${spec.name} field`)
      }
      start = parseStrictInt(dashParts[0], spec.name)
      end = parseStrictInt(dashParts[1], spec.name)
      if (start > end) {
        throw new Error(`Range start ${start} exceeds end ${end} in cron ${spec.name} field`)
      }
    } else {
      start = parseStrictInt(rangePart, spec.name)
      end = stepPart !== undefined ? spec.max : start
    }

    if (start < spec.min || end > spec.max) {
      throw new Error(`Value out of bounds (${spec.min}-${spec.max}) in cron ${spec.name} field: "${part}"`)
    }

    for (let v = start; v <= end; v += step) {
      values.add(spec.name === 'dayOfWeek' && v === 7 ? 0 : v)
    }
  }

  const sorted = [...values].sort((a, b) => a - b)
  return {
    isWildcard,
    values: sorted,
    set: new Set(sorted)
  }
}

export function parseCron (expression) {
  if (expression && typeof expression === 'object' && expression._isParsedCron === true) {
    return expression
  }
  if (typeof expression !== 'string') {
    throw new Error('Cron expression must be a string')
  }
  const normalized = expression.trim().replace(/\s+/g, ' ')
  if (!normalized) {
    throw new Error('Cron expression must not be empty')
  }
  const fields = normalized.split(' ')
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields, received ${fields.length}: "${expression}"`)
  }

  const minute = parseField(fields[0], FIELD_SPECS[0])
  const hour = parseField(fields[1], FIELD_SPECS[1])
  const dayOfMonth = parseField(fields[2], FIELD_SPECS[2])
  const month = parseField(fields[3], FIELD_SPECS[3])
  const dayOfWeek = parseField(fields[4], FIELD_SPECS[4])

  // Reject impossible calendar combinations when day-of-week is unrestricted
  // and day-of-month cannot occur in any selected month (e.g. "0 0 31 2 *").
  if (dayOfWeek.isWildcard && !dayOfMonth.isWildcard) {
    const minDom = dayOfMonth.values[0]
    const anyReachableMonth = month.values.some(m => MAX_DAYS_PER_MONTH[m] >= minDom)
    if (!anyReachableMonth) {
      throw new Error(`Cron expression defines an impossible calendar date: "${normalized}"`)
    }
  }

  return Object.freeze({
    _isParsedCron: true,
    expression: normalized,
    minutes: Object.freeze(minute.values),
    hours: Object.freeze(hour.values),
    daysOfMonth: Object.freeze(dayOfMonth.values),
    months: Object.freeze(month.values),
    daysOfWeek: Object.freeze(dayOfWeek.values),
    minuteSet: minute.set,
    hourSet: hour.set,
    domSet: dayOfMonth.set,
    monthSet: month.set,
    dowSet: dayOfWeek.set,
    domWildcard: dayOfMonth.isWildcard,
    dowWildcard: dayOfWeek.isWildcard
  })
}

export function toInstant (value) {
  if (value instanceof Temporal.Instant) return value
  if (typeof value === 'string') return Temporal.Instant.from(value)
  throw new Error('Expected a Temporal.Instant or ISO-8601 instant string')
}

export function truncateToMinute (instantLike) {
  const instant = toInstant(instantLike)
  const truncatedMs = Math.floor(instant.epochMilliseconds / MINUTE_MS) * MINUTE_MS
  return Temporal.Instant.fromEpochMilliseconds(truncatedMs)
}

function matchesDay (schedule, plainDateOrZdt) {
  const domMatch = schedule.domSet.has(plainDateOrZdt.day)
  const dowMatch = schedule.dowSet.has(plainDateOrZdt.dayOfWeek % 7)
  if (!schedule.domWildcard && !schedule.dowWildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

export function matchesInstant (cronOrExpr, instantLike) {
  const schedule = parseCron(cronOrExpr)
  const instant = toInstant(instantLike)
  const zdt = instant.toZonedDateTimeISO('UTC')
  if (!schedule.minuteSet.has(zdt.minute)) return false
  if (!schedule.hourSet.has(zdt.hour)) return false
  if (!schedule.monthSet.has(zdt.month)) return false
  return matchesDay(schedule, zdt)
}

export function latestSlotInWindow (cronOrExpr, nowInstantLike, windowMinutes = 15) {
  if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) {
    throw new Error('windowMinutes must be an integer between 1 and 1440')
  }
  const schedule = parseCron(cronOrExpr)
  const nowInstant = toInstant(nowInstantLike)
  const windowStart = nowInstant.subtract({ minutes: windowMinutes })
  let cursor = truncateToMinute(nowInstant)

  while (Temporal.Instant.compare(cursor, windowStart) > 0) {
    if (matchesInstant(schedule, cursor)) {
      return cursor
    }
    cursor = cursor.subtract({ minutes: 1 })
  }
  return null
}

export function nextSlot (cronOrExpr, afterInstantLike) {
  const schedule = parseCron(cronOrExpr)
  const afterInstant = toInstant(afterInstantLike)
  let dt = truncateToMinute(afterInstant)
    .add({ minutes: 1 })
    .toZonedDateTimeISO('UTC')
    .toPlainDateTime()

  const maxYear = dt.year + 8

  while (dt.year <= maxYear) {
    if (!schedule.monthSet.has(dt.month)) {
      dt = dt.with({ day: 1, hour: 0, minute: 0 }).add({ months: 1 })
      continue
    }

    if (!matchesDay(schedule, dt)) {
      dt = dt.with({ hour: 0, minute: 0 }).add({ days: 1 })
      continue
    }

    if (!schedule.hourSet.has(dt.hour)) {
      const nextHour = schedule.hours.find(h => h > dt.hour)
      if (nextHour !== undefined) {
        dt = dt.with({ hour: nextHour, minute: schedule.minutes[0] })
      } else {
        dt = dt.with({ hour: 0, minute: 0 }).add({ days: 1 })
      }
      continue
    }

    if (!schedule.minuteSet.has(dt.minute)) {
      const nextMin = schedule.minutes.find(m => m > dt.minute)
      if (nextMin !== undefined) {
        dt = dt.with({ minute: nextMin })
      } else {
        dt = dt.with({ minute: 0 }).add({ hours: 1 })
      }
      continue
    }

    return dt.toZonedDateTime('UTC').toInstant()
  }

  throw new Error(`No matching cron slot found within 8 years for "${schedule.expression}"`)
}

export function previousSlot (cronOrExpr, beforeInstantLike, { inclusive = false } = {}) {
  const schedule = parseCron(cronOrExpr)
  const refInstant = toInstant(beforeInstantLike)
  const truncated = truncateToMinute(refInstant)
  const startInstant = inclusive && Temporal.Instant.compare(truncated, refInstant) <= 0
    ? truncated
    : (Temporal.Instant.compare(truncated, refInstant) < 0 && !inclusive ? truncated : truncated.subtract({ minutes: 1 }))

  let dt = startInstant.toZonedDateTimeISO('UTC').toPlainDateTime()
  const minYear = dt.year - 8
  const lastHour = schedule.hours[schedule.hours.length - 1]
  const lastMinute = schedule.minutes[schedule.minutes.length - 1]

  while (dt.year >= minYear) {
    if (!schedule.monthSet.has(dt.month)) {
      const prevMonthEnd = dt.with({ day: 1, hour: lastHour, minute: lastMinute }).subtract({ days: 1 })
      dt = prevMonthEnd
      continue
    }

    if (!matchesDay(schedule, dt)) {
      dt = dt.with({ hour: lastHour, minute: lastMinute }).subtract({ days: 1 })
      continue
    }

    if (!schedule.hourSet.has(dt.hour)) {
      let prevHour
      for (let i = schedule.hours.length - 1; i >= 0; i--) {
        if (schedule.hours[i] < dt.hour) {
          prevHour = schedule.hours[i]
          break
        }
      }
      if (prevHour !== undefined) {
        dt = dt.with({ hour: prevHour, minute: lastMinute })
      } else {
        dt = dt.with({ hour: lastHour, minute: lastMinute }).subtract({ days: 1 })
      }
      continue
    }

    if (!schedule.minuteSet.has(dt.minute)) {
      let prevMin
      for (let i = schedule.minutes.length - 1; i >= 0; i--) {
        if (schedule.minutes[i] < dt.minute) {
          prevMin = schedule.minutes[i]
          break
        }
      }
      if (prevMin !== undefined) {
        dt = dt.with({ minute: prevMin })
      } else {
        dt = dt.with({ minute: lastMinute }).subtract({ hours: 1 })
      }
      continue
    }

    return dt.toZonedDateTime('UTC').toInstant()
  }

  throw new Error(`No previous cron slot found within 8 years for "${schedule.expression}"`)
}

export function recentSlots (cronOrExpr, upToInstantLike, count = 96) {
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw new Error('count must be an integer between 1 and 1000')
  }
  const schedule = parseCron(cronOrExpr)
  const slots = []
  let cursor = previousSlot(schedule, upToInstantLike, { inclusive: true })
  slots.push(cursor)

  for (let i = 1; i < count; i++) {
    cursor = previousSlot(schedule, cursor, { inclusive: false })
    slots.push(cursor)
  }

  return slots.reverse()
}

export function estimateMinIntervalMinutes (cronOrExpr) {
  const schedule = parseCron(cronOrExpr)

  const dailyMinutes = []
  for (const h of schedule.hours) {
    for (const m of schedule.minutes) {
      dailyMinutes.push(h * 60 + m)
    }
  }

  let minGap = Infinity
  for (let i = 1; i < dailyMinutes.length; i++) {
    const diff = dailyMinutes[i] - dailyMinutes[i - 1]
    if (diff < minGap) minGap = diff
  }

  // Scan a 2-year leap + non-leap calendar span (2024-01-01 through 2025-12-31)
  // to find the exact minimum day-to-day gap between matching calendar dates.
  let cursorDate = Temporal.PlainDate.from('2024-01-01')
  const endDate = Temporal.PlainDate.from('2026-01-10')
  let prevMatchIndex = -1
  let minDayGap = Infinity
  let dayIndex = 0

  while (Temporal.PlainDate.compare(cursorDate, endDate) <= 0) {
    if (schedule.monthSet.has(cursorDate.month) && matchesDay(schedule, cursorDate)) {
      if (prevMatchIndex !== -1) {
        const gap = dayIndex - prevMatchIndex
        if (gap < minDayGap) minDayGap = gap
        if (minDayGap === 1) break
      }
      prevMatchIndex = dayIndex
    }
    cursorDate = cursorDate.add({ days: 1 })
    dayIndex++
  }

  if (Number.isFinite(minDayGap)) {
    const firstOfDay = dailyMinutes[0]
    const lastOfDay = dailyMinutes[dailyMinutes.length - 1]
    const crossDayGap = minDayGap * 1440 + firstOfDay - lastOfDay
    if (crossDayGap < minGap) minGap = crossDayGap
  } else if (!Number.isFinite(minGap)) {
    // Rare schedules that only match once every >= 4 years (e.g. Feb 29 on a fixed weekday)
    const first = nextSlot(schedule, '2024-01-01T00:00:00Z')
    const second = nextSlot(schedule, first)
    minGap = Math.round((second.epochMilliseconds - first.epochMilliseconds) / MINUTE_MS)
  }

  return minGap
}
