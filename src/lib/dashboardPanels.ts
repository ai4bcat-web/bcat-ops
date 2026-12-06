/**
 * The arithmetic behind the dashboard's chart panels (load status, weekly volume). Pure and relative
 * imports only, so it is tested without a browser.
 */
import type { OpenLoadCounts } from './dashboardOpenLoads'
import type { LegacyMonthPayload } from './dashboardRollupLegacy'

// ── Load status ──────────────────────────────────────────────────────────────

export interface StatusSlice { key: string; label: string; value: number }

/**
 * One donut of where the work stands: the loads delivered in the period (the same count as the Total loads card)
 * and, beside them, every load that is open right now by where it is (the Shipments board's working set, the same
 * counts as the open-loads strip). Held loads get their own slice; drafts and tenders are left out, they are not work.
 */
export function loadStatusSlices(deliveredInPeriod: number, open: OpenLoadCounts): StatusSlice[] {
  return [
    { key: 'delivered', label: 'Delivered', value: deliveredInPeriod },
    { key: 'in-transit', label: 'In transit', value: open.inTransit },
    { key: 'at-pickup', label: 'At pickup', value: open.atPickup },
    { key: 'at-delivery', label: 'At delivery', value: open.atDelivery },
    { key: 'booked', label: 'Booked', value: open.booked },
    { key: 'not-covered', label: 'Not covered yet', value: open.notCovered },
    { key: 'held', label: 'On hold', value: open.held },
  ]
}

// ── Weekly volume ────────────────────────────────────────────────────────────

export interface WeekBar { start: string; label: string; loads: number; partial: boolean }

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `YYYY-MM-DD` n days after `day` (calendar arithmetic in UTC, so no daylight-saving drift). */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

/** The Sunday on or before `day` (the app's pay week runs Sunday to Saturday). */
export function weekStart(day: string): string {
  const [y, m, d] = day.split('-').map(Number)
  return addDays(day, -new Date(Date.UTC(y, m - 1, d)).getUTCDay())
}

/** `YYYY-MM` of each month a run of `weeks` weeks ending at `today` touches, oldest first. */
export function monthsForWeeks(today: string, weeks: number): string[] {
  const first = addDays(weekStart(today), -7 * (weeks - 1)).slice(0, 7)
  const last = today.slice(0, 7)
  const out: string[] = []
  let [y, m] = first.split('-').map(Number)
  const [ly, lm] = last.split('-').map(Number)
  while (y < ly || (y === ly && m <= lm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`)
    m += 1
    if (m > 12) { m = 1; y += 1 }
  }
  return out
}

/**
 * Loads delivered per week for the last `weeks` weeks (Sunday to Saturday), the last bar being the week in progress.
 * Counted from the same stored month rows as the Total loads card, so a week's bar adds up to what that card counts
 * for the same days: a load counts on its delivery day and a voided one counts nowhere.
 */
export function weeklyLoadVolume(payloads: readonly LegacyMonthPayload[], today: string, weeks = 6): WeekBar[] {
  const thisWeek = weekStart(today)
  const bars: WeekBar[] = []
  for (let i = weeks - 1; i >= 0; i--) {
    const start = addDays(thisWeek, -7 * i)
    const end = addDays(start, 6)
    let loads = 0
    for (const p of payloads) {
      for (const [day, pairs] of Object.entries(p.days)) {
        if (day < start || day > end || day > today) continue
        for (const v of Object.values(pairs)) loads += v.n
      }
    }
    const [, m, d] = start.split('-').map(Number)
    bars.push({ start, label: i === 0 ? 'This week' : `${MONTH_ABBR[m - 1]} ${d}`, loads, partial: i === 0 })
  }
  return bars
}

// ── Drawing helpers ──────────────────────────────────────────────────────────

/** Round the tallest bar up to a tidy axis maximum (1, 2, 2.5, 5 or 10 times a power of ten; never under 4). */
export function axisMax(max: number): number {
  if (max <= 4) return 4
  const pow = 10 ** Math.floor(Math.log10(max))
  for (const m of [1, 2, 2.5, 5, 10]) if (max <= m * pow) return m * pow
  return 10 * pow
}
