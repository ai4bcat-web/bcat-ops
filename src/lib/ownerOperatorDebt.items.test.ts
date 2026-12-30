import { describe, expect, it } from 'vitest'
import { debtItems } from './ownerOperatorDebt'

const c = (id: string, periodStart: string, amount: number, reason?: string) => ({ id, periodStart, amount, reason, date: periodStart })
const p = (id: string, periodStart: string, amount: number, source: 'CHECK' | 'HAND' = 'CHECK') => ({ id, periodStart, amount, source, date: periodStart })

describe('debtItems', () => {
  it('applies payments to the oldest debt first and splits across debts', () => {
    const { items, unapplied } = debtItems([c('a', '2026-12-13', 1000, 'Deductions'), c('b', '2026-12-20', 400, 'Tolls')], [p('p1', '2026-12-20', 1200)])
    expect(items.map((i) => [i.id, i.paid, i.remaining])).toEqual([['a', 1000, 0], ['b', 200, 200]])
    expect(items[1].payments).toHaveLength(1)
    expect(unapplied).toBe(0)
  })
  it('does not reach a later debt before an earlier one is cleared, and keeps cents exact', () => {
    const { items } = debtItems([c('a', '2026-12-13', 100.1), c('b', '2026-12-13', 50.2)], [p('p1', '2026-12-13', 0.1), p('p2', '2026-12-20', 100, 'HAND')])
    expect(items[0].remaining).toBe(0)
    expect(items[1].remaining).toBe(50.2)
    expect(items[0].payments.map((x) => x.amount)).toEqual([0.1, 100])
  })
  it('throughWeek hides later debts and payments; overpayment is reported', () => {
    const r = debtItems([c('a', '2026-12-13', 100), c('b', '2026-12-27', 50)], [p('p1', '2026-12-20', 30), p('p2', '2026-12-27', 500)], '2026-12-20')
    expect(r.items.map((i) => i.id)).toEqual(['a'])
    expect(r.items[0].remaining).toBe(70)
    const all = debtItems([c('a', '2026-12-13', 100)], [p('p1', '2026-12-13', 130)])
    expect(all.unapplied).toBe(30)
  })
  it('a payment before any debt is applied to the first one that shows up', () => {
    const { items } = debtItems([c('a', '2026-12-20', 100)], [p('p1', '2026-12-13', 40)])
    expect(items[0].remaining).toBe(60)
  })
})

import { debtSummary } from './ownerOperatorDebt'
import { shiftWeek } from '@/features/driver-pay/week'

describe('debtSummary', () => {
  const entries = [
    { id: 'e1', driverId: 'd1', periodStart: '2026-12-20', kind: 'CHARGE', amount: 1126.67, reason: 'Deductions owed', date: '2026-12-23' },
    { id: 'e2', driverId: 'd1', periodStart: '2026-12-20', kind: 'CHARGE', amount: 419.9, reason: 'Tolls', date: '2026-12-23' },
    { id: 'e3', driverId: 'd2', periodStart: '2026-12-20', kind: 'CHARGE', amount: 5, reason: 'Other driver' },
  ]
  const credits = [{ id: 'c1', driverId: 'd1', periodStart: '2026-12-27', kind: 'DEBIT', reasonCode: 'DEBT_PAYMENT', amount: 500, label: 'Weekly', date: '2026-12-30' }]
  it('lists each debt with the check payment against the oldest one', () => {
    const s = debtSummary(entries, credits, 'd1', '2026-12-27', (w) => shiftWeek(w, 1))!
    expect(s.closing).toBeCloseTo(1046.57, 2)
    expect(s.items!.map((i) => [i.reason, i.remaining])).toEqual([['Deductions owed', 626.67], ['Tolls', 419.9]])
    expect(s.items![0].payments[0].source).toBe('CHECK')
  })
  it('is null for a driver with nothing', () => {
    expect(debtSummary(entries, credits, 'nobody', '2026-12-27', (w) => shiftWeek(w, 1))).toBeNull()
  })
})
