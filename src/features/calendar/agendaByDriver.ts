import { groupRowsByDriver } from '@/lib/calendarOrder'
import type { AgendaEntry } from './calendarAgenda'

/** A phone row. On a same-day load two drivers share, each gets their own half and names the other. */
export interface DriverEntry extends AgendaEntry { handoffTo?: string; handoffFrom?: string }

export const rowDriverId = (e: AgendaEntry): string | null =>
  (e.role === 'delivery' ? e.load.deliveryDriverId : e.load.pickupDriverId) ?? null

/** A load picked up by one driver and delivered by another the same day is a stop on both drivers' days. */
export function splitHandoffs(entries: readonly AgendaEntry[]): DriverEntry[] {
  return entries.flatMap((e): DriverEntry[] => {
    const { pickupDriverId: from, deliveryDriverId: to } = e.load
    if (!from || !to || from === to) return [e]
    if (e.role === 'pickup') return [{ ...e, handoffTo: to }]
    if (e.role === 'delivery') return [{ ...e, handoffFrom: from }]
    return [
      { ...e, role: 'pickup', key: `${e.load.id}:pickup`, handoffTo: to },
      { ...e, role: 'delivery', key: `${e.load.id}:delivery`, handoffFrom: from },
    ]
  })
}

/**
 * One block per driver, each driver's loads in the order they are worked: the Day board's rule (slot number first, then the saved
 * drag order and appointment time the entries arrive in). Drivers appear in the order of their first load.
 */
export function groupByDriver<T extends AgendaEntry>(entries: readonly T[]): { driverId: string; entries: T[] }[] {
  const { rows } = groupRowsByDriver(entries, rowDriverId, (e) => e.load.daySlot)
  const groups: { driverId: string; entries: T[] }[] = []
  for (const e of rows) {
    const driverId = rowDriverId(e) ?? ''
    const last = groups[groups.length - 1]
    if (last && last.driverId === driverId) last.entries.push(e)
    else groups.push({ driverId, entries: [e] })
  }
  return groups
}
