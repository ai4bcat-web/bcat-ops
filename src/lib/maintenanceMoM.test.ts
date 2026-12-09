import { describe, it, expect } from 'vitest'
import { maintenanceMoM } from './maintenanceMoM'

describe('maintenanceMoM', () => {
  const inv = [
    { date: '2026-12-02', amount: 10000 }, { date: '2026-12-08', amount: 5000 }, { date: '2026-12-20', amount: 999 },
    { date: '2026-11-03', amount: 4000 }, { date: '2026-11-25', amount: 7000 }, { date: undefined, amount: 1 },
  ]
  it('compares to date with the same days last month', () => {
    expect(maintenanceMoM(inv, '2026-12-09')).toEqual({ mtd: 15000, lastSamePeriod: 4000, lastMonthTotal: 11000, delta: 11000, invoices: 2 })
  })
  it('rolls January back to December', () => {
    expect(maintenanceMoM([{ date: '2025-12-31', amount: 300 }], '2026-01-31').lastMonthTotal).toBe(300)
  })
})
