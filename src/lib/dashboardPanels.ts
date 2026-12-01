/**
 * The arithmetic behind the dashboard's three chart panels (lane map, load status, weekly volume). Pure and relative
 * imports only, so it is tested without a browser.
 */
import type { OpenLoadCounts } from './dashboardOpenLoads'
import type { LegacyMonthPayload } from './dashboardRollupLegacy'

/** Rough centre of each state as [longitude, latitude]: where a lane starts or ends on the map. */
export const STATE_CENTROIDS: Record<string, [number, number]> = {
  AL: [-86.8, 32.8], AK: [-150.5, 64.2], AZ: [-111.7, 34.2], AR: [-92.4, 34.9], CA: [-119.5, 37.2],
  CO: [-105.5, 39.0], CT: [-72.7, 41.6], DE: [-75.5, 39.0], DC: [-77.0, 38.9], FL: [-81.7, 28.6],
  GA: [-83.4, 32.7], HI: [-157.5, 20.5], ID: [-114.6, 44.4], IL: [-89.2, 40.0], IN: [-86.3, 39.9],
  IA: [-93.5, 42.0], KS: [-98.4, 38.5], KY: [-85.3, 37.5], LA: [-92.0, 31.0], ME: [-69.2, 45.3],
  MD: [-76.8, 39.0], MA: [-71.8, 42.3], MI: [-84.7, 43.3], MN: [-94.3, 46.3], MS: [-89.7, 32.7],
  MO: [-92.5, 38.4], MT: [-109.6, 47.0], NE: [-99.8, 41.5], NV: [-116.6, 39.3], NH: [-71.6, 43.7],
  NJ: [-74.5, 40.2], NM: [-106.0, 34.4], NY: [-75.5, 42.9], NC: [-79.4, 35.5], ND: [-100.5, 47.5],
  OH: [-82.8, 40.3], OK: [-97.5, 35.6], OR: [-120.5, 44.0], PA: [-77.8, 40.9], RI: [-71.5, 41.7],
  SC: [-80.9, 33.9], SD: [-100.2, 44.4], TN: [-86.3, 35.8], TX: [-99.3, 31.4], UT: [-111.7, 39.3],
  VT: [-72.7, 44.0], VA: [-78.8, 37.5], WA: [-120.5, 47.4], WV: [-80.6, 38.6], WI: [-89.9, 44.6], WY: [-107.5, 43.0],
}

/** The part of a board row the lane map reads. */
export interface LaneRow {
  /** First pickup's `YYYY-MM-DD…`. */
  shipDate?: string | null
  fromState?: string | null
  toState?: string | null
  voidedAt?: string | null
}

export interface LaneNode { state: string; lon: number; lat: number; loads: number }
export interface LaneArc { from: string; to: string; loads: number }
export interface LaneMapData {
  /** Loads picked up in the period with a known pickup and delivery state. */
  placed: number
  /** Loads picked up in the period that are left off the map: a state was missing or not a US state. */
  unplaced: number
  nodes: LaneNode[]
  /** The busiest lanes between two different states, busiest first. */
  arcs: LaneArc[]
}

const MAX_ARCS = 14

const stateOf = (s: string | null | undefined): string | null => {
  const code = (s ?? '').trim().toUpperCase()
  return STATE_CENTROIDS[code] ? code : null
}

/**
 * Where the period's loads went: every non-voided load picked up from `from` to `to` (inclusive `YYYY-MM-DD`) with
 * a pickup and a delivery state. A state's dot grows with the loads that start or end there; the arcs are the busiest
 * state-to-state lanes.
 */
export function laneMapFrom(rows: readonly LaneRow[], from: string, to: string): LaneMapData {
  const byState = new Map<string, number>()
  const byLane = new Map<string, number>()
  let placed = 0
  let unplaced = 0
  for (const r of rows) {
    if (r.voidedAt) continue
    const day = (r.shipDate ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < from || day > to) continue
    const a = stateOf(r.fromState)
    const b = stateOf(r.toState)
    if (!a || !b) { unplaced++; continue }
    placed++
    byState.set(a, (byState.get(a) ?? 0) + 1)
    if (b !== a) {
      byState.set(b, (byState.get(b) ?? 0) + 1)
      byLane.set(`${a}>${b}`, (byLane.get(`${a}>${b}`) ?? 0) + 1)
    }
  }
  const nodes = [...byState.entries()]
    .map(([state, loads]) => ({ state, lon: STATE_CENTROIDS[state][0], lat: STATE_CENTROIDS[state][1], loads }))
    .sort((x, y) => y.loads - x.loads || x.state.localeCompare(y.state))
  const arcs = [...byLane.entries()]
    .map(([k, loads]) => { const [f, t] = k.split('>'); return { from: f, to: t, loads } })
    .sort((x, y) => y.loads - x.loads || `${x.from}${x.to}`.localeCompare(`${y.from}${y.to}`))
    .slice(0, MAX_ARCS)
  return { placed, unplaced, nodes, arcs }
}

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

/** A curve between two points, bowed upward in proportion to its length so lanes read as arcs. */
export function arcPath(a: readonly [number, number], b: readonly [number, number]): string {
  const mx = (a[0] + b[0]) / 2
  const my = (a[1] + b[1]) / 2
  const dist = Math.hypot(b[0] - a[0], b[1] - a[1])
  return `M ${a[0].toFixed(1)} ${a[1].toFixed(1)} Q ${mx.toFixed(1)} ${(my - dist * 0.28).toFixed(1)} ${b[0].toFixed(1)} ${b[1].toFixed(1)}`
}

/** Round the tallest bar up to a tidy axis maximum (1, 2, 2.5, 5 or 10 times a power of ten; never under 4). */
export function axisMax(max: number): number {
  if (max <= 4) return 4
  const pow = 10 ** Math.floor(Math.log10(max))
  for (const m of [1, 2, 2.5, 5, 10]) if (max <= m * pow) return m * pow
  return 10 * pow
}
