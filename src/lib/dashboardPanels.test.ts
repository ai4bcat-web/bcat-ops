import { describe, expect, it } from 'vitest'
import { addDays, loadStatusSlices, monthsForWeeks, weekStart, weeklyLoadVolume } from './dashboardPanels'
import type { LegacyMonthPayload } from './dashboardRollupLegacy'

describe('loadStatusSlices', () => {
  it('puts the delivered count first and the open counts after it', () => {
    const s = loadStatusSlices(12, { open: 9, notCovered: 2, booked: 3, atPickup: 1, inTransit: 2, atDelivery: 1, held: 1, other: 4 })
    expect(s.map((x) => [x.key, x.value])).toEqual([
      ['delivered', 12], ['in-transit', 2], ['at-pickup', 1], ['at-delivery', 1], ['booked', 3], ['not-covered', 2], ['held', 1],
    ])
  })
})

describe('weeks', () => {
  it('starts a week on Sunday', () => {
    expect(weekStart('2026-12-01')).toBe('2026-11-29')
    expect(weekStart('2026-11-29')).toBe('2026-11-29')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
  })

  it('lists the months a run of weeks touches, across a year end', () => {
    expect(monthsForWeeks('2026-12-01', 6)).toEqual(['2026-10', '2026-11', '2026-12'])
    expect(monthsForWeeks('2027-01-05', 6)).toEqual(['2026-11', '2026-12', '2027-01'])
  })

  const nov: LegacyMonthPayload = { v: 1, days: { '2026-11-02': { 'a|b': { n: 2, rev: 0, rated: 0 }, 'c|d': { n: 1, rev: 0, rated: 0 } }, '2026-11-30': { 'a|b': { n: 4, rev: 0, rated: 0 } } } }
  const dec: LegacyMonthPayload = { v: 1, days: { '2026-12-01': { 'a|b': { n: 5, rev: 0, rated: 0 } }, '2026-12-05': { 'a|b': { n: 9, rev: 0, rated: 0 } } } }

  it('counts loads delivered per Sunday-to-Saturday week, the last bar being the week in progress', () => {
    const bars = weeklyLoadVolume([nov, dec], '2026-12-01', 4)
    expect(bars.map((b) => b.label)).toEqual(['Nov 8', 'Nov 15', 'Nov 22', 'This week'])
    expect(bars).toHaveLength(4)
    expect(bars[0].start).toBe('2026-11-08')
    // Nov 2 is before the first bar; Nov 30 and Dec 1 fall in the week that starts Nov 29.
    expect(bars[3]).toMatchObject({ start: '2026-11-29', label: 'This week', loads: 9, partial: true })
    expect(bars[0].loads).toBe(0)
  })

  it('does not count days after today', () => {
    const bars = weeklyLoadVolume([dec], '2026-12-01', 1)
    expect(bars[0].loads).toBe(5)
  })
})
