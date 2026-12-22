import { driverGroupOf } from '@/lib/driverFilter'
import { isLoadCanceled } from '@/lib/shipmentVoid'
import type { Driver, Load, Stop } from '@/types'

/** The calendar's sections inside a day: Ivan Cartage's own drivers, owner operators, then everything with nobody on it. */
export type FleetSection = 'IVAN' | 'OWNER_OP' | 'UNASSIGNED'

export const FLEET_SECTIONS: readonly { key: FleetSection; label: string }[] = [
  { key: 'IVAN', label: 'Ivan Cartage drivers' },
  { key: 'OWNER_OP', label: 'Owner operators' },
  { key: 'UNASSIGNED', label: 'Unassigned / need to cover' },
]

interface SectionEntry { load: Load; role: 'pickup' | 'delivery' | 'same-day'; stop?: Stop }

/** The driver a row belongs to: its stop's own driver, else the pickup driver (pickup / same-day row) or the delivery driver. */
function rowDriverId(e: SectionEntry): string | null {
  if (e.stop) return e.stop.driverId ?? null
  return (e.role === 'delivery' ? e.load.deliveryDriverId : e.load.pickupDriverId) ?? null
}

/** Which section a row sits in. A placeholder broker driver (BROKER NEED TO COVER / COVERED) is nobody, so it is Unassigned. */
export function sectionOf(e: SectionEntry, drivers: readonly Pick<Driver, 'id' | 'fleetGroup' | 'driverType' | 'type'>[]): FleetSection {
  const id = rowDriverId(e)
  const driver = id ? drivers.find((d) => d.id === id) : undefined
  if (!driver) return 'UNASSIGNED'
  const group = driverGroupOf(driver)
  return group === 'IVAN' ? 'IVAN' : group === 'OWNER_OP' ? 'OWNER_OP' : 'UNASSIGNED'
}

/**
 * What a section delivered that day, in cents: the Rate column of its rows that end the load there (delivery or same-day),
 * each load once. Pickup-only rows add nothing; canceled loads add nothing. Null when no row in it has a rate yet.
 */
export function deliveredCents<T extends SectionEntry>(entries: readonly T[]): number | null {
  const seen = new Set<string>()
  let total = 0
  let any = false
  for (const e of entries) {
    if (e.role === 'pickup' || seen.has(e.load.id) || isLoadCanceled(e.load)) continue
    seen.add(e.load.id)
    if (e.load.rate != null) { total += e.load.rate; any = true }
  }
  return any ? total : null
}

/** Split a day's rows into the sections, keeping each section's own order; empty sections are left out. */
export function splitIntoSections<T extends SectionEntry>(entries: readonly T[], drivers: readonly Pick<Driver, 'id' | 'fleetGroup' | 'driverType' | 'type'>[]): { key: FleetSection; label: string; entries: T[] }[] {
  return FLEET_SECTIONS
    .map(({ key, label }) => ({ key, label, entries: entries.filter((e) => sectionOf(e, drivers) === key) }))
    .filter((s) => s.entries.length > 0)
}
