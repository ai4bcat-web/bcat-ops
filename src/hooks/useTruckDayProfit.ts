import { useEffect, useMemo, useState } from 'react'
import { useFleetProfitability } from './useFleetProfitability'
import { useLoads } from './useLoads'
import { useDrivers } from './useDrivers'
import { useTrucks } from './useTrucks'
import { listTimeClockEntries, listDriverPaySettings, type DriverPaySetting } from '@/lib/apiClient'
import { driverForTruck } from '@/lib/assignments'
import { rateOn } from '@/lib/hoursPay'
import { calcTruckDays, isWeekday, weekdaysIn, type TruckDayResult } from '@/lib/truckDayProfit'
import type { TimeClockEntry } from '@/types'

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const AVG_DAYS = 90
const chicagoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date())

export interface TruckDayProfitHook { data: TruckDayResult | null; loading: boolean; error: string | null; range: { start: string; end: string } }

/**
 * Per-truck, per-day profit for our own trucks (Ivan local + box truck): pro-rated revenue, fuel-card diesel,
 * hours × the driver's hourly rate, and each truck's fixed costs spread over the window. See lib/truckDayProfit.
 */
export function useTruckDayProfit(days: number): TruckDayProfitHook {
  const today = chicagoToday()
  const range = useMemo(() => ({ start: addDays(today, -(days - 1)), end: today }), [today, days])
  // Pull a little earlier than the window so a load picked up the day before still has its first day.
  const fleet = useFleetProfitability(range, 'LOCAL')
  const { loads } = useLoads()
  const { drivers } = useDrivers()
  const { equipment } = useTrucks()
  const [clock, setClock] = useState<TimeClockEntry[] | null>(null)
  const [settings, setSettings] = useState<DriverPaySetting[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    Promise.all([listTimeClockEntries({ from: addDays(range.start, -1), to: range.end }), listDriverPaySettings()])
      .then(([c, s]) => { if (live) { setClock(c); setSettings(s) } })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Could not load hours') })
    return () => { live = false }
  }, [range.start, range.end])

  const data = useMemo(() => {
    if (!fleet.data || !clock || !settings) return null
    // Revenue and expenses happen on weekdays (Ryne 2026-12-28): spread each cost over the weekdays in its window and charge nothing on a weekend.
    const nDays = Math.max(1, weekdaysIn(range.start, range.end))
    const trucks = fleet.members.map((m) => {
      const d = driverForTruck(m.truckId, drivers)
      return { truckId: m.truckId, unitNumber: m.unitNumber, driverId: d?.id ?? null, driverName: d?.name ?? m.driverName ?? null, active: equipment.find((e) => e.id === m.truckId)?.active !== false }
    })
    const byDriver = new Map(settings.map((s) => [s.driverId, s]))
    // Fixed costs per truck per day, in labelled lines. Recurring costs (loans, insurance, plates, ELD, yard,
    // trailer loan and lease) come from the window; maintenance and tolls arrive in lumps, so they are the
    // trailing 90-day average per day instead. Trailers in the Ivan fleet are split across the Ivan trucks
    // (owner-operator and Amazon equipment never are).
    const exp = fleet.expensesByTruck(range)
    const avgRange = { start: addDays(today, -(AVG_DAYS - 1)), end: today }
    const avgDays = Math.max(1, weekdaysIn(avgRange.start, avgRange.end))
    const avg = fleet.expensesByTruck(avgRange)
    const ivanTruckIds = new Set(equipment.filter((e) => e.type === 'truck' && e.active !== false).map((e) => e.id))
    const ivanCount = Math.max(1, fleet.members.filter((m) => ivanTruckIds.has(m.truckId) || !m.hasEquipment).length)
    const ivanTrailers = equipment.filter((e) => e.type === 'trailer' && e.fleetGroup !== 'AMAZON' && e.active !== false)
    // The insurance module already shares the trailers' premiums into each truck's insurance; everything else on a trailer is pooled here.
    const trailerPerDay = ivanTrailers.reduce((n, t) => {
      const w = exp[t.id], a = avg[t.id]
      return n + (w ? w.financing + w.lease + w.permits + w.other : 0) / nDays + (a ? (a.maintenance + a.tolls) / avgDays : 0)
    }, 0) / ivanCount
    const insuranceByTruck = new Map(fleet.data.trucks.map((t) => [t.truckId, t.insurance]))
    const partsFor = (truckId: string, date: string): { label: string; amount: number }[] => {
      if (!isWeekday(date)) return []
      const w = exp[truckId], a = avg[truckId]
      return [
        { label: 'Truck loan', amount: (w?.financing ?? 0) / nDays },
        { label: 'Insurance', amount: (insuranceByTruck.get(truckId) ?? 0) / nDays },
        { label: 'Plates & permits', amount: (w?.permits ?? 0) / nDays },
        { label: 'Lease, yard, ELD & other', amount: ((w?.lease ?? 0) + (w?.other ?? 0)) / nDays },
        { label: 'Maintenance (90-day avg)', amount: (a?.maintenance ?? 0) / avgDays },
        { label: 'Tolls (90-day avg)', amount: (a?.tolls ?? 0) / avgDays },
        { label: 'Trailers (shared)', amount: trailerPerDay },
      ]
    }
    return calcTruckDays({
      range, today, trucks,
      driverTruck: Object.fromEntries(drivers.map((d) => [d.id, d.assignedTruckId ?? null])),
      driverNames: Object.fromEntries(drivers.map((d) => [d.id, d.name])),
      loads: loads.map((l) => ({ id: l.id, ref: l.aljexId, rate: l.rate, pickupAppt: l.pickupAppt, deliveryAppt: l.deliveryAppt, truckId: l.truckId, deliveryDriverId: l.deliveryDriverId, pickupDriverId: l.pickupDriverId })),
      mileage: fleet.mileageRows.map((m) => ({ truckId: m.truckId, periodStart: m.periodStart, periodType: m.periodType, miles: m.miles, gallons: m.gallons })),
      fuel: fleet.fuelTxs.map((t) => ({ truckId: t.truckId, transactionDate: t.transactionDate, amount: t.amount, quantity: t.quantity, itemCategory: t.itemCategory, fuelType: t.fuelType })),
      clock: clock.map((c) => ({ driverId: c.driverId, workDate: c.workDate, kind: c.kind, minutes: c.minutes })),
      hourlyRate: (driverId, date) => { const s = byDriver.get(driverId); return s ? rateOn(s, date) : null },
      fixedPerDay: () => 0,
      fixedParts: (truckId, date) => partsFor(truckId, date),
    })
  }, [fleet.data, fleet.members, fleet.mileageRows, fleet.fuelTxs, fleet.expensesByTruck, equipment, clock, settings, drivers, loads, range, today])

  return { data, loading: fleet.loading || (!data && !error && !fleet.error), error: error ?? fleet.error, range }
}
