import { describe, expect, it } from 'vitest'
import { openLoadCounts } from './dashboardOpenLoads'
import type { ShipmentStatus } from '../types/tms'

const rows = (...s: ShipmentStatus[]) => s.map((status) => ({ status }))

describe('openLoadCounts', () => {
  it('puts each open shipment in one tile so the tiles add up to open', () => {
    const c = openLoadCounts(rows('OPEN', 'OPEN', 'BOOKED', 'DISPATCHED', 'PLANNED', 'LOADING', 'IN_TRANSIT', 'PICKED_UP', 'RECOVERED', 'UNLOADING', 'OUT_FOR_DELIVERY'))
    expect(c).toMatchObject({ notCovered: 2, booked: 3, atPickup: 1, inTransit: 3, atDelivery: 2, held: 0, other: 0 })
    expect(c.open).toBe(11)
  })

  it('leaves out delivered, canceled, voided and deleted loads', () => {
    const c = openLoadCounts([
      ...rows('DELIVERED', 'CANCELED', 'IN_TRANSIT'),
      { status: 'IN_TRANSIT' as const, voidedAt: '2026-11-01T00:00:00Z' },
      { status: 'OPEN' as const, deletedAt: '2026-11-01T00:00:00Z' },
    ])
    expect(c.open).toBe(1)
    expect(c.inTransit).toBe(1)
  })

  it('counts held loads, drafts and tenders apart from the moving work', () => {
    const c = openLoadCounts(rows('ON_HOLD', 'DRAFT', 'TENDER_PENDING', 'TENDER_REJECTED', 'BOOKED'))
    expect(c).toMatchObject({ held: 1, other: 3, booked: 1, open: 1 })
  })

  it('is all zeros for no loads', () => {
    expect(openLoadCounts([]).open).toBe(0)
  })
})
