import { describe, expect, it } from 'vitest'
import { assignDriverColors, LOAD_HIGHLIGHT_PALETTE } from './driverColors'

describe('assignDriverColors', () => {
  it('gives every driver on a day a different colour, even when picks collide or are missing', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `drv-${i}`)
    const out = assignDriverColors(ids, (d) => (d === 'drv-0' || d === 'drv-1' ? 'driver-3' : null))
    expect(out.size).toBe(12)
    expect(new Set(out.values()).size).toBe(12)
    expect(out.get('drv-0')).toBe('driver-3')
    expect(out.get('drv-1')).not.toBe('driver-3')
  })
  it('is stable for the same driver', () => {
    expect(assignDriverColors(['abc'], () => null).get('abc')).toBe(assignDriverColors(['abc'], () => null).get('abc'))
    expect(LOAD_HIGHLIGHT_PALETTE.map((p) => p.key)).toContain(assignDriverColors(['abc'], () => null).get('abc'))
  })
})
