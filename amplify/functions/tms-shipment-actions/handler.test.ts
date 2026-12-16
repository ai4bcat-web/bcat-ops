/**
 * tms-shipment-actions handler tests.
 *
 * The DynamoDB mock is a small in-memory engine rather than a list of scripted
 * responses: this router's whole job is keeping five tables agreeing with each
 * other inside one transaction, and a test that only asserts "a Put was sent"
 * cannot tell a correct transaction from a wrong one. The engine implements
 * exactly what the handler emits — GetItem, Query on a GSI, BatchGetItem,
 * UpdateItem with ADD, and TransactWriteItems with the conditions it writes.
 */
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
// The rule the public offer page shows a carrier, used here to answer a link the
// way a carrier would rather than by hard-coding the number we hope is on it.
import { ourOfferCents } from '../../../src/lib/quotes'

type Row = Record<string, unknown>

// ── Cognito mock ─────────────────────────────────────────────────────────────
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

// ── DynamoDB mock ────────────────────────────────────────────────────────────
const TABLES = {
  shipment: 'Shipment-test',
  order: 'Order-test',
  carrier: 'LoadCarrier-test',
  financials: 'LoadFinancials-test',
  charge: 'LoadCharge-test',
  load: 'Load-test',
  customer: 'Customer-test',
  settings: 'TmsSettings-test',
  audit: 'AuditLog-test',
  carrierDirectory: 'Carrier-test',
  carrierDoc: 'CarrierDocument-test',
  carrierBill: 'CarrierBill-test',
  carrierPaymentMethod: 'CarrierPaymentMethod-test',
  driver: 'Driver-test',
  checkCall: 'LoadCheckCall-test',
  trackingLink: 'TrackingLink-test',
  shipmentDocument: 'ShipmentDocument-test',
  driverSubmission: 'DriverSubmission-test',
  driverSubmissionDoc: 'DriverSubmissionDoc-test',
  quote: 'Quote-test',
  laneSample: 'LaneRateSample-test',
  carrierContact: 'CarrierContact-test',
  division: 'Division-test',
  notice: 'ShipmentNotice-test',
  proClaim: 'ProClaim-test',
  posting: 'ShipmentPosting-test',
  message: 'ShipmentMessage-test',
  intakeLoad: 'IntakeLoad-test',
  boxTrip: 'BoxTruckTrip-test',
  invoice: 'Invoice-test',
}

const store = vi.hoisted(() => {
  process.env.SHIPMENT_TABLE_NAME = 'Shipment-test'
  process.env.ORDER_TABLE_NAME = 'Order-test'
  process.env.LOAD_CARRIER_TABLE_NAME = 'LoadCarrier-test'
  process.env.LOAD_FINANCIALS_TABLE_NAME = 'LoadFinancials-test'
  process.env.LOAD_CHARGE_TABLE_NAME = 'LoadCharge-test'
  process.env.LOAD_TABLE_NAME = 'Load-test'
  process.env.CUSTOMER_TABLE_NAME = 'Customer-test'
  process.env.INTEGRATION_TABLE_NAME = 'Integration-test'
  process.env.SETTINGS_TABLE_NAME = 'TmsSettings-test'
  process.env.AUDIT_LOG_TABLE_NAME = 'AuditLog-test'
  process.env.DRIVER_TABLE_NAME = 'Driver-test'
  process.env.CARRIER_TABLE_NAME = 'Carrier-test'
  process.env.CARRIER_DOCUMENT_TABLE_NAME = 'CarrierDocument-test'
  process.env.CARRIER_BILL_TABLE_NAME = 'CarrierBill-test'
  process.env.CARRIER_PAYMENT_METHOD_TABLE_NAME = 'CarrierPaymentMethod-test'
  process.env.LOAD_CHECK_CALL_TABLE_NAME = 'LoadCheckCall-test'
  process.env.TRACKING_LINK_TABLE_NAME = 'TrackingLink-test'
  process.env.SHIPMENT_DOCUMENT_TABLE_NAME = 'ShipmentDocument-test'
  process.env.DRIVER_SUBMISSION_TABLE_NAME = 'DriverSubmission-test'
  process.env.DRIVER_SUBMISSION_DOC_TABLE_NAME = 'DriverSubmissionDoc-test'
  process.env.QUOTE_TABLE_NAME = 'Quote-test'
  process.env.LANE_RATE_SAMPLE_TABLE_NAME = 'LaneRateSample-test'
  process.env.CARRIER_CONTACT_TABLE_NAME = 'CarrierContact-test'
  process.env.DIVISION_TABLE_NAME = 'Division-test'
  process.env.SHIPMENT_NOTICE_TABLE_NAME = 'ShipmentNotice-test'
  process.env.PRO_CLAIM_TABLE_NAME = 'ProClaim-test'
  process.env.BUCKET_NAME = 'bcat-test-bucket'
  process.env.SHIPMENT_MESSAGE_TABLE_NAME = 'ShipmentMessage-test'
  process.env.INTAKE_LOAD_TABLE_NAME = 'IntakeLoad-test'
  process.env.SHIPMENT_POSTING_TABLE_NAME = 'ShipmentPosting-test'
  process.env.BCAT_DEV_STACK = 'true'
  process.env.USER_PROFILE_TABLE_NAME = 'UserProfile-test'
  process.env.ALJEX_CODE_MAP_TABLE_NAME = 'AljexCodeMap-test'
  process.env.PORTAL_ORIGIN = 'https://portal.test'
  process.env.BOX_TRUCK_TRIP_TABLE_NAME = 'BoxTruckTrip-test'
  process.env.INVOICE_TABLE_NAME = 'Invoice-test'
  process.env.AMPLIFY_DATA_DEFAULT_NAME = 'amplifyData'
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
 * The GSI hash keys of every table this router writes (`amplify/data/resource.ts`).
 *
 * DynamoDB refuses an item that carries a NULL on one of these — `Type mismatch
 * for Index Key …` — and refuses it only in production, where the indexes exist.
 * A Map does not, which is how a revert that SET `loadId: null` passed its test and
 * then stranded a quote at WON on dev. The engine enforces it here instead.
 */
const INDEX_HASH_KEYS: Record<string, readonly string[]> = {
  [TABLES.shipment]: ['number', 'status', 'customerId', 'pickupMonth'],
  [TABLES.order]: ['shipmentId', 'customerId', 'arStatus'],
  [TABLES.load]: ['customerId', 'shipmentId', 'status', 'checkCallOpen'],
  [TABLES.carrier]: ['loadId', 'shipmentId', 'carrierId', 'apOpen'],
  [TABLES.checkCall]: ['loadId', 'shipmentId', 'incidentOpen'],
  [TABLES.notice]: ['shipmentId', 'loadId'],
  [TABLES.shipmentDocument]: ['shipmentId', 'reviewStatus'],
  [TABLES.carrierDirectory]: ['normalizedName', 'status', 'mcNumber', 'dotNumber'],
  [TABLES.carrierContact]: ['carrierId'],
  [TABLES.carrierDoc]: ['carrierId'],
  [TABLES.quote]: ['customerId', 'loadId', 'quoteOpen', 'quoteMonth', 'linkToken'],
  [TABLES.laneSample]: ['laneKey', 'laneKey3'],
}

/** DynamoDB's own refusal, in its own words, before the item reaches the table. */
function assertIndexKeys(tableName: string, item: Row): void {
  for (const key of INDEX_HASH_KEYS[tableName] ?? []) {
    if (key in item && item[key] === null) {
      throw new Error(`ValidationException: Type mismatch for Index Key ${key} Expected: S Actual: NULL`)
    }
  }
}

class ConditionalCheckFailed extends Error {
  constructor(message: string) {
    super(`ConditionalCheckFailedException: ${message}`)
  }
}

/**
 * DynamoDB reports WHICH item of a transaction was refused, in `CancellationReasons`
 * positionally. The handler reads that to turn a conditional put into the sentence
 * the rule means — "PRO 14589 has already been issued" rather than "reload and try
 * again" — so the mock has to report it the same way or the test cannot tell the two
 * refusals apart.
 */
class TransactionCanceled extends Error {
  CancellationReasons: { Code: string }[]
  constructor(message: string, reasons: { Code: string }[]) {
    super(`TransactionCanceledException: ${message}`)
    this.CancellationReasons = reasons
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

/** Split `SET … ADD … REMOVE …` into its clauses, in whatever order they came. */
function updateClauses(expression: string): Record<string, string> {
  const clauses: Record<string, string> = {}
  for (const part of expression.split(/\s+(?=SET\s|ADD\s|REMOVE\s)/)) {
    const m = /^(SET|ADD|REMOVE)\s+(.*)$/s.exec(part.trim())
    if (m) clauses[m[1]] = m[2]
  }
  return clauses
}

/**
 * One term of a condition expression, against the row as it stands.
 *
 * A `#name` resolves through ExpressionAttributeNames, a `:token` through the
 * values, and a bare word is the attribute itself — which is how
 * `attribute_not_exists(id)` and step H's `#casStatus IN (…)` both read.
 */
function termHolds(term: string, existing: Row | null, values: Row, names: Record<string, string>): boolean {
  const read = (token: string): unknown =>
    token.startsWith(':') ? values[token] : existing?.[token.startsWith('#') ? names[token] : token]

  const grouped = groupHolds(term, existing, values, names)
  if (grouped !== null) return grouped
  // `attribute_type(x, :nullType)`: the only type this engine is asked about is a stored NULL.
  const typed = /^attribute_type\(([#\w]+),\s*:nullType\)$/.exec(term)
  if (typed) return read(typed[1]) === null

  const exists = /^attribute_(not_)?exists\(([#\w]+)\)$/.exec(term)
  if (exists) {
    const present = read(exists[2]) != null
    return exists[1] ? !present : present
  }
  const inList = /^([#\w]+)\s+IN\s+\(([^)]*)\)$/.exec(term)
  if (inList) {
    const actual = read(inList[1])
    return inList[2].split(',').some((token) => read(token.trim()) === actual)
  }
  const compare = /^([#\w]+)\s*(<>|<=|>=|=|<|>)\s*([:#\w]+)$/.exec(term)
  if (compare) {
    const left = read(compare[1])
    const right = read(compare[3])
    switch (compare[2]) {
      case '=': return left === right
      case '<>': return left !== right
      case '<': return String(left ?? '') < String(right ?? '')
      case '>': return String(left ?? '') > String(right ?? '')
      case '<=': return String(left ?? '') <= String(right ?? '')
      default: return String(left ?? '') >= String(right ?? '')
    }
  }
  // A condition the engine cannot read is a test that cannot tell a guarded write
  // from an unguarded one. Fail loudly rather than wave it through.
  throw new Error(`Unhandled condition term: ${term}`)
}

/** The AND-joined terms of a condition, with the `updatedAt` CAS read whole. */
function conditionHolds(
  expression: string | undefined,
  existing: Row | null,
  values: Row,
  names: Record<string, string>,
): boolean {
  if (!expression) return true
  if (expression.includes('casExpectedUpdatedAt')) {
    return String(values[':casExpectedUpdatedAt'] ?? '') === String(existing?.updatedAt ?? '')
  }
  return expression.split(' AND ').every((term) => termHolds(term.trim(), existing, values, names))
}

/** A parenthesised `(a OR b OR attribute_type(x, :nullType))` group, true when any alternative holds. */
function groupHolds(term: string, existing: Row | null, values: Row, names: Record<string, string>): boolean | null {
  const inner = /^\((.*)\)$/.exec(term)
  if (!inner) return null
  return inner[1].split(' OR ').some((alt) => termHolds(alt.trim(), existing, values, names))
}

/** Apply the `SET #a = :a, …`, `ADD counter :one` and `REMOVE #a, #b` shapes. */
function applyUpdate(spec: UpdateSpec): Row {
  const t = table(spec.TableName)
  const key = unmarshall(spec.Key as never) as { id: string }
  const existing = t.get(key.id) ?? null
  const values = spec.ExpressionAttributeValues
    ? (unmarshall(spec.ExpressionAttributeValues as never) as Row)
    : {}
  const names = spec.ExpressionAttributeNames ?? {}
  const resolve = (token: string): string => (token.startsWith('#') ? names[token] : token)

  if (!conditionHolds(spec.ConditionExpression, existing, values, names)) {
    throw new ConditionalCheckFailed(`${spec.ConditionExpression} on ${spec.TableName}/${key.id}`)
  }

  const next: Row = { ...(existing ?? { id: key.id }) }
  const clauses = updateClauses(spec.UpdateExpression)
  const addMatch = clauses.ADD ? /^(\w+)\s+(:\w+)/.exec(clauses.ADD) : null
  if (addMatch) {
    const field = addMatch[1]
    const delta = Number(values[addMatch[2]] ?? 0)
    next[field] = Number(next[field] ?? 0) + delta
  }
  if (clauses.SET) {
    for (const assignment of clauses.SET.split(/,\s*/)) {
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
    for (const token of clauses.REMOVE.split(/,\s*/)) {
      delete next[resolve(token.trim())]
    }
  }
  assertIndexKeys(spec.TableName, next)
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

// ── S3 / SES mocks — generated PDFs, uploaded documents and the rate con email ──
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
  return { S3Client, PutObjectCommand: make('PutObject'), HeadObjectCommand: make('Head'), GetObjectCommand: make('GetObject') }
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

// ── Amplify data client mock — Load writes land in the same store ────────────
const loadCreate = vi.hoisted(() => vi.fn())
const loadUpdate = vi.hoisted(() => vi.fn())

vi.mock('aws-amplify', () => ({ Amplify: { configure: vi.fn() } }))
vi.mock('aws-amplify/data', () => ({
  generateClient: vi.fn(() => ({ models: { Load: { create: loadCreate, update: loadUpdate } } })),
}))
vi.mock('@aws-amplify/backend-function/runtime', () => ({
  getAmplifyDataClientConfig: vi.fn(async () => ({
    resourceConfig: { API: { GraphQL: { endpoint: 'http://localhost', region: 'us-east-1', defaultAuthMode: 'iam', modelIntrospection: {} } } },
    libraryOptions: {},
  })),
}))

// The auto shipper's Square door reads the stored Square credentials; the tests hand them over directly (null = nothing stored, as before).
const squareCreds = vi.hoisted(() => ({ value: null as Record<string, string> | null }))
vi.mock('../_shared/integrationSecrets', () => ({ readPageCredentials: vi.fn(async () => squareCreds.value) }))

import { handler } from './handler'

// ── Engine wiring ────────────────────────────────────────────────────────────

interface MockCommand {
  __type: string
  input: Record<string, unknown>
}

function runCommand(cmd: MockCommand): unknown {
  const input = cmd.input
  switch (cmd.__type) {
    case 'Get': {
      // `Division` is identified by `key`, every other model here by `id`; a GetItem
      // that keys a division on `id` is a schema mismatch the real table refuses.
      const key = unmarshall(input.Key as never) as { id?: string; key?: string }
      const item = table(String(input.TableName)).get(String(key.id ?? key.key))
      return { Item: item ? marshall(item, { removeUndefinedValues: true }) : undefined }
    }
    case 'BatchGet': {
      const requests = input.RequestItems as Record<string, { Keys: Record<string, unknown>[] }>
      const Responses: Record<string, unknown[]> = {}
      for (const [name, req] of Object.entries(requests)) {
        Responses[name] = req.Keys
          .map((k) => table(name).get(String((unmarshall(k as never) as { id: string }).id)))
          .filter((i): i is Row => !!i)
          .map((i) => marshall(i, { removeUndefinedValues: true }))
      }
      return { Responses, UnprocessedKeys: {} }
    }
    case 'Query': {
      const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>
      const values = unmarshall(input.ExpressionAttributeValues as never) as Row
      const cond = String(input.KeyConditionExpression)
      const field = names[cond.split(' ')[0]] ?? cond.split(' ')[0]
      const wanted = values[':v']
      const items = [...table(String(input.TableName)).values()].filter((i) => i[field] === wanted)
      return { Items: items.map((i) => marshall(i, { removeUndefinedValues: true })) }
    }
    case 'Put': {
      const item = unmarshall(input.Item as never) as Row
      const t = table(String(input.TableName))
      if (input.ConditionExpression === 'attribute_not_exists(id)' && t.has(String(item.id))) {
        throw new ConditionalCheckFailed(`${String(input.TableName)}/${String(item.id)} already exists`)
      }
      assertIndexKeys(String(input.TableName), item)
      t.set(String(item.id), item)
      return {}
    }
    case 'Update':
      return { Attributes: marshall(applyUpdate(input as unknown as UpdateSpec), { removeUndefinedValues: true }) }
    case 'Scan': {
      const scan = input as { Segment?: number; TotalSegments?: number; ProjectionExpression?: string; ExpressionAttributeNames?: Record<string, string> }
      let items = [...table(String(input.TableName)).values()]
      // Segments partition the table: every row lands in exactly one.
      if (scan.TotalSegments) items = items.filter((_, i) => i % scan.TotalSegments! === scan.Segment)
      if (scan.ProjectionExpression) {
        const keep = scan.ProjectionExpression.split(',').map((p) => p.trim()).map((p) => scan.ExpressionAttributeNames?.[p] ?? p)
        items = items.map((row) => Object.fromEntries(keep.filter((k) => k in row).map((k) => [k, row[k]])))
      }
      return { Items: items.map((i) => marshall(i, { removeUndefinedValues: true })) }
    }
    case 'Transact': {
      const items = input.TransactItems as Record<string, Record<string, unknown>>[]
      // All-or-nothing: stage against a copy of every touched table, then commit.
      const snapshot = new Map<string, Map<string, Row>>()
      for (const [name, t] of store) snapshot.set(name, new Map(t))
      let failedAt = -1
      try {
        for (const [index, entry] of items.entries()) {
          failedAt = index
          if (entry.Put) {
            const put = entry.Put as { TableName: string; Item: Record<string, unknown>; ConditionExpression?: string }
            const item = unmarshall(put.Item as never) as Row
            const t = table(put.TableName)
            if (put.ConditionExpression === 'attribute_not_exists(id)' && t.has(String(item.id))) {
              throw new ConditionalCheckFailed(`${put.TableName}/${String(item.id)} already exists`)
            }
            assertIndexKeys(put.TableName, item)
            t.set(String(item.id), item)
          } else if (entry.Update) {
            applyUpdate(entry.Update as unknown as UpdateSpec)
          } else if (entry.Delete) {
            const del = entry.Delete as { TableName: string; Key: Record<string, unknown> }
            table(del.TableName).delete(String((unmarshall(del.Key as never) as { id: string }).id))
          } else if (entry.ConditionCheck) {
            // Guards a row the transaction does not write; the whole thing is
            // refused when that row no longer matches.
            const check = entry.ConditionCheck as {
              TableName: string
              Key: Record<string, unknown>
              ConditionExpression: string
              ExpressionAttributeValues?: Record<string, unknown>
            }
            const key = unmarshall(check.Key as never) as { id: string }
            const id = String(key.id)
            const values = check.ExpressionAttributeValues
              ? (unmarshall(check.ExpressionAttributeValues as never) as Row)
              : {}
            if (check.ConditionExpression.includes('casExpectedUpdatedAt')) {
              const actual = table(check.TableName).get(id)?.updatedAt ?? ''
              if (String(values[':casExpectedUpdatedAt'] ?? '') !== String(actual ?? '')) {
                throw new ConditionalCheckFailed(`CAS on ${check.TableName}/${id}`)
              }
            }
          }
        }
      } catch (err) {
        store.clear()
        for (const [name, t] of snapshot) store.set(name, t)
        const conditional = err instanceof ConditionalCheckFailed
        throw new TransactionCanceled(
          err instanceof Error ? err.message : String(err),
          items.map((_, i) => ({
            Code: i === failedAt && conditional ? 'ConditionalCheckFailed' : 'None',
          })),
        )
      }
      return {}
    }
    default:
      throw new Error(`Unhandled command: ${cmd.__type}`)
  }
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

const DISPATCHER = {
  sub: 'sub-dispatch',
  username: 'dispatch',
  claims: { email: 'dispatch@bcatcorp.com', 'cognito:groups': ['page-loads'] },
}
const ADMIN = {
  sub: 'sub-admin',
  username: 'admin',
  claims: { email: 'admin@bcatcorp.com', 'cognito:groups': ['ADMIN'] },
}
const OUTSIDER = {
  sub: 'sub-out',
  username: 'out',
  claims: { email: 'driveradmin@bcatcorp.com', 'cognito:groups': ['page-drivers'] },
}
/** Step R. The BROKERAGE section's key: every TMS page and void (Ryne 2026-11-18), no settings. */
const TMS_USER = {
  sub: 'sub-tms',
  username: 'tmsuser',
  claims: { email: 'broker@bcatcorp.com', 'cognito:groups': ['page-tms'] },
}
/** Ryne. No groups at all — the owner is recognised by e-mail, as the Lambda does. */
const OWNER = {
  sub: 'sub-owner',
  username: 'ryne',
  claims: { email: 'ryne@bcatcorp.com', 'cognito:groups': [] },
}

function call(action: string, input: Row, identity: unknown = DISPATCHER): Promise<Row> {
  return handler({ arguments: { action, input: JSON.stringify(input) }, identity } as never)
}

function seedSettings(extra: Row = {}): void {
  table(TABLES.settings).set('default', {
    id: 'default',
    shipmentPrefix: 'S',
    nextShipmentNumber: 0,
    marginFloorBps: 1500,
    chargeCodes: [
      { code: 'LINEHAUL', label: 'Linehaul', calculatedBy: 'FLAT' },
      { code: 'FSC', label: 'Fuel surcharge', calculatedBy: 'PERCENT' },
      { code: 'DETENTION', label: 'Detention', calculatedBy: 'FLAT' },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  })
}

function seedCustomer(extra: Row = {}): Row {
  const customer: Row = {
    id: 'cus-1',
    name: 'BATORY FOODS',
    status: 'ACTIVE',
    active: true,
    // A strict save asks for a billing method (src/lib/factorReadyAtCreate); MANUAL needs no MC.
    billingMethod: 'MANUAL',
    // Ryne 2026-11-16: every customer needs an AP e-mail before Load Review lets a load go.
    apEmail: 'ap@batory.test',
    creditLimitCents: 10_000_00,
    defaultCharges: [{ code: 'LINEHAUL', amountCents: 250_000 }],
    pricingDefaults: { mode: 'MARGIN', defaultBps: 2000 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
  table(TABLES.customer).set(String(customer.id), customer)
  return customer
}

const PICKUP = {
  id: 'stp-pu',
  type: 'pickup',
  name: 'OAKLEY CHICAGO',
  city: 'CHICAGO, IL',
  appt: '2026-03-02T13:00:00.000Z',
  sequence: 0,
  address: { zip: '60601' },
}
const DELIVERY = {
  id: 'stp-de',
  type: 'delivery',
  name: 'KANSAS CITY DC',
  city: 'KANSAS CITY, MO',
  appt: '2026-03-03T13:00:00.000Z',
  sequence: 1,
  address: { zip: '64101' },
}

const TEST_PO_REF = { code: 'PO', label: 'PO', value: 'PO-TEST-1', level: 'ORDER', stopId: null, visibility: 'CUSTOMER' }

/** Create a draft and save the standard one-pickup/one-delivery order onto it. */
async function createDraft(identity: unknown = DISPATCHER): Promise<{ shipmentId: string; loadId: string; orderId: string }> {
  const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' }, identity)) as {
    shipment: Row
    orders: Row[]
    loads: Row[]
  }
  // The customer's PO, which a strict save needs to be factor-ready (src/lib/factorReadyAtCreate).
  const orderId = String(bundle.orders[0].id)
  table(TABLES.order).set(orderId, { ...table(TABLES.order).get(orderId)!, references: [TEST_PO_REF] })
  return {
    shipmentId: String(bundle.shipment.id),
    orderId: String(bundle.orders[0].id),
    loadId: String(bundle.loads[0].id),
  }
}

async function saveForm(shipmentId: string, overrides: Row = {}): Promise<Row> {
  const shipment = table(TABLES.shipment).get(shipmentId)!
  return call('SAVE_ORDER_FORM', {
    shipmentId,
    expectedUpdatedAt: shipment.updatedAt,
    order: { equipmentType: "53' VAN", references: [TEST_PO_REF] },
    stops: [PICKUP, DELIVERY],
    ...overrides,
  })
}

/**
 * What is actually in the bucket, so a COMMIT_DOCUMENT that HEADs an object sees
 * what the browser's PUT put there — a commit before the upload lands, or one
 * that lies about the size, is the behaviour under test.
 */
interface S3Head {
  ContentLength: number
  ContentType: string
  /** What a PutObject stored, so a GetObject can read the same bytes back. */
  Bytes?: Uint8Array
}
const s3Objects = new Map<string, S3Head>()

/** Stand in for the browser's presigned PUT. */
function putS3Object(key: string, head: S3Head): void {
  s3Objects.set(key, head)
}

function runS3Command(cmd: MockCommand): unknown {
  const key = String(cmd.input.Key)
  if (cmd.__type === 'PutObject') {
    const body = cmd.input.Body as Uint8Array | undefined
    s3Objects.set(key, {
      ContentLength: body ? body.length : 0,
      ContentType: String(cmd.input.ContentType ?? ''),
      Bytes: body,
    })
    return {}
  }
  if (cmd.__type === 'GetObject') {
    const stored = s3Objects.get(key)?.Bytes
    if (!stored) throw new Error(`NoSuchKey: ${key}`)
    return { Body: { transformToByteArray: async () => stored } }
  }
  if (cmd.__type === 'Head') {
    const head = s3Objects.get(key)
    if (!head) {
      const err = new Error(`NotFound: ${key}`)
      err.name = 'NotFound'
      throw err
    }
    return head
  }
  return {}
}

beforeEach(() => {
  // Handlers narrate on the console (and fixtures trip the logged failure paths); keep it out of the run output.
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  // The fixtures are dated early March 2026. Step W's pay lock closes any delivery week that
  // has passed, so the suite's "today" is pinned inside the fixtures' own week. Only Date is
  // faked: timers and promises stay real.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-03-07T23:00:00.000Z'))
  store.clear()
  send.mockReset()
  cognitoSend.mockReset()
  loadCreate.mockReset()
  loadUpdate.mockReset()
  s3Send.mockReset()
  sesSend.mockReset()
  getSignedUrl.mockReset()
  s3Objects.clear()
  s3Send.mockImplementation(async (cmd: MockCommand) => runS3Command(cmd))
  sesSend.mockResolvedValue({ MessageId: 'msg-1' })
  getSignedUrl.mockResolvedValue('https://signed.example/upload')

  send.mockImplementation(async (cmd: MockCommand) => runCommand(cmd))
  loadCreate.mockImplementation(async (input: Row) => {
    const now = new Date().toISOString()
    const item = { ...input, createdAt: now, updatedAt: now }
    table(TABLES.load).set(String(input.id), item)
    return { data: { id: input.id } }
  })
  loadUpdate.mockImplementation(async (input: Row, options?: { condition?: { updatedAt?: { eq?: string } } }) => {
    const existing = table(TABLES.load).get(String(input.id))
    if (!existing) return { data: null, errors: [{ message: 'not found' }] }
    const expected = options?.condition?.updatedAt?.eq
    if (expected != null && existing.updatedAt !== expected) {
      return { data: null, errors: [{ message: 'ConditionalCheckFailedException' }] }
    }
    const next = { ...existing, ...input, updatedAt: new Date().toISOString() }
    table(TABLES.load).set(String(input.id), next)
    return { data: { id: input.id } }
  })

  seedSettings()
  seedCustomer()
  // Step W: ASSIGN_ASSET reads the roster, so the two drivers most tests book exist.
  seedDriver('drv-1', { name: 'Driver One', phone: '555-0001' })
  seedDriver('drv-2', { name: 'Driver Two', phone: '555-0002' })
})

// ── Authorization ────────────────────────────────────────────────────────────

describe('authorization', () => {
  it('refuses a caller with neither ADMIN nor page-loads', async () => {
    await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1' }, OUTSIDER)).rejects.toThrow(/page-loads/)
  })

  it('refuses a request with no identity at all', async () => {
    await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1' }, null)).rejects.toThrow(/Unauthorized/)
  })
})

describe('intake authorization', () => {
  const REVIEWER = {
    sub: 'sub-rev',
    username: 'rev',
    claims: { email: 'reviewer@bcatcorp.com', 'cognito:groups': ['page-intakeReview'] },
  }
  const actions = ['INTAKE_SAVE_DRAFT', 'INTAKE_MOVE_TO_ACTIVE', 'INTAKE_DISMISS', 'INTAKE_DISMISS_BUILT']

  it.each(actions)('lets the owner, an ADMIN and the intake reviewer reach %s', async (action) => {
    for (const who of [OWNER, ADMIN, REVIEWER]) {
      // Past authorization the row does not exist: that is the proof the call got in.
      await expect(call(action, { intakeId: 'il:none', expectedVersion: 1, reason: 'x' }, who)).rejects.toThrow(
        /Intake load not found/,
      )
    }
  })

  it('INTAKE_DELETE is owner/ADMIN only: the intake reviewer is refused', async () => {
    const reviewer = { sub: 'sub-rev', username: 'rev', claims: { email: 'reviewer@bcatcorp.com', 'cognito:groups': ['page-intakeReview'] } }
    await expect(call('INTAKE_DELETE', { intakeId: 'il:none', expectedVersion: 1 }, reviewer)).rejects.toThrow('Forbidden: INTAKE_DELETE requires owner or ADMIN')
    for (const who of [OWNER, ADMIN]) await expect(call('INTAKE_DELETE', { intakeId: 'il:none', expectedVersion: 1 }, who)).rejects.toThrow(/Intake load not found/)
  })

  it.each(actions)('refuses page-tms, page-loads, page-quotes and no grant for %s', async (action) => {
    const loads = { sub: 's', username: 'l', claims: { email: 'l@bcatcorp.com', 'cognito:groups': ['page-loads'] } }
    const none = { sub: 's2', username: 'n', claims: { email: 'n@bcatcorp.com', 'cognito:groups': [] } }
    for (const who of [TMS_USER, loads, QUOTER, DISPATCHER, none]) {
      await expect(call(action, { intakeId: 'il:none', expectedVersion: 1, reason: 'x' }, who)).rejects.toThrow(
        `Forbidden: ${action} requires owner, ADMIN, or page-intakeReview`,
      )
    }
  })
})

describe('INTAKE_CLEAR authorization', () => {
  // Ryne 2026-11-23: "no option for my team to clear a shipment". Anyone who works the Build tab can clear a load off Intake.
  it('lets owner, ADMIN, the intake reviewer and anyone who can build shipments reach it, and refuses a caller with no grant', async () => {
    const loads = { sub: 's', username: 'l', claims: { email: 'l@bcatcorp.com', 'cognito:groups': ['page-loads'] } }
    const reviewer = { sub: 'sub-rev', username: 'rev', claims: { email: 'reviewer@bcatcorp.com', 'cognito:groups': ['page-intakeReview'] } }
    const none = { sub: 's2', username: 'n', claims: { email: 'n@bcatcorp.com', 'cognito:groups': [] } }
    const input = { intakeId: 'il:none', expectedVersion: 1, reasonCode: 'DUPLICATE' }
    for (const who of [OWNER, ADMIN, reviewer, TMS_USER, loads]) {
      await expect(call('INTAKE_CLEAR', input, who)).rejects.toThrow(/Intake load not found/)
    }
    for (const who of [none, QUOTER]) {
      await expect(call('INTAKE_CLEAR', input, who)).rejects.toThrow(/Forbidden: INTAKE_CLEAR requires owner, ADMIN/)
    }
  })
})

describe('INTAKE_LINK_SHIPMENT authorization', () => {
  // Whoever builds a shipment from an intake load can link it: the link ends the build. (Regression: page-tms builders
  // were refused, so a built load stayed in the intake queue.)
  it('lets anyone who can build shipments reach it, and refuses a caller with no grant', async () => {
    const loads = { sub: 's', username: 'l', claims: { email: 'l@bcatcorp.com', 'cognito:groups': ['page-loads'] } }
    const none = { sub: 's2', username: 'n', claims: { email: 'n@bcatcorp.com', 'cognito:groups': [] } }
    for (const who of [OWNER, ADMIN, TMS_USER, loads]) {
      await expect(call('INTAKE_LINK_SHIPMENT', { intakeId: 'il:none', shipmentId: 'shp-x' }, who)).rejects.toThrow(/Intake load not found/)
    }
    await expect(call('INTAKE_LINK_SHIPMENT', { intakeId: 'il:none', shipmentId: 'shp-x' }, none)).rejects.toThrow(/Forbidden: INTAKE_LINK_SHIPMENT/)
  })
})

// ── CREATE_SHIPMENT ──────────────────────────────────────────────────────────

describe('CREATE_SHIPMENT', () => {
  it('builds the shipment, order, financials, default charges and leg 1', async () => {
    const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as {
      shipment: Row
      orders: Row[]
      loads: Row[]
      charges: Row[]
      financials: Row[]
    }

    expect(bundle.shipment.number).toBe('S000001')
    expect(bundle.shipment.status).toBe('DRAFT')
    expect(bundle.shipment.source).toBe('MANUAL')
    expect(bundle.orders).toHaveLength(1)
    expect(bundle.orders[0].arStatus).toBe('DOCS_NEEDED')
    expect(bundle.loads).toHaveLength(1)
    expect(bundle.loads[0].leg).toBe(1)
    expect(bundle.loads[0].status).toBe('SOURCING')
    expect(bundle.loads[0].loadNumber).toBe('S000001-1')
    expect(bundle.loads[0].assignmentType).toBe('NEED_TO_COVER')
    // The customer's default LINEHAUL became a CUSTOMER line and the revenue mirror.
    expect(bundle.charges).toHaveLength(1)
    expect(bundle.charges[0]).toMatchObject({ side: 'CUSTOMER', code: 'LINEHAUL', amountCents: 250_000, isRate: true })
    expect(bundle.financials[0]).toMatchObject({ revenueCents: 250_000, customerRateCents: 250_000, costCents: 0 })
  })

  it('takes the next number atomically, so two drafts never collide', async () => {
    await call('CREATE_SHIPMENT', { customerId: 'cus-1' })
    const second = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { shipment: Row }
    expect(second.shipment.number).toBe('S000002')
  })

  it('refuses a customer that is not ACTIVE', async () => {
    seedCustomer({ status: 'PENDING' })
    await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1' })).rejects.toThrow(/not an active customer/)
  })

  it('refuses a free-credit customer with no approved limit', async () => {
    seedCustomer({ freeCreditRequired: true, creditLimitCents: null })
    await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1' })).rejects.toThrow(/credit limit/)
  })

  it('takes the mode from the customer default before the org default', async () => {
    seedSettings({ defaultMode: 'LTL' })
    seedCustomer({ quotingDefaults: { defaultMode: 'DRAYAGE' } })
    const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { shipment: Row }
    expect(bundle.shipment.mode).toBe('DRAYAGE')
  })

  describe('auto shipper (invoiced through Square)', () => {
    const details = {
      payer: { name: 'Pat Example', email: 'pat@example.com', phone: '(847) 555-0100' },
      vehicle: { year: '2018', make: 'Honda', model: 'Civic' },
    }

    it('records the payer and vehicle on a customer switched to the Square channel', async () => {
      seedCustomer({ invoiceChannel: 'SQUARE' })
      const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1', carShipping: details, load: { rateCents: 120_900 } })) as { shipment: Row }
      expect(bundle.shipment.carShipping).toMatchObject({ payer: { name: 'Pat Example', email: 'pat@example.com' }, vehicle: { make: 'Honda' } })
      // The audit says the details were recorded, never what they were.
      const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'CREATE_SHIPMENT')
      expect(String(audit?.changes)).not.toContain('pat@example.com')
    })

    it('refuses the details for a customer that is not on the Square channel', async () => {
      await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1', carShipping: details, load: { rateCents: 120_900 } }))
        .rejects.toThrow(/invoiced through Square/)
    })

    it('refuses incomplete details and a missing price', async () => {
      seedCustomer({ invoiceChannel: 'SQUARE' })
      await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1', carShipping: { ...details, payer: { ...details.payer, email: 'nope' } }, load: { rateCents: 100 } }))
        .rejects.toThrow(/e-mail/)
      await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1', carShipping: details }))
        .rejects.toThrow(/needs a price/)
    })

    it('leaves every other shipment without the field', async () => {
      const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { shipment: Row }
      expect('carShipping' in bundle.shipment).toBe(false)
    })

    describe('delivery and Load Review (Ryne 2026-11-28)', () => {
      const makeAutoShipper = async () => {
        seedCustomer({ invoiceChannel: 'SQUARE' })
        return (await call('CREATE_SHIPMENT', { customerId: 'cus-1', carShipping: details, load: { rateCents: 120_900 } })) as { shipment: Row; loads: Row[]; orders: Row[] }
      }

      it('marks Delivered from wherever it is and releases the order to Ready to invoice with no Load Review', async () => {
        const made = await makeAutoShipper()
        const loadId = String(made.loads[0].id)
        const orderId = String(made.orders[0].id)
        const bundle = (await call('SET_LOAD_STATUS', { loadId, status: 'DELIVERED' })) as { shipment: Row }
        expect(bundle.shipment.status).toBe('DELIVERED')
        const order = table(TABLES.order).get(orderId)
        expect(order?.arStatus).toBe('UNBILLED')
        expect(order?.readyToInvoiceAt).toBeTruthy()
        expect(table(TABLES.shipment).get(String(made.shipment.id))?.loadReviewPushedAt).toBeUndefined()
        const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'READY_TO_INVOICE')
        expect(String(audit?.changes)).toContain('AUTO_SHIPPER')
      })

      it('never pushes an auto shipper to Load Review: the sweep leaves the push stamp off', async () => {
        const made = await makeAutoShipper()
        await call('SET_LOAD_STATUS', { loadId: String(made.loads[0].id), status: 'DELIVERED' })
        await call('PUSH_READY_TO_LOAD_REVIEW', {})
        expect(table(TABLES.shipment).get(String(made.shipment.id))?.loadReviewPushedAt).toBeUndefined()
        expect(table(TABLES.order).get(String(made.orders[0].id))?.arStatus).toBe('UNBILLED')
      })

      it('does not release an unpriced auto shipper, and a regular delivered load is not released on its own', async () => {
        const made = await makeAutoShipper()
        const orderId = String(made.orders[0].id)
        table(TABLES.order).set(orderId, { ...table(TABLES.order).get(orderId)!, revenueCents: 0, customerRateCents: 0 })
        await call('SET_LOAD_STATUS', { loadId: String(made.loads[0].id), status: 'DELIVERED' })
        expect(table(TABLES.order).get(orderId)?.arStatus).toBe('DOCS_NEEDED')
        seedCustomer({ id: 'cus-2', name: 'Regular Co' })
        const regular = (await call('CREATE_SHIPMENT', { customerId: 'cus-2' })) as { loads: Row[] }
        await call('SET_LOAD_STATUS', { loadId: String(regular.loads[0].id), status: 'DELIVERED' })
        const regularOrder = [...table(TABLES.order).values()].find((o) => o.customerId === 'cus-2')
        expect(regularOrder?.arStatus).toBe('DOCS_NEEDED')
      })
    })
  })

  it('audits the void when the leg cannot be created, so the consumed PRO has a history', async () => {
    loadCreate.mockResolvedValueOnce({ data: null, errors: [{ message: 'Load create refused' }] })

    await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1' })).rejects.toThrow(/Load create/)

    const shipment = [...table(TABLES.shipment).values()][0]
    expect(shipment.voidedAt).toBeTruthy()
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'VOID_SHIPMENT')
    expect(audit).toMatchObject({ entityType: 'SHIPMENT', entityId: String(shipment.id) })
    expect(JSON.parse(String(audit!.changes))).toMatchObject({
      number: 'S000001',
      status: 'DRAFT',
      viaCreate: true,
      reason: expect.stringMatching(/Load create failed/),
    })
  })

  it('records the typed customer text with no customerId attribute and invents no Customer', async () => {
    const bundle = (await call('CREATE_SHIPMENT', { customerName: 'SOME SHIPPER WE NEVER ADDED' })) as {
      shipment: Row
    }

    const shipment = table(TABLES.shipment).get(String(bundle.shipment.id))!
    // Absent, not null: `customerId` is a sparse index hash key and DynamoDB refuses
    // a NULL there. The row simply leaves the customer index.
    expect('customerId' in shipment).toBe(false)
    expect(shipment.customerName).toBe('SOME SHIPPER WE NEVER ADDED')

    const order = [...table(TABLES.order).values()][0]
    expect('customerId' in order).toBe(false)
    expect(order.customerName).toBe('SOME SHIPPER WE NEVER ADDED')

    // The one row `seedCustomer` put there, and nothing else: no name is ever
    // invented and no Customer record is ever created on this path.
    expect([...table(TABLES.customer).keys()]).toEqual(['cus-1'])
  })

  it('lets exactly one of two concurrent creates claim the same PRO', async () => {
    const results = await Promise.allSettled([
      call('CREATE_SHIPMENT', { customerId: 'cus-1', pro: '14589' }),
      call('CREATE_SHIPMENT', { customerId: 'cus-1', pro: '14589' }),
    ])

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(String(refused.reason)).toMatch(/PRO 14589 has already been issued/)
    // The loser wrote nothing at all: the claim is in the same transaction as the
    // shipment, so there is no half-built draft under the PRO it did not get.
    expect(table(TABLES.shipment).size).toBe(1)
    expect(table(TABLES.proClaim).get('14589')!.origin).toBe('CREATE')
  })

  it('never reissues the PRO of a shipment that was voided', async () => {
    const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1', pro: '14590' })) as { shipment: Row }
    const shipmentId = String(bundle.shipment.id)
    await call('VOID_SHIPMENT', {
      shipmentId,
      reason: 'Customer cancelled',
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
    }, ADMIN)

    await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1', pro: '14590' }))
      .rejects.toThrow(/PRO 14590 has already been issued/)
  })

  it('refuses a leg bag that carries readyToInvoice', async () => {
    // `loadFromFactoringItem` sets it on every row it builds; honouring it would put
    // brand-new freight past the release gate and into AR.
    await expect(
      call('CREATE_SHIPMENT', { customerName: 'ACME FOODS', load: { readyToInvoice: true } }),
    ).rejects.toThrow(/load\.readyToInvoice/)
  })

  it('prices a leg bag rate as a CUSTOMER linehaul the order agrees with', async () => {
    const bundle = (await call('CREATE_SHIPMENT', {
      customerName: 'ACME FOODS',
      load: { rateCents: 185_000 },
    })) as { orders: Row[]; loads: Row[]; charges: Row[]; financials: Row[] }

    expect(bundle.charges).toHaveLength(1)
    expect(bundle.charges[0]).toMatchObject({ side: 'CUSTOMER', code: 'LINEHAUL', amountCents: 185_000, isRate: true })
    // The money is on the shipment, not only on the leg: a bare `Load.rate` would
    // leave a $0 order under a $1,850 load.
    expect(bundle.orders[0].revenueCents).toBe(185_000)
    expect(bundle.financials[0]).toMatchObject({ revenueCents: 185_000 })
    expect(bundle.loads[0].rate).toBe(185_000)
  })

  it('books factoring freight on the LEGACY rung, not into the AR worklist', async () => {
    const bundle = (await call('CREATE_SHIPMENT', {
      customerName: 'ACME FOODS',
      source: 'FACTORING',
      pro: '14591',
      load: { rateCents: 120_000, tmsId: 'PO-55812' },
    })) as { shipment: Row; orders: Row[]; loads: Row[] }

    expect(bundle.shipment.source).toBe('FACTORING')
    // OTR already bought this bill; DOCS_NEEDED would put collected money back into
    // the worklist and into the customer's credit exposure.
    expect(bundle.orders[0].arStatus).toBe('LEGACY')
    expect(bundle.loads[0].aljexId).toBe('14591')
    // The PO the factoring row carried survives; only the blank falls back to the PRO.
    expect(bundle.loads[0].tmsId).toBe('PO-55812')
    expect(bundle.loads[0].pickupNumber).toBe('14591')
  })

  it('lands tendered freight in TENDER_PENDING with its PRO claimed like any other', async () => {
    // Step K. A tender is freight a customer offered us: it waits for TENDER_RESPOND,
    // not in somebody's drafts. Nothing else about the create moves — the number, the
    // PRO claim and the mirrored leg are the same ones every other source gets.
    const bundle = (await call('CREATE_SHIPMENT', {
      customerId: 'cus-1',
      source: 'TENDER',
      workflowRunId: 'wf:TENDER:abc123',
    })) as { shipment: Row; loads: Row[] }

    expect(bundle.shipment.status).toBe('TENDER_PENDING')
    expect(bundle.shipment.previousStatus).toBeNull()
    expect(bundle.shipment.source).toBe('TENDER')
    expect(bundle.shipment.workflowRunId).toBe('wf:TENDER:abc123')
    expect(table(TABLES.proClaim).get('S0000011')).toMatchObject({ origin: 'CREATE' })
    // The leg is still a leg nobody has covered; only the shipment waits on an answer.
    expect(bundle.loads[0].status).toBe('SOURCING')
  })

  it('treats a leg bag rate as a total even when LINEHAUL is priced by the mile', async () => {
    // The rate on a bag is money somebody already invoiced. A customer whose LINEHAUL
    // default is PER_MILE would otherwise turn $2,500 into $2,500 a mile.
    seedSettings({ chargeCodes: [{ code: 'LINEHAUL', label: 'Linehaul', calculatedBy: 'PER_MILE' }] })
    seedCustomer({ chargeCodeOverrides: [{ code: 'LINEHAUL', calculatedBy: 'PER_MILE' }] })

    const onDefault = (await call('CREATE_SHIPMENT', {
      customerId: 'cus-1',
      load: { rateCents: 250_000, miles: 500 },
    })) as { orders: Row[]; charges: Row[]; loads: Row[] }

    expect(onDefault.orders[0].revenueCents).toBe(250_000)
    expect(onDefault.charges[0]).toMatchObject({ code: 'LINEHAUL', calculatedBy: 'FLAT', amountCents: 250_000, count: 1 })
    expect(onDefault.loads[0].rate).toBe(250_000)

    // The other branch: a typed customer has no default LINEHAUL, so the rate arrives
    // as a line this path builds rather than one it overwrites.
    const pushed = (await call('CREATE_SHIPMENT', {
      customerName: 'ACME FOODS',
      load: { rateCents: 250_000, miles: 500 },
    })) as { orders: Row[]; charges: Row[] }

    expect(pushed.orders[0].revenueCents).toBe(250_000)
    expect(pushed.charges[0]).toMatchObject({ code: 'LINEHAUL', calculatedBy: 'FLAT', amountCents: 250_000 })
  })

  it('mirrors the leg bag stops onto the shipment and the order', async () => {
    const bundle = (await call('CREATE_SHIPMENT', {
      customerId: 'cus-1',
      load: { stops: [PICKUP, DELIVERY] },
    })) as { shipment: Row }

    const shipment = table(TABLES.shipment).get(String(bundle.shipment.id))!
    const order = [...table(TABLES.order).values()][0]
    expect(shipment.pickupAppt).toBe(PICKUP.appt)
    expect(shipment.deliveryAppt).toBe(DELIVERY.appt)
    // The hash key of the month-sliced board index: without it the row is invisible.
    expect(shipment.pickupMonth).toBe('2026-03')
    expect(shipment.originCity).toBe('CHICAGO, IL')
    expect(shipment.destinationCity).toBe('KANSAS CITY, MO')
    expect(String(shipment.searchKey)).toContain('chicago, il')
    expect(order.pickupAppt).toBe(PICKUP.appt)

    // '' and NULL are both refused on an index key, so neither may ever be written.
    for (const value of [
      shipment.pickupAppt, shipment.deliveryAppt, shipment.pickupMonth,
      shipment.originCity, shipment.destinationCity, order.pickupAppt,
    ]) {
      expect(value).not.toBe('')
      expect(value).not.toBeNull()
    }
  })

  it('mirrors a stopless bag from its loose dates and cities', async () => {
    // What a factoring row carries: no stop list at all, only the flat columns.
    const bundle = (await call('CREATE_SHIPMENT', {
      customerName: 'ACME FOODS',
      source: 'FACTORING',
      pro: '14592',
      load: {
        pickupAppt: '2026-04-07T15:00:00.000Z',
        deliveryAppt: '2026-04-09T15:00:00.000Z',
        originCity: 'LAREDO, TX',
        destinationCity: 'ATLANTA, GA',
      },
    })) as { shipment: Row }

    const shipment = table(TABLES.shipment).get(String(bundle.shipment.id))!
    expect(shipment.pickupAppt).toBe('2026-04-07T15:00:00.000Z')
    expect(shipment.deliveryAppt).toBe('2026-04-09T15:00:00.000Z')
    expect(shipment.pickupMonth).toBe('2026-04')
    expect(shipment.originCity).toBe('LAREDO, TX')
    expect(shipment.destinationCity).toBe('ATLANTA, GA')
  })

  it('refuses a typed PRO that normalizes to a derived one', async () => {
    // Claims are keyed by the normalized PRO, so `S000123-1` is owned as `S0001231`.
    // Typing any spelling of that key would pre-empt the counter and burn a number.
    for (const pro of ['S0001231', 'S000123 - 1', 'S000123/1']) {
      await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1', pro }))
        .rejects.toThrow(/shape this system issues on its own/)
    }
    // Nothing was built and no number was consumed by the refusals.
    expect(table(TABLES.shipment).size).toBe(0)
  })
})

// ── SAVE_ORDER_FORM ──────────────────────────────────────────────────────────

describe('SAVE_ORDER_FORM', () => {
  it('writes the stops, legacy mirrors and shipment mirrors', async () => {
    const { shipmentId, loadId } = await createDraft()
    const bundle = (await saveForm(shipmentId)) as { shipment: Row; loads: Row[] }

    expect(bundle.shipment.pickupAppt).toBe(PICKUP.appt)
    expect(bundle.shipment.deliveryAppt).toBe(DELIVERY.appt)
    expect(bundle.shipment.pickupMonth).toBe('2026-03')
    expect(bundle.shipment.originCity).toBe('CHICAGO, IL')
    expect(bundle.shipment.destinationCity).toBe('KANSAS CITY, MO')

    const load = table(TABLES.load).get(loadId)!
    expect(load.pickupAppt).toBe(PICKUP.appt)
    expect(load.destinationCity).toBe('KANSAS CITY, MO')
    expect(load.pickupMonth).toBe('2026-03')
  })

  it('allows a draft to be saved with only a pickup', async () => {
    const { shipmentId } = await createDraft()
    const bundle = (await saveForm(shipmentId, { stops: [PICKUP], draftSave: true })) as { shipment: Row; loads: Row[] }
    expect(bundle.shipment.status).toBe('DRAFT')
    expect(JSON.parse(bundle.loads[0].stops as string)).toHaveLength(1)
  })

  it('refuses to submit an order with no delivery', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId, { stops: [PICKUP], draftSave: true })
    await expect(
      call('SUBMIT_ORDER', {
        shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
        order: { equipmentType: "53' VAN" },
      }),
    ).rejects.toThrow(/at least one delivery/)
  })

  it('refuses stops whose appointments run backwards', async () => {
    const { shipmentId } = await createDraft()
    await expect(
      saveForm(shipmentId, { stops: [{ ...PICKUP, appt: '2026-03-05T13:00:00.000Z' }, DELIVERY] }),
    ).rejects.toThrow(/chronological/)
  })

  it('refuses a truckload order with no equipment type', async () => {
    const { shipmentId } = await createDraft()
    await expect(saveForm(shipmentId, { order: {} })).rejects.toThrow(/equipment type/)
  })

  it('refuses freight lines weighed in different units', async () => {
    const { shipmentId } = await createDraft()
    await expect(
      saveForm(shipmentId, {
        order: {
          equipmentType: "53' VAN",
          freight: [
            { handlingUnit: 'PALLET', qty: 10, weightLbs: 2000, weightUnit: 'LB' },
            { handlingUnit: 'PALLET', qty: 4, weightLbs: 900, weightUnit: 'KG' },
          ],
        },
      }),
    ).rejects.toThrow(/same weight unit/)
  })

  it('refuses an order missing a reference the customer requires', async () => {
    seedCustomer({ requiredReferences: [{ code: 'PO', level: 'ORDER', display: true, countOnNewOrder: 1 }] })
    const { shipmentId } = await createDraft()
    await expect(saveForm(shipmentId, { order: { equipmentType: "53' VAN", references: [] } })).rejects.toThrow(/requires 1 PO reference/)
  })

  it('refuses a stale expectedUpdatedAt', async () => {
    const { shipmentId } = await createDraft()
    await expect(
      call('SAVE_ORDER_FORM', {
        shipmentId,
        expectedUpdatedAt: '1999-01-01T00:00:00.000Z',
        order: { equipmentType: "53' VAN" },
        stops: [PICKUP, DELIVERY],
      }),
    ).rejects.toThrow(/changed by someone else/)
  })

  it('refuses to edit a shipment that is no longer a draft', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    await call('SUBMIT_ORDER', { shipmentId, expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt })
    await expect(saveForm(shipmentId)).rejects.toThrow(/Only a draft order/)
  })

  it('prices a percent line off the same side rate base', async () => {
    const { shipmentId } = await createDraft()
    const bundle = (await saveForm(shipmentId, {
      charges: [
        { side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 200_000, sortOrder: 0 },
        { side: 'CUSTOMER', code: 'FSC', calculatedBy: 'PERCENT', rateCents: 1500, sortOrder: 1 },
      ],
    })) as { financials: Row[] }
    // FSC is itself a rate code, so the base is the LINEHAUL alone: 15% of 200000.
    expect(bundle.financials[0].revenueCents).toBe(230_000)
  })

  it('edits a shipment whose customer was never matched to a record', async () => {
    // The stop and order editor is where an operator writes down freight they were
    // just handed; it cannot wait for somebody to work out which Customer row it is.
    const bundle = (await call('CREATE_SHIPMENT', { customerName: 'ACME FOODS' })) as { shipment: Row }
    const shipmentId = String(bundle.shipment.id)

    // No customer record, so no default rate: the form's own linehaul is what it bills.
    const saved = (await saveForm(shipmentId, {
      charges: [{ side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 150_000, sortOrder: 0 }],
    })) as { shipment: Row; loads: Row[] }

    expect(saved.shipment.pickupAppt).toBe(PICKUP.appt)
    expect(saved.shipment.destinationCity).toBe('KANSAS CITY, MO')
    expect('customerId' in table(TABLES.shipment).get(shipmentId)!).toBe(false)
  })
})

// ── SUBMIT_ORDER ─────────────────────────────────────────────────────────────

describe('SUBMIT_ORDER', () => {
  it('opens the shipment and names the carrier rep', async () => {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId)
    const bundle = (await call('SUBMIT_ORDER', {
      shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
      carrierRepId: 'rep-1',
    })) as { shipment: Row }

    expect(bundle.shipment.status).toBe('OPEN')
    expect(bundle.shipment.previousStatus).toBe('DRAFT')
    expect(table(TABLES.load).get(loadId)!.status).toBe('SOURCING')
    expect(table(TABLES.load).get(loadId)!.carrierRepId).toBe('rep-1')
  })

  it('refuses when the order would push the customer past its credit limit', async () => {
    seedCustomer({ creditLimitCents: 100_000 })
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    await expect(
      call('SUBMIT_ORDER', {
        shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
        order: { equipmentType: "53' VAN" },
        stops: [PICKUP, DELIVERY],
      }),
    ).rejects.toThrow(/credit limit/)
  })

  it('refuses when the customer is on credit hold', async () => {
    seedCustomer({ creditHoldFlag: true })
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    await expect(
      call('SUBMIT_ORDER', {
        shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
        order: { equipmentType: "53' VAN" },
        stops: [PICKUP, DELIVERY],
      }),
    ).rejects.toThrow(/credit hold/)
  })

  it('refuses a mode whose editor is not built yet', async () => {
    seedCustomer({ quotingDefaults: { defaultMode: 'OCEAN' } })
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    await expect(
      call('SUBMIT_ORDER', {
        shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
        order: { equipmentType: "53' VAN" },
        stops: [PICKUP, DELIVERY],
      }),
    ).rejects.toThrow(/cannot be submitted yet/)
  })
})

// ── CHECK_CREDIT ─────────────────────────────────────────────────────────────

describe('CHECK_CREDIT', () => {
  it('counts an open order as exposure and reports the projected block', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })

    const summary = (await call('CHECK_CREDIT', { customerId: 'cus-1', projectedCents: 0 })) as {
      byBucket: Record<string, number>
      usedCents: number
      availableCents: number
      blockReasons: string[]
    }
    expect(summary.byBucket.OPEN).toBe(250_000)
    expect(summary.usedCents).toBe(250_000)
    expect(summary.availableCents).toBe(1_000_000 - 250_000)
    expect(summary.blockReasons).toEqual([])

    const projected = (await call('CHECK_CREDIT', { customerId: 'cus-1', projectedCents: 900_000 })) as {
      blockReasons: string[]
    }
    expect(projected.blockReasons).toContain('CREDIT_LIMIT_REACHED')
  })

  it('leaves a draft out of exposure entirely', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    const summary = (await call('CHECK_CREDIT', { customerId: 'cus-1', projectedCents: 0 })) as { usedCents: number }
    expect(summary.usedCents).toBe(0)
  })
})

// ── Status ───────────────────────────────────────────────────────────────────

describe('status', () => {
  async function openShipment(): Promise<{ shipmentId: string; loadId: string; orderId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }

  it('refuses INVOICING by hand', async () => {
    const { loadId } = await openShipment()
    await expect(call('SET_LOAD_STATUS', { loadId, status: 'INVOICING' })).rejects.toThrow(/not by hand/)
  })

  it('refuses a regression down the ladder', async () => {
    const { loadId } = await openShipment()
    await call('SET_LOAD_STATUS', { loadId, status: 'BOOKED' })
    await call('SET_LOAD_STATUS', { loadId, status: 'DISPATCHED' })
    await expect(call('SET_LOAD_STATUS', { loadId, status: 'BOOKED' })).rejects.toThrow(/cannot go from DISPATCHED to BOOKED/)
  })

  it('re-derives the shipment from its loads after a load moves', async () => {
    const { loadId } = await openShipment()
    await call('SET_LOAD_STATUS', { loadId, status: 'BOOKED' })
    const bundle = (await call('SET_LOAD_STATUS', { loadId, status: 'DISPATCHED' })) as { shipment: Row }
    expect(bundle.shipment.status).toBe('DISPATCHED')
  })

  it('holds and releases without losing where the shipment was', async () => {
    const { shipmentId, loadId } = await openShipment()
    await call('SET_LOAD_STATUS', { loadId, status: 'BOOKED' })
    const held = (await call('SET_SHIPMENT_STATUS', {
      shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
      status: 'ON_HOLD',
      reason: 'customer asked us to wait',
    })) as { shipment: Row }
    expect(held.shipment.status).toBe('ON_HOLD')
    expect(held.shipment.holdReason).toBe('customer asked us to wait')

    const released = (await call('SET_SHIPMENT_STATUS', {
      shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
      status: 'OPEN',
    })) as { shipment: Row }
    expect(released.shipment.status).toBe('BOOKED')
    expect(released.shipment.holdReason).toBeNull()
  })

  it('a hold survives a load moving underneath it', async () => {
    const { shipmentId, loadId } = await openShipment()
    await call('SET_SHIPMENT_STATUS', {
      shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
      status: 'ON_HOLD',
      reason: 'awaiting appointment',
    })
    const bundle = (await call('SET_LOAD_STATUS', { loadId, status: 'BOOKED' })) as { shipment: Row }
    expect(bundle.shipment.status).toBe('ON_HOLD')
  })

  it('requires a reason to cancel, and un-cancel returns the previous status', async () => {
    const { shipmentId } = await openShipment()
    await expect(
      call('SET_SHIPMENT_STATUS', {
        shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
        status: 'CANCELED',
      }),
    ).rejects.toThrow(/cancel reason/)

    await call('SET_SHIPMENT_STATUS', {
      shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
      status: 'CANCELED',
      reason: 'customer canceled',
    })
    const back = (await call('SET_SHIPMENT_STATUS', {
      shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
      status: 'UNCANCEL',
    })) as { shipment: Row }
    expect(back.shipment.status).toBe('OPEN')
    expect(back.shipment.cancelReason).toBeNull()
  })

  it('refuses to cancel under an invoiced order, and allows it once the invoice is gone', async () => {
    const { shipmentId, orderId } = await openShipment()
    table(TABLES.order).set(orderId, {
      ...table(TABLES.order).get(orderId)!,
      arStatus: 'UNPAID',
      invoiceId: 'inv-412',
      invoiceNumber: 'INV-000412',
    })
    const cancel = (): Promise<Row> =>
      call('SET_SHIPMENT_STATUS', {
        shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
        status: 'CANCELED',
        reason: 'customer canceled',
      })
    await expect(cancel()).rejects.toThrow(/invoice INV-000412; void the invoice first/)

    table(TABLES.order).set(orderId, {
      ...table(TABLES.order).get(orderId)!,
      arStatus: 'UNBILLED',
      invoiceId: null,
      invoiceNumber: null,
    })
    const canceled = (await cancel()) as { shipment: Row }
    expect(canceled.shipment.status).toBe('CANCELED')
  })
})

// ── Void ─────────────────────────────────────────────────────────────────────
// Ryne, 2026-10-28: a PRO number is permanent. There is no delete to test, and the
// first test here is that there is no delete to call.

/** The CAS token every void needs, read fresh. */
const shipmentUpdatedAt = (shipmentId: string): string =>
  String(table(TABLES.shipment).get(shipmentId)!.updatedAt)

function voidCall(shipmentId: string, identity: unknown = ADMIN, reason = 'Customer canceled the load'): Promise<Row> {
  return call('VOID_SHIPMENT', { shipmentId, reason, expectedUpdatedAt: shipmentUpdatedAt(shipmentId) }, identity)
}

function unvoidCall(shipmentId: string, identity: unknown = ADMIN, reason = 'Reinstated per dispatcher'): Promise<Row> {
  return call('UNVOID_SHIPMENT', { shipmentId, reason, expectedUpdatedAt: shipmentUpdatedAt(shipmentId) }, identity)
}

function repointCall(shipmentId: string, customerId: string, reason = 'Customer name corrected'): Promise<Row> {
  return call('REPOINT_SHIPMENT_CUSTOMER', { shipmentId, customerId, reason, expectedUpdatedAt: shipmentUpdatedAt(shipmentId) }, ADMIN)
}

describe('VOID_SHIPMENT', () => {
  it.each([false, true])('lets every shipments staff member void when the admin-only cancel switch is %s, and records who', async (restricted) => {
    seedSettings({ cancelDeleteAdminOnly: restricted })
    for (const identity of [DISPATCHER, TMS_USER, ADMIN, OWNER]) {
      const { shipmentId } = await createDraft()
      const result = await voidCall(shipmentId, identity) as { shipment: Row }
      expect(result.shipment.voidedAt).toBeTruthy()
      expect(result.shipment.voidedBy).toBe(identity.claims.email)
    }
  })

  it('voiding a shipment flagged to void clears the flag and keeps it in the void audit entry', async () => {
    const { shipmentId } = await createDraft()
    await call('SET_TO_VOID_FLAG', { shipmentId, flag: { reason: 'Duplicate of 14872' } }, TMS_USER)
    expect(table(TABLES.shipment).get(shipmentId)!.toVoidFlag).toMatchObject({ reason: 'Duplicate of 14872' })
    const result = await voidCall(shipmentId, DISPATCHER) as { shipment: Row }
    expect(result.shipment.voidedAt).toBeTruthy()
    expect(table(TABLES.shipment).get(shipmentId)!.toVoidFlag ?? null).toBeNull()
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'VOID_SHIPMENT' && row.entityId === shipmentId)
    expect(JSON.parse(String(audit!.changes)).clearedToVoidFlag).toMatchObject({ reason: 'Duplicate of 14872' })
  })

  it('still keeps cancel admin-only when the org asks for it (void no longer is)', async () => {
    seedSettings({ cancelDeleteAdminOnly: true })
    const { shipmentId } = await createDraft()
    await expect(
      call('SET_SHIPMENT_STATUS', { shipmentId, status: 'CANCELED', reason: 'x', expectedUpdatedAt: shipmentUpdatedAt(shipmentId) }, DISPATCHER),
    ).rejects.toThrow(/Forbidden/)
  })

  it('refuses a void from someone with no shipments page access, and leaves the shipment alone', async () => {
    const { shipmentId } = await createDraft()
    const before = { ...table(TABLES.shipment).get(shipmentId)! }
    await expect(voidCall(shipmentId, OUTSIDER)).rejects.toThrow(/Forbidden/)
    expect(table(TABLES.shipment).get(shipmentId)).toEqual(before)
  })

  it('records the reason and refuses an empty one', async () => {
    const { shipmentId } = await createDraft()
    await expect(
      call('VOID_SHIPMENT', { shipmentId, expectedUpdatedAt: shipmentUpdatedAt(shipmentId) }, ADMIN),
    ).rejects.toThrow(/reason/)
    const voided = (await voidCall(shipmentId, ADMIN, 'Double-entered by dispatch')) as { shipment: Row }
    expect(voided.shipment.voidReason).toBe('Double-entered by dispatch')
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'VOID_SHIPMENT')
    expect(JSON.parse(String(audit!.changes)).reason).toBe('Double-entered by dispatch')
  })

  it('refuses a shipment whose order has been invoiced', async () => {
    const { shipmentId, orderId } = await createDraft()
    table(TABLES.order).set(orderId, {
      ...table(TABLES.order).get(orderId)!,
      arStatus: 'PAID',
      invoiceId: 'inv-501',
      invoiceNumber: 'INV-000501',
    })
    await expect(voidCall(shipmentId, ADMIN)).rejects.toThrow(/invoice INV-000501; void the invoice first/)
    expect(table(TABLES.shipment).get(shipmentId)!.voidedAt).toBeUndefined()
  })

  it('refuses a second void; DELETE and RESTORE are gone, UNVOID is the way back', async () => {
    const { shipmentId } = await createDraft()
    await voidCall(shipmentId, ADMIN)
    await expect(voidCall(shipmentId, ADMIN)).rejects.toThrow(/already voided/)
    for (const action of ['DELETE_SHIPMENT', 'RESTORE_SHIPMENT']) {
      await expect(call(action, { shipmentId }, ADMIN)).rejects.toThrow(/Unknown action/)
    }
    const unvoided = (await call('UNVOID_SHIPMENT', { shipmentId, reason: 'Found the load', expectedUpdatedAt: shipmentUpdatedAt(shipmentId) }, ADMIN)) as { shipment: Row }
    expect(unvoided.shipment.voidedAt).toBeUndefined()
  })

  it('keeps the PRO, the legs, the charges and the documents, and cancels the load', async () => {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId)
    const number = table(TABLES.shipment).get(shipmentId)!.number
    table(TABLES.carrier).set('lcr-open', {
      id: 'lcr-open', shipmentId, loadId, kind: 'CARRIER', status: 'ACTIVE',
      carrierName: 'Test Carrier', apStatus: 'AWAITING_INVOICE', apOpen: 'OPEN',
      apStatusChangedAt: '2026-10-01T00:00:00.000Z',
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    })
    table(TABLES.carrier).set('lcr-paid', {
      id: 'lcr-paid', shipmentId, loadId, kind: 'CARRIER', status: 'ACTIVE',
      carrierName: 'Paid Carrier', apStatus: 'PAID',
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    })
    table(TABLES.shipmentDocument).set('doc-1', {
      id: 'doc-1', shipmentId, loadId, type: 'BOL', status: 'ACTIVE',
      name: 'bol.pdf', uploadedAt: '2026-10-02T00:00:00.000Z',
      createdAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z',
    })
    table(TABLES.load).set(loadId, {
      ...table(TABLES.load).get(loadId)!,
      checkCallOpen: 'OPEN',
      nextCheckCallAt: '2026-10-03T00:00:00.000Z',
    })

    const bundle = (await voidCall(shipmentId, ADMIN)) as {
      shipment: Row
      loads: Row[]
      charges: Row[]
      documents: Row[]
    }
    // The PRO survives, and so does everything that explains what happened.
    expect(bundle.shipment.number).toBe(number)
    expect(bundle.charges.length).toBeGreaterThan(0)
    expect(bundle.documents).toHaveLength(1)
    expect(table(TABLES.carrier).get('lcr-open')).toBeTruthy()
    // The AP board marker leaves with the shipment; nothing else on the leg moves.
    expect(table(TABLES.carrier).get('lcr-open')!.apOpen).toBeUndefined()
    expect(table(TABLES.carrier).get('lcr-open')!.apStatus).toBe('AWAITING_INVOICE')
    expect(table(TABLES.carrier).get('lcr-open')!.updatedAt).toBe('2026-10-01T00:00:00.000Z')
    // A settled leg was never on the board and does not change either.
    expect(table(TABLES.carrier).get('lcr-paid')!.apOpen).toBeUndefined()
    // The mirrored load leaves the calendar and the check-call worklist. The void
    // itself is stamped on the load because every fleet reader — calendar,
    // dispatch, settlements — reads the Load table and never joins a shipment.
    const load = table(TABLES.load).get(loadId)!
    expect(load.status).toBe('CANCELED')
    expect(load.statusSource).toBe('SYSTEM')
    expect(load.voidedAt).toBe(bundle.shipment.voidedAt)
    expect(load.checkCallOpen).toBeUndefined()
    expect(load.nextCheckCallAt).toBeUndefined()
  })

  it('leaves no driver mark on an own-fleet load, so nobody is paid for it', async () => {
    // The calendar, dispatch, box-truck and owner-operator pay, employee stats and
    // the driver schedule all key on the stops' driver and the two mirrors — none
    // of them reads Load.status, so a void that only canceled the load would still
    // put it on the calendar and in that driver's settlement.
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId)
    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', truckId: 'trk-7', trailerNumber: 'TR-9' })
    table(TABLES.load).set(loadId, { ...table(TABLES.load).get(loadId)!, readyToInvoice: true })

    await voidCall(shipmentId, ADMIN)

    const load = table(TABLES.load).get(loadId)!
    expect(load.pickupDriverId).toBeNull()
    expect(load.deliveryDriverId).toBeNull()
    expect(load.truckId).toBeNull()
    expect(load.trailerNumber).toBeNull()
    expect(load.readyToInvoice).toBe(false)
    const stops = JSON.parse(String(load.stops)) as Row[]
    expect(stops.map((s) => s.driverId ?? null)).toEqual([null, null])
    expect(stops.every((s) => s.truckId === undefined)).toBe(true)
    // Who had it stays readable: the leg keeps the driver, and so does the load's
    // own record of the assignment.
    expect(load.assignmentType).toBe('OWN_ASSET')
    const leg = [...table(TABLES.carrier).values()].find((c) => c.loadId === loadId)!
    expect(leg).toMatchObject({ kind: 'OWN_ASSET', driverId: 'drv-1', status: 'ACTIVE' })
  })

  it('refuses every write action that touches it afterwards', async () => {
    const { shipmentId, orderId, loadId } = await createDraft()
    await saveForm(shipmentId)
    await voidCall(shipmentId, ADMIN)
    const loadUpdatedAt = (): string => String(table(TABLES.load).get(loadId)!.updatedAt)

    const attempts: [string, Row][] = [
      ['SAVE_ORDER_FORM', { shipmentId, expectedUpdatedAt: shipmentUpdatedAt(shipmentId), order: { equipmentType: "53' VAN" }, stops: [PICKUP, DELIVERY] }],
      ['SUBMIT_ORDER', { shipmentId, order: { equipmentType: "53' VAN" }, stops: [PICKUP, DELIVERY] }],
      ['SET_SHIPMENT_STATUS', { shipmentId, expectedUpdatedAt: shipmentUpdatedAt(shipmentId), status: 'ON_HOLD', reason: 'why' }],
      ['SET_LOAD_STATUS', { loadId, status: 'BOOKED' }],
      ['TENDER_RESPOND', { shipmentId, expectedUpdatedAt: shipmentUpdatedAt(shipmentId), decision: 'ACCEPT' }],
      ['DUPLICATE_SHIPMENT', { shipmentId, copies: [{}] }],
      ['DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T12:00:00.000Z' }],
      ['ASSIGN_ASSET', { loadId, driverId: 'drv-1' }],
      ['ASSIGN_CARRIER', { loadId, carrierName: 'Somebody' }],
      ['BOOK_CARRIER', { loadId, expectedUpdatedAt: loadUpdatedAt(), carrierId: 'car-1', carrierRateCents: 100_000 }],
      ['UPDATE_STOP', { loadId, expectedUpdatedAt: loadUpdatedAt(), op: 'SET_APPT', stopId: PICKUP.id, patch: { appt: '2026-03-04T13:00:00.000Z' } }],
      ['LOG_CHECK_CALL', { loadId, expectedUpdatedAt: loadUpdatedAt(), at: '2026-03-02T12:00:00.000Z', type: 'NOTE', note: 'hi' }],
      ['SET_NEXT_CHECK_CALL', { loadId, expectedUpdatedAt: loadUpdatedAt(), nextCheckCallAt: null }],
      ['SET_AR_STATUS', { orderId, status: 'UNBILLED' }],
      ['SET_REV_TAG', { shipmentId, divisionCode: 'BROKERAGE' }],
      ['CLEAR_REV_TAG', { shipmentId }],
      ['SET_SALES_REP', { shipmentId, repId: 'rep-1' }],
    ]
    for (const [action, input] of attempts) {
      await expect(call(action, input, ADMIN), `${action} on a voided shipment`).rejects.toThrow(/is voided/)
    }
  })
})

// ── Ownership tagging (step R) ───────────────────────────────────────────────
// The division and rule tables are empty here, which is the dev state before
// ENSURE_OWNERSHIP_SEED runs: the seed rows answer, and they are the rules Ryne
// described. Driving them through the real actions is the point — a tag written by
// a unit test of `resolveDivision` proves nothing about what BOOK_CARRIER writes.

function seedDriver(id: string, extra: Row = {}): void {
  table(TABLES.driver).set(id, { id, name: `Driver ${id}`, status: 'Active', ...extra })
}

describe('UNVOID_SHIPMENT', () => {
  it('refuses every page key and accepts only the owner or ADMIN', async () => {
    const { shipmentId } = await createDraft()
    await voidCall(shipmentId, ADMIN)
    await expect(unvoidCall(shipmentId, DISPATCHER)).rejects.toThrow(/requires owner or ADMIN/)
    await expect(unvoidCall(shipmentId, TMS_USER)).rejects.toThrow(/requires owner or ADMIN/)

    const byAdmin = (await unvoidCall(shipmentId, ADMIN)) as { shipment: Row }
    expect(byAdmin.shipment.voidedAt).toBeUndefined()
  })

  it('refuses to unvoid a shipment that is not voided, naming the number', async () => {
    const { shipmentId } = await createDraft()
    await expect(unvoidCall(shipmentId, ADMIN)).rejects.toThrow(/is not voided/)
  })

  it('records the reason and refuses an empty one', async () => {
    const { shipmentId } = await createDraft()
    await voidCall(shipmentId, ADMIN)
    await expect(unvoidCall(shipmentId, ADMIN, '')).rejects.toThrow(/reason/)

    const unvoided = (await unvoidCall(shipmentId, ADMIN, 'Dispatcher found the load')) as { shipment: Row }
    expect(unvoided.shipment.voidReason).toBeUndefined()
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'UNVOID_SHIPMENT')
    expect(audit).toBeTruthy()
    expect(JSON.parse(String(audit!.changes)).reason).toBe('Dispatcher found the load')
  })

  it('clears the three void markers from the shipment', async () => {
    const { shipmentId } = await createDraft()
    await voidCall(shipmentId, ADMIN, 'Mistake')
    const before = table(TABLES.shipment).get(shipmentId)!
    expect(before.voidedAt).toBeTruthy()
    expect(before.voidedBy).toBeTruthy()
    expect(before.voidReason).toBe('Mistake')

    const bundle = (await unvoidCall(shipmentId, ADMIN)) as { shipment: Row }
    const after = bundle.shipment
    expect(after.voidedAt).toBeUndefined()
    expect(after.voidedBy).toBeUndefined()
    expect(after.voidReason).toBeUndefined()
    expect(Number(after.version)).toBeGreaterThan(Number(before.version))
  })

  it('reopens only the still-open carrier legs', async () => {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId)
    table(TABLES.carrier).set('lcr-open', {
      id: 'lcr-open', shipmentId, loadId, kind: 'CARRIER', status: 'ACTIVE',
      carrierName: 'Open Carrier', apStatus: 'AWAITING_INVOICE', apOpen: 'OPEN',
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    })
    table(TABLES.carrier).set('lcr-paid', {
      id: 'lcr-paid', shipmentId, loadId, kind: 'CARRIER', status: 'ACTIVE',
      carrierName: 'Paid Carrier', apStatus: 'PAID',
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    })
    table(TABLES.carrier).set('lcr-bounced', {
      id: 'lcr-bounced', shipmentId, loadId, kind: 'CARRIER', status: 'ACTIVE',
      carrierName: 'Bounced Carrier', apStatus: 'BOUNCED',
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    })

    await voidCall(shipmentId, ADMIN)
    expect(table(TABLES.carrier).get('lcr-open')!.apOpen).toBeUndefined()

    await unvoidCall(shipmentId, ADMIN)
    expect(table(TABLES.carrier).get('lcr-open')!.apOpen).toBe('OPEN')
    expect(table(TABLES.carrier).get('lcr-paid')!.apOpen).toBeUndefined()
    expect(table(TABLES.carrier).get('lcr-bounced')!.apOpen).toBeUndefined()
  })

  it('restores a CANCELED load off CANCELED and leaves the PRO claim alone', async () => {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId)
    // Claim a PRO so the test can prove it survives both void and unvoid.
    await call('SET_LOAD_PRO', { loadId, pro: 'BCAT-UNVOID-01', expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt }, ADMIN)
    await voidCall(shipmentId, ADMIN)
    const loadAfterVoid = table(TABLES.load).get(loadId)!
    expect(loadAfterVoid.status).toBe('CANCELED')
    expect(loadAfterVoid.voidedAt).toBeTruthy()
    const proAfterVoid = loadAfterVoid.aljexId

    await unvoidCall(shipmentId, ADMIN)
    const load = table(TABLES.load).get(loadId)!
    expect(load.status).not.toBe('CANCELED')
    expect(load.voidedAt).toBeFalsy()
    expect(load.aljexId).toBe(proAfterVoid)
    expect(load.statusSource).toBe('SYSTEM')
  })

  it('leaves a load that was already CANCELED before the void in CANCELED', async () => {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId)
    table(TABLES.load).set(loadId, {
      ...table(TABLES.load).get(loadId)!,
      status: 'CANCELED',
      statusChangedAt: '2026-03-01T00:00:00.000Z',
      statusChangedBy: 'dispatch@bcatcorp.com',
      statusSource: 'USER',
      readyToInvoice: true,
    })

    await voidCall(shipmentId, ADMIN)
    const afterVoid = table(TABLES.load).get(loadId)!
    expect(afterVoid.status).toBe('CANCELED')
    expect(afterVoid.previousStatus).toBeNull()
    expect(afterVoid.previousReadyToInvoice).toBe(true)
    expect(afterVoid.readyToInvoice).toBe(false)

    await unvoidCall(shipmentId, ADMIN)
    const afterUnvoid = table(TABLES.load).get(loadId)!
    expect(afterUnvoid.status).toBe('CANCELED')
    expect(afterUnvoid.statusSource).toBe('USER')
    expect(afterUnvoid.readyToInvoice).toBe(true)
    expect(afterUnvoid.previousStatus).toBeNull()
    expect(afterUnvoid.previousReadyToInvoice).toBeNull()
  })

  it('restores a load the void canceled to the exact status it held before', async () => {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId)
    table(TABLES.load).set(loadId, {
      ...table(TABLES.load).get(loadId)!,
      status: 'IN_TRANSIT',
      statusChangedAt: '2026-03-01T00:00:00.000Z',
      statusChangedBy: 'dispatch@bcatcorp.com',
      statusSource: 'USER',
    })

    await voidCall(shipmentId, ADMIN)
    expect(table(TABLES.load).get(loadId)!).toMatchObject({
      status: 'CANCELED',
      previousStatus: 'IN_TRANSIT',
      statusSource: 'SYSTEM',
    })

    await unvoidCall(shipmentId, ADMIN)
    const load = table(TABLES.load).get(loadId)!
    expect(load.status).toBe('IN_TRANSIT')
    expect(load.statusSource).toBe('SYSTEM')
    expect(load.previousStatus).toBeNull()
  })

  it('restores readyToInvoice to the state the void found it in', async () => {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId)
    table(TABLES.load).set(loadId, {
      ...table(TABLES.load).get(loadId)!,
      status: 'DELIVERED',
      readyToInvoice: true,
    })

    await voidCall(shipmentId, ADMIN)
    expect(table(TABLES.load).get(loadId)!).toMatchObject({
      readyToInvoice: false,
      previousReadyToInvoice: true,
    })

    await unvoidCall(shipmentId, ADMIN)
    const load = table(TABLES.load).get(loadId)!
    expect(load.readyToInvoice).toBe(true)
    expect(load.previousReadyToInvoice).toBeNull()
  })

  it('refuses to unvoid without a fresh CAS token', async () => {
    const { shipmentId } = await createDraft()
    await voidCall(shipmentId, ADMIN)
    await expect(call('UNVOID_SHIPMENT', { shipmentId, reason: 'x' }, ADMIN)).rejects.toThrow(
      /expectedUpdatedAt is required/,
    )
    await expect(
      call('UNVOID_SHIPMENT', { shipmentId, reason: 'x', expectedUpdatedAt: '1999-01-01T00:00:00.000Z' }, ADMIN),
    ).rejects.toThrow(/changed by someone else/)
  })
})

describe('REPOINT_SHIPMENT_CUSTOMER', () => {
  it('refuses every page key and accepts only the owner or ADMIN', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    await expect(
      call('REPOINT_SHIPMENT_CUSTOMER', { shipmentId, customerId: 'cus-2', reason: 'x' }, DISPATCHER),
    ).rejects.toThrow(/requires owner or ADMIN/)
    await expect(
      call('REPOINT_SHIPMENT_CUSTOMER', { shipmentId, customerId: 'cus-2', reason: 'x' }, TMS_USER),
    ).rejects.toThrow(/requires owner or ADMIN/)
  })

  it('refuses an unlinked shipment and names SET_SHIPMENT_CUSTOMER', async () => {
    // CREATE_SHIPMENT needs exactly one of customerId or customerName; a typed name
    // creates an unresolved shipment, which is the only state REPOINT does not serve.
    const unresolved = (await call('CREATE_SHIPMENT', { customerName: 'UNKNOWN CUSTOMER' }, ADMIN)) as { shipment: Row }
    const unresolvedId = String(unresolved.shipment.id)
    seedCustomer({ id: 'cus-2', name: 'SECOND CUSTOMER', status: 'ACTIVE', active: true, creditLimitCents: 10_000_00 })
    await expect(
      call('REPOINT_SHIPMENT_CUSTOMER', {
        shipmentId: unresolvedId,
        customerId: 'cus-2',
        reason: 'x',
        expectedUpdatedAt: table(TABLES.shipment).get(unresolvedId)!.updatedAt,
      }, ADMIN),
    ).rejects.toThrow(/SET_SHIPMENT_CUSTOMER/)
  })

  it('throws INVOICED: when an order has been invoiced', async () => {
    const { shipmentId, orderId } = await createDraft()
    await saveForm(shipmentId)
    seedCustomer({ id: 'cus-2', name: 'SECOND CUSTOMER', status: 'ACTIVE', active: true, creditLimitCents: 10_000_00 })
    table(TABLES.order).set(orderId, {
      ...table(TABLES.order).get(orderId)!,
      arStatus: 'PAID',
      invoiceId: 'inv-901',
      invoiceNumber: 'INV-000901',
    })
    await expect(repointCall(shipmentId, 'cus-2')).rejects.toThrow(/^INVOICED:/)
  })

  it("re-points Bill to with the customer: the old customer's party never stays on the order, the new customer's default takes its place (or none)", async () => {
    const { shipmentId, orderId } = await createDraft()
    await saveForm(shipmentId)
    table(TABLES.order).set(orderId, { ...table(TABLES.order).get(orderId)!, billToId: 'old-customers-party' })
    seedCustomer({ id: 'cus-2', name: 'SECOND CUSTOMER', status: 'ACTIVE', active: true, creditLimitCents: 10_000_00, billToParties: [{ id: 'bt-a', name: 'A' }, { id: 'bt-b', name: 'B', isDefault: true }] })
    const moved = (await repointCall(shipmentId, 'cus-2')) as { orders: Row[] }
    expect(moved.orders[0].billToId).toBe('bt-b')
    seedCustomer({ id: 'cus-3', name: 'THIRD CUSTOMER', status: 'ACTIVE', active: true, creditLimitCents: 10_000_00 })
    const third = (await repointCall(shipmentId, 'cus-3')) as { orders: Row[] }
    expect(third.orders[0].billToId ?? null).toBeNull()
  })

  it('moves Shipment, Order and Load to the new customer and writes one audit row', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    seedCustomer({ id: 'cus-2', name: 'SECOND CUSTOMER', status: 'ACTIVE', active: true, creditLimitCents: 10_000_00 })

    const bundle = (await repointCall(shipmentId, 'cus-2', 'Wrong customer selected')) as {
      shipment: Row
      orders: Row[]
      loads: Row[]
    }
    expect(bundle.shipment.customerId).toBe('cus-2')
    expect(bundle.shipment.customerName).toBe('SECOND CUSTOMER')
    expect(bundle.orders[0].customerId).toBe('cus-2')
    expect(bundle.loads[0].customerId).toBe('cus-2')

    const audit = [...table(TABLES.audit).values()].filter((row) => row.action === 'REPOINT_SHIPMENT_CUSTOMER')
    expect(audit).toHaveLength(1)
    const changes = JSON.parse(String(audit[0].changes))
    expect(changes.fromCustomerId).toBe('cus-1')
    expect(changes.customerId).toBe('cus-2')
    expect(changes.reason).toBe('Wrong customer selected')
  })

  it('refuses to repoint without a fresh CAS token', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    seedCustomer({ id: 'cus-2', name: 'SECOND CUSTOMER', status: 'ACTIVE', active: true, creditLimitCents: 10_000_00 })

    await expect(
      call('REPOINT_SHIPMENT_CUSTOMER', { shipmentId, customerId: 'cus-2', reason: 'x' }, ADMIN),
    ).rejects.toThrow(/expectedUpdatedAt is required/)
    await expect(
      call(
        'REPOINT_SHIPMENT_CUSTOMER',
        { shipmentId, customerId: 'cus-2', reason: 'x', expectedUpdatedAt: '1999-01-01T00:00:00.000Z' },
        ADMIN,
      ),
    ).rejects.toThrow(/changed by someone else/)
  })
})

/** The tag as it stands on both mirrored rows, which must never disagree. */
function tagsOf(shipmentId: string, loadId: string): { shipment: Row; load: Row } {
  const pick = (row: Row): Row => ({
    revDivision: row.revDivision ?? null,
    revSubdivision: row.revSubdivision ?? null,
    revTagSource: row.revTagSource ?? null,
  })
  return {
    shipment: pick(table(TABLES.shipment).get(shipmentId)!),
    load: pick(table(TABLES.load).get(loadId)!),
  }
}

describe('ownership tagging', () => {
  it('resolves each seed rule through the action that triggers it, onto Shipment and Load', async () => {
    const cases: [Row, string, string | null][] = [
      [{ fleetGroup: 'OWNER_OPERATOR' }, 'ASSETS', 'OWNER_OPERATOR'],
      [{ driverType: 'OWNER_OPERATOR' }, 'ASSETS', 'OWNER_OPERATOR'],
      [{ fleetGroup: 'BOX_TRUCK' }, 'ASSETS', 'BOX_TRUCK'],
      [{ fleetGroup: 'LOCAL' }, 'ASSETS', 'LOCAL'],
      // The profile Type (fleetGroup) wins over a driverType that contradicts it (Chad: OWNER_OPERATOR fleet, COMPANY type).
      [{ fleetGroup: 'OWNER_OPERATOR', driverType: 'COMPANY' }, 'ASSETS', 'OWNER_OPERATOR'],
      [{ fleetGroup: 'LOCAL', driverType: 'OWNER_OPERATOR' }, 'ASSETS', 'LOCAL'],
      [{ fleetGroup: 'BOX_TRUCK', driverType: 'OWNER_OPERATOR' }, 'ASSETS', 'BOX_TRUCK'],
      // Our truck, a driver in no program: Ivan Cartage, no subsidiary.
      [{}, 'ASSETS', null],
    ]
    for (const [driver, revDivision, revSubdivision] of cases) {
      const ids = await createDraft()
      await saveForm(ids.shipmentId)
      const driverId = `drv-${revSubdivision ?? 'none'}-${String(driver.driverType ?? '')}`
      seedDriver(driverId, driver)
      await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId })

      const tags = tagsOf(ids.shipmentId, ids.loadId)
      const expected = { revDivision, revSubdivision, revTagSource: 'RULE' }
      expect(tags.shipment, `shipment ${JSON.stringify(driver)}`).toMatchObject(expected)
      expect(tags.load, `load ${JSON.stringify(driver)}`).toMatchObject(expected)
    }
  })

  it('tags BROKERAGE right after an own-fleet assignment, even when the leg index is stale', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    seedDriver('drv-stale', { fleetGroup: 'BOX_TRUCK' })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-stale' })
    expect(tagsOf(ids.shipmentId, ids.loadId).shipment).toMatchObject({
      revDivision: 'ASSETS', revSubdivision: 'BOX_TRUCK',
    })

    // What an eventually-consistent GSI looks like a moment after the write: the
    // own-fleet leg is still ACTIVE on it and comes back first, and the carrier leg
    // ASSIGN_CARRIER is about to write is not on it at all.
    const stale = [...table(TABLES.carrier).values()].map((row) => ({ ...row }))
    send.mockImplementation(async (cmd: MockCommand) => {
      if (cmd.__type === 'Query' && cmd.input.IndexName === 'loadCarriersByShipmentId') {
        return { Items: stale.map((row) => marshall(row, { removeUndefinedValues: true })) }
      }
      return runCommand(cmd)
    })

    await call('ASSIGN_CARRIER', { loadId: ids.loadId, carrierName: 'RELIABLE XPRESS', carrierRateCents: 150_000 })

    expect(tagsOf(ids.shipmentId, ids.loadId)).toMatchObject({
      shipment: { revDivision: 'BROKERAGE', revSubdivision: null, revTagSource: 'RULE' },
      load: { revDivision: 'BROKERAGE', revTagSource: 'RULE' },
    })
  })

  it('tags an outside carrier BROKERAGE, and CAR_SHIPPING when the customer is Auto Shipper', async () => {
    seedBookableCarrier('car-1')
    const plain = await sourcingLoad()
    await call('BOOK_CARRIER', {
      loadId: plain.loadId,
      expectedUpdatedAt: table(TABLES.load).get(plain.loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
    })
    expect(tagsOf(plain.shipmentId, plain.loadId).shipment).toMatchObject({
      revDivision: 'BROKERAGE', revSubdivision: null, revTagSource: 'RULE',
    })

    // The CAR_SHIPPING seed rule keys on the customer, not reference text. The
    // placeholder id is what `src/lib/ownership.ts` ships until the directory
    // Lambda resolves it against a real Auto Shipper customer.
    seedCustomer({ id: 'auto-shipper-id-resolved-at-seed', name: 'Auto Shipper' })
    const autoShipper = (await call('CREATE_SHIPMENT', { customerId: 'auto-shipper-id-resolved-at-seed' })) as {
      shipment: Row
      loads: Row[]
    }
    const shipmentId = String(autoShipper.shipment.id)
    const loadId = String(autoShipper.loads[0].id)
    await saveForm(shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    const tags = tagsOf(shipmentId, loadId)
    expect(tags.shipment).toMatchObject({ revDivision: 'CAR_SHIPPING', revTagSource: 'RULE' })
    expect(tags.load).toMatchObject({ revDivision: 'CAR_SHIPPING', revTagSource: 'RULE' })
  })

  it('an intake-held ASSETS tag follows the driver: Local, Owner Operator, Box Truck, and back to plain Assets', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SET_REV_TAG', { shipmentId: ids.shipmentId, divisionCode: 'ASSETS', source: 'INTAKE' }, ADMIN)
    expect(tagsOf(ids.shipmentId, ids.loadId).shipment).toMatchObject({ revDivision: 'ASSETS', revSubdivision: null, revTagSource: 'INTAKE' })

    seedDriver('drv-local', { fleetGroup: 'LOCAL' })
    seedDriver('drv-box', { fleetGroup: 'BOX_TRUCK' })
    seedDriver('drv-oo', { fleetGroup: 'OWNER_OPERATOR' })
    for (const [driverId, sub] of [['drv-local', 'LOCAL'], ['drv-oo', 'OWNER_OPERATOR'], ['drv-box', 'BOX_TRUCK']] as const) {
      await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId })
      const tags = tagsOf(ids.shipmentId, ids.loadId)
      expect(tags.shipment).toMatchObject({ revDivision: 'ASSETS', revSubdivision: sub, revTagSource: 'INTAKE' })
      expect(tags.load).toMatchObject({ revDivision: 'ASSETS', revSubdivision: sub, revTagSource: 'INTAKE' })
    }
  })

  it('a hand-picked subdivision is not overwritten by a driver change', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SET_REV_TAG', { shipmentId: ids.shipmentId, divisionCode: 'ASSETS', subdivisionCode: 'BOX_TRUCK', source: 'INTAKE' }, ADMIN)
    seedDriver('drv-local', { fleetGroup: 'LOCAL' })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-local' })
    expect(tagsOf(ids.shipmentId, ids.loadId).shipment).toMatchObject({ revDivision: 'ASSETS', revSubdivision: 'BOX_TRUCK', revTagSource: 'HAND' })
  })

  it('keeps a hand tag through a carrier change, and CLEAR_REV_TAG gives the rules back', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SET_REV_TAG', { shipmentId: ids.shipmentId, divisionCode: 'CAR_SHIPPING' }, ADMIN)
    expect(table(TABLES.shipment).get(ids.shipmentId)!.revTaggedBy).toBe('admin@bcatcorp.com')

    seedDriver('drv-oo', { fleetGroup: 'OWNER_OPERATOR' })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-oo' })
    // The rules would say ASSETS/OWNER_OPERATOR. A person said otherwise.
    const held = tagsOf(ids.shipmentId, ids.loadId)
    expect(held.shipment).toMatchObject({ revDivision: 'CAR_SHIPPING', revTagSource: 'HAND' })
    expect(held.load).toMatchObject({ revDivision: 'CAR_SHIPPING', revTagSource: 'HAND' })

    await call('CLEAR_REV_TAG', { shipmentId: ids.shipmentId }, ADMIN)
    const freed = tagsOf(ids.shipmentId, ids.loadId)
    expect(freed.shipment).toMatchObject({
      revDivision: 'ASSETS', revSubdivision: 'OWNER_OPERATOR', revTagSource: 'RULE',
    })
    expect(freed.load).toMatchObject({ revDivision: 'ASSETS', revSubdivision: 'OWNER_OPERATOR' })
    expect(table(TABLES.shipment).get(ids.shipmentId)!.revTaggedBy).toBeNull()
  })

  it('refuses a hand tag that is not a live division, or a subsidiary of another parent', async () => {
    const { shipmentId } = await createDraft()
    await expect(
      call('SET_REV_TAG', { shipmentId, divisionCode: 'NOPE' }, ADMIN),
    ).rejects.toThrow(/Unknown or archived division: NOPE/)
    await expect(
      call('SET_REV_TAG', { shipmentId, divisionCode: 'BROKERAGE', subdivisionCode: 'BOX_TRUCK' }, ADMIN),
    ).rejects.toThrow(/BOX_TRUCK is not part of BROKERAGE/)
    await expect(
      call('SET_REV_TAG', { shipmentId, divisionCode: 'OWNER_OPERATOR' }, ADMIN),
    ).rejects.toThrow(/is a subdivision/)
  })

  it('keeps the sales rep on the shipment, the load and the order', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    table('UserProfile-test').set('amanda', { id: 'amanda', role: 'CUSTOMER_REP' })
    await call('SET_SALES_REP', { shipmentId: ids.shipmentId, repId: 'amanda' }, ADMIN)
    expect(table(TABLES.shipment).get(ids.shipmentId)!.salesRepId).toBe('amanda')
    expect(table(TABLES.load).get(ids.loadId)!.salesRepId).toBe('amanda')
    expect(table(TABLES.order).get(ids.orderId)!.customerRepId).toBe('amanda')
  })

  it('maps Aljex codes and reassigns by sales rep code like SET_SALES_REP: idempotent, audited, voided untouched, owner/ADMIN only', async () => {
    table('UserProfile-test').set('amanda', { id: 'amanda', name: 'Amanda', role: 'CUSTOMER_REP' })
    const seed = (id: string, extra: Row) => {
      table(TABLES.shipment).set(id, { id, number: id, status: 'DELIVERED', salesRepCode: '005', version: 1, ...extra })
      table(TABLES.order).set(`o-${id}`, { id: `o-${id}`, shipmentId: id, version: 1 })
      table(TABLES.load).set(`l-${id}`, { id: `l-${id}`, shipmentId: id })
    }
    seed('s1', { createdByCode: 'KB' })
    seed('s2', { salesRepId: 'amanda' })
    seed('s3', { voidedAt: '2026-10-29T00:00:00Z' })
    seed('s4', { salesRepCode: '003' })

    await expect(call('LIST_ALJEX_CODES', {})).rejects.toThrow(/requires owner or ADMIN/)
    await expect(call('SET_ALJEX_CODE_MAP', { kind: 'SALES_REP', code: '005', userId: 'nobody' }, ADMIN)).rejects.toThrow(/user profile/)

    const before = (await call('LIST_ALJEX_CODES', {}, ADMIN)) as { codes: Row[] }
    expect(before.codes.find((c) => c.kind === 'SALES_REP' && c.code === '005')).toMatchObject({ shipmentCount: 3, userId: null, pendingCount: 0 })
    expect(before.codes.find((c) => c.kind === 'STAFF' && c.code === 'KB')).toMatchObject({ shipmentCount: 1 })

    const preview = await call('REASSIGN_SHIPMENTS_BY_REP_CODE', { code: '005', repId: 'amanda', dryRun: true }, ADMIN) as Row
    expect(preview).toMatchObject({ matched: 3, updated: 1, skippedAlreadyAssigned: 1, skippedVoided: 1, hasMore: false })
    expect(table(TABLES.shipment).get('s1')!.salesRepId).toBeUndefined()

    const done = await call('REASSIGN_SHIPMENTS_BY_REP_CODE', { code: '005', repId: 'amanda' }, ADMIN) as Row
    expect(done).toMatchObject({ updated: 1, failed: [] })
    expect(table(TABLES.shipment).get('s1')!.salesRepId).toBe('amanda')
    expect(table(TABLES.order).get('o-s1')!.customerRepId).toBe('amanda')
    expect(table(TABLES.load).get('l-s1')!.salesRepId).toBe('amanda')
    expect(table(TABLES.shipment).get('s3')!.salesRepId).toBeUndefined()
    expect(table(TABLES.shipment).get('s4')!.salesRepId).toBeUndefined()
    expect([...table('AuditLog-test').values()].some((a) => a.entityId === 's1' && a.action === 'SET_SALES_REP')).toBe(true)

    const again = await call('REASSIGN_SHIPMENTS_BY_REP_CODE', { code: '005', repId: 'amanda' }, ADMIN) as Row
    expect(again).toMatchObject({ updated: 0, skippedAlreadyAssigned: 2 })
    const after = (await call('LIST_ALJEX_CODES', {}, ADMIN)) as { codes: Row[] }
    expect(after.codes.find((c) => c.kind === 'SALES_REP' && c.code === '005')).toMatchObject({ userId: 'amanda', userName: 'Amanda', pendingCount: 0 })
  })

  it('mirrors carrier rep onto every leg and active assignment, but not historical assignments', async () => {
    const ids = await createDraft()
    table('UserProfile-test').set('carrier-rep', { id: 'carrier-rep', role: 'CARRIER_REP' })
    table(TABLES.load).set('leg-two', { ...table(TABLES.load).get(ids.loadId)!, id: 'leg-two' })
    for (const [id, loadId, status] of [['active-one', ids.loadId, 'ACTIVE'], ['active-two', 'leg-two', 'ACTIVE'], ['old', ids.loadId, 'BOUNCED']]) {
      table(TABLES.carrier).set(id, { id, loadId, shipmentId: ids.shipmentId, status, carrierRepId: 'old-rep' })
    }
    await call('ASSIGN_CARRIER_REP', { shipmentId: ids.shipmentId, repId: 'carrier-rep', teamKey: 'EAST' }, ADMIN)
    expect(table(TABLES.shipment).get(ids.shipmentId)).toMatchObject({ carrierRepId: 'carrier-rep', carrierTeamKey: 'EAST' })
    expect([ids.loadId, 'leg-two'].map((id) => table(TABLES.load).get(id)!.carrierRepId)).toEqual(['carrier-rep', 'carrier-rep'])
    expect(['active-one', 'active-two', 'old'].map((id) => table(TABLES.carrier).get(id)!.carrierRepId)).toEqual(['carrier-rep', 'carrier-rep', 'old-rep'])
    await call('ASSIGN_CARRIER_REP', { shipmentId: ids.shipmentId, teamKey: 'WEST' }, ADMIN)
    expect(table(TABLES.shipment).get(ids.shipmentId)).toMatchObject({ carrierRepId: 'carrier-rep', carrierTeamKey: 'WEST' })
    Object.assign(table(TABLES.shipment).get(ids.shipmentId)!, { voidedAt: '2026-10-29T00:00:00Z' })
    await expect(call('ASSIGN_CARRIER_REP', { shipmentId: ids.shipmentId, repId: null }, ADMIN)).rejects.toThrow(/voided/)
    expect(table(TABLES.load).get(ids.loadId)!.carrierRepId).toBe('carrier-rep')
  })

  it('refuses missing profiles and non-carrier reps without changing the assignment', async () => {
    const ids = await createDraft()
    table('UserProfile-test').set('sales', { id: 'sales', role: 'CUSTOMER_REP' })
    await expect(call('ASSIGN_CARRIER_REP', { shipmentId: ids.shipmentId, repId: 'missing' }, ADMIN)).rejects.toThrow(/user profile/)
    await expect(call('ASSIGN_CARRIER_REP', { shipmentId: ids.shipmentId, repId: 'sales' }, ADMIN)).rejects.toThrow(/not a carrier rep/)
    await expect(call('SET_SALES_REP', { shipmentId: ids.shipmentId, repId: 'missing' }, ADMIN)).rejects.toThrow(/user profile/)
    expect(table(TABLES.shipment).get(ids.shipmentId)!.carrierRepId).toBeUndefined()
  })

  it('previews the rules without writing anything', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    seedDriver('drv-box', { fleetGroup: 'BOX_TRUCK' })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-box' })
    await call('SET_REV_TAG', { shipmentId: ids.shipmentId, divisionCode: 'BROKERAGE' }, ADMIN)
    const before = table(TABLES.shipment).get(ids.shipmentId)!.updatedAt

    const preview = (await call('TEST_OWNERSHIP_RULES', { shipmentId: ids.shipmentId })) as {
      context: Row
      resolution: Row
      current: Row
    }
    expect(preview.context).toMatchObject({ carrierId: 'OWN_FLEET', driverFleetGroup: 'BOX_TRUCK' })
    expect(preview.resolution).toMatchObject({ revDivision: 'ASSETS', revSubdivision: 'BOX_TRUCK' })
    expect(preview.current).toMatchObject({ revDivision: 'BROKERAGE', revTagSource: 'HAND' })
    expect(table(TABLES.shipment).get(ids.shipmentId)!.updatedAt).toBe(before)
  })

  it('counts a dry-run retag without writing, then writes it', async () => {
    const hand = await createDraft()
    await saveForm(hand.shipmentId)
    await call('SET_REV_TAG', { shipmentId: hand.shipmentId, divisionCode: 'CAR_SHIPPING' }, ADMIN)

    const rules = await createDraft()
    await saveForm(rules.shipmentId)
    // Untag it behind the router's back: a row the backfill wrote before Step R.
    table(TABLES.shipment).set(rules.shipmentId, {
      ...table(TABLES.shipment).get(rules.shipmentId)!,
      revDivision: undefined, revSubdivision: undefined, revTagSource: undefined, revRuleId: undefined,
    })
    table(TABLES.load).set(rules.loadId, {
      ...table(TABLES.load).get(rules.loadId)!,
      revDivision: undefined, revTagSource: undefined,
    })

    const voided = await createDraft()
    await voidCall(voided.shipmentId, ADMIN)

    const dry = (await call('RETAG_SHIPMENTS', { dryRun: true }, ADMIN)) as {
      dryRun: boolean; scanned: number; changed: number; handTagged: number
      byDivision: Record<string, number>; bySubdivision: Record<string, number>
    }
    // The voided shipment is not work; the hand-tagged one is counted, not rewritten.
    expect(dry).toMatchObject({ dryRun: true, scanned: 2, changed: 1, handTagged: 1 })
    expect(dry.byDivision).toEqual({ CAR_SHIPPING: 1, BROKERAGE: 1 })
    expect(table(TABLES.shipment).get(rules.shipmentId)!.revDivision).toBeUndefined()

    const applied = (await call('RETAG_SHIPMENTS', { dryRun: false }, ADMIN)) as { changed: number }
    expect(applied.changed).toBe(1)
    expect(tagsOf(rules.shipmentId, rules.loadId).shipment).toMatchObject({
      revDivision: 'BROKERAGE', revTagSource: 'RULE',
    })
    expect(table(TABLES.load).get(rules.loadId)!.revDivision).toBe('BROKERAGE')
    // A hand tag is never rewritten by a retag.
    expect(table(TABLES.shipment).get(hand.shipmentId)!.revTagSource).toBe('HAND')
  })

  it('keeps RETAG_SHIPMENTS and the tag actions behind the right keys', async () => {
    const { shipmentId } = await createDraft()
    await expect(call('RETAG_SHIPMENTS', { dryRun: true }, TMS_USER)).rejects.toThrow(/requires owner or ADMIN/)
    // Tagging one shipment is dispatch work, not an admin act.
    const tagged = (await call('SET_REV_TAG', { shipmentId, divisionCode: 'BROKERAGE' }, TMS_USER)) as { shipment: Row }
    expect(tagged.shipment.revTaggedBy).toBe('broker@bcatcorp.com')
  })

  it('mirrors the customer’s default rep onto the shipment and the load', async () => {
    seedCustomer({ defaultSalesRepId: 'amanda' })
    const ids = await createDraft()
    expect(table(TABLES.shipment).get(ids.shipmentId)!.salesRepId).toBe('amanda')
    expect(table(TABLES.order).get(ids.orderId)!.customerRepId).toBe('amanda')
    expect(table(TABLES.load).get(ids.loadId)!.salesRepId).toBe('amanda')
  })

  it('defaults the rep from the primary account owner and the bill-to from the customer, and leaves both empty without them', async () => {
    const create = async (): Promise<{ shipment: Row; orders: Row[] }> =>
      (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { shipment: Row; orders: Row[] }

    seedCustomer({ accountOwnerIds: ['owner@bcatcorp.com'], billToParties: [{ id: 'bt-a' }, { id: 'bt-b', isDefault: true }] })
    const withDefaults = await create()
    expect(withDefaults.shipment.salesRepId).toBe('owner@bcatcorp.com')
    expect(withDefaults.orders[0]).toMatchObject({ customerRepId: 'owner@bcatcorp.com', billToId: 'bt-b' })

    seedCustomer({ accountOwnerIds: [], billToParties: [{ id: 'bt-a' }, { id: 'bt-b' }] })
    const without = await create()
    expect(without.shipment.salesRepId ?? null).toBeNull()
    expect(without.orders[0].billToId ?? null).toBeNull()
  })
})

// ── Step V: the tracker ─────────────────────────────────────────────────────

describe('tracker assignee', () => {
  const profiles = () => table('UserProfile-test')
  beforeEach(() => {
    profiles().set('tess', { id: 'tess', role: 'CUSTOMER_REP', status: 'ACTIVE' })
    profiles().set('gone', { id: 'gone', role: 'CUSTOMER_REP', status: 'INACTIVE' })
  })

  it('copies the customer default tracker on create, and yields null for an inactive, missing or absent one without failing', async () => {
    seedCustomer({ defaultTrackerId: 'tess' })
    const a = await createDraft()
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackerId).toBe('tess')

    seedCustomer({ defaultTrackerId: 'gone' })
    const b = await createDraft()
    expect(table(TABLES.shipment).get(b.shipmentId)!.trackerId).toBeNull()

    seedCustomer({ defaultTrackerId: 'never-existed' })
    const c = await createDraft()
    expect(table(TABLES.shipment).get(c.shipmentId)!.trackerId).toBeNull()

    seedCustomer({})
    const d = await createDraft()
    expect(table(TABLES.shipment).get(d.shipmentId)!.trackerId).toBeNull()
  })

  it('assigns, clears and audits one row per shipment; bulk skips voided and missing ids with a reason', async () => {
    const a = await createDraft()
    const b = await createDraft()
    const v = await createDraft()
    Object.assign(table(TABLES.shipment).get(v.shipmentId)!, { voidedAt: '2026-10-29T00:00:00Z' })

    const result = (await call('ASSIGN_TRACKER', {
      shipmentIds: [a.shipmentId, b.shipmentId, v.shipmentId, 'shp-missing'],
      trackerId: 'tess',
    }, TMS_USER)) as { updated: string[]; skipped: { shipmentId: string; reason: string }[] }
    expect(result.updated).toEqual([a.shipmentId, b.shipmentId])
    expect(result.skipped).toEqual([
      { shipmentId: v.shipmentId, reason: 'Shipment is voided' },
      { shipmentId: 'shp-missing', reason: 'Shipment not found' },
    ])
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackerId).toBe('tess')
    expect(table(TABLES.shipment).get(v.shipmentId)!.trackerId ?? null).toBeNull()
    const audits = [...table(TABLES.audit).values()].filter((row) => row.action === 'ASSIGN_TRACKER')
    expect(audits.map((row) => row.entityId).sort()).toEqual([a.shipmentId, b.shipmentId].sort())
    expect(JSON.parse(String(audits.find((row) => row.entityId === a.shipmentId)!.changes))).toEqual({ from: null, to: 'tess', batch: true })

    await call('ASSIGN_TRACKER', { shipmentIds: [a.shipmentId], trackerId: null }, TMS_USER)
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackerId).toBeNull()
  })

  it('refuses an inactive or unknown tracker per shipment and a caller without TMS access', async () => {
    const a = await createDraft()
    for (const trackerId of ['gone', 'never-existed']) {
      const r = (await call('ASSIGN_TRACKER', { shipmentIds: [a.shipmentId], trackerId }, TMS_USER)) as {
        updated: string[]
        skipped: { reason: string }[]
      }
      expect(r.updated).toEqual([])
      expect(r.skipped[0].reason).toBe('Tracker is not an active user profile')
    }
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackerId ?? null).toBeNull()
    await expect(call('ASSIGN_TRACKER', { shipmentIds: [a.shipmentId], trackerId: 'tess' }, OUTSIDER)).rejects.toThrow(/page-loads/)
  })

  it('sets, clears and audits a per-shipment tracking override without touching other shipments', async () => {
    const a = await createDraft()
    const other = await createDraft()

    const set = (await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { mode: 'MANUAL', driverSms: 'PERSONAL' } }, TMS_USER)) as { shipment: Row }
    expect(set.shipment.trackingPrefs).toEqual({ mode: 'MANUAL', driverSms: 'PERSONAL' })
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackingPrefs).toEqual({ mode: 'MANUAL', driverSms: 'PERSONAL' })
    expect(table(TABLES.shipment).get(other.shipmentId)!.trackingPrefs ?? null).toBeNull()

    // A null key inherits, so an all-null override is no override.
    await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { mode: null, method: null } }, TMS_USER)
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackingPrefs ?? null).toBeNull()

    await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { method: 'EMAIL' } }, TMS_USER)
    await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: null }, TMS_USER)
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackingPrefs ?? null).toBeNull()

    const audits = [...table(TABLES.audit).values()]
      .filter((row) => row.action === 'SET_TRACKING_PREFS' && row.entityId === a.shipmentId)
      .map((row) => JSON.parse(String(row.changes)))
    expect(audits).toHaveLength(4)
    expect(audits).toContainEqual({ from: null, to: { mode: 'MANUAL', driverSms: 'PERSONAL' } })
    expect(audits).toContainEqual({ from: { method: 'EMAIL' }, to: null })
  })

  it('flags and clears detention: the server stamps who and when, works out hours, and logs both in Activity', async () => {
    const a = await createDraft()
    const other = await createDraft()
    const set = (await call('SET_DETENTION_FLAG', {
      shipmentId: a.shipmentId,
      flag: { stopType: 'delivery', stopLabel: 'Delivery · IFF - GENECOR', arrivedAt: '2026-11-16T13:00:00.000Z', departedAt: '2026-11-16T16:30:00.000Z', note: 'No door', flaggedBy: 'spoof@x.com' },
    }, TMS_USER)) as { shipment: Row }
    const stored = set.shipment.detentionFlag as Record<string, unknown>
    expect(stored).toMatchObject({ stopType: 'delivery', stopLabel: 'Delivery · IFF - GENECOR', hours: 3.5, note: 'No door' })
    expect(stored.flaggedBy).not.toBe('spoof@x.com')
    expect(typeof stored.flaggedAt).toBe('string')
    expect(table(TABLES.shipment).get(other.shipmentId)!.detentionFlag ?? null).toBeNull()

    await expect(call('SET_DETENTION_FLAG', { shipmentId: a.shipmentId, flag: { stopType: 'dock' } }, TMS_USER)).rejects.toThrow(/pickup or the delivery/)
    await expect(call('SET_DETENTION_FLAG', { shipmentId: a.shipmentId }, TMS_USER)).rejects.toThrow(/flag is required/)

    await call('SET_DETENTION_FLAG', { shipmentId: a.shipmentId, flag: null }, TMS_USER)
    expect(table(TABLES.shipment).get(a.shipmentId)!.detentionFlag ?? null).toBeNull()

    const actions = [...table(TABLES.audit).values()].filter((row) => row.entityId === a.shipmentId).map((row) => row.action)
    expect(actions).toContain('FLAG_DETENTION')
    expect(actions).toContain('CLEAR_DETENTION')
  })

  it('flags to void and clears it: a reason is required, the server stamps who and when, the shipment stays live, and each change is logged in Activity', async () => {
    const a = await createDraft()
    const other = await createDraft()
    const set = (await call('SET_TO_VOID_FLAG', {
      shipmentId: a.shipmentId,
      flag: { reason: 'Duplicate of 14872', note: 'Same PO', flaggedBy: 'spoof@x.com' },
    }, TMS_USER)) as { shipment: Row }
    const stored = set.shipment.toVoidFlag as Record<string, unknown>
    expect(stored).toMatchObject({ reason: 'Duplicate of 14872', note: 'Same PO' })
    expect(stored.flaggedBy).not.toBe('spoof@x.com')
    expect(typeof stored.flaggedAt).toBe('string')
    // A review marker only: nothing is voided, and the other shipment is untouched.
    expect(set.shipment.voidedAt ?? null).toBeNull()
    expect(table(TABLES.shipment).get(other.shipmentId)!.toVoidFlag ?? null).toBeNull()

    await expect(call('SET_TO_VOID_FLAG', { shipmentId: a.shipmentId, flag: { note: 'x' } }, TMS_USER)).rejects.toThrow(/say why/)
    await expect(call('SET_TO_VOID_FLAG', { shipmentId: a.shipmentId }, TMS_USER)).rejects.toThrow(/flag is required/)
    await expect(call('SET_TO_VOID_FLAG', { shipmentId: a.shipmentId, flag: { reason: 'x' } }, OUTSIDER)).rejects.toThrow(/Forbidden/)

    await call('SET_TO_VOID_FLAG', { shipmentId: a.shipmentId, flag: null }, TMS_USER)
    expect(table(TABLES.shipment).get(a.shipmentId)!.toVoidFlag ?? null).toBeNull()

    const actions = [...table(TABLES.audit).values()].filter((row) => row.entityId === a.shipmentId).map((row) => row.action)
    expect(actions).toContain('FLAG_TO_VOID')
    expect(actions).toContain('CLEAR_TO_VOID')
  })

  it('refuses to flag a voided shipment to void', async () => {
    const a = await createDraft()
    await call('VOID_SHIPMENT', { shipmentId: a.shipmentId, reason: 'Duplicate', expectedUpdatedAt: String(table(TABLES.shipment).get(a.shipmentId)!.updatedAt) }, ADMIN)
    await expect(call('SET_TO_VOID_FLAG', { shipmentId: a.shipmentId, flag: { reason: 'x' } }, TMS_USER)).rejects.toThrow(/voided/)
  })

  it('flags and clears waiting-for-TONU: the server stamps who and when, both flags can stand together, and each is logged in Activity', async () => {
    const a = await createDraft()
    const other = await createDraft()
    await call('SET_DETENTION_FLAG', { shipmentId: a.shipmentId, flag: { stopType: 'pickup' } }, TMS_USER)
    const set = (await call('SET_TONU_FLAG', {
      shipmentId: a.shipmentId,
      flag: { note: 'Shipper cancelled', amount: '250', flaggedBy: 'spoof@x.com' },
    }, TMS_USER)) as { shipment: Row }
    const stored = set.shipment.tonuFlag as Record<string, unknown>
    expect(stored).toMatchObject({ note: 'Shipper cancelled', amount: 250 })
    expect(stored.flaggedBy).not.toBe('spoof@x.com')
    expect(typeof stored.flaggedAt).toBe('string')
    // Detention stays put, and the other shipment is untouched.
    expect(table(TABLES.shipment).get(a.shipmentId)!.detentionFlag).toMatchObject({ stopType: 'pickup' })
    expect(table(TABLES.shipment).get(other.shipmentId)!.tonuFlag ?? null).toBeNull()

    await expect(call('SET_TONU_FLAG', { shipmentId: a.shipmentId, flag: { amount: -1 } }, TMS_USER)).rejects.toThrow(/amount/)
    await expect(call('SET_TONU_FLAG', { shipmentId: a.shipmentId }, TMS_USER)).rejects.toThrow(/flag is required/)

    await call('SET_TONU_FLAG', { shipmentId: a.shipmentId, flag: null }, TMS_USER)
    expect(table(TABLES.shipment).get(a.shipmentId)!.tonuFlag ?? null).toBeNull()
    expect(table(TABLES.shipment).get(a.shipmentId)!.detentionFlag).toMatchObject({ stopType: 'pickup' })

    const actions = [...table(TABLES.audit).values()].filter((row) => row.entityId === a.shipmentId).map((row) => row.action)
    expect(actions).toContain('FLAG_TONU')
    expect(actions).toContain('CLEAR_TONU')
  })

  describe('FLAG_ACCESSORIAL_FROM_DRIVER_DOC (a driver note that says "Detention pay")', () => {
    const asDriverApp = (input: Row) =>
      handler({ arguments: { action: 'FLAG_ACCESSORIAL_FROM_DRIVER_DOC', input: JSON.stringify(input) }, systemCaller: 'driver-app-api' } as never) as Promise<Row>

    it('raises the detention flag the strip, list and calendar read, naming the driver, and logs it in Activity', async () => {
      const a = await createDraft()
      const other = await createDraft()
      const res = (await asDriverApp({
        shipmentId: a.shipmentId, kind: 'DETENTION', submissionId: 'sub-1', driverName: 'Joshua Kly',
        stopId: 'stop-1', stopLabel: 'Pickup — INGREDION INC', stopType: 'pickup', note: 'Driver note: "Detention pay" — Joshua Kly, driver app',
      })) as { flagged?: string }
      expect(res.flagged).toBe('DETENTION')
      const stored = table(TABLES.shipment).get(a.shipmentId)!.detentionFlag as Record<string, unknown>
      expect(stored).toMatchObject({ stopType: 'pickup', stopLabel: 'Pickup — INGREDION INC', flaggedBy: 'Driver app · Joshua Kly', source: 'DRIVER_DOC', submissionId: 'sub-1' })
      expect(typeof stored.flaggedAt).toBe('string')
      // The same parser the UI uses reads it.
      expect(table(TABLES.shipment).get(other.shipmentId)!.detentionFlag ?? null).toBeNull()
      const audit = [...table(TABLES.audit).values()].filter((row) => row.entityId === a.shipmentId && row.action === 'FLAG_DETENTION_AUTO')
      expect(audit).toHaveLength(1)
      expect(JSON.parse(String(audit[0].changes))).toMatchObject({ submissionId: 'sub-1', driverName: 'Joshua Kly' })
    })

    it('never overwrites or duplicates a flag that is already standing, and staff can still clear it', async () => {
      const a = await createDraft()
      await call('SET_DETENTION_FLAG', { shipmentId: a.shipmentId, flag: { stopType: 'delivery', note: 'Set by dispatch' } }, TMS_USER)
      const res = (await asDriverApp({ shipmentId: a.shipmentId, kind: 'DETENTION', submissionId: 'sub-2', driverName: 'Joshua Kly', stopType: 'pickup' })) as { skipped?: string }
      expect(res.skipped).toBe('ALREADY_FLAGGED')
      expect(table(TABLES.shipment).get(a.shipmentId)!.detentionFlag).toMatchObject({ stopType: 'delivery', note: 'Set by dispatch' })
      expect([...table(TABLES.audit).values()].filter((row) => row.entityId === a.shipmentId && row.action === 'FLAG_DETENTION_AUTO')).toHaveLength(0)

      await call('SET_DETENTION_FLAG', { shipmentId: a.shipmentId, flag: null }, TMS_USER)
      expect(table(TABLES.shipment).get(a.shipmentId)!.detentionFlag ?? null).toBeNull()
    })

    it('raises the TONU flag the same way, beside a detention flag', async () => {
      const a = await createDraft()
      await asDriverApp({ shipmentId: a.shipmentId, kind: 'DETENTION', submissionId: 'sub-3', driverName: 'Joshua Kly', stopType: 'delivery' })
      await asDriverApp({ shipmentId: a.shipmentId, kind: 'TONU', submissionId: 'sub-3', driverName: 'Joshua Kly', note: 'TONU' })
      const shipment = table(TABLES.shipment).get(a.shipmentId)!
      expect(shipment.detentionFlag).toMatchObject({ stopType: 'delivery' })
      expect(shipment.tonuFlag).toMatchObject({ note: 'TONU', flaggedBy: 'Driver app · Joshua Kly', source: 'DRIVER_DOC' })
      const actions = [...table(TABLES.audit).values()].filter((row) => row.entityId === a.shipmentId).map((row) => row.action)
      expect(actions).toContain('FLAG_DETENTION_AUTO')
      expect(actions).toContain('FLAG_TONU_AUTO')
    })

    it('skips a voided shipment and refuses an unknown kind or shipment', async () => {
      const a = await createDraft()
      table(TABLES.shipment).get(a.shipmentId)!.voidedAt = '2026-11-18T12:00:00.000Z'
      const res = (await asDriverApp({ shipmentId: a.shipmentId, kind: 'DETENTION', submissionId: 'sub-4', driverName: 'Joshua Kly' })) as { skipped?: string }
      expect(res.skipped).toBe('VOIDED')
      expect(table(TABLES.shipment).get(a.shipmentId)!.detentionFlag ?? null).toBeNull()

      const b = await createDraft()
      await expect(asDriverApp({ shipmentId: b.shipmentId, kind: 'LUMPER', submissionId: 'sub-5', driverName: 'x' })).rejects.toThrow(/DETENTION.*TONU/)
      await expect(asDriverApp({ shipmentId: 'nope', kind: 'DETENTION', submissionId: 'sub-6', driverName: 'x' })).rejects.toThrow(/Shipment not found/)
    })

    it('is for the driver app Lambda only: staff and other system callers are refused', async () => {
      const a = await createDraft()
      await expect(call('FLAG_ACCESSORIAL_FROM_DRIVER_DOC', { shipmentId: a.shipmentId, kind: 'DETENTION', submissionId: 's', driverName: 'x' }, TMS_USER)).rejects.toThrow(/driver app Lambda only/)
      await expect(
        handler({ arguments: { action: 'FLAG_ACCESSORIAL_FROM_DRIVER_DOC', input: JSON.stringify({ shipmentId: a.shipmentId, kind: 'DETENTION' }) }, systemCaller: 'tracking-api' } as never),
      ).rejects.toThrow()
      expect(table(TABLES.shipment).get(a.shipmentId)!.detentionFlag ?? null).toBeNull()
    })
  })

  it('confirms a load\'s tracking mode: the server stamps who and when, later edits keep it, clearing drops it, NONE is allowed', async () => {
    const a = await createDraft()
    const done = (await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { mode: 'NONE', confirmed: true } }, TMS_USER)) as { shipment: Row }
    const stored = done.shipment.trackingPrefs as Record<string, unknown>
    expect(stored).toMatchObject({ mode: 'NONE' })
    expect(typeof stored.confirmedAt).toBe('string')
    expect(typeof stored.confirmedBy).toBe('string')

    await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { mode: 'AGENT', method: 'SMS' } }, TMS_USER)
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackingPrefs).toMatchObject({ mode: 'AGENT', method: 'SMS', confirmedAt: stored.confirmedAt })

    await expect(call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { mode: 'AGENT', confirmedAt: '2020-01-01T00:00:00Z' } }, TMS_USER)).rejects.toThrow(/Unknown tracking preference/)
    await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: null }, TMS_USER)
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackingPrefs ?? null).toBeNull()
  })

  it('writes a per-carrier tracking override on the LoadCarrier, with the same stamping, leaving the shipment alone', async () => {
    const a = await createDraft()
    await call('ASSIGN_CARRIER', { loadId: a.loadId, carrierName: 'SWIFT', carrierMc: '123456', carrierRateCents: 100_000 })
    const lcId = String([...table(TABLES.carrier).values()].find((c) => c.loadId === a.loadId && c.status === 'ACTIVE')!.id)
    const other = await createDraft()

    const done = (await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, loadCarrierId: lcId, prefs: { mode: 'MANUAL', confirmed: true } }, TMS_USER)) as { loadCarrier: Row }
    const stored = table(TABLES.carrier).get(lcId)!.trackingPrefs as Record<string, unknown>
    expect(done.loadCarrier.trackingPrefs).toEqual(stored)
    expect(stored).toMatchObject({ mode: 'MANUAL' })
    expect(typeof stored.confirmedAt).toBe('string')
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackingPrefs ?? null).toBeNull()

    await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, loadCarrierId: lcId, prefs: { method: 'SMS' } }, TMS_USER)
    expect(table(TABLES.carrier).get(lcId)!.trackingPrefs).toMatchObject({ method: 'SMS', confirmedAt: stored.confirmedAt })
    await expect(call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, loadCarrierId: lcId, prefs: { mode: 'AGENT', confirmedAt: 'x' } }, TMS_USER)).rejects.toThrow(/Unknown tracking preference/)
    // A carrier of another shipment is refused.
    await expect(call('SET_TRACKING_PREFS', { shipmentId: other.shipmentId, loadCarrierId: lcId, prefs: { mode: 'AGENT' } }, TMS_USER)).rejects.toThrow(/not found on this shipment/)

    await call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, loadCarrierId: lcId, prefs: null }, TMS_USER)
    expect(table(TABLES.carrier).get(lcId)!.trackingPrefs ?? null).toBeNull()
  })

  it('refuses a tracking override from an outsider, on a voided shipment, or with a value outside the enums', async () => {
    const a = await createDraft()
    await expect(call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { mode: 'MANUAL' } }, OUTSIDER)).rejects.toThrow(/page-loads/)
    await expect(call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { mode: 'ROBOT' } }, TMS_USER)).rejects.toThrow(/mode must be one of/)
    await expect(call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { flavor: 'x' } }, TMS_USER)).rejects.toThrow(/Unknown tracking preference/)
    expect(table(TABLES.shipment).get(a.shipmentId)!.trackingPrefs ?? null).toBeNull()

    Object.assign(table(TABLES.shipment).get(a.shipmentId)!, { voidedAt: '2026-10-29T00:00:00Z' })
    await expect(call('SET_TRACKING_PREFS', { shipmentId: a.shipmentId, prefs: { mode: 'MANUAL' } }, TMS_USER)).rejects.toThrow(/voided/)
  })

  it('fills an empty tracker when a customer is linked but never overwrites one', async () => {
    seedCustomer({ defaultTrackerId: 'tess' })
    const bundle = (await call('CREATE_SHIPMENT', { customerName: 'BATORY' })) as { shipment: Row }
    const id = String(bundle.shipment.id)
    await call('SET_SHIPMENT_CUSTOMER', { shipmentId: id, customerId: 'cus-1' })
    expect(table(TABLES.shipment).get(id)!.trackerId).toBe('tess')

    profiles().set('other', { id: 'other', role: 'CUSTOMER_REP', status: 'ACTIVE' })
    const kept = (await call('CREATE_SHIPMENT', { customerName: 'BATORY' })) as { shipment: Row }
    const keptId = String(kept.shipment.id)
    await call('ASSIGN_TRACKER', { shipmentIds: [keptId], trackerId: 'other' }, TMS_USER)
    await call('SET_SHIPMENT_CUSTOMER', { shipmentId: keptId, customerId: 'cus-1' })
    expect(table(TABLES.shipment).get(keptId)!.trackerId).toBe('other')
  })

  it('duplicates the source tracker, falling back to the customer default', async () => {
    seedCustomer({ defaultTrackerId: 'tess' })
    profiles().set('other', { id: 'other', role: 'CUSTOMER_REP', status: 'ACTIVE' })
    const withTracker = await createDraft()
    await saveForm(withTracker.shipmentId)
    await call('ASSIGN_TRACKER', { shipmentIds: [withTracker.shipmentId], trackerId: 'other' }, TMS_USER)
    const first = (await call('DUPLICATE_SHIPMENT', { shipmentId: withTracker.shipmentId, copies: [{}] })) as { created: string[] }
    expect(table(TABLES.shipment).get(first.created[0])!.trackerId).toBe('other')

    const bare = await createDraft()
    await saveForm(bare.shipmentId)
    await call('ASSIGN_TRACKER', { shipmentIds: [bare.shipmentId], trackerId: null }, TMS_USER)
    const second = (await call('DUPLICATE_SHIPMENT', { shipmentId: bare.shipmentId, copies: [{}] })) as { created: string[] }
    expect(table(TABLES.shipment).get(second.created[0])!.trackerId).toBe('tess')
  })
})

// ── RESOLVE_REV_TAG ─────────────────────────────────────────────────────────

describe('RESOLVE_REV_TAG', () => {
  it('re-resolves a rule tag after a customer change and leaves a hand tag alone', async () => {
    seedCustomer({
      id: 'auto-shipper-id-resolved-at-seed',
      name: 'Auto Shipper',
      status: 'ACTIVE',
      active: true,
      creditLimitCents: 10_000_00,
    })

    // Rule-tagged shipment: Auto Shipper resolves to CAR_SHIPPING.
    const rule = (await call(
      'CREATE_SHIPMENT',
      { customerId: 'auto-shipper-id-resolved-at-seed' },
      ADMIN,
    )) as { shipment: Row; loads: Row[] }
    const ruleShipmentId = String(rule.shipment.id)
    const ruleLoadId = String(rule.loads[0].id)
    await saveForm(ruleShipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ruleShipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ruleShipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    expect(tagsOf(ruleShipmentId, ruleLoadId).shipment).toMatchObject({
      revDivision: 'CAR_SHIPPING',
      revTagSource: 'RULE',
    })

    // Simulate what tms-finance-actions does after an invoiced customer re-point:
    // the customer moves, but the ownership tables are not reachable there, so
    // the tag is stale. RESOLVE_REV_TAG is the corrective action.
    table(TABLES.shipment).set(ruleShipmentId, {
      ...table(TABLES.shipment).get(ruleShipmentId)!,
      customerId: 'cus-1',
      customerName: 'BATORY FOODS',
    })

    const resolved = (await call('RESOLVE_REV_TAG', { shipmentId: ruleShipmentId }, ADMIN)) as { shipment: Row }
    expect(resolved.shipment).toMatchObject({ revDivision: 'BROKERAGE', revTagSource: 'RULE' })
    expect(tagsOf(ruleShipmentId, ruleLoadId).load).toMatchObject({ revDivision: 'BROKERAGE', revTagSource: 'RULE' })
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'RESOLVE_REV_TAG')
    expect(audit).toBeTruthy()
    expect(JSON.parse(String(audit!.changes))).toMatchObject({
      from: { revDivision: 'CAR_SHIPPING' },
      to: { revDivision: 'BROKERAGE' },
    })

    // Hand-tagged shipment: the person chose CAR_SHIPPING, and it stays there
    // even though the customer no longer matches the Auto Shipper rule.
    const hand = (await call(
      'CREATE_SHIPMENT',
      { customerId: 'auto-shipper-id-resolved-at-seed' },
      ADMIN,
    )) as { shipment: Row; loads: Row[] }
    const handShipmentId = String(hand.shipment.id)
    const handLoadId = String(hand.loads[0].id)
    await saveForm(handShipmentId)
    await call('SET_REV_TAG', { shipmentId: handShipmentId, divisionCode: 'CAR_SHIPPING' }, ADMIN)
    expect(table(TABLES.shipment).get(handShipmentId)!.revTagSource).toBe('HAND')

    table(TABLES.shipment).set(handShipmentId, {
      ...table(TABLES.shipment).get(handShipmentId)!,
      customerId: 'cus-1',
      customerName: 'BATORY FOODS',
    })

    await call('RESOLVE_REV_TAG', { shipmentId: handShipmentId }, ADMIN)
    expect(tagsOf(handShipmentId, handLoadId).shipment).toMatchObject({
      revDivision: 'CAR_SHIPPING',
      revTagSource: 'HAND',
    })
  })

  it('refuses a voided shipment and a non-admin', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId)
    await expect(call('RESOLVE_REV_TAG', { shipmentId }, DISPATCHER)).rejects.toThrow(/requires owner or ADMIN/)
    await voidCall(shipmentId, ADMIN)
    await expect(call('RESOLVE_REV_TAG', { shipmentId }, ADMIN)).rejects.toThrow(/is voided/)
  })
})

describe('applyTag sales rep from the division map', () => {
  it('gives the division default rep when the division changes, but keeps a rep a person chose', async () => {
    seedCustomer({ id: 'auto-shipper-id-resolved-at-seed', name: 'Auto Shipper', status: 'ACTIVE', active: true, creditLimitCents: 10_000_00 })
    table(TABLES.settings).set('default', {
      ...(table(TABLES.settings).get('default') ?? { id: 'default' }),
      divisionSalesReps: { CAR_SHIPPING: 'rep-car', BROKERAGE: 'rep-brk' },
    })
    const made = (await call('CREATE_SHIPMENT', { customerId: 'auto-shipper-id-resolved-at-seed' }, ADMIN)) as { shipment: Row }
    const shipmentId = String(made.shipment.id)
    await saveForm(shipmentId)
    expect(table(TABLES.shipment).get(shipmentId)!).toMatchObject({ revDivision: 'CAR_SHIPPING', salesRepId: 'rep-car' })

    // Moving to a brokerage customer re-resolves the division and the rep follows: rep-car was only the old division's default.
    table(TABLES.shipment).set(shipmentId, { ...table(TABLES.shipment).get(shipmentId)!, customerId: 'cus-1', customerName: 'BATORY FOODS' })
    await call('RESOLVE_REV_TAG', { shipmentId }, ADMIN)
    expect(table(TABLES.shipment).get(shipmentId)!).toMatchObject({ revDivision: 'BROKERAGE', salesRepId: 'rep-brk' })

    // A rep a person chose (not any division's default) survives a division change.
    for (const id of ['rep-hand', 'rep-brk']) table('UserProfile-test').set(id, { id, role: 'CUSTOMER_REP' })
    await call('SET_SALES_REP', { shipmentId, repId: 'rep-hand' }, ADMIN)
    await call('SET_REV_TAG', { shipmentId, divisionCode: 'CAR_SHIPPING' }, ADMIN)
    expect(table(TABLES.shipment).get(shipmentId)!).toMatchObject({ revDivision: 'CAR_SHIPPING', salesRepId: 'rep-hand' })
    // Setting the division by hand otherwise takes the division's default.
    await call('SET_SALES_REP', { shipmentId, repId: 'rep-brk' }, ADMIN)
    await call('SET_REV_TAG', { shipmentId, divisionCode: 'CAR_SHIPPING' }, ADMIN)
    expect(table(TABLES.shipment).get(shipmentId)!).toMatchObject({ salesRepId: 'rep-car' })
  })
})

// ── Stops ────────────────────────────────────────────────────────────────────

describe('UPDATE_STOP', () => {
  async function draftWithStops(): Promise<{ shipmentId: string; loadId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    return ids
  }

  it('refuses to remove the only delivery', async () => {
    const { loadId } = await draftWithStops()
    await expect(
      call('UPDATE_STOP', {
        loadId,
        expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
        op: 'REMOVE',
        stopId: 'stp-de',
      }),
    ).rejects.toThrow(/at least one pickup and one delivery/)
  })

  it('a legacy load with no stops array: the pickup and delivery from its old fields are editable by their deterministic ids', async () => {
    const { loadId } = await draftWithStops()
    // Make it legacy: no stops array, the places live in the old fields only.
    const load = table(TABLES.load).get(loadId)!
    table(TABLES.load).set(loadId, { ...load, stops: undefined, originName: 'THE ROYAL GROUP', originCity: 'CICERO, IL', pickupAppt: '2026-03-02T13:00:00.000Z', destinationCity: 'JOLIET, IL', deliveryAppt: '2026-03-04T13:00:00.000Z' })
    await call('UPDATE_STOP', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      op: 'SET_LOCATION',
      stopId: `${loadId}:pu`,
      patch: { name: 'THE ROYAL GROUP', city: 'SPRINGDALE, AR', locationId: null, address: null, contact: null },
    })
    const stops = JSON.parse(String(table(TABLES.load).get(loadId)!.stops)) as Row[]
    expect(stops.map((x) => [x.id, x.type, x.city])).toEqual([[`${loadId}:pu`, 'pickup', 'SPRINGDALE, AR'], [`${loadId}:de`, 'delivery', 'JOLIET, IL']])
  })

  it('ops: moving every appointment ten days forward, pickup first, checks the order once on the result (PRO 20058)', async () => {
    const { loadId } = await draftWithStops()
    const at = () => table(TABLES.load).get(loadId)!.updatedAt
    await call('UPDATE_STOP', { loadId, expectedUpdatedAt: at(), ops: [
      { op: 'SET_APPT', stopId: 'stp-pu', patch: { appt: '2026-11-06T15:00:00.000Z', apptType: 'exact' } },
      { op: 'SET_APPT', stopId: 'stp-de', patch: { appt: '2026-11-06T14:00:00.000Z', apptEnd: '2026-11-06T20:00:00.000Z', apptType: 'fcfs' } },
    ] })
    // One at a time, the pickup moving first would leave the delivery ten days behind it.
    await expect(call('UPDATE_STOP', { loadId, expectedUpdatedAt: at(), op: 'SET_APPT', stopId: 'stp-pu', patch: { appt: '2026-11-16T15:00:00.000Z', apptType: 'exact' } }))
      .rejects.toThrow(/chronological order/)
    await call('UPDATE_STOP', { loadId, expectedUpdatedAt: at(), ops: [
      { op: 'SET_APPT', stopId: 'stp-pu', patch: { appt: '2026-11-16T15:00:00.000Z', apptType: 'exact' } },
      { op: 'SET_APPT', stopId: 'stp-de', patch: { appt: '2026-11-16T16:00:00.000Z', apptEnd: '2026-11-16T20:00:00.000Z', apptType: 'fcfs' } },
    ] })
    const stops = JSON.parse(String(table(TABLES.load).get(loadId)!.stops)) as Row[]
    expect(stops.map((x) => x.appt)).toEqual(['2026-11-16T15:00:00.000Z', '2026-11-16T16:00:00.000Z'])
  })

  it('a pickup saved with no Ready is ready at its appointment, and Ready follows a moved appointment until set on its own (Ryne 2026-11-14)', async () => {
    const { loadId } = await draftWithStops()
    const at = () => table(TABLES.load).get(loadId)!.updatedAt
    const stops = () => JSON.parse(String(table(TABLES.load).get(loadId)!.stops)) as Row[]
    const pu = () => stops().find((x) => x.id === 'stp-pu')!
    expect(pu().requestedStart).toBe(pu().appt)
    expect(stops().find((x) => x.id === 'stp-de')!.requestedStart ?? null).toBeNull()
    await call('UPDATE_STOP', { loadId, expectedUpdatedAt: at(), op: 'SET_APPT', stopId: 'stp-pu', patch: { appt: '2026-03-02T15:00:00.000Z', apptType: 'exact' } })
    expect(pu()).toMatchObject({ appt: '2026-03-02T15:00:00.000Z', requestedStart: '2026-03-02T15:00:00.000Z' })
    await call('UPDATE_STOP', { loadId, expectedUpdatedAt: at(), op: 'SET_REQUESTED', stopId: 'stp-pu', patch: { requestedStart: '2026-03-02T11:00:00.000Z' } })
    await call('UPDATE_STOP', { loadId, expectedUpdatedAt: at(), op: 'SET_APPT', stopId: 'stp-pu', patch: { appt: '2026-03-02T16:00:00.000Z', apptType: 'exact' } })
    expect(pu()).toMatchObject({ appt: '2026-03-02T16:00:00.000Z', requestedStart: '2026-03-02T11:00:00.000Z' })
  })

  it('ops: an out-of-order result is still refused, and nothing from the batch is written', async () => {
    const { loadId } = await draftWithStops()
    const before = table(TABLES.load).get(loadId)!.stops
    await expect(call('UPDATE_STOP', { loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, ops: [
      { op: 'SET_APPT', stopId: 'stp-pu', patch: { appt: '2026-11-16T15:00:00.000Z', apptType: 'exact' } },
      { op: 'SET_APPT', stopId: 'stp-de', patch: { appt: '2026-11-10T15:00:00.000Z', apptType: 'exact' } },
    ] })).rejects.toThrow(/chronological order/)
    expect(table(TABLES.load).get(loadId)!.stops).toBe(before)
  })

  it('adds a stop and renumbers the sequence', async () => {
    const { loadId } = await draftWithStops()
    await call('UPDATE_STOP', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      op: 'ADD',
      patch: { type: 'delivery', name: 'SECOND DROP', city: 'ST LOUIS, MO', appt: '2026-03-04T13:00:00.000Z' },
    })
    const stops = JSON.parse(String(table(TABLES.load).get(loadId)!.stops)) as Row[]
    expect(stops).toHaveLength(3)
    expect(stops.map((s) => s.sequence)).toEqual([0, 1, 2])
    expect(table(TABLES.load).get(loadId)!.destinationCity).toBe('ST LOUIS, MO')
  })

  it('advances the load from the stop clock, and never backwards', async () => {
    const { loadId } = await draftWithStops()
    await call('UPDATE_STOP', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      op: 'SET_TIMES',
      stopId: 'stp-pu',
      patch: { arrivedAt: '2026-03-02T13:05:00.000Z', departedAt: '2026-03-02T15:00:00.000Z' },
    })
    expect(table(TABLES.load).get(loadId)!.status).toBe('IN_TRANSIT')

    // Clearing the times back off does not un-drive the truck.
    await call('UPDATE_STOP', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      op: 'SET_TIMES',
      stopId: 'stp-pu',
      patch: { arrivedAt: null, departedAt: null },
    })
    expect(table(TABLES.load).get(loadId)!.status).toBe('IN_TRANSIT')
  })

  it('refuses a departure before the arrival', async () => {
    const { loadId } = await draftWithStops()
    await expect(
      call('UPDATE_STOP', {
        loadId,
        expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
        op: 'SET_TIMES',
        stopId: 'stp-pu',
        patch: { arrivedAt: '2026-03-02T15:00:00.000Z', departedAt: '2026-03-02T13:05:00.000Z' },
      }),
    ).rejects.toThrow(/departed before it was arrived/)
  })

  it('records a hand-entered stop time as MANUAL and clears the source with the time', async () => {
    const { loadId } = await draftWithStops()
    await call('UPDATE_STOP', {
      loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, op: 'SET_TIMES', stopId: 'stp-pu',
      patch: { arrivedAt: '2026-03-02T13:05:00.000Z' },
    })
    const stopOf = () => (JSON.parse(String(table(TABLES.load).get(loadId)!.stops)) as Array<Record<string, unknown>>).find((s) => s.id === 'stp-pu')!
    expect(stopOf()).toMatchObject({ arrivedAt: '2026-03-02T13:05:00.000Z', arrivedSource: 'MANUAL' })
    await call('UPDATE_STOP', {
      loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, op: 'SET_TIMES', stopId: 'stp-pu',
      patch: { arrivedAt: null },
    })
    expect(stopOf().arrivedAt ?? null).toBeNull()
    expect(stopOf().arrivedSource ?? null).toBeNull()
  })

  it('refuses a time in the future, and an out time before the in time already on the stop', async () => {
    const { loadId } = await draftWithStops()
    await expect(call('UPDATE_STOP', {
      loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, op: 'SET_TIMES', stopId: 'stp-pu',
      patch: { arrivedAt: new Date(Date.now() + 3_600_000).toISOString() },
    })).rejects.toThrow(/in the future/)
    await call('UPDATE_STOP', {
      loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, op: 'SET_TIMES', stopId: 'stp-pu',
      patch: { arrivedAt: '2026-03-02T15:00:00.000Z' },
    })
    await expect(call('UPDATE_STOP', {
      loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, op: 'SET_TIMES', stopId: 'stp-pu',
      patch: { departedAt: '2026-03-02T13:00:00.000Z' },
    })).rejects.toThrow(/departed before it was arrived/)
  })

  it('refuses a stale load', async () => {
    const { loadId } = await draftWithStops()
    await expect(
      call('UPDATE_STOP', {
        loadId,
        expectedUpdatedAt: '1999-01-01T00:00:00.000Z',
        op: 'SET_APPT',
        stopId: 'stp-pu',
        patch: { appt: '2026-03-02T18:00:00.000Z' },
      }),
    ).rejects.toThrow(/changed by someone else/)
  })
})

// ── Assignment ───────────────────────────────────────────────────────────────

describe('assignment', () => {
  async function openLoad(): Promise<{ shipmentId: string; loadId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }

  it('puts the driver on every stop and books the load', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', driverName: 'Chad', truckId: 'trk-7' })

    const load = table(TABLES.load).get(loadId)!
    expect(load.status).toBe('BOOKED')
    expect(load.assignmentType).toBe('OWN_ASSET')
    expect(load.truckId).toBe('trk-7')
    const stops = JSON.parse(String(load.stops)) as Row[]
    expect(stops.every((s) => s.driverId === 'drv-1')).toBe(true)
    expect(stops.every((s) => s.truckId === 'trk-7')).toBe(true)
    expect(load.pickupDriverId).toBe('drv-1')
  })

  it('bounces the previous assignment instead of erasing it', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-2' })

    const carriers = [...table(TABLES.carrier).values()].filter((c) => c.loadId === loadId)
    expect(carriers).toHaveLength(2)
    const bounced = carriers.find((c) => c.status === 'BOUNCED')!
    expect(bounced.driverId).toBe('drv-1')
    expect(bounced.removalReason).toBe('REASSIGNED')
    expect(carriers.find((c) => c.status === 'ACTIVE')!.driverId).toBe('drv-2')
  })

  it('writes the carrier rate as a CARRIER linehaul line', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_CARRIER', { loadId, carrierName: 'SWIFT', carrierMc: '123456', carrierRateCents: 180_000 })

    const load = table(TABLES.load).get(loadId)!
    expect(load.assignmentType).toBe('CARRIER')
    expect(load.carrierName).toBe('SWIFT')
    const carrierLine = [...table(TABLES.charge).values()].find((c) => c.side === 'CARRIER')!
    expect(carrierLine).toMatchObject({ code: 'LINEHAUL', amountCents: 180_000, isRate: true })
  })

  it('requires a reason to take a carrier off a load', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_CARRIER', { loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })
    const carrierId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    await expect(call('REMOVE_LOAD_CARRIER', { loadCarrierId: carrierId, outcome: 'BOUNCED' })).rejects.toThrow(/reason/)
  })

  it('a bounce takes the carrier charge with it; a TONU leaves it to be paid', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_CARRIER', { loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })
    const bouncedId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: bouncedId, outcome: 'BOUNCED', reason: 'CARRIER_CANNOT_TAKE' })
    expect([...table(TABLES.charge).values()].some((c) => c.side === 'CARRIER')).toBe(false)
    expect(table(TABLES.load).get(loadId)!.status).toBe('SOURCING')
    expect(table(TABLES.load).get(loadId)!.activeLoadCarrierId).toBeNull()

    await call('ASSIGN_CARRIER', { loadId, carrierName: 'WERNER', carrierRateCents: 190_000 })
    const tonuId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: tonuId, outcome: 'TONU', reason: 'CUSTOMER_NOT_READY' })
    const kept = [...table(TABLES.charge).values()].filter((c) => c.side === 'CARRIER')
    expect(kept).toHaveLength(1)
    expect(kept[0].amountCents).toBe(190_000)
  })

  it('refuses to remove an assignment twice', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
    const carrierId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: carrierId, outcome: 'BOUNCED', reason: 'GAVE_BACK' })
    await expect(
      call('REMOVE_LOAD_CARRIER', { loadCarrierId: carrierId, outcome: 'BOUNCED', reason: 'GAVE_BACK' }),
    ).rejects.toThrow(/already been removed/)
  })

  /** Everything an own-fleet reader looks at to decide this load is ours. */
  function ownFleetMarks(loadId: string): Row {
    const load = table(TABLES.load).get(loadId)!
    const stops = JSON.parse(String(load.stops)) as Row[]
    return {
      pickupDriverId: load.pickupDriverId ?? null,
      deliveryDriverId: load.deliveryDriverId ?? null,
      truckId: load.truckId ?? null,
      trailerNumber: load.trailerNumber ?? null,
      assignmentType: load.assignmentType,
      stopDrivers: stops.map((s) => s.driverId ?? null),
      stopTrucks: stops.map((s) => s.truckId ?? null),
    }
  }

  it('takes our fleet off the load when an outside carrier is assigned to it', async () => {
    // Ryne's own-fleet rule in reverse: a load booked to Ivan and then given to a
    // carrier has to leave the calendar, dispatch and that driver's settlement.
    const { loadId } = await openLoad()
    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', truckId: 'trk-7', trailerNumber: 'TR-9' })
    expect(ownFleetMarks(loadId).pickupDriverId).toBe('drv-1')

    await call('ASSIGN_CARRIER', { loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })

    expect(ownFleetMarks(loadId)).toEqual({
      pickupDriverId: null,
      deliveryDriverId: null,
      truckId: null,
      trailerNumber: null,
      assignmentType: 'CARRIER',
      stopDrivers: [null, null],
      stopTrucks: [null, null],
    })
    // The stops themselves are untouched: only who is pulling them changed.
    const stops = JSON.parse(String(table(TABLES.load).get(loadId)!.stops)) as Row[]
    expect(stops.map((s) => s.appt)).toEqual([PICKUP.appt, DELIVERY.appt])
    expect(table(TABLES.load).get(loadId)!.carrierName).toBe('SWIFT')
  })

  it('takes our fleet off a load that was still carrying a driver when it was booked', async () => {
    // What a backfilled Aljex load looks like: SOURCING, with our driver and truck
    // still stamped on its stops because nobody ever bounced the leg.
    const { loadId } = await openLoad()
    const load = table(TABLES.load).get(loadId)!
    const stops = (JSON.parse(String(load.stops)) as Row[]).map((s) => ({ ...s, driverId: 'drv-1', truckId: 'trk-7' }))
    table(TABLES.load).set(loadId, {
      ...load,
      stops: JSON.stringify(stops),
      pickupDriverId: 'drv-1',
      deliveryDriverId: 'drv-1',
      truckId: 'trk-7',
      trailerNumber: 'TR-9',
      assignmentType: 'OWN_ASSET',
    })

    seedBookableCarrier()
    await call('BOOK_CARRIER', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
    })

    expect(ownFleetMarks(loadId)).toEqual({
      pickupDriverId: null,
      deliveryDriverId: null,
      truckId: null,
      trailerNumber: null,
      assignmentType: 'CARRIER',
      stopDrivers: [null, null],
      stopTrucks: [null, null],
    })
    expect(table(TABLES.load).get(loadId)!.carrierName).toBe('SWIFT TRANSPORTATION')
  })

  it('takes our fleet off the load when the own-fleet leg is bounced', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', truckId: 'trk-7', trailerNumber: 'TR-9' })
    const legId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: legId, outcome: 'BOUNCED', reason: 'GAVE_BACK' })

    expect(ownFleetMarks(loadId)).toEqual({
      pickupDriverId: null,
      deliveryDriverId: null,
      truckId: null,
      trailerNumber: null,
      assignmentType: 'NEED_TO_COVER',
      stopDrivers: [null, null],
      stopTrucks: [null, null],
    })
    expect(table(TABLES.load).get(loadId)!.trackingProvider).toBe('NONE')
  })
})

// ── Carrier booking (step C) ─────────────────────────────────────────────────

describe('carrier booking', () => {
  const PDF_BASE64 = Buffer.from('%PDF-1.4 rate con').toString('base64')

  async function bookableLoad(): Promise<{ shipmentId: string; loadId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }

  function seedCarrier(extra: Row = {}): void {
    table(TABLES.carrierDirectory).set('car-1', {
      id: 'car-1',
      __typename: 'Carrier',
      name: 'SWIFT TRANSPORTATION',
      type: 'TL',
      status: 'ACTIVE',
      authorityStatus: 'ACTIVE',
      mcNumber: '123456',
      dotNumber: '77',
      mcpStatus: 'ACCEPTABLE',
      dispatcherEmail: 'dispatch@swift.com',
      paymentTermsDays: 30,
      insurancePolicies: [
        { id: 'ins-1', type: 'AUTO_LIABILITY', limitCents: 100_000_00, expiresAt: '2030-01-01T00:00:00.000Z' },
        { id: 'ins-2', type: 'CARGO', limitCents: 100_000_00, expiresAt: '2030-01-01T00:00:00.000Z' },
      ],
      loadCount: 2,
      createdBy: 'admin@bcatcorp.com',
      updatedBy: 'admin@bcatcorp.com',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...extra,
    })
  }

  /** The four documents the default settings require, so booking is warning-free. */
  function seedCarrierDocs(): void {
    for (const type of ['COI_CARGO', 'COI_AUTO', 'W9', 'CARRIER_AGREEMENT']) {
      table(TABLES.carrierDoc).set(`cdoc-${type}`, {
        id: `cdoc-${type}`,
        __typename: 'CarrierDocument',
        carrierId: 'car-1',
        type,
        name: `${type}.pdf`,
        s3Key: `carrier-docs/car-1/${type}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: 1024,
        source: 'UPLOAD',
        uploadedBy: 'admin@bcatcorp.com',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
    }
  }

  async function book(loadId: string, input: Row = {}): Promise<Row> {
    return call('BOOK_CARRIER', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
      driverName: 'Yuri',
      driverPhone: '+12245550137',
      ...input,
    })
  }

  function activeCarrier(): Row {
    return [...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!
  }

  it('sends a directory carrier to BOOK_CARRIER instead of ASSIGN_CARRIER', async () => {
    const { loadId } = await bookableLoad()
    await expect(
      call('ASSIGN_CARRIER', { loadId, carrierName: 'SWIFT', carrierId: 'car-1', carrierRateCents: 180_000 }),
    ).rejects.toThrow(/BOOK_CARRIER/)
  })

  it('books the carrier, prices the linehaul and moves the load to BOOKED', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()

    await book(loadId, { quickPayDays: 7 })

    const assignment = activeCarrier()
    expect(assignment).toMatchObject({
      kind: 'CARRIER',
      carrierId: 'car-1',
      carrierName: 'SWIFT TRANSPORTATION',
      carrierMc: '123456',
      paymentTermsDays: 30,
      rateConStatus: 'NOT_SENT',
      rateConVersion: 0,
      // 7 days is the 250 bps tier: 180_000 * 250 / 10_000.
      quickPay: true,
      quickPayDays: 7,
      quickPayFeeBps: 250,
      quickPayFeeCents: 4_500,
    })
    expect(assignment.bookingWarnings).toEqual([])

    const load = table(TABLES.load).get(loadId)!
    expect(load.status).toBe('BOOKED')
    expect(load.assignmentType).toBe('CARRIER')
    expect(load.activeLoadCarrierId).toBe(assignment.id)
    expect([...table(TABLES.charge).values()].find((c) => c.side === 'CARRIER')).toMatchObject({
      code: 'LINEHAUL', amountCents: 180_000, loadCarrierId: assignment.id,
    })
    expect(table(TABLES.financials).get(loadId)!.costCents).toBe(180_000)
    // The directory keeps its own count of what it has hauled for us.
    expect(table(TABLES.carrierDirectory).get('car-1')!.loadCount).toBe(3)
  })

  it('puts the booked assignment on AP\'s worklist', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()

    await book(loadId)

    const assignment = activeCarrier()
    expect(assignment.apStatus).toBe('AWAITING_INVOICE')
    expect(assignment.apOpen).toBe('OPEN')
    expect(String(assignment.apStatusChangedAt)).toBe(String(assignment.bookedAt))
  })

  it('refuses a rate over the load\'s top spend, and leaves nothing behind', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()

    // Revenue 250_000 at a 1500 bps floor tops out at 212_500.
    await expect(book(loadId, { carrierRateCents: 230_000 })).rejects.toThrow(/top spend/)
    expect([...table(TABLES.carrier).values()]).toHaveLength(0)
    expect(table(TABLES.load).get(loadId)!.status).toBe('SOURCING')
  })

  it('refuses a carrier whose authority is inactive', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier({ authorityStatus: 'INACTIVE' })
    seedCarrierDocs()
    await expect(book(loadId)).rejects.toThrow(/operating authority is inactive/)
  })

  it('needs every warning acknowledged by key before it books', async () => {
    const { loadId } = await bookableLoad()
    // No completed MyCarrierPackets packet: the paperwork is then asked for.
    seedCarrier({ mcpStatus: null })

    await expect(book(loadId)).rejects.toThrow(/Acknowledge these before booking/)

    const keys = ['MISSING_DOC:COI_CARGO', 'MISSING_DOC:COI_AUTO', 'MISSING_DOC:W9', 'MISSING_DOC:CARRIER_AGREEMENT']
    await book(loadId, { acknowledgeWarnings: keys })
    expect(activeCarrier().bookingWarnings).toEqual(expect.arrayContaining(keys))
  })

  it('refuses to book onto a load that already has a carrier', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    await expect(book(loadId)).rejects.toThrow(/sourcing/)
  })

  it('only caches a quick-pay fee for a configured tier', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)

    await expect(call('SET_QUICK_PAY', { loadCarrierId, quickPayDays: 9 })).rejects.toThrow(/quick-pay tiers/)

    await call('SET_QUICK_PAY', { loadCarrierId, quickPayDays: 1 })
    expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({
      quickPay: true, quickPayDays: 1, quickPayFeeBps: 300, quickPayFeeCents: 5_400,
    })

    await call('SET_QUICK_PAY', { loadCarrierId, quickPayDays: null })
    expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({
      quickPay: false, quickPayDays: null, quickPayFeeCents: null,
    })
  })

  it('pays the rebooked carrier their own rate, not the load\'s total with the TONU on it', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()

    await book(loadId, { carrierRateCents: 60_000 })
    const first = String(activeCarrier().id)
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: first, outcome: 'TONU', reason: 'CUSTOMER_NOT_READY' })

    await book(loadId, { carrierRateCents: 120_000 })
    const second = activeCarrier()
    expect(second.id).not.toBe(first)
    // The row the rate confirmation and the carrier portal read carries this
    // carrier's money alone — the TONU'd carrier's 60_000 is not theirs.
    expect(second).toMatchObject({ carrierRateCents: 120_000, costCents: 120_000 })
    // The load's cached totals are still the whole load's, TONU included.
    expect(table(TABLES.financials).get(loadId)).toMatchObject({ carrierRateCents: 180_000, costCents: 180_000 })

    await call('SET_QUICK_PAY', { loadCarrierId: String(second.id), quickPayDays: 1 })
    // 300 bps of 120_000, not of the load's 180_000.
    expect(table(TABLES.carrier).get(String(second.id))).toMatchObject({
      quickPay: true, quickPayFeeBps: 300, quickPayFeeCents: 3_600,
    })
  })

  it('moves the cached quick-pay fee when the rate is edited on the financials tab', async () => {
    const { shipmentId, loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId, { carrierRateCents: 180_000, quickPayDays: 7 })
    const loadCarrierId = String(activeCarrier().id)
    expect(table(TABLES.carrier).get(loadCarrierId)!.quickPayFeeCents).toBe(4_500)

    await call('RECALC_CHARGES', {
      shipmentId,
      expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
      charges: [
        { side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 300_000, sortOrder: 0 },
        { side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 200_000, sortOrder: 0 },
      ],
    })

    // 250 bps of the new 200_000, and the row's own money followed the edit.
    expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({
      carrierRateCents: 200_000, costCents: 200_000, quickPayFeeCents: 5_000,
    })
  })

  it('writes nothing when the load moves between the read and the booking transaction', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()

    // Someone else touches the load after BOOK_CARRIER read it and before its
    // transaction lands: the booking must leave no assignment behind.
    let raced = false
    send.mockImplementation(async (cmd: MockCommand) => {
      if (!raced && cmd.__type === 'Transact') {
        raced = true
        const load = table(TABLES.load).get(loadId)!
        table(TABLES.load).set(loadId, { ...load, updatedAt: '2026-04-01T00:00:00.000Z' })
      }
      return runCommand(cmd)
    })

    await expect(book(loadId)).rejects.toThrow(/changed by someone else/)
    expect([...table(TABLES.carrier).values()]).toHaveLength(0)
    expect([...table(TABLES.charge).values()].filter((c) => c.side === 'CARRIER')).toHaveLength(0)
    expect(table(TABLES.carrierDirectory).get('car-1')!.loadCount).toBe(2)
    expect(table(TABLES.load).get(loadId)!.status).toBe('SOURCING')
  })

  it('mints a token per send, and a re-send replaces the one before it', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)

    await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] })
    const first = table(TABLES.carrier).get(loadCarrierId)!
    expect(first).toMatchObject({ rateConStatus: 'SENT', rateConVersion: 1, rateConSentTo: 'dispatch@swift.com' })
    expect(String(first.rateConToken)).toHaveLength(43)
    expect(s3Send).toHaveBeenCalledTimes(1)
    expect(sesSend).toHaveBeenCalledTimes(1)
    const generated = [...table(TABLES.carrierDoc).values()].filter((d) => d.type === 'RATE_CON')
    expect(generated).toHaveLength(1)
    expect(generated[0]).toMatchObject({ source: 'GENERATED', carrierId: 'car-1', loadCarrierId })

    await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] })
    const second = table(TABLES.carrier).get(loadCarrierId)!
    expect(second.rateConVersion).toBe(2)
    expect(second.rateConToken).not.toBe(first.rateConToken)

    // The e-sign trail: each link is findable by its token hash (so the old one can say "replaced"),
    // and the second send logs which link it killed.
    const audits = [...table(TABLES.audit).values()]
    const issued = audits.filter((r) => r.action === 'rate_con_link_issued' && r.entityType === 'RATE_CON_TOKEN')
    const sha = (t: unknown) => createHash('sha256').update(String(t)).digest('hex')
    expect(issued.map((r) => r.entityId).sort()).toEqual([sha(first.rateConToken), sha(second.rateConToken)].sort())
    expect(JSON.parse(String(issued.find((r) => r.entityId === sha(first.rateConToken))!.changes))).toMatchObject({ loadCarrierId, version: 1 })
    const superseded = audits.filter((r) => r.action === 'rate_con_link_superseded')
    expect(superseded).toHaveLength(1)
    expect(superseded[0]).toMatchObject({ entityType: 'LOAD_CARRIER', entityId: loadCarrierId })
    expect(JSON.parse(String(superseded[0].changes))).toMatchObject({ previousVersion: 1, version: 2, previousStatus: 'SENT' })
  })

  it('a re-send replies in the first rate con\'s thread, says REVISED, lists the changes and keeps the snapshot', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)
    const snap = { charges: [{ label: 'Linehaul', amountCents: 120000 }], totalCents: 120000, stops: [], equipmentType: null, commodity: null, weightLbs: null, pieces: null, miles: null, notes: '', truckNumber: null, trailerNumber: null, driverName: null, changes: [] }
    sesSend.mockResolvedValueOnce({ MessageId: 'ses-first' })
    await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'], snapshot: snap })
    expect(JSON.parse(String(table(TABLES.carrier).get(loadCarrierId)!.rateConSnapshot))).toMatchObject({ totalCents: 120000, changes: [] })
    const rev = await call('GET_RATE_CON_REVISION', { loadCarrierId }) as unknown as { version: number; snapshot: { totalCents: number } }
    expect(rev).toMatchObject({ version: 1, snapshot: { totalCents: 120000 } })

    sesSend.mockResolvedValueOnce({ MessageId: 'ses-second' })
    await call('SEND_RATE_CON', {
      loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'],
      snapshot: { ...snap, charges: [...snap.charges, { label: 'Detention', amountCents: 7500 }], totalCents: 127500, changes: ['Added DETENTION $75.00', 'Total rate $1,200.00 -> $1,275.00'] },
    })
    const raw = (n: number) => new TextDecoder().decode((sesSend.mock.calls[n][0] as { input: { Content: { Raw: { Data: Uint8Array } } } }).input.Content.Raw.Data)
    const subjectOf = (text: string) => /^Subject: (.*)$/m.exec(text)?.[1] ?? ''
    const first = raw(0)
    const second = raw(1)
    expect(first).not.toMatch(/^In-Reply-To:/m)
    expect(subjectOf(second)).toBe(`RE: ${subjectOf(first)}`)
    expect(second).toMatch(/^In-Reply-To: <ses-first@email\.amazonses\.com>$/m)
    expect(second).toMatch(/^References: <ses-first@email\.amazonses\.com>$/m)
    const body = Buffer.from(second.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n\r\n')[0].replace(/\r\n/g, ''), 'base64').toString('utf8')
    expect(body).toContain('REVISED rate confirmation (revision 2)')
    expect(body).toContain('- Added DETENTION $75.00')
    const messages = [...table(TABLES.message).values()].filter((m) => m.kind === 'RATE_CON').sort((a, b) => String(a.at).localeCompare(String(b.at)))
    expect(messages[1].inReplyTo).toBe('<ses-first@email.amazonses.com>')
    expect(JSON.parse(String(table(TABLES.carrier).get(loadCarrierId)!.rateConSnapshot)).changes).toEqual(['Added DETENTION $75.00', 'Total rate $1,200.00 -> $1,275.00'])
  })

  it('refuses a recipient that is not an email address', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)
    await expect(
      call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com\r\nBcc: x@y.com'] }),
    ).rejects.toThrow(/email address/)
  })

  describe('MyCarrierPackets gate and sender cc', () => {
    async function booked(carrierExtra: Row = {}): Promise<{ shipmentId: string; loadCarrierId: string }> {
      const { shipmentId, loadId } = await bookableLoad()
      seedCarrier(carrierExtra)
      seedCarrierDocs()
      await book(loadId)
      return { shipmentId, loadCarrierId: String(activeCarrier().id) }
    }
    const send = (loadCarrierId: string, extra: Row = {}, identity: unknown = DISPATCHER) =>
      call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'], ...extra }, identity)
    const rawMime = () => {
      const sesCall = sesSend.mock.calls[0][0] as { input: { Content: { Raw: { Data: Uint8Array } }; Destination: { CcAddresses: string[] } } }
      return { raw: new TextDecoder().decode(sesCall.input.Content.Raw.Data), cc: sesCall.input.Destination.CcAddresses }
    }
    const sendAudit = () => {
      const row = [...table(TABLES.audit).values()].find((r) => r.action === 'SEND_RATE_CON')!
      return JSON.parse(String(row.changes))
    }

    it.each([undefined, 'INVITED', 'IN_PROGRESS', 'NOT_INVITED', 'Ready'])(
      'sends to an Active carrier whose mcpStatus is %s (Active is the only gate; the packet is MyCarrierPackets\' business)',
      async (mcpStatus) => {
        const { loadCarrierId } = await booked({ mcpStatus })
        await send(loadCarrierId)
        expect(table(TABLES.carrier).get(loadCarrierId)!.rateConStatus).toBe('SENT')
      },
    )

    it('refuses a carrier that is not Active, and writes nothing', async () => {
      const { loadCarrierId } = await booked({ mcpStatus: 'ACCEPTABLE' })
      table(TABLES.carrierDirectory).set('car-1', { ...table(TABLES.carrierDirectory).get('car-1')!, status: 'INACTIVE' })
      await expect(send(loadCarrierId)).rejects.toThrow(/not Active in the system/)
      expect(s3Send).not.toHaveBeenCalled()
      expect(sesSend).not.toHaveBeenCalled()
      expect(table(TABLES.carrier).get(loadCarrierId)!.rateConStatus ?? 'NOT_SENT').toBe('NOT_SENT')
      expect(table(TABLES.message).size).toBe(0)
    })

    it.each(['ACCEPTABLE', ' pending_review ', 'MODERATE'])('sends for completed status %s', async (mcpStatus) => {
      const { loadCarrierId } = await booked({ mcpStatus })
      await send(loadCarrierId)
      expect(table(TABLES.carrier).get(loadCarrierId)!.rateConStatus).toBe('SENT')
    })

    it('copies the sender once, after the tracking mailbox', async () => {
      const { loadCarrierId } = await booked()
      await send(loadCarrierId)
      const { raw, cc } = rawMime()
      expect(raw).toContain('Cc: ai4bcat+tracking@gmail.com, tracking@bcatcorp.com, dispatch@bcatcorp.com')
      expect(cc).toEqual(['ai4bcat+tracking@gmail.com', 'tracking@bcatcorp.com', 'dispatch@bcatcorp.com'])
      const message = [...table(TABLES.message).values()][0]
      expect(message.cc).toBe('ai4bcat+tracking@gmail.com, tracking@bcatcorp.com, dispatch@bcatcorp.com')
      expect(sendAudit()).toMatchObject({ senderCc: 'dispatch@bcatcorp.com', mcpStatus: 'ACCEPTABLE' })
    })

    it('dedupes typed cc against itself, the tracking mailbox and the sender', async () => {
      const { loadCarrierId } = await booked()
      await send(loadCarrierId, {
        cc: ['Dispatch@BCATCorp.com', 'x@y.com', 'X@Y.COM', 'ai4bcat+tracking@gmail.com'],
      })
      expect(rawMime().cc).toEqual(['ai4bcat+tracking@gmail.com', 'tracking@bcatcorp.com', 'Dispatch@BCATCorp.com', 'x@y.com'])
    })

    it('does not cc anyone who is already a to recipient', async () => {
      const { loadCarrierId } = await booked()
      await send(loadCarrierId, { to: ['dispatch@swift.com', 'Dispatch@bcatcorp.com'], cc: ['DISPATCH@swift.com', 'x@y.com'] })
      expect(rawMime().cc).toEqual(['ai4bcat+tracking@gmail.com', 'tracking@bcatcorp.com', 'x@y.com'])
      expect(sendAudit().senderCc).toBeNull()
    })

    it('refuses an invalid typed cc before sending anything', async () => {
      const { loadCarrierId } = await booked()
      await expect(send(loadCarrierId, { cc: ['not an email'] })).rejects.toThrow(/cc\[0\] must be an email address/)
      expect(sesSend).not.toHaveBeenCalled()
    })

    it('sends without a sender entry when the caller claim is not an email address', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { loadCarrierId } = await booked()
      const odd = { ...DISPATCHER, claims: { ...DISPATCHER.claims, email: 'ops@localhost' } }
      await send(loadCarrierId, {}, odd)
      expect(rawMime().cc).toEqual(['ai4bcat+tracking@gmail.com', 'tracking@bcatcorp.com'])
      expect(sendAudit().senderCc).toBeNull()
      warn.mockRestore()
    })
  })

  it('refuses to send the rate con without a dispatcher email, but never waits on the driver (that is the last rung)', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()

    // No driver at all: the carrier enters it on the signing page, or the rep after signing.
    await book(loadId, { driverName: null, driverPhone: null })
    const id1 = String(activeCarrier().id)
    await call('SEND_RATE_CON', { loadCarrierId: id1, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] })
    expect(table(TABLES.carrier).get(id1)!.rateConStatus).toBe('SENT')
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: id1, outcome: 'BOUNCED', reason: 'OTHER', note: 'test' })

    // A booking with no dispatcher e-mail no longer stops the send: the address the rate con goes to becomes the dispatcher e-mail
    // (the carrier's MyCarrierPackets / FMCSA address unless the sender typed another) and is saved on the assignment.
    table(TABLES.carrierDirectory).get('car-1')!.dispatcherEmail = null
    await book(loadId)
    const id2 = String(activeCarrier().id)
    await call('SEND_RATE_CON', { loadCarrierId: id2, pdfBase64: PDF_BASE64, to: ['fmcsa@swift.com'] })
    expect(table(TABLES.carrier).get(id2)!.dispatcherEmail).toBe('fmcsa@swift.com')
  })

  it('a tenant can still require the driver before send through rateConRequiredFields', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    table(TABLES.settings).set('default', { ...(table(TABLES.settings).get('default') ?? { id: 'default' }), rateConRequiredFields: ['DRIVER_NAME'] })
    await book(loadId, { driverName: null })
    await expect(
      call('SEND_RATE_CON', { loadCarrierId: String(activeCarrier().id), pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] }),
    ).rejects.toThrow(/driver name/)
  })

  it('opens the thread and records the rate-con email as its first message', async () => {
    const { shipmentId, loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)

    await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] })

    const shipment = table(TABLES.shipment).get(shipmentId)!
    expect(shipment.threadKey).toMatch(/^tracking\+/)
    expect(shipment.threadOpenedAt).toBeTruthy()

    const message = [...table(TABLES.message).values()][0]
    expect(message).toMatchObject({
      shipmentId,
      threadKey: shipment.threadKey,
      direction: 'OUT',
      channel: 'EMAIL',
      kind: 'RATE_CON',
      party: 'CARRIER',
      to: 'dispatch@swift.com',
      authorKind: 'PERSON',
      authorName: 'Dispatch',
    })
    expect(String(message.cc)).toContain('ai4bcat+tracking@gmail.com')
    expect(String(message.body)).toMatch(/— Dispatch, BCAT Tracking/)
    // SES rewrites Message-ID, so its own id is what a reply's In-Reply-To will name.
    expect(message.providerRef).toBe('msg-1')
    expect(message.messageId).toBe('<msg-1@email.amazonses.com>')
    expect(message.documentIds).toEqual(expect.arrayContaining([expect.any(String)]))

    const sesCall = sesSend.mock.calls[0][0] as { input: { Content: { Raw: { Data: Uint8Array } } } }
    const raw = new TextDecoder().decode(sesCall.input.Content.Raw.Data)
    expect(raw).toContain('Cc: ai4bcat+tracking@gmail.com')
    expect(raw).toContain(`Reply-To: ai4bcat+tracking.${shipmentId}@gmail.com`)
  })

  it('marks the rate-con message NOT_SENT and logs the raw email when SES is denied on dev', async () => {
    sesSend.mockRejectedValueOnce(new Error('AccessDenied'))
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { shipmentId, loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)

    await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] })

    const message = [...table(TABLES.message).values()][0]
    expect(message).toMatchObject({
      shipmentId,
      direction: 'OUT',
      channel: 'EMAIL',
      kind: 'RATE_CON',
      status: 'NOT_SENT',
      error: 'AccessDenied',
    })

    const rawLog = logSpy.mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('rate con email would have sent'))
    expect(rawLog).toBeTruthy()
    const raw = String(rawLog?.[1] ?? '')
    expect(raw).toContain('To: dispatch@swift.com')
    expect(raw).toContain('Cc: ai4bcat+tracking@gmail.com')
    expect(raw).toContain('Rate confirmation')

    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  describe('SEND_ADDRESS_DETAILS', () => {
    const rawOf = (n: number): string =>
      new TextDecoder().decode((sesSend.mock.calls[n][0] as { input: { Content: { Raw: { Data: Uint8Array } } } }).input.Content.Raw.Data)
    const decodedParts = (raw: string): string => raw.split('Content-Transfer-Encoding: base64\r\n\r\n').slice(1)
      .map((chunk) => Buffer.from(chunk.split('\r\n\r\n')[0].split('\r\n--')[0].replace(/\r\n/g, ''), 'base64').toString('utf8')).join('\n')

    it('e-mails the dispatcher the stops (text + HTML), no money, records the message and the activity', async () => {
      const { loadId, shipmentId } = await bookableLoad()
      seedCarrier()
      seedCarrierDocs()
      await book(loadId)
      const loadCarrierId = String(activeCarrier().id)
      const loadBefore = table(TABLES.load).get(loadId)!
      const out = await call('SEND_ADDRESS_DETAILS', { loadCarrierId, to: ['dispatch@swift.com'], cc: ['ai4bcat+x@gmail.com'] }) as unknown as { sent: boolean; to: string[] }
      expect(out).toMatchObject({ sent: true, to: ['dispatch@swift.com'] })
      expect(sesSend).toHaveBeenCalledTimes(1)
      const raw = rawOf(0)
      expect(raw).toMatch(/^Subject: PRO .* — Pickup & delivery details \[ref /m)
      expect(raw).toContain('multipart/alternative')
      expect(raw).toContain('text/html')
      const body = decodedParts(raw)
      expect(body).toMatch(/PICKUP: /)
      expect(body).toMatch(/DELIVERY: /)
      expect(body).not.toMatch(/\$|linehaul|carrier rate|total/i)
      const sent = (sesSend.mock.calls[0][0] as { input: { Destination: { ToAddresses: string[]; CcAddresses: string[] } } }).input.Destination
      expect(sent.ToAddresses).toEqual(['dispatch@swift.com'])
      expect(sent.CcAddresses).toEqual(expect.arrayContaining(['tracking@bcatcorp.com', 'ai4bcat+x@gmail.com']))
      const msg = [...table(TABLES.message).values()].find((m) => m.party === 'DISPATCHER')!
      expect(msg).toMatchObject({ direction: 'OUT', kind: 'OTHER', loadCarrierId, status: 'SENT' })
      const audit = [...table(TABLES.audit).values()].find((r) => r.action === 'SEND_ADDRESS_DETAILS')!
      expect(audit).toMatchObject({ entityType: 'SHIPMENT', entityId: shipmentId })
      expect(JSON.parse(String(audit.changes))).toMatchObject({ sentTo: 'dispatch@swift.com', emailStatus: 'SENT' })
      // It does not dispatch the load.
      expect(table(TABLES.load).get(loadId)!.status).toBe(loadBefore.status)
      expect(activeCarrier().dispatchedAt ?? null).toBeNull()
    })

    it('replies in the rate con thread when there is one', async () => {
      const { loadId } = await bookableLoad()
      seedCarrier()
      seedCarrierDocs()
      await book(loadId)
      const loadCarrierId = String(activeCarrier().id)
      sesSend.mockResolvedValueOnce({ MessageId: 'ses-rc' })
      await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] })
      await call('SEND_ADDRESS_DETAILS', { loadCarrierId, to: ['dispatch@swift.com'] })
      const rc = rawOf(0)
      const addr = rawOf(1)
      const subjectOf = (text: string) => /^Subject: (.*)$/m.exec(text)?.[1] ?? ''
      expect(subjectOf(addr)).toBe(`RE: ${subjectOf(rc)}`)
      expect(addr).toMatch(/^In-Reply-To: <ses-rc@email\.amazonses\.com>$/m)
    })

    it('refuses missing or header-injecting recipients and sends nothing', async () => {
      const { loadId } = await bookableLoad()
      seedCarrier()
      seedCarrierDocs()
      await book(loadId)
      const loadCarrierId = String(activeCarrier().id)
      await expect(call('SEND_ADDRESS_DETAILS', { loadCarrierId, to: [] })).rejects.toThrow(/dispatcher e-mail/)
      await expect(call('SEND_ADDRESS_DETAILS', { loadCarrierId, to: ['dispatch@swift.com\r\nBcc: x@y.com'] })).rejects.toThrow(/email/)
      expect(sesSend).not.toHaveBeenCalled()
      expect([...table(TABLES.audit).values()].some((r) => r.action === 'SEND_ADDRESS_DETAILS')).toBe(false)
    })
  })

  it('voids the open link without touching the assignment', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)
    await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] })

    await call('VOID_RATE_CON', { loadCarrierId })
    expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({ rateConStatus: 'VOIDED', rateConToken: null, status: 'ACTIVE' })
    await expect(call('VOID_RATE_CON', { loadCarrierId })).rejects.toThrow(/sent and not yet signed/)
  })

  it('dispatches a booked load and remembers the rate con was never signed', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId, { truckNumber: '4471', trailerNumber: 'T-88' })
    const loadCarrierId = String(activeCarrier().id)

    await call('DISPATCH_LOAD', {
      loadId,
      dispatchedAt: '2026-03-02T11:00:00.000Z',
      driverName: 'Yuri',
      truckNumber: '4471',
      nextCheckCallAt: '2026-03-02T18:00:00.000Z',
      note: 'Loaded and rolling',
    })

    const load = table(TABLES.load).get(loadId)!
    expect(load.status).toBe('DISPATCHED')
    expect(load.checkCallOpen).toBe('OPEN')
    expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({
      dispatchedAt: '2026-03-02T11:00:00.000Z',
      dispatchNote: 'Loaded and rolling',
      driverName: 'Yuri',
      truckNumber: '4471',
      bookingWarnings: ['RATE_CON_NOT_SIGNED'],
    })
  })

  it('refuses to dispatch a load nobody is on', async () => {
    const { loadId } = await bookableLoad()
    await expect(call('DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T11:00:00.000Z' }))
      .rejects.toThrow(/booked load/)
  })

  it('takes the reason from the list that fits the outcome, and voids an open rate con', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)
    await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF_BASE64, to: ['dispatch@swift.com'] })

    // FORGOT_TO_BOUNCE is a TONU reason; a bounce may not borrow it.
    await expect(
      call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'BOUNCED', reason: 'FORGOT_TO_BOUNCE' }),
    ).rejects.toThrow(/reason must be one of/)

    await call('REMOVE_LOAD_CARRIER', {
      loadCarrierId,
      outcome: 'BOUNCED',
      reason: 'REJECTED_RATE_CON',
      note: 'Driver would not sign at that rate',
    })
    expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({
      status: 'BOUNCED',
      removalReason: 'REJECTED_RATE_CON',
      removalNote: 'Driver would not sign at that rate',
      rateConStatus: 'VOIDED',
      rateConToken: null,
    })
  })

  it('refuses a note longer than 250 characters', async () => {
    const { loadId } = await bookableLoad()
    seedCarrier()
    seedCarrierDocs()
    await book(loadId)
    const loadCarrierId = String(activeCarrier().id)
    await expect(
      call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'TONU', reason: 'OTHER', note: 'x'.repeat(251) }),
    ).rejects.toThrow(/maximum length/)
  })
})

// ── RECALC_CHARGES ───────────────────────────────────────────────────────────

describe('RECALC_CHARGES', () => {
  async function priced(): Promise<{ shipmentId: string; loadId: string; orderId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    return ids
  }

  it('replaces the lines, caches the totals and mirrors Load.rate', async () => {
    const { shipmentId, loadId, orderId } = await priced()
    const version = Number(table(TABLES.shipment).get(shipmentId)!.version)
    const bundle = (await call('RECALC_CHARGES', {
      shipmentId,
      expectedVersion: version,
      charges: [
        { side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 300_000, sortOrder: 0 },
        { side: 'CUSTOMER', code: 'DETENTION', calculatedBy: 'FLAT', rateCents: 7_500, count: 2, sortOrder: 1 },
        { side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 240_000, sortOrder: 0 },
      ],
    })) as { charges: Row[]; financials: Row[] }

    expect(bundle.charges).toHaveLength(3)
    expect(bundle.financials[0]).toMatchObject({
      customerRateCents: 300_000,
      revenueCents: 315_000,
      carrierRateCents: 240_000,
      costCents: 240_000,
      profitCents: 75_000,
    })
    expect(table(TABLES.order).get(orderId)!.revenueCents).toBe(315_000)
    expect(table(TABLES.load).get(loadId)!.rate).toBe(315_000)
  })

  it('refuses a stale version', async () => {
    const { shipmentId } = await priced()
    await expect(
      call('RECALC_CHARGES', { shipmentId, expectedVersion: 99, charges: [] }),
    ).rejects.toThrow(/changed by someone else/)
  })

  it('refuses once the financials are frozen', async () => {
    const { shipmentId, loadId } = await priced()
    const financials = table(TABLES.financials).get(loadId)!
    table(TABLES.financials).set(loadId, { ...financials, frozenAt: '2026-03-10T00:00:00.000Z', frozenBy: 'admin@bcatcorp.com' })
    await expect(
      call('RECALC_CHARGES', {
        shipmentId,
        expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
        charges: [{ side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 1, sortOrder: 0 }],
      }),
    ).rejects.toThrow(/frozen/)
  })

  it('prices a percentage fuel surcharge off the linehaul on each side, and reprices it when the linehaul moves', async () => {
    const { shipmentId, loadId, orderId } = await priced()
    const recalc = (linehaulCustomer: number, linehaulCarrier: number) => call('RECALC_CHARGES', {
      shipmentId,
      expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
      charges: [
        { side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: linehaulCustomer, sortOrder: 0 },
        { side: 'CUSTOMER', code: 'FSC', calculatedBy: 'PERCENT', rateCents: 850, count: 1, sortOrder: 10 },
        { side: 'CUSTOMER', code: 'FSC', calculatedBy: 'FLAT', rateCents: 2_000, count: 1, sortOrder: 11 },
        { side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: linehaulCarrier, sortOrder: 0 },
        { side: 'CARRIER', code: 'FSC', calculatedBy: 'PERCENT', rateCents: 500, count: 1, sortOrder: 10 },
      ],
    }) as Promise<{ charges: Row[]; financials: Row[] }>

    const first = await recalc(365_000, 300_000)
    const amounts = (rows: Row[]) => rows.map((c) => [c.side, c.code, c.calculatedBy, c.amountCents])
    expect(amounts(first.charges)).toEqual(expect.arrayContaining([
      ['CUSTOMER', 'FSC', 'PERCENT', 31_025], // 8.5% of $3,650.00; the flat $20.00 beside it is not part of the base
      ['CUSTOMER', 'FSC', 'FLAT', 2_000],
      ['CARRIER', 'FSC', 'PERCENT', 15_000], // 5% of the carrier's $3,000.00
    ]))
    expect(first.financials[0]).toMatchObject({ customerRateCents: 398_025, revenueCents: 398_025, carrierRateCents: 315_000, costCents: 315_000 })
    expect(table(TABLES.order).get(orderId)!.revenueCents).toBe(398_025)
    expect(table(TABLES.load).get(loadId)!.rate).toBe(398_025)

    // The linehaul is edited: the percentage lines follow it, the flat one does not.
    const second = await recalc(400_000, 320_000)
    expect(amounts(second.charges)).toEqual(expect.arrayContaining([
      ['CUSTOMER', 'FSC', 'PERCENT', 34_000],
      ['CUSTOMER', 'FSC', 'FLAT', 2_000],
      ['CARRIER', 'FSC', 'PERCENT', 16_000],
    ]))
    expect(second.financials[0]).toMatchObject({ revenueCents: 436_000, costCents: 336_000 })
    expect(table(TABLES.load).get(loadId)!.rate).toBe(436_000)
  })

  it('refuses a fuel surcharge percentage over 100 percent or below zero', async () => {
    const { shipmentId } = await priced()
    for (const rateCents of [10_001, -1]) {
      await expect(
        call('RECALC_CHARGES', {
          shipmentId,
          expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
          charges: [{ side: 'CUSTOMER', code: 'FSC', calculatedBy: 'PERCENT', rateCents, sortOrder: 1 }],
        }),
      ).rejects.toThrow(/between 0 and 100 percent/)
    }
  })

  it('refuses a negative carrier rate', async () => {
    const { shipmentId } = await priced()
    await expect(
      call('RECALC_CHARGES', {
        shipmentId,
        expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
        charges: [{ side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: -100, sortOrder: 0 }],
      }),
    ).rejects.toThrow(/cannot be negative/)
  })
})

// ── Carrier charges and AP state (step G) ────────────────────────────────────

describe('UPDATE_CARRIER_CHARGES', () => {
  async function assignedLoad(): Promise<{ shipmentId: string; loadId: string; loadCarrierId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    await call('ASSIGN_CARRIER', { loadId: ids.loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })
    const loadCarrierId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    return { ...ids, loadCarrierId }
  }

  function carrierLines(loadCarrierId: string): Row[] {
    return [...table(TABLES.charge).values()]
      .filter((c) => c.side === 'CARRIER' && c.loadCarrierId === loadCarrierId)
      .sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0))
  }

  function customerLines(): Row[] {
    return [...table(TABLES.charge).values()].filter((c) => c.side === 'CUSTOMER')
  }

  function update(loadCarrierId: string, shipmentId: string, charges: Row[]): Promise<Row> {
    return call('UPDATE_CARRIER_CHARGES', {
      loadCarrierId,
      expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
      charges,
    })
  }

  it('rewrites the carrier lines, re-caches the cost and leaves the customer side alone', async () => {
    const { shipmentId, loadId, loadCarrierId } = await assignedLoad()
    const customerBefore = customerLines().map((c) => ({ ...c }))
    const lineId = String(carrierLines(loadCarrierId)[0].id)

    await update(loadCarrierId, shipmentId, [
      { id: lineId, side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 190_000, sortOrder: 0 },
      { side: 'CARRIER', code: 'DETENTION', calculatedBy: 'FLAT', rateCents: 15_000, sortOrder: 1 },
    ])

    expect(carrierLines(loadCarrierId).map((c) => c.amountCents)).toEqual([190_000, 15_000])
    expect(customerLines()).toEqual(customerBefore)
    expect(table(TABLES.financials).get(loadId)!).toMatchObject({
      revenueCents: 250_000,
      costCents: 205_000,
      profitCents: 45_000,
    })
    // Only the rate line is the carrier's rate; detention is cost on top of it.
    expect(table(TABLES.carrier).get(loadCarrierId)!).toMatchObject({
      carrierRateCents: 190_000,
      costCents: 205_000,
    })
  })

  it('refuses once the bill is recorded, and allows it while the customer side is frozen', async () => {
    const { shipmentId, loadId, loadCarrierId } = await assignedLoad()
    const assignment = table(TABLES.carrier).get(loadCarrierId)!
    const lineId = String(carrierLines(loadCarrierId)[0].id)
    const edit = [{ id: lineId, side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 170_000, sortOrder: 0 }]

    table(TABLES.carrier).set(loadCarrierId, {
      ...assignment,
      chargesFinalizedAt: '2026-03-12T00:00:00.000Z',
      invoiceId: 'cbl-1',
    })
    await expect(update(loadCarrierId, shipmentId, edit)).rejects.toThrow(/void it first/)

    // The customer's invoice froze the customer's lines; what the carrier is owed
    // is still open until their own bill is recorded.
    table(TABLES.carrier).set(loadCarrierId, assignment)
    table(TABLES.financials).set(loadId, {
      ...table(TABLES.financials).get(loadId)!,
      frozenAt: '2026-03-12T00:00:00.000Z',
      frozenBy: 'admin@bcatcorp.com',
    })
    await update(loadCarrierId, shipmentId, edit)

    expect(table(TABLES.carrier).get(loadCarrierId)!.costCents).toBe(170_000)
    expect(table(TABLES.financials).get(loadId)!).toMatchObject({
      costCents: 170_000,
      frozenAt: '2026-03-12T00:00:00.000Z',
    })
  })

  it('a customer-only save under a recorded bill passes, even when the form rewords the carrier line; a real pay change is still refused (PRO 14588)', async () => {
    const { shipmentId, loadCarrierId } = await assignedLoad()
    const assignment = table(TABLES.carrier).get(loadCarrierId)!
    const stored = carrierLines(loadCarrierId)[0]
    table(TABLES.charge).set(String(stored.id), { ...stored, label: 'Line haul', sortOrder: 101 })
    table(TABLES.carrier).set(loadCarrierId, { ...assignment, chargesFinalizedAt: '2026-03-12T00:00:00.000Z', invoiceId: 'cbl-1' })
    const customer = { side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 125_000, count: 1, isRate: true, sortOrder: 0 }
    // The form rebuilds the carrier line as "Linehaul", sort order 0: same money, different wording.
    const carrier = (rateCents: number) => ({
      id: String(stored.id), side: 'CARRIER', code: 'LINEHAUL', label: 'Linehaul', calculatedBy: 'FLAT', rateCents, count: 1, isRate: true,
      sortOrder: 0, loadCarrierId,
    })
    const recalc = (charges: Row[]) => call('RECALC_CHARGES', { shipmentId, expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version), charges })

    await recalc([customer, carrier(Number(stored.rateCents))])
    expect(table(TABLES.charge).get(String(stored.id))).toMatchObject({ label: 'Line haul', sortOrder: 101, rateCents: stored.rateCents })
    expect(customerLines().map((c) => c.amountCents)).toEqual([125_000])

    await expect(recalc([customer, carrier(Number(stored.rateCents) + 1000)])).rejects.toThrow(/void it first/)
  })

  it('lets AP correct the pay under a bill still in review, re-snapshotting the bill in the same write', async () => {
    const { shipmentId, loadCarrierId } = await assignedLoad()
    const lineId = String(carrierLines(loadCarrierId)[0].id)
    const bill = {
      id: 'cb-open', loadCarrierId, status: 'IN_REVIEW', version: 3, datesPending: true, payeeKind: 'CARRIER',
      grossCents: 180_000, billedCents: 180_000, varianceCents: 0, quickPay: true, quickPayFeeBps: 300,
      quickPayFeeCents: 5_400, netCents: 174_600, balanceCents: 174_600, paidCents: 0, creditedCents: 0,
    }
    table(TABLES.carrierBill).set('cb-open', bill)
    table(TABLES.carrier).set(loadCarrierId, {
      ...table(TABLES.carrier).get(loadCarrierId)!, chargesFinalizedAt: '2026-11-12T00:00:00.000Z', invoiceId: 'cb-open',
    })

    await update(loadCarrierId, shipmentId, [
      { id: lineId, side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 150_000, sortOrder: 0 },
    ])

    expect(table(TABLES.carrier).get(loadCarrierId)!.costCents).toBe(150_000)
    expect(table(TABLES.carrierBill).get('cb-open')).toMatchObject({
      grossCents: 150_000, billedCents: 150_000, varianceCents: 0,
      quickPayFeeCents: 4_500, netCents: 145_500, balanceCents: 145_500, version: 4,
    })
    expect((table(TABLES.carrierBill).get('cb-open')!.lines as Row[]).map((l) => l.amountCents)).toEqual([150_000])

    // Approved, paid or on a pay run: the amount is frozen again.
    for (const [patch, message] of [
      [{ status: 'TO_BE_PAID' }, /back to review/],
      [{ selectedForPayment: true }, /pay run/],
      [{ paidCents: 100 }, /already been applied/],
    ] as const) {
      table(TABLES.carrierBill).set('cb-open', { ...table(TABLES.carrierBill).get('cb-open')!, status: 'IN_REVIEW', selectedForPayment: undefined, paidCents: 0, ...patch })
      await expect(update(loadCarrierId, shipmentId, [
        { id: lineId, side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 140_000, sortOrder: 0 },
      ])).rejects.toThrow(message)
    }
    expect(table(TABLES.carrier).get(loadCarrierId)!.costCents).toBe(150_000)
  })

  it('leaves the shipment its own record when AP moves a bill\'s amount: who, from, to and why', async () => {
    const { shipmentId, loadCarrierId } = await assignedLoad()
    const lineId = String(carrierLines(loadCarrierId)[0].id)
    table(TABLES.carrierBill).set('cb-amt', {
      id: 'cb-amt', loadCarrierId, shipmentId, shipmentNumber: '20055', billNumber: 'W-77', status: 'IN_REVIEW', version: 1, datesPending: true,
      payeeKind: 'CARRIER', grossCents: 180_000, billedCents: 180_000, varianceCents: 0, quickPay: false, quickPayFeeCents: 0,
      netCents: 180_000, balanceCents: 180_000, paidCents: 0, creditedCents: 0,
    })
    table(TABLES.carrier).set(loadCarrierId, {
      ...table(TABLES.carrier).get(loadCarrierId)!, chargesFinalizedAt: '2026-11-12T00:00:00.000Z', invoiceId: 'cb-amt',
    })

    await call('UPDATE_CARRIER_CHARGES', {
      loadCarrierId,
      expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
      charges: [{ id: lineId, side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 175_000, sortOrder: 0 }],
      amountReason: 'Carrier invoice differs: carrier invoice $1,750.00, was $1,800.00',
    })

    const entry = [...table(TABLES.audit).values()].find((row) => row.action === 'CARRIER_BILL_AMOUNT_CHANGED' && row.entityId === shipmentId)
    expect(entry).toBeTruthy()
    expect(entry!.entityType).toBe('SHIPMENT')
    expect(typeof entry!.user).toBe('string')
    expect(String(entry!.user).length).toBeGreaterThan(0)
    const changes = JSON.parse(String(entry!.changes))
    expect(changes).toMatchObject({
      bill: 'W-77', billId: 'cb-amt', fromCents: 180_000, toCents: 175_000, why: 'Carrier invoice differs: carrier invoice $1,750.00, was $1,800.00',
    })
  })

  it('writes no amount entry when the bill\'s total did not move', async () => {
    const { shipmentId, loadCarrierId } = await assignedLoad()
    const lineId = String(carrierLines(loadCarrierId)[0].id)
    table(TABLES.carrierBill).set('cb-same', {
      id: 'cb-same', loadCarrierId, shipmentId, status: 'IN_REVIEW', version: 1, payeeKind: 'CARRIER', grossCents: 180_000, billedCents: 180_000,
      varianceCents: 0, quickPay: false, quickPayFeeCents: 0, netCents: 180_000, balanceCents: 180_000, paidCents: 0, creditedCents: 0,
    })
    table(TABLES.carrier).set(loadCarrierId, {
      ...table(TABLES.carrier).get(loadCarrierId)!, chargesFinalizedAt: '2026-11-12T00:00:00.000Z', invoiceId: 'cb-same',
    })
    await update(loadCarrierId, shipmentId, [{ id: lineId, side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 180_000, sortOrder: 0 }])
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'CARRIER_BILL_AMOUNT_CHANGED')).toBe(false)
  })

  it('refuses a customer line and a line belonging to somebody else', async () => {
    const { shipmentId, loadCarrierId } = await assignedLoad()
    const customerId = String(customerLines()[0].id)
    await expect(
      update(loadCarrierId, shipmentId, [{ side: 'CUSTOMER', code: 'LINEHAUL', rateCents: 1, sortOrder: 0 }]),
    ).rejects.toThrow(/must be CARRIER/)
    await expect(
      update(loadCarrierId, shipmentId, [{ id: customerId, side: 'CARRIER', code: 'LINEHAUL', rateCents: 1, sortOrder: 0 }]),
    ).rejects.toThrow(/not a line on this assignment/)
    expect(customerLines()[0].amountCents).toBe(250_000)
  })

  it('re-caches a TONU\'d assignment, which is still owed its retained line', async () => {
    const { shipmentId, loadCarrierId } = await assignedLoad()
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'TONU', reason: 'CUSTOMER_NOT_READY' })
    const lineId = String(carrierLines(loadCarrierId)[0].id)

    await update(loadCarrierId, shipmentId, [
      { id: lineId, side: 'CARRIER', code: 'TONU', calculatedBy: 'FLAT', rateCents: 50_000, sortOrder: 0 },
    ])

    expect(table(TABLES.carrier).get(loadCarrierId)!.costCents).toBe(50_000)
  })

  it('refuses an own-fleet leg, which is paid by settlement', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-1' })
    const loadCarrierId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    await expect(update(loadCarrierId, ids.shipmentId, [])).rejects.toThrow(/settlement/)
  })

  it('refuses a stale version', async () => {
    const { loadCarrierId } = await assignedLoad()
    await expect(
      call('UPDATE_CARRIER_CHARGES', { loadCarrierId, expectedVersion: 99, charges: [] }),
    ).rejects.toThrow(/changed by someone else/)
  })

  it('holds a finalized assignment\'s lines still against every other pricing path', async () => {
    const { shipmentId, loadCarrierId } = await assignedLoad()
    const customerId = String(customerLines()[0].id)
    const lineId = String(carrierLines(loadCarrierId)[0].id)
    table(TABLES.carrier).set(loadCarrierId, {
      ...table(TABLES.carrier).get(loadCarrierId)!,
      chargesFinalizedAt: '2026-03-12T00:00:00.000Z',
    })
    const recalc = (charges: Row[]): Promise<Row> =>
      call('RECALC_CHARGES', {
        shipmentId,
        expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
        charges,
      })
    const customerLine = { id: customerId, side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 250_000, count: 1, sortOrder: 0 }
    const carrierLine = { id: lineId, side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 180_000, count: 1, sortOrder: 0, loadCarrierId }

    await expect(recalc([customerLine])).rejects.toThrow(/void it first/)
    await expect(recalc([customerLine, { ...carrierLine, rateCents: 175_000 }])).rejects.toThrow(/void it first/)
    await expect(
      recalc([customerLine, carrierLine, { side: 'CARRIER', code: 'DETENTION', calculatedBy: 'FLAT', rateCents: 100, sortOrder: 1, loadCarrierId }]),
    ).rejects.toThrow(/void it first/)

    // The same lines, resubmitted unchanged, are not an edit.
    await recalc([customerLine, carrierLine])
    expect(carrierLines(loadCarrierId)).toHaveLength(1)
    expect(carrierLines(loadCarrierId)[0].amountCents).toBe(180_000)
  })
})

describe('AP state on an assignment', () => {
  async function openLoad(): Promise<{ shipmentId: string; loadId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }

  function assignment(id: string): Row {
    return table(TABLES.carrier).get(id)!
  }

  function activeId(): string {
    return String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
  }

  it('keeps an own-fleet leg out of AP entirely', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })

    const own = assignment(activeId())
    expect(own.apStatus).toBeUndefined()
    expect(own.apOpen).toBeUndefined()
  })

  it('takes a bounced assignment off the AP worklist and leaves a TONU\'d one on it', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_CARRIER', { loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })
    const bouncedId = activeId()
    expect(assignment(bouncedId).apOpen).toBe('OPEN')

    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: bouncedId, outcome: 'BOUNCED', reason: 'CARRIER_CANNOT_TAKE' })
    // The key has to leave the row: a NULL in an index key is refused outright.
    expect('apOpen' in assignment(bouncedId)).toBe(false)

    await call('ASSIGN_CARRIER', { loadId, carrierName: 'WERNER', carrierRateCents: 190_000 })
    const tonuId = activeId()
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: tonuId, outcome: 'TONU', reason: 'CUSTOMER_NOT_READY' })
    expect(assignment(tonuId).apOpen).toBe('OPEN')
  })

  it('refuses to bounce an assignment that has a bill, and still allows a TONU', async () => {
    const { loadId } = await openLoad()
    await call('ASSIGN_CARRIER', { loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })
    const loadCarrierId = activeId()
    table(TABLES.carrier).set(loadCarrierId, { ...assignment(loadCarrierId), invoiceId: 'cbl-1' })

    await expect(
      call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'BOUNCED', reason: 'CARRIER_CANNOT_TAKE' }),
    ).rejects.toThrow(/void the bill first/)
    expect(assignment(loadCarrierId).status).toBe('ACTIVE')

    await call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'TONU', reason: 'CUSTOMER_NOT_READY' })
    expect(assignment(loadCarrierId).status).toBe('TONU')
  })

  it('refuses to cancel a shipment with a carrier bill on it', async () => {
    const { shipmentId, loadId } = await openLoad()
    await call('ASSIGN_CARRIER', { loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })
    const loadCarrierId = activeId()
    table(TABLES.carrier).set(loadCarrierId, { ...assignment(loadCarrierId), invoiceId: 'cbl-1' })

    const cancel = (): Promise<Row> =>
      call('SET_SHIPMENT_STATUS', {
        shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
        status: 'CANCELED',
        reason: 'customer canceled',
      })
    await expect(cancel()).rejects.toThrow(/SWIFT has a carrier bill/)

    table(TABLES.carrier).set(loadCarrierId, { ...assignment(loadCarrierId), invoiceId: null })
    const canceled = (await cancel()) as { shipment: Row }
    expect(canceled.shipment.status).toBe('CANCELED')
  })
})

// ── Check calls and tracking (step D) ────────────────────────────────────────

describe('check calls', () => {
  async function openLoad(): Promise<{ shipmentId: string; loadId: string; orderId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }

  async function trackedLoad(): Promise<{ shipmentId: string; loadId: string; orderId: string; carrierId: string }> {
    const ids = await openLoad()
    await call('ASSIGN_CARRIER', { loadId: ids.loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })
    const carrierId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    // Step AM: dispatch needs the four driver fields on the assignment.
    table(TABLES.carrier).set(carrierId, {
      ...table(TABLES.carrier).get(carrierId)!, driverName: 'Yuri', driverPhone: '+12245550137', truckNumber: '4471', trailerNumber: 'T-88',
    })
    return { ...ids, carrierId }
  }

  const stamp = (loadId: string): string => String(table(TABLES.load).get(loadId)!.updatedAt)
  const logged = (): Row[] => [...table(TABLES.checkCall).values()]
  const stopsOf = (loadId: string): Row[] => JSON.parse(String(table(TABLES.load).get(loadId)!.stops)) as Row[]

  /** The last raw UpdateItem this handler sent to the Load table. */
  function lastLoadUpdate(): UpdateSpec {
    const updates = send.mock.calls
      .map(([cmd]) => cmd as MockCommand)
      .filter((cmd) => cmd.__type === 'Update' && cmd.input.TableName === TABLES.load)
    return updates[updates.length - 1].input as unknown as UpdateSpec
  }

  it('logs where the truck is without touching the stop clock', async () => {
    const { loadId } = await trackedLoad()
    const result = (await call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-02T15:00:00.000Z',
      type: 'LOCATION_UPDATE',
      city: 'JOLIET',
      state: 'IL',
      lat: 41.525,
      lng: -88.081,
      personName: 'Mark at Swift',
      note: 'rolling, no delays',
    })) as { bundle: { loads: Row[] }; event: Row }

    expect(result.event).toMatchObject({
      type: 'LOCATION_UPDATE',
      source: 'MANUAL',
      note: 'rolling, no delays',
      createdBy: 'dispatch@bcatcorp.com',
      statusAfter: null,
    })
    expect(table(TABLES.load).get(loadId)).toMatchObject({
      status: 'BOOKED',
      lastCheckCallAt: '2026-03-02T15:00:00.000Z',
      lastCheckCallType: 'LOCATION_UPDATE',
      lastKnownCity: 'JOLIET',
      lastKnownState: 'IL',
      lastKnownLat: 41.525,
      lastKnownSource: 'MANUAL',
    })
    expect(stopsOf(loadId)[0].arrivedAt ?? null).toBeNull()
    // The bundle comes back fresh, so the dialog's next call has a live CAS token.
    expect(String(result.bundle.loads[0].updatedAt)).toBe(stamp(loadId))
  })

  it('stamps the stop it is told about and moves the load from the clock', async () => {
    const { loadId } = await trackedLoad()
    const result = (await call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-02T13:05:00.000Z',
      type: 'ARRIVED',
      stopId: 'stp-pu',
    })) as { event: Row }

    expect(result.event.id).toBe(`evt:${loadId}:stp-pu:ARRIVED`)
    expect(result.event).toMatchObject({ statusBefore: 'BOOKED', statusAfter: 'LOADING' })
    expect(stopsOf(loadId)[0].arrivedAt).toBe('2026-03-02T13:05:00.000Z')
    expect(table(TABLES.load).get(loadId)).toMatchObject({ status: 'LOADING', statusSource: 'CHECK_CALL' })
  })

  it('records who the time came from: the tracking link when it says so, a person otherwise', async () => {
    const { loadId } = await trackedLoad()
    await call('LOG_CHECK_CALL', { loadId, expectedUpdatedAt: stamp(loadId), at: '2026-03-02T13:05:00.000Z', type: 'ARRIVED', stopId: 'stp-pu', stampSource: 'TRACKING_LINK' })
    expect(stopsOf(loadId)[0]).toMatchObject({ arrivedAt: '2026-03-02T13:05:00.000Z', arrivedSource: 'TRACKING_LINK' })
    await call('LOG_CHECK_CALL', { loadId, expectedUpdatedAt: stamp(loadId), at: '2026-03-02T15:00:00.000Z', type: 'DEPARTED', stopId: 'stp-pu' })
    expect(stopsOf(loadId)[0]).toMatchObject({ departedAt: '2026-03-02T15:00:00.000Z', departedSource: 'MANUAL' })
    // A later tracking-link tap does not move a time that is already there.
    await call('LOG_CHECK_CALL', { loadId, expectedUpdatedAt: stamp(loadId), at: '2026-03-02T16:00:00.000Z', type: 'DEPARTED', stopId: 'stp-pu', stampSource: 'TRACKING_LINK' })
    expect(stopsOf(loadId)[0]).toMatchObject({ departedAt: '2026-03-02T15:00:00.000Z', departedSource: 'MANUAL' })
  })

  it('delivers the load and stamps when it happened', async () => {
    const { loadId } = await trackedLoad()
    await call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-03T15:00:00.000Z',
      type: 'DEPARTED',
      stopId: 'stp-de',
    })
    expect(table(TABLES.load).get(loadId)).toMatchObject({
      status: 'DELIVERED',
      deliveredAt: '2026-03-03T15:00:00.000Z',
    })
  })

  it('counts a stop event once when the driver app reported it first', async () => {
    const { loadId, shipmentId } = await trackedLoad()
    const eventId = `evt:${loadId}:stp-pu:ARRIVED`
    table(TABLES.checkCall).set(eventId, {
      id: eventId,
      loadId,
      shipmentId,
      stopId: 'stp-pu',
      at: '2026-03-02T12:55:00.000Z',
      type: 'ARRIVED',
      source: 'DRIVER_APP',
      createdBy: 'driver:drv-1',
    })

    const result = (await call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-02T13:30:00.000Z',
      type: 'ARRIVED',
      stopId: 'stp-pu',
      note: 'driver says he is in the door',
    })) as { event: Row }

    expect(result.event.type).toBe('LOCATION_UPDATE')
    expect(result.event.note).toBe('driver says he is in the door')
    const arrivals = logged().filter((r) => r.type === 'ARRIVED')
    expect(arrivals).toHaveLength(1)
    expect(arrivals[0]).toMatchObject({ source: 'DRIVER_APP', at: '2026-03-02T12:55:00.000Z' })
    // The first report of an arrival is the one that counts.
    expect(stopsOf(loadId)[0].arrivedAt ?? null).toBeNull()
  })

  it('refuses a row the system writes for itself', async () => {
    const { loadId } = await trackedLoad()
    await expect(call('LOG_CHECK_CALL', {
      loadId, expectedUpdatedAt: stamp(loadId), at: '2026-03-02T15:00:00.000Z', type: 'DISPATCH',
    })).rejects.toThrow(/written by the system/)
  })

  it('refuses an arrival that names no stop on the load', async () => {
    const { loadId } = await trackedLoad()
    await expect(call('LOG_CHECK_CALL', {
      loadId, expectedUpdatedAt: stamp(loadId), at: '2026-03-02T15:00:00.000Z', type: 'ARRIVED',
    })).rejects.toThrow(/name a stop/)
    await expect(call('LOG_CHECK_CALL', {
      loadId, expectedUpdatedAt: stamp(loadId), at: '2026-03-02T15:00:00.000Z', type: 'DEPARTED', stopId: 'stp-nope',
    })).rejects.toThrow(/name a stop/)
  })

  it('refuses an incident with no incident type', async () => {
    const { loadId } = await trackedLoad()
    await expect(call('LOG_CHECK_CALL', {
      loadId, expectedUpdatedAt: stamp(loadId), at: '2026-03-02T15:00:00.000Z', type: 'INCIDENT',
    })).rejects.toThrow(/incident type/)
  })

  it('refuses a check call logged from the future', async () => {
    const { loadId } = await trackedLoad()
    const future = new Date(Date.now() + 20 * 60_000).toISOString()
    await expect(call('LOG_CHECK_CALL', {
      loadId, expectedUpdatedAt: stamp(loadId), at: future, type: 'NOTE',
    })).rejects.toThrow(/in the future/)
  })

  it('refuses a canceled load', async () => {
    const { loadId } = await trackedLoad()
    table(TABLES.load).set(loadId, { ...table(TABLES.load).get(loadId)!, status: 'CANCELED' })
    await expect(call('LOG_CHECK_CALL', {
      loadId, expectedUpdatedAt: stamp(loadId), at: '2026-03-02T15:00:00.000Z', type: 'NOTE',
    })).rejects.toThrow(/canceled/)
  })

  it('refuses a load that is not part of a shipment', async () => {
    table(TABLES.load).set('lod-legacy', {
      id: 'lod-legacy', status: 'BOOKED', updatedAt: '2026-01-01T00:00:00.000Z',
    })
    await expect(call('LOG_CHECK_CALL', {
      loadId: 'lod-legacy',
      expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
      at: '2026-03-02T15:00:00.000Z',
      type: 'NOTE',
    })).rejects.toThrow(/not part of a shipment/)
  })

  it('refuses a load somebody else moved first', async () => {
    const { loadId } = await trackedLoad()
    await expect(call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      at: '2026-03-02T15:00:00.000Z',
      type: 'NOTE',
    })).rejects.toThrow(/changed by someone else/)
    expect(logged()).toHaveLength(0)
  })

  it('refuses incident charges once the financials are frozen', async () => {
    const { loadId } = await trackedLoad()
    const financials = table(TABLES.financials).get(loadId)!
    table(TABLES.financials).set(loadId, { ...financials, frozenAt: '2026-03-10T00:00:00.000Z' })
    await expect(call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-02T15:00:00.000Z',
      type: 'INCIDENT',
      incidentType: 'DETENTION',
      charges: [{ side: 'CUSTOMER', code: 'DETENTION', rateCents: 7_500 }],
    })).rejects.toThrow(/frozen/)
  })

  it('refuses a carrier charge with nobody on the load, and a negative one', async () => {
    const { loadId } = await openLoad()
    await expect(call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-02T15:00:00.000Z',
      type: 'INCIDENT',
      incidentType: 'DETENTION',
      charges: [{ side: 'CARRIER', code: 'DETENTION', rateCents: 7_500 }],
    })).rejects.toThrow(/active carrier/)

    const { loadId: covered } = await trackedLoad()
    await expect(call('LOG_CHECK_CALL', {
      loadId: covered,
      expectedUpdatedAt: stamp(covered),
      at: '2026-03-02T15:00:00.000Z',
      type: 'INCIDENT',
      incidentType: 'DETENTION',
      charges: [{ side: 'CARRIER', code: 'DETENTION', rateCents: -7_500 }],
    })).rejects.toThrow(/cannot be negative/)
    expect([...table(TABLES.charge).values()].filter((c) => c.code === 'DETENTION')).toHaveLength(0)
  })

  it('bills an incident on both sides and moves every cached total', async () => {
    const { loadId, orderId, carrierId } = await trackedLoad()
    const result = (await call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-02T18:00:00.000Z',
      type: 'INCIDENT',
      incidentType: 'DETENTION',
      note: 'three hours on the dock',
      charges: [{ side: 'BOTH', code: 'DETENTION', rateCents: 7_500, count: 3 }],
    })) as { event: Row }

    const detention = [...table(TABLES.charge).values()].filter((c) => c.code === 'DETENTION')
    expect(detention.map((c) => c.side).sort()).toEqual(['CARRIER', 'CUSTOMER'])
    expect(detention.every((c) => c.amountCents === 22_500)).toBe(true)
    expect(detention.find((c) => c.side === 'CARRIER')!.loadCarrierId).toBe(carrierId)
    expect(detention.find((c) => c.side === 'CUSTOMER')!.loadCarrierId).toBeNull()
    expect(table(TABLES.financials).get(loadId)).toMatchObject({
      revenueCents: 272_500,
      costCents: 202_500,
      carrierRateCents: 180_000,
    })
    expect(table(TABLES.order).get(orderId)!.revenueCents).toBe(272_500)
    expect(table(TABLES.load).get(loadId)).toMatchObject({ rate: 272_500, openIncidentCount: 1 })
    expect(table(TABLES.carrier).get(carrierId)!.costCents).toBe(202_500)
    expect(result.event.incidentOpen).toBe('OPEN')
    expect(result.event.charges).toHaveLength(2)
  })

  it('refuses the event and its money when the load moves under the transaction', async () => {
    const { loadId } = await trackedLoad()
    const chargesBefore = table(TABLES.charge).size
    const expectedUpdatedAt = stamp(loadId)
    // The projector stamps the same load after the handler read it. The CAS the
    // Load's own mutation carries is too late: the event row and the charge lines
    // commit first, so the guard has to be inside the transaction.
    send.mockImplementation(async (cmd: MockCommand) => {
      if (cmd.__type === 'Transact') {
        table(TABLES.load).set(loadId, {
          ...table(TABLES.load).get(loadId)!,
          updatedAt: '2026-03-02T18:00:01.000Z',
        })
      }
      return runCommand(cmd)
    })

    await expect(call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt,
      at: '2026-03-02T18:00:00.000Z',
      type: 'ARRIVED',
      stopId: 'stp-pu',
      charges: [{ side: 'BOTH', code: 'DETENTION', rateCents: 7_500, count: 3 }],
    })).rejects.toThrow(/changed by someone else/)

    const transacted = send.mock.calls
      .map(([cmd]) => cmd as MockCommand)
      .filter((cmd) => cmd.__type === 'Transact')
      .pop()!.input.TransactItems as Record<string, Record<string, unknown>>[]
    // The load's CAS is the first item, so the refusal covers the whole write.
    expect(Object.keys(transacted[0])).toEqual(['ConditionCheck'])
    const check = transacted[0].ConditionCheck as {
      TableName: string
      ExpressionAttributeValues: Record<string, { S?: string }>
    }
    expect(check.TableName).toBe(TABLES.load)
    expect(check.ExpressionAttributeValues[':casExpectedUpdatedAt'].S).toBe(expectedUpdatedAt)

    expect(logged()).toHaveLength(0)
    expect(table(TABLES.charge).size).toBe(chargesBefore)
    expect(stopsOf(loadId)[0].arrivedAt ?? null).toBeNull()
  })

  it('recounts the open incidents instead of decrementing a stale read', async () => {
    const { loadId } = await trackedLoad()
    const openIncident = async (incidentType: string, at: string): Promise<string> => {
      const { event } = (await call('LOG_CHECK_CALL', {
        loadId, expectedUpdatedAt: stamp(loadId), at, type: 'INCIDENT', incidentType,
      })) as { event: Row }
      return String(event.id)
    }
    const first = await openIncident('BREAKDOWN', '2026-03-02T18:00:00.000Z')
    const second = await openIncident('DELAY', '2026-03-02T19:00:00.000Z')
    expect(table(TABLES.load).get(loadId)!.openIncidentCount).toBe(2)

    // Both dispatchers read the load while two exceptions are open. The first is
    // held right after its REMOVE lands, so it writes the count last.
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    send.mockImplementation(async (cmd: MockCommand) => {
      const holds = cmd.__type === 'Update'
        && cmd.input.TableName === TABLES.checkCall
        && JSON.stringify(cmd.input.Key).includes(first)
      const result = runCommand(cmd)
      if (holds) await held
      return result
    })

    const slow = call('RESOLVE_INCIDENT', { checkCallId: first, note: 'towed in' })
    await call('RESOLVE_INCIDENT', { checkCallId: second, note: 'roads opened' })
    release()
    await slow

    expect([...table(TABLES.checkCall).values()].filter((c) => c.incidentOpen === 'OPEN')).toHaveLength(0)
    expect(table(TABLES.load).get(loadId)!.openIncidentCount).toBe(0)
  })

  it('resolves an incident once, and refuses the second attempt', async () => {
    const { loadId } = await trackedLoad()
    const { event } = (await call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-02T18:00:00.000Z',
      type: 'INCIDENT',
      incidentType: 'BREAKDOWN',
      note: 'blew a steer tire',
    })) as { event: Row }
    expect(table(TABLES.load).get(loadId)!.openIncidentCount).toBe(1)

    const resolved = (await call('RESOLVE_INCIDENT', {
      checkCallId: event.id,
      note: 'back on the road at 20:00',
    })) as { event: Row }

    expect(resolved.event).toMatchObject({
      resolvedBy: 'dispatch@bcatcorp.com',
      resolutionNote: 'back on the road at 20:00',
    })
    expect('incidentOpen' in table(TABLES.checkCall).get(String(event.id))!).toBe(false)
    expect(table(TABLES.load).get(loadId)!.openIncidentCount).toBe(0)

    await expect(call('RESOLVE_INCIDENT', { checkCallId: event.id })).rejects.toThrow(/already resolved/)
    expect(table(TABLES.load).get(loadId)!.openIncidentCount).toBe(0)
  })

  it('sets the reminder, then clears it with a REMOVE rather than a stored null', async () => {
    const { loadId } = await trackedLoad()
    await call('LOG_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      at: '2026-03-02T15:00:00.000Z',
      type: 'NOTE',
      note: 'spoke to the driver',
      nextCheckCallAt: '2026-03-02T19:00:00.000Z',
      nextCheckCallNote: 'call once he clears the DC',
    })
    expect(table(TABLES.load).get(loadId)).toMatchObject({
      checkCallOpen: 'OPEN',
      nextCheckCallAt: '2026-03-02T19:00:00.000Z',
      nextCheckCallNote: 'call once he clears the DC',
    })

    // The notifier nagged for that schedule before anybody cleared it.
    table(TABLES.load).set(loadId, {
      ...table(TABLES.load).get(loadId)!,
      checkCallDueNotifiedAt: '2026-03-02T19:01:00.000Z',
    })
    await call('SET_NEXT_CHECK_CALL', { loadId, expectedUpdatedAt: stamp(loadId), nextCheckCallAt: null })

    const load = table(TABLES.load).get(loadId)!
    expect('checkCallOpen' in load).toBe(false)
    expect('nextCheckCallAt' in load).toBe(false)
    expect('nextCheckCallNote' in load).toBe(false)
    expect('checkCallDueNotifiedAt' in load).toBe(false)
    const update = lastLoadUpdate()
    expect(update.UpdateExpression).toMatch(/REMOVE\b[^]*#checkCallOpen/)
    expect(JSON.stringify(update.ExpressionAttributeValues)).not.toContain('NULL')
  })

  it('re-arms the notifier when the reminder is moved', async () => {
    const { loadId } = await trackedLoad()
    await call('SET_NEXT_CHECK_CALL', {
      loadId, expectedUpdatedAt: stamp(loadId), nextCheckCallAt: '2026-03-02T19:00:00.000Z',
    })
    table(TABLES.load).set(loadId, {
      ...table(TABLES.load).get(loadId)!,
      checkCallDueNotifiedAt: '2026-03-02T19:01:00.000Z',
      checkCallOverdueNotifiedAt: '2026-03-02T19:16:00.000Z',
    })

    await call('SET_NEXT_CHECK_CALL', {
      loadId, expectedUpdatedAt: stamp(loadId), nextCheckCallAt: '2026-03-02T23:00:00.000Z', note: 'snoozed',
    })
    const load = table(TABLES.load).get(loadId)!
    expect(load).toMatchObject({
      checkCallOpen: 'OPEN',
      nextCheckCallAt: '2026-03-02T23:00:00.000Z',
      nextCheckCallNote: 'snoozed',
    })
    expect('checkCallDueNotifiedAt' in load).toBe(false)
    expect('checkCallOverdueNotifiedAt' in load).toBe(false)
  })

  it('refuses a reminder on a load somebody else moved first', async () => {
    const { loadId } = await trackedLoad()
    await expect(call('SET_NEXT_CHECK_CALL', {
      loadId, expectedUpdatedAt: '2020-01-01T00:00:00.000Z', nextCheckCallAt: null,
    })).rejects.toThrow(/changed by someone else/)
  })

  it('records the ETA the carrier gave, and refuses one from a carrier off the load', async () => {
    const { loadId, carrierId } = await trackedLoad()
    const result = (await call('SET_ETA', {
      loadCarrierId: carrierId,
      expectedUpdatedAt: String(table(TABLES.carrier).get(carrierId)!.updatedAt),
      deliveryEtaAt: '2026-03-03T12:00:00.000Z',
      note: 'running two hours early',
    })) as { event: Row }

    expect(result.event).toMatchObject({
      type: 'ETA_UPDATE',
      source: 'SYSTEM',
      loadId,
      deliveryEtaAt: '2026-03-03T12:00:00.000Z',
      createdBy: 'dispatch@bcatcorp.com',
    })
    expect(table(TABLES.carrier).get(carrierId)!.deliveryEtaAt).toBe('2026-03-03T12:00:00.000Z')

    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: carrierId, outcome: 'BOUNCED', reason: 'GAVE_BACK' })
    await expect(call('SET_ETA', {
      loadCarrierId: carrierId,
      expectedUpdatedAt: String(table(TABLES.carrier).get(carrierId)!.updatedAt),
      deliveryEtaAt: '2026-03-03T14:00:00.000Z',
    })).rejects.toThrow(/currently on the load/)
  })

  it('logs the stop event a dispatcher types in, and never over the driver app', async () => {
    const { loadId, shipmentId } = await trackedLoad()
    await call('UPDATE_STOP', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      op: 'SET_TIMES',
      stopId: 'stp-pu',
      patch: { arrivedAt: '2026-03-02T13:05:00.000Z', departedAt: '2026-03-02T15:00:00.000Z' },
    })
    expect(logged().map((r) => String(r.id)).sort()).toEqual([
      `evt:${loadId}:stp-pu:ARRIVED`,
      `evt:${loadId}:stp-pu:DEPARTED`,
    ])
    expect(logged().every((r) => r.source === 'MANUAL')).toBe(true)

    // The projector got to the delivery first; the staff edit must not overwrite it.
    const eventId = `evt:${loadId}:stp-de:ARRIVED`
    table(TABLES.checkCall).set(eventId, {
      id: eventId, loadId, shipmentId, stopId: 'stp-de',
      at: '2026-03-03T11:00:00.000Z', type: 'ARRIVED', source: 'DRIVER_APP', createdBy: 'driver:drv-1',
    })
    await call('UPDATE_STOP', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      op: 'SET_TIMES',
      stopId: 'stp-de',
      patch: { arrivedAt: '2026-03-03T11:30:00.000Z' },
    })
    expect(table(TABLES.checkCall).get(eventId)).toMatchObject({
      source: 'DRIVER_APP',
      at: '2026-03-03T11:00:00.000Z',
    })
    expect(logged()).toHaveLength(3)
  })

  it('opens the tracking log when the load is dispatched', async () => {
    const { loadId } = await trackedLoad()
    await call('DISPATCH_LOAD', {
      loadId,
      dispatchedAt: '2026-03-02T11:00:00.000Z',
      nextCheckCallAt: '2026-03-02T15:00:00.000Z',
      nextCheckCallNote: 'first call after the yard',
    })
    expect(logged()).toHaveLength(1)
    expect(logged()[0]).toMatchObject({
      type: 'DISPATCH',
      source: 'SYSTEM',
      at: '2026-03-02T11:00:00.000Z',
      statusAfter: 'DISPATCHED',
      nextCheckCallAt: '2026-03-02T15:00:00.000Z',
    })
    expect(table(TABLES.load).get(loadId)).toMatchObject({
      status: 'DISPATCHED',
      checkCallOpen: 'OPEN',
    })
  })

  it('revokes the carrier ping link when the carrier comes off the load', async () => {
    const { loadId, shipmentId, carrierId } = await trackedLoad()
    table(TABLES.trackingLink).set('tok-1', {
      id: 'tok-1',
      kind: 'CARRIER_PING',
      status: 'ACTIVE',
      shipmentId,
      loadId,
      loadCarrierId: carrierId,
      expiresAt: '2026-03-10T00:00:00.000Z',
      createdBy: 'dispatch@bcatcorp.com',
    })
    table(TABLES.carrier).set(carrierId, {
      ...table(TABLES.carrier).get(carrierId)!,
      trackingLinkId: 'tok-1',
      trackingStartedAt: '2026-03-01T00:00:00.000Z',
    })

    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: carrierId, outcome: 'BOUNCED', reason: 'GAVE_BACK' })

    expect(table(TABLES.trackingLink).get('tok-1')).toMatchObject({
      status: 'REVOKED',
      revokedBy: 'dispatch@bcatcorp.com',
    })
    expect(table(TABLES.trackingLink).get('tok-1')!.revokedAt).toBeTruthy()
    const carrier = table(TABLES.carrier).get(carrierId)!
    expect(carrier.trackingLinkId).toBeNull()
    expect(carrier.trackingStoppedAt).toBeTruthy()
  })

  it('disarms the check-call reminder when the carrier comes off the load', async () => {
    const { loadId, carrierId } = await trackedLoad()
    await call('SET_NEXT_CHECK_CALL', {
      loadId,
      expectedUpdatedAt: stamp(loadId),
      nextCheckCallAt: '2026-03-02T19:00:00.000Z',
      note: 'call once he clears the DC',
    })
    table(TABLES.load).set(loadId, {
      ...table(TABLES.load).get(loadId)!,
      checkCallDueNotifiedAt: '2026-03-02T19:01:00.000Z',
      checkCallOverdueNotifiedAt: '2026-03-02T19:16:00.000Z',
    })

    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: carrierId, outcome: 'BOUNCED', reason: 'GAVE_BACK' })

    const load = table(TABLES.load).get(loadId)!
    expect(load.status).toBe('SOURCING')
    expect('checkCallOpen' in load).toBe(false)
    expect('nextCheckCallAt' in load).toBe(false)
    expect('nextCheckCallNote' in load).toBe(false)
    expect('checkCallDueNotifiedAt' in load).toBe(false)
    expect('checkCallOverdueNotifiedAt' in load).toBe(false)
    // Cleared through the REMOVE path; a stored NULL breaks the sparse GSI key.
    const update = lastLoadUpdate()
    expect(update.UpdateExpression).toMatch(/REMOVE\b[^]*#checkCallOpen/)
    expect(JSON.stringify(update.ExpressionAttributeValues)).not.toContain('NULL')
  })
})

// ── SET_AR_STATUS ────────────────────────────────────────────────────────────

describe('SET_AR_STATUS', () => {
  async function deliverable(): Promise<{ shipmentId: string; orderId: string; loadId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }

  /**
   * Everything Ryne's release gate asks for besides delivery: an ACTIVE leg (own
   * fleet, so there is no rate con and no carrier bill to settle) and the two
   * documents nobody bills without.
   */
  function seedReleasePaperwork(ids: { shipmentId: string; loadId: string }): void {
    table(TABLES.carrier).set('lcr-own', {
      id: 'lcr-own', shipmentId: ids.shipmentId, loadId: ids.loadId,
      kind: 'OWN_ASSET', status: 'ACTIVE', sequence: 1, driverId: 'drv-1',
      createdAt: '2026-03-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z',
    })
    // Step W: an own-fleet leg is only releasable with the driver on the Load mirrors too.
    table(TABLES.load).set(ids.loadId, {
      ...table(TABLES.load).get(ids.loadId)!,
      pickupDriverId: 'drv-1',
      deliveryDriverId: 'drv-1',
    })
    for (const type of ['BOL', 'POD', 'RATE_CON']) {
      table(TABLES.shipmentDocument).set(`doc-${type}`, {
        id: `doc-${type}`, shipmentId: ids.shipmentId, loadId: ids.loadId,
        type, status: 'ACTIVE', name: `${type}.pdf`,
        uploadedAt: '2026-03-03T18:00:00.000Z',
        createdAt: '2026-03-03T18:00:00.000Z', updatedAt: '2026-03-03T18:00:00.000Z',
      })
    }
  }

  async function deliver(ids: { loadId: string }): Promise<void> {
    for (const status of ['BOOKED', 'DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
      await call('SET_LOAD_STATUS', { loadId: ids.loadId, status })
    }
  }

  it('closing as no charge (INVOICE_NOT_NEEDED) is admin-only, needs a reason, and only for a $0 order', async () => {
    const ids = await deliverable()
    const orderRow = () => table(TABLES.order).get(ids.orderId)!
    table(TABLES.order).set(ids.orderId, { ...orderRow(), revenueCents: 0 })
    // A dispatcher is refused.
    await expect(call('SET_AR_STATUS', { orderId: ids.orderId, status: 'INVOICE_NOT_NEEDED', reason: 'No charge' }))
      .rejects.toThrow(/only an admin/i)
    // An admin with no reason is refused.
    await expect(call('SET_AR_STATUS', { orderId: ids.orderId, status: 'INVOICE_NOT_NEEDED' }, ADMIN))
      .rejects.toThrow(/needs a reason/i)
    // An order with revenue is refused.
    table(TABLES.order).set(ids.orderId, { ...orderRow(), revenueCents: 5000 })
    await expect(call('SET_AR_STATUS', { orderId: ids.orderId, status: 'INVOICE_NOT_NEEDED', reason: 'x' }, ADMIN))
      .rejects.toThrow(/still needs an invoice/i)
    // $0, admin, reason: closes.
    table(TABLES.order).set(ids.orderId, { ...orderRow(), revenueCents: 0 })
    await call('SET_AR_STATUS', { orderId: ids.orderId, status: 'INVOICE_NOT_NEEDED', reason: 'No POD - check with Ryne, $0 load' }, ADMIN)
    expect(orderRow().arStatus).toBe('INVOICE_NOT_NEEDED')
  })

  it('refuses UNBILLED before the shipment is delivered', async () => {
    const ids = await deliverable()
    seedReleasePaperwork(ids)
    await expect(call('SET_AR_STATUS', { orderId: ids.orderId, status: 'UNBILLED' }))
      .rejects.toThrow(/Not ready for accounting: Not delivered yet/)
  })

  it('refuses UNBILLED with the gate’s reasons when the paperwork is missing', async () => {
    const ids = await deliverable()
    await deliver(ids)
    // Delivered, but nothing else the gate asks for: the POD and a leg. A brokered load for a customer that does not
    // factor owes no rate confirmation (Ryne 2026-11-16).
    await expect(call('SET_AR_STATUS', { orderId: ids.orderId, status: 'UNBILLED' }))
      .rejects.toThrow(/Missing document: POD; No carrier or driver assigned/)
    expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
  })

  it('refuses UNBILLED outside Load Review once delivered and the gate is satisfied (legacy history exempt)', async () => {
    const ids = await deliverable()
    seedReleasePaperwork(ids)
    await deliver(ids)
    expect(table(TABLES.shipment).get(ids.shipmentId)!.status).toBe('DELIVERED')
    // The gate is satisfied, but a hand-set UNBILLED is a release outside Load Review.
    await expect(call('SET_AR_STATUS', { orderId: ids.orderId, status: 'UNBILLED' }))
      .rejects.toThrow('Release happens in Load Review: push this shipment to Load Review and release it there')
    expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
    // Imported Aljex history is exempt: it has no review to go through.
    table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, legacyImported: true })
    const bundle = (await call('SET_AR_STATUS', { orderId: ids.orderId, status: 'UNBILLED' })) as { orders: Row[] }
    expect(bundle.orders[0].arStatus).toBe('UNBILLED')
    expect(bundle.orders[0].readyToInvoiceAt).toBeTruthy()
  })

  it('refuses UNBILLED early even when the order says to bill early', async () => {
    // Step R: `invoiceEarly` used to admit an undelivered order here. A gate with a
    // flag that opens it is not a gate, and GENERATE_INVOICE would refuse anyway.
    const ids = await deliverable()
    seedReleasePaperwork(ids)
    table(TABLES.order).set(ids.orderId, { ...table(TABLES.order).get(ids.orderId)!, invoiceEarly: true })
    await expect(call('SET_AR_STATUS', { orderId: ids.orderId, status: 'UNBILLED' }))
      .rejects.toThrow(/Not delivered yet/)
  })

  it('clears the release stamp when an order goes back to DOCS_NEEDED', async () => {
    const ids = await deliverable()
    table(TABLES.order).set(ids.orderId, { ...table(TABLES.order).get(ids.orderId)!, arStatus: 'UNBILLED', readyToInvoiceAt: '2026-03-03T10:00:00.000Z' })
    const bundle = (await call('SET_AR_STATUS', { orderId: ids.orderId, status: 'DOCS_NEEDED' })) as { orders: Row[] }
    expect(bundle.orders[0].arStatus).toBe('DOCS_NEEDED')
    expect(table(TABLES.order).get(ids.orderId)!.readyToInvoiceAt).toBeUndefined()
  })

  it('refuses INVOICE_NOT_NEEDED while the order has revenue', async () => {
    const { orderId } = await deliverable()
    await expect(call('SET_AR_STATUS', { orderId, status: 'INVOICE_NOT_NEEDED', reason: 'No charge' }, ADMIN)).rejects.toThrow(/still needs an invoice/)
  })

  it('refuses UNPAID and PAID outright', async () => {
    const { orderId } = await deliverable()
    await expect(call('SET_AR_STATUS', { orderId, status: 'UNPAID' })).rejects.toThrow(/recorded by invoicing/)
    await expect(call('SET_AR_STATUS', { orderId, status: 'PAID' })).rejects.toThrow(/recorded by invoicing/)
  })

  it('refuses LEGACY, which only the backfill writes', async () => {
    const { orderId } = await deliverable()
    await expect(call('SET_AR_STATUS', { orderId, status: 'LEGACY' })).rejects.toThrow(
      /recorded by invoicing, not set by hand/,
    )
  })

  it('refuses any hand-set once the order carries an invoice', async () => {
    const { orderId } = await deliverable()
    table(TABLES.order).set(orderId, {
      ...table(TABLES.order).get(orderId)!,
      arStatus: 'UNPAID',
      invoiceId: 'inv-123',
      invoiceNumber: 'INV-000123',
    })
    await expect(call('SET_AR_STATUS', { orderId, status: 'DOCS_NEEDED' })).rejects.toThrow(
      /invoice INV-000123; void the invoice first/,
    )
  })

  it('still allows DOCS_NEEDED on an order with no invoice', async () => {
    const { orderId } = await deliverable()
    const bundle = (await call('SET_AR_STATUS', { orderId, status: 'DOCS_NEEDED' })) as { orders: Row[] }
    expect(bundle.orders[0].arStatus).toBe('DOCS_NEEDED')
  })
})

// ── Documents and the AR gate (step E) ───────────────────────────────────────

interface DocIds {
  shipmentId: string
  orderId: string
  loadId: string
}

interface Prepared {
  uploadUrl: string
  s3Key: string
  documentId: string
}

const PDF_BASE64 = Buffer.from('%PDF-1.4 a generated document').toString('base64')

describe('documents', () => {
  /** A shipment that has actually delivered, which is where paperwork arrives. */
  async function delivered(): Promise<DocIds> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    for (const status of ['BOOKED', 'DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
      await call('SET_LOAD_STATUS', { loadId: ids.loadId, status })
    }
    return ids
  }

  async function prepare(shipmentId: string, overrides: Row = {}): Promise<Prepared> {
    return (await call('PREPARE_DOCUMENT_UPLOAD', {
      shipmentId,
      type: 'POD',
      name: 'pod.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1024,
      ...overrides,
    })) as unknown as Prepared
  }

  function commit(ids: DocIds, prepared: Prepared, overrides: Row = {}): Promise<Row> {
    return call('COMMIT_DOCUMENT', {
      shipmentId: ids.shipmentId,
      documentId: prepared.documentId,
      s3Key: prepared.s3Key,
      type: 'POD',
      name: 'pod.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1024,
      orderId: ids.orderId,
      ...overrides,
    })
  }

  /** The driver app's own rows: a submission and the page it carries. */
  function seedDriverPod(loadId: string, submissionId: string, docId: string, extra: Row = {}): void {
    table(TABLES.driverSubmission).set(submissionId, {
      id: submissionId,
      driverId: 'drv-1',
      driverName: 'Ivan',
      loadId,
      combinedPodKey: `driver-docs/drv-1/${submissionId}/pod-combined.pdf`,
      podReviewStatus: 'APPROVED',
      createdAt: '2026-03-03T18:00:00.000Z',
      ...extra,
    })
    table(TABLES.driverSubmissionDoc).set(docId, {
      id: docId,
      submissionId,
      driverId: 'drv-1',
      kind: 'POD',
      s3Key: `driver-docs/drv-1/${submissionId}/pod-1.jpg`,
      fileName: 'pod-1.jpg',
      contentType: 'image/jpeg',
      byteSize: 2048,
      uploadedAt: '2026-03-03T18:00:00.000Z',
    })
  }

  /** A carrier's upload exactly as the portal files it: ACTIVE, and waiting for a person. */
  function seedPortalUpload(ids: DocIds, overrides: Row = {}): void {
    const id = String(overrides.id ?? 'sdoc-portal')
    table(TABLES.shipmentDocument).set(id, {
      id,
      __typename: 'ShipmentDocument',
      shipmentId: ids.shipmentId,
      orderId: ids.orderId,
      type: 'OTHER',
      name: 'scan.pdf',
      s3Key: `shipment-docs/${ids.shipmentId}/${id}-scan.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 10,
      source: 'CARRIER_PORTAL',
      audience: 'ALL',
      status: 'ACTIVE',
      version: 1,
      reviewStatus: 'PENDING',
      uploadedBy: 'link:abcd1234',
      uploadedAt: '2026-03-04T00:00:00.000Z',
      createdBy: 'link:abcd1234',
      ...overrides,
    })
  }

  it('binds the upload URL to the content type and the exact length', async () => {
    const ids = await delivered()
    const prepared = await prepare(ids.shipmentId)
    expect(prepared.uploadUrl).toBe('https://signed.example/upload')
    const calls = getSignedUrl.mock.calls
    const [, command, options] = calls[calls.length - 1] as [unknown, { input: Row }, Row]
    expect(command.input).toMatchObject({ ContentType: 'application/pdf', ContentLength: 1024 })
    // `content-type` is unsignable by default, so naming it here is the whole reason
    // the URL cannot be reused to drop something else in the bucket.
    expect(options).toEqual({ expiresIn: 300, signableHeaders: new Set(['content-type']) })
  })

  // ── Replace a POD or the customer rate confirmation from the draft invoice (Ryne 2026-11-18) ──
  describe('a replacing upload retires the old file as SUPERSEDED, in one transaction', () => {
    async function filed(ids: DocIds, overrides: Row = {}, name = 'pod-old.pdf'): Promise<string> {
      const prepared = await prepare(ids.shipmentId, { name, ...(overrides.type ? { type: overrides.type } : {}) })
      putS3Object(prepared.s3Key, { ContentLength: 1024, ContentType: 'application/pdf' })
      await commit(ids, prepared, { name, ...overrides })
      return prepared.documentId
    }
    async function replacement(ids: DocIds, extra: Row, name = 'pod-new.pdf'): Promise<Row> {
      const prepared = await prepare(ids.shipmentId, { name, ...(extra.type ? { type: extra.type } : {}) })
      putS3Object(prepared.s3Key, { ContentLength: 1024, ContentType: 'application/pdf' })
      return commit(ids, prepared, { name, ...extra })
    }
    const auditOf = (action: string): Row | undefined => [...table(TABLES.audit).values()].find((row) => row.action === action)

    it('files the new POD, keeps the old one as SUPERSEDED with its bytes, and audits the swap on the shipment', async () => {
      const ids = await delivered()
      const oldId = await filed(ids)
      const out = (await replacement(ids, { replacesDocumentId: oldId, replaceReason: 'Customer sent a clearer copy' })) as { document: Row }
      expect(out.document).toMatchObject({ status: 'ACTIVE', supersedesId: oldId, name: 'pod-new.pdf' })
      const old = table(TABLES.shipmentDocument).get(oldId)!
      expect(old.status).toBe('SUPERSEDED')
      expect(old.s3Key).toBeTruthy()
      const swap = auditOf('REPLACE_DOCUMENT')!
      expect(swap).toMatchObject({ entityType: 'SHIPMENT', entityId: ids.shipmentId })
      const detail = String(swap.changes)
      expect(detail).toContain('pod-old.pdf')
      expect(detail).toContain('pod-new.pdf')
      expect(detail).toContain('Customer sent a clearer copy')
      // The required POD is covered the whole time: never uncovered between the two writes.
      expect(table(TABLES.order).get(ids.orderId)!.docsMissing).not.toContain('POD')
    })

    it('refuses something that is not active, a different kind of document and an unknown id', async () => {
      const ids = await delivered()
      const oldId = await filed(ids)
      await replacement(ids, { replacesDocumentId: oldId })
      await expect(replacement(ids, { replacesDocumentId: oldId }, 'pod-third.pdf')).rejects.toThrow(/no longer the active one/)
      const second = await filed(ids, {}, 'pod-b.pdf')
      await expect(replacement(ids, { type: 'BOL', replacesDocumentId: second }, 'bol.pdf')).rejects.toThrow(/same kind of document/)
      await expect(replacement(ids, { replacesDocumentId: 'sdoc-nope' }, 'pod-x.pdf')).rejects.toThrow(/not on this shipment/)
    })

    it('never replaces BCAT rate confirmation (it holds carrier pay) or a bill of lading this way', async () => {
      const ids = await delivered()
      table(TABLES.shipmentDocument).set('sdoc-bcat', {
        id: 'sdoc-bcat', __typename: 'ShipmentDocument', shipmentId: ids.shipmentId, loadCarrierId: 'lc-1', type: 'BCAT_RATE_CON', name: 'BCAT Rate Confirmation.pdf',
        s3Key: `shipment-docs/${ids.shipmentId}/sdoc-bcat.pdf`, contentType: 'application/pdf', sizeBytes: 10, source: 'GENERATED', audience: 'CARRIER', status: 'ACTIVE', version: 1,
        uploadedBy: 'x', uploadedAt: '2026-03-04T00:00:00.000Z', createdBy: 'x',
      })
      await expect(replacement(ids, { type: 'BCAT_RATE_CON', replacesDocumentId: 'sdoc-bcat' }, 'rc.pdf')).rejects.toThrow(/Only a POD or the customer rate confirmation/)
      expect(table(TABLES.shipmentDocument).get('sdoc-bcat')!.status).toBe('ACTIVE')
      const bol = await filed(ids, { type: 'BOL' }, 'bol-old.pdf')
      await expect(replacement(ids, { type: 'BOL', replacesDocumentId: bol }, 'bol-new.pdf')).rejects.toThrow(/Only a POD or the customer rate confirmation/)
    })

    it('replaces the customer rate confirmation filed on the order', async () => {
      const ids = await delivered()
      const oldId = await filed(ids, { type: 'RATE_CON' }, 'rc-old.pdf')
      const out = (await replacement(ids, { type: 'RATE_CON', replacesDocumentId: oldId }, 'rc-new.pdf')) as { document: Row }
      expect(out.document).toMatchObject({ type: 'RATE_CON', supersedesId: oldId, status: 'ACTIVE' })
      expect(table(TABLES.shipmentDocument).get(oldId)!.status).toBe('SUPERSEDED')
    })

    it('still replaces while the invoice behind the shipment is a draft (made, not sent, nothing paid, nothing at OTR)', async () => {
      const ids = await delivered()
      const oldId = await filed(ids)
      table(TABLES.order).set(ids.orderId, { ...table(TABLES.order).get(ids.orderId)!, invoiceId: 'inv-1', arStatus: 'UNPAID' })
      table(TABLES.invoice).set('inv-1', { id: 'inv-1', status: 'ISSUED', sentCount: 0, paidCents: 0 })
      const out = (await replacement(ids, { replacesDocumentId: oldId })) as { document: Row }
      expect(out.document.supersedesId).toBe(oldId)
      expect(table(TABLES.shipmentDocument).get(oldId)!.status).toBe('SUPERSEDED')
    })

    it('refuses once the invoice behind the shipment has gone out, and leaves the old file active', async () => {
      const ids = await delivered()
      const oldId = await filed(ids)
      table(TABLES.order).set(ids.orderId, { ...table(TABLES.order).get(ids.orderId)!, invoiceId: 'inv-1', arStatus: 'UNPAID' })
      table(TABLES.invoice).set('inv-1', { id: 'inv-1', status: 'ISSUED', sentCount: 1, sentAt: '2026-11-18T13:00:00Z', paidCents: 0 })
      await expect(replacement(ids, { replacesDocumentId: oldId })).rejects.toThrow(/already gone out/)
      expect(table(TABLES.shipmentDocument).get(oldId)!.status).toBe('ACTIVE')
    })
  })

  // ── A POD delivers an own-fleet load (Ryne 2026-11-16) ─────────────────────
  describe('POD delivers owner operator, local and box-truck loads', () => {
    /** A submitted load on the road with `fleetGroup`'s driver on it (undefined: an outside carrier, no driver). */
    async function onTheRoad(fleetGroup?: string): Promise<DocIds> {
      const ids = await createDraft()
      await saveForm(ids.shipmentId)
      await call('SUBMIT_ORDER', {
        shipmentId: ids.shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
        order: { equipmentType: "53' VAN" },
        stops: [PICKUP, DELIVERY],
      })
      for (const status of ['BOOKED', 'DISPATCHED']) await call('SET_LOAD_STATUS', { loadId: ids.loadId, status })
      if (fleetGroup) {
        seedDriver('drv-fleet', { fleetGroup })
        table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, pickupDriverId: 'drv-fleet', deliveryDriverId: 'drv-fleet' })
      }
      return ids
    }
    async function filePod(ids: DocIds): Promise<void> {
      const prepared = await prepare(ids.shipmentId)
      putS3Object(prepared.s3Key, { ContentLength: 1024, ContentType: 'application/pdf' })
      await commit(ids, prepared)
    }
    const loadOf = (ids: DocIds): Row => table(TABLES.load).get(ids.loadId)!
    const shipmentOf = (ids: DocIds): Row => table(TABLES.shipment).get(ids.shipmentId)!

    it.each([
      ['OWNER_OPERATOR', 'owner operator'],
      ['LOCAL', 'local driver'],
      ['BOX_TRUCK', 'box truck'],
    ])('a POD on a %s load moves it all the way to Delivered, silently', async (fleetGroup, label) => {
      const ids = await onTheRoad(fleetGroup)
      await filePod(ids)
      expect(loadOf(ids).status).toBe('DELIVERED')
      expect(shipmentOf(ids).status).toBe('DELIVERED')
      const stops = JSON.parse(String(loadOf(ids).stops)) as Row[]
      for (const stop of stops) {
        expect(stop.arrivedAt).toBeTruthy()
        expect(stop.departedAt).toBeTruthy()
      }
      // Silent: the notifier skips a BACKFILL status, so no milestone e-mail and no carrier POD request.
      expect(loadOf(ids).statusSource).toBe('BACKFILL')
      const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'POD_AUTO_DELIVERED')
      expect(String(audit?.changes)).toContain(`Delivered automatically: POD received (${label})`)
    })

    it('leaves a brokerage load on an outside carrier as it is', async () => {
      const ids = await onTheRoad()
      await filePod(ids)
      expect(loadOf(ids).status).toBe('DISPATCHED')
      expect(shipmentOf(ids).status).not.toBe('DELIVERED')
    })

    it('never overwrites a time that is already there', async () => {
      const ids = await onTheRoad('LOCAL')
      const stops = JSON.parse(String(loadOf(ids).stops)) as Row[]
      stops[0] = { ...stops[0], arrivedAt: '2026-03-02T13:41:00.000Z' }
      table(TABLES.load).set(ids.loadId, { ...loadOf(ids), stops: JSON.stringify(stops) })
      await filePod(ids)
      const after = JSON.parse(String(loadOf(ids).stops)) as Row[]
      expect(after[0].arrivedAt).toBe('2026-03-02T13:41:00.000Z')
      expect(loadOf(ids).status).toBe('DELIVERED')
    })

    it('a relay shipment completes only through its final leg', async () => {
      const ids = await onTheRoad('LOCAL')
      const first = loadOf(ids)
      table(TABLES.load).set(ids.loadId, { ...first, leg: 1 })
      table(TABLES.load).set('lod-leg2', { ...first, id: 'lod-leg2', leg: 2, loadNumber: `${first.loadNumber}-2`, stops: first.stops })
      table(TABLES.shipment).set(ids.shipmentId, { ...shipmentOf(ids), loadIds: [ids.loadId, 'lod-leg2'] })
      await filePod(ids)
      expect(table(TABLES.load).get('lod-leg2')!.status).toBe('DELIVERED')
      expect(loadOf(ids).status).toBe('DISPATCHED')
      const earlier = JSON.parse(String(loadOf(ids).stops)) as Row[]
      expect(earlier.every((st) => !st.arrivedAt && !st.departedAt)).toBe(true)
    })

    it('the carrier portal and the sweep use the same rule', async () => {
      const ids = await onTheRoad('LOCAL')
      await handler({ arguments: { action: 'DELIVER_ON_POD', input: JSON.stringify({ shipmentId: ids.shipmentId, podAt: '2026-03-03T18:00:00.000Z' }) }, systemCaller: 'tracking-api' } as never)
      expect(loadOf(ids).status).toBe('DELIVERED')
      // An ordinary dispatcher may not run the sweep.
      await expect(call('SWEEP_POD_DELIVERIES', {})).rejects.toThrow(/owner or ADMIN/)
    })

    it('the sweep delivers a load whose stops are all stamped but never moved, after a dry run', async () => {
      const ids = await onTheRoad('LOCAL')
      const stops = (JSON.parse(String(loadOf(ids).stops)) as Row[]).map((st, i) => ({ ...st, arrivedAt: `2026-03-0${2 + i}T14:00:00.000Z`, departedAt: `2026-03-0${2 + i}T15:00:00.000Z` }))
      table(TABLES.load).set(ids.loadId, { ...loadOf(ids), status: 'SOURCING', stops: JSON.stringify(stops) })
      table(TABLES.shipment).set(ids.shipmentId, { ...shipmentOf(ids), status: 'OPEN' })
      seedPortalUpload(ids, { id: 'sdoc-pod', type: 'POD', reviewStatus: undefined })
      const admin = ADMIN
      const dry = (await call('SWEEP_POD_DELIVERIES', { shipmentIds: [ids.shipmentId] }, admin)) as { dryRun: boolean; delivered: Row[] }
      expect(dry.dryRun).toBe(true)
      expect(dry.delivered).toHaveLength(1)
      expect(loadOf(ids).status).toBe('SOURCING')
      await call('SWEEP_POD_DELIVERIES', { shipmentIds: [ids.shipmentId], dryRun: false }, admin)
      expect(loadOf(ids).status).toBe('DELIVERED')
      expect(shipmentOf(ids).status).toBe('DELIVERED')
    })

    it('submitting an order never takes a delivered load back to Open', async () => {
      const ids = await onTheRoad('LOCAL')
      await filePod(ids)
      expect(shipmentOf(ids).status).toBe('DELIVERED')
      // The 20010 case: the order was never submitted (still a draft) while the truck ran and delivered.
      table(TABLES.shipment).set(ids.shipmentId, { ...shipmentOf(ids), status: 'DRAFT' })
      await call('SUBMIT_ORDER', {
        shipmentId: ids.shipmentId,
        expectedUpdatedAt: shipmentOf(ids).updatedAt,
        order: { equipmentType: "53' VAN" },
        stops: JSON.parse(String(loadOf(ids).stops)),
      })
      expect(loadOf(ids).status).toBe('DELIVERED')
      expect(shipmentOf(ids).status).toBe('DELIVERED')
    })
  })

  it('refuses a key that belongs to a different shipment', async () => {
    const ids = await delivered()
    const prepared = await prepare(ids.shipmentId)
    const foreign = `shipment-docs/shp-someone-else/${prepared.documentId}-pod.pdf`
    putS3Object(foreign, { ContentLength: 1024, ContentType: 'application/pdf' })
    await expect(commit(ids, { ...prepared, s3Key: foreign })).rejects.toThrow(/does not belong to this shipment/)
  })

  it('refuses a commit the bytes do not back up', async () => {
    const ids = await delivered()
    const prepared = await prepare(ids.shipmentId)
    // Nothing uploaded yet: the client is told to come back, not that it failed.
    await expect(commit(ids, prepared)).rejects.toThrow(/has not landed in S3 yet/)
    putS3Object(prepared.s3Key, { ContentLength: 999, ContentType: 'application/pdf' })
    await expect(commit(ids, prepared)).rejects.toThrow(/size mismatch/)
    putS3Object(prepared.s3Key, { ContentLength: 1024, ContentType: 'image/png' })
    await expect(commit(ids, prepared)).rejects.toThrow(/content type mismatch/)
    expect(table(TABLES.shipmentDocument).size).toBe(0)
  })

  it('lists one row when the same upload is committed twice', async () => {
    const ids = await delivered()
    const prepared = await prepare(ids.shipmentId)
    putS3Object(prepared.s3Key, { ContentLength: 1024, ContentType: 'application/pdf' })

    const first = (await commit(ids, prepared)) as { document: Row }
    // A retried commit mints a new document id; the key is what identifies the file.
    const second = (await commit(ids, { ...prepared, documentId: 'sdoc-retry' })) as {
      document: Row
      bundle: { documents: Row[] }
    }
    expect(second.document.id).toBe(first.document.id)
    expect(second.bundle.documents).toHaveLength(1)
    expect(table(TABLES.shipmentDocument).size).toBe(1)
  })

  it('files a POD photo as a PDF made from it, keeps the original in the bucket, and finds it again on a retried commit', async () => {
    const { Jimp } = await import('jimp')
    const photo = new Uint8Array(await new Jimp({ width: 128, height: 64, color: 0x336699ff }).getBuffer('image/jpeg'))
    const ids = await delivered()
    const prepared = await prepare(ids.shipmentId, { name: 'pod photo.jpg', contentType: 'image/jpeg', sizeBytes: photo.length })
    putS3Object(prepared.s3Key, { ContentLength: photo.length, ContentType: 'image/jpeg', Bytes: photo })
    const body = { name: 'pod photo.jpg', contentType: 'image/jpeg', sizeBytes: photo.length }

    const first = (await commit(ids, prepared, body)) as { document: Row }
    expect(first.document).toMatchObject({ type: 'POD', contentType: 'application/pdf', name: 'pod photo.pdf' })
    expect(String(first.document.s3Key)).toMatch(/\.pdf$/)
    expect(s3Objects.get(String(first.document.s3Key))?.ContentType).toBe('application/pdf')
    expect(s3Objects.has(prepared.s3Key)).toBe(true)

    const second = (await commit(ids, { ...prepared, documentId: 'sdoc-retry' }, body)) as { document: Row }
    expect(second.document.id).toBe(first.document.id)
    expect(table(TABLES.shipmentDocument).size).toBe(1)
  })

  it('converts a photo of any document type to a PDF, not only a POD', async () => {
    const { Jimp } = await import('jimp')
    const photo = new Uint8Array(await new Jimp({ width: 128, height: 64, color: 0x336699ff }).getBuffer('image/jpeg'))
    const ids = await delivered()
    const prepared = await prepare(ids.shipmentId, { type: 'OTHER', name: 'dock.jpg', contentType: 'image/jpeg', sizeBytes: photo.length })
    putS3Object(prepared.s3Key, { ContentLength: photo.length, ContentType: 'image/jpeg', Bytes: photo })
    const res = (await commit(ids, prepared, { type: 'OTHER', name: 'dock.jpg', contentType: 'image/jpeg', sizeBytes: photo.length })) as { document: Row }
    expect(res.document).toMatchObject({ contentType: 'application/pdf', name: 'dock.pdf' })
  })

  it('re-caches what the order still needs in the same write', async () => {
    seedCustomer({ requiredDocsForInvoice: ['POD', 'LUMPER_RECEIPT'], billingMethod: 'FACTOR' })
    const ids = await delivered()
    // A factored load is a FACTOR customer on a non-brokerage load (Ryne 2026-11-16): take the test load out of BROKERAGE.
    table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, revDivision: 'ASSETS' })
    const prepared = await prepare(ids.shipmentId)
    putS3Object(prepared.s3Key, { ContentLength: 1024, ContentType: 'application/pdf' })
    await commit(ids, prepared)

    const order = table(TABLES.order).get(ids.orderId)!
    // The rate confirmation is required on every load that is not car shipping (Ryne, 2026-11-12).
    expect(order.docsRequired).toEqual(['POD', 'LUMPER_RECEIPT', 'RATE_CON'])
    expect(order.docsMissing).toEqual(['LUMPER_RECEIPT', 'RATE_CON'])
    expect(order.docsCheckedAt).toBeTruthy()
  })

  it('supersedes exactly the previous version of a generated document', async () => {
    const ids = await delivered()
    const save = (): Promise<Row> =>
      call('SAVE_GENERATED_DOCUMENT', {
        shipmentId: ids.shipmentId,
        type: 'BOL',
        loadId: ids.loadId,
        pdfBase64: PDF_BASE64,
        filename: 'bol.pdf',
      })

    const v1 = (await save()) as { document: Row }
    const v2 = (await save()) as { document: Row }
    const v3 = (await save()) as { document: Row; bundle: { documents: Row[] } }

    expect(v3.document.version).toBe(3)
    expect(v3.document.supersedesId).toBe(v2.document.id)
    const rows = v3.bundle.documents
    expect(rows.filter((d) => d.status === 'ACTIVE').map((d) => d.id)).toEqual([v3.document.id])
    expect(rows.find((d) => d.id === v1.document.id)!.status).toBe('SUPERSEDED')
    expect(rows.find((d) => d.id === v2.document.id)!.status).toBe('SUPERSEDED')
  })

  it('refuses a driver document filed against another load, and attaches once', async () => {
    const ids = await delivered()
    seedDriverPod('lod-somewhere-else', 'dsb-1', 'dsd-1')
    await expect(
      call('ATTACH_DRIVER_DOC', {
        shipmentId: ids.shipmentId,
        loadId: ids.loadId,
        submissionDocId: 'dsd-1',
        type: 'POD',
      }),
    ).rejects.toThrow(/different load/)

    seedDriverPod(ids.loadId, 'dsb-2', 'dsd-2')
    const attach = (): Promise<Row> =>
      call('ATTACH_DRIVER_DOC', {
        shipmentId: ids.shipmentId,
        loadId: ids.loadId,
        submissionDocId: 'dsd-2',
        type: 'POD',
      })
    const first = (await attach()) as { document: Row }
    expect(first.document.id).toBe('drv:dsd-2')
    // The merged PDF, not the page it was built from, and never copied.
    expect(first.document.s3Key).toBe('driver-docs/drv-1/dsb-2/pod-combined.pdf')
    expect(first.document.reviewStatus).toBeUndefined()

    const second = (await attach()) as { document: Row; bundle: { documents: Row[] } }
    expect(second.document.id).toBe('drv:dsd-2')
    expect(second.bundle.documents).toHaveLength(1)
  })

  it('files a driver photo POD as the PDF made from it, keeping the photo as the original', async () => {
    const ids = await delivered()
    seedDriverPod(ids.loadId, 'dsb-9', 'dsd-9', { combinedPodKey: null })
    const { Jimp } = await import('jimp')
    const photo = new Uint8Array(await new Jimp({ width: 64, height: 96, color: 0x336699ff }).getBuffer('image/jpeg'))
    putS3Object('driver-docs/drv-1/dsb-9/pod-1.jpg', { ContentLength: photo.length, ContentType: 'image/jpeg', Bytes: photo })
    const res = (await call('ATTACH_DRIVER_DOC', { shipmentId: ids.shipmentId, loadId: ids.loadId, submissionDocId: 'dsd-9', type: 'POD' })) as { document: Row }
    expect(res.document).toMatchObject({
      contentType: 'application/pdf', name: 'pod-1.pdf', originalS3Key: 'driver-docs/drv-1/dsb-9/pod-1.jpg', pdfConversion: 'CONVERTED',
    })
    expect(String(res.document.s3Key)).toMatch(new RegExp(`^shipment-docs/${ids.shipmentId}/`))
    expect(String(res.document.s3Key)).toMatch(/\.pdf$/)
  })

  it('refuses a POD the driver was asked to replace', async () => {
    const ids = await delivered()
    seedDriverPod(ids.loadId, 'dsb-3', 'dsd-3', { podReviewStatus: 'NEEDS_REPLACEMENT' })
    await expect(
      call('ATTACH_DRIVER_DOC', {
        shipmentId: ids.shipmentId,
        loadId: ids.loadId,
        submissionDocId: 'dsd-3',
        type: 'POD',
      }),
    ).rejects.toThrow(/replacement/)
  })

  /**
   * The decision the whole portal rests on: a carrier's upload satisfies nothing
   * until a person accepts it, and voiding it puts the requirement straight back.
   */
  it('moves the gate only once a portal upload is accepted, and back when it is voided', async () => {
    seedCustomer({ requiredDocsForInvoice: ['POD'], billingMethod: 'FACTOR' })
    const ids = await delivered()
    // A factored load is a FACTOR customer on a non-brokerage load (Ryne 2026-11-16): take the test load out of BROKERAGE.
    table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, revDivision: 'ASSETS' })
    seedPortalUpload(ids)

    // A carrier labelling their POD "other" is the common case, so accepting retypes.
    const reviewed = (await call('REVIEW_DOCUMENT', {
      documentId: 'sdoc-portal',
      decision: 'ACCEPT',
      type: 'POD',
    })) as { document: Row }
    expect(reviewed.document.reviewStatus).toBe('ACCEPTED')
    expect(table(TABLES.order).get(ids.orderId)!.docsMissing).toEqual(['RATE_CON'])

    // Nobody but an admin may take somebody else's upload off the shipment.
    await expect(call('VOID_DOCUMENT', { documentId: 'sdoc-portal', reason: 'wrong load' })).rejects.toThrow(
      /filed the document/,
    )
    const voided = (await call('VOID_DOCUMENT', { documentId: 'sdoc-portal', reason: 'wrong load' }, ADMIN)) as {
      document: Row
    }
    expect(voided.document.status).toBe('VOID')
    expect(voided.document.reviewStatus).toBe('ACCEPTED')
    expect(table(TABLES.order).get(ids.orderId)!.docsMissing).toEqual(['POD', 'RATE_CON'])
  })

  /**
   * The review worklist is the sparse reviewStatus index and does not filter on
   * status, so a junk upload voided while still PENDING would otherwise sit in
   * dispatch's queue and in the sidebar badge forever.
   */
  it('takes a voided upload out of the pending review set', async () => {
    const ids = await delivered()
    seedPortalUpload(ids)

    const voided = (await call('VOID_DOCUMENT', { documentId: 'sdoc-portal', reason: 'junk scan' }, ADMIN)) as {
      document: Row
    }
    expect(voided.document.status).toBe('VOID')
    expect(voided.document.reviewStatus).toBe('REJECTED')
    expect(voided.document.voidReason).toBe('junk scan')
    const stored = [...table(TABLES.shipmentDocument).values()]
    expect(stored.filter((doc) => doc.reviewStatus === 'PENDING')).toEqual([])
  })

  /**
   * Per-load extras (Ryne, 2026-11-12): a document ticked for one load joins the customer's
   * list in the cached gate straight away, and clearing it takes it back out.
   */
  it('adds and removes a per-load required document in the cached gate', async () => {
    seedCustomer({ requiredDocsForInvoice: ['POD'], billingMethod: 'FACTOR' })
    const ids = await delivered()
    // A factored load is a FACTOR customer on a non-brokerage load (Ryne 2026-11-16): take the test load out of BROKERAGE.
    table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, revDivision: 'ASSETS' })
    await expect(
      call('SET_LOAD_REQUIRED_DOCS', { shipmentId: ids.shipmentId, loadId: ids.loadId, requiredDocTypes: ['INVOICE'] }),
    ).rejects.toThrow(/must be one of/)

    await call('SET_LOAD_REQUIRED_DOCS', { shipmentId: ids.shipmentId, loadId: ids.loadId, requiredDocTypes: ['LUMPER_RECEIPT'] })
    expect(table(TABLES.load).get(ids.loadId)!.requiredDocTypes).toEqual(['LUMPER_RECEIPT'])
    expect(table(TABLES.order).get(ids.orderId)!.docsRequired).toEqual(['POD', 'RATE_CON', 'LUMPER_RECEIPT'])
    expect(table(TABLES.order).get(ids.orderId)!.docsMissing).toEqual(['POD', 'RATE_CON', 'LUMPER_RECEIPT'])

    await call('SET_LOAD_REQUIRED_DOCS', { shipmentId: ids.shipmentId, loadId: ids.loadId, requiredDocTypes: [] })
    expect(table(TABLES.load).get(ids.loadId)!.requiredDocTypes ?? null).toBeNull()
    expect(table(TABLES.order).get(ids.orderId)!.docsMissing).toEqual(['POD', 'RATE_CON'])
  })

  /**
   * A lumper the broker paid the driver directly (Ryne, 2026-11-27): the amount comes off the driver's
   * settlement base and nothing else. Written only here, audited, never more than the load total.
   */
  describe('SET_LOAD_PAID_DIRECT', () => {
    const PAY_USER = { sub: 'sub-pay', username: 'pay', claims: { email: 'pay@bcatcorp.com', 'cognito:groups': ['page-ownerOperatorPay'] } }

    async function withRate(rate: number | null): Promise<DocIds> {
      const ids = await delivered()
      table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, rate })
      return ids
    }

    it('sets, changes and clears the amount, and audits what it was and what it became', async () => {
      const ids = await withRate(365_000)
      const set = await call('SET_LOAD_PAID_DIRECT', { loadId: ids.loadId, paidDirectDollars: 500, reason: 'Lumper paid to Chad by the broker' }, ADMIN)
      expect(set).toMatchObject({ paidDirectCents: 50_000, previousCents: 0 })
      const load = table(TABLES.load).get(ids.loadId)!
      expect(load.driverPaidDirectCents).toBe(50_000)
      // The money on the load is untouched.
      expect(load.rate).toBe(365_000)
      const audit = [...table(TABLES.audit).values()].find((r) => r.action === 'SET_LOAD_PAID_DIRECT')
      expect(audit).toMatchObject({ entityType: 'LOAD', entityId: ids.loadId })
      expect(JSON.parse(String(audit!.changes))).toMatchObject({ previousCents: 0, paidDirectCents: 50_000, loadTotalCents: 365_000, reason: 'Lumper paid to Chad by the broker' })

      expect(await call('SET_LOAD_PAID_DIRECT', { loadId: ids.loadId, paidDirectDollars: 500 }, ADMIN)).toMatchObject({ unchanged: true })

      await call('SET_LOAD_PAID_DIRECT', { loadId: ids.loadId, paidDirectDollars: 0 }, ADMIN)
      expect(table(TABLES.load).get(ids.loadId)!.driverPaidDirectCents ?? null).toBeNull()
    })

    it('refuses more than the load total, a negative amount, and a load with no rate', async () => {
      const ids = await withRate(365_000)
      await expect(call('SET_LOAD_PAID_DIRECT', { loadId: ids.loadId, paidDirectDollars: 3650.01 }, ADMIN)).rejects.toThrow(/cannot be more than the load total/)
      await expect(call('SET_LOAD_PAID_DIRECT', { loadId: ids.loadId, paidDirectDollars: -1 }, ADMIN)).rejects.toThrow(/zero or more/)
      const noRate = await withRate(null)
      await expect(call('SET_LOAD_PAID_DIRECT', { loadId: noRate.loadId, paidDirectDollars: 10 }, ADMIN)).rejects.toThrow(/no rate/)
    })

    it('is for the settlements pages and admins, not for anyone who may merely edit a load', async () => {
      const ids = await withRate(365_000)
      await expect(call('SET_LOAD_PAID_DIRECT', { loadId: ids.loadId, paidDirectDollars: 500 }, DISPATCHER)).rejects.toThrow()
      await expect(call('SET_LOAD_PAID_DIRECT', { loadId: ids.loadId, paidDirectDollars: 500 }, TMS_USER)).rejects.toThrow()
      await expect(call('SET_LOAD_PAID_DIRECT', { loadId: ids.loadId, paidDirectDollars: 500 }, PAY_USER)).resolves.toMatchObject({ paidDirectCents: 50_000 })
    })
  })


  it('refuses to review a document that is no longer active', async () => {
    const ids = await delivered()
    seedPortalUpload(ids, { id: 'sdoc-void', status: 'VOID', voidReason: 'filed on the wrong shipment' })
    await expect(call('REVIEW_DOCUMENT', { documentId: 'sdoc-void', decision: 'ACCEPT' })).rejects.toThrow(
      /active document/,
    )
    expect(table(TABLES.shipmentDocument).get('sdoc-void')!.reviewStatus).toBe('PENDING')
  })

  /**
   * Every page of a merged submission resolves to the same combined PDF, so a
   * three-page POD must still be one row pointing at one file.
   */
  it('files a merged POD once however many pages it was built from', async () => {
    const ids = await delivered()
    seedDriverPod(ids.loadId, 'dsb-4', 'dsd-4')
    // The submission's second page: another driver row, the same merged PDF.
    table(TABLES.driverSubmissionDoc).set('dsd-5', {
      ...table(TABLES.driverSubmissionDoc).get('dsd-4')!,
      id: 'dsd-5',
      s3Key: 'driver-docs/drv-1/dsb-4/pod-2.jpg',
      fileName: 'pod-2.jpg',
    })
    const attach = (submissionDocId: string): Promise<Row> =>
      call('ATTACH_DRIVER_DOC', { shipmentId: ids.shipmentId, loadId: ids.loadId, submissionDocId, type: 'POD' })

    const first = (await attach('dsd-4')) as { document: Row }
    const second = (await attach('dsd-5')) as { document: Row; bundle: { documents: Row[] } }
    expect(second.document.id).toBe(first.document.id)
    expect(second.bundle.documents).toHaveLength(1)
    expect(table(TABLES.shipmentDocument).size).toBe(1)
  })
})

// ── Bill of lading: slots, the DRAFT allowance and EMAIL_BOL (AU-plan) ───────

describe('bill of lading', () => {
  const DELIVERY_B = { ...DELIVERY, id: 'stp-de2', name: 'DALLAS DC', city: 'DALLAS, TX', sequence: 2 }

  async function draftWithTwoDeliveries(): Promise<DocIds> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId, { stops: [PICKUP, DELIVERY, DELIVERY_B] })
    return ids
  }

  const saveBol = (ids: DocIds, extra: Row = {}, type = 'BOL'): Promise<Row> =>
    call('SAVE_GENERATED_DOCUMENT', {
      shipmentId: ids.shipmentId, type, loadId: ids.loadId, pdfBase64: PDF_BASE64, filename: 'bol.pdf', ...extra,
    })
  const docs = (): Row[] => [...table(TABLES.shipmentDocument).values()]

  describe('SAVE_GENERATED_DOCUMENT', () => {
    it('allows a BOL on a draft shipment but still refuses the other generated types', async () => {
      const ids = await draftWithTwoDeliveries()
      expect(table(TABLES.shipment).get(ids.shipmentId)!.status).toBe('DRAFT')
      const saved = (await saveBol(ids)) as { document: Row }
      expect(saved.document).toMatchObject({ type: 'BOL', version: 1, audience: 'ALL', source: 'GENERATED', uploadedBy: 'dispatch@bcatcorp.com' })
      await expect(saveBol(ids, {}, 'LOAD_SUMMARY')).rejects.toThrow(/draft or canceled/)
      await expect(saveBol(ids, {}, 'RATE_CON')).rejects.toThrow(/draft or canceled/)
    })

    it('refuses a BOL on a canceled shipment', async () => {
      const ids = await draftWithTwoDeliveries()
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, status: 'CANCELED' })
      await expect(saveBol(ids)).rejects.toThrow(/draft or canceled/)
      expect(docs()).toHaveLength(0)
    })

    it('versions each slot on its own: master, one stop, and the rated copy never supersede each other', async () => {
      const ids = await draftWithTwoDeliveries()
      const master1 = (await saveBol(ids)) as { document: Row }
      const stopA1 = (await saveBol(ids, { stopId: 'stp-de' })) as { document: Row }
      const stopB1 = (await saveBol(ids, { stopId: 'stp-de2' })) as { document: Row }
      const rated1 = (await saveBol(ids, { rated: true })) as { document: Row }
      expect([master1, stopA1, stopB1, rated1].map((r) => r.document.version)).toEqual([1, 1, 1, 1])
      expect(rated1.document.audience).toBe('CUSTOMER')
      expect(stopA1.document.stopId).toBe('stp-de')
      expect(docs().filter((d) => d.status === 'ACTIVE')).toHaveLength(4)

      const stopB2 = (await saveBol(ids, { stopId: 'stp-de2' })) as { document: Row }
      expect(stopB2.document).toMatchObject({ version: 2, supersedesId: stopB1.document.id })
      const master2 = (await saveBol(ids)) as { document: Row }
      expect(master2.document).toMatchObject({ version: 2, supersedesId: master1.document.id })
      const byId = new Map(docs().map((d) => [d.id, d]))
      expect(byId.get(stopB1.document.id)!.status).toBe('SUPERSEDED')
      expect(byId.get(master1.document.id)!.status).toBe('SUPERSEDED')
      for (const kept of [stopA1, rated1]) expect(byId.get(kept.document.id)!.status).toBe('ACTIVE')
    })

    it('refuses a stop that is not on the load, and scoping on other document types', async () => {
      const ids = await draftWithTwoDeliveries()
      await expect(saveBol(ids, { stopId: 'stp-elsewhere' })).rejects.toThrow(/not on this shipment/)
      await expect(saveBol(ids, { stopId: 'stp-de' }, 'LOAD_SUMMARY')).rejects.toThrow(/Only a bill of lading/)
      await expect(saveBol(ids, { rated: true }, 'LOAD_SUMMARY')).rejects.toThrow(/Only a bill of lading/)
      expect(docs()).toHaveLength(0)
    })

    it('puts a clean suffix in the stored key and rejects a dirty one', async () => {
      const ids = await draftWithTwoDeliveries()
      const saved = (await saveBol(ids, { referenceSuffix: 'd2', filename: null })) as { document: Row }
      expect(String(saved.document.s3Key)).toMatch(/-d2-v1\.pdf$/)
      await expect(saveBol(ids, { referenceSuffix: '../x' })).rejects.toThrow(/letters, digits and dashes/)
    })

    it('stamps the slot on the audit row and re-caches the required-doc gate with the row', async () => {
      seedCustomer({ requiredDocsForInvoice: ['BOL'], billingMethod: 'FACTOR' })
      const ids = await draftWithTwoDeliveries()
      // A factored load is a FACTOR customer on a non-brokerage load (Ryne 2026-11-16): take the test load out of BROKERAGE.
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, revDivision: 'ASSETS' })
      const before = table(TABLES.order).get(ids.orderId)!
      expect(before.docsMissing ?? ['BOL']).toEqual(['BOL'])
      const saved = (await saveBol(ids, { stopId: 'stp-de' })) as { document: Row }
      // A BOL never blocks; what is left is the rate confirmation every non-car-shipping load needs.
      expect(table(TABLES.order).get(ids.orderId)!.docsMissing).toEqual(['RATE_CON'])
      const audit = [...table(TABLES.audit).values()].find((r) => r.action === 'SAVE_GENERATED_DOCUMENT')!
      expect(audit.entityId).toBe(saved.document.id)
      expect(JSON.parse(String(audit.changes))).toMatchObject({ stopId: 'stp-de', rated: false, version: 1 })
    })
  })

  describe('EMAIL_BOL', () => {
    const email = (ids: DocIds, documentId: string, extra: Row = {}): Promise<Row> =>
      call('EMAIL_BOL', {
        shipmentId: ids.shipmentId, documentId, to: ['ai4bcat+dock@gmail.com'], party: 'CARRIER', ...extra,
      })
    const rawMime = (): string => {
      const sent = sesSend.mock.calls[0][0] as { input: { Content: { Raw: { Data: Uint8Array } } } }
      return new TextDecoder().decode(sent.input.Content.Raw.Data)
    }

    it('mails the stored PDF through the thread: attachment bytes, cc, ref subject, message row, audit', async () => {
      const ids = await draftWithTwoDeliveries()
      const { document } = (await saveBol(ids, { stopId: 'stp-de2' })) as { document: Row }
      const out = (await email(ids, String(document.id), { cc: ['ai4bcat+dock@gmail.com', 'ai4bcat+x@gmail.com'], message: 'Pickup at 8.' })) as {
        message: Row; emailStatus: string; downloadUrl: string | null
      }
      expect(out.emailStatus).toBe('SENT')
      expect(out.downloadUrl).toBeNull()

      const raw = rawMime()
      expect(raw.replace(/\r\n/g, '')).toContain(PDF_BASE64)
      expect(raw).toContain(`[ref ${ids.shipmentId}]`)
      expect(raw).toMatch(/Subject: Bill of lading .* — Delivery 2 /)
      const sent = (sesSend.mock.calls[0][0] as { input: { Destination: { ToAddresses: string[]; CcAddresses: string[] } } }).input.Destination
      expect(sent.ToAddresses).toEqual(['ai4bcat+dock@gmail.com'])
      expect(sent.CcAddresses).toContain('ai4bcat+x@gmail.com')
      expect(sent.CcAddresses).toContain('dispatch@bcatcorp.com')
      expect(sent.CcAddresses.some((a) => /\+tracking@/.test(a))).toBe(true)
      // The typed cc repeating the `to` address does not mail them twice.
      expect(sent.CcAddresses).not.toContain('ai4bcat+dock@gmail.com')

      const shipment = table(TABLES.shipment).get(ids.shipmentId)!
      expect(shipment.threadKey).toMatch(/^tracking\+/)
      const rows = [...table(TABLES.message).values()]
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        kind: 'OTHER', direction: 'OUT', party: 'CARRIER', documentIds: [document.id], threadKey: shipment.threadKey, status: 'SENT',
        providerRef: 'msg-1',
      })
      const audit = [...table(TABLES.audit).values()].find((r) => r.action === 'EMAIL_BOL')!
      expect(JSON.parse(String(audit.changes))).toMatchObject({ documentId: document.id, stopId: 'stp-de2', emailStatus: 'SENT' })
    })

    it('refuses a rated BOL, a superseded one, another shipment\'s, a non-BOL and an INTERNAL one, sending nothing', async () => {
      const ids = await draftWithTwoDeliveries()
      const v1 = ((await saveBol(ids)) as { document: Row }).document
      await saveBol(ids)
      const rated = ((await saveBol(ids, { rated: true })) as { document: Row }).document
      const summary = table(TABLES.shipmentDocument)
      summary.set('sdoc-pod', { ...v1, id: 'sdoc-pod', type: 'POD', status: 'ACTIVE' })
      summary.set('sdoc-internal', { ...v1, id: 'sdoc-internal', status: 'ACTIVE', audience: 'INTERNAL' })
      summary.set('sdoc-foreign', { ...v1, id: 'sdoc-foreign', status: 'ACTIVE', shipmentId: 'shp-other' })

      await expect(email(ids, String(rated.id))).rejects.toThrow(/customer copy/)
      await expect(email(ids, String(v1.id))).rejects.toThrow(/current version/)
      await expect(email(ids, 'sdoc-pod')).rejects.toThrow(/Only a bill of lading/)
      await expect(email(ids, 'sdoc-internal')).rejects.toThrow(/not marked for sharing/)
      await expect(email(ids, 'sdoc-foreign')).rejects.toThrow(/not on this shipment/)
      await expect(email(ids, 'sdoc-missing')).rejects.toThrow(/not on this shipment/)
      expect(sesSend).not.toHaveBeenCalled()
      expect(table(TABLES.message).size).toBe(0)
    })

    it('refuses bad, header-injecting, empty and too many addresses before reading or sending anything', async () => {
      const ids = await draftWithTwoDeliveries()
      const { document } = (await saveBol(ids)) as { document: Row }
      const id = String(document.id)
      await expect(email(ids, id, { to: ['ai4bcat@gmail.com\r\nBcc: x@y.com'] })).rejects.toThrow(/to\[0\] must be an email address/)
      await expect(email(ids, id, { to: [] })).rejects.toThrow(/at least one recipient/)
      await expect(email(ids, id, { cc: ['nope'] })).rejects.toThrow(/cc\[0\] must be an email address/)
      await expect(email(ids, id, { to: Array.from({ length: 21 }, (_, i) => `ai4bcat+${i}@gmail.com`) })).rejects.toThrow()
      await expect(email(ids, id, { party: 'STRANGER' })).rejects.toThrow()
      expect(sesSend).not.toHaveBeenCalled()
      expect(table(TABLES.message).size).toBe(0)
    })

    it('a failed send keeps the message row as NOT_SENT and hands back a download link', async () => {
      const ids = await draftWithTwoDeliveries()
      const { document } = (await saveBol(ids)) as { document: Row }
      sesSend.mockRejectedValue(new Error('MessageRejected: not allowed'))
      getSignedUrl.mockResolvedValue('https://signed.example/bol.pdf')
      const out = (await email(ids, String(document.id))) as { emailStatus: string; emailError: string; downloadUrl: string; message: Row }
      expect(out).toMatchObject({ emailStatus: 'NOT_SENT', downloadUrl: 'https://signed.example/bol.pdf' })
      expect(out.emailError).toMatch(/not allowed/)
      expect([...table(TABLES.message).values()][0]).toMatchObject({ status: 'NOT_SENT', kind: 'OTHER' })
    })

    it('does not reopen a thread that is already open', async () => {
      const ids = await draftWithTwoDeliveries()
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, threadKey: 'tracking+existing' })
      const { document } = (await saveBol(ids)) as { document: Row }
      await email(ids, String(document.id))
      expect([...table(TABLES.message).values()][0].threadKey).toBe('tracking+existing')
    })
  })
})

describe('READY_TO_INVOICE', () => {
  /**
   * A delivered shipment on one of our own trucks. Own fleet on purpose: it is the
   * leg that needs no rate confirmation and no carrier bill, so each test below
   * adds exactly the one fact it is about.
   */
  async function deliveredOrder(customer: Row = {}): Promise<DocIds> {
    seedCustomer(customer)
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-1', truckId: 'trk-7' })
    for (const status of ['DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
      await call('SET_LOAD_STATUS', { loadId: ids.loadId, status })
    }
    return ids
  }

  /** The paperwork in hand, filed as a staff upload already accepted. */
  function seedDocs(ids: DocIds, types: string[] = ['BOL', 'POD', 'RATE_CON']): void {
    for (const type of types) {
      const id = `sdoc-${type.toLowerCase()}`
      table(TABLES.shipmentDocument).set(id, {
        id,
        __typename: 'ShipmentDocument',
        shipmentId: ids.shipmentId,
        orderId: ids.orderId,
        loadId: ids.loadId,
        type,
        name: `${type.toLowerCase()}.pdf`,
        s3Key: `shipment-docs/${ids.shipmentId}/${id}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: 1024,
        source: 'UPLOAD',
        audience: 'ALL',
        status: 'ACTIVE',
        version: 1,
        reviewStatus: 'ACCEPTED',
        uploadedAt: '2026-03-04T00:00:00.000Z',
        createdBy: 'dispatch@bcatcorp.com',
      })
    }
  }

  function ready(orderId: string, extra: Row = {}, identity: unknown = DISPATCHER): Promise<Row> {
    return call(
      'READY_TO_INVOICE',
      { orderId, expectedUpdatedAt: table(TABLES.order).get(orderId)!.updatedAt, ...extra },
      identity,
    )
  }
  it('batch releases three shipments through the same gate and preserves the refusal reason', async () => {
    const shipments: DocIds[] = []
    for (let i = 0; i < 3; i += 1) {
      const ids = await deliveredOrder({ requiredDocsForInvoice: ['POD', 'BOL'], reviewRequirements: ['podReceived', 'rateConReceived'] })
      seedDocs(ids, i === 1 ? ['BOL', 'RATE_CON'] : ['BOL', 'POD', 'RATE_CON'])
      for (const [id, doc] of table(TABLES.shipmentDocument)) {
        if (doc.shipmentId === ids.shipmentId && id.startsWith('sdoc-')) {
          table(TABLES.shipmentDocument).delete(id)
          table(TABLES.shipmentDocument).set(ids.shipmentId + id, { ...doc, id: ids.shipmentId + id })
        }
      }
      shipments.push(ids)
    }
    const batchRelease = (identity: unknown) => call('BATCH_SHIPMENT_TASK', {
      task: 'RELEASE_TO_BILLING', shipmentIds: shipments.map((row) => row.shipmentId), params: { review: { source: 'LOAD_REVIEW' } },
    }, identity)
    // A dispatcher holds READY_TO_INVOICE singly but a batch release is Load Review's act.
    await expect(batchRelease(DISPATCHER)).rejects.toThrow('Forbidden: RELEASE_TO_BILLING')
    const result = await batchRelease(ADMIN) as { results: { shipmentId: string; ok: boolean; message: string | null }[] }
    expect(result.results.map((row) => row.shipmentId)).toEqual(shipments.map((row) => row.shipmentId))
    expect(result.results.map((row) => row.ok)).toEqual([true, false, true])
    expect(result.results[1].message).toBe('Not ready for accounting: Missing document: POD')
    expect(shipments.map((row) => table(TABLES.order).get(row.orderId)!.arStatus)).toEqual(['UNBILLED', 'DOCS_NEEDED', 'UNBILLED'])
    const releaseAudits = [...table(TABLES.audit).values()].filter((row) => row.action === 'READY_TO_INVOICE')
    expect(releaseAudits.map((row) => [row.entityType, row.entityId])).toEqual([
      ['ORDER', shipments[0].orderId], ['ORDER', shipments[2].orderId],
    ])
  })

  it('lets an admin waive one load\'s documents so it releases without them (and nobody else)', async () => {
    const ids = await deliveredOrder({ requiredDocsForInvoice: ['POD', 'BOL'], reviewRequirements: ['podReceived', 'rateConReceived'] })
    const review = { review: { source: 'LOAD_REVIEW' } }
    await expect(ready(ids.orderId, review, ADMIN)).rejects.toThrow(/Missing document: POD/)

    await expect(call('SET_DOCUMENTS_WAIVED', { shipmentId: ids.shipmentId, waived: true, note: 'No paperwork on this one' }, DISPATCHER)).rejects.toThrow(/Forbidden/)
    await expect(call('SET_DOCUMENTS_WAIVED', { shipmentId: ids.shipmentId, waived: true }, ADMIN)).rejects.toThrow(/Say why/)

    await call('SET_DOCUMENTS_WAIVED', { shipmentId: ids.shipmentId, waived: true, note: 'Customer needs no paperwork' }, ADMIN)
    const stamped = table(TABLES.shipment).get(ids.shipmentId)!
    expect(stamped.docsWaivedNote).toBe('Customer needs no paperwork')
    expect(typeof stamped.docsWaivedAt).toBe('string')
    expect([...table(TABLES.audit).values()].some((row) => row.action === 'SET_DOCUMENTS_WAIVED')).toBe(true)

    await ready(ids.orderId, review, ADMIN)
    expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('UNBILLED')
    // Once released, a new waiver is refused.
    await call('SET_DOCUMENTS_WAIVED', { shipmentId: ids.shipmentId, waived: false }, ADMIN)
    await expect(call('SET_DOCUMENTS_WAIVED', { shipmentId: ids.shipmentId, waived: true, note: 'Too late' }, ADMIN)).rejects.toThrow(/already UNBILLED/)
  })

  it('refuses to waive the documents of a factored customer', async () => {
    const ids = await deliveredOrder({ billingMethod: 'FACTOR', reviewRequirements: ['podReceived', 'rateConReceived'] })
    table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, revDivision: 'ASSETS' })
    await expect(call('SET_DOCUMENTS_WAIVED', { shipmentId: ids.shipmentId, waived: true, note: 'Trying it' }, ADMIN)).rejects.toThrow(/factored/)
  })

  describe('the carrier AP record', () => {
    /** A delivered load hauled by an outside carrier, rate con signed, paperwork in, no carrier bill recorded. */
    async function deliveredCarrierLoad(): Promise<DocIds> {
      seedCustomer({ requiredDocsForInvoice: ['POD', 'BOL'], reviewRequirements: ['podReceived', 'rateConReceived'] })
      seedBookableCarrier('car-1')
      const ids = await createDraft()
      await saveForm(ids.shipmentId)
      await call('SUBMIT_ORDER', {
        shipmentId: ids.shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
        order: { equipmentType: "53' VAN" },
        stops: [PICKUP, DELIVERY],
      })
      await call('BOOK_CARRIER', {
        loadId: ids.loadId,
        expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt,
        carrierId: 'car-1',
        carrierRateCents: 140_000,
      })
      const leg = [...table(TABLES.carrier).values()].find((row) => row.loadId === ids.loadId && row.status === 'ACTIVE')!
      table(TABLES.carrier).set(String(leg.id), { ...leg, rateConStatus: 'SIGNED' })
      for (const status of ['DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
        await call('SET_LOAD_STATUS', { loadId: ids.loadId, status })
      }
      seedDocs(ids, ['BOL', 'POD'])
      return ids
    }
    const review = { review: { source: 'LOAD_REVIEW' } }
    const bills = () => [...table(TABLES.carrierBill).values()]

    it('is created by the move, with the invoice date and due date still pending, instead of refusing the release', async () => {
      const ids = await deliveredCarrierLoad()
      expect(bills()).toEqual([])
      const result = await ready(ids.orderId, review) as { apRecords: { created: { carrierName: string; grossCents: number }[] } }
      expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('UNBILLED')
      expect(result.apRecords.created.map((c) => [c.carrierName, c.grossCents])).toEqual([['SWIFT TRANSPORTATION', 140_000]])
      expect(bills()).toHaveLength(1)
      expect(bills()[0]).toMatchObject({
        status: 'IN_REVIEW', datesPending: true, billNumber: null, grossCents: 140_000, netCents: 140_000, carrierId: 'car-1', apOpen: 'OPEN',
      })
      const leg = [...table(TABLES.carrier).values()].find((row) => row.loadId === ids.loadId && row.status === 'ACTIVE')!
      expect(leg).toMatchObject({ apStatus: 'IN_REVIEW', invoiceId: bills()[0].id, apBalanceCents: 140_000 })
      expect(leg.chargesFinalizedAt).toBeTruthy()
      expect([...table(TABLES.audit).values()].some((row) => row.action === 'RECORD_BILL_PENDING')).toBe(true)
    })

    it('is created for imported Aljex freight released through Load Review (14863)', async () => {
      const ids = await deliveredCarrierLoad()
      table(TABLES.shipment).set(ids.shipmentId, {
        ...table(TABLES.shipment).get(ids.shipmentId)!, legacyImported: true, loadReviewPushedAt: '2026-11-13T21:21:08.545Z',
      })
      const result = await ready(ids.orderId, review) as { apRecords: { created: { carrierName: string; grossCents: number }[] } }
      expect(result.apRecords.created.map((c) => [c.carrierName, c.grossCents])).toEqual([['SWIFT TRANSPORTATION', 140_000]])
      expect(bills()).toHaveLength(1)
    })

    it('is not created for imported Aljex history released without a review', async () => {
      const ids = await deliveredCarrierLoad()
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, legacyImported: true })
      await ready(ids.orderId)
      expect(bills()).toEqual([])
    })

    it('RECONCILE_BILLING creates the missing AP record for imported freight that went through Load Review', async () => {
      const ids = await deliveredCarrierLoad()
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, legacyImported: true })
      await ready(ids.orderId)
      expect(bills()).toEqual([])
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, loadReviewPushedAt: '2026-11-13T21:21:08.545Z' })
      const check = await call('RECONCILE_BILLING', {}, ADMIN) as { gaps: { orderId: string }[] }
      expect(check.gaps.map((g) => g.orderId)).toEqual([ids.orderId])
      const fixed = await call('RECONCILE_BILLING', { createMissingFor: ids.orderId }, ADMIN) as { apRecords: { created: unknown[] } }
      expect(fixed.apRecords.created).toHaveLength(1)
      expect(bills()).toHaveLength(1)
    })

    it('is not created twice when the assignment already has a bill', async () => {
      const ids = await deliveredCarrierLoad()
      const leg = [...table(TABLES.carrier).values()].find((row) => row.loadId === ids.loadId && row.status === 'ACTIVE')!
      table(TABLES.carrier).set(String(leg.id), { ...leg, apStatus: 'IN_REVIEW', invoiceId: 'cb:existing:1', chargesFinalizedAt: '2026-11-01T00:00:00.000Z' })
      const result = await ready(ids.orderId, review) as { apRecords: { created: unknown[]; skipped: { kind: string }[] } }
      expect(result.apRecords.created).toEqual([])
      expect(result.apRecords.skipped.map((s) => s.kind)).toEqual(['ALREADY_BILLED'])
      expect(bills()).toEqual([])
      expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('UNBILLED')
    })

    it('RECONCILE_BILLING finds a released load with no AP record and creates it once', async () => {
      const ids = await deliveredCarrierLoad()
      await ready(ids.orderId, review)
      expect(((await call('RECONCILE_BILLING', {}, ADMIN)) as { gaps: unknown[] }).gaps).toEqual([])
      // Lose the bill: the assignment reads unbilled again, as if the write never happened.
      const leg = [...table(TABLES.carrier).values()].find((row) => row.loadId === ids.loadId && row.status === 'ACTIVE')!
      table(TABLES.carrier).set(String(leg.id), { ...leg, apStatus: 'AWAITING_INVOICE', invoiceId: null })
      for (const id of [...table(TABLES.carrierBill).keys()]) table(TABLES.carrierBill).delete(id)
      const check = await call('RECONCILE_BILLING', {}, ADMIN) as { gaps: { orderId: string; arMissing: boolean; apMissing: { carrierName: string; grossCents: number }[] }[] }
      expect(check.gaps).toHaveLength(1)
      expect(check.gaps[0]).toMatchObject({ orderId: ids.orderId, arMissing: false })
      expect(check.gaps[0].apMissing.map((a) => [a.carrierName, a.grossCents])).toEqual([['SWIFT TRANSPORTATION', 140_000]])
      const fixed = await call('RECONCILE_BILLING', { createMissingFor: ids.orderId }, ADMIN) as { gaps: unknown[]; apRecords: { created: unknown[] } }
      expect(fixed.apRecords.created).toHaveLength(1)
      expect(fixed.gaps).toEqual([])
      expect(bills()).toHaveLength(1)
      // Idempotent: asking again creates nothing.
      const again = await call('RECONCILE_BILLING', { createMissingFor: ids.orderId }, ADMIN) as { apRecords: { created: unknown[] } }
      expect(again.apRecords.created).toEqual([])
      expect(bills()).toHaveLength(1)
    })

    it('RECONCILE_BILLING flags a released order that says invoiced but holds no invoice', async () => {
      const ids = await deliveredCarrierLoad()
      await ready(ids.orderId, review)
      const order = table(TABLES.order).get(ids.orderId)!
      table(TABLES.order).set(ids.orderId, { ...order, arStatus: 'UNPAID', invoiceId: null })
      const check = await call('RECONCILE_BILLING', {}, ADMIN) as { gaps: { arMissing: boolean; arReason: string }[] }
      expect(check.gaps.map((g) => [g.arMissing, g.arReason])).toEqual([[true, 'Order is UNPAID but has no invoice']])
    })

    it('releases nothing, and leaves the order in review, when the AP record cannot be written', async () => {
      const ids = await deliveredCarrierLoad()
      // Every bill number this assignment could take is held by a voided bill, yet the assignment still reads unbilled.
      const leg = [...table(TABLES.carrier).values()].find((row) => row.loadId === ids.loadId && row.status === 'ACTIVE')!
      for (let n = 1; n <= 5; n += 1) table(TABLES.carrierBill).set(`cb:${leg.id}:${n}`, { id: `cb:${leg.id}:${n}`, status: 'VOID' })
      await expect(ready(ids.orderId, review)).rejects.toThrow(/could not be created, so nothing was released/)
      expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
    })
  })

  it('lists exactly what accounting is still waiting on', async () => {
    const ids = await deliveredOrder({ requiredDocsForInvoice: ['POD', 'BOL'] })
    // A BOL is optional (Ryne 2026-11-12) even when the customer list names it.
    await expect(ready(ids.orderId)).rejects.toThrow(
      /^Not ready for accounting: Missing document: POD; Missing document: RATE_CON$/,
    )
    expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
  })

  it('refuses a shipment that has not delivered, however early it bills', async () => {
    seedCustomer()
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-1', truckId: 'trk-7' })
    seedDocs(ids)
    // Step R took the bypass out: `invoiceEarly` no longer admits an order.
    table(TABLES.order).set(ids.orderId, { ...table(TABLES.order).get(ids.orderId)!, invoiceEarly: true })

    await expect(ready(ids.orderId)).rejects.toThrow(/Not ready for accounting: Not delivered yet \(status BOOKED\)/)
  })

  it('has no override left: an admin with a note is refused like everybody else', async () => {
    const ids = await deliveredOrder({ requiredDocsForInvoice: ['POD'] })
    seedDocs(ids, ['BOL'])
    await expect(ready(ids.orderId, { override: true, overrideNote: 'bills on the BOL' }, ADMIN)).rejects.toThrow(
      'Not ready for accounting: Missing document: POD',
    )
    const saved = table(TABLES.order).get(ids.orderId)!
    expect(saved.arStatus).toBe('DOCS_NEEDED')
    expect(saved.docsOverrideAt).toBeUndefined()
  })

  it('releases an own-fleet load on its paperwork, the office-filed rate confirmation included', async () => {
    const ids = await reviewable()
    const before = table(TABLES.order).get(ids.orderId)!
    const result = (await ready(ids.orderId, { review: REVIEW })) as { bundle: { orders: Row[] }; releaseGate: { ok: boolean } }

    expect(result.releaseGate.ok).toBe(true)
    const saved = result.bundle.orders[0]
    expect(saved.arStatus).toBe('UNBILLED')
    expect(saved.arStatusChangedAt).toBeTruthy()
    expect(saved.readyToInvoiceAt).toBeTruthy()
    expect(saved.updatedBy).toBe('dispatch@bcatcorp.com')
    expect(saved.version).toBe(Number(before.version ?? 1) + 1)
    expect(saved.docsMissing).toEqual([])
    expect(saved.docsCheckedAt).toBeTruthy()
    expect(saved.docsOverrideAt).toBeUndefined()
  })

  it('refuses while an exception on the load is still open', async () => {
    const ids = await deliveredOrder()
    seedDocs(ids)
    await call('LOG_CHECK_CALL', {
      loadId: ids.loadId,
      expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt,
      at: '2026-03-04T15:00:00.000Z',
      type: 'INCIDENT',
      incidentType: 'BREAKDOWN',
      note: 'tire blew outside Joplin',
    })
    await expect(ready(ids.orderId)).rejects.toThrow(/Not ready for accounting: 1 open exception/)
    expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
  })

  it('refuses an order that is not waiting on documents', async () => {
    const ids = await reviewable()
    await ready(ids.orderId, { review: REVIEW })
    await expect(ready(ids.orderId)).rejects.toThrow(/already UNBILLED/)
  })

  it('refuses an unresolved order even once it has delivered', async () => {
    // The backfill case, and the reason readiness is keyed on the customer link and
    // never on status: an imported load's status comes from its stop clock, so this
    // row arrives DELIVERED and unresolved at the same time. A "DRAFT means
    // unresolved" rule would wave it straight through to AR, where the customer
    // lookup then dies on an id that was never there.
    table(TABLES.driver).set('drv-1', { id: 'drv-1', name: 'Chad', type: 'owner_operator', active: true })
    table(TABLES.load).set('lod-legacy', {
      id: 'lod-legacy',
      aljexId: '14777',
      customer: 'SOME SHIPPER WE NEVER ADDED',
      rate: 185_000,
      pickupAppt: '2026-02-10T13:00:00.000Z',
      deliveryAppt: '2026-02-11T13:00:00.000Z',
      stops: JSON.stringify([
        { ...PICKUP, appt: '2026-02-10T13:00:00.000Z', driverId: 'drv-1', departedAt: '2026-02-10T15:00:00.000Z' },
        { ...DELIVERY, appt: '2026-02-11T13:00:00.000Z', driverId: 'drv-1', departedAt: '2026-02-11T14:00:00.000Z' },
      ]),
      createdAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
    })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)

    const order = [...table(TABLES.order).values()][0]
    expect(table(TABLES.load).get('lod-legacy')!.status).toBe('DELIVERED')
    expect('customerId' in order).toBe(false)

    await expect(ready(String(order.id))).rejects.toThrow(/This shipment has no customer record linked/)
    expect(table(TABLES.order).get(String(order.id))!.arStatus).toBe('DOCS_NEEDED')
  })

    const REVIEW = { source: 'LOAD_REVIEW' }

    /** A delivered, documented own-fleet order; `tag` fills the rep, division and revenue the review needs. */
    async function reviewable(tag: { rep?: boolean; division?: boolean; revenue?: number; customer?: Row } = {}): Promise<DocIds> {
      const ids = await deliveredOrder(tag.customer)
      seedDocs(ids)
      // seedDocs keys by type alone; scope the ids so several shipments can coexist.
      for (const [id, doc] of [...table(TABLES.shipmentDocument)]) {
        if (doc.shipmentId === ids.shipmentId && id.startsWith('sdoc-')) {
          table(TABLES.shipmentDocument).delete(id)
          table(TABLES.shipmentDocument).set(ids.shipmentId + id, { ...doc, id: ids.shipmentId + id })
        }
      }
      const shipment = table(TABLES.shipment).get(ids.shipmentId)!
      table(TABLES.shipment).set(ids.shipmentId, {
        ...shipment,
        salesRepId: tag.rep === false ? null : 'rep-1',
        revDivision: tag.division === false ? null : 'BROKERAGE',
      })
      const order = table(TABLES.order).get(ids.orderId)!
      table(TABLES.order).set(ids.orderId, {
        ...order,
        revenueCents: tag.revenue ?? 150_000,
        references: [{ code: 'PO', label: 'PO', value: 'PO-REVIEW-1', level: 'ORDER', visibility: 'CUSTOMER' }],
      })
      // The expense the review requirements read: what the load costs.
      table(TABLES.financials).set(ids.loadId, { ...(table(TABLES.financials).get(ids.loadId) ?? { id: ids.loadId, loadId: ids.loadId }), costCents: 90_000 })
      return ids
    }
  describe('Load Review', () => {
    const REVIEWER = { sub: 'sub-lr', username: 'lr', claims: { email: 'lr@bcatcorp.com', 'cognito:groups': ['page-loadReview'] } }
    const INTAKE_ONLY = { sub: 'sub-ir', username: 'ir', claims: { email: 'ir@bcatcorp.com', 'cognito:groups': ['page-intakeReview'] } }
    const releaseAudits = (action: string): Row[] => [...table(TABLES.audit).values()].filter((row) => row.action === action)

    it('admits a page-loadReview caller to exactly the four review actions and the release batch', async () => {
      const ids = await reviewable()
      const verdict = (await call('REVIEW_LOAD', { shipmentId: ids.shipmentId }, REVIEWER)) as { releaseGate: { ok: boolean } }
      expect(verdict.releaseGate.ok).toBe(true)
      // Past authorization the input is what fails, which is the proof the call got in.
      for (const [action, input] of [
        ['SET_SALES_REP', { shipmentId: 'none' }],
        ['SET_REV_TAG', { shipmentId: 'none' }],
        ['READY_TO_INVOICE', { orderId: 'none', expectedUpdatedAt: 'x' }],
      ] as const) {
        await expect(call(action, input, REVIEWER)).rejects.not.toThrow(/Forbidden/)
      }
      const batch = (await call('BATCH_SHIPMENT_TASK', { task: 'RELEASE_TO_BILLING', shipmentIds: [ids.shipmentId], params: { review: REVIEW } }, REVIEWER)) as { results: { ok: boolean }[] }
      expect(batch.results.map((r) => r.ok)).toEqual([true])

      await expect(call('UPLOAD_DOCUMENT', { shipmentId: ids.shipmentId }, REVIEWER)).rejects.toThrow(/Forbidden/)
      await expect(call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-1' }, REVIEWER)).rejects.toThrow(/Forbidden/)
      await expect(call('SET_SHIPMENT_STATUS', { shipmentId: ids.shipmentId, status: 'ON_HOLD' }, REVIEWER)).rejects.toThrow(/Forbidden/)
      await expect(
        call('BATCH_SHIPMENT_TASK', { task: 'ASSIGN_DRIVER', shipmentIds: [ids.shipmentId], params: { driverId: 'drv-1' } }, REVIEWER),
      ).rejects.toThrow(/Forbidden/)
    })

    it('refuses a page-intakeReview caller every review action', async () => {
      const ids = await reviewable()
      for (const [action, input] of [
        ['REVIEW_LOAD', { shipmentId: ids.shipmentId }],
        ['SET_SALES_REP', { shipmentId: ids.shipmentId }],
        ['SET_REV_TAG', { shipmentId: ids.shipmentId }],
        ['READY_TO_INVOICE', { orderId: ids.orderId, expectedUpdatedAt: 'x' }],
        ['BATCH_SHIPMENT_TASK', { task: 'RELEASE_TO_BILLING', shipmentIds: [ids.shipmentId] }],
      ] as const) {
        await expect(call(action, input, INTAKE_ONLY)).rejects.toThrow(/Forbidden/)
      }
      expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
    })

    it('REVIEW_LOAD reports the gate verdict and the extras without writing anything', async () => {
      const ids = await reviewable({ rep: false, division: false, revenue: 0 })
      const orderBefore = JSON.stringify(table(TABLES.order).get(ids.orderId))
      const auditsBefore = table(TABLES.audit).size
      const result = (await call('REVIEW_LOAD', { shipmentId: ids.shipmentId }, REVIEWER)) as {
        orderId: string; arStatus: string; releaseGate: { ok: boolean }; extras: { code: string }[]
        salesRepId: string | null; legacyImported: boolean
      }
      expect(result).toMatchObject({ orderId: ids.orderId, arStatus: 'DOCS_NEEDED', salesRepId: null, legacyImported: false })
      expect((result as unknown as { pendingDocReviewCount: number }).pendingDocReviewCount).toBe(0)
      expect(result.releaseGate.ok).toBe(true)
      expect(result.extras.map((e) => e.code)).toEqual(['REV_DIVISION_MISSING', 'SALES_REP_MISSING', 'NO_CUSTOMER_CHARGES'])
      expect(JSON.stringify(table(TABLES.order).get(ids.orderId))).toBe(orderBefore)
      expect(table(TABLES.audit).size).toBe(auditsBefore)
    })

    describe('Step AP requirements and push', () => {
      const extrasOf = async (ids: DocIds) =>
        ((await call('REVIEW_LOAD', { shipmentId: ids.shipmentId }, REVIEWER)) as { extras: { code: string }[] }).extras.map((e) => e.code)

      it('reads the reference the board shows: a load tmsId counts when the order has no references (14932)', async () => {
        const refOnly = { customer: { reviewRequirements: ['referenceNumber'] } }
        const ids = await reviewable(refOnly)
        table(TABLES.order).set(ids.orderId, { ...table(TABLES.order).get(ids.orderId)!, references: [] })
        table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, tmsId: '3733724' })
        expect(await extrasOf(ids)).toEqual([])
        // No reference anywhere still fails.
        table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, tmsId: null })
        expect(await extrasOf(ids)).toEqual(['REFERENCE_NUMBER_MISSING'])
        // A CUSTOMER_REF reference alone counts too.
        table(TABLES.order).set(ids.orderId, {
          ...table(TABLES.order).get(ids.orderId)!,
          references: [{ code: 'CUSTOMER_REF', label: 'Customer ref', value: '1358596', level: 'ORDER', visibility: 'ALL' }],
        })
        expect(await extrasOf(ids)).toEqual([])
      })

      it('reads the customer list first, then the org default, then the built-in seven', async () => {
        const noRep = { rep: false, division: false }
        expect(await extrasOf(await reviewable({ ...noRep, customer: { reviewRequirements: ['salesRep'] } }))).toEqual(['SALES_REP_MISSING'])
        expect(await extrasOf(await reviewable({ ...noRep, customer: { reviewRequirements: [] } }))).toEqual([])
        table(TABLES.settings).set('default', { ...table(TABLES.settings).get('default')!, reviewRequirements: ['revDivision'] })
        expect(await extrasOf(await reviewable(noRep))).toEqual(['REV_DIVISION_MISSING'])
        // The customer still wins over the org default.
        expect(await extrasOf(await reviewable({ ...noRep, customer: { reviewRequirements: ['salesRep'] } }))).toEqual(['SALES_REP_MISSING'])
      })

      it('a factored load cannot go into or out of Load Review without what OTR needs from booking (Ryne 2026-11-14)', async () => {
        const factoredBroker = { reviewRequirements: [], billingMethod: 'FACTOR', customerType: 'BROKER', mcNumber: '123456', apEmail: 'ap@broker.test' }
        const ids = await reviewable({ customer: factoredBroker })
        // A factored load is a FACTOR customer on a non-brokerage load (Ryne 2026-11-16): take the test load out of BROKERAGE.
        table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, revDivision: 'ASSETS' })
        // Booked before the rule had its MC: take it away on the customer record, as an old customer would be.
        const customerId = String(table(TABLES.order).get(ids.orderId)!.customerId)
        table(TABLES.customer).set(customerId, { ...table(TABLES.customer).get(customerId)!, mcNumber: null })
        const codes = await extrasOf(ids)
        expect(codes).toContain('FACTOR_CUSTOMER_MC')
        expect(codes.every((c) => c.startsWith('FACTOR_'))).toBe(true)
        const pushed = (await call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; reasons?: string[] }[] }
        expect(pushed.results[0].ok).toBe(false)
        expect(pushed.results[0].reasons?.some((r) => /no MC number/.test(r))).toBe(true)
        await expect(ready(ids.orderId, { review: REVIEW })).rejects.toThrow(/no MC number/)
        // A shipper we factor needs no MC; a manually billed customer is never asked.
        table(TABLES.customer).set(customerId, { ...table(TABLES.customer).get(customerId)!, customerType: 'SHIPPER' })
        expect(await extrasOf(ids)).not.toContain('FACTOR_CUSTOMER_MC')
        table(TABLES.customer).set(customerId, { ...table(TABLES.customer).get(customerId)!, billingMethod: 'MANUAL', customerType: 'BROKER' })
        expect((await extrasOf(ids)).filter((c) => c.startsWith('FACTOR_'))).toEqual([])
        // Brokered loads are never factored (Ryne 2026-11-16): the same FACTOR broker with no MC is not held on a BROKERAGE load.
        table(TABLES.customer).set(customerId, { ...table(TABLES.customer).get(customerId)!, billingMethod: 'FACTOR', customerType: 'BROKER', mcNumber: null })
        table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, revDivision: 'BROKERAGE' })
        expect((await extrasOf(ids)).filter((c) => c.startsWith('FACTOR_'))).toEqual([])
      })

      it('refuses the release on the same list the push read', async () => {
        const ids = await reviewable({ rep: false, customer: { reviewRequirements: ['salesRep'] } })
        await expect(ready(ids.orderId, { review: REVIEW })).rejects.toThrow('Not ready for accounting: Missing sales rep')
        const pushed = (await call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; reasons?: string[] }[] }
        expect(pushed.results[0]).toMatchObject({ ok: false, reasons: ['Missing sales rep'] })
      })

      it('refuses a push until the shipment has delivered, and says so first', async () => {
        const ids = await reviewable({ rep: false, customer: { reviewRequirements: ['salesRep'] } })
        const shipment = table(TABLES.shipment).get(ids.shipmentId)!
        table(TABLES.shipment).set(ids.shipmentId, { ...shipment, status: 'IN_TRANSIT' })
        const pushed = (await call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; reasons?: string[] }[] }
        expect(pushed.results[0].ok).toBe(false)
        expect(pushed.results[0].reasons?.[0]).toMatch(/^Only delivered loads can go to Load review/)
        expect(table(TABLES.shipment).get(ids.shipmentId)!.loadReviewPushedAt).toBeUndefined()
        // Delivered again: the same row now reads its customer requirements instead.
        table(TABLES.shipment).set(ids.shipmentId, { ...shipment, status: 'DELIVERED' })
        const again = (await call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; reasons?: string[] }[] }
        expect(again.results[0]).toMatchObject({ ok: false, reasons: ['Missing sales rep'] })
      })

      it('refuses a push while nobody is assigned, on the manual and the automatic path', async () => {
        const ids = await reviewable()
        const carriers = table(TABLES.carrier)
        const saved = [...carriers.entries()]
        for (const [id] of saved) carriers.delete(id)
        const pushed = (await call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; reasons?: string[] }[] }
        expect(pushed.results[0].ok).toBe(false)
        expect(pushed.results[0].reasons).toContain('No carrier or driver assigned')
        expect(table(TABLES.shipment).get(ids.shipmentId)!.loadReviewPushedAt).toBeUndefined()
        // The sweep that pushes every ready delivered load leaves it alone too.
        await call('PUSH_READY_TO_LOAD_REVIEW', {})
        expect(table(TABLES.shipment).get(ids.shipmentId)!.loadReviewPushedAt).toBeUndefined()
        for (const [id, row] of saved) carriers.set(id, row)
        const again = (await call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; reasons?: string[] }[] }
        expect(again.results[0].ok).toBe(true)
      })

      it('pushes the clean rows, reports each refused row with its reasons, and stamps only the pushed', async () => {
        const good = await reviewable()
        const bad = await reviewable({ rep: false, division: false })
        const run = () => call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [good.shipmentId, bad.shipmentId] }, REVIEWER) as Promise<{ results: { ok: boolean; message: string | null; reasons?: string[] }[] }>
        const first = await run()
        expect(first.results.map((r) => r.ok)).toEqual([true, false])
        expect(first.results[1].reasons).toEqual(['Missing revenue division', 'Missing sales rep'])
        expect(table(TABLES.shipment).get(good.shipmentId)!.loadReviewPushedAt).toBeTruthy()
        expect(table(TABLES.shipment).get(bad.shipmentId)!.loadReviewPushedAt).toBeUndefined()
        expect((await run()).results[0]).toMatchObject({ ok: true, message: 'Already in Load Review' })
      })

      it('an edit that auto-pushes the shipment returns the post-push version, so the next Save is not stale (PRO 14588)', async () => {
        const ids = await reviewable()
        const res = (await call('UPDATE_STOP', {
          loadId: ids.loadId,
          expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt,
          op: 'SET_APPT',
          stopId: JSON.parse(String(table(TABLES.load).get(ids.loadId)!.stops))[0].id,
          patch: { appt: '2020-01-01T13:00:00.000Z' },
        }, ADMIN)) as { shipment: Row }
        const row = table(TABLES.shipment).get(ids.shipmentId)!
        expect(row.loadReviewPushedAt).toBeTruthy()
        expect(res.shipment.version).toBe(row.version)
        expect(res.shipment.loadReviewPushedAt).toBeTruthy()
      })

      it('moves a load back to Active, holds the auto-push, and a person pushing again lifts the hold (Ryne 2026-11-16)', async () => {
        const ids = await reviewable()
        const push = () => call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER) as Promise<{ results: { ok: boolean }[] }>
        expect((await push()).results[0].ok).toBe(true)
        const back = (await call('BATCH_SHIPMENT_TASK', { task: 'RETURN_TO_ACTIVE', shipmentIds: [ids.shipmentId], params: { note: 'wrong delivery time' } }, REVIEWER)) as { results: { ok: boolean; message: string | null }[] }
        expect(back.results[0]).toMatchObject({ ok: true, message: null })
        const row = table(TABLES.shipment).get(ids.shipmentId)!
        expect(row.loadReviewPushedAt).toBeUndefined()
        expect(row.loadReviewHeldNote).toBe('wrong delivery time')
        expect(row.loadReviewHeldAt).toBeTruthy()
        // Not in review any more: asking again is a harmless no-op.
        const again = (await call('BATCH_SHIPMENT_TASK', { task: 'RETURN_TO_ACTIVE', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; message: string | null }[] }
        expect(again.results[0]).toMatchObject({ ok: true, message: 'Was not in Load Review' })
        // The automatic sweep leaves a held load alone.
        const swept = (await call('PUSH_READY_TO_LOAD_REVIEW', {}, ADMIN)) as { pushed: number }
        expect(swept.pushed).toBe(0)
        expect(table(TABLES.shipment).get(ids.shipmentId)!.loadReviewPushedAt).toBeUndefined()
        // A person pushing it again puts it back in review and clears the hold.
        expect((await push()).results[0].ok).toBe(true)
        const pushedAgain = table(TABLES.shipment).get(ids.shipmentId)!
        expect(pushedAgain.loadReviewPushedAt).toBeTruthy()
        expect(pushedAgain.loadReviewHeldAt).toBeUndefined()
      })

      it('refuses to move a load back once it is released to billing or invoiced', async () => {
        const ids = await reviewable()
        await call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER)
        await ready(ids.orderId, { review: REVIEW })
        const refused = (await call('BATCH_SHIPMENT_TASK', { task: 'RETURN_TO_ACTIVE', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; message: string | null }[] }
        expect(refused.results[0].ok).toBe(false)
        expect(refused.results[0].message).toMatch(/already moved to billing/)
        expect(table(TABLES.shipment).get(ids.shipmentId)!.loadReviewPushedAt).toBeTruthy()
        table(TABLES.order).set(ids.orderId, { ...table(TABLES.order).get(ids.orderId)!, invoiceId: 'inv-1', arStatus: 'UNPAID' })
        const invoiced = (await call('BATCH_SHIPMENT_TASK', { task: 'RETURN_TO_ACTIVE', shipmentIds: [ids.shipmentId] }, REVIEWER)) as { results: { ok: boolean; message: string | null }[] }
        expect(invoiced.results[0].message).toMatch(/already invoiced/)
      })

      describe('UNDO_DELIVERED (a delivery marked by mistake, Ryne 2026-11-24)', () => {
        const stampDelivery = async (ids: DocIds, patch: Row) => {
          const stops = JSON.parse(String(table(TABLES.load).get(ids.loadId)!.stops)) as Row[]
          const delivery = stops.find((s) => s.type === 'delivery')!
          await call('UPDATE_STOP', { loadId: ids.loadId, expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt, op: 'SET_TIMES', stopId: delivery.id, patch }, ADMIN)
        }

        it('puts a delivered, unbilled load back on the road, clears the delivered and Load Review stamps, and audits the reason', async () => {
          const ids = await reviewable()
          await call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: [ids.shipmentId] }, REVIEWER)
          await call('BATCH_SHIPMENT_TASK', { task: 'RETURN_TO_ACTIVE', shipmentIds: [ids.shipmentId] }, REVIEWER)
          expect(table(TABLES.shipment).get(ids.shipmentId)!.status).toBe('DELIVERED')
          await call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'Ryne confirmed not delivered' }, ADMIN)
          const shipment = table(TABLES.shipment).get(ids.shipmentId)!
          expect(shipment.status).toBe('DISPATCHED')
          expect(table(TABLES.load).get(ids.loadId)!.status).toBe('DISPATCHED')
          for (const field of ['deliveredAt', 'previousStatus', 'loadReviewPushedAt', 'loadReviewPushedBy', 'loadReviewHeldAt', 'loadReviewHeldBy', 'loadReviewHeldNote']) {
            expect(shipment[field], field).toBeUndefined()
          }
          const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'UNDO_DELIVERED')!
          expect(String(audit.changes)).toContain('Ryne confirmed not delivered')
          // The automatic sweep does not push an undelivered load, and a real delivery pushes again later.
          expect(((await call('PUSH_READY_TO_LOAD_REVIEW', {}, ADMIN)) as { pushed: number }).pushed).toBe(0)
        })

        it('clears a leftover release stamp on the Docs needed order', async () => {
          const ids = await reviewable()
          const order = table(TABLES.order).get(ids.orderId)!
          table(TABLES.order).set(ids.orderId, { ...order, arStatus: 'DOCS_NEEDED', readyToInvoiceAt: '2026-03-03T10:00:00.000Z' })
          await call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'x' }, ADMIN)
          expect(table(TABLES.order).get(ids.orderId)!.readyToInvoiceAt).toBeUndefined()
        })

        it('is In transit when the truck already left the pickup', async () => {
          const ids = await reviewable()
          const stops = JSON.parse(String(table(TABLES.load).get(ids.loadId)!.stops)) as Row[]
          await call('UPDATE_STOP', { loadId: ids.loadId, expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt, op: 'SET_TIMES', stopId: stops.find((s) => s.type === 'pickup')!.id, patch: { arrivedAt: '2026-03-02T13:00:00.000Z', departedAt: '2026-03-02T14:00:00.000Z' } }, ADMIN)
          await call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'not delivered' }, ADMIN)
          expect(table(TABLES.shipment).get(ids.shipmentId)!.status).toBe('IN_TRANSIT')
        })

        it('is admin only and needs a reason', async () => {
          const ids = await reviewable()
          await expect(call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'x' }, REVIEWER)).rejects.toThrow(/Forbidden/)
          await expect(call('UNDO_DELIVERED', { shipmentId: ids.shipmentId }, ADMIN)).rejects.toThrow(/needs a reason/)
          expect(table(TABLES.shipment).get(ids.shipmentId)!.status).toBe('DELIVERED')
        })

        it('refuses while the delivery stop still has its departed time', async () => {
          const ids = await reviewable()
          await stampDelivery(ids, { arrivedAt: '2026-03-02T15:00:00.000Z', departedAt: '2026-03-02T16:00:00.000Z' })
          await expect(call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'x' }, ADMIN)).rejects.toThrow(/Clear its arrival and departure/)
        })

        it('refuses once the load is invoiced or released to billing, or has a carrier bill, or the customer was told', async () => {
          const ids = await reviewable()
          const order = table(TABLES.order).get(ids.orderId)!
          table(TABLES.order).set(ids.orderId, { ...order, arStatus: 'UNBILLED' })
          await expect(call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'x' }, ADMIN)).rejects.toThrow(/invoiced or already released/)
          table(TABLES.order).set(ids.orderId, { ...order, invoiceId: 'inv-1', arStatus: 'UNPAID' })
          await expect(call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'x' }, ADMIN)).rejects.toThrow(/invoiced or already released/)
          table(TABLES.order).set(ids.orderId, order)
          table(TABLES.notice).set(`ms:${ids.shipmentId}:DELIVERED`, { id: `ms:${ids.shipmentId}:DELIVERED`, status: 'SENT' })
          await expect(call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'x' }, ADMIN)).rejects.toThrow(/Delivered notice already went/)
          expect(table(TABLES.shipment).get(ids.shipmentId)!.status).toBe('DELIVERED')
        })

        it('refuses a shipment that is not Delivered', async () => {
          const ids = await reviewable()
          await call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'x' }, ADMIN)
          await expect(call('UNDO_DELIVERED', { shipmentId: ids.shipmentId, reason: 'x' }, ADMIN)).rejects.toThrow(/not Delivered/)
        })
      })

      it('refuses the tenth shipment of a batch before any row is touched', async () => {
        const ids = await reviewable()
        const shipmentIds = Array.from({ length: 10 }, () => ids.shipmentId)
        await expect(call('BATCH_SHIPMENT_TASK', { task: 'PUSH_TO_LOAD_REVIEW', shipmentIds }, REVIEWER)).rejects.toThrow('at most 9')
        expect(table(TABLES.shipment).get(ids.shipmentId)!.loadReviewPushedAt).toBeUndefined()
      })
    })

    it('REVIEW_LOAD answers for an already released order and carries the gate failures', async () => {
      const ids = await deliveredOrder({ requiredDocsForInvoice: ['POD', 'BOL'] })
      const failing = (await call('REVIEW_LOAD', { shipmentId: ids.shipmentId }, REVIEWER)) as {
        releaseGate: { ok: boolean; missing: { code: string }[] }
      }
      expect(failing.releaseGate.ok).toBe(false)
      expect(failing.releaseGate.missing.map((m) => m.code)).toContain('DOC_MISSING')

      const released = await reviewable()
      await ready(released.orderId, { review: REVIEW })
      const after = (await call('REVIEW_LOAD', { shipmentId: released.shipmentId }, REVIEWER)) as { arStatus: string }
      expect(after.arStatus).toBe('UNBILLED')
    })

    it('refuses a review release with no sales rep, no division or no charges, listed together', async () => {
      const ids = await reviewable({ rep: false, division: false, revenue: 0 })
      await expect(ready(ids.orderId, { review: REVIEW })).rejects.toThrow(
        // Own fleet (the fixture's OWN_ASSET load) needs no carrier rate, so profit is not asked for (Ryne 2026-11-15).
        'Not ready for accounting: Missing revenue division; Missing sales rep; No customer charges',
      )
      expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
      expect(releaseAudits('LOAD_REVIEW_RELEASED')).toEqual([])
    })

    it('lists a gate failure and the extras in one refusal', async () => {
      const ids = await reviewable({ rep: false })
      for (const [id, doc] of [...table(TABLES.shipmentDocument)]) {
        if (doc.shipmentId === ids.shipmentId && doc.type === 'POD') table(TABLES.shipmentDocument).delete(id)
      }
      await expect(ready(ids.orderId, { review: REVIEW })).rejects.toThrow(
        /^Not ready for accounting: Missing document: POD; Missing sales rep$/,
      )
    })

    it('checks imported Aljex freight like any other load once it is in Load Review: a missing POD refuses the release (14860)', async () => {
      const ids = await reviewable()
      table(TABLES.shipment).set(ids.shipmentId, {
        ...table(TABLES.shipment).get(ids.shipmentId)!, legacyImported: true, loadReviewPushedAt: '2026-11-16T15:04:03.540Z',
      })
      for (const [id, doc] of [...table(TABLES.shipmentDocument)]) {
        if (doc.shipmentId === ids.shipmentId && doc.type === 'POD') table(TABLES.shipmentDocument).delete(id)
      }
      await expect(ready(ids.orderId, { review: REVIEW })).rejects.toThrow(/^Not ready for accounting: Missing document: POD$/)
      expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
    })

    it('holds a load with a raised detention or TONU flag, and releases it once the flag is cleared', async () => {
      const ids = await reviewable()
      const stamp = { flaggedAt: '2026-11-16T10:00:00.000Z', flaggedBy: 'dispatch@bcatcorp.com' }
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, tonuFlag: stamp })
      await expect(ready(ids.orderId, { review: REVIEW })).rejects.toThrow(
        /^Not ready for accounting: Waiting for TONU: clear the flag or add the charge$/,
      )
      expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, tonuFlag: null })
      const result = (await ready(ids.orderId, { review: REVIEW })) as { bundle: { orders: Row[] } }
      expect(result.bundle.orders[0].arStatus).toBe('UNBILLED')
    })

    it('still exempts imported Aljex history that never went through Load Review', async () => {
      const ids = await reviewable()
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, legacyImported: true })
      for (const [id, doc] of [...table(TABLES.shipmentDocument)]) {
        if (doc.shipmentId === ids.shipmentId && doc.type === 'POD') table(TABLES.shipmentDocument).delete(id)
      }
      const result = (await ready(ids.orderId)) as { bundle: { orders: Row[] } }
      expect(result.bundle.orders[0].arStatus).toBe('UNBILLED')
    })

    it('refuses a release with no Load Review marker, for every non-admin and admin caller alike', async () => {
      const ids = await reviewable()
      for (const identity of [DISPATCHER, ADMIN]) {
        await expect(ready(ids.orderId, {}, identity)).rejects.toThrow(
          'Release happens in Load Review: push this shipment to Load Review and release it there',
        )
      }
      // A bogus marker is not a marker.
      await expect(ready(ids.orderId, { review: { source: 'ARCARD' } })).rejects.toThrow(/Release happens in Load Review/)
      expect(table(TABLES.order).get(ids.orderId)!.arStatus).toBe('DOCS_NEEDED')
      expect(releaseAudits('READY_TO_INVOICE')).toEqual([])
    })

    it('still lets the gate speak first when a marker-less call is also not ready', async () => {
      const ids = await deliveredOrder({ requiredDocsForInvoice: ['POD', 'BOL'] })
      await expect(ready(ids.orderId)).rejects.toThrow(/^Not ready for accounting: Missing document: POD; Missing document: RATE_CON$/)
    })

    it('exempts imported Aljex history: a legacy shipment releases without the marker', async () => {
      const ids = await deliveredOrder()
      table(TABLES.shipment).set(ids.shipmentId, { ...table(TABLES.shipment).get(ids.shipmentId)!, legacyImported: true })
      const result = (await ready(ids.orderId)) as { bundle: { orders: Row[] } }
      expect(result.bundle.orders[0].arStatus).toBe('UNBILLED')
      expect(JSON.parse(String(releaseAudits('READY_TO_INVOICE')[0].changes))).toEqual({ missing: [] })
    })

    it('a clean review release audits the checks on the order and on the shipment history', async () => {
      const ids = await reviewable()
      const result = (await ready(ids.orderId, { review: REVIEW }, REVIEWER)) as { bundle: { orders: Row[] } }
      expect(result.bundle.orders[0]).toMatchObject({ arStatus: 'UNBILLED', updatedBy: 'lr@bcatcorp.com' })
      const checks = { salesRep: true, revDivision: true, details: true, charges: true, documents: true }
      const orderAudit = releaseAudits('READY_TO_INVOICE')[0]
      expect(orderAudit).toMatchObject({ entityType: 'ORDER', entityId: ids.orderId, user: 'lr@bcatcorp.com' })
      expect(JSON.parse(String(orderAudit.changes))).toEqual({
        missing: [], review: { source: 'LOAD_REVIEW', checks, warnings: [], batch: false },
      })
      const shipmentAudit = releaseAudits('LOAD_REVIEW_RELEASED')[0]
      expect(shipmentAudit).toMatchObject({ entityType: 'SHIPMENT', entityId: ids.shipmentId })
      expect(JSON.parse(String(shipmentAudit.changes))).toEqual({ orderId: ids.orderId, checks, warnings: [], batch: false })
    })

    it('a negative margin is a warning in the audit, not a refusal', async () => {
      const ids = await reviewable({ revenue: 100_000 })
      for (const [id, row] of table(TABLES.financials)) {
        if (row.orderId === ids.orderId) table(TABLES.financials).set(id, { ...row, costCents: 130_000 })
      }
      await ready(ids.orderId, { review: REVIEW })
      const audit = JSON.parse(String(releaseAudits('LOAD_REVIEW_RELEASED')[0].changes)) as { warnings: string[] }
      expect(audit.warnings).toEqual(['Cost exceeds revenue by $300'])
    })

    it('a review batch enforces the extras per row and records review and batch in the audit', async () => {
      const good = await reviewable()
      const noRep = await reviewable({ rep: false })
      const result = (await call('BATCH_SHIPMENT_TASK', {
        task: 'RELEASE_TO_BILLING', shipmentIds: [good.shipmentId, noRep.shipmentId], params: { review: REVIEW },
      }, REVIEWER)) as { results: { ok: boolean; message: string | null }[] }
      expect(result.results.map((r) => [r.ok, r.message])).toEqual([
        [true, null], [false, 'Not ready for accounting: Missing sales rep'],
      ])
      expect(table(TABLES.order).get(noRep.orderId)!.arStatus).toBe('DOCS_NEEDED')
      const released = JSON.parse(String(releaseAudits('LOAD_REVIEW_RELEASED')[0].changes)) as { batch: boolean }
      expect(released.batch).toBe(true)
      // A review batch audits the order itself, not the shipment-scoped legacy row.
      expect(releaseAudits('READY_TO_INVOICE').map((r) => [r.entityType, r.entityId])).toEqual([['ORDER', good.orderId]])
      expect(JSON.parse(String(releaseAudits('READY_TO_INVOICE')[0].changes)).review.batch).toBe(true)
      const summary = JSON.parse(String(releaseAudits('BATCH_SHIPMENT_TASK')[0].changes))
      expect(summary).toEqual({ task: 'RELEASE_TO_BILLING', count: 2, okCount: 1, failCount: 1, review: true })
    })
  })
})

// ── DUPLICATE_SHIPMENT ───────────────────────────────────────────────────────

describe('DUPLICATE_SHIPMENT', () => {
  it('copies the plan but not the truck or the stop clock', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-1', truckId: 'trk-7' })

    const result = (await call('DUPLICATE_SHIPMENT', {
      shipmentId: ids.shipmentId,
      copies: [{ pickupAppt: '2026-03-09T13:00:00.000Z', deliveryAppt: '2026-03-10T13:00:00.000Z' }],
    })) as { shipment: Row }

    // The answer is the source shipment's own bundle; the copies are new rows.
    expect(result.shipment.id).toBe(ids.shipmentId)
    const copies = [...table(TABLES.shipment).values()].filter((s) => s.id !== ids.shipmentId)
    expect(copies).toHaveLength(1)
    const copy = copies[0]
    expect(copy.status).toBe('OPEN')
    expect(copy.number).not.toBe(table(TABLES.shipment).get(ids.shipmentId)!.number)

    const copiedLoad = [...table(TABLES.load).values()].find((l) => l.shipmentId === copy.id)!
    expect(copiedLoad.status).toBe('SOURCING')
    const stops = JSON.parse(String(copiedLoad.stops)) as Row[]
    expect(stops.map((s) => s.appt)).toEqual(['2026-03-09T13:00:00.000Z', '2026-03-10T13:00:00.000Z'])
    expect(stops.every((s) => s.driverId === null && s.arrivedAt === null)).toBe(true)
  })
  it('a copy carries no void or delete markers at all, not even NULL ones (they hid live copies from the board)', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    const source = table(TABLES.shipment).get(ids.shipmentId)!
    Object.assign(source, { voidedAt: null, voidedBy: null, voidReason: null, deletedAt: null, deletedBy: null })
    const result = (await call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, copies: [{}] })) as { created: string[] }
    const copy = table(TABLES.shipment).get(result.created[0])!
    for (const key of ['voidedAt', 'voidedBy', 'voidReason', 'deletedAt', 'deletedBy']) expect(copy).not.toHaveProperty(key)
  })
  it('a copy with no new dates starts with blank appointments and none of the source booking', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    const load = table(TABLES.load).get(ids.loadId)!
    const sourceStops = JSON.parse(String(load.stops)) as Row[]
    sourceStops[0] = { ...sourceStops[0], appt: '2026-11-06T13:00:00.000Z', apptStatus: 'confirmed', apptProofs: { request: 'k' }, apptThreadTs: '1.2', requestedStart: '2026-11-06T12:00:00.000Z' }
    sourceStops[1] = { ...sourceStops[1], appt: '2026-11-06T14:00:00.000Z', apptType: 'fcfs', apptEnd: '2026-11-06T20:00:00.000Z' }
    load.stops = JSON.stringify(sourceStops)
    const result = (await call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, copies: [{}] })) as { created: string[] }
    const copied = [...table(TABLES.load).values()].find((l) => l.shipmentId === result.created[0])!
    const stops = JSON.parse(String(copied.stops)) as Row[]
    expect(stops.map((s) => s.appt)).toEqual(['', ''])
    expect(stops.map((s) => s.apptEnd)).toEqual([null, null])
    expect(stops[1].apptType).toBe('fcfs')
    expect(stops[0]).not.toHaveProperty('apptStatus')
    expect(stops[0]).not.toHaveProperty('apptProofs')
    expect(stops[0]).not.toHaveProperty('apptThreadTs')
    expect(stops[0].requestedStart).toBeNull()
  })
  it('a copy moved to new dates keeps an FCFS window its length', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    const load = table(TABLES.load).get(ids.loadId)!
    const sourceStops = JSON.parse(String(load.stops)) as Row[]
    sourceStops[1] = { ...sourceStops[1], appt: '2026-11-06T14:00:00.000Z', apptType: 'fcfs', apptEnd: '2026-11-06T20:00:00.000Z' }
    load.stops = JSON.stringify(sourceStops)
    const result = (await call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, copies: [{ pickupAppt: '2026-11-16T13:00:00.000Z', deliveryAppt: '2026-11-16T14:00:00.000Z' }] })) as { created: string[] }
    const copied = [...table(TABLES.load).values()].find((l) => l.shipmentId === result.created[0])!
    const stops = JSON.parse(String(copied.stops)) as Row[]
    expect(stops[1]).toMatchObject({ appt: '2026-11-16T14:00:00.000Z', apptEnd: '2026-11-16T20:00:00.000Z', apptType: 'fcfs' })
  })
  it('a copy starts with a blank PO and keeps the other references, unless a caller explicitly sets clearReference false', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    const order = table(TABLES.order).get(ids.orderId)!
    order.references = [
      { code: 'PO', label: 'Ref #', value: 'PO-1', level: 'ORDER', visibility: 'CUSTOMER' },
      { code: 'BOL', label: 'BOL', value: 'B-9', level: 'ORDER', visibility: 'ALL' },
    ]
    const copyOrders = () => [...table(TABLES.order).values()].filter((o) => o.id !== ids.orderId)
    await call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, copies: [{}], clearReference: false })
    expect((copyOrders()[0]!.references as Row[]).map((r) => r.code)).toEqual(['PO', 'BOL'])
    await call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, copies: [{}] })
    const blanked = copyOrders()[1]!
    expect((blanked.references as Row[]).map((r) => r.code)).toEqual(['BOL'])
    expect((table(TABLES.order).get(ids.orderId)!.references as Row[]).map((r) => r.code)).toEqual(['PO', 'BOL'])
  })
  it('copies invoiced, covered, POD-complete freight without its execution or accounting state', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    const source = table(TABLES.shipment).get(ids.shipmentId)!
    Object.assign(source, { revDivision: 'ASSETS', revSubdivision: 'LOCAL_DRIVER', revTagSource: 'RULE', salesRepId: 'seller' })
    Object.assign(source, { status: 'DELIVERED', customerLinkId: 'link', customerLinkSentAt: '2026-01-01T00:00:00Z',
      deliveredAt: '2026-01-01T00:00:00Z', lastNoticeAt: '2026-01-01T00:00:00Z', lastNoticeStatus: 'SENT',
      datPostedAt: '2026-01-01T00:00:00Z', workflowRunId: 'run', parentShipmentId: 'parent' })
    const arFields = ['invoiceId', 'invoiceNumber', 'invoicedAt', 'paidAt', 'arBalanceCents', 'factoringItemId',
      'readyToInvoiceAt', 'docsMissing', 'docsCheckedAt', 'docsOverrideAt', 'docsOverrideBy', 'docsOverrideNote']
    const sourceOrder = table(TABLES.order).get(ids.orderId)!
    const sourceCharge = [...table(TABLES.charge).values()][0]
    table(TABLES.charge).set('carrier-charge', { ...sourceCharge, id: 'carrier-charge', side: 'CARRIER', loadCarrierId: 'source-carrier', amountCents: 100000 })
    Object.assign(sourceOrder, Object.fromEntries(arFields.map((key) => [key, key === 'arBalanceCents' ? 250000 : key === 'docsMissing' ? [] : 'source-value'])), { arStatus: 'UNPAID' })
    table(TABLES.carrier).set('source-carrier', { id: 'source-carrier', shipmentId: ids.shipmentId, loadId: ids.loadId, kind: 'CARRIER', status: 'ACTIVE', carrierId: 'car-1' })
    table(TABLES.shipmentDocument).set('pod', { id: 'pod', shipmentId: ids.shipmentId, type: 'POD', status: 'ACTIVE', reviewStatus: 'ACCEPTED' })
    Object.assign(table(TABLES.load).get(ids.loadId)!, { assignmentType: 'CARRIER', activeLoadCarrierId: 'source-carrier', carrierName: 'Carrier' })
    const result = await call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, copies: [{}] }) as { created: string[] }
    const copyId = result.created[0]
    const copy = table(TABLES.shipment).get(copyId)!
    expect(copy).toMatchObject({ status: 'OPEN', customerId: source.customerId, mode: source.mode,
      customerLinkId: null, customerLinkSentAt: null, deliveredAt: null, lastNoticeAt: null,
      lastNoticeStatus: null, datPostedAt: null, workflowRunId: null, parentShipmentId: null })
    const order = [...table(TABLES.order).values()].find((row) => row.shipmentId === copyId)!
    expect(order.arStatus).toBe('DOCS_NEEDED')
    for (const field of arFields) expect(order[field], field).toBeNull()
    expect([...table(TABLES.carrier).values()].filter((row) => row.shipmentId === copyId)).toEqual([])
    expect([...table(TABLES.shipmentDocument).values()].filter((row) => row.shipmentId === copyId)).toEqual([])
    const load = [...table(TABLES.load).values()].find((row) => row.shipmentId === copyId)!
    expect(load).toMatchObject({ status: 'SOURCING', assignmentType: 'NEED_TO_COVER', activeLoadCarrierId: null, carrierName: null })
    expect(copy).toMatchObject({ revDivision: 'ASSETS', revSubdivision: 'LOCAL_DRIVER', salesRepId: 'seller' })
    expect(load).toMatchObject({ revDivision: 'ASSETS', revSubdivision: 'LOCAL_DRIVER', salesRepId: 'seller' })
    expect([...table(TABLES.charge).values()].filter((row) => row.shipmentId === copyId).map((row) => row.side)).toEqual(['CUSTOMER'])
    expect(load.aljexId).toBe(copy.number + '-1')
    expect(table(TABLES.proClaim).get(String(copy.number) + '1')).toMatchObject({ shipmentId: copyId, loadId: load.id })
    const audit = [...table(TABLES.audit).values()].find((row) => row.entityId === copyId && row.action === 'DUPLICATE_SHIPMENT')!
    expect(JSON.parse(String(audit.changes))).toEqual({ sourceShipmentId: ids.shipmentId, sourceNumber: source.number, number: copy.number, pro: load.aljexId })
  })

  it('credit-checks the whole batch, not one copy', async () => {
    seedCustomer({ creditLimitCents: 600_000 })
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await expect(
      call('DUPLICATE_SHIPMENT', {
        shipmentId: ids.shipmentId,
        copies: [{}, {}, {}],
      }),
    ).rejects.toThrow(/credit limit/)
  })

  it('refuses more copies than the cap', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await expect(
      call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, copies: new Array(21).fill({}) }),
    ).rejects.toThrow(/at most 20/)
  })

  it('keeps the driver and the truck on the copy when the dispatcher asks for it', async () => {
    // An own-fleet dispatcher duplicating a row on the calendar is copying THAT
    // truck's week. Stripping the driver lands the copy in the uncovered lane,
    // away from the row they pressed Duplicate on.
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-1', truckId: 'trk-7' })

    const result = (await call('DUPLICATE_SHIPMENT', {
      shipmentId: ids.shipmentId,
      keepDriver: true,
      copies: [{ pickupAppt: '2026-03-09T13:00:00.000Z', deliveryAppt: '2026-03-10T13:00:00.000Z' }],
    })) as { created: string[] }

    const copiedLoad = [...table(TABLES.load).values()].find((l) => l.shipmentId === result.created[0])!
    expect(copiedLoad.assignmentType).toBe('OWN_ASSET')
    expect(copiedLoad.pickupDriverId).toBe('drv-1')
    expect(copiedLoad.truckId).toBe('trk-7')
    const stops = JSON.parse(String(copiedLoad.stops)) as Row[]
    expect(stops.every((s) => s.driverId === 'drv-1')).toBe(true)
    // The plan travels; what already happened does not.
    expect(stops.every((s) => s.arrivedAt === null && s.departedAt === null)).toBe(true)
  })

  it('copies the leg it was given rather than leg 1', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    // A second leg under the same shipment, as a multi-leg movement has.
    table(TABLES.load).set('lod-leg2', {
      ...table(TABLES.load).get(ids.loadId)!,
      id: 'lod-leg2',
      leg: 2,
      commodity: 'DRUMS OF GLYCERIN',
      aljexId: `${table(TABLES.shipment).get(ids.shipmentId)!.number}-2`,
    })

    const result = (await call('DUPLICATE_SHIPMENT', {
      shipmentId: ids.shipmentId,
      loadId: 'lod-leg2',
      copies: [{}],
    })) as { created: string[] }

    const copiedLoad = [...table(TABLES.load).values()].find((l) => l.shipmentId === result.created[0])!
    expect(copiedLoad.commodity).toBe('DRUMS OF GLYCERIN')
  })

  it('refuses a loadId that is not a leg of that shipment', async () => {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await expect(
      call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, loadId: 'lod-elsewhere', copies: [{}] }),
    ).rejects.toThrow(/is not a leg of shipment/)
  })
})

// ── SET_SHIPMENT_CUSTOMER ────────────────────────────────────────────────────

describe('SET_SHIPMENT_CUSTOMER', () => {
  async function unresolved(): Promise<{ shipmentId: string; orderId: string; loadId: string }> {
    const bundle = (await call('CREATE_SHIPMENT', { customerName: 'BATORY' })) as {
      shipment: Row
      orders: Row[]
      loads: Row[]
    }
    return {
      shipmentId: String(bundle.shipment.id),
      orderId: String(bundle.orders[0].id),
      loadId: String(bundle.loads[0].id),
    }
  }

  it('links the shipment, its order and its legs in one act, and re-tags', async () => {
    seedCustomer({ defaultSalesRepId: 'usr-rep' })
    const ids = await unresolved()
    // A leg whose tag drifted: the re-resolve has to put it back, because an
    // ownership rule may key on the customer that was just linked.
    table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, revDivision: 'WRONG' })

    await call('SET_SHIPMENT_CUSTOMER', { shipmentId: ids.shipmentId, customerId: 'cus-1' })

    const shipment = table(TABLES.shipment).get(ids.shipmentId)!
    expect(shipment.customerId).toBe('cus-1')
    expect(shipment.customerName).toBe('BATORY FOODS')
    expect(String(shipment.searchKey)).toContain('batory foods')
    expect(shipment.salesRepId).toBe('usr-rep')

    const order = table(TABLES.order).get(ids.orderId)!
    expect(order).toMatchObject({ customerId: 'cus-1', customerName: 'BATORY FOODS', customerRepId: 'usr-rep' })

    const load = table(TABLES.load).get(ids.loadId)!
    expect(load).toMatchObject({ customerId: 'cus-1', customer: 'BATORY FOODS' })
    expect(load.revDivision).toBe(shipment.revDivision)
  })

  it('refuses a shipment that is already linked', async () => {
    const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { shipment: Row }
    await expect(
      call('SET_SHIPMENT_CUSTOMER', { shipmentId: String(bundle.shipment.id), customerId: 'cus-1' }),
    ).rejects.toThrow(/already linked to a customer/)
  })

  it('refuses a customer that is not ACTIVE', async () => {
    const ids = await unresolved()
    seedCustomer({ status: 'ARCHIVED' })
    await expect(
      call('SET_SHIPMENT_CUSTOMER', { shipmentId: ids.shipmentId, customerId: 'cus-1' }),
    ).rejects.toThrow(/not an active customer/)
  })
})

// ── SET_SHIPMENT_TYPE ────────────────────────────────────────────────────────

describe('SET_SHIPMENT_TYPE', () => {
  /** An open, uncovered shipment saved with the wrong (Rail) mode, the way a mis-mapped import leaves it. */
  async function railLoad(): Promise<{ shipmentId: string; orderId: string; loadId: string; updatedAt: string }> {
    const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { shipment: Row; orders: Row[]; loads: Row[] }
    const shipmentId = String(bundle.shipment.id)
    const orderId = String(bundle.orders[0].id)
    const loadId = String(bundle.loads[0].id)
    const updatedAt = '2026-11-18T12:00:00.000Z'
    table(TABLES.shipment).set(shipmentId, { ...table(TABLES.shipment).get(shipmentId)!, status: 'OPEN', mode: 'RAIL', updatedAt })
    table(TABLES.order).set(orderId, { ...table(TABLES.order).get(orderId)!, mode: 'RAIL', specialRequirements: { form: { v: 1, shipmentType: 'RAIL_CARLOAD' } } })
    table(TABLES.load).set(loadId, { ...table(TABLES.load).get(loadId)!, status: 'SOURCING' })
    return { shipmentId, orderId, loadId, updatedAt }
  }

  it('moves an open load from Rail carload to Reefer: the shipment, the order and the stored type, nothing else', async () => {
    const ids = await railLoad()
    await call('SET_SHIPMENT_TYPE', { shipmentId: ids.shipmentId, expectedUpdatedAt: ids.updatedAt, shipmentType: 'REEFER' })
    expect(table(TABLES.shipment).get(ids.shipmentId)).toMatchObject({ mode: 'FTL' })
    const order = table(TABLES.order).get(ids.orderId)!
    expect(order.mode).toBe('FTL')
    expect((order.specialRequirements as Row).form).toMatchObject({ v: 1, shipmentType: 'REEFER' })
    const audit = [...table(TABLES.audit).values()].find((a) => a.action === 'SET_SHIPMENT_TYPE')
    expect(audit).toBeTruthy()
  })

  it('refuses an unknown type, a draft, an invoiced order and a load past booking, with the reason', async () => {
    const ids = await railLoad()
    await expect(call('SET_SHIPMENT_TYPE', { shipmentId: ids.shipmentId, expectedUpdatedAt: ids.updatedAt, shipmentType: 'NOPE' })).rejects.toThrow(/not a known shipment type/)
    table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, status: 'IN_TRANSIT' })
    await expect(call('SET_SHIPMENT_TYPE', { shipmentId: ids.shipmentId, expectedUpdatedAt: ids.updatedAt, shipmentType: 'FTL' })).rejects.toThrow(/Sourcing or Booked/)
    table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, status: 'SOURCING' })
    table(TABLES.order).set(ids.orderId, { ...table(TABLES.order).get(ids.orderId)!, invoiceId: 'inv-1' })
    await expect(call('SET_SHIPMENT_TYPE', { shipmentId: ids.shipmentId, expectedUpdatedAt: ids.updatedAt, shipmentType: 'FTL' })).rejects.toThrow(/invoiced/)
  })

  it('refuses a move between truckload and non-truckload while a carrier is booked', async () => {
    const ids = await railLoad()
    table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, activeLoadCarrierId: 'lc-1' })
    await expect(call('SET_SHIPMENT_TYPE', { shipmentId: ids.shipmentId, expectedUpdatedAt: ids.updatedAt, shipmentType: 'FTL' })).rejects.toThrow(/carrier is booked/i)
  })
})

// ── SQUARE_API ───────────────────────────────────────────────────────────────

describe('SQUARE_API (the finance Lambda\'s door to Square)', () => {
  const asSystem = (systemCaller: string, input: Row) =>
    handler({ arguments: { action: 'SQUARE_API', input: JSON.stringify(input) }, systemCaller } as never) as Promise<Row>

  afterEach(() => { squareCreds.value = null })

  it('is for the finance Lambda only: not a signed-in user (admin included), not another system caller', async () => {
    await expect(call('SQUARE_API', { op: 'CONTEXT' })).rejects.toThrow(/finance Lambda only/)
    await expect(asSystem('tracking-api', { op: 'CONTEXT' })).rejects.toThrow(/finance Lambda only/)
    await expect(asSystem('driver-app-api', { op: 'CONTEXT' })).rejects.toThrow(/finance Lambda only/)
  })

  it('answers the non-secret context to the finance Lambda, and never the token', async () => {
    squareCreds.value = { sandboxAccessToken: 'sandbox-token-SECRET', sandboxLocationId: 'LOC-SB' }
    const out = await asSystem('finance-actions', { op: 'CONTEXT' })
    expect(out).toMatchObject({ connected: true, environment: 'SANDBOX', locationId: 'LOC-SB', enabled: false })
    expect(JSON.stringify(out)).not.toContain('SECRET')
  })

  it('says what is missing when nothing is stored, and refuses a call it should not make', async () => {
    expect(await asSystem('finance-actions', { op: 'CONTEXT' })).toMatchObject({ connected: false })
    await expect(asSystem('finance-actions', { op: 'CALL', method: 'GET', path: '/v2/payments' })).rejects.toThrow(/not an allowed Square call/)
    await expect(asSystem('finance-actions', { op: 'CALL', method: 'GET', path: '/v2/orders/O1' })).rejects.toThrow(/not connected for SANDBOX/)
  })
})

// ── ATTACH_INVOICE_DOC ───────────────────────────────────────────────────────

describe('ATTACH_INVOICE_DOC', () => {
  const asFinance = (input: Row) => handler({ arguments: { action: 'ATTACH_INVOICE_DOC', input: JSON.stringify(input) }, systemCaller: 'finance-actions' } as never)

  async function shipment(): Promise<{ shipmentId: string; orderId: string }> {
    const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { shipment: Row; orders: Row[] }
    return { shipmentId: String(bundle.shipment.id), orderId: String(bundle.orders[0].id) }
  }

  it('files the generated invoice on its shipment as a customer-facing INVOICE document, and a re-render is the next version of the same row', async () => {
    const { shipmentId, orderId } = await shipment()
    await asFinance({ shipmentId, orderId, invoiceId: 'inv-1', number: 'INV-1001', s3Key: 'invoices/c1/INV-1001-v1.pdf', sizeBytes: 4321 })
    expect(table(TABLES.shipmentDocument).get('inv:inv-1')).toMatchObject({
      shipmentId, orderId, type: 'INVOICE', name: 'Invoice INV-1001.pdf', s3Key: 'invoices/c1/INV-1001-v1.pdf', source: 'GENERATED', audience: 'CUSTOMER', status: 'ACTIVE', version: 1, sizeBytes: 4321,
    })
    await asFinance({ shipmentId, orderId, invoiceId: 'inv-1', number: 'INV-1001', s3Key: 'invoices/c1/INV-1001-v2.pdf', sizeBytes: 4400 })
    expect(table(TABLES.shipmentDocument).get('inv:inv-1')).toMatchObject({ s3Key: 'invoices/c1/INV-1001-v2.pdf', version: 2, status: 'ACTIVE' })
    expect([...table(TABLES.shipmentDocument).values()].filter((d) => d.type === 'INVOICE')).toHaveLength(1)
  })

  it('filing the same invoice file again, as a send does, adds no row and no version', async () => {
    const { shipmentId, orderId } = await shipment()
    await asFinance({ shipmentId, orderId, invoiceId: 'inv-3', number: 'INV-1003', s3Key: 'invoices/c1/INV-1003-v1.pdf', sizeBytes: 100 })
    const first = { ...table(TABLES.shipmentDocument).get('inv:inv-3')! }
    await asFinance({ shipmentId, orderId, invoiceId: 'inv-3', number: 'INV-1003', s3Key: 'invoices/c1/INV-1003-v1.pdf', sizeBytes: 100 })
    expect(table(TABLES.shipmentDocument).get('inv:inv-3')).toEqual(first)
    expect([...table(TABLES.shipmentDocument).values()].filter((d) => d.type === 'INVOICE')).toHaveLength(1)
  })

  it('a send puts back an invoice row that was voided or never filed', async () => {
    const { shipmentId, orderId } = await shipment()
    // Never filed: the row appears.
    await asFinance({ shipmentId, orderId, invoiceId: 'inv-4', number: 'INV-1004', s3Key: 'invoices/c1/INV-1004-v1.pdf' })
    expect(table(TABLES.shipmentDocument).get('inv:inv-4')).toMatchObject({ status: 'ACTIVE', version: 1 })
    // A row marked VOID is listed again when the same invoice is filed.
    await asFinance({ shipmentId, invoiceId: 'inv-4', void: true })
    await asFinance({ shipmentId, orderId, invoiceId: 'inv-4', number: 'INV-1004', s3Key: 'invoices/c1/INV-1004-v1.pdf' })
    expect(table(TABLES.shipmentDocument).get('inv:inv-4')).toMatchObject({ status: 'ACTIVE', version: 2 })
  })

  it('voiding the invoice marks its document VOID', async () => {
    const { shipmentId, orderId } = await shipment()
    await asFinance({ shipmentId, orderId, invoiceId: 'inv-2', number: 'INV-1002', s3Key: 'invoices/c1/INV-1002-v1.pdf' })
    await asFinance({ shipmentId, invoiceId: 'inv-2', void: true })
    expect(table(TABLES.shipmentDocument).get('inv:inv-2')).toMatchObject({ status: 'VOID', voidReason: 'Invoice voided' })
  })

  it('only the finance Lambda may call it, and only for a file in the invoices folder', async () => {
    const { shipmentId } = await shipment()
    await expect(call('ATTACH_INVOICE_DOC', { shipmentId, invoiceId: 'x', s3Key: 'invoices/a.pdf' })).rejects.toThrow()
    await expect(asFinance({ shipmentId, invoiceId: 'x', s3Key: 'carrier-docs/evil.pdf' })).rejects.toThrow(/invoices/)
  })
})

// ── SET_LOAD_REFS ────────────────────────────────────────────────────────────

describe('SET_LOAD_REFS', () => {
  async function leg(): Promise<string> {
    const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { loads: Row[] }
    return String(bundle.loads[0].id)
  }

  it('sets the TMS # and PU # on the load', async () => {
    const loadId = await leg()
    await call('SET_LOAD_REFS', { loadId, tmsId: ' TMS-77 ', pickupNumber: 'PU-9' })
    expect(table(TABLES.load).get(loadId)).toMatchObject({ tmsId: 'TMS-77', pickupNumber: 'PU-9' })
  })

  it('a blank value falls back to the PRO, and an untouched one is left alone', async () => {
    const loadId = await leg()
    await call('SET_LOAD_REFS', { loadId, tmsId: 'TMS-1', pickupNumber: 'PU-1' })
    await call('SET_LOAD_REFS', { loadId, pickupNumber: '' })
    const row = table(TABLES.load).get(loadId)!
    expect(row.tmsId).toBe('TMS-1')
    expect(row.pickupNumber).toBe(row.aljexId)
  })

  it('refuses a call that changes nothing', async () => {
    const loadId = await leg()
    await expect(call('SET_LOAD_REFS', { loadId })).rejects.toThrow(/Nothing to change/)
  })

  it('writes the same numbers to the order references the Shipments page shows, and keeps the other references', async () => {
    const loadId = await leg()
    const orderId = String(table(TABLES.load).get(loadId)!.orderId)
    await call('SET_LOAD_REFS', { loadId, tmsId: 'CUST-5', pickupNumber: 'PICK-6' })
    const refs = table(TABLES.order).get(orderId)!.references as Row[]
    expect(refs.find((r) => r.code === 'PO')).toMatchObject({ value: 'CUST-5', level: 'ORDER' })
    expect(refs.find((r) => r.code === 'pickup')).toMatchObject({ value: 'PICK-6' })
    await call('SET_LOAD_REFS', { loadId, pickupNumber: '' })
    const after = table(TABLES.order).get(orderId)!.references as Row[]
    expect(after.some((r) => r.code === 'pickup')).toBe(false)
    expect(after.find((r) => r.code === 'PO')).toMatchObject({ value: 'CUST-5' })
  })
})

// ── SET_LOAD_PRO ─────────────────────────────────────────────────────────────

describe('SET_LOAD_PRO', () => {
  async function leg(): Promise<string> {
    const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { loads: Row[] }
    return String(bundle.loads[0].id)
  }

  function setPro(loadId: string, pro: string): Promise<Row> {
    return call('SET_LOAD_PRO', {
      loadId,
      pro,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
    })
  }

  it('claims the new PRO and leaves the old claim standing', async () => {
    const loadId = await leg()
    // The derived PRO the create claimed, normalized the way a claim id is.
    expect(table(TABLES.proClaim).get('S0000011')).toMatchObject({ loadId, origin: 'CREATE' })

    await setPro(loadId, '14 600')

    expect(table(TABLES.load).get(loadId)!.aljexId).toBe('14 600')
    expect(table(TABLES.proClaim).get('14600')).toMatchObject({ loadId, origin: 'SET_LOAD_PRO' })
    // Never released: the number this leg used to carry can never be handed out again.
    expect(table(TABLES.proClaim).get('S0000011')).toBeTruthy()
  })

  it('refuses a PRO somebody else already has', async () => {
    const first = await leg()
    const second = await leg()
    await setPro(first, '14600')

    await expect(setPro(second, 'PRO 14600')).rejects.toThrow(/PRO 14600 has already been issued/)
    expect(table(TABLES.proClaim).get('14600')!.loadId).toBe(first)
  })

  it('refuses a PRO nothing can be claimed under', async () => {
    const loadId = await leg()
    await expect(setPro(loadId, 'N/A')).rejects.toThrow(/is not a PRO number/)
  })
})

// ── Audit ────────────────────────────────────────────────────────────────────

describe('audit log', () => {
  it('records a row for a write action and none for a read', async () => {
    await call('CREATE_SHIPMENT', { customerId: 'cus-1' })
    const rows = [...table(TABLES.audit).values()]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ entityType: 'SHIPMENT', action: 'CREATE_SHIPMENT', user: 'dispatch@bcatcorp.com' })

    await call('CHECK_CREDIT', { customerId: 'cus-1', projectedCents: 0 })
    expect([...table(TABLES.audit).values()]).toHaveLength(1)
  })
})

// ── BACKFILL_SHIPMENT ────────────────────────────────────────────────────────

describe('BACKFILL_SHIPMENT', () => {
  function seedLegacyLoad(id: string, extra: Row = {}): Row {
    const load: Row = {
      id,
      aljexId: '14589',
      tmsId: '14589',
      pickupNumber: 'PU-1',
      customer: 'BATORY FOODS',
      customerId: 'cus-1',
      rate: 185_000,
      readyToInvoice: false,
      originCity: 'CHICAGO, IL',
      destinationCity: 'KANSAS CITY, MO',
      pickupAppt: '2026-02-10T13:00:00.000Z',
      deliveryAppt: '2026-02-11T13:00:00.000Z',
      stops: JSON.stringify([
        { ...PICKUP, appt: '2026-02-10T13:00:00.000Z', driverId: 'drv-1' },
        { ...DELIVERY, appt: '2026-02-11T13:00:00.000Z', driverId: 'drv-1' },
      ]),
      createdBy: 'legacy',
      updatedBy: 'legacy',
      createdAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
      ...extra,
    }
    table(TABLES.load).set(id, load)
    return load
  }

  beforeEach(() => {
    table(TABLES.driver).set('drv-1', { id: 'drv-1', name: 'Chad', type: 'owner_operator', active: true })
    table(TABLES.driver).set('drv-broker', { id: 'drv-broker', name: 'BROKER NEED TO COVER', type: 'broker', active: true })
  })

  it('refuses a non-admin', async () => {
    seedLegacyLoad('lod-legacy')
    await expect(call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'] })).rejects.toThrow(/requires owner or ADMIN/)
  })

  it('plans without writing by default', async () => {
    seedLegacyLoad('lod-legacy')
    const report = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'] }, ADMIN)) as {
      dryRun: boolean
      applied: number
      planned: Row[]
    }
    expect(report.dryRun).toBe(true)
    expect(report.applied).toBe(0)
    expect(report.planned[0]).toMatchObject({ number: '14589', loadStatus: 'BOOKED', assignmentType: 'OWN_ASSET' })
    expect(table(TABLES.shipment).size).toBe(0)
    expect(table(TABLES.load).get('lod-legacy')!.shipmentId).toBeUndefined()
  })

  it('writes the shipment, order, financials, linehaul line, carrier row and load patch', async () => {
    seedLegacyLoad('lod-legacy')
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)

    const shipment = [...table(TABLES.shipment).values()][0]
    expect(shipment).toMatchObject({
      number: '14589',
      source: 'BACKFILL',
      status: 'BOOKED',
      customerId: 'cus-1',
      originCity: 'CHICAGO, IL',
      pickupMonth: '2026-02',
    })
    const order = [...table(TABLES.order).values()][0]
    expect(order).toMatchObject({ revenueCents: 185_000, arStatus: 'DOCS_NEEDED', shipmentId: shipment.id })
    // The load's Customer Ref and pickup # become the order's references and are searchable (14934 had neither).
    expect(order.references).toEqual([
      { code: 'CUSTOMER_REF', label: 'Customer ref', value: '14589', level: 'ORDER', visibility: 'ALL' },
      { code: 'PICKUP_REF', label: 'Pickup #', value: 'PU-1', level: 'ORDER', visibility: 'ALL' },
    ])
    expect(shipment.searchKey).toContain('pu-1')
    expect([...table(TABLES.financials).values()][0]).toMatchObject({ revenueCents: 185_000, costCents: 0 })
    expect([...table(TABLES.charge).values()][0]).toMatchObject({ side: 'CUSTOMER', code: 'LINEHAUL', amountCents: 185_000 })
    expect([...table(TABLES.carrier).values()][0]).toMatchObject({ kind: 'OWN_ASSET', status: 'ACTIVE', driverId: 'drv-1' })

    const load = table(TABLES.load).get('lod-legacy')!
    expect(load).toMatchObject({
      shipmentId: shipment.id,
      orderId: order.id,
      leg: 1,
      loadNumber: '14589-1',
      status: 'BOOKED',
      statusSource: 'BACKFILL',
      assignmentType: 'OWN_ASSET',
    })
  })

  it('numbers a padded or labelled Aljex id by the bare trimmed PRO, never the raw string', async () => {
    seedLegacyLoad('lod-padded', { aljexId: '14334  ' })
    seedLegacyLoad('lod-label', { aljexId: 'Pro# 14045' })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-padded', 'lod-label'], dryRun: false }, ADMIN)
    const numbers = [...table(TABLES.shipment).values()].map((s) => s.number).sort()
    expect(numbers).toEqual(['14045', '14334'])
    expect(table(TABLES.load).get('lod-padded')!.loadNumber).toBe('14334-1')
    expect(String([...table(TABLES.shipment).values()].find((s) => s.number === '14334')!.searchKey)).toMatch(/^14334 /)
  })

  it('falls back to L<pro> only when another shipment already holds the bare PRO', async () => {
    table(TABLES.shipment).set('shp-other', { id: 'shp-other', number: '14589', status: 'OPEN' })
    seedLegacyLoad('lod-legacy')
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)
    expect(table(TABLES.shipment).get('shp-other')!.number).toBe('14589')
    const mine = [...table(TABLES.shipment).values()].find((s) => s.id !== 'shp-other')!
    expect(mine.number).toBe('L14589')
    expect(table(TABLES.load).get('lod-legacy')!.loadNumber).toBe('L14589-1')
  })

  it('keeps a not-yet-renumbered L<pro> shipment as it is when a refreshed load is relinked (identity is the load id, not the number)', async () => {
    seedLegacyLoad('lod-legacy')
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)
    const shipmentId = String(table(TABLES.load).get('lod-legacy')!.shipmentId)
    table(TABLES.shipment).set(shipmentId, { ...table(TABLES.shipment).get(shipmentId)!, number: 'L14589  ' })
    seedLegacyLoad('lod-legacy')
    const report = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)) as { applied: number }
    expect(report.applied).toBe(1)
    expect(table(TABLES.shipment).size).toBe(1)
    expect(table(TABLES.shipment).get(shipmentId)!.number).toBe('L14589  ')
  })

  it('re-running changes nothing', async () => {
    seedLegacyLoad('lod-legacy')
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)
    const first = JSON.stringify([...table(TABLES.shipment).values()])

    const again = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)) as {
      applied: number
      skipped: { loadId: string; reason: string }[]
    }
    expect(again.applied).toBe(0)
    expect(again.skipped).toEqual([{ loadId: 'lod-legacy', reason: 'ALREADY_LINKED' }])
    expect(table(TABLES.shipment).size).toBe(1)
    expect(JSON.stringify([...table(TABLES.shipment).values()])).toBe(first)
  })

  it('points a load whose link was erased back at its surviving shipment, without a second one', async () => {
    // A Load table refreshed from production: the freight is back as it was, the
    // shipmentId/orderId/customerId a previous run wrote are gone, the Shipment,
    // Order and own-asset leg it wrote are still there.
    seedLegacyLoad('lod-legacy')
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)
    const shipmentsBefore = JSON.stringify([...table(TABLES.shipment).values()])
    const ordersBefore = JSON.stringify([...table(TABLES.order).values()])
    const legsBefore = JSON.stringify([...table(TABLES.carrier).values()])
    const linked = table(TABLES.load).get('lod-legacy')!
    const { shipmentId, orderId, loadNumber, activeLoadCarrierId } = linked
    seedLegacyLoad('lod-legacy', { customerId: null, customer: 'SOME SHIPPER WE NEVER ADDED' })

    const plan = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'] }, ADMIN)) as {
      planned: { relink: boolean; skipped: string | null; customerId: string | null }[]
    }
    expect(plan.planned[0]).toMatchObject({ relink: true, skipped: null, customerId: 'cus-1' })

    const report = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-legacy'], dryRun: false }, ADMIN)) as {
      applied: number
      skipped: unknown[]
    }
    expect(report).toMatchObject({ applied: 1, skipped: [] })
    expect(table(TABLES.shipment).size).toBe(1)
    expect(JSON.stringify([...table(TABLES.shipment).values()])).toBe(shipmentsBefore)
    expect(JSON.stringify([...table(TABLES.order).values()])).toBe(ordersBefore)
    expect(JSON.stringify([...table(TABLES.carrier).values()])).toBe(legsBefore)
    expect(table(TABLES.load).get('lod-legacy')).toMatchObject({
      shipmentId, orderId, loadNumber, activeLoadCarrierId, assignmentType: 'OWN_ASSET',
    })
  })

  it('refuses to re-link a refreshed load onto a shipment somebody voided', async () => {
    // The void mirror is the only thing keeping voided freight off the calendar, out
    // of dispatch and out of the pay hooks. Re-linking would put it back there under
    // a shipment that has left the working set.
    seedLegacyLoad('lod-voided')
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-voided'], dryRun: false }, ADMIN)
    const shipmentId = String(table(TABLES.load).get('lod-voided')!.shipmentId)
    table(TABLES.shipment).set(shipmentId, {
      ...table(TABLES.shipment).get(shipmentId)!,
      voidedAt: '2026-03-01T00:00:00.000Z',
      voidedBy: 'ryne@bcatcorp.com',
      voidReason: 'Customer cancelled',
    })
    // The refresh: the freight is back, the link a previous run wrote is gone.
    seedLegacyLoad('lod-voided')

    const report = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-voided'], dryRun: false }, ADMIN)) as {
      applied: number
      skipped: { loadId: string; reason: string }[]
      planned: { skipped: string | null }[]
    }
    expect(report.planned[0].skipped).toBe('SHIPMENT_VOIDED')
    expect(report.applied).toBe(0)
    expect(table(TABLES.load).get('lod-voided')!.shipmentId).toBeUndefined()
  })

  it('leaves a broker pseudo-driver load needing cover, with no carrier row', async () => {
    seedLegacyLoad('lod-broker', {
      stops: JSON.stringify([
        { ...PICKUP, appt: '2026-02-10T13:00:00.000Z', driverId: 'drv-broker' },
        { ...DELIVERY, appt: '2026-02-11T13:00:00.000Z', driverId: 'drv-broker' },
      ]),
    })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-broker'], dryRun: false }, ADMIN)
    expect(table(TABLES.load).get('lod-broker')!.assignmentType).toBe('NEED_TO_COVER')
    expect(table(TABLES.load).get('lod-broker')!.activeLoadCarrierId).toBeNull()
    expect(table(TABLES.carrier).size).toBe(0)
  })

  it('derives the status from the stop clock, not from the appointments', async () => {
    seedLegacyLoad('lod-moving', {
      stops: JSON.stringify([
        { ...PICKUP, appt: '2026-02-10T13:00:00.000Z', driverId: 'drv-1', arrivedAt: '2026-02-10T13:10:00.000Z', departedAt: '2026-02-10T15:00:00.000Z' },
        { ...DELIVERY, appt: '2026-02-11T13:00:00.000Z', driverId: 'drv-1' },
      ]),
    })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-moving'], dryRun: false }, ADMIN)
    expect(table(TABLES.load).get('lod-moving')!.status).toBe('IN_TRANSIT')
    expect([...table(TABLES.shipment).values()][0].status).toBe('IN_TRANSIT')
  })

  it('reads a ready-to-invoice legacy load as delivered but never lets it reach AR', async () => {
    seedLegacyLoad('lod-ready', { readyToInvoice: true })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-ready'], dryRun: false }, ADMIN)
    expect(table(TABLES.load).get('lod-ready')!.status).toBe('DELIVERED')
    // The import is evidence the work was done; it is not the release gate.
    expect([...table(TABLES.order).values()][0].arStatus).toBe('DOCS_NEEDED')
  })

  it('marks a delivered load that nobody cleared as still needing docs', async () => {
    seedLegacyLoad('lod-delivered', {
      stops: JSON.stringify([
        { ...PICKUP, appt: '2026-02-10T13:00:00.000Z', driverId: 'drv-1', departedAt: '2026-02-10T15:00:00.000Z' },
        { ...DELIVERY, appt: '2026-02-11T13:00:00.000Z', driverId: 'drv-1', arrivedAt: '2026-02-11T13:05:00.000Z', departedAt: '2026-02-11T14:00:00.000Z' },
      ]),
    })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-delivered'], dryRun: false }, ADMIN)
    expect(table(TABLES.load).get('lod-delivered')!.status).toBe('DELIVERED')
    expect([...table(TABLES.order).values()][0].arStatus).toBe('DOCS_NEEDED')
  })

  it('sources an unassigned load and opens its shipment', async () => {
    seedLegacyLoad('lod-open', {
      stops: JSON.stringify([
        { ...PICKUP, appt: '2026-02-10T13:00:00.000Z', driverId: null },
        { ...DELIVERY, appt: '2026-02-11T13:00:00.000Z', driverId: null },
      ]),
    })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-open'], dryRun: false }, ADMIN)
    expect(table(TABLES.load).get('lod-open')!.status).toBe('SOURCING')
    expect([...table(TABLES.shipment).values()][0].status).toBe('OPEN')
  })

  it('writes zero financials and no charge line for a load with no rate', async () => {
    seedLegacyLoad('lod-norate', { rate: null })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-norate'], dryRun: false }, ADMIN)
    expect([...table(TABLES.financials).values()][0]).toMatchObject({ revenueCents: 0, marginBps: 0 })
    expect(table(TABLES.charge).size).toBe(0)
  })

  it('reports load ids that are not there instead of failing the batch', async () => {
    seedLegacyLoad('lod-legacy')
    const report = (await call(
      'BACKFILL_SHIPMENT',
      { loadIds: ['lod-legacy', 'lod-gone'], dryRun: false },
      ADMIN,
    )) as { applied: number; missing: string[] }
    expect(report.applied).toBe(1)
    expect(report.missing).toEqual(['lod-gone'])
  })

  it('matches a legacy load with no customerId to the customer by name', async () => {
    seedCustomer({ id: 'cus-midwest', name: 'Midwest Grocers, Inc.' })
    seedLegacyLoad('lod-byname', { customerId: null, customer: 'MIDWEST GROCERS' })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-byname'], dryRun: false }, ADMIN)
    expect([...table(TABLES.shipment).values()][0].customerId).toBe('cus-midwest')
    expect([...table(TABLES.order).values()][0].customerId).toBe('cus-midwest')
  })

  it('matches on an alias as well as on the name', async () => {
    seedCustomer({ id: 'cus-midwest', name: 'Midwest Grocers', aliases: ['Midwest Ingredients LLC'] })
    seedLegacyLoad('lod-alias', { customerId: null, customer: 'MIDWEST INGREDIENTS' })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-alias'], dryRun: false }, ADMIN)
    expect([...table(TABLES.shipment).values()][0].customerId).toBe('cus-midwest')
  })

  it('writes an unresolved shipment for a load whose customer matches nobody', async () => {
    seedCustomer({ id: 'cus-midwest', name: 'Midwest Grocers' })
    seedLegacyLoad('lod-nocust', { customerId: null, customer: 'SOME SHIPPER WE NEVER ADDED' })
    const report = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-nocust'], dryRun: false }, ADMIN)) as {
      applied: number
      skipped: { loadId: string; reason: string }[]
    }

    expect(report.applied).toBe(1)
    expect(report.skipped).toEqual([])
    const shipment = [...table(TABLES.shipment).values()][0]
    // The typed text is kept verbatim and no customer key is written at all: the
    // freight is real, the customer record is simply not known yet.
    expect(shipment.customerName).toBe('SOME SHIPPER WE NEVER ADDED')
    expect('customerId' in shipment).toBe(false)
    expect('customerId' in [...table(TABLES.order).values()][0]).toBe(false)
    expect(table(TABLES.load).get('lod-nocust')!.shipmentId).toBe(shipment.id)
    // Nothing was invented to fill the gap.
    expect([...table(TABLES.customer).keys()].sort()).toEqual(['cus-1', 'cus-midwest'])
  })

  it('writes neither candidate when two customers answer to the same name', async () => {
    seedCustomer({ id: 'cus-a', name: 'Midwest Grocers' })
    seedCustomer({ id: 'cus-b', name: 'Midwest Grocers LLC' })
    seedLegacyLoad('lod-ambig', { customerId: null, customer: 'MIDWEST GROCERS' })
    const report = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-ambig'], dryRun: false }, ADMIN)) as {
      applied: number
    }

    expect(report.applied).toBe(1)
    const shipment = [...table(TABLES.shipment).values()][0]
    // Guessing either one would hang one customer's revenue on the other's ledger.
    expect('customerId' in shipment).toBe(false)
    expect(shipment.customerName).toBe('MIDWEST GROCERS')
  })

  it('leaves a load unresolved when its only match is archived', async () => {
    seedCustomer({ id: 'cus-dead', name: 'Midwest Grocers', status: 'ARCHIVED' })
    seedLegacyLoad('lod-archived', { customerId: null, customer: 'MIDWEST GROCERS' })
    const report = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-archived'], dryRun: false }, ADMIN)) as {
      applied: number
    }

    expect(report.applied).toBe(1)
    expect('customerId' in [...table(TABLES.shipment).values()][0]).toBe(false)
  })

  it('claims the backfilled load\'s own PRO, tolerating the claim it already holds', async () => {
    seedLegacyLoad('lod-claimed')
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-claimed'], dryRun: false }, ADMIN)
    expect(table(TABLES.proClaim).get('14589')).toMatchObject({ loadId: 'lod-claimed', origin: 'BACKFILL' })

    // The refresh case: the link on the load is gone, the claim this very load made
    // is still there, and re-running must not trip over its own claim.
    seedLegacyLoad('lod-claimed')
    const again = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-claimed'], dryRun: false }, ADMIN)) as {
      applied: number
      skipped: { loadId: string; reason: string }[]
    }
    expect(again).toMatchObject({ applied: 1, skipped: [] })
  })

  it('skips a load whose PRO another load already holds', async () => {
    seedLegacyLoad('lod-first')
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-first'], dryRun: false }, ADMIN)
    // Two Aljex rows under one number: the claim is what catches it, and an import
    // does not get to paper over it.
    seedLegacyLoad('lod-twin')

    const report = (await call('BACKFILL_SHIPMENT', { loadIds: ['lod-twin'], dryRun: false }, ADMIN)) as {
      applied: number
      skipped: { loadId: string; reason: string }[]
    }
    expect(report.applied).toBe(0)
    expect(report.skipped).toEqual([{ loadId: 'lod-twin', reason: 'PRO_CLAIMED_BY_OTHER_LOAD' }])
    expect(table(TABLES.load).get('lod-twin')!.shipmentId).toBeUndefined()
  })

  it('omits the appointment keys entirely for an undated load', async () => {
    seedLegacyLoad('lod-undated', {
      pickupAppt: '',
      deliveryAppt: '',
      stops: JSON.stringify([
        { ...PICKUP, appt: '', driverId: 'drv-1' },
        { ...DELIVERY, appt: '', driverId: 'drv-1' },
      ]),
    })
    await call('BACKFILL_SHIPMENT', { loadIds: ['lod-undated'], dryRun: false }, ADMIN)

    const shipment = [...table(TABLES.shipment).values()][0]
    expect('pickupAppt' in shipment).toBe(false)
    expect('deliveryAppt' in shipment).toBe(false)
    expect('pickupMonth' in shipment).toBe(false)
    expect('pickupAppt' in [...table(TABLES.order).values()][0]).toBe(false)
    expect(table(TABLES.load).get('lod-undated')!.shipmentId).toBe(shipment.id)
  })

  it('refuses a batch bigger than the cap', async () => {
    await expect(
      call('BACKFILL_SHIPMENT', { loadIds: new Array(51).fill('lod-legacy') }, ADMIN),
    ).rejects.toThrow(/at most 50/)
  })
})

// ── Quotes, offers and lane history (step H) ─────────────────────────────────

const QUOTER = {
  sub: 'sub-quote',
  username: 'quoter',
  claims: { email: 'quotes@bcatcorp.com', 'cognito:groups': ['page-quotes'] },
}

/** One priced customer line: $2,500 of line haul, which is the quote's whole number. */
const QUOTE_LINES = [{ side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 250_000, count: 1 }]

function quoteRow(id: string): Row {
  return table(TABLES.quote).get(id)!
}

function quotesOf(): Row[] {
  return [...table(TABLES.quote).values()]
}

async function newQuote(input: Row = {}, identity: unknown = QUOTER): Promise<Row> {
  const saved = (await call('SAVE_QUOTE', {
    customerId: 'cus-1',
    contactEmail: 'traffic@batory.test',
    stops: [PICKUP, DELIVERY],
    equipmentType: "53' VAN",
    mode: 'FTL',
    lines: QUOTE_LINES,
    ...input,
  }, identity)) as { quote: Row }
  return saved.quote
}

/** Save and send, which is the only way a quote ever gets a link. */
async function sentQuote(input: Row = {}, identity: unknown = QUOTER): Promise<Row> {
  const quote = await newQuote(input, identity)
  const sent = (await call('SEND_QUOTE', {
    quoteId: quote.id,
    expectedVersion: quote.version,
    to: ['traffic@batory.test'],
  }, identity)) as { quote: Row }
  return sent.quote
}

/** A carrier with its authority, its insurance and its paperwork: no findings at all. */
function seedBookableCarrier(id = 'car-1', extra: Row = {}): void {
  table(TABLES.carrierDirectory).set(id, {
    id,
    __typename: 'Carrier',
    name: id === 'car-1' ? 'SWIFT TRANSPORTATION' : 'KNIGHT REFRIGERATED',
    type: 'TL',
    status: 'ACTIVE',
    authorityStatus: 'ACTIVE',
    mcNumber: '123456',
    dispatcherEmail: `dispatch@${id}.test`,
    paymentTermsDays: 30,
    insurancePolicies: [
      { id: 'ins-1', type: 'AUTO_LIABILITY', limitCents: 100_000_00, expiresAt: '2030-01-01T00:00:00.000Z' },
      { id: 'ins-2', type: 'CARGO', limitCents: 100_000_00, expiresAt: '2030-01-01T00:00:00.000Z' },
    ],
    createdBy: 'admin@bcatcorp.com',
    updatedBy: 'admin@bcatcorp.com',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  })
  for (const type of ['COI_CARGO', 'COI_AUTO', 'W9', 'CARRIER_AGREEMENT']) {
    table(TABLES.carrierDoc).set(`cdoc-${id}-${type}`, {
      id: `cdoc-${id}-${type}`,
      __typename: 'CarrierDocument',
      carrierId: id,
      type,
      name: `${type}.pdf`,
      s3Key: `carrier-docs/${id}/${type}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 1024,
      source: 'UPLOAD',
      uploadedBy: 'admin@bcatcorp.com',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  }
}

/** A submitted shipment with one sourcing leg — what an offer request is about. */
async function sourcingLoad(): Promise<{ shipmentId: string; loadId: string; orderId: string }> {
  const ids = await createDraft()
  await saveForm(ids.shipmentId)
  await call('SUBMIT_ORDER', {
    shipmentId: ids.shipmentId,
    expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
    order: { equipmentType: "53' VAN" },
    stops: [PICKUP, DELIVERY],
  })
  return ids
}

describe('SAVE_QUOTE', () => {
  it('keys the lane through the org postal-code aliases (Step J)', async () => {
    // One facility, two names: the dock at 60632 is filed by one system as Chicago and
    // by another as Bedford Park, which splits its lane history in two. The alias the
    // admin entered decides, and it decides on the way in — stored samples never move.
    seedSettings({ postalCodeAliases: [{ zip: '60632', city: 'Bedford Park', state: 'IL' }] })
    const aliased = await newQuote({
      stops: [{ ...PICKUP, address: { zip: '60632' } }, DELIVERY],
    })
    expect(aliased.laneKey).toBe('BEDFORD PARK|IL>KANSAS CITY|MO')

    // A ZIP nobody aliased is still keyed from the typed city.
    const plain = await newQuote({
      stops: [{ ...PICKUP, address: { zip: '60601' } }, DELIVERY],
    })
    expect(plain.laneKey).toBe('CHICAGO|IL>KANSAS CITY|MO')
  })

  it('mints the number once on create and the next one on the next quote', async () => {
    const first = await newQuote()
    expect(first.id).toBe('Q000001')
    expect(first).toMatchObject({
      side: 'SELL',
      status: 'DRAFT',
      quoteOpen: 'OPEN',
      amountCents: 250_000,
      rounds: 0,
      version: 1,
      laneKey: 'CHICAGO|IL>KANSAS CITY|MO',
    })
    // The composite open-board index needs both keys, so an unsent quote carries a
    // clock that never strikes rather than none at all.
    expect(first.expiresAt).toBe('9999-12-31T23:59:59.999Z')
    expect(first.linkToken).toBeUndefined()

    // An edit is the same row, the same number and no visit to the counter.
    await call('SAVE_QUOTE', { quoteId: 'Q000001', expectedVersion: 1, miles: 510 }, QUOTER)
    expect(quotesOf()).toHaveLength(1)
    expect(quoteRow('Q000001')).toMatchObject({ miles: 510, version: 2 })
    expect(table(TABLES.settings).get('default')!.nextQuoteNumber).toBe(1)

    expect((await newQuote()).id).toBe('Q000002')
  })

  it('lands an intake at REQUESTED instead of DRAFT', async () => {
    expect((await newQuote({ intake: true })).status).toBe('REQUESTED')
  })

  it('keeps the run a person applied, and an edit that does not name one leaves it alone', async () => {
    // Step K. The back-reference is how a quote points at the proposal it came from;
    // an ordinary edit must not quietly erase it.
    const created = await newQuote({ workflowRunId: 'wf:QUOTE:abc123' })
    expect(created.workflowRunId).toBe('wf:QUOTE:abc123')

    await call('SAVE_QUOTE', { quoteId: String(created.id), expectedVersion: 1, miles: 510 }, QUOTER)
    expect(quoteRow(String(created.id)).workflowRunId).toBe('wf:QUOTE:abc123')
  })

  it('carries no customerId at all on a quote nobody has named a customer for', async () => {
    // An intake off the e-mail agent or a prospect somebody is pricing blind: a
    // supported quote, and `customerId` is a GSI hash key, so it is absent rather
    // than NULL — on the create, on the edit after it and on a duplicate of it.
    const intake = (await call('SAVE_QUOTE', {
      intake: true,
      contactEmail: 'traffic@prospect.test',
      stops: [PICKUP, DELIVERY],
      lines: QUOTE_LINES,
    }, QUOTER)) as { quote: Row }
    expect(intake.quote.status).toBe('REQUESTED')
    expect(intake.quote.customerId).toBeUndefined()
    expect(quoteRow('Q000001').customerId).toBeUndefined()

    await call('SAVE_QUOTE', { quoteId: 'Q000001', expectedVersion: 1, miles: 510 }, QUOTER)
    expect(quoteRow('Q000001')).toMatchObject({ miles: 510, version: 2 })
    expect(quoteRow('Q000001').customerId).toBeUndefined()

    const copied = (await call('DUPLICATE_QUOTE', { quoteId: 'Q000001' }, QUOTER)) as { quotes: Row[] }
    expect(copied.quotes[0].customerId).toBeUndefined()
    expect(quoteRow(String(copied.quotes[0].id)).customerId).toBeUndefined()
  })

  it('refuses an edit once the number has gone out', async () => {
    const quote = await sentQuote()
    await expect(
      call('SAVE_QUOTE', { quoteId: quote.id, expectedVersion: quote.version, miles: 10 }, QUOTER),
    ).rejects.toThrow(/QUOTED quote can no longer be edited/)
  })

  it('refuses an edit against a stale version', async () => {
    const quote = await newQuote()
    await expect(
      call('SAVE_QUOTE', { quoteId: quote.id, expectedVersion: 9, miles: 10 }, QUOTER),
    ).rejects.toThrow(/changed by someone else/)
  })
})

describe('SEND_QUOTE', () => {
  it('writes QUOTED, the token, the clock and the lead stage in one go', async () => {
    seedCustomer({ status: 'NEW' })
    const quote = await newQuote()
    const before = Date.now()
    const result = (await call('SEND_QUOTE', {
      quoteId: quote.id,
      expectedVersion: quote.version,
      to: ['traffic@batory.test'],
    }, QUOTER)) as { quote: Row; link: string; sent: boolean; subject: string; body: string }

    const row = quoteRow(String(quote.id))
    expect(row.status).toBe('QUOTED')
    expect(String(row.linkToken)).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(row.linkVersion).toBe(1)
    expect(row.sendCount).toBe(1)
    expect(row.sentTo).toBe('traffic@batory.test')
    // The customer's own hours are unset, so the org's 24 apply.
    const hours = (Date.parse(String(row.expiresAt)) - before) / 3_600_000
    expect(hours).toBeGreaterThan(23.9)
    expect(hours).toBeLessThan(24.1)

    expect(result.sent).toBe(true)
    expect(result.link).toBe(`https://portal.test/quote/${String(row.linkToken)}`)
    expect(result.body).toContain(result.link)
    expect(row.lastSendStatus).toBe('SENT')
    // A lead that has been quoted is no longer merely contacted.
    expect(table(TABLES.customer).get('cus-1')!.status).toBe('QUOTED')
  })

  it('keeps the token and reports the failure when SES refuses', async () => {
    sesSend.mockRejectedValueOnce(new Error('AccessDenied'))
    const quote = await newQuote()
    const result = (await call('SEND_QUOTE', {
      quoteId: quote.id,
      expectedVersion: quote.version,
      to: ['traffic@batory.test'],
    }, QUOTER)) as { sent: boolean; link: string }

    expect(result.sent).toBe(false)
    expect(result.link).toContain('/quote/')
    const row = quoteRow(String(quote.id))
    expect(row.status).toBe('QUOTED')
    expect(row.linkToken).toBeTruthy()
    expect(row.lastSendStatus).toBe('NOT_SENT')
  })

  it('leaves the lead stage alone once the customer is active', async () => {
    const quote = await sentQuote()
    expect(quoteRow(String(quote.id)).status).toBe('QUOTED')
    expect(table(TABLES.customer).get('cus-1')!.status).toBe('ACTIVE')
  })

  it('keeps the buy target an operator typed through the send and the counter', async () => {
    // The customer's 2,000 bps default would price the target at $2,000; the
    // operator decided $1,900 is what this one may be bought for, and a re-price
    // of what we sell has no opinion about that.
    const quote = await newQuote({ targetBuyCents: 190_000, topSpendCents: 205_000 })
    expect(quote).toMatchObject({ targetBuyCents: 190_000, topSpendCents: 205_000 })

    await call('SEND_QUOTE', {
      quoteId: quote.id, expectedVersion: quote.version, to: ['traffic@batory.test'],
    }, QUOTER)
    expect(quoteRow(String(quote.id))).toMatchObject({ targetBuyCents: 190_000, topSpendCents: 205_000 })

    // Their counter, then ours: the override survives that re-price too.
    table(TABLES.quote).set(String(quote.id), {
      ...quoteRow(String(quote.id)), status: 'RECEIVED_COUNTER', counterCents: 230_000, counterBy: 'THEM',
    })
    await call('COUNTER_QUOTE', { quoteId: quote.id, amountCents: 245_000 }, QUOTER)
    expect(quoteRow(String(quote.id))).toMatchObject({ targetBuyCents: 190_000, topSpendCents: 205_000 })
  })

  it('refuses to send a quote that has already been won', async () => {
    const quote = await sentQuote()
    await call('CONVERT_QUOTE', { quoteId: quote.id, expectedVersion: quoteRow(String(quote.id)).version }, QUOTER)
    await expect(
      call('SEND_QUOTE', { quoteId: quote.id, to: ['traffic@batory.test'] }, QUOTER),
    ).rejects.toThrow(/WON quote cannot be sent/)
  })

  it('refuses a below-floor send for a rep and allows it for an admin who acknowledges', async () => {
    // $2,500 sold against a $2,400 buy is 400 bps, under the 1,500 bps floor.
    const belowFloor = [
      ...QUOTE_LINES,
      { side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 240_000, count: 1 },
    ]
    const quote = await newQuote({ lines: belowFloor })
    const send = (identity: unknown, acknowledgeWarnings?: string[]): Promise<Row> =>
      call('SEND_QUOTE', {
        quoteId: quote.id,
        to: ['traffic@batory.test'],
        ...(acknowledgeWarnings ? { acknowledgeWarnings } : {}),
      }, identity)

    await expect(send(QUOTER)).rejects.toThrow(/Acknowledge these before sending/)
    // Ticking a finding nobody but an admin may overrule does not make it theirs.
    await expect(send(QUOTER, ['BELOW_MARGIN_FLOOR'])).rejects.toThrow(/Only an admin can send/)
    expect(quoteRow(String(quote.id)).status).toBe('DRAFT')

    await send(ADMIN, ['BELOW_MARGIN_FLOOR'])
    const row = quoteRow(String(quote.id))
    expect(row.status).toBe('QUOTED')
    expect(row.pricingWarnings).toEqual(['BELOW_MARGIN_FLOOR'])
  })
})

describe('COUNTER_QUOTE and ACCEPT_COUNTER', () => {
  /** What the public `respond` leaves behind: their number, and no token. */
  function theyCountered(id: string, counterCents: number): void {
    const row = quoteRow(id)
    delete row.linkToken
    table(TABLES.quote).set(id, {
      ...row,
      status: 'RECEIVED_COUNTER',
      counterCents,
      counterBy: 'THEM',
      response: 'COUNTERED',
    })
  }

  it('rotates the token and counts the round', async () => {
    const quote = await sentQuote()
    const firstToken = String(quoteRow(String(quote.id)).linkToken)
    theyCountered(String(quote.id), 230_000)

    await call('COUNTER_QUOTE', {
      quoteId: quote.id,
      amountCents: 245_000,
      to: ['traffic@batory.test'],
    }, QUOTER)

    const row = quoteRow(String(quote.id))
    expect(row.status).toBe('SENT_COUNTER')
    expect(row.amountCents).toBe(245_000)
    expect(row.rounds).toBe(1)
    expect(row.linkVersion).toBe(2)
    expect(String(row.linkToken)).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(row.linkToken).not.toBe(firstToken)
  })

  it('refuses to counter a quote nobody has answered', async () => {
    const quote = await sentQuote()
    await expect(
      call('COUNTER_QUOTE', { quoteId: quote.id, amountCents: 245_000 }, QUOTER),
    ).rejects.toThrow(/has nothing to counter/)
  })

  it('refuses to accept a carrier\'s counter, which is money we pay', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const logged = (await call('LOG_OFFER', { loadId, carrierId: 'car-1', amountCents: 190_000 })) as { quote: Row }
    const quoteId = String(logged.quote.id)
    table(TABLES.quote).set(quoteId, {
      ...quoteRow(quoteId), status: 'RECEIVED_COUNTER', counterCents: 182_500, counterBy: 'THEM',
    })

    await expect(
      call('ACCEPT_COUNTER', { quoteId }, QUOTER),
    ).rejects.toThrow(/Use ACCEPT_OFFER to book a carrier counter/)
    // No invented CUSTOMER line, and the offer is still the carrier's to answer.
    expect(quoteRow(quoteId)).toMatchObject({ status: 'RECEIVED_COUNTER', amountCents: 190_000 })
  })

  it('absorbs their number into the line haul so the lines still sum to it', async () => {
    const withFuel = [
      ...QUOTE_LINES,
      { side: 'CUSTOMER', code: 'FSC', calculatedBy: 'PERCENT', rateCents: 1_500, count: 1 },
    ]
    const quote = await sentQuote({ lines: withFuel })
    expect(quoteRow(String(quote.id)).amountCents).toBe(287_500)
    theyCountered(String(quote.id), 230_000)

    await call('ACCEPT_COUNTER', { quoteId: quote.id }, QUOTER)

    const row = quoteRow(String(quote.id))
    expect(row.status).toBe('RECEIVED_REPLY')
    expect(row.acceptedVia).toBe('EMAIL')
    expect(row.amountCents).toBe(230_000)
    expect(row.linkToken).toBeUndefined()
    // Only the line haul moved; the fuel line still rides on it at 15%.
    const lines = row.lines as { code: string; rateCents: number }[]
    const linehaul = lines.find((line) => line.code === 'LINEHAUL')!.rateCents
    expect(lines.find((line) => line.code === 'FSC')!.rateCents).toBe(1_500)
    expect(linehaul + Math.round((linehaul * 1_500) / 10_000)).toBe(230_000)
  })
})

describe('quote rungs that close and reopen', () => {
  it('marks a quote lost and takes it off the open board', async () => {
    const quote = await sentQuote()
    await call('MARK_QUOTE_LOST', { quoteId: quote.id, reason: 'TOO_HIGH', note: 'Beat by $200' }, QUOTER)

    const row = quoteRow(String(quote.id))
    expect(row).toMatchObject({ status: 'LOST', lostReason: 'TOO_HIGH', lostNote: 'Beat by $200' })
    expect(row.quoteOpen).toBeUndefined()
    expect(row.linkToken).toBeUndefined()
  })

  it('marks a quote won by hand: closed and stamped, link dead, second close refused', async () => {
    const quote = await sentQuote()
    await call('MARK_QUOTE_WON', { quoteId: quote.id, note: 'Booked by phone' }, QUOTER)

    const row = quoteRow(String(quote.id))
    expect(row).toMatchObject({ status: 'WON', lostReason: null, lostNote: 'Booked by phone' })
    expect(row.wonAt).toBe(row.closedAt)
    expect(row.quoteOpen).toBeUndefined()
    expect(row.linkToken).toBeUndefined()
    await expect(call('MARK_QUOTE_WON', { quoteId: quote.id }, QUOTER)).rejects.toThrow(/already WON/)
  })

  it('restores a lost quote to QUOTED without resurrecting its link', async () => {
    const quote = await sentQuote()
    const token = quoteRow(String(quote.id)).linkToken
    await call('MARK_QUOTE_LOST', { quoteId: quote.id, reason: 'TOO_SLOW' }, QUOTER)
    await call('RESTORE_QUOTE', { quoteId: quote.id }, QUOTER)

    const row = quoteRow(String(quote.id))
    expect(row).toMatchObject({ status: 'QUOTED', quoteOpen: 'OPEN', lostReason: null })
    expect(row.linkToken).toBeUndefined()
    expect(row.linkToken).not.toBe(token)
    expect(row.expiresAt).toBe('9999-12-31T23:59:59.999Z')
  })

  it('refuses to close a quote twice', async () => {
    const quote = await newQuote()
    await call('CANCEL_QUOTE', { quoteId: quote.id }, QUOTER)
    await expect(call('CANCEL_QUOTE', { quoteId: quote.id }, QUOTER)).rejects.toThrow(/already CANCELED/)
  })
})

describe('SWEEP_EXPIRED_QUOTES', () => {
  it('expires only the lapsed sent quotes, and says so once', async () => {
    const lapsed = await sentQuote()
    const draft = await newQuote()
    const live = await sentQuote()
    table(TABLES.quote).set(String(lapsed.id), {
      ...quoteRow(String(lapsed.id)),
      expiresAt: '2020-01-01T00:00:00.000Z',
    })

    expect(await call('SWEEP_EXPIRED_QUOTES', {}, QUOTER)).toEqual({ expired: 1 })
    const row = quoteRow(String(lapsed.id))
    expect(row).toMatchObject({ status: 'LOST', lostReason: 'EXPIRED' })
    expect(row.quoteOpen).toBeUndefined()
    expect(row.linkToken).toBeUndefined()
    // A draft's never-striking clock is not a lapsed one, and a live quote is live.
    expect(quoteRow(String(draft.id)).status).toBe('DRAFT')
    expect(quoteRow(String(live.id)).status).toBe('QUOTED')

    // Idempotent: the second sweep finds nothing left to close.
    expect(await call('SWEEP_EXPIRED_QUOTES', {}, QUOTER)).toEqual({ expired: 0 })
  })

  it('loses the race to a customer who answered, rather than overwriting them', async () => {
    const quote = await sentQuote()
    table(TABLES.quote).set(String(quote.id), {
      ...quoteRow(String(quote.id)),
      expiresAt: '2020-01-01T00:00:00.000Z',
    })
    // The public `respond` lands in the window between the sweep's Query and its
    // write, which is exactly what the update's condition exists for: the sweep's
    // own in-memory filter has already decided this row is expirable.
    send.mockImplementation(async (cmd: MockCommand) => {
      const result = runCommand(cmd)
      if (cmd.__type === 'Query' && String(cmd.input.TableName) === TABLES.quote) {
        table(TABLES.quote).set(String(quote.id), {
          ...quoteRow(String(quote.id)),
          status: 'RECEIVED_REPLY',
          response: 'ACCEPTED',
        })
      }
      return result
    })

    expect(await call('SWEEP_EXPIRED_QUOTES', {}, QUOTER)).toEqual({ expired: 0 })
    const row = quoteRow(String(quote.id))
    expect(row).toMatchObject({ status: 'RECEIVED_REPLY', response: 'ACCEPTED' })
    expect(row.lostReason).toBeUndefined()
  })
})

describe('DUPLICATE_QUOTE', () => {
  it('copies the freight without the conversation and scores the exposure', async () => {
    const quote = await sentQuote()
    const result = (await call('DUPLICATE_QUOTE', {
      quoteId: quote.id,
      count: 2,
      pickupAppts: ['2026-04-06T13:00:00.000Z'],
    }, QUOTER)) as { quotes: Row[]; exposure: { projectedCents: number; creditLimitCents: number; overLimit: boolean } }

    expect(result.quotes.map((q) => q.id)).toEqual(['Q000002', 'Q000003'])
    for (const copy of result.quotes) {
      expect(copy).toMatchObject({ status: 'DRAFT', quoteOpen: 'OPEN', duplicatedFromId: quote.id, rounds: 0 })
      expect(copy.linkToken).toBeUndefined()
    }
    expect(result.quotes[0].pickupAppt).toBe('2026-04-06T13:00:00.000Z')
    // Three open sell quotes at $2,500 against a $10,000 limit: a warning, not a block.
    expect(result.exposure).toEqual({ projectedCents: 750_000, creditLimitCents: 1_000_000, overLimit: false })
  })
})

describe('CONVERT_QUOTE', () => {
  it('builds the shipment, stamps the order and wins the quote', async () => {
    const sibling = await newQuote({ groupId: 'grp-1' })
    const quote = await sentQuote({ groupId: 'grp-1' })
    const result = (await call('CONVERT_QUOTE', {
      quoteId: quote.id,
      expectedVersion: quoteRow(String(quote.id)).version,
      acceptedVia: 'PHONE',
    }, QUOTER)) as { quote: Row; bundle: { shipment: Row; orders: Row[]; loads: Row[]; charges: Row[] } }

    expect(result.bundle.shipment.status).toBe('OPEN')
    expect(result.bundle.loads).toHaveLength(1)
    expect(result.bundle.orders[0]).toMatchObject({
      quoteId: quote.id,
      quoteNumber: quote.id,
      quoteAmountCents: 250_000,
      revenueCents: 250_000,
      rateType: 'SPOT',
    })

    const row = quoteRow(String(quote.id))
    expect(row).toMatchObject({ status: 'WON', shipmentId: result.bundle.shipment.id, acceptedVia: 'PHONE' })
    expect(row.wonAt).toBeTruthy()
    expect(row.quoteOpen).toBeUndefined()
    expect(row.linkToken).toBeUndefined()
    // The rest of the round goes down with it: priced, so LOST rather than canceled.
    const other = quoteRow(String(sibling.id))
    expect(other.status).toBe('LOST')
    expect(other.quoteOpen).toBeUndefined()
  })

  it('stamps the order with the shipment type its quote mode maps to', async () => {
    const quote = await sentQuote({ mode: 'PTL' })
    const result = (await call('CONVERT_QUOTE', {
      quoteId: quote.id,
      expectedVersion: quoteRow(String(quote.id)).version,
    }, QUOTER)) as { bundle: { orders: Row[] } }
    const sr = result.bundle.orders[0].specialRequirements as { form?: { shipmentType?: string } } | string
    const form = (typeof sr === 'string' ? JSON.parse(sr) : sr).form
    expect(form?.shipmentType).toBe('PARTIAL')
    expect(result.bundle.orders[0].mode).toBe('PTL')
  })

  it('files the order and the leg under the division and rep the dialog chose', async () => {
    // `Division` is keyed by `key`, which is what a load's `divisionKey` points at.
    table(TABLES.division).set('IVAN_CARTAGE', {
      key: 'IVAN_CARTAGE', name: 'Ivan Cartage', active: true,
    })
    seedCustomer({ defaultDivisionKey: 'BCAT_LOGISTICS' })
    const quote = await sentQuote()

    const result = (await call('CONVERT_QUOTE', {
      quoteId: quote.id,
      expectedVersion: quoteRow(String(quote.id)).version,
      divisionKey: 'IVAN_CARTAGE',
      customerRepId: 'rep-amanda',
    }, QUOTER)) as { bundle: { orders: Row[]; loads: Row[] } }

    expect(result.bundle.orders[0].customerRepId).toBe('rep-amanda')
    // Not the customer's default, which is what the shipment was created with.
    expect(result.bundle.loads[0].divisionKey).toBe('IVAN_CARTAGE')

    const events = quoteRow(String(quote.id)).events as { kind: string; note?: string | null }[]
    const won = events[events.length - 1]
    expect(won).toMatchObject({ kind: 'WON' })
    expect(String(won.note)).toContain('IVAN_CARTAGE')
    expect(String(won.note)).toContain('rep-amanda')
  })

  it('refuses a division key that is not on the table', async () => {
    const quote = await sentQuote()

    await expect(
      call('CONVERT_QUOTE', { quoteId: quote.id, divisionKey: 'NO_SUCH_DIVISION' }, QUOTER),
    ).rejects.toThrow(/Unknown division: NO_SUCH_DIVISION/)
    // Refused before anything was written: no shipment, and the quote is where it was.
    expect(quoteRow(String(quote.id)).status).toBe('QUOTED')
    expect([...table(TABLES.shipment).values()]).toHaveLength(0)
  })

  it('blocks on credit and leaves the quote where it was', async () => {
    const quote = await sentQuote()
    seedCustomer({ creditHoldFlag: true })

    await expect(call('CONVERT_QUOTE', { quoteId: quote.id }, QUOTER)).rejects.toThrow(/credit hold/)
    expect(quoteRow(String(quote.id)).status).toBe('QUOTED')
    expect([...table(TABLES.shipment).values()]).toHaveLength(0)
  })

  it('refuses when the shipment no longer prices to the quoted number', async () => {
    const quote = await sentQuote()
    // What a charge code re-rated behind the quote's back looks like from here.
    table(TABLES.quote).set(String(quote.id), { ...quoteRow(String(quote.id)), amountCents: 300_000 })

    await expect(call('CONVERT_QUOTE', { quoteId: quote.id }, QUOTER)).rejects.toThrow(/re-price the quote first/)
    expect(quoteRow(String(quote.id)).status).toBe('QUOTED')
    // The half-made shipment keeps its PRO and is voided with the reason.
    const rolled = [...table(TABLES.shipment).values()]
    expect(rolled).toHaveLength(1)
    expect(rolled[0].voidedAt).toBeTruthy()
    expect(String(rolled[0].voidReason)).toMatch(/Quote conversion failed/)
    expect(rolled[0].number).toBe('S000001')
  })

  it('voids the half-made shipment and leaves the quote untouched when the leg cannot be created', async () => {
    const quote = await sentQuote()
    loadCreate.mockResolvedValueOnce({ data: null, errors: [{ message: 'Load create refused' }] })

    await expect(call('CONVERT_QUOTE', { quoteId: quote.id }, QUOTER)).rejects.toThrow(/Load create/)
    expect(quoteRow(String(quote.id))).toMatchObject({ status: 'QUOTED', quoteOpen: 'OPEN', version: 2 })
    // Step R: the PRO the draft took is never handed out again, so the shipment and
    // the order under it stay — voided, with the reason the leg could not be made.
    const rolled = [...table(TABLES.shipment).values()]
    expect(rolled).toHaveLength(1)
    expect(rolled[0].voidedAt).toBeTruthy()
    expect(String(rolled[0].voidReason)).toMatch(/Load create failed/)
    expect([...table(TABLES.order).values()]).toHaveLength(1)
    // The money the draft carried does come off: charges are not a record of events.
    expect([...table(TABLES.charge).values()]).toHaveLength(0)
  })

  it('refuses an expired quote', async () => {
    const quote = await sentQuote()
    table(TABLES.quote).set(String(quote.id), {
      ...quoteRow(String(quote.id)),
      expiresAt: '2020-01-01T00:00:00.000Z',
    })
    await expect(call('CONVERT_QUOTE', { quoteId: quote.id }, QUOTER)).rejects.toThrow(/expired/)
  })
})

describe('REVERT_TO_QUOTE', () => {
  async function converted(): Promise<{ quoteId: string; shipmentId: string; loadId: string }> {
    const quote = await sentQuote()
    const result = (await call('CONVERT_QUOTE', { quoteId: quote.id }, QUOTER)) as {
      bundle: { shipment: Row; loads: Row[] }
    }
    return {
      quoteId: String(quote.id),
      shipmentId: String(result.bundle.shipment.id),
      loadId: String(result.bundle.loads[0].id),
    }
  }

  it('refuses a quote-desk caller: a revert voids a shipment', async () => {
    const { quoteId } = await converted()
    await expect(
      call('REVERT_TO_QUOTE', { quoteId, reason: 'Customer moved it' }, QUOTER),
    ).rejects.toThrow(/requires owner or ADMIN/)
    expect(quoteRow(quoteId).status).toBe('WON')
  })

  it('voids the shipment and puts the quote at RECEIVED_REPLY', async () => {
    const { quoteId, shipmentId } = await converted()
    const number = table(TABLES.shipment).get(shipmentId)!.number
    const result = (await call('REVERT_TO_QUOTE', { quoteId, reason: 'Customer moved it to next week' }, ADMIN)) as {
      quote: Row
    }

    expect(result.quote).toMatchObject({ status: 'RECEIVED_REPLY', quoteOpen: 'OPEN', wonAt: null })
    const shipment = table(TABLES.shipment).get(shipmentId)!
    expect(shipment.voidedAt).toBeTruthy()
    expect(String(shipment.voidReason)).toContain(quoteId)
    // The PRO survives the revert and is never handed to the next quote.
    expect(shipment.number).toBe(number)
    // `loadId` is a GSI hash key: the way off a load is REMOVE, never SET null.
    const row = quoteRow(quoteId)
    expect(row.loadId).toBeUndefined()
    expect(row.shipmentId).toBeUndefined()
    expect(row.orderId).toBeUndefined()
  })

  it('refuses a shipment that has grown a second leg', async () => {
    const { quoteId, shipmentId } = await converted()
    const first = [...table(TABLES.load).values()].find((l) => l.shipmentId === shipmentId)!
    table(TABLES.load).set('lod-second', { ...first, id: 'lod-second', loadNumber: '2' })

    await expect(
      call('REVERT_TO_QUOTE', { quoteId, reason: 'Customer moved it' }, ADMIN),
    ).rejects.toThrow(/single-order, single-load/)
    expect(quoteRow(quoteId).status).toBe('WON')
  })

  it('refuses while a carrier is on the load', async () => {
    const { quoteId, loadId } = await converted()
    seedBookableCarrier()
    await call('BOOK_CARRIER', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
    }, ADMIN)

    await expect(
      call('REVERT_TO_QUOTE', { quoteId, reason: 'Customer moved it' }, ADMIN),
    ).rejects.toThrow(/remove them first/)
    expect(quoteRow(quoteId).status).toBe('WON')
  })

  it('refuses once the order is invoiced', async () => {
    const { shipmentId } = await converted()
    const order = [...table(TABLES.order).values()].find((o) => o.shipmentId === shipmentId)!
    table(TABLES.order).set(String(order.id), { ...order, arStatus: 'UNPAID', invoiceNumber: 'INV-1' })

    await expect(
      call('REVERT_TO_QUOTE', { shipmentId, reason: 'Customer moved it' }, ADMIN),
    ).rejects.toThrow(/void the invoice first/)
  })

  it('refuses when the two ids name different things', async () => {
    const { shipmentId } = await converted()
    const other = await newQuote()
    await expect(
      call('REVERT_TO_QUOTE', { shipmentId, quoteId: other.id, reason: 'Wrong one' }, ADMIN),
    ).rejects.toThrow(/not Q000002/)
  })
})

describe('carrier offers', () => {
  async function requested(loadId: string, input: Row = {}): Promise<Row[]> {
    seedBookableCarrier('car-1')
    seedBookableCarrier('car-2')
    const result = (await call('REQUEST_OFFERS', {
      loadId,
      carrierIds: ['car-1', 'car-2'],
      message: 'Dry van, drop trailer at origin',
      ...input,
    }, QUOTER)) as { offers: Row[]; sends: Row[]; groupId: string }
    return result.offers
  }

  it('writes one row per carrier under one group, each with its own link', async () => {
    const { loadId, shipmentId } = await sourcingLoad()
    const before = Date.now()
    const offers = await requested(loadId, { bookNowRateCents: 180_000 })

    expect(offers).toHaveLength(2)
    expect(new Set(offers.map((o) => o.groupId)).size).toBe(1)
    expect(new Set(offers.map((o) => o.linkToken)).size).toBe(2)
    for (const offer of offers) {
      expect(offer).toMatchObject({
        side: 'BUY',
        status: 'REQUESTED',
        quoteOpen: 'OPEN',
        loadId,
        shipmentId,
        // The org shows the book-now number, so it is also what we are offering.
        amountCents: 180_000,
        bookNowRateCents: 180_000,
        laneKey: 'CHICAGO|IL>KANSAS CITY|MO',
      })
      expect(String(offer.linkToken)).toMatch(/^[A-Za-z0-9_-]{32}$/)
      // The pickup is already behind us, so the clock is the one-hour floor rather
      // than a link that was dead the moment it was minted.
      const expiresAt = Date.parse(String(offer.expiresAt))
      expect(expiresAt).toBeGreaterThan(before)
      expect(expiresAt).toBeLessThan(before + 2 * 3_600_000)
    }

    // One notice per send, addressed at the carrier's dispatch desk.
    const notices = [...table(TABLES.notice).values()]
    expect(notices).toHaveLength(2)
    expect(notices[0]).toMatchObject({ kind: 'CARRIER_OFFER', status: 'SENT', loadId })
    expect(notices.map((n) => n.to).sort()).toEqual(['dispatch@car-1.test', 'dispatch@car-2.test'])
  })

  it('names no number at all when the org hides the book-now rate', async () => {
    seedSettings({ quoteOffersCarrierSeesBookNow: false })
    const { loadId } = await sourcingLoad()
    const offers = await requested(loadId, { bookNowRateCents: 180_000 })

    for (const offer of offers) {
      // Nothing for `quotePublicView` to print as our offer, and nothing for
      // `planResponse` to let a carrier take: an open request names no price.
      expect(offer.amountCents).toBe(0)
      expect(offer.bookNowRateCents).toBeNull()
      expect(ourOfferCents(quoteRow(String(offer.id)) as never)).toBe(0)
    }
  })

  it('records the request on the shipment\'s notice log when SES refuses it', async () => {
    // Dev: SES is denied, and an offer request that cannot be sent is still a
    // request somebody made — it belongs on the load's notice log either way.
    sesSend.mockRejectedValue(new Error('AccessDenied'))
    const { loadId, shipmentId } = await sourcingLoad()
    const offers = await requested(loadId)

    const notices = [...table(TABLES.notice).values()]
    expect(notices).toHaveLength(2)
    for (const notice of notices) {
      expect(notice).toMatchObject({ kind: 'CARRIER_OFFER', status: 'NOT_SENT', loadId, shipmentId })
    }
    expect(notices.map((n) => n.id).sort()).toEqual(offers.map((o) => `cof:${String(o.id)}`).sort())
    expect(offers.every((o) => quoteRow(String(o.id)).lastSendStatus === 'NOT_SENT')).toBe(true)
  })

  it('prefers the carrier\'s dispatch contacts over the row\'s own address', async () => {
    const { loadId } = await sourcingLoad()
    table(TABLES.carrierContact).set('cct-1', {
      id: 'cct-1',
      __typename: 'CarrierContact',
      carrierId: 'car-1',
      name: 'Night dispatch',
      types: ['DISPATCH'],
      email: 'nights@car-1.test',
      active: true,
    })
    const offers = await requested(loadId)
    expect(offers.find((o) => o.carrierId === 'car-1')!.carrierEmail).toBe('nights@car-1.test')
  })

  it('refuses on a load that is already covered', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    await call('BOOK_CARRIER', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
    })
    await expect(
      call('REQUEST_OFFERS', { loadId, carrierIds: ['car-1'] }, QUOTER),
    ).rejects.toThrow(/already has an active assignment/)
  })

  it('refuses on a load that is already on the road', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    await call('BOOK_CARRIER', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
    })
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: [...table(TABLES.carrier).values()][0].id, outcome: 'BOUNCED', reason: 'GAVE_BACK' })
    for (const status of ['BOOKED', 'DISPATCHED', 'LOADING']) {
      await call('SET_LOAD_STATUS', { loadId, status })
    }
    await expect(
      call('REQUEST_OFFERS', { loadId, carrierIds: ['car-1'] }, QUOTER),
    ).rejects.toThrow(/already LOADING/)
  })

  it('logs a phone quote at QUOTED with no link at all', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const result = (await call('LOG_OFFER', {
      loadId,
      carrierId: 'car-1',
      amountCents: 175_000,
      note: 'Called in',
    })) as { quote: Row }

    expect(result.quote).toMatchObject({
      side: 'BUY', status: 'QUOTED', amountCents: 175_000, acceptedVia: 'PHONE', quoteOpen: 'OPEN',
    })
    expect(result.quote.linkToken).toBeUndefined()
    expect(result.quote.expiresAt).toBe('9999-12-31T23:59:59.999Z')
  })

  it('counters a carrier with a fresh token and one more round', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const logged = (await call('LOG_OFFER', { loadId, carrierId: 'car-1', amountCents: 190_000 })) as { quote: Row }

    await call('COUNTER_OFFER', { quoteId: logged.quote.id, amountCents: 175_000 }, QUOTER)

    // Our number is the counter; theirs stays the row's own, which is what every
    // reader of a BUY row — ours, the public page's and the booking's — takes it as.
    const row = quoteRow(String(logged.quote.id))
    expect(row).toMatchObject({
      status: 'SENT_COUNTER', amountCents: 190_000, counterCents: 175_000, counterBy: 'US', rounds: 1,
    })
    expect(String(row.linkToken)).toMatch(/^[A-Za-z0-9_-]{32}$/)
  })

  it('counters an inbound (mail / call) offer that lands RECEIVED_REPLY, but not a link reply', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const logged = (await call('LOG_OFFER', { loadId, carrierId: 'car-1', amountCents: 190_000 })) as { quote: Row }
    const quoteId = String(logged.quote.id)
    table(TABLES.quote).set(quoteId, { ...quoteRow(quoteId), status: 'RECEIVED_REPLY' })
    await expect(call('COUNTER_OFFER', { quoteId, amountCents: 175_000 }, QUOTER)).rejects.toThrow(/nothing to counter/)
    table(TABLES.quote).set(quoteId, { ...quoteRow(quoteId), status: 'RECEIVED_REPLY', offerSource: 'EMAIL' })
    await call('COUNTER_OFFER', { quoteId, amountCents: 175_000 }, QUOTER)
    expect(quoteRow(quoteId)).toMatchObject({ status: 'SENT_COUNTER', counterCents: 175_000, rounds: 1 })
  })

  it('books the carrier at our counter once they take it, not at their ask', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const logged = (await call('LOG_OFFER', { loadId, carrierId: 'car-1', amountCents: 190_000 })) as { quote: Row }
    const quoteId = String(logged.quote.id)
    await call('COUNTER_OFFER', { quoteId, amountCents: 175_000 }, QUOTER)

    // What the carrier's click on the public link leaves behind: the number that
    // was on the table becomes the row's own, and nothing is booked yet.
    const onTheTable = ourOfferCents(quoteRow(quoteId) as never)
    table(TABLES.quote).set(quoteId, {
      ...quoteRow(quoteId),
      status: 'RECEIVED_REPLY',
      amountCents: onTheTable,
      response: 'ACCEPTED',
      acceptedVia: 'LINK',
    })

    const result = (await call('ACCEPT_OFFER', {
      quoteId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
    })) as { bundle: { loadCarriers: Row[] } }

    expect(result.bundle.loadCarriers.find((c) => c.status === 'ACTIVE')!.carrierRateCents).toBe(175_000)
    expect(quoteRow(quoteId)).toMatchObject({ status: 'WON', amountCents: 175_000 })
  })

  it('books a carrier counter at their number and records it on the row', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const logged = (await call('LOG_OFFER', { loadId, carrierId: 'car-1', amountCents: 190_000 })) as { quote: Row }
    const quoteId = String(logged.quote.id)
    await call('COUNTER_OFFER', { quoteId, amountCents: 175_000 }, QUOTER)
    // Their answer to our counter: 182,500, which is the number we would be buying at.
    table(TABLES.quote).set(quoteId, {
      ...quoteRow(quoteId),
      status: 'RECEIVED_COUNTER',
      counterCents: 182_500,
      counterBy: 'THEM',
    })

    const result = (await call('ACCEPT_OFFER', {
      quoteId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
    })) as { bundle: { loadCarriers: Row[]; charges: Row[] } }

    expect(result.bundle.loadCarriers.find((c) => c.status === 'ACTIVE')!.carrierRateCents).toBe(182_500)
    const linehaul = result.bundle.charges.find((c) => c.side === 'CARRIER' && c.code === 'LINEHAUL')!
    expect(linehaul.amountCents).toBe(182_500)
    expect(quoteRow(quoteId)).toMatchObject({ status: 'WON', amountCents: 182_500 })
  })

  it('refuses to book a counter the carrier has not answered', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const logged = (await call('LOG_OFFER', { loadId, carrierId: 'car-1', amountCents: 190_000 })) as { quote: Row }
    const quoteId = String(logged.quote.id)
    await call('COUNTER_OFFER', { quoteId, amountCents: 175_000 }, QUOTER)

    await expect(
      call('ACCEPT_OFFER', { quoteId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt }),
    ).rejects.toThrow(/has not answered our counter/)
    expect(quoteRow(quoteId).status).toBe('SENT_COUNTER')

    // Unless the dispatcher names the rate they agreed on the phone.
    const result = (await call('ACCEPT_OFFER', {
      quoteId,
      carrierRateCents: 180_000,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
    })) as { bundle: { loadCarriers: Row[] } }
    expect(result.bundle.loadCarriers.find((c) => c.status === 'ACTIVE')!.carrierRateCents).toBe(180_000)
    expect(quoteRow(quoteId)).toMatchObject({ status: 'WON', amountCents: 180_000 })
  })

  it('rejects an offer without touching the load', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const logged = (await call('LOG_OFFER', { loadId, carrierId: 'car-1', amountCents: 190_000 })) as { quote: Row }

    await call('REJECT_OFFER', { quoteId: logged.quote.id, reason: 'TOO_HIGH' }, QUOTER)

    const row = quoteRow(String(logged.quote.id))
    expect(row).toMatchObject({ status: 'LOST', lostReason: 'TOO_HIGH' })
    expect(row.quoteOpen).toBeUndefined()
    expect(table(TABLES.load).get(loadId)!.status).toBe('SOURCING')
  })

  it('books the winner, names the offer on the assignment and closes the round', async () => {
    const { loadId } = await sourcingLoad()
    const offers = await requested(loadId)
    const winner = offers.find((o) => o.carrierId === 'car-1')!
    const loser = offers.find((o) => o.carrierId === 'car-2')!
    // What the carrier's public reply leaves behind: their number, and no token.
    table(TABLES.quote).set(String(winner.id), {
      ...quoteRow(String(winner.id)), status: 'QUOTED', amountCents: 178_500,
    })

    const result = (await call('ACCEPT_OFFER', {
      quoteId: winner.id,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
    })) as { quote: Row; bundle: { loadCarriers: Row[] } }

    const assignment = result.bundle.loadCarriers.find((c) => c.status === 'ACTIVE')!
    expect(assignment).toMatchObject({ carrierId: 'car-1', carrierRateCents: 178_500, quoteId: winner.id })
    expect(quoteRow(String(winner.id))).toMatchObject({ status: 'WON' })
    expect(quoteRow(String(winner.id)).quoteOpen).toBeUndefined()
    // The sibling nobody priced was never in the running: canceled, not lost.
    expect(quoteRow(String(loser.id))).toMatchObject({ status: 'CANCELED', lostReason: null })
    expect(table(TABLES.load).get(loadId)!.status).toBe('BOOKED')
  })

  it('surfaces the booking gate\'s refusal verbatim and books nothing', async () => {
    const { loadId } = await sourcingLoad()
    const offers = await requested(loadId)
    const winner = offers[0]
    table(TABLES.quote).set(String(winner.id), {
      ...quoteRow(String(winner.id)), status: 'QUOTED', amountCents: 178_500,
    })
    seedBookableCarrier(String(winner.carrierId), { authorityStatus: 'INACTIVE', status: 'INACTIVE' })

    await expect(
      call('ACCEPT_OFFER', {
        quoteId: winner.id,
        expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      }),
    ).rejects.toThrow(/cannot be booked/)
    expect(quoteRow(String(winner.id)).status).toBe('QUOTED')
    expect([...table(TABLES.carrier).values()]).toHaveLength(0)
  })

  it('cancels the open offers when the load is covered by a plain booking', async () => {
    const { loadId } = await sourcingLoad()
    const offers = await requested(loadId)
    seedBookableCarrier()

    await call('BOOK_CARRIER', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
    })

    for (const offer of offers) {
      const row = quoteRow(String(offer.id))
      expect(row.status).toBe('CANCELED')
      expect(row.quoteOpen).toBeUndefined()
      expect(row.linkToken).toBeUndefined()
    }
  })

  it('cancels the open offers when our own truck takes the load', async () => {
    const { loadId } = await sourcingLoad()
    const offers = await requested(loadId)
    table(TABLES.driver).set('drv-1', { id: 'drv-1', name: 'R. LOPEZ' })

    await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', driverName: 'R. LOPEZ' })

    expect(offers.every((offer) => quoteRow(String(offer.id)).status === 'CANCELED')).toBe(true)
  })
})

describe('lane rate samples', () => {
  async function delivered(o: { stripZips?: boolean } = {}): Promise<{ shipmentId: string; loadId: string }> {
    const ids = await sourcingLoad()
    if (o.stripZips) {
      // Loads built before the factor-ready rule carry no ZIPs; new ones always do.
      const load = table(TABLES.load).get(ids.loadId)!
      const stops = (JSON.parse(String(load.stops)) as Row[]).map(({ address: _address, ...stop }) => stop)
      table(TABLES.load).set(ids.loadId, { ...load, stops: JSON.stringify(stops) })
    }
    seedBookableCarrier()
    await call('BOOK_CARRIER', {
      loadId: ids.loadId,
      expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
    })
    for (const status of ['DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
      await call('SET_LOAD_STATUS', { loadId: ids.loadId, status })
    }
    return ids
  }

  it('records the lane when a priced load delivers', async () => {
    const { loadId, shipmentId } = await delivered()

    const sample = table(TABLES.laneSample).get(`lrs:${loadId}`)!
    expect(sample).toMatchObject({
      laneKey: 'CHICAGO|IL>KANSAS CITY|MO',
      loadId,
      shipmentId,
      customerId: 'cus-1',
      carrierId: 'car-1',
      assignmentKind: 'CARRIER',
      revenueCents: 250_000,
      costCents: 180_000,
      profitCents: 70_000,
      loadStatus: 'DELIVERED',
      source: 'LOAD',
      version: 1,
    })
    expect(sample.excluded).toBe(false)
  })

  it('stamps the sample with the team the billed account belongs to', async () => {
    seedCustomer({ teamKey: 'EAST' })
    const { loadId } = await delivered()

    const sample = table(TABLES.laneSample).get(`lrs:${loadId}`)!
    expect(sample.teamKey).toBe('EAST')
    expect(sample.sampleMonth).toBe('2026-03')
  })

  it('still records the lane when the stops carry no ZIPs', async () => {
    // `laneKey3` is the hash key of the zip3 index, and these stops have no ZIPs to
    // build one from. The attribute comes off the item — a NULL there is refused by
    // DynamoDB, and this module's catch-all would swallow the refusal, leaving the
    // lane with no history at all.
    const { loadId } = await delivered({ stripZips: true })

    const sample = table(TABLES.laneSample).get(`lrs:${loadId}`)!
    expect(sample.laneKey).toBe('CHICAGO|IL>KANSAS CITY|MO')
    expect('laneKey3' in sample).toBe(false)
  })

  it('records nothing for a load with no financials to learn from', async () => {
    const ids = await sourcingLoad()
    table(TABLES.financials).delete(ids.loadId)
    for (const status of ['BOOKED', 'DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
      await call('SET_LOAD_STATUS', { loadId: ids.loadId, status })
    }
    expect(table(TABLES.laneSample).get(`lrs:${ids.loadId}`)).toBeUndefined()
  })

  it('refreshes the sample when the delivered load is re-priced', async () => {
    const { loadId, shipmentId } = await delivered()
    const shipment = table(TABLES.shipment).get(shipmentId)!
    const charges = [...table(TABLES.charge).values()].map((row) => ({
      id: row.id,
      side: row.side,
      code: row.code,
      calculatedBy: row.calculatedBy,
      rateCents: row.code === 'LINEHAUL' && row.side === 'CUSTOMER' ? 265_000 : row.rateCents,
      count: row.count,
      loadId: row.loadId,
      loadCarrierId: row.loadCarrierId,
    }))

    await call('RECALC_CHARGES', { shipmentId, expectedVersion: shipment.version, charges })

    const sample = table(TABLES.laneSample).get(`lrs:${loadId}`)!
    expect(sample.revenueCents).toBe(265_000)
    expect(sample.version).toBe(2)
  })

  it('keeps the sample but stops counting it after a post-delivery TONU', async () => {
    const { loadId } = await delivered()
    const assignment = [...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!

    await call('REMOVE_LOAD_CARRIER', {
      loadCarrierId: assignment.id,
      outcome: 'TONU',
      reason: 'CONSIGNEE_NOT_READY',
    })

    const sample = table(TABLES.laneSample).get(`lrs:${loadId}`)!
    expect(sample.excluded).toBe(true)
    expect(sample.revenueCents).toBe(250_000)
  })

  it('keeps the sample but stops counting it when the shipment is canceled', async () => {
    const { loadId, shipmentId } = await delivered()
    const shipment = table(TABLES.shipment).get(shipmentId)!

    await call('SET_SHIPMENT_STATUS', {
      shipmentId,
      expectedUpdatedAt: shipment.updatedAt,
      status: 'CANCELED',
      reason: 'Customer never shipped it',
    }, ADMIN)

    expect(table(TABLES.laneSample).get(`lrs:${loadId}`)!.excluded).toBe(true)
  })

  /** Any path that can still move the money refreshes the sample; this is one. */
  async function refreshSample(shipmentId: string): Promise<void> {
    await call('RECALC_CHARGES', {
      shipmentId,
      expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
      charges: [...table(TABLES.charge).values()].map((row) => ({
        id: row.id,
        side: row.side,
        code: row.code,
        calculatedBy: row.calculatedBy,
        rateCents: row.rateCents,
        count: row.count,
        loadId: row.loadId,
        loadCarrierId: row.loadCarrierId,
      })),
    })
  }

  // ── Step R facts ───────────────────────────────────────────────────────────
  // The dashboard's tracking and POD cards read these columns and nothing else;
  // an invented number here is an invented number on a chart Ryne reads.

  it('records the tag, the rep, the tracking record and the POD', async () => {
    const { loadId, shipmentId } = await delivered()
    const load = table(TABLES.load).get(loadId)!
    table(TABLES.load).set(loadId, { ...load, deliveredAt: '2026-03-03T19:00:00.000Z' })
    table(TABLES.shipment).set(shipmentId, {
      ...table(TABLES.shipment).get(shipmentId)!,
      datPostedAt: '2026-03-01T08:00:00.000Z',
      salesRepId: 'amanda',
    })
    // One reminder armed and answered, one armed and missed.
    const checkCall = (id: string, at: string, extra: Row = {}): void => {
      table(TABLES.checkCall).set(id, { id, loadId, shipmentId, at, type: 'NOTE', source: 'MANUAL', ...extra })
    }
    checkCall('cc-1', '2026-03-02T12:00:00.000Z', { nextCheckCallAt: '2026-03-02T16:00:00.000Z' })
    checkCall('cc-2', '2026-03-02T16:10:00.000Z', { nextCheckCallAt: '2026-03-02T20:00:00.000Z' })
    checkCall('cc-3', '2026-03-02T13:00:00.000Z', { type: 'TRACKING_PING', source: 'LINK' })
    checkCall('cc-4', '2026-03-02T11:00:00.000Z', { type: 'LOCATION_UPDATE', source: 'MANUAL' })
    table(TABLES.shipmentDocument).set('doc-pod', {
      id: 'doc-pod', shipmentId, loadId, type: 'POD', status: 'ACTIVE', name: 'pod.pdf',
      uploadedAt: '2026-03-04T09:00:00.000Z', createdAt: '2026-03-04T09:00:00.000Z',
      updatedAt: '2026-03-04T09:00:00.000Z',
    })

    // Any path that can still move the sample picks the facts up.
    await refreshSample(shipmentId)
    const sample = table(TABLES.laneSample).get(`lrs:${loadId}`)!
    expect(sample).toMatchObject({
      revDivision: 'BROKERAGE',
      salesRepId: 'amanda',
      deliveredAt: '2026-03-03T19:00:00.000Z',
      datPostedAt: '2026-03-01T08:00:00.000Z',
      trackingProvider: 'MANUAL',
      // cc-4 is a dispatcher typing a location in, not the truck reporting one.
      firstPingAt: '2026-03-02T13:00:00.000Z',
      checkCallsDue: 2,
      checkCallsMet: 1,
      podReceivedAt: '2026-03-04T09:00:00.000Z',
    })
    expect(sample.revSubdivision).toBeUndefined()
  })

  it('says zero rather than nothing when a load was never tracked', async () => {
    const { loadId } = await delivered()
    const sample = table(TABLES.laneSample).get(`lrs:${loadId}`)!
    expect(sample.checkCallsDue).toBe(0)
    expect(sample.checkCallsMet).toBe(0)
    expect(sample.firstPingAt).toBeUndefined()
    expect(sample.podReceivedAt).toBeUndefined()
  })

  it('stamps podReceivedAt the moment the POD is committed, and never moves it', async () => {
    const { loadId, shipmentId } = await delivered()
    const s3Key = `shipment-docs/${shipmentId}/pod.pdf`
    const bytes = Buffer.from('%PDF-1.4 proof of delivery')
    putS3Object(s3Key, { ContentLength: bytes.length, ContentType: 'application/pdf' })
    const prepared = (await call('PREPARE_DOCUMENT_UPLOAD', {
      shipmentId, loadId, type: 'POD', name: 'pod.pdf', contentType: 'application/pdf', sizeBytes: bytes.length,
    })) as { s3Key: string; documentId: string }
    putS3Object(prepared.s3Key, { ContentLength: bytes.length, ContentType: 'application/pdf' })

    await call('COMMIT_DOCUMENT', {
      shipmentId, loadId,
      documentId: prepared.documentId,
      s3Key: prepared.s3Key,
      type: 'POD',
      name: 'pod.pdf',
      contentType: 'application/pdf',
      sizeBytes: bytes.length,
    })

    const stamped = String(table(TABLES.laneSample).get(`lrs:${loadId}`)!.podReceivedAt)
    expect(stamped).toBeTruthy()

    // A second POD does not restart the clock the dashboard measures.
    table(TABLES.shipmentDocument).set('doc-pod-2', {
      id: 'doc-pod-2', shipmentId, loadId, type: 'POD', status: 'ACTIVE', name: 'pod-2.pdf',
      uploadedAt: '2026-03-09T09:00:00.000Z', createdAt: '2026-03-09T09:00:00.000Z',
      updatedAt: '2026-03-09T09:00:00.000Z',
    })
    await refreshSample(shipmentId)
    expect(table(TABLES.laneSample).get(`lrs:${loadId}`)!.podReceivedAt).toBe(stamped)
  })
})

describe('step H authorization', () => {
  it('does not let the quote desk re-price a shipment', async () => {
    await expect(
      call('RECALC_CHARGES', { shipmentId: 'shp-1', expectedVersion: 1, charges: [] }, QUOTER),
    ).rejects.toThrow(/requires owner, ADMIN, page-loads, or page-tms/)
  })

  it('does not let the quote desk move a load', async () => {
    await expect(
      call('SET_LOAD_STATUS', { loadId: 'lod-1', status: 'DELIVERED' }, QUOTER),
    ).rejects.toThrow(/requires owner, ADMIN, page-loads, or page-tms/)
  })

  it('does not let dispatch send a customer a price', async () => {
    await expect(
      call('SEND_QUOTE', { quoteId: 'Q000001', to: ['x@y.test'] }, DISPATCHER),
    ).rejects.toThrow(/requires owner, ADMIN, page-quotes, or page-tms/)
  })

  it('lets the one BROKERAGE key do the work all three page keys used to', async () => {
    // Step R: `/tms/*` merged the loads page, the quotes page and the carrier-pay
    // card, so `page-tms` opens everything those keys opened — and nothing more.
    const { shipmentId, loadId } = await createDraft(TMS_USER)
    await saveForm(shipmentId)
    const bundle = (await call('SET_LOAD_STATUS', { loadId, status: 'BOOKED' }, TMS_USER)) as { loads: Row[] }
    expect(bundle.loads[0].status).toBe('BOOKED')
    await expect(call('SAVE_QUOTE_SETTINGS', { hoursToQuote: 48 }, TMS_USER)).rejects.toThrow(/requires owner or ADMIN/)
  })

  it('lets dispatch shop the load it has to cover', async () => {
    const { loadId } = await sourcingLoad()
    seedBookableCarrier()
    const result = (await call('LOG_OFFER', { loadId, carrierId: 'car-1', amountCents: 175_000 }, DISPATCHER)) as {
      quote: Row
    }
    expect(result.quote.status).toBe('QUOTED')
  })

  it('keeps org quote defaults in admin hands', async () => {
    await expect(
      call('SAVE_QUOTE_SETTINGS', { hoursToQuote: 48 }, QUOTER),
    ).rejects.toThrow(/requires owner or ADMIN/)
  })
})

describe('SAVE_QUOTE_SETTINGS', () => {
  it('saves the quote defaults an admin may change', async () => {
    const result = (await call('SAVE_QUOTE_SETTINGS', {
      hoursToQuote: 48,
      offerExpiryHours: 6,
      quoteNumberFormat: 'Q{yyyy}-{n:4}',
      quoteTermsText: 'Rates valid for the lane and dates quoted.',
    }, ADMIN)) as { settings: Row }

    expect(result.settings).toMatchObject({
      hoursToQuote: 48,
      offerExpiryHours: 6,
      quoteNumberFormat: 'Q{yyyy}-{n:4}',
    })
    expect((await newQuote()).id).toBe('Q2026-0001')
  })

  it('refuses a template nobody could answer', async () => {
    await expect(
      call('SAVE_QUOTE_SETTINGS', { quoteEmailTemplate: 'Here is our price. Call us.' }, ADMIN),
    ).rejects.toThrow(/\{link\} token/)
  })

  it('refuses a number format that would reuse the same id', async () => {
    await expect(
      call('SAVE_QUOTE_SETTINGS', { quoteNumberFormat: 'Q-{yyyy}' }, ADMIN),
    ).rejects.toThrow(/\{n\} token/)
  })

  it('refuses to wind the counter back onto numbers that exist', async () => {
    await newQuote()
    await newQuote()
    await expect(
      call('SAVE_QUOTE_SETTINGS', { nextQuoteNumber: 1 }, ADMIN),
    ).rejects.toThrow(/can only go forward/)
  })
})

describe('SAVE_SHIPMENT_SETTINGS', () => {
  it('keeps the org shipment defaults out of the loads page', async () => {
    await expect(
      call('SAVE_SHIPMENT_SETTINGS', { shipmentPrefix: 'BC' }, DISPATCHER),
    ).rejects.toThrow('Forbidden: SAVE_SHIPMENT_SETTINGS requires owner or ADMIN')
  })

  it('saves the prefix, the default mode and the flags, and numbers the next shipment with them', async () => {
    const result = (await call('SAVE_SHIPMENT_SETTINGS', {
      shipmentPrefix: 'BC-',
      defaultMode: 'DRAYAGE',
      cancelDeleteAdminOnly: true,
      arUnbilledStage: 'Unbilled',
      apInReviewStage: 'In review',
    }, ADMIN)) as { settings: Row }

    expect(result.settings).toMatchObject({
      shipmentPrefix: 'BC-',
      defaultMode: 'DRAYAGE',
      cancelDeleteAdminOnly: true,
      arUnbilledStage: 'Unbilled',
      apInReviewStage: 'In review',
    })

    const { shipmentId } = await createDraft()
    expect(table(TABLES.shipment).get(shipmentId)!.number).toBe('BC-000001')
  })

  it('refuses to wind the shipment counter back onto numbers that exist', async () => {
    seedSettings({ nextShipmentNumber: 7 })
    await expect(
      call('SAVE_SHIPMENT_SETTINGS', { nextShipmentNumber: 3 }, ADMIN),
    ).rejects.toThrow('The shipment counter is at 7 and can only go forward')
  })

  it('refuses a prefix a shipment number could not be built from', async () => {
    await expect(
      call('SAVE_SHIPMENT_SETTINGS', { shipmentPrefix: 'BC 1' }, ADMIN),
    ).rejects.toThrow('A shipment prefix is up to 8 letters, numbers or dashes')
    await expect(
      call('SAVE_SHIPMENT_SETTINGS', { shipmentPrefix: 'BCATCORP1' }, ADMIN),
    ).rejects.toThrow('A shipment prefix is up to 8 letters, numbers or dashes')
  })
})

describe('Numeric PRO scheme (Aljex-exit DECIDED-1)', () => {
  it('mints the plain counter value as shipment number, load number, PRO and claim', async () => {
    seedSettings({ proScheme: 'NUMERIC', nextShipmentNumber: 14912 })
    const { shipmentId, loadId } = await createDraft()
    expect(table(TABLES.shipment).get(shipmentId)!.number).toBe('14913')
    expect(table(TABLES.load).get(loadId)).toMatchObject({ loadNumber: '14913', aljexId: '14913' })
    expect(table(TABLES.proClaim).get('14913')).toMatchObject({ loadId, origin: 'CREATE' })
  })

  it('skips a number somebody already claimed instead of failing the create', async () => {
    seedSettings({ proScheme: 'NUMERIC', nextShipmentNumber: 14912 })
    table(TABLES.proClaim).set('14913', { id: '14913', loadId: 'lod-imported', origin: 'LEGACY' })
    const { shipmentId } = await createDraft()
    expect(table(TABLES.shipment).get(shipmentId)!.number).toBe('14914')
    expect(table(TABLES.proClaim).get('14913')!.loadId).toBe('lod-imported')
    expect(table(TABLES.settings).get('default')!.nextShipmentNumber).toBe(14914)
  })

  it('keeps the DERIVED shape when the scheme is not switched on', async () => {
    seedSettings({ nextShipmentNumber: 14912 })
    const { loadId } = await createDraft()
    expect(table(TABLES.load).get(loadId)!.aljexId).toBe('S014913-1')
  })

  it('refuses a typed numeric PRO the counter would walk into, but not a lower one', async () => {
    seedSettings({ proScheme: 'NUMERIC', nextShipmentNumber: 14912 })
    await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1', pro: '15000' })).rejects.toThrow(/will issue itself/)
    const ok = (await call('CREATE_SHIPMENT', { customerId: 'cus-1', pro: '14000' })) as { loads: Row[] }
    expect(ok.loads[0].aljexId).toBe('14000')
  })

  it('refuses to switch to NUMERIC while the counter is below a claimed numeric PRO, then allows it', async () => {
    seedSettings({ nextShipmentNumber: 20 })
    table(TABLES.proClaim).set('14912', { id: '14912', loadId: 'lod-x', origin: 'LEGACY' })
    await expect(call('SAVE_SHIPMENT_SETTINGS', { proScheme: 'NUMERIC' }, ADMIN)).rejects.toThrow(/PRO 14912 is already claimed/)
    await call('SAVE_SHIPMENT_SETTINGS', { proScheme: 'NUMERIC', nextShipmentNumber: 14912 }, ADMIN)
    expect(table(TABLES.settings).get('default')).toMatchObject({ proScheme: 'NUMERIC', nextShipmentNumber: 14912 })
  })

  it('a duplicate of imported history is live freight: no legacy flag, a fresh numeric PRO', async () => {
    seedSettings({ proScheme: 'NUMERIC', nextShipmentNumber: 14912 })
    const ids = await createDraft()
    Object.assign(table(TABLES.shipment).get(ids.shipmentId)!, { legacyImported: true, legacySource: 'ALJEX', importRunId: 'aljexrun:1' })
    const result = (await call('DUPLICATE_SHIPMENT', { shipmentId: ids.shipmentId, copies: [{}] })) as { created: string[] }
    const copy = table(TABLES.shipment).get(result.created[0])!
    expect(copy.legacyImported).toBeFalsy()
    expect(copy.number).toBe('14914')
    const load = [...table(TABLES.load).values()].find((row) => row.shipmentId === copy.id)!
    expect(load).toMatchObject({ aljexId: '14914', loadNumber: '14914' })
    expect(load.legacyImported).toBeFalsy()
  })
})

describe('unknown action', () => {
  it('is refused by name', async () => {
    await expect(call('NOT_AN_ACTION', {})).rejects.toThrow(/Unknown action/)
  })
})

// ── Step W: an Ivan Cartage load must carry a driver ─────────────────────────

describe('Ivan Cartage driver (Step W)', () => {
  async function openLoad(): Promise<{ shipmentId: string; loadId: string; orderId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }
  const loadRow = (id: string): Row => table(TABLES.load).get(id)!
  const legsOf = (loadId: string): Row[] => [...table(TABLES.carrier).values()].filter((c) => c.loadId === loadId)
  const activeLeg = (loadId: string): Row => legsOf(loadId).find((c) => c.status === 'ACTIVE')!
  const stopsOf = (loadId: string): Row[] => JSON.parse(String(loadRow(loadId).stops)) as Row[]
  const auditOf = (action: string): Row[] => [...table(TABLES.audit).values()].filter((a) => a.action === action)
  /** Everything an assignment can touch, to prove a refused call wrote nothing. */
  const snapshot = (): string =>
    JSON.stringify([TABLES.load, TABLES.carrier, TABLES.audit].map((t) => [...table(t).values()]))

  /** The state the old duplicate and backfill paths left behind: OWN_ASSET, nobody on it. */
  function makeDriverless(loadId: string, status = 'BOOKED'): void {
    table(TABLES.load).set(loadId, {
      ...loadRow(loadId), assignmentType: 'OWN_ASSET', status,
      pickupDriverId: null, deliveryDriverId: null, activeLoadCarrierId: null,
    })
  }

  describe('SET_STOP_DRIVERS', () => {
    it('puts a different driver on each stop and keeps the pickup/delivery mirrors in step; null takes the driver off', async () => {
      const { loadId } = await openLoad()
      seedDriver('drv-2', { name: 'Driver Two' })
      const [first, last] = stopsOf(loadId)
      await call('SET_STOP_DRIVERS', { loadId, assignments: [{ stopId: String(first.id), driverId: 'drv-1' }, { stopId: String(last.id), driverId: 'drv-2' }] })
      expect(loadRow(loadId)).toMatchObject({ pickupDriverId: 'drv-1', deliveryDriverId: 'drv-2' })
      expect(stopsOf(loadId).map((s) => s.driverId)).toEqual(['drv-1', 'drv-2'])
      await call('SET_STOP_DRIVERS', { loadId, assignments: [{ stopId: String(first.id), driverId: null }, { stopId: String(last.id), driverId: null }] })
      expect(loadRow(loadId)).toMatchObject({ pickupDriverId: null, deliveryDriverId: null })
      expect(auditOf('SET_STOP_DRIVERS')).toHaveLength(2)
    })

    it('an old load with no stored stops takes the driver on the two mirrors only', async () => {
      const { loadId } = await openLoad()
      table(TABLES.load).set(loadId, { ...loadRow(loadId), stops: null, pickupDriverId: null, deliveryDriverId: null })
      await call('SET_STOP_DRIVERS', { loadId, assignments: [{ stopId: `${loadId}:pu`, driverId: 'drv-1' }, { stopId: `${loadId}:de`, driverId: 'drv-1' }] })
      expect(loadRow(loadId)).toMatchObject({ pickupDriverId: 'drv-1', deliveryDriverId: 'drv-1' })
      expect(loadRow(loadId).stops ?? null).toBeNull()
    })

    it('refuses an unknown driver, an unknown stop, and an outside carrier’s load', async () => {
      const { loadId } = await openLoad()
      const [first] = stopsOf(loadId)
      await expect(call('SET_STOP_DRIVERS', { loadId, assignments: [{ stopId: String(first.id), driverId: 'drv-nope' }] })).rejects.toThrow('Driver not found: drv-nope')
      await expect(call('SET_STOP_DRIVERS', { loadId, assignments: [{ stopId: 'nope', driverId: null }] })).rejects.toThrow(/Stop not found/)
      table(TABLES.load).set(loadId, { ...loadRow(loadId), assignmentType: 'CARRIER' })
      await expect(call('SET_STOP_DRIVERS', { loadId, assignments: [{ stopId: String(first.id), driverId: null }] })).rejects.toThrow(/outside carrier/)
    })
  })

  describe('ASSIGN_ASSET', () => {
    it('refuses an unknown, broker or inactive driver with the exact text and writes nothing', async () => {
      const { loadId } = await openLoad()
      table(TABLES.driver).set('drv-broker', { id: 'drv-broker', name: 'BROKER COVERED', type: 'broker', active: true })
      seedDriver('drv-off', { name: 'Armando Aranda', active: false })
      const before = snapshot()
      await expect(call('ASSIGN_ASSET', { loadId, driverId: 'drv-nope' })).rejects.toThrow('Driver not found: drv-nope')
      await expect(call('ASSIGN_ASSET', { loadId, driverId: 'drv-broker' }))
        .rejects.toThrow("BROKER COVERED is a placeholder for brokered freight, not one of Ivan Cartage's drivers")
      await expect(call('ASSIGN_ASSET', { loadId, driverId: 'drv-off' }))
        .rejects.toThrow('Armando Aranda is inactive. Reactivate the driver or pick another one.')
      expect(snapshot()).toBe(before)
    })

    it('takes the name and phone from the roster, keeps truck and trailer, and never touches money fields', async () => {
      const { loadId } = await openLoad()
      table(TABLES.load).set(loadId, { ...loadRow(loadId), rate: 150000, aljexId: 'A1', readyToInvoice: false })
      await call('ASSIGN_ASSET', {
        loadId, driverId: 'drv-1', driverName: 'junk', driverPhone: '000',
        truckId: 'trk-7', truckNumber: '107', trailerId: 'trl-2', trailerNumber: 'TR-9',
      })
      const leg = activeLeg(loadId)
      expect(leg).toMatchObject({
        kind: 'OWN_ASSET', driverId: 'drv-1', driverName: 'Driver One', driverPhone: '555-0001',
        truckId: 'trk-7', truckNumber: '107', trailerId: 'trl-2', trailerNumber: 'TR-9',
      })
      const load = loadRow(loadId)
      expect(load).toMatchObject({
        assignmentType: 'OWN_ASSET', trackingProvider: 'DRIVER_APP', carrierName: null,
        pickupDriverId: 'drv-1', deliveryDriverId: 'drv-1', truckId: 'trk-7', trailerNumber: 'TR-9',
        activeLoadCarrierId: leg.id, rate: 150000, aljexId: 'A1', readyToInvoice: false,
        pickupAppt: PICKUP.appt, deliveryAppt: DELIVERY.appt,
      })
      expect(stopsOf(loadId).every((s) => s.driverId === 'drv-1')).toBe(true)
      expect(auditOf('ASSIGN_ASSET')).toHaveLength(1)
    })

    it('is a no-op when the same driver, truck and trailer are booked again', async () => {
      const { loadId } = await openLoad()
      const input = { loadId, driverId: 'drv-1', truckId: 'trk-7', truckNumber: '107', trailerNumber: 'TR-9' }
      await call('ASSIGN_ASSET', input)
      const before = snapshot()
      await call('ASSIGN_ASSET', input)
      expect(snapshot()).toBe(before)
      expect(legsOf(loadId)).toHaveLength(1)
    })

    it('changes the driver: old leg bounced, mirrors and colours move, the change is audited', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', truckId: 'trk-7' })
      table(TABLES.load).set(loadId, {
        ...loadRow(loadId), colorKey: 'driver-3',
        stops: JSON.stringify(stopsOf(loadId).map((s) => ({ ...s, colorKey: 'driver-3' }))),
      })
      const oldLeg = activeLeg(loadId)
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-2', truckId: 'trk-8' })

      expect(legsOf(loadId).find((c) => c.id === oldLeg.id)).toMatchObject({ status: 'BOUNCED', removalReason: 'REASSIGNED' })
      expect(activeLeg(loadId)).toMatchObject({ driverId: 'drv-2', driverName: 'Driver Two' })
      const load = loadRow(loadId)
      expect(load).toMatchObject({ pickupDriverId: 'drv-2', deliveryDriverId: 'drv-2', truckId: 'trk-8', colorKey: null })
      expect(stopsOf(loadId).every((s) => s.driverId === 'drv-2' && s.colorKey === null)).toBe(true)

      const [audit] = auditOf('CHANGE_ASSET_DRIVER')
      const changes = JSON.parse(String(audit.changes)) as Row
      expect(changes.driver).toEqual({ from: 'Driver One (drv-1)', to: 'Driver Two (drv-2)' })
      expect(changes.previousLegId).toBe(oldLeg.id)
      expect((changes.payLock as Row).state).toBe('OPEN')
    })

    it('does not flatten a relay unless asked', async () => {
      const { loadId } = await openLoad()
      table(TABLES.load).set(loadId, {
        ...loadRow(loadId),
        stops: JSON.stringify([{ ...PICKUP, driverId: 'drv-1' }, { ...DELIVERY, driverId: 'drv-2' }]),
      })
      const before = snapshot()
      await expect(call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' }))
        .rejects.toThrow('This load runs as a relay (Driver One → Driver Two). Booking one driver puts them on every stop. Confirm to continue.')
      expect(snapshot()).toBe(before)
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', flattenSplit: true })
      expect(stopsOf(loadId).every((s) => s.driverId === 'drv-1')).toBe(true)
    })
  })

  describe('pay lock', () => {
    // Fixture delivery is 2026-03-03 (pay week Sun 03-01..Sat 03-07).
    const closeWeek = (): void => { vi.setSystemTime(new Date('2026-03-15T12:00:00.000Z')) }

    it('refuses a non-admin on a closed pay week, and writes nothing', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      closeWeek()
      const before = snapshot()
      await expect(call('ASSIGN_ASSET', { loadId, driverId: 'drv-2' }))
        .rejects.toThrow("Delivered 2026-03-03: that pay week has closed. Changing the driver would move this load between Driver One's and Driver Two's settlements. An owner or ADMIN can do it.")
      expect(snapshot()).toBe(before)
      expect(loadRow(loadId).deliveryDriverId).toBe('drv-1')
    })

    it('locks the first assignment on a closed week too', async () => {
      const { loadId } = await openLoad()
      closeWeek()
      await expect(call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })).rejects.toThrow(/pay week has closed/)
    })

    it('lets an admin through with or without a reason, and audits it', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      closeWeek()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-2' }, ADMIN)
      expect(loadRow(loadId).deliveryDriverId).toBe('drv-2')
      const changes = JSON.parse(String(auditOf('CHANGE_ASSET_DRIVER')[0].changes)) as { payLock: Row }
      expect(changes.payLock).toEqual({ state: 'CLOSED_WEEK_OVERRIDE', deliveryDate: '2026-03-03', reason: '(no reason given)' })
    })

    it('keeps a typed reason on the audit row', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      closeWeek()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-2', payOverrideReason: 'Wrong driver was booked' }, ADMIN)
      const changes = JSON.parse(String(auditOf('CHANGE_ASSET_DRIVER')[0].changes)) as { payLock: Row }
      expect(changes.payLock).toEqual({ state: 'CLOSED_WEEK_OVERRIDE', deliveryDate: '2026-03-03', reason: 'Wrong driver was booked' })
    })

    it('audits the override on a first assignment, where there is no previous driver to change', async () => {
      const { loadId } = await openLoad()
      closeWeek()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', payOverrideReason: 'Booked after the week closed' }, ADMIN)
      expect(auditOf('CHANGE_ASSET_DRIVER')).toHaveLength(0)
      const changes = JSON.parse(String(auditOf('ASSIGN_ASSET')[0].changes)) as { payLock: Row }
      expect(changes.payLock).toEqual({ state: 'CLOSED_WEEK_OVERRIDE', deliveryDate: '2026-03-03', reason: 'Booked after the week closed' })
    })

    it('refuses even an admin when the load is already on a box-truck settlement', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      table(TABLES.boxTrip).set('bt-1', { id: 'bt-1', driverId: 'drv-1', periodStart: '2026-02-25', loadId })
      const before = snapshot()
      await expect(call('ASSIGN_ASSET', { loadId, driverId: 'drv-2', payOverrideReason: 'Wrong driver was booked' }, ADMIN))
        .rejects.toThrow("This load is already on Driver One's box-truck settlement (period starting 2026-02-25). Remove it from that settlement first, then change the driver.")
      expect(snapshot()).toBe(before)
    })

    it('leaves the current week and the future open', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-2' })
      expect(loadRow(loadId).deliveryDriverId).toBe('drv-2')
    })

    it('does not lock a duplicate-created copy', async () => {
      const { shipmentId, loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      closeWeek()
      await call('DUPLICATE_SHIPMENT', {
        shipmentId, keepDriver: true,
        copies: [{ pickupAppt: '2026-03-09T13:00:00.000Z', deliveryAppt: '2026-03-10T13:00:00.000Z' }],
      })
      const copy = [...table(TABLES.load).values()].find((l) => l.shipmentId !== shipmentId)!
      expect(copy.assignmentType).toBe('OWN_ASSET')
    })
  })

  describe('gates', () => {
    it('refuses to dispatch a driverless Ivan Cartage load, and one whose driver is inactive', async () => {
      const { loadId, shipmentId } = await openLoad()
      makeDriverless(loadId)
      table(TABLES.carrier).set('lcr-nobody', {
        id: 'lcr-nobody', loadId, shipmentId, kind: 'OWN_ASSET', status: 'ACTIVE', sequence: 1,
        createdAt: '2026-03-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z',
      })
      const dispatch = (): Promise<Row> => call('DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T12:00:00.000Z' })
      // No leg at all: the driver message, not "nobody on it".
      table(TABLES.carrier).delete('lcr-nobody')
      await expect(dispatch()).rejects.toThrow('Ivan Cartage load: pick the driver before dispatching (Carrier/Driver tab → Assign driver).')
      table(TABLES.carrier).set('lcr-nobody', {
        id: 'lcr-nobody', loadId, shipmentId, kind: 'OWN_ASSET', status: 'ACTIVE', sequence: 1,
        createdAt: '2026-03-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z',
      })
      await expect(dispatch()).rejects.toThrow('Ivan Cartage load: pick the driver before dispatching (Carrier/Driver tab → Assign driver).')

      table(TABLES.carrier).delete('lcr-nobody')
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      table(TABLES.driver).set('drv-1', { ...table(TABLES.driver).get('drv-1')!, active: false })
      await expect(dispatch()).rejects.toThrow('Driver One is inactive: pick an active driver before dispatching.')
      table(TABLES.driver).set('drv-1', { ...table(TABLES.driver).get('drv-1')!, active: true })

      await call('DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T12:00:00.000Z', driverName: 'Typed Name' })
      expect(loadRow(loadId).status).toBe('DISPATCHED')
      expect(activeLeg(loadId).driverName).toBe('Driver One')
    })

    it('refuses Delivered with nobody on the load, but accepts an inactive driver', async () => {
      const { loadId } = await openLoad()
      makeDriverless(loadId, 'UNLOADING')
      await expect(call('SET_LOAD_STATUS', { loadId, status: 'DELIVERED' }))
        .rejects.toThrow('Ivan Cartage load: pick the driver before marking it delivered (Carrier/Driver tab → Assign driver).')
      expect(loadRow(loadId).status).toBe('UNLOADING')

      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      table(TABLES.driver).set('drv-1', { ...table(TABLES.driver).get('drv-1')!, active: false })
      await call('SET_LOAD_STATUS', { loadId, status: 'DELIVERED' })
      expect(loadRow(loadId).status).toBe('DELIVERED')
    })

    it('refuses departing the last delivery with nobody on the load and writes no tracking row', async () => {
      const { loadId } = await openLoad()
      makeDriverless(loadId, 'UNLOADING')
      const departed = '2026-03-03T16:00:00.000Z'
      table(TABLES.load).set(loadId, {
        ...loadRow(loadId),
        stops: JSON.stringify([
          { ...PICKUP, arrivedAt: '2026-03-02T13:00:00.000Z', departedAt: '2026-03-02T14:00:00.000Z' },
          { ...DELIVERY, arrivedAt: '2026-03-03T13:00:00.000Z' },
        ]),
      })
      const checkCalls = table(TABLES.checkCall).size
      await expect(call('UPDATE_STOP', {
        loadId, expectedUpdatedAt: loadRow(loadId).updatedAt, op: 'SET_TIMES', stopId: DELIVERY.id,
        patch: { departedAt: departed },
      })).rejects.toThrow('Ivan Cartage load: pick the driver before marking it delivered (Carrier/Driver tab → Assign driver).')
      expect(table(TABLES.checkCall).size).toBe(checkCalls)
      expect(loadRow(loadId).status).toBe('UNLOADING')
    })

    it('refuses to release a delivered driverless load to accounting', async () => {
      const { loadId, shipmentId, orderId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      for (const status of ['DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
        await call('SET_LOAD_STATUS', { loadId, status })
      }
      for (const type of ['BOL', 'POD']) {
        table(TABLES.shipmentDocument).set(`doc-${type}`, {
          id: `doc-${type}`, shipmentId, loadId, type, status: 'ACTIVE', name: `${type}.pdf`,
          uploadedAt: '2026-03-03T18:00:00.000Z', createdAt: '2026-03-03T18:00:00.000Z', updatedAt: '2026-03-03T18:00:00.000Z',
        })
      }
      table(TABLES.load).set(loadId, { ...loadRow(loadId), deliveryDriverId: null, pickupDriverId: null })
      await expect(call('SET_AR_STATUS', { orderId, status: 'UNBILLED' }))
        .rejects.toThrow(/Not ready for accounting: .*Missing driver/)
    })

    it('leaves a brokered load exactly as it was: no driver asked at dispatch or delivery', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_CARRIER', { loadId, carrierName: 'Swift', carrierRateCents: 100_000 })
      const assignment = [...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!
      table(TABLES.carrier).set(String(assignment.id), { ...assignment, driverName: 'Yuri', driverPhone: '+12245550137', truckNumber: '4471', trailerNumber: 'T-88' })
      await call('DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T12:00:00.000Z' })
      for (const status of ['LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
        await call('SET_LOAD_STATUS', { loadId, status })
      }
      expect(loadRow(loadId).status).toBe('DELIVERED')
    })

    it('does not gate a voided own-asset load', async () => {
      const { loadId, shipmentId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      await voidCall(shipmentId)
      // The void keeps assignmentType by design; the gate must still treat it as exempt.
      await expect(call('SET_LOAD_STATUS', { loadId, status: 'DELIVERED' })).rejects.not.toThrow(/Ivan Cartage load/)
    })
  })

  describe('stop edits and copies', () => {
    it('gives a stop added to a booked Ivan Cartage load the leg\u2019s driver and truck', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', truckId: 'trk-7' })
      await call('UPDATE_STOP', {
        loadId, expectedUpdatedAt: loadRow(loadId).updatedAt, op: 'ADD',
        patch: { type: 'delivery', name: 'SECOND DROP', city: 'ST LOUIS, MO', appt: '2026-03-04T13:00:00.000Z' },
      })
      const stops = stopsOf(loadId)
      expect(stops).toHaveLength(3)
      expect(stops.every((s) => s.driverId === 'drv-1' && s.truckId === 'trk-7')).toBe(true)
      expect(loadRow(loadId).deliveryDriverId).toBe('drv-1')
    })

    it('leaves a delivered load\u2019s stops alone', async () => {
      const { loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1' })
      table(TABLES.load).set(loadId, { ...loadRow(loadId), status: 'DELIVERED' })
      await call('UPDATE_STOP', {
        loadId, expectedUpdatedAt: loadRow(loadId).updatedAt, op: 'ADD',
        patch: { type: 'delivery', name: 'SECOND DROP', city: 'ST LOUIS, MO', appt: '2026-03-04T13:00:00.000Z' },
      })
      expect(stopsOf(loadId).filter((s) => !s.driverId)).toHaveLength(1)
    })

    it('duplicates with the driver as a first-class Ivan Cartage load, and a bare truck stays uncovered', async () => {
      const { shipmentId, loadId } = await openLoad()
      await call('ASSIGN_ASSET', { loadId, driverId: 'drv-1', truckId: 'trk-7' })
      const copies = [{ pickupAppt: '2026-03-09T13:00:00.000Z', deliveryAppt: '2026-03-10T13:00:00.000Z' }]
      await call('DUPLICATE_SHIPMENT', { shipmentId, keepDriver: true, copies })
      const copy = [...table(TABLES.load).values()].find((l) => l.shipmentId !== shipmentId)!
      expect(copy).toMatchObject({ assignmentType: 'OWN_ASSET', status: 'BOOKED', deliveryDriverId: 'drv-1' })
      expect(activeLeg(String(copy.id))).toMatchObject({ kind: 'OWN_ASSET', driverId: 'drv-1', driverName: 'Driver One' })

      // A source with a truck but no driver anywhere does not become an Ivan Cartage load.
      table(TABLES.load).set(loadId, {
        ...loadRow(loadId), truckId: 'trk-7',
        stops: JSON.stringify(stopsOf(loadId).map((s) => ({ ...s, driverId: null }))),
        pickupDriverId: null, deliveryDriverId: null,
      })
      await call('DUPLICATE_SHIPMENT', { shipmentId, keepDriver: true, copies })
      const bare = [...table(TABLES.load).values()].find((l) => l.shipmentId !== shipmentId && l.id !== copy.id)!
      expect(bare.assignmentType).toBe('NEED_TO_COVER')
    })

    it('refuses ASSIGN_CARRIER with Ivan Cartage typed as the carrier', async () => {
      const { loadId } = await openLoad()
      await expect(call('ASSIGN_CARRIER', { loadId, carrierName: 'Ivan Cartage' }))
        .rejects.toThrow('Ivan Cartage is our own fleet. Use "Book Ivan Cartage (own fleet)" and pick the driver.')
      await expect(call('ASSIGN_CARRIER', { loadId, carrierName: 'IVAN  CARTAGE LLC' })).rejects.toThrow(/own fleet/)
      await call('ASSIGN_CARRIER', { loadId, carrierName: 'Swift' })
      expect(loadRow(loadId).assignmentType).toBe('CARRIER')
    })
  })
})

// ── Step AB: spot request link, prospect promotion ──

describe('Step AB — SAVE_QUOTE spotRequestId', () => {
  it('stores it on create, keeps it through an edit, and refuses a different one', async () => {
    const created = await newQuote({ spotRequestId: 'sr:user-1:msg_abc-1' })
    expect(created.spotRequestId).toBe('sr:user-1:msg_abc-1')

    await call('SAVE_QUOTE', { quoteId: created.id, expectedVersion: 1, miles: 500 }, QUOTER)
    expect(quoteRow(String(created.id)).spotRequestId).toBe('sr:user-1:msg_abc-1')

    await expect(
      call('SAVE_QUOTE', { quoteId: created.id, spotRequestId: 'sr:user-1:other' }, QUOTER),
    ).rejects.toThrow(/keeps the spot request/)
    expect(quoteRow(String(created.id)).spotRequestId).toBe('sr:user-1:msg_abc-1')
  })

  it('rejects a malformed id and leaves ordinary quotes without the field', async () => {
    await expect(newQuote({ spotRequestId: 'not-an-id' })).rejects.toThrow(/valid spot request id/)
    expect((await newQuote()).spotRequestId).toBeUndefined()
  })
})

describe('Step AB — a prospect is promoted on its first shipment', () => {
  const auditOf = (action: string) => [...table(TABLES.audit).values()].filter((row) => row.action === action)

  it('CREATE_SHIPMENT promotes every lead stage to ACTIVE, ignoring requireCustomerApproval', async () => {
    seedSettings({ requireCustomerApproval: true })
    for (const stage of ['NEW', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NURTURING']) {
      seedCustomer({ status: stage })
      const bundle = (await call('CREATE_SHIPMENT', { customerId: 'cus-1' })) as { shipment: Row }
      expect(bundle.shipment.customerId).toBe('cus-1')
      expect(table(TABLES.customer).get('cus-1')).toMatchObject({ status: 'ACTIVE', active: true, statusReason: 'FIRST_SHIPMENT' })
    }
    expect(auditOf('PROMOTE_PROSPECT')).toHaveLength(5)
    expect(JSON.parse(String(auditOf('PROMOTE_PROSPECT')[0].changes))).toMatchObject({ from: 'NEW', via: 'CREATE_SHIPMENT' })
  })

  it('never promotes PENDING, BLOCKED or CLOSED, and keeps the existing refusal', async () => {
    for (const status of ['PENDING', 'BLOCKED', 'CLOSED']) {
      seedCustomer({ status })
      await expect(call('CREATE_SHIPMENT', { customerId: 'cus-1' })).rejects.toThrow(/not an active customer/)
      expect(table(TABLES.customer).get('cus-1')!.status).toBe(status)
    }
    expect(auditOf('PROMOTE_PROSPECT')).toHaveLength(0)
  })

  it('leaves an ACTIVE customer alone and writes no promotion', async () => {
    await call('CREATE_SHIPMENT', { customerId: 'cus-1' })
    expect(auditOf('PROMOTE_PROSPECT')).toHaveLength(0)
    expect(table(TABLES.customer).get('cus-1')!.statusReason).toBeUndefined()
  })

  it('CONVERT_QUOTE promotes a quoted prospect and builds the shipment', async () => {
    seedCustomer({ status: 'NEW' })
    const quote = await sentQuote()
    expect(table(TABLES.customer).get('cus-1')!.status).toBe('QUOTED')
    const result = (await call('CONVERT_QUOTE', {
      quoteId: quote.id,
      expectedVersion: quoteRow(String(quote.id)).version,
      acceptedVia: 'EMAIL',
    }, QUOTER)) as { bundle: { shipment: Row } }
    expect(result.bundle.shipment.customerId).toBe('cus-1')
    expect(table(TABLES.customer).get('cus-1')).toMatchObject({ status: 'ACTIVE', statusReason: 'FIRST_SHIPMENT' })
    expect(JSON.parse(String(auditOf('PROMOTE_PROSPECT')[0].changes))).toMatchObject({ from: 'QUOTED', via: 'CONVERT_QUOTE' })
  })

  it('still runs the credit gate after promoting, and keeps the promotion when the conversion is refused', async () => {
    seedCustomer({ status: 'NEW' })
    const quote = await sentQuote()
    seedCustomer({ status: 'QUOTED', creditHoldFlag: true })
    await expect(
      call('CONVERT_QUOTE', { quoteId: quote.id, expectedVersion: quoteRow(String(quote.id)).version }, QUOTER),
    ).rejects.toThrow(/credit/i)
    expect(table(TABLES.customer).get('cus-1')!.status).toBe('ACTIVE')
    expect(quoteRow(String(quote.id)).status).toBe('QUOTED')
    expect([...table(TABLES.shipment).values()]).toHaveLength(0)
  })
})

// ── Step AH — Aljex-parity order form backend ────────────────────────────────

describe('Step AH — SAVE_ORDER_FORM', () => {
  const IMPORTED_FLAGS = {
    escort: true,
    oversize: true,
    permit: true,
    blind: true,
    sealRequired: true,
    tempControl: true,
    customsBond: 'Y',
    palletsIn: 6,
    palletsOut: 3,
    form: { v: 1, ship: { truckMiles: 700 } },
  }

  function seedImportedFlags(orderId: string): void {
    const order = table(TABLES.order).get(orderId)!
    table(TABLES.order).set(orderId, { ...order, specialRequirements: { ...IMPORTED_FLAGS, team: false } })
  }

  it('keeps an Aljex-imported order\'s flags through the order editor\'s five-key save', async () => {
    const { shipmentId, orderId } = await createDraft()
    seedImportedFlags(orderId)
    await saveForm(shipmentId, {
      order: { equipmentType: "53' VAN", specialRequirements: { team: true, tarps: false, straps: false, liftgate: false, hazmat: false } },
    })
    expect(table(TABLES.order).get(orderId)!.specialRequirements).toMatchObject({ ...IMPORTED_FLAGS, team: true })
  })

  it('also keeps them when the save carries no specialRequirements at all', async () => {
    const { shipmentId, orderId } = await createDraft()
    seedImportedFlags(orderId)
    await saveForm(shipmentId)
    expect(table(TABLES.order).get(orderId)!.specialRequirements).toMatchObject(IMPORTED_FLAGS)
  })

  it('clears one flag on an explicit null and all of them on a null payload', async () => {
    const { shipmentId, orderId } = await createDraft()
    seedImportedFlags(orderId)
    await saveForm(shipmentId, { order: { equipmentType: "53' VAN", specialRequirements: { escort: null } } })
    const sr = table(TABLES.order).get(orderId)!.specialRequirements as Row
    expect(sr).not.toHaveProperty('escort')
    expect(sr.oversize).toBe(true)
    await saveForm(shipmentId, { order: { equipmentType: "53' VAN", specialRequirements: null } })
    expect(table(TABLES.order).get(orderId)!.specialRequirements).toBeNull()
  })

  it('draftSave skips the equipment and required-reference rules; the same payload without it is refused', async () => {
    seedCustomer({ requiredReferences: [{ code: 'PO', level: 'ORDER', display: true, countOnNewOrder: 1 }] })
    const { shipmentId } = await createDraft()
    await expect(saveForm(shipmentId, { order: {} })).rejects.toThrow(/PO reference|equipment type/)
    const bundle = (await saveForm(shipmentId, { order: {}, draftSave: true })) as { shipment: Row }
    expect(bundle.shipment.status).toBe('DRAFT')
  })

  it('SUBMIT_ORDER strips draftSave, so a submit still needs equipment', async () => {
    const { shipmentId } = await createDraft()
    await saveForm(shipmentId, { order: {}, draftSave: true })
    await expect(
      call('SUBMIT_ORDER', {
        shipmentId,
        expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt,
        order: {},
        stops: [PICKUP, DELIVERY],
        draftSave: true,
      }),
    ).rejects.toThrow(/equipment type/)
    expect(table(TABLES.shipment).get(shipmentId)!.status).toBe('DRAFT')
  })

  it('writes the new load fields and shipment OSD, and leaves omitted keys alone', async () => {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId, {
      loadFields: { pieces: 12, piecesUnit: 'pallets', cargoValueCents: 500_000, hot: true, notes: 'dock early' },
      shipmentFlags: { osd: true },
    })
    expect(table(TABLES.load).get(loadId)!).toMatchObject({
      pieces: 12, piecesUnit: 'pallets', cargoValueCents: 500_000, hot: true, notes: 'dock early',
    })
    expect(table(TABLES.shipment).get(shipmentId)!.osd).toBe(true)
    await saveForm(shipmentId, { loadFields: { pieces: 14 } })
    expect(table(TABLES.load).get(loadId)!).toMatchObject({ pieces: 14, piecesUnit: 'pallets', hot: true })
    await saveForm(shipmentId, { loadFields: { notes: null } })
    expect(table(TABLES.load).get(loadId)!.notes).toBeNull()
  })

  it('links a quote of the same customer and refuses another customer\'s or an already-linked one', async () => {
    const { shipmentId, orderId } = await createDraft()
    table(TABLES.quote).set('Q1', { id: 'Q1', customerId: 'cus-1', amountCents: 123_000 })
    table(TABLES.quote).set('Q2', { id: 'Q2', customerId: 'cus-other', amountCents: 1 })
    table(TABLES.quote).set('Q3', { id: 'Q3', customerId: 'cus-1', amountCents: 1, orderId: 'ord-elsewhere' })
    await expect(saveForm(shipmentId, { order: { equipmentType: "53' VAN", quoteId: 'Q2' } })).rejects.toThrow(/different customer/)
    await expect(saveForm(shipmentId, { order: { equipmentType: "53' VAN", quoteId: 'Q3' } })).rejects.toThrow(/already linked/)
    await saveForm(shipmentId, { order: { equipmentType: "53' VAN", quoteId: 'Q1' } })
    expect(table(TABLES.order).get(orderId)!).toMatchObject({ quoteId: 'Q1', quoteNumber: 'Q1', quoteAmountCents: 123_000 })
    await saveForm(shipmentId, { order: { equipmentType: "53' VAN", quoteId: null } })
    expect(table(TABLES.order).get(orderId)!.quoteId).toBeNull()
  })
})

describe('Step AH — UPDATE_ORDER_DETAILS', () => {
  async function openShipment(): Promise<{ shipmentId: string; loadId: string; orderId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId, {
      loadFields: { miles: 500 },
      charges: [{ side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'PER_MILE', rateCents: 400, sortOrder: 0 }],
    })
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }

  function update(shipmentId: string, extra: Row, identity: unknown = DISPATCHER): Promise<Row> {
    return call(
      'UPDATE_ORDER_DETAILS',
      { shipmentId, expectedUpdatedAt: table(TABLES.shipment).get(shipmentId)!.updatedAt, ...extra },
      identity,
    )
  }

  it('refuses a draft and points at SAVE_ORDER_FORM', async () => {
    const { shipmentId } = await createDraft()
    await expect(update(shipmentId, { order: { internalNotes: 'x' } })).rejects.toThrow(/SAVE_ORDER_FORM/)
  })

  it('refuses a voided shipment', async () => {
    const { shipmentId } = await openShipment()
    table(TABLES.shipment).set(shipmentId, { ...table(TABLES.shipment).get(shipmentId)!, voidedAt: '2026-03-05T00:00:00.000Z' })
    await expect(update(shipmentId, { order: { internalNotes: 'x' } })).rejects.toThrow(/void/i)
  })

  it.each([
    [{ order: { mode: 'LTL' } }, /mode/],
    [{ stops: [] }, /UPDATE_STOP/],
    [{ charges: [] }, /RECALC_CHARGES/],
    [{ customerId: 'cus-2' }, /SET_SHIPMENT_CUSTOMER/],
  ])('refuses keys another action owns (%j)', async (extra, message) => {
    const { shipmentId } = await openShipment()
    await expect(update(shipmentId, extra as Row)).rejects.toThrow(message)
  })

  it('refuses a stale expectedUpdatedAt', async () => {
    const { shipmentId } = await openShipment()
    await expect(
      call('UPDATE_ORDER_DETAILS', { shipmentId, expectedUpdatedAt: '1999-01-01T00:00:00.000Z', order: { internalNotes: 'x' } }),
    ).rejects.toThrow(/changed by someone else/)
  })

  it('keeps miles/weight locked once frozen without an invoice, and lets a note edit through', async () => {
    const { shipmentId, loadId } = await openShipment()
    const financials = table(TABLES.financials).get(loadId)!
    table(TABLES.financials).set(loadId, { ...financials, frozenAt: '2026-03-10T00:00:00.000Z' })
    await expect(update(shipmentId, { loadFields: { miles: 900 } })).rejects.toThrow(/frozen/)
    // Resending the value it already has is not a change.
    await update(shipmentId, { loadFields: { miles: 500, notes: 'same miles' } })
    await update(shipmentId, { order: { internalNotes: 'still editable' } })
  })

  it('post-invoice: refuses without a reason, then allows the change and audits it on shipment, order and invoice', async () => {
    const { shipmentId, orderId, loadId } = await openShipment()
    table(TABLES.financials).set(loadId, { ...table(TABLES.financials).get(loadId)!, frozenAt: '2026-03-10T00:00:00.000Z' })
    table(TABLES.order).set(orderId, { ...table(TABLES.order).get(orderId)!, invoiceId: 'inv-1', invoiceNumber: '20001', arStatus: 'UNPAID' })
    const auditsBefore = table(TABLES.audit).size
    await expect(update(shipmentId, { order: { references: [] } })).rejects.toThrow(/REASON_REQUIRED/)
    await expect(update(shipmentId, { order: { references: [] }, changeReason: '  no ' })).rejects.toThrow(/REASON_REQUIRED/)
    expect(table(TABLES.audit).size).toBe(auditsBefore)
    await update(shipmentId, { order: { internalNotes: 'corrected' }, changeReason: 'Customer asked for a note fix' })
    expect(table(TABLES.order).get(orderId)!.internalNotes).toBe('corrected')
    const entries = [...table(TABLES.audit).values()].filter((r) => r.action === 'POST_INVOICE_CHANGE')
    expect(entries.map((r) => `${r.entityType}:${r.entityId}`).sort()).toEqual([`Invoice:inv-1`, `ORDER:${orderId}`, `SHIPMENT:${shipmentId}`].sort())
    const body = JSON.parse(String(entries[0]!.changes))
    expect(body).toMatchObject({ reason: 'Customer asked for a note fix', sourceAction: 'UPDATE_ORDER_DETAILS', invoiceId: 'inv-1' })
    expect(body.after.order.internalNotes).toBe('corrected')
    expect(entries[0]!.user).toBeTruthy()
  })

  it('post-invoice: a reason also steps the frozen-financials guard aside, and the wire cannot forge the bypass', async () => {
    const { shipmentId, orderId, loadId } = await openShipment()
    table(TABLES.financials).set(loadId, { ...table(TABLES.financials).get(loadId)!, frozenAt: '2026-03-10T00:00:00.000Z' })
    // frozen but not invoiced: the forged flag is stripped and the lock still holds
    await expect(update(shipmentId, { loadFields: { miles: 900 }, postInvoiceChange: true })).rejects.toThrow(/frozen/)
    table(TABLES.order).set(orderId, { ...table(TABLES.order).get(orderId)!, invoiceId: 'inv-1', arStatus: 'PAID' })
    await update(shipmentId, { loadFields: { miles: 900 }, changeReason: 'Miles were wrong on the BOL' })
    expect(table(TABLES.load).get(loadId)!.miles).toBe(900)
  })

  it('writes extras and notes, refreshes the search key, and audits key names only', async () => {
    const { shipmentId, orderId, loadId } = await openShipment()
    const bundle = (await update(shipmentId, {
      order: {
        internalNotes: 'SECRET-NOTE-TEXT',
        references: [{ code: 'PO', label: 'PO', value: 'PO-AH-7788', level: 'ORDER', visibility: 'CUSTOMER' }],
        specialRequirements: { fsma: true, form: { v: 1, customer: { emails: ['secret.person@example.com'] } } },
      },
      loadFields: { commodity: 'WIDGETS', hot: true },
      shipmentFlags: { osd: true },
    })) as { shipment: Row }
    const order = table(TABLES.order).get(orderId)!
    expect(order.internalNotes).toBe('SECRET-NOTE-TEXT')
    expect(order.specialRequirements).toMatchObject({ fsma: true })
    expect(table(TABLES.load).get(loadId)!).toMatchObject({ commodity: 'WIDGETS', hot: true })
    expect(bundle.shipment.osd).toBe(true)
    expect(String(table(TABLES.shipment).get(shipmentId)!.searchKey).toLowerCase()).toContain('po-ah-7788')
    const audit = [...table(TABLES.audit).values()].find((row) => row.action === 'UPDATE_ORDER_DETAILS')!
    expect(audit).toBeDefined()
    expect(String(audit.changes)).toContain('internalNotes')
    expect(String(audit.changes)).not.toMatch(/SECRET|secret\.person|WIDGETS|PO-AH/)
  })

  it('re-prices a PER_MILE charge when the miles change', async () => {
    const { shipmentId, orderId, loadId } = await openShipment()
    expect(table(TABLES.order).get(orderId)!.revenueCents).toBe(200_000)
    await update(shipmentId, { loadFields: { miles: 600 } })
    const line = [...table(TABLES.charge).values()].find((c) => c.side === 'CUSTOMER' && c.code === 'LINEHAUL')!
    expect(line.amountCents).toBe(240_000)
    expect(table(TABLES.order).get(orderId)!.revenueCents).toBe(240_000)
    expect(table(TABLES.load).get(loadId)!).toMatchObject({ miles: 600, rate: 240_000 })
    expect(table(TABLES.financials).get(loadId)!.revenueCents).toBe(240_000)
  })

  it('needs page-loads or page-tms: an outsider is refused, a page-tms non-admin passes', async () => {
    const { shipmentId } = await openShipment()
    await expect(update(shipmentId, { order: { internalNotes: 'x' } }, OUTSIDER)).rejects.toThrow(/Forbidden/)
    await update(shipmentId, { order: { internalNotes: 'x' } }, TMS_USER)
  })
})

describe('Step AH — UPDATE_LOAD_CARRIER_DETAILS', () => {
  async function covered(): Promise<{ shipmentId: string; loadCarrierId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    await call('ASSIGN_CARRIER', { loadId: ids.loadId, carrierName: 'SWIFT', carrierRateCents: 180_000 })
    const loadCarrierId = String([...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!.id)
    return { shipmentId: ids.shipmentId, loadCarrierId }
  }

  function details(loadCarrierId: string, extra: Row, identity: unknown = DISPATCHER): Promise<Row> {
    return call(
      'UPDATE_LOAD_CARRIER_DETAILS',
      { loadCarrierId, expectedUpdatedAt: table(TABLES.carrier).get(loadCarrierId)!.updatedAt, ...extra },
      identity,
    )
  }

  it('writes the seal, trip and driver fields without touching the money', async () => {
    const { loadCarrierId } = await covered()
    const before = table(TABLES.carrier).get(loadCarrierId)!
    await details(loadCarrierId, { sealNumber: 'SEAL-9', tripNumber: 'T-55', driverName: 'Pat Driver' })
    expect(table(TABLES.carrier).get(loadCarrierId)!).toMatchObject({
      sealNumber: 'SEAL-9', tripNumber: 'T-55', driverName: 'Pat Driver',
      carrierRateCents: before.carrierRateCents, costCents: before.costCents, status: 'ACTIVE',
    })
    await details(loadCarrierId, { sealNumber: null })
    expect(table(TABLES.carrier).get(loadCarrierId)!.sealNumber).toBeNull()
  })

  it('refuses money keys, a bounced row, an own-fleet row and a stale token', async () => {
    const { loadCarrierId } = await covered()
    await expect(details(loadCarrierId, { carrierRateCents: 1 })).rejects.toThrow(/carrierRateCents/)
    await expect(
      call('UPDATE_LOAD_CARRIER_DETAILS', { loadCarrierId, expectedUpdatedAt: '1999-01-01T00:00:00.000Z', sealNumber: 'x' }),
    ).rejects.toThrow(/changed by someone else/)
    const row = table(TABLES.carrier).get(loadCarrierId)!
    table(TABLES.carrier).set(loadCarrierId, { ...row, kind: 'OWN_ASSET' })
    await expect(details(loadCarrierId, { sealNumber: 'x' })).rejects.toThrow(/own-fleet/)
    table(TABLES.carrier).set(loadCarrierId, { ...row, status: 'BOUNCED' })
    await expect(details(loadCarrierId, { sealNumber: 'x' })).rejects.toThrow(/active carrier/)
  })

  it('refuses an outsider and lets a page-tms non-admin through', async () => {
    const { loadCarrierId } = await covered()
    await expect(details(loadCarrierId, { sealNumber: 'x' }, OUTSIDER)).rejects.toThrow(/Forbidden/)
    await details(loadCarrierId, { sealNumber: 'x' }, TMS_USER)
  })
})

describe('Step AH — UPDATE_STOP SET_DETAILS', () => {
  async function withStops(): Promise<{ loadId: string }> {
    const { shipmentId, loadId } = await createDraft()
    await saveForm(shipmentId, {
      stops: [
        { ...PICKUP, contact: { name: 'Dock', hours: '8-4' }, arrivedAt: '2026-03-02T13:05:00.000Z' },
        DELIVERY,
      ],
    })
    return { loadId }
  }

  function stopOf(loadId: string, id: string): Row {
    return (JSON.parse(String(table(TABLES.load).get(loadId)!.stops)) as Row[]).find((s) => s.id === id)!
  }

  it('sets instructions, pieces and weight and leaves times and contact hours intact', async () => {
    const { loadId } = await withStops()
    await call('UPDATE_STOP', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      op: 'SET_DETAILS',
      stopId: 'stp-pu',
      patch: { instructions: 'Dock 4, call first', pieces: 12, weightLbs: 9000 },
    })
    expect(stopOf(loadId, 'stp-pu')).toMatchObject({
      instructions: 'Dock 4, call first', pieces: 12, weightLbs: 9000,
      arrivedAt: '2026-03-02T13:05:00.000Z', contact: { name: 'Dock', hours: '8-4' },
    })
  })

  it('SET_LOCATION keeps contact.hours when it is not resent and takes new ones when it is', async () => {
    const { loadId } = await withStops()
    const send = (contact: Row): Promise<Row> => call('UPDATE_STOP', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      op: 'SET_LOCATION',
      stopId: 'stp-pu',
      patch: { name: 'DOCK CO', city: 'CHICAGO, IL', contact },
    })
    await send({ name: 'New Name', phone: '555-1' })
    expect(stopOf(loadId, 'stp-pu').contact).toMatchObject({ name: 'New Name', hours: '8-4' })
    await send({ name: 'New Name', hours: '6-2' })
    expect(stopOf(loadId, 'stp-pu').contact).toMatchObject({ hours: '6-2' })
  })

  it('SET_LOCATION never blanks the ZIP Build captured (Ryne 2026-11-16)', async () => {
    const { loadId } = await withStops()
    const load = table(TABLES.load).get(loadId)!
    const stops = (JSON.parse(String(load.stops)) as Row[]).map((s) => s.id === 'stp-pu'
      ? { ...s, locationId: 'loc-fab', address: { street: '1925 Enterprise Ct', city: 'LIBERTYVILLE', state: 'IL', zip: '60048' } }
      : s)
    table(TABLES.load).set(loadId, { ...load, stops: JSON.stringify(stops) })
    const send = (patch: Row): Promise<Row> => call('UPDATE_STOP', {
      loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, op: 'SET_LOCATION', stopId: 'stp-pu', patch,
    })
    // A caller that sends no address (the stop card's rename) keeps it.
    await send({ locationId: 'loc-fab', name: 'FabTech', city: 'LIBERTYVILLE, IL' })
    expect(stopOf(loadId, 'stp-pu').address).toMatchObject({ street: '1925 Enterprise Ct', zip: '60048' })
    // An address without the ZIP key keeps the ZIP; an explicit null clears it.
    await send({ locationId: 'loc-fab', name: 'FabTech', city: 'LIBERTYVILLE, IL', address: { street: '1925 Enterprise Court' } })
    expect(stopOf(loadId, 'stp-pu').address).toMatchObject({ street: '1925 Enterprise Court', zip: '60048' })
    await send({ locationId: 'loc-fab', name: 'FabTech', city: 'LIBERTYVILLE, IL', address: { zip: null } })
    expect(stopOf(loadId, 'stp-pu').address).toMatchObject({ zip: null })
    // A different place takes the address it was sent.
    await send({ locationId: 'loc-sai', name: 'SAI', city: 'ST CHARLES, IL', address: { street: '290 Kautz Road', city: 'ST CHARLES', state: 'IL', zip: '60174' } })
    expect(stopOf(loadId, 'stp-pu').address).toEqual({ street: '290 Kautz Road', city: 'ST CHARLES', state: 'IL', zip: '60174' })
  })
})

// ── Step AE: Push to DAT from a quote ────────────────────────────────────────

describe('POST_QUOTE_LOAD / UNPOST_QUOTE_LOAD routing and authorisation', () => {
  const seedQuote = () => table(TABLES.quote).set('Q-AE-1', {
    id: 'Q-AE-1', side: 'SELL', status: 'QUOTED', equipmentType: 'VAN', topSpendCents: 200_000,
    stops: [
      { type: 'pickup', sequence: 0, appt: '2026-11-10T15:00:00.000Z', city: 'Chicago, IL', address: { city: 'Chicago', state: 'IL', zip: '60601' } },
      { type: 'delivery', sequence: 1, appt: '2026-11-11T15:00:00.000Z', city: 'Dallas, TX', address: { city: 'Dallas', state: 'TX', zip: '75201' } },
    ],
  })

  it('lets the quote desk push a quote to DAT: a labelled STUB posting row, and unpost keeps it', async () => {
    seedQuote()
    const posted = (await call('POST_QUOTE_LOAD', { quoteId: 'Q-AE-1' }, QUOTER)) as { postings: Row[] }
    expect(posted.postings[0]).toMatchObject({ provider: 'DAT', mode: 'STUB', status: 'POSTED', shipmentId: 'quote:Q-AE-1' })
    expect(String(posted.postings[0].message)).toMatch(/STUB/)
    expect(table(TABLES.posting).get('post:quote:Q-AE-1:DAT')).toMatchObject({ status: 'POSTED', mode: 'STUB' })

    await call('UNPOST_QUOTE_LOAD', { quoteId: 'Q-AE-1' }, QUOTER)
    expect(table(TABLES.posting).get('post:quote:Q-AE-1:DAT')).toMatchObject({ status: 'UNPOSTED' })
  })

  it('refuses a caller with no quote, load or TMS grant', async () => {
    seedQuote()
    await expect(call('POST_QUOTE_LOAD', { quoteId: 'Q-AE-1' }, OUTSIDER)).rejects.toThrow(/Forbidden/)
    await expect(call('UNPOST_QUOTE_LOAD', { quoteId: 'Q-AE-1' }, OUTSIDER)).rejects.toThrow(/Forbidden/)
    expect(table(TABLES.posting).size).toBe(0)
  })
})

// ── Step AM — the cover flow and the carrier assignment ladder ───────────────

describe('Step AM — cover flow and assignment ladder', () => {
  const PDF = Buffer.from('%PDF-1.4 rate con').toString('base64')
  const FOUR = { driverName: 'Yuri Petrov', driverPhone: '+12245550137', truckNumber: '4471', trailerNumber: 'T-88' }

  /** A directory carrier with no findings, MyCarrierPackets-complete and ACTIVE unless overridden. */
  function carrierRow(extra: Row = {}): void {
    seedBookableCarrier('car-1', { mcpStatus: 'ACCEPTABLE', ...extra })
  }

  async function cover(loadId: string, input: Row = {}): Promise<Row> {
    return call('COVER_CARRIER', {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 180_000,
      ...input,
    })
  }

  const active = (): Row => [...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!
  const shipmentRung = (shipmentId: string): unknown => table(TABLES.shipment).get(shipmentId)!.carrierAssignmentStatus
  const loadRung = (loadId: string): unknown => table(TABLES.load).get(loadId)!.carrierAssignmentStatus
  /** What MyCarrierPackets' sync does when it activates the carrier. */
  const mcpActivates = (): void => {
    table(TABLES.carrierDirectory).set('car-1', { ...table(TABLES.carrierDirectory).get('car-1')!, status: 'ACTIVE' })
  }

  async function coveredPending(): Promise<{ shipmentId: string; loadId: string; loadCarrierId: string }> {
    const ids = await sourcingLoad()
    carrierRow({ status: 'PENDING', mcpStatus: 'INVITED', mcpInvitedAt: '2026-11-04T10:00:00.000Z' })
    await cover(ids.loadId)
    return { ...ids, loadCarrierId: String(active().id) }
  }

  async function coveredActive(): Promise<{ shipmentId: string; loadId: string; loadCarrierId: string }> {
    const ids = await sourcingLoad()
    carrierRow()
    await cover(ids.loadId)
    return { ...ids, loadCarrierId: String(active().id) }
  }

  function signedPdf(shipmentId: string, extra: Row = {}): string {
    const id = 'sdoc-signed-1'
    table(TABLES.shipmentDocument).set(id, {
      id, shipmentId, type: 'RATE_CON', status: 'ACTIVE', contentType: 'application/pdf', name: 'signed.pdf',
      s3Key: `shipments/${shipmentId}/signed.pdf`, ...extra,
    })
    return id
  }

  describe('COVER_CARRIER', () => {
    it('assigns an ACTIVE carrier at ASSIGNED_SETUP_COMPLETE, covers the load and mirrors the rung', async () => {
      const { shipmentId, loadId, loadCarrierId } = await coveredActive()
      const row = table(TABLES.carrier).get(loadCarrierId)!
      expect(row).toMatchObject({ kind: 'CARRIER', status: 'ACTIVE', assignmentStatus: 'ASSIGNED_SETUP_COMPLETE', rateConStatus: 'NOT_SENT' })
      expect(JSON.parse(String(row.assignmentTimes))).toEqual({ ASSIGNED_SETUP_COMPLETE: expect.any(String) })
      expect(table(TABLES.load).get(loadId)).toMatchObject({ status: 'BOOKED', assignmentType: 'CARRIER', activeLoadCarrierId: loadCarrierId })
      // Board 'Covered': the shipment is BOOKED with a carrier on it.
      expect(table(TABLES.shipment).get(shipmentId)!.status).toBe('BOOKED')
      expect(shipmentRung(shipmentId)).toBe('ASSIGNED_SETUP_COMPLETE')
      expect(loadRung(loadId)).toBe('ASSIGNED_SETUP_COMPLETE')
    })

    it('assigns a carrier still in MCP setup as ASSIGNED_SETUP_PENDING, with no paperwork findings asked yet', async () => {
      // No insurance and no documents on file: MyCarrierPackets has yet to collect them.
      const ids = await sourcingLoad()
      table(TABLES.carrierDirectory).set('car-1', {
        id: 'car-1', __typename: 'Carrier', name: 'NEW CARRIER', status: 'PENDING', mcNumber: '900001', mcpStatus: 'INVITED',
        mcpInvitedAt: '2026-11-04T10:00:00.000Z', createdBy: 'mcp-sync', updatedBy: 'mcp-sync',
        createdAt: '2026-11-04T10:00:00.000Z', updatedAt: '2026-11-04T10:00:00.000Z',
      })
      await cover(ids.loadId)
      expect(active()).toMatchObject({ assignmentStatus: 'ASSIGNED_SETUP_PENDING', carrierName: 'NEW CARRIER' })
      expect(table(TABLES.load).get(ids.loadId)!.status).toBe('BOOKED')
      expect(shipmentRung(ids.shipmentId)).toBe('ASSIGNED_SETUP_PENDING')
    })

    it('refuses a carrier that is not active until the setup packet has been sent', async () => {
      const { loadId } = await sourcingLoad()
      carrierRow({ status: 'PENDING', mcpStatus: 'NOT_INVITED' })
      await expect(cover(loadId)).rejects.toThrow(/has not been sent a MyCarrierPackets setup packet/)
      expect([...table(TABLES.carrier).values()]).toHaveLength(0)
      expect(table(TABLES.load).get(loadId)!.status).toBe('SOURCING')
    })

    it('refuses an UNACCEPTABLE packet outright, acknowledged or not', async () => {
      const { loadId } = await sourcingLoad()
      carrierRow({ mcpStatus: 'UNACCEPTABLE' })
      await expect(cover(loadId)).rejects.toThrow(/UNACCEPTABLE/)
      await expect(cover(loadId, { acknowledgeWarnings: ['MCP_UNACCEPTABLE'] })).rejects.toThrow(/UNACCEPTABLE/)
      expect([...table(TABLES.carrier).values()]).toHaveLength(0)
    })

    it('warns on a MODERATE packet: refused until MCP_MODERATE is acknowledged, then recorded', async () => {
      const { loadId } = await sourcingLoad()
      carrierRow({ mcpStatus: 'MODERATE' })
      await expect(cover(loadId)).rejects.toThrow(/Acknowledge these before booking: .*MODERATE/)
      await cover(loadId, { acknowledgeWarnings: ['MCP_MODERATE'] })
      expect(active().bookingWarnings).toEqual(['MCP_MODERATE'])
    })

    it('refuses INACTIVE and DO_NOT_USE carriers', async () => {
      const { loadId } = await sourcingLoad()
      carrierRow({ status: 'INACTIVE', mcpInvitedAt: 'x' })
      await expect(cover(loadId)).rejects.toThrow(/PENDING or REVIEW/)
      carrierRow({ status: 'DO_NOT_USE', mcpInvitedAt: 'x' })
      await expect(cover(loadId)).rejects.toThrow(/do not use/)
    })

    it('still keeps the whole booking gate for an ACTIVE carrier (an expired policy blocks)', async () => {
      const { loadId } = await sourcingLoad()
      carrierRow({ insurancePolicies: [{ id: 'i', type: 'CARGO', limitCents: 1, expiresAt: '2020-01-01T00:00:00.000Z' }] })
      await expect(cover(loadId)).rejects.toThrow(/insurance/i)
    })

    describe('admin compliance override', () => {
      const coverAs = (loadId: string, identity: unknown, input: Row = {}): Promise<Row> => call('COVER_CARRIER', {
        loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, carrierId: 'car-1', carrierRateCents: 180_000, ...input,
      }, identity)
      /** An ACTIVE carrier with no insurance on file at all, like an Aljex carrier MyCarrierPackets never synced. */
      const uninsured = (): void => carrierRow({ insurancePolicies: [] })

      it('offers the override to an admin only, through the [override:] marker', async () => {
        const { loadId } = await sourcingLoad()
        uninsured()
        await expect(coverAs(loadId, ADMIN)).rejects.toThrow(/\[override:INSURANCE_EXPIRED:AUTO_LIABILITY,INSURANCE_EXPIRED:CARGO\]$/)
        const plain = await coverAs(loadId, DISPATCHER).catch((e: Error) => e.message)
        expect(plain).toMatch(/cannot be assigned: No auto liability insurance/)
        expect(plain).not.toMatch(/\[override:/)
      })

      it('refuses an override from a non-admin, server side', async () => {
        const { loadId } = await sourcingLoad()
        uninsured()
        await expect(coverAs(loadId, DISPATCHER, { overrideReason: 'COI checked by phone' })).rejects.toThrow(/only an admin can override/)
        expect([...table(TABLES.carrier).values()]).toHaveLength(0)
      })

      it('refuses an admin override without a reason', async () => {
        const { loadId } = await sourcingLoad()
        uninsured()
        await expect(coverAs(loadId, ADMIN, { overrideReason: '  ' })).rejects.toThrow(/needs a reason/)
        expect([...table(TABLES.carrier).values()]).toHaveLength(0)
      })

      it('lets an admin cover past the insurance blocks with a reason, and records who, why and what', async () => {
        const { shipmentId, loadId } = await sourcingLoad()
        uninsured()
        const why = 'COI on file in MCP, sync pending'
        // One typed reason covers the "no cargo insurance on file" warning too: no second tick.
        await coverAs(loadId, ADMIN, { overrideReason: why })
        const row = active()
        expect(row.bookingWarnings).toEqual([
          'INSURANCE_UNVERIFIED', 'OVERRIDE:INSURANCE_EXPIRED:AUTO_LIABILITY', 'OVERRIDE:INSURANCE_EXPIRED:CARGO', 'OVERRIDE:INSURANCE_UNVERIFIED',
        ])
        const audits = [...table(TABLES.audit).values()]
        const onShipment = audits.find((a) => a.action === 'OVERRIDE_CARRIER_COMPLIANCE')!
        expect(onShipment).toMatchObject({ entityType: 'SHIPMENT', entityId: shipmentId, user: 'admin@bcatcorp.com' })
        expect(JSON.parse(String(onShipment.changes))).toMatchObject({ why, overridden: expect.stringMatching(/auto liability.*cargo/) })
        const cover = audits.find((a) => a.action === 'COVER_CARRIER')!
        expect(JSON.parse(String(cover.changes))).toMatchObject({
          overridden: ['INSURANCE_EXPIRED:AUTO_LIABILITY', 'INSURANCE_EXPIRED:CARGO', 'INSURANCE_UNVERIFIED'], overrideWhy: why,
        })
      })

      it('does not let the reason wave through other warnings: an UNACCEPTABLE rating still needs its own acknowledgement', async () => {
        const { loadId } = await sourcingLoad()
        carrierRow({ insurancePolicies: [], mcpStatus: 'UNACCEPTABLE' })
        await expect(coverAs(loadId, ADMIN, { overrideReason: 'COI in hand' })).rejects.toThrow(/Acknowledge these before booking: .*\[ack:MCP_UNACCEPTABLE\]/)
        await coverAs(loadId, ADMIN, { overrideReason: 'COI in hand', acknowledgeWarnings: ['MCP_UNACCEPTABLE'] })
        expect(active().bookingWarnings).toEqual(expect.arrayContaining(['OVERRIDE:INSURANCE_EXPIRED:CARGO', 'OVERRIDE:INSURANCE_UNVERIFIED']))
      })

      it('never overrides a do-not-use carrier', async () => {
        const { loadId } = await sourcingLoad()
        carrierRow({ status: 'DO_NOT_USE', insurancePolicies: [] })
        const message = await coverAs(loadId, ADMIN, { overrideReason: 'just this once' }).catch((e: Error) => e.message)
        expect(message).toMatch(/do not use/)
        expect(message).not.toMatch(/\[override:/)
        expect([...table(TABLES.carrier).values()]).toHaveLength(0)
      })
    })

    it('BOOK_CARRIER (the offer path) puts its ACTIVE assignment on the ladder too', async () => {
      const { loadId } = await sourcingLoad()
      carrierRow()
      await call('BOOK_CARRIER', { loadId, expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt, carrierId: 'car-1', carrierRateCents: 180_000 })
      expect(active().assignmentStatus).toBe('ASSIGNED_SETUP_COMPLETE')
    })
  })

  describe('rate con is gated on the carrier being Active', () => {
    it('refuses to send while the carrier is not ACTIVE, even when the packet reads complete', async () => {
      const { loadCarrierId } = await coveredPending()
      // The packet completed at MCP but the sync has not flipped the carrier yet.
      table(TABLES.carrierDirectory).set('car-1', { ...table(TABLES.carrierDirectory).get('car-1')!, mcpStatus: 'ACCEPTABLE' })
      await expect(call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF, to: ['dispatch@swift.com'] })).rejects.toThrow(/not Active in the system/)
      expect(table(TABLES.carrier).get(loadCarrierId)!.rateConStatus).toBe('NOT_SENT')
    })

    it('sends to an Active carrier whose MyCarrierPackets packet is only invited (Active is the only gate)', async () => {
      const { loadCarrierId } = await coveredPending()
      table(TABLES.carrierDirectory).set('car-1', { ...table(TABLES.carrierDirectory).get('car-1')!, mcpStatus: 'INVITED' })
      mcpActivates()
      await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF, to: ['dispatch@swift.com'] })
      expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({ rateConStatus: 'SENT' })
    })

    it('sends once MCP activates the carrier, climbing to RATE_CON_SENT and mirroring it', async () => {
      const { shipmentId, loadId, loadCarrierId } = await coveredPending()
      table(TABLES.carrierDirectory).set('car-1', { ...table(TABLES.carrierDirectory).get('car-1')!, mcpStatus: 'ACCEPTABLE' })
      mcpActivates()
      await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF, to: ['dispatch@swift.com'] })
      expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({ rateConStatus: 'SENT', assignmentStatus: 'RATE_CON_SENT' })
      expect(shipmentRung(shipmentId)).toBe('RATE_CON_SENT')
      expect(loadRung(loadId)).toBe('RATE_CON_SENT')
    })

    it('a re-send never walks the ladder back', async () => {
      const { shipmentId, loadId, loadCarrierId } = await coveredActive()
      await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF, to: ['dispatch@swift.com'] })
      await call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: signedPdf(shipmentId) })
      expect(loadRung(loadId)).toBe('RATE_CON_SIGNED')
      table(TABLES.carrier).set(loadCarrierId, { ...table(TABLES.carrier).get(loadCarrierId)!, rateConStatus: 'EXPIRED' })
      await call('SEND_RATE_CON', { loadCarrierId, pdfBase64: PDF, to: ['dispatch@swift.com'] })
      expect(table(TABLES.carrier).get(loadCarrierId)!.assignmentStatus).toBe('RATE_CON_SIGNED')
    })
  })

  describe('MARK_RATE_CON_SIGNED', () => {
    async function sent(): Promise<{ shipmentId: string; loadId: string; loadCarrierId: string }> {
      const ids = await coveredActive()
      await call('SEND_RATE_CON', { loadCarrierId: ids.loadCarrierId, pdfBase64: PDF, to: ['dispatch@swift.com'] })
      return ids
    }

    it('records the uploaded signed PDF and climbs to RATE_CON_SIGNED', async () => {
      const { shipmentId, loadId, loadCarrierId } = await sent()
      await call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: signedPdf(shipmentId) })
      const row = table(TABLES.carrier).get(loadCarrierId)!
      expect(row).toMatchObject({
        rateConStatus: 'SIGNED', rateConToken: null, rateConKey: `shipments/${shipmentId}/signed.pdf`, assignmentStatus: 'RATE_CON_SIGNED',
      })
      expect(String(row.rateConSignerName)).toMatch(/marked signed/)
      expect(row.rateConSignedAt).toBeTruthy()
      expect(JSON.parse(String(row.assignmentTimes))).toMatchObject({ RATE_CON_SENT: expect.any(String), RATE_CON_SIGNED: expect.any(String) })
      expect(shipmentRung(shipmentId)).toBe('RATE_CON_SIGNED')
      expect(loadRung(loadId)).toBe('RATE_CON_SIGNED')
    })

    it('needs the rate con to have been sent first', async () => {
      const { shipmentId, loadCarrierId } = await coveredActive()
      await expect(call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: signedPdf(shipmentId) })).rejects.toThrow(/Send the rate confirmation first/)
    })

    it('refuses a pending carrier: nothing can be signed before MyCarrierPackets sets it up', async () => {
      const { shipmentId, loadCarrierId } = await coveredPending()
      await expect(call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: signedPdf(shipmentId) })).rejects.toThrow(/only after MyCarrierPackets reports/)
    })

    it('needs an uploaded PDF filed as a rate con on this shipment', async () => {
      const { shipmentId, loadCarrierId } = await sent()
      await expect(call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: 'nope' })).rejects.toThrow(/Upload the signed rate confirmation/)
      await expect(call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: signedPdf('other-shipment') })).rejects.toThrow(/Upload the signed rate confirmation/)
      table(TABLES.shipmentDocument).set('sdoc-pod', { id: 'sdoc-pod', shipmentId, type: 'POD', status: 'ACTIVE', contentType: 'application/pdf', s3Key: 'k' })
      await expect(call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: 'sdoc-pod' })).rejects.toThrow(/filed as a BCAT Rate Confirmation/)
      await expect(call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: signedPdf(shipmentId, { contentType: 'image/png' }) })).rejects.toThrow(/must be a PDF/)
      await expect(call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId: signedPdf(shipmentId, { status: 'VOIDED' }) })).rejects.toThrow(/voided/)
      expect(table(TABLES.carrier).get(loadCarrierId)!.rateConStatus).toBe('SENT')
    })

    it('cannot sign twice', async () => {
      const { shipmentId, loadCarrierId } = await sent()
      const documentId = signedPdf(shipmentId)
      await call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId })
      await expect(call('MARK_RATE_CON_SIGNED', { loadCarrierId, documentId })).rejects.toThrow(/already signed/)
    })
  })

  describe('ENTER_DRIVER_INFO', () => {
    it('needs all four fields and names the ones missing', async () => {
      const { loadCarrierId } = await coveredActive()
      await expect(call('ENTER_DRIVER_INFO', { loadCarrierId, ...FOUR, trailerNumber: ' ' })).rejects.toThrow(/Driver info is required: enter the trailer number/)
      await expect(call('ENTER_DRIVER_INFO', { loadCarrierId, driverName: 'Yuri Petrov' })).rejects.toThrow(/driver phone, truck number and trailer number/)
      expect(table(TABLES.carrier).get(loadCarrierId)!.driverName).toBeFalsy()
    })

    it('is possible only once MCP says the carrier is set up', async () => {
      const { loadCarrierId } = await coveredPending()
      await expect(call('ENTER_DRIVER_INFO', { loadCarrierId, ...FOUR })).rejects.toThrow(/only after MyCarrierPackets reports/)
      mcpActivates()
      await call('ENTER_DRIVER_INFO', { loadCarrierId, ...FOUR })
      expect(table(TABLES.carrier).get(loadCarrierId)!.assignmentStatus).toBe('DRIVER_INFO_ENTERED')
    })

    it('climbs to DRIVER_INFO_ENTERED, mirrors it, and audits key names only', async () => {
      const { shipmentId, loadId, loadCarrierId } = await coveredActive()
      await call('ENTER_DRIVER_INFO', { loadCarrierId, ...FOUR })
      expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({ ...FOUR, assignmentStatus: 'DRIVER_INFO_ENTERED' })
      expect(shipmentRung(shipmentId)).toBe('DRIVER_INFO_ENTERED')
      expect(loadRung(loadId)).toBe('DRIVER_INFO_ENTERED')
      const audit = [...table(TABLES.audit).values()].find((a) => a.action === 'ENTER_DRIVER_INFO')!
      expect(JSON.stringify(audit)).not.toMatch(/Yuri|2245550137|4471/)
      expect(JSON.parse(String(audit.changes))).toMatchObject({ keys: ['driverName', 'driverPhone', 'truckNumber', 'trailerNumber'] })
    })

    it('editing the last missing field through UPDATE_LOAD_CARRIER_DETAILS earns the same rung', async () => {
      const { loadId, loadCarrierId } = await coveredActive()
      await call('ENTER_DRIVER_INFO', { loadCarrierId, ...FOUR, trailerNumber: 'T-1' })
      // The details editor can fill a field the ladder was waiting on (here: start from a partial row).
      table(TABLES.carrier).set(loadCarrierId, { ...table(TABLES.carrier).get(loadCarrierId)!, trailerNumber: null, assignmentStatus: 'ASSIGNED_SETUP_COMPLETE' })
      await call('UPDATE_LOAD_CARRIER_DETAILS', {
        loadCarrierId, expectedUpdatedAt: table(TABLES.carrier).get(loadCarrierId)!.updatedAt, trailerNumber: 'T-88',
      })
      expect(table(TABLES.carrier).get(loadCarrierId)!.assignmentStatus).toBe('DRIVER_INFO_ENTERED')
      expect(loadRung(loadId)).toBe('DRIVER_INFO_ENTERED')
    })
  })

  describe('DISPATCH_LOAD is blocked until the driver info is entered', () => {
    it('refuses with the four fields missing, then dispatches once they are entered', async () => {
      const { loadId, loadCarrierId } = await coveredActive()
      await expect(call('DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T11:00:00.000Z' })).rejects.toThrow(/Driver info is required before dispatch: enter the driver name, driver phone, truck number and trailer number/)
      expect(table(TABLES.load).get(loadId)!.status).toBe('BOOKED')

      await call('ENTER_DRIVER_INFO', { loadCarrierId, ...FOUR })
      await call('DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T11:00:00.000Z' })
      expect(table(TABLES.load).get(loadId)!.status).toBe('DISPATCHED')
    })

    it('typing the driver into the dispatch box does not stand in for entering it', async () => {
      const { loadId } = await coveredActive()
      await expect(call('DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T11:00:00.000Z', ...FOUR })).rejects.toThrow(/Driver info is required/)
    })

    it('refuses a carrier whose setup is not complete', async () => {
      const { loadId, loadCarrierId } = await coveredPending()
      table(TABLES.carrier).set(loadCarrierId, { ...table(TABLES.carrier).get(loadCarrierId)!, ...FOUR })
      await expect(call('DISPATCH_LOAD', { loadId, dispatchedAt: '2026-03-02T11:00:00.000Z' })).rejects.toThrow(/not set up yet/)
    })
  })

  describe('REMOVE_LOAD_CARRIER resets to OPEN and keeps history', () => {
    it('clears the board mirrors, returns the load to sourcing and keeps the rung on the retired row', async () => {
      const { shipmentId, loadId, loadCarrierId } = await coveredActive()
      await call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'BOUNCED', reason: 'CARRIER_CANNOT_TAKE' })
      expect(table(TABLES.carrier).get(loadCarrierId)).toMatchObject({ status: 'BOUNCED', assignmentStatus: 'ASSIGNED_SETUP_COMPLETE' })
      expect(table(TABLES.load).get(loadId)).toMatchObject({ status: 'SOURCING', activeLoadCarrierId: null, carrierAssignmentStatus: null })
      expect(shipmentRung(shipmentId)).toBeNull()
      expect(table(TABLES.shipment).get(shipmentId)!.status).toBe('OPEN')
      // Nothing is reposted unless somebody ticks the box.
      expect([...table(TABLES.posting).values()]).toHaveLength(0)
    })

    it('a pending carrier can be removed too, and the next assignment starts a fresh ladder', async () => {
      const { loadId, loadCarrierId } = await coveredPending()
      await call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'BOUNCED', reason: 'OTHER' })
      mcpActivates()
      await cover(loadId)
      expect(active()).toMatchObject({ assignmentStatus: 'ASSIGNED_SETUP_COMPLETE', sequence: 2 })
    })

    it('reposts to DAT through POST_LOAD only when repostToDat is true', async () => {
      const { shipmentId, loadId, loadCarrierId } = await coveredActive()
      const out = (await call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'BOUNCED', reason: 'GAVE_BACK', repostToDat: true })) as Row
      expect(out.repost).toMatchObject({ ok: true })
      expect([...table(TABLES.posting).values()].map((p) => ({ provider: p.provider, shipmentId: p.shipmentId, status: p.status }))).toEqual([
        { provider: 'DAT', shipmentId, status: 'POSTED' },
      ])
      expect(table(TABLES.load).get(loadId)!.status).toBe('SOURCING')
    })

    it('a repost that cannot happen is reported and never undoes the removal', async () => {
      const { shipmentId, loadCarrierId } = await coveredActive()
      table(TABLES.shipment).set(shipmentId, { ...table(TABLES.shipment).get(shipmentId)!, buildState: 'BUILDING', missingFields: ['COMMODITY'] })
      const out = (await call('REMOVE_LOAD_CARRIER', { loadCarrierId, outcome: 'BOUNCED', reason: 'GAVE_BACK', repostToDat: true })) as Row
      expect(out.repost).toMatchObject({ ok: false })
      expect(String((out.repost as Row).message)).toMatch(/Finish building/)
      expect(table(TABLES.carrier).get(loadCarrierId)!.status).toBe('BOUNCED')
    })
  })
})

// ── Step AQ — an Ivan Cartage driver is a Driver record, never typed ─────────

describe('Step AQ — own-fleet drivers come from the Driver records', () => {
  const TYPED = { driverName: 'Typed Person', driverPhone: '+12245550137', truckNumber: '4471', trailerNumber: 'T-88' }
  const NO_TYPED = /A typed driver name is not accepted/

  /** A leg on a directory carrier named Ivan Cartage, MyCarrierPackets-complete. */
  async function ivanLeg(): Promise<{ loadId: string; loadCarrierId: string }> {
    const ids = await sourcingLoad()
    seedBookableCarrier('car-ivan', { name: 'Ivan Cartage', mcpStatus: 'ACCEPTABLE' })
    await call('COVER_CARRIER', {
      loadId: ids.loadId, expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt, carrierId: 'car-ivan', carrierRateCents: 0,
    })
    const leg = [...table(TABLES.carrier).values()].find((c) => c.status === 'ACTIVE')!
    return { loadId: ids.loadId, loadCarrierId: String(leg.id) }
  }
  const leg = (id: string): Row => table(TABLES.carrier).get(id)!

  it('ENTER_DRIVER_INFO refuses a typed name and fills phone from the record for a roster driver', async () => {
    const { loadCarrierId } = await ivanLeg()
    await expect(call('ENTER_DRIVER_INFO', { loadCarrierId, ...TYPED })).rejects.toThrow(NO_TYPED)
    expect(leg(loadCarrierId).driverName).toBeFalsy()

    await call('ENTER_DRIVER_INFO', { loadCarrierId, driverId: 'drv-1', truckNumber: '4471', trailerNumber: 'T-88' })
    expect(leg(loadCarrierId)).toMatchObject({
      driverName: 'Driver One', driverPhone: '555-0001', truckNumber: '4471', trailerNumber: 'T-88', assignmentStatus: 'DRIVER_INFO_ENTERED',
    })
  })

  it('refuses an inactive, broker or unknown driver id', async () => {
    const { loadCarrierId } = await ivanLeg()
    seedDriver('drv-off', { name: 'Gone Driver', active: false })
    table(TABLES.driver).set('drv-broker', { id: 'drv-broker', name: 'BROKER COVERED', type: 'broker', active: true })
    const send = (driverId: string): Promise<unknown> =>
      call('ENTER_DRIVER_INFO', { loadCarrierId, driverId, truckNumber: '1', trailerNumber: '2' })
    await expect(send('drv-off')).rejects.toThrow(/Gone Driver is inactive/)
    await expect(send('drv-broker')).rejects.toThrow(/placeholder/)
    await expect(send('drv-nope')).rejects.toThrow('Driver not found: drv-nope')
    expect(leg(loadCarrierId).driverName).toBeFalsy()
  })

  it('UPDATE_LOAD_CARRIER_DETAILS refuses a typed driver on an Ivan Cartage leg and takes a roster id', async () => {
    const { loadCarrierId } = await ivanLeg()
    const update = (extra: Row): Promise<unknown> =>
      call('UPDATE_LOAD_CARRIER_DETAILS', { loadCarrierId, expectedUpdatedAt: leg(loadCarrierId).updatedAt, ...extra })
    await expect(update({ driverName: 'Typed Person' })).rejects.toThrow(NO_TYPED)
    await expect(update({ driver2Name: 'Typed Person' })).rejects.toThrow(NO_TYPED)
    await update({ driverId: 'drv-2', truckNumber: '9', trailerNumber: '8' })
    expect(leg(loadCarrierId)).toMatchObject({ driverName: 'Driver Two', driverPhone: '555-0002', truckNumber: '9' })
    // Seal and trip numbers are not drivers: they stay editable.
    await update({ sealNumber: 'S-1' })
    expect(leg(loadCarrierId).sealNumber).toBe('S-1')
  })

  it('COVER_CARRIER / BOOK_CARRIER on Ivan Cartage refuse a typed driver and fill from the record', async () => {
    const ids = await sourcingLoad()
    seedBookableCarrier('car-ivan', { name: 'Ivan Cartage', mcpStatus: 'ACCEPTABLE' })
    const cover = (extra: Row): Promise<unknown> => call('COVER_CARRIER', {
      loadId: ids.loadId, expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt, carrierId: 'car-ivan', carrierRateCents: 0, ...extra,
    })
    await expect(cover({ driverName: 'Typed Person' })).rejects.toThrow(NO_TYPED)
    expect([...table(TABLES.carrier).values()]).toHaveLength(0)
    await cover({ driverId: 'drv-1', truckNumber: '4471', trailerNumber: 'T-88' })
    expect([...table(TABLES.carrier).values()][0]).toMatchObject({ driverName: 'Driver One', driverPhone: '555-0001', truckNumber: '4471' })
  })

  it('a brokered carrier keeps free-text driver fields', async () => {
    const ids = await sourcingLoad()
    seedBookableCarrier('car-2', { name: 'Reliable Freight', mcpStatus: 'ACCEPTABLE' })
    await call('COVER_CARRIER', {
      loadId: ids.loadId, expectedUpdatedAt: table(TABLES.load).get(ids.loadId)!.updatedAt, carrierId: 'car-2', carrierRateCents: 100_000, ...TYPED,
    })
    expect([...table(TABLES.carrier).values()][0]).toMatchObject({ driverName: 'Typed Person', truckNumber: '4471' })
  })

  it('ASSIGN_ASSET fills the truck and trailer from the driver record and refuses a typed second driver', async () => {
    const ids = await sourcingLoad()
    seedDriver('drv-rig', { name: 'Rig Driver', phone: '555-0003', assignedTruckId: 'eq-truck', assignedTrailerId: 'eq-trailer' })
    await expect(call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-rig', driver2: { name: 'Typed Person', phone: '555' } })).rejects.toThrow(NO_TYPED)
    expect([...table(TABLES.carrier).values()]).toHaveLength(0)

    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-rig' })
    expect([...table(TABLES.carrier).values()][0]).toMatchObject({
      kind: 'OWN_ASSET', driverName: 'Rig Driver', driverPhone: '555-0003', truckId: 'eq-truck', trailerId: 'eq-trailer',
    })
  })
})

// ── Several carriers on one load (AT-plan) ───────────────────────────────────

describe('several carriers on one load', () => {
  const PDF_BASE64 = Buffer.from('%PDF-1.4 rate con').toString('base64')

  async function openLoad(): Promise<{ shipmentId: string; loadId: string }> {
    const ids = await createDraft()
    await saveForm(ids.shipmentId)
    await call('SUBMIT_ORDER', {
      shipmentId: ids.shipmentId,
      expectedUpdatedAt: table(TABLES.shipment).get(ids.shipmentId)!.updatedAt,
      order: { equipmentType: "53' VAN" },
      stops: [PICKUP, DELIVERY],
    })
    return ids
  }

  function seedDirectory(id: string, name: string): void {
    table(TABLES.carrierDirectory).set(id, {
      id,
      __typename: 'Carrier',
      name,
      type: 'TL',
      status: 'ACTIVE',
      authorityStatus: 'ACTIVE',
      mcNumber: id === 'car-1' ? '123456' : '654321',
      dotNumber: id === 'car-1' ? '77' : '88',
      mcpStatus: 'ACCEPTABLE',
      dispatcherEmail: `dispatch@${id}.test`,
      paymentTermsDays: 30,
      insurancePolicies: [
        { id: 'ins-1', type: 'AUTO_LIABILITY', limitCents: 100_000_00, expiresAt: '2030-01-01T00:00:00.000Z' },
        { id: 'ins-2', type: 'CARGO', limitCents: 100_000_00, expiresAt: '2030-01-01T00:00:00.000Z' },
      ],
      loadCount: 0,
      createdBy: 'admin@bcatcorp.com',
      updatedBy: 'admin@bcatcorp.com',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    for (const type of ['COI_CARGO', 'COI_AUTO', 'W9', 'CARRIER_AGREEMENT']) {
      table(TABLES.carrierDoc).set(`cdoc-${id}-${type}`, {
        id: `cdoc-${id}-${type}`,
        __typename: 'CarrierDocument',
        carrierId: id,
        type,
        name: `${type}.pdf`,
        s3Key: `carrier-docs/${id}/${type}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: 1024,
        source: 'UPLOAD',
        uploadedBy: 'admin@bcatcorp.com',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
    }
  }

  function carrierInput(loadId: string, input: Row): Row {
    return {
      loadId,
      expectedUpdatedAt: table(TABLES.load).get(loadId)!.updatedAt,
      carrierId: 'car-1',
      carrierRateCents: 100_000,
      driverName: 'Yuri',
      driverPhone: '+12245550137',
      ...input,
    }
  }
  const book = (loadId: string, input: Row = {}) => call('BOOK_CARRIER', carrierInput(loadId, input))
  const add = (loadId: string, input: Row = {}) => call('ADD_CARRIER', carrierInput(loadId, input))

  const live = (): Row[] =>
    [...table(TABLES.carrier).values()].filter((c) => c.status === 'ACTIVE').sort((a, b) => Number(a.sequence) - Number(b.sequence))
  const linesOf = (loadCarrierId: string): Row[] =>
    [...table(TABLES.charge).values()].filter((c) => c.side === 'CARRIER' && c.loadCarrierId === loadCarrierId)

  /** Two live carriers: SWIFT (car-1, $1,000, first) and WERNER (car-2, $900). */
  async function twoCarriers(): Promise<{ shipmentId: string; loadId: string; a: string; b: string }> {
    const ids = await openLoad()
    seedDirectory('car-1', 'SWIFT TRANSPORTATION')
    seedDirectory('car-2', 'WERNER')
    await book(ids.loadId)
    await add(ids.loadId, { carrierId: 'car-2', carrierRateCents: 90_000 })
    const [a, b] = live().map((c) => String(c.id))
    return { ...ids, a, b }
  }

  it('adds a second carrier: two tagged lines, two AP rows, status and primary pointer unchanged', async () => {
    const { loadId, a, b } = await twoCarriers()

    expect(live().map((c) => [c.carrierName, c.apStatus, c.apOpen, c.sequence])).toEqual([
      ['SWIFT TRANSPORTATION', 'AWAITING_INVOICE', 'OPEN', 1],
      ['WERNER', 'AWAITING_INVOICE', 'OPEN', 2],
    ])
    expect(linesOf(a).map((c) => c.amountCents)).toEqual([100_000])
    expect(linesOf(b).map((c) => c.amountCents)).toEqual([90_000])
    const load = table(TABLES.load).get(loadId)!
    expect(load).toMatchObject({ status: 'BOOKED', activeLoadCarrierId: a, assignmentType: 'CARRIER' })
    // The load's cached cost is the sum; each row keeps only its own.
    expect(table(TABLES.financials).get(loadId)!.costCents).toBe(190_000)
    expect(table(TABLES.carrier).get(a)!.costCents).toBe(100_000)
    expect(table(TABLES.carrier).get(b)!.costCents).toBe(90_000)
  })

  it('stores validated legs and refuses a stop that is not on the load', async () => {
    const ids = await openLoad()
    seedDirectory('car-1', 'SWIFT TRANSPORTATION')
    seedDirectory('car-2', 'WERNER')
    await book(ids.loadId, { legStopIds: undefined })
    await expect(add(ids.loadId, { carrierId: 'car-2', carrierRateCents: 50_000, legStopIds: ['stp-nowhere'] }))
      .rejects.toThrow(/unknown stop stp-nowhere/)
    expect(live()).toHaveLength(1)

    await add(ids.loadId, { carrierId: 'car-2', carrierRateCents: 50_000, legStopIds: ['stp-de'] })
    expect(live()[1].legStopIds).toEqual(['stp-de'])
  })

  it('refuses a 5th carrier, the same carrier on overlapping legs, a delivered load and own fleet mixing', async () => {
    const ids = await openLoad()
    for (const n of [1, 2, 3, 4, 5]) seedDirectory(`car-${n}`, `CARRIER ${n}`)
    await book(ids.loadId, { carrierId: 'car-1', carrierRateCents: 20_000 })
    // Same directory carrier twice: no legs on either side overlaps everything.
    await expect(add(ids.loadId, { carrierId: 'car-1', carrierRateCents: 20_000 })).rejects.toThrow(/separate stops/)
    for (const n of [2, 3, 4]) await add(ids.loadId, { carrierId: `car-${n}`, carrierRateCents: 20_000 })
    await expect(add(ids.loadId, { carrierId: 'car-5', carrierRateCents: 20_000 })).rejects.toThrow(/at most 4 carriers/)
    expect(live()).toHaveLength(4)

    table(TABLES.load).set(ids.loadId, { ...table(TABLES.load).get(ids.loadId)!, status: 'DELIVERED' })
    await expect(add(ids.loadId, { carrierId: 'car-5', carrierRateCents: 20_000 })).rejects.toThrow(/sourcing, booked or dispatched/)
  })

  it('refuses to add next to own fleet and leaves the driver on every stop', async () => {
    const ids = await openLoad()
    seedDirectory('car-2', 'WERNER')
    table(TABLES.driver).set('drv-1', { id: 'drv-1', __typename: 'Driver', name: 'Rig Driver', phone: '555-0003', status: 'ACTIVE' })
    await call('ASSIGN_ASSET', { loadId: ids.loadId, driverId: 'drv-1' })
    const stopsBefore = String(table(TABLES.load).get(ids.loadId)!.stops)

    await expect(add(ids.loadId, { carrierId: 'car-2', carrierRateCents: 20_000 }))
      .rejects.toThrow('Own fleet cannot share a load with outside carriers')
    expect(String(table(TABLES.load).get(ids.loadId)!.stops)).toBe(stopsBefore)
    expect(live()).toHaveLength(1)
  })

  it('still refuses BOOK_CARRIER on a covered load and points a two-carrier load at ADD_CARRIER', async () => {
    const { loadId } = await twoCarriers()
    await expect(book(loadId, { carrierId: 'car-2' })).rejects.toThrow(/Remove a carrier first or use ADD_CARRIER/)
  })

  it('removing one of two keeps the load booked and re-points the primary; removing the last uncovers it', async () => {
    const { loadId, a, b } = await twoCarriers()
    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: a, outcome: 'BOUNCED', reason: 'CARRIER_CANNOT_TAKE' })

    const load = table(TABLES.load).get(loadId)!
    expect(load).toMatchObject({ status: 'BOOKED', activeLoadCarrierId: b, carrierName: 'WERNER', assignmentType: 'CARRIER' })
    expect(table(TABLES.carrier).get(a)!.status).toBe('BOUNCED')
    // The bounced carrier's money left with it, the survivor's stayed.
    expect(linesOf(a)).toHaveLength(0)
    expect(linesOf(b)).toHaveLength(1)
    expect(table(TABLES.financials).get(loadId)!.costCents).toBe(90_000)

    await call('REMOVE_LOAD_CARRIER', { loadCarrierId: b, outcome: 'BOUNCED', reason: 'CARRIER_CANNOT_TAKE' })
    expect(table(TABLES.load).get(loadId)).toMatchObject({ status: 'SOURCING', activeLoadCarrierId: null, trackingProvider: 'NONE' })
  })

  it('re-prices each carrier from its own lines and refuses an untagged carrier line', async () => {
    const { shipmentId, loadId, a, b } = await twoCarriers()
    const version = () => Number(table(TABLES.shipment).get(shipmentId)!.version)
    const customerLine = [...table(TABLES.charge).values()].find((c) => c.side === 'CUSTOMER')!

    // B is paid an extra $50 detention and a 10% FSC of ITS linehaul; A is untouched.
    await call('UPDATE_CARRIER_CHARGES', {
      loadCarrierId: b,
      expectedVersion: version(),
      charges: [
        { id: String(linesOf(b)[0].id), side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 90_000, sortOrder: 0 },
        { side: 'CARRIER', code: 'DETENTION', calculatedBy: 'FLAT', rateCents: 5_000, sortOrder: 1 },
        { side: 'CARRIER', code: 'FSC', calculatedBy: 'PERCENT', rateCents: 1_000, isRate: false, sortOrder: 2 },
      ],
    })
    // PERCENT bases on the carrier's own rate lines: 10% of 90_000, not of 190_000.
    expect(linesOf(b).map((c) => c.amountCents).sort((x, y) => Number(x) - Number(y))).toEqual([5_000, 9_000, 90_000])
    expect(table(TABLES.carrier).get(b)!.costCents).toBe(104_000)
    expect(table(TABLES.carrier).get(a)!.costCents).toBe(100_000)
    expect(table(TABLES.financials).get(loadId)!.costCents).toBe(204_000)

    // A line that names no carrier cannot be placed when two are live.
    await expect(call('RECALC_CHARGES', {
      shipmentId,
      expectedVersion: version(),
      charges: [
        { id: String(customerLine.id), side: 'CUSTOMER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 250_000, sortOrder: 0, isRate: true },
        { side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 1, sortOrder: 1, isRate: true },
      ],
    })).rejects.toThrow(/must name the carrier it is paid to/)
  })

  it('a recorded bill on A freezes A\'s lines only', async () => {
    const { shipmentId, a, b } = await twoCarriers()
    table(TABLES.carrier).set(a, { ...table(TABLES.carrier).get(a)!, chargesFinalizedAt: '2026-03-12T00:00:00.000Z', invoiceId: 'cbl-1' })
    await expect(call('UPDATE_CARRIER_CHARGES', {
      loadCarrierId: a, expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version), charges: [],
    })).rejects.toThrow(/void it first/)
    await call('UPDATE_CARRIER_CHARGES', {
      loadCarrierId: b,
      expectedVersion: Number(table(TABLES.shipment).get(shipmentId)!.version),
      charges: [{ id: String(linesOf(b)[0].id), side: 'CARRIER', code: 'LINEHAUL', calculatedBy: 'FLAT', rateCents: 80_000, sortOrder: 0 }],
    })
    expect(table(TABLES.carrier).get(b)!.costCents).toBe(80_000)
    expect(table(TABLES.carrier).get(a)!.costCents).toBe(100_000)
  })

  it('sends one rate confirmation per carrier: two tokens, two keys, two file names', async () => {
    const { a, b } = await twoCarriers()
    for (const id of [a, b]) {
      await call('SEND_RATE_CON', { loadCarrierId: id, pdfBase64: PDF_BASE64, to: ['dispatch@carrier.test'] })
    }
    const rows = [a, b].map((id) => table(TABLES.carrier).get(id)!)
    expect(rows[0].rateConToken).not.toBe(rows[1].rateConToken)
    const docs = [...table(TABLES.carrierDoc).values()].filter((d) => d.type === 'RATE_CON')
    for (const id of [a, b]) expect(docs.filter((d) => String(d.s3Key).endsWith(`/${id}-v1.pdf`))).toHaveLength(1)
    expect(docs.map((d) => String(d.name)).sort()).toEqual([
      expect.stringMatching(/-swift-transportation-v1\.pdf$/),
      expect.stringMatching(/-werner-v1\.pdf$/),
    ])
    // The audit carries only that carrier's own gross.
    const audits = [...table(TABLES.audit).values()].filter((r) => r.action === 'SEND_RATE_CON').map((r) => JSON.parse(String(r.changes)))
    expect(audits.map((x) => Number(x.rateConGrossCents)).sort((x, y) => x - y)).toEqual([90_000, 100_000])

    // Voiding A's link leaves B's alive.
    await call('VOID_RATE_CON', { loadCarrierId: a })
    expect(table(TABLES.carrier).get(a)).toMatchObject({ rateConStatus: 'VOIDED', rateConToken: null })
    expect(table(TABLES.carrier).get(b)!.rateConStatus).toBe('SENT')
  })

  it('refuses a rate confirmation for a carrier with no charges when two are live', async () => {
    const { a, b } = await twoCarriers()
    for (const line of linesOf(b)) table(TABLES.charge).delete(String(line.id))
    await expect(call('SEND_RATE_CON', { loadCarrierId: b, pdfBase64: PDF_BASE64, to: ['dispatch@carrier.test'] }))
      .rejects.toThrow(/WERNER has no carrier charges yet/)
    await call('SEND_RATE_CON', { loadCarrierId: a, pdfBase64: PDF_BASE64, to: ['dispatch@carrier.test'] })
  })

  it('mirrors the least advanced rung of the live carriers', async () => {
    const { shipmentId, a } = await twoCarriers()
    await call('SEND_RATE_CON', { loadCarrierId: a, pdfBase64: PDF_BASE64, to: ['dispatch@carrier.test'] })
    // A is at RATE_CON_SENT, B is still earlier: the board shows the earlier rung.
    const rung = (id: string) => table(TABLES.carrier).get(id)!.assignmentStatus
    const shown = table(TABLES.shipment).get(shipmentId)!.carrierAssignmentStatus
    expect(shown).not.toBe('RATE_CON_SENT')
    expect(rung(a)).toBe('RATE_CON_SENT')
  })

  it('dispatch needs the carrier named when two are live, and the second goes out after the load is DISPATCHED', async () => {
    const { loadId, a, b } = await twoCarriers()
    for (const id of [a, b]) {
      table(TABLES.carrier).set(id, {
        ...table(TABLES.carrier).get(id)!, driverName: 'D', driverPhone: '1', truckNumber: 'T', trailerNumber: 'R',
      })
    }
    const at = '2026-03-02T11:00:00.000Z'
    await expect(call('DISPATCH_LOAD', { loadId, dispatchedAt: at })).rejects.toThrow(/name the carrier to dispatch/)
    await call('DISPATCH_LOAD', { loadId, loadCarrierId: a, dispatchedAt: at })
    expect(table(TABLES.load).get(loadId)!.status).toBe('DISPATCHED')
    await call('DISPATCH_LOAD', { loadId, loadCarrierId: b, dispatchedAt: at })
    expect(table(TABLES.carrier).get(b)!.dispatchedAt).toBe(at)
    expect(table(TABLES.load).get(loadId)!.status).toBe('DISPATCHED')
    await expect(call('DISPATCH_LOAD', { loadId, loadCarrierId: b, dispatchedAt: at })).rejects.toThrow(/Only a booked load/)
  })

  it('UPDATE_LOAD_CARRIER_DETAILS sets legs and a tracking override, and refuses overlapping legs of one carrier', async () => {
    const { a } = await twoCarriers()
    const row = () => table(TABLES.carrier).get(a)!
    await call('UPDATE_LOAD_CARRIER_DETAILS', {
      loadCarrierId: a, expectedUpdatedAt: row().updatedAt, legStopIds: ['stp-pu'], trackingPrefs: { mode: 'MANUAL' },
    })
    expect(row()).toMatchObject({ legStopIds: ['stp-pu'], trackingPrefs: { mode: 'MANUAL' } })
    await expect(call('UPDATE_LOAD_CARRIER_DETAILS', {
      loadCarrierId: a, expectedUpdatedAt: row().updatedAt, legStopIds: ['stp-zzz'],
    })).rejects.toThrow(/unknown stop stp-zzz/)
    await call('UPDATE_LOAD_CARRIER_DETAILS', { loadCarrierId: a, expectedUpdatedAt: row().updatedAt, trackingPrefs: null })
    expect(row().trackingPrefs ?? null).toBeNull()
  })

  it('writes the lane sample as excluded while two carriers share the load, but not for one', async () => {
    const split = await twoCarriers()
    for (const status of ['DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
      await call('SET_LOAD_STATUS', { loadId: split.loadId, status })
    }
    expect(table(TABLES.laneSample).get(`lrs:${split.loadId}`)!.excluded).toBe(true)

    const single = await openLoad()
    seedDirectory('car-3', 'SOLO')
    await book(single.loadId, { carrierId: 'car-3' })
    for (const status of ['DISPATCHED', 'LOADING', 'IN_TRANSIT', 'UNLOADING', 'DELIVERED']) {
      await call('SET_LOAD_STATUS', { loadId: single.loadId, status })
    }
    expect(table(TABLES.laneSample).get(`lrs:${single.loadId}`)!.excluded).toBe(false)
  })
})

import { lockHeldAgainst } from './handler'
describe('lockHeldAgainst', () => {
  const now = Date.parse('2026-11-10T12:00:00Z')
  const shipment = { editLockUserId: 'dee@bcatcorp.com', editLockUserName: 'Dee', editLockExpiresAt: '2026-11-10T12:05:00Z' }
  it('refuses another person while the lock is live', () => {
    expect(lockHeldAgainst(shipment, { email: 'ryne@bcatcorp.com' }, now)).toEqual({ by: 'Dee', until: '2026-11-10T12:05:00Z' })
  })
  it('lets the holder, an admin, an expired lock and no lock through', () => {
    expect(lockHeldAgainst(shipment, { email: 'DEE@bcatcorp.com' }, now)).toBeNull()
    expect(lockHeldAgainst(shipment, { email: 'ryne@bcatcorp.com', isAdmin: true }, now)).toBeNull()
    expect(lockHeldAgainst({ ...shipment, editLockExpiresAt: '2026-11-10T11:59:00Z' }, { email: 'ryne@bcatcorp.com' }, now)).toBeNull()
    expect(lockHeldAgainst({}, { email: 'ryne@bcatcorp.com' }, now)).toBeNull()
  })
})
