/** Helpers for the dashboard's month-over-month view: the month columns and the change between two of them. */

const NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export interface MomMonth { key: string; label: string; partial: boolean }

/** The last `n` calendar months ending with the one `today` (YYYY-MM-DD) is in, oldest first; that last one is partial. */
export function momMonths(today: string, n = 6): MomMonth[] {
  const [y, m] = today.split('-').map(Number)
  const out: MomMonth[] = []
  for (let k = n - 1; k >= 0; k--) {
    const d = new Date(y, m - 1 - k, 1)
    out.push({
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
      label: `${NAMES[d.getMonth()]}${d.getMonth() === 0 || k === n - 1 ? ` ${String(d.getFullYear()).slice(2)}` : ''}`,
      partial: k === 0,
    })
  }
  return out
}

/** Adds `amount(row)` into the month `monthOf(row)` names; rows outside the given months, or with no month, are dropped. */
export function sumByMonth<T>(rows: readonly T[], months: readonly MomMonth[], monthOf: (r: T) => string | null | undefined, amount: (r: T) => number): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(months.map((m) => [m.key, 0]))
  for (const r of rows) {
    const k = monthOf(r)?.slice(0, 7)
    if (k && k in out) out[k] += amount(r)
  }
  return out
}

/** Percent change from `prev` to `cur`, or null when there is nothing to compare against. */
export function pctChange(prev: number, cur: number): number | null {
  if (prev === 0) return cur === 0 ? 0 : null
  return Math.round(((cur - prev) / Math.abs(prev)) * 100)
}
