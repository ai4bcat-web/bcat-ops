/**
 * Was a truck profitable on a given day? (Ryne 2026-12-28, own trucks only.)
 *
 *   profit = revenue (pro-rated across the days the load was out)
 *          − diesel   (gallons burned × the fuel-card average $/gal)
 *          − driver   (hours worked × the driver's hourly rate)
 *          − fixed    (the truck's non-fuel monthly costs ÷ days in the month)
 *
 * Pure: the hook hands in rows already fetched. Money is DOLLARS on the way out (Load.rate is cents).
 *
 *  • Revenue: a load that picks up Monday and delivers Tuesday earns half on each day. The split is even
 *    across the calendar days from pickup to delivery (Chicago), capped at MAX_SPAN_DAYS so a load with a
 *    stale pickup date does not smear across weeks (it falls back to its delivery day).
 *  • Diesel: the day's Motive gallons when known, else miles ÷ the truck's own recent MPG (fleet MPG when
 *    the truck has none). Price is the fuel-card average over the trailing window: Σ amount ÷ Σ gallons.
 *  • Hours: TimeClockEntry WORK minutes of the truck's driver that day. A day with miles but no hours is
 *    flagged `noHours` and carries no driver cost rather than a made-up one.
 */

export const MAX_SPAN_DAYS = 4
export const PRICE_WINDOW_DAYS = 30
export const MPG_WINDOW_DAYS = 28

export interface TdTruck { truckId: string; unitNumber: string; driverId?: string | null; driverName?: string | null; /** False for a retired truck: it carries no cost on an idle day. */ active?: boolean }
export interface TdLoad {
  id: string
  /** What people call the load (PRO number), for the handoff note. */
  ref?: string | null
  /** CENTS */
  rate?: number | null
  pickupAppt?: string | null
  deliveryAppt?: string | null
  truckId?: string | null
  deliveryDriverId?: string | null
  pickupDriverId?: string | null
}
export interface TdMileage { truckId: string; periodStart: string; periodType: string; miles: number; gallons?: number | null }
export interface TdFuelTx { truckId?: string | null; transactionDate: string; amount: number; quantity?: number | null; itemCategory?: string | null; fuelType?: string | null }
export interface TdClock { driverId: string; workDate: string; kind?: string | null; minutes?: number | null; truckId?: string | null }

export interface TruckDayInput {
  /** YYYY-MM-DD inclusive */
  range: { start: string; end: string }
  today: string
  trucks: readonly TdTruck[]
  /** Driver id → truck id (Driver.assignedTruckId), for loads that carry no truck. */
  driverTruck: Readonly<Record<string, string | null | undefined>>
  loads: readonly TdLoad[]
  /** Driver id → name, for the handoff note. */
  driverNames?: Readonly<Record<string, string>>
  mileage: readonly TdMileage[]
  fuel: readonly TdFuelTx[]
  clock: readonly TdClock[]
  /** The driver's hourly rate on a day, or null when none is on file. */
  hourlyRate: (driverId: string, date: string) => number | null
  /** The truck's non-fuel cost for one day, dollars. Used when `fixedParts` is not given. */
  fixedPerDay: (truckId: string, date: string) => number
  /** The same cost split into labelled lines (loans, insurance, average maintenance, tolls, trailers...). When given, their sum is the day's fixed cost. */
  fixedParts?: (truckId: string, date: string) => { label: string; amount: number }[]
}

/** A load two trucks shared: one picked it up, the other delivered it. */
export interface Handoff {
  loadId: string
  ref: string | null
  /** Which end of the load this truck ran that day. */
  role: 'PICKUP' | 'DELIVERY'
  pickupBy: string | null
  deliveredBy: string | null
  /** Dollars of this day's revenue that came from the shared load. */
  amount: number
}

export type DayVerdict = 'PROFIT' | 'LOSS' | 'IDLE'

export interface TruckDay {
  truckId: string
  unitNumber: string
  driverName: string | null
  date: string
  revenue: number
  miles: number
  gallons: number | null
  gallonsEstimated: boolean
  fuel: number
  hours: number | null
  driverCost: number
  fixed: number
  /** What the fixed cost is made of, largest first. */
  fixedParts: { label: string; amount: number }[]
  profit: number
  revenuePerHour: number | null
  /** Hours the truck would need to earn its costs: (fuel + fixed) ÷ revenue-per-hour needed is not used; this is break-even revenue per hour. */
  breakEvenPerHour: number | null
  /** Loads this truck shared with another truck on this day (revenue already split between them). */
  handoffs: Handoff[]
  noHours: boolean
  noRate: boolean
  verdict: DayVerdict
}

export interface TruckDaySummary {
  truckId: string
  unitNumber: string
  driverName: string | null
  days: number
  profitableDays: number
  revenue: number
  fuel: number
  driverCost: number
  fixed: number
  profit: number
  miles: number
  hours: number
}

export interface TruckDayResult {
  days: TruckDay[]
  byTruck: TruckDaySummary[]
  dieselPerGallon: number | null
  fleetMpg: number | null
}

const MS = 86_400_000
const dayMs = (d: string) => Date.parse(`${d}T12:00:00Z`)
const addDays = (d: string, n: number) => new Date(dayMs(d) + n * MS).toISOString().slice(0, 10)
/** Monday to Friday: the days revenue and the fixed costs are counted on. */
export function isWeekday(date: string): boolean {
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay()
  return dow >= 1 && dow <= 5
}

/** How many weekdays fall in an inclusive range. */
export function weekdaysIn(start: string, end: string): number {
  let n = 0
  for (let d = start; d <= end; d = addDays(d, 1)) if (isWeekday(d)) n += 1
  return n
}

/** The weekday a day's money belongs to: itself, or the Monday after a Saturday or Sunday. */
export function bizDay(date: string): string {
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay()
  return dow === 6 ? addDays(date, 2) : dow === 0 ? addDays(date, 1) : date
}

const r2 = (n: number) => Math.round(n * 100) / 100

/** Chicago calendar day of an ISO instant or a plain date. */
export function chicagoDay(value: string | null | undefined): string | null {
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const t = Date.parse(value)
  if (!Number.isFinite(t)) return null
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t))
}

/**
 * The weekdays a load's revenue is spread over: pickup day through delivery day, with a Saturday or Sunday counted as
 * the Monday after it (revenue and expenses are made on weekdays), or just the delivery day.
 */
export function loadDays(load: Pick<TdLoad, 'pickupAppt' | 'deliveryAppt'>): string[] {
  const del = chicagoDay(load.deliveryAppt)
  if (!del) return []
  const pu = chicagoDay(load.pickupAppt)
  if (!pu || pu >= del) return [bizDay(del)]
  const n = Math.round((dayMs(del) - dayMs(pu)) / MS) + 1
  if (n > MAX_SPAN_DAYS) return [bizDay(del)]
  return [...new Set(Array.from({ length: n }, (_, i) => bizDay(addDays(pu, i))))]
}

/** Fuel-card average $/gal over the window ending on `today`: Σ amount ÷ Σ gallons of fuel rows. */
export function dieselPrice(fuel: readonly TdFuelTx[], today: string): number | null {
  const from = addDays(today, -PRICE_WINDOW_DAYS)
  let amount = 0, gallons = 0
  for (const t of fuel) {
    if (t.transactionDate < from || t.transactionDate > today) continue
    if (t.itemCategory && t.itemCategory !== 'FUEL') continue
    if (/^(DEFD|SCLE|CASH)/i.test(t.fuelType ?? '')) continue // DEF, scale and cash are not diesel
    const q = t.quantity ?? 0
    if (!(q > 0) || !(t.amount > 0)) continue
    amount += t.amount
    gallons += q
  }
  return gallons > 0 ? amount / gallons : null
}

function mpgByTruck(mileage: readonly TdMileage[], today: string): { byTruck: Map<string, number>; fleet: number | null } {
  const from = addDays(today, -MPG_WINDOW_DAYS)
  const acc = new Map<string, { miles: number; gal: number }>()
  let fm = 0, fg = 0
  for (const m of mileage) {
    if (m.periodType !== 'DAY' || m.periodStart < from || m.periodStart > today) continue
    if (!(m.miles > 0) || !((m.gallons ?? 0) > 0)) continue
    const a = acc.get(m.truckId) ?? { miles: 0, gal: 0 }
    a.miles += m.miles; a.gal += m.gallons as number
    acc.set(m.truckId, a)
    fm += m.miles; fg += m.gallons as number
  }
  const byTruck = new Map<string, number>()
  for (const [id, a] of acc) if (a.gal > 0 && a.miles / a.gal > 2 && a.miles / a.gal < 15) byTruck.set(id, a.miles / a.gal)
  return { byTruck, fleet: fg > 0 ? fm / fg : null }
}

export function calcTruckDays(input: TruckDayInput): TruckDayResult {
  const { range, today, trucks } = input
  const diesel = dieselPrice(input.fuel, today)
  const mpg = mpgByTruck(input.mileage, today)
  const truckIds = new Set(trucks.map((t) => t.truckId))

  // Revenue per truck per day (dollars). When one driver picks a load up and another delivers it, each truck
  // gets the days it ran: pickup day(s) to the pickup driver's truck, the delivery day to the delivery
  // driver's truck, and a same-day handoff is split in half. Only trucks in this fleet are credited.
  const revenue = new Map<string, number>()
  const handoffs = new Map<string, Handoff[]>()
  const nameOf = (id: string | null | undefined) => (id ? input.driverNames?.[id] ?? null : null)
  const credit = (truckId: string | null, day: string, amount: number, h?: Handoff) => {
    if (!truckId || !truckIds.has(truckId) || day > today) return
    const key = `${truckId}|${day}`
    revenue.set(key, (revenue.get(key) ?? 0) + amount)
    if (h) handoffs.set(key, [...(handoffs.get(key) ?? []), { ...h, amount: r2(amount) }])
  }
  for (const l of input.loads) {
    if (!(l.rate && l.rate > 0)) continue
    const span = loadDays(l)
    if (span.length === 0) continue
    const deliveryTruck = l.truckId ?? input.driverTruck[l.deliveryDriverId ?? ''] ?? null
    const pickupTruck = input.driverTruck[l.pickupDriverId ?? ''] ?? null
    const shared = !!l.pickupDriverId && !!l.deliveryDriverId && l.pickupDriverId !== l.deliveryDriverId
      && !!pickupTruck && !!deliveryTruck && pickupTruck !== deliveryTruck
    const share = l.rate / 100 / span.length
    if (!shared) {
      const truckId = deliveryTruck ?? pickupTruck
      for (const d of span) credit(truckId, d, share)
      continue
    }
    const note = { loadId: l.id, ref: l.ref ?? null, pickupBy: nameOf(l.pickupDriverId), deliveredBy: nameOf(l.deliveryDriverId) }
    if (span.length === 1) {
      credit(pickupTruck, span[0], share / 2, { ...note, role: 'PICKUP', amount: 0 })
      credit(deliveryTruck, span[0], share / 2, { ...note, role: 'DELIVERY', amount: 0 })
      continue
    }
    const last = span.length - 1
    span.forEach((d, i) => (i < last
      ? credit(pickupTruck, d, share, { ...note, role: 'PICKUP', amount: 0 })
      : credit(deliveryTruck, d, share, { ...note, role: 'DELIVERY', amount: 0 })))
  }

  // Weekend miles and gallons count on the Monday after, with the rest of that truck's weekday work.
  const miles = new Map<string, { miles: number; gallons: number | null; missing: boolean }>()
  for (const m of input.mileage) {
    if (m.periodType !== 'DAY') continue
    const key = `${m.truckId}|${bizDay(m.periodStart)}`
    const cur = miles.get(key) ?? { miles: 0, gallons: 0, missing: false }
    const g = (m.gallons ?? 0) > 0 ? (m.gallons as number) : null
    cur.miles += m.miles
    if (g != null) cur.gallons = (cur.gallons ?? 0) + g
    else if (m.miles > 0) cur.missing = true
    miles.set(key, cur)
  }

  const minutes = new Map<string, number>() // driverId|date
  for (const c of input.clock) {
    if ((c.kind ?? 'WORK') !== 'WORK' || !(c.minutes && c.minutes > 0)) continue
    const key = `${c.driverId}|${bizDay(c.workDate)}`
    minutes.set(key, (minutes.get(key) ?? 0) + c.minutes)
  }

  const days: TruckDay[] = []
  for (let d = range.start; d <= range.end && d <= today; d = addDays(d, 1)) {
    if (!isWeekday(d)) continue // weekend work was rolled into the Monday after
    for (const t of trucks) {
      const rev = revenue.get(`${t.truckId}|${d}`) ?? 0
      const mi = miles.get(`${t.truckId}|${d}`)
      const milesToday = mi?.miles ?? 0
      const mins = t.driverId ? minutes.get(`${t.driverId}|${d}`) : undefined
      // A truck that sat still on a weekday still owes its fixed costs, so it shows as a loss. A weekend nobody worked is skipped.
      if (rev === 0 && milesToday < 1 && !mins && !(isWeekday(d) && t.active !== false)) continue

      let gallons: number | null = null
      let estimated = false
      if (mi && !mi.missing && (mi.gallons ?? 0) > 0) gallons = mi.gallons
      else if (milesToday > 0) {
        const m = mpg.byTruck.get(t.truckId) ?? mpg.fleet
        if (m) { gallons = milesToday / m; estimated = true }
      }
      const fuel = gallons != null && diesel != null ? gallons * diesel : 0

      const hours = mins ? mins / 60 : null
      const rate = t.driverId && hours != null ? input.hourlyRate(t.driverId, d) : null
      const driverCost = hours != null && rate != null ? hours * rate : 0
      const parts = (input.fixedParts?.(t.truckId, d) ?? []).filter((x) => x.amount > 0).sort((a, b) => b.amount - a.amount)
      const fixed = input.fixedParts ? parts.reduce((n, x) => n + x.amount, 0) : input.fixedPerDay(t.truckId, d)
      const profit = rev - fuel - driverCost - fixed
      const worked = rev > 0 || milesToday >= 1 || hours != null
      days.push({
        truckId: t.truckId, unitNumber: t.unitNumber, driverName: t.driverName ?? null, date: d,
        revenue: r2(rev), miles: Math.round(milesToday), gallons: gallons != null ? r2(gallons) : null, gallonsEstimated: estimated,
        fuel: r2(fuel), hours: hours != null ? r2(hours) : null, driverCost: r2(driverCost), fixed: r2(fixed), fixedParts: parts.map((x) => ({ label: x.label, amount: r2(x.amount) })), profit: r2(profit),
        revenuePerHour: hours != null && hours > 0 ? r2(rev / hours) : null,
        breakEvenPerHour: hours != null && hours > 0 ? r2((fuel + driverCost + fixed) / hours) : null,
        handoffs: handoffs.get(`${t.truckId}|${d}`) ?? [],
        noHours: milesToday >= 1 && hours == null,
        noRate: hours != null && rate == null,
        verdict: profit > 0 ? 'PROFIT' : !worked && fixed === 0 ? 'IDLE' : 'LOSS',
      })
    }
  }

  const sum = new Map<string, TruckDaySummary>()
  for (const x of days) {
    const s = sum.get(x.truckId) ?? { truckId: x.truckId, unitNumber: x.unitNumber, driverName: x.driverName, days: 0, profitableDays: 0, revenue: 0, fuel: 0, driverCost: 0, fixed: 0, profit: 0, miles: 0, hours: 0 }
    s.days += 1
    if (x.verdict === 'PROFIT') s.profitableDays += 1
    s.revenue += x.revenue; s.fuel += x.fuel; s.driverCost += x.driverCost; s.fixed += x.fixed; s.profit += x.profit
    s.miles += x.miles; s.hours += x.hours ?? 0
    sum.set(x.truckId, s)
  }
  const byTruck = [...sum.values()].map((s) => ({ ...s, revenue: r2(s.revenue), fuel: r2(s.fuel), driverCost: r2(s.driverCost), fixed: r2(s.fixed), profit: r2(s.profit), hours: r2(s.hours) }))
    .sort((a, b) => a.profit - b.profit)
  return { days, byTruck, dieselPerGallon: diesel, fleetMpg: mpg.fleet }
}
