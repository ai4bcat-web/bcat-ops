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
