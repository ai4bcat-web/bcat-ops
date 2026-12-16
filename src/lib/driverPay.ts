/**
 * Amazon driver-pay calculator — pure functions, money-critical.
 *
 * Two pay models (per driver), both verified against the production pay sheets:
 *
 *   • expensesBeforePercent = TRUE  (e.g. Chad @ 42%):
 *       the driver keeps `payPercent` of (gross − expenses).
 *       Each load's "Amount" shows the FULL freight; the % is applied at the end.
 *         check = payPercent × (gross − deductions)
 *
 *   • expensesBeforePercent = FALSE (e.g. Lee 88%, Mike 85%, Roy 88%):
 *       the driver keeps `payPercent` of gross, THEN expenses are subtracted.
 *       Each load's "Amount" = payPercent × freight.
 *         check = payPercent × gross − deductions
 *
 * gross = sum of every trip's freight amount (cancelled trips included — they appear
 * with a pay amount on the sheets). All amounts in DOLLARS.
 *
 * Credits (detention, layover, bonus, reimbursements, prior-period adjustments…) are
 * added to the check IN FULL after the pay model runs — the driver's % is never applied
 * to them, so a $150 credit always raises the check by exactly $150.
 */

export interface PayTripInput {
  freightAmount: number   // dollars
  status?: string | null
}

/**
 * Factoring fee — charged when the company's factor advances the driver's settlement.
 * Charged on the statement GROSS (not on the driver's share) and shown as its own
 * deduction line. The one definition: everyone imports these.
 *
 * Amazon freight is never factored — Amazon pays the company directly — so an Amazon
 * settlement carries no fee at all (decided 7 Oct 2026). Owner-operator brokerage and
 * box-truck freight go through the factor and pay it. The pay group decides, in one
 * place, so a page or a PDF never has to know which freight is which.
 */
export const FACTORING_FEE_PCT = 0.02
export const FACTORING_FEE_LABEL = 'Factoring fee (2%)'

/** The fee rate a settlement in this pay group pays on its gross. */
export function factoringFeePctFor(payGroup: string | null | undefined): number {
  return payGroup === 'AMAZON' ? 0 : FACTORING_FEE_PCT
}

export interface DriverPaySettingInput {
  /** Driver's keep fraction, 0..1 (e.g. 0.42, 0.88). */
  payPercent: number
  /** True → keep% applies AFTER expenses (Chad); false → % of gross then minus expenses. */
  expensesBeforePercent: boolean
  /** Fee rate on gross; see factoringFeePctFor. Omitted = the standard fee. */
  factoringFeePct?: number
}

/**
 * A pinned historical rate window: for pay weeks starting in [from, until) the driver
 * was paid on THIS model, whatever the current setting says.
 *
 * Why windows instead of "the setting at the time": pay is derived live from the current
 * DriverPaySetting on every render, so changing a driver's % would silently rewrite every
 * past week's statement. Pinning the past as explicit windows keeps history stable while
 * the base setting stays the ONE current rate that the settings modal edits and future
 * weeks follow. (First real case: Chad's weeks of 8/16 and 8/23/2026 paid Lee/Roy-style
 * at 88% − expenses, before moving to 50% after expenses from 8/30 on.)
 */
export interface PayRateOverride {
  /** First pay-week start (YYYY-MM-DD, inclusive) this window covers. */
  from: string
  /** Pay-week start (YYYY-MM-DD, exclusive) where this window ends. */
  until: string
  payPercent: number
  expensesBeforePercent: boolean
  /**
   * The pay mode this window pins for its weeks: an owner operator settled as an Amazon driver ('AMAZON') or as a standard owner
   * operator ('OWNER_OPERATOR'). Absent on every window written before per-week modes existed (they pin only the rate), so those
   * weeks keep the setting's own pay group exactly as before.
   */
  payGroup?: 'AMAZON' | 'OWNER_OPERATOR' | 'NONE'
  /**
   * Owner-operator service markers, carried by a 'NONE' window ("not on the owner-operator payroll these weeks"):
   * `ownerOpFrom` on the window before the first week, the first day (YYYY-MM-DD) the driver is on it, as chosen when they were switched to
   * owner operator; `ownerOpTo` on the window after the last week, the last day they are. See `withOwnerOpFrom` / `withOwnerOpTo`.
   */
  ownerOpFrom?: string
  ownerOpTo?: string
}

export interface FixedExpenseMileage {
  costPerMile: number
  miles: number
}

/**
 * A fixed recurring charge, optionally bounded to a range of pay periods.
 *
 * `from`/`until` are period-start dates (YYYY-MM-DD): the charge applies to periods
 * starting in [from, until); either side absent means unbounded. Same idea as
 * PayRateOverride, for the same reason — deductions are derived live from the current
 * setting, so deleting a charge outright silently rewrote every past week's statement.
 * ENDING a charge (setting `until`) leaves history intact; deleting is for mistakes.
 */
export interface FixedExpenseInput {
  label:  string
  amount: number
  from?:  string | null
  until?: string | null
  /** Stable id of this revision; every prepared row has one. */
  revisionId?: string | null
  /** Stable id grouping all revisions of the same expense. */
  expenseId?:  string | null
  recordedAt?: string | null
  recordedBy?: string | null
  /** When this revision was ended, and by whom. */
  endedAt?: string | null
  endedBy?: string | null
  /** Mileage-based expense basis; when present the authoritative amount is derived from it. */
  mileage?: FixedExpenseMileage | null
  /**
   * True → the driver bears this line in full, subtracted AFTER the % model (like a debit).
   * Null/false → today's pre-split deduction.
   */
  afterPercent?: boolean | null
  /**
   * Only with afterPercent: the company's separate share of the same charge per period.
   * NOT on the statement; counted as a company expense in profitability. Prorated by days
   * exactly like `amount`.
   */
  companyAmount?: number | null
}

const MS_PER_DAY = 86_400_000

function parseISODateUTC(value: string): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Invalid date ${JSON.stringify(value)}`)
  }
  const [y, m, d] = value.split('-').map(Number)
  const ts = Date.UTC(y, m - 1, d)
  const dt = new Date(ts)
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Invalid calendar date ${value}`)
  }
  return dt
}

/** A charge in force for a period, with the day fraction it was prorated by (absent = full period). */
export type ProratedFixedExpense<T extends FixedExpenseInput> = T & {
  proratedDays?: { days: number; periodDays: number }
  companyAmount?: number
}

/** Statement label for a fixed charge — names the day fraction so a transition-period amount is explained on the sheet. */
export function fixedExpenseLineLabel(f: ProratedFixedExpense<FixedExpenseInput>): string {
  return f.proratedDays ? `${f.label} (${f.proratedDays.days}/${f.proratedDays.periodDays} days)` : f.label
}

/** The fixed charges in force for the period [periodStart, periodEndInclusive].
 *
 * Each overlapping revision is prorated by actual calendar days inside the period,
 * rounded to integer cents. Rounding error is allocated per `expenseId` series so a
 * same-rate split across revisions cannot create or lose a cent over the period.
 * Partial-period lines carry `proratedDays` so statements can show the fraction.
 */
export function effectiveFixedExpenses<T extends FixedExpenseInput>(
  fixedExpenses: T[] | null | undefined,
  periodStart: string,
  periodEndInclusive: string,
): ProratedFixedExpense<T>[] {
  const start = parseISODateUTC(periodStart)
  const end = parseISODateUTC(periodEndInclusive)
  if (end < start) {
    throw new Error(`periodEndInclusive ${periodEndInclusive} is before periodStart ${periodStart}`)
  }
  const periodDays = Math.round((end.getTime() - start.getTime()) / MS_PER_DAY) + 1
  const periodEndExclusive = new Date(end.getTime() + MS_PER_DAY)

  type Item = {
    entry: T
    overlapDays: number
    exactCents: number
    baseCents: number
    frac: number
  }
  const items: Item[] = []

  for (const entry of fixedExpenses ?? []) {
    const from = entry.from ? parseISODateUTC(entry.from) : null
    const until = entry.until ? parseISODateUTC(entry.until) : null
    // A window that ends before it starts covers no days. It used to throw, which took the whole page down
    // for every week; it now simply charges nothing.
    if (from && until && from > until) continue
    const overlapStart = from && from > start ? from : start
    const overlapEnd = until && until < periodEndExclusive ? until : periodEndExclusive
    if (overlapEnd.getTime() <= overlapStart.getTime()) continue

    const overlapDays = Math.round((overlapEnd.getTime() - overlapStart.getTime()) / MS_PER_DAY)
    if (overlapDays <= 0) continue

    const amountCents = Math.round(entry.amount * 100)
    const exactCents = (amountCents * overlapDays) / periodDays
    const baseCents = Math.floor(exactCents)
    items.push({
      entry,
      overlapDays,
      exactCents,
      baseCents,
      frac: exactCents - baseCents,
    })
  }

  // Allocate rounding per expenseId series.
  const noIdKey = Symbol('no-expense-id')
  const groups = new Map<string | symbol, Item[]>()
  for (const item of items) {
    const key = item.entry.expenseId ?? noIdKey
    const arr = groups.get(key) ?? []
    arr.push(item)
    groups.set(key, arr)
  }

  for (const group of groups.values()) {
    const totalExact = group.reduce((sum, item) => sum + item.exactCents, 0)
    const target = Math.round(totalExact)
    const baseSum = group.reduce((sum, item) => sum + item.baseCents, 0)
    let extra = target - baseSum
    const ordered = group
      .map((item, index) => ({ item, index, frac: item.frac }))
      .sort((a, b) => b.frac - a.frac || a.index - b.index)
    for (const { item } of ordered) {
      if (extra <= 0) break
      item.baseCents += 1
      extra -= 1
    }
  }

  return items.map(({ entry, baseCents, overlapDays }) => {
    const companyAmount = entry.companyAmount != null
      ? round2((entry.companyAmount * overlapDays) / periodDays)
      : undefined
    return {
      ...entry,
      amount: Math.round((baseCents / 100 + Number.EPSILON) * 100) / 100,
      ...(companyAmount !== undefined ? { companyAmount } : {}),
      ...(overlapDays < periodDays ? { proratedDays: { days: overlapDays, periodDays } } : {}),
    }
  })
}

/**
 * The pay model in force for the week starting `periodStart`: the matching pinned
 * window if one covers it, otherwise the setting's current base rate.
 */
export function effectivePayRate(
  setting: DriverPaySettingInput & { rateHistory?: PayRateOverride[] | null },
  periodStart: string,
): DriverPaySettingInput {
  const hit = (setting.rateHistory ?? []).find(
    (w) => w.from <= periodStart && periodStart < w.until,
  )
  return hit
    ? { payPercent: hit.payPercent, expensesBeforePercent: hit.expensesBeforePercent }
    : { payPercent: setting.payPercent, expensesBeforePercent: setting.expensesBeforePercent }
}

import { OWNER_OP_FIRST_PERIOD, OWNER_OPERATOR_PAY_GROUPS, isOwnerOperatorGroup } from './ownerOperatorTrips'

/** The owner-operator pay modes a week can run in. */
export type WeekPayMode = 'AMAZON' | 'OWNER_OPERATOR'

type ModeSetting = { payGroup?: string | null; rateHistory?: PayRateOverride[] | null }

/** The pinned window that covers this pay week, if any. */
function windowFor(rateHistory: PayRateOverride[] | null | undefined, periodStart: string): PayRateOverride | undefined {
  return (rateHistory ?? []).find((w) => w.from <= periodStart && periodStart < w.until)
}

/** The mode this exact week was set to by hand, or null when it simply follows the driver's pay group (every week before modes existed). */
export function explicitWeekMode(setting: ModeSetting, periodStart: string): WeekPayMode | null {
  const g = windowFor(setting.rateHistory, periodStart)?.payGroup
  return g === 'NONE' ? null : g ?? null
}

/** The week sits inside a window that says the driver is not on the owner-operator payroll (before they were switched, or after they left). */
export function notOnOwnerOperatorPayroll(setting: ModeSetting, periodStart: string): boolean {
  return windowFor(setting.rateHistory, periodStart)?.payGroup === 'NONE'
}

/** The first and last day on the owner-operator payroll set when the driver was switched, or null for either when none was set. */
export function ownerOpServiceDays(setting: ModeSetting): { from: string | null; to: string | null } {
  let from: string | null = null
  let to: string | null = null
  for (const w of setting.rateHistory ?? []) {
    if (w.payGroup !== 'NONE') continue
    if (w.ownerOpFrom) from = w.ownerOpFrom
    if (w.ownerOpTo) to = w.ownerOpTo
  }
  return { from, to }
}

function weekStartOfDay(day: string): string {
  const d = new Date(`${day}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() - d.getUTCDay())
  return d.toISOString().slice(0, 10)
}

function withoutMarker(history: PayRateOverride[] | null | undefined, key: 'ownerOpFrom' | 'ownerOpTo'): PayRateOverride[] {
  return (history ?? []).filter((w) => !(w.payGroup === 'NONE' && w[key]))
}

/**
 * The window list with the driver on the owner-operator payroll from `day`: every pay week before the week holding it is marked 'NONE'.
 * The week holding it stays on the payroll, and the settlement leaves out loads delivered before `day`. Weeks that already settled
 * before this are never touched: they are not owner-operator weeks and nothing here changes their windows.
 */
export function withOwnerOpFrom(history: PayRateOverride[] | null | undefined, day: string, base: { payPercent: number; expensesBeforePercent: boolean }): PayRateOverride[] {
  const until = weekStartOfDay(day)
  const kept = withoutMarker(history, 'ownerOpFrom')
  return [{ from: '2000-01-01', until, payPercent: base.payPercent, expensesBeforePercent: base.expensesBeforePercent, payGroup: 'NONE' as const, ownerOpFrom: day }, ...kept]
    .sort((a, b) => a.from.localeCompare(b.from))
}

/** The window list with the driver leaving the owner-operator payroll after `day` (the last day, inclusive): later weeks are marked 'NONE'. */
export function withOwnerOpTo(history: PayRateOverride[] | null | undefined, day: string, base: { payPercent: number; expensesBeforePercent: boolean }): PayRateOverride[] {
  const from = addWeek(weekStartOfDay(day), 1)
  const kept = withoutMarker(history, 'ownerOpTo')
  return [...kept, { from, until: '2999-12-31', payPercent: base.payPercent, expensesBeforePercent: base.expensesBeforePercent, payGroup: 'NONE' as const, ownerOpTo: day }]
    .sort((a, b) => a.from.localeCompare(b.from))
}

/** A start day was set when the driver was switched to owner operator, so they are listed whatever pay group their setting still carries. */
export function hasOwnerOpService(setting: ModeSetting): boolean {
  return ownerOpServiceDays(setting).from != null
}

/**
 * The pay group a week settles under: the week's own pinned mode if one was set, otherwise the setting's pay group. With no mode windows
 * this is `setting.payGroup`, so every settlement written before per-week modes recomputes exactly as it did.
 */
export function payGroupForWeek(setting: ModeSetting, periodStart: string): string | null {
  return explicitWeekMode(setting, periodStart) ?? setting.payGroup ?? null
}

/**
 * Which statement a week settles on, for the weeks the owner-operator changeover covers (Amazon stopped paying on OWNER_OP_FIRST_PERIOD, 2026-09-27).
 *  - A week pinned by hand always wins.
 *  - Before the changeover, or for any other pay group, nothing changes: the pay group decides, exactly as payGroupForWeek says.
 *  - From the changeover, an unpinned AMAZON or OWNER_OPERATOR driver (a missing group counts as AMAZON, like the Amazon page) defaults to
 *    standard OWNER_OPERATOR, UNLESS an Amazon-group driver still has Amazon activity that week (an Amazon trip row in the week). Amazon
 *    activity = a trip in the AmazonTrip table for that driver and pay week (in the driver-app settlement: a trip with no `loadRowId`, i.e. not a
 *    brokerage load). That OVERLAP week stays on the Amazon side so its trip pay is never dropped, and `overlap` is true so the people-facing
 *    pages can ask for a decision (pin it either way). Weekly charges are unaffected: they already sit on the owner-operator statement from the
 *    changeover, unless the week is pinned to Amazon.
 */
export interface WeekSettlement { group: string | null; overlap: boolean }
export function resolveWeekSettlement(setting: ModeSetting, periodStart: string, hasAmazonActivity: boolean): WeekSettlement {
  const pinned = explicitWeekMode(setting, periodStart)
  if (pinned) return { group: pinned, overlap: false }
  const group = setting.payGroup ?? null
  const inOwnerOpGroups = (OWNER_OPERATOR_PAY_GROUPS as readonly string[]).includes(group ?? 'AMAZON')
  if (periodStart < OWNER_OP_FIRST_PERIOD || !inOwnerOpGroups) return { group, overlap: false }
  if ((group ?? 'AMAZON') === 'AMAZON' && hasAmazonActivity) return { group: 'AMAZON', overlap: true }
  return { group: 'OWNER_OPERATOR', overlap: false }
}

/** The flag shown on an overlap week, on the Amazon page and in the driver profile. */
export const AMAZON_OVERLAP_NOTE = 'Amazon trips this week: confirm pay mode'

/** The Amazon statement lists this driver for the week. */
export function onAmazonStatement(setting: ModeSetting, periodStart: string, hasAmazonActivity: boolean): boolean {
  return (resolveWeekSettlement(setting, periodStart, hasAmazonActivity).group ?? 'AMAZON') === 'AMAZON'
}

/** The standard owner-operator statement lists this driver for the week (it carries the weekly charges; an overlap week appears on both). */
export function onOwnerOperatorStatement(setting: ModeSetting, periodStart: string): boolean {
  const pinned = explicitWeekMode(setting, periodStart)
  if (pinned) return pinned === 'OWNER_OPERATOR'
  if (notOnOwnerOperatorPayroll(setting, periodStart)) return false
  return isOwnerOperatorGroup(setting.payGroup) || hasOwnerOpService(setting)
}

/** Why a week's pay mode cannot be changed by this person, or null. A closed week (before this pay week) is the owner's/ADMIN's call only. */
export function payModeChangeRefusal(i: { week: string; thisWeek: string; isAdmin: boolean }): string | null {
  if (i.week < i.thisWeek && !i.isAdmin) {
    return 'This pay week is already closed. Only the owner or an admin can change its pay mode.'
  }
  return null
}

function addWeek(weekStart: string, weeks: number): string {
  const d = new Date(`${weekStart}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 7 * weeks)
  return d.toISOString().slice(0, 10)
}

/**
 * Pin ONE pay week to a mode and a rate model, keeping every other week exactly as it was: any window that covers the week is split
 * around it (its own rate and mode carried to both halves), so closed weeks never move. Returns the new, sorted window list.
 */
export function pinWeekPayMode(
  rateHistory: PayRateOverride[] | null | undefined,
  weekStart: string,
  mode: WeekPayMode,
  model: { payPercent: number; expensesBeforePercent: boolean },
): PayRateOverride[] {
  const end = addWeek(weekStart, 1)
  const out: PayRateOverride[] = []
  for (const w of rateHistory ?? []) {
    if (w.until <= weekStart || w.from >= end) { out.push(w); continue }
    if (w.from < weekStart) out.push({ ...w, until: weekStart })
    if (w.until > end) out.push({ ...w, from: end })
  }
  out.push({ from: weekStart, until: end, payPercent: model.payPercent, expensesBeforePercent: model.expensesBeforePercent, payGroup: mode })
  return out.sort((a, b) => a.from.localeCompare(b.from))
}

/** Every week-range pinned to a mode, oldest first: the "mode history" shown beside a driver's pay. */
export function payModeHistory(setting: ModeSetting): Array<{ from: string; until: string; mode: WeekPayMode; payPercent: number; expensesBeforePercent: boolean }> {
  return (setting.rateHistory ?? [])
    .filter((w): w is PayRateOverride & { payGroup: WeekPayMode } => !!w.payGroup && w.payGroup !== 'NONE')
    .map((w) => ({ from: w.from, until: w.until, mode: w.payGroup, payPercent: w.payPercent, expensesBeforePercent: w.expensesBeforePercent }))
    .sort((a, b) => a.from.localeCompare(b.from))
}

/**
 * Return one pinned week to the driver's own pay group by dropping its mode, keeping the pinned rate if there was one. A single-week
 * window that now matches the base rate is dropped altogether.
 */
export function clearWeekPayMode(
  rateHistory: PayRateOverride[] | null | undefined,
  weekStart: string,
  base: { payPercent: number; expensesBeforePercent: boolean },
): PayRateOverride[] {
  const out: PayRateOverride[] = []
  for (const w of rateHistory ?? []) {
    if (!(w.from <= weekStart && weekStart < w.until) || !w.payGroup || w.payGroup === 'NONE') { out.push(w); continue }
    const { payGroup: _mode, ...rate } = w
    if (rate.payPercent === base.payPercent && rate.expensesBeforePercent === base.expensesBeforePercent) continue
    out.push(rate)
  }
  return out
}

/** A deduction line — `amount` is the positive dollar figure subtracted from pay. */
export interface PayDeductionInput {
  label:  string
  amount: number
}

/** A credit line — `amount` is the positive dollar figure ADDED to the check, in full. */
export interface PayCreditInput {
  label:       string
  amount:      number
  reasonCode?: string | null
}

/**
 * A debit line — the positive dollar figure SUBTRACTED from the check, in full, AFTER
 * the % model has run. The mirror of a credit: where an ordinary deduction on an
 * after-expenses driver only costs them their pay % of it, a debit costs the driver
 * the whole dollar (cash advance, damage, escrow, prior-period correction…).
 */
export type PayDebitInput = PayCreditInput

export interface DriverPayStatement {
  gross:                 number   // Σ freight
  payPercent:            number
  expensesBeforePercent: boolean
  /** Σ of per-trip driver "Amount" (mode-false: pct×gross; mode-true: gross). */
  driverAmount:          number
  /** Σ deductions, INCLUDING the factoring fee line below. */
  totalDeductions:       number
  /** The factoring fee charged on gross — already included in totalDeductions. */
  factoringFee:          number
  /** The rate that fee was charged at; 0 means this statement carries no fee line. */
  factoringFeePct:       number
  /** mode-true: gross − deductions (the pre-% subtotal); mode-false: pay after deductions. */
  subtotal:              number
  totalCredits:          number   // Σ credits — added to the check at 100%
  totalDebits:           number   // Σ debits — subtracted from the check at 100%, after the net
  /** Pay after the % model + deductions, BEFORE credits/debits are applied. */
  payBeforeCredits:      number
  checkAmount:           number   // what the driver is paid this period (incl. credits − debits)
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

/** The driver's pay "Amount" for a single load (before period deductions). */
export function tripPayAmount(freightAmount: number, setting: DriverPaySettingInput): number {
  const a = setting.expensesBeforePercent ? freightAmount : setting.payPercent * freightAmount
  return round2(a)
}

export function calcDriverPay(
  trips: PayTripInput[],
  setting: DriverPaySettingInput,
  deductions: PayDeductionInput[],
  credits: PayCreditInput[] = [],
  debits: PayDebitInput[] = [],
): DriverPayStatement {
  const gross = round2(trips.reduce((s, t) => s + (t.freightAmount || 0), 0))
  // The fee is computed on the statement's own gross so it flows to owner-operator,
  // box-truck and the driver PWA identically; an Amazon caller passes 0 and gets none.
  // Callers list it first so the printed lines sum to totalDeductions.
  const factoringFeePct = setting.factoringFeePct ?? FACTORING_FEE_PCT
  const factoringFee = round2(gross * factoringFeePct)
  const totalDeductions = round2(
    factoringFee + deductions.reduce((s, d) => s + (d.amount || 0), 0),
  )
  const totalCredits = round2(credits.reduce((s, c) => s + (c.amount || 0), 0))
  const totalDebits = round2(debits.reduce((s, d) => s + (d.amount || 0), 0))
  const pct = setting.payPercent

  let driverAmount: number
  let subtotal: number
  let payBeforeCredits: number

  if (setting.expensesBeforePercent) {
    driverAmount     = gross
    subtotal         = round2(gross - totalDeductions)
    // A share only applies to a profit. When expenses exceed gross the driver owes the
    // full shortfall — taking a percent of a negative would quietly halve their charges.
    payBeforeCredits = subtotal < 0 ? subtotal : round2(pct * subtotal)
  } else {
    driverAmount     = round2(pct * gross)
    subtotal         = round2(driverAmount - totalDeductions)
    payBeforeCredits = subtotal
  }

  return {
    gross,
    payPercent: pct,
    expensesBeforePercent: setting.expensesBeforePercent,
    driverAmount,
    totalDeductions,
    factoringFee,
    factoringFeePct,
    subtotal,
    totalCredits,
    totalDebits,
    payBeforeCredits,
    checkAmount: round2(payBeforeCredits + totalCredits - totalDebits),
  }
}
