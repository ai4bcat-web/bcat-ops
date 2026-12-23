import { describe, expect, it } from 'vitest'
import { unitsForSlot, slotNeedsDate } from './BulkAssetDocModal'
import { slotsForAsset } from '@/lib/fileHub'

const u = (id: string, type: 'truck' | 'trailer') => ({ id, type, unitNumber: id, fleetGroup: 'LOCAL' }) as never

describe('bulk asset document', () => {
  it('IFTA goes on trucks only, insurance on both', () => {
    const units = [u('t1', 'truck'), u('t2', 'truck'), u('r1', 'trailer')]
    expect(unitsForSlot(units, 'ifta_decals').map((x) => x.id)).toEqual(['t1', 't2'])
    expect(unitsForSlot(units, 'insurance_cert')).toHaveLength(3)
  })
  it('IFTA asks for a date, photos and DOT do not', () => {
    const slots = slotsForAsset('truck', 'LOCAL')
    expect(slotNeedsDate(slots.find((s) => s.key === 'ifta_decals')!)).toBe(true)
    expect(slotNeedsDate(slots.find((s) => s.key === 'photo_front')!)).toBe(false)
    expect(slotNeedsDate(slots.find((s) => s.key === 'annual_dot_inspection')!)).toBeFalsy()
  })
})
