import { describe, expect, it } from 'vitest'
import { currentBalance, debtWeeks, isDebtPaymentDebit, type DebtEntry } from './ownerOperatorDebt'

const next = (s: string) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 7); return d.toISOString().slice(0, 10) }
const e = (periodStart: string, kind: 'CHARGE' | 'PAYMENT', amount: number): DebtEntry => ({ id: `${periodStart}${kind}${amount}`, driverId: 'd', periodStart, kind, amount })

describe('owner operator debt', () => {
  it('carries the balance week to week and takes contributions off it', () => {
    const w = debtWeeks([e('2026-12-06', 'CHARGE', 3000), e('2026-12-20', 'PAYMENT', 100)], [{ periodStart: '2026-12-13', amount: 500 }, { periodStart: '2026-12-20', amount: 500.5 }], '2026-12-20', next)
    expect(w.map((x) => x.closing)).toEqual([3000, 2500, 1899.5])
    expect(w[1]).toMatchObject({ opening: 3000, fromCheck: 500, closing: 2500 })
    expect(currentBalance(w)).toBe(1899.5)
  })
  it('keeps empty weeks so the balance is continuous, up to the last week asked for', () => {
    const w = debtWeeks([e('2026-12-06', 'CHARGE', 1000)], [], '2026-12-20', next)
    expect(w.map((x) => x.periodStart)).toEqual(['2026-12-06', '2026-12-13', '2026-12-20'])
    expect(currentBalance(w)).toBe(1000)
  })
  it('is empty with no history', () => {
    expect(debtWeeks([], [], '2026-12-20', next)).toEqual([])
    expect(currentBalance([])).toBe(0)
  })
  it('counts only approved Debt payment debits', () => {
    expect(isDebtPaymentDebit({ kind: 'DEBIT', reasonCode: 'DEBT_PAYMENT' })).toBe(true)
    expect(isDebtPaymentDebit({ kind: 'DEBIT', reasonCode: 'DEBT_PAYMENT', approvalStatus: 'PENDING' })).toBe(false)
    expect(isDebtPaymentDebit({ kind: 'CREDIT', reasonCode: 'DEBT_PAYMENT' })).toBe(false)
    expect(isDebtPaymentDebit({ kind: 'DEBIT', reasonCode: 'FINE' })).toBe(false)
  })
})
