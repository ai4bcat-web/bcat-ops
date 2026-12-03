/**
 * Stop appointments run forwards: a later stop may not be booked before the stop ahead
 * of it. On the same day the clock times are not compared when:
 *   - either stop is first-come-first-served, so the two windows can overlap (a 6am–3pm
 *     FCFS delivery after a 7am pickup; Ryne, 2026-11-13);
 *   - either stop has no time yet (Pending is stored as midnight, which is not a time);
 *   - either stop is NEED (TBD): its time is only the one asked for, nothing is booked.
 * An earlier *day* is still refused — that is a typo.
 *
 * Shared by the shipment form (local `YYYY-MM-DDTHH:mm` input values) and
 * tms-shipment-actions (ISO UTC instants).
 */

const FCFS = /\bfcfs\b/i

export interface StopOrderInput {
  appt?: string | null
  apptType?: string | null
  hours?: string | null
  contact?: { hours?: unknown } | null
}

/** FCFS from the appointment type or the stop's hours text ("FCFS 06:00 TO 15:00"). */
export function isFcfsStop(s: StopOrderInput): boolean {
  if ((s.apptType ?? '').toLowerCase() === 'fcfs') return true
  const contactHours = typeof s.contact?.hours === 'string' ? s.contact.hours : ''
  return FCFS.test(s.hours ?? '') || FCFS.test(contactHours)
}

const CHICAGO_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
})

/**
 * Calendar day of an appointment. An instant with a zone (`Z` / `±hh:mm`) is read in
 * America/Chicago so an evening time doesn't roll into tomorrow; a zone-less wall-clock
 * value (the form's datetime-local input) is already local, so its date part is the day.
 */
export function apptDay(value: string): string | null {
  const v = value.trim()
  if (!v) return null
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(v)) {
    const t = Date.parse(v)
    return Number.isFinite(t) ? CHICAGO_DAY.format(new Date(t)) : null
  }
  return /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null
}

const CHICAGO_HM = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

/** A booked-able clock time: not date-only, and not the midnight a date-only appointment is stored as. */
function hasClockTime(value: string): boolean {
  const v = value.trim()
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(v)) {
    const t = Date.parse(v)
    return Number.isFinite(t) && CHICAGO_HM.format(new Date(t)) !== '00:00'
  }
  return v.length > 10 && v.slice(11, 16) !== '00:00'
}

/** True when this stop's clock time says nothing about the order of the two stops. */
function dayOnly(s: StopOrderInput & { appt: string }): boolean {
  return isFcfsStop(s) || (s.apptType ?? '').toLowerCase() === 'tbd' || !hasClockTime(s.appt)
}

function instant(value: string): number {
  const v = value.trim()
  // Zone-less wall-clock values compare as strings of the same shape; parse them as UTC
  // so both sides of a pair move together.
  return Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(v) ? v : `${v.length === 10 ? `${v}T00:00` : v}Z`)
}

/** True when `next` is booked before `prev` in a way the order rule refuses. */
export function stopsOutOfOrder(prev: StopOrderInput, next: StopOrderInput): boolean {
  if (!prev.appt || !next.appt) return false
  const a = instant(prev.appt)
  const b = instant(next.appt)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b >= a) return false
  if (dayOnly(prev as StopOrderInput & { appt: string }) || dayOnly(next as StopOrderInput & { appt: string })) {
    const da = apptDay(prev.appt)
    const db = apptDay(next.appt)
    if (da && db && db >= da) return false
  }
  return true
}
