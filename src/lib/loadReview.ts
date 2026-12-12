/**
 * Load Review — the pre-billing queue and its five-point checklist, as pure functions.
 *
 * A load enters the queue when it has delivered (or its POD is in ahead of delivery)
 * and has not been released to accounting. It leaves only when `READY_TO_INVOICE`
 * stamps it; a load that fails a check stays, with its reasons.
 *
 * `evaluateReleaseGate` (releaseGate.ts) is the authority for everything it knows
 * about. This file adds the three checks the gate does not own — sales rep, revenue
 * division and customer charges — and groups both under five headings.
 *
 * Imports are relative and alias-free: the Lambda bundles `loadReviewExtras` and
 * `loadReviewRefusal` so the server refuses on exactly the sentences the page shows.
 */
import { isLegacyHistory } from './legacyHistory'
import { parseDetentionFlag } from './detentionFlag'
import { parseTonuFlag } from './tonuFlag'
import { stopPlace } from './stopPlace'
import type { ApStatus, ArStatus, AssignmentType, LoadWorkflowStatus, ShipmentBuildState, ShipmentStatus } from '../types/tms'
import {
  DEFAULT_REVIEW_REQUIREMENTS,
  carShippingKeepsReason,
  evaluateReviewRequirements,
  isAssetLoad,
  isCarShippingLoad,
  reviewRequirementsForLoad,
  profitFromFacts,
  type ReviewFacts,
  type ReviewRequirement,
} from './reviewRequirements'
import { isReleasedToInvoicing } from './shipmentLists'
import {
  NEVER_BLOCKING_DOC_TYPES,
  accessorialFlagMessage,
  releaseGateError,
  type ReleaseGateReasonCode,
  type ReleaseGateResult,
  type ReleaseGateError,
} from './releaseGate'
import { FACTOR_GAP_LABEL, type FactorGapCode } from './factorReadyAtCreate'
import { CUSTOMER_BILLING_GAP_MESSAGE, type CustomerBillingGapCode } from './customerBillingReady'

export type LoadReviewCheckKey = 'salesRep' | 'revDivision' | 'details' | 'charges' | 'documents'

/** Fixed order everywhere: the dots on the list and the sections in the drawer. */
export const LOAD_REVIEW_CHECKS: readonly LoadReviewCheckKey[] = ['salesRep', 'revDivision', 'details', 'charges', 'documents']

export const LOAD_REVIEW_CHECK_LABEL: Record<LoadReviewCheckKey, string> = {
  salesRep: 'Sales rep',
  revDivision: 'Revenue division',
  details: 'Load details',
  charges: 'Charges',
  documents: 'Documents',
}

export type LoadReviewTab = 'overview' | 'stops' | 'carrier' | 'tracking' | 'documents' | 'financials' | 'carrierPay'

export type LoadReviewAction =
  | { kind: 'SET_SALES_REP' }
  | { kind: 'SET_REV_DIVISION' }
  | { kind: 'OPEN_TAB'; tab: LoadReviewTab }
  | { kind: 'OPEN_DOC_REVIEW' }

export interface LoadReviewReason {
  code: string
  message: string
  check: LoadReviewCheckKey
  action: LoadReviewAction | null
}

export interface LoadReviewCheckResult {
  ok: boolean
  reasons: LoadReviewReason[]
}

export interface LoadReviewVerdict {
  ok: boolean
  checks: Record<LoadReviewCheckKey, LoadReviewCheckResult>
  warnings: string[]
}

/** The stop fields the checklist reads; `Stop` from types/index is assignable. */
export interface LoadReviewStop {
  type?: string
  city?: string | null
  appt?: string | null
  /** The stop's own address: its state counts even when the city text carries none ("COCHRANE. WI" too). */
  address?: { city?: string | null; state?: string | null; zip?: string | null } | null
}

/** A structural subset of `ShipmentListRow`: passing the board rows type-checks. */
export interface LoadReviewRow {
  id: string
  number: string
  status: ShipmentStatus
  voidedAt?: string | null
  deletedAt?: string | null
  legacyImported?: boolean | null
  deliveredAt?: string | null
  loadStatus?: LoadWorkflowStatus | null
  arStatus?: ArStatus | null
  readyToInvoiceAt?: string | null
  invoiceId?: string | null
  customerId?: string | null
  buildState?: ShipmentBuildState | null
  salesRepId?: string | null
  revDivision?: string | null
  assignmentType?: AssignmentType | null
  carrierName?: string | null
  apStatus?: ApStatus | null
  /** Every live carrier on the load (AT-plan); absent = read the single `apStatus`. */
  carriers?: { name?: string | null; apStatus?: ApStatus | null; costCents?: number | null }[] | null
  docsRequired?: string[] | null
  docsMissing?: string[] | null
  /** An admin waived this load's documents (Shipment.docsWaivedAt): the document check does not apply. */
  docsWaivedAt?: string | null
  openIncidentCount?: number | null
  pendingDocReviewCount?: number | null
  stops?: readonly LoadReviewStop[] | null
  orderRevenueCents?: number | null
  revenueCents?: number | null
  costCents?: number | null
  /** Step AP. First order reference and the customer's reference, for the `referenceNumber` requirement. */
  reference?: string | null
  customerReference?: string | null
  loadReviewPushedAt?: string | null
  /** What a factor-billed load is missing for factoring (useShipments derives it); null = not judged. */
  factorGaps?: FactorGapCode[] | null
  /** POD / RC this customer does not need to invoice (customerDocsNotRequired, from the customer row). */
  docsNotRequired?: string[] | null
  /** What the customer is missing to be billed (customerBillingGaps); null = not judged. */
  customerBillingGaps?: CustomerBillingGapCode[] | null
  customerBillingSummary?: string | null
  /** The bill-to customer factors through OTR (customerFactorsForOtr); decides what a car-shipping load still needs. */
  customerFactors?: boolean | null
  /** Raised billing flags (Shipment.detentionFlag / tonuFlag): either one holds the load out of billing until cleared. */
  detentionFlag?: unknown
  tonuFlag?: unknown
}

/**
 * The car-shipping profile (reviewRequirements.ts, Ryne 2026-11-16) applied to a list of reasons: a car-shipping load
 * keeps only its nine requirements (plus OTR's set when the customer factors). Other loads are returned unchanged.
 */
export function carShippingReasons<T extends Pick<LoadReviewReason, 'code' | 'message'>>(
  reasons: readonly T[],
  load: { revDivision?: string | null; customerFactors?: boolean | null },
): T[] {
  if (!isCarShippingLoad(load)) return [...reasons]
  return reasons.filter((r) => carShippingKeepsReason(r.code, { customerFactors: load.customerFactors, detail: r.message }))
}

/** Review reasons for the customer's billing gaps (Ryne 2026-11-16: billing method and AP e-mail, every customer). */
export function customerBillingReasons(gaps: readonly CustomerBillingGapCode[] | null | undefined, opts: { skipBillingMethod?: boolean } = {}): LoadReviewReason[] {
  return (gaps ?? [])
    .filter((code) => !(opts.skipBillingMethod && code === 'CUSTOMER_BILLING_METHOD'))
    .map((code) => reason(code, CUSTOMER_BILLING_GAP_MESSAGE[code], 'details', { kind: 'OPEN_TAB', tab: 'overview' }))
}

/**
 * An asset load (isAssetLoad, reviewRequirements.ts): revenue division ASSETS, or our own fleet on the assignment.
 * Ryne 2026-11-15/16: asset loads need no carrier rate, so expense and profit are not review requirements for them.
 */
export function isOwnFleetReviewLoad(row: Partial<Pick<LoadReviewRow, 'assignmentType' | 'revDivision' | 'carrierName' | 'carriers'>> & { legKinds?: readonly (string | null | undefined)[] | null }): boolean {
  return isAssetLoad({
    revDivision: row.revDivision ?? null,
    assignmentType: row.assignmentType ?? null,
    legKinds: row.legKinds ?? null,
    carrierName: row.carrierName ?? null,
    carrierNames: (row.carriers ?? []).map((c) => c?.name ?? null),
  })
}

/** The requirements that do not apply to an own-fleet load. */
const OWN_FLEET_EXEMPT: readonly ReviewRequirement[] = ['expenseEntered', 'profitEntered']

/**
 * A load is in Load Review only once it has been released to review (the push stamp), as in Aljex: a delivered load is not in the
 * queue just because it is delivered. Not void, not released. Imported history qualifies when it was pushed (Ryne 2026-11-09).
 */
export function inLoadReviewQueue(row: LoadReviewRow): boolean {
  if (row.voidedAt || row.deletedAt || row.status === 'CANCELED') return false
  if (isReleasedToInvoicing(row)) return false
  return Boolean(row.loadReviewPushedAt)
}

/** The released half of the lookback: not legacy, not void, released within `days`. */
export function releasedWithin(row: LoadReviewRow, now: number, days = 14): boolean {
  if (row.legacyImported === true || row.voidedAt || row.deletedAt) return false
  if (!row.readyToInvoiceAt) return false
  const at = Date.parse(row.readyToInvoiceAt)
  return Number.isFinite(at) && now - at <= days * 86_400_000
}

/** Every gate code belongs to exactly one heading; a new code fails to compile until placed. */
export const GATE_CODE_CHECK: Record<ReleaseGateReasonCode, LoadReviewCheckKey> = {
  VOIDED: 'details',
  CANCELED: 'details',
  NOT_DELIVERED: 'details',
  DOC_MISSING: 'documents',
  REFERENCE_MISSING: 'details',
  CARRIER_NOT_ASSIGNED: 'details',
  DRIVER_MISSING: 'details',
  CARRIER_RATE_MISSING: 'charges',
  OPEN_EXCEPTIONS: 'details',
  ACCESSORIAL_FLAG_OPEN: 'details',
}

const GATE_CODE_TAB: Record<ReleaseGateReasonCode, LoadReviewAction | null> = {
  VOIDED: null,
  CANCELED: null,
  NOT_DELIVERED: { kind: 'OPEN_TAB', tab: 'tracking' },
  DOC_MISSING: { kind: 'OPEN_TAB', tab: 'documents' },
  REFERENCE_MISSING: { kind: 'OPEN_TAB', tab: 'overview' },
  CARRIER_NOT_ASSIGNED: { kind: 'OPEN_TAB', tab: 'carrier' },
  DRIVER_MISSING: { kind: 'OPEN_TAB', tab: 'carrier' },
  CARRIER_RATE_MISSING: { kind: 'OPEN_TAB', tab: 'carrierPay' },
  OPEN_EXCEPTIONS: { kind: 'OPEN_TAB', tab: 'tracking' },
  ACCESSORIAL_FLAG_OPEN: { kind: 'OPEN_TAB', tab: 'overview' },
}

function reason(code: string, message: string, check: LoadReviewCheckKey, action: LoadReviewAction | null): LoadReviewReason {
  return { code, message, check, action }
}

function blank(value: string | null | undefined): boolean {
  return !value || value.trim().length === 0
}

/** Where each requirement's failure is drawn and what the reviewer can click to fix it. */
const REQUIREMENT_PLACEMENT: Record<ReviewRequirement, { check: LoadReviewCheckKey; action: LoadReviewAction }> = {
  revDivision: { check: 'revDivision', action: { kind: 'SET_REV_DIVISION' } },
  salesRep: { check: 'salesRep', action: { kind: 'SET_SALES_REP' } },
  referenceNumber: { check: 'details', action: { kind: 'OPEN_TAB', tab: 'overview' } },
  podReceived: { check: 'documents', action: { kind: 'OPEN_TAB', tab: 'documents' } },
  rateConReceived: { check: 'documents', action: { kind: 'OPEN_TAB', tab: 'documents' } },
  // Never fails here (a switch only); customerBillingReasons reports a missing AP e-mail against the customer.
  apEmail: { check: 'details', action: { kind: 'OPEN_TAB', tab: 'overview' } },
  revenueEntered: { check: 'charges', action: { kind: 'OPEN_TAB', tab: 'financials' } },
  expenseEntered: { check: 'charges', action: { kind: 'OPEN_TAB', tab: 'carrierPay' } },
  profitEntered: { check: 'charges', action: { kind: 'OPEN_TAB', tab: 'financials' } },
}

/** An admin waived this load's documents, and the customer is not factored (a factored customer's are never waived). */
function documentsWaivedOnRow(row: Pick<LoadReviewRow, 'docsWaivedAt' | 'customerFactors'>): boolean {
  return typeof row.docsWaivedAt === 'string' && row.docsWaivedAt !== '' && row.customerFactors !== true
}

/** The facts the board row can state; unknown stays null and therefore fails. */
export function reviewFactsOfRow(row: LoadReviewRow): ReviewFacts {
  const revenueCents = row.orderRevenueCents ?? row.revenueCents ?? null
  const expenseCents = row.costCents ?? null
  return {
    revDivision: row.revDivision,
    salesRepId: row.salesRepId,
    referenceNumber: row.reference ?? row.customerReference ?? null,
    // `docsMissing` only speaks about the types the customer requires. When POD is not on that list
    // the row cannot say whether one is on file, so it is unknown (null), not "not received": the
    // server reads the real documents and decides (see pushRefusals).
    podReceived: documentsWaivedOnRow(row) ? true : !Array.isArray(row.docsMissing)
      ? null
      : row.docsRequired?.includes('POD') === true ? !row.docsMissing.includes('POD') : null,
    revenueCents,
    expenseCents,
    profitCents: profitFromFacts(revenueCents, expenseCents),
    assetLoad: isOwnFleetReviewLoad(row),
  }
}

/**
 * The checks the release gate does not own: the customer's Load Review requirements
 * (`resolveReviewRequirements`) evaluated by the one shared function. Run server-side
 * on review releases, pushes and `REVIEW_LOAD`, so the page, the push and the refusal
 * cannot disagree. Imported history is exempt (it cannot be queued; belt and braces).
 */
export function loadReviewExtras(input: {
  shipment: { legacyImported?: boolean | null; ownFleet?: boolean | null }
  facts: ReviewFacts
  requirements?: readonly ReviewRequirement[]
}): LoadReviewReason[] {
  if (input.shipment.legacyImported === true) return []
  const list = (input.requirements ?? DEFAULT_REVIEW_REQUIREMENTS).filter((key) => input.shipment.ownFleet !== true || !OWN_FLEET_EXEMPT.includes(key))
  const { failures } = evaluateReviewRequirements(list, input.facts)
  return failures.map((failure) => {
    const placement = REQUIREMENT_PLACEMENT[failure.requirement]
    return reason(failure.code, failure.message, placement.check, placement.action)
  })
}

/**
 * The refusal for a review release. The message starts with the release gate prefix
 * so `releaseGateMessages()` splits it into the same list the drawer draws.
 */
export function loadReviewRefusal(reasons: readonly Pick<LoadReviewReason, 'code' | 'message'>[]): ReleaseGateError {
  // `releaseGateError` joins messages under the shared prefix; the structured list
  // carries a loose code because extras are not gate codes.
  return releaseGateError(reasons.map((r) => ({ code: r.code as ReleaseGateReasonCode, detail: null, message: r.message })))
}

function emptyChecks(): Record<LoadReviewCheckKey, LoadReviewCheckResult> {
  return {
    salesRep: { ok: true, reasons: [] },
    revDivision: { ok: true, reasons: [] },
    details: { ok: true, reasons: [] },
    charges: { ok: true, reasons: [] },
    documents: { ok: true, reasons: [] },
  }
}

function stopSentences(stops: readonly LoadReviewStop[]): LoadReviewReason[] {
  const out: LoadReviewReason[] = []
  stops.forEach((stop, index) => {
    const n = index + 1
    // One reading of the place for every page: the stop's address, then its "CITY, ST" text in any separator.
    const place = stopPlace(stop)
    const tab: LoadReviewAction = { kind: 'OPEN_TAB', tab: 'stops' }
    if (!place.city) {
      out.push(reason('STOP_INCOMPLETE', `Stop ${n} needs a city`, 'details', tab))
    } else if (!place.state) {
      out.push(reason('STOP_INCOMPLETE', `Stop ${n} needs a state`, 'details', tab))
    }
    if (blank(stop.appt)) out.push(reason('STOP_INCOMPLETE', `Stop ${n} needs an appointment`, 'details', tab))
  })
  return out
}

/**
 * What moving the load to billing will do about the carrier's AP record, one sentence per outside carrier that has no bill
 * yet. Information, never a reason: the release creates the record and AP sets its dates from the carrier's invoice.
 */
export function pendingApRecordNotes(row: Pick<LoadReviewRow, 'assignmentType' | 'apStatus' | 'carriers' | 'carrierName' | 'costCents'>): string[] {
  const money = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const legs = row.carriers && row.carriers.length > 0
    ? row.carriers.map((c) => ({ name: c.name, apStatus: c.apStatus, cents: c.costCents }))
    : row.assignmentType === 'CARRIER'
      ? [{ name: row.carrierName, apStatus: row.apStatus, cents: row.costCents }]
      : []
  return legs
    .filter((leg) => leg.apStatus == null || leg.apStatus === 'AWAITING_INVOICE')
    .map((leg) => {
      const who = leg.name?.trim() || 'the carrier'
      return typeof leg.cents === 'number' && leg.cents > 0
        ? `AP record will be created for ${who} — ${money(leg.cents)} when moved to billing`
        : `AP record will be created for ${who} when moved to billing`
    })
}

/** The billing flags raised on a row, in the order the sentence names them. */
export function openAccessorialFlags(row: Pick<LoadReviewRow, 'detentionFlag' | 'tonuFlag'>): ('detention' | 'tonu')[] {
  const out: ('detention' | 'tonu')[] = []
  if (parseDetentionFlag(row.detentionFlag) != null) out.push('detention')
  if (parseTonuFlag(row.tonuFlag) != null) out.push('tonu')
  return out
}

/** What the cached row can say about the release gate; references and the driver rule it cannot see. */
function gateFromRow(row: LoadReviewRow): LoadReviewReason[] {
  const out: LoadReviewReason[] = []
  if (row.status !== 'DELIVERED') {
    out.push(reason('NOT_DELIVERED', `Not delivered yet (status ${row.status})`, 'details', GATE_CODE_TAB.NOT_DELIVERED))
  }
  if (documentsWaivedOnRow(row)) {
    // An admin waived this load's documents: nothing to check, nothing missing.
  } else if (row.docsMissing == null) {
    // Unchecked only matters when this customer needs a POD or an RC at all (AUTO SHIPPER needs neither).
    const notRequired = row.docsNotRequired ?? []
    if (!(notRequired.includes('POD') && notRequired.includes('RATE_CON'))) {
      out.push(reason('DOCS_UNCHECKED', 'Documents not checked yet', 'documents', GATE_CODE_TAB.DOC_MISSING))
    }
  } else {
    // A cache written before BOL became optional may still list it; it never blocks.
    // A document the customer does not need never blocks, even on a cache written before the customer said so.
    for (const type of row.docsMissing.filter((t) => !NEVER_BLOCKING_DOC_TYPES.includes(t) && !(row.docsNotRequired ?? []).includes(t))) {
      out.push(reason('DOC_MISSING', `Missing document: ${type}`, 'documents', GATE_CODE_TAB.DOC_MISSING))
    }
  }
  if (row.assignmentType == null || row.assignmentType === 'NEED_TO_COVER') {
    out.push(reason('CARRIER_NOT_ASSIGNED', 'No carrier or driver assigned', 'details', GATE_CODE_TAB.CARRIER_NOT_ASSIGNED))
  }
  const open = Math.max(0, Math.trunc(row.openIncidentCount ?? 0))
  if (open > 0) {
    out.push(reason('OPEN_EXCEPTIONS', `${open} open exception${open === 1 ? '' : 's'}`, 'details', GATE_CODE_TAB.OPEN_EXCEPTIONS))
  }
  const held = openAccessorialFlags(row)
  if (held.length > 0) out.push(reason('ACCESSORIAL_FLAG_OPEN', accessorialFlagMessage(held), 'details', GATE_CODE_TAB.ACCESSORIAL_FLAG_OPEN))
  return out
}

function gateReasons(gate: ReleaseGateResult): LoadReviewReason[] {
  return gate.missing.map((item) => reason(item.code, item.message, GATE_CODE_CHECK[item.code] ?? 'details', GATE_CODE_TAB[item.code] ?? null))
}

/**
 * The checklist for one load. With `gate` (the server's `evaluateReleaseGate`) the gate
 * half is authoritative; without it the verdict is derived from cached row fields and
 * is preliminary. `extras` (the server's `loadReviewExtras`) likewise replaces the
 * row-derived rep / division / charges answers when the drawer has them.
 */
export function evaluateLoadReview(input: {
  row: LoadReviewRow
  gate?: ReleaseGateResult | null
  extras?: readonly LoadReviewReason[] | null
  /** Caller's customer-resolution fact; defaults to "no customerId on the row". */
  customerUnresolved?: boolean
  revDivisionActive?: boolean
  /** The customer's resolved Load Review list; defaults to the built-in seven. */
  requirements?: readonly ReviewRequirement[]
}): LoadReviewVerdict {
  const { row, gate } = input
  const reasons: LoadReviewReason[] = gate ? gateReasons(gate) : gateFromRow(row)

  // The "load details" extras that neither gate nor server own.
  const openTab = (tab: LoadReviewTab): LoadReviewAction => ({ kind: 'OPEN_TAB', tab })
  const customerUnresolved = input.customerUnresolved ?? blank(row.customerId)
  if (customerUnresolved) reasons.push(reason('NO_CUSTOMER', 'No customer linked', 'details', openTab('overview')))
  if (row.buildState === 'BUILDING') reasons.push(reason('BUILDING', 'Still being built — required fields are missing', 'details', openTab('overview')))
  if (row.stops) reasons.push(...stopSentences(row.stops))
  if (row.arStatus == null) reasons.push(reason('NO_ORDER', 'No order on this shipment', 'details', null))

  if (input.extras) {
    reasons.push(...input.extras)
  } else {
    // The release gate (supplied or derived from the row) already owns POD; the
    // requirement list stays the same, the sentence is not said twice.
    reasons.push(...loadReviewExtras({
      shipment: { legacyImported: isLegacyHistory(row), ownFleet: isOwnFleetReviewLoad(row) },
      facts: reviewFactsOfRow(row),
      requirements: reviewRequirementsForLoad(input.requirements ?? DEFAULT_REVIEW_REQUIREMENTS, row).filter((key) => key !== 'podReceived'),
    }))
    // Ryne 2026-11-14: a factored load cannot leave Load Review without what OTR needs from booking. The server's
    // extras carry the same list (with its full sentences) once the drawer has read them.
    for (const code of isLegacyHistory(row) ? [] : row.factorGaps ?? []) {
      const tab: LoadReviewTab = code.startsWith('PICKUP') || code.startsWith('DELIVERY') ? 'stops' : 'overview'
      reasons.push(reason(`FACTOR_${code}`, `Missing for factoring: ${FACTOR_GAP_LABEL[code]}`, 'details', openTab(tab)))
    }
    if (!isLegacyHistory(row)) {
      reasons.push(...customerBillingReasons(row.customerBillingGaps, { skipBillingMethod: (row.factorGaps ?? []).includes('BILLING_METHOD') }))
    }
  }
  if (input.revDivisionActive === false && !blank(row.revDivision)) {
    reasons.push(reason('REV_DIVISION_INACTIVE', 'Revenue division is inactive', 'revDivision', { kind: 'SET_REV_DIVISION' }))
  }

  // Car shipping (Ryne 2026-11-16): only its nine requirements (and OTR's set when the customer factors) count.
  const kept = carShippingReasons(reasons, row)
  reasons.length = 0
  reasons.push(...kept)

  const checks = emptyChecks()
  for (const item of reasons) {
    checks[item.check].reasons.push(item)
    checks[item.check].ok = false
  }

  const warnings: string[] = []
  const revenue = row.orderRevenueCents ?? row.revenueCents ?? null
  const cost = row.costCents ?? null
  if (revenue != null && cost != null && cost > revenue) {
    warnings.push(`Cost exceeds revenue by $${Math.round((cost - revenue) / 100).toLocaleString('en-US')}`)
  }
  if ((row.pendingDocReviewCount ?? 0) > 0) {
    const n = row.pendingDocReviewCount as number
    warnings.push(`${n} carrier upload${n === 1 ? ' is' : 's are'} still awaiting review`)
  }

  return { ok: reasons.length === 0, checks, warnings }
}

/** Every failing reason in checklist order — what the "N to fix" chip counts. */
export function failingReasons(verdict: LoadReviewVerdict): LoadReviewReason[] {
  return LOAD_REVIEW_CHECKS.flatMap((key) => verdict.checks[key].reasons)
}

/** Queue rows that still need work or a click; used by the badge and the stat row. */
export function loadReviewCount(rows: readonly LoadReviewRow[]): number {
  let n = 0
  for (const row of rows) if (inLoadReviewQueue(row)) n += 1
  return n
}

/** Tooltip for the 'No delivery time' chip shown when reviewAgeDays() is null. */
export const NO_DELIVERY_TIME_TIP = "No delivery time is recorded for this load, so days in review can't be counted."

/** Days since delivery (whole days, floor). Null when the row carries no delivery time. */
export function reviewAgeDays(row: Pick<LoadReviewRow, 'deliveredAt'>, now: number): number | null {
  if (!row.deliveredAt) return null
  const at = Date.parse(row.deliveredAt)
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.floor((now - at) / 86_400_000))
}

/**
 * The fields Load Review checks, one column each on the review table (Ryne 2026-11-15: "show the actual values and put a
 * check if everything is present"). Every failing reason belongs to at least one field, so a row whose fields all pass is
 * exactly a row whose verdict is ok; `other` catches whatever no named field claims.
 */
export type LoadReviewFieldKey =
  | 'customerRef' | 'pod' | 'rateCon' | 'customerRate' | 'carrierRate' | 'profit' | 'salesRep' | 'revDivision'
  | 'delivered' | 'carrier' | 'customer' | 'invoiceMethod' | 'apEmail' | 'stops' | 'other'

export const LOAD_REVIEW_FIELDS: readonly LoadReviewFieldKey[] = [
  'customerRef', 'pod', 'rateCon', 'customerRate', 'carrierRate', 'profit', 'salesRep', 'revDivision',
  'delivered', 'carrier', 'customer', 'invoiceMethod', 'apEmail', 'stops', 'other',
]

export const LOAD_REVIEW_FIELD_LABEL: Record<LoadReviewFieldKey, string> = {
  customerRef: 'Customer ref (PO)',
  pod: 'POD',
  rateCon: 'RC',
  customerRate: 'Customer rate',
  carrierRate: 'Carrier rate',
  profit: 'Profit',
  salesRep: 'Sales rep',
  revDivision: 'Rev division',
  delivered: 'Delivered',
  carrier: 'Carrier',
  customer: 'Customer',
  invoiceMethod: 'Invoice method',
  apEmail: 'AP email',
  stops: 'Stops',
  other: 'Other checks',
}

const FIELD_BY_CODE: Record<string, readonly LoadReviewFieldKey[]> = {
  REFERENCE_NUMBER_MISSING: ['customerRef'],
  REFERENCE_MISSING: ['customerRef'],
  FACTOR_PO_MISSING: ['customerRef'],
  POD_MISSING: ['pod'],
  DOCS_UNCHECKED: ['pod', 'rateCon'],
  NO_CUSTOMER_CHARGES: ['customerRate'],
  FACTOR_RATE_MISSING: ['customerRate'],
  EXPENSE_MISSING: ['carrierRate'],
  CARRIER_RATE_MISSING: ['carrierRate'],
  PROFIT_MISSING: ['profit'],
  SALES_REP_MISSING: ['salesRep'],
  REV_DIVISION_MISSING: ['revDivision'],
  REV_DIVISION_INACTIVE: ['revDivision'],
  NOT_DELIVERED: ['delivered'],
  CARRIER_NOT_ASSIGNED: ['carrier'],
  DRIVER_MISSING: ['carrier'],
  NO_CUSTOMER: ['customer'],
  FACTOR_CUSTOMER_MC: ['customer'],
  // Ryne 2026-11-16: name, invoice method and AP email are three columns, each with its own mark.
  FACTOR_BILLING_METHOD: ['invoiceMethod'],
  CUSTOMER_BILLING_METHOD: ['invoiceMethod'],
  CUSTOMER_AP_EMAIL: ['apEmail'],
  STOP_INCOMPLETE: ['stops'],
  FACTOR_PICKUP_CITY: ['stops'],
  FACTOR_PICKUP_STATE: ['stops'],
  FACTOR_PICKUP_ZIP: ['stops'],
  FACTOR_DELIVERY_CITY: ['stops'],
  FACTOR_DELIVERY_STATE: ['stops'],
  FACTOR_DELIVERY_ZIP: ['stops'],
}

/** Which review columns a failing reason marks NEED. A missing document goes to POD or RC by its type. */
export function loadReviewFieldsOf(reason: Pick<LoadReviewReason, 'code' | 'message'>): readonly LoadReviewFieldKey[] {
  if (reason.code === 'DOC_MISSING') {
    if (/\bPOD\b/.test(reason.message)) return ['pod']
    if (/RATE_CON|rate con/i.test(reason.message)) return ['rateCon']
    return ['other']
  }
  return FIELD_BY_CODE[reason.code] ?? ['other']
}

/** The failing reasons per review column; an empty list is a pass. */
export function loadReviewFieldReasons(verdict: LoadReviewVerdict): Record<LoadReviewFieldKey, LoadReviewReason[]> {
  const out = Object.fromEntries(LOAD_REVIEW_FIELDS.map((key) => [key, [] as LoadReviewReason[]])) as Record<LoadReviewFieldKey, LoadReviewReason[]>
  for (const item of failingReasons(verdict)) for (const key of loadReviewFieldsOf(item)) out[key].push(item)
  return out
}

/** The labels of the columns that still need something, in column order: the Ready column's "NEED …" list. */
export function loadReviewNeeds(verdict: LoadReviewVerdict): string[] {
  const reasons = loadReviewFieldReasons(verdict)
  return LOAD_REVIEW_FIELDS.filter((key) => reasons[key].length > 0).map((key) => LOAD_REVIEW_FIELD_LABEL[key])
}
