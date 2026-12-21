import { describe, expect, it } from 'vitest'
import { momMonths, pctChange, sumByMonth } from './monthOverMonth'

describe('momMonths', () => {
  it('ends with the current month, partial, and crosses the year', () => {
    const m = momMonths('2026-01-15', 3)
    expect(m.map((x) => x.key)).toEqual(['2025-11', '2025-12', '2026-01'])
    expect(m.map((x) => x.partial)).toEqual([false, false, true])
  })
})

describe('sumByMonth', () => {
  it('sums per month and drops rows outside the window', () => {
    const months = momMonths('2026-12-21', 2)
    const out = sumByMonth(
      [{ d: '2026-11-03', a: 5 }, { d: '2026-11-30', a: 7 }, { d: '2026-12-01', a: 2 }, { d: '2026-05-01', a: 99 }, { d: null, a: 1 }],
      months, (r) => r.d, (r) => r.a,
    )
    expect(out).toEqual({ '2026-11': 12, '2026-12': 2 })
  })
})

describe('pctChange', () => {
  it('rounds, and has no answer without a baseline', () => {
    expect(pctChange(200, 250)).toBe(25)
    expect(pctChange(200, 100)).toBe(-50)
    expect(pctChange(0, 0)).toBe(0)
    expect(pctChange(0, 5)).toBeNull()
  })
})
