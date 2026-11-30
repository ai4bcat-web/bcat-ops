/**
 * A hand-entered correction to one driver's PTO balance, for days taken before the days were
 * logged in the app (or when the exact dates are not known).
 *
 * It lives on the driver (`Driver.ptoAdjustment`, one calendar year) and moves the balance only.
 * There is no time card row behind it, so it never reaches hours or pay. Logged PTO days still
 * count on top of it.
 *
 *  - carriedOverMinutes: used time that is not on a time card; counts as used in `year`.
 *  - allowanceDays: replaces the allowance from the hire date for `year` (also used when the
 *    hire date is blank). Null/absent means the hire-date rule decides.
 */
export const PTO_ADJUSTMENT_MINUTES_PER_DAY = 480

export interface PtoAdjustment {
  year: string
  carriedOverMinutes: number
  allowanceDays?: number | null
  note?: string | null
  by?: string | null
  at?: string | null
}

/** AppSync hands an a.json() field back as an object or as a (possibly double-encoded) string. */
export function parsePtoAdjustment(raw: unknown): PtoAdjustment | null {
  let v: unknown = raw
  for (let i = 0; i < 2 && typeof v === 'string'; i++) {
    try { v = JSON.parse(v) } catch { return null }
  }
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const year = typeof o.year === 'string' ? o.year : typeof o.year === 'number' ? String(o.year) : ''
  if (!/^\d{4}$/.test(year)) return null
  const carried = Number(o.carriedOverMinutes ?? 0)
  const allowance = o.allowanceDays == null || o.allowanceDays === '' ? null : Number(o.allowanceDays)
  if (!Number.isFinite(carried) || carried < 0) return null
  if (allowance !== null && (!Number.isFinite(allowance) || allowance < 0)) return null
  return {
    year,
    carriedOverMinutes: Math.round(carried),
    allowanceDays: allowance,
    note: typeof o.note === 'string' ? o.note : null,
    by: typeof o.by === 'string' ? o.by : null,
    at: typeof o.at === 'string' ? o.at : null,
  }
}

/** The adjustment for `year`, or null when none is recorded for that year. */
export function adjustmentForYear(raw: unknown, year: string | number): PtoAdjustment | null {
  const adj = parsePtoAdjustment(raw)
  return adj && adj.year === String(year) ? adj : null
}

/** Days carried over in `year`. */
export function carriedOverDays(raw: unknown, year: string | number): number {
  const adj = adjustmentForYear(raw, year)
  return adj ? Math.round((adj.carriedOverMinutes / PTO_ADJUSTMENT_MINUTES_PER_DAY) * 100) / 100 : 0
}

/** "Carried over (entered by ryne@bcatcorp.com, Nov 30, 2026)". */
export function carriedOverLabel(adj: PtoAdjustment): string {
  const when = adj.at ? new Date(adj.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' }) : ''
  const parts = [adj.by ? `entered by ${adj.by}` : '', when].filter(Boolean)
  return parts.length ? `Carried over (${parts.join(', ')})` : 'Carried over'
}
