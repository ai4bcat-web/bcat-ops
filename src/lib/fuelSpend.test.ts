import { describe, it, expect } from 'vitest'
import { fuelSpend, fuelingTrucks, fuelTrend } from './fuelSpend'

describe('fuelSpend', () => {
  const tx = (transactionDate: string, amount: number, fuelType = 'ULSD') => ({ transactionDate, amount, fuelType })
  it('compares the week and month to date with the same days before', () => {
    // 2026-12-09 is a Wednesday: this week starts Sun 12-06; last week 11-29..12-05, same days 11-29..12-02
    const r = fuelSpend([
      tx('2026-12-07', 100), tx('2026-12-09', 50), tx('2026-12-10', 999),
      tx('2026-12-01', 40), tx('2026-12-04', 30), tx('2026-11-02', 20), tx('2026-11-20', 10), tx('2026-12-08', 5, 'SCALE'),
    ], '2026-12-09')
    expect(r.week).toBe(150)
    expect(r.lastWeekSame).toBe(40)
    expect(r.lastWeekTotal).toBe(70)
    expect(r.month).toBe(220)
    expect(r.lastMonthSame).toBe(20)
    expect(r.lastMonthTotal).toBe(30)
  })
  it('counts distinct trucks fueling this week by fleet, and lists monthly spend', () => {
    const t = (transactionDate: string, truckId: string, amount = 10) => ({ transactionDate, amount, fuelType: 'ULSD', truckId })
    const r = fuelingTrucks([t('2026-12-07', 'a'), t('2026-12-08', 'a'), t('2026-12-08', 'b'), t('2026-12-09', 'c'), t('2026-12-01', 'd')], '2026-12-09',
      (x) => (x.truckId === 'a' ? 'LOCAL' : x.truckId === 'b' ? 'BOX_TRUCK' : null))
    expect(r).toEqual({ total: 3, byFleet: { LOCAL: 1, BOX_TRUCK: 1, OTHER: 1 } })
    expect(fuelTrend([t('2026-11-05', 'a', 7), t('2026-12-20', 'a', 3), t('2026-12-02', 'a', 5)], '2026-12-09', 2).map((p) => [p.month, p.value, !!p.partial])).toEqual([['2026-11', 7, false], ['2026-12', 5, true]])
  })
})
