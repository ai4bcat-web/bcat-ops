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
