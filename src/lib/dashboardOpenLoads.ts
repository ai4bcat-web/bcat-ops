/**
 * The dashboard's open-load strip: how many loads are open right now, by where each one is. It reads the same working
 * set the Shipments board opens on (every shipment that is not Delivered or Canceled, plus delivered ones still waiting
 * to be released), so a count here is the board's column, not a history. Voided and deleted rows are not counted.
 *
 * Each open shipment lands in exactly one tile, so the tiles add up to `open`. Drafts, tenders and held loads are not
 * "moving" and are reported separately (`held`, `other`) instead of padding a tile.
 */
import type { ShipmentStatus } from '../types/tms'

export interface OpenLoadRow {
  status: ShipmentStatus
  voidedAt?: string | null
  deletedAt?: string | null
}

export interface OpenLoadCounts {
  /** Open and moving: the five tiles below added together. */
  open: number
  /** Open, nobody is hauling it yet. */
  notCovered: number
  /** Booked, planned or dispatched: a driver or carrier is lined up, not yet at the pickup. */
  booked: number
  /** At the shipper loading. */
  atPickup: number
  /** Picked up and on the road. */
  inTransit: number
  /** At the receiver: arrived, out for delivery or unloading. */
  atDelivery: number
  /** On hold. */
  held: number
  /** Drafts and tenders: not real work yet. */
  other: number
}

const BOOKED: readonly ShipmentStatus[] = ['BOOKED', 'PLANNED', 'DISPATCHED']
const IN_TRANSIT: readonly ShipmentStatus[] = ['PICKED_UP', 'IN_TRANSIT', 'RECOVERED']
const AT_DELIVERY: readonly ShipmentStatus[] = ['ARRIVED_AT_DELIVERY_TERMINAL', 'OUT_FOR_DELIVERY', 'UNLOADING']
const OTHER: readonly ShipmentStatus[] = ['DRAFT', 'TENDER_PENDING', 'TENDER_REJECTED']

export function openLoadCounts(rows: readonly OpenLoadRow[]): OpenLoadCounts {
  const c: OpenLoadCounts = { open: 0, notCovered: 0, booked: 0, atPickup: 0, inTransit: 0, atDelivery: 0, held: 0, other: 0 }
  for (const r of rows) {
    if (r.voidedAt || r.deletedAt) continue
    const s = r.status
    if (s === 'OPEN') c.notCovered++
    else if (BOOKED.includes(s)) c.booked++
    else if (s === 'LOADING') c.atPickup++
    else if (IN_TRANSIT.includes(s)) c.inTransit++
    else if (AT_DELIVERY.includes(s)) c.atDelivery++
    else if (s === 'ON_HOLD') c.held++
    else if (OTHER.includes(s)) c.other++
    // DELIVERED and CANCELED are not open work.
  }
  c.open = c.notCovered + c.booked + c.atPickup + c.inTransit + c.atDelivery
  return c
}
