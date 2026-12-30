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

/** A week of the ledger plus the individual debts behind it (filled in where the breakdown is shown). */
export type DebtWeekDetail = DebtWeek & { items?: DebtItem[] }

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

/* ── Per-debt breakdown ─────────────────────────────────────────────────────────────────────────────────────────────
 * The ledger above is one running balance. This splits it back into the individual debts: each charge, what it was for,
 * and which payments went against it. Payments are applied oldest debt first (a payment never reaches a debt that
 * landed in a later week unless nothing older is left), so the breakdown always adds up to the same balance.
 */

export interface DebtChargeInput {
  id: string
  periodStart: string
  amount: number
  reason?: string | null
  notes?: string | null
  /** YYYY-MM-DD it happened. */
  date?: string | null
  createdAt?: string | null
}

export interface DebtPaymentInput {
  id: string
  periodStart: string
  amount: number
  /** Taken off a settlement check, or recorded by hand (cash, Zelle). */
  source: 'CHECK' | 'HAND'
  date?: string | null
  label?: string | null
  createdAt?: string | null
}

export interface DebtPaymentPart {
  paymentId: string
  source: 'CHECK' | 'HAND'
  periodStart: string
  date: string
  /** The part of the payment that went to this debt. */
  amount: number
  label: string
}

export interface DebtItem {
  id: string
  periodStart: string
  date: string
  reason: string
  notes: string
  amount: number
  paid: number
  remaining: number
  payments: DebtPaymentPart[]
}

const byOrder = <T extends { periodStart: string; date?: string | null; createdAt?: string | null }>(a: T, b: T) =>
  a.periodStart.localeCompare(b.periodStart) || (a.date ?? '').localeCompare(b.date ?? '') || (a.createdAt ?? '').localeCompare(b.createdAt ?? '')

/**
 * Each debt with the payments applied to it. `throughWeek` (a Sunday) limits the view to what had happened by the end of
 * that week, which is what a settlement for that week shows. `unapplied` is money paid beyond every debt on the books.
 */
export function debtItems(
  charges: readonly DebtChargeInput[],
  payments: readonly DebtPaymentInput[],
  throughWeek?: string,
): { items: DebtItem[]; unapplied: number } {
  const inScope = <T extends { periodStart: string }>(r: T) => !throughWeek || r.periodStart <= throughWeek
  const items: (DebtItem & { left: number })[] = [...charges].filter(inScope).sort(byOrder).map((c) => ({
    id: c.id, periodStart: c.periodStart, date: c.date ?? c.periodStart, reason: (c.reason ?? '').trim() || 'Debt', notes: (c.notes ?? '').trim(),
    amount: c.amount, paid: 0, remaining: c.amount, payments: [], left: cents(c.amount),
  }))
  let unapplied = 0
  for (const p of [...payments].filter(inScope).sort(byOrder)) {
    let todo = cents(p.amount)
    const open = () => items.filter((i) => i.left > 0)
    while (todo > 0) {
      const target = open().find((i) => i.periodStart <= p.periodStart) ?? open()[0]
      if (!target) { unapplied += todo; break }
      const part = Math.min(todo, target.left)
      target.left -= part
      todo -= part
      target.payments.push({
        paymentId: p.id, source: p.source, periodStart: p.periodStart, date: p.date ?? p.periodStart, amount: dollars(part),
        label: (p.label ?? '').trim() || (p.source === 'CHECK' ? 'Taken from settlement check' : 'Paid directly'),
      })
    }
  }
  return {
    items: items.map(({ left, ...i }) => ({ ...i, remaining: dollars(left), paid: dollars(cents(i.amount) - left) })),
    unapplied: dollars(unapplied),
  }
}

/** One driver's ledger rows and check debits, in the shape `debtItems` takes. */
export function debtInputsFor(
  entries: readonly { id: string; driverId: string; periodStart: string; kind: string; amount: number; reason?: string | null; notes?: string | null; date?: string | null; createdAt?: string | null }[],
  credits: readonly { id: string; driverId: string; periodStart: string; amount: number; kind?: string | null; reasonCode?: string | null; approvalStatus?: string | null; label?: string | null; notes?: string | null; date?: string | null; createdAt?: string | null }[],
  driverId: string,
): { charges: DebtChargeInput[]; payments: DebtPaymentInput[] } {
  const mine = entries.filter((e) => e.driverId === driverId)
  return {
    charges: mine.filter((e) => e.kind === 'CHARGE'),
    payments: [
      ...mine.filter((e) => e.kind === 'PAYMENT').map((e) => ({
        id: e.id, periodStart: e.periodStart, amount: e.amount, source: 'HAND' as const, date: e.date, createdAt: e.createdAt,
        label: [e.reason, e.notes].filter(Boolean).join(' · ') || 'Paid directly',
      })),
      ...credits.filter((c) => c.driverId === driverId && isDebtPaymentDebit(c)).map((c) => ({
        id: c.id, periodStart: c.periodStart, amount: c.amount, source: 'CHECK' as const, date: c.date, createdAt: c.createdAt,
        label: [c.label, c.notes].filter(Boolean).join(' · ') || 'Taken from settlement check',
      })),
    ],
  }
}

/**
 * One driver's debt for a pay week with the debts behind it: what the settlement PDF and the driver app show.
 * Null when the driver has no history at all. A driver who owes nothing and moved nothing this week gets null too.
 */
export function debtSummary(
  entries: readonly Parameters<typeof debtInputsFor>[0][number][],
  credits: readonly Parameters<typeof debtInputsFor>[1][number][],
  driverId: string,
  periodStart: string,
  nextWeek: (periodStart: string) => string,
): DebtWeekDetail | null {
  const { charges, payments } = debtInputsFor(entries, credits, driverId)
  const ledger: DebtEntry[] = entries
    .filter((e) => e.driverId === driverId && (e.kind === 'CHARGE' || e.kind === 'PAYMENT'))
    .map((e) => ({ id: e.id, driverId, periodStart: e.periodStart, kind: e.kind as DebtEntry['kind'], amount: e.amount }))
  const weeks = debtWeeks(ledger, payments.filter((p) => p.source === 'CHECK'), periodStart, nextWeek)
  const week = weeks.find((w) => w.periodStart === periodStart)
  if (!week) return null
  if (!(week.closing > 0.004 || week.opening > 0.004 || week.charges > 0 || week.fromCheck > 0 || week.manual > 0)) return null
  return { ...week, items: debtItems(charges, payments, periodStart).items }
}
