/**
 * Recording, approving and voiding a carrier's bill.
 *
 * The AP ladder lives on the assignment (`LoadCarrier.apStatus`) and every rung is
 * moved by exactly one action here, inside the transaction that writes the money
 * record it belongs to. AWAITING_INVOICE → IN_REVIEW happens only in RECORD_BILL,
 * in the same `TransactWriteItems` that puts the `CarrierBill` and stamps the
 * assignment's `chargesFinalizedAt`; IN_REVIEW → TO_BE_PAID only in APPROVE_BILL
 * (or in that same RECORD transaction when the caller asked for both at once);
 * TO_BE_PAID → PAID only in `apPayments.ts`. There is deliberately no SET_AP_STATUS:
 * a hand-set rung is a rung nothing is responsible for.
 *
 * A bill is a SNAPSHOT — lines, quick-pay fee, terms, payee and remit-to are taken
 * once, at Record, and nothing re-reads them. A mistake is voided and re-recorded.
 *
 * Own-fleet legs never reach any of this: they are paid through driver settlements,
 * and `billReadiness` refuses them by name.
 */
import type { TransactWriteItem } from '@aws-sdk/client-dynamodb'
import {
  assertArrayOf,
  assertString,
  optionalBoolean,
  optionalInteger,
  optionalString,
  type Caller,
} from '../_shared/actionInputs'
import {
  approvalReadiness,
  billDueDate,
  billLinesFor,
  billPayee,
  billReadiness,
  billMoneyLockReason,
  billTermsDays,
  billTotals,
  effectiveBillPayee,
  rebilledMoney,
} from '../../../src/lib/carrierBill'
import { apQuickPayOption } from '../../../src/lib/quickPay'
import { isCcEmail } from '../../../src/lib/remittanceCc'
import { evaluateDocGate } from '../../../src/lib/shipmentDocuments'
import type { DocGateResult } from '../../../src/types/tms'
import type {
  CarrierBillRecord,
  CarrierPaymentMethodRecord,
  CarrierRecord,
  Division,
  LoadCarrierRecord,
  LoadChargeRecord,
  ShipmentDocumentRecord,
  ShipmentLoad,
  ShipmentRecord,
  TmsSettings,
} from '../../../src/types/tms'
import {
  CARRIER_BILL_TABLE_NAME,
  CARRIER_PAYMENT_METHOD_TABLE_NAME,
  CARRIER_TABLE_NAME,
  IDX_BILLS_BY_CARRIER,
  IDX_CARRIERS_BY_SHIPMENT,
  IDX_CHARGES_BY_SHIPMENT,
  IDX_DOCUMENTS_BY_SHIPMENT,
  IDX_LOADS_BY_SHIPMENT,
  IDX_PAYMENT_METHODS_BY_CARRIER,
  LOAD_CARRIER_TABLE_NAME,
  LOAD_CHARGE_TABLE_NAME,
  LOAD_TABLE_NAME,
  NULL_TYPE_VALUE,
  SETTINGS_ID,
  SETTINGS_TABLE_NAME,
  SHIPMENT_DOCUMENT_TABLE_NAME,
  SHIPMENT_TABLE_NAME,
  assignmentOwnedBy,
  getById,
  getDivision,
  getSettings,
  nowIso,
  numberOrNull,
  putTx,
  queryIndex,
  transact,
  unsetCondition,
  updateTx,
  writeAudit,
  type Row,
} from './store'
import { runCommissionsForOrder } from './commissions'

const MAX_NOTE = 2000

/** Every row one bill needs, read once. */
export interface AssignmentContext {
  loadCarrier: LoadCarrierRecord
  load: ShipmentLoad | null
  shipment: ShipmentRecord
  loadCarriers: LoadCarrierRecord[]
  charges: LoadChargeRecord[]
  documents: ShipmentDocumentRecord[]
  carrier: CarrierRecord | null
  methods: CarrierPaymentMethodRecord[]
  division: Division | null
  settings: TmsSettings
  existingBills: CarrierBillRecord[]
}

export async function readAssignmentContext(loadCarrierId: string): Promise<AssignmentContext> {
  const row = await getById(LOAD_CARRIER_TABLE_NAME, loadCarrierId)
  if (!row) throw new Error(`Carrier assignment not found: ${loadCarrierId}`)
  const loadCarrier = row as unknown as LoadCarrierRecord

  const shipmentRow = await getById(SHIPMENT_TABLE_NAME, loadCarrier.shipmentId)
  if (!shipmentRow) throw new Error(`Shipment not found: ${loadCarrier.shipmentId}`)

  const [loadRows, carrierRows, chargeRows, documentRows, carrierRow, settings] = await Promise.all([
    queryIndex(LOAD_TABLE_NAME, IDX_LOADS_BY_SHIPMENT, 'shipmentId', loadCarrier.shipmentId),
    queryIndex(LOAD_CARRIER_TABLE_NAME, IDX_CARRIERS_BY_SHIPMENT, 'shipmentId', loadCarrier.shipmentId),
    queryIndex(LOAD_CHARGE_TABLE_NAME, IDX_CHARGES_BY_SHIPMENT, 'shipmentId', loadCarrier.shipmentId),
    queryIndex(SHIPMENT_DOCUMENT_TABLE_NAME, IDX_DOCUMENTS_BY_SHIPMENT, 'shipmentId', loadCarrier.shipmentId),
    loadCarrier.carrierId ? getById(CARRIER_TABLE_NAME, loadCarrier.carrierId) : Promise.resolve(null),
    getSettings(),
  ])

  const loads = loadRows as unknown as ShipmentLoad[]
  const load = loads.find((item) => item.id === loadCarrier.loadId) ?? null
  const divisionKey = load?.divisionKey ?? loads.find((item) => item.divisionKey)?.divisionKey ?? null

  const [division, methodRows, billRows] = await Promise.all([
    divisionKey ? getDivision(divisionKey) : Promise.resolve(null),
    loadCarrier.carrierId
      ? queryIndex(CARRIER_PAYMENT_METHOD_TABLE_NAME, IDX_PAYMENT_METHODS_BY_CARRIER, 'carrierId', loadCarrier.carrierId)
      : Promise.resolve([] as Row[]),
    loadCarrier.carrierId
      ? queryIndex(CARRIER_BILL_TABLE_NAME, IDX_BILLS_BY_CARRIER, 'carrierId', loadCarrier.carrierId)
      : Promise.resolve([] as Row[]),
  ])

  const bills = (billRows as unknown as CarrierBillRecord[]).filter(
    (bill) => bill.loadCarrierId === loadCarrierId,
  )

  return {
    loadCarrier,
    load,
    shipment: shipmentRow as unknown as ShipmentRecord,
    loadCarriers: carrierRows as unknown as LoadCarrierRecord[],
    charges: chargeRows as unknown as LoadChargeRecord[],
    documents: documentRows as unknown as ShipmentDocumentRecord[],
    carrier: (carrierRow as unknown as CarrierRecord) ?? null,
    methods: methodRows as unknown as CarrierPaymentMethodRecord[],
    division: (division as unknown as Division) ?? null,
    settings: settings as unknown as TmsSettings,
    existingBills: bills,
  }
}

/**
 * The carrier-scope paperwork gate, evaluated LIVE rather than read off the cached
 * `LoadCarrier.docsMissing`.
 *
 * Step E only recaches the gate for ACTIVE rows (`documents.ts:245`), so a TONU'd
 * assignment's cache is stale forever — and a TONU'd assignment is exactly one we
 * still owe money on. The cache stays the board's colour; this is the decision.
 */
export function carrierGateFor(context: AssignmentContext): DocGateResult {
  return evaluateDocGate({
    scope: 'CARRIER',
    legacyImported: context.shipment?.legacyImported === true,
    documents: context.documents,
    loadIds: context.loadCarrier.loadId ? [context.loadCarrier.loadId] : [],
    loadCarriers: context.loadCarriers,
    loadCarrierId: context.loadCarrier.id,
    settings: {
      ...context.settings,
      // The AP gate may demand more (or less) than the upload portal asks for.
      requiredCarrierUploadTypes:
        context.settings.apBillDocsRequired ?? context.settings.requiredCarrierUploadTypes,
    },
  })
}

/** The snapshot RECORD_BILL would write, without writing it. */
function buildSnapshot(
  context: AssignmentContext,
  args: {
    id: string
    billNumber: string | null
    billDate: string
    billedCents: number | null
    dueAt: string | null
    documentId: string | null
    note: string | null
  },
  caller: Caller,
  now: string,
): CarrierBillRecord {
  const { loadCarrier, load, carrier, settings } = context
  const { lines, grossCents } = billLinesFor(context.charges, loadCarrier.id)
  const payee = billPayee(carrier, context.methods)
  const { quickPayFeeCents, netCents } = billTotals({ grossCents, loadCarrier, payeeKind: payee.kind })
  const termsDays = billTermsDays(loadCarrier, carrier, settings)
  const dueAt = args.dueAt ?? billDueDate(args.billDate, termsDays)
  const billedCents = args.billedCents ?? grossCents

  return {
    id: args.id,
    loadCarrierId: loadCarrier.id,
    loadId: loadCarrier.loadId,
    shipmentId: loadCarrier.shipmentId,
    shipmentNumber: context.shipment.number ?? null,
    loadNumber: load?.loadNumber ?? null,
    carrierId: loadCarrier.carrierId ?? '',
    carrierName: loadCarrier.carrierName ?? carrier?.name ?? null,
    carrierMc: loadCarrier.carrierMc ?? carrier?.mcNumber ?? null,
    payeeKind: payee.kind,
    paymentMethodId: payee.paymentMethodId,
    remitTo: payee.remitTo,
    divisionKey: load?.divisionKey ?? null,
    status: 'IN_REVIEW',
    billNumber: args.billNumber,
    billDate: args.billDate,
    billMonth: args.billDate.slice(0, 7),
    recordedAt: now,
    recordedBy: caller.email,
    // Recorded before the truck delivered. Approval says so out loud rather than
    // silently paying for freight that has not landed.
    recordedEarly: load?.status !== 'DELIVERED' && loadCarrier.status !== 'TONU',
    dueAt,
    termsDays,
    quickPay: loadCarrier.quickPay ?? false,
    quickPayDays: loadCarrier.quickPayDays ?? null,
    quickPayFeeBps: loadCarrier.quickPayFeeBps ?? null,
    lines,
    grossCents,
    quickPayFeeCents,
    netCents,
    billedCents,
    varianceCents: billedCents - grossCents,
    paidCents: 0,
    creditedCents: 0,
    balanceCents: netCents,
    apOpen: 'OPEN',
    documentId: args.documentId,
    approvalWarnings: [],
    note: args.note,
    createdBy: caller.email,
    updatedBy: caller.email,
    version: 1,
  }
}

/** `cb:<loadCarrierId>:<n>` — n counts the bills this assignment has already had. */
function billIdFor(loadCarrierId: string, priorBills: number): string {
  return `cb:${loadCarrierId}:${priorBills + 1}`
}

function dateOf(value: unknown, label: string, fallback: string): string {
  const raw = optionalString(value, 10)
  if (!raw) return fallback
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error(`${label} must be a date as YYYY-MM-DD`)
  return raw
}

export async function previewBill(input: Row, caller: Caller): Promise<Row> {
  const loadCarrierId = assertString(input.loadCarrierId, 'loadCarrierId')
  const context = await readAssignmentContext(loadCarrierId)
  const readiness = billReadiness({
    loadCarrier: context.loadCarrier,
    load: context.load,
    carrier: context.carrier,
    shipment: context.shipment,
    charges: context.charges,
    existingBills: context.existingBills,
  })
  const gate = carrierGateFor(context)
  const now = nowIso()
  const snapshot = buildSnapshot(
    context,
    {
      id: billIdFor(loadCarrierId, context.existingBills.length),
      billNumber: null,
      billDate: now.slice(0, 10),
      billedCents: null,
      dueAt: null,
      documentId: null,
      note: null,
    },
    caller,
    now,
  )
  return {
    readiness: readiness as unknown as Row,
    snapshot: snapshot as unknown as Row,
    payee: billPayee(context.carrier, context.methods) as unknown as Row,
    gate: gate as unknown as Row,
    // Only accepted carrier invoices can be linked, so only those are offered.
    documents: context.documents.filter(
      (doc) =>
        doc.type === 'CARRIER_INVOICE' &&
        doc.status === 'ACTIVE' &&
        doc.reviewStatus !== 'PENDING' &&
        doc.reviewStatus !== 'REJECTED',
    ) as unknown as Row[],
  }
}

/**
 * Record one bill.
 *
 * The transaction is the whole point: the `CarrierBill` row, the assignment's rung,
 * and `chargesFinalizedAt` — which is what stops the carrier-side charges moving
 * under a bill somebody is about to pay — either all land or none do. The condition
 * on the assignment closes the double-record race: `invoiceId` must still be unset,
 * and it is written as NULL by every booking path, so the test has to be
 * `unsetCondition`, not a bare `attribute_not_exists` (the Step F review's finding).
 */
export async function recordBill(input: Row, caller: Caller): Promise<Row> {
  const loadCarrierId = assertString(input.loadCarrierId, 'loadCarrierId')
  const now = nowIso()
  const billNumber = optionalString(input.billNumber, 64)
  const billDate = dateOf(input.billDate, 'billDate', now.slice(0, 10))
  const billedCents = optionalInteger(input.billedCents, { min: 0, label: 'billedCents' })
  const dueAtInput = optionalString(input.dueAt, 10)
  const documentId = optionalString(input.documentId, 64)
  const note = optionalString(input.note, MAX_NOTE)
  const approve = optionalBoolean(input.approve) ?? false
  const acknowledged = input.acknowledgeWarnings == null
    ? []
    : assertArrayOf<string>(input.acknowledgeWarnings, 'acknowledgeWarnings', (item, index) =>
        assertString(item, `acknowledgeWarnings[${index}]`), 20)

  const context = await readAssignmentContext(loadCarrierId)
  const readiness = billReadiness({
    loadCarrier: context.loadCarrier,
    load: context.load,
    carrier: context.carrier,
    shipment: context.shipment,
    charges: context.charges,
    existingBills: context.existingBills,
  })
  if (!readiness.ready) throw new Error(readiness.reasons.join(' '))

  if (documentId) {
    const doc = context.documents.find((row) => row.id === documentId)
    if (!doc) throw new Error('That document does not belong to this shipment')
    if (doc.type !== 'CARRIER_INVOICE') throw new Error(`${doc.name} is not a carrier invoice`)
    if (doc.status !== 'ACTIVE') throw new Error(`${doc.name} is void`)
    if (doc.reviewStatus === 'PENDING' || doc.reviewStatus === 'REJECTED') {
      throw new Error(`${doc.name} has not been accepted yet`)
    }
  }

  const id = billIdFor(loadCarrierId, context.existingBills.length)
  const bill = buildSnapshot(
    context,
    { id, billNumber, billDate, billedCents, dueAt: dueAtInput ?? null, documentId, note },
    caller,
    now,
  )
  if (bill.dueAt < bill.billDate) throw new Error('The due date cannot be before the bill date')

  const gate = carrierGateFor(context)

  if (approve) {
    // "Record and approve" is still an approval, with the same acknowledgements. Whoever
    // holds Accounts payable may approve (Ryne 2026-11-12: page access is every action).
    const check = approvalReadiness({
      bill,
      loadCarrier: context.loadCarrier,
      load: context.load,
      carrier: context.carrier,
      gate,
      payee: { kind: bill.payeeKind, paymentMethodId: bill.paymentMethodId ?? null, remitTo: bill.remitTo ?? null },
      settings: context.settings,
      // The router admitted this caller to Accounts payable, which is every action on it.
    isAdmin: true,
    })
    if (check.blocks.length > 0) throw new Error(check.blocks.join(' '))
    const unacknowledged = check.warnings.filter((warning) => !acknowledged.includes(warning.key))
    if (unacknowledged.length > 0) {
      throw new Error(
        `Acknowledge before approving: ${unacknowledged.map((w) => w.message).join(' ')} Record the bill and approve it from the bill itself.`,
      )
    }
    bill.status = 'TO_BE_PAID'
    bill.approvedAt = now
    bill.approvedBy = caller.email
    bill.approvalWarnings = check.warnings.map((warning) => warning.key)
  }

  const writes: TransactWriteItem[] = [
    putTx(CARRIER_BILL_TABLE_NAME, { ...(bill as unknown as Row), __typename: 'CarrierBill', createdAt: now, updatedAt: now }),
    updateTx(
      LOAD_CARRIER_TABLE_NAME,
      loadCarrierId,
      {
        apStatus: bill.status === 'TO_BE_PAID' ? 'TO_BE_PAID' : 'IN_REVIEW',
        invoiceId: id,
        chargesFinalizedAt: now,
        apStatusChangedAt: now,
        apOpen: 'OPEN',
        apBalanceCents: bill.netCents,
        updatedAt: now,
        updatedBy: caller.email,
      },
      {
        condition: `#kind = :carrier AND #apStatus = :awaiting AND ${unsetCondition('invoiceId')}`,
        extraValues: {
          ':carrier': { S: 'CARRIER' },
          ':awaiting': { S: 'AWAITING_INVOICE' },
          ':nullType': NULL_TYPE_VALUE,
        },
      },
    ),
  ]
  const update = writes[1].Update
  if (update?.ExpressionAttributeNames) {
    update.ExpressionAttributeNames['#kind'] = 'kind'
    update.ExpressionAttributeNames['#apStatus'] = 'apStatus'
  }

  await transact(writes, 'carrier bill')
  await writeAudit('CarrierBill', id, 'RECORD_BILL', caller, {
    loadCarrierId,
    carrierId: bill.carrierId,
    grossCents: bill.grossCents,
    netCents: bill.netCents,
    billedCents: bill.billedCents,
    approved: bill.status === 'TO_BE_PAID',
  })
  // Step I. Billing a carrier finalizes that leg's charges, which is the cost
  // half of every percent-of-profit commission on the order.
  await runCommissionsForOrder(context.load?.orderId ?? null, caller, 'RERUN')
  return { bill: (await getById(CARRIER_BILL_TABLE_NAME, id)) ?? {}, gate: gate as unknown as Row }
}

/** Today in Chicago, YYYY-MM-DD: the business day a quick-pay selection counts from. */
function chicagoToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

async function readBill(billId: string): Promise<CarrierBillRecord> {
  const row = await getById(CARRIER_BILL_TABLE_NAME, billId)
  if (!row) throw new Error(`Bill not found: ${billId}`)
  return row as unknown as CarrierBillRecord
}

/**
 * What approving writes onto a bill that had no payee. A factor is never discounted, so a payee that turns
 * out to be a factor takes the quick-pay fee off again and the net, balance and amounts follow.
 */
function adoptedPayeeFields(
  bill: CarrierBillRecord,
  payee: { kind: CarrierBillRecord['payeeKind']; paymentMethodId: string | null; remitTo: CarrierBillRecord['remitTo'] | null },
): Row {
  const fields: Row = {
    payeeKind: payee.kind,
    paymentMethodId: payee.paymentMethodId,
    remitTo: payee.remitTo as unknown as Row,
  }
  if (payee.kind !== bill.payeeKind) {
    const money = rebilledMoney({ ...bill, payeeKind: payee.kind }, bill.grossCents)
    fields.quickPayFeeCents = money.quickPayFeeCents
    fields.netCents = money.netCents
    fields.balanceCents = money.balanceCents
  }
  return fields
}

export async function approveBill(input: Row, caller: Caller): Promise<Row> {
  return approveBillWith(input, caller, false)
}

/**
 * There is no separate review step any more (Ryne 2026-11-19): a bill that has its invoice date is reviewed. A bill still
 * stored as IN_REVIEW with real dates is approved on the spot, the first time anything needs it approved (selecting it,
 * paying it, or recording its dates). Nothing blocks and no warning needs acknowledging; whatever the old review would have
 * flagged is kept on the bill as `approvalWarnings`, and the audit entry says it was automatic.
 */
export async function autoApproveBill(billId: string, caller: Caller): Promise<void> {
  const bill = await readBill(billId)
  if (bill.status !== 'IN_REVIEW' || bill.datesPending === true) return
  await approveBillWith({ billId }, caller, true)
}

async function approveBillWith(input: Row, caller: Caller, auto: boolean): Promise<Row> {
  const billId = assertString(input.billId, 'billId')
  const acknowledged = input.acknowledgeWarnings == null
    ? []
    : assertArrayOf<string>(input.acknowledgeWarnings, 'acknowledgeWarnings', (item, index) =>
        assertString(item, `acknowledgeWarnings[${index}]`), 20)
  const docsOverrideNote = optionalString(input.docsOverrideNote, MAX_NOTE)

  const bill = await readBill(billId)
  if (bill.status === 'VOID') throw new Error('That bill is void')
  if (bill.status !== 'IN_REVIEW') throw new Error('Only a bill in review can be approved')

  const context = await readAssignmentContext(bill.loadCarrierId)
  const gate = carrierGateFor(context)
  const now = nowIso()

  // A paperwork override carries a reason, and it is applied to the bill BEFORE the gate
  // is judged — otherwise the override could never clear the block it exists for. Anyone
  // the router let onto Accounts payable may make it (page access is every action).
  const overriding = Boolean(docsOverrideNote) && gate.missing.length > 0
  const judged: CarrierBillRecord = overriding ? { ...bill, docsOverrideAt: now } : bill

  // An imported bill carries no payee; it is judged against the carrier's payment method as it stands, and
  // approving writes that payee onto the bill (a bill that already names one keeps it).
  const { payee, adopted } = effectiveBillPayee(bill, context.carrier, context.methods)

  const check = approvalReadiness({
    bill: judged,
    loadCarrier: context.loadCarrier,
    load: context.load,
    carrier: context.carrier,
    gate,
    payee,
    settings: context.settings,
    // The router admitted this caller to Accounts payable, which is every action on it.
    isAdmin: true,
  })
  if (!auto && check.blocks.length > 0) throw new Error(check.blocks.join(' '))
  const unacknowledged = auto ? [] : check.warnings.filter((warning) => !acknowledged.includes(warning.key))
  if (unacknowledged.length > 0) {
    throw new Error(`Acknowledge before approving: ${unacknowledged.map((w) => w.message).join(' ')}`)
  }

  await transact(
    [
      updateTx(
        CARRIER_BILL_TABLE_NAME,
        billId,
        {
          status: 'TO_BE_PAID',
          approvedAt: now,
          approvedBy: caller.email,
          approvalWarnings: [...check.blocks.map(() => 'AUTO_BLOCK_SKIPPED'), ...check.warnings.map((warning) => warning.key)].slice(0, 20),
          ...(overriding
            ? { docsOverrideAt: now, docsOverrideBy: caller.email, docsOverrideNote }
            : {}),
          ...(adopted ? { ...adoptedPayeeFields(bill, payee) } : {}),
          updatedAt: now,
          updatedBy: caller.email,
          version: (bill.version ?? 1) + 1,
        },
        {
          // Somebody voiding or paying this bill between the read and the write loses
          // here rather than approving a row that has moved on.
          condition: 'attribute_exists(id) AND version = :expectedVersion AND #status = :inReview',
          extraValues: { ':expectedVersion': { N: String(bill.version ?? 1) }, ':inReview': { S: 'IN_REVIEW' } },
        },
      ),
      updateTx(
        LOAD_CARRIER_TABLE_NAME,
        bill.loadCarrierId,
        { apStatus: 'TO_BE_PAID', invoiceId: billId, apStatusChangedAt: now, updatedAt: now, updatedBy: caller.email },
        assignmentOwnedBy(billId),
      ),
    ],
    'bill approval',
  )
  await writeAudit('CarrierBill', billId, auto ? 'AUTO_APPROVE_BILL' : 'APPROVE_BILL', caller, {
    acknowledged,
    ...(auto ? { automatic: true, skippedBlocks: check.blocks } : {}),
    docsOverrideNote,
    netCents: bill.netCents,
    ...(adopted
      ? { payeeAdopted: { paymentMethodId: payee.paymentMethodId, kind: payee.kind, name: payee.remitTo?.name ?? null, method: payee.remitTo?.method ?? null } }
      : {}),
  })
  // Step I. Approving the bill is the last word on this leg's cost.
  await runCommissionsForOrder(context.load?.orderId ?? null, caller, 'RERUN')
  return { bill: (await getById(CARRIER_BILL_TABLE_NAME, billId)) ?? {} }
}

export async function unapproveBill(input: Row, caller: Caller): Promise<Row> {
  const billId = assertString(input.billId, 'billId')
  const reason = optionalString(input.reason, MAX_NOTE)
  if (!reason) throw new Error('Taking a bill back to review needs a reason')

  const bill = await readBill(billId)
  if (bill.status !== 'TO_BE_PAID') throw new Error('Only an approved, unpaid bill can be taken back to review')
  if ((bill.paidCents ?? 0) + (bill.creditedCents ?? 0) > 0) {
    throw new Error('Money has already been applied to this bill; reverse the payment first')
  }

  const now = nowIso()
  await transact(
    [
      updateTx(
        CARRIER_BILL_TABLE_NAME,
        billId,
        {
          status: 'IN_REVIEW',
          note: reason,
          updatedAt: now,
          updatedBy: caller.email,
          version: (bill.version ?? 1) + 1,
        },
        {
          remove: ['approvedAt', 'approvedBy', 'selectedForPayment', 'selectedAt', 'selectedBy'],
          condition: 'version = :expectedVersion AND paidCents = :paid AND creditedCents = :credited',
          extraValues: {
            ':expectedVersion': { N: String(bill.version ?? 1) },
            ':paid': { N: String(bill.paidCents ?? 0) },
            ':credited': { N: String(bill.creditedCents ?? 0) },
          },
        },
      ),
      updateTx(
        LOAD_CARRIER_TABLE_NAME,
        bill.loadCarrierId,
        { apStatus: 'IN_REVIEW', invoiceId: billId, apStatusChangedAt: now, updatedAt: now, updatedBy: caller.email },
        assignmentOwnedBy(billId),
      ),
    ],
    'bill unapproval',
  )
  await writeAudit('CarrierBill', billId, 'UNAPPROVE_BILL', caller, { reason })
  return { bill: (await getById(CARRIER_BILL_TABLE_NAME, billId)) ?? {} }
}

/**
 * The only way back out of a recorded bill.
 *
 * The row is kept, marked VOID — an immutable ledger does not forget what it was
 * told — and the assignment is released: AWAITING_INVOICE again, `invoiceId` cleared,
 * `chargesFinalizedAt` REMOVEd so the carrier-side charges can be corrected and the
 * bill re-recorded. Refused the moment any money has touched it.
 */
export async function voidBill(input: Row, caller: Caller): Promise<Row> {
  return releaseBill(input, caller, 'void')
}

/** Why a payable is deleted: the dropdown on the Delete bill dialog, stored as the readable label. */
export const BILL_DELETE_REASONS: Record<string, string> = {
  DUPLICATE: 'Duplicate',
  WRONG_CARRIER: 'Wrong carrier',
  LOAD_CANCELLED: 'Load cancelled',
  ENTERED_IN_ERROR: 'Entered in error',
  OTHER: 'Other',
}

/**
 * Delete a payable (Ryne 2026-11-18). The same release as a void: the row is KEPT, marked VOID (the ledger does not
 * forget what it was told), taken off every open list and the pay run, and the assignment goes back to
 * AWAITING_INVOICE so a fresh bill can be recorded. What a delete adds is a coded reason and a line on the SHIPMENT's
 * own history saying who deleted which bill, when and why. It never touches the load's carrier pay lines, the
 * customer's invoice or any payment, and it is refused once money has touched the bill.
 */
export async function deleteBill(input: Row, caller: Caller): Promise<Row> {
  return releaseBill(input, caller, 'delete')
}

async function releaseBill(input: Row, caller: Caller, mode: 'void' | 'delete'): Promise<Row> {
  const billId = assertString(input.billId, 'billId')
  let reason = optionalString(input.reason, MAX_NOTE)
  let reasonCode: string | null = null
  if (mode === 'delete') {
    reasonCode = optionalString(input.reasonCode, 40)?.toUpperCase() ?? null
    if (!reasonCode || !Object.prototype.hasOwnProperty.call(BILL_DELETE_REASONS, reasonCode)) throw new Error('Pick why the bill is being deleted')
    if (reasonCode === 'OTHER' && !reason) throw new Error('Say why the bill is being deleted')
    reason = reason ? `${BILL_DELETE_REASONS[reasonCode]}: ${reason}` : BILL_DELETE_REASONS[reasonCode]
  }
  if (!reason) throw new Error(mode === 'delete' ? 'Deleting a bill needs a reason' : 'Voiding a bill needs a reason')

  const bill = await readBill(billId)
  if (bill.status === 'VOID') throw new Error(mode === 'delete' ? 'That bill is already deleted' : 'That bill is already void')
  if (bill.status === 'PAID' || bill.status === 'PARTIAL') {
    throw new Error('Money has already been applied to this bill; reverse the payment first')
  }
  if ((bill.paidCents ?? 0) + (bill.creditedCents ?? 0) > 0) {
    throw new Error('Money has already been applied to this bill; reverse the payment first')
  }

  const now = nowIso()
  await transact(
    [
      updateTx(
        CARRIER_BILL_TABLE_NAME,
        billId,
        {
          status: 'VOID',
          voidedAt: now,
          voidedBy: caller.email,
          voidReason: reason,
          balanceCents: 0,
          updatedAt: now,
          updatedBy: caller.email,
          version: (bill.version ?? 1) + 1,
        },
        {
          // `apOpen` must LEAVE the row, never become null: a NULL in an index key is
          // rejected outright (step C, BUILD_LOG 32d3eec).
          // A deleted bill also leaves the pay run it was selected into.
          remove: ['apOpen', 'selectedForPayment', 'selectedAt', 'selectedBy'],
          condition: 'version = :expectedVersion AND paidCents = :paid AND creditedCents = :credited',
          extraValues: {
            ':expectedVersion': { N: String(bill.version ?? 1) },
            ':paid': { N: String(bill.paidCents ?? 0) },
            ':credited': { N: String(bill.creditedCents ?? 0) },
          },
        },
      ),
      updateTx(
        LOAD_CARRIER_TABLE_NAME,
        bill.loadCarrierId,
        {
          apStatus: 'AWAITING_INVOICE',
          apStatusChangedAt: now,
          invoiceId: null,
          apBalanceCents: null,
          updatedAt: now,
          updatedBy: caller.email,
        },
        {
          remove: ['chargesFinalizedAt'],
          ...assignmentOwnedBy(billId),
        },
      ),
    ],
    mode === 'delete' ? 'bill delete' : 'bill void',
  )
  await writeAudit('CarrierBill', billId, mode === 'delete' ? 'DELETE_BILL' : 'VOID_BILL', caller, { reason, ...(reasonCode ? { reasonCode } : {}), netCents: bill.netCents })
  // The shipment keeps its own record of it: the History tab and the Activity block read the shipment's entries, and
  // the bill row alone would not say anything on the load it was deleted from.
  if (bill.shipmentId) {
    await writeAudit('SHIPMENT', bill.shipmentId, mode === 'delete' ? 'CARRIER_BILL_DELETED' : 'CARRIER_BILL_VOIDED', caller, {
      bill: bill.billNumber ?? bill.id,
      billId,
      carrier: bill.carrierName ?? null,
      pro: bill.shipmentNumber ?? bill.loadNumber ?? null,
      amountCents: bill.netCents ?? null,
      status: { from: bill.status, to: 'VOID' },
      why: reason,
    })
  }
  return { bill: (await getById(CARRIER_BILL_TABLE_NAME, billId)) ?? {} }
}

/**
 * Set a bill's invoice date, due date and (optionally) the carrier's invoice number.
 *
 * This is how a bill created by Move to billing (`datesPending`) gets its real dates from the carrier's
 * invoice, and it clears the pending flag, which is what lets approval go ahead. It also corrects the dates
 * of any other bill still IN_REVIEW. Once a bill is approved or has money on it the dates are part of what
 * was approved and paid against, so the way to change them is Unapprove (or Void and re-record).
 *
 * `quickPayDays` is optional. Left out, quick pay is untouched. 2 or 10 puts the bill on AP quick pay in the same
 * write: the fee comes off what we pay, the terms become those days and the due date is the invoice date plus them
 * (whatever `dueAt` says), so the dates and the discount can never be saved apart. 0 or null takes the bill back
 * to standard terms. A factored carrier is never discounted.
 */
export async function setBillDates(input: Row, caller: Caller): Promise<Row> {
  const billId = assertString(input.billId, 'billId')
  const billDate = dateOf(input.billDate, 'billDate', '')
  const typedDueAt = dateOf(input.dueAt, 'dueAt', '')
  if (!billDate) throw new Error('The invoice date is required')
  if (!typedDueAt) throw new Error('The due date is required')
  if (typedDueAt < billDate) throw new Error('The due date cannot be before the invoice date')
  const billNumber = optionalString(input.billNumber, 64)
  // Present (even as null or 0) means "set quick pay as I say"; absent means leave it alone.
  const quickPayRequested = Object.prototype.hasOwnProperty.call(input, 'quickPayDays')
  const quickPayDays = quickPayRequested ? optionalInteger(input.quickPayDays, { min: 0, label: 'quickPayDays' }) : null
  const option = quickPayDays ? apQuickPayOption(quickPayDays) : null
  // Present means "flag or clear the amount mismatch as I say"; absent leaves it alone.
  const mismatchRequested = Object.prototype.hasOwnProperty.call(input, 'invoiceAmountCents')
  const invoiceAmountTyped = mismatchRequested ? optionalInteger(input.invoiceAmountCents, { min: 1, label: 'invoiceAmountCents' }) : null
  if (quickPayDays && !option) throw new Error(`${quickPayDays} days is not one of the quick-pay options (2 days at 6%, 10 days at 3%)`)

  const bill = await readBill(billId)
  // A dated bill is approved at once (no review step), so its dates stay correctable until it is on a pay run or paid.
  if (bill.status === 'VOID') throw new Error('That bill is void')
  if (bill.status !== 'IN_REVIEW' && !(bill.status === 'TO_BE_PAID' && bill.selectedForPayment !== true)) {
    throw new Error('The dates of a bill on a pay run or with money applied cannot change; take it off the pay run first')
  }
  if ((bill.paidCents ?? 0) + (bill.creditedCents ?? 0) > 0) {
    throw new Error('Money has already been applied to this bill; its dates cannot change')
  }
  if (option && bill.payeeKind === 'FACTOR') {
    throw new Error('This carrier is paid through a factor; quick pay does not apply to a factored bill')
  }

  // Quick pay touches the bill and its assignment together, as SET_BILL_QUICK_PAY does.
  const changesQuickPay = quickPayRequested && (option != null || bill.quickPay === true)
  const context = changesQuickPay ? await readAssignmentContext(bill.loadCarrierId) : null
  const quickPay = option != null
  const termsDays = !changesQuickPay ? null
    : option ? option.days
    : billTermsDays({ ...context!.loadCarrier, quickPay: false }, context!.carrier, context!.settings)
  const money = changesQuickPay
    ? rebilledMoney({ ...bill, quickPay, quickPayFeeBps: option?.feeBps ?? null }, bill.grossCents)
    : null
  // Quick pay sets the due date: the invoice date plus the quick-pay days, whatever the form said.
  const dueAt = option ? billDueDate(billDate, option.days) : typedDueAt

  const now = nowIso()
  await transact(
    [
      ...(changesQuickPay && money ? [updateTx(
        LOAD_CARRIER_TABLE_NAME,
        bill.loadCarrierId,
        {
          quickPay,
          quickPayDays: option?.days ?? null,
          quickPayFeeBps: option?.feeBps ?? null,
          quickPayFeeCents: option ? money.quickPayFeeCents : null,
          updatedAt: now,
          updatedBy: caller.email,
        },
        { condition: 'attribute_exists(id)' },
      )] : []),
      updateTx(
        CARRIER_BILL_TABLE_NAME,
        billId,
        {
          billDate,
          billMonth: billDate.slice(0, 7),
          dueAt,
          ...(billNumber ? { billNumber } : {}),
          ...(changesQuickPay && money ? {
            quickPay,
            quickPayDays: option?.days ?? null,
            quickPayFeeBps: option?.feeBps ?? null,
            quickPayFeeCents: money.quickPayFeeCents,
            netCents: money.netCents,
            balanceCents: money.balanceCents,
            termsDays,
          } : {}),
          datesPending: false,
          // Only a difference is kept: an invoice amount equal to the payable is no mismatch.
          ...(mismatchRequested ? { invoiceAmountCents: invoiceAmountTyped != null && invoiceAmountTyped !== bill.grossCents ? invoiceAmountTyped : null } : {}),
          // Written unchanged so the condition below can name it (`status` is a reserved word).
          status: bill.status,
          updatedAt: now,
          updatedBy: caller.email,
          version: (bill.version ?? 1) + 1,
        },
        {
          condition: '#status = :status AND version = :expectedVersion',
          extraValues: {
            ':expectedVersion': { N: String(bill.version ?? 1) },
          },
        },
      ),
    ],
    'bill dates',
  )
  await writeAudit('CarrierBill', billId, 'SET_BILL_DATES', caller, {
    from: { billDate: bill.billDate, dueAt: bill.dueAt, billNumber: bill.billNumber ?? null, datesPending: bill.datesPending === true, ...(mismatchRequested ? { invoiceAmountCents: bill.invoiceAmountCents ?? null } : {}), ...(changesQuickPay ? { quickPayDays: bill.quickPayDays ?? null, feeCents: bill.quickPayFeeCents ?? 0, netCents: bill.netCents } : {}) },
    to: { billDate, dueAt, billNumber: billNumber ?? bill.billNumber ?? null, ...(mismatchRequested ? { invoiceAmountCents: invoiceAmountTyped != null && invoiceAmountTyped !== bill.grossCents ? invoiceAmountTyped : null } : {}), ...(changesQuickPay && money ? { quickPayDays: option?.days ?? null, feeCents: money.quickPayFeeCents, netCents: money.netCents } : {}) },
  })
  // Recording the invoice date is the review: the bill is approved now. If that step fails the dates stand and the
  // bill is approved the first time it is selected or paid.
  try { await autoApproveBill(billId, caller) } catch (err) { console.warn('auto-approve after dates failed', billId, err instanceof Error ? err.message : err) }
  return { bill: (await getById(CARRIER_BILL_TABLE_NAME, billId)) ?? {} }
}

/**
 * Send a bill back to Expected: it forgets its invoice date and due date and waits for the carrier's invoice again.
 *
 * Aging is where a bill sits once it has real dates, so "return to Expected" is the way out of Aging when the dates
 * were wrong or the invoice is not really in. The bill goes back to IN_REVIEW with `datesPending` set, the placeholder
 * dates it was created with (its recorded day, due by the carrier's standard terms), and any quick pay taken off, so
 * the amount owed is the original carrier pay again. An approved bill is taken back to review in the same write.
 * Refused once money has touched it, for a bill on a pay run (take it off first) and for a bill already in Expected.
 */
export async function returnBillToExpected(input: Row, caller: Caller): Promise<Row> {
  const billId = assertString(input.billId, 'billId')
  const reason = optionalString(input.reason, MAX_NOTE) ?? 'Returned to Expected'

  const bill = await readBill(billId)
  const lock = billMoneyLockReason(bill, { allowApproved: true })
  if (lock) throw new Error(lock)
  if (bill.datesPending === true && bill.status === 'IN_REVIEW') throw new Error('That bill is already in Expected')

  const context = await readAssignmentContext(bill.loadCarrierId)
  const termsDays = billTermsDays({ ...context.loadCarrier, quickPay: false }, context.carrier, context.settings)
  const billDate = String(bill.recordedAt ?? '').slice(0, 10) || bill.billDate
  const dueAt = billDueDate(billDate, termsDays)
  const money = rebilledMoney({ ...bill, quickPay: false, quickPayFeeBps: null }, bill.grossCents)

  const now = nowIso()
  await transact(
    [
      updateTx(
        CARRIER_BILL_TABLE_NAME,
        billId,
        {
          status: 'IN_REVIEW',
          datesPending: true,
          billDate,
          billMonth: billDate.slice(0, 7),
          dueAt,
          termsDays,
          quickPay: false,
          quickPayDays: null,
          quickPayFeeBps: null,
          quickPayFeeCents: 0,
          netCents: money.netCents,
          balanceCents: money.balanceCents,
          note: reason,
          updatedAt: now,
          updatedBy: caller.email,
          version: (bill.version ?? 1) + 1,
        },
        {
          remove: ['approvedAt', 'approvedBy', 'selectedForPayment', 'selectedAt', 'selectedBy'],
          condition: 'version = :expectedVersion AND paidCents = :paid AND creditedCents = :credited',
          extraValues: {
            ':expectedVersion': { N: String(bill.version ?? 1) },
            ':paid': { N: String(bill.paidCents ?? 0) },
            ':credited': { N: String(bill.creditedCents ?? 0) },
          },
        },
      ),
      updateTx(
        LOAD_CARRIER_TABLE_NAME,
        bill.loadCarrierId,
        {
          apStatus: 'IN_REVIEW',
          invoiceId: billId,
          apStatusChangedAt: now,
          quickPay: false,
          quickPayDays: null,
          quickPayFeeBps: null,
          quickPayFeeCents: null,
          updatedAt: now,
          updatedBy: caller.email,
        },
        assignmentOwnedBy(billId),
      ),
    ],
    'return bill to expected',
  )
  await writeAudit('CarrierBill', billId, 'RETURN_BILL_TO_EXPECTED', caller, {
    reason,
    from: { status: bill.status, billDate: bill.billDate, dueAt: bill.dueAt, quickPayDays: bill.quickPayDays ?? null, feeCents: bill.quickPayFeeCents ?? 0, netCents: bill.netCents },
    to: { status: 'IN_REVIEW', billDate, dueAt, quickPayDays: null, feeCents: 0, netCents: money.netCents },
  })
  return { bill: (await getById(CARRIER_BILL_TABLE_NAME, billId)) ?? {} }
}

/**
 * Put a bill on AP quick pay (2 days at 6%, 10 days at 3%) or back on the carrier's standard terms.
 *
 * The fee comes off what we pay the carrier: net = gross − fee. Terms become the quick-pay days. A bill still
 * waiting on its invoice date does not need one (Ryne 2026-11-30): selecting quick pay makes that day (Chicago date)
 * its invoice date, due that day plus 2 or 10, clears `datesPending` and approves it, which moves it from Expected to
 * Aging in the same step. A bill that already has its real invoice date keeps it: due that date plus 2 or 10. Back on
 * standard terms the terms are the carrier's own (assignment, then carrier, then org default), counted from the
 * bill's date.
 * Refused once money has moved or the bill is on a pay run, and for a factored carrier, whom we never discount.
 * The assignment's quick-pay cache is written in the same transaction so the rate con and a later charge change
 * agree with the bill.
 */
export async function setBillQuickPay(input: Row, caller: Caller): Promise<Row> {
  const billId = assertString(input.billId, 'billId')
  const days = optionalInteger(input.quickPayDays, { min: 0, label: 'quickPayDays' })
  const option = days ? apQuickPayOption(days) : null
  if (days && !option) throw new Error(`${days} days is not one of the quick-pay options (2 days at 6%, 10 days at 3%)`)

  const bill = await readBill(billId)
  const lock = billMoneyLockReason(bill, { allowApproved: true })
  if (lock) throw new Error(lock)
  if (option && bill.payeeKind === 'FACTOR') {
    throw new Error('This carrier is paid through a factor; quick pay does not apply to a factored bill')
  }

  const context = await readAssignmentContext(bill.loadCarrierId)
  const quickPay = option != null
  const termsDays = option
    ? option.days
    : billTermsDays({ ...context.loadCarrier, quickPay: false }, context.carrier, context.settings)
  const money = rebilledMoney({ ...bill, quickPay, quickPayFeeBps: option?.feeBps ?? null }, bill.grossCents)
  // Quick pay terms run from the day it was selected. A bill with no real invoice date takes that day as its
  // date, so it needs no date from AP and leaves Expected at once.
  const selectedDay = chicagoToday()
  const datesFromSelection = option != null && bill.datesPending === true && bill.status === 'IN_REVIEW'
  const billDate = datesFromSelection ? selectedDay : bill.billDate
  // A bill with a real invoice date keeps its rule: that date plus the terms.
  const dueAt = datesFromSelection ? billDueDate(selectedDay, option!.days) : billDueDate(bill.billDate, termsDays)

  const now = nowIso()
  await transact(
    [
      updateTx(
        CARRIER_BILL_TABLE_NAME,
        billId,
        {
          quickPay,
          quickPayDays: option?.days ?? null,
          quickPayFeeBps: option?.feeBps ?? null,
          quickPayFeeCents: money.quickPayFeeCents,
          netCents: money.netCents,
          balanceCents: money.balanceCents,
          termsDays,
          dueAt,
          ...(datesFromSelection ? { billDate, billMonth: billDate.slice(0, 7), datesPending: false } : {}),
          // Written unchanged so the condition below can name it (`status` is a reserved word).
          status: bill.status,
          updatedAt: now,
          updatedBy: caller.email,
          version: (bill.version ?? 1) + 1,
        },
        {
          condition: '#status = :status AND version = :expectedVersion',
          extraValues: { ':expectedVersion': { N: String(bill.version ?? 1) } },
        },
      ),
      updateTx(
        LOAD_CARRIER_TABLE_NAME,
        bill.loadCarrierId,
        {
          quickPay,
          quickPayDays: option?.days ?? null,
          quickPayFeeBps: option?.feeBps ?? null,
          quickPayFeeCents: option ? money.quickPayFeeCents : null,
          updatedAt: now,
          updatedBy: caller.email,
        },
        { condition: 'attribute_exists(id)' },
      ),
    ],
    'bill quick pay',
  )
  await writeAudit('CarrierBill', billId, 'SET_BILL_QUICK_PAY', caller, {
    from: { quickPay: bill.quickPay === true, quickPayDays: bill.quickPayDays ?? null, feeCents: bill.quickPayFeeCents, netCents: bill.netCents, dueAt: bill.dueAt, ...(datesFromSelection ? { billDate: bill.billDate, datesPending: true } : {}) },
    to: { quickPay, quickPayDays: option?.days ?? null, feeCents: money.quickPayFeeCents, netCents: money.netCents, dueAt, ...(datesFromSelection ? { billDate, datesPending: false, datesFrom: 'quick pay selected' } : {}) },
  })
  // With its dates set the bill is reviewed; approve it now so it lands in Aging. If that step fails the dates stand and
  // the bill is approved the first time it is selected or paid (same as recording dates).
  if (datesFromSelection) {
    try { await autoApproveBill(billId, caller) } catch (err) { console.warn('auto-approve after quick pay failed', billId, err instanceof Error ? err.message : err) }
  }
  return { bill: (await getById(CARRIER_BILL_TABLE_NAME, billId)) ?? {} }
}

const MAX_SELECT_BILLS = 200

/**
 * Put approved bills on the next pay run. Only an approved, dated bill that still owes money
 * can be chosen: an unapproved one has not cleared its gates and a bill still waiting on its
 * invoice date has no due date to pay by. The rest are reported by id and reason rather than
 * failing the whole batch, so a mixed selection moves what it can.
 */
export async function selectBillsForPayment(input: Row, caller: Caller): Promise<Row> {
  const ids = assertArrayOf<string>(input.billIds, 'billIds', (item, index) => assertString(item, `billIds[${index}]`), MAX_SELECT_BILLS)
  if (ids.length === 0) throw new Error('Choose at least one bill')
  const selected: string[] = []
  const skipped: { billId: string; reason: string }[] = []
  for (const billId of [...new Set(ids)]) {
    let bill = await getById(CARRIER_BILL_TABLE_NAME, billId) as CarrierBillRecord | null
    if (bill && bill.status === 'IN_REVIEW' && bill.datesPending !== true) {
      try { await autoApproveBill(billId, caller); bill = await getById(CARRIER_BILL_TABLE_NAME, billId) as CarrierBillRecord | null } catch { /* reported below as not approved */ }
    }
    const reason = !bill ? 'Bill not found'
      : bill.status !== 'TO_BE_PAID' && bill.status !== 'PARTIAL' ? 'Only an approved bill can be selected for payment'
        : bill.datesPending === true ? 'Set the invoice date and due date first'
          : (bill.balanceCents ?? 0) <= 0 ? 'Nothing is owed on this bill'
            : null
    if (reason || !bill) { skipped.push({ billId, reason: reason ?? 'Bill not found' }); continue }
    if (bill.selectedForPayment === true) { selected.push(billId); continue }
    const now = nowIso()
    try {
      await transact(
        [
          updateTx(
            CARRIER_BILL_TABLE_NAME,
            billId,
            {
              selectedForPayment: true,
              selectedAt: now,
              selectedBy: caller.email,
              // Written unchanged so the condition below can name it (`status` is a reserved word).
              status: bill.status,
              updatedAt: now,
              updatedBy: caller.email,
              version: (bill.version ?? 1) + 1,
            },
            {
              condition: '#status = :status AND version = :expectedVersion',
              extraValues: { ':expectedVersion': { N: String(bill.version ?? 1) } },
            },
          ),
        ],
        'bill selection',
      )
      await writeAudit('CarrierBill', billId, 'SELECT_BILL_FOR_PAYMENT', caller, { balanceCents: bill.balanceCents })
      selected.push(billId)
    } catch (err) {
      skipped.push({ billId, reason: err instanceof Error ? err.message : 'Could not select the bill' })
    }
  }
  return { selected, skipped }
}

/** Take bills back off the pay run. Idempotent: a bill that is not selected is already there. */
export async function unselectBills(input: Row, caller: Caller): Promise<Row> {
  const ids = assertArrayOf<string>(input.billIds, 'billIds', (item, index) => assertString(item, `billIds[${index}]`), MAX_SELECT_BILLS)
  if (ids.length === 0) throw new Error('Choose at least one bill')
  const unselected: string[] = []
  const skipped: { billId: string; reason: string }[] = []
  for (const billId of [...new Set(ids)]) {
    const bill = await getById(CARRIER_BILL_TABLE_NAME, billId) as CarrierBillRecord | null
    if (!bill) { skipped.push({ billId, reason: 'Bill not found' }); continue }
    if (bill.selectedForPayment !== true) { unselected.push(billId); continue }
    const now = nowIso()
    try {
      await transact(
        [
          updateTx(
            CARRIER_BILL_TABLE_NAME,
            billId,
            { status: bill.status, updatedAt: now, updatedBy: caller.email, version: (bill.version ?? 1) + 1 },
            {
              remove: ['selectedForPayment', 'selectedAt', 'selectedBy'],
              condition: '#status = :status AND version = :expectedVersion',
              extraValues: { ':expectedVersion': { N: String(bill.version ?? 1) } },
            },
          ),
        ],
        'bill unselection',
      )
      await writeAudit('CarrierBill', billId, 'UNSELECT_BILL_FOR_PAYMENT', caller, {})
      unselected.push(billId)
    } catch (err) {
      skipped.push({ billId, reason: err instanceof Error ? err.message : 'Could not unselect the bill' })
    }
  }
  return { unselected, skipped }
}

export async function saveApSettings(input: Row, caller: Caller): Promise<Row> {
  const template = optionalString(input.remittanceEmailTemplate, 4000)
  if (template && !template.includes('{reference}')) {
    throw new Error('The remittance e-mail template must contain {reference}')
  }
  const docsRequired = input.apBillDocsRequired == null
    ? null
    : assertArrayOf<string>(input.apBillDocsRequired, 'apBillDocsRequired', (item, index) =>
        assertString(item, `apBillDocsRequired[${index}]`), 20)

  // The copy list: omitted leaves it alone, [] copies nobody, anything else must be valid e-mail addresses.
  let remittanceCc: string[] | null = null
  if (input.remittanceCcEmails != null) {
    const raw = assertArrayOf<string>(input.remittanceCcEmails, 'remittanceCcEmails', (item, index) =>
      assertString(item, `remittanceCcEmails[${index}]`), 10)
    remittanceCc = []
    for (const entry of raw) {
      const email = entry.trim().toLowerCase()
      if (!email) continue
      if (!isCcEmail(email)) throw new Error(`"${entry}" is not a valid e-mail address`)
      if (!remittanceCc.includes(email)) remittanceCc.push(email)
    }
  }

  const now = nowIso()
  const patch: Row = { __typename: 'TmsSettings', updatedAt: now, updatedBy: caller.email }
  if (template) patch.remittanceEmailTemplate = template
  if (remittanceCc) patch.remittanceCcEmails = remittanceCc
  if (docsRequired) patch.apBillDocsRequired = docsRequired
  const approvalAdminOnly = optionalBoolean(input.apApprovalAdminOnly)
  if (approvalAdminOnly != null) patch.apApprovalAdminOnly = approvalAdminOnly
  const postingAdminOnly = optionalBoolean(input.apPostingAdminOnly)
  if (postingAdminOnly != null) patch.apPostingAdminOnly = postingAdminOnly
  const requireRateCon = optionalBoolean(input.apRequireSignedRateCon)
  if (requireRateCon != null) patch.apRequireSignedRateCon = requireRateCon
  const termsDays = optionalInteger(input.defaultCarrierTermsDays, { min: 0, max: 365, label: 'defaultCarrierTermsDays' })
  if (termsDays != null) patch.defaultCarrierTermsDays = termsDays

  await transact([updateTx(SETTINGS_TABLE_NAME, SETTINGS_ID, patch)], 'AP settings')
  await writeAudit('TmsSettings', SETTINGS_ID, 'SAVE_AP_SETTINGS', caller, patch)
  return { settings: await getSettings() }
}

export { numberOrNull }
