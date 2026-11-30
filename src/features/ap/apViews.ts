/**
 * Pure projections behind `/ap`. Everything here decides; `ApPage` and `BillDetail`
 * render what these functions return — the `arViews.ts` split.
 *
 * No money is computed here. A bill's fee, net, variance and balance are frozen on the
 * row by `RECORD_BILL`, its gates come from `approvalReadiness`, and its buckets come
 * from `@/lib/arAging`: this file only picks, filters, sorts and words them. The dates
 * and the aging chip are AR's helpers imported outright, because a bill 31 days late and
 * an invoice 31 days late have to read the same.
 */
import { hasAmountMismatch } from '@/lib/billAmountMismatch'
import { isVerifyPaymentBill } from '@/lib/verifyPayment'
import { approvalReadiness, billPayee, PENDING_DATES_BLOCK, type ApprovalWarning, type BillPayee } from '@/lib/carrierBill'
import { daysLate } from '@/lib/arAging'
import { PAYMENT_GAP_LABEL, paymentInfoGap, type PaymentInfoGap } from '@/lib/paymentInfo'
import { chicagoDateStr } from '@/lib/date'
import { canonicalFactorName, payToKeyFor, payeeEmailFor, paysThroughFactor, remitAddressFor, type FactorNameIndex, type FactorRemitMap } from '@/lib/factorRemit'
import type { ApWorklistRow } from '@/hooks/useApWorklist'
import type { CarrierPaymentInfo } from '@/lib/apiClient'
import type {
  ApPayeeKind,
  ApPaymentKind,
  ApPaymentMethod,
  ApPaymentRecord,
  ApSettings,
  CarrierBillRecord,
  CarrierBillStatus,
  CarrierRecord,
  LoadCarrierRecord,
  ShipmentDocumentType,
} from '@/types/tms'

export type ApTabKey = 'awaiting' | 'expected' | 'aging' | 'selected' | 'cash' | 'paid' | 'payments' | 'report' | 'inbox'

/**
 * The payable ladder as Ryne reads it: a bill is Expected until somebody enters the carrier's invoice
 * date and due date, Aging once it has them, and Selected once it is chosen for the next pay run.
 * `report` is the by-carrier aging report that used to be called Aging.
 */
export const AP_TABS: { key: ApTabKey; label: string }[] = [
  // 'awaiting' (carrier legs with no bill yet) left the strip on 2026-11-12: a bill is now created when
  // the load moves to billing from Load review, so a leg without one is still Load review's work.
  { key: 'expected', label: 'Expected' },
  { key: 'aging', label: 'Aging' },
  { key: 'selected', label: 'Selected' },
  { key: 'paid', label: 'Paid' },
  { key: 'payments', label: 'Payments & credits' },
  { key: 'report', label: 'Aging by carrier' },
  { key: 'inbox', label: 'AP inbox' },
  // Last, by Ryne's ask (2026-11-17): it is a forecast, read after the lists above.
  { key: 'cash', label: 'Cash requirements' },
]

export const BILL_STATUS_LABEL: Record<CarrierBillStatus, string> = {
  IN_REVIEW: 'In review',
  TO_BE_PAID: 'To be paid',
  PARTIAL: 'Partly paid',
  PAID: 'Paid',
  VOID: 'Void',
}

export const AP_PAYMENT_KIND_LABEL: Record<ApPaymentKind, string> = {
  PAYMENT: 'Payment',
  CREDIT_MEMO: 'Credit',
  REVERSAL: 'Reversal',
}

export const AP_PAYMENT_METHOD_LABEL: Record<ApPaymentMethod, string> = {
  ACH: 'ACH',
  WIRE: 'Wire',
  CHECK: 'Check',
  ZELLE: 'Zelle',
  VENMO: 'Venmo',
  EFT: 'EFT',
  CARD: 'Credit card (Amex)',
  OTHER: 'Other',
}

export const AP_PAYEE_KIND_LABEL: Record<ApPayeeKind, string> = {
  CARRIER: 'Carrier',
  FACTOR: 'Factor',
}

/**
 * Who the cheque is actually made out to. A factored carrier is still the carrier we owe
 * — the money goes to their factor, and the row has to say whose name is on it.
 */
export function payeeLabel(bill: Pick<CarrierBillRecord, 'payeeKind' | 'carrierName' | 'remitTo'>): string {
  const carrier = bill.carrierName?.trim() || 'Carrier'
  if (bill.payeeKind !== 'FACTOR') return bill.remitTo?.name?.trim() || carrier
  return factorLabelOf(bill) || 'Factor'
}

/**
 * The factor names as the Factoring companies table spells them. The Payable page sets it once its payment
 * infos load, so every Pay to / Remit to label here uses the table's spelling and not the copy on each bill.
 */
let factorNames: FactorNameIndex | null = null
export function setFactorNamesForLabels(index: FactorNameIndex | null): void { factorNames = index }

/**
 * The one remit address filed per pay-to (`TmsSettings.factorRemitEmails`, keyed by the pay-to name: a factor or
 * a direct payee). Set once beside the factor names, so every Remit to cell reads it first and two carriers paid
 * to the same name can never show two addresses.
 */
let payeeRemit: FactorRemitMap | null = null
export function setPayeeRemitForLabels(map: FactorRemitMap | null): void { payeeRemit = map }

/** A factor-paid bill's factor, in the table's spelling; just the name, nothing around it. */
function factorLabelOf(bill: Pick<CarrierBillRecord, 'remitTo'>): string {
  return canonicalFactorName(factorNames, bill.remitTo?.factorName?.trim() || bill.remitTo?.name?.trim())
}

/**
 * The factor a bill is paid through, in the table's spelling, or '' when the carrier is paid directly.
 *
 * Two things can say so: the payee the bill froze when it was recorded, and the carrier's payment method as it
 * stands now. The bills the Aljex and AR-sheet imports wrote froze no payee at all, so for them only the live
 * method knows, and the Pay to column used to print the carrier's own name beside a "Factor details" link. The
 * live method wins on the name (it is the one the remit e-mail follows), and the frozen payee keeps the bill
 * a factor bill when the method has since been retired.
 */
export function factorNameFor(
  bill: Pick<CarrierBillRecord, 'carrierId' | 'paymentMethodId' | 'payeeKind' | 'remitTo'>,
  infos: readonly CarrierPaymentInfo[] | null | undefined,
): string {
  const live = infos ? paymentInfoFor(bill, infos) : null
  if (live && paysThroughFactor(live)) return canonicalFactorName(factorNames, live.factorName)
  return bill.payeeKind === 'FACTOR' ? factorLabelOf(bill) || 'Factor' : ''
}

/** True when the bill's money goes to a factor: what the blue Pay to badge and the Payee is filter read. */
export function isFactorPaid(
  bill: Pick<CarrierBillRecord, 'carrierId' | 'paymentMethodId' | 'payeeKind' | 'remitTo'>,
  infos: readonly CarrierPaymentInfo[] | null | undefined,
): boolean {
  return factorNameFor(bill, infos) !== ''
}

/**
 * Who is paid, for the Pay to column: the factor's name (as the Factoring companies table spells it) when the
 * carrier has one, otherwise the carrier or the name on its frozen payee. The Carrier column keeps the carrier.
 */
export function payeeNameFor(
  bill: Pick<CarrierBillRecord, 'carrierId' | 'paymentMethodId' | 'payeeKind' | 'carrierName' | 'remitTo'>,
  infos: readonly CarrierPaymentInfo[] | null | undefined,
): string {
  return factorNameFor(bill, infos) || payeeLabel(bill)
}

/**
 * Whether an open bill's money has anywhere to go (Ryne 2026-11-18: a payee with no pay-to "needs its pay to
 * updated"). `OK` when the bill froze a payee, or the carrier's methods name one the way approval chooses
 * (`billPayee`: the preferred method, else the factor method the carrier names, else the only one).
 * `NEEDED`: the carrier has no payment method at all. `CHOOSE`: it has several and none is the choice.
 *
 * Reads only what the board already holds. Until the payment methods have loaded (`infos` empty) nothing is
 * flagged, and a carrier whose factor method is not known yet (`carrierFactorMethodId` unset) is never
 * called `CHOOSE`, so the flag does not flash while the carrier list is still coming in.
 */
export type PayToStatus = 'OK' | 'NEEDED' | 'CHOOSE' | Exclude<PaymentInfoGap, 'NO_PAYEE'>

export const PAY_TO_STATUS_LABEL: Record<PayToStatus, string> = {
  OK: 'Pay-to set',
  NEEDED: 'Pay-to needed',
  CHOOSE: 'Choose pay-to',
  NO_BANK: PAYMENT_GAP_LABEL.NO_BANK,
  NO_ACCOUNT: PAYMENT_GAP_LABEL.NO_ACCOUNT,
  NO_ADDRESS: PAYMENT_GAP_LABEL.NO_ADDRESS,
  NO_CONTACT: PAYMENT_GAP_LABEL.NO_CONTACT,
}

export const PAY_TO_STATUS_TITLE: Record<Exclude<PayToStatus, 'OK'>, string> = {
  NEEDED: 'This carrier has no payment method on file, so the bill has no payee. Add the carrier\u2019s pay-to to approve or pay it.',
  CHOOSE: 'This carrier has more than one payment method and none is the preferred one, so the bill has no payee. Mark one as preferred to approve or pay it.',
  NO_BANK: 'The payee is paid by ACH but has no bank details on file. Enter the routing and account numbers on the carrier\u2019s Payment methods tab. You can still post a payment without it; the remittance goes to the payee\u2019s remit e-mail.',
  NO_ACCOUNT: 'The payee is paid by wire or EFT but has no account on file. Add it on the carrier\u2019s Payment methods tab. You can still post a payment without it; the remittance goes to the payee\u2019s remit e-mail.',
  NO_ADDRESS: 'The payee is paid by check but has no complete remit-to address on file. Add it on the carrier\u2019s Payment methods tab. You can still post a payment without it; the remittance goes to the payee\u2019s remit e-mail.',
  NO_CONTACT: 'The payee is paid by Zelle or Venmo but has no contact on file. Add the payee e-mail on the carrier\u2019s Payment methods tab. You can still post a payment without it; the remittance goes to the payee\u2019s remit e-mail.',
}

/**
 * The method behind a bill's payee, chosen the way approval chooses it: the method the bill froze, else the carrier's
 * preferred one, else the factor method the carrier names, else the only one. Null when nothing is chosen.
 */
function chosenInfoFor(
  bill: Pick<CarrierBillRecord, 'carrierId' | 'paymentMethodId'>,
  infos: readonly CarrierPaymentInfo[],
): CarrierPaymentInfo | null {
  if (bill.paymentMethodId) {
    const exact = infos.find((info) => info.id === bill.paymentMethodId)
    if (exact) return exact
  }
  const mine = infos.filter((info) => info.carrierId === bill.carrierId && info.status !== 'INACTIVE')
  if (mine.length === 0) return null
  const factorId = mine[0]!.carrierFactorMethodId
  return (
    mine.find((info) => info.isPreferred === true) ??
    (factorId ? mine.find((info) => info.id === factorId) : undefined) ??
    (mine.length === 1 ? mine[0] : undefined) ??
    null
  )
}

/**
 * What stops this bill's payee from being paid even though it has one (Ryne 2026-11-19): an ACH payee with no bank
 * details on file, a check payee with no address, and so on (`paymentInfoGap`). Null when it can be paid, or
 * while the payment methods are still loading. The server refuses the same bills in Record payment.
 */
export function paymentGapFor(
  bill: Pick<CarrierBillRecord, 'carrierId' | 'paymentMethodId' | 'remitTo'>,
  infos: readonly CarrierPaymentInfo[] | null | undefined,
): PaymentInfoGap | null {
  if (!infos || infos.length === 0) return null
  const chosen = chosenInfoFor(bill, infos)
  const frozen = bill.remitTo
  if (!chosen && !frozen) return null
  const factor = chosen ? chosen.recipientType === 'FACTOR' : false
  const liveAddress = chosen ? (factor ? chosen.factorAddress ?? chosen.remitToAddress : chosen.remitToAddress) : null
  return paymentInfoGap({
    method: chosen?.method ?? frozen?.method ?? null,
    bankOnFile: !!chosen?.bankDetailsOnFileAt,
    accountLast4: chosen?.accountLast4 || frozen?.accountLast4 || null,
    address: liveAddress ?? frozen?.address ?? (factor ? null : chosen?.carrierAddress) ?? null,
    contact: chosen?.payeeEmail || frozen?.payeeEmail || null,
  })
}

export function payToStatusFor(
  bill: Pick<CarrierBillRecord, 'carrierId' | 'paymentMethodId' | 'remitTo'>,
  infos: readonly CarrierPaymentInfo[] | null | undefined,
): PayToStatus {
  if (!infos || infos.length === 0) return 'OK'
  if (!bill.remitTo) {
    const mine = infos.filter((info) => info.carrierId === bill.carrierId && info.status !== 'INACTIVE')
    if (mine.length === 0) return 'NEEDED'
    if (!chosenInfoFor(bill, infos)) return mine[0]!.carrierFactorMethodId === undefined ? 'OK' : 'CHOOSE'
  }
  const gap = paymentGapFor(bill, infos)
  return gap && gap !== 'NO_PAYEE' ? gap : 'OK'
}

/** True for the statuses that mean the payee exists but lacks what its method needs (bank info, address…). */
export function isPaymentGap(status: PayToStatus): boolean {
  return status !== 'OK' && status !== 'NEEDED' && status !== 'CHOOSE'
}

export interface PayToWorkRow {
  carrierId: string
  carrierName: string
  status: Exclude<PayToStatus, 'OK'>
  bills: number
  cents: number
}

/** The carriers whose open bills cannot be approved or paid yet for want of a pay-to, biggest balance first. */
export function payToWorklist(
  bills: readonly CarrierBillRecord[],
  infos: readonly CarrierPaymentInfo[] | null | undefined,
): PayToWorkRow[] {
  const byCarrier = new Map<string, PayToWorkRow>()
  for (const bill of bills) {
    const status = payToStatusFor(bill, infos)
    if (status === 'OK') continue
    const row = byCarrier.get(bill.carrierId) ?? {
      carrierId: bill.carrierId,
      carrierName: bill.carrierName || bill.carrierId,
      status,
      bills: 0,
      cents: 0,
    }
    row.bills += 1
    row.cents += bill.balanceCents
    byCarrier.set(bill.carrierId, row)
  }
  return [...byCarrier.values()].sort((a, b) => b.cents - a.cents || a.carrierName.localeCompare(b.carrierName))
}

/** `Quick pay 2d` when the assignment is on quick pay, otherwise nothing to say. */
export function quickPayLabel(
  assignment: { quickPay?: boolean | null; quickPayDays?: number | null } | null | undefined,
): string | null {
  if (!assignment?.quickPay) return null
  const days = assignment.quickPayDays
  return days && days > 0 ? `Quick pay ${days}d` : 'Quick pay'
}

/**
 * An own-fleet leg is not AP at all: the driver is paid through their settlement period,
 * and a Record button here would pay for the same freight twice. Legacy rows booked
 * before the ladder stopped stamping own assets can still surface, so the board says so
 * rather than pretending they are bills.
 */
export function isOwnFleet(row: Pick<ApWorklistRow, 'assignment'>): boolean {
  return row.assignment.kind !== 'CARRIER'
}

/**
 * Bills on the review rung, the order the queue is worked: bills still waiting on their invoice date and due date
 * first (that is the next thing somebody has to do to them), then oldest recorded first.
 */
export function billsInReview(bills: readonly CarrierBillRecord[]): CarrierBillRecord[] {
  return bills
    .filter((b) => b.status === 'IN_REVIEW')
    .sort((a, b) =>
      (a.datesPending === true ? 0 : 1) - (b.datesPending === true ? 0 : 1)
      || String(a.recordedAt).localeCompare(String(b.recordedAt)))
}

/** Passed load review and waiting on the carrier's invoice date and due date, oldest recorded first. */
export function billsExpected(bills: readonly CarrierBillRecord[]): CarrierBillRecord[] {
  return bills
    .filter((b) => b.status === 'IN_REVIEW' && b.datesPending === true)
    .sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)))
}

// There is no separate review step (Ryne 2026-11-19): a bill with its invoice date is reviewed. A bill still stored as
// IN_REVIEW but dated counts as approved; the server approves it the first time it is selected or paid.
const isApproved = (b: Pick<CarrierBillRecord, 'status' | 'datesPending'>) =>
  b.status === 'TO_BE_PAID' || b.status === 'PARTIAL' || (b.status === 'IN_REVIEW' && b.datesPending !== true)

/**
 * Open bills that have their invoice date and are not on a pay run yet, soonest due first.
 */
export function billsAging(bills: readonly CarrierBillRecord[]): CarrierBillRecord[] {
  return bills
    .filter((b) => isApproved(b) && b.selectedForPayment !== true)
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
}

/** Approved bills chosen for the next pay run, soonest due first. */
export function billsSelected(bills: readonly CarrierBillRecord[]): CarrierBillRecord[] {
  return bills
    .filter((b) => isApproved(b) && b.selectedForPayment === true)
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
}

/** A dated bill can go on a pay run. */
export function canSelectForPayment(bill: Pick<CarrierBillRecord, 'status' | 'datesPending'>): boolean {
  return isApproved(bill) && bill.datesPending !== true
}

export interface InvoiceAgeBucket { key: 'D0_30' | 'D31_60' | 'D61_PLUS'; label: string; count: number; cents: number }

/** Open balances by days since the carrier's invoice date: 0–30, 31–60, 61+. */
export function invoiceAgeBuckets(bills: readonly CarrierBillRecord[], asOf: string): InvoiceAgeBucket[] {
  const out: InvoiceAgeBucket[] = [
    { key: 'D0_30', label: '0–30 days', count: 0, cents: 0 },
    { key: 'D31_60', label: '31–60 days', count: 0, cents: 0 },
    { key: 'D61_PLUS', label: '61+ days', count: 0, cents: 0 },
  ]
  for (const bill of bills) {
    const age = Math.max(0, daysLate(bill.billDate, asOf))
    const bucket = age <= 30 ? out[0]! : age <= 60 ? out[1]! : out[2]!
    bucket.count += 1
    bucket.cents += bill.balanceCents
  }
  return out
}

/** The factor's name, or `Direct`: who the money is paid to. */
export function payToLabel(bill: Pick<CarrierBillRecord, 'payeeKind' | 'remitTo'>): string {
  if (bill.payeeKind !== 'FACTOR') return 'Direct'
  return factorLabelOf(bill) || 'Factor'
}

/** `payToLabel` with the carrier's live payment method behind it: the factor's name, or `Direct`. */
export function payToLabelFor(
  bill: Pick<CarrierBillRecord, 'carrierId' | 'paymentMethodId' | 'payeeKind' | 'remitTo'>,
  infos: readonly CarrierPaymentInfo[] | null | undefined,
): string {
  return factorNameFor(bill, infos) || 'Direct'
}

/**
 * The carrier's payment method behind a bill: the one the bill was recorded against, else their preferred
 * active method, else any active one. Null when the carrier has nothing on file.
 */
export function paymentInfoFor(
  bill: Pick<CarrierBillRecord, 'carrierId' | 'paymentMethodId'>,
  infos: readonly CarrierPaymentInfo[],
): CarrierPaymentInfo | null {
  if (bill.paymentMethodId) {
    const exact = infos.find((i) => i.id === bill.paymentMethodId)
    if (exact) return exact
  }
  const mine = infos.filter((i) => i.carrierId === bill.carrierId && i.status !== 'INACTIVE')
  return mine.find((i) => i.isPreferred) ?? mine[0] ?? null
}

/**
 * The e-mail remittance goes to, by PAY TO: the address filed for the pay-to name (a factor's, or a direct
 * payee's) wins, so every carrier paid to the same name reads the same one. Only a pay-to with nothing filed falls
 * back to the old order: a factor's address on the payment infos (`applyFactorRemit`), else the address
 * snapshotted on the bill, else the payment method's own.
 */
export function remitEmailOf(
  bill: Pick<CarrierBillRecord, 'remitTo' | 'carrierId' | 'paymentMethodId' | 'payeeKind' | 'carrierName'>,
  infos: readonly CarrierPaymentInfo[],
): string {
  const filed = payeeEmailFor(payeeRemit, payeeNameFor(bill, infos))
  if (filed) return filed
  const info = paymentInfoFor(bill, infos)
  const live = info?.payeeEmail?.trim() || ''
  if (paysThroughFactor(info) && live) return live
  return bill.remitTo?.payeeEmail?.trim() || live
}

/**
 * Where checks and notices go, as one line, by PAY TO: the address on the pay-to's profile wins; a pay-to with none falls
 * back to the address frozen on the bill, then the one on the payment method (the factor's, or the payee's own). '' when
 * nothing is on file.
 */
export function remitAddressOf(
  bill: Pick<CarrierBillRecord, 'remitTo' | 'carrierId' | 'paymentMethodId' | 'payeeKind' | 'carrierName'>,
  infos: readonly CarrierPaymentInfo[],
): string {
  const info = paymentInfoFor(bill, infos)
  const live = info ? (paysThroughFactor(info) ? info.factorAddress ?? info.remitToAddress : info.remitToAddress) : null
  return remitAddressFor(payeeRemit, payeeNameFor(bill, infos), bill.remitTo?.address ?? live)
}

/** `remitAddressOf` for a payment row: the profile's address, else the one frozen when it was paid. */
export function remitAddressOfPayment(
  payment: { carrierId: string; remitTo?: { name?: string | null; factorName?: string | null; address?: object | null } | null },
  infos: readonly CarrierPaymentInfo[],
  carrierName?: string | null,
): string {
  const mine = infos.filter((i) => i.carrierId === payment.carrierId && i.status !== 'INACTIVE')
  const info = mine.find((i) => i.isPreferred) ?? mine[0]
  const payTo = paysThroughFactor(info)
    ? canonicalFactorName(factorNames, info?.factorName)
    : payment.remitTo?.factorName?.trim() || payment.remitTo?.name?.trim() || carrierName
  const live = info ? (paysThroughFactor(info) ? info.factorAddress ?? info.remitToAddress : info.remitToAddress) : null
  return remitAddressFor(payeeRemit, payTo, payment.remitTo?.address ?? live)
}

/**
 * Who is paid to this name: how many carriers, and the different addresses those carriers carry on their own
 * payment methods (what a staff member picks between when they disagree). Read from the open bills on the board
 * and, for a factor, from every payment method that names it.
 */
export function payeeCopies(
  payTo: string,
  bills: ReadonlyArray<Parameters<typeof payeeNameFor>[0]>,
  infos: readonly CarrierPaymentInfo[],
): { carriers: number; emails: string[] } {
  const key = payToKeyFor(payeeRemit, payTo)
  const carriers = new Set<string>()
  if (!key) return { carriers: 0, emails: [] }
  for (const bill of bills) if (payToKeyFor(payeeRemit, payeeNameFor(bill, infos)) === key) carriers.add(bill.carrierId)
  for (const info of infos) if (info.status !== 'INACTIVE' && paysThroughFactor(info) && payToKeyFor(payeeRemit, info.factorName) === key) carriers.add(info.carrierId)
  const emails = new Map<string, string>()
  for (const id of carriers) {
    const mine = infos.filter((i) => i.carrierId === id && i.status !== 'INACTIVE')
    const email = ((mine.find((i) => i.isPreferred) ?? mine[0])?.payeeEmail ?? '').trim()
    if (email && !emails.has(email.toLowerCase())) emails.set(email.toLowerCase(), email)
  }
  return { carriers: carriers.size, emails: [...emails.values()] }
}

/** The remit address for a whole carrier (the Aging by carrier rows): the one filed for who they are paid. */
export function remitEmailOfCarrier(carrierId: string, infos: readonly CarrierPaymentInfo[], carrierName?: string | null): string {
  const mine = infos.filter((i) => i.carrierId === carrierId && i.status !== 'INACTIVE')
  const info = mine.find((i) => i.isPreferred) ?? mine[0]
  const filed = payeeEmailFor(payeeRemit, paysThroughFactor(info) ? canonicalFactorName(factorNames, info?.factorName) : carrierName)
  return filed || info?.payeeEmail?.trim() || ''
}

/** The remit address on a payment row: the one filed for its pay-to, else the factor's, else the one snapshotted when it was paid, else the carrier's current one. */
export function remitEmailOfPayment(
  payment: { carrierId: string; remitTo?: { payeeEmail?: string | null; name?: string | null; factorName?: string | null } | null },
  infos: readonly CarrierPaymentInfo[],
  carrierName?: string | null,
): string {
  const mine = infos.filter((i) => i.carrierId === payment.carrierId && i.status !== 'INACTIVE')
  const info = mine.find((i) => i.isPreferred) ?? mine[0]
  const payTo = paysThroughFactor(info)
    ? canonicalFactorName(factorNames, info?.factorName)
    : payment.remitTo?.factorName?.trim() || payment.remitTo?.name?.trim() || carrierName
  const filed = payeeEmailFor(payeeRemit, payTo)
  if (filed) return filed
  const live = info?.payeeEmail?.trim() || ''
  if (paysThroughFactor(info) && live) return live
  return payment.remitTo?.payeeEmail?.trim() || live
}

export interface RemittanceStatus {
  label: string
  tone: 'green' | 'red' | 'orange' | 'gray'
  /** True when nobody can be e-mailed yet, so the cell offers Add remit e-mail. */
  needsEmail: boolean
  title?: string
}

/**
 * How a paid bill's remittance went: Emailed (with when and where), Marked sent by hand, Email failed
 * (an attempt SES refused, the manual Send remittance on Payments & credits retries it), No remit e-mail
 * (nobody on file to send to), or Not sent for payments from before the automatic send.
 */
export function remittanceStatusOf(
  line: {
    remittanceAttempts?: number
    remittanceSentAt?: string | null
    remittanceSentTo?: string | null
    remittanceSentCc?: string | null
    markedSentAt?: string | null
  } | undefined,
  remitEmail: string,
): RemittanceStatus {
  if (line?.remittanceSentAt) {
    return { label: `Emailed ${line.remittanceSentAt.slice(0, 10)}`, tone: 'green', needsEmail: false, title: line.remittanceSentTo ? `Sent to ${line.remittanceSentTo}${line.remittanceSentCc ? ` · cc ${line.remittanceSentCc}` : ''}` : undefined }
  }
  if (line?.markedSentAt) return { label: `Marked sent ${line.markedSentAt.slice(0, 10)}`, tone: 'gray', needsEmail: false }
  if ((line?.remittanceAttempts ?? 0) > 0) {
    return { label: 'Email failed', tone: 'red', needsEmail: false, title: 'The e-mail was not delivered. Use Send remittance on Payments & credits to try again.' }
  }
  if (!remitEmail) return { label: 'No remit e-mail', tone: 'orange', needsEmail: true }
  return { label: 'Not sent', tone: 'gray', needsEmail: false }
}

/** Approved bills waiting on cash — PARTIAL included — soonest due first. */
export function billsToPay(bills: readonly CarrierBillRecord[]): CarrierBillRecord[] {
  return bills
    .filter((b) => b.status === 'TO_BE_PAID' || b.status === 'PARTIAL')
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
}

/**
 * Bills paid outside BCAT Ops are archived (Ryne 2026-11-18): they stay PAID but are hidden from the Paid tab unless an
 * admin asks for them.
 */
export function visiblePaidBills(bills: readonly CarrierBillRecord[], includeArchived: boolean): CarrierBillRecord[] {
  return includeArchived ? [...bills] : bills.filter((b) => !b.archivedAt)
}

/** What a read actually settled, newest paid first. */
export function paidBills(bills: readonly CarrierBillRecord[]): CarrierBillRecord[] {
  return bills
    .filter((b) => b.status === 'PAID')
    .sort((a, b) => String(b.paidAt ?? b.billDate).localeCompare(String(a.paidAt ?? a.billDate)))
}

/** The month a bill was paid in, 'YYYY-MM' on the Chicago calendar (not the month it was billed). */
export function paidMonthOf(bill: Pick<CarrierBillRecord, 'paidAt' | 'billDate'>): string {
  return (bill.paidAt ? chicagoDateStr(bill.paidAt) : bill.billDate).slice(0, 7)
}

/** The Paid tab's month picker: every month something was paid in, newest first ('All time' is added by the picker). */
export function paidMonthOptions(bills: readonly CarrierBillRecord[]): string[] {
  return [...new Set(bills.map(paidMonthOf))].sort().reverse()
}

/** The Paid tab's range tabs. A 'YYYY-MM' (the "Older month" picker) is also a valid range. */
export type PaidRangeKey = 'today' | 'week' | 'month' | 'last3' | 'year' | 'all'

export const PAID_RANGE_TABS: ReadonlyArray<{ key: PaidRangeKey; label: string; title: string }> = [
  { key: 'today', label: 'Today', title: 'Paid today' },
  { key: 'week', label: 'This week', title: 'Paid since Monday' },
  { key: 'month', label: 'This month', title: 'Paid since the 1st of this month' },
  { key: 'last3', label: 'Last 3 months', title: 'Paid this month and the 2 months before it' },
  { key: 'year', label: 'This year', title: 'Paid since January 1' },
  { key: 'all', label: 'All', title: 'Every payment' },
]

export const DEFAULT_PAID_RANGE: PaidRangeKey = 'month'

const PAID_RANGE_KEYS = new Set<string>(PAID_RANGE_TABS.map((t) => t.key))

/** A saved or typed range: one of the tabs, or a 'YYYY-MM' month. Anything else is not a range. */
export function isPaidRange(value: unknown): value is string {
  return typeof value === 'string' && (PAID_RANGE_KEYS.has(value) || /^\d{4}-(0[1-9]|1[0-2])$/.test(value))
}

/** The Chicago day a bill was paid, 'YYYY-MM-DD' (the bill date when no paid time was stored). */
export function paidDayOf(bill: Pick<CarrierBillRecord, 'paidAt' | 'billDate'>): string {
  return bill.paidAt ? chicagoDateStr(bill.paidAt) : bill.billDate.slice(0, 10)
}

/** First day (inclusive, 'YYYY-MM-DD') a tab reaches back to as of `asOf`. Weeks start on Monday; 'last 3 months' is this month and the two before it. */
export function paidRangeStart(key: Exclude<PaidRangeKey, 'all'>, asOf: string): string {
  const [y, m] = asOf.split('-').map(Number)
  switch (key) {
    case 'today':
      return asOf
    case 'week': {
      const d = new Date(`${asOf}T12:00:00Z`)
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
      return d.toISOString().slice(0, 10)
    }
    case 'month':
      return `${asOf.slice(0, 7)}-01`
    case 'last3': {
      const index = y * 12 + (m - 1) - 2
      return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`
    }
    case 'year':
      return `${y}-01-01`
  }
}

/**
 * The bills paid in a range, as of `asOf` (a Chicago day). A tab reaches from its start to today;
 * 'all' keeps everything; a 'YYYY-MM' keeps that month. Input order is kept.
 */
export function paidInRange(bills: readonly CarrierBillRecord[], range: string, asOf: string): CarrierBillRecord[] {
  if (range === 'all') return [...bills]
  if (PAID_RANGE_KEYS.has(range)) {
    const from = paidRangeStart(range as Exclude<PaidRangeKey, 'all'>, asOf)
    return bills.filter((b) => {
      const day = paidDayOf(b)
      return day >= from && day <= asOf
    })
  }
  return paidInMonth(bills, range)
}

/** How many bills each range tab holds, for the tab labels. */
export function paidRangeCounts(bills: readonly CarrierBillRecord[], asOf: string): Record<PaidRangeKey, number> {
  const counts = { today: 0, week: 0, month: 0, last3: 0, year: 0, all: bills.length }
  const starts = (['today', 'week', 'month', 'last3', 'year'] as const).map((key) => [key, paidRangeStart(key, asOf)] as const)
  for (const b of bills) {
    const day = paidDayOf(b)
    if (day > asOf) continue
    for (const [key, from] of starts) if (day >= from) counts[key] += 1
  }
  return counts
}

/** '' is every payment ever; a 'YYYY-MM' keeps the bills paid in that month. */
export function paidInMonth(bills: readonly CarrierBillRecord[], ym: string): CarrierBillRecord[] {
  return ym ? bills.filter((b) => paidMonthOf(b) === ym) : [...bills]
}

export interface ToBePaidFilters {
  carrierId: string
  /** '' is every due date. */
  due: '' | 'OVERDUE' | 'WEEK' | 'LATER'
  payeeKind: '' | ApPayeeKind
  /** Only the bills Ryne has not paid although Aljex says paid (static PRO list). */
  verifyPayment: boolean
  /** Only the bills whose carrier has no usable pay-to (see `payToStatusFor`). */
  payTo: boolean
  /** Only the bills whose carrier invoice amount differs from the payable (see `hasAmountMismatch`). */
  amountMismatch: boolean
}

export const EMPTY_TO_BE_PAID_FILTERS: ToBePaidFilters = { carrierId: '', due: '', payeeKind: '', verifyPayment: false, payTo: false, amountMismatch: false }

export function applyToBePaidFilters(
  bills: readonly CarrierBillRecord[],
  filters: ToBePaidFilters,
  asOf: string,
  /** The payment methods behind the bills: the Payee is filter reads who is paid as the Pay to column shows it. */
  infos?: readonly CarrierPaymentInfo[],
): CarrierBillRecord[] {
  return bills.filter((bill) => {
    if (filters.carrierId && bill.carrierId !== filters.carrierId) return false
    if (filters.payeeKind && (isFactorPaid(bill, infos) ? 'FACTOR' : 'CARRIER') !== filters.payeeKind) return false
    if (filters.verifyPayment && !isVerifyPaymentBill(bill)) return false
    if (filters.payTo && payToStatusFor(bill, infos) === 'OK') return false
    if (filters.amountMismatch && !hasAmountMismatch(bill)) return false
    if (filters.due) {
      const late = daysLate(bill.dueAt, asOf)
      if (filters.due === 'OVERDUE' && late <= 0) return false
      if (filters.due === 'WEEK' && (late > 0 || late < -7)) return false
      if (filters.due === 'LATER' && late >= -7) return false
    }
    return true
  })
}

/** Every carrier named by a set of bills, by name, for a filter's dropdown. */
export function billCarrierOptions(bills: readonly CarrierBillRecord[]): { id: string; name: string }[] {
  const byId = new Map<string, string>()
  for (const bill of bills) {
    if (!byId.get(bill.carrierId)) byId.set(bill.carrierId, bill.carrierName ?? bill.carrierId)
  }
  return [...byId.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * One pay run is one carrier: a payment carries a carrier and a method, so a selection
 * that spans two carriers cannot be posted as one row. The button reads this.
 */
export function selectionCarrierId(bills: readonly CarrierBillRecord[], selected: readonly string[]): string | null {
  const ids = new Set(bills.filter((b) => selected.includes(b.id)).map((b) => b.carrierId))
  return ids.size === 1 ? [...ids][0]! : null
}

/**
 * What a selection is paid to. One pay run is one PAY TO, not one carrier: bills of different carriers can be paid
 * together when the money goes to the same payee and the advice to the same address. `carrierIds` has more than
 * one entry then, and the payment is posted as a group (one payment per carrier, one remittance e-mail).
 * Not ok: nothing ticked, several pay-tos (listed), or one pay-to whose carriers carry different remit addresses.
 */
export type SelectionPayTo =
  | { ok: true; carrierIds: string[]; payTo: string }
  | { ok: false; reason: 'EMPTY' | 'PAY_TO' | 'EMAIL'; payTos: string[] }

export function selectionPayTo(
  bills: readonly CarrierBillRecord[],
  selected: readonly string[],
  infos: readonly CarrierPaymentInfo[],
): SelectionPayTo {
  const ticked = bills.filter((b) => selected.includes(b.id))
  if (ticked.length === 0) return { ok: false, reason: 'EMPTY', payTos: [] }
  const keyOf = (bill: CarrierBillRecord) => payToKeyFor(payeeRemit, payeeNameFor(bill, infos)) || `CARRIER:${bill.carrierId}`
  const names = new Map<string, string>()
  for (const bill of ticked) if (!names.has(keyOf(bill))) names.set(keyOf(bill), payeeNameFor(bill, infos) || bill.carrierName || bill.carrierId)
  if (names.size > 1) return { ok: false, reason: 'PAY_TO', payTos: [...names.values()] }
  const carrierIds = [...new Set(ticked.map((b) => b.carrierId))]
  if (carrierIds.length > 1) {
    const emails = new Set(ticked.map((b) => remitEmailOf(b, infos).toLowerCase()))
    if (emails.size > 1) return { ok: false, reason: 'EMAIL', payTos: [...names.values()] }
  }
  return { ok: true, carrierIds, payTo: [...names.values()][0]! }
}

/** What the ticked bills still owe, as the balances already say. */
export function selectionBalanceCents(bills: readonly CarrierBillRecord[], selected: readonly string[]): number {
  return bills.reduce((sum, b) => (selected.includes(b.id) ? sum + b.balanceCents : sum), 0)
}

/** The cost nobody has billed us for yet, straight off the cached assignment rows. */
export function awaitingInvoiceTotals(rows: readonly ApWorklistRow[]): { cents: number; count: number } {
  const billable = rows.filter((row) => !isOwnFleet(row))
  return {
    cents: billable.reduce((sum, row) => sum + row.costCents, 0),
    count: billable.length,
  }
}

/**
 * Average days from the carrier's bill date to the day we paid it, over the bills in
 * hand. Null when nothing in the window has been paid — unmeasured is not zero.
 */
export function avgDaysToPayBills(bills: readonly CarrierBillRecord[]): number | null {
  const days = bills.flatMap((b) => (b.status === 'PAID' && b.paidAt ? [daysLate(b.billDate, b.paidAt)] : []))
  if (days.length === 0) return null
  return Math.round((days.reduce((sum, d) => sum + d, 0) / days.length) * 10) / 10
}

/** What this row put against one bill; 0 when it never touched it. */
export function appliedToBill(payment: ApPaymentRecord, billId: string): number {
  let total = 0
  for (const a of payment.applications ?? []) {
    if (a.billId === billId) total += a.amountCents
  }
  return total
}

/** The rows that moved money on one bill, newest first. */
export function paymentsForBill(
  payments: readonly ApPaymentRecord[],
  billId: string,
): { payment: ApPaymentRecord; amountCents: number }[] {
  return payments
    .map((payment) => ({ payment, amountCents: appliedToBill(payment, billId) }))
    .filter((row) => row.amountCents !== 0)
    .sort((a, b) => String(b.payment.paidAt).localeCompare(String(a.payment.paidAt)))
}

export interface BillGates {
  blocks: string[]
  warnings: ApprovalWarning[]
}

const NO_GATES: BillGates = { blocks: [], warnings: [] }

/**
 * What stands between this bill and the pay run, as the board can see it.
 *
 * The reasoning is `approvalReadiness`'s, fed with the cached fields the worklist already
 * carries; the approve dialog asks the Lambda for the authoritative answer against live
 * documents. With no assignment in hand the board says nothing rather than guessing — an
 * invented block is a bill somebody stops chasing for no reason.
 */
export function billGates(input: {
  bill: CarrierBillRecord
  row: ApWorklistRow | null | undefined
  carrier?: Pick<CarrierRecord, 'name' | 'status'> | Partial<CarrierRecord> | null
  settings: Pick<ApSettings, 'apRequireSignedRateCon'> | null
  isAdmin: boolean
  /**
   * The carriers' payment methods, so a bill the imports wrote without a payee is judged the way approving it will
   * judge it: under the method the carrier has on file now. Without them such a bill reads "no payee".
   */
  infos?: readonly CarrierPaymentInfo[]
}): BillGates {
  const { bill, row, carrier, settings, isAdmin, infos } = input
  if (!row) return bill.datesPending === true ? { blocks: [PENDING_DATES_BLOCK], warnings: [] } : NO_GATES
  return approvalReadiness({
    bill,
    loadCarrier: { status: row.assignment.status, rateConStatus: row.assignment.rateConStatus },
    // The worklist carries the shipment, not the load; a delivered shipment is the
    // delivered leg as far as the board can tell, and the dialog reads the load itself.
    load: {
      id: bill.loadId,
      status: row.shipment?.deliveredAt ? 'DELIVERED' : null,
      loadNumber: bill.loadNumber ?? row.shipmentNumber,
    },
    // `docsMissing` is the cached carrier-scope gate: document types, stored as strings.
    gate: { missing: (row.assignment.docsMissing ?? []) as ShipmentDocumentType[] },
    payee: bill.remitTo
      ? { kind: bill.payeeKind, remitTo: bill.remitTo, paymentMethodId: bill.paymentMethodId ?? null }
      : boardPayee(bill, carrier, infos),
    carrier: carrier as Pick<CarrierRecord, 'name' | 'status'> | null | undefined,
    settings,
    isAdmin,
  })
}

/** The payee `billPayee` would choose for a bill that names none, from the payment methods the board already holds. */
function boardPayee(
  bill: Pick<CarrierBillRecord, 'carrierId'>,
  carrier: Partial<CarrierRecord> | null | undefined,
  infos: readonly CarrierPaymentInfo[] | undefined,
): BillPayee | null {
  if (!infos || infos.length === 0) return null
  const mine = infos.filter((info) => info.carrierId === bill.carrierId)
  // `CarrierPaymentInfo` carries the fields `billPayee` reads to choose; the address it also reads is not shown here.
  const chosen = billPayee(
    { name: carrier?.name ?? '', address: null, email: carrier?.email ?? null, factorPaymentMethodId: carrier?.factorPaymentMethodId ?? null },
    mine as never,
  )
  return chosen.remitTo ? chosen : null
}

/** One live outside carrier on a shipment's load, as the AP surfaces name its siblings. */
export interface SiblingCarrier {
  loadCarrierId: string
  carrierName: string
  /** The recorded bill, null until Record lands one. */
  billId: string | null
}

/**
 * The OTHER outside carriers live on this bill's load. A load with several carriers has one
 * bill per carrier, all on one PRO; this is how a bill page links its siblings. Empty for a
 * single-carrier load (no chrome), and own-fleet legs are never siblings.
 */
export function siblingCarriers(
  loadCarriers: readonly Pick<LoadCarrierRecord, 'id' | 'loadId' | 'kind' | 'status' | 'carrierName' | 'invoiceId' | 'sequence'>[],
  bill: Pick<CarrierBillRecord, 'loadId' | 'loadCarrierId'>,
): SiblingCarrier[] {
  return loadCarriers
    .filter((lc) => lc.loadId === bill.loadId && lc.id !== bill.loadCarrierId && lc.kind === 'CARRIER' && lc.status === 'ACTIVE')
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id))
    .map((lc) => ({ loadCarrierId: lc.id, carrierName: lc.carrierName || 'Carrier', billId: lc.invoiceId ?? null }))
}

/** `loadId` -> how many distinct carrier legs the loaded worklists show for it. */
export type SharedProIndex = ReadonlyMap<string, number>

/**
 * Count the carrier legs per load across everything the page has read (awaiting rows plus
 * open and settled bills; a voided bill is not a leg). A count above one means the PRO is
 * shared. Only the loaded sets are seen, so it can undercount, never overcount.
 */
export function sharedProIndex(
  rows: readonly Pick<ApWorklistRow, 'loadId' | 'loadCarrierId'>[],
  bills: readonly Pick<CarrierBillRecord, 'loadId' | 'loadCarrierId' | 'status'>[],
): SharedProIndex {
  const legs = new Map<string, Set<string>>()
  const add = (loadId: string, loadCarrierId: string) => {
    const set = legs.get(loadId) ?? new Set<string>()
    set.add(loadCarrierId)
    legs.set(loadId, set)
  }
  for (const r of rows) add(r.loadId, r.loadCarrierId)
  for (const b of bills) if (b.status !== 'VOID') add(b.loadId, b.loadCarrierId)
  return new Map([...legs].map(([loadId, set]) => [loadId, set.size]))
}

/** `Shared PRO · 2 carriers` on a row whose load has a sibling carrier; null otherwise. */
export function sharedProLabel(index: SharedProIndex, loadId: string): string | null {
  const n = index.get(loadId) ?? 0
  return n > 1 ? `Shared PRO · ${n} carriers` : null
}

/* ── Leg numbers: 14598-1, 14598-2 ───────────────────────────────────────── */

/** `loadCarrierId` -> which carrier leg of the load it is (1-based) and how many legs the load has. */
export type LegIndex = ReadonlyMap<string, { leg: number; of: number }>

/** The loads the page has seen with more than one carrier leg: the only ones whose legs are worth reading. */
export function multiCarrierLoadIds(
  rows: readonly Pick<ApWorklistRow, 'loadId' | 'loadCarrierId'>[],
  bills: readonly Pick<CarrierBillRecord, 'loadId' | 'loadCarrierId' | 'status'>[],
): string[] {
  return [...sharedProIndex(rows, bills)].filter(([, n]) => n > 1).map(([loadId]) => loadId)
}

/**
 * Number the outside-carrier legs of each load: 1 for the first carrier added, 2 for the next. The order is
 * the assignment `sequence` (then the row id, so two rows never tie), which never changes once a carrier is
 * added, so paying, approving, voiding or deleting a bill never renumbers its siblings. A leg someone dropped
 * (BOUNCED or TONU) with no live bill is not a leg, since nobody is owed anything on it. A load with a single
 * leg gets no entry: its PRO prints plain.
 */
export function legIndex(
  legsByLoad: ReadonlyMap<string, readonly Pick<LoadCarrierRecord, 'id' | 'loadId' | 'kind' | 'status' | 'sequence'>[]>,
  billedLegIds: ReadonlySet<string> = new Set(),
): LegIndex {
  const out = new Map<string, { leg: number; of: number }>()
  for (const legs of legsByLoad.values()) {
    const payable = legs
      .filter((lc) => lc.kind === 'CARRIER' && (lc.status === 'ACTIVE' || billedLegIds.has(lc.id)))
      .slice()
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id))
    if (payable.length < 2) continue
    payable.forEach((lc, i) => out.set(lc.id, { leg: i + 1, of: payable.length }))
  }
  return out
}

/** `-2` for the second carrier's bill on a multi-carrier load; '' for any other bill. */
export function legSuffixOf(index: LegIndex | undefined, loadCarrierId: string | null | undefined): string {
  const entry = loadCarrierId ? index?.get(loadCarrierId) : undefined
  return entry ? `-${entry.leg}` : ''
}

/** The bills with their leg suffix set (a new object only where a suffix applies), so every list prints 14598-2. */
export function withLegSuffix<T extends { loadCarrierId: string; legSuffix?: string | null }>(items: readonly T[], index: LegIndex | undefined): T[] {
  if (!index || index.size === 0) return items as T[]
  return items.map((item) => {
    const suffix = legSuffixOf(index, item.loadCarrierId)
    return suffix && item.legSuffix !== suffix ? { ...item, legSuffix: suffix } : item
  })
}

/** `Leg 2 of 2` for a bill's tooltip; null when its load pays one carrier. */
export function legLabel(index: LegIndex | undefined, loadCarrierId: string | null | undefined): string | null {
  const entry = loadCarrierId ? index?.get(loadCarrierId) : undefined
  return entry ? `Leg ${entry.leg} of ${entry.of}` : null
}
