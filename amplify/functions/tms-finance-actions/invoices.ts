/**
 * Issuing, sending and voiding a bill.
 *
 * `GENERATE_INVOICE` is the one place UNBILLED becomes UNPAID, and it does four things
 * in a fixed order for a reason: it re-checks readiness against the rows as they are
 * now, it renders the PDF **first** (pure, in memory — a renderer that throws must not
 * leave a numbered invoice behind), it takes the next number with an atomic ADD, and
 * only then opens one transaction that puts the Invoice, moves the order and freezes
 * the load's financials together. The PDF is stored afterwards: S3 is not transactional,
 * and an invoice that exists with no file is repairable (`RENDER_INVOICE_PDF`) while a
 * file with no invoice is garbage.
 *
 * Everything the bill says is copied at issue. Nothing below ever re-reads a charge to
 * answer "what does this invoice say" — the snapshot is the answer, and a disagreement
 * with today's charges is why `VOID_INVOICE` exists.
 */
import type { AttributeValue, TransactWriteItem } from '@aws-sdk/client-dynamodb'
import { MAX_INVOICE_NUMBER, invoiceSeriesError } from '../../../src/lib/invoiceSeriesRules'
import {
  assertArrayOf,
  assertRecord,
  assertString,
  optionalBoolean,
  optionalInteger,
  optionalString,
  type Caller,
} from '../_shared/actionInputs'
import { deliverNotice, type EmailAttachment } from '../_shared/shipmentNotices'
import {
  billingRecipients,
  defaultInvoiceAttachments,
  dueDateFor,
  invoiceCcRecipients,
  invoiceData,
  invoiceIsFactored,
  invoiceLinesFor,
  invoiceNumberFormatError,
  invoiceReadiness,
  invoiceStopLocationIds,
  invoiceTermsDays,
  remitToFor,
} from '../../../src/lib/invoiceBuild'
import { buildInvoicePdf } from '../../../src/lib/invoicePdf'
import { invoiceAttachmentName, invoiceCompanyName, invoicePoNumber } from '../../../src/lib/invoiceIdentity'
import { customerRefOf } from '../../../src/lib/customerRef'
import {
  renderInvoiceEmail,
} from '../../../src/lib/shipmentNotices'
import {
  evaluateReleaseGate,
  releaseGateError,
  releaseGateOf,
  type ReleaseGateResult,
} from '../../../src/lib/releaseGate'
import { isCarShipperLoad } from '../../../src/lib/carShipper'
import { isBrokerageRevDivision } from '../../../src/lib/reviewRequirements'
import { loadReleaseGateInput } from '../_shared/releaseGateInput'
import { isCustomerUnresolved, unresolvedCustomerMessage } from '../../../src/lib/customerResolution'
import { assetRateConTenders, canEmailTo, evaluateDocGate, gateLoadIds, isOwnFleetLoad } from '../../../src/lib/shipmentDocuments'
import { loadExtraDocTypes } from '../../../src/lib/loadRequiredDocs'
import { assertNotOnInvoiceHold } from '../../../src/lib/invoiceHold'
import {
  assertNotSquareInvoiced,
  customerPacketIds,
  invoiceAttachmentPlan,
  invoiceColumnRulesOf,
  invoiceEmailDocuments,
  mergesIntoInvoicePdf,
  isCustomerRateCon,
  SQUARE_INVOICED_CODE,
  isSquareInvoiced,
  SQUARE_INVOICED_MESSAGE,
  SquareInvoicedError,
  type InvoiceAttachmentPlan,
  type InvoiceAttachmentScope,
} from '../../../src/lib/invoiceDelivery'
import { invoiceBrandingFor } from '../../../src/lib/invoiceBranding'
import {
  carrierDocumentReason,
  carrierPayAmounts,
  carrierPayInText,
  customerChargeAmounts,
  type CarrierPayFlag,
} from '../../../src/lib/carrierPayGuard'
import { pdfText } from '../_shared/pdfText'
import { combineInvoicePacket, compressionNote, type PacketCompression } from './invoicePacket'
import { SHRINK_DEFAULTS, SHRINK_HARD, shrinkPdfImages } from '../_shared/pdfShrink'
import type {
  BillToParty,
  CustomerRecord,
  Division,
  LocationRecord,
  DocGateResult,
  InvoiceBillTo,
  InvoiceAdjustment,
  InvoiceLine,
  InvoiceRecord,
  LoadCarrierRecord,
  LoadChargeRecord,
  OrderRecord,
  OrderReference,
  ShipmentDocumentRecord,
  ShipmentLoad,
  ShipmentRecord,
  TmsSettings,
} from '../../../src/types/tms'
import {
  CUSTOMER_TABLE_NAME,
  LOCATION_TABLE_NAME,
  FACTORING_ITEM_TABLE_NAME,
  FROM_ADDRESS,
  IDX_CARRIERS_BY_SHIPMENT,
  IDX_CHARGES_BY_SHIPMENT,
  IDX_DOCUMENTS_BY_SHIPMENT,
  IDX_LOADS_BY_SHIPMENT,
  IDX_ORDERS_BY_SHIPMENT,
  INVOICE_TABLE_NAME,
  LOAD_CARRIER_TABLE_NAME,
  LOAD_CHARGE_TABLE_NAME,
  LOAD_FINANCIALS_TABLE_NAME,
  LOAD_TABLE_NAME,
  NULL_TYPE_VALUE,
  MAX_BATCH,
  MAX_EMAIL_ATTACHMENT_BYTES,
  ORDER_TABLE_NAME,
  SETTINGS_TABLE_NAME,
  SHIPMENT_DOCUMENT_TABLE_NAME,
  fileInvoiceDocument,
  fileSentInvoiceDocument,
  SHIPMENT_NOTICE_TABLE_NAME,
  SHIPMENT_TABLE_NAME,
  dynamo,
  getById,
  getDivision,
  getSettings,
  normalizeEmailList,
  CARRIED_OVER_MESSAGE,
  isCarriedOver,
  invoicePdfKey,
  nowIso,
  numberOrNull,
  putPdf,
  putTx,
  queryIndex,
  releaseGateDeps,
  s3Bytes,
  ses,
  signedDownload,
  transact,
  unsetCondition,
  updateTx,
  writeAudit,
  type Row,
} from './store'

import { commissionVoidWrites, runCommissionsAfter } from './commissions'
import { isWaitingOnOtr } from '../../../src/lib/factoredOpen'

const MAX_NOTE = 2000
/** The four prefixes an invoice may carry bytes from. Anything else is refused. */
const EMAILABLE_KEY_PREFIXES = ['invoices/', 'shipment-docs/', 'driver-docs/', 'rate-confirms/']

/** Every row one invoice needs, read once. */
interface OrderContext {
  order: OrderRecord
  shipment: ShipmentRecord
  orders: OrderRecord[]
  loads: ShipmentLoad[]
  loadCarriers: LoadCarrierRecord[]
  charges: LoadChargeRecord[]
  documents: ShipmentDocumentRecord[]
  customer: CustomerRecord | null
  division: Division | null
  /** The directory rows the stops point at, for the street and zip a booked stop does not carry. */
  locations: LocationRecord[]
  settings: TmsSettings
  /** The loads this order bills for, as the document gate counts them. */
  gateLoadIds: string[]
}

/**
 * An asset load's regular rate confirmation goes with its invoice (Ryne 2026-11-16), and the customer's tender attached to
 * the load from the intake e-mail (`Load.rateConfirmKey`) IS that rate confirmation even though no document row names it.
 * It joins the invoice's documents as the order's rate confirmation, unless a filed row already holds the same file.
 * A BCAT Rate Confirmation (rate-confirms/carrier/…) is never a tender (isOutsideRateConKey).
 */
export function withAssetTenders(
  documents: ShipmentDocumentRecord[],
  ctx: { order: OrderRecord; shipment: ShipmentRecord; loads: ShipmentLoad[]; loadCarriers: LoadCarrierRecord[] },
): ShipmentDocumentRecord[] {
  if (!isOwnFleetLoad(ctx.shipment as { revDivision?: string | null }, ctx.loadCarriers as unknown as { status?: string | null; kind?: string | null; carrierName?: string | null }[])) return documents
  const filedKeys = new Set(documents.map((doc) => doc.s3Key))
  const out = [...documents]
  for (const tender of assetRateConTenders(ctx.loads as unknown as { id: string; rateConfirmKey?: string | null }[])) {
    if (filedKeys.has(tender.key)) continue
    const load = ctx.loads.find((l) => l.id === tender.loadId) as unknown as { loadNumber?: string | null; updatedAt?: string | null } | undefined
    out.push({
      id: `tender:${tender.loadId}`,
      shipmentId: ctx.shipment.id,
      orderId: ctx.order.id,
      loadId: tender.loadId,
      loadCarrierId: null,
      type: 'RATE_CON',
      name: `RateCon-${load?.loadNumber ?? ctx.shipment.number ?? tender.loadId}.pdf`,
      s3Key: tender.key,
      contentType: 'application/pdf',
      sizeBytes: 0,
      source: 'UPLOAD',
      audience: 'CUSTOMER',
      status: 'ACTIVE',
      createdAt: load?.updatedAt ?? '',
      updatedAt: load?.updatedAt ?? '',
    } as unknown as ShipmentDocumentRecord)
  }
  return out
}

export async function readOrderContext(orderId: string): Promise<OrderContext> {
  const orderRow = await getById(ORDER_TABLE_NAME, orderId)
  if (!orderRow) throw new Error(`Order not found: ${orderId}`)
  const order = orderRow as unknown as OrderRecord

  const shipmentRow = await getById(SHIPMENT_TABLE_NAME, order.shipmentId)
  if (!shipmentRow) throw new Error(`Shipment not found: ${order.shipmentId}`)
  const shipment = shipmentRow as unknown as ShipmentRecord

  const [orderRows, loadRows, carrierRows, chargeRows, documentRows, customerRow, settings] = await Promise.all([
    queryIndex(ORDER_TABLE_NAME, IDX_ORDERS_BY_SHIPMENT, 'shipmentId', order.shipmentId),
    queryIndex(LOAD_TABLE_NAME, IDX_LOADS_BY_SHIPMENT, 'shipmentId', order.shipmentId),
    queryIndex(LOAD_CARRIER_TABLE_NAME, IDX_CARRIERS_BY_SHIPMENT, 'shipmentId', order.shipmentId),
    queryIndex(LOAD_CHARGE_TABLE_NAME, IDX_CHARGES_BY_SHIPMENT, 'shipmentId', order.shipmentId),
    queryIndex(SHIPMENT_DOCUMENT_TABLE_NAME, IDX_DOCUMENTS_BY_SHIPMENT, 'shipmentId', order.shipmentId),
    order.customerId ? getById(CUSTOMER_TABLE_NAME, order.customerId) : Promise.resolve(null),
    getSettings(),
  ])

  const orders = orderRows as unknown as OrderRecord[]
  const allLoads = loadRows as unknown as ShipmentLoad[]
  const gateIds = gateLoadIds(allLoads, orders, orderId)
  const loads = allLoads.filter((load) => gateIds.includes(load.id))
  const divisionKey = loads.find((load) => load.divisionKey)?.divisionKey ?? null
  const division = divisionKey ? ((await getDivision(divisionKey)) as unknown as Division | null) : null
  const locationRows = await Promise.all(
    invoiceStopLocationIds(loads).map((id) => getById(LOCATION_TABLE_NAME, id)),
  )

  const loadCarriers = carrierRows as unknown as LoadCarrierRecord[]
  return {
    order,
    shipment,
    orders,
    loads,
    loadCarriers,
    charges: chargeRows as unknown as LoadChargeRecord[],
    documents: withAssetTenders(documentRows as unknown as ShipmentDocumentRecord[], { order, shipment, loads, loadCarriers }),
    // Step AW: a FACTOR billing method is the factored flag, so the bill prints the factor's remit-to.
    // Brokered loads are never factored (Ryne 2026-11-16): the invoice bills as MANUAL with BCAT's own remit-to.
    customer: customerRow
      ? (isBrokerageRevDivision((shipment as unknown as Row).revDivision as string | null | undefined)
          ? ({ ...customerRow, billingMethod: 'MANUAL', factored: false } as unknown as CustomerRecord)
          : ({ ...customerRow, ...(customerRow.billingMethod === 'FACTOR' ? { factored: true } : {}) } as unknown as CustomerRecord))
      : null,
    division,
    locations: locationRows.filter((row): row is Row => row != null) as unknown as LocationRecord[],
    settings: settings as unknown as TmsSettings,
    gateLoadIds: gateIds,
  }
}

/**
 * Step R cutover. An order may legitimately carry no customer record — the board
 * shows it as unresolved and the operator links one when they find out who it is.
 * Invoicing is where that stops being acceptable: there is nobody to bill, no
 * billing address and no terms, and `readOrderContext` hands back a null customer
 * that the snapshot would quietly paper over with the typed text.
 *
 * Refused before the document gate and before the release gate, and never instead
 * of either — both still run on their own afterwards.
 */
export function assertCustomerResolved(context: OrderContext, what: string): void {
  if (isCustomerUnresolved(context.order)) {
    throw new Error(unresolvedCustomerMessage(context.order, what))
  }
}

function billToOf(customer: CustomerRecord | null, billToId: string | null): BillToParty | null {
  if (!customer) return null
  const parties = customer.billToParties ?? []
  if (billToId) return parties.find((party) => party.id === billToId) ?? null
  return parties.find((party) => party.isDefault) ?? null
}

/** The document gate as step E computes it, so generation refuses what READY_TO_INVOICE did. */
function docGateFor(context: OrderContext): DocGateResult {
  return evaluateDocGate({
    scope: 'CUSTOMER',
    legacyImported: context.shipment?.legacyImported === true,
    carShipper: isCarShipperLoad(context.shipment as { revDivision?: string | null } | null),
    revDivision: (context.shipment as { revDivision?: string | null } | null)?.revDivision ?? null,
    ownFleet: isOwnFleetLoad(
      context.shipment as { revDivision?: string | null } | null,
      context.loadCarriers as unknown as { status?: string | null; kind?: string | null }[],
    ),
    loadRateConKeys: (context.loads as unknown as { id: string; rateConfirmKey?: string | null }[])
      .filter((load) => context.gateLoadIds.includes(String(load.id)))
      .map((load) => load.rateConfirmKey ?? null),
    documents: context.documents,
    order: context.order,
    loadIds: context.gateLoadIds,
    // Same inputs as the shipment Lambda's gate (Load Review, the board, READY_TO_INVOICE), so invoicing can never refuse
    // what review passed: a file filed on the shipment itself counts for its only order, and the loads' extra doc types apply.
    soleOrder: context.orders.length === 1,
    extraDocTypes: loadExtraDocTypes(context.loads as unknown as { requiredDocTypes?: string[] | null }[]),
    loadCarriers: context.loadCarriers,
    customer: context.customer,
    settings: context.settings,
  })
}

/**
 * Ryne's release rule, re-run here from rows this Lambda read itself. The order
 * sitting at UNBILLED is not enough: a POD can be voided, a leg bounced or an
 * exception opened between READY_TO_INVOICE and the press of Generate, and the
 * invoice is the point of no return.
 */
async function releaseGateFor(context: OrderContext): Promise<ReleaseGateResult> {
  return evaluateReleaseGate(
    await loadReleaseGateInput(releaseGateDeps, {
      shipmentId: context.shipment.id,
      orderId: context.order.id,
      shipment: context.shipment as unknown as Row,
      order: context.order as unknown as Row,
      orders: context.orders as unknown as Row[],
      loads: context.loads as unknown as Row[],
      loadCarriers: context.loadCarriers as unknown as Row[],
      documents: context.documents as unknown as Row[],
      customer: (context.customer ?? null) as unknown as Row | null,
      settings: context.settings as unknown as Row,
    }),
  )
}

/** Only what the customer may see goes on their bill. */
function customerReferences(order: OrderRecord): OrderReference[] {
  return (order.references ?? []).filter((ref) => {
    const visibility = ref.visibility ?? 'ALL'
    return visibility === 'ALL' || visibility === 'CUSTOMER'
  })
}

/**
 * The Customer Ref belongs on the bill even when only the load carries it (a backfilled shipment, 14934): it is
 * added as a CUSTOMER_REF reference when the order has neither a PO nor a Customer Ref reference.
 */
function withCustomerRef(refs: OrderReference[], loads: Array<{ tmsId?: string | null }>): OrderReference[] {
  if (customerRefOf(refs)) return refs
  const fromLoad = customerRefOf(null, loads.map((l) => l.tmsId).find((v) => customerRefOf(null, v)) ?? null)
  if (!fromLoad) return refs
  return [...refs, { code: 'CUSTOMER_REF', label: 'Customer ref', value: fromLoad, level: 'ORDER', visibility: 'ALL' } as OrderReference]
}

interface Snapshot {
  invoice: InvoiceRecord
  context: OrderContext
  attachDocumentIds: string[]
}

export function buildSnapshot(
  context: OrderContext,
  args: { number: string; invoiceDate: string; dueAt: string | null; billToId: string | null; note: string | null; attachDocumentIds: string[] | null },
  caller: Caller,
  now: string,
): Snapshot {
  const { order, shipment, customer, division, settings } = context
  // An invoice names the party it is owed by; a snapshot without one is not an
  // invoice. Both callers refuse an unresolved order before they reach here, so this
  // is the narrowing that says so rather than a second rule.
  const customerId = order.customerId
  if (!customerId) throw new Error(unresolvedCustomerMessage(order, 'invoicing it'))
  const billTo = billToOf(customer, args.billToId)
  const termsDays = invoiceTermsDays(customer, billTo, settings)
  const dueAt = args.dueAt ?? dueDateFor(args.invoiceDate, termsDays)
  if (dueAt < args.invoiceDate) throw new Error('The due date cannot be before the invoice date')

  const { lines, subtotalCents } = invoiceLinesFor(context.charges, order.id)
  const remitTo = remitToFor(division, customer, settings)
  const billToSnapshot: InvoiceBillTo = billTo
    ? { name: billTo.name, address: billTo.address ?? null, email: billTo.email ?? null }
    : {
        name: customer?.name ?? order.customerName ?? '',
        address: customer?.billingAddress ?? null,
        email: customer?.billingEmail ?? null,
      }

  // Only what the customer may see, in packet order: invoice, rate con, POD, scale
  // tickets, lumper receipts, other. An explicit list is filtered the same way.
  const attachDocumentIds = customerPacketIds(
    context.documents,
    args.attachDocumentIds
      ?? defaultInvoiceAttachments(context.documents, { id: order.id, loadIds: context.gateLoadIds }, customer, settings),
  )

  const invoice: InvoiceRecord = {
    id: args.number,
    number: args.number,
    orderId: order.id,
    shipmentId: order.shipmentId,
    shipmentNumber: shipment.number,
    customerId,
    customerName: customer?.name ?? order.customerName ?? null,
    billToId: billTo?.id ?? null,
    billTo: billToSnapshot,
    divisionKey: division?.key ?? null,
    status: 'ISSUED',
    invoiceDate: args.invoiceDate,
    issuedAt: now,
    issuedBy: caller.email,
    dueAt,
    termsDays,
    termsText: settings.invoiceTerms?.trim() || `Net ${termsDays}`,
    invoiceMonth: args.invoiceDate.slice(0, 7),
    lines,
    references: withCustomerRef(customerReferences(order), context.loads as unknown as Array<{ tmsId?: string | null }>),
    subtotalCents,
    totalCents: subtotalCents,
    paidCents: 0,
    writtenOffCents: 0,
    balanceCents: subtotalCents,
    arOpen: 'OPEN',
    remitTo,
    factored: customer?.factored === true,
    attachDocumentIds,
    sentCount: 0,
    note: args.note,
    createdBy: caller.email,
    updatedBy: caller.email,
    version: 1,
  }
  return { invoice, context, attachDocumentIds }
}

export async function previewInvoice(input: Row, caller: Caller): Promise<Row> {
  const orderId = assertString(input.orderId, 'orderId')
  const invoiceDate = optionalString(input.invoiceDate, 10) ?? nowIso().slice(0, 10)
  const billToId = optionalString(input.billToId, 64)

  const context = await readOrderContext(orderId)
  assertNotSquareInvoiced(context.shipment, 'invoicing it')
  assertCustomerResolved(context, 'invoicing it')
  const gate = docGateFor(context)
  const releaseGate = await releaseGateFor(context)
  const readiness = invoiceReadiness({
    order: context.order,
    shipment: context.shipment,
    customer: context.customer,
    settings: context.settings,
    charges: context.charges,
    gate,
  })
  const { invoice, attachDocumentIds } = buildSnapshot(
    context,
    { number: 'PREVIEW', invoiceDate, dueAt: null, billToId, note: null, attachDocumentIds: null },
    caller,
    nowIso(),
  )
  const to = billingRecipients(context.customer, invoice.billToId)
  const cc = invoiceCcRecipients(context.customer).filter((email) => !to.includes(email))

  return {
    readiness,
    releaseGate,
    gate,
    snapshot: invoice as unknown as Row,
    recipients: { to, cc },
    attachments: invoiceEmailDocuments(context.documents, attachmentScopeOf({ ...invoice, attachDocumentIds }, context))
      .map((doc) => ({ id: doc.id, type: doc.type, name: doc.name, sizeBytes: doc.sizeBytes })),
  }
}

/**
 * Issue one bill.
 *
 * The transaction is the whole of the state change: the Invoice row (guarded by
 * `attribute_not_exists(id)`, so two generations racing on the same number cannot both
 * land), the order moved to UNPAID and conditioned on still being UNBILLED with no
 * invoice, and a freeze on every one of the order's loads. Either all of that is true
 * afterwards or none of it is.
 */
/**
 * The invoice number is the shipment's PRO # (as Aljex did). A second billable order on the same
 * shipment takes a letter (20027-B, 20027-C); a number already used — an imported Aljex invoice, a
 * voided one, or a replacement after a credit memo — takes the next free numeric suffix (20027-2,
 * 20027-3). The Invoice id IS the number, so the put's not-exists condition still guards a race.
 */
export async function proInvoiceNumber(context: Pick<OrderContext, 'order' | 'orders' | 'shipment'>): Promise<string> {
  const pro = String(context.shipment.number ?? '').trim()
  if (!pro) throw new Error('This shipment has no PRO number to invoice under')
  const orders = [...context.orders].sort((a, b) => `${a.createdAt ?? ''}|${a.id}`.localeCompare(`${b.createdAt ?? ''}|${b.id}`))
  const index = Math.max(0, orders.findIndex((o) => o.id === context.order.id))
  const base = index === 0 ? pro : `${pro}-${String.fromCharCode(65 + Math.min(index, 25))}`
  if (!(await getById(INVOICE_TABLE_NAME, base))) return base
  for (let n = 2; n < 100; n++) {
    const candidate = `${base}-${n}`
    if (!(await getById(INVOICE_TABLE_NAME, candidate))) return candidate
  }
  throw new Error(`Every invoice number for PRO ${pro} up to ${base}-99 is taken`)
}

/**
 * `external` is only ever set by markInvoiced: an invoice whose bill goes out somewhere else (Square, for
 * CAR_SHIPPING). That path may issue the AR invoice for a Square-invoiced shipment, and for one it
 * renders no standard-template PDF, because the standard template is never what the customer receives.
 */
export async function generateInvoice(input: Row, caller: Caller, opts: { external?: boolean } = {}): Promise<Row> {
  const orderId = assertString(input.orderId, 'orderId')
  const invoiceDate = optionalString(input.invoiceDate, 10) ?? nowIso().slice(0, 10)
  const dueAt = optionalString(input.dueAt, 10)
  const billToId = optionalString(input.billToId, 64)
  const note = optionalString(input.note, MAX_NOTE)
  const attachDocumentIds = input.attachDocumentIds == null
    ? null
    : assertArrayOf<string>(input.attachDocumentIds, 'attachDocumentIds', (item, index) =>
        assertString(item, `attachDocumentIds[${index}]`), 20)

  const context = await readOrderContext(orderId)
  if (!opts.external) assertNotSquareInvoiced(context.shipment, 'invoicing it')
  assertNotOnInvoiceHold(context.shipment, 'invoicing it')
  const skipPdf = opts.external === true && isSquareInvoiced(context.shipment)
  assertCustomerResolved(context, 'invoicing it')
  const gate = docGateFor(context)
  // Ryne 2026-11-16: moving to billing always makes the invoice. Load Review is the paperwork gate (the same shared checks),
  // so an order it released is never refused here for a document: the POD and rate con travel with the e-mail or the OTR
  // submission, not with the making of the bill. An order that never went through review still meets the document gate.
  const reviewReleased = typeof context.order.readyToInvoiceAt === 'string' && context.order.readyToInvoiceAt !== ''
  const readiness = invoiceReadiness({
    order: context.order,
    shipment: context.shipment,
    customer: context.customer,
    settings: context.settings,
    charges: context.charges,
    gate: reviewReleased ? null : gate,
  })
  // Which rung the order is on, and whether its money adds up, first — those are
  // about this bill. Then the release gate, which is about the shipment and is the
  // rule nothing may pass: the order sitting at UNBILLED is not enough, because a
  // POD can be voided or a leg bounced between READY_TO_INVOICE and this press.
  if (!readiness.ready) throw new Error(readiness.reasons.join(' '))
  const releaseGate = await releaseGateFor(context)
  const gateMissing = reviewReleased ? releaseGate.missing.filter((r) => r.code !== 'DOC_MISSING') : releaseGate.missing
  if (gateMissing.length > 0) throw releaseGateError(gateMissing)

  if (attachDocumentIds) {
    for (const id of attachDocumentIds) {
      const doc = context.documents.find((row) => row.id === id)
      if (!doc) throw new Error(`Document ${id} does not belong to this shipment`)
      if (doc.status === 'VOID') throw new Error(`${doc.name} is void and cannot be attached`)
      if (doc.audience === 'INTERNAL') throw new Error(`${doc.name} is internal and cannot be sent to a customer`)
      if (!canEmailTo(doc, 'CUSTOMER')) {
        throw new Error(`${doc.name} is not customer-visible (audience ${doc.audience}, review ${doc.reviewStatus ?? 'n/a'}) and cannot be attached`)
      }
    }
  }


  const now = nowIso()
  // Rendered before a number is taken: a renderer that throws must not burn one.
  const dryRun = buildSnapshot(context, { number: 'DRAFT', invoiceDate, dueAt, billToId, note, attachDocumentIds }, caller, now)
  if (!skipPdf) {
    await buildInvoicePdf(invoiceData({
      invoice: dryRun.invoice,
      bundle: { shipment: context.shipment, loads: context.loads, orders: context.orders, loadCarriers: context.loadCarriers, locations: context.locations },
      customer: context.customer,
      division: context.division,
      settings: context.settings,
    }))
  }

  const number = await proInvoiceNumber(context)
  const { invoice } = buildSnapshot(context, { number, invoiceDate, dueAt, billToId, note, attachDocumentIds }, caller, now)

  const writes: TransactWriteItem[] = [
    putTx(INVOICE_TABLE_NAME, { ...(invoice as unknown as Row), __typename: 'Invoice', createdAt: now, updatedAt: now }),
    updateTx(
      ORDER_TABLE_NAME,
      orderId,
      {
        arStatus: 'UNPAID',
        arStatusChangedAt: now,
        invoiceId: invoice.id,
        invoiceNumber: invoice.number,
        invoicedAt: now,
        arBalanceCents: invoice.totalCents,
        updatedAt: now,
        updatedBy: caller.email,
        version: (context.order.version ?? 1) + 1,
      },
      {
        // A fresh bill never inherits the previous one's factoring link.
        remove: ['factoringItemId'],
        // Somebody else invoicing, voiding or moving this order between the read and
        // the write loses here rather than double-billing the customer.
        condition: `arStatus = :unbilled AND ${unsetCondition('invoiceId')}`,
        extraValues: { ':unbilled': { S: 'UNBILLED' }, ':nullType': NULL_TYPE_VALUE },
      },
    ),
  ]
  for (const load of context.loads) {
    writes.push(
      updateTx(
        LOAD_FINANCIALS_TABLE_NAME,
        load.id,
        { frozenAt: now, frozenBy: caller.email, updatedAt: now, updatedBy: caller.email },
        { condition: 'attribute_exists(id)' },
      ),
    )
  }

  await transact(writes, 'invoice')
  await writeAudit('Invoice', invoice.id, 'GENERATE_INVOICE', caller, {
    orderId,
    shipmentId: invoice.shipmentId,
    totalCents: invoice.totalCents,
    dueAt: invoice.dueAt,
  })

  // Step I. The money is frozen by the transaction above, which is the first
  // moment a commission can be computed on a number that will not move again.
  // Best-effort like the PDF below: a run that fails is fixed by the next one.
  await runCommissionsAfter(invoice.id, caller, 'RUN')

  // A Square-invoiced shipment's bill is the Square invoice: no standard-template PDF is rendered or filed for it.
  if (skipPdf) return { invoice: invoice as unknown as Row, gate, documentFiled: true }
  const stored = await storePdf(invoice, context, caller)
  // `documentFiled: false` tells the screen the invoice is issued but its shipment document did not file; re-rendering the PDF files it.
  const { documentFiled, ...issued } = stored
  return { invoice: issued as unknown as Row, gate, documentFiled: documentFiled !== false }
}

/**
 * Move orders from Ready to invoice to Invoiced without e-mailing anyone (Ryne 2026-11-27: AUTO SHIPPER loads are
 * billed in Square, so the standard invoice is refused for them and they could not leave Ready to invoice).
 *
 * It makes the normal AR invoice (PRO number, customer charges, terms, AR under the customer) exactly as
 * GENERATE_INVOICE does, then stamps it as sent by hand with a note naming where the real bill went out. It never
 * e-mails, never queues anything for OTR, and a factored order is refused (its next step is Factor). One order at a
 * time, so a refusal stands alone; an order that already has an invoice is skipped, never billed twice (the
 * generation's own conditional write backs that up when two presses race).
 */
export async function markInvoiced(input: Row, caller: Caller): Promise<Row> {
  const orderIds = assertArrayOf<string>(input.orderIds, 'orderIds', (item, index) =>
    assertString(item, `orderIds[${index}]`), MAX_BATCH)
  const reference = optionalString(input.reference, 80)
  const note = optionalString(input.note, MAX_NOTE)
  const invoiceDate = optionalString(input.invoiceDate, 10)

  const results: Row[] = []
  const seen = new Set<string>()
  for (const orderId of orderIds) {
    if (seen.has(orderId)) continue
    seen.add(orderId)
    try {
      const order = await getById(ORDER_TABLE_NAME, orderId)
      if (!order) { results.push({ orderId, error: 'Order not found' }); continue }
      if (order.invoiceId || order.arStatus !== 'UNBILLED') {
        results.push({ orderId, error: order.invoiceNumber ? `Already invoiced (invoice ${String(order.invoiceNumber)})` : 'Not waiting to be invoiced' })
        continue
      }
      const context = await readOrderContext(orderId)
      const revDivision = (context.shipment as unknown as { revDivision?: string | null }).revDivision ?? null
      if (invoiceIsFactored({}, context.customer, revDivision)) {
        results.push({ orderId, error: 'This customer is factored: send it to the factor instead of marking it invoiced' })
        continue
      }
      const done = await generateInvoice({ orderId, ...(invoiceDate ? { invoiceDate } : {}) }, caller, { external: true })
      const invoice = done.invoice as unknown as InvoiceRecord
      const how = `Invoiced outside the standard e-mail${reference ? ` (${reference})` : ''}`
      const markedNote = note ? `${how}: ${note}` : how
      const now = nowIso()
      await transact(
        [updateTx(INVOICE_TABLE_NAME, invoice.id, {
          markedSentAt: now,
          markedSentBy: caller.email,
          markedSentNote: markedNote.slice(0, MAX_NOTE),
          updatedAt: now,
          updatedBy: caller.email,
          version: (invoice.version ?? 1) + 1,
        })],
        'invoice mark invoiced',
      )
      await writeAudit('Invoice', invoice.id, 'MARK_INVOICED', caller, {
        orderId,
        shipmentId: invoice.shipmentId,
        totalCents: invoice.totalCents,
        reference: reference ?? null,
        note: note ?? null,
        emailed: false,
      })
      results.push({ orderId, invoiceId: invoice.id, number: invoice.number, totalCents: invoice.totalCents })
    } catch (err) {
      const refused = releaseGateOf(err)
      results.push({
        orderId,
        error: err instanceof Error ? err.message : String(err),
        ...(refused ? { releaseGate: refused } : {}),
      })
    }
  }
  return { results }
}

/**
 * What the stored PDF was rendered from: the number printed on it and the money on it. A send
 * re-renders when this no longer matches the invoice, so a renumbered invoice (20027 still
 * carried the INV-000001 PDF) or one whose lines changed never goes out with the old document.
 */
export function invoicePdfFingerprint(invoice: Pick<InvoiceRecord, 'number' | 'totalCents' | 'lines'> & { revision?: number | null; factored?: boolean | null }): string {
  const lines = (invoice.lines ?? []).map((l) => `${l.code}:${l.amountCents}`).join(',')
  // A factored invoice prints the factor's stamp (Ryne 2026-11-18): switching an invoice to or from FACTOR makes its stored PDF stale.
  // The suffix only exists for a factored invoice, so every other invoice keeps the fingerprint it was rendered with.
  return `${invoice.number}|${invoice.totalCents ?? 0}|${invoice.revision ?? 1}|${lines}${invoice.factored === true ? '|factored' : ''}`
}

/**
 * True when the stored PDF is not the document this invoice should send: none stored, the key
 * names another number (renumbered), or it was rendered from different numbers/lines. Invoices
 * rendered before fingerprints existed are judged by the key alone.
 */
export function invoicePdfIsStale(invoice: InvoiceRecord & { pdfFingerprint?: string | null; revision?: number | null }, factored?: boolean): boolean {
  if (!invoice.pdfKey || !invoice.pdfVersion) return true
  if (invoice.pdfKey !== invoicePdfKey(invoice.customerId, invoice.number, invoice.pdfVersion)) return true
  if (invoice.pdfFingerprint && invoice.pdfFingerprint !== invoicePdfFingerprint(factored === undefined ? invoice : { ...invoice, factored })) return true
  return false
}

/**
 * The factored state the PDF is rendered with (invoiceIsFactored, the rule invoiceData prints from), not only the invoice's raw flag:
 * an invoice that never set `factored` for a customer billed by FACTOR prints the stamp, so its fingerprint must say so too.
 */
function contextFactored(invoice: InvoiceRecord, context: OrderContext): boolean {
  const revDivision = (context.shipment as unknown as { revDivision?: string | null } | null | undefined)?.revDivision ?? null
  return invoiceIsFactored(invoice, context.customer, revDivision)
}

/** Re-render before a send or preview when the stored PDF is stale; otherwise hand the invoice back untouched. */
async function freshPdfInvoice(invoice: InvoiceRecord, context: OrderContext, caller: Caller): Promise<InvoiceRecord> {
  if (!invoicePdfIsStale(invoice, contextFactored(invoice, context))) return invoice
  const { documentFiled: _filed, ...stored } = await storePdf(invoice, context, caller)
  if (!stored.pdfKey) throw new Error('The invoice PDF is out of date and could not be re-rendered; try again')
  console.log('[tms-finance-actions] re-rendered stale invoice PDF', invoice.id, invoice.pdfKey, '->', stored.pdfKey)
  return stored as InvoiceRecord
}

/** Render the snapshot and put the bytes. A failure here leaves `pdfKey` null and says so. */
async function storePdf(invoice: InvoiceRecord, context: OrderContext, caller: Caller): Promise<InvoiceRecord & { documentFiled?: boolean }> {
  const version = (invoice.pdfVersion ?? 0) + 1
  const key = invoicePdfKey(invoice.customerId, invoice.number, version)
  try {
    const bytes = await buildInvoicePdf(invoiceData({
      invoice,
      bundle: { shipment: context.shipment, loads: context.loads, orders: context.orders, loadCarriers: context.loadCarriers, locations: context.locations },
      customer: context.customer,
      division: context.division,
      settings: context.settings,
    }))
    await putPdf(key, bytes)
    const now = nowIso()
    await transact(
      [updateTx(INVOICE_TABLE_NAME, invoice.id, {
        pdfKey: key,
        pdfSizeBytes: bytes.byteLength,
        pdfVersion: version,
        pdfFingerprint: invoicePdfFingerprint({ ...invoice, factored: contextFactored(invoice, context) }),
        updatedAt: now,
        updatedBy: caller.email,
      })],
      'invoice pdf',
    )
    // The invoice shows on its shipment as a document the moment its PDF exists (and again, as the next version, when it is re-rendered).
    const documentFiled = await fileInvoiceDocument({ shipmentId: invoice.shipmentId, invoiceId: invoice.id, orderId: invoice.orderId, number: invoice.number, s3Key: key, sizeBytes: bytes.byteLength })
    return { ...invoice, pdfKey: key, pdfSizeBytes: bytes.byteLength, pdfVersion: version, pdfFingerprint: invoicePdfFingerprint({ ...invoice, factored: contextFactored(invoice, context) }), documentFiled } as InvoiceRecord & { documentFiled?: boolean }
  } catch (err) {
    console.error('[tms-finance-actions] invoice PDF failed', invoice.id, String(err))
    return { ...invoice, pdfKey: null, pdfSizeBytes: null, pdfVersion: null }
  }
}

/**
 * REVISE_INVOICE — save edits INTO the existing invoice (never a second invoice): the lines are
 * re-read from the shipment's current customer charges, the hand adjustments (credits/debits,
 * each with a reason) replace the previous set, totals and balance are recomputed and the PDF
 * re-rendered. A sent invoice becomes 'Rev N'; an unsent draft keeps its revision. Refused once
 * money is applied (use a credit memo) or once a factored invoice is with OTR.
 */
export async function reviseInvoice(input: Row, caller: Caller): Promise<Row> {
  const invoiceId = assertString(input.invoiceId, 'invoiceId')
  const reason = optionalString(input.reason, MAX_NOTE)
  const row = await getById(INVOICE_TABLE_NAME, invoiceId)
  if (!row) throw new Error(`Invoice not found: ${invoiceId}`)
  const invoice = row as unknown as InvoiceRecord
  if (invoice.status === 'VOID') throw new Error('That invoice is void')
  if (isCarriedOver(row)) throw new Error(CARRIED_OVER_MESSAGE)
  if ((invoice.paidCents ?? 0) > 0 || (invoice.writtenOffCents ?? 0) > 0) {
    throw new Error('Money has been applied to this invoice; issue a credit memo and a replacement invoice instead of revising it')
  }
  if (invoice.factoringItemId) {
    const item = await getById(FACTORING_ITEM_TABLE_NAME, invoice.factoringItemId)
    if (item?.otrInvoiceId) throw new Error('This invoice is already with OTR; change it from the factoring queue')
  }
  const rawAdjustments = Array.isArray(input.adjustments) ? input.adjustments : []
  const now = nowIso()
  const adjustments: InvoiceAdjustment[] = rawAdjustments.map((raw, i) => {
    const a = raw as Row
    const kind = a.kind === 'CREDIT' || a.kind === 'DEBIT' ? a.kind : null
    const amountCents = typeof a.amountCents === 'number' && Number.isInteger(a.amountCents) && a.amountCents > 0 ? a.amountCents : null
    const description = optionalString(a.description, 200)
    const why = optionalString(a.reason, MAX_NOTE)
    if (!kind || !amountCents || !description || !why) throw new Error(`Adjustment ${i + 1} needs CREDIT or DEBIT, a positive amount, a description and a reason`)
    return { kind, amountCents, description, reason: why, by: optionalString(a.by, 200) ?? caller.email, at: optionalString(a.at, 40) ?? now }
  })

  const context = await readOrderContext(invoice.orderId)
  assertNotSquareInvoiced(context.shipment, 'revising its invoice')
  const { lines: chargeLines, subtotalCents } = invoiceLinesFor(context.charges, invoice.orderId)
  const adjustmentLines: InvoiceLine[] = adjustments.map((a, i) => {
    const signed = a.kind === 'CREDIT' ? -a.amountCents : a.amountCents
    return { chargeId: `adj-${i + 1}`, code: 'ADJUSTMENT', label: `${a.kind === 'CREDIT' ? 'Credit' : 'Debit'}: ${a.description}`, rateCents: signed, count: 1, amountCents: signed }
  })
  const totalCents = subtotalCents + adjustmentLines.reduce((sum, l) => sum + l.amountCents, 0)
  if (totalCents <= 0) throw new Error('The revised invoice total must be more than zero')
  const sent = Boolean(invoice.sentAt || invoice.markedSentAt || (invoice.sentCount ?? 0) > 0)
  const revision = sent ? (invoice.revision ?? 1) + 1 : (invoice.revision ?? 1)

  await transact([
    updateTx(INVOICE_TABLE_NAME, invoiceId, {
      lines: [...chargeLines, ...adjustmentLines] as unknown as Row[],
      adjustments: adjustments as unknown as Row[],
      subtotalCents,
      totalCents,
      balanceCents: totalCents,
      revision,
      updatedAt: now,
      updatedBy: caller.email,
      version: (invoice.version ?? 1) + 1,
    }, { condition: 'paidCents = :zero AND writtenOffCents = :zero', extraValues: { ':zero': { N: '0' } } }),
    updateTx(ORDER_TABLE_NAME, invoice.orderId, { arBalanceCents: totalCents, updatedAt: now, updatedBy: caller.email }),
  ], 'invoice revise')

  const fresh = (await getById(INVOICE_TABLE_NAME, invoiceId)) as unknown as InvoiceRecord
  const { documentFiled, ...stored } = await storePdf(fresh, context, caller)
  await writeAudit('Invoice', invoiceId, 'REVISE_INVOICE', caller, {
    reason, revision, before: { totalCents: invoice.totalCents, revision: invoice.revision ?? 1 }, after: { totalCents, revision }, adjustments,
  })
  return { invoice: stored as unknown as Row, documentFiled: documentFiled !== false, revision }
}

/**
 * Re-render after something the PDF prints changed (CHANGE_INVOICE_CUSTOMER: the bill-to). Best effort like
 * every issue path: a failure leaves the invoice as written with no current PDF, repaired by Regenerate PDF.
 */
export async function rerenderInvoicePdf(invoiceId: string, caller: Caller): Promise<Row> {
  const row = await getById(INVOICE_TABLE_NAME, invoiceId)
  if (!row) throw new Error(`Invoice not found: ${invoiceId}`)
  const invoice = row as unknown as InvoiceRecord
  const context = await readOrderContext(invoice.orderId)
  const { documentFiled: _filed, ...stored } = await storePdf(invoice, context, caller)
  return stored as unknown as Row
}

export async function renderInvoicePdf(input: Row, caller: Caller): Promise<Row> {
  const invoiceId = assertString(input.invoiceId, 'invoiceId')
  const row = await getById(INVOICE_TABLE_NAME, invoiceId)
  if (!row) throw new Error(`Invoice not found: ${invoiceId}`)
  // A void invoice keeps the document the customer actually received; re-rendering
  // would repoint `pdfKey` at a file nobody was ever sent.
  if (row.status === 'VOID') throw new Error('That invoice is void; its PDF is the record of what was sent')
  const invoice = row as unknown as InvoiceRecord
  const context = await readOrderContext(invoice.orderId)
  assertNotSquareInvoiced(context.shipment, 're-rendering its invoice')
  const { documentFiled, ...stored } = await storePdf(invoice, context, caller)
  if (!stored.pdfKey) throw new Error('The invoice PDF could not be rendered; try again')
  return { invoice: stored as unknown as Row, documentFiled: documentFiled !== false }
}

/**
 * One invoice per order, in sequence.
 *
 * Never one transaction across orders: forty orders would blow the item limit, and a
 * single bad row would refuse the other thirty-nine. Each result stands alone — and
 * each runs the release gate on its own, so a batch is not a way around it. An order
 * the gate refused carries its reasons back, not only the sentence.
 */
export async function batchGenerate(input: Row, caller: Caller): Promise<Row> {
  const orderIds = assertArrayOf<string>(input.orderIds, 'orderIds', (item, index) =>
    assertString(item, `orderIds[${index}]`), MAX_BATCH)
  const invoiceDate = optionalString(input.invoiceDate, 10)

  const results: Row[] = []
  const skipped: Row[] = []
  for (const orderId of orderIds) {
    try {
      const done = await generateInvoice({ orderId, ...(invoiceDate ? { invoiceDate } : {}) }, caller)
      const invoice = done.invoice as unknown as InvoiceRecord
      results.push({ orderId, invoiceId: invoice.id, number: invoice.number, totalCents: invoice.totalCents })
    } catch (err) {
      if (err instanceof SquareInvoicedError) {
        skipped.push({ orderId, code: SQUARE_INVOICED_CODE, reason: SQUARE_INVOICED_MESSAGE })
        continue
      }
      const refused = releaseGateOf(err)
      results.push({
        orderId,
        error: err instanceof Error ? err.message : String(err),
        ...(refused ? { releaseGate: refused } : {}),
      })
    }
  }
  return { results, skipped }
}

// ── sending ─────────────────────────────────────────────────────────────────

/** `Invoice 20027 FR-113188-3.pdf`: what the customer sees attached (the stored key keeps its version). */
function attachmentNameOf(invoice: InvoiceRecord): string {
  return invoiceAttachmentName(invoice.shipmentNumber || invoice.number, invoicePoNumber(invoice.references))
}

/** Who the invoice's documents are for: its order, its loads, and whether it bills as Ivan Cartage. */
function attachmentScopeOf(invoice: InvoiceRecord, context: Pick<OrderContext, 'shipment' | 'gateLoadIds'>): InvoiceAttachmentScope {
  return {
    attachIds: invoice.attachDocumentIds ?? [],
    orderId: invoice.orderId,
    loadIds: context.gateLoadIds,
    ivan: invoiceBrandingFor(context.shipment?.revDivision, context.shipment?.revSubdivision).key === 'IVAN',
  }
}

/** The documents one send carries: the rule, minus anything the sender took out of this e-mail. */
function sendDocuments(documents: ShipmentDocumentRecord[], scope: InvoiceAttachmentScope, exclude: readonly string[]): ShipmentDocumentRecord[] {
  const out = new Set(exclude)
  return invoiceEmailDocuments(documents, scope).filter((doc) => !out.has(doc.id))
}

export class CarrierPayBlockedError extends Error {
  readonly code = 'CARRIER_PAY_BLOCKED'
  constructor(readonly flags: CarrierPayFlag[]) {
    super(`CARRIER_PAY_BLOCKED: ${flags.map((f) => `${f.name} — ${f.reason}`).join('; ')}. Remove ${flags.length === 1 ? 'that file' : 'those files'} from this e-mail before sending.`)
    this.name = 'CarrierPayBlockedError'
  }
}

/**
 * Ryne's hard rule: no attachment on a customer e-mail may show carrier pay. Check 1 (type /
 * origin) always applies and cannot be overridden. Check 2 (the file's text holds the carrier pay
 * amount or carrier-pay wording) applies to BCAT Logistics / brokerage invoices; a flag there
 * blocks the send unless an admin overrides with a reason.
 */
export function carrierPayFlags(
  files: { documentId: string | null; name: string; bytes: Uint8Array; contentType: string; doc: ShipmentDocumentRecord | null }[],
  scope: InvoiceAttachmentScope,
  context: Pick<OrderContext, 'charges'>,
): { hard: CarrierPayFlag[]; content: CarrierPayFlag[] } {
  const hard: CarrierPayFlag[] = []
  const content: CarrierPayFlag[] = []
  const carrierAmounts = carrierPayAmounts(context.charges, scope.loadIds)
  const customerAmounts = customerChargeAmounts(context.charges)
  for (const file of files) {
    if (file.doc) {
      const reason = carrierDocumentReason(file.doc, scope.ivan && isCustomerRateCon(file.doc))
      if (reason) { hard.push({ documentId: file.documentId, name: file.name, reason }); continue }
    }
    // Our own invoice PDF carries no cost by construction (invoiceData reads the customer side only).
    if (!file.doc || scope.ivan) continue
    if (!/pdf/i.test(file.contentType)) continue
    const found = carrierPayInText(pdfText(file.bytes), carrierAmounts, customerAmounts)
    if (found) content.push({ documentId: file.documentId, name: file.name, reason: `Carrier pay detected: ${found}` })
  }
  return { hard, content }
}

/** A packet bigger than this is built from lighter copies of its POD pictures (an e-mail carries at most 10 MB). */
const PACKET_SHRINK_ABOVE_BYTES = 8 * 1024 * 1024

/** Where a combined invoice + POD packet is kept when it has to be handed back as a download (or previewed). */
function packetKey(invoice: InvoiceRecord): string {
  return `invoices/packets/${invoice.id}/${Date.now()}.pdf`
}

interface SendFiles {
  /** What the e-mail carries: the invoice PDF with its POD pages, then every other document. */
  attachments: EmailAttachment[]
  /** Every SOURCE file, one by one, for the carrier-pay guard (the PODs are scanned as filed, before merging). */
  files: Parameters<typeof carrierPayFlags>[0]
  /** Pages each part put into the invoice PDF; empty when there was no invoice PDF to merge into. */
  packetPages: { name: string; pages: number }[]
  /** PODs whose pictures were made lighter in the packet because it would not fit one e-mail (the POD kept in the shipment is untouched). */
  compressed?: PacketCompression[]
}

/**
 * Read every file one send carries and build the e-mail's attachments: the invoice PDF and
 * every POD merged into ONE PDF (Ryne, 2026-11-12), the BOL / Ivan customer rate con /
 * anything else picked as their own files. A POD that cannot be merged refuses the send
 * (PodMergeError) rather than going out without it.
 */
async function attachmentsFor(invoice: InvoiceRecord, docs: ShipmentDocumentRecord[]): Promise<SendFiles> {
  const keys: { name: string; contentType: string; key: string; doc: ShipmentDocumentRecord | null }[] = []
  if (invoice.pdfKey) {
    keys.push({
      name: attachmentNameOf(invoice),
      contentType: 'application/pdf',
      key: invoice.pdfKey,
      doc: null,
    })
  }
  // Re-checked at SEND time, not only at issue: a document voided, retyped or made
  // INTERNAL after the invoice was raised must not go out with a resend. The POD always
  // goes; a rate con only as invoiceEmailDocuments allows (Ivan, the customer's own).
  for (const doc of docs) {
    if (!doc.s3Key) continue
    keys.push({ name: doc.name, contentType: doc.contentType ?? 'application/pdf', key: doc.s3Key, doc })
  }
  for (const entry of keys) {
    if (!EMAILABLE_KEY_PREFIXES.some((prefix) => entry.key.startsWith(prefix))) {
      throw new Error(`${entry.name} is not stored somewhere an invoice may send from`)
    }
  }

  const files: SendFiles['files'] = []
  for (const entry of keys) {
    const { bytes, contentType } = await s3Bytes(entry.key)
    files.push({ documentId: entry.doc?.id ?? null, name: entry.name, bytes, contentType: entry.contentType || contentType, doc: entry.doc })
  }

  const invoiceFile = files.find((file) => !file.doc)
  const merged = invoiceFile ? files.filter((file) => file.doc && mergesIntoInvoicePdf(file.doc, true)) : []
  const attachments: EmailAttachment[] = []
  let packetPages: SendFiles['packetPages'] = []
  let compressed: PacketCompression[] | undefined
  if (invoiceFile) {
    // The files that ride beside the packet use part of the e-mail's room; the packet is lightened only when it would not fit.
    const beside = files.filter((file) => file !== invoiceFile && !merged.includes(file)).reduce((sum, file) => sum + file.bytes.byteLength, 0)
    const shrinkAbove = Math.min(PACKET_SHRINK_ABOVE_BYTES, MAX_EMAIL_ATTACHMENT_BYTES - beside - 256 * 1024)
    const packet = await combineInvoicePacket(invoiceFile, merged, { shrinkAbove })
    packetPages = packet.pages
    compressed = packet.compressed
    attachments.push({ filename: invoiceFile.name, contentType: 'application/pdf', bytes: packet.bytes })
  }
  for (const file of files) {
    if (file === invoiceFile || merged.includes(file)) continue
    attachments.push({ filename: file.name, contentType: file.contentType, bytes: file.bytes })
  }
  const total = attachments.reduce((sum, a) => sum + a.bytes.byteLength, 0)
  if (total > MAX_EMAIL_ATTACHMENT_BYTES) {
    const mb = Math.round((total / (1024 * 1024)) * 10) / 10
    throw new Error(
      `Those attachments come to ${mb} MB; one e-mail carries at most ${MAX_EMAIL_ATTACHMENT_BYTES / (1024 * 1024)} MB — send fewer`,
    )
  }
  return { attachments, files, packetPages, ...(compressed?.length ? { compressed } : {}) }
}

/**
 * The review's plan with the PODs' sizes as the send will carry them: when the packet is over the point where the send lightens its
 * POD pictures, the same lightening is worked out here (never stored), so "tooBig" and the byte counts match what the send does and the
 * review can say "POD compressed from 22.8 MB to 0.4 MB for e-mail".
 */
async function lightenedPlan(plan: InvoiceAttachmentPlan, docs: readonly ShipmentDocumentRecord[]): Promise<{ plan: InvoiceAttachmentPlan; note: string | null }> {
  if (plan.totalBytes <= PACKET_SHRINK_ABOVE_BYTES) return { plan, note: null }
  const candidates = docs
    .filter((doc) => doc.type === 'POD' && /pdf/i.test(doc.contentType ?? 'application/pdf') && !!doc.s3Key && (doc.sizeBytes ?? 0) >= 1_000_000
      && EMAILABLE_KEY_PREFIXES.some((prefix) => String(doc.s3Key).startsWith(prefix)))
    .slice(0, 4)
  if (!candidates.length) return { plan, note: null }
  const sources = await Promise.all(candidates.map(async (doc) => ({ doc, bytes: (await s3Bytes(String(doc.s3Key)).catch(() => null))?.bytes ?? null })))
  const sizes = new Map<string, PacketCompression>()
  let totalBytes = plan.totalBytes
  for (const options of [SHRINK_DEFAULTS, SHRINK_HARD]) {
    for (const { doc, bytes } of sources) {
      if (!bytes) continue
      const shrunk = await shrinkPdfImages(bytes, options)
      if (!shrunk.changed) continue
      sizes.set(doc.id, { name: doc.name, before: sizes.get(doc.id)?.before ?? bytes.byteLength, after: shrunk.after })
    }
    totalBytes = plan.items.reduce((sum, item) => sum + ((item.documentId && sizes.get(item.documentId)?.after) || (item.sizeBytes ?? 0)), 0)
    if (totalBytes <= MAX_EMAIL_ATTACHMENT_BYTES - 256 * 1024) break
  }
  if (!sizes.size) return { plan, note: null }
  const items = plan.items.map((item) => (item.documentId && sizes.has(item.documentId) ? { ...item, sizeBytes: sizes.get(item.documentId)!.after } : item))
  return { plan: { ...plan, items, totalBytes }, note: compressionNote([...sizes.values()]) }
}

/**
 * PREVIEW_INVOICE_PACKET — the invoice exactly as the customer will open it: the invoice PDF
 * with its POD pages, stored under invoices/packets/ and handed back as a signed link, plus
 * the files that ride separately. Writes nothing to the invoice; a POD that cannot be merged
 * comes back as `error` so the review can say which one.
 */
export async function previewInvoicePacket(input: Row, caller: Caller): Promise<Row> {
  const invoiceId = assertString(input.invoiceId, 'invoiceId')
  const row = await getById(INVOICE_TABLE_NAME, invoiceId)
  if (!row) throw new Error(`Invoice not found: ${invoiceId}`)
  const context = await readOrderContext(invoice0(row).orderId)
  // Preview what a send would carry: a stale PDF (renumbered, changed lines) is re-rendered first.
  const invoice = row.status === 'VOID' || isCarriedOver(row) ? invoice0(row) : await freshPdfInvoice(invoice0(row), context, caller)
  const scope = attachmentScopeOf(invoice, context)
  const exclude = input.excludeDocumentIds == null ? [] : emailList(input.excludeDocumentIds, 'excludeDocumentIds')
  const docs = sendDocuments(context.documents, scope, exclude)
  const name = attachmentNameOf(invoice)
  if (!invoice.pdfKey) return { invoiceId, name, url: null, pages: [], separate: [], error: 'No invoice PDF stored yet — regenerate it first' }
  try {
    const { attachments, packetPages, compressed } = await attachmentsFor(invoice, docs)
    const key = packetKey(invoice)
    await putPdf(key, attachments[0].bytes)
    return {
      invoiceId,
      name,
      url: await signedDownload(key),
      pages: packetPages as unknown as Row[],
      separate: attachments.slice(1).map((a) => ({ name: a.filename, sizeBytes: a.bytes.byteLength })) as unknown as Row[],
      note: compressionNote(compressed),
      error: null,
    }
  } catch (err) {
    return { invoiceId, name, url: null, pages: [], separate: [], error: err instanceof Error ? err.message : String(err) }
  }
}

function invoice0(row: Row): InvoiceRecord {
  return row as unknown as InvoiceRecord
}

function emailList(value: unknown, label: string): string[] {
  if (value == null) return []
  return assertArrayOf<string>(value, label, (item, index) => assertString(item, `${label}[${index}]`), 20)
}

export async function emailInvoice(input: Row, caller: Caller): Promise<Row> {
  const invoiceId = assertString(input.invoiceId, 'invoiceId')
  const copyOnly = optionalString(input.via, 16) === 'COPY'
  const message = optionalString(input.message, MAX_NOTE)

  const row = await getById(INVOICE_TABLE_NAME, invoiceId)
  if (!row) throw new Error(`Invoice not found: ${invoiceId}`)
  if (row.status === 'VOID') throw new Error('That invoice is void; it cannot be sent')
  if (isCarriedOver(row)) throw new Error(CARRIED_OVER_MESSAGE)

  const context = await readOrderContext(invoice0(row).orderId)
  assertNotSquareInvoiced(context.shipment, 'e-mailing its invoice')
  assertNotOnInvoiceHold(context.shipment, 'e-mailing its invoice')
  // Never send a stale document: a renumbered invoice or changed lines re-render the PDF first.
  const invoice = await freshPdfInvoice(invoice0(row), context, caller)
  const to = emailList(input.to, 'to').length > 0
    ? emailList(input.to, 'to')
    : billingRecipients(context.customer, invoice.billToId)
  const cc = emailList(input.cc, 'cc').length > 0
    ? emailList(input.cc, 'cc')
    : invoiceCcRecipients(context.customer).filter((email) => !to.includes(email))
  if (to.length === 0 && !copyOnly) {
    throw new Error('Nobody is listed to receive this invoice; add a billing contact or type an address')
  }

  const scope = attachmentScopeOf(invoice, context)
  const exclude = input.excludeDocumentIds == null ? [] : emailList(input.excludeDocumentIds, 'excludeDocumentIds')
  const overrideReason = optionalString(input.carrierPayOverrideReason, 500)?.trim() || null
  const sendDocs = sendDocuments(context.documents, scope, exclude)
  const { attachments, files } = await attachmentsFor(invoice, sendDocs)
  const flags = carrierPayFlags(files, scope, context)
  if (flags.hard.length > 0 || flags.content.length > 0) {
    const all = [...flags.hard, ...flags.content]
    console.warn('[finance] CARRIER_PAY_GUARD', JSON.stringify({ invoiceId, shipmentId: invoice.shipmentId, flags: all, by: caller.email }))
    const overridden = flags.hard.length === 0 && overrideReason != null && caller.isAdmin
    await writeAudit('Invoice', invoiceId, overridden ? 'CARRIER_PAY_GUARD_OVERRIDE' : 'CARRIER_PAY_GUARD_BLOCKED', caller, {
      flags: all,
      ...(overridden ? { reason: overrideReason } : {}),
    })
    if (!overridden) throw new CarrierPayBlockedError(all)
  }
  const rendered = renderInvoiceEmail({
    invoice,
    customerName: invoice.customerName ?? context.customer?.name ?? '',
    contactName: null,
    brokerName: context.division?.name ?? 'BCAT',
    po: invoicePoNumber(invoice.references),
    companyName: invoiceCompanyName(context.shipment?.revDivision, context.shipment?.revSubdivision),
  })
  const body = message ? `${message}\n\n${rendered.body}` : rendered.body

  const sentCount = (invoice.sentCount ?? 0) + 1
  const noticeId = `inv:${invoice.id}:${sentCount}`
  const delivered = await deliverNotice({
    db: dynamo,
    ses,
    tableName: SHIPMENT_NOTICE_TABLE_NAME,
    from: FROM_ADDRESS,
    attachments,
    draft: {
      id: noticeId,
      shipmentId: invoice.shipmentId,
      kind: 'INVOICE',
      milestone: 'INVOICE_SENT',
      channel: copyOnly ? 'COPY' : 'EMAIL',
      to,
      cc,
      subject: rendered.subject,
      body,
      attachments: attachments.map((a) => ({ documentId: a.filename, name: a.filename, sizeBytes: a.bytes.byteLength })),
      createdBy: caller.email,
    },
  })

  const now = nowIso()
  if (delivered.status === 'SENT') {
    // The message is already with the customer, so recording the send is retried once: an invoice that went out but was
    // never stamped would read as an unsent draft and drop out of Open AR (Ryne 2026-11-19).
    const record = () => transact(
      [updateTx(INVOICE_TABLE_NAME, invoiceId, {
        sentAt: now,
        sentTo: to.join(', '),
        sentCount,
        lastNoticeId: noticeId,
        updatedAt: now,
        updatedBy: caller.email,
        version: (invoice.version ?? 1) + 1,
      })],
      'invoice send',
    )
    let recorded = false
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2 && !recorded; attempt += 1) {
      try {
        await record()
        recorded = true
      } catch (err) {
        lastError = err
        console.error('[finance] could not record an invoice send', invoiceId, `attempt ${attempt + 1}`, String(err))
      }
    }
    if (!recorded) {
      await writeAudit('Invoice', invoiceId, 'EMAIL_INVOICE_RECORD_FAILED', caller, { noticeId, to, error: String(lastError) }).catch(() => undefined)
      throw new Error('The invoice was e-mailed, but BCAT Ops could not record it as sent. Use Mark sent so it stays on Invoiced, and do not send it again.')
    }
    // The invoice that went out is listed on its shipment's Documents (Ryne 2026-11-18). It was filed when the PDF was made; filing
    // it again here puts back a row that never landed. The same file already listed is left alone, so a resend adds nothing.
    await fileSentInvoiceDocument(invoice)
  }

  // SES is denied on dev and the customer still needs their bill, so a refused send
  // hands back the exact bytes that would have gone out.
  const downloads = delivered.status === 'SENT'
    ? []
    : await Promise.all(
        attachments.map(async (a, i) => {
          // The merged invoice + POD packet exists only in memory; store it so the link opens the same bytes.
          const key = i === 0 && invoice.pdfKey ? packetKey(invoice) : null
          if (key) await putPdf(key, a.bytes)
          const source = key ?? sendDocs.find((doc) => doc.name === a.filename && doc.s3Key)?.s3Key
          return source ? { name: a.filename, url: await signedDownload(String(source)) } : null
        }),
      ).then((rows) => rows.filter((r): r is { name: string; url: string } => r != null))

  await writeAudit('Invoice', invoiceId, 'EMAIL_INVOICE', caller, { to, cc, status: delivered.status })
  return {
    notice: delivered.notice as unknown as Row,
    emailStatus: delivered.status,
    emailError: delivered.error,
    subject: rendered.subject,
    body,
    to,
    cc,
    downloads,
  }
}

export async function batchEmail(input: Row, caller: Caller): Promise<Row> {
  const invoiceIds = assertArrayOf<string>(input.invoiceIds, 'invoiceIds', (item, index) =>
    assertString(item, `invoiceIds[${index}]`), MAX_BATCH)
  const results: Row[] = []
  const skipped: Row[] = []
  for (const invoiceId of invoiceIds) {
    try {
      const sent = await emailInvoice({ invoiceId }, caller)
      results.push({ invoiceId, emailStatus: sent.emailStatus, emailError: sent.emailError })
    } catch (err) {
      if (err instanceof SquareInvoicedError) {
        skipped.push({ invoiceId, code: SQUARE_INVOICED_CODE, reason: SQUARE_INVOICED_MESSAGE })
        continue
      }
      results.push({ invoiceId, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { results, skipped }
}

export async function markInvoiceSent(input: Row, caller: Caller): Promise<Row> {
  const invoiceId = assertString(input.invoiceId, 'invoiceId')
  const note = optionalString(input.note, MAX_NOTE)
  if (!note) throw new Error('Marking an invoice sent needs a note saying how it went out')

  const row = await getById(INVOICE_TABLE_NAME, invoiceId)
  if (!row) throw new Error(`Invoice not found: ${invoiceId}`)
  if (row.status === 'VOID') throw new Error('That invoice is void')
  assertNotOnInvoiceHold(await getById(SHIPMENT_TABLE_NAME, String(row.shipmentId ?? '')), 'marking its invoice sent')

  const now = nowIso()
  // `sentAt` means SES accepted the message. Marking an invoice sent by hand records
  // that a person sent it some other way — stamping `sentAt` here would make the
  // shipment card say "E-mailed" about an e-mail this system never sent. The note goes
  // in its own field so it cannot overwrite the note the invoice was issued with.
  await transact(
    [updateTx(INVOICE_TABLE_NAME, invoiceId, {
      markedSentAt: now,
      markedSentBy: caller.email,
      markedSentNote: note,
      updatedAt: now,
      updatedBy: caller.email,
      version: (numberOrNull(row.version) ?? 1) + 1,
    })],
    'invoice mark sent',
  )
  await writeAudit('Invoice', invoiceId, 'MARK_SENT', caller, { note })
  // An invoice sent by hand still shows on its shipment's Documents when it has a PDF (the row heals if it never landed).
  await fileSentInvoiceDocument({ id: invoiceId, shipmentId: optionalString(row.shipmentId, 100), orderId: optionalString(row.orderId, 100), number: optionalString(row.number, 60), pdfKey: optionalString(row.pdfKey, 1024), pdfSizeBytes: numberOrNull(row.pdfSizeBytes), status: optionalString(row.status, 20) })
  return { invoice: (await getById(INVOICE_TABLE_NAME, invoiceId)) ?? {} }
}

/**
 * Flag (or un-flag) invoices OTR Solutions offset against our payments because they say the customer paid us directly (Ryne 2026-11-27).
 *
 * An internal marker only: it changes no balance, payment, status or invoice document, is never printed or e-mailed, and survives a
 * payment reversal or a re-payment because those only touch the money fields. Setting it needs a typed note (who said what);
 * clearing it does not. One call can flag a handful of invoices; each is written and audited on its own, so one that cannot be
 * flagged (void, missing) is reported and skipped without holding up the rest.
 */
export async function setOtrOffset(input: Row, caller: Caller): Promise<Row> {
  const invoiceIds = assertArrayOf<string>(input.invoiceIds, 'invoiceIds', (item, index) =>
    assertString(item, `invoiceIds[${index}]`), MAX_BATCH)
  const clear = input.clear === true
  const note = optionalString(input.note, MAX_NOTE)
  if (!clear && !note) throw new Error('Flagging an OTR offset needs a note saying what OTR told you')

  const done: Row[] = []
  const skipped: Row[] = []
  const seen = new Set<string>()
  for (const invoiceId of invoiceIds) {
    if (seen.has(invoiceId)) continue
    seen.add(invoiceId)
    const row = await getById(INVOICE_TABLE_NAME, invoiceId)
    if (!row) { skipped.push({ invoiceId, reason: 'Invoice not found' }); continue }
    if (row.status === 'VOID') { skipped.push({ invoiceId, reason: 'That invoice is void' }); continue }
    const before = (row.otrOffset ?? null) as Row | null
    if (clear && !before) { skipped.push({ invoiceId, reason: 'Not flagged' }); continue }

    const now = nowIso()
    const patch: Row = {
      updatedAt: now,
      updatedBy: caller.email,
      version: (numberOrNull(row.version) ?? 1) + 1,
    }
    if (!clear) patch.otrOffset = { flaggedAt: now, flaggedBy: caller.email, note } as unknown as Row
    await transact(
      [updateTx(INVOICE_TABLE_NAME, invoiceId, patch, {
        ...(clear ? { remove: ['otrOffset'] } : {}),
        condition: 'attribute_exists(id)',
      })],
      'invoice OTR offset flag',
    )
    await writeAudit('Invoice', invoiceId, clear ? 'CLEAR_OTR_OFFSET' : 'SET_OTR_OFFSET', caller, { note: note ?? null, before: before ?? null })
    done.push({ invoiceId, otrOffset: clear ? null : (patch.otrOffset as Row) })
  }
  return { done, skipped }
}

/**
 * The only way back out of UNPAID.
 *
 * Refused once a penny has been taken against it — reverse the payment first — and
 * once the invoice has been submitted to OTR, because the factor has already advanced
 * against a bill we would be un-issuing. The row is kept VOID with its PDF: somebody
 * out there has a copy of that document and the file is the record of what they got.
 */
/**
 * Void an invoice the office deleted at OTR (Ryne 2026-11-24). Admin only, a typed reason is required, and it only applies while OTR
 * is still waiting on the bill (PENDING_WITH_OTR, never approved, funded or finished): the factor has advanced nothing. The invoice is
 * voided, its order goes back to UNBILLED, the OTR queue row is archived and the load's financials are unfrozen, all through the same
 * transaction as a normal void. The customer's billing method is not touched, and nothing is sent to OTR or the customer.
 */
export async function voidOtrDeletedInvoice(input: Row, caller: Caller): Promise<Row> {
  return voidInvoice(input, caller, { otrDeleted: true })
}

export async function voidInvoice(
  input: Row,
  caller: Caller,
  /** Internal only (never read from input): MOVE_TO_MANUAL_INVOICE on a bill OTR already turned down. */
  opts: { otrRejected?: boolean; otrDeleted?: boolean } = {},
): Promise<Row> {
  // Ryne 2026-11-12: voiding an invoice is an admin act (owner or ADMIN). Invoicing page access does not include it.
  if (!caller.isAdmin) throw new Error('Forbidden: only an admin can void an invoice')
  const invoiceId = assertString(input.invoiceId, 'invoiceId')
  const reason = optionalString(input.reason, MAX_NOTE)
  if (!reason) throw new Error('A void needs a reason')

  const row = await getById(INVOICE_TABLE_NAME, invoiceId)
  if (!row) throw new Error(`Invoice not found: ${invoiceId}`)
  const invoice = row as unknown as InvoiceRecord
  if (invoice.status === 'VOID') throw new Error('That invoice is already void')
  if ((invoice.paidCents ?? 0) > 0 || (invoice.writtenOffCents ?? 0) > 0) {
    throw new Error('Money has been applied to this invoice; reverse the payment first')
  }

  const factoringRow = invoice.factoringItemId
    ? await getById(FACTORING_ITEM_TABLE_NAME, invoice.factoringItemId)
    : null
  if (factoringRow?.otrInvoiceId && !opts.otrRejected) {
    // Ryne 2026-11-24: an invoice he deleted at OTR while OTR was still waiting on it (never approved or funded) may be voided by an admin.
    const stillWaiting = opts.otrDeleted && isWaitingOnOtr(factoringRow as never)
    if (!stillWaiting) {
      throw new Error(`This invoice was submitted to OTR as invoice ${String(factoringRow.otrInvoiceId)}; it cannot be voided here`)
    }
  }
  if (opts.otrDeleted && !factoringRow?.otrInvoiceId) {
    throw new Error('This invoice was never submitted to OTR; use Void invoice instead')
  }

  const order = await getById(ORDER_TABLE_NAME, invoice.orderId)
  const loads = await queryIndex(LOAD_TABLE_NAME, IDX_LOADS_BY_SHIPMENT, 'shipmentId', invoice.shipmentId)
  const now = nowIso()

  const writes: TransactWriteItem[] = [
    updateTx(
      INVOICE_TABLE_NAME,
      invoiceId,
      {
        status: 'VOID',
        voidedAt: now,
        voidedBy: caller.email,
        voidReason: reason,
        balanceCents: 0,
        updatedAt: now,
        updatedBy: caller.email,
        version: (invoice.version ?? 1) + 1,
      },
      {
        remove: ['arOpen'],
        condition: 'paidCents = :zero AND writtenOffCents = :zero',
        extraValues: { ':zero': { N: '0' } },
      },
    ),
  ]
  if (order) {
    writes.push(
      updateTx(
        ORDER_TABLE_NAME,
        invoice.orderId,
        {
          arStatus: 'UNBILLED',
          arStatusChangedAt: now,
          updatedAt: now,
          updatedBy: caller.email,
          version: (numberOrNull(order.version) ?? 1) + 1,
        },
        {
          remove: ['invoiceId', 'invoiceNumber', 'invoicedAt', 'arBalanceCents', 'paidAt', 'factoringItemId'],
          condition: 'invoiceId = :invoiceId',
          extraValues: { ':invoiceId': { S: invoiceId } },
        },
      ),
    )
  }
  for (const load of loads) {
    if (load.orderId != null && load.orderId !== invoice.orderId) continue
    writes.push(
      updateTx(
        LOAD_FINANCIALS_TABLE_NAME,
        String(load.id),
        { updatedAt: now, updatedBy: caller.email },
        { remove: ['frozenAt', 'frozenBy'], condition: 'attribute_exists(id)' },
      ),
    )
  }
  if (factoringRow && (!factoringRow.otrInvoiceId || opts.otrDeleted) && factoringRow.source === 'TMS') {
    // The row is parked AND released: a voided invoice no longer exists, so leaving
    // its number on the queue row would block the re-issued bill from ever being
    // handed to the factor under the same PRO. The void itself is in the audit log.
    writes.push(updateTx(
      FACTORING_ITEM_TABLE_NAME,
      String(factoringRow.id),
      { status: 'ARCHIVED', updatedAt: now },
      { remove: ['invoiceId'] },
    ))
  }

  // Step I. The commissions ride INSIDE the void's own transaction: an unapproved
  // row is cancelled, an approved or paid one is reversed, and neither can end up
  // disagreeing with the invoice because neither commits without the other.
  writes.push(...(await commissionVoidWrites(invoiceId, caller, now)))

  await transact(writes, 'void invoice')
  await writeAudit('Invoice', invoiceId, 'VOID_INVOICE', caller, { reason, orderId: invoice.orderId })
  if (opts.otrDeleted && factoringRow) {
    await writeAudit('FactoringItem', String(factoringRow.id), 'VOID_OTR_DELETED_INVOICE', caller, {
      reason, invoiceId, otrInvoiceId: factoringRow.otrInvoiceId, statusBefore: factoringRow.status, otrStatusBefore: factoringRow.otrStatus ?? null,
    })
  }
  // The invoice's document on the shipment goes void with it.
  await fileInvoiceDocument({ shipmentId: invoice.shipmentId, invoiceId, orderId: invoice.orderId, void: true })
  return { invoice: (await getById(INVOICE_TABLE_NAME, invoiceId)) ?? {} }
}

export async function saveArSettings(input: Row, caller: Caller): Promise<Row> {
  const format = optionalString(input.invoiceNumberFormat, 64)
  if (format) {
    const error = invoiceNumberFormatError(format)
    if (error) throw new Error(error)
  }
  const template = optionalString(input.invoiceEmailTemplate, 4000)
  if (template && !template.includes('{number}')) {
    throw new Error('The invoice e-mail template must contain {number}')
  }
  const attachTypes = input.invoiceAttachTypes == null
    ? null
    : assertArrayOf<string>(input.invoiceAttachTypes, 'invoiceAttachTypes', (item, index) =>
        assertString(item, `invoiceAttachTypes[${index}]`), 20)
  const batchMode = optionalString(input.invoiceBatchEmail, 20)
  if (batchMode && batchMode !== 'PER_INVOICE' && batchMode !== 'PER_BILL_TO') {
    throw new Error('invoiceBatchEmail must be PER_INVOICE or PER_BILL_TO')
  }

  const now = nowIso()
  const patch: Row = {
    __typename: 'TmsSettings',
    updatedAt: now,
    updatedBy: caller.email,
  }
  if (format) patch.invoiceNumberFormat = format
  if (template) patch.invoiceEmailTemplate = template
  if (attachTypes) patch.invoiceAttachTypes = attachTypes
  if (batchMode) patch.invoiceBatchEmail = batchMode
  const terms = optionalString(input.invoiceTerms, 4000)
  if (terms) patch.invoiceTerms = terms
  const asEntered = optionalBoolean(input.payAcceptAsEntered)
  if (asEntered != null) patch.payAcceptAsEntered = asEntered
  const adminOnly = optionalBoolean(input.arPostingAdminOnly)
  if (adminOnly != null) patch.arPostingAdminOnly = adminOnly
  if (input.invoiceAlwaysCopyEmails !== undefined) {
    patch.invoiceAlwaysCopyEmails = normalizeEmailList(input.invoiceAlwaysCopyEmails, 'invoiceAlwaysCopyEmails')
  }
  if (input.aljexCutoffAt !== undefined) {
    if (input.aljexCutoffAt === null || input.aljexCutoffAt === '') patch.aljexCutoffAt = null
    else {
      const raw = assertString(input.aljexCutoffAt, 'aljexCutoffAt')
      if (Number.isNaN(Date.parse(raw))) throw new Error('aljexCutoffAt must be an ISO date-time')
      patch.aljexCutoffAt = new Date(raw).toISOString()
    }
  }
  const termsDays = optionalInteger(input.defaultPaymentTermsDays, { min: 0, max: 365, label: 'defaultPaymentTermsDays' })
  if (termsDays != null) patch.defaultPaymentTermsDays = termsDays
  // OTR's fee, basis points: 0–1000 (10%).
  const feeBps = optionalInteger(input.factorFeeBps, { min: 0, max: 1000, label: 'factorFeeBps' })
  if (feeBps != null) patch.factorFeeBps = feeBps
  // Accept a small payment difference without ticking "paid in full": 0 (off) to $100.
  const diffCents = optionalInteger(input.payDiffAutoAcceptCents, { min: 0, max: 10_000, label: 'payDiffAutoAcceptCents' })
  if (diffCents != null) patch.payDiffAutoAcceptCents = diffCents
  if (input.factorRemitTo != null) {
    // A blob without a name silently turns every factored customer's bill back into
    // "pay us", which is the one mistake this whole field exists to prevent.
    const remitTo = assertRecord(input.factorRemitTo, 'factorRemitTo')
    patch.factorRemitTo = {
      name: assertString(remitTo.name, 'factorRemitTo.name'),
      address: remitTo.address ?? null,
      email: optionalString(remitTo.email, 320),
      noticeText: optionalString(remitTo.noticeText, 2000),
    }
  }

  // The series start moves the "last issued" counter to start-1 in the SAME conditional write
  // as the rest of the patch: forward-only, and above every imported number, even when two
  // admins save at once (the unread-then-write alternative would let one move it backwards).
  const startInput = optionalInteger(input.invoiceSeriesStart, { min: 1, max: MAX_INVOICE_NUMBER, label: 'invoiceSeriesStart' })
  const plain = optionalBoolean(input.usePlainInvoiceNumbers) === true
  if (plain) patch.invoiceNumberFormat = '{n}'
  let condition: string | undefined
  let extraValues: Record<string, AttributeValue> | undefined
  if (startInput != null) {
    const settings = await getSettings()
    const problem = invoiceSeriesError({
      start: startInput,
      counter: numberOrNull(settings.nextInvoiceNumber),
      maxImported: numberOrNull(settings.maxImportedInvoiceNumber),
    })
    if (problem) throw new Error(problem)
    patch.nextInvoiceNumber = startInput - 1
    patch.invoiceSeriesStart = startInput
    patch.invoiceSeriesStartedAt = now
    condition =
      `(attribute_not_exists(nextInvoiceNumber) OR nextInvoiceNumber <= :newCounter)` +
      ` AND (${unsetCondition('maxImportedInvoiceNumber')} OR maxImportedInvoiceNumber < :start)`
    extraValues = {
      ':newCounter': { N: String(startInput - 1) },
      ':start': { N: String(startInput) },
      ':nullType': NULL_TYPE_VALUE,
    }
  }

  await transact(
    [updateTx(SETTINGS_TABLE_NAME, 'default', patch, { condition, extraValues })],
    'invoice settings',
  )
  await writeAudit('TmsSettings', 'default', 'SAVE_AR_SETTINGS', caller, patch)
  return { settings: await getSettings() }
}

// ── INVOICE_ATTACHMENTS ─────────────────────────────────────────────────────

const MAX_PLAN_INVOICES = 100
/** Files over this are not text-scanned in the list (the send scans every file). */
const MAX_SCAN_BYTES = 5 * 1024 * 1024

/**
 * What each invoice's e-mail would carry right now — the send rule, read-only — for the
 * review screen and the Invoice PDF / POD / RC columns. Reads only the shipment, its
 * orders, loads and documents per invoice; nothing is written.
 */
export async function invoiceAttachmentPlans(input: Row): Promise<Row> {
  const ids = assertArrayOf<string>(input.invoiceIds, 'invoiceIds', (item, index) =>
    assertString(item, `invoiceIds[${index}]`), MAX_PLAN_INVOICES)
  const plans: Row[] = []
  const queue = [...new Set(ids)]
  const planSettings = await getSettings().catch(() => null)
  const worker = async (): Promise<void> => {
    for (let id = queue.shift(); id != null; id = queue.shift()) {
      try {
        const row = await getById(INVOICE_TABLE_NAME, id)
        if (!row) { plans.push({ invoiceId: id, error: 'Invoice not found' }); continue }
        const invoice = row as unknown as InvoiceRecord
        const [shipmentRow, orderRows, loadRows, rawDocumentRows, chargeRows, carrierRows] = await Promise.all([
          getById(SHIPMENT_TABLE_NAME, invoice.shipmentId),
          queryIndex(ORDER_TABLE_NAME, IDX_ORDERS_BY_SHIPMENT, 'shipmentId', invoice.shipmentId),
          queryIndex(LOAD_TABLE_NAME, IDX_LOADS_BY_SHIPMENT, 'shipmentId', invoice.shipmentId),
          queryIndex(SHIPMENT_DOCUMENT_TABLE_NAME, IDX_DOCUMENTS_BY_SHIPMENT, 'shipmentId', invoice.shipmentId),
          queryIndex(LOAD_CHARGE_TABLE_NAME, IDX_CHARGES_BY_SHIPMENT, 'shipmentId', invoice.shipmentId),
          queryIndex(LOAD_CARRIER_TABLE_NAME, IDX_CARRIERS_BY_SHIPMENT, 'shipmentId', invoice.shipmentId),
        ])
        const shipment = shipmentRow as unknown as ShipmentRecord
        const loads = gateLoadIds(loadRows as unknown as ShipmentLoad[], orderRows as unknown as OrderRecord[], invoice.orderId)
        // The asset load's customer tender on the load (Load.rateConfirmKey) is its rate confirmation, as the send and the
        // review count it (withAssetTenders): without it the AR RC column read "Missing" on loads that went out with one.
        const order = (orderRows as unknown as OrderRecord[]).find((o) => o.id === invoice.orderId)
        const documentRows = order
          ? withAssetTenders(rawDocumentRows as unknown as ShipmentDocumentRecord[], {
              order,
              shipment,
              loads: (loadRows as unknown as ShipmentLoad[]).filter((load) => loads.includes(load.id)),
              loadCarriers: carrierRows as unknown as LoadCarrierRecord[],
            })
          : (rawDocumentRows as unknown as ShipmentDocumentRecord[])
        const scope = attachmentScopeOf(invoice, { shipment, gateLoadIds: loads })
        // The board's rules for the POD / RC cells: RC only on asset loads and never for a customer that unticks it; POD unless
        // the customer's Load Review list drops it (a factored customer can waive neither). One reading, so AR agrees with the board.
        const customer = invoice.customerId ? await getById(CUSTOMER_TABLE_NAME, invoice.customerId) : null
        const columns = invoiceColumnRulesOf({
          customer: customer as Parameters<typeof invoiceColumnRulesOf>[0]['customer'],
          settings: planSettings as Parameters<typeof invoiceColumnRulesOf>[0]['settings'],
          revDivision: shipment?.revDivision,
          legs: carrierRows as unknown as LoadCarrierRecord[],
        })
        const rawPlan = invoiceAttachmentPlan(
          documentRows as unknown as ShipmentDocumentRecord[],
          scope,
          invoice.pdfKey ? { name: attachmentNameOf(invoice), sizeBytes: invoice.pdfSizeBytes ?? null } : null,
          columns,
        )
        // The same carrier-pay guard the send runs, so the review and the list show it first.
        const docs = invoiceEmailDocuments(documentRows as unknown as ShipmentDocumentRecord[], scope)
        const { plan, note: compressedNote } = await lightenedPlan(rawPlan, docs)
        const files = await Promise.all(docs.map(async (doc) => {
          const scan = !scope.ivan && /pdf/i.test(doc.contentType ?? 'application/pdf') && !!doc.s3Key
            && EMAILABLE_KEY_PREFIXES.some((prefix) => String(doc.s3Key).startsWith(prefix))
            && (doc.sizeBytes ?? 0) <= MAX_SCAN_BYTES
          const bytes = scan ? (await s3Bytes(String(doc.s3Key)).catch(() => null))?.bytes ?? new Uint8Array() : new Uint8Array()
          return { documentId: doc.id, name: doc.name, bytes, contentType: doc.contentType ?? 'application/pdf', doc }
        }))
        const flags = carrierPayFlags(files, scope, { charges: chargeRows as unknown as LoadChargeRecord[] })
        plans.push({
          invoiceId: id,
          ivan: scope.ivan,
          tooBig: plan.totalBytes > MAX_EMAIL_ATTACHMENT_BYTES,
          ...(compressedNote ? { compressedNote } : {}),
          carrierPayFlags: [...flags.hard.map((f) => ({ ...f, hard: true })), ...flags.content.map((f) => ({ ...f, hard: false }))],
          ...plan,
        } as unknown as Row)
      } catch (err) {
        plans.push({ invoiceId: id, error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, () => worker()))
  return { plans, maxBytes: MAX_EMAIL_ATTACHMENT_BYTES }
}
