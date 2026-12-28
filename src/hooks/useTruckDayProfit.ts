import { useEffect, useMemo, useState } from 'react'
import { useFleetProfitability } from './useFleetProfitability'
import { useLoads } from './useLoads'
import { useDrivers } from './useDrivers'
import { listTimeClockEntries, listDriverPaySettings, type DriverPaySetting } from '@/lib/apiClient'
import { driverForTruck } from '@/lib/assignments'
import { rateOn } from '@/lib/hoursPay'
import { calcTruckDays, type TruckDayResult } from '@/lib/truckDayProfit'
import type { TimeClockEntry } from '@/types'

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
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
    const trucks = fleet.members.map((m) => {
      const d = driverForTruck(m.truckId, drivers)
      return { truckId: m.truckId, unitNumber: m.unitNumber, driverId: d?.id ?? null, driverName: d?.name ?? m.driverName ?? null }
    })
    const byDriver = new Map(settings.map((s) => [s.driverId, s]))
    const nDays = Math.max(1, Math.round((Date.parse(`${range.end}T12:00:00Z`) - Date.parse(`${range.start}T12:00:00Z`)) / 86_400_000) + 1)
    const fixedByTruck = new Map(fleet.data.trucks.map((t) => [t.truckId, (t.insurance + t.loan + t.otherExpenses) / nDays]))
    return calcTruckDays({
      range, today, trucks,
      driverTruck: Object.fromEntries(drivers.map((d) => [d.id, d.assignedTruckId ?? null])),
      driverNames: Object.fromEntries(drivers.map((d) => [d.id, d.name])),
      loads: loads.map((l) => ({ id: l.id, ref: l.aljexId, rate: l.rate, pickupAppt: l.pickupAppt, deliveryAppt: l.deliveryAppt, truckId: l.truckId, deliveryDriverId: l.deliveryDriverId, pickupDriverId: l.pickupDriverId })),
      mileage: fleet.mileageRows.map((m) => ({ truckId: m.truckId, periodStart: m.periodStart, periodType: m.periodType, miles: m.miles, gallons: m.gallons })),
      fuel: fleet.fuelTxs.map((t) => ({ truckId: t.truckId, transactionDate: t.transactionDate, amount: t.amount, quantity: t.quantity, itemCategory: t.itemCategory, fuelType: t.fuelType })),
      clock: clock.map((c) => ({ driverId: c.driverId, workDate: c.workDate, kind: c.kind, minutes: c.minutes })),
      hourlyRate: (driverId, date) => { const s = byDriver.get(driverId); return s ? rateOn(s, date) : null },
      fixedPerDay: (truckId) => fixedByTruck.get(truckId) ?? 0,
    })
  }, [fleet.data, fleet.members, fleet.mileageRows, fleet.fuelTxs, clock, settings, drivers, loads, range, today])

  return { data, loading: fleet.loading || (!data && !error && !fleet.error), error: error ?? fleet.error, range }
}
