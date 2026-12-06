/**
 * Where each fleet truck is, from the ELD location rows. Shared by the Driver Info truck table and the dashboard map,
 * so both show the same trucks.
 */
import { canonicalUnit } from './fleetGroups'
import type { TruckLocation } from './apiClient'
import type { Equipment } from '@/types/equipment'

/** A fix older than this means the ELD has stopped reporting, whatever speed it last sent. */
export const STALE_MS = 2 * 60 * 60 * 1000

/**
 * One row per truck, sorted by unit number. A truck can have two location rows for one unit (an Equipment-keyed row
 * plus a stale `motive:`/`blueink:` orphan key, or one physical truck reporting under two vehicle numbers), so rows
 * collapse by canonical unit number, preferring the Equipment-keyed row, then the freshest fix. A retired truck's
 * last fix stays in the table forever and is left out, matched by Equipment id and by unit number.
 */
export function latestTruckPositions(locations: readonly TruckLocation[], equipment: readonly Equipment[]): TruckLocation[] {
  const isOrphanKey = (id: string) => id.startsWith('motive:') || id.startsWith('blueink:')
  const retiredTrucks = equipment.filter((e) => e.type === 'truck' && e.active === false)
  const retiredIds = new Set(retiredTrucks.map((e) => e.id))
  const retiredUnits = new Set(retiredTrucks.map((e) => canonicalUnit(e.unitNumber)))
  const byUnit = new Map<string, TruckLocation>()
  for (const loc of locations) {
    if (retiredIds.has(loc.truckId)) continue
    const key = canonicalUnit(loc.unitNumber)
    if (retiredUnits.has(key)) continue
    const prev = byUnit.get(key)
    if (!prev) { byUnit.set(key, loc); continue }
    const prevOrphan = isOrphanKey(prev.truckId)
    const locOrphan = isOrphanKey(loc.truckId)
    if (prevOrphan !== locOrphan ? !locOrphan : loc.locatedAt > prev.locatedAt) byUnit.set(key, loc)
  }
  return [...byUnit.values()].sort((a, b) =>
    canonicalUnit(a.unitNumber).localeCompare(canonicalUnit(b.unitNumber), undefined, { numeric: true }))
}

/**
 * "City, ST" out of the location description: "4.5 mi NE of Tucson, AZ" → "Tucson, AZ". Blue Ink Tech sends
 * coordinates with no place name, so a row without one falls back to the coordinates themselves.
 */
export function truckPlace(loc: Pick<TruckLocation, 'description' | 'lat' | 'lon'>): string {
  const desc = loc.description
  if (desc) {
    const i = desc.lastIndexOf(' of ')
    return (i >= 0 ? desc.slice(i + 4) : desc).trim()
  }
  if (Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) return `${loc.lat.toFixed(3)}, ${loc.lon.toFixed(3)}`
  return '—'
}

export type TruckState = 'moving' | 'stopped' | 'stale'

export function truckState(loc: Pick<TruckLocation, 'motion' | 'locatedAt'>, now: number): TruckState {
  if (now - new Date(loc.locatedAt).getTime() > STALE_MS) return 'stale'
  return loc.motion === 'MOVING' ? 'moving' : 'stopped'
}
