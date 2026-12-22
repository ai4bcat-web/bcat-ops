import { describe, expect, it } from 'vitest'
import { deliveredCents, sectionOf, splitIntoSections } from './fleetSections'

describe('deliveredCents', () => {
  const L = (id: string, rate: number | null) => ({ id, rate }) as never
  it('sums delivery and same-day rows once each and skips pickups', () => {
    const rows = [
      { load: L('a', 50000), role: 'delivery' as const },
      { load: L('b', 25000), role: 'same-day' as const },
      { load: L('c', 99900), role: 'pickup' as const },
      { load: L('a', 50000), role: 'delivery' as const },
    ]
    expect(deliveredCents(rows)).toBe(75000)
  })
  it('is null when nothing has a rate', () => {
    expect(deliveredCents([{ load: L('a', null), role: 'delivery' as const }])).toBeNull()
  })
})

const drivers = [
  { id: 'iv', name: 'Charles Best', type: 'driver' },
  { id: 'oo', name: 'Zak Pace', type: 'driver', fleetGroup: 'OWNER_OPERATOR' },
  { id: 'bk', name: 'BROKER NEED TO COVER', type: 'broker' },
] as never
const row = (id: string, driverId: string | null, role: 'pickup' | 'delivery' | 'same-day' = 'same-day') =>
  ({ load: { id, pickupDriverId: driverId, deliveryDriverId: driverId }, role }) as never

describe('calendar fleet sections', () => {
  it('puts Ivan drivers, owner operators and nobody / the placeholder rows in their own sections, in that order', () => {
    const rows = [row('a', 'oo'), row('b', null), row('c', 'iv'), row('d', 'bk'), row('e', 'iv')]
    const out = splitIntoSections(rows, drivers)
    expect(out.map((s) => s.key)).toEqual(['IVAN', 'OWNER_OP', 'UNASSIGNED'])
    expect(out[0]!.entries.map((e: { load: { id: string } }) => e.load.id)).toEqual(['c', 'e'])
    expect(out[2]!.entries.map((e: { load: { id: string } }) => e.load.id)).toEqual(['b', 'd'])
  })

  it('leaves an empty section out', () => {
    expect(splitIntoSections([row('a', 'iv')], drivers).map((s) => s.key)).toEqual(['IVAN'])
  })

  it('reads a delivery row by its delivery driver and a stop row by its stop driver', () => {
    const split = { load: { id: 'x', pickupDriverId: 'iv', deliveryDriverId: 'oo' }, role: 'delivery' } as never
    expect(sectionOf(split, drivers)).toBe('OWNER_OP')
    const stopRow = { load: { id: 'y', pickupDriverId: 'iv', deliveryDriverId: 'iv' }, role: 'pickup', stop: { driverId: 'oo' } } as never
    expect(sectionOf(stopRow, drivers)).toBe('OWNER_OP')
  })
})
