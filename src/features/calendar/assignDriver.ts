import { toast } from 'sonner'
import { offDaysOf, offConflictText } from '@/lib/daysOff'
import { getStops, updateStop } from '@/lib/stops'
import { chicagoDateStr } from './calendarAgenda'
import type { DriverAvailability } from '@/lib/apiClient'
import type { Driver, Load, Stop } from '@/types'

export type AssignRole = 'pickup' | 'delivery' | 'same-day'

/**
 * Put a driver on a load row (or take them off with null): the one rule the Planner's picker and the phone's editor share.
 * Approved time off refuses with the reason. Always writes through the stops array (the source of truth); writing only the legacy
 * pickupDriverId/deliveryDriverId mirror is ignored by getStops and reverts on the next stops write. Returns false when refused or failed.
 */
export async function assignDriver({ load, stop, role, day, driverId, drivers, timeOff, updateLoad }: {
  load: Load
  stop?: Stop
  role?: AssignRole
  /** The day this row sits on. */
  day?: string | null
  driverId: string | null
  drivers: readonly Driver[]
  timeOff: readonly DriverAvailability[]
  updateLoad: (id: string, patch: Partial<Load>) => Promise<unknown> | unknown
}): Promise<boolean> {
  if (driverId) {
    const stops = getStops(load)
    const touched = stop ? [stop] : role === 'delivery' ? stops.slice(-1) : role === 'same-day' ? stops : stops.filter((s) => s.type === 'pickup').slice(0, 1)
    const days = [...touched.map((s) => chicagoDateStr(s.appt)), day].filter((d): d is string => !!d)
    const off = offDaysOf(timeOff, driverId, days)
    if (off.length > 0) {
      toast.error(offConflictText(drivers.find((d) => d.id === driverId)?.name ?? 'This driver', off))
      return false
    }
  }
  try {
    if (stop) {
      await updateLoad(load.id, { stops: updateStop(load, stop.id, { driverId }) })
    } else {
      const stops = getStops(load)
      const targetIds = new Set<string>()
      if (role === 'delivery') {
        const last = [...stops].reverse().find((s) => s.type === 'delivery') ?? stops[stops.length - 1]
        if (last) targetIds.add(last.id)
      } else if (role === 'same-day') {
        for (const s of stops) targetIds.add(s.id)   // single-driver load → all stops
      } else {
        // Assigning the PICKUP driver defaults the delivery driver to the same person,
        // unless the load is already split (a delivery has a different driver on purpose).
        const pickup = stops.find((s) => s.type === 'pickup') ?? stops[0]
        const prevPickupDriver = pickup?.driverId ?? null
        const split = stops.some((s) => s.type === 'delivery' && (s.driverId ?? null) !== null && (s.driverId ?? null) !== prevPickupDriver)
        if (pickup) targetIds.add(pickup.id)
        if (!split) for (const s of stops) targetIds.add(s.id)
      }
      await updateLoad(load.id, { stops: stops.map((s) => (targetIds.has(s.id) ? { ...s, driverId } : s)) })
    }
    return true
  } catch { /* the store already told the user what was refused */ return false }
}
