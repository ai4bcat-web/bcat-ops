/**
 * Fuel in detail: spend, gallons and cost per gallon, this week against the same days last week and this month
 * against the same days last month, plus the weekly and monthly cost-per-gallon trend. Spend counts every fuel line
 * (diesel and DEF, the dashboard's fuel rule); gallons and cost per gallon are DIESEL only, because DEF is a different
 * product at a different price and would drag the average.
 */
import { isFuelSpend, type FuelTx } from './fuelSpend'

export interface FuelDetailTx extends FuelTx { quantity?: number }

/** DEF (diesel exhaust fluid) is bought by the gallon too, but it is not what a truck burns. */
const isDef = (t: FuelDetailTx) => (t.fuelType ?? '').toUpperCase() === 'DEFD'

export interface FuelPeriod {
  /** Dollars across every fuel line. */
  spend: number
  /** Diesel gallons. */
  gallons: number
  /** Dollars across the diesel lines only. */
  dieselSpend: number
  /** Dollars per diesel gallon; null when no diesel was bought. */
  cpg: number | null
}

const parse = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)) }
const fmt = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (s: string, n: number) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d) }
const pad = (n: number) => String(n).padStart(2, '0')

/** Fuel lines dated from `start` through `end` (inclusive, YYYY-MM-DD). */
export function fuelPeriod(txs: readonly FuelDetailTx[], start: string, end: string): FuelPeriod {
  let spend = 0, gallons = 0, dieselSpend = 0
  for (const t of txs) {
    if (!isFuelSpend(t) || t.transactionDate < start || t.transactionDate > end) continue
    spend += t.amount
    if (!isDef(t)) { dieselSpend += t.amount; gallons += t.quantity ?? 0 }
  }
  return { spend, gallons, dieselSpend, cpg: gallons > 0 ? dieselSpend / gallons : null }
}

export interface FuelComparison { label: string; prevLabel: string; cur: FuelPeriod; prev: FuelPeriod }

/** Weeks run Sunday to Saturday. `today` is YYYY-MM-DD. */
export function fuelDetail(txs: readonly FuelDetailTx[], today: string): { week: FuelComparison; month: FuelComparison } {
  const weekStart = addDays(today, -parse(today).getUTCDay())
  const prevWeekStart = addDays(weekStart, -7)
  const [y, m, d] = today.split('-').map(Number)
  const py = m === 1 ? y - 1 : y
  const pm = m === 1 ? 12 : m - 1
  const prevSameDay = Math.min(d, new Date(py, pm, 0).getDate())
  return {
    week: {
      label: 'This week to date', prevLabel: 'Same days last week',
      cur: fuelPeriod(txs, weekStart, today), prev: fuelPeriod(txs, prevWeekStart, addDays(today, -7)),
    },
    month: {
      label: 'This month to date', prevLabel: 'Same days last month',
      cur: fuelPeriod(txs, `${y}-${pad(m)}-01`, today), prev: fuelPeriod(txs, `${py}-${pad(pm)}-01`, `${py}-${pad(pm)}-${pad(prevSameDay)}`),
    },
  }
}

export interface CpgPoint { key: string; label: string; value: number; partial: boolean }

/** Dollars per diesel gallon for each of the last `n` weeks (Sunday start), oldest first; weeks with no diesel are left out. */
export function weeklyCpg(txs: readonly FuelDetailTx[], today: string, n = 8): CpgPoint[] {
  const weekStart = addDays(today, -parse(today).getUTCDay())
  const out: CpgPoint[] = []
  for (let k = n - 1; k >= 0; k--) {
    const start = addDays(weekStart, -7 * k)
    const p = fuelPeriod(txs, start, k === 0 ? today : addDays(start, 6))
    if (p.cpg != null) out.push({ key: start, label: `Week of ${parse(start).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}`, value: p.cpg, partial: k === 0 })
  }
  return out
}

/** Dollars per diesel gallon for each of the last `n` months, oldest first; the current month runs to today. */
export function monthlyCpg(txs: readonly FuelDetailTx[], today: string, n = 6): CpgPoint[] {
  const [y, m] = today.split('-').map(Number)
  const out: CpgPoint[] = []
  for (let k = n - 1; k >= 0; k--) {
    const dt = new Date(Date.UTC(y, m - 1 - k, 1))
    const key = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}`
    const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate()
    const p = fuelPeriod(txs, `${key}-01`, k === 0 ? today : `${key}-${pad(last)}`)
    if (p.cpg != null) out.push({ key, label: dt.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }), value: p.cpg, partial: k === 0 })
  }
  return out
}
