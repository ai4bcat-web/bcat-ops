/** Maintenance spend this month to date, against the same days of last month and last month's full total. */
export interface MaintenanceMoM { mtd: number; lastSamePeriod: number; lastMonthTotal: number; delta: number; invoices: number }

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`

/** `today` is YYYY-MM-DD; amounts are cents; only invoices with a date count. */
export function maintenanceMoM(invoices: { date?: string; amount: number }[], today: string): MaintenanceMoM {
  const [y, m, d] = today.split('-').map(Number)
  const py = m === 1 ? y - 1 : y
  const pm = m === 1 ? 12 : m - 1
  const monthStart = iso(y, m, 1)
  const prevStart = iso(py, pm, 1)
  const prevDays = new Date(py, pm, 0).getDate()
  const prevSame = iso(py, pm, Math.min(d, prevDays))
  let mtd = 0, lastSamePeriod = 0, lastMonthTotal = 0, count = 0
  for (const i of invoices) {
    const dt = i.date
    if (!dt) continue
    if (dt >= monthStart && dt <= today) { mtd += i.amount; count++ }
    else if (dt >= prevStart && dt < monthStart) {
      lastMonthTotal += i.amount
      if (dt <= prevSame) lastSamePeriod += i.amount
    }
  }
  return { mtd, lastSamePeriod, lastMonthTotal, delta: mtd - lastSamePeriod, invoices: count }
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Maintenance per month for the last `n` months ending with the one `today` is in (that one to date, flagged partial). */
export function maintenanceTrend(invoices: { date?: string; amount: number }[], today: string, n = 6) {
  const [y, m] = today.split('-').map(Number)
  const out: { month: string; label: string; value: number; partial?: boolean }[] = []
  for (let k = n - 1; k >= 0; k--) {
    const d = new Date(y, m - 1 - k, 1)
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    const current = k === 0
    let value = 0
    for (const i of invoices) if (i.date && i.date.startsWith(month) && (!current || i.date <= today)) value += i.amount
    out.push({ month, label: `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`, value, partial: current })
  }
  return out
}
