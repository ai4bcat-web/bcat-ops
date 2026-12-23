/**
 * What an owner operator owes the company, week over week (Ryne 2026-12-23). A running balance: charges add to it
 * (an advance, a repair the company fronted, a claim), contributions take it down, and whatever is left carries into
 * the next week. A contribution is either a "Debt payment" debit on that week's settlement check or a payment recorded
 * by hand (cash, Zelle). Money only; nothing here changes a check.
 */

export const DEBT_PAYMENT_CODE = 'DEBT_PAYMENT'

export interface DebtEntry {
  id: string
  driverId: string
  /** Sunday the entry lands on. */
  periodStart: string
  kind: 'CHARGE' | 'PAYMENT'
  /** Dollars, positive. */
  amount: number
}

export interface DebtWeek {
  periodStart: string
  /** Owed going into the week. */
  opening: number
  charges: number
  /** Taken off by the settlement check (Debt payment debits). */
  fromCheck: number
  /** Recorded by hand. */
  manual: number
  /** Owed after the week. */
  closing: number
}

const cents = (n: number) => Math.round(n * 100)
const dollars = (c: number) => c / 100

/** A debit on a check counts toward the debt when it is a Debt payment that is not pending or rejected. */
export function isDebtPaymentDebit(c: { kind?: string | null; reasonCode?: string | null; approvalStatus?: string | null }): boolean {
  return c.kind === 'DEBIT' && c.reasonCode === DEBT_PAYMENT_CODE && c.approvalStatus !== 'PENDING' && c.approvalStatus !== 'REJECTED'
}

/**
 * One driver's weeks from their first entry through `lastWeek`, each carrying the balance forward. Weeks with nothing
 * in them are still listed so the balance reads as a straight line. `checkPayments` are the driver's Debt payment debits.
 */
export function debtWeeks(
  entries: readonly DebtEntry[],
  checkPayments: readonly { periodStart: string; amount: number }[],
  lastWeek: string,
  nextWeek: (periodStart: string) => string,
): DebtWeek[] {
  const firsts = [...entries.map((e) => e.periodStart), ...checkPayments.map((c) => c.periodStart)].sort()
  if (firsts.length === 0) return []
  const out: DebtWeek[] = []
  let balance = 0
  for (let w = firsts[0]; w <= lastWeek || w <= firsts[firsts.length - 1]; w = nextWeek(w)) {
    const charges = entries.filter((e) => e.periodStart === w && e.kind === 'CHARGE').reduce((s, e) => s + cents(e.amount), 0)
    const manual = entries.filter((e) => e.periodStart === w && e.kind === 'PAYMENT').reduce((s, e) => s + cents(e.amount), 0)
    const fromCheck = checkPayments.filter((c) => c.periodStart === w).reduce((s, c) => s + cents(c.amount), 0)
    const opening = balance
    balance = opening + charges - manual - fromCheck
    out.push({ periodStart: w, opening: dollars(opening), charges: dollars(charges), fromCheck: dollars(fromCheck), manual: dollars(manual), closing: dollars(balance) })
    if (out.length > 520) break
  }
  return out
}

/** Balance now: the last week's closing, or 0 when there is no history. */
export const currentBalance = (weeks: readonly DebtWeek[]): number => weeks.length ? weeks[weeks.length - 1].closing : 0
