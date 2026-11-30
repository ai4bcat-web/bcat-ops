import { describe, expect, it } from 'vitest'
import { adjustmentForYear, carriedOverDays, carriedOverLabel, parsePtoAdjustment } from './ptoAdjustment'
import { ptoBalance } from './ptoAllowance'

const adj = { year: '2026', carriedOverMinutes: 2400, allowanceDays: null, note: 'before the app', by: 'ryne@bcatcorp.com', at: '2026-11-30T15:00:00.000Z' }

describe('parsePtoAdjustment', () => {
  it('reads an object, a JSON string and a double-encoded string', () => {
    expect(parsePtoAdjustment(adj)?.carriedOverMinutes).toBe(2400)
    expect(parsePtoAdjustment(JSON.stringify(adj))?.year).toBe('2026')
    expect(parsePtoAdjustment(JSON.stringify(JSON.stringify(adj)))?.by).toBe('ryne@bcatcorp.com')
  })
  it('rejects garbage and bad numbers', () => {
    expect(parsePtoAdjustment(null)).toBeNull()
    expect(parsePtoAdjustment('nope')).toBeNull()
    expect(parsePtoAdjustment({ year: 'x', carriedOverMinutes: 1 })).toBeNull()
    expect(parsePtoAdjustment({ year: '2026', carriedOverMinutes: -5 })).toBeNull()
    expect(parsePtoAdjustment({ year: '2026', carriedOverMinutes: 0, allowanceDays: 'abc' })).toBeNull()
  })
  it('only applies to its own year', () => {
    expect(adjustmentForYear(adj, 2026)).not.toBeNull()
    expect(adjustmentForYear(adj, 2027)).toBeNull()
    expect(carriedOverDays(adj, '2026')).toBe(5)
    expect(carriedOverDays(adj, '2027')).toBe(0)
  })
  it('labels who entered it and when', () => {
    expect(carriedOverLabel(adj)).toBe('Carried over (entered by ryne@bcatcorp.com, Nov 30, 2026)')
  })
})

describe('ptoBalance with an adjustment', () => {
  it('Charles Best: 10-day allowance from hire date, 5 days carried over, 5 left and 40 h used', () => {
    const b = ptoBalance('2022-08-02', '2026-11-30', [], adj)!
    expect(b.allowance).toBe(10)
    expect(b.carriedOver).toBe(5)
    expect(b.used).toBe(5)
    expect(b.remaining).toBe(5)
  })
  it('Jason: allowance override with no hire date, logged day plus carried over', () => {
    const jason = { year: '2026', carriedOverMinutes: 480, allowanceDays: 5 }
    const b = ptoBalance(null, '2026-11-30', [{ workDate: '2026-11-05', minutes: 480 }], jason)!
    expect(b.allowance).toBe(5)
    expect(b.used).toBe(2)
    expect(b.remaining).toBe(3)
  })
  it('still has no balance without a hire date and no override', () => {
    expect(ptoBalance(null, '2026-11-30', [], { year: '2026', carriedOverMinutes: 480 })).toBeNull()
  })
  it('ignores an adjustment from another year', () => {
    const b = ptoBalance('2022-08-02', '2027-03-01', [], adj)!
    expect(b.carriedOver).toBe(0)
    expect(b.remaining).toBe(10)
  })
})
