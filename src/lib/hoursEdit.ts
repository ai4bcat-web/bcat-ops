/**
 * Hand edits to a time card, as pure arithmetic: what the office typed in, and what it means for the row.
 *
 * Times are Chicago wall time on the row's work day. A clock-out at or before the clock-in is the next morning.
 * Hours follow the two times when they change, and may then be overridden (an unpaid lunch).
 */
import { chicagoLocalToIso } from './billingSettingsForm'
import { decimalHours, isOpenShift, rowMinutes, STANDARD_DAY_MINUTES, type TimeClockKind, type TimeClockRow } from './timeClock'

export interface DayDraft {
  /** Null while adding a new entry. */
  id: string | null
  driverId: string
  date: string
  kind: TimeClockKind
  /** 'HH:MM' Chicago, or '' for none. */
  clockIn: string
  clockOut: string
  hours: string
  note: string
}

export interface DayValues {
  minutes: number | null
  /** Present only when the clock times are being written. */
  clockInAt?: string | null
  clockOutAt?: string | null
  note: string
}

export type Resolved = { ok: true; values: DayValues } | { ok: false; error: string }

const PTO_STAMP = /\s*\(?PTO (?:entered|approved) by \S+?\)?$/

export function wallTime(iso: string | null | undefined): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return ''
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Chicago' }).format(new Date(iso))
}

function nextDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

/** The two instants for a pair of wall times; either side may be absent. */
export function instants(date: string, clockIn: string, clockOut: string): { inAt: string | null; outAt: string | null } {
  const inAt = clockIn ? chicagoLocalToIso(`${date}T${clockIn}`) : null
  const outAt = clockOut ? chicagoLocalToIso(`${clockIn && clockOut <= clockIn ? nextDay(date) : date}T${clockOut}`) : null
  return { inAt, outAt }
}

export function draftFor(row: TimeClockRow): DayDraft {
  return {
    id: row.id,
    driverId: row.driverId,
    date: row.workDate,
    kind: row.kind,
    clockIn: wallTime(row.clockInAt),
    clockOut: wallTime(row.clockOutAt),
    hours: isOpenShift(row) ? '' : String(decimalHours(rowMinutes(row))),
    note: row.kind === 'PTO' ? (row.note ?? '').replace(PTO_STAMP, '') : row.note ?? '',
  }
}

export function blankDraft(driverId: string, date: string): DayDraft {
  return { id: null, driverId, date, kind: 'WORK', clockIn: '', clockOut: '', hours: '', note: '' }
}

/** Apply typing to a draft. New times recompute the hours; a new type resets what only the old one had. */
export function patchDraft(draft: DayDraft, patch: Partial<DayDraft>): DayDraft {
  const next = { ...draft, ...patch }
  if (patch.kind && patch.kind !== draft.kind) {
    return { ...next, clockIn: '', clockOut: '', hours: patch.kind === 'WORK' ? '' : String(STANDARD_DAY_MINUTES / 60) }
  }
  if (('clockIn' in patch || 'clockOut' in patch) && next.clockIn && next.clockOut) {
    const { inAt, outAt } = instants(next.date, next.clockIn, next.clockOut)
    if (inAt && outAt) next.hours = String(decimalHours((Date.parse(outAt) - Date.parse(inAt)) / 60_000))
  }
  return next
}

/** What to write, or why not. `original` is the row being corrected; absent when adding. */
export function resolveDraft(draft: DayDraft, original: TimeClockRow | null, today: string): Resolved {
  const note = draft.note.trim().slice(0, 400)
  const fail = (error: string): Resolved => ({ ok: false, error })
  const before = original ? draftFor(original) : null
  const timesChanged = !before || before.clockIn !== draft.clockIn || before.clockOut !== draft.clockOut
  const isWork = draft.kind === 'WORK'

  if (!original && isWork && draft.date > today) return fail('Worked hours cannot be entered for a future day')

  // A running shift whose start is being fixed, or just annotated: it stays running.
  if (original && isOpenShift(original) && !draft.clockOut && draft.hours.trim() === '') {
    if (!draft.clockIn) return fail('Enter a clock-out time, or keep the clock-in time')
    return {
      ok: true,
      values: { minutes: null, note, ...(timesChanged ? { clockInAt: instants(draft.date, draft.clockIn, '').inAt, clockOutAt: null } : {}) },
    }
  }

  if (isWork && Boolean(draft.clockIn) !== Boolean(draft.clockOut)) {
    return fail(draft.clockIn ? 'Enter a clock-out time too' : 'Enter a clock-in time too')
  }
  const hours = Number(draft.hours)
  if (draft.hours.trim() === '' || !Number.isFinite(hours) || hours < 0 || hours > 24) return fail('Hours must be between 0 and 24')
  if (!original && hours === 0) return fail('Hours must be more than zero')

  const values: DayValues = { minutes: Math.round(hours * 60), note }
  // Untouched times keep their exact instants (seconds and all).
  if (isWork && timesChanged) {
    const { inAt, outAt } = instants(draft.date, draft.clockIn, draft.clockOut)
    if (outAt && Date.parse(outAt) > Date.now()) return fail('Clock-out cannot be in the future')
    values.clockInAt = inAt
    values.clockOutAt = outAt
  }
  return { ok: true, values }
}
