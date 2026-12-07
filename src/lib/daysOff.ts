/**
 * Approved days off, as the office sees them beside a driver: one plain "Day off", never
 * whether it was PTO or an ordinary day off, and never anything about pay or a balance.
 *
 * Only APPROVED full days count (a driver's pending or denied request never shows). An
 * early or late start is not a day off, so it stays out.
 */
import { addDaysISO, describeRange, isApproved, rangesOverlap } from './timeOff'

export interface DayOffRange { start: string; end: string }

interface AvailabilityLike {
  driverId: string
  type: string
  startDate: string
  endDate: string
  status?: string | null
}

/** A full day off, PTO or not. */
const isDayOff = (type: string): boolean => type === 'FULL_DAY_OFF' || type === 'PTO'

/**
 * The driver's approved days off that have not ended, soonest first. Back-to-back and
 * overlapping rows merge into one range, so a PTO day next to an ordinary day off reads as one stretch.
 */
export function approvedDaysOff(rows: readonly AvailabilityLike[], driverId: string, today: string): DayOffRange[] {
  const mine = rows
    .filter((r) => r.driverId === driverId && isApproved(r) && isDayOff(r.type) && r.endDate >= today)
    .map((r) => ({ start: r.startDate, end: r.endDate }))
    .sort((a, b) => a.start.localeCompare(b.start))
  const out: DayOffRange[] = []
  for (const r of mine) {
    const last = out[out.length - 1]
    if (last && r.start <= addDaysISO(last.end, 1)) { if (r.end > last.end) last.end = r.end } else out.push({ ...r })
  }
  return out
}

/** Whether the date falls inside any of the ranges. */
export function isOffOn(ranges: readonly DayOffRange[], date: string): boolean {
  return ranges.some((r) => rangesOverlap(r.start, r.end, date, date))
}

/** Which of `days` (YYYY-MM-DD) the driver has approved time off, across every approved range (past ones too). */
export function offDaysOf(rows: readonly AvailabilityLike[], driverId: string, days: readonly string[]): string[] {
  if (!driverId) return []
  const ranges = approvedDaysOff(rows, driverId, '0000-01-01')
  return [...new Set(days)].filter((d) => d && isOffOn(ranges, d)).sort()
}

/** The sentence shown when someone is put on a day they are off. */
export function offConflictText(driverName: string, days: readonly string[]): string {
  return `${driverName} has approved time off ${days.map((d) => describeRange(d, d)).join(', ')}, so they can't be assigned that day. Change or delete the time off first if that's wrong.`
}

/** "Off today" while a day off is under way, else "Off Dec 3" for the next one; null when none is coming. */
export function offBadgeText(ranges: readonly DayOffRange[], today: string): string | null {
  if (ranges.length === 0) return null
  if (isOffOn(ranges, today)) return 'Off today'
  return `Off ${describeRange(ranges[0].start, ranges[0].start)}`
}

/** "Dec 3, Dec 10 – Dec 12" for the first few; "+2 more" when the rest do not fit. */
export function daysOffText(ranges: readonly DayOffRange[], max = 4): string {
  const shown = ranges.slice(0, max).map((r) => describeRange(r.start, r.end))
  const more = ranges.length - shown.length
  return more > 0 ? `${shown.join(', ')} +${more} more` : shown.join(', ')
}
