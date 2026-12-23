import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  ScanCommand,
  UpdateItemCommand,
  TransactWriteItemsCommand,
  type AttributeValue,
  type TransactWriteItem,
} from '@aws-sdk/client-dynamodb'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider'
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2'
import { paymentConfirmationEmail, remittanceEmail } from '../../../src/lib/paymentConfirmation'
import { sameVendor } from '../../../src/lib/vendorStatement'
import type { VendorPayable, VendorPayableStatus } from '../../../src/types/vendorAp'

const dynamo = new DynamoDBClient({})
const TABLE_NAME = process.env.TABLE_NAME!
const MAINTENANCE_TABLE_NAME = process.env.MAINTENANCE_TABLE_NAME!
const PROFILE_TABLE_NAME = process.env.PROFILE_TABLE_NAME ?? ''
// `||` so an empty string also falls back (same as userManagement).
const USER_POOL_ID = process.env.USER_POOL_ID || 'us-east-1_IbPKPNJC9'
const cognito = new CognitoIdentityProviderClient({})

const OWNER_EMAIL = 'ryne@bcatcorp.com'
const ADMIN_GROUP = 'ADMIN'
// Payment confirmations to vendors. From/cc are wired in backend.ts.
const ses = new SESv2Client({})
const FROM_ADDRESS = process.env.FROM_ADDRESS ?? ''
const CONFIRM_CC = process.env.CONFIRM_CC ?? ''
const PAYER_NAME = 'BCAT Corp'
// The same labels as the client's VENDOR_PAYMENT_METHODS (Record payment and a vendor's How they get paid).
const PAYMENT_METHODS = ['ACH', 'Check', 'Credit card', 'Credit card (over the phone)', 'Zelle', 'Auto pay (fixed monthly)']

function chicagoToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' })
}

function looksLikeEmail(v: unknown): v is string {
  return typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())
}

const MAX_VENDOR_LEN = 255
const MAX_INVOICE_NUMBER_LEN = 100
const MAX_DESCRIPTION_LEN = 4000
const MAX_PAYMENT_METHOD_LEN = 100
const MAX_PAYMENT_REFERENCE_LEN = 255

// ── Event shapes ───────────────────────────────────────────────────────────

interface AppSyncIdentity {
  sub: string
  username: string
  claims: Record<string, unknown>
}

interface AppSyncEvent {
  arguments: {
    action: string
    id?: string | null
    maintenanceInvoiceId?: string | null
    input?: string | Record<string, unknown> | null
  }
  identity?: AppSyncIdentity | null
}

type Action = 'SEND_MAINTENANCE' | 'UPDATE_DETAILS' | 'COMPLETE' | 'REOPEN' | 'ROUTE_MAINTENANCE_VENDOR' | 'SEND_REMITTANCE' | 'SET_ATTACHMENTS'

interface ActionResult {
  item: VendorPayable
  duplicate?: boolean
}

// ── Input / auth helpers ───────────────────────────────────────────────────

export function parseInput(input: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (input == null) return {}
  if (typeof input === 'string') {
    if (!input.trim()) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(input)
    } catch {
      throw new Error('Invalid input: not valid JSON')
    }
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
      throw new Error('Invalid input: must be a JSON object')
    }
    return parsed as Record<string, unknown>
  }
  if (Array.isArray(input) || typeof input !== 'object') {
    throw new Error('Invalid input: must be an object')
  }
  return input
}

/**
 * Amplify sends the Cognito ACCESS token, which has no `email` claim, and usernames
 * here are UUIDs — so after the cheap claim checks fall back to AdminGetUser, exactly
 * like userManagement does. Groups are always in the token, so authorization never
 * depends on this lookup; only the owner check and `paidBy` do.
 */
async function getCallerEmail(identity: AppSyncIdentity): Promise<string> {
  const claims = identity.claims ?? {}
  const candidates = [claims.email, identity.username, claims['cognito:username']]
  const found = candidates.find((v): v is string => typeof v === 'string' && v.includes('@'))
  if (found) return found.toLowerCase().trim()
  const lookup = identity.username ?? identity.sub
  if (!lookup) return ''
  try {
    const me = await cognito.send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: String(lookup) }))
    return (me.UserAttributes?.find((a) => a.Name === 'email')?.Value ?? '').toLowerCase().trim()
  } catch (err) {
    console.warn('[vendor-ap-actions] could not resolve caller email:', String(err))
    return ''
  }
}

function getGroups(identity?: AppSyncIdentity | null): string[] {
  if (!identity) return []
  const raw = identity.claims?.['cognito:groups']
  if (Array.isArray(raw)) return raw.filter((g): g is string => typeof g === 'string')
  if (typeof raw === 'string') return raw.split(',').map((s) => s.trim()).filter(Boolean)
  return []
}

/** ES2020 lib lacks the ErrorOptions constructor; attach the cause explicitly. */
function conflictError(message: string, cause: unknown): Error {
  const error = new Error(message)
  ;(error as Error & { cause?: unknown }).cause = cause
  return error
}

function errorName(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'name' in err && typeof err.name === 'string') {
    return err.name
  }
  return undefined
}

async function authorize(action: Action, identity?: AppSyncIdentity | null): Promise<{ email: string; sub: string }> {
  if (!identity) throw new Error('Unauthorized: missing identity')
  const email = await getCallerEmail(identity)
  if (!email) throw new Error('Unauthorized: could not resolve caller email')
  const groups = getGroups(identity)
  const isOwner = email === OWNER_EMAIL
  const isAdmin = groups.includes(ADMIN_GROUP)
  const hasVendorAp = groups.includes('page-vendorAp')

  if (action === 'SEND_MAINTENANCE') {
    const hasInvoices = groups.includes('page-invoices')
    if (!isOwner && !isAdmin && !hasInvoices && !hasVendorAp) {
      throw new Error('Forbidden: SEND_MAINTENANCE requires owner, ADMIN, page-invoices, or page-vendorAp')
    }
  } else {
    if (!isOwner && !isAdmin && !hasVendorAp) {
      throw new Error(`Forbidden: ${action} requires owner, ADMIN, or page-vendorAp`)
    }
  }

  return { email, sub: identity.sub }
}

// ── Validation helpers ─────────────────────────────────────────────────────

function assertDefined<T>(value: T | null | undefined, label: string): T {
  if (value == null) throw new Error(`${label} is required`)
  return value
}

function validateNonEmptyString(value: unknown, maxLen: number, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${label} cannot be empty`)
  if (trimmed.length > maxLen) throw new Error(`${label} exceeds maximum length of ${maxLen}`)
  return trimmed
}

function validateNullableString(value: unknown, maxLen: number): string | null {
  if (value == null) return null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > maxLen) throw new Error(`Field exceeds maximum length of ${maxLen}`)
  return trimmed
}

function validateIntegerCents(value: unknown): number {
  let num: number
  if (typeof value === 'string') {
    num = Number(value)
  } else if (typeof value === 'number') {
    num = value
  } else {
    throw new Error('Amount must be an integer number of cents')
  }
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    throw new Error('Amount must be an integer number of cents')
  }
  if (num < 0) throw new Error('Amount cannot be negative')
  return num
}

function snapshotAmount(value: unknown): number | null {
  if (value == null || value === '') return null
  return validateIntegerCents(value)
}

function validateDateString(value: unknown): string {
  const str = typeof value === 'string' ? value : String(value)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw new Error('Date must be YYYY-MM-DD')
  }
  const [year, month, day] = str.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    throw new Error('Date is not a valid calendar date')
  }
  return str
}

function nowIso(): string {
  return new Date().toISOString()
}

// ── Domain helpers ─────────────────────────────────────────────────────────

function sourcePaymentMethod(source: Record<string, unknown>): string | null {
  const value = source.paymentMethod
  if (value == null || value === '') return null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed || null
}

function sourcePaymentDate(source: Record<string, unknown>): string | null {
  const value = source.paymentDate
  if (value == null || value === '') return null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed || null
}

function buildMaintenanceSubject(vendor: string | null, invoiceNumber: string | null): string {
  const v = vendor ?? 'Repair'
  if (invoiceNumber) return `${v} #${invoiceNumber}`
  return v
}

interface MaintenanceSnapshot {
  vendor: string | null
  invoiceNumber: string | null
  amount: number | null
  invoiceDate: string | null
  description: string | null
  subject: string
}

function buildSnapshotFromSource(source: Record<string, unknown>): MaintenanceSnapshot {
  const vendor = validateNullableString(source.vendor, MAX_VENDOR_LEN)
  const invoiceNumber = validateNullableString(source.invoiceNumber, MAX_INVOICE_NUMBER_LEN)
  const description = validateNullableString(source.description, MAX_DESCRIPTION_LEN)
  const amount = snapshotAmount(source.amount)
  const invoiceDate = source.date != null && source.date !== '' ? validateDateString(source.date) : null
  const subject = buildMaintenanceSubject(vendor, invoiceNumber)
  return { vendor, invoiceNumber, amount, invoiceDate, description, subject }
}

// ── DynamoDB helpers ───────────────────────────────────────────────────────

async function getAp(id: string): Promise<VendorPayable | null> {
  const result = await dynamo.send(
    new GetItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ id }),
      ConsistentRead: true,
    }),
  )
  if (!result.Item) return null
  return unmarshall(result.Item) as VendorPayable
}

async function getMaintenanceInvoice(id: string): Promise<Record<string, unknown> | null> {
  const result = await dynamo.send(
    new GetItemCommand({
      TableName: MAINTENANCE_TABLE_NAME,
      Key: marshall({ id }),
      ConsistentRead: true,
    }),
  )
  if (!result.Item) return null
  return unmarshall(result.Item)
}


// ── Actions ────────────────────────────────────────────────────────────────

async function sendMaintenanceAction(
  args: { maintenanceInvoiceId?: string | null },
): Promise<ActionResult> {
  const maintenanceInvoiceId = assertDefined(args.maintenanceInvoiceId, 'maintenanceInvoiceId')
  const id = `maintenance:${maintenanceInvoiceId}`

  // Check for an existing AP row first. A DONE row is returned as a duplicate
  // even if the source invoice has since been paid or archived.
  const existing = await getAp(id)
  if (existing?.status === 'DONE') {
    return { item: existing, duplicate: true }
  }

  const source = await getMaintenanceInvoice(maintenanceInvoiceId)
  if (!source) {
    throw new Error(`Source maintenance invoice not found: ${maintenanceInvoiceId}`)
  }

  // An invoice that came in on vendorpayments@ for a maintenance vendor already has its payable (Ryne 2026-12-08): never make a second.
  const linkedPayableId = typeof source.vendorPayableId === 'string' ? source.vendorPayableId : ''
  if (linkedPayableId && !existing) {
    const linked = await getAp(linkedPayableId)
    if (linked) return { item: linked, duplicate: true }
  }

  const snapshot = buildSnapshotFromSource(source)
  const now = nowIso()

  if (existing) {
    // A queued invoice must stay resolvable even if the source was archived later; the
    // snapshot refresh only fails when the source no longer exists.
    // Refresh the read-only snapshot without touching status / payment fields.
    const names: Record<string, string> = {
      '#updatedAt': 'updatedAt',
      '#vendor': 'vendor',
      '#invoiceNumber': 'invoiceNumber',
      '#amount': 'amount',
      '#invoiceDate': 'invoiceDate',
      '#description': 'description',
      '#subject': 'subject',
    }
    const values: Record<string, AttributeValue> = {
      ':updatedAt': { S: now },
      ':vendor': snapshot.vendor != null ? { S: snapshot.vendor } : { NULL: true },
      ':invoiceNumber': snapshot.invoiceNumber != null ? { S: snapshot.invoiceNumber } : { NULL: true },
      ':amount': snapshot.amount != null ? { N: String(snapshot.amount) } : { NULL: true },
      ':invoiceDate': snapshot.invoiceDate != null ? { S: snapshot.invoiceDate } : { NULL: true },
      ':description': snapshot.description != null ? { S: snapshot.description } : { NULL: true },
      ':subject': { S: snapshot.subject },
    }
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: 'attribute_exists(id)',
        UpdateExpression:
          'SET #updatedAt = :updatedAt, #vendor = :vendor, #invoiceNumber = :invoiceNumber, #amount = :amount, #invoiceDate = :invoiceDate, #description = :description, #subject = :subject',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Refresh failed')
    return { item: unmarshall(result.Attributes) as VendorPayable, duplicate: true }
  }

  // No existing AP: enforce source eligibility rules.
  if (source.status === 'ARCHIVED') {
    throw new Error('Cannot send archived maintenance invoice to AP')
  }
  if (sourcePaymentDate(source)) {
    throw new Error('Cannot send already-paid maintenance invoice to AP')
  }

  const item: VendorPayable & { __typename: string } = {
    __typename: 'VendorPayable',
    id,
    status: 'NEED_TO_PAY',
    source: 'MAINTENANCE',
    sourceInvoiceId: maintenanceInvoiceId,
    sourceMessageId: null,
    subject: snapshot.subject,
    vendor: snapshot.vendor,
    invoiceNumber: snapshot.invoiceNumber,
    amount: snapshot.amount,
    invoiceDate: snapshot.invoiceDate,
    description: snapshot.description,
    fromEmail: null,
    emailBody: null,
    attachments: [],
    receivedAt: now,
    paymentMethod: null,
    paymentDate: null,
    paymentReference: null,
    paidBy: null,
    paidAt: null,
    createdAt: now,
    updatedAt: now,
  }

  try {
    await dynamo.send(
      new PutItemCommand({
        TableName: TABLE_NAME,
        Item: marshall(item, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(id)',
      }),
    )
    return { item }
  } catch (err: unknown) {
    if (errorName(err) === 'ConditionalCheckFailedException') {
      const race = await getAp(id)
      if (!race) throw conflictError('Duplicate detection failed: item disappeared', err)
      return { item: race, duplicate: true }
    }
    throw err
  }
}

async function updateDetailsAction(
  args: { id?: string | null; input?: Record<string, unknown> },
): Promise<ActionResult> {
  const id = assertDefined(args.id, 'id')
  const input = args.input ?? {}
  const expectedUpdatedAt = assertDefined(input.expectedUpdatedAt, 'expectedUpdatedAt')
  if (typeof expectedUpdatedAt !== 'string') throw new Error('expectedUpdatedAt must be a string')

  const existing = await getAp(id)
  if (!existing) throw new Error(`Vendor payable not found: ${id}`)

  if (existing.source === 'MAINTENANCE') {
    throw new Error('Maintenance source details cannot be edited from AP; edit the original invoice')
  }
  if (existing.source !== 'EMAIL') {
    throw new Error(`Unsupported source for update: ${existing.source}`)
  }

  const updates: Partial<Pick<VendorPayable, 'vendor' | 'invoiceNumber' | 'amount' | 'invoiceDate' | 'dueDate' | 'vendorEmail' | 'description'>> = {}

  if ('vendor' in input) updates.vendor = validateNullableString(input.vendor, MAX_VENDOR_LEN)
  if ('invoiceNumber' in input) {
    updates.invoiceNumber = validateNullableString(input.invoiceNumber, MAX_INVOICE_NUMBER_LEN)
  }
  if ('amount' in input) updates.amount = input.amount != null ? validateIntegerCents(input.amount) : null
  if ('invoiceDate' in input) {
    updates.invoiceDate = input.invoiceDate != null ? validateDateString(input.invoiceDate) : null
  }
  if ('description' in input) updates.description = validateNullableString(input.description, MAX_DESCRIPTION_LEN)

  if (Object.keys(updates).length === 0) {
    throw new Error('No editable fields provided')
  }
  if ('dueDate' in input) {
    updates.dueDate = input.dueDate != null && input.dueDate !== '' ? validateDateString(input.dueDate) : null
  }
  if ('vendorEmail' in input) {
    const v = typeof input.vendorEmail === 'string' ? input.vendorEmail.trim().toLowerCase() : ''
    if (v && !looksLikeEmail(v)) throw new Error('vendorEmail must be an email address')
    updates.vendorEmail = v || null
  }

  const now = nowIso()
  const names: Record<string, string> = { '#updatedAt': 'updatedAt' }
  const values: Record<string, AttributeValue> = {
    ':updatedAt': { S: now },
    ':expectedUpdatedAt': { S: expectedUpdatedAt },
  }
  const setParts: string[] = ['#updatedAt = :updatedAt']

  for (const [key, value] of Object.entries(updates)) {
    names[`#${key}`] = key
    values[`:${key}`] = marshall({ [key]: value })[key]
    setParts.push(`#${key} = :${key}`)
  }

  let result
  try {
    result = await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: '#updatedAt = :expectedUpdatedAt',
        UpdateExpression: `SET ${setParts.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
  } catch (err: unknown) {
    if (errorName(err) === 'ConditionalCheckFailedException') {
      throw conflictError('This invoice changed since you opened it. Refresh the queue and try again.', err)
    }
    throw err
  }
  if (!result.Attributes) throw new Error('Update failed')
  return { item: unmarshall(result.Attributes) as VendorPayable }
}

const ATTACHMENT_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg'])
const MAX_ATTACHMENTS = 20

/**
 * The bill's files, as a whole list: add more PDFs, swap one for a better copy, or drop one. A file is either one the bill
 * already carries (the e-mail's, under intake-pdfs/vendor-ap/) or one the office uploaded for THIS bill under
 * vendor-ap-files/{id}/. Nothing else can be named, so a request cannot point a bill at somebody else's file.
 */
async function setAttachmentsAction(
  args: { id?: string | null; input?: Record<string, unknown> },
): Promise<ActionResult> {
  const id = assertDefined(args.id, 'id')
  const input = args.input ?? {}
  const expectedUpdatedAt = assertDefined(input.expectedUpdatedAt, 'expectedUpdatedAt')
  if (typeof expectedUpdatedAt !== 'string') throw new Error('expectedUpdatedAt must be a string')
  if (!Array.isArray(input.attachments)) throw new Error('attachments must be a list')
  if (input.attachments.length > MAX_ATTACHMENTS) throw new Error(`A bill can carry at most ${MAX_ATTACHMENTS} files`)

  const existing = await getAp(id)
  if (!existing) throw new Error(`Vendor payable not found: ${id}`)
  const have = new Set(((existing.attachments ?? []) as { key: string }[]).map((a) => a.key))
  const mine = `vendor-ap-files/${id}/`
  const seen = new Set<string>()
  const next = (input.attachments as unknown[]).map((raw, index) => {
    const a = (raw ?? {}) as Record<string, unknown>
    const key = typeof a.key === 'string' ? a.key : ''
    if (!key.startsWith(mine) && !have.has(key)) throw new Error(`File ${index + 1} does not belong to this bill`)
    if (key.includes('..')) throw new Error(`File ${index + 1} has an invalid key`)
    if (seen.has(key)) throw new Error(`File ${index + 1} is listed twice`)
    seen.add(key)
    const contentType = typeof a.contentType === 'string' ? a.contentType : ''
    if (!ATTACHMENT_TYPES.has(contentType)) throw new Error('Only PDF, PNG or JPEG files can be attached')
    const name = validateNonEmptyString(a.name, 200, 'name')
    const size = typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? Math.trunc(a.size) : 0
    return { key, name, contentType, size }
  })

  const now = nowIso()
  let result
  try {
    result = await dynamo.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: '#updatedAt = :expectedUpdatedAt',
        UpdateExpression: 'SET #attachments = :attachments, #updatedAt = :updatedAt',
        ExpressionAttributeNames: { '#attachments': 'attachments', '#updatedAt': 'updatedAt' },
        ExpressionAttributeValues: {
          ':attachments': marshall({ v: next }, { removeUndefinedValues: true }).v,
          ':updatedAt': { S: now },
          ':expectedUpdatedAt': { S: expectedUpdatedAt },
        },
        ReturnValues: 'ALL_NEW',
      }),
    )
  } catch (err: unknown) {
    if (errorName(err) === 'ConditionalCheckFailedException') {
      throw conflictError('This invoice changed since you opened it. Refresh the queue and try again.', err)
    }
    throw err
  }
  if (!result.Attributes) throw new Error('Update failed')
  return { item: unmarshall(result.Attributes) as VendorPayable }
}

async function completeAction(
  args: { id?: string | null; input?: Record<string, unknown> },
  caller: { email: string; sub: string },
): Promise<ActionResult> {
  const id = assertDefined(args.id, 'id')
  const input = args.input ?? {}
  const expectedUpdatedAt = assertDefined(input.expectedUpdatedAt, 'expectedUpdatedAt')
  if (typeof expectedUpdatedAt !== 'string') throw new Error('expectedUpdatedAt must be a string')

  // The date is stamped here, today in Chicago, unless a correction names one.
  const paymentDate = input.paymentDate != null && input.paymentDate !== '' ? validateDateString(input.paymentDate) : chicagoToday()
  const paymentMethod = validateNonEmptyString(input.paymentMethod, MAX_PAYMENT_METHOD_LEN, 'paymentMethod')
  if (!PAYMENT_METHODS.includes(paymentMethod)) throw new Error(`paymentMethod must be one of ${PAYMENT_METHODS.join(', ')}`)
  const paymentReference = input.paymentReference != null
    ? validateNonEmptyString(input.paymentReference, MAX_PAYMENT_REFERENCE_LEN, 'paymentReference')
    : null

  const existing = await getAp(id)
  if (!existing) throw new Error(`Vendor payable not found: ${id}`)

  // A link to a maintenance invoice that is gone (deleted, or never saved) must not strand the payable: then only the AP row changes
  // (Ryne 2026-12-23: Lyons Truck Parts could not be marked paid).
  let sourceInvoiceId = existing.sourceInvoiceId
  const source = sourceInvoiceId ? await getMaintenanceInvoice(sourceInvoiceId) : null
  if (sourceInvoiceId && !source) {
    console.warn(`[vendor-ap-actions] ${id}: linked maintenance invoice ${sourceInvoiceId} not found; continuing without it`)
    sourceInvoiceId = null
  }
  const now = nowIso()

  const transactItems: TransactWriteItem[] = []
  // Set when the linked maintenance invoice came from vendorpayments@ (it may have split lines to pay with it).
  let splitLines = false

  // AP update: optimistic on expectedUpdatedAt; allow completion from NEED_TO_PAY
  // or correction of a DONE row (source payment is verified separately against the
  // existing AP payment, not the new input).
  const apNames: Record<string, string> = {
    '#status': 'status',
    '#updatedAt': 'updatedAt',
    '#paymentMethod': 'paymentMethod',
    '#paymentDate': 'paymentDate',
    '#paymentReference': 'paymentReference',
    '#paidBy': 'paidBy',
    '#paidAt': 'paidAt',
  }
  const apValues: Record<string, AttributeValue> = {
    ':expectedUpdatedAt': { S: expectedUpdatedAt },
    ':needToPay': { S: 'NEED_TO_PAY' },
    ':done': { S: 'DONE' as VendorPayableStatus },
    ':updatedAt': { S: now },
    ':method': { S: paymentMethod },
    ':date': { S: paymentDate },
    ':reference': paymentReference != null ? { S: paymentReference } : { NULL: true },
    ':paidBy': { S: caller.email },
    ':paidAt': { S: now },
  }
  const apSetParts = [
    '#status = :done', '#updatedAt = :updatedAt', '#paymentMethod = :method', '#paymentDate = :date',
    '#paymentReference = :reference', '#paidBy = :paidBy', '#paidAt = :paidAt',
  ]

  if (sourceInvoiceId && source) {

    // The source may have been edited (vendor typo, amount fix) since it was sent.
    // The source `updatedAt` guard below makes this read consistent with the write, so
    // fold the current snapshot into the AP row instead of refusing the payment.
    // An invoice that came in on vendorpayments@ keeps its own amount, vendor and number: Jason may have split the maintenance invoice
    // across several trucks, so the first line's amount is not what is owed (Ryne 2026-12-09).
    splitLines = typeof source.vendorPayableId === 'string' && source.vendorPayableId !== ''
    if (!source.vendorPayableId) {
      const snapshot = buildSnapshotFromSource(source)
      Object.assign(apNames, {
        '#vendor': 'vendor', '#invoiceNumber': 'invoiceNumber', '#amount': 'amount',
        '#invoiceDate': 'invoiceDate', '#description': 'description', '#subject': 'subject',
      })
      Object.assign(apValues, {
        ':vendor': snapshot.vendor != null ? { S: snapshot.vendor } : { NULL: true },
        ':invoiceNumber': snapshot.invoiceNumber != null ? { S: snapshot.invoiceNumber } : { NULL: true },
        ':amount': snapshot.amount != null ? { N: String(snapshot.amount) } : { NULL: true },
        ':invoiceDate': snapshot.invoiceDate != null ? { S: snapshot.invoiceDate } : { NULL: true },
        ':description': snapshot.description != null ? { S: snapshot.description } : { NULL: true },
        ':subject': { S: snapshot.subject },
      })
      apSetParts.push(
        '#vendor = :vendor', '#invoiceNumber = :invoiceNumber', '#amount = :amount',
        '#invoiceDate = :invoiceDate', '#description = :description', '#subject = :subject',
      )
    }

    const existingApMethod = existing.paymentMethod ?? ''
    const existingApDate = existing.paymentDate ?? ''
    const sourceMethod = sourcePaymentMethod(source) ?? ''
    const sourceDate = sourcePaymentDate(source) ?? ''

    if (existingApDate !== '') {
      // AP already recorded a payment. The source must still reflect that same
      // payment before we overwrite it with the corrected/new input.
      if (sourceMethod !== existingApMethod || sourceDate !== existingApDate) {
        throw new Error(
          `Linked maintenance invoice payment does not match this AP (${existingApMethod || 'method'} / ${existingApDate || 'date'}).`,
        )
      }
    } else if (sourceDate !== '') {
      throw new Error(
        `Linked maintenance invoice is already paid (${sourceMethod || 'method'} / ${sourceDate || 'date'}).`,
      )
    }

    const sourceUpdatedAt = typeof source.updatedAt === 'string' ? source.updatedAt : ''
    const sourceNames: Record<string, string> = {
      '#updatedAt': 'updatedAt',
      '#paymentMethod': 'paymentMethod',
      '#paymentDate': 'paymentDate',
    }
    const sourceValues: Record<string, AttributeValue> = {}
    const sourceConditionParts = ['attribute_exists(id)']

    if (sourceUpdatedAt !== '') {
      sourceValues[':sourceUpdatedAt'] = { S: sourceUpdatedAt }
      sourceConditionParts.push('#updatedAt = :sourceUpdatedAt')
    } else {
      // Legacy rows without updatedAt: match the observed payment fields.
      if (sourceMethod !== '') {
        sourceValues[':sourceMethod'] = { S: sourceMethod }
        sourceConditionParts.push('#paymentMethod = :sourceMethod')
      } else {
        sourceConditionParts.push('attribute_not_exists(#paymentMethod)')
      }
      if (sourceDate !== '') {
        sourceValues[':sourceDate'] = { S: sourceDate }
        sourceConditionParts.push('#paymentDate = :sourceDate')
      } else {
        sourceConditionParts.push('attribute_not_exists(#paymentDate)')
      }
    }

    transactItems.push({
      Update: {
        TableName: MAINTENANCE_TABLE_NAME,
        Key: marshall({ id: sourceInvoiceId }),
        ConditionExpression: sourceConditionParts.join(' AND '),
        UpdateExpression: 'SET #paymentMethod = :method, #paymentDate = :date, #updatedAt = :updatedAt',
        ExpressionAttributeNames: sourceNames,
        ExpressionAttributeValues: {
          ...sourceValues,
          ':method': { S: paymentMethod },
          ':date': { S: paymentDate },
          ':updatedAt': { S: now },
        },
      },
    })
  }

  // AP item leads the transaction (tests and the conflict message read it as [0]).
  transactItems.unshift({
    Update: {
      TableName: TABLE_NAME,
      Key: marshall({ id }),
      ConditionExpression: '#updatedAt = :expectedUpdatedAt AND (#status = :needToPay OR #status = :done)',
      UpdateExpression: `SET ${apSetParts.join(', ')}`,
      ExpressionAttributeNames: apNames,
      ExpressionAttributeValues: apValues,
    },
  })

  try {
    await dynamo.send(new TransactWriteItemsCommand({ TransactItems: transactItems }))
  } catch (err: unknown) {
    if (errorName(err) === 'TransactionCanceledException') {
      throw conflictError(
        'Conflict: the linked maintenance invoice was paid or edited by someone else, or this AP row changed. Refresh the queue and try again.',
        err,
      )
    }
    throw err
  }

  // The other lines of a split invoice are paid with it.
  if (splitLines && sourceInvoiceId) await mirrorToSplitLines(id, sourceInvoiceId, { method: paymentMethod, date: paymentDate }, now)

  const updated = await getAp(id)
  if (!updated) throw new Error('AP item disappeared after update')
  return { item: updated }
}

/**
 * ROUTE_MAINTENANCE_VENDOR (Ryne 2026-12-09): a vendor was just tagged maintenance, so its unpaid e-mailed bills that have an amount also go
 * to Fleet > Invoices as PENDING for Jason to allocate. Linked both ways like a new arrival; a bill already linked is left alone.
 */
async function routeMaintenanceVendorAction(input: Record<string, unknown>): Promise<{ routed: number; skippedNoAmount: number }> {
  const names = [input.vendor, ...(Array.isArray(input.aliases) ? input.aliases : [])].filter((n): n is string => typeof n === 'string' && n.trim() !== '')
  if (names.length === 0) throw new Error('vendor is required')
  const now = nowIso()
  let routed = 0
  let skippedNoAmount = 0
  let key: Record<string, AttributeValue> | undefined
  do {
    const page = await dynamo.send(new ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: '#s = :need AND #src = :email',
      ExpressionAttributeNames: { '#s': 'status', '#src': 'source' },
      ExpressionAttributeValues: { ':need': { S: 'NEED_TO_PAY' }, ':email': { S: 'EMAIL' } },
      ExclusiveStartKey: key,
    }))
    for (const item of page.Items ?? []) {
      const row = unmarshall(item) as VendorPayable
      if (row.sourceInvoiceId || !names.some((n) => sameVendor(n, row.vendor))) continue
      if (row.amount == null || row.amount <= 0) { skippedNoAmount += 1; continue }
      const maintId = `vp:${row.id}`
      try {
        await dynamo.send(new PutItemCommand({
          TableName: MAINTENANCE_TABLE_NAME,
          Item: marshall({
            __typename: 'MaintenanceInvoice', id: maintId, equipmentId: 'unassigned', date: row.invoiceDate ?? now.slice(0, 10), vendor: row.vendor ?? null,
            description: row.description ?? row.subject ?? null, amount: row.amount, invoiceNumber: row.invoiceNumber ?? null, source: 'VENDOR_AP', status: 'PENDING',
            externalId: `vendorap:${row.id}`, vendorPayableId: row.id, createdAt: now, updatedAt: now,
          }, { removeUndefinedValues: true }),
          ConditionExpression: 'attribute_not_exists(id)',
        }))
      } catch (err: unknown) {
        if (errorName(err) !== 'ConditionalCheckFailedException') throw err
      }
      await dynamo.send(new UpdateItemCommand({
        TableName: TABLE_NAME, Key: marshall({ id: row.id }),
        UpdateExpression: 'SET sourceInvoiceId = :m, updatedAt = :t',
        ExpressionAttributeValues: { ':m': { S: maintId }, ':t': { S: now } },
      }))
      routed += 1
    }
    key = page.LastEvaluatedKey
  } while (key)
  return { routed, skippedNoAmount }
}

/** The other maintenance invoices Jason split off a payable's invoice: same payable, other trucks. Paid and reopened with the payable. */
async function mirrorToSplitLines(payableId: string, exceptId: string, payment: { method: string; date: string } | null, now: string): Promise<void> {
  let key: Record<string, AttributeValue> | undefined
  do {
    const page = await dynamo.send(new ScanCommand({
      TableName: MAINTENANCE_TABLE_NAME,
      FilterExpression: '#v = :p AND #id <> :e',
      ExpressionAttributeNames: { '#v': 'vendorPayableId', '#id': 'id' },
      ExpressionAttributeValues: { ':p': { S: payableId }, ':e': { S: exceptId } },
      ProjectionExpression: '#id',
      ExclusiveStartKey: key,
    }))
    for (const item of page.Items ?? []) {
      const sibling = String(unmarshall(item).id)
      await dynamo.send(new UpdateItemCommand({
        TableName: MAINTENANCE_TABLE_NAME,
        Key: marshall({ id: sibling }),
        UpdateExpression: payment ? 'SET paymentMethod = :m, paymentDate = :d, updatedAt = :t' : 'REMOVE paymentMethod, paymentDate SET updatedAt = :t',
        ExpressionAttributeValues: payment ? { ':m': { S: payment.method }, ':d': { S: payment.date }, ':t': { S: now } } : { ':t': { S: now } },
      }))
    }
    key = page.LastEvaluatedKey
  } while (key)
}

async function reopenAction(
  args: { id?: string | null; input?: Record<string, unknown> },
): Promise<ActionResult> {
  const id = assertDefined(args.id, 'id')
  const input = args.input ?? {}
  const expectedUpdatedAt = assertDefined(input.expectedUpdatedAt, 'expectedUpdatedAt')
  if (typeof expectedUpdatedAt !== 'string') throw new Error('expectedUpdatedAt must be a string')

  const existing = await getAp(id)
  if (!existing) throw new Error(`Vendor payable not found: ${id}`)
  if (existing.status !== 'DONE') {
    throw new Error('Cannot reopen: vendor payable is not completed')
  }

  // A link to a maintenance invoice that is gone (deleted, or never saved) must not strand the payable: then only the AP row changes
  // (Ryne 2026-12-23: Lyons Truck Parts could not be marked paid).
  let sourceInvoiceId = existing.sourceInvoiceId
  const source = sourceInvoiceId ? await getMaintenanceInvoice(sourceInvoiceId) : null
  if (sourceInvoiceId && !source) {
    console.warn(`[vendor-ap-actions] ${id}: linked maintenance invoice ${sourceInvoiceId} not found; continuing without it`)
    sourceInvoiceId = null
  }
  const now = nowIso()

  const transactItems: TransactWriteItem[] = []
  let splitLines = false

  transactItems.push({
    Update: {
      TableName: TABLE_NAME,
      Key: marshall({ id }),
      ConditionExpression: '#updatedAt = :expectedUpdatedAt AND #status = :done',
      UpdateExpression:
        'SET #status = :needToPay, #updatedAt = :updatedAt, #paymentMethod = :empty, #paymentDate = :empty, #paymentReference = :empty, #paidBy = :empty, #paidAt = :empty',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#updatedAt': 'updatedAt',
        '#paymentMethod': 'paymentMethod',
        '#paymentDate': 'paymentDate',
        '#paymentReference': 'paymentReference',
        '#paidBy': 'paidBy',
        '#paidAt': 'paidAt',
      },
      ExpressionAttributeValues: {
        ':expectedUpdatedAt': { S: expectedUpdatedAt },
        ':done': { S: 'DONE' as VendorPayableStatus },
        ':needToPay': { S: 'NEED_TO_PAY' },
        ':updatedAt': { S: now },
        ':empty': { NULL: true },
      },
    },
  })

  if (sourceInvoiceId && source) {
    splitLines = typeof source.vendorPayableId === 'string' && source.vendorPayableId !== ''

    const apMethod = existing.paymentMethod ?? ''
    const apDate = existing.paymentDate ?? ''
    const sourceMethod = sourcePaymentMethod(source) ?? ''
    const sourceDate = sourcePaymentDate(source) ?? ''

    if (apDate === '') {
      throw new Error('Cannot reopen: AP has no recorded payment date')
    }
    if (sourceMethod !== apMethod || sourceDate !== apDate) {
      throw new Error(
        'Cannot reopen: linked maintenance invoice payment has changed externally. Undo the external payment first.',
      )
    }

    const sourceUpdatedAt = typeof source.updatedAt === 'string' ? source.updatedAt : ''
    const sourceNames: Record<string, string> = {
      '#updatedAt': 'updatedAt',
      '#paymentMethod': 'paymentMethod',
      '#paymentDate': 'paymentDate',
    }
    const sourceValues: Record<string, AttributeValue> = {}
    const sourceConditionParts = ['attribute_exists(id)']

    if (sourceUpdatedAt !== '') {
      sourceValues[':sourceUpdatedAt'] = { S: sourceUpdatedAt }
      sourceConditionParts.push('#updatedAt = :sourceUpdatedAt')
    } else {
      // Legacy rows without updatedAt: match the observed payment fields.
      if (sourceMethod !== '') {
        sourceValues[':sourceMethod'] = { S: sourceMethod }
        sourceConditionParts.push('#paymentMethod = :sourceMethod')
      } else {
        sourceConditionParts.push('attribute_not_exists(#paymentMethod)')
      }
      if (sourceDate !== '') {
        sourceValues[':sourceDate'] = { S: sourceDate }
        sourceConditionParts.push('#paymentDate = :sourceDate')
      } else {
        sourceConditionParts.push('attribute_not_exists(#paymentDate)')
      }
    }

    transactItems.push({
      Update: {
        TableName: MAINTENANCE_TABLE_NAME,
        Key: marshall({ id: sourceInvoiceId }),
        ConditionExpression: sourceConditionParts.join(' AND '),
        UpdateExpression: 'REMOVE #paymentMethod, #paymentDate SET #updatedAt = :updatedAt',
        ExpressionAttributeNames: sourceNames,
        ExpressionAttributeValues: { ...sourceValues, ':updatedAt': { S: now } },
      },
    })
  }

  try {
    await dynamo.send(new TransactWriteItemsCommand({ TransactItems: transactItems }))
  } catch (err: unknown) {
    if (errorName(err) === 'TransactionCanceledException') {
      throw conflictError('Conflict: linked invoice was modified or the AP row was already updated', err)
    }
    throw err
  }

  if (splitLines && sourceInvoiceId) await mirrorToSplitLines(id, sourceInvoiceId, null, now)

  const updated = await getAp(id)
  if (!updated) throw new Error('AP item disappeared after reopen')
  return { item: updated }
}

// ── Handler ────────────────────────────────────────────────────────────────

export const handler = async (event: AppSyncEvent): Promise<ActionResult> => {
  const action = event.arguments.action as Action
  const caller = await authorize(action, event.identity)
  const input = parseInput(event.arguments.input)

  switch (action) {
    case 'SEND_MAINTENANCE':
      return sendMaintenanceAction({ maintenanceInvoiceId: event.arguments.maintenanceInvoiceId })
    case 'UPDATE_DETAILS':
      return updateDetailsAction({ id: event.arguments.id, input })
    case 'COMPLETE':
    {
      const result = await completeAction({ id: event.arguments.id, input }, caller)
      const confirmed = await sendPaymentConfirmation(result.item, input)
      return confirmed ? { ...result, item: confirmed } : result
    }
    case 'REOPEN':
      return reopenAction({ id: event.arguments.id, input })
    case 'SET_ATTACHMENTS':
      return setAttachmentsAction({ id: event.arguments.id, input })
    case 'SEND_REMITTANCE':
      return sendRemittanceAction(input) as unknown as ActionResult
    case 'ROUTE_MAINTENANCE_VENDOR':
      return routeMaintenanceVendorAction(input) as unknown as ActionResult
    default:
      throw new Error(`Unknown action: ${action}`)
  }
}

/**
 * One remittance e-mail for several paid bills (Ryne 2026-12-10): the addresses are typed or come from the pay-to's profile.
 * Every bill must already be paid. Records who was told on each bill. Refuses, with the reason, when nothing could be sent.
 */
async function sendRemittanceAction(input: Record<string, unknown>): Promise<{ sent: number; to: string[] }> {
  if (!FROM_ADDRESS) throw new Error('E-mail is not set up here, so the remittance was not sent')
  const ids = Array.isArray(input.ids) ? input.ids.filter((x): x is string => typeof x === 'string') : []
  const to = (Array.isArray(input.to) ? input.to : []).filter((e): e is string => looksLikeEmail(e)).map((e) => e.trim())
  if (ids.length === 0) throw new Error('ids are required')
  if (to.length === 0) throw new Error('Add at least one valid e-mail address')
  const items: VendorPayable[] = []
  for (const id of ids) {
    const got = await dynamo.send(new GetItemCommand({ TableName: TABLE_NAME, Key: { id: { S: id } } }))
    if (!got.Item) throw new Error(`Bill not found: ${id}`)
    const item = unmarshall(got.Item) as VendorPayable
    if (item.status !== 'DONE' || !item.paymentMethod || !item.paymentDate) throw new Error(`${item.vendor ?? 'A bill'} ${item.invoiceNumber ?? ''} is not paid yet`.replace('  ', ' '))
    items.push(item)
  }
  const first = items[0]
  const payee = typeof input.payee === 'string' && input.payee.trim() ? input.payee.trim() : (first.vendor ?? 'there')
  const live = await loadLiveProfiles().catch(() => [])
  const accounts = await Promise.all(items.map((i) => remitInfoFor(i.vendor, live).then((r) => r.accountNumber)))
  const { subject, text } = remittanceEmail({
    payee, lines: items.map((i, n) => ({ vendor: i.vendor, invoiceNumber: i.invoiceNumber, amountCents: i.amount, accountNumber: accounts[n] })),
    paymentMethod: first.paymentMethod!, paymentDate: first.paymentDate!, paymentReference: first.paymentReference, payer: PAYER_NAME,
  })
  await ses.send(new SendEmailCommand({
    FromEmailAddress: FROM_ADDRESS,
    ReplyToAddresses: CONFIRM_CC ? [CONFIRM_CC] : undefined,
    Destination: { ToAddresses: to, CcAddresses: CONFIRM_CC ? [CONFIRM_CC] : undefined },
    Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text } } } },
  }))
  const now = nowIso()
  for (const i of items) {
    try {
      await dynamo.send(new UpdateItemCommand({
        TableName: TABLE_NAME, Key: { id: { S: i.id } },
        UpdateExpression: 'SET confirmationSentAt = :at, confirmationSentTo = :to',
        ExpressionAttributeValues: { ':at': { S: now }, ':to': { S: to.join(', ') } },
      }))
    } catch (err) { console.warn('[vendor-ap-actions] could not record remittance', i.id, String(err)) }
  }
  console.log('[vendor-ap-actions] remittance sent', { count: items.length, to })
  return { sent: items.length, to }
}

/**
 * Tell the vendor the payment went out, when they asked for it and we know where to
 * write. The invoice's sender is the default address; a typed vendorEmail wins. Never
 * fatal: the payment is recorded whether or not the email goes.
 */
/**
 * The remittance addresses for a vendor's bill (Ryne 2026-12-10): the pay-to's own profile when the vendor is paid to someone else,
 * else the vendor's profile. Empty when none is set. Never fatal.
 */
async function loadLiveProfiles(): Promise<Array<Record<string, unknown>>> {
  if (!PROFILE_TABLE_NAME) return []
  const rows: Array<Record<string, unknown>> = []
  let start: Record<string, AttributeValue> | undefined
  do {
    const page = await dynamo.send(new ScanCommand({ TableName: PROFILE_TABLE_NAME, ExclusiveStartKey: start }))
    rows.push(...(page.Items ?? []).map((i) => unmarshall(i)))
    start = page.LastEvaluatedKey
  } while (start)
  return rows.filter((r) => !r.archivedAt)
}

/** The remittance addresses and our account number for a vendor's bill (the account is the vendor's own, else its pay-to's). Never fatal. */
async function remitInfoFor(vendor: string | null | undefined, preloaded?: Array<Record<string, unknown>>): Promise<{ emails: string[]; accountNumber: string | null }> {
  if (!PROFILE_TABLE_NAME || !vendor) return { emails: [], accountNumber: null }
  const key = (n: string | null | undefined) => String(n ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  try {
    const live = preloaded ?? await loadLiveProfiles()
    const find = (name: string) => live.find((r) => r.nameKey === key(name) || ((r.aliases as string[] | undefined) ?? []).some((a) => key(a) === key(name)))
    const own = find(vendor)
    const payee = typeof own?.payableTo === 'string' && own.payableTo.trim() ? find(own.payableTo) : null
    const raw = String(payee?.remitEmail ?? own?.remitEmail ?? '')
    const acct = String(own?.accountNumber ?? payee?.accountNumber ?? '').trim()
    return { emails: raw.split(/[,;\s]+/).map((e) => e.trim()).filter((e) => looksLikeEmail(e)), accountNumber: acct || null }
  } catch (err) {
    console.warn('[vendor-ap-actions] could not read the remittance details', String(err))
    return { emails: [], accountNumber: null }
  }
}

async function sendPaymentConfirmation(item: VendorPayable, input: Record<string, unknown>): Promise<VendorPayable | null> {
  if (input.notifyVendor === false || !FROM_ADDRESS) return null
  const { emails: remit, accountNumber } = await remitInfoFor(item.vendor)
  const fallback = looksLikeEmail(item.vendorEmail) ? item.vendorEmail.trim() : looksLikeEmail(item.fromEmail) ? item.fromEmail.trim() : null
  // A pay-to with a remittance address gets the notice there; otherwise it goes to the vendor as before.
  const recipients = remit.length > 0 ? remit : fallback ? [fallback] : []
  const to = recipients.join(', ')
  if (recipients.length === 0 || !item.paymentMethod || !item.paymentDate) return null
  const { subject, text } = paymentConfirmationEmail({
    vendor: item.vendor, invoiceNumber: item.invoiceNumber, amountCents: item.amount,
    paymentMethod: item.paymentMethod, paymentDate: item.paymentDate, paymentReference: item.paymentReference, payer: PAYER_NAME, accountNumber,
  })
  try {
    await ses.send(new SendEmailCommand({
      FromEmailAddress: FROM_ADDRESS,
      ReplyToAddresses: CONFIRM_CC ? [CONFIRM_CC] : undefined,
      Destination: { ToAddresses: recipients, CcAddresses: CONFIRM_CC ? [CONFIRM_CC] : undefined },
      Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text } } } },
    }))
  } catch (err) {
    console.error('[vendor-ap-actions] confirmation email failed', { id: item.id, to, err: String(err) })
    return null
  }
  const now = nowIso()
  try {
    await dynamo.send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { id: { S: item.id } },
      UpdateExpression: 'SET confirmationSentAt = :at, confirmationSentTo = :to',
      ExpressionAttributeValues: { ':at': { S: now }, ':to': { S: to } },
    }))
  } catch (err) {
    console.warn('[vendor-ap-actions] could not record confirmation', String(err))
  }
  console.log('[vendor-ap-actions] confirmation sent', { id: item.id, to })
  return { ...item, confirmationSentAt: now, confirmationSentTo: to }
}
