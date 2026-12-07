import { describe, it, expect } from 'vitest'
import { approvedDaysOff, daysOffText, isOffOn, offBadgeText, offDaysOf } from './daysOff'

const row = (over: Partial<{ driverId: string; type: string; startDate: string; endDate: string; status: string | null }>) =>
  ({ driverId: 'd1', type: 'FULL_DAY_OFF', startDate: '2026-12-03', endDate: '2026-12-03', status: 'APPROVED', ...over })

describe('approvedDaysOff', () => {
  it('lists PTO and ordinary days off alike, soonest first', () => {
    const r = approvedDaysOff([row({ type: 'PTO', startDate: '2026-12-10', endDate: '2026-12-10' }), row({})], 'd1', '2026-12-01')
    expect(r).toEqual([{ start: '2026-12-03', end: '2026-12-03' }, { start: '2026-12-10', end: '2026-12-10' }])
  })
  it('leaves out pending, denied, other drivers, early/late starts and days already past', () => {
    const r = approvedDaysOff([
      row({ status: 'PENDING' }), row({ status: 'DENIED' }), row({ driverId: 'd2' }),
      row({ type: 'EARLY_START' }), row({ type: 'LATE_START' }), row({ startDate: '2026-11-20', endDate: '2026-11-20' }),
    ], 'd1', '2026-12-01')
    expect(r).toEqual([])
  })
  it('reads a row with no status as approved', () => {
    expect(approvedDaysOff([row({ status: null })], 'd1', '2026-12-01')).toHaveLength(1)
  })
  it('merges back-to-back days and keeps a range that is still under way', () => {
    const r = approvedDaysOff([row({ startDate: '2026-12-03', endDate: '2026-12-04' }), row({ type: 'PTO', startDate: '2026-12-05', endDate: '2026-12-05' })], 'd1', '2026-12-04')
    expect(r).toEqual([{ start: '2026-12-03', end: '2026-12-05' }])
  })
})

describe('labels', () => {
  const ranges = [{ start: '2026-12-03', end: '2026-12-05' }, { start: '2026-12-10', end: '2026-12-10' }]
  it('says Off today only while a day off is under way', () => {
    expect(offBadgeText(ranges, '2026-12-04')).toBe('Off today')
    expect(offBadgeText(ranges, '2026-12-01')).toBe('Off Dec 3')
    expect(offBadgeText([], '2026-12-01')).toBeNull()
    expect(isOffOn(ranges, '2026-12-07')).toBe(false)
  })
  it('lists ranges and counts the rest', () => {
    expect(daysOffText(ranges)).toBe('Dec 3 – Dec 5, Dec 10')
    expect(daysOffText(ranges, 1)).toBe('Dec 3 – Dec 5 +1 more')
  })
  it('never mentions PTO or pay', () => {
    expect(offBadgeText(ranges, '2026-12-01') + daysOffText(ranges)).not.toMatch(/pto|pay|hours/i)
  })
})

describe('offDaysOf', () => {
  it('returns the days a driver is approved off, including past ones, and nothing for pending or other drivers', () => {
    const rows = [row({ startDate: '2026-12-03', endDate: '2026-12-04' }), row({ status: 'PENDING', startDate: '2026-12-08', endDate: '2026-12-08' }), row({ driverId: 'd2', startDate: '2026-12-09', endDate: '2026-12-09' })]
    expect(offDaysOf(rows, 'd1', ['2026-12-02', '2026-12-04', '2026-12-08', '2026-12-09'])).toEqual(['2026-12-04'])
    expect(offDaysOf(rows, '', ['2026-12-04'])).toEqual([])
  })
})
