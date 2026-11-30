/**
 * tms-finance-actions handler tests.
 *
 * Like the shipment router's suite, the DynamoDB mock is a small in-memory engine
 * rather than scripted responses — but this one also evaluates CONDITION expressions,
 * because conditions are the whole safety argument here. "A payment was applied" is
 * not the assertion that matters; "a payment was refused because the invoice had moved
 * under it" is. Every concurrency test below works by mutating a row between the read
 * and the write and watching the transaction lose.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { PDFDocument } from 'pdf-lib'

type Row = Record<string, unknown>

// ── Cognito ─────────────────────────────────────────────────────────────────
const cognitoSend = vi.hoisted(() => vi.fn())
vi.mock('@aws-sdk/client-cognito-identity-provider', () => {
  class CognitoIdentityProviderClient {
    send = cognitoSend
  }
  class AdminGetUserCommand {
    input: unknown
    constructor(input: unknown) {
      this.input = input
    }
  }
  return { CognitoIdentityProviderClient, AdminGetUserCommand }
})

// ── DynamoDB ────────────────────────────────────────────────────────────────
const TABLES = {
  invoice: 'Invoice-test',
  arPayment: 'ArPayment-test',
  order: 'Order-test',
  shipment: 'Shipment-test',
  load: 'Load-test',
  loadCarrier: 'LoadCarrier-test',
  financials: 'LoadFinancials-test',
  charge: 'LoadCharge-test',
  customer: 'Customer-test',
  division: 'Division-test',
  settings: 'TmsSettings-test',
  audit: 'AuditLog-test',
  factoring: 'FactoringItem-test',
  document: 'ShipmentDocument-test',
  notice: 'ShipmentNotice-test',
  carrierBill: 'CarrierBill-test',
  apPayment: 'ApPayment-test',
  carrier: 'Carrier-test',
  carrierMethod: 'CarrierPaymentMethod-test',
  carrierContact: 'CarrierContact-test',
  commission: 'Commission-test',
  payPeriod: 'CommissionPayPeriod-test',
  userProfile: 'UserProfile-test',
  integration: 'Integration-test',
}

const store = vi.hoisted(() => {
  process.env.INVOICE_TABLE_NAME = 'Invoice-test'
  process.env.AR_PAYMENT_TABLE_NAME = 'ArPayment-test'
  process.env.ORDER_TABLE_NAME = 'Order-test'
  process.env.SHIPMENT_TABLE_NAME = 'Shipment-test'
  process.env.LOAD_TABLE_NAME = 'Load-test'
  process.env.LOAD_CARRIER_TABLE_NAME = 'LoadCarrier-test'
  process.env.LOAD_FINANCIALS_TABLE_NAME = 'LoadFinancials-test'
  process.env.LOAD_CHARGE_TABLE_NAME = 'LoadCharge-test'
  process.env.CUSTOMER_TABLE_NAME = 'Customer-test'
  process.env.DIVISION_TABLE_NAME = 'Division-test'
  process.env.SETTINGS_TABLE_NAME = 'TmsSettings-test'
  process.env.AUDIT_LOG_TABLE_NAME = 'AuditLog-test'
  process.env.FACTORING_ITEM_TABLE_NAME = 'FactoringItem-test'
  process.env.SHIPMENT_DOCUMENT_TABLE_NAME = 'ShipmentDocument-test'
  process.env.SHIPMENT_NOTICE_TABLE_NAME = 'ShipmentNotice-test'
  process.env.CARRIER_BILL_TABLE_NAME = 'CarrierBill-test'
  process.env.AP_PAYMENT_TABLE_NAME = 'ApPayment-test'
  process.env.CARRIER_TABLE_NAME = 'Carrier-test'
  process.env.CARRIER_PAYMENT_METHOD_TABLE_NAME = 'CarrierPaymentMethod-test'
  process.env.CARRIER_CONTACT_TABLE_NAME = 'CarrierContact-test'
  process.env.COMMISSION_TABLE_NAME = 'Commission-test'
  process.env.COMMISSION_PAY_PERIOD_TABLE_NAME = 'CommissionPayPeriod-test'
  process.env.USER_PROFILE_TABLE_NAME = 'UserProfile-test'
  process.env.INTEGRATION_TABLE_NAME = 'Integration-test'
  process.env.BUCKET_NAME = 'bcat-test-bucket'
  process.env.FROM_ADDRESS = 'ai4bcat@gmail.com'
  return new Map<string, Map<string, Record<string, unknown>>>()
})

function table(name: string): Map<string, Row> {
  let t = store.get(name)
  if (!t) {
    t = new Map<string, Row>()
    store.set(name, t)
  }
  return t
}

/**
 * Division is the one table this router reads that is not keyed on `id`
 * (`amplify/data/resource.ts`, `.identifier(['key'])`). The real table answers a
 * GetItem whose `Key` names the wrong attribute with a ValidationException, not an
 * empty read, so the engine does the same: an id-keyed read of a division has to
 * fail here exactly as it fails in AWS.
 */
const KEY_ATTRIBUTE: Record<string, string> = { [TABLES.division]: 'key' }

function keyOf(tableName: string, key: Row): string {
  const attribute = KEY_ATTRIBUTE[tableName] ?? 'id'
  const value = key[attribute]
  if (typeof value !== 'string') {
    throw new Error(
      `ValidationException: The provided key element does not match the schema — ${tableName} is keyed on ${attribute}`,
    )
  }
  return value
}

class ConditionalCheckFailed extends Error {
  constructor(message: string) {
    super(`ConditionalCheckFailedException: ${message}`)
  }
}

class TransactionCanceled extends Error {
  constructor(message: string) {
    super(`TransactionCanceledException: ${message}`)
  }
}

interface UpdateSpec {
  TableName: string
  Key: Record<string, unknown>
  UpdateExpression: string
  ExpressionAttributeNames?: Record<string, string>
  ExpressionAttributeValues?: Record<string, unknown>
  ConditionExpression?: string
}

function updateClauses(expression: string): Record<string, string> {
  const clauses: Record<string, string> = {}
  for (const part of expression.split(/\s+(?=SET\s|ADD\s|REMOVE\s)/)) {
    const m = /^(SET|ADD|REMOVE)\s+(.*)$/s.exec(part.trim())
    if (m) clauses[m[1]] = m[2]
  }
  return clauses
}

/**
 * The conjunction (and the one disjunction) of simple predicates this router writes.
 *
 * Deliberately NOT a general expression parser: every condition in the handler is
 * simple enough to state in one line here, and a condition it could not evaluate shows
 * up as a failing test rather than a silently permissive mock.
 *
 * `attribute_not_exists` follows DynamoDB, NOT JavaScript: an attribute explicitly
 * stored as NULL EXISTS. `tms-shipment-actions` creates every order with
 * `invoiceId: null`, so a fake that treated null as absent would pass a condition the
 * real table refuses — which is exactly the bug this distinction caught.
 */
function conditionHolds(
  condition: string,
  row: Row | null,
  values: Row,
  names: Record<string, string>,
): boolean {
  const resolve = (token: string): string => (token.startsWith('#') ? names[token] ?? token : token)
  const term = (raw: string): boolean => {
    let text = raw.trim()
    while (text.startsWith('(') && matchingClose(text, 0) === text.length - 1) {
      text = text.slice(1, -1).trim()
    }
    const ors = splitTop(text, 'OR')
    if (ors.length > 1) return ors.some(term)
    const ands = splitTop(text, 'AND')
    if (ands.length > 1) return ands.every(term)

    let m = /^attribute_not_exists\(([#\w]+)\)$/.exec(text)
    if (m) return row == null || !(resolve(m[1]) in row)
    m = /^attribute_exists\(([#\w]+)\)$/.exec(text)
    if (m) return row != null && resolve(m[1]) in row
    m = /^attribute_type\(([#\w]+),\s*(:\w+)\)$/.exec(text)
    if (m) {
      if (row == null || !(resolve(m[1]) in row)) return false
      const actual = row[resolve(m[1])]
      const wanted = String(values[m[2]])
      if (wanted === 'NULL') return actual === null
      if (wanted === 'S') return typeof actual === 'string'
      if (wanted === 'N') return typeof actual === 'number'
      return false
    }
    m = /^([#\w]+)\s*(=|<>|>=|<=|>|<)\s*(:\w+)$/.exec(text)
    if (m) {
      if (!row) return false
      const actual = row[resolve(m[1])]
      const expected = values[m[3]]
      switch (m[2]) {
        case '=': return String(actual) === String(expected)
        case '<>': return String(actual) !== String(expected)
        case '>=': return Number(actual ?? 0) >= Number(expected)
        case '<=': return Number(actual ?? 0) <= Number(expected)
        case '>': return Number(actual ?? 0) > Number(expected)
        default: return Number(actual ?? 0) < Number(expected)
      }
    }
    throw new Error(`test engine cannot evaluate condition term: ${text}`)
  }
  return term(condition)
}

/** Index of the `)` closing the `(` at `from`, or -1. */
function matchingClose(expression: string, from: number): number {
  let depth = 0
  for (let i = from; i < expression.length; i += 1) {
    if (expression[i] === '(') depth += 1
    else if (expression[i] === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** Split on a keyword at paren depth zero, so `(a OR b) AND c` stays two terms. */
function splitTop(expression: string, keyword: string): string[] {
  const parts: string[] = []
  const needle = ` ${keyword} `
  let depth = 0
  let start = 0
  for (let i = 0; i < expression.length; i += 1) {
    const ch = expression[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (depth === 0 && expression.startsWith(needle, i)) {
      parts.push(expression.slice(start, i))
      start = i + needle.length
      i = start - 1
    }
  }
  parts.push(expression.slice(start))
  return parts.map((p) => p.trim()).filter(Boolean)
}

function applyUpdate(spec: UpdateSpec): Row {
  const t = table(spec.TableName)
  const key = unmarshall(spec.Key as never) as { id: string }
  const existing = t.get(key.id) ?? null
  const values = spec.ExpressionAttributeValues
    ? (unmarshall(spec.ExpressionAttributeValues as never) as Row)
    : {}
  const names = spec.ExpressionAttributeNames ?? {}
  const resolve = (token: string): string => (token.startsWith('#') ? names[token] ?? token : token)

  if (spec.ConditionExpression && !conditionHolds(spec.ConditionExpression, existing, values, names)) {
    throw new ConditionalCheckFailed(`${spec.TableName}/${key.id}: ${spec.ConditionExpression}`)
  }

  const next: Row = { ...(existing ?? { id: key.id }) }
  const clauses = updateClauses(spec.UpdateExpression)
  if (clauses.ADD) {
    for (const term of clauses.ADD.split(/,\s*/)) {
      const m = /^\s*([#\w]+)\s+(:\w+)\s*$/.exec(term)
      if (!m) continue
      const field = resolve(m[1])
      next[field] = Number(next[field] ?? 0) + Number(values[m[2]] ?? 0)
    }
  }
  if (clauses.SET) {
    for (const assignment of clauses.SET.split(/,\s*(?![^(]*\))/)) {
      const m = /^\s*([#\w]+)\s*=\s*(.+?)\s*$/.exec(assignment)
      if (!m) continue
      const field = resolve(m[1])
      const rhs = m[2]
      const ifNotExists = /^if_not_exists\(\s*([#\w]+)\s*,\s*(:\w+)\s*\)$/.exec(rhs)
      if (ifNotExists) {
        const target = resolve(ifNotExists[1])
        if (next[target] === undefined) next[target] = values[ifNotExists[2]]
        continue
      }
      next[field] = values[rhs]
    }
  }
  if (clauses.REMOVE) {
    for (const token of clauses.REMOVE.split(/,\s*/)) delete next[resolve(token.trim())]
  }
  t.set(key.id, next)
  return next
}

const send = vi.hoisted(() => vi.fn())
vi.mock('@aws-sdk/client-dynamodb', () => {
  class DynamoDBClient {
    send = send
  }
  const make = (type: string) =>
    class {
      input: Record<string, unknown>
      __type = type
      constructor(input: Record<string, unknown>) {
        this.input = input
      }
    }
  return {
    DynamoDBClient,
    GetItemCommand: make('Get'),
    BatchGetItemCommand: make('BatchGet'),
    PutItemCommand: make('Put'),
    UpdateItemCommand: make('Update'),
    QueryCommand: make('Query'),
    TransactWriteItemsCommand: make('Transact'),
    ScanCommand: make('Scan'),
  }
})

// ── S3 / presigner / SES ────────────────────────────────────────────────────
const s3Send = vi.hoisted(() => vi.fn())
vi.mock('@aws-sdk/client-s3', () => {
  class S3Client {
    send = s3Send
  }
  const make = (type: string) =>
    class {
      input: Record<string, unknown>
      __type = type
      constructor(input: Record<string, unknown>) {
        this.input = input
      }
    }
  return { S3Client, PutObjectCommand: make('PutObject'), GetObjectCommand: make('GetObject') }
})
const getSignedUrl = vi.hoisted(() => vi.fn())
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl }))

const sesSend = vi.hoisted(() => vi.fn())
vi.mock('@aws-sdk/client-sesv2', () => {
  class SESv2Client {
    send = sesSend
  }
  class SendEmailCommand {
    input: unknown
    constructor(input: unknown) {
      this.input = input
    }
  }
  return { SESv2Client, SendEmailCommand }
})

// Square credentials live behind the shipment router; the tests stand in for that door with the real one (`runSquareApi`) and hand it
// the stored credentials directly.
const squareCreds = vi.hoisted(() => ({ value: null as Record<string, string> | null }))

import { handler } from './handler'
import { setSquareTransport } from './square'
import { runSquareApi } from '../_shared/squareApi'
import { factoringRowFor } from '../../../src/lib/factorHandoff'

interface MockCommand {
  __type: string
  input: Record<string, unknown>
}

function runCommand(cmd: MockCommand): unknown {
  const input = cmd.input
  switch (cmd.__type) {
    case 'Get': {
      const key = unmarshall(input.Key as never) as Row
      const item = table(String(input.TableName)).get(keyOf(String(input.TableName), key))
      return { Item: item ? marshall(item, { removeUndefinedValues: true }) : undefined }
    }
    case 'Query': {
      const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>
      const values = unmarshall(input.ExpressionAttributeValues as never) as Row
      const cond = String(input.KeyConditionExpression)
      const token = cond.split(' ')[0]
      const field = names[token] ?? token
      const items = [...table(String(input.TableName)).values()].filter((i) => i[field] === values[':v'])
      return { Items: items.map((i) => marshall(i, { removeUndefinedValues: true })) }
    }
    case 'Put': {
      const item = unmarshall(input.Item as never) as Row
      const t = table(String(input.TableName))
      if (input.ConditionExpression === 'attribute_not_exists(id)' && t.has(String(item.id))) {
        throw new ConditionalCheckFailed(`${String(input.TableName)}/${String(item.id)} already exists`)
      }
      t.set(String(item.id), item)
      return {}
    }
    case 'Update':
      return { Attributes: marshall(applyUpdate(input as unknown as UpdateSpec), { removeUndefinedValues: true }) }
    case 'Scan':
      return { Items: [...table(String(input.TableName)).values()].map((i) => marshall(i, { removeUndefinedValues: true })) }
    case 'Transact': {
      const items = input.TransactItems as Record<string, Record<string, unknown>>[]
      const snapshot = new Map<string, Map<string, Row>>()
      for (const [name, t] of store) snapshot.set(name, new Map(t))
      try {
        for (const entry of items) {
          if (entry.Put) {
            const put = entry.Put as { TableName: string; Item: Record<string, unknown>; ConditionExpression?: string }
            const item = unmarshall(put.Item as never) as Row
            const t = table(put.TableName)
            if (put.ConditionExpression === 'attribute_not_exists(id)' && t.has(String(item.id))) {
              throw new ConditionalCheckFailed(`${put.TableName}/${String(item.id)} already exists`)
            }
            t.set(String(item.id), item)
          } else if (entry.Update) {
            applyUpdate(entry.Update as unknown as UpdateSpec)
          }
        }
      } catch (err) {
        store.clear()
        for (const [name, t] of snapshot) store.set(name, t)
        throw new TransactionCanceled(String((err as Error).message))
      }
      return {}
    }
    default:
      throw new Error(`unsupported command: ${cmd.__type}`)
  }
}

/** Every stored file reads back as a real one-page PDF, so the invoice + POD packet can be merged. */
const MINI_PDF = await (async () => { const d = await PDFDocument.create(); d.addPage([612, 792]); return d.save() })()

function runS3(cmd: MockCommand): unknown {
  if (cmd.__type === 'PutObject') return {}
  if (cmd.__type === 'GetObject') {
    return {
      ContentType: 'application/pdf',
      Body: { transformToByteArray: async () => MINI_PDF },
    }
  }
  throw new Error(`unsupported s3 command: ${cmd.__type}`)
}

// ── identities ──────────────────────────────────────────────────────────────
const ADMIN = { sub: 'sub-admin', username: 'admin', claims: { email: 'admin@bcatcorp.com', 'cognito:groups': ['ADMIN'] } }
const BILLER = { sub: 'sub-bill', username: 'bill', claims: { email: 'bill@bcatcorp.com', 'cognito:groups': ['page-invoicing'] } }
const DISPATCHER = { sub: 'sub-dis', username: 'dis', claims: { email: 'dis@bcatcorp.com', 'cognito:groups': ['page-loads'] } }

// Step AW: releasing, sending and queueing an invoice are per-user grants with no role bypass.
const JENNY = { sub: 'sub-jen', username: 'jenny', claims: { email: 'jenny@bcatcorp.com', 'cognito:groups': ['page-billingRelease', 'page-invoicing'] } }
const GRANT_ACTIONS = ['GENERATE_INVOICE', 'BATCH_GENERATE', 'RELEASE_TO_BILLING', 'SEND_INVOICE', 'SYNC_FACTORING_CHANGE', 'EMAIL_INVOICE', 'BATCH_EMAIL', 'SEND_TO_FACTOR', 'MARK_SENT']

function call(action: string, input: Row, identity: unknown = GRANT_ACTIONS.includes(action) ? JENNY : ADMIN): Promise<Row> {
  return handler({ arguments: { action, input: JSON.stringify(input) }, identity } as never)
}

// ── fixtures ────────────────────────────────────────────────────────────────
const ORDER_ID = 'ord-1'
const SHIPMENT_ID = 'shp-1'
const LOAD_ID = 'lod-1'
const CUSTOMER_ID = 'cus-1'

function seed(over: { order?: Row; customer?: Row; settings?: Row } = {}): void {
  table(TABLES.settings).set('default', {
    id: 'default',
    __typename: 'TmsSettings',
    defaultPaymentTermsDays: 30,
    nextInvoiceNumber: 0,
    ...over.settings,
  })
  table(TABLES.customer).set(CUSTOMER_ID, {
    id: CUSTOMER_ID,
    name: 'Acme Freight',
    mcNumber: '123456',
    billingEmail: 'ap@acme.test',
    contacts: [],
    billToParties: [],
    ...over.customer,
  })
  // Keyed on `key`, with no `id` attribute at all — as Amplify writes a Division row.
  table(TABLES.division).set('BCAT_LOGISTICS', {
    key: 'BCAT_LOGISTICS',
    name: 'BCAT Logistics',
    remitToName: 'BCAT Logistics LLC',
    invoicePrefix: 'INV-',
  })
  table(TABLES.shipment).set(SHIPMENT_ID, {
    id: SHIPMENT_ID,
    number: 'S000001',
    status: 'DELIVERED',
    customerId: CUSTOMER_ID,
    deliveredAt: '2026-10-20T10:00:00.000Z',
  })
  table(TABLES.order).set(ORDER_ID, {
    id: ORDER_ID,
    shipmentId: SHIPMENT_ID,
    customerId: CUSTOMER_ID,
    customerName: 'Acme Freight',
    arStatus: 'UNBILLED',
    // tms-shipment-actions writes these explicitly as null on every order it creates
    // (handler.ts:1099, 1858). A NULL attribute EXISTS as far as DynamoDB is
    // concerned, which is the whole point of seeding them here.
    invoiceId: null,
    invoiceNumber: null,
    revenueCents: 250_000,
    references: [],
    version: 3,
    createdBy: 'a@b.c',
    updatedBy: 'a@b.c',
    ...over.order,
  })
  table(TABLES.load).set(LOAD_ID, {
    id: LOAD_ID,
    shipmentId: SHIPMENT_ID,
    orderId: ORDER_ID,
    aljexId: 'S000001-1',
    loadNumber: 'S000001-1',
    divisionKey: 'BCAT_LOGISTICS',
    stops: [
      { id: 's1', sequence: 1, type: 'pickup', name: 'Shipper', city: 'Chicago, IL', address: { city: 'Chicago', state: 'IL', zip: '60601' }, appt: '2026-10-18T13:00:00.000Z' },
      { id: 's2', sequence: 2, type: 'delivery', name: 'Receiver', city: 'Dallas, TX', address: { city: 'Dallas', state: 'TX', zip: '75201' }, appt: '2026-10-20T09:00:00.000Z' },
    ],
  })
  table(TABLES.financials).set(LOAD_ID, {
    id: LOAD_ID,
    loadId: LOAD_ID,
    shipmentId: SHIPMENT_ID,
    orderId: ORDER_ID,
    revenueCents: 250_000,
    costCents: 180_000,
    version: 1,
  })
  table(TABLES.charge).set('chg-1', {
    id: 'chg-1',
    shipmentId: SHIPMENT_ID,
    orderId: ORDER_ID,
    loadId: LOAD_ID,
    side: 'CUSTOMER',
    code: 'LINEHAUL',
    label: 'Linehaul',
    rateCents: 250_000,
    count: 1,
    amountCents: 250_000,
    isRate: true,
    sortOrder: 1,
    createdBy: 'a@b.c',
  })
  table(TABLES.charge).set('chg-2', {
    id: 'chg-2',
    shipmentId: SHIPMENT_ID,
    loadId: LOAD_ID,
    side: 'CARRIER',
    code: 'LINEHAUL',
    rateCents: 180_000,
    count: 1,
    amountCents: 180_000,
    isRate: true,
    sortOrder: 1,
    createdBy: 'a@b.c',
  })
  // Step R's release gate: an order only reaches accounting when the shipment has
  // delivered, the paperwork the customer bills on is in hand and somebody's cost is
  // recorded. That is the state every billing test starts from; the gate tests bend
  // exactly one of those facts.
  table(TABLES.loadCarrier).set(LOAD_CARRIER_ID, {
    id: LOAD_CARRIER_ID,
    loadId: LOAD_ID,
    shipmentId: SHIPMENT_ID,
    kind: 'CARRIER',
    status: 'ACTIVE',
    carrierId: CARRIER_ID,
    carrierName: 'Wheeler Trucking',
    rateConStatus: 'SIGNED',
    chargesFinalizedAt: '2026-10-21T12:00:00.000Z',
    apStatus: 'IN_REVIEW',
    invoiceId: null,
    costCents: 180_000,
    createdBy: 'a@b.c',
    updatedBy: 'a@b.c',
  })
  // The customer's own rate confirmation (Ryne 2026-11-16): the carrier's signature on BCAT's rate con is not it.
  for (const [id, type] of [['doc-seed-bol', 'BOL'], ['doc-seed-pod', 'POD'], ['doc-seed-rc', 'CUSTOMER_RATE_CON']]) {
    table(TABLES.document).set(id, {
      id,
      shipmentId: SHIPMENT_ID,
      orderId: ORDER_ID,
      loadId: LOAD_ID,
      type,
      name: `${type.toLowerCase()}-seed.pdf`,
      s3Key: `shipment-docs/${SHIPMENT_ID}/${id}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 1024,
      status: 'ACTIVE',
      reviewStatus: 'ACCEPTED',
      audience: 'ALL',
      uploadedAt: '2026-10-21T10:00:00.000Z',
    })
  }
}

async function generate(identity: unknown = JENNY): Promise<{ invoiceId: string; number: string }> {
  const result = (await call('GENERATE_INVOICE', { orderId: ORDER_ID }, identity)) as { invoice: Row }
  return { invoiceId: String(result.invoice.id), number: String(result.invoice.number) }
}

/**
 * A second billable order on the same shipment, with the load, leg and paperwork
 * that make it releasable. The gate scopes everything by the loads an order owns,
 * so an order cloned without its own load is an order nothing was hauled for.
 */
function seedSecondOrder(orderId: string, over: Row = {}): void {
  const suffix = orderId.replace(/[^a-z0-9]/gi, '')
  const loadId = `lod-${suffix}`
  table(TABLES.order).set(orderId, {
    ...table(TABLES.order).get(ORDER_ID)!,
    id: orderId,
    arStatus: 'UNBILLED',
    invoiceId: null,
    invoiceNumber: null,
    factoringItemId: null,
    ...over,
  })
  table(TABLES.load).set(loadId, { ...table(TABLES.load).get(LOAD_ID)!, id: loadId, orderId })
  table(TABLES.financials).set(loadId, { ...table(TABLES.financials).get(LOAD_ID)!, id: loadId, loadId, orderId })
  table(TABLES.charge).set(`chg-${suffix}`, {
    ...table(TABLES.charge).get('chg-1')!,
    id: `chg-${suffix}`,
    orderId,
    loadId,
  })
  table(TABLES.loadCarrier).set(`lc-${suffix}`, {
    ...table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!,
    id: `lc-${suffix}`,
    loadId,
  })
  for (const type of ['BOL', 'POD']) {
    const id = `doc-${suffix}-${type.toLowerCase()}`
    table(TABLES.document).set(id, {
      ...table(TABLES.document).get(`doc-seed-${type.toLowerCase()}`)!,
      id,
      orderId,
      loadId,
      s3Key: `shipment-docs/${SHIPMENT_ID}/${id}.pdf`,
    })
  }
}

/**
 * The fixture lives in October 2026 (delivered 10-20, POD 10-21, pay period 10-01..10-31),
 * so the clock is pinned there: a commission's trigger date comes from "now" at invoicing,
 * and the period that claims it must not depend on the day the suite happens to run.
 */
// Send / render failures are logged with console.error; the tests that provoke one assert it.
let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.useFakeTimers({ now: new Date('2026-10-22T12:00:00.000Z'), toFake: ['Date'] })
  store.clear()
  send.mockReset()
  s3Send.mockReset()
  sesSend.mockReset()
  getSignedUrl.mockReset()
  cognitoSend.mockReset()
  send.mockImplementation(runCommand)
  s3Send.mockImplementation(runS3)
  sesSend.mockResolvedValue({ MessageId: 'msg-1' })
  getSignedUrl.mockResolvedValue('https://signed.example/invoice.pdf')
  seed()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  errorSpy.mockRestore()
})

// ── authorization ───────────────────────────────────────────────────────────

describe('authorization', () => {
  it('refuses a request with no identity at all', async () => {
    await expect(call('PREVIEW_INVOICE', { orderId: ORDER_ID }, null)).rejects.toThrow(/Unauthorized/)
  })

  it('refuses a dispatcher who only holds page-loads, naming the page', async () => {
    await expect(call('PREVIEW_INVOICE', { orderId: ORDER_ID }, DISPATCHER)).rejects.toThrow(/You need access to Accounts receivable \/ Invoicing/)
  })

  it('no longer opens AR on the broad page-tms grant (Ryne 2026-11-12: accounting pages are granted one by one)', async () => {
    const TMS_USER = { sub: 'sub-tms', username: 'tms', claims: { email: 'broker@bcatcorp.com', 'cognito:groups': ['page-tms'] } }
    await expect(call('PREVIEW_INVOICE', { orderId: ORDER_ID }, TMS_USER)).rejects.toThrow(/You need access to Accounts receivable/)
  })

  it('lets page-invoicing post money too: page access is every action on the page', async () => {
    const { invoiceId } = await generate()
    const posted = (await call(
      'RECORD_PAYMENT',
      { customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 1000, applications: [{ invoiceId, amountCents: 1000 }], creditApplications: [] },
      BILLER,
    )) as { payment: Row }
    expect(posted.payment.createdBy).toBe('bill@bcatcorp.com')
  })

  it('keeps settings admin-only', async () => {
    await expect(call('SAVE_AR_SETTINGS', { invoiceTerms: 'Net 30' }, BILLER)).rejects.toThrow(/requires owner or ADMIN/)
  })

  it('refuses an action it does not have', async () => {
    await expect(call('DELETE_EVERYTHING', {})).rejects.toThrow(/Unknown action/)
  })
})

// ── generating ──────────────────────────────────────────────────────────────

describe('GENERATE_INVOICE', () => {
  it('writes the invoice, moves the order to UNPAID and freezes the load in one go', async () => {
    const { invoiceId, number } = await generate()
    // The invoice number is the shipment's PRO #.
    expect(number).toBe('S000001')

    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice).toMatchObject({
      status: 'ISSUED',
      totalCents: 250_000,
      balanceCents: 250_000,
      paidCents: 0,
      arOpen: 'OPEN',
      customerId: CUSTOMER_ID,
    })
    // The snapshot is the order's CUSTOMER lines only — the carrier's $1,800 is not on it.
    expect(invoice.lines).toEqual([expect.objectContaining({ chargeId: 'chg-1', amountCents: 250_000 })])

    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({
      arStatus: 'UNPAID',
      invoiceId,
      invoiceNumber: number,
      arBalanceCents: 250_000,
    })
    expect(table(TABLES.financials).get(LOAD_ID)!.frozenAt).toBeTruthy()
  })

  it("puts the load's division on the invoice, read by its own key", async () => {
    // Division is identified by `key`, not `id`: a read built as `Key: { id }` is
    // refused by DynamoDB with a ValidationException, so every invoice on a load
    // that names a division would fail outright rather than lose the remit-to.
    const { invoiceId } = await generate()
    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice.divisionKey).toBe('BCAT_LOGISTICS')
    expect(invoice.remitTo).toMatchObject({ name: 'BCAT Logistics LLC' })
  })

  it('refuses an order that is not UNBILLED, and writes nothing', async () => {
    table(TABLES.order).set(ORDER_ID, { ...table(TABLES.order).get(ORDER_ID)!, arStatus: 'DOCS_NEEDED' })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/only an UNBILLED order/i)
    expect(table(TABLES.invoice).size).toBe(0)
    expect(table(TABLES.financials).get(LOAD_ID)!.frozenAt).toBeUndefined()
  })

  it('refuses an order whose charges no longer agree with its revenue', async () => {
    table(TABLES.order).set(ORDER_ID, { ...table(TABLES.order).get(ORDER_ID)!, revenueCents: 300_000 })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/\$3,000\.00|\$2,500\.00/)
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('refuses a second invoice for the same order', async () => {
    await generate()
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow()
    expect(table(TABLES.invoice).size).toBe(1)
  })

  it('skips a number rather than reusing one when a transaction fails', async () => {
    // Another writer takes the order between the readiness check and the transaction.
    const original = send.getMockImplementation()!
    let armed = true
    send.mockImplementation((cmd: MockCommand) => {
      if (armed && cmd.__type === 'Transact') {
        armed = false
        table(TABLES.order).set(ORDER_ID, { ...table(TABLES.order).get(ORDER_ID)!, invoiceId: 'INV-SOMEONE-ELSE' })
      }
      return original(cmd)
    })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow()
    expect(table(TABLES.invoice).size).toBe(0)

    // Repair the order and try again: the PRO is the number, so a failed transaction burns nothing.
    const order = table(TABLES.order).get(ORDER_ID)!
    delete order.invoiceId
    table(TABLES.order).set(ORDER_ID, order)
    const { number } = await generate()
    expect(number).toBe('S000001')
  })

  it('leaves pdfKey null when the upload fails, and RENDER_INVOICE_PDF repairs it', async () => {
    s3Send.mockImplementation((cmd: MockCommand) => {
      if (cmd.__type === 'PutObject') throw new Error('S3 is down')
      return runS3(cmd)
    })
    const { invoiceId } = await generate()
    expect(table(TABLES.invoice).get(invoiceId)!.pdfKey).toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith('[tms-finance-actions] invoice PDF failed', 'S000001', 'Error: S3 is down')

    s3Send.mockImplementation(runS3)
    const repaired = (await call('RENDER_INVOICE_PDF', { invoiceId })) as { invoice: Row }
    expect(String(repaired.invoice.pdfKey)).toMatch(/^invoices\/cus-1\/S000001-v1\.pdf$/)
    expect(table(TABLES.invoice).get(invoiceId)!.pdfSizeBytes).toBeGreaterThan(0)
  })

  it('reports each order separately in a batch instead of failing all of them', async () => {
    table(TABLES.order).set('ord-2', { ...table(TABLES.order).get(ORDER_ID)!, id: 'ord-2', arStatus: 'PAID' })
    const out = (await call('BATCH_GENERATE', { orderIds: [ORDER_ID, 'ord-2'] })) as { results: Row[] }
    expect(out.results[0]).toMatchObject({ orderId: ORDER_ID, number: 'S000001' })
    expect(String(out.results[1].error)).toMatch(/UNBILLED/i)
  })
})

// ── the release gate (Step R) ───────────────────────────────────────────────

/**
 * Ryne's rule: a shipment reaches accounting only when it has delivered with its
 * paperwork, its references and its cost recorded, and nothing may bypass it —
 * not a batch, not the factor, not an admin. The order's AR status is a cached
 * verdict; these tests move the facts under it and watch the server refuse.
 */
describe('release to accounting', () => {
  it('refuses an UNBILLED order whose POD was voided after it was released', async () => {
    table(TABLES.document).set('doc-seed-pod', {
      ...table(TABLES.document).get('doc-seed-pod')!,
      status: 'VOID',
      voidedAt: '2026-10-22T09:00:00.000Z',
    })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(
      'Not ready for accounting: Missing document: POD',
    )
    expect(table(TABLES.invoice).size).toBe(0)
    expect(table(TABLES.order).get(ORDER_ID)!.arStatus).toBe('UNBILLED')
  })

  it('makes the invoice for an order Load Review released, without re-checking its documents (Ryne 2026-11-16)', async () => {
    table(TABLES.document).set('doc-seed-pod', {
      ...table(TABLES.document).get('doc-seed-pod')!,
      status: 'VOID',
      voidedAt: '2026-10-22T09:00:00.000Z',
    })
    table(TABLES.order).set(ORDER_ID, { ...table(TABLES.order).get(ORDER_ID)!, readyToInvoiceAt: '2026-10-21T09:00:00.000Z' })
    await call('GENERATE_INVOICE', { orderId: ORDER_ID })
    expect(table(TABLES.invoice).size).toBe(1)
  })

  it('counts a POD however it arrived: there is no POD review step (Ryne 2026-11-16)', async () => {
    table(TABLES.document).set('doc-seed-pod', {
      ...table(TABLES.document).get('doc-seed-pod')!,
      source: 'CARRIER_PORTAL',
      reviewStatus: 'PENDING',
    })
    await call('GENERATE_INVOICE', { orderId: ORDER_ID })
    expect(table(TABLES.invoice).size).toBe(1)
  })

  it('still refuses a non-POD document the carrier sent but nobody has accepted', async () => {
    // The customer asks for a scale ticket; the only one on file came from the carrier portal and nobody has accepted it.
    table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, requiredDocsForInvoice: ['POD', 'WEIGHT_TICKET'] })
    table(TABLES.document).set('doc-seed-scale', {
      ...table(TABLES.document).get('doc-seed-pod')!,
      id: 'doc-seed-scale',
      type: 'WEIGHT_TICKET',
      source: 'CARRIER_PORTAL',
      reviewStatus: 'PENDING',
    })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/Required documents are missing: Weight ticket/)
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('does not hold an invoice for an outside carrier whose bill is not recorded yet: moving to billing creates it', async () => {
    const leg = table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!
    delete leg.chargesFinalizedAt
    table(TABLES.loadCarrier).set(LOAD_CARRIER_ID, leg)
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).resolves.toBeTruthy()
    expect(table(TABLES.invoice).size).toBe(1)
  })

  it('refuses while an exception is still open on the load', async () => {
    table(TABLES.load).set(LOAD_ID, { ...table(TABLES.load).get(LOAD_ID)!, openIncidentCount: 2 })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(
      'Not ready for accounting: 2 open exceptions',
    )
  })

  it('no longer lets an admin override admit a missing document', async () => {
    table(TABLES.document).delete('doc-seed-pod')
    table(TABLES.order).set(ORDER_ID, {
      ...table(TABLES.order).get(ORDER_ID)!,
      docsOverrideAt: '2026-10-22T09:00:00.000Z',
      docsOverrideBy: 'admin@bcatcorp.com',
      docsOverrideNote: 'bills on the BOL',
    })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID }, JENNY)).rejects.toThrow(/Missing document: POD/)
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('bills the orders that pass in a batch and reports the one that does not', async () => {
    seedSecondOrder('ord-2')
    seedSecondOrder('ord-3')
    table(TABLES.document).delete('doc-ord3-pod')

    const out = (await call('BATCH_GENERATE', { orderIds: [ORDER_ID, 'ord-2', 'ord-3'] })) as { results: Row[] }
    expect(out.results.map((r) => r.orderId)).toEqual([ORDER_ID, 'ord-2', 'ord-3'])
    // A second billable order on the same shipment takes a letter.
    expect(out.results[0].number).toBe('S000001')
    expect(out.results[1].number).toBe('S000001-B')
    expect(String(out.results[2].error)).toBe('Not ready for accounting: Missing document: POD')
    expect(out.results[2].releaseGate).toMatchObject({
      ok: false,
      missing: [{ code: 'DOC_MISSING', detail: 'POD', message: 'Missing document: POD' }],
    })
    expect(table(TABLES.invoice).size).toBe(2)
    expect(table(TABLES.order).get('ord-3')!.arStatus).toBe('UNBILLED')
  })

  it('still sends to the factor when the carrier bill behind the invoice is undone: the carrier bill is no longer a release condition', async () => {
    const { invoiceId } = await generate()
    const leg = table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!
    delete leg.chargesFinalizedAt
    table(TABLES.loadCarrier).set(LOAD_CARRIER_ID, leg)

    await expect(call('SEND_TO_FACTOR', { invoiceId })).resolves.toBeTruthy()
    expect(table(TABLES.factoring).size).toBe(1)
  })

  it('refuses Send to Factor on a voided shipment, and says so in the preview', async () => {
    const { invoiceId } = await generate()
    table(TABLES.shipment).set(SHIPMENT_ID, {
      ...table(TABLES.shipment).get(SHIPMENT_ID)!,
      voidedAt: '2026-10-23T00:00:00.000Z',
      voidedBy: 'admin@bcatcorp.com',
    })

    const preview = (await call('PREVIEW_FACTOR', { invoiceId })) as { ready: boolean; refusal: string }
    expect(preview.ready).toBe(false)
    expect(preview.refusal).toBe('Not ready for accounting: Voided shipment')
    await expect(call('SEND_TO_FACTOR', { invoiceId })).rejects.toThrow('Not ready for accounting: Voided shipment')
    expect(table(TABLES.factoring).size).toBe(0)
  })

  it('hands the preview the same list the refusal would carry', async () => {
    table(TABLES.document).delete('doc-seed-pod')
    const preview = (await call('PREVIEW_INVOICE', { orderId: ORDER_ID })) as {
      releaseGate: { ok: boolean; missing: { code: string; message: string }[] }
    }
    expect(preview.releaseGate).toEqual({
      ok: false,
      missing: [{ code: 'DOC_MISSING', detail: 'POD', message: 'Missing document: POD' }],
    })
    // A preview writes nothing, whatever it finds.
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('still issues exactly one invoice when two presses race', async () => {
    const results = await Promise.allSettled([
      call('GENERATE_INVOICE', { orderId: ORDER_ID }),
      call('GENERATE_INVOICE', { orderId: ORDER_ID }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(table(TABLES.invoice).size).toBe(1)
    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ arStatus: 'UNPAID' })
  })
})

// ── e-mailing ───────────────────────────────────────────────────────────────

describe('EMAIL_INVOICE', () => {
  it('records the send and counts it', async () => {
    const { invoiceId } = await generate()
    const sent = (await call('EMAIL_INVOICE', { invoiceId })) as Row
    expect(sent.emailStatus).toBe('SENT')
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ sentCount: 1, sentTo: 'ap@acme.test' })
  })

  it('tells the truth when SES refuses, and hands back a download instead', async () => {
    const { invoiceId } = await generate()
    sesSend.mockRejectedValue(new Error('Access denied: ses:SendEmail'))
    const sent = (await call('EMAIL_INVOICE', { invoiceId })) as { emailStatus: string; emailError: string; downloads: Row[] }
    expect(sent.emailStatus).toBe('NOT_SENT')
    expect(sent.emailError).toMatch(/Access denied/)
    expect(errorSpy).toHaveBeenCalledWith('[shipmentNotices] send failed', 'inv:S000001:1', 'Access denied: ses:SendEmail')
    expect(sent.downloads.length).toBeGreaterThan(0)
    // Nothing claims a send that did not happen.
    expect(table(TABLES.invoice).get(invoiceId)!.sentAt).toBeUndefined()
    expect(table(TABLES.invoice).get(invoiceId)!.sentCount).toBe(0)
  })

  it('refuses to send a void invoice', async () => {
    const { invoiceId } = await generate()
    await call('VOID_INVOICE', { invoiceId, reason: 'wrong customer' })
    await expect(call('EMAIL_INVOICE', { invoiceId })).rejects.toThrow(/void/i)
  })

  it('refuses when nobody is listed to receive it', async () => {
    table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, billingEmail: null, contacts: [] })
    const { invoiceId } = await generate()
    await expect(call('EMAIL_INVOICE', { invoiceId })).rejects.toThrow(/Nobody is listed/)
  })
})

// ── voiding ─────────────────────────────────────────────────────────────────

describe('CAR_SHIPPING invoices through Square, not the standard template', () => {
  const asCarShipping = () =>
    table(TABLES.shipment).set(SHIPMENT_ID, { ...table(TABLES.shipment).get(SHIPMENT_ID)!, revDivision: 'CAR_SHIPPING' })

  it('refuses to preview, generate, release or render, and writes nothing', async () => {
    asCarShipping()
    await expect(call('PREVIEW_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/SQUARE_INVOICED: Invoiced in Square/)
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/Invoiced in Square/)
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID })).rejects.toThrow(/Invoiced in Square/)
    expect(table(TABLES.invoice).size).toBe(0)
    expect(table(TABLES.order).get(ORDER_ID)!.arStatus).toBe('UNBILLED')
  })

  it('lists the skipped order in a batch instead of invoicing it, and still invoices the rest', async () => {
    seedSecondOrder('ord-2')
    asCarShipping()
    // ord-2 shares the shipment, so both are CAR_SHIPPING; a different shipment is the control.
    const out = (await call('BATCH_GENERATE', { orderIds: [ORDER_ID, 'ord-2'] })) as { results: Row[]; skipped: Row[] }
    expect(out.results).toEqual([])
    expect(out.skipped).toEqual([
      { orderId: ORDER_ID, code: 'SQUARE_INVOICED', reason: 'Invoiced in Square' },
      { orderId: 'ord-2', code: 'SQUARE_INVOICED', reason: 'Invoiced in Square' },
    ])
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('never e-mails an existing invoice for a CAR_SHIPPING shipment, single or batch', async () => {
    seedMethod('MANUAL')
    const { invoiceId } = await generate()
    asCarShipping()
    sesSend.mockClear()
    await expect(call('EMAIL_INVOICE', { invoiceId })).rejects.toThrow(/Invoiced in Square/)
    await expect(call('SEND_INVOICE', { invoiceId })).rejects.toThrow(/Invoiced in Square/)
    const out = (await call('BATCH_EMAIL', { invoiceIds: [invoiceId] })) as { results: Row[]; skipped: Row[] }
    expect(out.results).toEqual([])
    expect(out.skipped).toEqual([{ invoiceId, code: 'SQUARE_INVOICED', reason: 'Invoiced in Square' }])
    expect(sesSend).not.toHaveBeenCalled()
  })

  it('leaves every other division on the standard template', async () => {
    table(TABLES.shipment).set(SHIPMENT_ID, { ...table(TABLES.shipment).get(SHIPMENT_ID)!, revDivision: 'BROKERAGE' })
    const { invoiceId } = await generate()
    expect(((await call('EMAIL_INVOICE', { invoiceId })) as Row).emailStatus).toBe('SENT')
  })
})

describe('MARK_INVOICED: Ready to invoice to Invoiced without e-mailing', () => {
  const asCarShipping = () =>
    table(TABLES.shipment).set(SHIPMENT_ID, { ...table(TABLES.shipment).get(SHIPMENT_ID)!, revDivision: 'CAR_SHIPPING' })
  type Out = { results: Row[] }

  it('invoices a CAR_SHIPPING order under its PRO, marks it sent by hand with the reference, and e-mails nobody', async () => {
    seedMethod('MANUAL')
    asCarShipping()
    sesSend.mockClear()
    const out = (await call('MARK_INVOICED', { orderIds: [ORDER_ID], reference: 'Square #14730', note: 'sent from Square' }, JENNY)) as Out
    expect(out.results).toHaveLength(1)
    expect(out.results[0]).toMatchObject({ orderId: ORDER_ID })
    expect(out.results[0].error).toBeUndefined()
    const invoice = table(TABLES.invoice).get(String(out.results[0].invoiceId))!
    expect(invoice).toMatchObject({ orderId: ORDER_ID, status: 'ISSUED', paidCents: 0, arOpen: 'OPEN' })
    expect(invoice.number).toBe(table(TABLES.shipment).get(SHIPMENT_ID)!.number)
    expect(invoice.markedSentAt).toBeTruthy()
    expect(String(invoice.markedSentNote)).toContain('Square #14730')
    expect(invoice.sentAt).toBeUndefined()
    expect(invoice.sentCount).toBe(0)
    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ arStatus: 'UNPAID', invoiceId: invoice.id })
    expect(invoice.balanceCents).toBe(invoice.totalCents)
    expect(sesSend).not.toHaveBeenCalled()
    expect(table(TABLES.notice).size).toBe(0)
    expect([...table(TABLES.audit).values()].some((a) => a.action === 'MARK_INVOICED' && a.entityId === invoice.id)).toBe(true)
  })

  it('renders no standard-template PDF for a Square-invoiced shipment, and the standard send stays refused', async () => {
    seedMethod('MANUAL')
    asCarShipping()
    const out = (await call('MARK_INVOICED', { orderIds: [ORDER_ID] }, JENNY)) as Out
    const invoiceId = String(out.results[0].invoiceId)
    expect(table(TABLES.invoice).get(invoiceId)!.pdfKey ?? null).toBeNull()
    await expect(call('EMAIL_INVOICE', { invoiceId })).rejects.toThrow(/Invoiced in Square/)
    await expect(call('SEND_INVOICE', { invoiceId })).rejects.toThrow(/Invoiced in Square/)
    expect(sesSend).not.toHaveBeenCalled()
  })

  it('works for any customer: an ordinary order is invoiced and marked sent with a standard PDF, still no e-mail', async () => {
    seedMethod('MANUAL')
    sesSend.mockClear()
    const out = (await call('MARK_INVOICED', { orderIds: [ORDER_ID] }, JENNY)) as Out
    const invoice = table(TABLES.invoice).get(String(out.results[0].invoiceId))!
    expect(invoice.pdfKey).toBeTruthy()
    expect(invoice.markedSentAt).toBeTruthy()
    expect(sesSend).not.toHaveBeenCalled()
  })

  it('never bills an order twice', async () => {
    seedMethod('MANUAL')
    asCarShipping()
    await call('MARK_INVOICED', { orderIds: [ORDER_ID] }, JENNY)
    const again = (await call('MARK_INVOICED', { orderIds: [ORDER_ID] }, JENNY)) as Out
    expect(again.results[0].error).toMatch(/Already invoiced|Not waiting/)
    expect(table(TABLES.invoice).size).toBe(1)
  })

  it('refuses a factored customer (its next step is Factor) and writes nothing', async () => {
    seedMethod('FACTOR')
    const out = (await call('MARK_INVOICED', { orderIds: [ORDER_ID] }, JENNY)) as Out
    expect(out.results[0].error).toMatch(/factored/i)
    expect(table(TABLES.invoice).size).toBe(0)
    expect(table(TABLES.order).get(ORDER_ID)!.arStatus).toBe('UNBILLED')
  })

  it('handles a batch: one refusal does not hold up the rest', async () => {
    seedMethod('MANUAL')
    seedSecondOrder('ord-2')
    const out = (await call('MARK_INVOICED', { orderIds: [ORDER_ID, 'ord-2', 'nope', ORDER_ID] }, JENNY)) as Out
    expect(out.results).toHaveLength(3)
    expect(out.results.find((r) => r.orderId === 'nope')!.error).toMatch(/not found/i)
    expect(out.results.filter((r) => r.invoiceId)).toHaveLength(2)
  })

  it('is closed to someone without the Invoicing page (Jason)', async () => {
    const jason = { sub: 'sub-jas', username: 'jason', claims: { email: 'jason@bcatcorp.com', 'cognito:groups': [] } }
    await expect(call('MARK_INVOICED', { orderIds: [ORDER_ID] }, jason)).rejects.toThrow(/Forbidden/)
    expect(table(TABLES.invoice).size).toBe(0)
  })
})

describe('invoice documents packet', () => {
  const doc = (id: string, type: string, over: Row = {}) =>
    table(TABLES.document).set(id, {
      id,
      shipmentId: SHIPMENT_ID,
      orderId: ORDER_ID,
      loadId: LOAD_ID,
      type,
      name: `${id}.pdf`,
      s3Key: `shipment-docs/${SHIPMENT_ID}/${id}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 1024,
      status: 'ACTIVE',
      reviewStatus: 'ACCEPTED',
      audience: 'ALL',
      uploadedAt: '2026-10-21T10:00:00.000Z',
      ...over,
    })
  const attachTypes = ['POD', 'BOL', 'CUSTOMER_RATE_CON', 'WEIGHT_TICKET', 'LUMPER_RECEIPT', 'OTHER']
  const noticeNames = () =>
    [...table(TABLES.notice).values()].flatMap((n) => (n.attachments as { name: string }[]).map((a) => a.name))

  beforeEach(() => {
    seed({ settings: { invoiceAttachTypes: attachTypes } })
    doc('doc-lumper', 'LUMPER_RECEIPT')
    doc('doc-other', 'OTHER')
    doc('doc-scale', 'WEIGHT_TICKET')
    doc('doc-ratecon', 'CUSTOMER_RATE_CON')
    doc('doc-private-lumper', 'LUMPER_RECEIPT', { audience: 'INTERNAL' })
    doc('doc-private-other', 'OTHER', { audience: 'INTERNAL' })
    doc('doc-carrier-only', 'RATE_CON', { audience: 'CARRIER' })
  })

  it('attaches invoice, rate con, POD, scale tickets, lumper receipts, other — public documents only', async () => {
    const { invoiceId } = await generate()
    const stored = table(TABLES.invoice).get(invoiceId)!.attachDocumentIds as string[]
    // BOL (rank other) sits with OTHER, after the lumper receipt, ordered by upload time then id.
    expect(stored).toEqual(['doc-ratecon', 'doc-seed-rc', 'doc-seed-pod', 'doc-scale', 'doc-lumper', 'doc-other', 'doc-seed-bol'])
    expect(stored).not.toContain('doc-private-lumper')
    expect(stored).not.toContain('doc-private-other')
    expect(stored).not.toContain('doc-carrier-only')

    await call('EMAIL_INVOICE', { invoiceId })
    const names = noticeNames()
    // Named for the customer: 'Invoice <PRO> <PO>.pdf'.
    expect(names[0]).toMatch(/^Invoice S000001( .+)?\.pdf$/)
    // A BCAT Logistics / brokerage invoice never carries a rate confirmation (Ryne, 2026-11-12).
    // The POD rides as pages inside the invoice PDF, not as its own file.
    expect(names.slice(1)).toEqual(['doc-scale.pdf', 'doc-lumper.pdf', 'doc-other.pdf', 'bol-seed.pdf'])
    expect(names).not.toContain('doc-ratecon.pdf')
    expect(names).not.toContain('doc-carrier-only.pdf')
    expect(names).not.toContain('doc-private-lumper.pdf')
  })

  it('an Ivan Cartage invoice carries the customer rate con, never the carrier one', async () => {
    table(TABLES.shipment).set(SHIPMENT_ID, { ...table(TABLES.shipment).get(SHIPMENT_ID)!, revDivision: 'ASSETS' })
    doc('doc-generated-rc', 'RATE_CON', { source: 'GENERATED', audience: 'ALL', loadCarrierId: 'lc-1', orderId: null })
    doc('doc-legacy-rc', 'RATE_CON', { source: 'LEGACY', audience: 'ALL' })
    const { invoiceId } = await generate()
    await call('EMAIL_INVOICE', { invoiceId })
    const names = noticeNames()
    expect(names).toContain('doc-ratecon.pdf')
    expect(names).not.toContain('pod-seed.pdf') // merged into the invoice PDF
    expect(names).not.toContain('doc-generated-rc.pdf')
    expect(names).not.toContain('doc-legacy-rc.pdf')
  })

  it('always includes the POD, even one the invoice did not pick at issue — as pages of the invoice PDF', async () => {
    const { invoiceId } = await generate()
    doc('doc-late-pod', 'POD', { uploadedAt: '2026-10-22T10:00:00.000Z' })
    const preview = (await call('PREVIEW_INVOICE_PACKET', { invoiceId })) as Row
    expect(preview.error).toBeNull()
    const parts = (preview.pages as { name: string; pages: number }[]).map((p) => p.name)
    expect(parts[0]).toMatch(/^Invoice S000001/)
    expect(parts.slice(1).sort()).toEqual(['doc-late-pod.pdf', 'pod-seed.pdf'])
    await call('EMAIL_INVOICE', { invoiceId })
    expect(noticeNames()).not.toContain('doc-late-pod.pdf')
    expect(noticeNames()[0]).toMatch(/^Invoice S000001/)
  })

  it('refuses the send, naming the POD, when a POD cannot be merged into the invoice PDF', async () => {
    const { invoiceId } = await generate()
    doc('doc-heic', 'POD', { name: 'IMG_0042.HEIC', contentType: 'image/heic', s3Key: `shipment-docs/${SHIPMENT_ID}/heic` })
    s3Send.mockImplementation(async (cmd: MockCommand) =>
      cmd.__type === 'GetObject' && String(cmd.input.Key).endsWith('/heic')
        ? { ContentType: 'image/heic', Body: { transformToByteArray: async () => new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]) } }
        : runS3(cmd))
    await expect(call('EMAIL_INVOICE', { invoiceId })).rejects.toThrow(/POD_MERGE_FAILED: The POD "IMG_0042.HEIC"/)
    expect(noticeNames()).toEqual([])
    const preview = (await call('PREVIEW_INVOICE_PACKET', { invoiceId })) as Row
    expect(preview.url).toBeNull()
    expect(String(preview.error)).toMatch(/IMG_0042.HEIC/)
  })

  it('blocks a send whose attachment is a carrier document, and records it', async () => {
    const { invoiceId } = await generate()
    // Someone made a carrier invoice public and it was on the invoice's list: the guard still stops it.
    doc('doc-bad', 'CARRIER_INVOICE', { audience: 'ALL' })
    const stored = table(TABLES.invoice).get(invoiceId)!
    table(TABLES.invoice).set(invoiceId, { ...stored, attachDocumentIds: [...(stored.attachDocumentIds as string[]), 'doc-bad'] })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(call('EMAIL_INVOICE', { invoiceId })).rejects.toThrow(/CARRIER_PAY_BLOCKED/)
    expect(noticeNames()).not.toContain('doc-bad.pdf')
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'CARRIER_PAY_GUARD_BLOCKED')).toBe(true)
    // Taken out of this e-mail in the review, it goes without it.
    await call('EMAIL_INVOICE', { invoiceId, excludeDocumentIds: ['doc-bad'] })
    expect(noticeNames()).not.toContain('doc-bad.pdf')
    expect(noticeNames().length).toBeGreaterThan(0)
  })

  it('refuses to attach a private or carrier-only document by explicit id', async () => {
    for (const id of ['doc-private-lumper', 'doc-carrier-only']) {
      await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID, attachDocumentIds: [id] })).rejects.toThrow(/cannot be/)
    }
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('drops a document made private after the invoice was raised, on send and on the SES-refused download list', async () => {
    const { invoiceId } = await generate()
    table(TABLES.document).set('doc-scale', { ...table(TABLES.document).get('doc-scale')!, audience: 'INTERNAL' })
    sesSend.mockRejectedValue(new Error('Access denied: ses:SendEmail'))
    const sent = (await call('EMAIL_INVOICE', { invoiceId })) as { downloads: { name: string }[] }
    expect(sent.downloads.map((d) => d.name)).not.toContain('doc-scale.pdf')
    expect(noticeNames()).not.toContain('doc-scale.pdf')
  })

  it('previews the same public-only, ordered list', async () => {
    const preview = (await call('PREVIEW_INVOICE', { orderId: ORDER_ID })) as { attachments: { id: string }[] }
    expect(preview.attachments.map((a) => a.id)).toEqual(['doc-seed-pod', 'doc-scale', 'doc-lumper', 'doc-other', 'doc-seed-bol'])
  })
})

describe('invoice numbering', () => {
  it('takes the next free suffix when the PRO is already an invoice number (imported or voided)', async () => {
    table(TABLES.invoice).set('S000001', { id: 'S000001', number: 'S000001', status: 'VOID' })
    const { number } = await generate()
    expect(number).toBe('S000001-2')
  })
})

describe('REVISE_INVOICE', () => {
  it('saves credits and debits into the same invoice, recomputes and re-renders; a sent invoice becomes Rev 2', async () => {
    const { invoiceId } = await generate()
    const before = table(TABLES.invoice).size
    const out = (await call('REVISE_INVOICE', {
      invoiceId,
      adjustments: [{ kind: 'CREDIT', description: 'Detention waived', amountCents: 10_000, reason: 'customer request' }],
    })) as { revision: number }
    expect(out.revision).toBe(1)
    expect(table(TABLES.invoice).size).toBe(before)
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ totalCents: 240_000, balanceCents: 240_000 })

    table(TABLES.invoice).set(invoiceId, { ...table(TABLES.invoice).get(invoiceId)!, sentCount: 1, sentAt: '2026-11-12T12:00:00.000Z' })
    const again = (await call('REVISE_INVOICE', {
      invoiceId,
      adjustments: [{ kind: 'DEBIT', description: 'Lumper', amountCents: 5_000, reason: 'receipt attached' }],
    })) as { revision: number }
    expect(again.revision).toBe(2)
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ totalCents: 255_000, revision: 2 })
  })

  describe('rate edited before sending (Ryne 2026-11-18)', () => {
    /** What RECALC_CHARGES leaves behind: the shipment's customer lines at their new amounts. */
    const editCustomerCharges = (linehaulCents: number, fscCents?: number) => {
      table(TABLES.charge).set('chg-1', { ...table(TABLES.charge).get('chg-1')!, rateCents: linehaulCents, amountCents: linehaulCents })
      if (fscCents != null) {
        table(TABLES.charge).set('chg-fsc', {
          id: 'chg-fsc', shipmentId: SHIPMENT_ID, orderId: ORDER_ID, loadId: LOAD_ID, side: 'CUSTOMER', code: 'FSC', label: 'Fuel surcharge',
          rateCents: fscCents, count: 1, amountCents: fscCents, isRate: false, sortOrder: 2, createdBy: 'a@b.c',
        })
      }
    }

    it('re-reads the edited customer lines into the same draft invoice, keeps its adjustments and re-renders at the new total', async () => {
      const { invoiceId } = await generate()
      const before = table(TABLES.invoice).get(invoiceId)!
      await call('REVISE_INVOICE', { invoiceId, adjustments: [{ kind: 'CREDIT', description: 'Detention waived', amountCents: 10_000, reason: 'customer request' }] })
      editCustomerCharges(262_587, 32_587)
      const keep = (table(TABLES.invoice).get(invoiceId)!.adjustments as Row[])
      const out = (await call('REVISE_INVOICE', { invoiceId, adjustments: keep, reason: 'Rate edited before sending' })) as { revision: number; invoice: Row }
      expect(out.revision).toBe(1)
      const after = table(TABLES.invoice).get(invoiceId)!
      expect(after).toMatchObject({ subtotalCents: 295_174, totalCents: 285_174, balanceCents: 285_174 })
      expect((after.lines as Row[]).filter((l) => l.code !== 'ADJUSTMENT').map((l) => [l.code, l.amountCents])).toEqual([['LINEHAUL', 262_587], ['FSC', 32_587]])
      expect(after.adjustments).toHaveLength(1)
      expect(String(after.pdfFingerprint)).toContain('285174')
      expect(after.pdfFingerprint).not.toBe(before.pdfFingerprint)
      expect(table(TABLES.invoice).size).toBe(1)
    })

    it('a factored draft is re-rendered with the factor stamp at the new amount, and the order balance follows', async () => {
      table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, factored: true })
      await call('SAVE_AR_SETTINGS', { factorRemitTo: { name: 'OTR Solutions', noticeText: 'Assigned to OTR Solutions.' } })
      const { invoiceId } = await generate()
      expect(table(TABLES.invoice).get(invoiceId)!.factored).toBe(true)
      editCustomerCharges(275_000)
      await call('REVISE_INVOICE', { invoiceId, adjustments: [], reason: 'Rate edited before sending' })
      const after = table(TABLES.invoice).get(invoiceId)!
      expect(after).toMatchObject({ totalCents: 275_000, factored: true })
      expect(String(after.pdfFingerprint)).toMatch(/275000.*\|factored$/)
      expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ arBalanceCents: 275_000 })
    })

    it('refuses an edit that would take the invoice to zero', async () => {
      const { invoiceId } = await generate()
      editCustomerCharges(0)
      await expect(call('REVISE_INVOICE', { invoiceId, adjustments: [] })).rejects.toThrow(/more than zero/)
    })
  })

  it('refuses once money is applied, and refuses an adjustment without a reason', async () => {
    const { invoiceId } = await generate()
    await expect(call('REVISE_INVOICE', { invoiceId, adjustments: [{ kind: 'CREDIT', description: 'x', amountCents: 100 }] })).rejects.toThrow(/reason/)
    await call('RECORD_PAYMENT', { customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 100_000, applications: [{ invoiceId, amountCents: 100_000 }], creditApplications: [] })
    await expect(call('REVISE_INVOICE', { invoiceId, adjustments: [] })).rejects.toThrow(/credit memo/)
  })
})

describe('VOID_INVOICE', () => {
  it('is an admin act: Invoicing access alone cannot void', async () => {
    const { invoiceId } = await generate()
    await expect(call('VOID_INVOICE', { invoiceId, reason: 'duplicate' }, JENNY)).rejects.toThrow(/only an admin can void/)
    expect(table(TABLES.invoice).get(invoiceId)!.status).not.toBe('VOID')
  })

  it('puts the order back to UNBILLED, unfreezes the load and leaves the open book', async () => {
    const { invoiceId } = await generate()
    await call('VOID_INVOICE', { invoiceId, reason: 'duplicate' })

    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice).toMatchObject({ status: 'VOID', voidReason: 'duplicate' })
    expect(invoice.arOpen).toBeUndefined()
    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ arStatus: 'UNBILLED' })
    expect(table(TABLES.order).get(ORDER_ID)!.invoiceId).toBeUndefined()
    expect(table(TABLES.financials).get(LOAD_ID)!.frozenAt).toBeUndefined()
  })

  it('refuses once money has been applied', async () => {
    const { invoiceId } = await generate()
    await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 50_000,
      applications: [{ invoiceId, amountCents: 50_000 }], creditApplications: [],
    })
    await expect(call('VOID_INVOICE', { invoiceId, reason: 'oops' })).rejects.toThrow(/reverse the payment first/i)
  })

  it('refuses an invoice the factor already has', async () => {
    const { invoiceId } = await generate()
    await call('SEND_TO_FACTOR', { invoiceId })
    const row = table(TABLES.factoring).get('S000001-1')!
    table(TABLES.factoring).set('S000001-1', { ...row, otrInvoiceId: '99123' })
    await expect(call('VOID_INVOICE', { invoiceId, reason: 'oops' })).rejects.toThrow(/submitted to OTR as invoice 99123/)
  })

  it('archives an unsubmitted factoring row it raised', async () => {
    const { invoiceId } = await generate()
    await call('SEND_TO_FACTOR', { invoiceId })
    await call('VOID_INVOICE', { invoiceId, reason: 'rebill' })
    expect(table(TABLES.factoring).get('S000001-1')!.status).toBe('ARCHIVED')
  })

  describe('VOID_OTR_DELETED_INVOICE (deleted at OTR while OTR was waiting)', () => {
    async function submitted(otr: Record<string, unknown> = {}) {
      const { invoiceId } = await generate()
      await call('SEND_TO_FACTOR', { invoiceId })
      const row = table(TABLES.factoring).get('S000001-1')!
      table(TABLES.factoring).set('S000001-1', { ...row, status: 'PENDING_WITH_OTR', otrInvoiceId: '99123', otrStatus: 1, otrSubmittedAt: '2026-10-01T00:00:00.000Z', ...otr })
      return invoiceId
    }

    it('voids the invoice, unbills the order, unfreezes the load and archives the OTR row without touching the customer', async () => {
      const invoiceId = await submitted()
      const customerBefore = JSON.stringify(table(TABLES.customer).get(CUSTOMER_ID))
      await call('VOID_OTR_DELETED_INVOICE', { invoiceId, reason: 'Deleted invoice 99123 at OTR' })
      expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'VOID', voidReason: 'Deleted invoice 99123 at OTR' })
      expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ arStatus: 'UNBILLED' })
      expect(table(TABLES.order).get(ORDER_ID)!.invoiceId).toBeUndefined()
      expect(table(TABLES.financials).get(LOAD_ID)!.frozenAt).toBeUndefined()
      const row = table(TABLES.factoring).get('S000001-1')!
      expect(row.status).toBe('ARCHIVED')
      expect(row.invoiceId).toBeUndefined()
      expect(JSON.stringify(table(TABLES.customer).get(CUSTOMER_ID))).toBe(customerBefore)
    })

    it('is admin only and needs a reason', async () => {
      const invoiceId = await submitted()
      await expect(call('VOID_OTR_DELETED_INVOICE', { invoiceId, reason: 'x' }, JENNY)).rejects.toThrow(/only an admin can void/)
      await expect(call('VOID_OTR_DELETED_INVOICE', { invoiceId })).rejects.toThrow(/needs a reason/)
      expect(table(TABLES.invoice).get(invoiceId)!.status).not.toBe('VOID')
    })

    it('refuses once OTR approved or funded it, and the normal void still refuses an OTR invoice', async () => {
      const funded = await submitted({ status: 'FACTORED', otrStatus: 3 })
      await expect(call('VOID_OTR_DELETED_INVOICE', { invoiceId: funded, reason: 'x' })).rejects.toThrow(/cannot be voided here/)
      expect(table(TABLES.invoice).get(funded)!.status).not.toBe('VOID')
      await expect(call('VOID_INVOICE', { invoiceId: funded, reason: 'x' })).rejects.toThrow(/cannot be voided here/)
    })

    it('refuses an invoice that was never submitted to OTR', async () => {
      const { invoiceId } = await generate()
      await expect(call('VOID_OTR_DELETED_INVOICE', { invoiceId, reason: 'x' })).rejects.toThrow(/never submitted to OTR/)
    })

    it('refuses once money has been applied', async () => {
      const invoiceId = await submitted()
      await call('RECORD_PAYMENT', {
        customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 50_000,
        applications: [{ invoiceId, amountCents: 50_000 }], creditApplications: [],
      })
      await expect(call('VOID_OTR_DELETED_INVOICE', { invoiceId, reason: 'x' })).rejects.toThrow(/reverse the payment first/i)
    })
  })

  describe('RELEASE_DEAD_OTR_SUBMISSION (OTR invoice deleted, new bill to issue)', () => {
    /** The PRO 20136 state: invoice voided as deleted-at-OTR, then OTR's sync put the row back to waiting with status Dead. */
    async function deadRow(over: Record<string, unknown> = {}) {
      const { invoiceId } = await generate()
      await call('SEND_TO_FACTOR', { invoiceId })
      const row = table(TABLES.factoring).get('S000001-1')!
      table(TABLES.factoring).set('S000001-1', { ...row, status: 'PENDING_WITH_OTR', otrInvoiceId: '99123', otrStatus: '1', otrSubmittedAt: '2026-10-01T00:00:00.000Z', otrSubmittedBy: 'ryne', otrAmount: 60000, otrDocsUploaded: { POD: true } })
      await call('VOID_OTR_DELETED_INVOICE', { invoiceId, reason: 'Deleted at OTR' })
      table(TABLES.factoring).set('S000001-1', { ...table(TABLES.factoring).get('S000001-1')!, status: 'PENDING_WITH_OTR', otrStatus: '4', ...over })
      return 'S000001-1'
    }

    it('puts the row back to Need to factor, clears the OTR fields and keeps the old invoice in its history', async () => {
      const id = await deadRow()
      await call('RELEASE_DEAD_OTR_SUBMISSION', { proNumber: id, reason: 'Re-factor, deleted at OTR' })
      const row = table(TABLES.factoring).get(id)!
      expect(row.status).toBe('NEED_TO_FACTOR')
      for (const k of ['otrInvoiceId', 'otrStatus', 'otrSubmittedAt', 'otrSubmittedBy', 'otrAmount', 'otrDocsUploaded', 'invoiceId']) expect(row[k]).toBeUndefined()
      expect(row.otrPriorInvoices).toMatchObject([{ otrInvoiceId: '99123', otrStatus: '4', replacedBy: 'admin@bcatcorp.com' }])
    })

    it('lets Send to Factor link a new invoice onto the released row, and refuses it before the release', async () => {
      const id = await deadRow()
      const second = await generate()
      await expect(call('SEND_TO_FACTOR', { invoiceId: second.invoiceId })).rejects.toThrow(/already submitted to OTR as invoice 99123/)
      await call('RELEASE_DEAD_OTR_SUBMISSION', { proNumber: id, reason: 'Re-factor' })
      await call('SEND_TO_FACTOR', { invoiceId: second.invoiceId })
      expect(table(TABLES.factoring).get(id)).toMatchObject({ status: 'NEED_TO_FACTOR', invoiceId: second.invoiceId })
      expect(table(TABLES.factoring).get(id)!.otrInvoiceId).toBeUndefined()
    })

    it('is admin only and needs a reason', async () => {
      const id = await deadRow()
      await expect(call('RELEASE_DEAD_OTR_SUBMISSION', { proNumber: id, reason: 'x' }, JENNY)).rejects.toThrow(/only an admin/)
      await expect(call('RELEASE_DEAD_OTR_SUBMISSION', { proNumber: id })).rejects.toThrow(/needs a reason/)
      expect(table(TABLES.factoring).get(id)!.otrInvoiceId).toBe('99123')
    })

    it('refuses while OTR still holds it as live, or once it was funded', async () => {
      const live = await deadRow({ otrStatus: '1' })
      await expect(call('RELEASE_DEAD_OTR_SUBMISSION', { proNumber: live, reason: 'x' })).rejects.toThrow(/still holds invoice 99123 as Pending/)
      table(TABLES.factoring).set(live, { ...table(TABLES.factoring).get(live)!, otrStatus: '4', factoredAt: '2026-10-02T00:00:00.000Z' })
      await expect(call('RELEASE_DEAD_OTR_SUBMISSION', { proNumber: live, reason: 'x' })).rejects.toThrow(/already funded/)
      expect(table(TABLES.factoring).get(live)!.otrInvoiceId).toBe('99123')
    })

    it('refuses a row still tied to a live invoice, and a row never submitted', async () => {
      const id = await deadRow()
      const row = table(TABLES.factoring).get(id)!
      const live = [...table(TABLES.invoice).values()][0] as { id: string }
      table(TABLES.invoice).set(live.id, { ...(table(TABLES.invoice).get(live.id)!), status: 'ISSUED' })
      table(TABLES.factoring).set(id, { ...row, invoiceId: live.id })
      await expect(call('RELEASE_DEAD_OTR_SUBMISSION', { proNumber: id, reason: 'x' })).rejects.toThrow(/void that invoice first/)
      const { otrInvoiceId: _drop, ...never } = row
      table(TABLES.factoring).set(id, never)
      await expect(call('RELEASE_DEAD_OTR_SUBMISSION', { proNumber: id, reason: 'x' })).rejects.toThrow(/never submitted to OTR/)
    })
  })
})

// ── payments ────────────────────────────────────────────────────────────────

describe('RECORD_PAYMENT', () => {
  it('part-pays without moving the order off UNPAID', async () => {
    const { invoiceId } = await generate()
    await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'ACH', reference: '778',
      amountCents: 100_000, applications: [{ invoiceId, amountCents: 100_000 }], creditApplications: [],
    })
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'PARTIAL', paidCents: 100_000, balanceCents: 150_000, arOpen: 'OPEN' })
    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ arStatus: 'UNPAID', arBalanceCents: 150_000 })
  })

  it('settles the invoice and the order only at a zero balance', async () => {
    const { invoiceId } = await generate()
    await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK',
      amountCents: 250_000, applications: [{ invoiceId, amountCents: 250_000 }], creditApplications: [],
    })
    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice).toMatchObject({ status: 'PAID', balanceCents: 0 })
    expect(invoice.arOpen).toBeUndefined()
    // Dated the day the money came in, not the day it was keyed (days to pay reads it).
    expect(invoice.paidAt).toBe('2026-10-25T12:00:00.000Z')
    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ arStatus: 'PAID', arBalanceCents: 0, paidAt: '2026-10-25T12:00:00.000Z' })
  })

  it('keeps an overpayment on the row as customer credit', async () => {
    const { invoiceId } = await generate()
    const out = (await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'WIRE',
      amountCents: 300_000, applications: [{ invoiceId, amountCents: 250_000 }], creditApplications: [],
    })) as { payment: Row }
    expect(out.payment).toMatchObject({ appliedCents: 250_000, unappliedCents: 50_000 })
  })

  it('accepts an overpayment as paid in full without creating credit, and can still reverse it', async () => {
    const { invoiceId } = await generate()
    const out = (await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', reference: '1001',
      amountCents: 300_000, applications: [{ invoiceId, amountCents: 250_000 }], creditApplications: [],
      acceptOverage: true, overageReason: 'customer rounded up',
    })) as { payment: Row }
    expect(out.payment).toMatchObject({
      appliedCents: 250_000, unappliedCents: 0, overageAcceptedCents: 50_000, overageReason: 'customer rounded up',
    })
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'PAID', balanceCents: 0 })
    await call('REVERSE_PAYMENT', { paymentId: String(out.payment.id), reason: 'bounced' })
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ balanceCents: 250_000 })
  })

  it('refuses to apply more than the invoice owes', async () => {
    const { invoiceId } = await generate()
    await expect(call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK',
      amountCents: 400_000, applications: [{ invoiceId, amountCents: 400_000 }], creditApplications: [],
    })).rejects.toThrow(/outstanding/)
    expect(table(TABLES.arPayment).size).toBe(0)
  })

  it('loses the transaction when the invoice is paid under it', async () => {
    const { invoiceId } = await generate()
    const original = send.getMockImplementation()!
    let armed = true
    send.mockImplementation((cmd: MockCommand) => {
      if (armed && cmd.__type === 'Transact') {
        armed = false
        // Somebody else's cheque lands between our read and our write.
        const invoice = table(TABLES.invoice).get(invoiceId)!
        table(TABLES.invoice).set(invoiceId, { ...invoice, paidCents: 250_000, balanceCents: 0, status: 'PAID' })
      }
      return original(cmd)
    })
    await expect(call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK',
      amountCents: 250_000, applications: [{ invoiceId, amountCents: 250_000 }], creditApplications: [],
    })).rejects.toThrow()
    expect(table(TABLES.invoice).get(invoiceId)!.paidCents).toBe(250_000)
    expect(table(TABLES.arPayment).size).toBe(0)
  })

  it('refuses to move an order that has been re-invoiced under it', async () => {
    const { invoiceId } = await generate()
    const original = send.getMockImplementation()!
    let armed = true
    send.mockImplementation((cmd: MockCommand) => {
      if (armed && cmd.__type === 'Transact') {
        armed = false
        table(TABLES.order).set(ORDER_ID, { ...table(TABLES.order).get(ORDER_ID)!, invoiceId: 'INV-000099' })
      }
      return original(cmd)
    })
    await expect(call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK',
      amountCents: 250_000, applications: [{ invoiceId, amountCents: 250_000 }], creditApplications: [],
    })).rejects.toThrow()
    expect(table(TABLES.arPayment).size).toBe(0)
    expect(table(TABLES.invoice).get(invoiceId)!.paidCents).toBe(0)
  })

  it('spends a credit with a conditional ADD, and refuses when it was spent first', async () => {
    const { invoiceId } = await generate()
    const credit = (await call('CREATE_CREDIT', {
      customerId: CUSTOMER_ID, memoDate: '2026-10-01', amountCents: 50_000, note: 'short pay settlement',
    })) as { payment: Row }
    const creditId = String(credit.payment.id)

    const original = send.getMockImplementation()!
    let armed = true
    send.mockImplementation((cmd: MockCommand) => {
      if (armed && cmd.__type === 'Transact') {
        armed = false
        table(TABLES.arPayment).set(creditId, { ...table(TABLES.arPayment).get(creditId)!, unappliedCents: 0 })
      }
      return original(cmd)
    })
    await expect(call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK',
      amountCents: 200_000,
      applications: [{ invoiceId, amountCents: 250_000 }],
      creditApplications: [{ paymentId: creditId, amountCents: 50_000 }],
    })).rejects.toThrow()
    expect(table(TABLES.invoice).get(invoiceId)!.paidCents).toBe(0)

    send.mockImplementation(original)
    table(TABLES.arPayment).set(creditId, { ...table(TABLES.arPayment).get(creditId)!, unappliedCents: 50_000 })
    await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK',
      amountCents: 200_000,
      applications: [{ invoiceId, amountCents: 250_000 }],
      creditApplications: [{ paymentId: creditId, amountCents: 50_000 }],
    })
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'PAID', balanceCents: 0 })
    expect(table(TABLES.arPayment).get(creditId)).toMatchObject({ unappliedCents: 0, appliedCents: 50_000 })
  })

  it('is idempotent for one client request id', async () => {
    const { invoiceId } = await generate()
    const input = {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 100_000,
      applications: [{ invoiceId, amountCents: 100_000 }], creditApplications: [], clientRequestId: 'press-1',
    }
    const first = (await call('RECORD_PAYMENT', input)) as { duplicate: boolean }
    const second = (await call('RECORD_PAYMENT', input)) as { duplicate: boolean }
    expect(first.duplicate).toBe(false)
    expect(second.duplicate).toBe(true)
    expect(table(TABLES.arPayment).size).toBe(1)
    expect(table(TABLES.invoice).get(invoiceId)!.paidCents).toBe(100_000)
  })

  it('answers a simultaneous duplicate with the row the winner wrote, not an error', async () => {
    const { invoiceId } = await generate()
    const input = {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 100_000,
      applications: [{ invoiceId, amountCents: 100_000 }], creditApplications: [], clientRequestId: 'press-2',
    }
    // Both copies read nothing; the other one lands between our read and our write.
    const original = send.getMockImplementation()!
    let armed = true
    send.mockImplementation((cmd: MockCommand) => {
      if (armed && cmd.__type === 'Transact') {
        armed = false
        const put = (cmd.input.TransactItems as Record<string, Record<string, unknown>>[])
          .find((entry) => entry.Put)!.Put as { Item: Record<string, unknown> }
        const row = unmarshall(put.Item as never) as Row
        table(TABLES.arPayment).set(String(row.id), row)
        table(TABLES.invoice).set(invoiceId, {
          ...table(TABLES.invoice).get(invoiceId)!,
          paidCents: 100_000, balanceCents: 150_000, status: 'PARTIAL',
        })
      }
      return original(cmd)
    })
    const out = (await call('RECORD_PAYMENT', input)) as { duplicate: boolean }
    expect(out.duplicate).toBe(true)
    expect(table(TABLES.arPayment).size).toBe(1)
    // The invoice carries exactly one application of the money, not two.
    expect(table(TABLES.invoice).get(invoiceId)!.paidCents).toBe(100_000)
  })

  it('stores the typed date at noon UTC so it cannot slide a month', async () => {
    const { invoiceId } = await generate()
    const out = (await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-31', method: 'CHECK', amountCents: 1000,
      applications: [{ invoiceId, amountCents: 1000 }], creditApplications: [],
    })) as { payment: Row }
    expect(out.payment.receivedAt).toBe('2026-10-31T12:00:00.000Z')
  })
})

describe('ACCEPT_DIFFERENCES', () => {
  const part = async () => {
    const { invoiceId } = await generate()
    const out = (await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', reference: '55',
      amountCents: 200_000, applications: [{ invoiceId, amountCents: 200_000 }], creditApplications: [],
    })) as { payment: Row }
    return { invoiceId, paymentId: String(out.payment.id) }
  }

  it('writes a short pay off as paid in full', async () => {
    const { invoiceId } = await part()
    const out = (await call('ACCEPT_DIFFERENCES', { items: [{ kind: 'SHORT', invoiceId, expectedCents: 50_000 }], clientRequestId: 'b1' })) as unknown as { accepted: number; failed: number }
    expect(out).toMatchObject({ accepted: 1, failed: 0 })
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'PAID', balanceCents: 0 })
    const wo = [...table(TABLES.arPayment).values()].find((r) => r.kind === 'WRITE_OFF')
    expect(wo).toMatchObject({ amountCents: 50_000, note: 'Short pay accepted as paid in full' })
  })

  it('moves an open overpay into accepted, and the payment still reverses', async () => {
    const { invoiceId } = await generate()
    const paid = (await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'WIRE',
      amountCents: 300_000, applications: [{ invoiceId, amountCents: 250_000 }], creditApplications: [],
    })) as { payment: Row }
    const pid = String(paid.payment.id)
    const out = (await call('ACCEPT_DIFFERENCES', { items: [{ kind: 'OVER', paymentId: pid, expectedCents: 50_000 }], clientRequestId: 'b2' })) as unknown as { accepted: number }
    expect(out.accepted).toBe(1)
    expect(table(TABLES.arPayment).get(pid)).toMatchObject({ unappliedCents: 0, overageAcceptedCents: 50_000 })
    await call('REVERSE_PAYMENT', { paymentId: pid, reason: 'bounced' })
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ balanceCents: 250_000 })
  })

  it('skips an item whose amount changed and carries on with the rest', async () => {
    const { invoiceId } = await part()
    const out = (await call('ACCEPT_DIFFERENCES', {
      items: [{ kind: 'SHORT', invoiceId, expectedCents: 40_000 }, { kind: 'SHORT', invoiceId, expectedCents: 50_000 }], clientRequestId: 'b3',
    })) as unknown as { accepted: number; failed: number; results: Array<{ ok: boolean; error?: string }> }
    expect(out).toMatchObject({ accepted: 1, failed: 1 })
    expect(out.results[0].error).toMatch(/refresh/)
  })

  it('is safe to retry', async () => {
    const { invoiceId } = await part()
    const input = { items: [{ kind: 'SHORT', invoiceId, expectedCents: 50_000 }], clientRequestId: 'b4' }
    await call('ACCEPT_DIFFERENCES', input)
    await call('ACCEPT_DIFFERENCES', input)
    expect([...table(TABLES.arPayment).values()].filter((r) => r.kind === 'WRITE_OFF')).toHaveLength(1)
  })
})

describe('WRITE_OFF', () => {
  it('settles the remainder without pretending it was paid', async () => {
    const { invoiceId } = await generate()
    await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 249_000,
      applications: [{ invoiceId, amountCents: 249_000 }], creditApplications: [],
    })
    await call('WRITE_OFF', { invoiceId, amountCents: 1_000, reason: 'short pay, not worth chasing' })
    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice).toMatchObject({ status: 'PAID', paidCents: 249_000, writtenOffCents: 1_000, balanceCents: 0 })
    expect(table(TABLES.order).get(ORDER_ID)!.arStatus).toBe('PAID')
  })

  it('refuses more than the balance', async () => {
    const { invoiceId } = await generate()
    await expect(call('WRITE_OFF', { invoiceId, amountCents: 300_000, reason: 'nope' })).rejects.toThrow(/outstanding/)
  })

  it('refuses without a reason', async () => {
    const { invoiceId } = await generate()
    await expect(call('WRITE_OFF', { invoiceId, amountCents: 1_000 })).rejects.toThrow(/reason/)
  })
})

describe('REVERSE_PAYMENT', () => {
  it('restores the balance, reopens the invoice and takes the order off PAID', async () => {
    const { invoiceId } = await generate()
    const posted = (await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 250_000,
      applications: [{ invoiceId, amountCents: 250_000 }], creditApplications: [],
    })) as { payment: Row }

    await call('REVERSE_PAYMENT', { paymentId: String(posted.payment.id), reason: 'cheque bounced' })

    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice).toMatchObject({ status: 'ISSUED', paidCents: 0, balanceCents: 250_000, arOpen: 'OPEN' })
    expect(invoice.paidAt).toBeUndefined()
    const order = table(TABLES.order).get(ORDER_ID)!
    expect(order).toMatchObject({ arStatus: 'UNPAID', arBalanceCents: 250_000 })
    expect(order.paidAt).toBeUndefined()
    expect(table(TABLES.arPayment).get(String(posted.payment.id))!.reversedByPaymentId).toBeTruthy()
  })

  it('gives a spent credit back', async () => {
    const { invoiceId } = await generate()
    const credit = (await call('CREATE_CREDIT', { customerId: CUSTOMER_ID, memoDate: '2026-10-01', amountCents: 50_000, note: 'goodwill' })) as { payment: Row }
    const creditId = String(credit.payment.id)
    const posted = (await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 200_000,
      applications: [{ invoiceId, amountCents: 250_000 }],
      creditApplications: [{ paymentId: creditId, amountCents: 50_000 }],
    })) as { payment: Row }

    await call('REVERSE_PAYMENT', { paymentId: String(posted.payment.id), reason: 'wrong invoice' })
    expect(table(TABLES.arPayment).get(creditId)).toMatchObject({ unappliedCents: 50_000, appliedCents: 0 })
  })

  it('refuses a second reversal', async () => {
    const { invoiceId } = await generate()
    const posted = (await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 250_000,
      applications: [{ invoiceId, amountCents: 250_000 }], creditApplications: [],
    })) as { payment: Row }
    await call('REVERSE_PAYMENT', { paymentId: String(posted.payment.id), reason: 'bounced' })
    await expect(call('REVERSE_PAYMENT', { paymentId: String(posted.payment.id), reason: 'again' }))
      .rejects.toThrow(/already been reversed/)
  })
})

// ── factoring ───────────────────────────────────────────────────────────────

describe('SETTLE_FACTORED_INVOICES', () => {
  it('is turned off: an OTR-approved invoice stays open and the factoring row stays FACTORED', async () => {
    const { invoiceId } = await generate()
    await call('SEND_TO_FACTOR', { invoiceId })
    const row = table(TABLES.factoring).get('S000001-1')!
    table(TABLES.factoring).set('S000001-1', { ...row, status: 'FACTORED', otrInvoiceId: '99123', factoredAt: '2026-11-03T15:00:00.000Z' })
    await expect(call('SETTLE_FACTORED_INVOICES', {})).rejects.toThrow(/turned off/)
    const scheduled = await handler({ source: 'aws.events' } as never)
    expect(scheduled).toMatchObject({ skipped: true })
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'ISSUED' })
    expect(table(TABLES.factoring).get('S000001-1')).toMatchObject({ status: 'FACTORED' })
    expect([...table(TABLES.arPayment).values()].filter((p) => p.kind === 'PAYMENT')).toHaveLength(0)
  })
})

describe('SEND_TO_FACTOR', () => {
  it('writes the queue row the intake e-mail would have written, and stops there', async () => {
    const { invoiceId } = await generate()
    const out = (await call('SEND_TO_FACTOR', { invoiceId })) as { factoringItem: Row; reused: boolean }

    const row = table(TABLES.factoring).get('S000001-1')!
    expect(row).toMatchObject({
      id: 'S000001-1',
      proNumber: 'S000001-1',
      status: 'NEED_TO_FACTOR',
      source: 'TMS',
      invoiceId,
      orderId: ORDER_ID,
      shipmentId: SHIPMENT_ID,
      messageId: `tms:${invoiceId}`,
      fromEmail: 'jenny@bcatcorp.com',
    })
    expect(row.otrManualFields).toMatchObject({
      InvoiceNo: 'S000001',
      InvoiceAmount: '2500.00',
      BrokerMC: '123456',
      FromCity: 'Chicago',
      FromState: 'IL',
      FromZip: '60601',
      ToCity: 'Dallas',
      ToState: 'TX',
      ToZip: '75201',
    })
    // Nothing was submitted: that is a person's job on /factoring.
    expect(row.otrInvoiceId).toBeUndefined()
    expect(out.reused).toBe(false)
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ factored: true, factoringItemId: 'S000001-1' })
  })

  it('is idempotent: a second press reuses the row rather than double-factoring', async () => {
    const { invoiceId } = await generate()
    await call('SEND_TO_FACTOR', { invoiceId })
    const again = (await call('SEND_TO_FACTOR', { invoiceId })) as { reused: boolean }
    expect(again.reused).toBe(true)
    expect(table(TABLES.factoring).size).toBe(1)
  })

  it('refuses a PRO the factor already holds', async () => {
    const { invoiceId } = await generate()
    table(TABLES.factoring).set('S000001-1', {
      id: 'S000001-1', proNumber: 'S000001-1', status: 'PENDING_WITH_OTR', otrInvoiceId: '55001',
      subject: 'x', fromEmail: 'y@z', messageId: 'm', receivedAt: '2026-10-01T00:00:00.000Z',
    })
    await expect(call('SEND_TO_FACTOR', { invoiceId })).rejects.toThrow(/already submitted to OTR as invoice 55001/)
  })

  it('refuses a customer with no MC number', async () => {
    table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, mcNumber: null })
    const { invoiceId } = await generate()
    await expect(call('SEND_TO_FACTOR', { invoiceId })).rejects.toThrow(/MC/i)
  })
})

// ── settings ────────────────────────────────────────────────────────────────

describe('SAVE_AR_SETTINGS', () => {
  it('refuses a number format with no counter token and a template with no number', async () => {
    await expect(call('SAVE_AR_SETTINGS', { invoiceNumberFormat: 'INV-{yyyy}' })).rejects.toThrow(/\{n\}/)
    await expect(call('SAVE_AR_SETTINGS', { invoiceEmailTemplate: 'Please pay us.' })).rejects.toThrow(/\{number\}/)
  })

  it('stores what it accepts and uses it on the next invoice', async () => {
    await call('SAVE_AR_SETTINGS', { invoiceNumberFormat: 'B{yyyy}-{n:4}' })
    const { number } = await generate()
    // Numbering follows the PRO # now; the format setting is kept but no longer numbers invoices.
    expect(number).toBe('S000001')
  })

  it('stores the OTR factoring fee in basis points and refuses more than 10%', async () => {
    await call('SAVE_AR_SETTINGS', { factorFeeBps: 250 })
    expect(table(TABLES.settings).get('default')).toMatchObject({ factorFeeBps: 250 })
    await expect(call('SAVE_AR_SETTINGS', { factorFeeBps: 1500 })).rejects.toThrow(/factorFeeBps/)
  })

  it('stores the auto-accept payment difference in cents (0 = off) and refuses more than $100', async () => {
    await call('SAVE_AR_SETTINGS', { payDiffAutoAcceptCents: 200 })
    expect(table(TABLES.settings).get('default')).toMatchObject({ payDiffAutoAcceptCents: 200 })
    await call('SAVE_AR_SETTINGS', { payDiffAutoAcceptCents: 0 })
    expect(table(TABLES.settings).get('default')).toMatchObject({ payDiffAutoAcceptCents: 0 })
    await expect(call('SAVE_AR_SETTINGS', { payDiffAutoAcceptCents: 10_001 })).rejects.toThrow(/payDiffAutoAcceptCents/)
  })

  describe('invoice series start (Aljex-exit DECIDED-6)', () => {
    const settingsRow = () => table(TABLES.settings).get('default')!

    it('makes the start the next invoice number, in plain numbers when asked', async () => {
      await call('SAVE_AR_SETTINGS', { invoiceSeriesStart: 20000, usePlainInvoiceNumbers: true })
      expect(settingsRow()).toMatchObject({ nextInvoiceNumber: 19999, invoiceSeriesStart: 20000, invoiceNumberFormat: '{n}' })
      expect(settingsRow().invoiceSeriesStartedAt).toBeTruthy()
      const { number } = await generate()
      expect(number).toBe('S000001')
    })

    it('refuses a start at or below the highest imported invoice number', async () => {
      settingsRow().maxImportedInvoiceNumber = 14912
      await expect(call('SAVE_AR_SETTINGS', { invoiceSeriesStart: 14912 })).rejects.toThrow(/above the highest imported invoice number \(14912\)/)
      await call('SAVE_AR_SETTINGS', { invoiceSeriesStart: 14913 })
      expect(settingsRow().nextInvoiceNumber).toBe(14912)
    })

    it('never moves backwards past numbers already issued', async () => {
      settingsRow().nextInvoiceNumber = 20050
      await expect(call('SAVE_AR_SETTINGS', { invoiceSeriesStart: 20000 })).rejects.toThrow(/only move forward/)
      expect(settingsRow().nextInvoiceNumber).toBe(20050)
    })

    it('loses a race cleanly: a counter that moved after the read refuses the write', async () => {
      // Two admins saved: the second read counter 0, but the first already issued up to 30000.
      const original = settingsRow()
      let reads = 0
      const row = new Proxy(original, {
        get(target, prop) {
          if (prop === 'nextInvoiceNumber') { reads += 1; return reads === 1 ? 0 : 30000 }
          return Reflect.get(target, prop)
        },
        has: (target, prop) => Reflect.has(target, prop),
      })
      table(TABLES.settings).set('default', row)
      await expect(call('SAVE_AR_SETTINGS', { invoiceSeriesStart: 20000 })).rejects.toThrow(/changed by someone else/)
    })

    it('refuses non-integers and zero', async () => {
      await expect(call('SAVE_AR_SETTINGS', { invoiceSeriesStart: 0 })).rejects.toThrow()
      await expect(call('SAVE_AR_SETTINGS', { invoiceSeriesStart: 20000.5 })).rejects.toThrow()
    })
  })
})

// ── what the Fable review turned up ─────────────────────────────────────────

describe('review regressions', () => {
  it('refuses to spend a credit that has been reversed', async () => {
    const { invoiceId } = await generate()
    const credit = (await call('CREATE_CREDIT', {
      customerId: CUSTOMER_ID, memoDate: '2026-10-01', amountCents: 50_000, note: 'issued by mistake',
    })) as { payment: Row }
    const creditId = String(credit.payment.id)

    await call('REVERSE_PAYMENT', { paymentId: creditId, reason: 'issued against the wrong customer' })
    // The reversal takes the money off the row, not just the label.
    expect(table(TABLES.arPayment).get(creditId)).toMatchObject({ unappliedCents: 0 })

    await expect(call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: 200_000,
      applications: [{ invoiceId, amountCents: 250_000 }],
      creditApplications: [{ paymentId: creditId, amountCents: 50_000 }],
    })).rejects.toThrow(/has been reversed/)
    expect(table(TABLES.invoice).get(invoiceId)!.paidCents).toBe(0)
  })

  it('loses the reversal when the credit is spent first, rather than letting both stand', async () => {
    await generate()
    const credit = (await call('CREATE_CREDIT', {
      customerId: CUSTOMER_ID, memoDate: '2026-10-01', amountCents: 50_000, note: 'goodwill',
    })) as { payment: Row }
    const creditId = String(credit.payment.id)

    const original = send.getMockImplementation()!
    let armed = true
    send.mockImplementation((cmd: MockCommand) => {
      if (armed && cmd.__type === 'Transact') {
        armed = false
        table(TABLES.arPayment).set(creditId, { ...table(TABLES.arPayment).get(creditId)!, unappliedCents: 0, appliedCents: 50_000 })
      }
      return original(cmd)
    })
    await expect(call('REVERSE_PAYMENT', { paymentId: creditId, reason: 'changed my mind' })).rejects.toThrow()
    expect(table(TABLES.arPayment).get(creditId)!.reversedByPaymentId).toBeUndefined()
  })

  it('does not claim an e-mail went out when an invoice is marked sent by hand', async () => {
    const { invoiceId } = await generate()
    await call('MARK_SENT', { invoiceId, note: 'faxed to their AP desk' })
    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice.markedSentAt).toBeTruthy()
    expect(invoice.markedSentNote).toBe('faxed to their AP desk')
    // `sentAt` means SES accepted it. Nothing did.
    expect(invoice.sentAt).toBeUndefined()
    expect(invoice.sentCount).toBe(0)
  })

  describe('OTR offset flag (SET_OTR_OFFSET)', () => {
    it('flags an invoice with the note, audits it, and changes no money', async () => {
      const { invoiceId } = await generate()
      const before = { ...table(TABLES.invoice).get(invoiceId)! }
      const out = (await call('SET_OTR_OFFSET', { invoiceIds: [invoiceId], note: 'OTR says the customer paid us directly' })) as { done: Row[]; skipped: Row[] }
      expect(out.done).toHaveLength(1)
      expect(out.skipped).toHaveLength(0)
      const invoice = table(TABLES.invoice).get(invoiceId)!
      expect(invoice.otrOffset).toMatchObject({ note: 'OTR says the customer paid us directly' })
      expect((invoice.otrOffset as Row).flaggedBy).toBeTruthy()
      for (const k of ['paidCents', 'balanceCents', 'totalCents', 'status', 'writtenOffCents', 'factored', 'pdfKey']) expect(invoice[k]).toEqual(before[k])
    })

    it('needs a note to flag, but not to clear', async () => {
      const { invoiceId } = await generate()
      await expect(call('SET_OTR_OFFSET', { invoiceIds: [invoiceId] })).rejects.toThrow(/needs a note/)
      await call('SET_OTR_OFFSET', { invoiceIds: [invoiceId], note: 'OTR offset' })
      const out = (await call('SET_OTR_OFFSET', { invoiceIds: [invoiceId], clear: true })) as { done: Row[] }
      expect(out.done).toHaveLength(1)
      expect(table(TABLES.invoice).get(invoiceId)!.otrOffset).toBeUndefined()
    })

    it('keeps the flag through a payment and its reversal', async () => {
      const { invoiceId } = await generate()
      await call('SET_OTR_OFFSET', { invoiceIds: [invoiceId], note: 'OTR offset' })
      const total = Number(table(TABLES.invoice).get(invoiceId)!.totalCents)
      const paid = (await call('RECORD_PAYMENT', { customerId: CUSTOMER_ID, receivedAt: '2026-10-25', method: 'CHECK', amountCents: total, applications: [{ invoiceId, amountCents: total }], creditApplications: [] })) as { payment: Row }
      expect(table(TABLES.invoice).get(invoiceId)!.otrOffset).toBeTruthy()
      await call('REVERSE_PAYMENT', { paymentId: String(paid.payment.id), reason: 'OTR offset; confirming customer payment' })
      const invoice = table(TABLES.invoice).get(invoiceId)!
      expect(invoice.otrOffset).toBeTruthy()
      expect(invoice.paidCents).toBe(0)
    })

    it('skips a void or missing invoice without holding up the rest', async () => {
      const { invoiceId } = await generate()
      const out = (await call('SET_OTR_OFFSET', { invoiceIds: [invoiceId, 'nope'], note: 'OTR offset' })) as { done: Row[]; skipped: Row[] }
      expect(out.done).toHaveLength(1)
      expect(out.skipped).toEqual([{ invoiceId: 'nope', reason: 'Invoice not found' }])
    })
  })

  describe('an AUTO SHIPPER is never factored (Ryne 2026-11-27)', () => {
    const makeAutoShipper = () => table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, name: 'AUTO SHIPPER', billingMethod: 'FACTOR', factored: true })

    it('refuses Send to Factor, even for a customer set to FACTOR', async () => {
      const { invoiceId } = await generate()
      await call('SAVE_AR_SETTINGS', { factorRemitTo: { name: 'OTR Solutions' } })
      makeAutoShipper()
      await expect(call('SEND_TO_FACTOR', { invoiceId })).rejects.toThrow(/auto shipper invoices are never factored/i)
      expect(table(TABLES.factoring).size).toBe(0)
      expect(table(TABLES.invoice).get(invoiceId)!.factored).not.toBe(true)
    })

    it('refuses by the Square channel too, whatever the customer is called', async () => {
      const { invoiceId } = await generate()
      table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, name: 'Some Other Name', invoiceChannel: 'SQUARE', billingMethod: 'FACTOR' })
      await expect(call('SEND_TO_FACTOR', { invoiceId })).rejects.toThrow(/auto shipper invoices are never factored/i)
    })

    describe('CLEAR_FACTORED_FLAG', () => {
      const flagged = async () => {
        const { invoiceId } = await generate()
        // What the Aljex / AR sheet imports left: factored, marked sent by hand, no queue row, no payment.
        table(TABLES.invoice).set(invoiceId, { ...table(TABLES.invoice).get(invoiceId)!, factored: true, markedSentAt: '2026-11-12T12:00:00.000Z', markedSentNote: 'Invoiced outside BCAT Ops (Square)' })
        return invoiceId
      }

      it('takes an imported factored invoice with no OTR activity back to manual, keeping its balance and sent stamp', async () => {
        const invoiceId = await flagged()
        const before = { ...table(TABLES.invoice).get(invoiceId)! }
        const out = (await call('CLEAR_FACTORED_FLAG', { invoiceIds: [invoiceId], reason: 'Ryne: auto shippers are never factored' })) as { done: Row[]; skipped: Row[] }
        expect(out.done).toHaveLength(1)
        expect(out.skipped).toHaveLength(0)
        const invoice = table(TABLES.invoice).get(invoiceId)!
        expect(invoice.factored).toBe(false)
        expect(invoice.factoringItemId).toBeUndefined()
        for (const k of ['paidCents', 'balanceCents', 'totalCents', 'status', 'number', 'markedSentAt']) expect(invoice[k]).toEqual(before[k])
        expect((invoice.remitTo as Row)?.name ?? '').not.toBe('OTR Solutions')
        expect(auditRows('CLEAR_FACTORED_FLAG', 'Invoice')).toHaveLength(1)
        expect(sesSend).not.toHaveBeenCalled()
      })

      it('is an admin act and needs a reason', async () => {
        const invoiceId = await flagged()
        await expect(call('CLEAR_FACTORED_FLAG', { invoiceIds: [invoiceId], reason: 'x' }, JENNY)).rejects.toThrow(/Forbidden/)
        await expect(call('CLEAR_FACTORED_FLAG', { invoiceIds: [invoiceId] })).rejects.toThrow(/needs a reason/)
        expect(table(TABLES.invoice).get(invoiceId)!.factored).toBe(true)
      })

      it('leaves an invoice that is really with OTR, or has money on it, and says why', async () => {
        const invoiceId = await flagged()
        table(TABLES.factoring).set('S000001-1', { id: 'S000001-1', __typename: 'FactoringItem', invoiceId, status: 'PENDING_WITH_OTR', otrInvoiceId: '99123' })
        table(TABLES.invoice).set(invoiceId, { ...table(TABLES.invoice).get(invoiceId)!, factoringItemId: 'S000001-1' })
        const live = (await call('CLEAR_FACTORED_FLAG', { invoiceIds: [invoiceId], reason: 'r' })) as { done: Row[]; skipped: Row[] }
        expect(live.done).toHaveLength(0)
        expect(live.skipped[0].reason).toMatch(/really with the factor/)
        expect(table(TABLES.invoice).get(invoiceId)!.factored).toBe(true)

        table(TABLES.factoring).delete('S000001-1')
        table(TABLES.invoice).set(invoiceId, { ...table(TABLES.invoice).get(invoiceId)!, factoringItemId: undefined, paidCents: 1000 })
        const paid = (await call('CLEAR_FACTORED_FLAG', { invoiceIds: [invoiceId], reason: 'r' })) as { done: Row[]; skipped: Row[] }
        expect(paid.skipped[0].reason).toMatch(/Money has already been taken/)
      })

      it('skips an invoice that is not marked factored, and a missing one, without holding up the rest', async () => {
        const invoiceId = await flagged()
        const { invoiceId: plain } = await generate().catch(() => ({ invoiceId: 'none' }))
        const out = (await call('CLEAR_FACTORED_FLAG', { invoiceIds: [invoiceId, 'nope', plain], reason: 'r' })) as { done: Row[]; skipped: Row[] }
        expect(out.done.map((d) => d.invoiceId)).toContain(invoiceId)
        expect(out.skipped.some((x) => x.invoiceId === 'nope')).toBe(true)
      })
    })
  })

  it('refuses to re-render a void invoice over the document that was sent', async () => {
    const { invoiceId } = await generate()
    const before = table(TABLES.invoice).get(invoiceId)!.pdfKey
    await call('VOID_INVOICE', { invoiceId, reason: 'wrong rate' })
    await expect(call('RENDER_INVOICE_PDF', { invoiceId })).rejects.toThrow(/record of what was sent/)
    expect(table(TABLES.invoice).get(invoiceId)!.pdfKey).toBe(before)
  })

  it('refuses to bill a factored customer until the factor remit-to exists, then prints it', async () => {
    table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, factored: true })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/no factor remit-to is set up/)

    await call('SAVE_AR_SETTINGS', { factorRemitTo: { name: 'OTR Solutions', noticeText: 'Assigned to OTR Solutions.' } })
    const { invoiceId } = await generate()
    expect(table(TABLES.invoice).get(invoiceId)!.remitTo).toMatchObject({ name: 'OTR Solutions' })
  })

  it('re-addresses an unsent draft to the factor when the customer was switched to FACTOR after it was issued', async () => {
    // Issued while the customer was billed manually: it prints our own (or no) remit-to.
    const { invoiceId } = await generate()
    expect((table(TABLES.invoice).get(invoiceId)!.remitTo as Row).name).not.toBe('OTR Solutions')
    table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, factored: true })
    await call('SAVE_AR_SETTINGS', { factorRemitTo: { name: 'OTR Solutions', noticeText: 'Assigned to OTR Solutions.' } })

    await call('SEND_TO_FACTOR', { invoiceId })
    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice.remitTo).toMatchObject({ name: 'OTR Solutions', noticeText: 'Assigned to OTR Solutions.' })
    expect(invoice).toMatchObject({ factored: true, status: 'ISSUED', sentCount: 0 })
    expect(auditRows('SEND_TO_FACTOR', 'Invoice')[0].changes).toContain('readdressedTo')
    expect(sesSend).not.toHaveBeenCalled()
  })

  it('still refuses to re-address an invoice that was already sent', async () => {
    const { invoiceId } = await generate()
    await call('MARK_SENT', { invoiceId, note: 'faxed to their AP desk' })
    table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, factored: true })
    await call('SAVE_AR_SETTINGS', { factorRemitTo: { name: 'OTR Solutions' } })
    await expect(call('SEND_TO_FACTOR', { invoiceId })).rejects.toThrow(/not the factor; void and re-issue/)
    expect((table(TABLES.invoice).get(invoiceId)!.remitTo as Row).name).not.toBe('OTR Solutions')
  })

  describe('invoice method follows the customer (Ryne 2026-11-16)', () => {
    const factoredDraft = async () => {
      table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, factored: true })
      await call('SAVE_AR_SETTINGS', { factorRemitTo: { name: 'OTR Solutions', noticeText: 'Assigned to OTR Solutions.' } })
      const { invoiceId } = await generate()
      await call('SEND_TO_FACTOR', { invoiceId })
      return invoiceId
    }

    it('takes an unsent factored draft to manual: off the queue, off the order, remit-to no longer the factor', async () => {
      const invoiceId = await factoredDraft()
      const itemId = String(table(TABLES.invoice).get(invoiceId)!.factoringItemId)
      expect(table(TABLES.factoring).get(itemId)!.status).toBe('NEED_TO_FACTOR')

      const out = (await call('SET_INVOICE_METHOD', { invoiceId, method: 'MANUAL' })) as Row
      expect(out).toMatchObject({ changed: true, customerChanged: true, from: 'FACTOR', to: 'MANUAL' })
      const invoice = table(TABLES.invoice).get(invoiceId)!
      expect(invoice.factored).toBe(false)
      expect(invoice.factoringItemId).toBeUndefined()
      expect((invoice.remitTo as Row).name).not.toBe('OTR Solutions')
      expect(table(TABLES.factoring).get(itemId)).toMatchObject({ status: 'ARCHIVED', manualReason: 'CUSTOMER_METHOD' })
      expect(table(TABLES.order).get(ORDER_ID)!.factoringItemId).toBeUndefined()
      expect(table(TABLES.customer).get(CUSTOMER_ID)).toMatchObject({ billingMethod: 'MANUAL', factored: false })
      expect(auditRows('SET_INVOICE_METHOD', 'Invoice')).toHaveLength(1)
      expect(sesSend).not.toHaveBeenCalled()
    })

    it('puts a manual draft back through the factor, reviving the parked queue row', async () => {
      const invoiceId = await factoredDraft()
      const itemId = String(table(TABLES.invoice).get(invoiceId)!.factoringItemId)
      await call('SET_INVOICE_METHOD', { invoiceId, method: 'MANUAL' })
      await call('SET_INVOICE_METHOD', { invoiceId, method: 'FACTOR' })
      const invoice = table(TABLES.invoice).get(invoiceId)!
      expect(invoice).toMatchObject({ factored: true, factoringItemId: itemId })
      expect((invoice.remitTo as Row).name).toBe('OTR Solutions')
      expect(table(TABLES.factoring).get(itemId)!.status).toBe('NEED_TO_FACTOR')
    })

    it('a customer edit moves its unsent factored drafts to manual, and the other way', async () => {
      const invoiceId = await factoredDraft()
      table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, billingMethod: 'MANUAL', factored: false })
      const out = (await call('SYNC_CUSTOMER_METHOD', { customerId: CUSTOMER_ID })) as { changed: Row[]; skipped: Row[] }
      expect(out.changed).toHaveLength(1)
      expect(out.changed[0]).toMatchObject({ invoiceId, from: 'FACTOR', to: 'MANUAL' })
      expect(table(TABLES.invoice).get(invoiceId)!.factored).toBe(false)

      table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, billingMethod: 'FACTOR', factored: true })
      const back = (await call('SYNC_CUSTOMER_METHOD', { customerId: CUSTOMER_ID })) as { changed: Row[] }
      expect(back.changed).toHaveLength(1)
      expect(table(TABLES.invoice).get(invoiceId)!.factored).toBe(true)
    })

    it('a method chosen for this invoice only survives a later customer edit', async () => {
      const invoiceId = await factoredDraft()
      const itemId = String(table(TABLES.invoice).get(invoiceId)!.factoringItemId)
      await call('SET_INVOICE_METHOD', { invoiceId, method: 'MANUAL', scope: 'invoice' })
      expect(table(TABLES.factoring).get(itemId)!.manualReason).toBe('PIN_MANUAL')
      // The profile is untouched by an invoice-only choice.
      expect(table(TABLES.customer).get(CUSTOMER_ID)!.factored).toBe(true)

      const out = (await call('SYNC_CUSTOMER_METHOD', { customerId: CUSTOMER_ID })) as { changed: Row[]; skipped: Row[] }
      expect(out.changed).toHaveLength(0)
      expect(out.skipped[0]).toMatchObject({ invoiceId })
      expect(table(TABLES.invoice).get(invoiceId)!.factored).toBe(false)
    })

    it('leaves an invoice that was already sent alone', async () => {
      const invoiceId = await factoredDraft()
      await call('MARK_SENT', { invoiceId, note: 'faxed to their AP desk' })
      await expect(call('SET_INVOICE_METHOD', { invoiceId, method: 'MANUAL' })).rejects.toThrow(/already gone to the customer/)
      table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, billingMethod: 'MANUAL', factored: false })
      const out = (await call('SYNC_CUSTOMER_METHOD', { customerId: CUSTOMER_ID })) as { changed: Row[] }
      expect(out.changed).toHaveLength(0)
      expect(table(TABLES.invoice).get(invoiceId)!.factored).toBe(true)
    })
  })

  it('refuses a factor remit-to with no name', async () => {
    await expect(call('SAVE_AR_SETTINGS', { factorRemitTo: { email: 'ap@otr.test' } })).rejects.toThrow(/factorRemitTo\.name/)
  })

  it('brings an archived queue row back when the re-issued invoice is factored again', async () => {
    const first = await generate()
    await call('SEND_TO_FACTOR', { invoiceId: first.invoiceId })
    await call('VOID_INVOICE', { invoiceId: first.invoiceId, reason: 'wrong bill-to' })
    expect(table(TABLES.factoring).get('S000001-1')!.status).toBe('ARCHIVED')
    // The void also lets go of the link, so the re-issued order starts clean.
    expect(table(TABLES.order).get(ORDER_ID)!.factoringItemId).toBeUndefined()

    const second = await generate()
    await call('SEND_TO_FACTOR', { invoiceId: second.invoiceId })
    expect(table(TABLES.factoring).get('S000001-1')).toMatchObject({
      status: 'NEED_TO_FACTOR',
      invoiceId: second.invoiceId,
    })
  })

  it('refuses to repoint a queue row that is already factoring another invoice', async () => {
    const { invoiceId } = await generate()
    await call('SEND_TO_FACTOR', { invoiceId })
    // A second order on the same shipment resolves to the same PRO.
    seedSecondOrder('ord-2')
    const second = (await call('GENERATE_INVOICE', { orderId: 'ord-2' })) as { invoice: Row }
    await expect(call('SEND_TO_FACTOR', { invoiceId: String(second.invoice.id) }))
      .rejects.toThrow(/already on the factoring queue for invoice/)
    expect(table(TABLES.factoring).get('S000001-1')!.invoiceId).toBe(invoiceId)
  })

  it('answers a retried write-off with the row it already posted', async () => {
    const { invoiceId } = await generate()
    const input = { invoiceId, amountCents: 250_000, reason: 'customer went under', clientRequestId: 'wo-1' }
    const first = (await call('WRITE_OFF', input)) as { duplicate: boolean }
    const second = (await call('WRITE_OFF', input)) as { duplicate: boolean }
    expect(first.duplicate).toBe(false)
    expect(second.duplicate).toBe(true)
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ writtenOffCents: 250_000, status: 'PAID' })
  })

  it('leaves a document voided after issue off the resend', async () => {
    table(TABLES.document).set('doc-1', {
      id: 'doc-1', shipmentId: SHIPMENT_ID, orderId: ORDER_ID, type: 'POD', name: 'POD.pdf',
      s3Key: `shipment-docs/${SHIPMENT_ID}/doc-1-pod.pdf`, contentType: 'application/pdf',
      status: 'ACTIVE', reviewStatus: 'ACCEPTED', audience: 'CUSTOMER', sizeBytes: 1024,
      uploadedAt: '2026-10-20T12:00:00.000Z',
    })
    const { invoiceId } = await generate()
    expect(table(TABLES.invoice).get(invoiceId)!.attachDocumentIds).toContain('doc-1')

    table(TABLES.document).set('doc-1', { ...table(TABLES.document).get('doc-1')!, status: 'VOID' })
    await call('EMAIL_INVOICE', { invoiceId })
    const raw = sesSend.mock.calls[0][0] as { input: { Content: { Raw: { Data: Uint8Array } } } }
    const mime = new TextDecoder().decode(raw.input.Content.Raw.Data)
    expect(mime).not.toContain('POD.pdf')
  })
})

// ── AP: carrier bills & payments (Step G) ───────────────────────────────────

const LOAD_CARRIER_ID = 'lc-1'
const CARRIER_ID = 'car-1'
const AP_USER = {
  sub: 'sub-ap',
  username: 'ap',
  claims: { email: 'ap@bcatcorp.com', 'cognito:groups': ['page-carrierPay'] },
}

/** One brokered assignment, delivered, with its CARRIER line and a payee method. */
function seedAssignment(over: { loadCarrier?: Row; carrier?: Row; method?: Row; settings?: Row } = {}): void {
  if (over.settings) {
    const settings = table(TABLES.settings).get('default') ?? {}
    table(TABLES.settings).set('default', { ...settings, ...over.settings })
  }
  table(TABLES.load).set(LOAD_ID, { ...(table(TABLES.load).get(LOAD_ID) ?? {}), status: 'DELIVERED' })
  table(TABLES.carrier).set(CARRIER_ID, {
    id: CARRIER_ID,
    name: 'Wheeler Trucking',
    mcNumber: '998877',
    status: 'ACTIVE',
    paymentTermsDays: 21,
    email: 'ap@wheeler.test',
    ...over.carrier,
  })
  table(TABLES.carrierMethod).set('cpm-1', {
    id: 'cpm-1',
    carrierId: CARRIER_ID,
    method: 'ACH',
    recipientType: 'CARRIER',
    status: 'ACTIVE',
    isPreferred: true,
    accountLast4: '4321',
    bankDetailsKey: 'carrier-docs/car-1/private/ach.pdf',
    // The bank numbers are on file (the encrypted value, never read here): Record payment is refused without it.
    bankCipher: new Uint8Array([1, 2, 3]),
    payeeEmail: 'remit@wheeler.test',
    ...over.method,
  })
  table(TABLES.loadCarrier).set(LOAD_CARRIER_ID, {
    id: LOAD_CARRIER_ID,
    loadId: LOAD_ID,
    shipmentId: SHIPMENT_ID,
    kind: 'CARRIER',
    status: 'ACTIVE',
    carrierId: CARRIER_ID,
    carrierName: 'Wheeler Trucking',
    carrierMc: '998877',
    apStatus: 'AWAITING_INVOICE',
    // Every booking path writes this as NULL, not absent — the condition that stops a
    // second bill has to cope with that, so the fixture reproduces it.
    invoiceId: null,
    apOpen: 'OPEN',
    rateConStatus: 'SIGNED',
    costCents: 180_000,
    createdBy: 'a@b.c',
    updatedBy: 'a@b.c',
    ...over.loadCarrier,
  })
  // The CARRIER charge seeded by `seed()` belongs to this assignment.
  const charge = table(TABLES.charge).get('chg-2') ?? {}
  table(TABLES.charge).set('chg-2', { ...charge, loadCarrierId: LOAD_CARRIER_ID })
  // The paperwork AP wants before it pays: POD and the carrier's invoice.
  for (const [id, type] of [['doc-pod', 'POD'], ['doc-inv', 'CARRIER_INVOICE']]) {
    table(TABLES.document).set(id, {
      id,
      shipmentId: SHIPMENT_ID,
      loadId: LOAD_ID,
      loadCarrierId: LOAD_CARRIER_ID,
      type,
      name: `${type}.pdf`,
      status: 'ACTIVE',
      reviewStatus: 'ACCEPTED',
      scope: 'CARRIER',
      audience: 'ALL',
      uploadedAt: '2026-10-21T10:00:00.000Z',
    })
  }
}

async function recordBill(input: Row = {}, identity: unknown = ADMIN): Promise<Row> {
  const result = (await call('RECORD_BILL', { loadCarrierId: LOAD_CARRIER_ID, ...input }, identity)) as { bill: Row }
  return result.bill
}

describe('RECORD_BILL', () => {
  it('writes the bill, the rung and the charge freeze in one transaction', async () => {
    seedAssignment()
    const bill = await recordBill({ billNumber: 'W-5512' })

    expect(bill.id).toBe(`cb:${LOAD_CARRIER_ID}:1`)
    expect(bill.status).toBe('IN_REVIEW')
    expect(bill.grossCents).toBe(180_000)
    expect(bill.netCents).toBe(180_000)
    expect(bill.balanceCents).toBe(180_000)

    const assignment = table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row
    expect(assignment.apStatus).toBe('IN_REVIEW')
    expect(assignment.invoiceId).toBe(bill.id)
    expect(assignment.chargesFinalizedAt).toBeTruthy()
    expect(assignment.apBalanceCents).toBe(180_000)
  })

  it('refuses a second bill on an assignment that already has one', async () => {
    seedAssignment()
    await recordBill()
    await expect(recordBill()).rejects.toThrow(/already/i)
    expect(table(TABLES.carrierBill).size).toBe(1)
  })

  it('refuses an own-fleet leg and says where it is paid instead', async () => {
    seedAssignment({ loadCarrier: { kind: 'OWN_ASSET', carrierId: null } })
    await expect(recordBill()).rejects.toThrow(/settlement/i)
    expect(table(TABLES.carrierBill).size).toBe(0)
  })

  it('refuses a bill against a voided shipment, and still records the TONU', async () => {
    seedAssignment()
    table(TABLES.shipment).set(SHIPMENT_ID, {
      ...table(TABLES.shipment).get(SHIPMENT_ID)!,
      voidedAt: '2026-10-23T00:00:00.000Z',
      voidedBy: 'admin@bcatcorp.com',
      voidReason: 'Double-entered by dispatch',
    })

    await expect(recordBill()).rejects.toThrow(/Shipment S000001 is voided — only a TONU bill may be recorded/)
    expect(table(TABLES.carrierBill).size).toBe(0)

    // The carrier that showed up is still owed, so the TONU goes through.
    table(TABLES.loadCarrier).set(LOAD_CARRIER_ID, {
      ...table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!,
      status: 'TONU',
    })
    const bill = await recordBill()
    expect(bill.status).toBe('IN_REVIEW')
  })

  it('takes the quick-pay fee once, and the quick-pay days become the terms', async () => {
    seedAssignment({
      loadCarrier: { quickPay: true, quickPayDays: 2, quickPayFeeBps: 300, quickPayFeeCents: 5_400 },
    })
    const bill = await recordBill({ billDate: '2026-10-22' })
    expect(bill.grossCents).toBe(180_000)
    expect(bill.quickPayFeeCents).toBe(5_400)
    expect(bill.netCents).toBe(174_600)
    expect(bill.termsDays).toBe(2)
    expect(bill.dueAt).toBe('2026-10-24')
  })

  it('pays a factored carrier to the factor, with no quick-pay fee', async () => {
    seedAssignment({
      loadCarrier: { quickPay: true, quickPayDays: 2, quickPayFeeCents: 5_400 },
      method: { recipientType: 'FACTOR', factorName: 'Apex Capital' },
    })
    const bill = await recordBill()
    expect(bill.payeeKind).toBe('FACTOR')
    expect(bill.quickPayFeeCents).toBe(0)
    expect(bill.netCents).toBe(180_000)
    expect((bill.remitTo as Row).name).toBe('Apex Capital')
    // The account itself stays in the carrier directory, behind S3.
    expect(JSON.stringify(bill.remitTo)).not.toContain('bankDetailsKey')
  })

  it('records and approves in one press when the gate is clear', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    expect(bill.status).toBe('TO_BE_PAID')
    expect(bill.approvedBy).toBe('admin@bcatcorp.com')
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).apStatus).toBe('TO_BE_PAID')
  })

  it('refuses to approve on the way in when the paperwork is missing', async () => {
    seedAssignment()
    table(TABLES.document).delete('doc-pod')
    await expect(recordBill({ approve: true })).rejects.toThrow(/paperwork is missing/i)
    // Nothing is written: the bill and the approval are one transaction.
    expect(table(TABLES.carrierBill).size).toBe(0)
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).apStatus).toBe('AWAITING_INVOICE')
  })
})

describe('two carriers on one load (Step AT)', () => {
  const SECOND_LC = 'lc-2'
  const SECOND_CARRIER = 'car-2'

  /** Carrier A is the seeded assignment ($1,800); carrier B is a second outside carrier on the same load ($600). */
  function seedSecondCarrier(): void {
    seedAssignment()
    table(TABLES.carrier).set(SECOND_CARRIER, {
      id: SECOND_CARRIER, name: 'Second Haul Inc', mcNumber: '112233', status: 'ACTIVE', paymentTermsDays: 30, email: 'ap@second.test',
    })
    table(TABLES.carrierMethod).set('cpm-2', {
      id: 'cpm-2', carrierId: SECOND_CARRIER, method: 'ACH', recipientType: 'CARRIER', status: 'ACTIVE', isPreferred: true,
      accountLast4: '9876', bankDetailsKey: 'carrier-docs/car-2/private/ach.pdf', bankCipher: new Uint8Array([4, 5, 6]), payeeEmail: 'remit@second.test',
    })
    table(TABLES.loadCarrier).set(SECOND_LC, {
      ...table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!,
      id: SECOND_LC, carrierId: SECOND_CARRIER, carrierName: 'Second Haul Inc', carrierMc: '112233', sequence: 2, costCents: 60_000,
    })
    table(TABLES.charge).set('chg-b', {
      ...table(TABLES.charge).get('chg-2')!, id: 'chg-b', loadCarrierId: SECOND_LC, rateCents: 60_000, amountCents: 60_000,
    })
    for (const [id, type] of [['doc-pod-b', 'POD'], ['doc-inv-b', 'CARRIER_INVOICE']]) {
      table(TABLES.document).set(id, {
        ...table(TABLES.document).get(type === 'POD' ? 'doc-pod' : 'doc-inv')!, id, loadCarrierId: SECOND_LC,
      })
    }
  }

  const recordFor = async (loadCarrierId: string, input: Row = {}): Promise<Row> =>
    ((await call('RECORD_BILL', { loadCarrierId, ...input }, ADMIN)) as { bill: Row }).bill

  it('records one bill per carrier, each with only its own lines, and recording A does not finalize B', async () => {
    seedSecondCarrier()
    const a = await recordFor(LOAD_CARRIER_ID)
    expect(a.id).toBe(`cb:${LOAD_CARRIER_ID}:1`)
    expect(a.grossCents).toBe(180_000)
    expect((table(TABLES.loadCarrier).get(SECOND_LC) as Row).chargesFinalizedAt).toBeFalsy()
    expect((table(TABLES.loadCarrier).get(SECOND_LC) as Row).apStatus).toBe('AWAITING_INVOICE')

    const b = await recordFor(SECOND_LC)
    expect(b.id).toBe(`cb:${SECOND_LC}:1`)
    expect(b.grossCents).toBe(60_000)
    expect(b.carrierId).toBe(SECOND_CARRIER)
    expect(table(TABLES.carrierBill).size).toBe(2)
  })

  it('approves and pays one bill while the other stays in review', async () => {
    seedSecondCarrier()
    const a = await recordFor(LOAD_CARRIER_ID, { approve: true })
    const b = await recordFor(SECOND_LC)
    expect(a.status).toBe('TO_BE_PAID')
    expect(b.status).toBe('IN_REVIEW')

    await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID, paidAt: '2026-10-25', method: 'ACH', amountCents: 180_000,
      applications: [{ billId: a.id, amountCents: 180_000 }],
    })
    expect((table(TABLES.carrierBill).get(a.id as string) as Row).status).toBe('PAID')
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).apStatus).toBe('PAID')
    expect((table(TABLES.carrierBill).get(b.id as string) as Row).status).toBe('IN_REVIEW')
    expect((table(TABLES.loadCarrier).get(SECOND_LC) as Row).apStatus).toBe('IN_REVIEW')
  })

  it("refuses to apply one carrier's payment to the other carrier's bill", async () => {
    seedSecondCarrier()
    await recordFor(LOAD_CARRIER_ID, { approve: true })
    const b = await recordFor(SECOND_LC, { approve: true })
    await expect(call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID, paidAt: '2026-10-25', method: 'ACH', amountCents: 60_000,
      applications: [{ billId: b.id, amountCents: 60_000 }],
    })).rejects.toThrow(/belongs to another carrier/)
    expect((table(TABLES.carrierBill).get(b.id as string) as Row).status).toBe('TO_BE_PAID')
  })

  describe('paying one pay-to across carriers (RECORD_AP_PAYMENT_GROUP)', () => {
    /** Both carriers are paid through the same factor, at the same address. */
    const factor = (carrierId: string, cpm: string, email = 'remit@triumph.test') => {
      table(TABLES.carrierMethod).set(cpm, {
        ...table(TABLES.carrierMethod).get(cpm)!,
        recipientType: 'FACTOR', factorName: 'Triumph Capital', payeeEmail: email,
        factorAddress: { line1: '1 Main St', city: 'Dallas', state: 'TX', postalCode: '75201' },
      })
      expect(carrierId).toBeTruthy()
    }
    const group = (billIds: unknown[], over: Row = {}) => call('RECORD_AP_PAYMENT_GROUP', {
      billIds, paidAt: '2026-10-25', method: 'ACH', reference: 'ACH-1', clientRequestId: 'grp-1', ...over,
    }) as Promise<{ payments: Row[]; remittance: { status: string; to: string[] } }>
    const rawOf = (callIndex = 0) => {
      const input = sesSend.mock.calls[callIndex][0] as { input: { Content: { Raw: { Data: Uint8Array } }; Destination: { ToAddresses: string[]; CcAddresses?: string[] } } }
      return { raw: new TextDecoder().decode(input.input.Content.Raw.Data), to: input.input.Destination.ToAddresses, cc: input.input.Destination.CcAddresses }
    }

    it('pays two carriers with the same pay-to as two payments and ONE remittance e-mail', async () => {
      seedSecondCarrier()
      factor(CARRIER_ID, 'cpm-1')
      factor(SECOND_CARRIER, 'cpm-2')
      const a = await recordFor(LOAD_CARRIER_ID, { approve: true })
      const b = await recordFor(SECOND_LC, { approve: true })

      const out = await group([a.id, b.id])

      expect(out.payments.length).toBe(2)
      expect((table(TABLES.carrierBill).get(String(a.id)) as Row).status).toBe('PAID')
      expect((table(TABLES.carrierBill).get(String(b.id)) as Row).status).toBe('PAID')
      expect(sesSend).toHaveBeenCalledTimes(1)
      const { raw, to, cc } = rawOf()
      expect(to).toEqual(['remit@triumph.test'])
      expect(cc).toEqual(['billing@bcatcorp.com'])
      // One table: both carriers' bills and the combined total; the carrier's own invoice number is not printed.
      expect(raw.match(/filename="ACH-1-[12]-v1\.pdf"/g)?.length).toBe(2)
      const [notice] = [...table(TABLES.notice).values()] as Row[]
      expect(table(TABLES.notice).size).toBe(1)
      expect(String(notice.body)).toContain('Wheeler Trucking')
      expect(String(notice.body)).toContain('Second Haul Inc')
      expect(String(notice.body)).toMatch(/2,?400\.00/)
      for (const payment of out.payments) {
        const row = table(TABLES.apPayment).get(String(payment.id)) as Row
        expect(row.remittanceSentTo).toBe('remit@triumph.test')
        expect(row.remittanceCount).toBe(1)
      }
      // Replaying the same request pays and sends nothing more.
      sesSend.mockClear()
      const again = (await group([a.id, b.id])) as unknown as { duplicate: boolean }
      expect(again.duplicate).toBe(true)
      expect(sesSend).not.toHaveBeenCalled()
    })

    it('one carrier alone still pays and sends one remittance (unchanged)', async () => {
      seedSecondCarrier()
      const a = await recordFor(LOAD_CARRIER_ID, { approve: true })
      const out = await group([a.id])
      expect(out.payments.length).toBe(1)
      expect(sesSend).toHaveBeenCalledTimes(1)
      expect(rawOf().to).toEqual(['remit@wheeler.test'])
    })

    it('pays carriers whose factor is typed two ways as one pay-to once a profile joins the spellings, to the profile\'s e-mail', async () => {
      seedSecondCarrier()
      factor(CARRIER_ID, 'cpm-1', 'one@triumph.test')
      factor(SECOND_CARRIER, 'cpm-2', 'two@triumph.test')
      table(TABLES.carrierMethod).set('cpm-2', { ...table(TABLES.carrierMethod).get('cpm-2')!, factorName: 'Triumph Capital Funding LLC' })
      const a = await recordFor(LOAD_CARRIER_ID, { approve: true })
      const b = await recordFor(SECOND_LC, { approve: true })
      // Typed two ways, they are two pay-tos until a profile says they are one.
      await expect(group([a.id, b.id])).rejects.toThrow(/paid to different payees/)
      await call('SET_PAYTO_PROFILE', { payeeName: 'Triumph Capital', email: 'remit@triumph.test', aliases: ['Triumph Capital Funding'] })
      const out = await group([a.id, b.id], { clientRequestId: 'grp-alias' })
      expect(out.payments.length).toBe(2)
      expect(sesSend).toHaveBeenCalledTimes(1)
      expect(rawOf().to).toEqual(['remit@triumph.test'])
    })

    it('refuses carriers paid to different payees, and records nothing', async () => {
      seedSecondCarrier()
      const a = await recordFor(LOAD_CARRIER_ID, { approve: true })
      const b = await recordFor(SECOND_LC, { approve: true })
      await expect(group([a.id, b.id])).rejects.toThrow(/paid to different payees \(Wheeler Trucking; Second Haul Inc\)/)
      expect(table(TABLES.apPayment).size).toBe(0)
      expect((table(TABLES.carrierBill).get(String(a.id)) as Row).status).toBe('TO_BE_PAID')
      expect(sesSend).not.toHaveBeenCalled()
    })

    it('refuses one pay-to whose carriers carry different remit e-mails', async () => {
      seedSecondCarrier()
      factor(CARRIER_ID, 'cpm-1', 'one@triumph.test')
      factor(SECOND_CARRIER, 'cpm-2', 'two@triumph.test')
      const a = await recordFor(LOAD_CARRIER_ID, { approve: true })
      const b = await recordFor(SECOND_LC, { approve: true })
      await expect(group([a.id, b.id])).rejects.toThrow(/different remittance e-mail addresses/)
      expect(table(TABLES.apPayment).size).toBe(0)
    })

    it('a group already paid outside the app posts even when the carriers hold different remit e-mails, and sends nothing', async () => {
      seedSecondCarrier()
      factor(CARRIER_ID, 'cpm-1', 'one@triumph.test')
      factor(SECOND_CARRIER, 'cpm-2', 'two@triumph.test')
      const a = await recordFor(LOAD_CARRIER_ID, { approve: true })
      const b = await recordFor(SECOND_LC, { approve: true })
      sesSend.mockClear()
      const out = await group([a.id, b.id], { suppressRemittance: true })
      expect(out.payments).toHaveLength(2)
      expect(out.remittance.status).toBe('SKIPPED')
      expect(sesSend).not.toHaveBeenCalled()
      // Different payees are still refused: that is not a payee-info gap, it is a different payee.
    })

    it('posts the payments but sends nothing when the pay-to has no e-mail on file', async () => {
      seedSecondCarrier()
      table(TABLES.carrier).set(CARRIER_ID, { ...table(TABLES.carrier).get(CARRIER_ID)!, email: null })
      factor(CARRIER_ID, 'cpm-1', '')
      factor(SECOND_CARRIER, 'cpm-2', '')
      table(TABLES.carrier).set(SECOND_CARRIER, { ...table(TABLES.carrier).get(SECOND_CARRIER)!, email: null })
      const a = await recordFor(LOAD_CARRIER_ID, { approve: true })
      const b = await recordFor(SECOND_LC, { approve: true })
      const out = await group([a.id, b.id])
      expect(out.payments.length).toBe(2)
      expect(out.remittance.status).toBe('SKIPPED')
      expect(sesSend).not.toHaveBeenCalled()
    })
  })

  it("voiding A's bill leaves B's bill and rung untouched", async () => {
    seedSecondCarrier()
    const a = await recordFor(LOAD_CARRIER_ID)
    await recordFor(SECOND_LC)
    await call('VOID_BILL', { billId: a.id, reason: 'Entered against the wrong carrier' })
    expect((table(TABLES.carrierBill).get(`cb:${SECOND_LC}:1`) as Row).status).toBe('IN_REVIEW')
    expect((table(TABLES.loadCarrier).get(SECOND_LC) as Row).apStatus).toBe('IN_REVIEW')
  })

  it('deletes only the chosen carrier\'s bill on a shared PRO, and a fresh bill can be recorded after', async () => {
    seedAssignment()
    seedSecondCarrier()
    const a = await recordFor(LOAD_CARRIER_ID)
    const b = await recordFor(SECOND_LC)
    await call('DELETE_BILL', { billId: a.id, reasonCode: 'WRONG_CARRIER' })
    expect((table(TABLES.carrierBill).get(String(a.id)) as Row).status).toBe('VOID')
    expect((table(TABLES.carrierBill).get(String(b.id)) as Row).status).toBe('IN_REVIEW')
    expect((table(TABLES.loadCarrier).get(SECOND_LC) as Row).apStatus).toBe('IN_REVIEW')
    const again = await recordFor(LOAD_CARRIER_ID)
    expect((table(TABLES.carrierBill).get(String(again.id)) as Row).status).toBe('IN_REVIEW')
  })
})

describe('imported Aljex history (legacyImported shipment)', () => {
  const flag = (): void => {
    const shipment = table(TABLES.shipment).get(SHIPMENT_ID)!
    table(TABLES.shipment).set(SHIPMENT_ID, { ...shipment, legacyImported: true, legacySource: 'ALJEX' })
  }

  it('invoices with no POD on file and bills with no paperwork or signed rate con, while the unflagged shipment is refused', async () => {
    table(TABLES.document).delete('doc-seed-pod')
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/Missing document: POD/)
    flag()
    const { invoiceId } = await generate()
    expect(table(TABLES.invoice).get(invoiceId)).toBeTruthy()
  })

  it('approves a carrier bill with the paperwork and rate con left in Aljex', async () => {
    seedAssignment({ loadCarrier: { rateConStatus: 'SENT' } })
    table(TABLES.document).delete('doc-pod')
    const bill = await recordBill({})
    await expect(call('APPROVE_BILL', { billId: bill.id })).rejects.toThrow(/paperwork is missing/i)
    flag()
    const approved = (await call('APPROVE_BILL', { billId: bill.id })) as { bill: Row }
    expect(approved.bill.status).toBe('TO_BE_PAID')
  })

  it('still refuses what the flag does not waive: an open exception', async () => {
    flag()
    table(TABLES.load).set(LOAD_ID, { ...table(TABLES.load).get(LOAD_ID)!, openIncidentCount: 2 })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/2 open exceptions/)
  })
})

describe('SET_BILL_DATES (bills created by Move to billing)', () => {
  /** A recorded bill made to look like the one Move to billing creates: placeholder dates, not yet approvable. */
  async function pendingBill(): Promise<Row> {
    seedAssignment()
    const bill = await recordBill({ billDate: '2026-11-12' })
    table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, datesPending: true, billNumber: null })
    return bill
  }

  it('refuses to approve until the invoice date and due date are set', async () => {
    const bill = await pendingBill()
    await expect(call('APPROVE_BILL', { billId: bill.id })).rejects.toThrow(/invoice date and due date/)
  })

  it('stores the carrier invoice dates and number, clears the flag, and approves the bill (no review step)', async () => {
    const bill = await pendingBill()
    const out = (await call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-10-30', dueAt: '2026-11-29', billNumber: 'W-5512' })) as { bill: Row }
    expect(out.bill).toMatchObject({ billDate: '2026-10-30', billMonth: '2026-10', dueAt: '2026-11-29', billNumber: 'W-5512', datesPending: false, status: 'TO_BE_PAID', approvedBy: 'admin@bcatcorp.com' })
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'AUTO_APPROVE_BILL')).toBe(true)
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'SET_BILL_DATES')
    expect(audit).toBeTruthy()
  })

  it('refuses a due date before the invoice date, and a missing date', async () => {
    const bill = await pendingBill()
    await expect(call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-10', dueAt: '2026-11-01' })).rejects.toThrow('The due date cannot be before the invoice date')
    await expect(call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-10' })).rejects.toThrow('The due date is required')
    expect(table(TABLES.carrierBill).get(String(bill.id))!.datesPending).toBe(true)
  })

  it('refuses once the bill is on a pay run: take it off first', async () => {
    seedAssignment()
    const bill = await recordBill({})
    await call('SELECT_BILLS_FOR_PAYMENT', { billIds: [bill.id] })
    await expect(call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-10-30', dueAt: '2026-11-29' })).rejects.toThrow(/pay run/)
  })

  it('needs AP access, like every other bill action', async () => {
    const bill = await pendingBill()
    await expect(call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-10-30', dueAt: '2026-11-29' }, DISPATCHER)).rejects.toThrow(/Forbidden/)
  })
})

describe('SET_BILL_DATES with quick pay (Add invoice date dialog)', () => {
  async function pendingBill(): Promise<Row> {
    seedAssignment()
    const bill = await recordBill({ billDate: '2026-11-12' })
    table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, datesPending: true, billNumber: null })
    return bill
  }

  it('2-day quick pay takes 6% off, sets the due date to invoice date + 2 days, and saves the dates in the same write', async () => {
    const bill = await pendingBill()
    const out = (await call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-02', dueAt: '2026-12-02', quickPayDays: 2 })) as { bill: Row }
    expect(out.bill).toMatchObject({
      billDate: '2026-11-02', dueAt: '2026-11-04', datesPending: false, status: 'TO_BE_PAID',
      quickPay: true, quickPayDays: 2, quickPayFeeBps: 600, quickPayFeeCents: 10_800, netCents: 169_200, balanceCents: 169_200, termsDays: 2,
    })
    expect(table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)).toMatchObject({ quickPay: true, quickPayDays: 2, quickPayFeeBps: 600 })
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'SET_BILL_DATES')
    expect(JSON.stringify(audit)).toContain('quickPayDays')
  })

  it('10-day quick pay takes 3% off and is due invoice date + 10 days', async () => {
    const bill = await pendingBill()
    const out = (await call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-02', dueAt: '2026-12-02', quickPayDays: 10 })) as { bill: Row }
    expect(out.bill).toMatchObject({ dueAt: '2026-11-12', quickPayFeeBps: 300, quickPayFeeCents: 5_400, netCents: 174_600, termsDays: 10 })
  })

  it('leaves quick pay alone when quickPayDays is not sent, and takes it off when sent as null', async () => {
    const bill = await pendingBill()
    await call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-02', dueAt: '2026-12-02', quickPayDays: 2 })
    // Correcting the dates without quickPayDays keeps the quick pay (and the date the caller typed).
    const kept = (await call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-03', dueAt: '2026-11-20' })) as { bill: Row }
    expect(kept.bill).toMatchObject({ quickPay: true, netCents: 169_200, dueAt: '2026-11-20' })
    const off = (await call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-03', dueAt: '2026-12-03', quickPayDays: null })) as { bill: Row }
    expect(off.bill).toMatchObject({ quickPay: false, quickPayFeeCents: 0, netCents: 180_000, dueAt: '2026-12-03' })
  })

  it('refuses an option that is not offered and a factored carrier, and writes nothing', async () => {
    const bill = await pendingBill()
    await expect(call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-02', dueAt: '2026-12-02', quickPayDays: 7 })).rejects.toThrow(/not one of the quick-pay options/)
    table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, payeeKind: 'FACTOR' })
    await expect(call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-02', dueAt: '2026-12-02', quickPayDays: 2 })).rejects.toThrow(/factor/)
    expect(table(TABLES.carrierBill).get(String(bill.id))!.datesPending).toBe(true)
  })
})

describe('RETURN_BILL_TO_EXPECTED (Aging → Expected)', () => {
  it('takes an approved quick-pay bill back to Expected: dates pending, review status, quick pay off, the original amount owed', async () => {
    seedAssignment()
    const bill = await recordBill({ billDate: '2026-11-01' })
    await call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 2 })
    await call('APPROVE_BILL', { billId: bill.id })
    const out = (await call('RETURN_BILL_TO_EXPECTED', { billId: bill.id, reason: 'wrong invoice date' })) as { bill: Row }
    expect(out.bill).toMatchObject({ status: 'IN_REVIEW', datesPending: true, quickPay: false, quickPayFeeCents: 0, netCents: 180_000, balanceCents: 180_000 })
    expect(out.bill.approvedAt).toBeUndefined()
    expect(table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!.quickPay).toBe(false)
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'RETURN_BILL_TO_EXPECTED')).toBe(true)
  })

  it('refuses a bill already in Expected, a bill on a pay run, and a bill with money on it', async () => {
    seedAssignment()
    const bill = await recordBill({})
    await call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-02', dueAt: '2026-12-02' })
    await call('RETURN_BILL_TO_EXPECTED', { billId: bill.id })
    await expect(call('RETURN_BILL_TO_EXPECTED', { billId: bill.id })).rejects.toThrow(/already in Expected/)
    await call('SET_BILL_DATES', { billId: bill.id, billDate: '2026-11-02', dueAt: '2026-12-02' })
    await call('SELECT_BILLS_FOR_PAYMENT', { billIds: [bill.id] })
    await expect(call('RETURN_BILL_TO_EXPECTED', { billId: bill.id })).rejects.toThrow(/pay run/)
    table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, selectedForPayment: false, paidCents: 5_000 })
    await expect(call('RETURN_BILL_TO_EXPECTED', { billId: bill.id })).rejects.toThrow(/Money has already been applied/)
  })

  it('needs AP access, like every other bill action', async () => {
    await expect(call('RETURN_BILL_TO_EXPECTED', { billId: 'x' }, DISPATCHER)).rejects.toThrow(/Forbidden/)
  })
})

describe('SET_BILL_QUICK_PAY (AP quick pay: 2 days at 6%, 10 days at 3%)', () => {
  it('takes 6% off for 2-day pay, sets the terms and due date, and caches the choice on the assignment', async () => {
    seedAssignment()
    const bill = await recordBill({ billDate: '2026-11-01' })
    const out = (await call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 2 })) as { bill: Row }
    expect(out.bill).toMatchObject({
      quickPay: true, quickPayDays: 2, quickPayFeeBps: 600,
      quickPayFeeCents: 10_800, netCents: 169_200, balanceCents: 169_200,
      termsDays: 2, dueAt: '2026-11-03',
    })
    expect(table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)).toMatchObject({ quickPay: true, quickPayDays: 2, quickPayFeeBps: 600, quickPayFeeCents: 10_800 })
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'SET_BILL_QUICK_PAY')).toBe(true)
  })

  it('needs no invoice date: a bill waiting in Expected is dated the day quick pay is chosen, due that day + 2, and lands in Aging', async () => {
    seedAssignment()
    const bill = await recordBill({ billDate: '2026-10-01' })
    table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, datesPending: true, billNumber: null })
    const out = (await call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 2 })) as { bill: Row }
    // The clock in this file is 2026-10-22 12:00Z, which is the 22nd in Chicago.
    expect(out.bill).toMatchObject({
      billDate: '2026-10-22', billMonth: '2026-10', dueAt: '2026-10-24', datesPending: false, status: 'TO_BE_PAID',
      quickPay: true, quickPayDays: 2, quickPayFeeCents: 10_800, netCents: 169_200, termsDays: 2,
    })
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'SET_BILL_QUICK_PAY')
    expect(JSON.stringify(audit)).toContain('quick pay selected')
  })

  it('10-day quick pay on a bill waiting in Expected is due the day chosen + 10', async () => {
    seedAssignment()
    const bill = await recordBill({ billDate: '2026-10-01' })
    table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, datesPending: true, billNumber: null })
    const out = (await call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 10 })) as { bill: Row }
    expect(out.bill).toMatchObject({ billDate: '2026-10-22', dueAt: '2026-11-01', datesPending: false, quickPayFeeCents: 5_400 })
  })

  it('a bill with a real invoice date keeps it: due that date + the quick-pay days', async () => {
    seedAssignment()
    const bill = await recordBill({ billDate: '2026-10-05' })
    const out = (await call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 2 })) as { bill: Row }
    expect(out.bill).toMatchObject({ billDate: '2026-10-05', dueAt: '2026-10-07' })
  })

  it('switches to 10 days at 3%, then back to the carrier\'s standard terms', async () => {
    seedAssignment()
    const bill = await recordBill({ billDate: '2026-11-01' })
    await call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 10 })
    expect(table(TABLES.carrierBill).get(String(bill.id))).toMatchObject({ quickPayFeeCents: 5_400, netCents: 174_600, dueAt: '2026-11-11', termsDays: 10 })
    const back = (await call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: null })) as { bill: Row }
    expect(back.bill).toMatchObject({ quickPay: false, quickPayFeeCents: 0, netCents: 180_000, termsDays: 21, dueAt: '2026-11-22' })
    expect(table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!.quickPay).toBe(false)
  })

  it('works on an approved bill, but not once it is on a pay run', async () => {
    seedAssignment()
    const bill = await recordBill({})
    await call('APPROVE_BILL', { billId: bill.id })
    await call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 2 })
    expect(table(TABLES.carrierBill).get(String(bill.id))!.status).toBe('TO_BE_PAID')
    await call('SELECT_BILLS_FOR_PAYMENT', { billIds: [bill.id] })
    await expect(call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 10 })).rejects.toThrow(/pay run/)
  })

  it('refuses an option that is not offered, and a factored carrier', async () => {
    seedAssignment()
    const bill = await recordBill({})
    await expect(call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 7 })).rejects.toThrow(/not one of the quick-pay options/)
    table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, payeeKind: 'FACTOR' })
    await expect(call('SET_BILL_QUICK_PAY', { billId: bill.id, quickPayDays: 2 })).rejects.toThrow(/factor/)
  })

  it('needs AP access, like every other bill action', async () => {
    await expect(call('SET_BILL_QUICK_PAY', { billId: 'x', quickPayDays: 2 }, DISPATCHER)).rejects.toThrow(/Forbidden/)
  })
})

describe('SELECT_BILLS_FOR_PAYMENT / UNSELECT_BILLS (the pay run)', () => {
  it('puts an approved bill on the pay run, audits it, and takes it back off', async () => {
    seedAssignment()
    const bill = await recordBill({})
    await call('APPROVE_BILL', { billId: bill.id })
    const out = (await call('SELECT_BILLS_FOR_PAYMENT', { billIds: [bill.id] })) as { selected: string[]; skipped: unknown[] }
    expect(out.selected).toEqual([bill.id])
    expect(out.skipped).toEqual([])
    expect(table(TABLES.carrierBill).get(String(bill.id))).toMatchObject({ selectedForPayment: true, status: 'TO_BE_PAID' })
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'SELECT_BILL_FOR_PAYMENT')).toBe(true)

    const back = (await call('UNSELECT_BILLS', { billIds: [bill.id] })) as { unselected: string[] }
    expect(back.unselected).toEqual([bill.id])
    expect(table(TABLES.carrierBill).get(String(bill.id))!.selectedForPayment).toBeUndefined()
  })

  it('approves a dated bill still stored as in review as it is selected, and reports one waiting on its dates', async () => {
    seedAssignment()
    const dated = await recordBill({})
    const out = (await call('SELECT_BILLS_FOR_PAYMENT', { billIds: [dated.id, 'nope'] })) as { selected: string[]; skipped: { billId: string; reason: string }[] }
    expect(out.selected).toEqual([dated.id])
    expect(out.skipped.map((x) => x.reason)).toEqual(['Bill not found'])
    expect(table(TABLES.carrierBill).get(String(dated.id))).toMatchObject({ selectedForPayment: true, status: 'TO_BE_PAID' })
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'AUTO_APPROVE_BILL')).toBe(true)
  })

  it('reports a bill still waiting on its invoice date instead of selecting it', async () => {
    seedAssignment()
    const waiting = await recordBill({})
    table(TABLES.carrierBill).set(String(waiting.id), { ...table(TABLES.carrierBill).get(String(waiting.id))!, datesPending: true })
    const out = (await call('SELECT_BILLS_FOR_PAYMENT', { billIds: [waiting.id] })) as { selected: string[]; skipped: { billId: string; reason: string }[] }
    expect(out.selected).toEqual([])
    expect(out.skipped.map((x) => x.reason)).toEqual(['Only an approved bill can be selected for payment'])
    expect(table(TABLES.carrierBill).get(String(waiting.id))!.selectedForPayment).toBeUndefined()
  })

  it('clears the selection when the bill is sent back to review', async () => {
    seedAssignment()
    const bill = await recordBill({})
    await call('APPROVE_BILL', { billId: bill.id })
    await call('SELECT_BILLS_FOR_PAYMENT', { billIds: [bill.id] })
    await call('UNAPPROVE_BILL', { billId: bill.id, reason: 'wrong rate' })
    expect(table(TABLES.carrierBill).get(String(bill.id))!.selectedForPayment).toBeUndefined()
  })

  it('needs AP access, like every other bill action', async () => {
    await expect(call('SELECT_BILLS_FOR_PAYMENT', { billIds: ['x'] }, DISPATCHER)).rejects.toThrow(/Forbidden/)
  })
})

describe('APPROVE_BILL', () => {
  it('refuses a bill whose amount disagrees with its lines', async () => {
    seedAssignment()
    const bill = await recordBill({ billedCents: 185_000 })
    expect(bill.varianceCents).toBe(5_000)
    await expect(call('APPROVE_BILL', { billId: bill.id })).rejects.toThrow(/\$1,850\.00|variance|differs/i)
  })

  it('blocks an unsigned rate con for a rep and lets an admin acknowledge it', async () => {
    seedAssignment({ loadCarrier: { rateConStatus: 'SENT' } })
    const bill = await recordBill({}, AP_USER)
    await expect(call('APPROVE_BILL', { billId: bill.id }, AP_USER)).rejects.toThrow(/rate con|Forbidden/i)

    const approved = (await call('APPROVE_BILL', {
      billId: bill.id,
      acknowledgeWarnings: ['RATE_CON_UNSIGNED'],
    })) as { bill: Row }
    expect(approved.bill.status).toBe('TO_BE_PAID')
    expect(approved.bill.approvalWarnings).toContain('RATE_CON_UNSIGNED')
  })

  it('records who overrode the paperwork gate and why', async () => {
    seedAssignment()
    table(TABLES.document).delete('doc-pod')
    const bill = await recordBill()
    const approved = (await call('APPROVE_BILL', {
      billId: bill.id,
      docsOverrideNote: 'POD came by fax; filed in the carrier packet',
    })) as { bill: Row }
    expect(approved.bill.status).toBe('TO_BE_PAID')
    expect(approved.bill.docsOverrideBy).toBe('admin@bcatcorp.com')
    expect(approved.bill.docsOverrideNote).toContain('fax')
  })
})

describe('RECORD_AP_PAYMENT', () => {
  async function approvedBill(over: Row = {}): Promise<Row> {
    seedAssignment()
    return recordBill({ approve: true, ...over })
  }

  it('settles the bill and the assignment only when the balance reaches zero', async () => {
    const bill = await approvedBill()
    const partial = (await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 80_000,
      applications: [{ billId: bill.id, amountCents: 80_000 }],
    })) as { bills: Row[] }
    expect(partial.bills[0].status).toBe('PARTIAL')
    expect(partial.bills[0].balanceCents).toBe(100_000)
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).apStatus).toBe('TO_BE_PAID')

    const rest = (await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-26',
      method: 'ACH',
      amountCents: 100_000,
      applications: [{ billId: bill.id, amountCents: 100_000 }],
    })) as { bills: Row[] }
    expect(rest.bills[0].status).toBe('PAID')
    expect(rest.bills[0].balanceCents).toBe(0)
    expect(rest.bills[0].apOpen).toBeUndefined()

    const assignment = table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row
    expect(assignment.apStatus).toBe('PAID')
    expect(assignment.apOpen).toBeUndefined()
    expect(assignment.apPaidAt).toBeTruthy()
  })

  describe('payment info gate (nobody pays a payee that has no bank info)', () => {
    const pay = (billId: unknown, cents = 180_000): Promise<unknown> => call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID, paidAt: '2026-10-25', method: 'ACH', amountCents: cents, applications: [{ billId, amountCents: cents }],
    })

    it('refuses an ACH payee whose bank details are not on file, and moves nothing', async () => {
      const bill = await approvedBill()
      table(TABLES.carrierMethod).set('cpm-1', { ...table(TABLES.carrierMethod).get('cpm-1')!, bankCipher: undefined })
      await expect(pay(bill.id)).rejects.toThrow(/Wheeler Trucking has no bank details on file for ACH/)
      expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('TO_BE_PAID')
      expect([...table(TABLES.apPayment).values()]).toHaveLength(0)
    })

    it('lets it through once the bank details are on file', async () => {
      const bill = await approvedBill()
      table(TABLES.carrierMethod).set('cpm-1', { ...table(TABLES.carrierMethod).get('cpm-1')!, bankCipher: undefined })
      await expect(pay(bill.id)).rejects.toThrow(/no bank details/)
      table(TABLES.carrierMethod).set('cpm-1', { ...table(TABLES.carrierMethod).get('cpm-1')!, bankCipher: new Uint8Array([9]) })
      const paid = (await pay(bill.id)) as { bills: Row[] }
      expect(paid.bills[0].status).toBe('PAID')
    })

    it('needs a complete remit address for a check, and the contact for Zelle', async () => {
      const bill = await approvedBill()
      table(TABLES.carrierMethod).set('cpm-1', { ...table(TABLES.carrierMethod).get('cpm-1')!, method: 'CHECK', bankCipher: undefined })
      await expect(pay(bill.id)).rejects.toThrow(/no remit-to address on file for a check/)
      table(TABLES.carrierMethod).set('cpm-1', {
        ...table(TABLES.carrierMethod).get('cpm-1')!,
        remitToAddress: { street: '1 Main St', city: 'Joliet', state: 'IL', zip: '60431' },
      })
      const paid = (await pay(bill.id)) as { bills: Row[] }
      expect(paid.bills[0].status).toBe('PAID')
    })

    describe('already paid outside the app (no bank details needed)', () => {
      const noBank = () => table(TABLES.carrierMethod).set('cpm-1', { ...table(TABLES.carrierMethod).get('cpm-1')!, bankCipher: undefined })

      it('records the payment without bank details, sends nothing, and audits it', async () => {
        const bill = await approvedBill()
        noBank()
        sesSend.mockClear()
        const paid = (await call('RECORD_AP_PAYMENT', {
          carrierId: CARRIER_ID, paidAt: '2026-10-25', method: 'ACH', amountCents: 180_000,
          applications: [{ billId: bill.id, amountCents: 180_000 }], suppressRemittance: true,
        })) as { bills: Row[] }
        expect(paid.bills[0].status).toBe('PAID')
        expect(sesSend).not.toHaveBeenCalled()
        const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'RECORD_AP_PAYMENT')!
        const details = JSON.parse(String(audit.changes ?? '{}')) as Row
        expect(details.recordedPaidOutsideApp).toBe(true)
        expect(details.payeeInfoMissingOnFile).toBe(true)
        // Paid, so the bill is off the Selected tab: the Chase file never lists it again.
        expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('PAID')
      })

      it('a payee with no payment method at all is let through too, and the refusal tells how', async () => {
        const bill = await approvedBill()
        table(TABLES.carrierMethod).delete('cpm-1')
        table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, remitTo: { name: 'TBK BANK  SSB DBA TRIUMPH' }, paymentMethodId: undefined })
        const input = { carrierId: CARRIER_ID, paidAt: '2026-10-25', method: 'ACH', amountCents: 180_000, applications: [{ billId: bill.id, amountCents: 180_000 }] }
        await expect(call('RECORD_AP_PAYMENT', input)).rejects.toThrow(/has no payment method on file.*tick 'Already paid outside the app'/)
        const paid = (await call('RECORD_AP_PAYMENT', { ...input, suppressRemittance: true })) as { bills: Row[] }
        expect(paid.bills[0].status).toBe('PAID')
        const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'RECORD_AP_PAYMENT')!
        expect(JSON.parse(String(audit.changes))).toMatchObject({ recordedPaidOutsideApp: true, payeeInfoMissingOnFile: true })
      })

      it('still refuses without the flag, and only a literal true counts', async () => {
        const bill = await approvedBill()
        noBank()
        await expect(call('RECORD_AP_PAYMENT', {
          carrierId: CARRIER_ID, paidAt: '2026-10-25', method: 'ACH', amountCents: 180_000,
          applications: [{ billId: bill.id, amountCents: 180_000 }], suppressRemittance: 'true',
        })).rejects.toThrow(/no bank details on file for ACH/)
        expect([...table(TABLES.apPayment).values()]).toHaveLength(0)
      })

      it('a pay-to group with no bank details posts when paid outside the app, and still refuses otherwise', async () => {
        const bill = await approvedBill()
        noBank()
        const run = (over: Row) => call('RECORD_AP_PAYMENT_GROUP', {
          billIds: [bill.id], paidAt: '2026-10-25', method: 'ACH', clientRequestId: 'grp-nb', ...over,
        }) as Promise<{ payments: Row[]; remittance: { status: string } }>
        await expect(run({})).rejects.toThrow(/no bank details on file for ACH/)
        expect([...table(TABLES.apPayment).values()]).toHaveLength(0)
        sesSend.mockClear()
        const out = await run({ suppressRemittance: true })
        expect(out.payments).toHaveLength(1)
        expect(out.remittance.status).toBe('SKIPPED')
        expect(sesSend).not.toHaveBeenCalled()
        expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('PAID')
      })
    })

    it('needs the Zelle contact', async () => {
      const bill = await approvedBill()
      table(TABLES.carrierMethod).set('cpm-1', { ...table(TABLES.carrierMethod).get('cpm-1')!, method: 'ZELLE', payeeEmail: undefined, bankCipher: undefined })
      table(TABLES.carrier).set(CARRIER_ID, { ...table(TABLES.carrier).get(CARRIER_ID)!, email: undefined })
      // The bill froze the payee when it was approved, so judge the live method: the contact there is gone.
      table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, remitTo: { name: 'Wheeler Trucking', method: 'ZELLE' } })
      await expect(pay(bill.id)).rejects.toThrow(/no Zelle contact on file/)
    })

    it('does not hold a credit-only application, which moves no money', async () => {
      const bill = await approvedBill()
      table(TABLES.carrierMethod).set('cpm-1', { ...table(TABLES.carrierMethod).get('cpm-1')!, bankCipher: undefined })
      await expect(pay(bill.id, 0)).rejects.not.toThrow(/no bank details/)
    })
  })

  it('refuses cash it cannot allocate', async () => {
    const bill = await approvedBill()
    await expect(
      call('RECORD_AP_PAYMENT', {
        carrierId: CARRIER_ID,
        paidAt: '2026-10-25',
        method: 'ACH',
        amountCents: 200_000,
        applications: [{ billId: bill.id, amountCents: 180_000 }],
      }),
    ).rejects.toThrow(/allocated in full/i)
    expect(table(TABLES.apPayment).size).toBe(0)
  })

  it('pays a dated bill still stored as in review: it is approved first', async () => {
    seedAssignment()
    const bill = await recordBill()
    const out = (await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 180_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
    })) as { payment: Row }
    expect(out.payment).toBeTruthy()
    expect(table(TABLES.carrierBill).get(String(bill.id))).toMatchObject({ status: 'PAID' })
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'AUTO_APPROVE_BILL')).toBe(true)
  })

  it('refuses to pay a bill that is still waiting on its invoice date', async () => {
    seedAssignment()
    const bill = await recordBill()
    table(TABLES.carrierBill).set(String(bill.id), { ...table(TABLES.carrierBill).get(String(bill.id))!, datesPending: true })
    await expect(
      call('RECORD_AP_PAYMENT', {
        carrierId: CARRIER_ID,
        paidAt: '2026-10-25',
        method: 'ACH',
        amountCents: 180_000,
        applications: [{ billId: bill.id, amountCents: 180_000 }],
      }),
    ).rejects.toThrow(/approved/i)
  })

  it('pays part from a credit and records which part that was', async () => {
    const bill = await approvedBill()
    const credit = (await call('CREATE_AP_CREDIT', {
      carrierId: CARRIER_ID,
      memoDate: '2026-10-24',
      amountCents: 30_000,
      reason: 'Cargo claim withheld',
    })) as { payment: Row }

    const paid = (await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 150_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
      creditApplications: [{ paymentId: credit.payment.id, amountCents: 30_000 }],
    })) as { payment: Row; bills: Row[] }

    expect(paid.bills[0].status).toBe('PAID')
    expect(paid.bills[0].paidCents).toBe(150_000)
    expect(paid.bills[0].creditedCents).toBe(30_000)
    expect((table(TABLES.apPayment).get(String(credit.payment.id)) as Row).unappliedCents).toBe(0)
  })

  it('reverses a credit-funded payment back to both columns', async () => {
    const bill = await approvedBill()
    const credit = (await call('CREATE_AP_CREDIT', {
      carrierId: CARRIER_ID,
      memoDate: '2026-10-24',
      amountCents: 30_000,
      reason: 'Cargo claim withheld',
    })) as { payment: Row }
    const paid = (await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 150_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
      creditApplications: [{ paymentId: credit.payment.id, amountCents: 30_000 }],
    })) as { payment: Row }

    await call('REVERSE_AP_PAYMENT', { paymentId: paid.payment.id, reason: 'Paid the wrong carrier' })

    const after = table(TABLES.carrierBill).get(String(bill.id)) as Row
    expect(after.paidCents).toBe(0)
    expect(after.creditedCents).toBe(0)
    expect(after.balanceCents).toBe(180_000)
    expect(after.status).toBe('TO_BE_PAID')
    // The claim is ours to spend again.
    expect((table(TABLES.apPayment).get(String(credit.payment.id)) as Row).unappliedCents).toBe(30_000)
  })

  it('refuses a payment against a bill somebody pulled back to review', async () => {
    const bill = await approvedBill()
    const original = send.getMockImplementation()
    let armed = true
    send.mockImplementation((cmd: MockCommand) => {
      if (armed && cmd.__type === 'Transact') {
        armed = false
        const row = table(TABLES.carrierBill).get(String(bill.id)) as Row
        table(TABLES.carrierBill).set(String(bill.id), { ...row, status: 'IN_REVIEW' })
      }
      return original?.(cmd)
    })
    await expect(
      call('RECORD_AP_PAYMENT', {
        carrierId: CARRIER_ID,
        paidAt: '2026-10-25',
        method: 'ACH',
        amountCents: 180_000,
        applications: [{ billId: bill.id, amountCents: 180_000 }],
      }),
    ).rejects.toThrow(/changed by someone else/i)
    send.mockImplementation(original as never)
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).paidCents).toBe(0)
  })

  it('posts once when the same request is sent twice', async () => {
    const bill = await approvedBill()
    const body = {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 180_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
      clientRequestId: 'press-1',
    }
    await call('RECORD_AP_PAYMENT', body)
    const again = (await call('RECORD_AP_PAYMENT', body)) as { duplicate: boolean }
    expect(again.duplicate).toBe(true)
    expect(table(TABLES.apPayment).size).toBe(1)
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).paidCents).toBe(180_000)
  })

  it('loses to a payment that moved the bill underneath it', async () => {
    const bill = await approvedBill()
    const body = {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 90_000,
      applications: [{ billId: bill.id, amountCents: 90_000 }],
    }
    // Somebody else's payment lands between this one's read and its write.
    const original = send.getMockImplementation()
    let armed = true
    send.mockImplementation((cmd: MockCommand) => {
      if (armed && cmd.__type === 'Transact') {
        armed = false
        const row = table(TABLES.carrierBill).get(String(bill.id)) as Row
        table(TABLES.carrierBill).set(String(bill.id), { ...row, paidCents: 90_000, balanceCents: 90_000 })
      }
      return original?.(cmd)
    })
    await expect(call('RECORD_AP_PAYMENT', body)).rejects.toThrow(/changed by someone else/i)
    send.mockImplementation(original as never)
    // The bill still carries only the other payment's money.
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).paidCents).toBe(90_000)
  })
})

describe('REVERSE_AP_PAYMENT', () => {
  it('restores the bill and reopens the assignment', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    const paid = (await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 180_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
    })) as { payment: Row }

    await call('REVERSE_AP_PAYMENT', { paymentId: paid.payment.id, reason: 'Wrong account' })

    const after = table(TABLES.carrierBill).get(String(bill.id)) as Row
    expect(after.paidCents).toBe(0)
    expect(after.balanceCents).toBe(180_000)
    expect(after.status).toBe('TO_BE_PAID')
    expect(after.apOpen).toBe('OPEN')
    const assignment = table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row
    expect(assignment.apStatus).toBe('TO_BE_PAID')
    expect(assignment.apOpen).toBe('OPEN')
    expect(assignment.apPaidAt).toBeUndefined()
  })

  it('refuses a second reversal', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    const paid = (await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 180_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
    })) as { payment: Row }
    await call('REVERSE_AP_PAYMENT', { paymentId: paid.payment.id, reason: 'Wrong account' })
    await expect(
      call('REVERSE_AP_PAYMENT', { paymentId: paid.payment.id, reason: 'again' }),
    ).rejects.toThrow(/reversed/i)
  })
})

describe('VOID_BILL', () => {
  it('releases the assignment and unfreezes its charges', async () => {
    seedAssignment()
    const bill = await recordBill()
    await call('VOID_BILL', { billId: bill.id, reason: 'Carrier re-invoiced' })

    const voided = table(TABLES.carrierBill).get(String(bill.id)) as Row
    expect(voided.status).toBe('VOID')
    expect(voided.apOpen).toBeUndefined()
    const assignment = table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row
    expect(assignment.apStatus).toBe('AWAITING_INVOICE')
    expect(assignment.invoiceId).toBeNull()
    expect(assignment.chargesFinalizedAt).toBeUndefined()
  })

  it('refuses while money is on the bill', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 10_000,
      applications: [{ billId: bill.id, amountCents: 10_000 }],
    })
    await expect(call('VOID_BILL', { billId: bill.id, reason: 'oops' })).rejects.toThrow(/reverse the payment/i)
  })
})

describe('DELETE_BILL', () => {
  const shipmentAudit = () => [...table(TABLES.audit).values()].filter((row) => row.entityType === 'SHIPMENT' && row.action === 'CARRIER_BILL_DELETED')

  it('keeps the bill as VOID, releases the assignment and writes who, what and why on the shipment', async () => {
    seedAssignment()
    const bill = await recordBill()
    await call('DELETE_BILL', { billId: bill.id, reasonCode: 'DUPLICATE', reason: 'Same invoice sent twice' })

    const gone = table(TABLES.carrierBill).get(String(bill.id)) as Row
    expect(gone.status).toBe('VOID')
    expect(gone.apOpen).toBeUndefined()
    expect(gone.voidReason).toBe('Duplicate: Same invoice sent twice')
    const assignment = table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row
    expect(assignment.apStatus).toBe('AWAITING_INVOICE')

    const entries = shipmentAudit()
    expect(entries).toHaveLength(1)
    expect(entries[0].entityId).toBe(SHIPMENT_ID)
    const changes = JSON.parse(String(entries[0].changes)) as Row
    expect(changes).toMatchObject({ billId: bill.id, why: 'Duplicate: Same invoice sent twice' })
    expect(typeof entries[0].user).toBe('string')
    // The bill's own entry is still written.
    expect([...table(TABLES.audit).values()].some((row) => row.entityType === 'CarrierBill' && row.action === 'DELETE_BILL')).toBe(true)
  })

  it('needs a coded reason, and details when the reason is Other', async () => {
    seedAssignment()
    const bill = await recordBill()
    await expect(call('DELETE_BILL', { billId: bill.id })).rejects.toThrow(/why the bill is being deleted/i)
    await expect(call('DELETE_BILL', { billId: bill.id, reasonCode: 'NOPE' })).rejects.toThrow(/why the bill is being deleted/i)
    await expect(call('DELETE_BILL', { billId: bill.id, reasonCode: 'OTHER' })).rejects.toThrow(/say why/i)
    await call('DELETE_BILL', { billId: bill.id, reasonCode: 'OTHER', reason: 'Carrier never moved it' })
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).voidReason).toBe('Other: Carrier never moved it')
  })

  it('takes an approved bill out of the pay run it was selected into', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    await call('SELECT_BILLS_FOR_PAYMENT', { billIds: [bill.id] })
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).selectedForPayment).toBe(true)
    await call('DELETE_BILL', { billId: bill.id, reasonCode: 'LOAD_CANCELLED' })
    const gone = table(TABLES.carrierBill).get(String(bill.id)) as Row
    expect(gone.status).toBe('VOID')
    expect(gone.selectedForPayment).toBeUndefined()
    expect(gone.selectedAt).toBeUndefined()
  })

  it('refuses a bill that has been paid, in part or in full, and writes nothing on the shipment', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      amountCents: 10_000,
      applications: [{ billId: bill.id, amountCents: 10_000 }],
    })
    await expect(call('DELETE_BILL', { billId: bill.id, reasonCode: 'ENTERED_IN_ERROR' })).rejects.toThrow(/reverse the payment/i)
    expect(shipmentAudit()).toHaveLength(0)
  })

  it('refuses a bill that is already deleted', async () => {
    seedAssignment()
    const bill = await recordBill()
    await call('DELETE_BILL', { billId: bill.id, reasonCode: 'DUPLICATE' })
    await expect(call('DELETE_BILL', { billId: bill.id, reasonCode: 'DUPLICATE' })).rejects.toThrow(/already deleted/i)
  })
})

describe('SEND_REMITTANCE', () => {
  it('records NOT_SENT with a download when SES refuses, and stamps nothing', async () => {
    // The payment e-mails its own remittance now; this case is the manual send alone.
    vi.stubEnv('AP_AUTO_REMITTANCE', 'off')
    seedAssignment()
    const bill = await recordBill({ approve: true })
    const paid = (await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID,
      paidAt: '2026-10-25',
      method: 'ACH',
      reference: 'ACH-88120',
      amountCents: 180_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
    })) as { payment: Row }

    sesSend.mockRejectedValueOnce(new Error('Email address is not verified'))
    const sent = (await call('SEND_REMITTANCE', { paymentId: paid.payment.id })) as {
      emailStatus: string
      downloads: { url: string }[]
      body: string
    }
    expect(sent.emailStatus).toBe('NOT_SENT')
    expect(errorSpy).toHaveBeenCalledWith('[shipmentNotices] send failed', expect.stringMatching(/^remit:/), 'Email address is not verified')
    expect(sent.body).toContain('ACH-88120')
    expect(sent.downloads.length).toBe(1)
    expect((table(TABLES.apPayment).get(String(paid.payment.id)) as Row).remittanceSentAt).toBeUndefined()
  })
})

describe('automatic remittance on payment', () => {
  const payBody = (over: Record<string, unknown> = {}) => ({
    carrierId: CARRIER_ID,
    paidAt: '2026-10-25',
    method: 'ACH',
    reference: 'ACH-88120',
    ...over,
  })
  const rawOf = (callIndex = 0) => {
    const input = sesSend.mock.calls[callIndex][0] as { input: { Content: { Raw: { Data: Uint8Array } }; Destination: { ToAddresses: string[]; CcAddresses?: string[] } } }
    return { raw: new TextDecoder().decode(input.input.Content.Raw.Data), to: input.input.Destination.ToAddresses, cc: input.input.Destination.CcAddresses }
  }

  it('e-mails the payee once, with the table in the body and the advice attached, and stamps the payment', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    const paid = (await call('RECORD_AP_PAYMENT', payBody({
      amountCents: 180_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
    }))) as { payment: Row }

    expect(sesSend).toHaveBeenCalledTimes(1)
    const { raw, to, cc } = rawOf()
    expect(to).toEqual(['remit@wheeler.test'])
    // billing@bcatcorp.com is copied on every remittance unless an admin saved a different list.
    expect(cc).toEqual(['billing@bcatcorp.com'])
    expect(raw).toContain('multipart/alternative')
    expect(raw).toContain('application/pdf')
    const row = table(TABLES.apPayment).get(String(paid.payment.id)) as Row
    expect(row.remittanceSentAt).toBeTruthy()
    expect(row.remittanceSentTo).toBe('remit@wheeler.test')
    expect(row.remittanceSentCc).toBe('billing@bcatcorp.com')
    expect(row.remittanceCount).toBe(1)
  })

  it('copies the saved list instead when an admin changed it', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    await call('SAVE_AP_SETTINGS', { remittanceCcEmails: [' Owner@bcatcorp.com ', 'ap@bcatcorp.com'] })
    await call('RECORD_AP_PAYMENT', payBody({ amountCents: 180_000, applications: [{ billId: bill.id, amountCents: 180_000 }] }))
    expect(rawOf().cc).toEqual(['owner@bcatcorp.com', 'ap@bcatcorp.com'])
  })

  it('copies nobody when the saved list is empty', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    await call('SAVE_AP_SETTINGS', { remittanceCcEmails: [] })
    await call('RECORD_AP_PAYMENT', payBody({ amountCents: 180_000, applications: [{ billId: bill.id, amountCents: 180_000 }] }))
    expect(rawOf().cc).toBeUndefined()
  })

  it('refuses a copy list with something that is not an e-mail address', async () => {
    await expect(call('SAVE_AP_SETTINGS', { remittanceCcEmails: ['not-an-email'] })).rejects.toThrow(/valid e-mail/i)
  })

  it('a manual send uses the copy list it was given, and does not copy the payee twice', async () => {
    vi.stubEnv('AP_AUTO_REMITTANCE', 'off')
    seedAssignment()
    const bill = await recordBill({ approve: true })
    const paid = (await call('RECORD_AP_PAYMENT', payBody({ amountCents: 180_000, applications: [{ billId: bill.id, amountCents: 180_000 }] }))) as { payment: Row }
    await call('SEND_REMITTANCE', { paymentId: paid.payment.id, cc: ['billing@bcatcorp.com', 'remit@wheeler.test'] })
    expect(rawOf().cc).toEqual(['billing@bcatcorp.com'])
    sesSend.mockClear()
    await call('SEND_REMITTANCE', { paymentId: paid.payment.id, cc: [] })
    expect(rawOf().cc).toBeUndefined()
  })

  it('does not send again when the same payment is posted twice', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    const body = payBody({ clientRequestId: 'req-1', amountCents: 180_000, applications: [{ billId: bill.id, amountCents: 180_000 }] })
    await call('RECORD_AP_PAYMENT', body)
    const again = (await call('RECORD_AP_PAYMENT', body)) as { duplicate: boolean }
    expect(again.duplicate).toBe(true)
    expect(sesSend).toHaveBeenCalledTimes(1)
  })

  it('still posts the payment when SES refuses, and leaves the attempt on the row', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    sesSend.mockRejectedValueOnce(new Error('Email address is not verified'))
    const paid = (await call('RECORD_AP_PAYMENT', payBody({
      amountCents: 180_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
    }))) as { payment: Row }
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('PAID')
    const row = table(TABLES.apPayment).get(String(paid.payment.id)) as Row
    expect(row.remittanceSentAt).toBeUndefined()
    expect(row.remittanceAttempts).toBe(1)
  })

  it('posts and sends nothing when the payee has no e-mail on file', async () => {
    seedAssignment({ carrier: { email: null }, method: { payeeEmail: null } })
    const bill = await recordBill({ approve: true })
    const paid = (await call('RECORD_AP_PAYMENT', payBody({
      amountCents: 180_000,
      applications: [{ billId: bill.id, amountCents: 180_000 }],
    }))) as { payment: Row }
    expect(sesSend).not.toHaveBeenCalled()
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('PAID')
    expect((table(TABLES.apPayment).get(String(paid.payment.id)) as Row).remittanceAttempts).toBeUndefined()
  })

  it('sends nothing for a credit memo', async () => {
    seedAssignment()
    await call('CREATE_AP_CREDIT', { carrierId: CARRIER_ID, memoDate: '2026-10-24', amountCents: 5_000, reason: 'TONU' })
    expect(sesSend).not.toHaveBeenCalled()
  })
})

describe('SET_REMIT_EMAIL', () => {
  it('saves the address on the payment method the bill is paid under, audited', async () => {
    seedAssignment({ method: { payeeEmail: null } })
    const bill = await recordBill({ approve: true })
    await call('SET_REMIT_EMAIL', { billId: bill.id, email: ' ap@wheeler.test ' })
    expect((table(TABLES.carrierMethod).get('cpm-1') as Row).payeeEmail).toBe('ap@wheeler.test')
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'SET_REMIT_EMAIL')).toBe(true)
  })

  it('refuses something that is not one e-mail address', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    await expect(call('SET_REMIT_EMAIL', { billId: bill.id, email: 'not an email' })).rejects.toThrow(/valid e-mail/)
    await expect(call('SET_REMIT_EMAIL', { billId: bill.id, email: 'a@b.com, c@d.com' })).rejects.toThrow(/valid e-mail/)
  })

  it('sends a carrier with no payment info to the profile rather than inventing a method', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    table(TABLES.carrierMethod).clear()
    await expect(call('SET_REMIT_EMAIL', { billId: bill.id, email: 'ap@wheeler.test' })).rejects.toThrow(/no payment info/i)
  })

  it('is closed to a user who may only invoice', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    await expect(call('SET_REMIT_EMAIL', { billId: bill.id, email: 'ap@wheeler.test' }, BILLER)).rejects.toThrow(/Forbidden/)
  })
})

describe('one remit e-mail per factoring company', () => {
  const FACTOR_METHOD = { recipientType: 'FACTOR', factorName: 'OTR Capital LLC', payeeEmail: 'old@otr.test' }
  const mapOf = () => (table(TABLES.settings).get('default') as Row | undefined)?.factorRemitEmails as Record<string, Row> | undefined

  it('saves a factor-paid carrier\'s address on the factor, not on the carrier\'s method', async () => {
    seedAssignment({ method: FACTOR_METHOD })
    const bill = await recordBill({ approve: true })
    const saved = (await call('SET_REMIT_EMAIL', { billId: bill.id, email: ' remit@otr.test ' })) as Row
    expect(saved.email).toBe('remit@otr.test')
    expect(mapOf()?.['OTR CAPITAL']).toMatchObject({ name: 'OTR Capital LLC', email: 'remit@otr.test' })
    expect((table(TABLES.carrierMethod).get('cpm-1') as Row).payeeEmail).toBe('old@otr.test')
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'SET_FACTOR_REMIT_EMAIL')).toBe(true)
  })

  it('sets, changes and clears a factor\'s address from the Profiles list, one entry per factor', async () => {
    await call('SET_FACTOR_REMIT_EMAIL', { factorName: 'OTR Capital LLC', email: 'a@otr.test' })
    await call('SET_FACTOR_REMIT_EMAIL', { factorName: 'RTS Financial', email: 'cash@rts.test' })
    await call('SET_FACTOR_REMIT_EMAIL', { factorName: 'otr capital', email: 'b@otr.test' })
    expect(Object.keys(mapOf() ?? {}).sort()).toEqual(['OTR CAPITAL', 'RTS FINANCIAL'])
    expect(mapOf()?.['OTR CAPITAL']).toMatchObject({ name: 'OTR Capital LLC', email: 'b@otr.test' })
    await call('SET_FACTOR_REMIT_EMAIL', { factorName: 'OTR Capital', email: '' })
    expect(Object.keys(mapOf() ?? {})).toEqual(['RTS FINANCIAL'])
  })

  it('refuses a bad address or no name, and is closed to a user who may only invoice', async () => {
    await expect(call('SET_FACTOR_REMIT_EMAIL', { factorName: 'OTR Capital', email: 'a@b.com, c@d.com' })).rejects.toThrow(/valid e-mail/)
    await expect(call('SET_FACTOR_REMIT_EMAIL', { factorName: '  ', email: 'a@b.com' })).rejects.toThrow()
    await expect(call('SET_FACTOR_REMIT_EMAIL', { factorName: 'OTR Capital', email: 'a@b.com' }, BILLER)).rejects.toThrow(/Forbidden/)
  })

  it('e-mails the factor\'s one address when a carrier it funds is paid, whatever the carrier\'s own copy says', async () => {
    seedAssignment({ method: FACTOR_METHOD })
    await call('SET_FACTOR_REMIT_EMAIL', { factorName: 'OTR Capital', email: 'remit@otr.test' })
    const bill = await recordBill({ approve: true })
    await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID, paidAt: '2026-10-25', method: 'ACH', reference: 'ACH-1',
      amountCents: 180_000, applications: [{ billId: bill.id, amountCents: 180_000 }],
    })
    expect(sesSend).toHaveBeenCalledTimes(1)
    const input = sesSend.mock.calls[0][0] as { input: { Destination: { ToAddresses: string[] } } }
    expect(input.input.Destination.ToAddresses).toEqual(['remit@otr.test'])
  })
})

describe('pay-to profiles', () => {
  const mapOf = () => (table(TABLES.settings).get('default') as Row | undefined)?.factorRemitEmails as Record<string, Row> | undefined

  it('saves one profile with aliases, remit address and payment method, and keeps e-mail-only saves working', async () => {
    await call('SET_PAYTO_PROFILE', {
      payeeName: 'OTR Capital LLC', email: 'remit@otr.test', remitAddress: ' 1 Main St,   Dallas TX 75001 ',
      paymentMethod: 'ach', aliases: ['OTR Capital', 'OTR CAPITAL LLC DBA OTR', 'otr capital'],
    })
    expect(mapOf()?.['OTR CAPITAL']).toMatchObject({
      name: 'OTR Capital LLC', email: 'remit@otr.test', remitAddress: '1 Main St, Dallas TX 75001', paymentMethod: 'ACH',
      aliases: ['OTR CAPITAL LLC DBA OTR'],
    })
    // An e-mail-only save does not wipe the rest of the profile.
    await call('SET_FACTOR_REMIT_EMAIL', { factorName: 'OTR Capital', email: 'new@otr.test' })
    expect(mapOf()?.['OTR CAPITAL']).toMatchObject({ email: 'new@otr.test', remitAddress: '1 Main St, Dallas TX 75001', paymentMethod: 'ACH' })
    const audit = [...table(TABLES.audit).values()].filter((row) => row.entityType === 'FACTOR_REMIT_EMAIL')
    expect(audit.some((row) => row.action === 'SET_PAYTO_PROFILE')).toBe(true)
    // No bank numbers anywhere in the stored profile or its audit trail.
    expect(JSON.stringify([mapOf(), audit])).not.toMatch(/routing|account number|bankCipher/i)
  })

  it('files an e-mail set under an alias on the profile that owns the alias', async () => {
    await call('SET_PAYTO_PROFILE', { payeeName: 'RTS Financial', email: 'cash@rts.test', aliases: ['RTS FINANCIAL SERVICES'] })
    await call('SET_FACTOR_REMIT_EMAIL', { factorName: 'RTS Financial Services', email: 'ap@rts.test' })
    expect(Object.keys(mapOf() ?? {})).toEqual(['RTS FINANCIAL'])
    expect(mapOf()?.['RTS FINANCIAL']).toMatchObject({ email: 'ap@rts.test' })
  })

  it('refuses a spelling another profile already owns, a bad method, a bad e-mail, and a user who may only invoice', async () => {
    await call('SET_PAYTO_PROFILE', { payeeName: 'RTS Financial', email: 'cash@rts.test', aliases: ['RTS Fin'] })
    await call('SET_PAYTO_PROFILE', { payeeName: 'OTR Capital', email: 'a@otr.test' })
    await expect(call('SET_PAYTO_PROFILE', { payeeName: 'OTR Capital', aliases: ['rts fin'] })).rejects.toThrow(/already belongs/)
    await expect(call('SET_PAYTO_PROFILE', { payeeName: 'OTR Capital', aliases: ['RTS Financial'] })).rejects.toThrow(/already/)
    await expect(call('SET_PAYTO_PROFILE', { payeeName: 'OTR Capital', paymentMethod: 'BITCOIN' })).rejects.toThrow(/payment method/)
    await expect(call('SET_PAYTO_PROFILE', { payeeName: 'OTR Capital', email: 'a@b.com, c@d.com' })).rejects.toThrow(/valid e-mail/)
    await expect(call('SET_PAYTO_PROFILE', { payeeName: 'OTR Capital', email: 'a@otr.test' }, BILLER)).rejects.toThrow(/Forbidden/)
  })

  it('moves a carrier to another pay-to without touching its bank details or its own e-mail copy', async () => {
    seedAssignment()
    const before = { ...(table(TABLES.carrierMethod).get('cpm-1') as Row) }
    await call('SET_CARRIER_PAYTO', { carrierId: CARRIER_ID, payToName: 'OTR Capital' })
    const moved = table(TABLES.carrierMethod).get('cpm-1') as Row
    expect(moved).toMatchObject({ recipientType: 'FACTOR', factorName: 'OTR Capital' })
    expect(moved.accountLast4).toBe(before.accountLast4)
    expect(moved.payeeEmail).toBe(before.payeeEmail)
    expect(moved.bankCipher).toEqual(before.bankCipher)
    await call('SET_CARRIER_PAYTO', { carrierId: CARRIER_ID, payToName: 'Wheeler Trucking' })
    expect(table(TABLES.carrierMethod).get('cpm-1')).toMatchObject({ recipientType: 'CARRIER', factorName: null })
    await expect(call('SET_CARRIER_PAYTO', { carrierId: CARRIER_ID, payToName: 'OTR Capital' }, BILLER)).rejects.toThrow(/Forbidden/)
  })

  it('e-mails the profile\'s address for a carrier whose factor is typed as one of the profile\'s aliases', async () => {
    seedAssignment({ method: { recipientType: 'FACTOR', factorName: 'OTR CAPITAL INC', payeeEmail: 'old@otr.test' } })
    await call('SET_PAYTO_PROFILE', { payeeName: 'OTR Capital LLC', email: 'remit@otr.test', aliases: ['OTR Capital Funding'] })
    await call('SET_CARRIER_PAYTO', { carrierId: CARRIER_ID, payToName: 'OTR Capital Funding' })
    const bill = await recordBill({ approve: true })
    await call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID, paidAt: '2026-10-25', method: 'ACH', reference: 'ACH-9',
      amountCents: 180_000, applications: [{ billId: bill.id, amountCents: 180_000 }],
    })
    const input = sesSend.mock.calls[0][0] as { input: { Destination: { ToAddresses: string[] } } }
    expect(input.input.Destination.ToAddresses).toEqual(['remit@otr.test'])
  })
})

describe('AP authorization', () => {
  it('refuses every AP action to a user who may only invoice, naming the page', async () => {
    seedAssignment()
    await expect(call('PREVIEW_BILL', { loadCarrierId: LOAD_CARRIER_ID }, BILLER)).rejects.toThrow(
      /You need access to Accounts payable/,
    )
  })

  it('lets an AP user record and approve a bill: page access is every action on the page', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true }, AP_USER)
    expect(bill.status).toBe('TO_BE_PAID')
    expect(bill.approvedBy).toBe('ap@bcatcorp.com')
  })
})

// ── commissions (Step I) ────────────────────────────────────────────────────

const COMMISSION_REP = {
  sub: 'sub-rep',
  username: 'rep',
  claims: { email: 'owner1@bcatcorp.com', 'cognito:groups': ['page-commissions'] },
}
const COMMISSION_MANAGER = {
  sub: 'sub-mgr',
  username: 'mgr',
  claims: { email: 'boss@bcatcorp.com', 'cognito:groups': ['page-commissions', 'role-MANAGER'] },
}

/** A house plan paying the primary account owner 10 % of the gross profit. */
const HOUSE_PLAN = {
  id: 'plan-house',
  name: 'House plan',
  active: true,
  roles: [{ roleName: 'PRIMARY_ACCOUNT_OWNER', rateType: 'PERCENT_PROFIT', rateBps: 1000 }],
}

function seedCommissions(over: { settings?: Row; customer?: Row } = {}): void {
  seed({
    settings: { commissionsEnabled: true, commissionPlans: [HOUSE_PLAN], ...over.settings },
    customer: { accountOwnerIds: ['owner1@bcatcorp.com'], teamKey: 'EAST', ...over.customer },
  })
  table(TABLES.userProfile).set('owner1@bcatcorp.com', {
    id: 'owner1@bcatcorp.com',
    email: 'owner1@bcatcorp.com',
    name: 'Owner One',
    role: 'CUSTOMER_REP',
    managerId: 'boss@bcatcorp.com',
    version: 1,
  })
}

function commissionRows(): Row[] {
  return [...table(TABLES.commission).values()]
}

describe('commissions', () => {
  it('writes one row per role when the invoice freezes the money, and nothing the second time', async () => {
    seedCommissions()
    const { invoiceId } = await generate()

    const rows = commissionRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      repId: 'owner1@bcatcorp.com',
      roleName: 'PRIMARY_ACCOUNT_OWNER',
      revenueCents: 250_000,
      costCents: 180_000,
      profitCents: 70_000,
      amountCents: 7_000,
      netCents: 7_000,
      status: 'UN_APPROVED',
      invoiceId,
    })

    const report = (await call('RUN_COMMISSIONS', { invoiceId })) as { reports: Row[] }
    expect(report.reports[0]).toMatchObject({ puts: 0, updates: 0, adjustments: 0, untouched: 1 })
    expect(commissionRows()).toHaveLength(1)
  })

  it('writes nothing at all while commissions are switched off', async () => {
    seed({ customer: { accountOwnerIds: ['owner1@bcatcorp.com'] } })
    await generate()
    expect(commissionRows()).toHaveLength(0)
    await expect(call('RUN_COMMISSIONS', { invoiceId: 'inv-x' })).rejects.toThrow(/turned off/)
  })

  it('refuses the commission desk to a user who only holds page-invoicing', async () => {
    seedCommissions()
    await expect(call('RUN_COMMISSIONS', { month: '2026-10' }, BILLER)).rejects.toThrow(/You need access to Commissions/)
  })

  it('refuses to compute before the invoice is paid when that is the trigger', async () => {
    seedCommissions({ settings: { commissionTrigger: 'INVOICE_PAID' } })
    await generate()
    expect(commissionRows()).toHaveLength(0)
  })

  it('pays on the invoice the plan was waiting for once the customer settles it', async () => {
    seedCommissions({ settings: { commissionTrigger: 'INVOICE_PAID' } })
    const { invoiceId } = await generate()
    await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID,
      receivedAt: '2026-10-25',
      method: 'ACH',
      amountCents: 250_000,
      applications: [{ invoiceId, amountCents: 250_000 }],
    })
    expect(commissionRows()).toHaveLength(1)
    expect(commissionRows()[0]).toMatchObject({ trigger: 'INVOICE_PAID', amountCents: 7_000 })
  })

  it('lowers the basis when revenue is written off, rewriting the unapproved row in place', async () => {
    seedCommissions()
    const { invoiceId } = await generate()
    await call('WRITE_OFF', { invoiceId, amountCents: 50_000, reason: 'short pay', clientRequestId: 'wo-1' })

    const rows = commissionRows()
    expect(rows).toHaveLength(1)
    // Revenue $2,500 − $500 written off = $2,000; profit $200; 10 % = $20.00.
    expect(rows[0]).toMatchObject({ revenueCents: 200_000, profitCents: 20_000, amountCents: 2_000, source: 'WRITE_OFF' })
  })

  it('never rewrites an approved row: the difference arrives as its own adjustment', async () => {
    seedCommissions()
    const { invoiceId } = await generate()
    const id = String(commissionRows()[0].id)

    await call('APPROVE_COMMISSION', { commissionId: id }, COMMISSION_MANAGER)
    expect((table(TABLES.commission).get(id) as Row).status).toBe('MANAGER_APPROVED')

    await call('WRITE_OFF', { invoiceId, amountCents: 50_000, reason: 'short pay', clientRequestId: 'wo-2' })

    const rows = commissionRows()
    expect(rows).toHaveLength(2)
    const earned = rows.find((r) => r.kind === 'EARNED') as Row
    const adjustment = rows.find((r) => r.kind === 'ADJUSTMENT') as Row
    expect(earned.amountCents).toBe(7_000)
    expect(earned.status).toBe('MANAGER_APPROVED')
    expect(adjustment).toMatchObject({ amountCents: -5_000, adjustsId: id, status: 'UN_APPROVED' })
  })

  it('cancels an unapproved commission and reverses an approved one when the invoice is voided', async () => {
    seedCommissions()
    const { invoiceId } = await generate()
    const openId = String(commissionRows()[0].id)
    await call('VOID_INVOICE', { invoiceId, reason: 'rebill' })
    expect((table(TABLES.commission).get(openId) as Row)).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'INVOICE_VOIDED',
      netCents: 0,
    })

    // Again, this time with the row approved before the void.
    store.clear()
    seedCommissions()
    const second = await generate()
    const approvedId = String(commissionRows()[0].id)
    await call('APPROVE_COMMISSION', { commissionId: approvedId }, ADMIN)
    await call('VOID_INVOICE', { invoiceId: second.invoiceId, reason: 'rebill' })

    const after = commissionRows()
    expect((table(TABLES.commission).get(approvedId) as Row).status).toBe('FULLY_APPROVED')
    const reversal = after.find((r) => r.kind === 'REVERSAL') as Row
    expect(reversal).toMatchObject({ amountCents: -7_000, adjustsId: approvedId })
  })

  it('lets a rep counter only their own row, and the manager answer it', async () => {
    seedCommissions()
    await generate()
    const id = String(commissionRows()[0].id)

    await expect(
      call('APPROVE_COMMISSION', { commissionId: id }, COMMISSION_REP),
    ).rejects.toThrow(/cannot be approved by you/)

    await call('COUNTER_COMMISSION', { commissionId: id, amountCents: 9_000, note: 'I booked it' }, COMMISSION_REP)
    expect((table(TABLES.commission).get(id) as Row).status).toBe('REP_COUNTERED')

    await call('ACCEPT_COMMISSION_COUNTER', { commissionId: id }, COMMISSION_MANAGER)
    const row = table(TABLES.commission).get(id) as Row
    expect(row).toMatchObject({ status: 'FULLY_APPROVED', netCents: 9_000, amountCents: 7_000 })
  })

  it('keeps the computed number beside an override and demands a reason', async () => {
    seedCommissions()
    await generate()
    const id = String(commissionRows()[0].id)
    await expect(
      call('OVERRIDE_COMMISSION', { commissionId: id, amountCents: 12_500 }, COMMISSION_MANAGER),
    ).rejects.toThrow(/note/)

    await call('OVERRIDE_COMMISSION', { commissionId: id, amountCents: 12_500, note: 'agreed with Ryne' }, COMMISSION_MANAGER)
    expect(table(TABLES.commission).get(id)).toMatchObject({
      amountCents: 7_000,
      overrideCents: 12_500,
      netCents: 12_500,
    })
  })

  it('keeps a manager off the ladder entirely when approval is admin-only', async () => {
    seedCommissions({ settings: { commissionApprovalAdminOnly: true } })
    await generate()
    const id = String(commissionRows()[0].id)
    await expect(call('APPROVE_COMMISSION', { commissionId: id }, COMMISSION_MANAGER)).rejects.toThrow(/cannot be approved/)
    await call('APPROVE_COMMISSION', { commissionId: id }, ADMIN)
    expect((table(TABLES.commission).get(id) as Row).status).toBe('FULLY_APPROVED')
  })

  it('pays an own-fleet order nothing under a profit plan and says why', async () => {
    seedCommissions()
    table(TABLES.loadCarrier).set('lc-own', {
      id: 'lc-own',
      loadId: LOAD_ID,
      shipmentId: SHIPMENT_ID,
      kind: 'OWN_ASSET',
      status: 'ACTIVE',
      // Step W: an Ivan Cartage load needs a driver before it can be released to invoicing.
      driverId: 'drv-own',
      driverName: 'Own Driver',
    })
    table(TABLES.load).set(LOAD_ID, {
      ...(table(TABLES.load).get(LOAD_ID) as Row),
      pickupDriverId: 'drv-own',
      deliveryDriverId: 'drv-own',
    })
    table(TABLES.financials).set(LOAD_ID, {
      ...(table(TABLES.financials).get(LOAD_ID) as Row),
      costCents: 0,
    })
    await generate()
    expect(commissionRows()[0]).toMatchObject({
      amountCents: 0,
      basisNote: 'OWN_FLEET_NO_COST',
      needsReview: true,
    })
  })

  it('carries a period from open to paid and stamps every row exactly once', async () => {
    seedCommissions({ settings: { commissionPaySchedule: { frequency: 'MONTHLY', daysUntilPay: 5 } } })
    await generate()
    const id = String(commissionRows()[0].id)
    await call('APPROVE_COMMISSION', { commissionId: id }, ADMIN)

    const opened = (await call('OPEN_PAY_PERIOD', { periodStart: '2026-10-20' })) as { payPeriod: Row }
    const payPeriodId = String(opened.payPeriod.id)
    expect(opened.payPeriod).toMatchObject({ periodStart: '2026-10-01', periodEnd: '2026-10-31', status: 'OPEN' })

    const submitted = (await call('SUBMIT_PAY_PERIOD', { payPeriodId })) as { payPeriod: Row; claimed: number }
    expect(submitted.claimed).toBe(1)
    expect(submitted.payPeriod).toMatchObject({ status: 'PENDING_APPROVAL', totalCents: 7_000, commissionCount: 1 })
    expect((table(TABLES.commission).get(id) as Row).payPeriodId).toBe(payPeriodId)

    await expect(call('PAY_PAY_PERIOD', { payPeriodId, reference: 'PR-1' })).rejects.toThrow(/only an approved period/)
    await call('APPROVE_PAY_PERIOD', { payPeriodId })
    const paid = (await call('PAY_PAY_PERIOD', { payPeriodId, paidAt: '2026-11-05', reference: 'PR-1' })) as { paid: number }
    expect(paid.paid).toBe(1)
    expect(table(TABLES.commission).get(id)).toMatchObject({ status: 'PAID', paymentRef: 'PR-1' })

    // A paid period is closed: nobody can be paid out of it a second time.
    await expect(call('PAY_PAY_PERIOD', { payPeriodId, reference: 'PR-2' })).rejects.toThrow(/only an approved period/)
    await expect(call('SUBMIT_PAY_PERIOD', { payPeriodId })).rejects.toThrow(/PAID, not open/)
    expect(table(TABLES.commission).get(id)).toMatchObject({ status: 'PAID', paymentRef: 'PR-1' })
  })

  it('refuses to pay a period without the payroll reference it was paid under', async () => {
    seedCommissions()
    const opened = (await call('OPEN_PAY_PERIOD', {})) as { payPeriod: Row }
    await expect(
      call('PAY_PAY_PERIOD', { payPeriodId: String(opened.payPeriod.id) }),
    ).rejects.toThrow(/reference/)
  })

  it('refuses a commission plan the engine could not act on', async () => {
    await expect(
      call('SAVE_COMMISSION_SETTINGS', {
        commissionPlans: [{ id: 'p', name: 'P', roles: [{ roleName: 'NOBODY', rateType: 'PERCENT_PROFIT', rateBps: 100 }] }],
      }),
    ).rejects.toThrow(/not a commission role/)
    await expect(
      call('SAVE_COMMISSION_SETTINGS', { commissionsEnabled: true }, COMMISSION_MANAGER),
    ).rejects.toThrow(/owner or ADMIN/)
  })

  it('previews what an order would pay without writing anything', async () => {
    seedCommissions()
    await generate()
    store.get(TABLES.commission)?.clear()
    const preview = (await call('PREVIEW_COMMISSIONS', { orderId: ORDER_ID })) as { rows: Row[] }
    expect(preview.rows).toHaveLength(1)
    expect(preview.rows[0]).toMatchObject({ amountCents: 7_000 })
    expect(commissionRows()).toHaveLength(0)
  })
})

describe('commissions — the ladder closes and the period nets (review fixes)', () => {
  it('a manager approves, an admin closes, and the period claims it', async () => {
    seedCommissions()
    await generate()
    const id = String(commissionRows()[0].id)

    await call('APPROVE_COMMISSION', { commissionId: id }, COMMISSION_MANAGER)
    expect((table(TABLES.commission).get(id) as Row).status).toBe('MANAGER_APPROVED')

    await call('APPROVE_COMMISSION', { commissionId: id }, ADMIN)
    expect((table(TABLES.commission).get(id) as Row).status).toBe('FULLY_APPROVED')

    const opened = (await call('OPEN_PAY_PERIOD', { periodStart: '2026-10-20' })) as { payPeriod: Row }
    const submitted = (await call('SUBMIT_PAY_PERIOD', { payPeriodId: String(opened.payPeriod.id) })) as { claimed: number }
    expect(submitted.claimed).toBe(1)
  })

  it('refuses a manager who tries to approve their own commission', async () => {
    seedCommissions({ customer: { accountOwnerIds: ['boss@bcatcorp.com'] } })
    table(TABLES.userProfile).set('boss@bcatcorp.com', {
      id: 'boss@bcatcorp.com', email: 'boss@bcatcorp.com', role: 'MANAGER', version: 1,
    })
    await generate()
    const id = String(commissionRows()[0].id)
    await expect(call('APPROVE_COMMISSION', { commissionId: id }, COMMISSION_MANAGER)).rejects.toThrow(/cannot be approved by you/)
    // They may still argue their own number.
    await call('COUNTER_COMMISSION', { commissionId: id, amountCents: 9_000, note: 'mine' }, COMMISSION_MANAGER)
    expect((table(TABLES.commission).get(id) as Row).status).toBe('REP_COUNTERED')
  })

  it('nets a late adjustment into the period that is open now, not the one it was earned in', async () => {
    seedCommissions()
    const { invoiceId } = await generate()
    const id = String(commissionRows()[0].id)
    await call('APPROVE_COMMISSION', { commissionId: id }, COMMISSION_MANAGER)
    await call('APPROVE_COMMISSION', { commissionId: id }, ADMIN)
    await call('WRITE_OFF', { invoiceId, amountCents: 50_000, reason: 'short pay', clientRequestId: 'wo-late' })

    const adjustment = commissionRows().find((r) => r.kind === 'ADJUSTMENT') as Row
    expect(adjustment.amountCents).toBe(-5_000)
    const adjustmentId = String(adjustment.id)
    await call('APPROVE_COMMISSION', { commissionId: adjustmentId }, COMMISSION_MANAGER)
    await call('APPROVE_COMMISSION', { commissionId: adjustmentId }, ADMIN)

    // A period opened later still sweeps the earlier adjustment in, so the
    // overpayment is taken back instead of sitting approved forever.
    const opened = (await call('OPEN_PAY_PERIOD', { periodStart: '2026-12-05' })) as { payPeriod: Row }
    const submitted = (await call('SUBMIT_PAY_PERIOD', { payPeriodId: String(opened.payPeriod.id) })) as {
      claimed: number
      payPeriod: Row
    }
    expect(submitted.claimed).toBe(2)
    expect(submitted.payPeriod.totalCents).toBe(7_000 - 5_000)
  })
})

// ── REPOINT_INVOICED_CUSTOMER ──────────────────────────────────────────────

const TARGET_ID = 'cus-target'
const TARGET_ID2 = 'cus-target2'

describe('REPOINT_INVOICED_CUSTOMER', () => {
  beforeEach(() => {
    table(TABLES.customer).set(TARGET_ID, {
      id: TARGET_ID,
      name: 'Acme Logistics',
      billingEmail: 'ar@acmelogistics.test',
      contacts: [],
      billToParties: [],
    })
    table(TABLES.customer).set(TARGET_ID2, {
      id: TARGET_ID2,
      name: 'Acme Warehousing',
      billingEmail: 'ar@acmewarehousing.test',
      contacts: [],
      billToParties: [],
    })
  })

  async function repoint(input: Row = {}, identity: unknown = ADMIN) {
    return handler({
      arguments: { action: 'REPOINT_INVOICED_CUSTOMER', input: JSON.stringify(input) },
      identity,
    } as never)
  }

  async function invoicedShipment() {
    seed()
    const { invoiceId, number } = await generate()
    return { invoiceId, number }
  }

  it('refuses a non-admin user', async () => {
    await invoicedShipment()
    await expect(
      repoint({ shipmentId: SHIPMENT_ID, customerId: TARGET_ID, reason: 'test', idempotencyKey: 'k1' }, DISPATCHER),
    ).rejects.toThrow('Forbidden')
  })

  it('refuses when the target customer is the same as the current one', async () => {
    await invoicedShipment()
    const err = repoint({ shipmentId: SHIPMENT_ID, customerId: CUSTOMER_ID, reason: 'test', idempotencyKey: 'k1' })
    await expect(err).rejects.toThrow('already belongs to this customer')
  })

  it('refuses a voided shipment', async () => {
    await invoicedShipment()
    const ship = table(TABLES.shipment).get(SHIPMENT_ID)!
    ship.voidedAt = '2026-10-29T12:00:00.000Z'
    table(TABLES.shipment).set(SHIPMENT_ID, ship)
    await expect(
      repoint({ shipmentId: SHIPMENT_ID, customerId: TARGET_ID, reason: 'test', idempotencyKey: 'k1' }),
    ).rejects.toThrow('Cannot repoint a voided shipment')
  })

  it('refuses a missing or inactive target customer', async () => {
    await invoicedShipment()
    table(TABLES.customer).set('cus-dead', {
      id: 'cus-dead',
      name: 'Deactivated Inc',
      active: false,
    })
    await expect(
      repoint({ shipmentId: SHIPMENT_ID, customerId: 'cus-dead', reason: 'test', idempotencyKey: 'k1' }),
    ).rejects.toThrow('inactive')
    await expect(
      repoint({ shipmentId: SHIPMENT_ID, customerId: 'cus-ghost', reason: 'test', idempotencyKey: 'k1' }),
    ).rejects.toThrow('not found')
  })

  it('credits an ISSUED invoice for its full balance and puts the order back on the gate', async () => {
    const { invoiceId, number } = await invoicedShipment()
    const invoice = table(TABLES.invoice).get(invoiceId) as Row
    expect(invoice.status).toBe('ISSUED')
    const balance = invoice.balanceCents as number
    expect(balance).toBe(250_000)

    const result = (await repoint({
      shipmentId: SHIPMENT_ID,
      customerId: TARGET_ID,
      reason: 'billing department change',
      idempotencyKey: 'key-credit',
    })) as Row

    expect(result.duplicate).toBe(false)
    expect(result.creditedCents).toBe(250_000)

    const arPayments = [...table(TABLES.arPayment).values()]
    expect(arPayments).toHaveLength(1)
    const payment = arPayments[0]
    expect(payment.kind).toBe('CREDIT_MEMO')
    expect(payment.amountCents).toBe(250_000)
    expect(payment.appliedCents).toBe(250_000)
    expect(payment.unappliedCents).toBe(0)
    expect((payment.applications as Row[])[0].invoiceId).toBe(invoiceId)
    expect((payment.applications as Row[])[0].amountCents).toBe(250_000)

    // Invoice row: balance zero, paid, but number / total / lines untouched.
    const updated = table(TABLES.invoice).get(invoiceId) as Row
    expect(updated.status).toBe('PAID')
    expect(updated.balanceCents).toBe(0)
    expect(updated.paidCents).toBe(250_000)
    expect(updated.paidAt).toBeTruthy()
    expect(updated.arOpen).toBeUndefined()
    expect(updated.number).toBe(number)
    expect(updated.totalCents).toBe(250_000)
    expect(updated.lines).toEqual(invoice.lines)

    // Order is back on the gate.
    const order = table(TABLES.order).get(ORDER_ID) as Row
    expect(order.arStatus).toBe('UNBILLED')
    expect(order.invoiceId).toBeUndefined()
    expect(order.invoiceNumber).toBeUndefined()
    expect(order.customerId).toBe(TARGET_ID)
    expect(order.customerName).toBe('Acme Logistics')

    const shipment = table(TABLES.shipment).get(SHIPMENT_ID) as Row
    expect(shipment.customerId).toBe(TARGET_ID)
    expect(shipment.customerName).toBe('Acme Logistics')

    const load = table(TABLES.load).get(LOAD_ID) as Row
    expect(load.customerId).toBe(TARGET_ID)
    expect(load.customer).toBe('Acme Logistics')
  })

  it('a replay with the same idempotencyKey writes nothing new', async () => {
    await invoicedShipment()

    const first = (await repoint({
      shipmentId: SHIPMENT_ID,
      customerId: TARGET_ID,
      reason: 'test replay',
      idempotencyKey: 'key-replay',
    })) as Row
    expect(first.duplicate).toBe(false)

    const arPaymentCount = [...table(TABLES.arPayment).values()].length

    const second = (await repoint({
      shipmentId: SHIPMENT_ID,
      customerId: TARGET_ID,
      reason: 'test replay',
      idempotencyKey: 'key-replay',
    })) as Row
    expect(second.duplicate).toBe(true)
    expect(second.creditedCents).toBe(250_000)
    expect([...table(TABLES.arPayment).values()]).toHaveLength(arPaymentCount)
  })

  it('two different keys cannot credit the same invoice twice', async () => {
    await invoicedShipment()

    await repoint({
      shipmentId: SHIPMENT_ID,
      customerId: TARGET_ID,
      reason: 'first move',
      idempotencyKey: 'key-a',
    })

    // At this point the invoice is PAID and the order has no invoiceId, so a
    // second repoint with a new key would see no open invoices to credit.
    // Even if the caller tries, it cannot reach the old invoice.
    await repoint({
      shipmentId: SHIPMENT_ID,
      customerId: TARGET_ID2,
      reason: 'second move',
      idempotencyKey: 'key-b',
    })

    // No new ArPayment rows beyond the first.
    const payments = [...table(TABLES.arPayment).values()]
    expect(payments).toHaveLength(1)
    expect(payments[0].reference).toBe('key-a')

    // The second repoint did re-point again (different customer), but did not
    // touch the invoice.
    const shipment = table(TABLES.shipment).get(SHIPMENT_ID) as Row
    expect(shipment.customerId).toBe(TARGET_ID2)
  })

  it('refuses an invoice that already has a payment applied', async () => {
    const { invoiceId } = await invoicedShipment()
    await call('RECORD_PAYMENT', {
      customerId: CUSTOMER_ID,
      receivedAt: '2026-10-25',
      method: 'CHECK',
      amountCents: 50_000,
      applications: [{ invoiceId, amountCents: 50_000 }],
    })

    await expect(
      repoint({ shipmentId: SHIPMENT_ID, customerId: TARGET_ID, reason: 'late move', idempotencyKey: 'k-paid' }),
    ).rejects.toThrow('This shipment has an invoice with a payment; confirm the credit before repointing')
  })

  it('refuses an invoice that has a write-off', async () => {
    const { invoiceId } = await invoicedShipment()
    await call('WRITE_OFF', { invoiceId, amountCents: 25_000, reason: 'short pay', clientRequestId: 'wo-repoint' })

    await expect(
      repoint({ shipmentId: SHIPMENT_ID, customerId: TARGET_ID, reason: 'late move', idempotencyKey: 'k-wo' }),
    ).rejects.toThrow('This shipment has an invoice with a write-off; reverse the write-off before repointing')
  })

  it('refuses a biller when arPostingAdminOnly is turned off', async () => {
    seed({ settings: { arPostingAdminOnly: false } })
    await generate()

    await expect(
      repoint({ shipmentId: SHIPMENT_ID, customerId: TARGET_ID, reason: 'test', idempotencyKey: 'k-admin' }, BILLER),
    ).rejects.toThrow(/owner or ADMIN/)
  })

  it('runs commissions for every credited invoice as a write-off', async () => {
    seedCommissions()
    await generate()
    const originalId = String(commissionRows()[0].id)

    await repoint({ shipmentId: SHIPMENT_ID, customerId: TARGET_ID, reason: 'account change', idempotencyKey: 'k-comm' })

    const row = table(TABLES.commission).get(originalId) as Row
    expect(row.status).toBe('CANCELLED')
  })

  it('refuses the target customer when credit policy requires an approved limit', async () => {
    await invoicedShipment()
    table(TABLES.customer).set(TARGET_ID, {
      ...(table(TABLES.customer).get(TARGET_ID) as Row),
      freeCreditRequired: true,
    })

    await expect(
      repoint({ shipmentId: SHIPMENT_ID, customerId: TARGET_ID, reason: 'test', idempotencyKey: 'k-limit' }),
    ).rejects.toThrow(/approved credit limit/)
  })

  it('refuses to reverse a repoint credit memo directly', async () => {
    await invoicedShipment()
    await repoint({ shipmentId: SHIPMENT_ID, customerId: TARGET_ID, reason: 'wrong dept', idempotencyKey: 'k-rev' })

    const credit = [...table(TABLES.arPayment).values()].find((p) => p.kind === 'CREDIT_MEMO')
    expect(credit).toBeTruthy()

    await expect(
      call('REVERSE_PAYMENT', { paymentId: String(credit!.id), reason: 'undo' }),
    ).rejects.toThrow(/REPOINT_INVOICED_CUSTOMER/)
  })
})

// ── Step AW stage D.3: release to billing ───────────────────────────────────

const FACTOR_REMIT = { name: 'OTR Solutions', address: null, email: null, noticeText: null }
const ADMIN_WITH_NO_GRANT = ADMIN

function auditRows(action: string, entityType?: string): Row[] {
  return [...table(TABLES.audit).values()].filter((r) => r.action === action && (!entityType || r.entityType === entityType))
}

function seedMethod(method: 'FACTOR' | 'MANUAL' | null, over: Row = {}): void {
  seed({
    customer: { billingMethod: method, ...(method === 'MANUAL' ? { apEmail: 'AP@acme.test' } : {}), ...over },
    settings: method === 'FACTOR' ? { factorRemitTo: FACTOR_REMIT } : { invoiceAlwaysCopyEmails: ['invoices@bcatcorp.com', 'ops@bcatcorp.com'] },
  })
}

describe('RELEASE_TO_BILLING', () => {
  it('FACTOR: invoices and pushes the same queue row the bridge writes, with no customer e-mail', async () => {
    seedMethod('FACTOR')
    const out = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID, clientRequestId: 'r1' })) as {
      invoice: Row; factoringItem: Row; alreadyReleased: boolean; billingMethod: string
    }
    expect(out).toMatchObject({ alreadyReleased: false, billingMethod: 'FACTOR' })
    const invoiceId = String(out.invoice.id)
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ factored: true, factoringItemId: 'S000001-1' })

    const row = { ...table(TABLES.factoring).get('S000001-1')! }
    delete row.__typename
    const loads = [...table(TABLES.load).values()]
    const expected = factoringRowFor({
      invoice: table(TABLES.invoice).get(invoiceId) as never,
      order: table(TABLES.order).get(ORDER_ID) as never,
      load: loads[0] as never,
      stops: (loads[0].stops ?? []) as never,
      customer: table(TABLES.customer).get(CUSTOMER_ID) as never,
      caller: 'jenny@bcatcorp.com',
      now: String(row.createdAt),
    })
    expect(row).toEqual(expected)
    expect(row).toMatchObject({ status: 'NEED_TO_FACTOR', source: 'TMS', messageId: `tms:${invoiceId}` })

    expect(sesSend).not.toHaveBeenCalled()
    expect(table(TABLES.notice).size).toBe(0)
    expect(auditRows('PUSHED_TO_FACTORING_QUEUE_ON_RELEASE', 'Invoice')).toHaveLength(1)
    const shipmentAudit = auditRows('PUSHED_TO_FACTORING_QUEUE_ON_RELEASE', 'SHIPMENT')
    expect(shipmentAudit).toHaveLength(1)
    expect(String(shipmentAudit[0].changes)).toContain('Pushed to factoring queue on release')
  })

  it('FACTOR customer on a BROKERAGE load: manual invoice with BCAT remit-to, never queued for OTR (Ryne 2026-11-16)', async () => {
    seedMethod('FACTOR')
    const shipment = [...table(TABLES.shipment).values()][0]
    shipment.revDivision = 'BROKERAGE'
    const customer = table(TABLES.customer).get(CUSTOMER_ID)!
    customer.apEmail = 'ap@cust.test'
    const out = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row; factoringItem: Row | null; billingMethod: string; readyToSend: boolean }
    expect(out.billingMethod).toBe('MANUAL')
    expect(out.factoringItem).toBeNull()
    expect(out.readyToSend).toBe(true)
    const invoice = table(TABLES.invoice).get(String(out.invoice.id))!
    expect(invoice.factored).toBe(false)
    expect(invoice.factoringItemId ?? null).toBeNull()
    expect((invoice.remitTo as Row | undefined)?.name).not.toBe((FACTOR_REMIT as Row).name)
    expect(table(TABLES.factoring).size).toBe(0)
    expect(sesSend).not.toHaveBeenCalled()
  })

  it('MANUAL: invoice is Ready to send, nothing is e-mailed', async () => {
    seedMethod('MANUAL')
    const out = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row; readyToSend: boolean; factoringItem: Row | null }
    expect(out.readyToSend).toBe(true)
    expect(out.factoringItem).toBeNull()
    expect(table(TABLES.invoice).get(String(out.invoice.id))).toMatchObject({ status: 'ISSUED', sentCount: 0 })
    expect(table(TABLES.invoice).get(String(out.invoice.id))!.sentAt).toBeUndefined()
    expect(table(TABLES.factoring).size).toBe(0)
    expect(sesSend).not.toHaveBeenCalled()
  })

  it('is idempotent: releasing twice never double-invoices or double-queues', async () => {
    seedMethod('FACTOR')
    const first = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row }
    const again = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row; alreadyReleased: boolean }
    expect(again.alreadyReleased).toBe(true)
    expect(again.invoice.id).toBe(first.invoice.id)
    expect(table(TABLES.invoice).size).toBe(1)
    expect(table(TABLES.factoring).size).toBe(1)
    const raced = await Promise.allSettled([
      call('RELEASE_TO_BILLING', { orderId: ORDER_ID }),
      call('RELEASE_TO_BILLING', { orderId: ORDER_ID }),
    ])
    expect(raced.every((r) => r.status === 'fulfilled')).toBe(true)
    expect(table(TABLES.invoice).size).toBe(1)
  })

  it('refuses when the customer has no billing method, before any invoice exists', async () => {
    seedMethod(null)
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID })).rejects.toThrow(/BILLING_METHOD_UNSET/)
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('refuses a MANUAL customer with no AP e-mail', async () => {
    seedMethod('MANUAL', { apEmail: null })
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID })).rejects.toThrow(/AP_EMAIL_MISSING/)
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('refuses a carried-over Aljex shipment so history is never re-billed', async () => {
    seedMethod('MANUAL')
    table(TABLES.shipment).set(SHIPMENT_ID, { ...table(TABLES.shipment).get(SHIPMENT_ID)!, legacyImported: true })
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID })).rejects.toThrow(/CARRIED_OVER/)
    expect(table(TABLES.invoice).size).toBe(0)
  })

  it('over the credit limit warns and audits but does not block', async () => {
    seedMethod('MANUAL', { creditLimitCents: 100 })
    const out = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { warnings: string[]; invoice: Row }
    expect(out.warnings).toEqual(['OVER_CREDIT_LIMIT'])
    expect(table(TABLES.invoice).size).toBe(1)
    expect(auditRows('OVER_CREDIT_LIMIT', 'Invoice')).toHaveLength(1)
  })

  it('a FACTOR customer whose queue push is refused keeps the invoice and finishes on the next release', async () => {
    seedMethod('FACTOR', { mcNumber: null })
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID })).rejects.toThrow(/could not be pushed to the factoring queue/)
    expect(table(TABLES.invoice).size).toBe(1)
    expect(table(TABLES.factoring).size).toBe(0)
    table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID)!, mcNumber: '123456' })
    const done = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { alreadyReleased: boolean }
    expect(done.alreadyReleased).toBe(true)
    expect(table(TABLES.invoice).size).toBe(1)
    expect(table(TABLES.factoring).size).toBe(1)
  })
})

describe('SEND_INVOICE', () => {
  it('mails the AP address with the customer copy list plus the company always-copy, de-duplicated', async () => {
    seedMethod('MANUAL', { invoiceCopyEmails: ['Billing@Acme.test', 'invoices@bcatcorp.com', 'ap@acme.test'] })
    const released = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row }
    const invoiceId = String(released.invoice.id)
    const sent = (await call('SEND_INVOICE', { invoiceId })) as { to: string[]; cc: string[]; emailStatus: string }
    expect(sent.emailStatus).toBe('SENT')
    expect(sent.to).toEqual(['ap@acme.test'])
    expect(sent.cc).toEqual(['billing@acme.test', 'invoices@bcatcorp.com', 'ops@bcatcorp.com'])
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ sentCount: 1, sentTo: 'ap@acme.test' })
    expect(table(TABLES.invoice).get(invoiceId)!.sentAt).toBeTruthy()
    expect(auditRows('INVOICE_SENT', 'SHIPMENT')).toHaveLength(1)
    const notice = [...table(TABLES.notice).values()][0]
    expect(notice).toMatchObject({ to: 'ap@acme.test', cc: 'billing@acme.test, invoices@bcatcorp.com, ops@bcatcorp.com' })
  })

  it('mails every To address: the primary first, then the extras, with no repeats and none copied twice', async () => {
    seedMethod('MANUAL', {
      apEmailsExtra: ['Second@Acme.test', 'ap@acme.test', 'third@acme.test'],
      invoiceCopyEmails: ['second@acme.test', 'billing@acme.test'],
    })
    const released = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row }
    const sent = (await call('SEND_INVOICE', { invoiceId: String(released.invoice.id) })) as { to: string[]; cc: string[]; emailStatus: string }
    expect(sent.emailStatus).toBe('SENT')
    expect(sent.to).toEqual(['ap@acme.test', 'second@acme.test', 'third@acme.test'])
    expect(sent.cc).toEqual(['billing@acme.test', 'invoices@bcatcorp.com', 'ops@bcatcorp.com'])
    expect(sesSend).toHaveBeenCalledTimes(1)
  })

  it('never e-mails a FACTOR customer', async () => {
    seedMethod('FACTOR')
    const released = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row }
    await expect(call('SEND_INVOICE', { invoiceId: String(released.invoice.id) })).rejects.toThrow(/FACTOR_NOT_EMAILED/)
    expect(sesSend).not.toHaveBeenCalled()
  })

  it('refuses a carried-over invoice on every send path', async () => {
    seedMethod('MANUAL')
    const released = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row }
    const invoiceId = String(released.invoice.id)
    table(TABLES.invoice).set(invoiceId, { ...table(TABLES.invoice).get(invoiceId)!, markedSentNote: 'Carried over from Aljex (cutoff 2026-11-07)' })
    await expect(call('SEND_INVOICE', { invoiceId })).rejects.toThrow(/CARRIED_OVER/)
    await expect(call('EMAIL_INVOICE', { invoiceId })).rejects.toThrow(/carried over/i)
    await expect(call('SEND_TO_FACTOR', { invoiceId })).rejects.toThrow(/carried over/i)
  })
})

describe('accounting page access (Ryne 2026-11-12)', () => {
  const DISPATCH_ONLY = { sub: 'd2', username: 'd2', claims: { email: 'd2@bcatcorp.com', 'cognito:groups': ['page-loads', 'page-tms'] } }

  it.each(['GENERATE_INVOICE', 'BATCH_GENERATE', 'RELEASE_TO_BILLING', 'SEND_INVOICE', 'EMAIL_INVOICE', 'BATCH_EMAIL', 'SEND_TO_FACTOR', 'MARK_SENT', 'SYNC_FACTORING_CHANGE'])(
    '%s is refused without an accounting page, and names the page',
    async (action) => {
      seedMethod('MANUAL')
      await expect(call(action, { orderId: ORDER_ID, invoiceId: 'x', proNumber: 'x', changeReason: 'x', changes: {}, invoiceIds: [] }, DISPATCH_ONLY))
        .rejects.toThrow(/Forbidden: You need access to (Load review|Accounts receivable)/)
      expect(table(TABLES.invoice).size).toBe(0)
    },
  )

  it('lets a Load review user move a load to billing', async () => {
    seedMethod('MANUAL')
    const reviewer = { sub: 'lr', username: 'lr', claims: { email: 'lr@bcatcorp.com', 'cognito:groups': ['page-loadReview'] } }
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID }, reviewer)).resolves.toMatchObject({ billingMethod: 'MANUAL' })
  })

  it('lets an Invoicing user generate, release and send: every action on the page', async () => {
    const { invoiceId } = await generate(BILLER)
    expect(table(TABLES.invoice).get(invoiceId)).toBeDefined()
  })

  it('lets ADMIN and the owner release without the per-user grant (Ryne 2026-11-12)', async () => {
    seedMethod('MANUAL')
    const owner = { sub: 'o', username: 'ryne', claims: { email: 'ryne@bcatcorp.com', 'cognito:groups': ['page-invoicing'] } }
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID }, owner)).resolves.toMatchObject({ billingMethod: 'MANUAL' })
  })

  it('lets an ADMIN without the grant release', async () => {
    seedMethod('MANUAL')
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID }, ADMIN_WITH_NO_GRANT)).resolves.toMatchObject({ billingMethod: 'MANUAL' })
  })

  it('lets a user holding only the grant release', async () => {
    seedMethod('MANUAL')
    const onlyGrant = { sub: 'g', username: 'g', claims: { email: 'g@bcatcorp.com', 'cognito:groups': ['page-billingRelease'] } }
    await expect(call('RELEASE_TO_BILLING', { orderId: ORDER_ID }, onlyGrant)).resolves.toMatchObject({ billingMethod: 'MANUAL' })
  })

  it('reads the old billing-release grant as Load review + Invoicing access', async () => {
    const onlyGrant = { sub: 'g', username: 'g', claims: { email: 'g@bcatcorp.com', 'cognito:groups': ['page-billingRelease'] } }
    const { invoiceId } = await generate(onlyGrant)
    expect(table(TABLES.invoice).get(invoiceId)).toBeDefined()
  })
})

describe('SYNC_FACTORING_CHANGE', () => {
  async function released(): Promise<string> {
    seedMethod('FACTOR')
    const out = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID })) as { invoice: Row }
    return String(out.invoice.id)
  }

  it('moves the amount through invoice, order, charge and queue row and audits all of them with the reason', async () => {
    const invoiceId = await released()
    const out = (await call('SYNC_FACTORING_CHANGE', {
      proNumber: 'S000001-1', changeReason: 'Detention added', changes: { invoiceAmountCents: 275_000, poNumber: 'PO-9' },
    })) as { changed: string[] }
    expect(out.changed).toEqual(['invoiceAmountCents', 'poNumber'])
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ totalCents: 275_000, subtotalCents: 275_000, balanceCents: 275_000 })
    expect((table(TABLES.invoice).get(invoiceId)!.lines as Row[])[0].amountCents).toBe(275_000)
    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ revenueCents: 275_000, arBalanceCents: 275_000 })
    expect(table(TABLES.charge).get('chg-1')!.amountCents).toBe(275_000)
    expect(table(TABLES.factoring).get('S000001-1')!.otrManualFields).toMatchObject({ InvoiceAmount: '2750.00', PoNumber: 'PO-9' })
    for (const entityType of ['SHIPMENT', 'Invoice', 'FactoringItem']) {
      const rows = auditRows('POST_INVOICE_CHANGE', entityType)
      expect(rows).toHaveLength(1)
      expect(JSON.parse(String(rows[0].changes))).toMatchObject({ reason: 'Detention added', before: { invoiceAmountCents: 250_000 }, after: { invoiceAmountCents: 275_000 } })
    }
  })

  it('needs a reason, and refuses a row already submitted to OTR', async () => {
    await released()
    await expect(call('SYNC_FACTORING_CHANGE', { proNumber: 'S000001-1', changes: { invoiceAmountCents: 1 } })).rejects.toThrow(/REASON_REQUIRED/)
    table(TABLES.factoring).set('S000001-1', { ...table(TABLES.factoring).get('S000001-1')!, otrInvoiceId: '777' })
    await expect(call('SYNC_FACTORING_CHANGE', { proNumber: 'S000001-1', changeReason: 'x', changes: { invoiceAmountCents: 300_000 } }))
      .rejects.toThrow(/already submitted to OTR/)
  })
})

describe('MOVE_TO_MANUAL_INVOICE (OTR rejected)', () => {
  async function rejectedRow(over: Row = {}): Promise<{ invoiceId: string; itemId: string }> {
    seedMethod('FACTOR', { notes: 'Ships Mondays.' })
    const out = (await call('RELEASE_TO_BILLING', { orderId: ORDER_ID, clientRequestId: 'mm1' })) as { invoice: Row; factoringItem: Row }
    const itemId = String(out.factoringItem.id)
    table(TABLES.factoring).set(itemId, {
      ...table(TABLES.factoring).get(itemId)!,
      status: 'MANUAL_INVOICE', manualReason: 'NO_BUY', brokerCheckResult: 'NO_BUY', otrError: 'OTR will not buy from MC 123456', ...over,
    })
    return { invoiceId: String(out.invoice.id), itemId }
  }

  it('keeps the invoice owed (not voided), makes it manual, makes the customer manual and keeps the reason', async () => {
    const { invoiceId, itemId } = await rejectedRow()
    const before = table(TABLES.invoice).get(invoiceId)!
    expect(before.arOpen).toBe('OPEN')
    const out = (await call('MOVE_TO_MANUAL_INVOICE', { factoringItemId: itemId }, ADMIN)) as Row
    // The invoice was sent to OTR and OTR turned it down; it is still owed.
    expect(out.voidedInvoice).toBeNull()
    expect(out.keptInvoiceId).toBe(invoiceId)
    const invoice = table(TABLES.invoice).get(invoiceId)!
    expect(invoice.status).toBe('ISSUED')
    expect(invoice.arOpen).toBe('OPEN')
    expect(invoice.balanceCents).toBe(before.balanceCents)
    expect(invoice.factored).toBe(false)
    expect(invoice.factoringItemId).toBeUndefined()
    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ invoiceId })
    expect(table(TABLES.order).get(ORDER_ID)!.arStatus).not.toBe('UNBILLED')
    expect(table(TABLES.order).get(ORDER_ID)!.factoringItemId).toBeUndefined()
    const customer = table(TABLES.customer).get(CUSTOMER_ID)!
    expect(customer).toMatchObject({ billingMethod: 'MANUAL', factored: false })
    expect(String(customer.notes)).toMatch(/^Changed to manual invoice on \d\d\/\d\d\/\d{4} by admin@bcatcorp\.com: OTR rejected PRO .+ — OTR will not buy from MC 123456\nShips Mondays\.$/)
    expect(table(TABLES.factoring).get(itemId)).toMatchObject({ status: 'ARCHIVED', otrError: 'OTR will not buy from MC 123456' })

    const [change] = auditRows('CUSTOMER_UPDATED', 'CUSTOMER')
    const changes = JSON.parse(String(change.changes)) as { fields: { field: string; before: unknown; after: unknown }[]; reason: string; source: string }
    expect(changes.source).toBe('OTR rejected → manual invoice')
    expect(changes.reason).toMatch(/OTR rejected PRO/)
    expect(changes.fields.find((f) => f.field === 'billingMethod')).toMatchObject({ before: 'FACTOR', after: 'MANUAL' })
    expect(auditRows('MOVE_TO_MANUAL_INVOICE')).toHaveLength(1)
  })

  it('an invoice that went to OTR keeps that on the invoice itself, so it stays sent after the queue row is archived', async () => {
    const { invoiceId, itemId } = await rejectedRow({ otrInvoiceId: '26165385', otrSubmittedAt: '2026-11-17T10:00:00.000Z' })
    await call('MOVE_TO_MANUAL_INVOICE', { factoringItemId: itemId }, ADMIN)
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'ISSUED', factorSubmittedAt: '2026-11-17T10:00:00.000Z' })
  })

  it('an invoice already e-mailed with the factor on it becomes the next revision, still owed', async () => {
    const { invoiceId, itemId } = await rejectedRow()
    table(TABLES.invoice).set(invoiceId, { ...table(TABLES.invoice).get(invoiceId)!, sentAt: '2026-11-16T10:00:00.000Z', sentCount: 1, revision: 1 })
    await call('MOVE_TO_MANUAL_INVOICE', { factoringItemId: itemId }, ADMIN)
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'ISSUED', arOpen: 'OPEN', revision: 2, factored: false })
  })

  it('refuses an invoice that is already paid, and changes nothing', async () => {
    const { invoiceId, itemId } = await rejectedRow()
    table(TABLES.invoice).set(invoiceId, { ...table(TABLES.invoice).get(invoiceId)!, status: 'PAID', balanceCents: 0, paidCents: 250_000 })
    await call('MOVE_TO_MANUAL_INVOICE', { factoringItemId: itemId }, ADMIN).catch(() => undefined)
    expect(table(TABLES.invoice).get(invoiceId)!.status).toBe('PAID')
  })

  it('refuses a row OTR did not reject, and changes nothing', async () => {
    const { itemId } = await rejectedRow({ status: 'NEED_TO_FACTOR', manualReason: null, brokerCheckResult: 'APPROVED', otrError: null })
    await expect(call('MOVE_TO_MANUAL_INVOICE', { factoringItemId: itemId }, ADMIN)).rejects.toThrow(/not rejected by OTR/)
    expect(table(TABLES.customer).get(CUSTOMER_ID)!.billingMethod).toBe('FACTOR')
  })

  it('an auth failure on our side is not OTR rejecting it', async () => {
    const { itemId } = await rejectedRow({ status: 'PENDING_WITH_OTR', manualReason: null, brokerCheckResult: 'APPROVED', otrError: '400: OTR auth failed (400)' })
    await expect(call('MOVE_TO_MANUAL_INVOICE', { factoringItemId: itemId }, ADMIN)).rejects.toThrow(/not rejected by OTR/)
  })

  it('changing a live invoice stays an admin act', async () => {
    const { invoiceId, itemId } = await rejectedRow()
    await expect(call('MOVE_TO_MANUAL_INVOICE', { factoringItemId: itemId }, JENNY)).rejects.toThrow(/only an admin/)
    expect(table(TABLES.invoice).get(invoiceId)).toMatchObject({ status: 'ISSUED', factored: true })
    expect(table(TABLES.customer).get(CUSTOMER_ID)!.billingMethod).toBe('FACTOR')
  })
})

describe('APPROVE_BILL on a bill that carries no payee (the Aljex and AR-sheet imports)', () => {
  /** A recorded bill made to look like an imported one: nothing frozen about where the money goes. */
  async function importedBill(over: Row = {}): Promise<Row> {
    const bill = await recordBill({})
    const row = table(TABLES.carrierBill).get(String(bill.id))!
    table(TABLES.carrierBill).set(String(bill.id), { ...row, payeeKind: 'CARRIER', paymentMethodId: null, remitTo: null, ...over })
    return bill
  }

  it('approves it under the carrier’s payment method as it stands and writes that payee onto the bill', async () => {
    seedAssignment()
    const bill = await importedBill()
    const approved = (await call('APPROVE_BILL', { billId: bill.id })) as { bill: Row }
    expect(approved.bill.status).toBe('TO_BE_PAID')
    expect(approved.bill.paymentMethodId).toBe('cpm-1')
    expect(approved.bill.payeeKind).toBe('CARRIER')
    expect(approved.bill.remitTo).toMatchObject({ name: 'Wheeler Trucking', method: 'ACH', payeeEmail: 'remit@wheeler.test' })
    expect(JSON.stringify(approved.bill.remitTo)).not.toContain('bankDetailsKey')
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'APPROVE_BILL')
    expect(JSON.stringify(audit)).toContain('payeeAdopted')
  })

  it('keeps the payee a bill already names, even when the carrier has since changed its method', async () => {
    seedAssignment()
    const bill = await recordBill({})
    table(TABLES.carrierMethod).set('cpm-1', { ...table(TABLES.carrierMethod).get('cpm-1')!, payeeEmail: 'new@wheeler.test' })
    const approved = (await call('APPROVE_BILL', { billId: bill.id })) as { bill: Row }
    expect(approved.bill.remitTo).toMatchObject({ payeeEmail: 'remit@wheeler.test' })
  })

  it('still refuses with no payee when the carrier has no payment method', async () => {
    seedAssignment()
    const bill = await importedBill()
    table(TABLES.carrierMethod).delete('cpm-1')
    await expect(call('APPROVE_BILL', { billId: bill.id })).rejects.toThrow(/no payee/)
    expect(table(TABLES.carrierBill).get(String(bill.id))!.status).toBe('IN_REVIEW')
  })

  it('still refuses when several methods are on file and none is chosen: it never guesses', async () => {
    seedAssignment({ method: { isPreferred: false } })
    const bill = await importedBill()
    table(TABLES.carrierMethod).set('cpm-2', { ...table(TABLES.carrierMethod).get('cpm-1')!, id: 'cpm-2', method: 'CHECK' })
    await expect(call('APPROVE_BILL', { billId: bill.id })).rejects.toThrow(/no payee/)
  })

  it('takes the quick-pay fee back off when the payee turns out to be a factor', async () => {
    seedAssignment({
      loadCarrier: { quickPay: true, quickPayDays: 2, quickPayFeeBps: 300, quickPayFeeCents: 5_400 },
      method: { recipientType: 'FACTOR', factorName: 'Apex Capital' },
    })
    const bill = await recordBill({})
    // As imported: no payee, and a fee taken as if the carrier were paid direct.
    const row = table(TABLES.carrierBill).get(String(bill.id))!
    table(TABLES.carrierBill).set(String(bill.id), {
      ...row, payeeKind: 'CARRIER', paymentMethodId: null, remitTo: null, quickPay: true, quickPayFeeBps: 300, quickPayFeeCents: 5_400, netCents: 174_600, balanceCents: 174_600,
    })
    const approved = (await call('APPROVE_BILL', { billId: bill.id })) as { bill: Row }
    expect(approved.bill.payeeKind).toBe('FACTOR')
    expect((approved.bill.remitTo as Row).name).toBe('Apex Capital')
    expect(approved.bill.quickPayFeeCents).toBe(0)
    expect(approved.bill.netCents).toBe(180_000)
    expect(approved.bill.balanceCents).toBe(180_000)
  })

  it('lets an admin (Jenny, Ryne) approve it past missing paperwork with a note, but never past a missing payee', async () => {
    seedAssignment()
    table(TABLES.document).delete('doc-pod')
    const bill = await importedBill()
    await expect(call('APPROVE_BILL', { billId: bill.id })).rejects.toThrow(/paperwork is missing/i)
    const approved = (await call('APPROVE_BILL', { billId: bill.id, docsOverrideNote: 'good to go' })) as { bill: Row }
    expect(approved.bill.status).toBe('TO_BE_PAID')
    expect(approved.bill.docsOverrideNote).toBe('good to go')
  })
})

describe('bills whose assignment carries no invoiceId (Aljex carry-over bills)', () => {
  /** The assignment of an imported bill was written with no link to the bill: the attribute is simply absent. */
  function unlinkAssignment(): void {
    const row = { ...table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)! }
    delete row.invoiceId
    table(TABLES.loadCarrier).set(LOAD_CARRIER_ID, row)
  }
  const pay = (billId: unknown, cents: number): Promise<unknown> =>
    call('RECORD_AP_PAYMENT', {
      carrierId: CARRIER_ID, paidAt: '2026-11-18', method: 'ACH', reference: '11246315175', amountCents: cents,
      applications: [{ billId, amountCents: cents }],
    })

  it('records the payment instead of "changed by someone else", and makes the link', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    unlinkAssignment()
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).invoiceId).toBeUndefined()

    await pay(bill.id, 180_000)

    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('PAID')
    const assignment = table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row
    expect(assignment.apStatus).toBe('PAID')
    expect(assignment.invoiceId).toBe(bill.id)
  })

  it('also takes the payment when the link is stored as an explicit NULL', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    table(TABLES.loadCarrier).set(LOAD_CARRIER_ID, { ...table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!, invoiceId: null })
    await pay(bill.id, 180_000)
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('PAID')
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).invoiceId).toBe(bill.id)
  })

  it('approves, sends back to review and voids a bill whose assignment has no link', async () => {
    seedAssignment()
    const bill = await recordBill({})
    unlinkAssignment()
    const approved = (await call('APPROVE_BILL', { billId: bill.id })) as { bill: Row }
    expect(approved.bill.status).toBe('TO_BE_PAID')
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).apStatus).toBe('TO_BE_PAID')
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).invoiceId).toBe(bill.id)

    unlinkAssignment()
    await call('UNAPPROVE_BILL', { billId: bill.id, reason: 'wrong rate' })
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).apStatus).toBe('IN_REVIEW')

    unlinkAssignment()
    await call('VOID_BILL', { billId: bill.id, reason: 'Entered against the wrong carrier' })
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('VOID')
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).apStatus).toBe('AWAITING_INVOICE')
  })

  it('still refuses when the assignment now belongs to a different bill, and moves nothing', async () => {
    seedAssignment()
    const bill = await recordBill({ approve: true })
    table(TABLES.loadCarrier).set(LOAD_CARRIER_ID, { ...table(TABLES.loadCarrier).get(LOAD_CARRIER_ID)!, invoiceId: 'cb:other:2' })
    await expect(pay(bill.id, 180_000)).rejects.toThrow(/changed by someone else/)
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).status).toBe('TO_BE_PAID')
    expect((table(TABLES.carrierBill).get(String(bill.id)) as Row).paidCents).toBe(0)
    expect((table(TABLES.loadCarrier).get(LOAD_CARRIER_ID) as Row).invoiceId).toBe('cb:other:2')
    expect(table(TABLES.apPayment).size).toBe(0)
  })
})

describe('Chase ACH file access (Ryne 2026-11-19: the Accounts payable page runs it; the company settings stay with the owner)', () => {
  const forbidden = (p: Promise<unknown>) => p.then(() => false, (e: Error) => /Forbidden/.test(e.message))

  it('opens the preview, export and clear-mark actions to an Accounts payable user', async () => {
    for (const action of ['PREVIEW_CHASE_ACH', 'EXPORT_CHASE_ACH', 'CLEAR_CHASE_ACH_MARK']) {
      expect(await forbidden(call(action, { billIds: [] }, AP_USER))).toBe(false)
    }
  })

  it('keeps the Chase company settings owner or ADMIN only', async () => {
    await expect(call('SAVE_CHASE_ACH_SETTINGS', {}, AP_USER)).rejects.toThrow(/requires owner or ADMIN/)
  })

  it('keeps the bank file away from a user who does not hold the Accounts payable page', async () => {
    for (const action of ['PREVIEW_CHASE_ACH', 'EXPORT_CHASE_ACH', 'CLEAR_CHASE_ACH_MARK']) {
      expect(await forbidden(call(action, { billIds: [] }, BILLER))).toBe(true)
    }
  })
})


// ── Auto shipper → Square ───────────────────────────────────────────────────

describe('Square invoicing for an auto shipper shipment', () => {
  const TOKEN = 'sandbox-token-SECRET-1'
  const PAYER = { name: 'Pat Example', email: 'pat@example.com', phone: '(847) 555-0100' }
  const VEHICLE = { year: '2018', make: 'Honda', model: 'Civic' }

  interface Recorded { method: string; path: string; body: Row | null; auth: string | null }
  let calls: Recorded[]
  let sq: { invoiceStatus: string; tenders: Row[]; failNext: string | null; failStatus: number; version: number }

  /** A small Square: customers, orders, invoices (create / publish / cancel / delete / get) and an order with tenders. */
  function fakeSquare() {
    calls = []
    sq = { invoiceStatus: 'DRAFT', tenders: [], failNext: null, failStatus: 500, version: 0 }
    const fakeFetch = async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname + (new URL(url).search || '')
      const method = String(init.method)
      const body = init.body ? (JSON.parse(String(init.body)) as Row) : null
      calls.push({ method, path, body, auth: (init.headers as Record<string, string>).Authorization ?? null })
      const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status })
      if (sq.failNext && path.startsWith(sq.failNext)) {
        sq.failNext = null
        return json(sq.failStatus, { errors: [{ code: 'INTERNAL_SERVER_ERROR', detail: `down for ${TOKEN}` }] })
      }
      if (method === 'POST' && path === '/v2/customers') return json(200, { customer: { id: 'CUST1' } })
      if (method === 'POST' && path === '/v2/orders') return json(200, { order: { id: 'ORD1' } })
      if (method === 'POST' && path === '/v2/invoices') { sq.invoiceStatus = 'DRAFT'; sq.version = 0; return json(200, { invoice: { id: 'INV1', version: 0, status: 'DRAFT', order_id: 'ORD1' } }) }
      if (method === 'POST' && path.endsWith('/publish')) { sq.invoiceStatus = 'UNPAID'; sq.version += 1; return json(200, { invoice: { id: 'INV1', version: sq.version, status: 'UNPAID', public_url: 'https://squareupsandbox.com/pay/abc' } }) }
      if (method === 'POST' && path.endsWith('/cancel')) { sq.invoiceStatus = 'CANCELED'; sq.version += 1; return json(200, { invoice: { id: 'INV1', version: sq.version, status: 'CANCELED' } }) }
      if (method === 'DELETE') return json(200, {})
      if (method === 'GET' && path.startsWith('/v2/invoices/')) return json(200, { invoice: { id: 'INV1', version: sq.version, status: sq.invoiceStatus, public_url: 'https://squareupsandbox.com/pay/abc' } })
      if (method === 'GET' && path.startsWith('/v2/orders/')) return json(200, { order: { id: 'ORD1', tenders: sq.tenders } })
      return json(404, { errors: [{ code: 'NOT_FOUND', detail: `no route ${method} ${path}` }] })
    }
    const deps = {
      getIntegrationRow: async () => table(TABLES.integration).get('SQUARE') ?? null,
      readCredentials: async () => squareCreds.value,
      fetchImpl: fakeFetch,
    }
    setSquareTransport({
      context: () => runSquareApi({ op: 'CONTEXT' }, deps),
      call: (method, path, body) => runSquareApi({ op: 'CALL', method, path, ...(body !== undefined ? { body } : {}) }, deps),
    })
  }

  function seedSquare(over: { settings?: Row; carShipping?: Row | null } = {}): void {
    seed({ customer: { invoiceChannel: 'SQUARE' }, order: { customerRateCents: 120_900, revenueCents: 120_900 } })
    table(TABLES.charge).delete('chg-2')
    table(TABLES.charge).set('chg-1', { ...table(TABLES.charge).get('chg-1'), rateCents: 120_900, amountCents: 120_900 })
    table(TABLES.shipment).set(SHIPMENT_ID, {
      ...table(TABLES.shipment).get(SHIPMENT_ID),
      pickupAppt: '2026-10-23T08:00:00.000Z',
      ...(over.carShipping === null ? {} : { carShipping: over.carShipping ?? { payer: PAYER, vehicle: VEHICLE } }),
    })
    table(TABLES.integration).set('SQUARE', { id: 'SQUARE', provider: 'SQUARE', settings: { environment: 'SANDBOX', autoShipperInvoicing: true, ...over.settings } })
    squareCreds.value = { sandboxAccessToken: TOKEN, sandboxLocationId: 'LOC-SANDBOX', productionAccessToken: 'prod-token', productionLocationId: 'LOC-PROD' }
  }
  const squareOf = () => (table(TABLES.shipment).get(SHIPMENT_ID)!.carShipping as { square?: Row }).square ?? {}

  beforeEach(() => { fakeSquare() })
  afterEach(() => { setSquareTransport(null); squareCreds.value = null })

  it('does nothing and calls no one while the switch is off', async () => {
    seedSquare({ settings: { autoShipperInvoicing: false } })
    const out = await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    expect(String(out.skipped)).toMatch(/off/i)
    expect(calls).toHaveLength(0)
  })

  it('makes the Square customer, order and a DRAFT invoice from the payer, price, pickup date and route', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /v2/customers', 'POST /v2/orders', 'POST /v2/invoices'])
    // Sandbox host, sandbox token as a bearer, never anywhere else.
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true)
    const order = calls[1].body as { order: { location_id: string; line_items: Array<Row> } }
    expect(order.order.location_id).toBe('LOC-SANDBOX')
    expect(order.order.line_items[0]).toMatchObject({ name: 'auto transport', quantity: '1', base_price_money: { amount: 120_900, currency: 'USD' } })
    expect(String(order.order.line_items[0].note)).toBe('2018 Honda Civic · Chicago, IL → Dallas, TX')
    const invoice = (calls[2].body as { invoice: Row }).invoice
    expect(invoice).toMatchObject({ invoice_number: 'S000001', delivery_method: 'EMAIL', sale_or_service_date: '2026-10-23' })
    expect(squareOf()).toMatchObject({ environment: 'SANDBOX', customerId: 'CUST1', orderId: 'ORD1', invoiceId: 'INV1', status: 'DRAFT', amountCents: 120_900, invoiceNumber: 'S000001' })
    // No BCAT invoice and nothing sent to the payer yet.
    expect(table(TABLES.invoice).size).toBe(0)
    expect(calls.some((c) => c.path.endsWith('/publish'))).toBe(false)
  })

  it('never puts carrier pay, cost or margin in anything it sends', async () => {
    seedSquare()
    table(TABLES.charge).set('chg-2', { id: 'chg-2', shipmentId: SHIPMENT_ID, loadId: LOAD_ID, side: 'CARRIER', code: 'LINEHAUL', rateCents: 90_000, count: 1, amountCents: 90_000, isRate: true, sortOrder: 1 })
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    const sent = JSON.stringify(calls.map((c) => c.body))
    expect(sent).not.toMatch(/90000|carrier|margin|costCents/i)
  })

  it('a second create changes nothing at Square (it already exists)', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    calls.length = 0
    const again = await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    expect(again.existing).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('resumes after Square fails part way, with the same ids and no second customer or order', async () => {
    seedSquare()
    sq.failNext = '/v2/invoices'
    await expect(call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })).rejects.toThrow(/Square refused/)
    // The shipment is untouched by the failure; the ids made so far were kept and the reason recorded, token redacted.
    expect(squareOf()).toMatchObject({ customerId: 'CUST1', orderId: 'ORD1' })
    expect(String(squareOf().lastError)).not.toContain(TOKEN)
    calls.length = 0
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /v2/invoices'])
    expect(squareOf()).toMatchObject({ invoiceId: 'INV1', status: 'DRAFT', lastError: null })
  })

  it('rebuilds a still-draft invoice at a new price, deleting the old draft first and using fresh idempotency keys', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    const firstKey = (calls[1].body as Row).idempotency_key
    table(TABLES.order).set(ORDER_ID, { ...table(TABLES.order).get(ORDER_ID), customerRateCents: 130_000, revenueCents: 130_000 })
    calls.length = 0
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    expect(calls[0]).toMatchObject({ method: 'DELETE' })
    const order = calls.find((c) => c.path === '/v2/orders')!
    expect((order.body as { order: { line_items: Array<{ base_price_money: { amount: number } }> } }).order.line_items[0].base_price_money.amount).toBe(130_000)
    expect(order.body!.idempotency_key).not.toBe(firstKey)
    expect(squareOf()).toMatchObject({ amountCents: 130_000, gen: 1 })
  })

  it('refuses to work on an invoice made in another environment', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    table(TABLES.integration).set('SQUARE', { id: 'SQUARE', provider: 'SQUARE', settings: { environment: 'PRODUCTION', autoShipperInvoicing: true } })
    await expect(call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })).rejects.toThrow(/SANDBOX/)
  })

  it('sends: Square publishes, and the BCAT invoice is written under the PRO with the Square link', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    expect(squareOf()).toMatchObject({ status: 'UNPAID', publicUrl: 'https://squareupsandbox.com/pay/abc', bcatInvoiceId: 'S000001' })
    const invoice = table(TABLES.invoice).get('S000001')!
    expect(invoice).toMatchObject({ number: 'S000001', status: 'ISSUED', totalCents: 120_900, balanceCents: 120_900, factored: false })
    expect(invoice.external).toMatchObject({ provider: 'SQUARE', invoiceId: 'INV1' })
    // Billed to the payer (name and e-mail), never to anything carrier-side.
    expect(invoice.billTo).toMatchObject({ name: 'Pat Example', email: 'pat@example.com' })
    expect(table(TABLES.order).get(ORDER_ID)).toMatchObject({ arStatus: 'UNPAID', invoiceId: 'S000001' })
    // Sending twice neither publishes twice nor writes a second invoice.
    calls.length = 0
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    expect(calls).toHaveLength(0)
    expect(table(TABLES.invoice).size).toBe(1)
  })

  it('waits for Delivered before sending: the draft stays a draft and nothing is published (Ryne 2026-11-28)', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    table(TABLES.shipment).set(SHIPMENT_ID, { ...table(TABLES.shipment).get(SHIPMENT_ID), status: 'IN_TRANSIT' })
    calls.length = 0
    await expect(call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })).rejects.toThrow(/Delivered/)
    expect(calls.some((c) => c.path.endsWith('/publish'))).toBe(false)
    expect(squareOf()).toMatchObject({ status: 'DRAFT' })
    table(TABLES.shipment).set(SHIPMENT_ID, { ...table(TABLES.shipment).get(SHIPMENT_ID), status: 'DELIVERED' })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    expect(squareOf()).toMatchObject({ status: 'UNPAID' })
  })

  it('records a Square payment once, however many times Square says so, and marks the invoice paid', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    sq.invoiceStatus = 'PAID'
    sq.tenders = [{ id: 'T1', payment_id: 'PAY1', created_at: '2026-10-29T15:00:00Z', amount_money: { amount: 120_900 }, type: 'CARD', card_details: { card: { card_brand: 'VISA', last_4: '4217' } } }]
    await call('SQUARE_SYNC', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SYNC', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SYNC', { shipmentId: SHIPMENT_ID, eventId: 'evt-1' })
    const payments = [...table(TABLES.arPayment).values()].filter((p) => p.kind === 'PAYMENT')
    expect(payments).toHaveLength(1)
    expect(payments[0]).toMatchObject({ method: 'CARD', amountCents: 120_900 })
    expect(String(payments[0].reference)).toContain('VISA 4217')
    expect(table(TABLES.invoice).get('S000001')).toMatchObject({ status: 'PAID', paidCents: 120_900, balanceCents: 0 })
    expect(squareOf()).toMatchObject({ status: 'PAID', lastEventId: 'evt-1' })
  })

  it('never adds a Square payment twice when the invoice was already paid here by hand: it flags it for a person instead', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    // The hand payment on Payments Received (Square's API cannot record it on the invoice, so Square still shows it open).
    await call('RECORD_PAYMENT', { customerId: CUSTOMER_ID, receivedAt: '2026-10-29', method: 'CHECK', amountCents: 120_900, applications: [{ invoiceId: 'S000001', amountCents: 120_900 }], creditApplications: [] })
    expect(table(TABLES.invoice).get('S000001')).toMatchObject({ status: 'PAID', balanceCents: 0 })
    // Later the payer pays in Square too.
    sq.invoiceStatus = 'PAID'
    sq.tenders = [{ id: 'T9', payment_id: 'PAY9', created_at: '2026-10-30T15:00:00Z', amount_money: { amount: 120_900 }, type: 'CARD', card_details: { card: { card_brand: 'VISA', last_4: '4217' } } }]
    await call('SQUARE_SYNC', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SYNC', { shipmentId: SHIPMENT_ID })
    const payments = [...table(TABLES.arPayment).values()].filter((p) => p.kind === 'PAYMENT')
    expect(payments).toHaveLength(1)
    expect(payments[0]).toMatchObject({ method: 'CHECK', amountCents: 120_900 })
    expect(table(TABLES.invoice).get('S000001')).toMatchObject({ paidCents: 120_900, balanceCents: 0 })
    expect(String(squareOf().reviewFlag)).toMatch(/already paid here/)
  })

  it('cancels a sent invoice in Square and voids the unpaid BCAT invoice with it', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_CANCEL', { shipmentId: SHIPMENT_ID, reason: 'Customer changed their mind' })
    expect(squareOf().status).toBe('CANCELED')
    expect(table(TABLES.invoice).get('S000001')).toMatchObject({ status: 'VOID' })
  })

  it('a refund in Square only raises a review flag: it never reverses a payment by itself', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    sq.invoiceStatus = 'PAID'
    sq.tenders = [{ id: 'T1', payment_id: 'PAY1', created_at: '2026-10-29T15:00:00Z', amount_money: { amount: 120_900 }, type: 'CARD' }]
    await call('SQUARE_SYNC', { shipmentId: SHIPMENT_ID })
    sq.invoiceStatus = 'REFUNDED'
    await call('SQUARE_SYNC', { shipmentId: SHIPMENT_ID })
    expect(String(squareOf().reviewFlag)).toMatch(/refund/i)
    expect([...table(TABLES.arPayment).values()].filter((p) => p.kind === 'REVERSAL')).toHaveLength(0)
    expect(table(TABLES.invoice).get('S000001')).toMatchObject({ status: 'PAID' })
  })

  it('reissues a sent invoice as <PRO>-2 after cancelling the first', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    table(TABLES.order).set(ORDER_ID, { ...table(TABLES.order).get(ORDER_ID), customerRateCents: 130_000, revenueCents: 130_000 })
    table(TABLES.charge).set('chg-1', { ...table(TABLES.charge).get('chg-1'), rateCents: 130_000, amountCents: 130_000 })
    await call('SQUARE_REISSUE', { shipmentId: SHIPMENT_ID })
    expect(squareOf()).toMatchObject({ status: 'DRAFT', invoiceNumber: 'S000001-2', amountCents: 130_000, reissue: 1 })
    expect(table(TABLES.invoice).get('S000001')).toMatchObject({ status: 'VOID' })
  })

  it('will not reissue once money has been paid', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    sq.invoiceStatus = 'PAID'
    await call('SQUARE_SYNC', { shipmentId: SHIPMENT_ID })
    await expect(call('SQUARE_REISSUE', { shipmentId: SHIPMENT_ID })).rejects.toThrow(/refund it in Square first/)
  })

  it('refuses a shipment whose customer is not on the Square channel, or that has no payer details', async () => {
    seedSquare({ carShipping: null })
    await expect(call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })).rejects.toThrow(/no auto shipper details/)
    seedSquare()
    table(TABLES.customer).set(CUSTOMER_ID, { ...table(TABLES.customer).get(CUSTOMER_ID), invoiceChannel: null })
    await expect(call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })).rejects.toThrow(/not invoiced through Square/)
  })

  it('says what to do when Square is not connected, without leaking a credential', async () => {
    seedSquare()
    squareCreds.value = null
    await expect(call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })).rejects.toThrow(/not connected for SANDBOX/)
  })

  it('lets Invoicing send and a Load Review user make the draft, but nobody without those grants', async () => {
    seedSquare()
    await expect(call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID }, DISPATCHER)).rejects.toThrow(/Forbidden/)
    await expect(call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID }, DISPATCHER)).rejects.toThrow(/Forbidden/)
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID }, BILLER)
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID }, BILLER)
    expect(squareOf().status).toBe('UNPAID')
  })

  it('edits the payer and vehicle only while the invoice is a draft', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SAVE_DETAILS', { shipmentId: SHIPMENT_ID, carShipping: { payer: { ...PAYER, email: 'new@example.com' }, vehicle: VEHICLE } })
    expect((table(TABLES.shipment).get(SHIPMENT_ID)!.carShipping as { payer: Row }).payer.email).toBe('new@example.com')
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    await expect(call('SQUARE_SAVE_DETAILS', { shipmentId: SHIPMENT_ID, carShipping: { payer: PAYER, vehicle: VEHICLE } })).rejects.toThrow(/already sent/)
  })

  it('the five-minute tick re-reads every open Square invoice and books what Square says, and calls no one while the switch is off', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    sq.invoiceStatus = 'PAID'
    sq.tenders = [{ id: 'T1', payment_id: 'PAY1', created_at: '2026-10-29T15:00:00Z', amount_money: { amount: 120_900 }, type: 'CARD', card_details: { card: { card_brand: 'VISA', last_4: '4217' } } }]
    const tick = await handler({ source: 'aws.events' } as never)
    expect(tick).toMatchObject({ skipped: true, square: { checked: 1, synced: 1, failed: 0 } })
    expect(table(TABLES.invoice).get('S000001')).toMatchObject({ status: 'PAID', paidCents: 120_900 })
    // A paid invoice is no longer open, so the next tick has nothing to ask Square.
    calls.length = 0
    expect(await handler({ source: 'aws.events' } as never)).toMatchObject({ square: { checked: 0 } })
    expect(calls).toHaveLength(0)

    seedSquare({ settings: { autoShipperInvoicing: false } })
    calls.length = 0
    expect(await handler({ source: 'aws.events' } as never)).toMatchObject({ square: { skipped: 'Square invoicing is off' } })
    expect(calls).toHaveLength(0)
  })

  it('one invoice that Square cannot answer for does not stop the tick', async () => {
    seedSquare()
    await call('SQUARE_CREATE_INVOICE', { shipmentId: SHIPMENT_ID })
    await call('SQUARE_SEND_INVOICE', { shipmentId: SHIPMENT_ID })
    sq.failNext = '/v2/invoices/INV1'
    const tick = await handler({ source: 'aws.events' } as never)
    expect(tick).toMatchObject({ square: { checked: 1, synced: 0, failed: 1 } })
    expect(table(TABLES.invoice).get('S000001')).toMatchObject({ status: 'ISSUED' })
  })

  it('the standard invoice template still refuses a Square shipment', async () => {
    seedSquare()
    table(TABLES.shipment).set(SHIPMENT_ID, { ...table(TABLES.shipment).get(SHIPMENT_ID), revDivision: 'CAR_SHIPPING' })
    await expect(call('GENERATE_INVOICE', { orderId: ORDER_ID })).rejects.toThrow(/Invoiced in Square/)
  })
})
