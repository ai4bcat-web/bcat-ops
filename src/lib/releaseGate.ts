/**
 * The release-to-accounting gate — Ryne's hard rule, as one pure function.
 *
 * A shipment reaches AR only when it has actually delivered, the paperwork the
 * customer bills on is in hand, the references they pay against are filled, the
 * cost of moving it is recorded, and nothing is still open on it. Every path that
 * moves money — READY_TO_INVOICE, PREVIEW_INVOICE, GENERATE_INVOICE,
 * BATCH_GENERATE, PREVIEW_FACTOR, SEND_TO_FACTOR — runs this, server-side, from
 * rows it read itself. There is one narrow exception (Ryne 2026-12-12): an admin can
 * waive the DOCUMENTS of one load (`Shipment.docsWaivedAt`, with a required note, audited).
 * It drops only the missing-document check; delivered, references, carrier, cost and open
 * exceptions still hold, and a customer we factor can never be waived (OTR will not buy the
 * invoice without them).
 *
 * Every reason carries the exact sentence the UI shows, so the browser renders the
 * list rather than re-deriving it, and the Lambda's refusal and the page's warning
 * can never disagree about why.
 *
 * Imports only the shared own-asset message constants (relative path): the routers
 * bundle this file by relative path.
 */

import { isCarShipperLoad } from './carShipper'
import { OWN_ASSET_MESSAGES } from './ownAssetDriver'
import { carShippingKeepsReason } from './reviewRequirements'

export type ReleaseGateReasonCode =
  | 'VOIDED'
  | 'CANCELED'
  | 'NOT_DELIVERED'
  | 'DOC_MISSING'
  | 'REFERENCE_MISSING'
  | 'CARRIER_NOT_ASSIGNED'
  | 'DRIVER_MISSING'
  | 'CARRIER_RATE_MISSING'
  | 'OPEN_EXCEPTIONS'
  | 'ACCESSORIAL_FLAG_OPEN'

export interface ReleaseGateReason {
  code: ReleaseGateReasonCode
  /** The one value the sentence is about: a document type, a reference code, a carrier. */
  detail: string | null
  /** The exact sentence the UI shows. */
  message: string
}

export interface ReleaseGateShipment {
  status: string | null
  voidedAt?: string | null
  /** Pre-R soft deletes. A deleted shipment is as gone as a voided one. */
  deletedAt?: string | null
  /**
   * Imported Aljex history (DECIDED-5): its paperwork stays in the Aljex archive, so
   * the document, reference and Step W driver checks do not apply. Nothing else is waived.
   */
  legacyImported?: boolean | null
  /** Revenue division: car-shipping (CAR_SHIPPING) loads need no rate confirmation. */
  revDivision?: string | null
}

export interface ReleaseGateOrderReference {
  code: string
  value?: string | null
}

export interface ReleaseGateOrder {
  arStatus: string | null
  references: ReleaseGateOrderReference[] | null
  invoiceId?: string | null
}

export interface ReleaseGateDocument {
  type: string
  status?: string | null
  voidedAt?: string | null
  reviewStatus?: string | null
  audience?: string | null
  /** DRIVER_APP: one of our drivers filed it; a POD counts the moment it is filed (there is no POD review step). */
  source?: string | null
}

export interface ReleaseGateLeg {
  kind: 'OWN_ASSET' | 'CARRIER'
  status: string | null
  /** Step W: the leg's driver and the load's delivery-stop driver (pay reads the latter). */
  driverId: string | null
  deliveryDriverId: string | null
  carrierName?: string | null
  chargesFinalizedAt?: string | null
  /**
   * The rate confirmation is derived, not filed: it counts as paperwork once the
   * carrier signed it (`shipmentDocuments.presentDocTypes`), which is the same rule
   * the Documents tab and the cached gate use.
   */
  rateConStatus?: string | null
  /**
   * The leg's own CARRIER total in cents (its cached `costCents`). A number at or
   * below zero on an unbilled carrier leg is "rate missing"; absent = not supplied,
   * nothing is said.
   */
  carrierRateCents?: number | null
}

export interface ReleaseGateInput {
  shipment: ReleaseGateShipment
  /**
   * `arStatus` and `invoiceId` are the caller's business — which rung an order may
   * move to is the router's rule, not this gate's. They travel with the input so a
   * caller never has to read the order twice.
   */
  order: ReleaseGateOrder
  /** The customer's list (or the org default); POD and RATE_CON are added here, BOL is dropped. */
  requiredDocTypes: string[]
  /** Documents this customer does not need to invoice (customerDocsNotRequired): dropped unless a load asks for them. */
  notRequiredDocTypes?: string[]
  /** Per-load additions (`Load.requiredDocTypes`): explicit, so they block as written. */
  extraDocTypes?: string[] | null
  requiredReferenceCodes: string[]
  /** `PO` → `PO number`, when the customer's required-references config names one. */
  referenceLabels?: Record<string, string> | null
  documents: ReleaseGateDocument[]
  legs: ReleaseGateLeg[]
  openIncidentCount: number
  /**
   * Own fleet (Ivan Cartage, ASSETS): the rate confirmation required is the customer's or broker's (Ryne 2026-11-16).
   * A filed CUSTOMER_RATE_CON counts, and so does `ownFleetTenderOnLoad`.
   */
  ownFleet?: boolean
  /** The load carries the customer's tender on `Load.rateConfirmKey` (isOutsideRateConKey); counts on any load. */
  ownFleetTenderOnLoad?: boolean
  /**
   * Whether this load needs an outside rate confirmation (rateConRequired, reviewRequirements.ts): the one rule the
   * board, Load Review and the document gate use. Absent = the older rule (always, except car shipping).
   */
  rateConRequired?: boolean
  /**
   * The bill-to customer factors through OTR (customerFactorsForOtr). On a car-shipping load it decides what the gate
   * still asks for (Ryne 2026-11-16: only delivered there, plus OTR's POD and rate confirmation when factored).
   */
  customerFactors?: boolean
  /** An admin waived this load's documents (Shipment.docsWaivedAt); never true for a factored customer. Drops only the document check. */
  documentsWaived?: boolean
  /**
   * Billing flags still raised on the shipment (Ryne 2026-11-16): `detention` / `tonu` while a "Waiting for detention" or
   * "Waiting for TONU" flag is open. The load is held out of billing until someone clears the flag or adds the charge.
   * Absent or empty = nothing raised. Applies to every load, imported history and car shipping included.
   */
  accessorialFlags?: readonly ('detention' | 'tonu')[]
}

export interface ReleaseGateResult {
  ok: boolean
  missing: ReleaseGateReason[]
}

/** Every refusal message starts with this, so one client parse covers every path. */
export const RELEASE_GATE_ERROR_PREFIX = 'Not ready for accounting'

/**
 * The document type nobody bills without, whatever the customer's list says: the
 * proof that it was delivered. A customer may ask for less than the org default;
 * they may not ask for less than the POD.
 */
const ALWAYS_REQUIRED_DOC_TYPES = ['POD']

/**
 * Optional everywhere (Ryne, 2026-11-12): a missing BOL never blocks release, even when
 * a customer's list or the org default names it. It still attaches to invoices when filed.
 */
export const NEVER_BLOCKING_DOC_TYPES: readonly string[] = ['BOL']

/** The sentence for a held load: which flag, and the two ways out. Shared with Load Review's row-derived reasons. */
export function accessorialFlagMessage(flags: readonly ('detention' | 'tonu')[]): string {
  const names = flags.map((f) => (f === 'tonu' ? 'TONU' : 'detention'))
  return `Waiting for ${names.join(' and ')}: clear the flag or add the charge`
}

/** Eight call sites build this shape; they stay in lockstep through here. */
function reason(code: ReleaseGateReasonCode, detail: string | null, message: string): ReleaseGateReason {
  return { code, detail, message }
}

/**
 * An ACTIVE row nobody voided and nobody refused, and nobody is still reviewing unless one of our own drivers filed it
 * from the driver app (the same rule as shipmentDocuments' countsAsPresent; Move to billing accepts those pages).
 */
function countsAsPresent(doc: ReleaseGateDocument): boolean {
  if ((doc.status ?? 'ACTIVE') !== 'ACTIVE') return false
  if (doc.voidedAt) return false
  if (doc.reviewStatus === 'REJECTED') return false
  return doc.reviewStatus !== 'PENDING' || doc.source === 'DRIVER_APP' || doc.type === 'POD'
}

/**
 * THE required-documents list for release, in one place: what this order has to show before
 * it may be billed.
 *
 *   customer list (or the org default when the customer names none)  — BOL dropped: optional
 *   ∪ POD, always
 *   ∪ RATE_CON, always, except on car-shipping loads (Ryne, 2026-11-12: own-fleet loads too —
 *     the office files it; Best Care Auto Transport work has none)
 *   ∪ `extraDocTypes`: per-load additions somebody ticked for this load. These are explicit,
 *     so they block as written (a ticked BOL is required for that load).
 *
 * Order is preserved and duplicates are dropped.
 */
export function requiredDocTypesForRelease(
  requiredDocTypes: readonly string[],
  legs: readonly ReleaseGateLeg[],
  extraDocTypes: readonly string[] = [],
  opts: { carShipper?: boolean; notRequired?: readonly string[]; rateConRequired?: boolean } = {},
): string[] {
  void legs
  const out: string[] = []
  // What the customer does not need to invoice (customerDocsNotRequired). Per-load extras are explicit and still count.
  const skip = new Set(opts.notRequired ?? [])
  const add = (type: unknown, explicit = false) => {
    const trimmed = typeof type === 'string' ? type.trim() : ''
    if (!explicit && skip.has(trimmed)) return
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  // When the one rule says no outside rate confirmation is needed, the customer's list does not ask for one either.
  const rateConOff = opts.rateConRequired === false
  for (const type of requiredDocTypes) {
    if (typeof type === 'string' && NEVER_BLOCKING_DOC_TYPES.includes(type.trim())) continue
    if (rateConOff && typeof type === 'string' && type.trim() === 'RATE_CON') continue
    add(type)
  }
  for (const type of ALWAYS_REQUIRED_DOC_TYPES) add(type)
  if (opts.rateConRequired === true || (opts.rateConRequired === undefined && !opts.carShipper)) add('RATE_CON')
  for (const type of extraDocTypes) add(type, true)
  return out
}

/**
 * Why this order may not go to accounting, in the order a person would read them.
 *
 * A voided or canceled shipment short-circuits: it is not a list of chores, it is
 * a shipment that is not going to be billed at all. Everything else accumulates,
 * so one trip to the Documents tab can fix all of it.
 */
export function evaluateReleaseGate(input: ReleaseGateInput): ReleaseGateResult {
  const { shipment, order, documents, legs } = input

  if (shipment.voidedAt || shipment.deletedAt) {
    return { ok: false, missing: [reason('VOIDED', null, 'Voided shipment')] }
  }
  if (shipment.status === 'CANCELED') {
    return { ok: false, missing: [reason('CANCELED', null, 'Canceled shipment')] }
  }

  const missing: ReleaseGateReason[] = []

  if (shipment.status !== 'DELIVERED') {
    const status = shipment.status ?? 'unset'
    missing.push(reason('NOT_DELIVERED', status, `Not delivered yet (status ${status})`))
  }

  const legacy = shipment.legacyImported === true
  if (!legacy && input.documentsWaived !== true) {
    const present = new Set<string>()
    for (const doc of documents) {
      if (countsAsPresent(doc)) present.add(doc.type)
    }
    // One outside carrier: any signed rate con satisfies RATE_CON, as ever. Two or
    // more: every one must be signed, and a signed one never waives another's.
    // The customer's own rate confirmation (filed, or the tender on the load) is the one the invoice needs, on any load.
    if (present.has('CUSTOMER_RATE_CON') || input.ownFleetTenderOnLoad === true) present.add('RATE_CON')
    const carrierLegs = legs.filter((leg) => leg.status === 'ACTIVE' && leg.kind === 'CARRIER')
    const perCarrierRateCon = carrierLegs.length >= 2
    if (!perCarrierRateCon && carrierLegs.some((leg) => leg.rateConStatus === 'SIGNED')) {
      present.add('RATE_CON')
    }
    for (const type of requiredDocTypesForRelease(input.requiredDocTypes, legs, input.extraDocTypes ?? [], { carShipper: isCarShipperLoad(shipment), notRequired: input.notRequiredDocTypes ?? [], rateConRequired: input.rateConRequired })) {
      if (type === 'RATE_CON' && perCarrierRateCon) {
        const unsigned = carrierLegs.filter((leg) => leg.rateConStatus !== 'SIGNED')
        if (unsigned.length > 0) {
          const names = unsigned.map((leg) => leg.carrierName?.trim() || 'the carrier').join(', ')
          missing.push(reason('DOC_MISSING', type, `Missing document: ${type} — ${names}`))
        }
        continue
      }
      if (!present.has(type)) missing.push(reason('DOC_MISSING', type, `Missing document: ${type}`))
    }
  }

  const references = order.references ?? []
  for (const code of legacy ? [] : input.requiredReferenceCodes) {
    const filled = references.some(
      (ref) => ref.code === code && typeof ref.value === 'string' && ref.value.trim().length > 0,
    )
    if (filled) continue
    const label = input.referenceLabels?.[code]?.trim()
    missing.push(reason('REFERENCE_MISSING', code, `Missing reference: ${label || code}`))
  }

  const active = legs.filter((leg) => leg.status === 'ACTIVE')
  if (active.length === 0) {
    missing.push(reason('CARRIER_NOT_ASSIGNED', null, 'No carrier or driver assigned'))
  }
  for (const leg of active) {
    if (leg.kind !== 'OWN_ASSET' || legacy) continue
    if (!leg.driverId?.trim()) {
      missing.push(reason('DRIVER_MISSING', null, OWN_ASSET_MESSAGES.releaseNoDriver))
    } else if (!leg.deliveryDriverId?.trim()) {
      missing.push(reason('DRIVER_MISSING', null, OWN_ASSET_MESSAGES.releaseNoDeliveryDriver))
    }
  }
  for (const leg of active) {
    if (leg.kind !== 'CARRIER' || leg.chargesFinalizedAt) continue
    if (typeof leg.carrierRateCents !== 'number' || leg.carrierRateCents > 0) continue
    const carrier = leg.carrierName?.trim() || 'the carrier'
    missing.push(
      reason(
        'CARRIER_RATE_MISSING',
        leg.carrierName ?? null,
        `Carrier rate missing: ${carrier} — enter the carrier rate first`,
      ),
    )
  }
  // A carrier leg's bill is not a release condition: moving the load to billing creates the carrier's
  // AP record, and AP sets its invoice date and due date from the carrier's invoice afterwards
  // (_shared/pendingCarrierBill). The rate check above is what keeps a $0 carrier out.

  const open = Number.isFinite(input.openIncidentCount) ? Math.max(0, Math.trunc(input.openIncidentCount)) : 0
  if (open > 0) {
    missing.push(reason('OPEN_EXCEPTIONS', String(open), `${open} open exception${open === 1 ? '' : 's'}`))
  }

  // A raised detention / TONU flag holds the load: the charge is not on the invoice yet (Ryne 2026-11-16).
  const flags = input.accessorialFlags ?? []
  if (flags.length > 0) {
    missing.push(reason('ACCESSORIAL_FLAG_OPEN', flags.join(','), accessorialFlagMessage(flags)))
  }

  // Car shipping (reviewRequirements.ts): the gate asks only that it delivered, plus OTR's documents when factored.
  const kept = isCarShipperLoad(shipment)
    ? missing.filter((item) => carShippingKeepsReason(item.code, { customerFactors: input.customerFactors === true, detail: item.detail ?? item.message }))
    : missing
  return { ok: kept.length === 0, missing: kept }
}

/**
 * The refusal both routers throw. AppSync carries only the message to the browser,
 * so the sentences are joined into it; the structured list rides on the error for
 * anything inside the Lambda that reports rather than rethrows (BATCH_GENERATE).
 */
export interface ReleaseGateError extends Error {
  releaseGate: ReleaseGateResult
}

export function releaseGateError(missing: ReleaseGateReason[]): ReleaseGateError {
  const err = new Error(
    `${RELEASE_GATE_ERROR_PREFIX}: ${missing.map((item) => item.message).join('; ')}`,
  ) as ReleaseGateError
  err.releaseGate = { ok: false, missing }
  return err
}

/** The structured list behind a refusal, when there is one. */
export function releaseGateOf(err: unknown): ReleaseGateResult | null {
  if (!err || typeof err !== 'object' || !('releaseGate' in err)) return null
  const candidate = err.releaseGate
  if (!candidate || typeof candidate !== 'object') return null
  if (!('missing' in candidate) || !Array.isArray(candidate.missing)) return null
  if (!('ok' in candidate) || typeof candidate.ok !== 'boolean') return null
  return { ok: candidate.ok, missing: candidate.missing as ReleaseGateReason[] }
}
