/**
 * Driver PWA HTTP API (Lambda Function URL).
 *
 * All routes except `/auth/*` and `/email-intake/*` require a driver-pool id token.
 * The handler verifies the token with aws-jwt-verify and resolves the caller's roster
 * record server-side. A submission belonging to another driver returns 404 with no
 * payload.
 *
 * `/email-intake/*` is a shared-secret endpoint for the loads inbox Gmail bridge; it
 * is routed before any Cognito branch and can never reach a driver-scoped route.
 */

import { randomUUID, createHash, timingSafeEqual } from 'crypto'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  ScanCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb'
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda'
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm'
import { DynamoDBClient as DispatchDynamo } from '@aws-sdk/client-dynamodb'
import { DispatchStore, tablesFromEnv as dispatchTablesFromEnv, recordDriverStatus } from '../_shared/dispatchStore'
import { ptoAllowanceForYear } from '../../../src/lib/ptoAllowance'
import { adjustmentForYear, carriedOverDays } from '../../../src/lib/ptoAdjustment'
import { dispatcherContactFor, toE164Strict } from '../../../src/lib/dispatch'
import { slackClient } from '../_shared/slackApi'
import { mirrorInbound, slackMirrorEnabled } from '../_shared/slackDispatch'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { CognitoJwtVerifier } from 'aws-jwt-verify'
import {
  buildSettlement,
  listWeekStarts,
  type Settlement,
  type RawAmazonTrip,
  type RawCredit,
  type RawDeduction,
  type RawDriverPaySetting,
  type RawFuelTransaction,
  type FactoringFields,
} from './settlement'
import { weekStartOfISO, shiftWeek } from '../../../src/features/driver-pay/week'
import { buildPodIndex, loadHasPod, type PodIndex } from '../../../src/lib/podPresence'
import { normalizePro } from '../../../src/lib/proNumber'
import { docTypeLabel, driverAdditionalDocType, isDriverDocType, loadExtraDocTypes } from '../../../src/lib/loadRequiredDocs'
import {
  openLoadsForDriver,
  driverIsOnLoad,
  laneLabel,
  lastApptAt,
  recentLoadsForDriver,
} from '../../../src/lib/driverJourney'
import type { Load, Stop } from '../../../src/types'
import { isEligiblePayGroup } from './scope'
import { deliveredWindowEnd } from './deliveredWindow'

/** Exclusive end of a pay week — the Sunday after it, as a bare date. */
function weekEndExclusive(periodStart: string): string {
  const d = new Date(`${periodStart}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 7)
  return d.toISOString().slice(0, 10)
}
/*
 * How far back the week picker looks. Ivan's drivers care about the week they are in and
 * the one just gone; a year of history on a phone is scrolling, not information.
 */
const PAPERWORK_HISTORY_START = '2026-09-01'
import { addHolidayPay } from './holidayPay'
import { driverProgramOf, timeClockFor, trailerRequiredOnPickup } from '../../../src/lib/driverProgram'
import { creditCounts } from '../../../src/lib/payCreditApproval'
import { debtSummary } from '../../../src/lib/ownerOperatorDebt'
import { normalizePaperworkLocation, paperworkLocationLabel, type PaperworkLocation } from '../../../src/lib/paperworkLocation'
import { parsePaperworkLocation } from './paperwork'
import { pmStatus, type PmStatus } from '../../../src/lib/pmDue'
import { toHosDay, type HosDay, type MotiveLog } from '../../../src/lib/motiveHos'
import {
  summarizeWeek, weekStartOf, weekDays, recentWeekStarts, isOpenShift, rowMinutes,
  type TimeClockRow,
} from '../../../src/lib/timeClock'
import { isOvernightLoad } from '../../../src/lib/overnightLoads'
import { getStops } from '../../../src/lib/stops'
import { flagAccessorialsFromMisc } from './accessorialFlag'
import { parseDriverNotes, ownNoteIndex, withNoteText, withoutNote } from './locationNotes'
import { matchLocation, newLocationItem, type LocationLike } from './locationFromStop'
import { chicagoDateStr } from '../../../src/lib/date'
import { reorderedSortValues } from '../../../src/lib/loadReorder'
import { selfPtoProblem, PTO_HOURS,
  validateTimeOffRequest, overlappingRequest, addDaysISO, describeRange, ptoDaysUsed, ptoRowFor, statusOf, yearOf, timeOffSlackText,
  type TimeOffType, type TimeOffStatus,
} from '../../../src/lib/timeOff'
import { locateCity } from '../../../src/lib/eldRadius'
import {
  applyStopEvent, estimateEta, planDeliveryEta, withEta, type LatLng, type StopEvent,
  deliveriesClosedByPod, closeDeliveries,
} from '../../../src/lib/stopEvents'
import {
  buildPaperworkLoad,
  driverIsOnPaperworkLoad,
  matchLoadForDriverRef,
  stopOwner,
  summarize,
  type LoadTimeRow,
  type PaperworkLoadLike,
  type PodDocRow,
  referenceOf,
} from './paperwork'
import {
  OWNER_OP_FIRST_PERIOD,
  ownerOpTripsFor,
  ownerOpCarriesWeeklyCharges,
  type OwnerOpLoadLike,
  type OwnerOpTrip,
} from '../../../src/lib/ownerOperatorTrips'
import { notifyRateconSubmitted, notifyPodAdded,
  notifyMiscAdded, RATECON_SUBJECT_PREFIX, type SubmissionNotice, type ThreadRefs } from './notify'
import { shipmentDocPresence, type ShipmentDocLike, type ShipmentDocPresence } from '../../../src/lib/shipmentDocPresence'
import { stopPlace, stopsList } from '../../../src/lib/stopPlace'

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

/*
 * The dispatch number drivers call and text, shown at the top of the app. Read from the
 * same SSM parameter the Dispatch Lambdas use, so buying a new number never needs a
 * release here; cached per container, null when it is not set up yet.
 */
const ssm = new SSMClient({})
const DISPATCH_PARAM_PATH = process.env.DISPATCH_PARAM_PATH ?? ''
let dispatchPhoneCache: { at: number; value: string | null } | null = null
/*
 * What the driver just reported, as a line in their Dispatch conversation (and their Slack
 * channel when they have one), so the office sees "On site at pickup · Batory" in the same
 * thread as their texts. Best effort: a failure here never fails the status update itself.
 */
const dispatchDynamo = new DispatchDynamo({})
const SLACK_BOT_TOKEN_FOR_DISPATCH = process.env.SLACK_BOT_TOKEN ?? ''
async function postDriverStatus(driver: DriverRow, text: string, at: string): Promise<void> {
  const tables = dispatchTablesFromEnv()
  if (!tables.conversations || !tables.messages) return
  try {
    const store = new DispatchStore(dispatchDynamo, tables)
    const r = await recordDriverStatus(store, { id: driver.id, name: driver.name, phone: driver.phone ?? '', active: driver.active }, text, at)
    if (!r || !r.conversation.slackChannelId || !SLACK_BOT_TOKEN_FOR_DISPATCH) return
    const settings = await store.getSettings().catch(() => null)
    if (!slackMirrorEnabled(settings)) return
    await mirrorInbound({ slack: slackClient(SLACK_BOT_TOKEN_FOR_DISPATCH), store, settings }, r.conversation, r.message, () => Promise.reject(new Error('no media')))
  } catch (err) {
    console.warn('[driver-app-api] dispatch status not recorded', String(err))
  }
}

/** The driver's own dispatcher's number, when Dispatch settings list one for them. */
async function dispatcherFor(driver: DriverRow): Promise<{ name: string; phone: string } | null> {
  const tables = dispatchTablesFromEnv()
  if (!tables.conversations || !tables.messages) return null
  try {
    const settings = await new DispatchStore(dispatchDynamo, tables).getSettings()
    const c = dispatcherContactFor(settings, driver)
    return c ? { name: c.name, phone: c.phone } : null
  } catch (err) {
    console.warn('[driver-app-api] dispatcher contact unavailable', String(err))
    return null
  }
}

async function dispatchPhone(): Promise<string | null> {
  if (dispatchPhoneCache && Date.now() - dispatchPhoneCache.at < 5 * 60 * 1000) return dispatchPhoneCache.value
  if (!DISPATCH_PARAM_PATH) return null
  let value: string | null = null
  try {
    const r = await ssm.send(new GetParameterCommand({ Name: `${DISPATCH_PARAM_PATH.replace(/\/+$/, '')}/DISPATCH_NUMBER` }))
    value = r.Parameter?.Value?.trim() || null
  } catch (err) {
    console.warn('[driver-app-api] dispatch number unavailable', String(err))
  }
  if (value) dispatchPhoneCache = { at: Date.now(), value }
  return value
}

const DRIVER_SUBMISSION_TABLE = process.env.DRIVER_SUBMISSION_TABLE_NAME!
const DRIVER_SUBMISSION_DOC_TABLE = process.env.DRIVER_SUBMISSION_DOC_TABLE_NAME!
/** pod-actions runs the scan cleanup. Absent in stacks where PODs are not wired. */
const POD_FUNCTION_NAME = process.env.POD_FUNCTION_NAME ?? ''
/** Step K. The workflow agent a committed rate confirmation is handed to. */
const WORKFLOW_AGENT_FUNCTION_NAME = process.env.WORKFLOW_AGENT_FUNCTION_NAME ?? ''
const DRIVER_TABLE = process.env.DRIVER_TABLE_NAME!
const DRIVER_LOAD_TIME_TABLE = process.env.DRIVER_LOAD_TIME_TABLE_NAME ?? ''
const DRIVER_PAY_SETTING_TABLE = process.env.DRIVER_PAY_SETTING_TABLE_NAME!
const AMAZON_TRIP_TABLE = process.env.AMAZON_TRIP_TABLE_NAME!
const LOAD_TABLE_NAME = process.env.LOAD_TABLE_NAME!
const CUSTOMER_TABLE_NAME = process.env.CUSTOMER_TABLE_NAME ?? ''
const LOCATION_TABLE_NAME = process.env.LOCATION_TABLE_NAME ?? ''
const POD_DOCUMENT_TABLE_NAME = process.env.POD_DOCUMENT_TABLE_NAME ?? ''
// Read-only: which shipment documents are filed, so a ticked lumper receipt shows as done.
const SHIPMENT_DOCUMENT_TABLE_NAME = process.env.SHIPMENT_DOCUMENT_TABLE_NAME ?? ''
const EQUIPMENT_TABLE = process.env.EQUIPMENT_TABLE_NAME ?? ''
/** Step AK: the truck's work phone. Unset = the app simply shows no work-phone line. */
const TRUCK_CONFIG_TABLE = process.env.TRUCK_CONFIG_TABLE_NAME ?? ''
const TRUCK_LOCATION_TABLE = process.env.TRUCK_LOCATION_TABLE_NAME ?? ''
const MAINTENANCE_TASK_TABLE = process.env.MAINTENANCE_TASK_TABLE_NAME ?? ''
// Open-question rows (Feedback), shown in Accounting → Needs review: an unmatched driver POD is raised there. PutItem only.
const FEEDBACK_TABLE = process.env.FEEDBACK_TABLE_NAME ?? ''
const MOTIVE_API_KEY = process.env.MOTIVE_API_KEY ?? ''
const MOTIVE_BASE = 'https://api.gomotive.com/v1'
const TIME_CLOCK_TABLE = process.env.TIME_CLOCK_TABLE_NAME ?? ''
const DRIVER_AVAILABILITY_TABLE = process.env.DRIVER_AVAILABILITY_TABLE_NAME ?? ''
/** Slack id for Ruben: the SLACK_RUBEN_USER_ID override, else looked up once by e-mail (users:read.email). */
let rubenMentionCache: string | null = null
async function rubenMention(): Promise<string> {
  if (rubenMentionCache) return rubenMentionCache
  const fixed = (process.env.SLACK_RUBEN_USER_ID ?? '').trim()
  if (fixed) return (rubenMentionCache = `<@${fixed}>`)
  try {
    const found = await slackClient(SLACK_BOT_TOKEN_FOR_DISPATCH).call<{ user?: { id?: string } }>('users.lookupByEmail', { email: 'ruben@bcatcorp.com' })
    if (found.user?.id) return (rubenMentionCache = `<@${found.user.id}>`)
  } catch (err) {
    console.warn('[driver-app-api] could not look Ruben up in Slack', err instanceof Error ? err.message : String(err))
  }
  return '@Ruben'
}

/** A driver's time-off request, in #bcat-global with Ruben tagged. Never throws: a failed ping must not fail the request. */
async function pingTimeOffRequest(req: { driverName: string; type: TimeOffType; startDate: string; endDate: string; hours: number; note?: string | null }): Promise<void> {
  await postGlobal(async () => timeOffSlackText({ ...req, mention: await rubenMention() }))
}

/** A line in the office channel. Best effort: what it reports is already saved. */
async function postGlobal(text: string | (() => Promise<string>)): Promise<void> {
  const channel = (process.env.SLACK_GLOBAL_CHANNEL_ID ?? '').trim()
  if (!channel || !SLACK_BOT_TOKEN_FOR_DISPATCH) return
  try {
    await slackClient(SLACK_BOT_TOKEN_FOR_DISPATCH).call('chat.postMessage', { channel, text: typeof text === 'string' ? text : await text() })
  } catch (err) {
    console.warn('[driver-app-api] office Slack post failed', err instanceof Error ? err.message : String(err))
  }
}

/** How far either way staff may enter a PTO day (a driver's own window is narrower: src/lib/timeOff.ts). */
const STAFF_PTO_WINDOW_DAYS = 60
const PAY_DEDUCTION_TABLE = process.env.DRIVER_PAY_DEDUCTION_TABLE_NAME!
const PAY_CREDIT_TABLE = process.env.DRIVER_PAY_CREDIT_TABLE_NAME!
const DEBT_TABLE = process.env.OWNER_OPERATOR_DEBT_TABLE_NAME
const FUEL_TX_TABLE = process.env.FUEL_TRANSACTION_TABLE_NAME!
const BUCKET = process.env.BUCKET_NAME!
const DRIVER_USER_POOL_ID = process.env.DRIVER_USER_POOL_ID!
const DRIVER_USER_POOL_CLIENT_ID = process.env.DRIVER_USER_POOL_CLIENT_ID!

/*
 * ── Impersonation ───────────────────────────────────────────────────────────
 *
 * An admin can open a driver's app as that driver, so "what are they seeing?" is answered
 * by looking rather than by asking someone on a truck to describe a screen.
 *
 * Three things make that safe to have at all, and none of them is optional:
 *
 *   - the STAFF pool is only ever consulted when the caller asks for it explicitly, by
 *     sending this header. A staff token on an ordinary request is still rejected.
 *   - the caller must be an admin. Being a staff member is not enough.
 *   - it is READ ONLY. Every write is refused while impersonating, so nothing a driver
 *     did can ever have been done by somebody else wearing their name.
 *
 * Every accepted impersonation is written to the audit log before the request is served.
 */
const IMPERSONATE_HEADER = 'x-bcat-impersonate-driver'
const STAFF_USER_POOL_ID = process.env.STAFF_USER_POOL_ID ?? ''
const STAFF_USER_POOL_CLIENT_ID = process.env.STAFF_USER_POOL_CLIENT_ID ?? ''
const AUDIT_LOG_TABLE = process.env.AUDIT_LOG_TABLE_NAME ?? ''

/** Who may do it. Deliberately a list, not a group: this reads another person's pay. */
const IMPERSONATION_ADMINS = ['ryne@bcatcorp.com', 'dennis@bcatcorp.com']

const staffVerifier = STAFF_USER_POOL_ID && STAFF_USER_POOL_CLIENT_ID
  ? CognitoJwtVerifier.create({
      userPoolId: STAFF_USER_POOL_ID,
      tokenUse: 'id',
      clientId: STAFF_USER_POOL_CLIENT_ID,
    })
  : null

const verifier = CognitoJwtVerifier.create({
  userPoolId: DRIVER_USER_POOL_ID,
  tokenUse: 'id',
  clientId: DRIVER_USER_POOL_CLIENT_ID,
})

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024
const MAX_PAGES = 12
/**
 * Any image, or a PDF.
 *
 * This was four named types, and it is the second place a driver's own photo was refused:
 * a phone that hands over a HEIC — which every recent iPhone does — got "unsupported
 * content type" back from the upload it had just been allowed to start. The cleanup
 * pipeline decides for itself what it can improve and keeps the original when it cannot,
 * so there is nothing here for this list to protect.
 */
function isAcceptedUploadType(contentType: string, fileName = ''): boolean {
  const type = (contentType || '').toLowerCase()
  if (type.startsWith('image/')) return true
  if (type === 'application/pdf') return true
  return /\.(pdf|jpe?g|png|webp|gif|bmp|tiff?|heic|heif|avif)$/i.test(fileName)
}
const EMAIL_ACCEPTED_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
const PRESIGN_EXPIRY = 300
const DOC_GET_EXPIRY = 300
const MAX_EMAIL_BODY_EXCERPT = 1000
const EMAIL_SUBMISSION_ID_PREFIX = 'email:'
const MIN_DRIVER_NAME_MATCH_LENGTH = 3

interface FnUrlEvent {
  rawPath: string
  queryStringParameters?: Record<string, string | undefined>
  body?: string | null
  isBase64Encoded?: boolean
  headers?: Record<string, string | undefined>
  requestContext: {
    http: {
      method: string
      sourceIp?: string
    }
  }
}

interface DriverRow {
  assignedTrailerId?: string | null
  bobtail?: boolean | null
  id: string
  name: string
  active: boolean
  email?: string | null
  phone?: string | null
  /** Staff emails from the Drivers page; matched to Dispatch settings' dispatcher contacts. */
  dispatcherPrimary?: string | null
  dispatcherBackup?: string | null
  ivanApp?: boolean | null
  timeClock?: boolean | null
  // Which fleet they run in. These two decide whether the app shows a settlement or
  // paperwork — see src/lib/driverProgram.ts for why pay group is NOT the input.
  fleetGroup?: string | null
  driverType?: string | null
  /** Equipment.id of the truck this driver runs — what the PM line is read from. */
  assignedTruckId?: string | null
  /** Motive user id, set by staff. The ONLY thing that links a driver to their ELD logs. */
  motiveDriverId?: number | string | null
  /** Whether this driver accrues PTO. Today only Jason Smith and Charles Best. */
  ptoEligible?: boolean | null
  /** YYYY-MM-DD. With the PTO tiers in src/lib/ptoAllowance.ts it decides whether the driver has PTO this year. */
  hireDate?: string | null
  /** Hand-entered balance correction: carried-over days and/or an allowance override for one year. */
  ptoAdjustment?: unknown
}

/**
 * PTO days left this calendar year, present only when the driver has an allowance this year (a year
 * of service done in an earlier calendar year). Absent otherwise: the app shows nothing about PTO then.
 */
function ptoRemainingFor(
  driver: { hireDate?: string | null; ptoAdjustment?: unknown },
  year: string,
  logged: number,
): { ptoRemaining?: { year: string; days: number } } {
  const allowance = adjustmentForYear(driver.ptoAdjustment, year)?.allowanceDays ?? ptoAllowanceForYear(driver.hireDate, year)
  return allowance > 0 ? { ptoRemaining: { year, days: allowance - logged - carriedOverDays(driver.ptoAdjustment, year) } } : {}
}

interface DriverPaySettingRow {
  id: string
  driverId: string
  active?: boolean | null
  payGroup?: string | null
  payPercent: number
  expensesBeforePercent: boolean
  email?: string | null
  fuelCardNumber?: string | null
  fuelCardHistory?: unknown
  fixedExpenses?: unknown
  rateHistory?: unknown
}

interface DriverSubmissionRow {
  stopId?: string | null
  stopLabel?: string | null
  /** What an additional document is (LUMPER_RECEIPT, ...), when the driver picked a type. */
  docType?: string | null
  id: string
  driverId: string
  driverName: string
  status: string
  source?: string | null
  externalMessageId?: string | null
  loadId?: string | null
  referenceNumber?: string | null
  note?: string | null
  slackChannelId?: string | null
  slackMessageTs?: string | null
  emailMessageId?: string | null
  emailSubject?: string | null
  notifiedAt?: string | null
  notificationError?: string | null
  slackNotifiedAt?: string | null
  emailNotifiedAt?: string | null
  createdAt: string
  updatedAt: string
  pendingUploads?: PendingUploads
  /** The finished single PDF per kind, once the pages have been cleaned and merged. */
  combinedPodKey?: string | null
  combinedRateconKey?: string | null
  combinedAt?: string | null
}

interface DriverSubmissionDocRow {
  id: string
  submissionId: string
  driverId: string
  kind: string
  s3Key: string
  fileName?: string | null
  contentType?: string | null
  byteSize?: number | null
  pageNumber: number
  uploadedAt: string
  notifiedAt?: string | null
  createdAt?: string
  updatedAt?: string
  /** The cleaned copy, and how the cleanup went. See pod-actions/scan.ts. */
  enhancedKey?: string | null
  scanStatus?: string | null
}

interface PendingPage {
  fileName: string
  contentType: string
  byteSize: number
  s3Key: string
}

/** What a submission can carry. MISC is photos or other paperwork from a stop — kept as-is, never merged or cleaned. */
type DocKind = 'RATECON' | 'POD' | 'MISC'
const DOC_KINDS: readonly DocKind[] = ['RATECON', 'POD', 'MISC']
function isDocKind(v: unknown): v is DocKind { return typeof v === 'string' && (DOC_KINDS as readonly string[]).includes(v) }

interface PendingUploads {
  RATECON?: PendingPage[]
  POD?: PendingPage[]
  MISC?: PendingPage[]
}

interface UploadTarget {
  pageNumber: number
  url: string
  s3Key: string
}

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

function reply(status: number, body: unknown) {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

function parseBody(event: FnUrlEvent): unknown {
  if (!event.body) return {}
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf-8') : event.body
  try {
    return JSON.parse(raw)
  } catch {
    throw new ApiError(400, 'Invalid JSON')
  }
}

function extractBearer(headers?: Record<string, string | undefined>): string | null {
  const auth = headers?.authorization ?? headers?.Authorization
  if (!auth) return null
  const parts = auth.split(' ')
  if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') return parts[1]
  return null
}

function normalizeEmail(email: string): string {
  return email.toLowerCase().trim()
}

function getString(value: unknown, key: string): string | undefined {
  const v = getField(value, key)
  return typeof v === 'string' ? v : undefined
}

function getStringOrNull(value: unknown, key: string): string | null {
  const v = getField(value, key)
  return v === null || v === undefined ? null : String(v)
}

function getField(value: unknown, key: string): unknown {
  if (value && typeof value === 'object') {
    return (value as Record<string, unknown>)[key]
  }
  return undefined
}

function assertArrayField(value: unknown, key: string): unknown[] | undefined {
  if (value && typeof value === 'object' && key in value) {
    const v = (value as Record<string, unknown>)[key]
    if (Array.isArray(v)) return v
  }
  return undefined
}

/** One line of "Documents needed for this load" in the driver app. */
interface DriverRequiredDoc { type: string; label: string; done: boolean }

/**
 * POD always, then the extras the office ticked for this load (never the rate confirmation:
 * that is the office's to collect). An extra counts as done once an active, accepted shipment
 * document of that type is filed; when the documents cannot be read it shows as not done.
 */
async function driverRequiredDocs(load: Load, hasPod: boolean): Promise<DriverRequiredDoc[]> {
  const out: DriverRequiredDoc[] = [{ type: 'POD', label: docTypeLabel('POD'), done: hasPod }]
  const extras = loadExtraDocTypes([load]).filter((t) => isDriverDocType(t) && t !== 'POD')
  if (extras.length === 0) return out
  const filed = new Set<string>()
  const shipmentId = (load.shipmentId ?? '').trim()
  if (SHIPMENT_DOCUMENT_TABLE_NAME && shipmentId) {
    try {
      const res = await ddb.send(
        new QueryCommand({
          TableName: SHIPMENT_DOCUMENT_TABLE_NAME,
          IndexName: 'shipmentDocumentsByShipmentIdAndUploadedAt',
          KeyConditionExpression: 'shipmentId = :s',
          ExpressionAttributeValues: { ':s': shipmentId },
        }),
      )
      for (const doc of res.Items ?? []) {
        if (doc.status !== 'ACTIVE' || (doc.reviewStatus === 'PENDING' && doc.type !== 'POD') || doc.reviewStatus === 'REJECTED') continue
        if (doc.loadId && doc.loadId !== load.id) continue
        filed.add(String(doc.type ?? ''))
      }
    } catch (err) {
      console.error('[driver-app-api] could not read shipment documents for required-docs', err)
    }
  }
  for (const type of extras) out.push({ type, label: docTypeLabel(type), done: filed.has(type) })
  return out
}

async function scan<T = Record<string, unknown>>(
  table: string,
  filter?: string,
  names?: Record<string, string>,
  values?: Record<string, unknown>,
): Promise<T[]> {
  const items: T[] = []
  let lastKey: Record<string, unknown> | undefined
  do {
    const res = await ddb.send(
      new ScanCommand({
        TableName: table,
        ...(filter ? { FilterExpression: filter } : {}),
        ...(names && Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
        /*
         * An EMPTY values object must be omitted, not sent. `{}` is truthy, so the old
         * guard passed `ExpressionAttributeValues: {}` with no FilterExpression and
         * DynamoDB rejected the whole scan: "ExpressionAttributeValues can only be
         * specified when using expressions". A full-table scan is a legitimate call here
         * and it was failing outright.
         */
        ...(values && Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
        ExclusiveStartKey: lastKey,
      }),
    )
    if (res.Items) items.push(...(res.Items as T[]))
    lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (lastKey)
  return items
}

async function getItem<T>(table: string, key: Record<string, unknown>): Promise<T | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: table,
      Key: key,
    }),
  )
  return (res.Item as T | undefined) ?? null
}

async function resolveDriverAndSetting(emailLower: string): Promise<{
  driver: DriverRow
  setting: DriverPaySettingRow
} | null> {
  const drivers = await scan<DriverRow>(DRIVER_TABLE)
  const driverByEmail = drivers.find((d) => d.active !== false && normalizeEmail(d.email ?? '') === emailLower)

  let driverId: string | undefined
  if (driverByEmail) {
    driverId = driverByEmail.id
  }

  const settings = await scan<DriverPaySettingRow>(DRIVER_PAY_SETTING_TABLE)
  let setting: DriverPaySettingRow | undefined

  if (driverId) {
    setting = settings.find((s) => s.driverId === driverId && s.active !== false && isEligiblePayGroup(s.payGroup))
  }

  if (!driverByEmail && !setting) {
    const settingByEmail = settings.find(
      (s) => s.active !== false && isEligiblePayGroup(s.payGroup) && normalizeEmail(s.email ?? '') === emailLower,
    )
    if (settingByEmail) {
      setting = settingByEmail
      driverId = settingByEmail.driverId
    }
  }

  if (!driverId) return null
  const driver = driverByEmail ?? drivers.find((d) => d.id === driverId)
  if (!driver || driver.active === false) return null

  const effective = setting ?? syntheticPaperworkSetting(driver)
  if (!effective) return null

  return { driver, setting: effective }
}

/*
 * A pay setting for a driver who has none, and should not need one.
 *
 * DriverPaySetting carries a percentage, a fuel card and fixed expenses — the machinery of
 * a settlement. Ivan's own drivers are not settled a percentage, so nobody ever created one
 * for them: all five (Charles Best, Eulalio Cortez, Jason Smith, John Brittich, Joshua Kly)
 * have no row at all. Both the sign-in path and the impersonation path required one, so
 * every Ivan driver was refused by the API — "Driver has no active pay setting" — which is
 * why Ivan paperwork could not be opened for any of them, by them or by an admin.
 *
 * Synthesised ONLY for a driver whose own record positively says LOCAL. A missing setting
 * on anyone else stays an error: inventing 0% for a driver who is owed a percentage would
 * render as a $0 check, and a settlement that silently reads zero is far worse than one
 * that refuses to load.
 */
function syntheticPaperworkSetting(driver: DriverRow): DriverPaySettingRow | null {
  if (driverProgramOf(driver) !== 'PAPERWORK') return null
  return {
    id: `synthetic-paperwork:${driver.id}`,
    driverId: driver.id,
    active: true,
    payGroup: 'LOCAL',
    // Never used: the paperwork endpoints read no pay field, and /settlement refuses a
    // driver on this program outright rather than computing against these.
    payPercent: 0,
    expensesBeforePercent: false,
    email: driver.email ?? null,
  }
}

export interface VerifiedCaller {
  driver: DriverRow
  setting: DriverPaySettingRow
  /** The admin's email when this is an impersonated read, null when it is the driver. */
  impersonatedBy: string | null
}

/** Headers arrive with whatever casing the client sent. */
function headerValue(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return ''
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return (value ?? '').trim()
  }
  return ''
}

export function mayImpersonate(email: string): boolean {
  return IMPERSONATION_ADMINS.includes(normalizeEmail(email))
}

/**
 * A driver resolved from a STAFF token, for an admin looking at their app.
 *
 * Verified against the staff pool — never the driver pool — and refused for anyone not on
 * the admin list. The driver is found by id from the header rather than by email from the
 * token, which is the whole point and also the reason every other check here has to hold.
 */
async function loadImpersonatedDriver(
  token: string,
  driverId: string,
): Promise<VerifiedCaller> {
  if (!staffVerifier) throw new ApiError(403, 'Impersonation is not configured')

  let claims: { email?: string; email_verified?: boolean }
  try {
    claims = (await staffVerifier.verify(token)) as { email?: string; email_verified?: boolean }
  } catch (err) {
    throw new ApiError(401, `Invalid staff token: ${err instanceof Error ? err.message : String(err)}`)
  }
  const email = normalizeEmail(claims.email ?? '')
  if (!email) throw new ApiError(401, 'Staff token missing email')
  if (!mayImpersonate(email)) throw new ApiError(403, 'Not permitted to view a driver app')

  const driver = await getItem<DriverRow>(DRIVER_TABLE, { id: driverId })
  if (!driver || driver.active === false) throw new ApiError(404, 'Driver not found')

  const settings = await scan<DriverPaySettingRow>(DRIVER_PAY_SETTING_TABLE)
  const found = settings.find(
    (s) => s.driverId === driverId && s.active !== false && isEligiblePayGroup(s.payGroup),
  )
  // Ivan's drivers have no pay setting by design — see syntheticPaperworkSetting.
  const setting = found ?? syntheticPaperworkSetting(driver)
  if (!setting) throw new ApiError(404, 'Driver has no active pay setting')

  return { driver, setting, impersonatedBy: email }
}

/**
 * Record it. Before the request is served, and never allowed to fail it silently —
 * an impersonation nobody can find afterwards is the thing that makes this dangerous.
 */
async function recordImpersonation(by: string, driver: DriverRow, path: string): Promise<void> {
  if (!AUDIT_LOG_TABLE) {
    console.error('[driver-app-api] IMPERSONATION WITH NO AUDIT TABLE', { by, driverId: driver.id, path })
    return
  }
  const now = nowIso()
  try {
    await ddb.send(
      new PutCommand({
        TableName: AUDIT_LOG_TABLE,
        Item: {
          id: randomUUID(),
          __typename: 'AuditLog',
          entityType: 'Driver',
          entityId: driver.id,
          action: 'IMPERSONATE_DRIVER_APP',
          user: by,
          changes: JSON.stringify({ driverName: driver.name, path }),
          createdAt: now,
          updatedAt: now,
        },
      }),
    )
  } catch (err) {
    // Logged loudly either way: CloudWatch is the fallback record.
    console.error('[driver-app-api] could not write the impersonation audit row', {
      by, driverId: driver.id, path,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  console.log('[driver-app-api] impersonation', { by, driverId: driver.id, driverName: driver.name, path })
}

async function loadVerifiedDriver(event: FnUrlEvent): Promise<VerifiedCaller> {
  const token = extractBearer(event.headers)
  if (!token) throw new ApiError(401, 'Missing authorization')

  // Only ever consulted when the caller asks for it by name.
  const impersonating = headerValue(event.headers, IMPERSONATE_HEADER)
  if (impersonating) {
    const caller = await loadImpersonatedDriver(token, impersonating)
    await recordImpersonation(caller.impersonatedBy!, caller.driver, event.rawPath ?? '')
    return caller
  }

  let claims: { email?: string; email_verified?: boolean }
  try {
    claims = (await verifier.verify(token)) as { email?: string; email_verified?: boolean }
  } catch (err) {
    throw new ApiError(401, `Invalid token: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (claims.email_verified !== true) {
    throw new ApiError(401, 'Email not verified')
  }
  const email = normalizeEmail(claims.email ?? '')
  if (!email) throw new ApiError(401, 'Token missing email')
  const resolved = await resolveDriverAndSetting(email)
  if (!resolved) {
    // The one refusal a driver cannot fix from their side: their Cognito account is fine
    // but no active Driver row carries this email. Logged so dispatch can see WHO was
    // turned away — on 7 Oct an Ivan driver spent a day at a Retry screen and nothing on
    // the server said why.
    console.warn('[driver-app-api] sign-in refused: no active driver with this email', { email })
    throw new ApiError(401, 'Driver not found')
  }
  return { ...resolved, impersonatedBy: null }
}

function ownerOpTripToRaw(trip: OwnerOpTrip, periodStart: string): RawAmazonTrip {
  return {
    id: trip.id,
    periodStart,
    shipmentDate: trip.deliveredAt.slice(0, 10),
    loadId: trip.loadId,
    origin: trip.origin,
    destination: trip.destination,
    miles: trip.miles,
    freightAmount: trip.freightAmount,
    status: null,
    sortOrder: null,
    loadRowId: trip.id,
  }
}

/** Exclusive upper bound: the midnight that starts the day AFTER the pay week ends. */
async function loadOwnerOperatorTripsForWeek(
  driverId: string,
  periodStart: string,
): Promise<RawAmazonTrip[]> {
  // `deliveryAppt` stores a full ISO timestamp while the period end is a bare date, so
  // an inclusive BETWEEN drops every load delivered ON the final Saturday
  // ('2026-10-03T05:00:00.000Z' sorts after '2026-10-03'). Compare against the start of
  // the next day instead, so the driver app and the staff page agree on the last day.
  /*
   * The WHOLE pay week, including loads not yet delivered.
   *
   * This used to stop at today, so a driver looking at their week saw two shipments while
   * the office saw four — Roy's 14604 and 14605 deliver on the 7th and the 9th and simply
   * were not there. Hiding work a driver is about to run, and the money on it, made the
   * app look wrong and the week look emptier than it is.
   *
   * The original worry still stands and is answered a better way: an undelivered load must
   * not read as pay already earned. It is marked NOT_DELIVERED, left off the check amount,
   * and shown with the pay it WILL earn — which is the same thing the staff settlement page
   * does with these loads, and now the two agree.
   *
   * The paperwork endpoint keeps the cap. Asking a driver for a POD on a delivery that has
   * not happened is still noise.
   */
  const loads = await scan<OwnerOpLoadLike>(
    LOAD_TABLE_NAME,
    'deliveryDriverId = :did AND deliveryAppt >= :start AND deliveryAppt < :endEx',
    {},
    { ':did': driverId, ':start': periodStart, ':endEx': weekEndExclusive(periodStart) },
  )
  return ownerOpTripsFor(loads, driverId, periodStart).map((t) => ownerOpTripToRaw(t, periodStart))
}

async function loadOwnerOperatorRawTrips(driverId: string): Promise<RawAmazonTrip[]> {
  const loads = await scan<OwnerOpLoadLike>(LOAD_TABLE_NAME, 'deliveryDriverId = :did', {}, { ':did': driverId })
  // No delivered cap, matching the single-week read above, so the week picker's counts
  // match the page it opens.
  // Bucket by pay week and reuse the ONE derivation the staff page uses — a second copy
  // here is how the cents conversion and the 'N/A' load-id fallback drift apart.
  const weeks = new Set<string>()
  for (const load of loads) {
    if (load.deliveryAppt) weeks.add(weekStartOfISO(load.deliveryAppt.slice(0, 10)))
  }
  const out: RawAmazonTrip[] = []
  for (const periodStart of weeks) {
    for (const trip of ownerOpTripsFor(loads, driverId, periodStart)) {
      out.push(ownerOpTripToRaw(trip, periodStart))
    }
  }
  return out
}

interface LoadFactoringRow {
  id: string
  aljexId?: string | null
  /** A shipment's load mirrors the shipment's customer ref (its factoring PO) here. */
  tmsId?: string | null
  shipmentId?: string | null
  pickupNumber?: string | null
  rate?: number | null
  deliveryAppt?: string | null
  originCity?: string | null
  destinationCity?: string | null
  customerId?: string | null
  rateConfirmKey?: string | null
  stops?: StopFactoringRow[] | null
}

interface StopFactoringRow {
  type?: string | null
  city?: string | null
  locationId?: string | null
  address?: { city?: string | null; state?: string | null; zip?: string | null } | null
}

interface CustomerFactoringRow {
  id: string
  mcNumber?: string | null
}

interface LocationFactoringRow {
  id: string
  city?: string | null
  state?: string | null
  zip?: string | null
}

function cleanFactoringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isFactoringBlocked(fields: Omit<FactoringFields, 'blocked'>): boolean {
  return (
    !fields.invoiceNo ||
    !fields.poNumber ||
    !fields.brokerMc ||
    fields.invoiceAmount == null ||
    !fields.invoiceDate ||
    !fields.fromCity ||
    !fields.fromState ||
    !fields.fromZip ||
    !fields.toCity ||
    !fields.toState ||
    !fields.toZip ||
    !fields.podPresent ||
    !fields.rateconPresent
  )
}

/** City/state/ZIP for a stop, preferring the booked snapshot on the stop, then Location. */
function placeFor(
  cityHint: string | null | undefined,
  stop: StopFactoringRow | undefined,
  locations: Map<string, LocationFactoringRow>,
): { city: string | null; state: string | null; zip: string | null } {
  // The one stop-place reading (src/lib/stopPlace.ts); the Load's city text only when the stop has none.
  const location = stop?.locationId ? locations.get(stop.locationId) : undefined
  const place = stopPlace(stop ? { ...stop, city: stop.city ?? cityHint } : { city: cityHint }, location)
  return { city: place.city, state: place.state, zip: place.zip }
}

function factoringFieldsFor(
  load: LoadFactoringRow,
  customers: Map<string, CustomerFactoringRow>,
  locations: Map<string, LocationFactoringRow>,
  podPresent: boolean,
): FactoringFields {
  const stops = stopsList<StopFactoringRow>(load.stops)
  const origin = placeFor(load.originCity, stops.find((s) => s.type === 'pickup'), locations)
  const destination = placeFor(load.destinationCity, stops.find((s) => s.type === 'delivery'), locations)
  const customer = load.customerId ? customers.get(load.customerId) : undefined
  const fields: Omit<FactoringFields, 'blocked'> = {
    invoiceNo: cleanFactoringValue(load.aljexId),
    // The PO a shipment factors under is its customer ref, mirrored into tmsId; the pickup
    // number is only the PO for an old load with no shipment.
    poNumber: (load.shipmentId ? cleanFactoringValue(load.tmsId) : null) ?? cleanFactoringValue(load.pickupNumber),
    brokerMc: cleanFactoringValue(customer?.mcNumber),
    // Load.rate is CENTS; the OTR invoice amount is DOLLARS.
    invoiceAmount: load.rate != null && Number.isFinite(load.rate) ? Math.round(load.rate) / 100 : null,
    invoiceDate: load.deliveryAppt ? load.deliveryAppt.slice(0, 10) : null,
    fromCity: origin.city,
    fromState: origin.state,
    fromZip: origin.zip,
    toCity: destination.city,
    toState: destination.state,
    toZip: destination.zip,
    podPresent,
    rateconPresent: !!load.rateConfirmKey,
  }
  return { ...fields, blocked: isFactoringBlocked(fields) }
}

/**
 * Resolve the OTR factoring view for a set of loads. Reads the Load row plus the Customer
 * and Location rows it links to and the load's PodDocument rows, so the driver sees which
 * required fields/documents are missing before the office can factor the load.
 */
async function resolveFactoringFields(loadIds: string[]): Promise<Map<string, FactoringFields>> {
  const out = new Map<string, FactoringFields>()
  const unique = [...new Set(loadIds.filter(Boolean))]
  if (unique.length === 0) return out

  const customerIds = new Set<string>()
  const locationIds = new Set<string>()
  const loads = new Map<string, LoadFactoringRow>()
  for (const id of unique) {
    const load = await getItem<LoadFactoringRow>(LOAD_TABLE_NAME, { id })
    if (!load) continue
    loads.set(id, load)
    if (load.customerId) customerIds.add(load.customerId)
    for (const stop of stopsList<StopFactoringRow>(load.stops)) if (stop.locationId) locationIds.add(stop.locationId)
  }

  const customers = new Map<string, CustomerFactoringRow>()
  if (CUSTOMER_TABLE_NAME) {
    for (const id of customerIds) {
      const row = await getItem<CustomerFactoringRow>(CUSTOMER_TABLE_NAME, { id })
      if (row) customers.set(id, row)
    }
  }

  const locations = new Map<string, LocationFactoringRow>()
  if (LOCATION_TABLE_NAME) {
    for (const id of locationIds) {
      const row = await getItem<LocationFactoringRow>(LOCATION_TABLE_NAME, { id })
      if (row) locations.set(id, row)
    }
  }

  // podKnown stays false while the POD store has not actually answered. A missing POD
  // now holds a driver's pay, and an unconfigured or failing table makes every load look
  // POD-less — so "could not check" must never be mistaken for "there is no POD".
  const podsByLoad = new Set<string>()
  let podKnown = false
  if (POD_DOCUMENT_TABLE_NAME) {
    try {
      for (const id of unique) {
        const res = await ddb.send(
          new QueryCommand({
            TableName: POD_DOCUMENT_TABLE_NAME,
            IndexName: 'podDocumentsByLoadIdAndReceivedAt',
            KeyConditionExpression: 'loadId = :loadId',
            ExpressionAttributeValues: { ':loadId': id },
          }),
        )
        if ((res.Items ?? []).length > 0) podsByLoad.add(id)
      }
      podKnown = true
    } catch (err) {
      console.error('[driver-app-api] could not read PODs — no load will be held for a missing POD', err)
    }
  }

  // The shipment page's Documents count too: a POD or rate con filed on the shipment is on
  // file for the driver's settlement, the same as the office's settlement reads it.
  const shipmentDocs = new Map<string, ShipmentDocPresence>()
  if (SHIPMENT_DOCUMENT_TABLE_NAME) {
    const byShipment = new Map<string, string[]>()
    for (const [id, load] of loads) {
      const sid = (load.shipmentId ?? '').trim()
      if (sid) byShipment.set(sid, [...(byShipment.get(sid) ?? []), id])
    }
    for (const [shipmentId, ids] of byShipment) {
      try {
        const res = await ddb.send(new QueryCommand({
          TableName: SHIPMENT_DOCUMENT_TABLE_NAME,
          IndexName: 'shipmentDocumentsByShipmentIdAndUploadedAt',
          KeyConditionExpression: 'shipmentId = :s',
          ExpressionAttributeValues: { ':s': shipmentId },
        }))
        for (const id of ids) shipmentDocs.set(id, shipmentDocPresence(res.Items as ShipmentDocLike[] | undefined, id))
      } catch (err) {
        console.error('[driver-app-api] could not read shipment documents for factoring', shipmentId, err)
      }
    }
  }

  for (const [id, load] of loads) {
    const docs = shipmentDocs.get(id)
    const fields = factoringFieldsFor(load, customers, locations, podsByLoad.has(id) || docs?.pod === true)
    if (docs?.ratecon && !fields.rateconPresent) {
      const next = { ...fields, rateconPresent: true }
      out.set(id, { ...next, blocked: isFactoringBlocked(next), podKnown })
    } else {
      out.set(id, { ...fields, podKnown })
    }
  }
  return out
}

/**
 * PODs this driver has sent in, from the PWA or uploaded by staff on their behalf.
 *
 * This lambda stores a driver's POD in DriverSubmissionDoc and then computed POD
 * presence from the PodDocument table, so the driver's own scan never counted. Now that
 * a POD decides whether their load is paid, that gap would have shown them a POD they
 * had just sent and a settlement still calling it missing.
 */
async function driverSubmittedPodIndex(driverId: string): Promise<PodIndex> {
  try {
    const [submissions, docs] = await Promise.all([
      scan<DriverSubmissionRow>(DRIVER_SUBMISSION_TABLE, 'driverId = :did', {}, { ':did': driverId }),
      scan<DriverSubmissionDocRow>(DRIVER_SUBMISSION_DOC_TABLE, 'driverId = :did', {}, { ':did': driverId }),
    ])
    const kindsBySubmission = groupBy(docs, (d) => d.submissionId)
    return buildPodIndex({
      jobsdoneLoadIds: [],
      submissions: submissions.map((s) => ({
        loadId: s.loadId ?? null,
        referenceNumber: s.referenceNumber ?? null,
        hasPodDoc: (kindsBySubmission.get(s.id) ?? []).some((d) => d.kind === 'POD'),
      })),
    })
  } catch (err) {
    // The JobsDone side still answers; this only ever adds PODs, never removes one.
    console.error('[driver-app-api] could not read this driver\'s own submissions', err)
    return buildPodIndex({ jobsdoneLoadIds: [], submissions: [] })
  }
}

/** Attach the factoring view to every trip the driver PWA returns. */
async function attachFactoringFields(trips: RawAmazonTrip[], driverId: string): Promise<RawAmazonTrip[]> {
  const [resolved, ownPods] = await Promise.all([
    resolveFactoringFields(
      trips.map((t) => t.loadRowId ?? t.loadId).filter((id): id is string => !!id),
    ),
    driverSubmittedPodIndex(driverId),
  ])
  return trips.map((t) => {
    const key = t.loadRowId ?? t.loadId
    const fields = key ? resolved.get(key) ?? null : null
    if (!fields || fields.podPresent) return { ...t, factoring: fields }
    // A POD this driver sent counts the same as one JobsDone received.
    if (!loadHasPod(ownPods, { id: key ?? '', aljexId: fields.invoiceNo })) return { ...t, factoring: fields }
    // A POD this driver sent is a real answer, so it also settles podKnown.
    const withPod = { ...fields, podPresent: true, podKnown: true }
    return { ...t, factoring: { ...withPod, blocked: isFactoringBlocked(withPod) } }
  })
}

function isDriverOwner(submission: DriverSubmissionRow, driverId: string): boolean {
  return submission.driverId === driverId
}

function parsePath(rawPath: string): { path: string; id?: string; docId?: string } {
  const segments = rawPath.replace(/^\/|\/$/g, '').split('/').filter(Boolean)
  if (segments[0] === 'email-intake' && segments[1] === 'prepare') {
    return { path: '/email-intake/prepare' }
  }
  if (segments[0] === 'email-intake' && segments[1] === 'commit') {
    return { path: '/email-intake/commit' }
  }
  if (segments[0] === 'submissions' && segments[2] === 'uploads') {
    return { path: '/submissions/:id/uploads', id: segments[1] }
  }
  if (segments[0] === 'submissions' && segments[2] === 'complete') {
    return { path: '/submissions/:id/complete', id: segments[1] }
  }
  if (segments[0] === 'submissions' && segments[2] === 'pod') {
    return { path: '/submissions/:id/pod', id: segments[1] }
  }
  if (segments[0] === 'submissions' && segments[2] === 'doc' && segments[4] === 'url') {
    return { path: '/submissions/:id/doc/:docId/url', id: segments[1], docId: segments[3] }
  }
  if (segments[0] === 'settlement' && !segments[1]) {
    return { path: '/settlement' }
  }
  if (segments[0] === 'paperwork' && !segments[1]) {
    return { path: '/paperwork' }
  }
  if (segments[0] === 'paperwork' && segments[1] === 'weeks') {
    return { path: '/paperwork/weeks' }
  }
  if (segments[0] === 'paperwork' && segments[1] === 'detention') {
    return { path: '/paperwork/detention' }
  }
  if (segments[0] === 'paperwork' && segments[1] === 'stop-event') {
    return { path: '/paperwork/stop-event' }
  }
  if (segments[0] === 'paperwork' && segments[1] === 'paperwork-location') {
    return { path: '/paperwork/paperwork-location' }
  }
  if (segments[0] === 'trucks' && !segments[1]) {
    return { path: '/trucks' }
  }
  if (segments[0] === 'trailers' && !segments[1]) {
    return { path: '/trailers' }
  }
  if (segments[0] === 'paperwork' && segments[1] === 'reorder') {
    return { path: '/paperwork/reorder' }
  }
  if (segments[0] === 'paperwork' && segments[1] === 'location-note') {
    return { path: '/paperwork/location-note' }
  }
  if (segments[0] === 'paperwork' && segments[1] === 'location-note-edit') {
    return { path: '/paperwork/location-note-edit' }
  }
  if (segments[0] === 'maintenance-tasks' && !segments[1]) {
    return { path: '/maintenance-tasks' }
  }
  if (segments[0] === 'me' && segments[1] === 'truck') {
    return { path: '/me/truck' }
  }
  if (segments[0] === 'settlement' && segments[1] === 'weeks') {
    return { path: '/settlement/weeks' }
  }
  if (segments[0] === 'motive' && segments[1] === 'day') {
    return { path: '/motive/day' }
  }
  if (segments[0] === 'timeclock' && !segments[1]) {
    return { path: '/timeclock' }
  }
  if (segments[0] === 'time-off' && !segments[1]) {
    return { path: '/time-off' }
  }
  if (segments[0] === 'staff' && segments[1] === 'time-off' && (segments[2] === 'review' || segments[2] === 'pto')) {
    return { path: `/staff/time-off/${segments[2]}` }
  }
  if (segments[0] === 'timeclock' && segments[1] === 'pto') {
    return { path: '/timeclock/pto' }
  }
  if (segments[0] === 'timeclock' && segments[1] === 'punch') {
    return { path: '/timeclock/punch' }
  }
  if (segments[0] === 'staff' && segments[1] === 'motive-days') {
    return { path: '/staff/motive-days' }
  }
  if (segments[0] === 'loads' && segments[1] === 'current') {
    return { path: '/loads/current' }
  }
  if (segments[0] === 'loads' && segments[1] === 'recent') {
    return { path: '/loads/recent' }
  }
  if (segments[0] === 'submissions' && segments[2] === 'docs') {
    return { path: '/submissions/:id/docs', id: segments[1] }
  }
  if (segments[0] === 'submissions' && segments[2] === 'attach') {
    return { path: '/submissions/:id/attach', id: segments[1] }
  }
  return { path: `/${segments.join('/')}` }
}

function emailIntakeSecretOk(provided: unknown): boolean {
  const secret = process.env.LOADS_INTAKE_SECRET ?? ''
  // Fail closed: missing/empty env or non-string input rejects every request.
  if (typeof provided !== 'string' || !secret) return false
  // Hash both sides so timingSafeEqual never throws on length mismatch.
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(secret).digest()
  return a.length === b.length && timingSafeEqual(a, b)
}

function extractEmailAddress(from: string): string {
  const match = from.match(/<([^>]+)>/)
  return (match ? match[1] : from).toLowerCase().trim()
}

function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ') // keep letters (incl. accented) and numbers; strip punctuation
    .replace(/\s+/g, ' ')
    .trim()
}

/** Pure whole-word name matcher. Exported for unit tests. */
export function nameMatchesBody(driverName: string, body: string): boolean {
  const normalizedName = normalizeForMatch(driverName)
  if (normalizedName.length < MIN_DRIVER_NAME_MATCH_LENGTH) return false
  const nameWords = normalizedName.split(' ').filter(Boolean)
  if (nameWords.length === 0) return false
  const bodyWords = normalizeForMatch(body).split(' ').filter(Boolean)
  for (let i = 0; i <= bodyWords.length - nameWords.length; i++) {
    let match = true
    for (let j = 0; j < nameWords.length; j++) {
      if (bodyWords[i + j] !== nameWords[j]) {
        match = false
        break
      }
    }
    if (match) return true
  }
  return false
}

async function resolveDriverByName(
  rawBody: string,
): Promise<{ driverId: string; driverName: string; matched: boolean }> {
  const drivers = await scan<DriverRow>(DRIVER_TABLE)
  const activeDrivers = drivers.filter((d) => d.active !== false)
  const matches = activeDrivers.filter((d) => nameMatchesBody(d.name, rawBody))

  if (matches.length === 1) {
    const driver = matches[0]
    return { driverId: driver.id, driverName: driver.name, matched: true }
  }

  return {
    driverId: 'UNMATCHED',
    driverName: matches.length > 1 ? `Unmatched (${matches.length} candidates)` : 'Unmatched',
    matched: false,
  }
}

/** Pure subject matcher for our own notification emails. Exported for tests. */
export function isOwnNotificationSubject(subject: string): boolean {
  const normalized = subject.trim().toLowerCase()
  const prefix = RATECON_SUBJECT_PREFIX.toLowerCase()
  return normalized.startsWith(prefix) || normalized.startsWith(`re: ${prefix}`)
}

/** Pure loop-guard predicate. Exported for tests. */
export function shouldSkipEmailIntake(
  from: string | undefined,
  subject: string | undefined,
): { skip: boolean; reason?: string } {
  const sesFrom = process.env.SES_FROM_ADDRESS ?? 'onboarding@bcatcorp.com'
  if (from && extractEmailAddress(from) === extractEmailAddress(sesFrom)) {
    return { skip: true, reason: 'self-sent' }
  }
  if (subject && isOwnNotificationSubject(subject)) {
    return { skip: true, reason: 'own-notification' }
  }
  return { skip: false }
}

function validateEmailPages(pages: unknown): { ok: false; error: string } | { ok: true; pages: PendingPage[] } {
  if (!Array.isArray(pages)) return { ok: false, error: 'attachments must be an array' }
  if (pages.length === 0) return { ok: false, error: 'attachments cannot be empty' }
  if (pages.length > MAX_PAGES) return { ok: false, error: `max ${MAX_PAGES} attachments per upload` }
  const out: PendingPage[] = []
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]
    if (!p || typeof p !== 'object') return { ok: false, error: `attachment ${i + 1} invalid` }
    const fileName = getString(p, 'fileName')?.trim() ?? ''
    const contentType = getString(p, 'contentType')?.trim() ?? ''
    const byteSize = Number(getField(p, 'byteSize'))
    if (!fileName) return { ok: false, error: `attachment ${i + 1} missing fileName` }
    if (!EMAIL_ACCEPTED_CONTENT_TYPES.includes(contentType)) {
      return { ok: false, error: `attachment ${i + 1} unsupported content type` }
    }
    if (!Number.isFinite(byteSize) || byteSize <= 0 || byteSize > MAX_UPLOAD_BYTES) {
      return { ok: false, error: `attachment ${i + 1} size invalid (max ${MAX_UPLOAD_BYTES} bytes)` }
    }
    out.push({ fileName, contentType, byteSize, s3Key: '' })
  }
  return { ok: true, pages: out }
}

function buildEmailNote(subject: string, body: string, matched: boolean): string {
  const excerpt = body.length > MAX_EMAIL_BODY_EXCERPT ? body.slice(0, MAX_EMAIL_BODY_EXCERPT) + '…' : body
  const marker = matched ? '' : '\n\nDRIVER NOT MATCHED'
  return `Subject: ${subject}\n\n${excerpt}${marker}`.trim()
}

function emailSubmissionId(gmailMessageId: string): string {
  return `${EMAIL_SUBMISSION_ID_PREFIX}${gmailMessageId}`
}

async function querySubmissionByExternalMessageId(gmailMessageId: string): Promise<DriverSubmissionRow | null> {
  const result = await ddb.send(
    new QueryCommand({
      TableName: DRIVER_SUBMISSION_TABLE,
      IndexName: 'driverSubmissionsByExternalMessageId',
      KeyConditionExpression: 'externalMessageId = :gmid',
      ExpressionAttributeValues: { ':gmid': gmailMessageId },
      Limit: 1,
    }),
  )
  const items = result.Items as DriverSubmissionRow[] | undefined
  return items?.[0] ?? null
}

/** Docs already written for a submission. Queries the `submissionId` index rather than scanning:
 *  this runs on every completion (PWA and email), and a full-table Scan gets slower and more
 *  expensive for every submission the table has ever held. `kind` is filtered client-side because
 *  it is not part of the index key. */
async function listSubmissionDocs(
  submissionId: string,
  kind: DocKind,
): Promise<DriverSubmissionDocRow[]> {
  const docs: DriverSubmissionDocRow[] = []
  let lastKey: Record<string, unknown> | undefined
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: DRIVER_SUBMISSION_DOC_TABLE,
        IndexName: 'driverSubmissionDocsBySubmissionId',
        KeyConditionExpression: 'submissionId = :sid',
        ExpressionAttributeValues: { ':sid': submissionId },
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    )
    for (const item of (res.Items ?? []) as DriverSubmissionDocRow[]) {
      if (item.kind === kind) docs.push(item)
    }
    lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (lastKey)
  return docs
}

async function getEmailSubmission(submissionId: string): Promise<DriverSubmissionRow> {
  const submission = await getItem<DriverSubmissionRow>(DRIVER_SUBMISSION_TABLE, { id: submissionId })
  if (!submission) {
    throw new ApiError(404, 'Submission not found')
  }
  return submission
}

async function headS3Object(s3Key: string): Promise<{ contentLength: number; contentType?: string }> {
  const result = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: s3Key }))
  if (result.ContentLength === undefined) {
    throw new ApiError(500, `S3 head missing ContentLength for ${s3Key}`)
  }
  return { contentLength: result.ContentLength, contentType: result.ContentType }
}

function nowIso(): string {
  return new Date().toISOString()
}

function periodEnd(periodStart: string): string {
  const d = new Date(`${periodStart}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 6)
  return d.toISOString().slice(0, 10)
}

function validatePages(pages: unknown): { ok: false; error: string } | { ok: true; pages: PendingPage[] } {
  if (!Array.isArray(pages)) return { ok: false, error: 'pages must be an array' }
  if (pages.length === 0) return { ok: false, error: 'pages cannot be empty' }
  if (pages.length > MAX_PAGES) return { ok: false, error: `max ${MAX_PAGES} pages per upload` }
  const out: PendingPage[] = []
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]
    if (!p || typeof p !== 'object') return { ok: false, error: `page ${i + 1} invalid` }
    const fileName = getString(p, 'fileName')?.trim() ?? ''
    const contentType = getString(p, 'contentType')?.trim() ?? ''
    const byteSize = Number(getField(p, 'byteSize'))
    if (!fileName) return { ok: false, error: `page ${i + 1} missing fileName` }
    if (!isAcceptedUploadType(contentType, fileName)) {
      return { ok: false, error: `page ${i + 1} is not an image or a PDF` }
    }
    if (!Number.isFinite(byteSize) || byteSize <= 0 || byteSize > MAX_UPLOAD_BYTES) {
      return { ok: false, error: `page ${i + 1} size invalid (max ${MAX_UPLOAD_BYTES} bytes)` }
    }
    out.push({ fileName, contentType, byteSize, s3Key: '' })
  }
  return { ok: true, pages: out }
}

function extFromContentType(contentType: string): string {
  switch (contentType) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/png':
      return 'png'
    case 'image/webp':
      return 'webp'
    case 'application/pdf':
      return 'pdf'
    default:
      return 'bin'
  }
}

async function presignedPutTargets(
  driverId: string,
  submissionId: string,
  kind: DocKind,
  pages: PendingPage[],
): Promise<{ targets: UploadTarget[]; pagesWithKeys: PendingPage[] }> {
  const timestamp = Date.now()
  const pagesWithKeys: PendingPage[] = []
  const targets: UploadTarget[] = []

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]
    const ext = extFromContentType(page.contentType)
    const s3Key = `driver-docs/${driverId}/${submissionId}/${kind}/${timestamp}-${i + 1}.${ext}`
    const url = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket: BUCKET, Key: s3Key, ContentType: page.contentType }),
      { expiresIn: PRESIGN_EXPIRY },
    )
    targets.push({ pageNumber: i + 1, url, s3Key })
    pagesWithKeys.push({ ...page, s3Key })
  }

  return { targets, pagesWithKeys }
}

/** Re-sign PUT URLs for pages already saved on a submission so a retry can re-PUT them. */
async function resignPendingUploads(pages: PendingPage[]): Promise<UploadTarget[]> {
  const targets: UploadTarget[] = []
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]
    const url = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket: BUCKET, Key: page.s3Key, ContentType: page.contentType }),
      { expiresIn: PRESIGN_EXPIRY },
    )
    targets.push({ pageNumber: i + 1, url, s3Key: page.s3Key })
  }
  return targets
}

async function getOwnedSubmission(
  submissionId: string,
  driverId: string,
): Promise<DriverSubmissionRow> {
  const submission = await getItem<DriverSubmissionRow>(DRIVER_SUBMISSION_TABLE, { id: submissionId })
  if (!submission || !isDriverOwner(submission, driverId)) {
    throw new ApiError(404, 'Submission not found')
  }
  return submission
}

async function getOwnedDoc(
  submissionId: string,
  docId: string,
  driverId: string,
): Promise<DriverSubmissionDocRow> {
  const doc = await getItem<DriverSubmissionDocRow>(DRIVER_SUBMISSION_DOC_TABLE, { id: docId })
  if (!doc || doc.driverId !== driverId || doc.submissionId !== submissionId) {
    throw new ApiError(404, 'Document not found')
  }
  return doc
}

async function appendPendingUploads(
  submissionId: string,
  kind: DocKind,
  pages: PendingPage[],
) {
  // A nested SET fails ("document path ... invalid") when the row has no `pendingUploads`
  // map at all — true of every submission the office creates — so make sure the map
  // exists first. Without this a driver adding a POD to one got "Internal error".
  await ddb.send(
    new UpdateCommand({
      TableName: DRIVER_SUBMISSION_TABLE,
      Key: { id: submissionId },
      UpdateExpression: 'SET pendingUploads = if_not_exists(pendingUploads, :none)',
      ExpressionAttributeValues: { ':none': {} },
      ConditionExpression: 'attribute_exists(id)',
    }),
  )
  await ddb.send(
    new UpdateCommand({
      TableName: DRIVER_SUBMISSION_TABLE,
      Key: { id: submissionId },
      UpdateExpression:
        'SET pendingUploads.#kind = list_append(if_not_exists(pendingUploads.#kind, :empty), :pages), updatedAt = :ts',
      ExpressionAttributeNames: { '#kind': kind },
      ExpressionAttributeValues: { ':pages': pages, ':empty': [], ':ts': nowIso() },
      ConditionExpression: 'attribute_exists(id)',
    }),
  )
}

/**
 * Ask pod-actions to clean up the pages just stored.
 *
 * A POD photographed at a dock needs deskewing, cropping and the lighting flattened at
 * least as much as one texted in, and that pipeline is heavy — tesseract and jimp — so it
 * stays in the Lambda that already carries it rather than being bundled into the driver
 * API.
 *
 * ONE Event invocation, never awaited. The old version awaited a cleanup call per page and
 * then the merge, so a driver stood at a dock watching a spinner for the length of the
 * whole pipeline having already done their part. Nothing downstream needs the cleaned copy
 * to exist yet — every reader falls back to the original until it does — so the upload
 * returns as soon as the pages are stored.
 *
 * Every failure is swallowed: the pages are saved and the original is the copy we keep.
 */
async function requestScanCleanup(
  docs: DriverSubmissionDocRow[],
  submissionId: string,
  kind: 'RATECON' | 'POD',
): Promise<void> {
  if (!POD_FUNCTION_NAME || docs.length === 0) return
  const lambda = new LambdaClient({})

  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: POD_FUNCTION_NAME,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify({ action: 'scanDriverDocs', submissionId, kind })),
      }),
    )
  } catch (err) {
    console.error('[driver-app-api] could not queue the scan cleanup', {
      submissionId,
      kind,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * A POD submission this driver already has for the same shipment.
 *
 * A driver photographs a bill of lading at the dock, then finds a second page in the cab,
 * or a signature they missed. Every send used to create a NEW submission, so the office saw
 * two half-PODs for one shipment and the app showed whichever it happened to find first.
 *
 * Matched on the PRO the driver typed, by the same rule the office matches on (normalizePro
 * in src/lib/proNumber.ts). Without a reference there is nothing to match on and a new
 * submission is the only honest answer — a loose POD belongs to whatever load staff assign
 * it to, not to the last one this driver happened to send.
 */
/**
 * The submission more POD pages for this shipment belong on, out of everything this driver
 * has sent. Pure, so the rule can be tested without standing up DynamoDB.
 *
 * Newest first: if a driver somehow has two for one PRO, pages go on the one they are
 * actually working, and staff can merge the older one.
 */
export function pickOpenPodSubmission<T extends { referenceNumber?: string | null; createdAt?: string }>(
  submissions: T[],
  referenceNumber: string | null,
): T | null {
  const want = normalizePro(referenceNumber)
  if (!want) return null
  return (
    submissions
      .filter((sub) => normalizePro(sub.referenceNumber ?? null) === want)
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0] ?? null
  )
}


/**
 * The load a driver's PRO points at, so the submission is attached at the moment it is made.
 *
 * A driver types a PRO; nothing ever turned that into a link. Every submission sat with
 * loadId null forever — Chad's POD for 14547 among them — and only the screens that
 * additionally match on the PRO ever found it. Everything keyed on loadId did not: the
 * load's own documents, the factoring queue, and anything built on them.
 *
 * Attaching here means the POD belongs to the load from the moment it arrives, rather than
 * being re-derived by every reader that happens to remember to try the PRO as well.
 *
 * Deliberately forgiving: a PRO that matches nothing leaves the submission unattached, as
 * before, because a POD with nowhere to go must still be kept.
 */
/** The POD pages that belong to a load: by the submission's link, else by PRO. */
function podDocsForLoad(
  docs: ReadonlyArray<PodDocRow & { submissionId?: string | null }>,
  subById: ReadonlyMap<string, { loadId?: string | null; referenceNumber?: string | null }>,
  load: PaperworkLoadLike,
): PodDocRow[] {
  const pro = normalizePro(referenceOf(load))
  return docs.filter((d) => {
    const sub = d.submissionId ? subById.get(d.submissionId) : undefined
    if (!sub) return false
    if (sub.loadId && sub.loadId === load.id) return true
    return !!pro && normalizePro(sub.referenceNumber ?? '') === pro
  })
}

/** Whether this driver has a POD page on file for the load. See deliveriesClosedByPod. */
async function driverHasPodFor(driverId: string, load: PaperworkLoadLike): Promise<boolean> {
  const [docs, subs] = await Promise.all([
    scan<PodDocRow & { submissionId?: string | null }>(DRIVER_SUBMISSION_DOC_TABLE, 'driverId = :did', {}, { ':did': driverId }),
    scan<{ id: string; loadId?: string | null; referenceNumber?: string | null }>(DRIVER_SUBMISSION_TABLE, 'driverId = :did', {}, { ':did': driverId }),
  ])
  const subById = new Map(subs.map((x) => [x.id, x]))
  return podDocsForLoad(docs, subById, load).some((d) => (d.kind ?? '').toUpperCase() === 'POD')
}

/**
 * The POD just landed: stamp the driver's open delivery on that load as delivered and
 * tell dispatch. Best-effort — the POD is already stored; a failure here costs a tap.
 */
async function closeDeliveryOnPod(driver: DriverRow, driverId: string, sub: Pick<DriverSubmissionRow, 'loadId' | 'referenceNumber' | 'stopLabel'>, now: string): Promise<void> {
  const pro = normalizePro(sub.referenceNumber ?? null) ?? ''
  const tail = `${sub.stopLabel ? ` · ${sub.stopLabel}` : ''}${pro ? ` · PRO ${pro}` : ''}`
  try {
    const loadId = sub.loadId || (await resolveLoadIdByPro(sub.referenceNumber ?? null, driverId))
    const load = loadId ? ((await ddb.send(new GetCommand({ TableName: LOAD_TABLE_NAME, Key: { id: loadId } }))).Item as (PaperworkLoadLike & { updatedAt?: string }) | undefined) : undefined
    if (!load || !driverIsOnPaperworkLoad(load, driverId)) { await postDriverStatus(driver, `POD sent${tail}`, now); return }
    const stops = getStops(load as unknown as Load) as Stop[]
    const closing = deliveriesClosedByPod(load as unknown as Load, stops, driverId)
    if (closing.length === 0) { await postDriverStatus(driver, `POD sent${tail}`, now); return }
    await ddb.send(new UpdateCommand({
      TableName: LOAD_TABLE_NAME,
      Key: { id: load.id },
      UpdateExpression: 'SET stops = :stops, updatedAt = :now, updatedBy = :by',
      ConditionExpression: load.updatedAt ? 'updatedAt = :prev' : 'attribute_not_exists(updatedAt)',
      ExpressionAttributeValues: { ':stops': closeDeliveries(stops, closing, now), ':now': now, ':by': driver.email ?? driverId, ...(load.updatedAt ? { ':prev': load.updatedAt } : {}) },
    }))
    const place = [closing[0].name?.trim(), closing[0].city?.trim()].filter(Boolean).join(', ')
    const loadPro = (load as { aljexId?: string | null }).aljexId?.trim()
    console.log('[driver-app-api] delivery closed by POD', { driverId, loadId: load.id, stops: closing.map((c) => c.id) })
    await postDriverStatus(driver, `Delivered${place ? ` · ${place}` : ''}${loadPro ? ` · PRO ${loadPro}` : pro ? ` · PRO ${pro}` : ''} · POD sent`, now)
  } catch (err) {
    console.warn('[driver-app-api] could not close the delivery on POD', String(err))
    await postDriverStatus(driver, `POD sent${tail}`, now)
  }
}

async function resolveLoadIdByPro(referenceNumber: string | null, driverId: string): Promise<string | null> {
  if (!normalizePro(referenceNumber) || !LOAD_TABLE_NAME) return null
  try {
    // The live table stores PROs padded ("14547  "); matchLoadForDriverRef compares normalized.
    const loads = await scan<PaperworkLoadLike>(LOAD_TABLE_NAME)
    /*
     * One match, or none. A PRO is supposed to be unique and very nearly is — one number
     * is on two loads today — but attaching a POD to the WRONG load is worse than leaving
     * it unattached: someone can place an unattached one by hand (it is raised as an open
     * question), while a guess would quietly paper the wrong shipment.
     */
    const hit = matchLoadForDriverRef(loads, referenceNumber, driverId)
    if (!hit) console.warn('[driver-app-api] reference matches no single load; leaving the POD unattached', { referenceNumber, driverId })
    else if (hit.via === 'CUSTOMER_REF') console.log('[driver-app-api] POD matched on the customer reference', { referenceNumber, loadId: hit.loadId })
    return hit?.loadId ?? null
  } catch (err) {
    // A failed lookup costs a link, not the document. Never fail the upload over it.
    console.error('[driver-app-api] could not resolve a load for the PRO', {
      referenceNumber,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * A POD that no load could be found for is kept (it is the driver's paperwork) and raised in
 * Accounting → Needs review (as an open question), so a person attaches it instead of it sitting unseen.
 * Chad's POD for 20031 waited a day with nothing anywhere saying it needed placing.
 * Idempotent by id; best-effort, like everything after the upload itself.
 */
async function raiseUnmatchedPod(sub: Pick<DriverSubmissionRow, 'id' | 'driverName' | 'referenceNumber'>, now: string): Promise<void> {
  if (!FEEDBACK_TABLE) return
  const ref = (sub.referenceNumber ?? '').trim()
  try {
    await ddb.send(new PutCommand({
      TableName: FEEDBACK_TABLE,
      Item: {
        id: `oq-pod-unmatched-${sub.id}`,
        __typename: 'Feedback',
        page: 'accounting-open-question',
        status: 'NEW',
        summary: `${sub.driverName ?? 'A driver'} sent a POD${ref ? ` for "${ref}"` : ''} that matches no load. Which load is it? Attach it from the shipment's Documents (driver uploads).`,
        submittedBy: 'driver-app',
        submittedByName: 'Driver app',
        screenshotKeys: [],
        details: JSON.stringify({ area: 'DOCS', refs: [], context: `Driver submission ${sub.id}`, bcat: ref ? `Reference typed: ${ref}` : 'No reference typed', source: 'Driver app POD upload' }),
        createdAt: now,
        updatedAt: now,
      },
      ConditionExpression: 'attribute_not_exists(id)',
    }))
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return
    console.error('[driver-app-api] could not raise the unmatched POD', { submissionId: sub.id, error: err instanceof Error ? err.message : String(err) })
  }
}

/** Match an unattached submission to a load now and record the link; null when none matches. */
async function linkSubmissionToLoad(sub: DriverSubmissionRow, driverId: string): Promise<string | null> {
  const loadId = await resolveLoadIdByPro(sub.referenceNumber ?? null, driverId)
  if (!loadId) return null
  try {
    await ddb.send(new UpdateCommand({
      TableName: DRIVER_SUBMISSION_TABLE,
      Key: { id: sub.id },
      UpdateExpression: 'SET loadId = :l, #st = :s, updatedAt = :t',
      ConditionExpression: 'attribute_not_exists(loadId) OR loadId = :null',
      ExpressionAttributeNames: { '#st': 'status' },
      ExpressionAttributeValues: { ':l': loadId, ':s': 'LINKED', ':t': nowIso(), ':null': null },
    }))
    return loadId
  } catch (err) {
    console.warn('[driver-app-api] could not link the submission to its load', { submissionId: sub.id, error: String(err) })
    return null
  }
}

async function openPodSubmissionFor(
  driverId: string,
  referenceNumber: string | null,
): Promise<DriverSubmissionRow | null> {
  if (!normalizePro(referenceNumber)) return null
  try {
    const mine = await scan<DriverSubmissionRow>(
      DRIVER_SUBMISSION_TABLE,
      'driverId = :did',
      {},
      { ':did': driverId },
    )
    return pickOpenPodSubmission(mine, referenceNumber)
  } catch (err) {
    // A failed lookup costs a duplicate submission, which staff can merge. Failing the
    // upload instead would cost the POD.
    console.error('[driver-app-api] could not look for an open POD submission', {
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

async function persistDocs(
  submissionId: string,
  driverId: string,
  kind: DocKind,
  pages: PendingPage[],
): Promise<DriverSubmissionDocRow[]> {
  const now = nowIso()
  const docs: DriverSubmissionDocRow[] = pages.map((p, i) => ({
    id: randomUUID(),
    submissionId,
    driverId,
    kind,
    s3Key: p.s3Key,
    fileName: p.fileName,
    contentType: p.contentType,
    byteSize: p.byteSize,
    pageNumber: i + 1,
    uploadedAt: now,
    // PENDING from the moment it is stored. The cleanup is queued rather than awaited, so
    // without this a page sits with no status at all and every screen has to guess whether
    // it is waiting on something or simply never going to be cleaned. A MISC photo is
    // never cleaned — a picture of a damaged pallet is not a page to deskew.
    scanStatus: kind === 'MISC' ? 'ORIGINAL_ONLY' : 'PENDING',
    createdAt: now,
    updatedAt: now,
  }))

  await Promise.all(
    docs.map((doc) =>
      ddb.send(
        new PutCommand({
          TableName: DRIVER_SUBMISSION_DOC_TABLE,
          Item: doc,
          ConditionExpression: 'attribute_not_exists(id)',
        }),
      ),
    ),
  )

  return docs
}

async function fetchS3Bytes(s3Key: string, expectedByteSize: number): Promise<Buffer> {
  if (!Number.isFinite(expectedByteSize) || expectedByteSize <= 0 || expectedByteSize > MAX_UPLOAD_BYTES) {
    throw new ApiError(400, `Attachment size invalid for ${s3Key}`)
  }
  const head = await headS3Object(s3Key)
  if (head.contentLength > MAX_UPLOAD_BYTES) {
    throw new ApiError(413, `Attachment exceeds max size: ${s3Key}`)
  }
  if (head.contentLength !== expectedByteSize) {
    throw new ApiError(422, `Attachment size mismatch for ${s3Key}`)
  }
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: s3Key }))
  if (!res.Body) throw new ApiError(500, 'Empty S3 body')
  const bytes = await res.Body.transformToByteArray()
  return Buffer.from(bytes)
}

async function notifyForKind(
  submission: DriverSubmissionRow,
  kind: DocKind,
  pages: PendingPage[],
): Promise<{ refs: Partial<ThreadRefs>; errors: string[] }> {
  const attachments: SubmissionNotice['attachments'] = []
  // Misc photos are announced, not attached — nothing downstream wants the bytes in an email.
  for (const page of kind === 'MISC' ? [] : pages) {
    try {
      const bytes = await fetchS3Bytes(page.s3Key, page.byteSize)
      attachments.push({ fileName: page.fileName, contentType: page.contentType, bytes })
    } catch (err) {
      return { refs: {}, errors: [`S3 fetch ${page.s3Key}: ${err instanceof Error ? err.message : String(err)}`] }
    }
  }

  const notice: SubmissionNotice = {
    submissionId: submission.id,
    driverName: submission.driverName,
    referenceNumber: submission.referenceNumber,
    note: submission.note,
    attachments,
  }

  try {
    if (kind === 'RATECON') {
      const result = await notifyRateconSubmitted(notice)
      return { refs: result.refs, errors: result.error ? [result.error] : [] }
    }
    if (kind === 'MISC') {
      const result = await notifyMiscAdded({
        driverName: submission.driverName, referenceNumber: submission.referenceNumber, note: submission.note,
        count: pages.length, stopLabel: submission.stopLabel ?? null,
        docTypeLabel: submission.docType ? docTypeLabel(submission.docType) : null,
      })
      return { refs: {}, errors: result.error ? [result.error] : [] }
    }
    const parentRefs: Partial<ThreadRefs> = {
      slackChannelId: submission.slackChannelId ?? undefined,
      slackMessageTs: submission.slackMessageTs ?? undefined,
      emailMessageId: submission.emailMessageId ?? undefined,
      emailSubject: submission.emailSubject ?? undefined,
    }
    const result = await notifyPodAdded(notice, parentRefs)
    return { refs: result.refs, errors: result.error ? [result.error] : [] }
  } catch (err) {
    return { refs: {}, errors: [err instanceof Error ? err.message : String(err)] }
  }
}

const SHIPMENT_ACTIONS_FUNCTION = process.env.TMS_SHIPMENT_ACTIONS_FUNCTION_NAME ?? ''

/**
 * Ryne 2026-11-10: the PODs page left the sidebar, so a POD the driver uploads has to reach the shipment itself. Each page is filed on
 * the shipment's Documents as a driver-app pointer row WAITING FOR REVIEW (it does not count as the POD until a reviewer accepts it in
 * Load Review). Handed to tms-shipment-actions; fire and forget, so a filing problem never fails the driver's upload.
 */
async function fileDriverPodPages(loadId: string | null, docIds: string[]): Promise<void> {
  if (!SHIPMENT_ACTIONS_FUNCTION || !loadId || docIds.length === 0) return
  try {
    const load = await getItem<{ shipmentId?: string | null }>(LOAD_TABLE_NAME, { id: loadId })
    const shipmentId = load?.shipmentId
    if (!shipmentId) return
    const lambda = new LambdaClient({})
    for (const submissionDocId of docIds) {
      await lambda.send(new InvokeCommand({
        FunctionName: SHIPMENT_ACTIONS_FUNCTION,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify({
          systemCaller: 'driver-app-api',
          arguments: { action: 'ATTACH_DRIVER_DOC', input: JSON.stringify({ shipmentId, loadId, submissionDocId, type: 'POD', pending: true }) },
        })),
      }))
    }
  } catch (err) {
    console.error('[driver-app-api] could not file the driver POD on the shipment', { loadId, error: err instanceof Error ? err.message : String(err) })
  }
}

/** The real hand-off for `flagAccessorialsFromMisc` (see accessorialFlag.ts for what it does and why). */
async function flagAccessorialsFromDriverNote(driverName: string, driverId: string, submissionId: string): Promise<void> {
  await flagAccessorialsFromMisc(
    {
      functionName: SHIPMENT_ACTIONS_FUNCTION,
      getSubmission: async (id) => (await ddb.send(new GetCommand({ TableName: DRIVER_SUBMISSION_TABLE, Key: { id } }))).Item as DriverSubmissionRow | undefined ?? null,
      linkToLoad: (sub) => linkSubmissionToLoad(sub as DriverSubmissionRow, driverId),
      getLoad: (loadId) => getItem<{ shipmentId?: string | null }>(LOAD_TABLE_NAME, { id: loadId }),
      claim: async (id, kinds) => {
        try {
          await ddb.send(new UpdateCommand({
            TableName: DRIVER_SUBMISSION_TABLE,
            Key: { id },
            UpdateExpression: 'SET autoFlaggedAt = :t, autoFlagKinds = :k',
            ConditionExpression: 'attribute_not_exists(autoFlaggedAt)',
            ExpressionAttributeValues: { ':t': nowIso(), ':k': kinds },
          }))
          return true
        } catch (err) {
          if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false
          throw err
        }
      },
      invoke: async (payload) => {
        await new LambdaClient({}).send(new InvokeCommand({
          FunctionName: SHIPMENT_ACTIONS_FUNCTION,
          InvocationType: 'Event',
          Payload: Buffer.from(JSON.stringify(payload)),
        }))
      },
      log: (level, message, detail) => (level === 'error' ? console.error : console.log)(`[driver-app-api] ${message}`, detail),
    },
    driverName,
    submissionId,
  )
}

async function completeSubmission(
  driverId: string,
  submissionId: string,
  kind: DocKind,
): Promise<{ ok: boolean; error?: string; docIds?: string[] }> {
  const submission = await getOwnedSubmission(submissionId, driverId)
  const pending = submission.pendingUploads ?? {}
  const pages = pending[kind] ?? []

  if (pages.length === 0) {
    // Nothing left to upload for this leg; a previous successful notify may already exist.
    return { ok: true }
  }

  const docs = await persistDocs(submissionId, driverId, kind, pages)
  // Clean up the scan the same way a texted POD is cleaned, then merge the pages into one
  // PDF. Best-effort: the pages are already stored and readable on their own. Misc photos
  // are kept exactly as taken.
  if (kind !== 'MISC') await requestScanCleanup(docs, submissionId, kind)
  const { refs, errors } = await notifyForKind(submission, kind, pages)
  const now = nowIso()

  // Merge fresh partial refs with whatever the row already had. If this is a retry after a
  // partial failure, we must keep the earlier successful channel's handle; we only overwrite
  // it when this notify attempt produced a fresh value for that channel.
  const mergedRefs: Partial<ThreadRefs> = {
    slackChannelId: refs.slackChannelId || submission.slackChannelId || undefined,
    slackMessageTs: refs.slackMessageTs || submission.slackMessageTs || undefined,
    emailMessageId: refs.emailMessageId || submission.emailMessageId || undefined,
    emailSubject: refs.emailSubject || submission.emailSubject || undefined,
  }

  const slackSuccess = !!mergedRefs.slackChannelId && !!mergedRefs.slackMessageTs
  const emailSuccess = !!mergedRefs.emailMessageId && !!mergedRefs.emailSubject

  const setClauses: string[] = ['#s = :status', 'updatedAt = :now']
  const removeClauses: string[] = []
  const names: Record<string, string> = { '#s': 'status', '#kind': kind }
  const values: Record<string, unknown> = {
    ':status': slackSuccess && emailSuccess ? 'NOTIFIED' : submission.status,
    ':now': now,
  }

  function addSet(name: string, value: unknown, valueKey: string) {
    if (value !== undefined && value !== null) {
      setClauses.push(`${name} = ${valueKey}`)
      values[valueKey] = value
    }
  }

  addSet('slackChannelId', mergedRefs.slackChannelId, ':chan')
  addSet('slackMessageTs', mergedRefs.slackMessageTs, ':ts')
  addSet('emailMessageId', mergedRefs.emailMessageId, ':mid')
  addSet('emailSubject', mergedRefs.emailSubject, ':sub')

  if (slackSuccess) {
    setClauses.push('slackNotifiedAt = :slackAt')
    values[':slackAt'] = now
  }
  if (emailSuccess) {
    setClauses.push('emailNotifiedAt = :emailAt')
    values[':emailAt'] = now
  }

  if (errors.length === 0) {
    removeClauses.push('notificationError')
  } else {
    setClauses.push('notificationError = :err')
    values[':err'] = errors.join('; ')
  }

  removeClauses.push('pendingUploads.#kind')

  const updateClauses: string[] = []
  if (setClauses.length > 0) updateClauses.push(`SET ${setClauses.join(', ')}`)
  if (removeClauses.length > 0) updateClauses.push(`REMOVE ${removeClauses.join(', ')}`)

  await ddb.send(
    new UpdateCommand({
      TableName: DRIVER_SUBMISSION_TABLE,
      Key: { id: submissionId },
      UpdateExpression: updateClauses.join(' '),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ConditionExpression: 'attribute_exists(id)',
    }),
  )

  await Promise.all(
    docs.map((doc) =>
      ddb.send(
        new UpdateCommand({
          TableName: DRIVER_SUBMISSION_DOC_TABLE,
          Key: { id: doc.id },
          UpdateExpression: 'SET notifiedAt = :now, updatedAt = :now',
          ExpressionAttributeValues: { ':now': now },
        }),
      ),
    ),
  )

  const docIds = docs.map((d) => d.id)
  return errors.length > 0 ? { ok: true, error: errors.join('; '), docIds } : { ok: true, docIds }
}

/**
 * When this driver's own truck is next due for a PM.
 *
 * Reads the same two sources the fleet dashboard does — the last PM on the Equipment
 * record, Motive's odometer on TruckLocation — through the one shared rule in
 * src/lib/pmDue.ts, so the driver's phone and the office cannot drift apart.
 *
 * Null when there is simply no truck to report on: a driver with nothing assigned has no
 * PM, and an empty gauge is noise. Everything softer than that — a truck with no last PM
 * recorded, or one Motive has not reported on — comes back as UNKNOWN with a reason,
 * because those are states somebody should fix rather than hide.
 */
interface EquipmentRow {
  id: string
  type?: string | null
  unitNumber?: string | null
  active?: boolean | null
  assignedDriverId?: string | null
  eldSource?: string | null
  motiveVehicleNumber?: string | null
}

interface MaintenanceTaskRow {
  id: string
  equipmentId: string
  title: string
  priority?: string | null
  status?: string | null
  notes?: string | null
  dueDate?: string | null
  completedDate?: string | null
  createdAt: string
}

/** The truck on the driver's row, as the app names it. Null when none is assigned. */
async function truckForDriver(driver: DriverRow): Promise<{ id: string; unitNumber: string } | null> {
  const truckId = (driver.assignedTruckId ?? '').trim()
  if (!truckId || !EQUIPMENT_TABLE) return null
  try {
    const truck = (await ddb.send(new GetCommand({ TableName: EQUIPMENT_TABLE, Key: { id: truckId } }))).Item as EquipmentRow | undefined
    return truck ? { id: truck.id, unitNumber: String(truck.unitNumber ?? '').trim() } : null
  } catch (err) {
    console.error('[driver-app-api] could not read the driver\'s truck', { truckId, err })
    return null
  }
}

/**
 * The work phone in the driver's truck (`TruckConfig.phone`), for the app's header. Display-only:
 * dispatch texts this number, the driver does not edit it. Null without a truck, a number, or the table.
 */
async function workPhoneForDriver(driver: DriverRow): Promise<{ number: string; label: string | null; truckNumber: string | null } | null> {
  const truckId = (driver.assignedTruckId ?? '').trim()
  if (!truckId || !TRUCK_CONFIG_TABLE) return null
  try {
    const config = (await ddb.send(new GetCommand({ TableName: TRUCK_CONFIG_TABLE, Key: { truckId } }))).Item as
      { phone?: string | null; phoneLabel?: string | null; unitNumber?: string | null } | undefined
    const number = toE164Strict(config?.phone)
    if (!number) return null
    return { number, label: config?.phoneLabel?.trim() || null, truckNumber: config?.unitNumber?.trim() || null }
  } catch (err) {
    console.error('[driver-app-api] could not read the truck work phone', { truckId, err })
    return null
  }
}

async function trailerForDriver(driver: DriverRow): Promise<{ id: string; unitNumber: string } | null> {
  const trailerId = (driver.assignedTrailerId ?? '').trim()
  if (!trailerId || !EQUIPMENT_TABLE) return null
  try {
    const t = (await ddb.send(new GetCommand({ TableName: EQUIPMENT_TABLE, Key: { id: trailerId } }))).Item as EquipmentRow | undefined
    return t ? { id: t.id, unitNumber: String(t.unitNumber ?? '').trim() } : null
  } catch (err) {
    console.error('[driver-app-api] could not read the driver\'s trailer', { trailerId, err })
    return null
  }
}

/** The latest ELD fix for the driver's assigned truck, or null when there is none. */
/**
 * The driver's truck odometer right now, for the loaded-vs-empty mile markers. The
 * location feed refreshes every 10 minutes and a truck is parked when the driver taps,
 * so the last synced reading is the reading — unless it is stale, then Motive is asked
 * directly. Null when there is no truck on file or no reading: the leg is then UNKNOWN,
 * never guessed.
 */
const ODOMETER_FRESH_MS = 30 * 60_000
async function truckOdometerForDriver(driver: DriverRow): Promise<number | null> {
  const truckId = (driver.assignedTruckId ?? '').trim()
  if (!truckId) return null
  let unitNumber: string | null = null
  try {
    if (TRUCK_LOCATION_TABLE) {
      const loc = (await ddb.send(new GetCommand({ TableName: TRUCK_LOCATION_TABLE, Key: { truckId } }))).Item as
        | { odometer?: unknown; locatedAt?: unknown; unitNumber?: unknown } | undefined
      const at = typeof loc?.locatedAt === 'string' ? Date.parse(loc.locatedAt) : NaN
      if (typeof loc?.odometer === 'number' && Number.isFinite(at) && Date.now() - at < ODOMETER_FRESH_MS) return loc.odometer
      if (typeof loc?.unitNumber === 'string') unitNumber = loc.unitNumber
    }
    if (!MOTIVE_API_KEY) return null
    if (!unitNumber && EQUIPMENT_TABLE) {
      const truck = (await ddb.send(new GetCommand({ TableName: EQUIPMENT_TABLE, Key: { id: truckId } }))).Item as EquipmentRow | undefined
      unitNumber = (truck?.motiveVehicleNumber ?? truck?.unitNumber ?? null) as string | null
    }
    if (!unitNumber) return null
    const res = await fetch(`${MOTIVE_BASE}/vehicle_locations?per_page=100`, { headers: { 'X-Api-Key': MOTIVE_API_KEY, 'X-Metric-Units': 'false' } })
    if (!res.ok) return null
    const data = (await res.json()) as { vehicles?: Array<{ vehicle?: { number?: string; current_location?: { odometer?: unknown; true_odometer?: unknown } | null } }> }
    const v = (data.vehicles ?? []).map((r) => r.vehicle).find((x) => x?.number === unitNumber)
    const loc = v?.current_location
    const odo = typeof loc?.true_odometer === 'number' ? loc.true_odometer : typeof loc?.odometer === 'number' ? loc.odometer : null
    return odo
  } catch (err) {
    console.error('[driver-app-api] could not read the truck odometer', { truckId, err })
    return null
  }
}

async function truckFixForDriver(driver: DriverRow): Promise<LatLng | null> {
  const truckId = (driver.assignedTruckId ?? '').trim()
  if (!truckId || !TRUCK_LOCATION_TABLE) return null
  try {
    const loc = (await ddb.send(new GetCommand({ TableName: TRUCK_LOCATION_TABLE, Key: { truckId } }))).Item as
      | { lat?: unknown; lon?: unknown } | undefined
    return typeof loc?.lat === 'number' && typeof loc?.lon === 'number' ? { lat: loc.lat, lng: loc.lon } : null
  } catch (err) {
    console.error('[driver-app-api] could not read the truck fix', { truckId, err })
    return null
  }
}

/**
 * Where a stop is: the directory location's geocode when the stop is linked to one,
 * else the city centroid. Null when neither places it — the ETA then falls back to
 * the appointment rather than guess.
 */
async function stopCoords(stop: Stop | undefined): Promise<LatLng | null> {
  if (!stop) return null
  if (stop.locationId && LOCATION_TABLE_NAME) {
    try {
      const loc = (await ddb.send(new GetCommand({ TableName: LOCATION_TABLE_NAME, Key: { id: stop.locationId } }))).Item as
        | { lat?: unknown; lng?: unknown } | undefined
      if (typeof loc?.lat === 'number' && typeof loc?.lng === 'number') return { lat: loc.lat, lng: loc.lng }
    } catch (err) {
      console.error('[driver-app-api] could not read the stop location', { locationId: stop.locationId, err })
    }
  }
  const city = stop.address?.city && stop.address?.state
    ? `${stop.address.city}, ${stop.address.state}`
    : stop.city
  return locateCity(city) ?? null
}

async function pmForDriver(
  driver: DriverRow,
): Promise<(PmStatus & { truckNumber: string | null }) | null> {
  const truckId = (driver.assignedTruckId ?? '').trim()
  if (!truckId || !EQUIPMENT_TABLE) return null

  try {
    const truck = (
      await ddb.send(new GetCommand({ TableName: EQUIPMENT_TABLE, Key: { id: truckId } }))
    ).Item as Record<string, unknown> | undefined
    if (!truck) return null

    let odometer: number | null = null
    if (TRUCK_LOCATION_TABLE) {
      const loc = (
        await ddb.send(new GetCommand({ TableName: TRUCK_LOCATION_TABLE, Key: { truckId } }))
      ).Item as Record<string, unknown> | undefined
      odometer = typeof loc?.odometer === 'number' ? loc.odometer : null
    }

    return {
      ...pmStatus({
        lastPmMileage: typeof truck.lastPmMileage === 'number' ? truck.lastPmMileage : null,
        lastPmDate: typeof truck.lastPmDate === 'string' ? truck.lastPmDate : null,
        currentOdometer: odometer,
      }),
      truckNumber: typeof truck.unitNumber === 'string' ? truck.unitNumber.trim() || null : null,
    }
  } catch (err) {
    // The PM line is a nicety; it must never take the whole account screen down with it.
    console.error('[driver-app-api] could not read the PM status', {
      truckId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * One day of this driver's hours of service, read from Motive.
 *
 * Ivan drivers only, and read-only. Duty status is a federal record: the FMCSA requires
 * edits to go through the certified ELD, so the app shows what Motive holds and sends the
 * driver to the Motive app to change anything. Nothing here writes.
 *
 * The link is the explicit motiveDriverId on the Driver record and nothing else. Motive's
 * org carries "Chuck Best" against our "Charles Best" and two people called "Jason Smith",
 * so a name match here would eventually put one driver's legally-significant log in front
 * of another. See src/lib/motiveDriverMatch.ts.
 */
async function hosForDriver(
  driver: DriverRow,
  date: string,
): Promise<{ ok: true; day: HosDay | null } | { ok: false; reason: string }> {
  if (!MOTIVE_API_KEY) return { ok: false, reason: 'Motive is not configured' }

  const linked = driver.motiveDriverId
  if (linked == null || String(linked).trim() === '') {
    return { ok: false, reason: 'No Motive account is linked to this driver yet' }
  }

  const url =
    `${MOTIVE_BASE}/logs?driver_ids[]=${encodeURIComponent(String(linked))}` +
    `&start_date=${encodeURIComponent(date)}&end_date=${encodeURIComponent(date)}&per_page=10`

  const res = await fetch(url, { headers: { 'X-Api-Key': MOTIVE_API_KEY } })
  if (!res.ok) {
    console.error('[driver-app-api] Motive logs call failed', { status: res.status, date })
    return { ok: false, reason: `Motive did not answer (${res.status})` }
  }

  const body = (await res.json()) as { logs?: Array<{ log?: MotiveLog }> }
  const log = (body.logs ?? []).map((l) => l?.log).find((l): l is MotiveLog => !!l)
  // A day with no log is not an error — a driver who did not work has nothing to show.
  return { ok: true, day: log ? toHosDay(log) : null }
}

/**
 * The Chicago calendar day right now. The clock belongs to the day a driver is working,
 * not to UTC — a 7pm shift must not land on tomorrow's card.
 */
function chicagoToday(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(at)
}

/** Every time clock row for one driver. Scanned once and filtered — the table is small. */
async function timeClockRowsFor(driverId: string): Promise<TimeClockRow[]> {
  if (!TIME_CLOCK_TABLE) return []
  const out: TimeClockRow[] = []
  let ExclusiveStartKey: Record<string, unknown> | undefined
  do {
    const r = await ddb.send(
      new ScanCommand({
        TableName: TIME_CLOCK_TABLE,
        FilterExpression: 'driverId = :d',
        ExpressionAttributeValues: { ':d': driverId },
        ExclusiveStartKey,
      }),
    )
    out.push(...((r.Items ?? []) as TimeClockRow[]))
    ExclusiveStartKey = r.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (ExclusiveStartKey)
  return out
}

interface AvailabilityRow {
  id: string
  driverId: string
  type: TimeOffType
  startDate: string
  endDate: string
  hours?: number | null
  note?: string | null
  status?: TimeOffStatus | null
  source?: 'DRIVER' | 'STAFF' | null
  reviewedBy?: string | null
  reviewedAt?: string | null
  reviewNote?: string | null
  createdBy: string
  createdAt?: string
}

/** A driver's availability rows, newest request first. The table is small; scanned and filtered. */
async function availabilityRowsFor(driverId: string): Promise<AvailabilityRow[]> {
  if (!DRIVER_AVAILABILITY_TABLE) return []
  const rows = await scan<AvailabilityRow>(DRIVER_AVAILABILITY_TABLE, 'driverId = :d', {}, { ':d': driverId })
  return rows.sort((a, b) => String(b.createdAt ?? b.startDate).localeCompare(String(a.createdAt ?? a.startDate)))
}

/** The driver's view of a row: what they asked for, where it stands, and what the office said. */
function timeOffView(r: AvailabilityRow) {
  return {
    id: r.id, type: r.type, startDate: r.startDate, endDate: r.endDate, hours: r.hours ?? null, note: r.note ?? null,
    status: statusOf(r), reviewNote: r.reviewNote ?? null, reviewedAt: r.reviewedAt ?? null, createdAt: r.createdAt ?? null,
  }
}

/** The PTO row already on a driver's clock for this day, if any: one per driver per day. */
function ptoRowOn(rows: readonly TimeClockRow[], date: string): TimeClockRow | undefined {
  return rows.find((r) => r.kind === 'PTO' && r.workDate === date)
}

/**
 * Staff approve a PTO day: the day's 480-minute row goes on the driver's clock. Refused when
 * the driver already has a PTO row that day, so the same day can never be paid twice.
 */
async function putPtoRow(driverId: string, date: string, approvedBy: string): Promise<void> {
  await ddb.send(new PutCommand({ TableName: TIME_CLOCK_TABLE, Item: ptoRowFor(driverId, date, approvedBy, randomUUID(), new Date().toISOString()) }))
}

/**
 * The shift this driver currently has running, if any.
 *
 * Checked before every clock-in so one driver cannot have two open shifts — a double
 * clock-in is how a day ends up counted twice, and the second one is almost always a
 * mis-tap rather than a genuine second shift.
 */
function openShiftIn(rows: TimeClockRow[]): TimeClockRow | null {
  return rows.find(isOpenShift) ?? null
}

/**
 * The overnight runs in one pay period, and what they earned.
 *
 * Shown on the time clock because that is where a driver looks to see what a period came
 * to. Scoped to the SAME Monday-to-Sunday week the card uses, so the loads listed and the
 * hours above them describe one period rather than two overlapping ones.
 *
 * Gross, and only gross: Ivan drivers have nothing deducted, so a net figure would be the
 * same number wearing a label that invites someone to look for the difference.
 */
async function overnightForWeek(
  driverId: string,
  weekStart: string,
): Promise<{ weekStart: string; loads: Array<Record<string, unknown>>; grossCents: number }> {
  const txt = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const days = weekDays(weekStart)
  const from = days[0]
  const to = days[6]

  const loads = await scan<Record<string, unknown>>(LOAD_TABLE_NAME)
  const mine = loads.filter((l) => {
    if (!driverIsOnPaperworkLoad(l as never, driverId)) return false
    const delivered = String(l.deliveryAppt ?? '').slice(0, 10)
    return delivered >= from && delivered <= to
  })

  const out = mine
    .filter((l) =>
      isOvernightLoad([
        `${txt(l.originCity)}${txt(l.originState) ? `, ${txt(l.originState)}` : ''}`,
        `${txt(l.destinationCity)}${txt(l.destinationState) ? `, ${txt(l.destinationState)}` : ''}`,
      ]),
    )
    .map((l) => ({
      id: String(l.id),
      reference: txt(l.aljexId) || txt(l.pickupNumber) || String(l.id).slice(-6),
      origin: txt(l.originCity) || null,
      destination: txt(l.destinationCity) || null,
      deliveredOn: String(l.deliveryAppt ?? '').slice(0, 10) || null,
      rateCents: typeof l.rate === 'number' ? l.rate : null,
    }))
    .sort((a, b) => String(a.deliveredOn ?? '').localeCompare(String(b.deliveredOn ?? '')))

  return {
    weekStart,
    loads: out,
    grossCents: out.reduce((n, l) => n + (l.rateCents ?? 0), 0),
  }
}

/**
 * A staff caller, for routes that are about the fleet rather than about one driver.
 *
 * The impersonation path verifies the same token but then narrows to a single driver and
 * writes an audit entry, which is right for "look at their app" and wrong for "show me the
 * office a report". Same staff pool, same permission check, no impersonation.
 */
async function staffClaims(event: FnUrlEvent): Promise<{ email: string; groups: string[] }> {
  const token = extractBearer(event.headers)
  if (!token) throw new ApiError(401, 'Missing authorization')
  if (!staffVerifier) throw new ApiError(403, 'Staff access is not configured')
  let claims: { email?: string; 'cognito:groups'?: string[] | string }
  try {
    claims = (await staffVerifier.verify(token)) as typeof claims
  } catch (err) {
    throw new ApiError(401, `Invalid staff token: ${err instanceof Error ? err.message : String(err)}`)
  }
  const email = normalizeEmail(claims.email ?? '')
  if (!email) throw new ApiError(401, 'Staff token missing email')
  const raw = claims['cognito:groups']
  return { email, groups: Array.isArray(raw) ? raw : typeof raw === 'string' && raw ? [raw] : [] }
}

async function verifyStaff(event: FnUrlEvent): Promise<string> {
  const { email } = await staffClaims(event)
  if (!mayImpersonate(email)) throw new ApiError(403, 'Not permitted')
  return email
}

/**
 * A staff session allowed on one staff page: the same rule the page itself uses (the owner,
 * the ADMIN group, or an explicit `page-<key>` grant), so whoever may open /time-off may
 * approve there without also being on the short impersonation list.
 */
async function verifyStaffForPage(event: FnUrlEvent, pageKey: string): Promise<string> {
  const { email, groups } = await staffClaims(event)
  const allowed = email === 'ryne@bcatcorp.com' || groups.includes('ADMIN') || groups.includes(`page-${pageKey}`)
  if (!allowed) throw new ApiError(403, 'Not permitted')
  return email
}

interface TruckDay {
  firstMoveAt: string | null
  lastMoveAt: string | null
  drivingSeconds: number
  onDutySeconds: number
  /** Unit numbers the day was logged against — these drivers swap trucks. */
  vehicles: string[]
}

/**
 * When each driver's truck was actually moving, by day, for the hours page.
 *
 * The signal is the ELD's own DRIVING segments. A driver cannot set those by hand the way
 * they can a clock-in — the device logs them from vehicle motion — so they are the honest
 * check on a time card. On-duty-not-driving is reported alongside, because a driver doing a
 * pre-trip or waiting at a dock is working while the truck is still.
 *
 * One Motive call for every driver over the whole period rather than one per driver per
 * day: /v1/logs takes a list of driver ids and a date range, and a fortnight of five drivers
 * would otherwise be seventy requests to learn the same thing.
 */
async function motiveDaysFor(
  driverIds: string[],
  from: string,
  to: string,
): Promise<Record<string, Record<string, TruckDay>>> {
  const out: Record<string, Record<string, TruckDay>> = {}
  if (!MOTIVE_API_KEY) return out

  const drivers = await scan<DriverRow>(DRIVER_TABLE)
  // Only drivers with an explicit Motive link; a name match must never decide whose log
  // this is. See src/lib/motiveDriverMatch.ts.
  const linked = drivers.filter(
    (d) => driverIds.includes(d.id) && d.motiveDriverId != null && String(d.motiveDriverId).trim() !== '',
  )
  if (linked.length === 0) return out

  const byMotiveId = new Map(linked.map((d) => [String(d.motiveDriverId), d.id]))
  const params = linked.map((d) => `driver_ids[]=${encodeURIComponent(String(d.motiveDriverId))}`).join('&')
  const url = `${MOTIVE_BASE}/logs?${params}&start_date=${encodeURIComponent(from)}&end_date=${encodeURIComponent(to)}&per_page=100`

  try {
    const res = await fetch(url, { headers: { 'X-Api-Key': MOTIVE_API_KEY } })
    if (!res.ok) {
      console.error('[driver-app-api] Motive logs failed for the hours page', { status: res.status })
      return out
    }
    const body = (await res.json()) as { logs?: Array<{ log?: MotiveLog & { driver?: { id?: number } } }> }
    for (const row of body.logs ?? []) {
      const log = row?.log
      if (!log) continue
      const driverId = byMotiveId.get(String(log.driver?.id ?? ''))
      const date = String(log.date ?? '').slice(0, 10)
      if (!driverId || !date) continue
      const day = toHosDay(log)
      const moving = day.segments.filter((sg) => sg.type === 'driving')
      out[driverId] ??= {}
      out[driverId][date] = {
        firstMoveAt: moving[0]?.startAt ?? null,
        lastMoveAt: moving.length ? (moving[moving.length - 1].endAt ?? null) : null,
        drivingSeconds: day.drivingSeconds,
        onDutySeconds: day.onDutySeconds,
        /*
         * Which truck(s) the day was logged against.
         *
         * These drivers swap trucks, so naming the vehicle is what stops a perfectly normal
         * day looking like a discrepancy. The log itself follows the DRIVER — Motive keys
         * hours of service to the person, not the vehicle — so a swap never moved the
         * comparison onto somebody else's wheels in the first place; this just makes that
         * legible to whoever is reading the row.
         */
        vehicles: Array.isArray(log.vehicle_numbers)
          ? log.vehicle_numbers.map((v) => String(v).trim()).filter(Boolean)
          : [],
      }
    }
  } catch (err) {
    // The hours page works without it; the comparison column simply says nothing.
    console.error('[driver-app-api] could not read Motive for the hours page', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return out
}

function groupBy<T, K extends string | number | symbol>(items: T[], keyFn: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>()
  for (const item of items) {
    const key = keyFn(item)
    const list = map.get(key) ?? []
    list.push(item)
    map.set(key, list)
  }
  return map
}

async function handleEmailIntakePrepare(event: FnUrlEvent) {
  const body = parseBody(event)
  if (!emailIntakeSecretOk(getString(body, 'secret'))) {
    return reply(401, { error: 'unauthorized' })
  }

  const gmailMessageId = getString(body, 'gmailMessageId') ?? ''
  const from = getString(body, 'from') ?? ''
  const subject = getString(body, 'subject') ?? ''
  const rawBody = getString(body, 'body') ?? ''

  if (!gmailMessageId) return reply(400, { error: 'gmailMessageId required' })

  const skip = shouldSkipEmailIntake(from, subject)
  if (skip.skip) {
    return reply(200, { skipped: true, reason: skip.reason })
  }

  // Idempotency: deterministic id plus conditional Put prevents duplicate rows even when
  // two bridge calls race after the query below finds nothing.
  const submissionId = emailSubmissionId(gmailMessageId)
  const existing = await querySubmissionByExternalMessageId(gmailMessageId)
  if (existing) {
    // A second call for the same message is only a no-op once the docs are actually committed.
    // If the previous attempt died between prepare and commit (S3 PUT failed, bridge crashed),
    // the row sits at NEW with pendingUploads and nothing was ever notified - returning a bare
    // `skipped` there strands the rate con forever. Hand back fresh presigned targets instead so
    // the caller can finish the job.
    const committed = await listSubmissionDocs(existing.id, 'RATECON')
    if (committed.length > 0) {
      return reply(200, { skipped: true, reason: 'duplicate', submissionId: existing.id })
    }

    const retry = validateEmailPages(assertArrayField(body, 'attachments'))
    if (!retry.ok) return reply(400, { error: retry.error })
    const resumed = await presignedPutTargets(existing.driverId, existing.id, 'RATECON', retry.pages)
    // Write the whole `pendingUploads` map, not the nested `pendingUploads.RATECON` path: when a
    // row has no `pendingUploads` attribute at all, real DynamoDB rejects a nested SET with a
    // ValidationException on the document path. A full-map write works either way.
    const pending: PendingUploads = { ...(existing.pendingUploads ?? {}), RATECON: resumed.pagesWithKeys }
    await ddb.send(
      new UpdateCommand({
        TableName: DRIVER_SUBMISSION_TABLE,
        Key: { id: existing.id },
        UpdateExpression: 'SET pendingUploads = :pending, updatedAt = :ts',
        ExpressionAttributeValues: { ':pending': pending, ':ts': nowIso() },
      }),
    )
    return reply(200, {
      resumed: true,
      submissionId: existing.id,
      driverId: existing.driverId,
      driverName: existing.driverName,
      targets: resumed.targets,
    })
  }

  const { driverId, driverName, matched } = await resolveDriverByName(rawBody)

  const validation = validateEmailPages(assertArrayField(body, 'attachments'))
  if (!validation.ok) return reply(400, { error: validation.error })

  const { targets, pagesWithKeys } = await presignedPutTargets(driverId, submissionId, 'RATECON', validation.pages)

  const now = nowIso()
  const note = buildEmailNote(subject, rawBody, matched)

  try {
    await ddb.send(
      new PutCommand({
        TableName: DRIVER_SUBMISSION_TABLE,
        Item: {
          id: submissionId,
          __typename: 'DriverSubmission',
          driverId,
          driverName,
          status: 'NEW',
          source: 'EMAIL',
          externalMessageId: gmailMessageId,
          note,
          createdAt: now,
          updatedAt: now,
          pendingUploads: { RATECON: pagesWithKeys } satisfies PendingUploads,
        },
        ConditionExpression: 'attribute_not_exists(id)',
      }),
    )
  } catch (err) {
    if (err instanceof Error && err.name === 'ConditionalCheckFailedException') {
      // Lost a race with a call that is in flight RIGHT NOW for this same message. Do not resume
      // here: re-presigning would rewrite pendingUploads under the live caller and the two would
      // commit different key sets.
      //
      // This is NOT `duplicate`. A duplicate is finished work and the caller should retire the
      // message; `in-flight` means someone else may yet fail, so the caller must leave the message
      // eligible for a later poll - which is the only thing that makes backing off self-healing.
      return reply(200, { skipped: true, reason: 'in-flight', submissionId })
    }
    throw err
  }

  return reply(200, { submissionId, driverId, driverName, driverMatched: matched, targets })
}

async function handleEmailIntakeCommit(event: FnUrlEvent) {
  const body = parseBody(event)
  if (!emailIntakeSecretOk(getString(body, 'secret'))) {
    return reply(401, { error: 'unauthorized' })
  }

  const gmailMessageId = getString(body, 'gmailMessageId') ?? ''
  const submissionId = getString(body, 'submissionId') ?? ''
  if (!gmailMessageId) return reply(400, { error: 'gmailMessageId required' })
  if (!submissionId) return reply(400, { error: 'submissionId required' })

  const submission = await getEmailSubmission(submissionId)
  // Ownership check: an email-sourced row must never be mutable via a driver token,
  // and a driver-sourced row must never be mutable via this secret.
  if (submission.source !== 'EMAIL' || submission.externalMessageId !== gmailMessageId) {
    return reply(404, { error: 'Submission not found' })
  }

  // Idempotent: do not re-persist docs or re-notify if this submission already committed.
  const existingDocs = await listSubmissionDocs(submissionId, 'RATECON')
  if (existingDocs.length > 0) {
    return reply(200, {
      ok: true,
      notified: submission.status === 'NOTIFIED',
      error: submission.notificationError ?? undefined,
    })
  }

  const attachments = assertArrayField(body, 'attachments')
  if (!attachments || attachments.length === 0) {
    return reply(400, { error: 'attachments required' })
  }

  // The caller supplies s3Keys, so they are confined to THIS submission's own prefix — the exact
  // set of keys prepare handed out. Without this, a bridge bug or a leaked secret could attach any
  // object in the bucket to a submission and have notifyForKind email it out.
  const allowedPrefix = `driver-docs/${submission.driverId}/${submissionId}/RATECON/`
  const pages: PendingPage[] = []
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]
    if (!att || typeof att !== 'object') return reply(400, { error: `attachment ${i + 1} invalid` })
    const fileName = getString(att, 'fileName')?.trim() ?? ''
    const contentType = getString(att, 'contentType')?.trim() ?? ''
    const byteSize = Number(getField(att, 'byteSize'))
    const s3Key = getString(att, 's3Key') ?? ''
    if (!fileName) return reply(400, { error: `attachment ${i + 1} missing fileName` })
    if (!s3Key) return reply(400, { error: `attachment ${i + 1} missing s3Key` })
    if (!s3Key.startsWith(allowedPrefix)) {
      return reply(403, { error: `attachment ${i + 1} key outside this submission` })
    }
    if (!Number.isFinite(byteSize) || byteSize <= 0) {
      return reply(400, { error: `attachment ${i + 1} size invalid` })
    }

    let head
    try {
      head = await headS3Object(s3Key)
    } catch (err) {
      const name = err instanceof Error ? err.name : ''
      if (name === 'NotFound' || name === 'NoSuchKey') {
        return reply(503, { error: 'attachment verification failed' })
      }
      throw err
    }

    if (head.contentLength !== byteSize) {
      return reply(422, { error: `attachment size mismatch: ${fileName}` })
    }
    pages.push({ fileName, contentType, byteSize, s3Key })
  }

  // Prime pendingUploads and reuse the exact same completeSubmission path as the PWA.
  //
  // NOTE the expression shape: `pendingUploads.#kind`, NOT an attribute name containing a dot.
  // An ExpressionAttributeName is a single attribute NAME, so mapping one to 'pendingUploads.RATECON'
  // creates a top-level attribute literally called "pendingUploads.RATECON"; the nested map the
  // reader walks (`submission.pendingUploads.RATECON` in completeSubmission) stays empty and the
  // commit silently notifies nothing.
  await ddb.send(
    new UpdateCommand({
      TableName: DRIVER_SUBMISSION_TABLE,
      Key: { id: submissionId },
      UpdateExpression: 'SET pendingUploads.#kind = :pages, updatedAt = :ts',
      ExpressionAttributeNames: { '#kind': 'RATECON' },
      ExpressionAttributeValues: { ':pages': pages, ':ts': nowIso() },
      ConditionExpression: 'attribute_exists(id)',
    }),
  )

  const result = await completeSubmission(submission.driverId, submissionId, 'RATECON')

  // Step K. The rate confirmation just committed is the tender agent's input. The
  // endpoint's answer is unchanged: this is fire-and-forget, and a hand-off that
  // throws must never turn a committed submission into a 500 the bridge retries.
  if (WORKFLOW_AGENT_FUNCTION_NAME) {
    try {
      await new LambdaClient({}).send(
        new InvokeCommand({
          FunctionName: WORKFLOW_AGENT_FUNCTION_NAME,
          InvocationType: 'Event',
          Payload: Buffer.from(JSON.stringify({
            runFor: { sourceKind: 'DRIVER_SUBMISSION', sourceId: submissionId, inboxRole: 'TENDER', provider: 'GMAIL' },
          })),
        }),
      )
    } catch (err) {
      console.warn('[driver-app-api] workflow agent not invoked', String(err))
    }
  }
  return reply(200, { ok: true, notified: !result.error, error: result.error })
}

/** The truck on their most recent shift, if it is still in the fleet. */
async function lastClockedTruck(rows: TimeClockRow[]): Promise<{ id: string; unitNumber: string } | null> {
  const last = rows
    .filter((r) => r.kind === 'WORK' && r.truckId && r.clockInAt)
    .sort((a, b) => String(b.clockInAt).localeCompare(String(a.clockInAt)))[0]
  if (!last?.truckId || !EQUIPMENT_TABLE) return null
  const truck = await getItem<EquipmentRow>(EQUIPMENT_TABLE, { id: last.truckId })
  const unitNumber = String(truck?.unitNumber ?? '').trim()
  return truck && truck.type === 'truck' && truck.active !== false && unitNumber ? { id: truck.id, unitNumber } : null
}

export const handler = async (event: FnUrlEvent) => {
  // The daily EventBridge rule, not an HTTP call: a web request can never set a top-level field.
  if ((event as { job?: string }).job === 'holidayPay') {
    const date = chicagoToday()
    const result = await addHolidayPay({
      date, ddb, table: TIME_CLOCK_TABLE!,
      drivers: () => scan<DriverRow>(DRIVER_TABLE),
      paySettings: () => scan<DriverPaySettingRow>(DRIVER_PAY_SETTING_TABLE),
      entries: () => scan<TimeClockRow>(TIME_CLOCK_TABLE!, 'workDate = :d', {}, { ':d': date }),
    })
    console.log('[driver-app-api] holiday pay', { date, ...result })
    return result as never // No HTTP caller: EventBridge ignores the return value.
  }
  try {
    const { path, id, docId } = parsePath(event.rawPath)
    const method = event.requestContext.http.method.toUpperCase()

    // Shared-secret email intake routes are handled BEFORE any Cognito branch so the
    // secret can never reach a driver-scoped route and vice versa.
    if (method === 'POST' && path === '/email-intake/prepare') {
      return await handleEmailIntakePrepare(event)
    }

    if (method === 'POST' && path === '/email-intake/commit') {
      return await handleEmailIntakeCommit(event)
    }

    /*
     * Staff-only, and handled before the driver branch so a driver token can never reach it:
     * it answers about other people's days, which is the office's business and not a
     * driver's.
     */
    if (method === 'GET' && path === '/staff/motive-days') {
      await verifyStaff(event)
      const q = event.queryStringParameters ?? {}
      const ids = String(q.driverIds ?? '').split(',').map((x) => x.trim()).filter(Boolean)
      const from = String(q.from ?? '').trim()
      const to = String(q.to ?? '').trim()
      if (!ids.length) return reply(400, { error: 'driverIds required' })
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return reply(400, { error: 'from and to must be YYYY-MM-DD' })
      }
      return reply(200, { days: await motiveDaysFor(ids, from, to) })
    }

    /*
     * The office reviews a driver's time-off request. Staff session, checked against the
     * Time Off page's own access rule, handled before the driver branch. Approving PTO also
     * puts the day's 480 minutes on the driver's clock — here, in one place, so the status
     * and the hours cannot disagree.
     */
    if (method === 'POST' && path === '/staff/time-off/review') {
      const reviewer = await verifyStaffForPage(event, 'timeOff')
      if (!DRIVER_AVAILABILITY_TABLE || !TIME_CLOCK_TABLE) return reply(503, { error: 'Time off is not configured' })
      const body = parseBody(event) as { id?: string; decision?: string; note?: string }
      const id = String(body.id ?? '').trim()
      const approve = body.decision === 'APPROVE'
      if (!id || (!approve && body.decision !== 'DENY')) return reply(400, { error: 'id and decision (APPROVE or DENY) are required' })
      const row = (await ddb.send(new GetCommand({ TableName: DRIVER_AVAILABILITY_TABLE, Key: { id } }))).Item as AvailabilityRow | undefined
      if (!row) return reply(404, { error: 'request not found' })
      const wanted: TimeOffStatus = approve ? 'APPROVED' : 'DENIED'
      if (row.source === 'DRIVER' && statusOf(row) === wanted) return reply(200, { ok: true, status: wanted, alreadyDone: true })
      if (statusOf(row) !== 'PENDING') return reply(409, { error: `That request is already ${statusOf(row).toLowerCase()}.` })
      const isPto = row.type === 'PTO'
      if (approve && isPto) {
        if (ptoRowOn(await timeClockRowsFor(row.driverId), row.startDate)) {
          return reply(409, { error: `This driver already has a PTO day on ${describeRange(row.startDate, row.startDate)}. Deny this request, or remove the other PTO day on the Hours page first.` })
        }
      }
      const now = new Date().toISOString()
      const note = String(body.note ?? '').trim().slice(0, 500)
      try {
        await ddb.send(new UpdateCommand({
          TableName: DRIVER_AVAILABILITY_TABLE,
          Key: { id },
          UpdateExpression: `SET #s = :s, reviewedBy = :by, reviewedAt = :at, updatedAt = :at${note ? ', reviewNote = :n' : ''}`,
          ConditionExpression: '#s = :pending',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':s': wanted, ':by': reviewer, ':at': now, ':pending': 'PENDING', ...(note ? { ':n': note } : {}) },
        }))
      } catch (err) {
        if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return reply(409, { error: 'Someone else already reviewed that request.' })
        throw err
      }
      if (approve && isPto) {
        try {
          await putPtoRow(row.driverId, row.startDate, reviewer)
        } catch (err) {
          // The status must never say approved while the hours are missing: put it back.
          await ddb.send(new UpdateCommand({
            TableName: DRIVER_AVAILABILITY_TABLE, Key: { id },
            UpdateExpression: 'SET #s = :p, updatedAt = :at REMOVE reviewedBy, reviewedAt',
            ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':p': 'PENDING', ':at': now },
          })).catch((e2) => console.error('[driver-app-api] could not revert time-off status', { id, error: String(e2) }))
          throw err
        }
      }
      console.log('[driver-app-api] time off reviewed', { id, driverId: row.driverId, type: row.type, status: wanted, by: reviewer })
      return reply(200, { ok: true, status: wanted, reviewedBy: reviewer, reviewedAt: now, reviewNote: note || null })
    }

    /* Staff put a PTO day on a driver directly: approved from the start, and on the clock the same way. */
    if (method === 'POST' && path === '/staff/time-off/pto') {
      const staff = await verifyStaffForPage(event, 'timeOff')
      if (!DRIVER_AVAILABILITY_TABLE || !TIME_CLOCK_TABLE) return reply(503, { error: 'Time off is not configured' })
      const body = parseBody(event) as { driverId?: string; date?: string; note?: string }
      const targetId = String(body.driverId ?? '').trim()
      const date = String(body.date ?? '').trim()
      if (!targetId) return reply(400, { error: 'driverId is required' })
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return reply(400, { error: 'date must be YYYY-MM-DD' })
      const target = (await ddb.send(new GetCommand({ TableName: DRIVER_TABLE, Key: { id: targetId } }))).Item as DriverRow | undefined
      if (!target) return reply(404, { error: 'driver not found' })
      if (target.ptoEligible !== true) return reply(400, { error: `${target.name} is not PTO eligible. Switch it on in the driver file first.` })
      // Staff may back-date or plan further than a driver can ask (60 days either way).
      const todayChicago = chicagoToday()
      if (date < addDaysISO(todayChicago, -STAFF_PTO_WINDOW_DAYS) || date > addDaysISO(todayChicago, STAFF_PTO_WINDOW_DAYS)) {
        return reply(400, { error: `PTO can be entered from ${STAFF_PTO_WINDOW_DAYS} days back to ${STAFF_PTO_WINDOW_DAYS} days ahead.` })
      }
      if (ptoRowOn(await timeClockRowsFor(targetId), date)) {
        return reply(409, { error: `${target.name} already has a PTO day on ${describeRange(date, date)}.` })
      }
      const now = new Date().toISOString()
      const note = String(body.note ?? '').trim().slice(0, 500)
      const id = randomUUID()
      await ddb.send(new PutCommand({ TableName: DRIVER_AVAILABILITY_TABLE, Item: {
        id, __typename: 'DriverAvailability', driverId: targetId, type: 'PTO', startDate: date, endDate: date, hours: 8,
        ...(note ? { note } : {}), status: 'APPROVED', source: 'STAFF', reviewedBy: staff, reviewedAt: now,
        createdBy: staff, createdAt: now, updatedAt: now,
      } }))
      try {
        await putPtoRow(targetId, date, staff)
      } catch (err) {
        await ddb.send(new DeleteCommand({ TableName: DRIVER_AVAILABILITY_TABLE, Key: { id } }))
          .catch((e2) => console.error('[driver-app-api] could not remove the orphan PTO request', { id, error: String(e2) }))
        throw err
      }
      console.log('[driver-app-api] staff PTO day', { driverId: targetId, date, by: staff })
      return reply(200, { ok: true, id })
    }

    const { driver, setting, impersonatedBy } = await loadVerifiedDriver(event)
    const driverId = driver.id

    /*
     * An impersonated session can look and cannot touch.
     *
     * This is the line that makes the whole feature safe to have. Without it an admin
     * could upload, replace or remove a driver's POD while wearing their identity, and
     * every record of it — the submission, the Slack-free email, the settlement — would
     * say the driver did it. One check, in one place, covering every route rather than
     * each one remembering.
     */
    if (impersonatedBy && method !== 'GET') {
      return reply(403, {
        error: 'You are viewing this driver app, not signed in as the driver. Changes have to be made from the staff pages.',
      })
    }

    if (method === 'GET' && path === '/me') {
      const program = driverProgramOf({ ...driver, payGroup: setting.payGroup })
      console.log('[driver-app-api] me', { driverId: driver.id, driverName: driver.name, program })
      return reply(200, {
        driverId: driver.id,
        name: driver.name,
        // Roy and Lee carry '' on the Driver row and their real address on the pay
        // setting, and '' is not nullish — a ?? chain leaves their account screen blank.
        email: driver.email || setting.email || '',
        payGroup: setting.payGroup ?? 'AMAZON',
        // Which page this driver gets: a settlement, or paperwork with no money on it.
        // The app routes on this rather than on payGroup — see src/lib/driverProgram.ts.
        program,
        active: driver.active !== false,
        // null for a driver with no truck assigned; the app simply omits the line.
        pm: await pmForDriver(driver),
        // The truck they are in — what the ELD fix, the PM line and dispatch all key on.
        truck: await truckForDriver(driver),
        // The work phone riding in that truck (Step AK), display-only. null when there is none.
        workPhone: await workPhoneForDriver(driver),
        // The trailer they said they started the day with, if asked.
        trailer: await trailerForDriver(driver),
        // Said they started the day bobtailing; a trailer on file always wins over a stale flag.
        bobtail: driver.bobtail === true && !(driver.assignedTrailerId ?? '').trim(),
        // The number to call or text dispatch, pinned to the top of the app.
        dispatchPhone: await dispatchPhone(),
        // Their own dispatcher's name and number, when one is on file — shown above it.
        dispatcher: await dispatcherFor(driver),
        // Whether the Hours tab shows: Ivan's own fleet, or a staff override on the file.
        timeClock: timeClockFor({ fleetGroup: driver.fleetGroup, driverType: driver.driverType, payGroup: setting.payGroup, ivanApp: driver.ivanApp, timeClock: driver.timeClock }),
        // Must say which trailer they used when leaving a pickup (Ivan local, not box trucks).
        trailerRequired: trailerRequiredOnPickup({ ...driver, payGroup: setting.payGroup }),
        // Ivan's own local fleet: the app opens on tomorrow's sheet from 8 PM for them.
        ivanLocal: trailerRequiredOnPickup({ ...driver, payGroup: setting.payGroup }),
      })
    }

    /*
     * The maintenance tasks on the driver's truck — what they reported and what the shop
     * has open on that unit — so a driver can see their report was received and whether
     * it is done. Same rows the office's Maintenance page shows for the unit.
     */
    if (method === 'GET' && path === '/maintenance-tasks') {
      if (!MAINTENANCE_TASK_TABLE) return reply(503, { error: 'Maintenance is not configured' })
      const truck = await truckForDriver(driver)
      if (!truck) return reply(200, { truck: null, tasks: [] })
      const rows = await scan<MaintenanceTaskRow>(MAINTENANCE_TASK_TABLE, 'equipmentId = :e', {}, { ':e': truck.id })
      const tasks = rows
        .map((t) => ({
          id: t.id, title: t.title, priority: t.priority ?? 'med', status: t.status ?? 'upcoming',
          notes: t.notes ?? null, dueDate: t.dueDate ?? null, completedDate: t.completedDate ?? null,
          createdAt: t.createdAt, reportedByMe: (t.notes ?? '').includes(`[driver:${driver.id}]`),
        }))
        .sort((a, b) => (a.status === b.status ? b.createdAt.localeCompare(a.createdAt) : a.status === 'upcoming' ? -1 : 1))
      return reply(200, { truck, tasks })
    }

    /*
     * A driver reports a problem with their truck. It becomes an ordinary maintenance task
     * on the unit — the same row the office creates from the Maintenance page — tagged in
     * its notes with who reported it, so the shop sees it where it already looks.
     */
    if (method === 'POST' && path === '/maintenance-tasks') {
      if (!MAINTENANCE_TASK_TABLE) return reply(503, { error: 'Maintenance is not configured' })
      const body = JSON.parse(event.body || '{}') as { title?: string; notes?: string; priority?: string; truckId?: string }
      const title = (body.title ?? '').trim().slice(0, 200)
      if (!title) return reply(400, { error: 'say what the problem is' })
      const priority = body.priority === 'high' || body.priority === 'low' ? body.priority : 'med'
      let truck: { id: string; unitNumber: string } | null = null
      if (body.truckId) {
        const picked = (await ddb.send(new GetCommand({ TableName: EQUIPMENT_TABLE, Key: { id: body.truckId.trim() } }))).Item as EquipmentRow | undefined
        if (picked && picked.active !== false) truck = { id: picked.id, unitNumber: String(picked.unitNumber ?? '').trim() }
      } else {
        truck = await truckForDriver(driver)
      }
      if (!truck) return reply(400, { error: 'Pick your truck first, so the shop knows which unit' })
      const now = nowIso()
      const details = (body.notes ?? '').trim().slice(0, 2000)
      const task = {
        __typename: 'MaintenanceTask',
        id: `task-${Date.now()}-${randomUUID().slice(0, 8)}`,
        equipmentId: truck.id,
        title,
        priority,
        status: 'upcoming',
        autoDot: false,
        notes: `Reported by ${driver.name} from the driver app on ${now.slice(0, 10)}.${details ? `\n${details}` : ''}\n[driver:${driver.id}]`,
        createdAt: now,
        updatedAt: now,
      }
      await ddb.send(new PutCommand({ TableName: MAINTENANCE_TASK_TABLE, Item: task, ConditionExpression: 'attribute_not_exists(id)' }))
      console.log('[driver-app-api] maintenance task reported', { driverId, truck: truck.unitNumber, title, priority })
      return reply(200, { task: { id: task.id, title, priority, status: 'upcoming', createdAt: now, truck: { id: truck.id, unitNumber: String(truck.unitNumber ?? '').trim() } } })
    }

    /*
     * The trucks a driver can pick from at the start of the day. Every active truck, who
     * is in it now, and whether it has a Motive gateway — the point of picking is that the
     * ELD logs land on the right name.
     */
    /* The trailers on file, for the pick-list a driver names as they leave a pickup. */
    if (method === 'GET' && path === '/trailers') {
      if (!EQUIPMENT_TABLE) return reply(503, { error: 'Trailers are not configured' })
      const trailers = await scan<EquipmentRow>(EQUIPMENT_TABLE, '#t = :trailer', { '#t': 'type' }, { ':trailer': 'trailer' })
      const list = trailers
        .filter((t) => t.active !== false && (t.unitNumber ?? '').trim())
        .map((t) => ({ id: t.id, unitNumber: String(t.unitNumber).trim(), nickname: (t as { nickname?: string | null }).nickname?.trim() || null }))
        .sort((a, b) => a.unitNumber.localeCompare(b.unitNumber, undefined, { numeric: true }))
      return reply(200, { trailers: list })
    }

    if (method === 'GET' && path === '/trucks') {
      if (!EQUIPMENT_TABLE) return reply(503, { error: 'Trucks are not configured' })
      const [trucks, roster] = await Promise.all([
        scan<EquipmentRow>(EQUIPMENT_TABLE, '#t = :truck', { '#t': 'type' }, { ':truck': 'truck' }),
        scan<DriverRow>(DRIVER_TABLE),
      ])
      const nameById = new Map(roster.map((d) => [d.id, d.name]))
      const list = trucks
        .filter((t) => t.active !== false && (t.unitNumber ?? '').trim())
        .map((t) => ({
          id: t.id,
          unitNumber: String(t.unitNumber).trim(),
          eld: (t.eldSource ?? '').toLowerCase() === 'motive' && !!(t.motiveVehicleNumber ?? '').trim(),
          holder: t.assignedDriverId ? (nameById.get(t.assignedDriverId) ?? null) : null,
          yours: t.assignedDriverId === driver.id,
        }))
        .sort((a, b) => a.unitNumber.localeCompare(b.unitNumber, undefined, { numeric: true }))
      return reply(200, { trucks: list })
    }

    /*
     * The driver says which truck they are in. One driver per truck and one truck per
     * driver, written on both sides — the same assignment the office makes from the fleet
     * page, so the dashboard, the PM line and the ELD match all read the same answer.
     */
    if (method === 'POST' && path === '/me/truck') {
      if (!EQUIPMENT_TABLE) return reply(503, { error: 'Trucks are not configured' })
      const body = JSON.parse(event.body || '{}') as { truckId?: string }
      const truckId = (body.truckId ?? '').trim()
      if (!truckId) return reply(400, { error: 'truckId is required' })
      const truck = (await ddb.send(new GetCommand({ TableName: EQUIPMENT_TABLE, Key: { id: truckId } }))).Item as EquipmentRow | undefined
      if (!truck || truck.type !== 'truck' || truck.active === false) return reply(404, { error: 'truck not found' })

      const now = nowIso()
      const roster = await scan<DriverRow>(DRIVER_TABLE)
      // Whoever had this truck gives it up; whatever else this driver had is released.
      const previousHolders = roster.filter((d) => d.assignedTruckId === truckId && d.id !== driver.id)
      const otherTrucks = (await scan<EquipmentRow>(EQUIPMENT_TABLE, 'assignedDriverId = :me', {}, { ':me': driver.id }))
        .filter((t) => t.id !== truckId)
      await Promise.all([
        ddb.send(new UpdateCommand({
          TableName: DRIVER_TABLE, Key: { id: driver.id },
          UpdateExpression: 'SET assignedTruckId = :t, updatedAt = :u',
          ExpressionAttributeValues: { ':t': truckId, ':u': now },
        })),
        ddb.send(new UpdateCommand({
          TableName: EQUIPMENT_TABLE, Key: { id: truckId },
          UpdateExpression: 'SET assignedDriverId = :d, updatedAt = :u',
          ExpressionAttributeValues: { ':d': driver.id, ':u': now },
        })),
        ...previousHolders.map((d) => ddb.send(new UpdateCommand({
          TableName: DRIVER_TABLE, Key: { id: d.id },
          UpdateExpression: 'SET assignedTruckId = :n, updatedAt = :u',
          ExpressionAttributeValues: { ':n': null, ':u': now },
        }))),
        ...otherTrucks.map((t) => ddb.send(new UpdateCommand({
          TableName: EQUIPMENT_TABLE, Key: { id: t.id },
          UpdateExpression: 'SET assignedDriverId = :n, updatedAt = :u',
          ExpressionAttributeValues: { ':n': null, ':u': now },
        }))),
      ])
      console.log('[driver-app-api] truck picked', {
        driverId: driver.id, driverName: driver.name, truckId, unitNumber: truck.unitNumber,
        released: { drivers: previousHolders.map((d) => d.name), trucks: otherTrucks.map((t) => t.unitNumber) },
      })
      return reply(200, { truck: { id: truck.id, unitNumber: String(truck.unitNumber ?? '').trim() } })
    }

    /*
     * The trailer the driver is hooked to, set any time (Ivan local drivers).
     * Written on the driver's file and the trailer's row, like the truck; null clears it
     * (bobtail). The trailer a LOAD rides on is still named as they leave each pickup.
     */
    if (method === 'POST' && path === '/me/trailer') {
      if (!EQUIPMENT_TABLE) return reply(503, { error: 'Trailers are not configured' })
      const body = JSON.parse(event.body || '{}') as { trailerId?: string | null }
      const trailerId = (body.trailerId ?? '').trim()
      const now = nowIso()
      let picked: EquipmentRow | undefined
      if (trailerId) {
        picked = (await ddb.send(new GetCommand({ TableName: EQUIPMENT_TABLE, Key: { id: trailerId } }))).Item as EquipmentRow | undefined
        if (!picked || picked.type !== 'trailer' || picked.active === false) return reply(404, { error: 'trailer not found' })
      }
      const [roster, mine] = await Promise.all([
        trailerId ? scan<DriverRow>(DRIVER_TABLE, 'assignedTrailerId = :t', {}, { ':t': trailerId }) : Promise.resolve([] as DriverRow[]),
        scan<EquipmentRow>(EQUIPMENT_TABLE, 'assignedDriverId = :me AND #t = :trailer', { '#t': 'type' }, { ':me': driver.id, ':trailer': 'trailer' }),
      ])
      const previousHolders = roster.filter((d) => d.id !== driver.id)
      const released = mine.filter((t) => t.id !== trailerId)
      await Promise.all([
        ddb.send(new UpdateCommand({ TableName: DRIVER_TABLE, Key: { id: driver.id }, UpdateExpression: 'SET assignedTrailerId = :t, bobtail = :b, updatedAt = :u', ExpressionAttributeValues: { ':t': trailerId || null, ':b': !trailerId, ':u': now } })),
        ...(trailerId ? [ddb.send(new UpdateCommand({ TableName: EQUIPMENT_TABLE, Key: { id: trailerId }, UpdateExpression: 'SET assignedDriverId = :d, updatedAt = :u', ExpressionAttributeValues: { ':d': driver.id, ':u': now } }))] : []),
        ...previousHolders.map((d) => ddb.send(new UpdateCommand({ TableName: DRIVER_TABLE, Key: { id: d.id }, UpdateExpression: 'SET assignedTrailerId = :n, updatedAt = :u', ExpressionAttributeValues: { ':n': null, ':u': now } }))),
        ...released.map((t) => ddb.send(new UpdateCommand({ TableName: EQUIPMENT_TABLE, Key: { id: t.id }, UpdateExpression: 'SET assignedDriverId = :n, updatedAt = :u', ExpressionAttributeValues: { ':n': null, ':u': now } }))),
      ])
      console.log('[driver-app-api] trailer picked', { driverId: driver.id, driverName: driver.name, trailerId: trailerId || null, unitNumber: picked?.unitNumber ?? null })
      return reply(200, { trailer: picked ? { id: picked.id, unitNumber: String(picked.unitNumber ?? '').trim() } : null })
    }

    /*
     * Ivan paperwork.
     *
     * Deliberately NOT folded into /settlement. That endpoint's job is to explain a
     * check, and every field on it is a pay field; bolting a "hide the money" flag onto it
     * would leave one `if` between an Ivan driver and the rate of every load they haul.
     * A separate endpoint whose payload has no money in it cannot make that mistake.
     */
    /*
     * This driver's own hours of service for one day, from Motive. Read-only.
     *
     * Ivan drivers only — owner operators do not get hours in their app, so the check is
     * the same driverProgramOf the rest of the app routes on rather than a second rule
     * that could drift from it.
     */
    if (method === 'GET' && path === '/motive/day') {
      if (driverProgramOf({ ...driver, payGroup: setting.payGroup }) !== 'PAPERWORK') {
        return reply(409, { error: 'Hours of service are an Ivan driver feature.' })
      }
      const date = (event.queryStringParameters?.date ?? '').trim()
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return reply(400, { error: 'date must be YYYY-MM-DD' })
      }
      const hos = await hosForDriver(driver, date)
      return hos.ok
        ? reply(200, { date, linked: true, day: hos.day })
        : reply(200, { date, linked: false, day: null, reason: hos.reason })
    }

    /*
     * The employee time clock. Ivan drivers only — owner operators are settled a percentage
     * and do not clock, so the gate is driverProgramOf again rather than a second rule.
     */
    if (path === '/timeclock' || path === '/timeclock/punch' || path === '/timeclock/pto' || path === '/time-off') {
      if (driverProgramOf({ ...driver, payGroup: setting.payGroup }) !== 'PAPERWORK') {
        return reply(409, { error: 'The time clock is an Ivan driver feature.' })
      }
      // Box-truck drivers and anyone whose file switches it off have no clock, whatever
      // bundle their phone is running.
      if (!timeClockFor({ fleetGroup: driver.fleetGroup, driverType: driver.driverType, payGroup: setting.payGroup, ivanApp: driver.ivanApp, timeClock: driver.timeClock })) {
        return reply(409, { error: 'The time clock is switched off for this driver.' })
      }
      if (!TIME_CLOCK_TABLE) return reply(503, { error: 'Time clock is not configured' })

      const rows = await timeClockRowsFor(driverId)

      /*
       * Time off the driver asks for, in hours, and where each ask stands. PTO is a request
       * like the rest: nothing reaches the clock until the office approves it.
       */
      if (path === '/time-off') {
        if (!DRIVER_AVAILABILITY_TABLE) return reply(503, { error: 'Time off is not configured' })
        const today = chicagoToday()
        const year = yearOf(today)
        const mine = await availabilityRowsFor(driverId)
        if (method === 'GET') {
          return reply(200, {
            requests: mine.map(timeOffView),
            ptoEligible: driver.ptoEligible === true,
            // Days of PTO on the clock this calendar year: one row is one day.
            ptoUsed: { year, days: ptoDaysUsed(rows, year) + carriedOverDays(driver.ptoAdjustment, year) },
            ...ptoRemainingFor(driver, year, ptoDaysUsed(rows, year)),
          })
        }
        if (method !== 'POST') return reply(405, { error: 'method not allowed' })
        const checked = validateTimeOffRequest(parseBody(event) as Record<string, unknown>, today, driver.ptoEligible === true)
        if (!checked.ok) return reply(400, { error: checked.error })
        const want = checked.value
        const clash = overlappingRequest(mine, want.startDate, want.endDate)
        if (clash) {
          return reply(409, { error: `You already have time off ${statusOf(clash) === 'PENDING' ? 'requested' : 'approved'} for ${describeRange(clash.startDate, clash.endDate)}.` })
        }
        if (want.type === 'PTO' && ptoRowOn(rows, want.startDate)) {
          return reply(409, { error: `You already have a PTO day on ${describeRange(want.startDate, want.startDate)}.` })
        }
        const now = new Date().toISOString()
        const item = {
          id: randomUUID(), __typename: 'DriverAvailability', driverId, type: want.type, startDate: want.startDate, endDate: want.endDate,
          hours: want.hours, ...(want.note ? { note: want.note } : {}), status: 'PENDING', source: 'DRIVER',
          createdBy: driver.name, createdAt: now, updatedAt: now,
        }
        await ddb.send(new PutCommand({ TableName: DRIVER_AVAILABILITY_TABLE, Item: item }))
        // The office sees the ask in the driver's Dispatch thread as well as on /time-off.
        await postDriverStatus(driver, `Asked for ${want.type === 'PTO' ? 'PTO' : 'time off'} ${describeRange(want.startDate, want.endDate)} · ${want.hours}h`, now)
        // And a ping to the office channel with Ruben tagged. Best effort: the request is already saved.
        await pingTimeOffRequest({ driverName: driver.name, type: want.type, startDate: want.startDate, endDate: want.endDate, hours: want.hours, note: want.note })
        return reply(200, { ok: true, request: timeOffView(item as unknown as AvailabilityRow) })
      }

      if (method === 'GET' && path === '/timeclock') {
        const weekParam = (event.queryStringParameters?.week ?? '').trim()
        const today = chicagoToday()
        const weekStart = weekParam ? weekStartOf(weekParam) : weekStartOf(today)
        const open = openShiftIn(rows)
        return reply(200, {
          today,
          week: summarizeWeek(weekStart, rows),
          // The pay period's overnight runs and what they earned — the one place money
          // reaches an Ivan driver. Gross: nothing is deducted from it.
          overnight: await overnightForWeek(driverId, weekStart),
          // Newest first, so the app's week picker needs no sorting of its own.
          weeks: recentWeekStarts(today, 12),
          openShift: open,
          // Offered at clock-in when no truck is on their file (someone else took it, or it was cleared).
          lastTruck: (driver.assignedTruckId ?? '').trim() ? null : await lastClockedTruck(rows),
          // Only drivers marked PTO eligible on their file; the app hides the button for everyone else.
          ptoEligible: driver.ptoEligible === true,
          // PTO days used this calendar year, so the Hours tab can show it beside the week.
          ptoUsed: { year: yearOf(today), days: ptoDaysUsed(rows, yearOf(today)) + carriedOverDays(driver.ptoAdjustment, yearOf(today)) },
          ...ptoRemainingFor(driver, yearOf(today), ptoDaysUsed(rows, yearOf(today))),
          /*
           * An admin viewing a driver's app must never punch their clock, so the punch
           * route refuses outright. Saying so here lets the app disable the button rather
           * than letting staff press it and meet a 403 — the refusal is the right behaviour
           * either way, but a disabled button explains itself and an error does not.
           */
          readOnly: Boolean(impersonatedBy),
        })
      }

      /*
       * A driver puts a PTO day on their own card. No approval step, so every rule that stops a day being paid
       * twice or beyond the balance is applied here. Writes the same pair as an approval: calendar row and clock row.
       */
      if (method === 'POST' && path === '/timeclock/pto') {
        if (impersonatedBy) return reply(403, { error: 'Read-only while viewing as a driver.' })
        if (!DRIVER_AVAILABILITY_TABLE) return reply(503, { error: 'Time off is not configured' })
        const date = String((parseBody(event) as { date?: unknown }).date ?? '').trim()
        const year = yearOf(date)
        const problem = selfPtoProblem({
          date, today: chicagoToday(), ptoEligible: driver.ptoEligible === true,
          daysLeft: ptoRemainingFor(driver, year, ptoDaysUsed(rows, year)).ptoRemaining?.days ?? null,
          clock: rows, requests: await availabilityRowsFor(driverId),
        })
        if (problem) return reply(409, { error: problem })
        const now = new Date().toISOString()
        const clockId = `pto-${driverId}-${date}`
        try {
          // One id per driver and day, so a double tap cannot pay the day twice.
          await ddb.send(new PutCommand({
            TableName: TIME_CLOCK_TABLE,
            Item: { ...ptoRowFor(driverId, date, driver.name, clockId, now), note: 'PTO added by driver', source: 'DRIVER' },
            ConditionExpression: 'attribute_not_exists(id)',
          }))
        } catch (err) {
          if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return reply(409, { error: `You already have a PTO day on ${describeRange(date, date)}.` })
          throw err
        }
        try {
          await ddb.send(new PutCommand({ TableName: DRIVER_AVAILABILITY_TABLE, Item: {
            id: randomUUID(), __typename: 'DriverAvailability', driverId, type: 'PTO', startDate: date, endDate: date, hours: PTO_HOURS,
            status: 'APPROVED', source: 'DRIVER', createdBy: driver.name, createdAt: now, updatedAt: now,
          } }))
        } catch (err) {
          await ddb.send(new DeleteCommand({ TableName: TIME_CLOCK_TABLE, Key: { id: clockId } }))
            .catch((e2) => console.error('[driver-app-api] could not remove the orphan PTO clock row', { id: clockId, error: String(e2) }))
          throw err
        }
        await postDriverStatus(driver, `Added PTO ${describeRange(date, date)} · ${PTO_HOURS}h`, now)
        await postGlobal(`${driver.name} added PTO to their time card: ${describeRange(date, date)} · ${PTO_HOURS}h.`)
        console.log('[driver-app-api] driver PTO day', { driverId, date })
        return reply(200, { ok: true })
      }

      if (method === 'POST' && path === '/timeclock/punch') {
        if (impersonatedBy) {
          // An admin looking at a driver's app must never punch their clock for them.
          return reply(403, { error: 'Read-only while viewing as a driver.' })
        }
        const body = parseBody(event) as Record<string, unknown>
        const action = String(body.action ?? '')
        const nowIso = new Date().toISOString()

        if (action === 'IN') {
          const already = openShiftIn(rows)
          // Idempotent rather than an error: a double tap should not be a failure screen.
          if (already) return reply(200, { ok: true, openShift: already, alreadyOpen: true })
          const clockInOdometer = await truckOdometerForDriver(driver)
          const item: TimeClockRow = {
            id: randomUUID(),
            driverId,
            workDate: chicagoToday(),
            kind: 'WORK',
            clockInAt: nowIso,
            clockOutAt: null,
            minutes: null,
            source: 'DRIVER',
            // The yard reading that opens the day's loaded-vs-empty chain.
            truckId: (driver.assignedTruckId ?? '').trim() || null,
            clockInOdometer,
          }
          await ddb.send(new PutCommand({ TableName: TIME_CLOCK_TABLE, Item: {
            ...item, __typename: 'TimeClockEntry', createdAt: nowIso, updatedAt: nowIso,
          } }))
          await postDriverStatus(driver, 'Clocked in', nowIso)
          return reply(200, { ok: true, openShift: item })
        }

        if (action === 'OUT') {
          const open = openShiftIn(rows)
          if (!open) return reply(200, { ok: true, openShift: null, alreadyClosed: true })
          const clockOutOdometer = await truckOdometerForDriver(driver)
          const closed = { ...open, clockOutAt: nowIso, clockOutOdometer }
          await ddb.send(new UpdateCommand({
            TableName: TIME_CLOCK_TABLE,
            Key: { id: open.id },
            UpdateExpression: `SET clockOutAt = :o, #m = :m, updatedAt = :u${clockOutOdometer != null ? ', clockOutOdometer = :odo' : ''}`,
            ExpressionAttributeNames: { '#m': 'minutes' },
            ExpressionAttributeValues: {
              ':o': nowIso,
              // Totalled on close, so the figure is fixed at the moment it was earned.
              ':m': rowMinutes(closed),
              ':u': nowIso,
              // The yard reading that closes the day's loaded-vs-empty chain.
              ...(clockOutOdometer != null ? { ':odo': clockOutOdometer } : {}),
            },
          }))
          await postDriverStatus(driver, 'Clocked out', nowIso)
          return reply(200, { ok: true, openShift: null, minutes: rowMinutes(closed) })
        }

        // PTO is not a punch: it is a request the office approves (POST /time-off). Holiday pay is the
        // company's to add; an older app still showing the button is told so.
        if (action === 'HOLIDAY') return reply(403, { error: 'Paid holidays are added to your card by the company.' })

        return reply(400, { error: 'action must be IN or OUT' })
      }
    }

    if (method === 'GET' && (path === '/paperwork' || path === '/paperwork/weeks')) {
      const weekParam = event.queryStringParameters?.week ?? ''
      const weekStart = weekParam ? weekStartOfISO(weekParam) : weekStartOfISO(new Date().toISOString().slice(0, 10))

      // Scanned on the delivery window, then narrowed in code: a driver's assignment lives
      // inside the stops array, which a DynamoDB filter cannot reach into.
      const windowStart = path === '/paperwork/weeks' ? PAPERWORK_HISTORY_START : weekStart
      /*
       * Never past today. A driver cannot have paperwork for a load they have not
       * delivered, so asking for it is noise — and on the week list it would count loads
       * against them that are not yet theirs to answer for.
       */
      const windowEndEx = path === '/paperwork/weeks'
        ? deliveredWindowEnd(weekStartOfISO(new Date().toISOString().slice(0, 10)), new Date())
        : deliveredWindowEnd(weekStart, new Date())

      /*
       * The week view also takes a load by its PICKUP: a run that loads today and delivers
       * tomorrow is today's work — its pickup is on the day sheet and may sit in
       * detention — even though its delivery is still ahead. The history list stays on
       * deliveries, which is what a past week is made of.
       */
      const byDelivery = await scan<PaperworkLoadLike>(
        LOAD_TABLE_NAME,
        'deliveryAppt >= :start AND deliveryAppt < :endEx',
        {},
        { ':start': windowStart, ':endEx': windowEndEx },
      )
      const byPickup = path === '/paperwork/weeks'
        ? []
        : await scan<PaperworkLoadLike>(
            LOAD_TABLE_NAME,
            'pickupAppt >= :start AND pickupAppt < :endEx',
            {},
            { ':start': windowStart, ':endEx': windowEndEx },
          )
      const seen = new Set<string>()
      const candidates = [...byDelivery, ...byPickup].filter((l) => !seen.has(l.id) && seen.add(l.id))
      const mine = candidates.filter((l) => driverIsOnPaperworkLoad(l, driverId))

      // POD pages and recorded times for exactly these loads.
      const [docs, subs, times] = await Promise.all([
        scan<PodDocRow & { submissionId?: string | null }>(DRIVER_SUBMISSION_DOC_TABLE, 'driverId = :did', {}, { ':did': driverId }),
        scan<{ id: string; loadId?: string | null; referenceNumber?: string | null }>(DRIVER_SUBMISSION_TABLE, 'driverId = :did', {}, { ':did': driverId }),
        DRIVER_LOAD_TIME_TABLE
          ? scan<LoadTimeRow>(DRIVER_LOAD_TIME_TABLE, 'driverId = :did', {}, { ':did': driverId })
          : Promise.resolve([] as LoadTimeRow[]),
      ])

      // A doc knows its submission; the submission knows the load. Join once.
      const subById = new Map(subs.map((x) => [x.id, x]))
      const docsForLoad = (load: PaperworkLoadLike): PodDocRow[] => podDocsForLoad(docs, subById, load)

      const built = mine
        .map((l) => buildPaperworkLoad(l, docsForLoad(l), times.filter((t) => t.loadId === l.id), driverId))
        .sort((a, b) => String(a.deliveryAppt ?? '').localeCompare(String(b.deliveryAppt ?? '')))

      /*
       * A stop booked from the directory often carries only the facility name; the street
       * lives on the Location record. The driver needs the street, so fill it from there.
       */
      if (path === '/paperwork' && LOCATION_TABLE_NAME) {
        type LocRow = { street?: string | null; city?: string | null; state?: string | null; zip?: string | null; hours?: string | null; dockNotes?: string | null; notes?: string | null; driverNotes?: unknown }
        const cache = new Map<string, LocRow | null>()
        for (const l of built) {
          const raw = mine.find((x) => x.id === l.id)
          const rawStops = raw ? (getStops(raw as unknown as Load) as Stop[]) : []
          for (const st of l.stops) {
            const locationId = rawStops.find((s) => s.id === st.id)?.locationId
            if (!locationId) continue
            if (!cache.has(locationId)) {
              try {
                cache.set(locationId, ((await ddb.send(new GetCommand({ TableName: LOCATION_TABLE_NAME, Key: { id: locationId } }))).Item ?? null) as LocRow | null)
              } catch { cache.set(locationId, null) }
            }
            const loc = cache.get(locationId)
            if (!loc) continue
            if (!st.street) {
              st.street = loc.street?.trim() || null
              st.city = st.city ?? (loc.city?.trim() || null)
              st.state = st.state ?? (loc.state?.trim() || null)
              st.zip = st.zip ?? (loc.zip?.trim() || null)
            }
            // Hours, dock notes and what other drivers said — the reason the place is on file.
            const rawNotes = typeof loc.driverNotes === 'string' ? JSON.parse(loc.driverNotes) : loc.driverNotes
            st.location = {
              id: locationId,
              hours: loc.hours?.trim() || null,
              dockNotes: loc.dockNotes?.trim() || null,
              notes: loc.notes?.trim() || null,
              driverNotes: Array.isArray(rawNotes)
                ? (rawNotes as Array<{ at?: string; driverId?: string; by?: string; text?: string }>)
                    .filter((n) => n && typeof n.text === 'string')
                    // `mine` lets the app offer edit/remove on the driver's own comments only.
                    .map((n) => ({ at: String(n.at ?? ''), by: String(n.by ?? ''), text: String(n.text), mine: n.driverId === driverId }))
                : [],
            }
          }
        }
      }

      /*
       * A Motive-based ETA is re-run from the truck's latest fix on every read, so the
       * number the driver (and dispatch) sees tracks the truck rather than the moment the
       * pickup was departed. Only while rolling: once arrived, the ETA is history.
       */
      if (path === '/paperwork') {
        const fix = await truckFixForDriver(driver)
        if (fix) {
          for (const l of built) {
            for (const st of l.stops) {
              if (st.etaBasis !== 'motive' || st.arrivedAt || st.departedAt || !st.yours) continue
              const raw = mine.find((x) => x.id === l.id)
              const dest = raw ? await stopCoords((getStops(raw as unknown as Load) as Stop[]).find((s) => s.id === st.id)) : null
              if (dest) st.etaAt = estimateEta(fix, dest, nowIso())
            }
          }
        }
      }

      if (path === '/paperwork/weeks') {
        // One row per week that has work in it, plus the week in progress, newest first.
        const byWeek = new Map<string, typeof built>()
        for (const l of built) {
          const wk = weekStartOfISO(String(l.deliveryAppt ?? '').slice(0, 10))
          if (!wk) continue
          byWeek.set(wk, [...(byWeek.get(wk) ?? []), l])
        }
        const current = weekStartOfISO(new Date().toISOString().slice(0, 10))
        if (!byWeek.has(current)) byWeek.set(current, [])
        const weeks = [...byWeek.entries()]
          .map(([wk, loads]) => ({ weekStart: wk, ...summarize(loads) }))
          .sort((a, b) => (a.weekStart < b.weekStart ? 1 : -1))
        return reply(200, { weeks })
      }

      // The POD counts are owed only on loads that have delivered; a load taken by its
      // pickup today still has its delivery ahead and cannot be missing a POD yet.
      const delivered = built.filter((l) => String(l.deliveryAppt ?? '').slice(0, 10) < windowEndEx)
      return reply(200, {
        weekStart,
        // Chicago, like the appointments: a driver at 11pm is still on today's sheet.
        today: chicagoDateStr(new Date()),
        loads: built,
        ...summarize(delivered),
        loadCount: built.length,
      })
    }

    /*
     * The driver reports a facility event — on site, or departed — at one of their stops.
     * Stamped on the load's stop itself, which is what the loads board derives the
     * lifecycle from, so dispatch sees the load move the moment the driver taps.
     */
    if (method === 'POST' && path === '/paperwork/stop-event') {
      const body = JSON.parse(event.body || '{}') as { loadId?: string; stopId?: string; event?: string; trailer?: string }
      const loadId = (body.loadId ?? '').trim()
      const stopId = (body.stopId ?? '').trim()
      const ev = (body.event ?? '').trim().toUpperCase()
      const trailer = (body.trailer ?? '').trim().slice(0, 20)
      if (!loadId) return reply(400, { error: 'loadId is required' })
      if (!stopId) return reply(400, { error: 'stopId is required' })
      if (ev !== 'ARRIVED' && ev !== 'DEPARTED') return reply(400, { error: 'event must be ARRIVED or DEPARTED' })

      const found = await ddb.send(new GetCommand({ TableName: LOAD_TABLE_NAME, Key: { id: loadId } }))
      const load = found.Item as (PaperworkLoadLike & { updatedAt?: string }) | undefined
      if (!load || !driverIsOnPaperworkLoad(load, driverId)) {
        return reply(404, { error: 'load not found' })
      }
      const stops = getStops(load as unknown as Load) as Stop[]
      const stop = stops.find((s) => s.id === stopId)
      if (!stop) return reply(404, { error: 'stop not found on this load' })
      // A delivery is delivered when the POD is on file (see deliveriesClosedByPod); the
      // app sends the driver to the scanner instead, so this is the backstop for a stale bundle.
      if (ev === 'DEPARTED' && stop.type === 'delivery' && !(await driverHasPodFor(driverId, load))) {
        return reply(409, { error: 'Send the POD first — the delivery is marked delivered once the POD is on file.', needsPod: true })
      }
      // Leaving a pickup: Ivan's local drivers must say which trailer carries the load.
      const leavingPickup = ev === 'DEPARTED' && stop.type === 'pickup'
      // The driver row alone decides here (fleet / ivanApp); the app, which also knows the pay
      // group, asks first, so this is the backstop for a stale bundle, not the whole rule.
      if (leavingPickup && !trailer && trailerRequiredOnPickup(driver)) {
        return reply(400, { error: 'Which trailer did you use? Enter the trailer number.' })
      }

      const now = nowIso()
      // Odometer at the tap: the mile marker loaded-vs-empty miles are measured from.
      const odometer = await truckOdometerForDriver(driver)
      let next = applyStopEvent(stops, stopId, ev as StopEvent, now, odometer, (driver.assignedTruckId ?? '').trim() || null)
      let eta: { stopId: string; etaAt: string; basis: 'motive' | 'appt' } | null = null

      // Leaving the pickup is when the delivery ETA becomes worth stating.
      if (ev === 'DEPARTED' && stop.type === 'pickup') {
        const plan = planDeliveryEta(load as unknown as Load, next, stop, driverId, now)
        if (plan.kind === 'motive') {
          const [fix, dest] = await Promise.all([truckFixForDriver(driver), stopCoords(plan.stop)])
          // No fix or no coordinates: fall back to the appointment rather than say nothing.
          const etaAt = fix && dest ? estimateEta(fix, dest, now) : plan.stop.appt
          if (etaAt) eta = { stopId: plan.stop.id, etaAt, basis: fix && dest ? 'motive' : 'appt' }
        } else if (plan.kind === 'appt' && plan.stop.appt) {
          eta = { stopId: plan.stop.id, etaAt: plan.stop.appt, basis: 'appt' }
        }
        if (eta) next = withEta(next, eta.stopId, eta.etaAt, eta.basis, now)
      }

      // Only `stops` and the audit fields change; the condition keeps a concurrent staff
      // edit from being overwritten with a stale copy.
      const setTrailer = leavingPickup && trailer
      await ddb.send(new UpdateCommand({
        TableName: LOAD_TABLE_NAME,
        Key: { id: loadId },
        UpdateExpression: `SET stops = :stops, updatedAt = :now, updatedBy = :by${setTrailer ? ', trailerNumber = :trailer' : ''}`,
        ConditionExpression: load.updatedAt ? 'updatedAt = :prev' : 'attribute_not_exists(updatedAt)',
        ExpressionAttributeValues: {
          ':stops': next, ':now': now, ':by': driver.email ?? driverId,
          ...(setTrailer ? { ':trailer': trailer } : {}),
          ...(load.updatedAt ? { ':prev': load.updatedAt } : {}),
        },
      }))
      console.log('[driver-app-api] stop event', { driverId, loadId, stopId, event: ev, eta, odometer })
      {
        const delivery = stop.type === 'delivery'
        const label = ev === 'ARRIVED' ? (delivery ? 'On site at delivery' : 'On site at pickup') : (delivery ? 'Delivered' : 'Departed pickup')
        const place = [stop.name?.trim(), stop.city?.trim()].filter(Boolean).join(', ')
        const pro = (load as { aljexId?: string | null }).aljexId?.trim()
        const etaText = eta ? ` · ETA ${new Date(eta.etaAt).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' })} at delivery` : ''
        const trailerText = setTrailer ? ` · trailer ${trailer}` : ''
        await postDriverStatus(driver, `${label}${place ? ` · ${place}` : ''}${pro ? ` · PRO ${pro}` : ''}${trailerText}${etaText}`, now)
      }
      return reply(200, { ok: true, loadId, stopId, event: ev, at: now, eta })
    }

    /*
     * End of day: where did the paperwork from a pickup go? Passenger seat of a truck, the
     * shed, or the trailer. Written on the load for the office and the next driver, and
     * noted in the driver's Dispatch conversation.
     */
    if (method === 'POST' && path === '/paperwork/paperwork-location') {
      const body = JSON.parse(event.body || '{}') as { loadId?: string; kind?: string; unit?: string; confirm?: string }
      const loadId = (body.loadId ?? '').trim()
      if (!loadId) return reply(400, { error: 'loadId is required' })
      const confirm = (body.confirm ?? '').toUpperCase()
      const where = confirm ? null : normalizePaperworkLocation(body)
      if (!confirm && !where) return reply(400, { error: 'Say where it is: the passenger seat of a truck (with the unit), the shed, or a trailer (with its number)' })
      if (confirm && confirm !== 'HAVE' && confirm !== 'MISSING') return reply(400, { error: "confirm must be 'HAVE' or 'MISSING'" })
      const found = await ddb.send(new GetCommand({ TableName: LOAD_TABLE_NAME, Key: { id: loadId } }))
      const load = found.Item as (PaperworkLoadLike & { updatedAt?: string }) | undefined
      if (!load || !driverIsOnPaperworkLoad(load, driverId)) return reply(404, { error: 'load not found' })
      const now = nowIso()
      const pro = (load as { aljexId?: string | null }).aljexId?.trim()
      if (confirm) {
        // Start of day: the delivering driver says whether the paperwork is in hand.
        const existing = parsePaperworkLocation(load.paperworkLocation) ?? { kind: 'UNKNOWN' as const, unit: null, at: now, byDriverId: null, byName: null }
        const value: PaperworkLocation = confirm === 'HAVE'
          ? { ...existing, inHandAt: now, inHandBy: driver.name, missingAt: null, missingBy: null }
          : { ...existing, missingAt: now, missingBy: driver.name }
        await ddb.send(new UpdateCommand({
          TableName: LOAD_TABLE_NAME,
          Key: { id: loadId },
          UpdateExpression: 'SET paperworkLocation = :v, updatedAt = :now, updatedBy = :by',
          ExpressionAttributeValues: { ':v': value, ':now': now, ':by': driver.email ?? driverId },
        }))
        await postDriverStatus(driver, confirm === 'HAVE'
          ? `Has the paperwork${pro ? ` for PRO ${pro}` : ''}`
          : `⚠️ Can't find the paperwork${pro ? ` for PRO ${pro}` : ''}${existing.kind !== 'UNKNOWN' ? ` (was: ${paperworkLocationLabel(existing).toLowerCase()})` : ''}`, now)
        return reply(200, { ok: true, loadId, paperworkLocation: value })
      }
      const value: PaperworkLocation = { ...where!, at: now, byDriverId: driverId, byName: driver.name }
      await ddb.send(new UpdateCommand({
        TableName: LOAD_TABLE_NAME,
        Key: { id: loadId },
        UpdateExpression: 'SET paperworkLocation = :v, updatedAt = :now, updatedBy = :by',
        ExpressionAttributeValues: { ':v': value, ':now': now, ':by': driver.email ?? driverId },
      }))
      await postDriverStatus(driver, `Paperwork${pro ? ` for PRO ${pro}` : ''}: ${paperworkLocationLabel(value)}`, now)
      return reply(200, { ok: true, loadId, paperworkLocation: value })
    }

    /*
     * The driver drags their loads into the order they are really running them. Writes
     * Load.sortOrder, the same field the calendar and the dispatch driver panel read, so the
     * office sees the new order at once.
     *
     * sortOrder is one number line shared by every driver on a day, so only the values the
     * named loads already hold are re-dealt among them (see reorderedSortValues): another
     * driver's loads never move. Every load must be this driver's with a stop of theirs on
     * the date; one that is not fails the whole request and nothing is written.
     */
    if (method === 'POST' && path === '/paperwork/reorder') {
      const body = JSON.parse(event.body || '{}') as { date?: string; loadIds?: unknown }
      const date = (body.date ?? '').trim()
      const ids = Array.isArray(body.loadIds) ? body.loadIds.map((x) => String(x ?? '').trim()) : []
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return reply(400, { error: 'date is required (YYYY-MM-DD)' })
      if (ids.length < 2 || ids.length > 50 || ids.some((x) => !x) || new Set(ids).size !== ids.length) {
        return reply(400, { error: 'loadIds must be 2 to 50 different loads' })
      }
      const found = await Promise.all(ids.map((id) => ddb.send(new GetCommand({ TableName: LOAD_TABLE_NAME, Key: { id } }))))
      const loads = found.map((f) => f.Item as (PaperworkLoadLike & { id: string; daySlot?: number | null }) | undefined)
      const notMine = loads.some((l) => {
        if (!l || !driverIsOnPaperworkLoad(l, driverId)) return true
        const stops = getStops(l as unknown as Load) as Stop[]
        return !stops.some((s) => s.appt && chicagoDateStr(s.appt) === date && stopOwner(l, stops, s) === driverId)
      })
      if (notMine) return reply(404, { error: 'one of those loads is not on your sheet for that day' })
      const ordered = loads as Array<PaperworkLoadLike & { id: string; daySlot?: number | null }>
      const values = reorderedSortValues(ordered)
      // The planner stacks a driver's loads by slot badge when they carry one, so when every
      // load here has its own slot the slots are re-dealt the same way; otherwise untouched.
      const slotted = ordered.every((l) => typeof l.daySlot === 'number')
        && new Set(ordered.map((l) => l.daySlot)).size === ordered.length
      const slotPool = slotted ? ordered.map((l) => l.daySlot as number).sort((a, b) => a - b) : []
      const slots = slotted ? new Map(ordered.map((l, i) => [l.id, slotPool[i]])) : null
      const now = nowIso()
      await Promise.all(ordered.map((l) => ddb.send(new UpdateCommand({
        TableName: LOAD_TABLE_NAME,
        Key: { id: l.id },
        UpdateExpression: slots ? 'SET sortOrder = :s, daySlot = :d, updatedAt = :u' : 'SET sortOrder = :s, updatedAt = :u',
        ExpressionAttributeValues: slots ? { ':s': values.get(l.id), ':d': slots.get(l.id), ':u': now } : { ':s': values.get(l.id), ':u': now },
      }))))
      if (AUDIT_LOG_TABLE) {
        await Promise.all(ordered.filter((l) => values.get(l.id) !== l.sortOrder).map((l) => ddb.send(new PutCommand({
          TableName: AUDIT_LOG_TABLE,
          Item: {
            id: randomUUID(), __typename: 'AuditLog', entityType: 'Load', entityId: l.id, action: 'update',
            user: driver.name,
            changes: JSON.stringify({ sortOrder: { from: l.sortOrder ?? null, to: values.get(l.id) }, note: { from: null, to: `Reordered by driver ${driver.name}` } }),
            createdAt: now, updatedAt: now,
          },
        })).catch((err) => console.error('[driver-app-api] reorder audit failed', { loadId: l.id, error: err instanceof Error ? err.message : String(err) }))))
      }
      console.log('[driver-app-api] loads reordered', { driverId, driverName: driver.name, date, count: ordered.length })
      return reply(200, { ok: true, order: ordered.map((l) => ({ loadId: l.id, sortOrder: values.get(l.id) as number })) })
    }

    /*
     * A driver leaves a note about a place — the gate code, which dock, who to ask for.
     * Appended to the directory record so the next driver sent there reads it, and the
     * office sees it on the location. Only for a stop on a load this driver is on.
     *
     * Many stops carry no directory Location. A note on one of those makes the Location from
     * the stop's name and address (reusing the record already at that address), links the
     * stop to it, and then saves the note — so every stop can take notes and the office
     * finds them in the directory. The request names the stop; `locationId` alone (an older
     * app build) still works for a stop that already has one.
     */
    if (method === 'POST' && path === '/paperwork/location-note') {
      if (!LOCATION_TABLE_NAME) return reply(503, { error: 'The directory is not configured' })
      const body = JSON.parse(event.body || '{}') as { loadId?: string; locationId?: string; stopId?: string; text?: string }
      const loadId = (body.loadId ?? '').trim()
      const stopId = (body.stopId ?? '').trim()
      let locationId = (body.locationId ?? '').trim()
      const text = (body.text ?? '').trim().slice(0, 1000)
      if (!loadId) return reply(400, { error: 'loadId is required' })
      if (!locationId && !stopId) return reply(400, { error: 'stopId is required' })
      if (!text) return reply(400, { error: 'say something first' })
      const found = await ddb.send(new GetCommand({ TableName: LOAD_TABLE_NAME, Key: { id: loadId } }))
      const load = found.Item as (PaperworkLoadLike & { updatedAt?: string }) | undefined
      if (!load || !driverIsOnPaperworkLoad(load, driverId)) return reply(404, { error: 'load not found' })
      const stops = getStops(load as unknown as Load) as Stop[]
      const stop = stopId ? stops.find((s) => s.id === stopId) : stops.find((s) => s.locationId === locationId)
      if (!stop) return reply(404, { error: stopId ? 'stop not found' : 'that place is not a stop on this load' })
      if (!locationId) locationId = (stop.locationId ?? '').trim()
      if (locationId && stop.locationId !== locationId) return reply(404, { error: 'that place is not a stop on this load' })

      if (!locationId) {
        const existing = await scan<LocationLike>(LOCATION_TABLE_NAME)
        let place = matchLocation(stop, existing)
        if (!place) {
          const item = newLocationItem(stop, randomUUID(), nowIso(), driver.email ?? driver.name)
          if (!item) return reply(400, { error: 'this stop has no name or address to save a place for' })
          await ddb.send(new PutCommand({ TableName: LOCATION_TABLE_NAME, Item: item, ConditionExpression: 'attribute_not_exists(id)' }))
          console.log('[driver-app-api] location created from stop', { driverId, loadId, stopId: stop.id, locationId: item.id })
          place = item as unknown as LocationLike
        }
        locationId = place.id
        // Link the stop; the condition keeps a concurrent staff edit from being overwritten.
        const now = nowIso()
        await ddb.send(new UpdateCommand({
          TableName: LOAD_TABLE_NAME,
          Key: { id: loadId },
          UpdateExpression: 'SET stops = :stops, updatedAt = :now, updatedBy = :by',
          ConditionExpression: load.updatedAt ? 'updatedAt = :prev' : 'attribute_not_exists(updatedAt)',
          ExpressionAttributeValues: {
            ':stops': stops.map((s) => (s.id === stop.id ? { ...s, locationId } : s)), ':now': now, ':by': driver.email ?? driverId,
            ...(load.updatedAt ? { ':prev': load.updatedAt } : {}),
          },
        }))
      }

      const note = { at: nowIso(), driverId, by: driver.name, text }
      await ddb.send(new UpdateCommand({
        TableName: LOCATION_TABLE_NAME,
        Key: { id: locationId },
        UpdateExpression: 'SET driverNotes = list_append(if_not_exists(driverNotes, :empty), :note), updatedAt = :u',
        ConditionExpression: 'attribute_exists(id)',
        ExpressionAttributeValues: { ':empty': [], ':note': [note], ':u': nowIso() },
      }))
      console.log('[driver-app-api] location note', { driverId, locationId, loadId })
      return reply(200, { ok: true, locationId, note: { at: note.at, by: note.by, text: note.text, mine: true } })
    }

    /* The driver fixes or removes a comment they left on a place (a note on the wrong stop). */
    if (method === 'POST' && path === '/paperwork/location-note-edit') {
      if (!LOCATION_TABLE_NAME) return reply(503, { error: 'The directory is not configured' })
      const body = JSON.parse(event.body || '{}') as { locationId?: string; at?: string; text?: string; remove?: unknown }
      const locationId = (body.locationId ?? '').trim()
      const at = (body.at ?? '').trim()
      const remove = body.remove === true
      const text = (body.text ?? '').trim().slice(0, 1000)
      if (!locationId) return reply(400, { error: 'locationId is required' })
      if (!at) return reply(400, { error: 'at is required' })
      if (!remove && !text) return reply(400, { error: 'say something first' })
      const found = await ddb.send(new GetCommand({ TableName: LOCATION_TABLE_NAME, Key: { id: locationId } }))
      if (!found.Item) return reply(404, { error: 'place not found' })
      const notes = parseDriverNotes((found.Item as { driverNotes?: unknown }).driverNotes)
      const i = ownNoteIndex(notes, driverId, at)
      if (i < 0) return reply(404, { error: 'that note is not yours, or is already gone' })
      const next = remove ? withoutNote(notes, i) : withNoteText(notes, i, text)
      await ddb.send(new UpdateCommand({
        TableName: LOCATION_TABLE_NAME,
        Key: { id: locationId },
        UpdateExpression: 'SET driverNotes = :n, updatedAt = :u',
        ConditionExpression: 'attribute_exists(id)',
        ExpressionAttributeValues: { ':n': next, ':u': nowIso() },
      }))
      console.log('[driver-app-api] location note ' + (remove ? 'removed' : 'edited'), { driverId, locationId, at })
      return reply(200, { ok: true, notes: next.map((n) => ({ at: String(n.at ?? ''), by: String(n.by ?? ''), text: String(n.text ?? ''), mine: n.driverId === driverId })) })
    }

    /* The driver flags (or clears) detention at one stop. */
    if (method === 'POST' && path === '/paperwork/detention') {
      if (!DRIVER_LOAD_TIME_TABLE) return reply(503, { error: 'Detention flags are not configured' })
      const body = JSON.parse(event.body || '{}') as { loadId?: string; stopId?: string; detention?: unknown }
      const loadId = (body.loadId ?? '').trim()
      const stopId = (body.stopId ?? '').trim()
      if (!loadId) return reply(400, { error: 'loadId is required' })
      if (!stopId) return reply(400, { error: 'stopId is required' })
      if (typeof body.detention !== 'boolean') return reply(400, { error: 'detention must be true or false' })

      /*
       * A driver may only flag a stop on a load they are actually on. Without this check
       * the loadId is caller-supplied and anyone's flag could be written onto anyone's load.
       */
      const found = await ddb.send(new GetCommand({ TableName: LOAD_TABLE_NAME, Key: { id: loadId } }))
      const load = found.Item as PaperworkLoadLike | undefined
      if (!load || !driverIsOnPaperworkLoad(load, driverId)) {
        return reply(404, { error: 'load not found' })
      }
      const stop = (getStops(load as unknown as Load) as Stop[]).find((s) => s.id === stopId)
      if (!stop) return reply(404, { error: 'stop not found on this load' })

      const id = `${driverId}#${loadId}#${stopId}`
      const now = nowIso()
      const existing = await ddb.send(new GetCommand({ TableName: DRIVER_LOAD_TIME_TABLE, Key: { id } }))
      await ddb.send(new PutCommand({
        TableName: DRIVER_LOAD_TIME_TABLE,
        Item: {
          id, loadId, driverId, stopId,
          leg: String(stop.type ?? '').toUpperCase(),
          detention: body.detention,
          createdAt: (existing.Item?.createdAt as string | undefined) ?? now,
          updatedAt: now,
          updatedBy: driver.email ?? driverId,
        },
      }))
      return reply(200, { ok: true, loadId, stopId, detention: body.detention })
    }

    /*
     * A driver on the paperwork program has no settlement, and must not be shown one.
     * Refused outright rather than computed: their synthesised pay setting carries 0%, and
     * a settlement built from it would render as a real $0.00 check.
     */
    if (driverProgramOf({ ...driver, payGroup: setting.payGroup }) === 'PAPERWORK'
        && (path === '/settlement' || path === '/settlement/weeks')) {
      return reply(409, { error: 'This driver has paperwork, not a settlement. Use /paperwork.' })
    }

    if (method === 'GET' && path === '/settlement/weeks') {
      const ownerOnly = setting.payGroup === 'OWNER_OPERATOR'
      const [amazonTrips, brokerageTrips, deductions, adjustments, fuel] = await Promise.all([
        ownerOnly ? Promise.resolve([] as RawAmazonTrip[])
          : scan<RawAmazonTrip>(AMAZON_TRIP_TABLE, 'driverId = :did', {}, { ':did': driverId }),
        loadOwnerOperatorRawTrips(driverId),
        scan<RawDeduction & { periodStart: string }>(PAY_DEDUCTION_TABLE, 'driverId = :did', {}, { ':did': driverId }),
        scan<RawCredit & { periodStart: string }>(PAY_CREDIT_TABLE, 'driverId = :did', {}, { ':did': driverId }),
        scan<RawFuelTransaction>(FUEL_TX_TABLE),
      ])
      // One week can carry both Relay trips and brokerage deliveries from Sep 27, and the
      // driver is owed every line of it — the office splits them across two statements
      // whose sum is this one check, because the weekly charges are counted once. Before
      // that date brokerage loads were not settled to the driver at all.
      const trips = [...amazonTrips, ...brokerageTrips.filter((t) => ownerOpCarriesWeeklyCharges(t.periodStart))]
      const weeks = listWeekStarts(trips, new Date(), ownerOnly || trips.length === 0 ? OWNER_OP_FIRST_PERIOD : undefined)
      // Which weeks the picker offers, and from how many trips. A driver who says "this
      // week is missing" is usually looking at the newest week this list returned.
      console.log('[driver-app-api] settlement weeks', {
        driverId,
        payGroup: setting.payGroup ?? null,
        amazonTrips: amazonTrips.length,
        brokerageTrips: brokerageTrips.length,
        newestWeek: weeks[0] ?? null,
        weekCount: weeks.length,
      })
      const out: { weekStart: string; gross: number; net: number; tripCount: number }[] = []
      // The week in progress is always offered, even with nothing in it yet, so the
      // app can open on it instead of on the last week that happened to have trips.
      const currentWeekStart = weekStartOfISO(new Date().toISOString().slice(0, 10))
      for (const start of weeks) {
        const weekTrips = trips.filter((t) => t.periodStart === start)
        if (start !== currentWeekStart && !weekTrips.length && !ownerOpCarriesWeeklyCharges(start)) continue
        const mine = adjustments.filter((c) => c.periodStart === start && creditCounts(c))
        const settlement = buildSettlement(start, weekTrips, setting,
          deductions.filter((d) => d.periodStart === start),
          mine.filter((c) => (c.kind ?? 'CREDIT') !== 'DEBIT'),
          mine.filter((c) => c.kind === 'DEBIT'), fuel)
        out.push({
          weekStart: start,
          gross: settlement.grossPay,
          net: settlement.checkAmount,
          tripCount: settlement.trips.length,
        })
      }
      return reply(200, { weeks: out })
    }

    if (method === 'GET' && path === '/settlement') {
      const rawWeek = event.queryStringParameters?.week ?? ''
      if (!rawWeek) return reply(400, { error: 'week required' })
      const weekStart = weekStartOfISO(rawWeek)
      const ownerOp = ownerOpCarriesWeeklyCharges(weekStart)
      if (setting.payGroup === 'OWNER_OPERATOR' && !ownerOp) {
        return reply(400, { error: 'week before owner-operator start' })
      }
      const [amazonWeekTrips, brokerageWeekTrips] = await Promise.all([
        setting.payGroup === 'OWNER_OPERATOR'
          ? Promise.resolve([] as RawAmazonTrip[])
          : scan<RawAmazonTrip>(
              AMAZON_TRIP_TABLE,
              'driverId = :did AND periodStart = :week',
              {},
              { ':did': driverId, ':week': weekStart },
            ),
        ownerOp ? loadOwnerOperatorTripsForWeek(driverId, weekStart) : Promise.resolve([] as RawAmazonTrip[]),
      ])
      const trips = await attachFactoringFields([...amazonWeekTrips, ...brokerageWeekTrips], driverId)
      /*
       * Logged on every settlement read, not only on failure.
       *
       * "My week is empty" was undiagnosable: a response with no trips is a success, so
       * nothing reached CloudWatch and there was no way to tell a driver looking at the
       * wrong week from a query that found nothing. These four counts separate those.
       */
      console.log('[driver-app-api] settlement', {
        driverId,
        weekStart,
        payGroup: setting.payGroup ?? null,
        ownerOpWeek: ownerOp,
        amazonTrips: amazonWeekTrips.length,
        brokerageTrips: brokerageWeekTrips.length,
      })
      const settlement = await buildSettlementForDriver(driverId, weekStart, trips, setting)
      return reply(200, { ...settlement, debt: await debtForDriver(driverId, weekStart) })
    }

    if (method === 'GET' && path === '/submissions') {
      const submissions = await scan<DriverSubmissionRow>(
        DRIVER_SUBMISSION_TABLE,
        'driverId = :did',
        {},
        { ':did': driverId },
      )
      const docs = await scan<DriverSubmissionDocRow>(
        DRIVER_SUBMISSION_DOC_TABLE,
        'driverId = :did',
        {},
        { ':did': driverId },
      )
      const docsBySubmission = groupBy(docs, (d) => d.submissionId)
      const summaries = submissions
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((s) => ({
          id: s.id,
          status: s.status,
          referenceNumber: s.referenceNumber ?? null,
          note: s.note ?? null,
          loadId: s.loadId ?? null,
          stopId: s.stopId ?? null,
          stopLabel: s.stopLabel ?? null,
          docType: s.docType ?? null,
          createdAt: s.createdAt,
          notifiedAt: s.notifiedAt ?? null,
          docs:
            (docsBySubmission.get(s.id) ?? []).map((d) => ({
              id: d.id,
              kind: d.kind,
              fileName: d.fileName ?? '',
              contentType: d.contentType ?? '',
              pageNumber: d.pageNumber,
              uploadedAt: d.uploadedAt,
              /* Whether the cleaned copy exists, so the app can say which one it is
                 showing rather than leaving a driver to wonder why their photo looks
                 different from the one they took. */
              enhanced: d.scanStatus === 'READY' && !!d.enhancedKey,
              scanStatus: d.scanStatus ?? null,
            })),
          /*
           * The finished single PDF per kind. This is what a driver should preview and
           * what the office sends on; the loose pages behind it only matter while the
           * merge has not run yet.
           */
          documents: (['POD', 'RATECON'] as const)
            .map((kind) => {
              const key = kind === 'POD' ? s.combinedPodKey : s.combinedRateconKey
              const pages = (docsBySubmission.get(s.id) ?? []).filter((d) => d.kind === kind)
              if (!key && pages.length === 0) return null
              return {
                kind: kind as DocKind,
                /* `combined-POD` addresses the merged PDF in the doc-url route; a loose
                   page falls back to its own id until the merge produces one. */
                docId: key ? `combined-${kind}` : pages[0].id,
                pageCount: pages.length || 1,
                enhanced: pages.some((d) => d.scanStatus === 'READY' && !!d.enhancedKey),
                contentType: key ? 'application/pdf' : (pages[0].contentType ?? ''),
                combined: !!key,
              }
            })
            .filter((d): d is NonNullable<typeof d> => d !== null)
            // Misc photos are never merged: each one is its own document.
            .concat(
              (docsBySubmission.get(s.id) ?? [])
                .filter((d) => d.kind === 'MISC')
                .sort((a, b) => (a.pageNumber ?? 0) - (b.pageNumber ?? 0))
                .map((d) => ({ kind: 'MISC' as const, docId: d.id, pageCount: 1, enhanced: false, contentType: d.contentType ?? '', combined: false })),
            ),
        }))
      return reply(200, { submissions: summaries })
    }

    if (method === 'GET' && path === '/submissions/:id/uploads' && id) {
      const kind = event.queryStringParameters?.kind ?? ''
      if (!isDocKind(kind)) {
        return reply(400, { error: "kind must be 'RATECON', 'POD' or 'MISC'" })
      }
      const submission = await getOwnedSubmission(id, driverId)
      const pages = submission.pendingUploads?.[kind] ?? []
      return reply(200, { uploads: await resignPendingUploads(pages) })
    }

    if (method === 'POST' && path === '/submissions') {
      const body = parseBody(event)
      const kind = getString(body, 'kind') ?? 'RATECON'
      if (!isDocKind(kind)) {
        return reply(400, { error: "kind must be 'RATECON', 'POD' or 'MISC'" })
      }
      const validation = validatePages(assertArrayField(body, 'pages'))
      if (!validation.ok) return reply(400, { error: validation.error })
      const pages = validation.pages
      const now = nowIso()
      const referenceNumber = getStringOrNull(body, 'referenceNumber')

      /*
       * More pages for a shipment this driver has already sent a POD for go ONTO that
       * submission. Two submissions for one PRO means the office gets two half-PODs and
       * the app shows whichever it finds first.
       */
      if (kind === 'POD') {
        const existing = await openPodSubmissionFor(driverId, referenceNumber)
        if (existing) {
          const more = await presignedPutTargets(driverId, existing.id, 'POD', pages)
          await appendPendingUploads(existing.id, 'POD', more.pagesWithKeys)
          return reply(200, { submissionId: existing.id, uploads: more.targets })
        }
      }

      const submissionId = randomUUID()
      const { targets, pagesWithKeys } = await presignedPutTargets(driverId, submissionId, kind, pages)

      // Attach it to the load now, from the PRO the driver typed. See resolveLoadIdByPro.
      const resolvedLoadId = await resolveLoadIdByPro(referenceNumber, driverId)

      await ddb.send(
        new PutCommand({
          TableName: DRIVER_SUBMISSION_TABLE,
          Item: {
            id: submissionId,
            __typename: 'DriverSubmission',
            driverId,
            driverName: driver.name,
            status: resolvedLoadId ? 'LINKED' : 'NEW',
            referenceNumber,
            ...(resolvedLoadId ? { loadId: resolvedLoadId } : {}),
            note: getStringOrNull(body, 'note'),
            // Where a MISC submission was taken, so the office sees "Pickup — Batory Oakley".
            ...(kind === 'MISC' ? { stopId: getStringOrNull(body, 'stopId'), stopLabel: getStringOrNull(body, 'stopLabel') } : {}),
            // An 'Additional document' the driver typed (a lumper receipt, a scale ticket). Only a
            // known extra type is kept; anything else (or 'Other') stays untyped for the office.
            ...(kind === 'MISC' && driverAdditionalDocType(getStringOrNull(body, 'docType')) ? { docType: driverAdditionalDocType(getStringOrNull(body, 'docType')) } : {}),
            createdAt: now,
            updatedAt: now,
            pendingUploads: { [kind]: pagesWithKeys } satisfies PendingUploads,
          },
          ConditionExpression: 'attribute_not_exists(id)',
        }),
      )

      return reply(200, { submissionId, uploads: targets })
    }

    if (method === 'POST' && path === '/submissions/:id/pod' && id) {
      const body = parseBody(event)
      const validation = validatePages(assertArrayField(body, 'pages'))
      if (!validation.ok) return reply(400, { error: validation.error })
      await getOwnedSubmission(id, driverId)
      const { targets, pagesWithKeys } = await presignedPutTargets(driverId, id, 'POD', validation.pages)
      await appendPendingUploads(id, 'POD', pagesWithKeys)
      return reply(200, { uploads: targets })
    }

    if (method === 'POST' && path === '/submissions/:id/complete' && id) {
      const body = parseBody(event)
      const kind = getString(body, 'kind') ?? ''
      if (!isDocKind(kind)) {
        return reply(400, { error: "kind must be 'RATECON', 'POD' or 'MISC'" })
      }
      const result = await completeSubmission(driverId, id, kind)
      if (kind === 'MISC' && !result.error) await flagAccessorialsFromDriverNote(driver.name, driverId, id)
      if (kind === 'POD' && !result.error) {
        const sub = (await ddb.send(new GetCommand({ TableName: DRIVER_SUBMISSION_TABLE, Key: { id } }))).Item as DriverSubmissionRow | undefined
        // Not matched when it was started (the load may have been built since): try again now, and keep the link.
        const loadId = sub?.loadId || (sub ? await linkSubmissionToLoad(sub, driverId) : null)
        await closeDeliveryOnPod(driver, driverId, sub ? { ...sub, loadId } : { loadId: null, referenceNumber: null, stopLabel: null }, nowIso())
        if (loadId) await fileDriverPodPages(loadId, result.docIds ?? [])
        else if (sub) await raiseUnmatchedPod(sub, nowIso())
      }
      return reply(200, result.error ? { ok: true, error: result.error } : { ok: true })
    }

    /*
     * Open a document.
     *
     * `docId` may be `combined-POD` / `combined-RATECON`, meaning the merged PDF rather
     * than one page of it. For a real page the CLEANED copy is served where the scan
     * pipeline produced one: that is the version the office and the broker see, and a
     * driver checking their own upload should be looking at the same thing they are.
     */
    if (method === 'GET' && path === '/submissions/:id/doc/:docId/url' && id && docId) {
      let key: string
      if (docId === 'combined-POD' || docId === 'combined-RATECON') {
        const submission = await getOwnedSubmission(id, driverId)
        const combined =
          docId === 'combined-POD' ? submission.combinedPodKey : submission.combinedRateconKey
        if (!combined) throw new ApiError(404, 'Document not found')
        key = combined
      } else {
        const doc = await getOwnedDoc(id, docId, driverId)
        key = doc.scanStatus === 'READY' && doc.enhancedKey ? doc.enhancedKey : doc.s3Key
      }
      const url = await getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: BUCKET, Key: key }),
        { expiresIn: DOC_GET_EXPIRY },
      )
      return reply(200, { url })
    }

    /*
     * Take a document off a submission so the driver can send the right one.
     *
     * Only the DynamoDB rows go; the S3 objects stay. A POD decides whether a load is
     * paid and whether an invoice can be factored, so "I sent the wrong page" must be
     * fixable by the person who sent it — and must still be recoverable by the office
     * if it turns out the right page was the one removed.
     */
    if (method === 'DELETE' && path === '/submissions/:id/docs' && id) {
      const kind = event.queryStringParameters?.kind ?? ''
      if (!isDocKind(kind)) {
        return reply(400, { error: "kind must be 'RATECON', 'POD' or 'MISC'" })
      }
      await getOwnedSubmission(id, driverId)
      const docs = await scan<DriverSubmissionDocRow>(
        DRIVER_SUBMISSION_DOC_TABLE,
        'submissionId = :sid AND driverId = :did',
        {},
        { ':sid': id, ':did': driverId },
      )
      const doomed = docs.filter((d) => d.kind === kind)
      for (const doc of doomed) {
        await ddb.send(
          new DeleteCommand({ TableName: DRIVER_SUBMISSION_DOC_TABLE, Key: { id: doc.id } }),
        )
      }
      // The merged PDF has nothing behind it now; leaving the pointer set would keep the
      // document "present" to every readiness check in the system. (Misc photos have none.)
      if (kind !== 'MISC') {
        await ddb.send(
          new UpdateCommand({
            TableName: DRIVER_SUBMISSION_TABLE,
            Key: { id },
            UpdateExpression: 'REMOVE #k SET #u = :u',
            ExpressionAttributeNames: {
              '#k': kind === 'POD' ? 'combinedPodKey' : 'combinedRateconKey',
              '#u': 'updatedAt',
            },
            ExpressionAttributeValues: { ':u': nowIso() },
          }),
        )
      }
      return reply(200, { removed: doomed.length })
    }

    /**
     * The load this driver is working now, with the journey status and the
     * documents still owed. Returns `load: null` when they have nothing open —
     * a rest state in the PWA, not an error.
     */
    if (method === 'GET' && path === '/loads/current') {
      const loads = await scan<Record<string, unknown>>(LOAD_TABLE_NAME)
      const open = openLoadsForDriver(loads as unknown as Load[], driverId, Date.now())
      const current = open[0]
      if (!current) return reply(200, { load: null, alsoOpen: [] })

      const summary = async (l: Load) => {
        const pods = await scan<{ loadId?: string }>(POD_DOCUMENT_TABLE_NAME, 'loadId = :l', {}, { ':l': l.id })
        return {
          id: l.id,
          proNumber: (l.aljexId ?? '').trim(),
          lane: laneLabel(l),
          originCity: l.originCity ?? null,
          destinationCity: l.destinationCity ?? null,
          pickupAppt: l.pickupAppt ?? null,
          deliveryAppt: l.deliveryAppt ?? null,
          customer: l.customer ?? null,
          // What still blocks invoicing, so a driver sees why a load is held.
          hasRateConfirmation: Boolean((l.rateConfirmKey ?? '').trim()),
          hasPod: pods.length > 0,
          // Documents the driver owes for this load: POD always, plus what the office ticked for it.
          requiredDocs: await driverRequiredDocs(l, pods.length > 0),
        }
      }
      // `alsoOpen`: the rest of the driver's open loads, soonest first (a second delivery today). Older clients ignore it.
      return reply(200, { load: await summary(current), alsoOpen: await Promise.all(open.slice(1, 6).map(summary)) })
    }

    /**
     * The driver's recent loads, for attaching a POD that was sent without a load
     * number. Wider than /loads/current on purpose: a POD photographed at a dock on
     * Friday may only get attached on Monday, so last week's loads must be findable.
     */
    if (method === 'GET' && path === '/loads/recent') {
      const loads = await scan<Record<string, unknown>>(LOAD_TABLE_NAME)
      const mine = recentLoadsForDriver(loads as unknown as Load[], driverId, Date.now())
      return reply(200, {
        loads: mine.slice(0, 50).map((l) => ({
          id: l.id,
          proNumber: (l.aljexId ?? '').trim(),
          lane: laneLabel(l),
          customer: l.customer ?? null,
          deliveryAppt: lastApptAt(l) || null,
        })),
      })
    }

    /**
     * Attach a POD the driver already sent to one of their loads.
     *
     * A driver often has the signed paperwork before the office has built the load, so
     * the POD goes in unattached and is matched afterwards. Setting `loadId` is what
     * makes it count against the load — and therefore what releases the load's pay.
     *
     * Both halves are checked against this driver: their own submission, their own
     * load. A load that is not theirs is a 404 with no payload, same as everywhere else
     * here, so nothing about another driver's work is discoverable.
     */
    if (method === 'POST' && path === '/submissions/:id/attach' && id) {
      const body = parseBody(event)
      const loadId = (getString(body, 'loadId') ?? '').trim()
      if (!loadId) return reply(400, { error: 'loadId required' })

      const submission = await getItem<DriverSubmissionRow>(DRIVER_SUBMISSION_TABLE, { id })
      if (!submission || !isDriverOwner(submission, driverId)) {
        return reply(404, { error: 'Not found' })
      }

      const row = await getItem<Record<string, unknown>>(LOAD_TABLE_NAME, { id: loadId })
      if (!row || !driverIsOnLoad(row as unknown as Load, driverId)) {
        return reply(404, { error: 'Not found' })
      }

      const now = nowIso()
      await ddb.send(
        new UpdateCommand({
          TableName: DRIVER_SUBMISSION_TABLE,
          Key: { id },
          UpdateExpression: 'SET loadId = :l, #st = :s, updatedAt = :t',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ':l': loadId, ':s': 'LINKED', ':t': now },
        }),
      )

      return reply(200, {
        submissionId: id,
        loadId,
        proNumber: ((row.aljexId as string | undefined) ?? '').trim(),
      })
    }

    return reply(404, { error: 'Not found' })
  } catch (err) {
    if (err instanceof ApiError) {
      // Every refusal, with the path. 4xx used to leave no trace at all, which made a
      // driver's "Retry" screen impossible to diagnose from here.
      console.warn('[driver-app-api] refused', { status: err.status, path: event.rawPath ?? '', error: err.message })
      return reply(err.status, { error: err.message })
    }
    console.error('[driver-app-api] unhandled error', err)
    return reply(500, { error: 'Internal error' })
  }
}

/**
 * What this owner operator owes the company going into and out of the week, with each debt, what it was for and the
 * payments against it. Never fails a settlement: no table yet, or a read error, means no debt section.
 */
type DebtLedgerRow = { id: string; driverId: string; periodStart: string; kind: string; amount: number; reason?: string | null; notes?: string | null; date?: string | null; createdAt?: string | null }
type DebtCreditRow = RawCredit & { id: string; driverId: string; periodStart: string; notes?: string | null; createdAt?: string | null }

async function debtForDriver(driverId: string, weekStart: string) {
  if (!DEBT_TABLE) return null
  try {
    const [entries, credits] = await Promise.all([
      scan<DebtLedgerRow>(DEBT_TABLE, 'driverId = :did', {}, { ':did': driverId }),
      scan<DebtCreditRow>(PAY_CREDIT_TABLE, 'driverId = :did', {}, { ':did': driverId }),
    ])
    return debtSummary(entries, credits, driverId, weekStart, (w) => shiftWeek(w, 1))
  } catch (err) {
    console.error('[driver-app-api] debt section failed', err)
    return null
  }
}

async function buildSettlementForDriver(
  driverId: string,
  periodStart: string,
  trips: RawAmazonTrip[],
  setting: RawDriverPaySetting,
): Promise<Settlement> {
  const [deductions, creditsAndDebits, fuelTxs] = await Promise.all([
    scan<RawDeduction>(PAY_DEDUCTION_TABLE, 'driverId = :did AND periodStart = :week', {}, {
      ':did': driverId,
      ':week': periodStart,
    }),
    scan<RawCredit>(PAY_CREDIT_TABLE, 'driverId = :did AND periodStart = :week', {}, {
      ':did': driverId,
      ':week': periodStart,
    }),
    scan<RawFuelTransaction>(FUEL_TX_TABLE, 'transactionDate BETWEEN :start AND :end', {}, {
      ':start': periodStart,
      ':end': periodEnd(periodStart),
    }),
  ])


  // A credit waiting on Ryne's approval (or rejected) must not show up in the driver's app.
  const counted = creditsAndDebits.filter(creditCounts)
  const credits = counted.filter((c) => (c.kind ?? 'CREDIT') !== 'DEBIT')
  const debits = counted.filter((c) => c.kind === 'DEBIT')

  return buildSettlement(periodStart, trips, setting, deductions, credits, debits, fuelTxs)
}
