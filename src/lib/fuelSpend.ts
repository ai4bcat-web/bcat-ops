/** Fuel spend (dollars) this week and this month to date, each against the same days of the period before. */
export interface FuelTx { transactionDate: string; amount: number; itemCategory?: string; fuelType?: string }

// Fuel = diesel, DEF and the other fuel codes; scale and cash advances are not (same rule as the Expenses page).
const FUEL_TYPES = new Set(['ULSD', 'FUEL', 'DEFD', 'BIO', 'B5', 'B20', 'REG', 'PREM', 'DSL'])
export function isFuelSpend(t: FuelTx): boolean {
  if (t.itemCategory === 'FUEL') return true
  if (t.itemCategory === 'SCALE' || t.itemCategory === 'CASH_ADVANCE') return false
  return FUEL_TYPES.has((t.fuelType ?? '').toUpperCase())
}

const parse = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)) }
const fmt = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (s: string, n: number) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d) }

export interface FuelSpend {
  week: number; lastWeekSame: number; lastWeekTotal: number
  month: number; lastMonthSame: number; lastMonthTotal: number
}

/** Weeks run Sunday to Saturday. `today` is YYYY-MM-DD. */
export function fuelSpend(txs: FuelTx[], today: string): FuelSpend {
  const dow = parse(today).getUTCDay()
  const weekStart = addDays(today, -dow)
  const prevWeekStart = addDays(weekStart, -7)
  const prevWeekSame = addDays(today, -7)
  const [y, m, d] = today.split('-').map(Number)
  const monthStart = `${y}-${String(m).padStart(2, '0')}-01`
  const py = m === 1 ? y - 1 : y
  const pm = m === 1 ? 12 : m - 1
  const prevStart = `${py}-${String(pm).padStart(2, '0')}-01`
  const prevSame = `${py}-${String(pm).padStart(2, '0')}-${String(Math.min(d, new Date(py, pm, 0).getDate())).padStart(2, '0')}`
  const out: FuelSpend = { week: 0, lastWeekSame: 0, lastWeekTotal: 0, month: 0, lastMonthSame: 0, lastMonthTotal: 0 }
  for (const t of txs) {
    if (!isFuelSpend(t)) continue
    const dt = t.transactionDate
    if (dt >= weekStart && dt <= today) out.week += t.amount
    else if (dt >= prevWeekStart && dt < weekStart) { out.lastWeekTotal += t.amount; if (dt <= prevWeekSame) out.lastWeekSame += t.amount }
    if (dt >= monthStart && dt <= today) out.month += t.amount
    else if (dt >= prevStart && dt < monthStart) { out.lastMonthTotal += t.amount; if (dt <= prevSame) out.lastMonthSame += t.amount }
  }
  return out
}

export type FuelFleet = 'LOCAL' | 'BOX_TRUCK' | 'OTHER'
export interface FuelingTrucks { total: number; byFleet: Record<FuelFleet, number> }

/**
 * Distinct trucks with a fuel purchase since the week began (Sunday) through `today`, by fleet.
 * `fleetOf` maps a transaction to its truck's key and fleet; transactions it cannot place count under OTHER by unit/card.
 */
export function fuelingTrucks(txs: (FuelTx & { truckId?: string; unitNumber?: string; cardNumber?: string })[], today: string, fleetOf: (t: { truckId?: string; unitNumber?: string }) => FuelFleet | null): FuelingTrucks {
  const weekStart = addDays(today, -parse(today).getUTCDay())
  const seen = new Map<string, FuelFleet>()
  for (const t of txs) {
    if (!isFuelSpend(t) || t.transactionDate < weekStart || t.transactionDate > today) continue
    const key = t.truckId ?? (t.unitNumber ? `u:${t.unitNumber}` : t.cardNumber ? `c:${t.cardNumber}` : null)
    if (!key || seen.has(key)) continue
    seen.set(key, fleetOf(t) ?? 'OTHER')
  }
  const byFleet: Record<FuelFleet, number> = { LOCAL: 0, BOX_TRUCK: 0, OTHER: 0 }
  for (const f of seen.values()) byFleet[f]++
  return { total: seen.size, byFleet }
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Fuel spend per month for the last `n` months, the current one to date and marked partial. */
export function fuelTrend(txs: FuelTx[], today: string, n = 6) {
  const [y, m] = today.split('-').map(Number)
  const out: { month: string; label: string; value: number; partial?: boolean }[] = []
  for (let k = n - 1; k >= 0; k--) {
    const d = new Date(y, m - 1 - k, 1)
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    let value = 0
    for (const t of txs) if (isFuelSpend(t) && t.transactionDate.startsWith(month) && (k > 0 || t.transactionDate <= today)) value += t.amount
    out.push({ month, label: `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`, value, partial: k === 0 })
  }
  return out
}
