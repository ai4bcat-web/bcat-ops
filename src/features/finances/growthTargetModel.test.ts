import { describe, it, expect } from 'vitest'
import { cashGrowthModel, type MonthProfit } from './growthTargetModel'

// Synthetic months — round numbers, not real results.
const a: MonthProfit = { month: '2026-01', ivan: -5_000, ownerOp: 14_000, amazon: 0, brokerage: 40_000 } // 49,000
const b: MonthProfit = { month: '2026-02', ivan: 7_000, ownerOp: 11_000, amazon: 0, brokerage: 22_000 } // 40,000

describe('cashGrowthModel', () => {
  it('needs overhead plus the growth in profit', () => {
    const m = cashGrowthModel([a, b], 30_000, 0)
    expect(m.rows.map((r) => r.profitNeeded)).toEqual([40_000, 45_000, 50_000])
    expect(m.breakEven).toBe(30_000)
  })

  it('averages the months and measures the gap to each target', () => {
    const m = cashGrowthModel([a, b], 30_000, 0)
    expect(m.avgProfit).toBe(44_500)
    expect(m.avgCashGrowth).toBe(14_500)
    expect(m.rows.map((r) => r.onTrack)).toEqual([true, false, false])
    expect(m.rows[2].gap).toBe(-5_500)
  })

  it('counts other cash out against the target', () => {
    const m = cashGrowthModel([a, b], 30_000, 10_000)
    expect(m.rows.map((r) => r.profitNeeded)).toEqual([50_000, 55_000, 60_000])
    expect(m.rows[0].onTrack).toBe(false)
  })

  it('reports each month’s cash growth', () => {
    const m = cashGrowthModel([a], 30_000, 0)
    expect(m.months[0].total).toBe(49_000)
    expect(m.months[0].cashGrowth).toBe(19_000)
  })

  it('is never on track with no months', () => {
    const m = cashGrowthModel([], 30_000, 0)
    expect(m.avgProfit).toBe(0)
    expect(m.rows.every((r) => !r.onTrack)).toBe(true)
  })
})
