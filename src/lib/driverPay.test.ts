import { describe, it, expect } from 'vitest'
import { calcDriverPay, factoringFeePctFor, tripPayAmount, effectivePayRate, payGroupForWeek, explicitWeekMode, payModeChangeRefusal, pinWeekPayMode, payModeHistory, clearWeekPayMode, effectiveFixedExpenses, fixedExpenseLineLabel } from './driverPay'
import type { PayTripInput, PayDeductionInput, PayCreditInput, PayRateOverride, FixedExpenseInput } from './driverPay'

const addDays = (iso: string, days: number): string => {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// Each "trip set" is reduced to its freight total; the calc only needs the sum.
const tripsTotaling = (gross: number): PayTripInput[] => [{ freightAmount: gross }]
const ded = (total: number): PayDeductionInput[] => [{ label: 'expenses', amount: total }]

describe('calcDriverPay — verified against production pay sheets (plus the 2% factoring fee)', () => {
  it('Chad: 42% AFTER expenses', () => {
    // gross 10,262.06 − (deductions 2,561.68 + fee 205.24) = 7,495.14 subtotal; check = 42%
    const r = calcDriverPay(tripsTotaling(10_262.06), { payPercent: 0.42, expensesBeforePercent: true }, ded(2_561.68))
    expect(r.factoringFee).toBeCloseTo(205.24, 2)
    expect(r.subtotal).toBeCloseTo(7_495.14, 2)
    expect(r.checkAmount).toBeCloseTo(3_147.96, 2)
    // each load shows full freight in the Amount column
    expect(tripPayAmount(765.78, { payPercent: 0.42, expensesBeforePercent: true })).toBeCloseTo(765.78, 2)
  })

  it('Lee: 88% of gross, THEN minus expenses', () => {
    const r = calcDriverPay(tripsTotaling(11_044.23), { payPercent: 0.88, expensesBeforePercent: false }, ded(1_798.22))
    expect(r.driverAmount).toBeCloseTo(9_718.92, 2)
    expect(r.factoringFee).toBeCloseTo(220.88, 2)
    expect(r.checkAmount).toBeCloseTo(7_699.82, 2)
    // per-load amount = 88% of freight
    expect(tripPayAmount(300, { payPercent: 0.88, expensesBeforePercent: false })).toBeCloseTo(264, 2)
  })

  it('Mike: 85% of gross, THEN minus expenses', () => {
    const r = calcDriverPay(tripsTotaling(5_457.24), { payPercent: 0.85, expensesBeforePercent: false }, ded(1_081.11))
    expect(r.driverAmount).toBeCloseTo(4_638.65, 2)
    expect(r.checkAmount).toBeCloseTo(3_448.40, 2)
  })

  it('Roy: 88% of gross, THEN minus expenses', () => {
    const r = calcDriverPay(tripsTotaling(5_906.03), { payPercent: 0.88, expensesBeforePercent: false }, ded(500))
    expect(r.driverAmount).toBeCloseTo(5_197.31, 2)
    expect(r.checkAmount).toBeCloseTo(4_579.19, 2)
  })

  it('sums freight across many trips, including cancelled', () => {
    const trips: PayTripInput[] = [
      { freightAmount: 300, status: 'Completed' },
      { freightAmount: 175, status: 'Cancelled' }, // still counted
      { freightAmount: 463.33, status: 'Completed' },
    ]
    const r = calcDriverPay(trips, { payPercent: 0.88, expensesBeforePercent: false }, [])
    expect(r.gross).toBeCloseTo(938.33, 2)
    expect(r.checkAmount).toBeCloseTo(0.88 * 938.33 - 18.77, 2)
  })

  it('no trips / no deductions → zero', () => {
    const r = calcDriverPay([], { payPercent: 0.42, expensesBeforePercent: true }, [])
    expect(r.gross).toBe(0)
    expect(r.checkAmount).toBe(0)
    expect(r.totalCredits).toBe(0)
  })

  it('expenses with no gross → the driver owes the full amount, not a percent of it', () => {
    const r = calcDriverPay([], { payPercent: 0.5, expensesBeforePercent: true, factoringFeePct: 0 }, ded(1_126.67))
    expect(r.checkAmount).toBe(-1_126.67)
  })

  it('a profitable week still takes the percent of the net', () => {
    const r = calcDriverPay(tripsTotaling(3_000), { payPercent: 0.5, expensesBeforePercent: true, factoringFeePct: 0 }, ded(1_000))
    expect(r.checkAmount).toBe(1_000)
  })
})

describe('factoring fee — Amazon is never factored', () => {
  it('is 0% for the Amazon pay group and 2% for everyone who goes through the factor', () => {
    expect(factoringFeePctFor('AMAZON')).toBe(0)
    expect(factoringFeePctFor('OWNER_OPERATOR')).toBe(0.02)
    expect(factoringFeePctFor('BOX_TRUCK')).toBe(0.02)
    expect(factoringFeePctFor(null)).toBe(0.02)
  })

  it('an Amazon statement carries no fee: the check is the full % of gross minus expenses', () => {
    const r = calcDriverPay(
      tripsTotaling(2_000),
      { payPercent: 0.88, expensesBeforePercent: false, factoringFeePct: factoringFeePctFor('AMAZON') },
      ded(100),
    )
    expect(r.factoringFeePct).toBe(0)
    expect(r.factoringFee).toBe(0)
    expect(r.totalDeductions).toBe(100)
    expect(r.checkAmount).toBeCloseTo(0.88 * 2_000 - 100, 2)
  })

  it('the same freight through the factor pays $40 more in deductions', () => {
    const amazon = calcDriverPay(tripsTotaling(2_000), { payPercent: 0.88, expensesBeforePercent: false, factoringFeePct: 0 }, ded(100))
    const factored = calcDriverPay(tripsTotaling(2_000), { payPercent: 0.88, expensesBeforePercent: false }, ded(100))
    expect(factored.factoringFeePct).toBe(0.02)
    expect(factored.checkAmount).toBeCloseTo(amazon.checkAmount - 40, 2)
  })
})

describe('factoring fee — a factored statement pays 2% of gross', () => {
  it('charges exactly 2% of gross as its own deduction line', () => {
    const r = calcDriverPay(tripsTotaling(1_234.56), { payPercent: 0.88, expensesBeforePercent: false }, [])
    expect(r.factoringFee).toBeCloseTo(24.69, 2)
    expect(r.checkAmount).toBeCloseTo(0.88 * 1_234.56 - 24.69, 2)
  })

  it('appears once when the statement also has fixed expenses and credits', () => {
    const r = calcDriverPay(
      tripsTotaling(2_000),
      { payPercent: 0.5, expensesBeforePercent: true },
      ded(200),
      [{ label: 'Detention', amount: 50 }],
    )
    // totalDeductions = 200 expenses + 40 fee; check = 50% × (2000 − 240) + 50
    expect(r.factoringFee).toBeCloseTo(40, 2)
    expect(r.totalDeductions).toBeCloseTo(240, 2)
    expect(r.checkAmount).toBeCloseTo(0.5 * (2_000 - 240) + 50, 2)
  })

  it('is zero when the statement has no gross', () => {
    const r = calcDriverPay([], { payPercent: 0.88, expensesBeforePercent: false }, [])
    expect(r.factoringFee).toBe(0)
  })
})

describe('credits — extra pay added to the check', () => {
  const credit = (amount: number, reasonCode = 'DETENTION'): PayCreditInput[] => [{ label: 'detention', amount, reasonCode }]

  it('Zak-style (50% AFTER expenses): the credit lands on the check at 100%', () => {
    const setting = { payPercent: 0.5, expensesBeforePercent: true }
    const base = calcDriverPay(tripsTotaling(4_000), setting, ded(1_000))
    const withCredit = calcDriverPay(tripsTotaling(4_000), setting, ded(1_000), credit(150))
    // 50% × (4000 − 1000 − 80 fee) = 1460, + 150 credit = 1610 — NOT 50% of the credit
    expect(base.checkAmount).toBeCloseTo(1_460, 2)
    expect(withCredit.payBeforeCredits).toBeCloseTo(1_460, 2)
    expect(withCredit.totalCredits).toBeCloseTo(150, 2)
    expect(withCredit.checkAmount).toBeCloseTo(1_610, 2)
  })

  it('88%-of-gross model: the credit is also paid in full', () => {
    const setting = { payPercent: 0.88, expensesBeforePercent: false }
    const r = calcDriverPay(tripsTotaling(1_000), setting, ded(100), credit(75))
    // 0.88 × 1000 = 880 − (100 + 20 fee) = 760, + 75 = 835
    expect(r.payBeforeCredits).toBeCloseTo(760, 2)
    expect(r.checkAmount).toBeCloseTo(835, 2)
  })

  it('sums several credits and leaves gross/deductions untouched', () => {
    const r = calcDriverPay(tripsTotaling(2_000), { payPercent: 0.5, expensesBeforePercent: true }, ded(200), [
      { label: 'Detention', amount: 120.5, reasonCode: 'DETENTION' },
      { label: 'Layover', amount: 200, reasonCode: 'LAYOVER' },
      { label: 'Safety bonus', amount: 79.5, reasonCode: 'BONUS' },
    ])
    expect(r.gross).toBeCloseTo(2_000, 2)
    expect(r.totalDeductions).toBeCloseTo(240, 2) // 200 expenses + 40 fee
    expect(r.totalCredits).toBeCloseTo(400, 2)
    expect(r.checkAmount).toBeCloseTo(0.5 * (2_000 - 240) + 400, 2)
  })

  it('credits can lift a negative check back into the black', () => {
    const r = calcDriverPay(tripsTotaling(500), { payPercent: 0.5, expensesBeforePercent: true }, ded(900), credit(300))
    expect(r.payBeforeCredits).toBeCloseTo(-410, 2)   // the full (500 − 900 − 10 fee) — no percent of a loss
    expect(r.checkAmount).toBeCloseTo(-110, 2)
  })

  it('no credits → check is unchanged from the pre-credit pay', () => {
    const r = calcDriverPay(tripsTotaling(1_000), { payPercent: 0.5, expensesBeforePercent: true }, ded(100))
    expect(r.totalCredits).toBe(0)
    expect(r.checkAmount).toBeCloseTo(r.payBeforeCredits, 2)
  })

  it('rounds to cents', () => {
    const r = calcDriverPay(tripsTotaling(1_000.01), { payPercent: 0.5, expensesBeforePercent: true }, [], [
      { label: 'a', amount: 33.333 }, { label: 'b', amount: 0.007 },
    ])
    expect(r.totalCredits).toBeCloseTo(33.34, 2)
    expect(r.checkAmount).toBeCloseTo(523.35, 2)
  })
})

describe('effectivePayRate — pinned rate windows', () => {
  // Chad's real timeline: 42% after expenses historically, Lee/Roy-style 88% − expenses
  // for the weeks of 8/16 and 8/23/2026, then 50% after expenses from 8/30 on.
  const history: PayRateOverride[] = [
    { from: '1970-01-01', until: '2026-08-16', payPercent: 0.42, expensesBeforePercent: true },
    { from: '2026-08-16', until: '2026-08-30', payPercent: 0.88, expensesBeforePercent: false },
  ]
  const chad = { payPercent: 0.5, expensesBeforePercent: true, rateHistory: history }

  it('weeks before the change keep the old pinned rate', () => {
    expect(effectivePayRate(chad, '2026-08-09')).toEqual({ payPercent: 0.42, expensesBeforePercent: true })
  })

  it('the two 88% weeks pay like Lee and Roy', () => {
    expect(effectivePayRate(chad, '2026-08-16')).toEqual({ payPercent: 0.88, expensesBeforePercent: false })
    expect(effectivePayRate(chad, '2026-08-23')).toEqual({ payPercent: 0.88, expensesBeforePercent: false })
  })

  it('8/30 and every later week falls through to the base 50% after expenses', () => {
    expect(effectivePayRate(chad, '2026-08-30')).toEqual({ payPercent: 0.5, expensesBeforePercent: true })
    expect(effectivePayRate(chad, '2027-01-03')).toEqual({ payPercent: 0.5, expensesBeforePercent: true })
  })

  it('no history (every other driver) means the base rate, unchanged', () => {
    expect(effectivePayRate({ payPercent: 0.88, expensesBeforePercent: false }, '2026-08-16'))
      .toEqual({ payPercent: 0.88, expensesBeforePercent: false })
    expect(effectivePayRate({ payPercent: 0.88, expensesBeforePercent: false, rateHistory: [] }, '2026-08-16'))
      .toEqual({ payPercent: 0.88, expensesBeforePercent: false })
  })

  it('until is exclusive — the boundary week belongs to the NEXT window', () => {
    expect(effectivePayRate(chad, '2026-08-15')).toEqual({ payPercent: 0.42, expensesBeforePercent: true })
  })
})

describe('debits — money off the check at 100%, AFTER the net', () => {
  const debit = (amount: number, reasonCode = 'CASH_ADVANCE') => [{ label: 'advance', amount, reasonCode }]

  it('after-expenses driver bears the FULL debit, not their pay % of it', () => {
    const setting = { payPercent: 0.5, expensesBeforePercent: true }
    // 50% × (4000 − 1000 − 80 fee) = 1460; a $200 debit costs the whole $200, not $100
    const r = calcDriverPay(tripsTotaling(4_000), setting, ded(1_000), [], debit(200))
    expect(r.payBeforeCredits).toBeCloseTo(1_460, 2)
    expect(r.totalDebits).toBeCloseTo(200, 2)
    expect(r.checkAmount).toBeCloseTo(1_260, 2)
  })

  it('88%-of-gross model: subtracted in full after the net', () => {
    const setting = { payPercent: 0.88, expensesBeforePercent: false }
    const r = calcDriverPay(tripsTotaling(1_000), setting, ded(100), [], debit(75))
    expect(r.checkAmount).toBeCloseTo(0.88 * 1_000 - 100 - 20 - 75, 2)
  })

  it('credits and debits compose: check = net + credits − debits', () => {
    const setting = { payPercent: 0.5, expensesBeforePercent: true }
    const r = calcDriverPay(tripsTotaling(2_000), setting, [], [{ label: 'bonus', amount: 100 }], debit(40))
    expect(r.checkAmount).toBeCloseTo(0.5 * (2_000 - 40) + 100 - 40, 2)
  })

  it('no debits — statements are unchanged', () => {
    const r = calcDriverPay(tripsTotaling(1_000), { payPercent: 0.88, expensesBeforePercent: false }, [])
    expect(r.totalDebits).toBe(0)
    expect(r.checkAmount).toBeCloseTo(860, 2) // 880 − 20 fee
  })
})

describe('effectiveFixedExpenses — daily-prorated fixed charges', () => {
  // Chad's real case: PLATES was deleted from settings and every past week lost it.
  // Bounded charges keep history: PLATES applies to weeks BEFORE 2026-08-30 only.
  const charges = [
    { label: 'ELD', amount: 20 },
    { label: 'PLATES', amount: 75, until: '2026-08-30' },
    { label: 'NEW ESCROW', amount: 50, from: '2026-09-06' },
  ]

  it('a past week keeps the since-ended charge', () => {
    expect(effectiveFixedExpenses(charges, '2026-08-23', addDays('2026-08-23', 6)).map((f) => f.label))
      .toEqual(['ELD', 'PLATES'])
  })

  it('the week it ends on no longer has it', () => {
    expect(effectiveFixedExpenses(charges, '2026-08-30', addDays('2026-08-30', 6)).map((f) => f.label))
      .toEqual(['ELD'])
  })

  it('a future-dated charge starts on its from week, not before', () => {
    expect(effectiveFixedExpenses(charges, '2026-09-06', addDays('2026-09-06', 6)).map((f) => f.label))
      .toEqual(['ELD', 'NEW ESCROW'])
  })

  it('unbounded charges (every existing row) apply everywhere', () => {
    expect(effectiveFixedExpenses([{ label: 'ELD', amount: 20 }], '1999-01-03', addDays('1999-01-03', 6)))
      .toHaveLength(1)
    expect(effectiveFixedExpenses(null, '2026-08-23', addDays('2026-08-23', 6))).toEqual([])
  })

  it('full-period aligned windows keep the original amount', () => {
    const r = effectiveFixedExpenses(
      [{ label: 'ELD', amount: 20 }],
      '2026-08-23',
      addDays('2026-08-23', 6),
    )
    expect(r[0].amount).toBe(20)
  })

  it('prorates a midweek amount change across the same expenseId series', () => {
    const rows: FixedExpenseInput[] = [
      { label: 'INSURANCE', amount: 100, from: '2026-09-06', until: '2026-09-09', revisionId: 'r1', expenseId: 'e1' },
      { label: 'INSURANCE', amount: 200, from: '2026-09-09', until: null, revisionId: 'r2', expenseId: 'e1' },
    ]
    const r = effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 6))
    expect(r.map((f) => f.amount)).toEqual([42.86, 114.28])
    expect(r.reduce((s, f) => s + f.amount, 0)).toBeCloseTo(157.14, 2)
  })

  it('names the day fraction on partial-period lines only, so the sheet explains the odd amount', () => {
    const rows: FixedExpenseInput[] = [
      { label: 'ELD', amount: 20 },
      { label: 'INSURANCE', amount: 100, from: '2026-09-06', until: '2026-09-09', revisionId: 'r1', expenseId: 'e1' },
      { label: 'INSURANCE', amount: 200, from: '2026-09-09', until: null, revisionId: 'r2', expenseId: 'e1' },
    ]
    const r = effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 6))
    expect(r.map(fixedExpenseLineLabel)).toEqual(['ELD', 'INSURANCE (3/7 days)', 'INSURANCE (4/7 days)'])
  })

  it('same-rate split cannot create or lose a cent', () => {
    const rows: FixedExpenseInput[] = [
      { label: 'INSURANCE', amount: 100, from: '2026-09-06', until: '2026-09-09', revisionId: 'r1', expenseId: 'e1' },
      { label: 'INSURANCE', amount: 100, from: '2026-09-09', until: null, revisionId: 'r2', expenseId: 'e1' },
    ]
    const r = effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 6))
    expect(r.reduce((s, f) => s + f.amount, 0)).toBe(100)
  })

  it('prorates 14-day biweekly new and ended charges', () => {
    const rows: FixedExpenseInput[] = [
      { label: 'OLD', amount: 100, from: '2026-09-01', until: '2026-09-10', revisionId: 'r1', expenseId: 'e1' },
      { label: 'NEW', amount: 100, from: '2026-09-13', until: null, revisionId: 'r2', expenseId: 'e2' },
    ]
    const r = effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 13))
    expect(r).toHaveLength(2)
    expect(r.find((f) => f.label === 'OLD')?.amount).toBeCloseTo(28.57, 2)
    expect(r.find((f) => f.label === 'NEW')?.amount).toBe(50)
  })

  it('handles multiple scheduled versions including a midweek type change', () => {
    const rows: FixedExpenseInput[] = [
      { label: 'INSURANCE-A', amount: 100, from: '2026-09-06', until: '2026-09-09', revisionId: 'r1', expenseId: 'e1' },
      { label: 'INSURANCE-B', amount: 150, from: '2026-09-09', until: '2026-09-12', revisionId: 'r2', expenseId: 'e1' },
      { label: 'INSURANCE-C', amount: 200, from: '2026-09-12', until: null, revisionId: 'r3', expenseId: 'e1' },
    ]
    const r = effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 6))
    expect(r.map((f) => f.amount)).toEqual([42.86, 64.28, 28.57])
    expect(r.reduce((s, f) => s + f.amount, 0)).toBeCloseTo(135.71, 2)
  })

  it('does not charge a revision that does not overlap the period', () => {
    const rows: FixedExpenseInput[] = [
      { label: 'FUTURE', amount: 100, from: '2026-09-13', until: null, revisionId: 'r1', expenseId: 'e1' },
    ]
    expect(effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 6))).toEqual([])
  })

  it('respects until exclusive', () => {
    const rows: FixedExpenseInput[] = [
      { label: 'X', amount: 70, from: '2026-09-06', until: '2026-09-09', revisionId: 'r1', expenseId: 'e1' },
    ]
    const r = effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 6))
    expect(r[0].amount).toBeCloseTo(30, 2)
  })

  it('rejects an inverted period range', () => {
    expect(() => effectiveFixedExpenses([], '2026-09-06', '2026-09-05')).toThrow()
  })

  it('a negative one-off offsets a fixed charge exactly, under BOTH pay models', () => {
    // The per-week "waive" writes a −amount one-off; net deductions for the week drop by
    // the full charge, which is correct whichever side of the % the expenses land on.
    const dedWaived = [{ label: 'INSURANCE', amount: 300 }, { label: 'Waived — INSURANCE', amount: -300 }]
    const after = calcDriverPay(tripsTotaling(2_000), { payPercent: 0.5, expensesBeforePercent: true }, dedWaived)
    expect(after.checkAmount).toBeCloseTo(980, 2) // 50% × (2000 − 40 fee)
    const gross = calcDriverPay(tripsTotaling(2_000), { payPercent: 0.88, expensesBeforePercent: false }, dedWaived)
    expect(gross.checkAmount).toBeCloseTo(1_720, 2) // 1760 − 40 fee
  })
})

describe('afterPercent fixed charges — driver bears the full line after the % model', () => {
  it('does not reduce the pre-% pot but comes off the check in full', () => {
    // Chad-style: 50% after expenses. ELD is pre-split; lease is after-split.
    const fixed: FixedExpenseInput[] = [
      { label: 'ELD', amount: 20 },
      { label: 'Lease', amount: 496, afterPercent: true, companyAmount: 496 },
    ]
    const periodStart = '2026-09-06'
    const periodEnd = addDays(periodStart, 6)
    const effective = effectiveFixedExpenses(fixed, periodStart, periodEnd)
    const deductions = effective.filter((f) => !f.afterPercent).map((f) => ({ label: fixedExpenseLineLabel(f), amount: f.amount }))
    const fixedDebits = effective.filter((f) => f.afterPercent).map((f) => ({ label: fixedExpenseLineLabel(f), amount: f.amount }))

    const r = calcDriverPay(
      tripsTotaling(4_000),
      { payPercent: 0.5, expensesBeforePercent: true },
      deductions,
      [],
      fixedDebits,
    )
    expect(r.totalDeductions).toBeCloseTo(100, 2) // 20 ELD + 80 fee
    expect(r.totalDebits).toBeCloseTo(496, 2)
    expect(r.checkAmount).toBeCloseTo(0.5 * (4_000 - 100) - 496, 2) // 1454
  })
})

describe('effectiveFixedExpenses — companyAmount proration', () => {
  it('prorates companyAmount on after-split lines and omits it when absent', () => {
    const rows: FixedExpenseInput[] = [
      { label: 'Lease', amount: 496, afterPercent: true, companyAmount: 496, from: '2026-09-06', until: '2026-09-09', revisionId: 'r1', expenseId: 'e1' },
    ]
    const r = effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 6))
    expect(r).toHaveLength(1)
    expect(r[0].amount).toBeCloseTo(212.57, 2)
    expect(r[0].companyAmount).toBeCloseTo(212.57, 2)
    expect(r[0].proratedDays).toEqual({ days: 3, periodDays: 7 })
  })

  it('omits companyAmount when the source charge has none', () => {
    const rows: FixedExpenseInput[] = [{ label: 'ELD', amount: 20 }]
    const r = effectiveFixedExpenses(rows, '2026-09-06', addDays('2026-09-06', 6))
    expect(r[0].companyAmount).toBeUndefined()
  })
})

describe('per-week pay mode (an owner operator can settle as Amazon one week and standard the next)', () => {
  const base = { payGroup: 'OWNER_OPERATOR', payPercent: 0.88, expensesBeforePercent: true }
  const old = [{ from: '2026-08-16', until: '2026-08-30', payPercent: 0.88, expensesBeforePercent: false }]

  it('with no mode window every week follows the pay group and the rate it always had (history unchanged)', () => {
    const setting = { ...base, rateHistory: old }
    expect(payGroupForWeek(setting, '2026-08-23')).toBe('OWNER_OPERATOR')
    expect(explicitWeekMode(setting, '2026-08-23')).toBeNull()
    expect(effectivePayRate(setting, '2026-08-23')).toEqual({ payPercent: 0.88, expensesBeforePercent: false })
    expect(effectivePayRate(setting, '2026-10-04')).toEqual({ payPercent: 0.88, expensesBeforePercent: true })
    expect(payGroupForWeek({ payGroup: null }, '2026-10-04')).toBeNull()
  })

  it('pinning one week changes only that week; the weeks around it keep their own rate and (absent) mode', () => {
    const next = pinWeekPayMode(old, '2026-08-23', 'AMAZON', { payPercent: 0.42, expensesBeforePercent: false })
    const setting = { ...base, rateHistory: next }
    expect(payGroupForWeek(setting, '2026-08-23')).toBe('AMAZON')
    expect(effectivePayRate(setting, '2026-08-23')).toEqual({ payPercent: 0.42, expensesBeforePercent: false })
    // the week before and the weeks after are exactly as before
    expect(payGroupForWeek(setting, '2026-08-16')).toBe('OWNER_OPERATOR')
    expect(effectivePayRate(setting, '2026-08-16')).toEqual(effectivePayRate({ ...base, rateHistory: old }, '2026-08-16'))
    expect(payGroupForWeek(setting, '2026-08-30')).toBe('OWNER_OPERATOR')
    expect(effectivePayRate(setting, '2026-08-30')).toEqual(effectivePayRate({ ...base, rateHistory: old }, '2026-08-30'))
  })

  it('pinning a week inside an existing window splits it without losing either half', () => {
    const next = pinWeekPayMode([{ from: '2026-10-04', until: '2026-11-01', payPercent: 0.5, expensesBeforePercent: true }], '2026-10-11', 'AMAZON', { payPercent: 0.4, expensesBeforePercent: false })
    expect(next.map((w) => [w.from, w.until, w.payGroup ?? null, w.payPercent])).toEqual([
      ['2026-10-04', '2026-10-11', null, 0.5],
      ['2026-10-11', '2026-10-18', 'AMAZON', 0.4],
      ['2026-10-18', '2026-11-01', null, 0.5],
    ])
  })

  it('lists the mode history oldest first and clears a week back to the pay group', () => {
    let rh = pinWeekPayMode([], '2026-10-11', 'AMAZON', { payPercent: 0.4, expensesBeforePercent: false })
    rh = pinWeekPayMode(rh, '2026-10-04', 'OWNER_OPERATOR', { payPercent: 0.88, expensesBeforePercent: true })
    expect(payModeHistory({ rateHistory: rh }).map((h) => [h.from, h.mode])).toEqual([['2026-10-04', 'OWNER_OPERATOR'], ['2026-10-11', 'AMAZON']])
    const cleared = clearWeekPayMode(rh, '2026-10-11', { payPercent: 0.88, expensesBeforePercent: true })
    expect(payGroupForWeek({ ...base, rateHistory: cleared }, '2026-10-11')).toBe('OWNER_OPERATOR')
    expect(payModeHistory({ rateHistory: cleared }).map((h) => h.from)).toEqual(['2026-10-04'])
  })

  it('the same gross settles differently by mode: Amazon is never factored, a standard owner operator is', () => {
    const trips = [{ freightAmount: 2000, status: 'DELIVERED' }]
    const amazon = calcDriverPay(trips as never, { payPercent: 0.42, expensesBeforePercent: false, factoringFeePct: factoringFeePctFor('AMAZON') }, [], [], [])
    const standard = calcDriverPay(trips as never, { payPercent: 0.88, expensesBeforePercent: true, factoringFeePct: factoringFeePctFor('OWNER_OPERATOR') }, [], [], [])
    expect(amazon.checkAmount).not.toBe(standard.checkAmount)
    expect(factoringFeePctFor('AMAZON')).toBe(0)
    expect(factoringFeePctFor('OWNER_OPERATOR')).toBeGreaterThan(0)
  })
})

describe('Amazon-group drivers across the owner-operator changeover (2026-09-27)', () => {
  const amazon = { payGroup: 'AMAZON', rateHistory: [] }
  it('an unpinned Amazon-group week keeps settling as Amazon on both sides of the changeover; only a pin moves it', () => {
    expect(payGroupForWeek(amazon, '2026-09-20')).toBe('AMAZON')
    expect(payGroupForWeek(amazon, '2026-09-27')).toBe('AMAZON')
    expect(payGroupForWeek(amazon, '2026-10-11')).toBe('AMAZON')
    const pinned = { ...amazon, rateHistory: pinWeekPayMode([], '2026-10-11', 'OWNER_OPERATOR', { payPercent: 80, expensesBeforePercent: false }) }
    expect(payGroupForWeek(pinned, '2026-10-11')).toBe('OWNER_OPERATOR')
    expect(payGroupForWeek(pinned, '2026-10-04')).toBe('AMAZON')
  })
})

describe('payModeChangeRefusal', () => {
  it('lets anyone change an open week; a closed week only the owner or an admin', () => {
    expect(payModeChangeRefusal({ week: '2026-11-08', thisWeek: '2026-11-08', isAdmin: false })).toBeNull()
    expect(payModeChangeRefusal({ week: '2026-11-15', thisWeek: '2026-11-08', isAdmin: false })).toBeNull()
    expect(payModeChangeRefusal({ week: '2026-11-01', thisWeek: '2026-11-08', isAdmin: false })).toMatch(/closed.*owner or an admin/)
    expect(payModeChangeRefusal({ week: '2026-11-01', thisWeek: '2026-11-08', isAdmin: true })).toBeNull()
  })
})

describe('effectiveFixedExpenses — a window that ends before it starts', () => {
  it('charges nothing instead of throwing, so past weeks still open', () => {
    const bad = { expenseId: 'x', label: 'Bad window', amount: 100, from: '2026-11-30', until: '2026-11-29' } as FixedExpenseInput
    const good = { expenseId: 'y', label: 'Good', amount: 70 } as FixedExpenseInput
    expect(effectiveFixedExpenses([bad, good], '2026-11-22', '2026-11-28').map((f) => f.label)).toEqual(['Good'])
  })
})
