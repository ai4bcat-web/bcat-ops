import { describe, expect, it } from 'vitest'
import { addDays, laneMapFrom, loadStatusSlices, monthsForWeeks, weekStart, weeklyLoadVolume } from './dashboardPanels'
import type { LegacyMonthPayload } from './dashboardRollupLegacy'

describe('laneMapFrom', () => {
  const rows = [
    { shipDate: '2026-12-01T08:00', fromState: 'IL', toState: 'WI' },
    { shipDate: '2026-12-02T08:00', fromState: 'IL', toState: 'WI' },
    { shipDate: '2026-12-02T08:00', fromState: 'TX', toState: 'TX' },
    { shipDate: '2026-12-03T08:00', fromState: 'AZ', toState: 'IL' },
    { shipDate: '2026-12-03T08:00', fromState: 'ZZ', toState: 'IL' },
    { shipDate: '2026-12-03T08:00', fromState: null, toState: 'IL' },
    { shipDate: '2026-11-30T08:00', fromState: 'CA', toState: 'NV' },
    { shipDate: '2026-12-03T08:00', fromState: 'CA', toState: 'NV', voidedAt: '2026-12-04' },
  ]

  it('counts only non-voided loads picked up in the period with two real states', () => {
    const d = laneMapFrom(rows, '2026-12-01', '2026-12-31')
    expect(d.placed).toBe(4)
    expect(d.unplaced).toBe(2)
  })

  it('draws the busiest lanes first and sizes a state by the loads that start or end there', () => {
    const d = laneMapFrom(rows, '2026-12-01', '2026-12-31')
    expect(d.arcs).toEqual([{ from: 'IL', to: 'WI', loads: 2 }, { from: 'AZ', to: 'IL', loads: 1 }])
    expect(d.nodes.find((n) => n.state === 'IL')?.loads).toBe(3)
    expect(d.nodes.find((n) => n.state === 'TX')?.loads).toBe(1)
  })

  it('is empty when nothing was picked up in the period', () => {
    const d = laneMapFrom(rows, '2027-01-01', '2027-01-31')
    expect(d).toEqual({ placed: 0, unplaced: 0, nodes: [], arcs: [] })
  })
})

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
