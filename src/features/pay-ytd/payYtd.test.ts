import { describe, it, expect } from 'vitest'
import { buildYtd, cellOf, periodsBetween } from './payYtd'
import type { DriverPayStatement } from '@/lib/driverPay'

const st = (o: Partial<DriverPayStatement>): DriverPayStatement => ({
  gross: 0, payPercent: 0.8, expensesBeforePercent: false, driverAmount: 0, totalDeductions: 0, factoringFee: 0, factoringFeePct: 0,
  subtotal: 0, totalCredits: 0, totalDebits: 0, payBeforeCredits: 0, checkAmount: 0, ...o,
})

describe('pay year to date', () => {
  it('a statement cell is gross, deductions plus debits, credits, and the check', () => {
    expect(cellOf(st({ gross: 1000, totalDeductions: 150, totalDebits: 50, totalCredits: 25, checkAmount: 625 })))
      .toEqual({ gross: 1000, deductions: 200, credits: 25, net: 625 })
  })

  it('totals each driver across periods, oldest first, and keeps drivers apart', () => {
    const lines: Record<string, Array<{ driverId: string; name: string; statement: DriverPayStatement }>> = {
      w1: [{ driverId: 'a', name: 'Ann', statement: st({ gross: 1000, totalDeductions: 100, checkAmount: 700 }) }],
      w2: [
        { driverId: 'a', name: 'Ann', statement: st({ gross: 500, totalDeductions: 40, checkAmount: 360 }) },
        { driverId: 'b', name: 'Bo', statement: st({ gross: 200, checkAmount: 160 }) },
      ],
    }
    const out = buildYtd(['w1', 'w2'], (p) => lines[p] ?? [])
    expect(out.map((d) => d.name)).toEqual(['Ann', 'Bo'])
    expect(out[0].total).toEqual({ gross: 1500, deductions: 140, credits: 0, net: 1060 })
    expect(out[0].periods.map((p) => p.period)).toEqual(['w1', 'w2'])
    expect(out[1].total.net).toBe(160)
  })

  it('a driver on two statements the same week is one line, summed', () => {
    const out = buildYtd(['w1'], () => [
      { driverId: 'a', name: 'Ann', statement: st({ gross: 100, checkAmount: 80 }) },
      { driverId: 'a', name: 'Ann', statement: st({ gross: 50, checkAmount: 40 }) },
    ])
    expect(out[0].periods).toHaveLength(1)
    expect(out[0].periods[0].gross).toBe(150)
    expect(out[0].total.net).toBe(120)
  })

  it('lists periods from first to last inclusive', () => {
    const step = (s: string) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 7); return d.toISOString().slice(0, 10) }
    expect(periodsBetween('2026-01-04', '2026-01-18', step)).toEqual(['2026-01-04', '2026-01-11', '2026-01-18'])
  })
})
