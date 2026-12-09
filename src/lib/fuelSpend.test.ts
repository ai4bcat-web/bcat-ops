import { describe, it, expect } from 'vitest'
import { fuelSpend } from './fuelSpend'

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
})
