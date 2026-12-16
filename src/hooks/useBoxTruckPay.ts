import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  listBoxTruckTrips, createBoxTruckTrip, updateBoxTruckTrip, deleteBoxTruckTrip,
  listDriverPaySettings, createDriverPaySetting, updateDriverPaySetting,
  listDriverPayDeductions, createDriverPayDeduction, deleteDriverPayDeduction,
  listDriverPayCredits, createDriverPayCredit, updateDriverPayCredit, deleteDriverPayCredit, managePayCredit,
  type BoxTruckTrip, type DriverPaySetting, type DriverPayDeduction, type DriverPayCredit,
  type DriverPayCreditInput, type FixedExpense, type FuelTransaction,
} from '@/lib/apiClient'
import { useFuelTransactions } from './useFuelTransactions'
import { useDrivers } from './useDrivers'
import { useLoads, useEnsureLoadRange } from './useLoads'
import { calcDriverPay, effectivePayRate, effectiveFixedExpenses, fixedExpenseLineLabel, type DriverPayStatement, type PayDeductionInput, type PayDebitInput } from '@/lib/driverPay'
import { creditLineLabel } from '@/lib/payCredits'
import { creditCounts } from '@/lib/payCreditApproval'
import { matchedFuelForCard, sumFuel, normalizeCard, effectiveFuelCard } from '@/lib/driverFuel'
import { compareByOrder } from '@/lib/calendarOrder'
import { periodEnd, shiftPeriod } from '@/lib/biweekly'
import type { Driver, Load } from '@/types'
import { errorText } from '@/lib/errorText'
import { boxTruckSettlementMembers } from '@/lib/boxTruckSettlement'

export type { BoxTruckTrip, DriverPaySetting, DriverPayDeduction, DriverPayCredit, DriverPayCreditInput, FixedExpense, FuelTransaction }
export { normalizeCard }

export interface BoxTruckPayRow {
  driver:     Driver
  setting:    DriverPaySetting
  trips:      BoxTruckTrip[]   // every shipment row — calendar-sourced (loadId set) or manual
  fuel:       number
  fuelTxns:   FuelTransaction[]
  deductions: PayDeductionInput[]   // fixed + fuel + one-offs, in display order
  oneOffs:    DriverPayDeduction[]
  credits:    DriverPayCredit[]     // extra pay added to the check at 100% (detention, bonus…) — approved only
  /** Credits waiting on Ryne's approval, or rejected — shown on the page, never on the check. */
  pendingCredits: DriverPayCredit[]
  debits:     DriverPayCredit[]     // taken OFF the check at 100%, after the net (advance, damage…)
  /** After-split fixed charges — shown on the statement and subtracted in full after the % model. */
  fixedDebits: PayDebitInput[]
  statement:  DriverPayStatement
  /** Loads the driver delivered this period that aren't yet pulled in (count). */
  unpulledLoadCount: number
}

export interface BoxTruckPayState {
  loading:     boolean
  error:       string | null
  rows:        BoxTruckPayRow[]
  /** Statements for any period (year-to-date view). */
  rowsFor:     (periodStart: string) => BoxTruckPayRow[]
  tripCount:   number
  unconfigured: Driver[]
  refresh:     () => void
  /** Materialize a driver's delivered loads for this period into editable rows (idempotent by loadId). Returns # created. */
  pullFromCalendar: (driverId: string, skipLoadIds?: ReadonlySet<string>) => Promise<number>
  addTrip:        (input: Omit<BoxTruckTrip, 'id' | 'createdAt' | 'updatedAt'>) => Promise<void>
  updateTrip:     (id: string, patch: Partial<Omit<BoxTruckTrip, 'id' | 'createdAt' | 'updatedAt'>>) => Promise<void>
  removeTrip:     (id: string) => Promise<void>
  /** Move a shipment onto the NEXT pay period (off this check). Returns the target periodStart. */
  pushTripToNextPeriod: (id: string) => Promise<string>
  /** Delete every shipment in the current period. Returns how many were removed. */
  clearPeriod:    () => Promise<number>
  saveSetting:    (driverId: string, patch: Omit<DriverPaySetting, 'id' | 'createdAt' | 'updatedAt' | 'driverId'>, expectedUpdatedAt: string | undefined) => Promise<void>
  addDeduction:   (input: Omit<DriverPayDeduction, 'id' | 'createdAt' | 'updatedAt'>) => Promise<void>
  removeDeduction:(id: string) => Promise<void>
  addCredit:      (input: DriverPayCreditInput) => Promise<DriverPayCredit>
  updateCredit:   (id: string, patch: Partial<DriverPayCreditInput>) => Promise<DriverPayCredit>
  removeCredit:   (id: string) => Promise<void>
  /** Owner/ADMIN approval decision on a pending credit (enforced server-side). */
  decideCredit:   (id: string, action: 'APPROVE' | 'REJECT', reason?: string | null) => Promise<void>
}

const REMOVED_KEY = 'bt-removed-loads'
function removedLoadIds(): Set<string> {
  try { return new Set(JSON.parse(window.localStorage.getItem(REMOVED_KEY) ?? '[]') as string[]) } catch { return new Set() }
}
function rememberRemovedLoad(id: string): void {
  try { window.localStorage.setItem(REMOVED_KEY, JSON.stringify([...removedLoadIds().add(id)].slice(-500))) } catch { /* private mode: it can come back on the next visit */ }
}

/** A load's delivery DATE (YYYY-MM-DD), tolerant of full ISO datetimes. */
const deliveryDate = (l: Load) => (l.deliveryAppt ?? '').slice(0, 10)

/** Composes box-truck pay statements for one 14-day (Wed→Tue) period. */
export function useBoxTruckPay(periodStart: string): BoxTruckPayState {
  const { drivers, updateDriver: updateDriverRecord } = useDrivers()
  const { transactions: fuelTxs } = useFuelTransactions()
  const { loads } = useLoads()

  const [trips, setTrips]           = useState<BoxTruckTrip[]>([])
  const [settings, setSettings]     = useState<DriverPaySetting[]>([])
  const [deductions, setDeductions] = useState<DriverPayDeduction[]>([])
  const [credits, setCredits]       = useState<DriverPayCredit[]>([])
  const [loading, setLoading]       = useState(true)
  const [error, setError]           = useState<string | null>(null)

  const load = useCallback(() =>
    Promise.all([listBoxTruckTrips(), listDriverPaySettings(), listDriverPayDeductions(), listDriverPayCredits()])
      .then(([t, s, d, c]) => { setTrips(t); setSettings(s); setDeductions(d); setCredits(c); setError(null) })
      .catch((err: unknown) => { setError(errorText(err)) })
      .finally(() => setLoading(false)),
  [])
  const refresh = useCallback(() => { setLoading(true); return load() }, [load])

  useEffect(() => { void load() }, [load])

  const end = periodEnd(periodStart)
  useEnsureLoadRange(periodStart, end)

  // Drivers flagged as brokers/3PL never count — their covered loads aren't box-truck runs.
  const brokerIds = useMemo(
    () => new Set(drivers.filter((d) => d.type === 'broker').map((d) => d.id)),
    [drivers],
  )

  /** Loads a driver DELIVERED inside the period (excludes broker-covered). */
  const deliveredLoadsFor = useCallback((driverId: string): Load[] => {
    if (brokerIds.has(driverId)) return []
    return loads.filter((l) => l.deliveryDriverId === driverId && deliveryDate(l) >= periodStart && deliveryDate(l) <= end)
  }, [loads, brokerIds, periodStart, end])

  /** The statements for ANY period from the data already read (year-to-date view). */
  const rowsFor = useCallback((periodStart: string): BoxTruckPayRow[] => {
    const end = periodEnd(periodStart)
    return boxTruckSettlementMembers(settings, drivers)
      .map(({ setting, driver }): BoxTruckPayRow => {

        const driverTrips = trips
          .filter((t) => t.driverId === setting.driverId && t.periodStart === periodStart)
          .sort(compareByOrder((t) => t.sortOrder, (t) => t.createdAt))

        // How many delivered loads aren't materialized yet (so the UI can prompt a pull).
        // Scoped to the driver across ALL periods — a load pushed to the next period is
        // already pulled and must not come back when this period is re-pulled.
        const pulledLoadIds = new Set(
          trips.filter((t) => t.driverId === setting.driverId).map((t) => t.loadId).filter(Boolean) as string[],
        )
        const unpulledLoadCount = deliveredLoadsFor(setting.driverId).filter((l) => !pulledLoadIds.has(l.id)).length

        const fuelTxns = matchedFuelForCard(fuelTxs, effectiveFuelCard(setting, periodStart), periodStart, end)
        const fuel = sumFuel(fuelTxns)

        const oneOffs = deductions.filter((x) => x.driverId === setting.driverId && x.periodStart === periodStart)

        const fixed = effectiveFixedExpenses(setting.fixedExpenses, periodStart, end)
        const fixedDebits: PayDebitInput[] = fixed
          .filter((f) => f.afterPercent)
          .map((f) => ({ label: fixedExpenseLineLabel(f), amount: f.amount }))

        const ded: PayDeductionInput[] = [
          ...fixed.filter((f) => !f.afterPercent).map((f) => ({ label: fixedExpenseLineLabel(f), amount: f.amount })),
          ...(fuel > 0 ? [{ label: `Fuel (card ${effectiveFuelCard(setting, periodStart) ?? ''})`, amount: fuel }] : []),
          ...oneOffs.map((o) => ({ label: o.label, amount: o.amount })),
        ]

        const mine = credits
          .filter((c) => c.driverId === setting.driverId && c.periodStart === periodStart)
          .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.createdAt.localeCompare(b.createdAt))
        // null kind = CREDIT: every row written before debits existed is a credit.
        // A credit Ruben added waits for Ryne (PENDING) and stays off the check until then.
        const allCredits    = mine.filter((c) => (c.kind ?? 'CREDIT') === 'CREDIT')
        const driverCredits = allCredits.filter(creditCounts)
        const pendingCredits = allCredits.filter((c) => !creditCounts(c))
        const driverDebits  = mine.filter((c) => c.kind === 'DEBIT')

        // Gross = Σ gross profit. Pay model is the driver's setting (Zak = 50% after expenses).
        // Credits are added to the check in full, after the % model.
        // After-split fixed charges are debits too, so they cost the driver the whole dollar.
        const statement = calcDriverPay(
          driverTrips.map((t) => ({ freightAmount: t.grossProfit, status: t.status })),
          effectivePayRate(setting, periodStart), // pinned window if one covers this period
          ded,
          driverCredits.map((c) => ({ label: creditLineLabel(c), amount: c.amount, reasonCode: c.reasonCode })),
          [...fixedDebits, ...driverDebits.map((c) => ({ label: creditLineLabel(c), amount: c.amount, reasonCode: c.reasonCode }))],
        )

        return { driver, setting, trips: driverTrips, fuel, fuelTxns, deductions: ded, oneOffs, credits: driverCredits, pendingCredits, debits: driverDebits, fixedDebits, statement, unpulledLoadCount }
      })
      .sort((a, b) => a.driver.name.localeCompare(b.driver.name))
  }, [settings, drivers, deliveredLoadsFor, trips, deductions, credits, fuelTxs])
  const rows = useMemo(() => rowsFor(periodStart), [rowsFor, periodStart])

  const tripCount = useMemo(() => trips.filter((t) => t.periodStart === periodStart).length, [trips, periodStart])

  const unconfigured = useMemo(() => {
    const boxConfigured = new Set(settings.filter((s) => s.payGroup === 'BOX_TRUCK').map((s) => s.driverId))
    return drivers.filter((d) => d.active !== false && d.type !== 'broker' && !boxConfigured.has(d.id))
  }, [drivers, settings])

  // ── Mutations (optimistic) ──────────────────────────────────────────────────
  const addTrip = useCallback(async (input: Omit<BoxTruckTrip, 'id' | 'createdAt' | 'updatedAt'>) => {
    const created = await createBoxTruckTrip(input)
    setTrips((p) => [...p, created])
  }, [])
  const updateTrip = useCallback(async (id: string, patch: Partial<Omit<BoxTruckTrip, 'id' | 'createdAt' | 'updatedAt'>>) => {
    const updated = await updateBoxTruckTrip(id, patch)
    setTrips((p) => p.map((t) => t.id === id ? updated : t))
  }, [])
  const removeTrip = useCallback(async (id: string) => {
    const gone = trips.find((t) => t.id === id)
    await deleteBoxTruckTrip(id)
    if (gone?.loadId) rememberRemovedLoad(gone.loadId)
    setTrips((p) => p.filter((t) => t.id !== id))
  }, [trips])
  const clearPeriod = useCallback(async () => {
    const inPeriod = trips.filter((t) => t.periodStart === periodStart)
    const ids = inPeriod.map((t) => t.id)
    for (const id of ids) await deleteBoxTruckTrip(id)
    for (const t of inPeriod) if (t.loadId) rememberRemovedLoad(t.loadId)
    setTrips((p) => p.filter((t) => t.periodStart !== periodStart))
    return ids.length
  }, [trips, periodStart])

  // Materialize a driver's delivered loads → editable BoxTruckTrip rows (skip already-pulled by loadId).
  const pullFromCalendar = useCallback(async (driverId: string, skipLoadIds?: ReadonlySet<string>) => {
    const existing = trips.filter((t) => t.driverId === driverId && t.periodStart === periodStart)
    // Dedup across every period, not just this one — a shipment pushed forward to the
    // next check has already been pulled and must not reappear here.
    const pulledLoadIds = new Set(trips.filter((t) => t.driverId === driverId).map((t) => t.loadId).filter(Boolean) as string[])
    const toCreate = deliveredLoadsFor(driverId).filter((l) => !pulledLoadIds.has(l.id) && !skipLoadIds?.has(l.id))
    let order = existing.reduce((m, t) => Math.max(m, t.sortOrder ?? 0), 0)
    const created: BoxTruckTrip[] = []
    for (const l of toCreate) {
      const c = await createBoxTruckTrip({
        driverId, periodStart,
        loadId: l.id,
        date: deliveryDate(l),
        aljexPro: l.aljexId || null,
        proNumber: l.pickupNumber || l.tmsId || null,
        customer: l.customer ?? null,
        salesRep: null,
        loadDesc: null,
        customerRate: null,
        carrierCost: null,
        grossProfit: (l.rate ?? 0) / 100,   // rate stored in CENTS
        status: 'Delivered',
        sortOrder: ++order,
      })
      created.push(c)
    }
    if (created.length) setTrips((p) => [...p, ...created])
    return created.length
  }, [trips, periodStart, deliveredLoadsFor])

  // Loads a driver delivered in the period land on the settlement by themselves: the button used to be the only way, so a load nobody pulled
  // (20022, 14939) was simply missing. Idempotent by loadId; each driver/period/load-set is tried once so a failure cannot loop.
  const autoPulled = useRef(new Set<string>())
  useEffect(() => {
    if (loading) return
    for (const r of rows) {
      if (r.unpulledLoadCount === 0) continue
      const key = `${r.driver.id}|${periodStart}|${r.unpulledLoadCount}`
      if (autoPulled.current.has(key)) continue
      autoPulled.current.add(key)
      // A load somebody removed from a settlement stays off it: only the Pull button brings it back.
      pullFromCalendar(r.driver.id, removedLoadIds()).catch((err: unknown) => console.warn('[box-truck-pay] automatic pull failed', err))
    }
  }, [loading, rows, periodStart, pullFromCalendar])

  const saveSetting = useCallback(async (driverId: string, patch: Omit<DriverPaySetting, 'id' | 'createdAt' | 'updatedAt' | 'driverId'>, expectedUpdatedAt: string | undefined) => {
    const existing = settings.find((s) => s.driverId === driverId && s.payGroup === 'BOX_TRUCK')
    if (existing) {
      const updated = await updateDriverPaySetting(existing.id, patch, expectedUpdatedAt ?? '')
      setSettings((p) => p.map((s) => s.id === existing.id ? updated : s))
    } else {
      const created = await createDriverPaySetting({ driverId, ...patch })
      setSettings((p) => [...p, created])
    }

    // The driver record and the pay setting each hold an email. If the settlement email
    // is set and the driver record has none, mirror it onto the driver so nobody is
    // asked for the same address twice.
    const driver = drivers.find((d) => d.id === driverId)
    if (patch.email?.trim() && driver && !driver.email?.trim()) {
      try {
        await updateDriverRecord(driverId, { email: patch.email.trim() })
      } catch (err) {
        console.error('[pay] could not mirror the email onto the driver', err)
      }
    }
  }, [settings, drivers, updateDriverRecord])
  const addDeduction = useCallback(async (input: Omit<DriverPayDeduction, 'id' | 'createdAt' | 'updatedAt'>) => {
    const created = await createDriverPayDeduction(input)
    setDeductions((p) => [...p, created])
  }, [])
  const removeDeduction = useCallback(async (id: string) => {
    await deleteDriverPayDeduction(id)
    setDeductions((p) => p.filter((d) => d.id !== id))
  }, [])

  /** A PENDING credit pings Ryne on Slack; a Slack hiccup never loses the credit itself. */
  const notifyPending = (credit: DriverPayCredit) => {
    if (credit.approvalStatus !== 'PENDING') return
    managePayCredit('NOTIFY', credit.id).catch((err) => console.warn('[box-truck-pay] approval ping failed', err))
  }
  const addCredit = useCallback(async (input: DriverPayCreditInput) => {
    const created = await createDriverPayCredit(input)
    setCredits((p) => [...p, created])
    notifyPending(created)
    return created
  }, [])
  const updateCredit = useCallback(async (id: string, patch: Partial<DriverPayCreditInput>) => {
    const updated = await updateDriverPayCredit(id, patch)
    setCredits((p) => p.map((c) => c.id === id ? updated : c))
    if (patch.approvalStatus === 'PENDING') notifyPending(updated)
    return updated
  }, [])
  /** Owner/ADMIN decision; the Lambda enforces who may call it and DMs the requester. */
  const decideCredit = useCallback(async (id: string, action: 'APPROVE' | 'REJECT', reason?: string | null) => {
    const res = await managePayCredit(action, id, reason)
    setCredits((p) => p.map((c) => c.id === id ? {
      ...c,
      approvalStatus: (res.approvalStatus as DriverPayCredit['approvalStatus']) ?? (action === 'APPROVE' ? 'APPROVED' : 'REJECTED'),
      approvedBy: (res.approvedBy as string | null) ?? null,
      approvedAt: (res.approvedAt as string | null) ?? null,
      rejectionReason: (res.rejectionReason as string | null) ?? null,
    } : c))
  }, [])
  const removeCredit = useCallback(async (id: string) => {
    await deleteDriverPayCredit(id)
    setCredits((p) => p.filter((c) => c.id !== id))
  }, [])

  // Move a shipment to the following period — it drops off this settlement and lands at
  // the bottom of the next one. Used when a load shouldn't be paid on the current check.
  const pushTripToNextPeriod = useCallback(async (id: string) => {
    const trip = trips.find((t) => t.id === id)
    if (!trip) throw new Error('That shipment is no longer in this period')
    const target = shiftPeriod(trip.periodStart, 1)
    const lastOrder = trips
      .filter((t) => t.driverId === trip.driverId && t.periodStart === target)
      .reduce((m, t) => Math.max(m, t.sortOrder ?? 0), 0)
    const updated = await updateBoxTruckTrip(id, { periodStart: target, sortOrder: lastOrder + 1 })
    setTrips((p) => p.map((t) => t.id === id ? updated : t))
    return target
  }, [trips])

  return {
    loading, error, rows, rowsFor, tripCount, unconfigured, refresh, pullFromCalendar,
    addTrip, updateTrip, removeTrip, pushTripToNextPeriod, clearPeriod, saveSetting,
    addDeduction, removeDeduction, addCredit, updateCredit, removeCredit, decideCredit,
  }
}
