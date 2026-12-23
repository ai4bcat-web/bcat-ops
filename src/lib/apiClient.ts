import { INVOICE_METHOD_SYNCED_EVENT } from './invoiceMethod'
import { stopsList } from './stopPlace'
import { generateClient } from 'aws-amplify/data'
import { messageAttachments } from '@/lib/shipmentThread'
import { uploadData, getUrl, remove } from 'aws-amplify/storage'
import outputs from '../../amplify_outputs.json'
import { modelAvailable, modelsAvailable } from '@/lib/modelAvailability'
import type { TimeOffType, TimeOffStatus } from './timeOff'
import type { Load, Stop, ApptType, Driver, AuditLogEntry, EntityType, AuditAction, FactoringItem, FactoringItemStatus, TimeClockEntry } from '@/types'
import type { RateConExtract, RateConFreight } from '@/lib/otrInvoice'
import type { InvoiceAttachmentPlanRow } from '@/lib/invoiceDelivery'
import type { McpPullState } from '@/lib/integrations/mcpPull'
import type { RateConSnapshot } from '@/lib/rateConRevision'
import type { McpReviewCard } from '@/lib/integrations/mcpReview'
import type { Equipment, MaintenanceTask, MaintenanceInvoice } from '@/types/equipment'
import { fuelDedupKey } from '@/lib/driverFuel'
import { parseFactorRemitMap, type FactorRemitEntry, type FactorRemitMap } from '@/lib/factorRemit'
import { parsePtoAdjustment } from '@/lib/ptoAdjustment'
import { capacityShotPrefix, parseCapacityBoard, type CapacityBoard, type CapacityCard, type CapacityOp } from '@/lib/capacityBoard'
import { fileContentType } from '@/lib/disputeFiles'
import { fixOfRow, loadPingKey, type TrackingFix } from '@/lib/trackingPings'
import type { FixedExpenseInput } from './driverPay'
import type { DispatchConversation, DispatchMessage } from './dispatch'
import type { VendorPayable, VendorApAttachment, VendorPayableDetails, VendorPayment, VendorProfile } from '@/types/vendorAp'
import type {
  CustomerRecord, LocationRecord, Division, TmsSettings, GeocodeResult, AutocompleteSuggestion,
  LocationMergePreview, LocationMergeJob, ImportJob,
  AljexImportJob, AljexMappingProfile, AljexProfileInput, AljexReportLink, AljexSampleRow, ApplyAljexImportInput,
  AljexFileImportAction, AljexFileImportInput, AljexFileImportResult,
  AljexCodeMapRecord, AljexCodeSummary, LegacyAljexRowResult, ReassignByRepCodeInput, ReassignByRepCodeResult,
  SetAljexCodeMapInput,
  CsvExportStartInput, DataExportJob, DataExportLinks, DataStatus, ImportReportSummary,
  PlanAljexImportInput, PrepareAljexImportInput, PrepareAljexImportResult, SeedProCounterInput,
  SeedProCounterResult, SyncImportedCarriersResult,
  ShipmentRecord, OrderRecord, LoadCarrierRecord, LoadFinancialsRecord, LoadChargeRecord,
  LoadChargeInput, ShipmentBundle, ShipmentLoadFields, ShipmentStatus, ShipmentMode,
  LoadWorkflowStatus, AssignmentType,
  CarrierRecord, CarrierContactRecord, CarrierPaymentMethodRecord, CarrierDocumentRecord,
  CarrierBundle, CarrierStatus, CarrierStatusReason, CarrierContactType, CarrierDocumentType,
  CarrierPaymentMethodKind, CarrierPayeeType, QuickPayTier,
  ChargeSide, CheckCallNotifyChannel, CheckCallType, IncidentType, LoadCheckCallRecord,
  TrackingContact, TrackingLinkRecord, CustomerNotification,
  ShipmentDocumentRecord, ShipmentDocumentType, ShipmentDocumentAudience,
  ShipmentNoticeRecord, DocGateResult,
  InvoiceRecord, InvoiceAdjustment, ArPaymentRecord, ArPaymentMethod, ArSettings, ArStatus,
  BatchShipmentTask, BatchShipmentTaskResult,
  PaymentApplication, CreditApplication,
  ApStatus, CarrierBillRecord, ApPaymentRecord, ApPaymentMethod, ApPaymentApplication,
  ApPayeeKind, ApRemitTo, ApSettings,
  QuoteRecord, QuoteSettings, QuoteLostReason, QuoteSide, QuoteAcceptedVia,
  LaneRateSampleRecord, OrderReference, RateType,
  UserProfileRecord, RoleKey, CommissionRecord, CommissionPayPeriodRecord,
  CommissionSettings, ShipmentSettings,
  OwnershipDivisionRecord, OwnershipRuleRecord, ShipmentColumnTemplateRecord, RevTagSource,
  WorkflowRunRecord, WorkflowAgentKey,
} from '@/types/tms'
import type { CreditSummary } from '@/lib/customerCredit'
import type { QuotePricingResult } from '@/lib/quotes'
import type { LaneIntelligence } from '@/lib/laneIntel'
import type { ResolveContext, Resolution } from '@/lib/ownership'
import type { ReleaseGateResult } from '@/lib/releaseGate'
import type { LoadReviewReason } from '@/lib/loadReview'
import type { AdapterResult, Capability, IntegrationRecord } from '@/lib/integrations/types'
import { isActiveDirectoryRecord } from '@/lib/tmsDirectory'
import type {
  IntakeFields, IntakeLoadRecord, IntakeStatus as IntakeLoadStatus,
} from '@/types/intake'
import { cachedList, invalidateLists } from '@/lib/listCache'
import { withDefaultChargeCodes } from '@/lib/chargeCodeDefaults'
import { parseTrackingPrefs, type TrackingPrefsOverride } from '@/lib/trackingPrefs'
import { parseDetentionFlag, type DetentionFlagInput } from '@/lib/detentionFlag'
import { parseTonuFlag, type TonuFlagInput } from '@/lib/tonuFlag'
import { parseToVoidFlag, type ToVoidFlagInput } from '@/lib/toVoidFlag'
import { vendorKey } from '@/lib/vendorStatement'
import { parseInvoiceHold, type InvoiceHoldInput } from '@/lib/invoiceHold'
import { batchByIndex, batchByIndexPairs, batchGet, setDefaultGraphqlRunner } from '@/lib/aliasBatch'
import { costMonthIds, parseJsonField, toMeta, toMonthRow, type CostManualEntry, type CostMeta, type CostMonthRow } from '@/lib/costToRun'
import { LOAD_WORKFLOW_STATUSES } from '@/lib/shipmentStatus'

// Untyped client — our own types from src/types handle type safety
const rawClient = generateClient()

/**
 * The one choke point every request passes through. A mutation clears the list cache (any
 * write by this tab must be visible to the next cached read); the Lambda-backed ManageUsers
 * *queries* with a non-list action are writes too and clear the profile list. Subscriptions
 * (observables) and plain queries pass through untouched.
 */
/** Router mutations whose action only reads: the UPPER_SNAKE read verbs of the tms*Actions routers (optionally behind the SPOT_/CRM_ prefix) and the lowercase read actions of manageDispatch. */
const READ_ROUTER_ACTION = /^(?:SPOT_|CRM_|CS_|AP_INBOX_)?(GET|LIST|SEARCH|FIND|READ|COUNT|PREVIEW|CHECK|LOOKUP|STATUS)(_|$)/
const READ_DISPATCH_ACTIONS = new Set(['status', 'getSettings', 'listStaff', 'mediaUrl', 'slackUrl'])
function isReadOnlyRouterCall(text: string, action: unknown): boolean {
  if (typeof action !== 'string') return false
  if (/^\s*mutation\s+ManageDispatch\b/.test(text)) return READ_DISPATCH_ACTIONS.has(action)
  return /^\s*mutation\s+Tms\w*Actions\b/.test(text) && READ_ROUTER_ACTION.test(action)
}
function touchesWrite(opts: unknown): 'all' | 'profiles' | null {
  const o = opts as { query?: unknown; variables?: { action?: unknown } } | null
  const text = typeof o?.query === 'string' ? o.query : ''
  if (/^\s*mutation\b/.test(text)) return isReadOnlyRouterCall(text, o?.variables?.action) ? null : 'all'
  if (/^\s*query\s+ManageUsers\b/.test(text) && o?.variables?.action !== 'list') return 'profiles'
  return null
}
const client: typeof rawClient = new Proxy(rawClient, {
  get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver)
    if (prop !== 'graphql' || typeof value !== 'function') return value
    return (...args: unknown[]) => {
      const out = (value as (...a: unknown[]) => unknown).apply(target, args)
      const write = touchesWrite(args[0])
      if (!write || !(out instanceof Promise)) return out
      const clear = () => invalidateLists(write === 'all' ? undefined : 'directory:userProfiles')
      return out.then((r) => { clear(); return r }, (e) => { clear(); throw e })
    }
  },
})

/** Shared by the cached directory lists below: fresh 1 min, served stale (and refreshed) for 10 more. */
const DIRECTORY_CACHE = { ttlMs: 60_000, staleMs: 600_000 }
/** Callers sort and filter what they get back, so each gets its own array over the shared rows. */
async function cachedDirectory<T>(name: string, load: () => Promise<T[]>): Promise<T[]> {
  return [...(await cachedList(`directory:${name}`, load, DIRECTORY_CACHE))]
}

/**
 * Whole-table side lists that a dozen mounted hooks each read on their own (pay settings x7, fuel x5,
 * expenses x4 on the legacy dashboard): readers inside this window share one request. Any write through
 * the client above clears it, so this tab never reads its own stale rows.
 */
async function sharedRead<T>(key: string, load: () => Promise<T[]>, ttlMs = 15_000): Promise<T[]> {
  return [...(await cachedList(`shared:${key}`, load, { ttlMs }))]
}

// aliasBatch speaks to AppSync through this same client (queries pass through untouched).
setDefaultGraphqlRunner(async (query, variables) => {
  const r = await client.graphql({ query, variables }) as { data: Record<string, unknown>; errors?: unknown[] }
  // A partial answer (data plus errors) must not look like success: a half-hydrated board is worse than an error.
  if (r.errors?.length) throw r
  return r.data
})

// ── GraphQL fragments ─────────────────────────────────────────────────────────

// Base selection set, minus `hot`. `hot` is a newer field; it is appended via
// loadFields() only while the backend supports it. If a deploy hasn't added `hot`
// yet, listLoads detects the FieldUndefined error and drops it (see below) so the
// app keeps working against an older API. Self-heals to include `hot` post-deploy.
const LOAD_FIELDS = `
  id aljexId tmsId pickupNumber
  originName originCity destinationName destinationCity
  pickupAppt pickupApptEnd pickupApptType
  deliveryAppt deliveryApptEnd deliveryApptType
  pickupDriverId deliveryDriverId
  readyToInvoice rateConfirmKey
  colorKey daySlot rate miles customer truckId notes
  createdBy updatedBy createdAt updatedAt
`

// `hot`/`unscheduled`, `stops`, `sortOrder`, and `customerId` are newer fields added in
// later backend deploys. Each is gated by a flag and appended only while the backend
// supports it; if the API predates a field, listLoads detects the FieldUndefined error,
// clears that flag, and retries (so a frontend shipping before the backend deploy keeps
// working). Self-heals post-deploy.
let loadsHaveHot = true
let loadsHaveStops = true
let loadsHaveSortOrder = true
let loadsHaveCustomerId = true
let loadsHaveEldReview = true
let loadsHavePaperworkLocation = true
let loadsHaveTrailer = true
let loadsHaveFreight = true
// Step C's declared cargo value — read by the carrier booking gates.
let loadsHaveCargoValue = true
let loadsHavePodNotes = true
// Cents of the load's total already paid to the driver directly (a lumper); read by the owner operator settlements.
let loadsHavePaidDirect = true
// Step B's shipment layer: the link to Shipment/Order plus the carrier-side status
// and assignment. One flag for the whole group — they deploy together, and step D's
// tracking columns ride the same flag because they land in the same Load deploy.
let loadsHaveShipment = true
const LOAD_SHIPMENT_FIELDS = `
  shipmentId orderId loadNumber leg status statusChangedAt statusChangedBy statusSource
  carrierRepId assignmentType activeLoadCarrierId carrierName equipmentType divisionKey
  trackingProvider nextCheckCallAt nextCheckCallNote checkCallOpen pickupMonth
  lastCheckCallAt lastCheckCallType lastKnownAt lastKnownCity lastKnownState
  lastKnownLat lastKnownLng lastKnownPreviousAt lastKnownPreviousCity lastKnownPreviousState
  lastKnownPreviousLat lastKnownPreviousLng lastKnownSource openIncidentCount deliveredAt
  checkCallDueNotifiedAt checkCallOverdueNotifiedAt checkCallPlan checkCallPlanStartedAt checkCallAwaitingSince checkCallEscalatedAt checkCallFlaggedAt checkCallFlagReason
  carrierAssignmentStatus
`
// Step R's revenue tags, mirrored from the shipment so the fleet pages can group by
// business without joining. Their own flag: they land one deploy after the shipment
// group above, and one unhandled throw here blanks every load in the app.
let loadsHaveRevTag = true
const LOAD_REV_FIELDS = ' revDivision revSubdivision revTagSource revRuleId salesRepId'
// The shipment's void, mirrored onto the load (Step R). Its own flag for the same
// reason as the group above: it lands one deploy later than the code that reads it.
let loadsHaveVoided = true
const loadFields = () => {
  let f = LOAD_FIELDS
  if (loadsHaveHot) f += ' hot unscheduled'
  if (loadsHaveStops) f += ' stops'
  if (loadsHaveSortOrder) f += ' sortOrder'
  if (loadsHaveCustomerId) f += ' customerId'
  if (loadsHaveEldReview) f += ' eldLogsReviewedAt eldLogsReviewedBy eldLogsNote'
  if (loadsHavePaperworkLocation) f += ' paperworkLocation'
  if (loadsHaveTrailer) f += ' trailerNumber'
  if (loadsHaveFreight) f += ' commodity weight pieces piecesUnit'
  if (loadsHavePodNotes) f += ' podNotes'
  if (loadsHaveCargoValue) f += ' cargoValueCents'
  if (loadsHavePaidDirect) f += ' driverPaidDirectCents'
  if (loadsHaveShipment) f += LOAD_SHIPMENT_FIELDS
  if (loadsHaveRevTag) f += LOAD_REV_FIELDS
  if (loadsHaveVoided) f += ' voidedAt'
  return f
}

// Base selection set. onboardingStatus/complianceStatus are newer compliance fields;
// appended via driverFields() only while the backend supports them (self-heals like
// LOAD_FIELDS' `hot`), so the roster keeps working against a pre-deploy API.
const DRIVER_BASE_FIELDS = `
  id name phone active type colorKey notes photoKey assignedTruckId
  email cdl cdlExpiration medCardExpiration drugTestDate hireDate driverType
  createdAt updatedAt
`
let driversHaveCompliance = true
// assignedTrailerId + fleetGroup ship with the Files hub — same self-healing treatment.
// They deploy together, so one flag covers both.
let driversHaveTrailer = true
// Same treatment again for the Motive link, so the roster still loads between this deploy
// and the backend catching up. One unhandled throw here blanks every driver in the app.
let driversHaveMotive = true
// And for the dedicated dispatcher pair.
let driversHaveDispatcher = true
const driverFields = () => [
  DRIVER_BASE_FIELDS,
  driversHaveCompliance ? 'onboardingStatus complianceStatus' : '',
  driversHaveTrailer ? 'assignedTrailerId fleetGroup' : '',
  driversHaveMotive ? 'motiveDriverId' : '',
  driversHaveDispatcher ? 'dispatcherPrimary dispatcherBackup ivanApp timeClock unitType bobtail ptoEligible ptoAdjustment' : '',
].filter(Boolean).join(' ')

const isMotiveFieldUndefined = (err: unknown) => /motiveDriverId/.test(JSON.stringify(err ?? ''))
const isDispatcherFieldUndefined = (err: unknown) => /dispatcher(Primary|Backup)|ivanApp|timeClock|unitType|bobtail|ptoEligible|ptoAdjustment/.test(JSON.stringify(err ?? ''))

function isComplianceFieldUndefined(err: unknown): boolean {
  const errs = (err as { errors?: { message?: string }[] })?.errors
  return Array.isArray(errs) && errs.some((e) => /'(onboardingStatus|complianceStatus)'/.test(e?.message ?? ''))
}

/**
 * Whether an error is AppSync rejecting `assignedTrailerId` as an unknown field.
 *
 * Deliberately inspects the WHOLE serialized error rather than errors[].message: a
 * rejected query surfaces through the Amplify client in more than one shape (an
 * `errors` array, a bare Error with the text in `message`, a wrapped network error),
 * and missing it here blanks the entire driver roster — initializeData gives up on
 * the first listDrivers throw. Same approach as isMissingBtExt below.
 */
export function isTrailerFieldUndefined(err: unknown): boolean {
  return /assignedTrailerId|fleetGroup/i.test(safeStringify(err))
}

/** JSON.stringify that also captures Error.message (not an own enumerable property). */
function safeStringify(err: unknown): string {
  if (err == null) return ''
  const parts = [String((err as { message?: unknown })?.message ?? '')]
  try { parts.push(JSON.stringify(err)) } catch { /* circular — the message is enough */ }
  return parts.join(' ')
}

/** False once a call proved the backend predates assignedTrailerId (pre-deploy). */
export const driverTrailerFieldDeployed = () => driversHaveTrailer

const AUDIT_FIELDS = `
  id entityType entityId action user changes createdAt
`

// ── Loads ─────────────────────────────────────────────────────────────────────

// Which newer fields the backend is rejecting (not deployed yet). Used to clear the
// corresponding flag and retry.
function undefinedLoadFields(err: unknown): { hot: boolean; stops: boolean; sortOrder: boolean; customerId: boolean; eldReview: boolean; paperworkLocation: boolean; trailer: boolean; freight: boolean; cargoValue: boolean; paidDirect: boolean; podNotes: boolean; shipment: boolean; revTag: boolean; voided: boolean } {
  const errs = (err as { errors?: { message?: string }[] })?.errors
  const msg = Array.isArray(errs) ? errs.map((e) => e?.message ?? '').join(' ') : ''
  return {
    hot: /'(hot|unscheduled)'/i.test(msg),
    stops: /'stops'/i.test(msg),
    sortOrder: /'sortOrder'/i.test(msg),
    customerId: /'customerId'/i.test(msg),
    eldReview: /'(eldLogsReviewedAt|eldLogsReviewedBy|eldLogsNote)'/i.test(msg),
    paperworkLocation: /'paperworkLocation'/i.test(msg),
    trailer: /'trailerNumber'/i.test(msg),
    freight: /'(commodity|weight|pieces|piecesUnit)'/i.test(msg),
    cargoValue: /'cargoValueCents'/i.test(msg),
    paidDirect: /'driverPaidDirectCents'/i.test(msg),
    podNotes: /'podNotes'/i.test(msg),
    shipment: /'(shipmentId|orderId|loadNumber|leg|status|statusChangedAt|statusChangedBy|statusSource|carrierRepId|assignmentType|activeLoadCarrierId|carrierName|equipmentType|divisionKey|trackingProvider|nextCheckCallAt|nextCheckCallNote|checkCallOpen|pickupMonth|lastCheckCallAt|lastCheckCallType|lastKnownAt|lastKnownCity|lastKnownState|lastKnownLat|lastKnownLng|lastKnownPreviousAt|lastKnownPreviousCity|lastKnownPreviousState|lastKnownPreviousLat|lastKnownPreviousLng|lastKnownSource|openIncidentCount|deliveredAt|checkCallDueNotifiedAt|checkCallOverdueNotifiedAt|carrierAssignmentStatus)'/i.test(msg),
    revTag: /'(revDivision|revSubdivision|revTagSource|revRuleId|salesRepId)'/i.test(msg),
    voided: /'voidedAt'/i.test(msg),
  }
}

/**
 * Clears the flag of every Load field group the backend rejected in `err`. True when at least
 * one flag changed, i.e. the same read is worth retrying with the narrower selection.
 */
function healLoadFields(err: unknown): boolean {
  const u = undefinedLoadFields(err)
  let changed = false
  if (loadsHaveHot && u.hot) {
    console.warn("[apiClient] backend has no 'hot' field yet — querying loads without it until deploy")
    loadsHaveHot = false; changed = true
  }
  if (loadsHaveStops && u.stops) {
    console.warn("[apiClient] backend has no 'stops' field yet — querying loads without it until deploy")
    loadsHaveStops = false; changed = true
  }
  if (loadsHaveSortOrder && u.sortOrder) {
    console.warn("[apiClient] backend has no 'sortOrder' field yet — querying loads without it until deploy")
    loadsHaveSortOrder = false; changed = true
  }
  if (loadsHaveCustomerId && u.customerId) {
    console.warn("[apiClient] backend has no 'customerId' field yet — querying loads without it until deploy")
    loadsHaveCustomerId = false; changed = true
  }
  if (loadsHaveEldReview && u.eldReview) {
    console.warn("[apiClient] backend has no ELD review fields yet — querying loads without them until deploy")
    loadsHaveEldReview = false; changed = true
  }
  if (loadsHavePaperworkLocation && u.paperworkLocation) {
    console.warn("[apiClient] backend has no paperworkLocation yet — querying loads without it until deploy")
    loadsHavePaperworkLocation = false; changed = true
  }
  if (loadsHaveTrailer && u.trailer) {
    console.warn("[apiClient] backend has no trailerNumber yet — querying loads without it until deploy")
    loadsHaveTrailer = false; changed = true
  }
  if (loadsHaveFreight && u.freight) {
    console.warn("[apiClient] backend has no freight fields yet — querying loads without them until deploy")
    loadsHaveFreight = false; changed = true
  }
  if (loadsHaveCargoValue && u.cargoValue) {
    console.warn("[apiClient] backend has no cargoValueCents yet — querying loads without it until deploy")
    loadsHaveCargoValue = false; changed = true
  }
  if (loadsHavePaidDirect && u.paidDirect) {
    console.warn("[apiClient] backend has no driverPaidDirectCents yet — querying loads without it until deploy")
    loadsHavePaidDirect = false; changed = true
  }
  if (loadsHavePodNotes && u.podNotes) {
    console.warn("[apiClient] backend has no podNotes yet — querying loads without it until deploy")
    loadsHavePodNotes = false; changed = true
  }
  if (loadsHaveShipment && u.shipment) {
    console.warn('[apiClient] backend has no shipment fields on Load yet — querying loads without them until deploy')
    loadsHaveShipment = false; changed = true
  }
  if (loadsHaveRevTag && u.revTag) {
    console.warn('[apiClient] backend has no revenue tags on Load yet — querying loads without them until deploy')
    loadsHaveRevTag = false; changed = true
  }
  if (loadsHaveVoided && u.voided) {
    console.warn('[apiClient] backend has no voidedAt on Load yet — querying loads without it until deploy')
    loadsHaveVoided = false; changed = true
  }
  return changed
}

/**
 * Every load-plane page reads this: the calendar, dispatch, appointments, the
 * schedule, the pay and profitability hooks. A voided shipment has left the
 * working set by Ryne's rule, so its loads do not come back from here — the
 * record is still readable through the Shipments board's Voided tab, the
 * shipment's History tab and the audit log, and `includeVoided` is how a
 * history view asks for them explicitly.
 */
export async function listLoads(opts?: { includeVoided?: boolean }): Promise<Load[]> {
  // Every page: one DynamoDB scan stops at 1 MB whatever the limit, and the Load table
  // passed that in Oct 2026 — the loads past the first page silently vanished app-wide.
  type LoadPage = { items: (Load & { rateConfirmKey?: string })[]; nextToken?: string | null }
  const run = async () => {
    const items: LoadPage['items'] = []
    let nextToken: string | null = null
    do {
      const r = await client.graphql({
        query: `query ListLoads($nextToken: String) { listLoads(limit: 10000, nextToken: $nextToken) { items { ${loadFields()} } nextToken } }`,
        variables: { nextToken },
      }) as { data: { listLoads: LoadPage } }
      items.push(...(r.data.listLoads.items ?? []))
      nextToken = r.data.listLoads.nextToken ?? null
    } while (nextToken)
    return { data: { listLoads: { items } } }
  }

  // The customer policy map must be current before loads are stamped with it.
  const customersReady = listCustomers({ includeArchived: true })
  let result
  // Retry up to twice so a single query missing newer fields can recover.
  for (let attempt = 0; ; attempt++) {
    try { result = await run(); break }
    catch (err) {
      if (attempt >= 2) throw err
      if (!healLoadFields(err)) throw err
    }
  }
  await customersReady
  const all = result.data.listLoads.items ?? []
  const items = opts?.includeVoided ? all : all.filter((l) => !l.voidedAt)
  return Promise.all(items.map((l) => resolveRateConfirmUrl(withCustomerPolicy(l))))
}

// `stops` is an a.json() (AWSJSON) field. Through this client it must be written as a
// JSON STRING (same as createAuditLog's `changes`); reads undo the encoding via unwrapJson.
// Also drop newer fields from the input if the backend doesn't have them yet (pre-deploy).
function serializeLoadInput<T extends { stops?: unknown; sortOrder?: unknown; customerId?: unknown }>(input: T): T {
  let out: T = input
  if (!loadsHaveSortOrder && 'sortOrder' in (out as object)) {
    const { sortOrder: _drop, ...rest } = out as T & { sortOrder?: unknown }
    out = rest as T
  }
  if (!loadsHavePodNotes && 'podNotes' in (out as object)) {
    const { podNotes: _drop, ...rest } = out as T & { podNotes?: unknown }
    out = rest as T
  }
  if (!loadsHaveCustomerId && 'customerId' in (out as object)) {
    const { customerId: _drop, ...rest } = out as T & { customerId?: unknown }
    out = rest as T
  }
  if (!loadsHaveRevTag) {
    const {
      revDivision: _rd, revSubdivision: _rs, revTagSource: _rt, revRuleId: _rr, salesRepId: _sr, ...rest
    } = out as T & {
      revDivision?: unknown; revSubdivision?: unknown; revTagSource?: unknown
      revRuleId?: unknown; salesRepId?: unknown
    }
    out = rest as T
  }
  // Never from here. `voidedAt` is read-only to a signed-in client — VOID_SHIPMENT
  // owns it — and a page that spreads a whole load into a write (the scheduler's
  // duplicate does) would otherwise send the field and be refused outright, or write
  // a NULL attribute onto a brand-new load.
  if ('voidedAt' in (out as object)) {
    const { voidedAt: _drop, ...rest } = out as T & { voidedAt?: unknown }
    out = rest as T
  }
  // The same rule, for the same reason, on the three identity fields (and, since the
  // Aljex import, on `legacyImported`/`legacySource`: only the import engine may flag a
  // load as history, otherwise a client could flag a live load to dodge the gates). A PRO is claimed
  // atomically and never released, so `aljexId` — and the `tmsId`/`pickupNumber` that
  // fall back to it — became field-level read-only to clients when the claim landed; only
  // SET_LOAD_PRO may move one. The drawer and the calendar both save a whole payload that
  // still carries all three, and AppSync refuses the entire mutation with
  // "Unauthorized on [aljexId]" when one is present, so every unrelated load save would
  // fail. Dropping them here keeps the write to what the client may actually change.
  for (const field of ['aljexId', 'tmsId', 'pickupNumber', 'legacyImported', 'legacySource'] as const) {
    if (field in (out as object)) {
      const { [field]: _drop, ...rest } = out as T & Record<typeof field, unknown>
      out = rest as unknown as T
    }
  }
  // And the two driver mirrors. The stops hold the drivers and the shipment actions (SET_STOP_DRIVERS / ASSIGN_ASSET) own both
  // mirrors: a driver change never reaches this write, because the store routes it through the server first. A stops save
  // (an appointment screenshot, a note, a colour) still re-derives them from the stops, and when a load's mirror and its first/last
  // stop disagree that is a "change", so AppSync refused the WHOLE save with "Unauthorized on [deliveryDriverId, pickupDriverId]"
  // and the screenshot never attached. Whatever the caller sent, the mirrors never go out on a client write.
  for (const field of ['pickupDriverId', 'deliveryDriverId'] as const) {
    if (field in (out as object)) {
      const { [field]: _drop, ...rest } = out as T & Record<typeof field, unknown>
      out = rest as unknown as T
    }
  }
  if (!loadsHaveStops) {
    const { stops: _drop, ...rest } = out as T & { stops?: unknown }
    return rest as T
  }
  if (out.stops == null) return out
  return { ...out, stops: JSON.stringify(out.stops) }
}

// There is no createLoad: Load's model auth grants the client `read` and `update` only.
// Legs come into being inside CREATE_SHIPMENT, where the PRO claim is taken in the same
// transaction as the shipment number.
// `customerApptWorkflow` is resolved from the Customer at read time and never written.
export async function updateLoad(
  id: string,
  patch: Partial<Omit<Load, 'id' | 'createdAt'>>
): Promise<Load> {
  const { rateConfirmUrl: _skip, customerApptWorkflow: _policy, ...rest } = patch as typeof patch & { rateConfirmUrl?: string }
  const result = await client.graphql({
    query: `mutation UpdateLoad($input: UpdateLoadInput!) { updateLoad(input: $input) { ${loadFields()} } }`,
    variables: { input: serializeLoadInput({ id, ...rest }) },
  }) as { data: { updateLoad: Load } }
  return resolveRateConfirmUrl(withCustomerPolicy(result.data.updateLoad))
}

// There is no deleteLoad: Ryne, 2026-10-28 — a PRO number is permanent, so the
// `delete` and `onDelete` operations are disabled on the Load model itself and no
// token can erase a load. The only exit is Void on the shipment.

// ── Real-time subscriptions ───────────────────────────────────────────────────

interface SubscriptionHandle { unsubscribe(): void }
interface Subscribable<T> {
  subscribe(opts: { next(v: { data: T }): void; error(e: unknown): void }): SubscriptionHandle
}

export function subscribeToLoadChanges(callbacks: {
  onCreate?: (load: Load) => void
  onUpdate?: (load: Load) => void
}): () => void {
  const handles: SubscriptionHandle[] = []

  function wire<T>(query: string, pick: (data: T) => void) {
    const handle = (client.graphql({ query }) as unknown as Subscribable<T>)
      .subscribe({
        next:  ({ data }) => pick(data),
        error: (e) => console.warn('[subscription] error:', e),
      })
    handles.push(handle)
  }

  if (callbacks.onCreate) {
    const cb = callbacks.onCreate
    wire<{ onCreateLoad: Load }>(
      `subscription OnCreateLoad { onCreateLoad { ${loadFields()} } }`,
      (d) => { if (d.onCreateLoad) cb(normalizeLoadStops(withCustomerPolicy(d.onCreateLoad))) },
    )
  }
  if (callbacks.onUpdate) {
    const cb = callbacks.onUpdate
    wire<{ onUpdateLoad: Load }>(
      `subscription OnUpdateLoad { onUpdateLoad { ${loadFields()} } }`,
      (d) => { if (d.onUpdateLoad) cb(normalizeLoadStops(withCustomerPolicy(d.onUpdateLoad))) },
    )
  }
  // No onDelete: the subscription does not exist on the model any more.

  return () => handles.forEach((h) => h.unsubscribe())
}

// ── Drivers ───────────────────────────────────────────────────────────────────

export function listDrivers(): Promise<Driver[]> {
  return cachedDirectory('drivers', fetchDrivers)
}
async function fetchDrivers(): Promise<Driver[]> {
  const run = async () => client.graphql({
    query: `query ListDrivers { listDrivers(limit: 1000) { items { ${driverFields()} } } }`,
  }) as Promise<{ data: { listDrivers: { items: Driver[] } } }>
  // Retry while newer fields are rejected: AppSync may report only one unknown field
  // per attempt, and one unhandled throw here blanks the whole roster (initializeData
  // gives up on the first failure) — which is exactly how the Files page ended up
  // showing trucks but no drivers.
  let err: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await run()
      const items = result.data.listDrivers.items ?? []
      return Promise.all(items.map(resolveDriverPhotoUrl))
    } catch (e: unknown) {
      err = e
      let dropped = false
      if (driversHaveCompliance && isComplianceFieldUndefined(e)) {
        console.warn("[apiClient] backend has no onboardingStatus/complianceStatus yet — querying drivers without them until deploy")
        driversHaveCompliance = false; dropped = true
      }
      if (driversHaveTrailer && isTrailerFieldUndefined(e)) {
        console.warn("[apiClient] backend has no assignedTrailerId yet — querying drivers without it until deploy")
        driversHaveTrailer = false; dropped = true
      }
      if (driversHaveMotive && isMotiveFieldUndefined(e)) {
        console.warn("[apiClient] backend has no motiveDriverId yet — querying drivers without it until deploy")
        driversHaveMotive = false; dropped = true
      }
      if (driversHaveDispatcher && isDispatcherFieldUndefined(e)) {
        console.warn("[apiClient] backend has no dispatcherPrimary/dispatcherBackup yet — querying drivers without them until deploy")
        driversHaveDispatcher = false; dropped = true
      }
      if (!dropped) break
    }
  }
  // Stale records (e.g. legacy lowercase driverType before the enum migration) make
  // AppSync return partial errors with valid data alongside. Surface what we can
  // rather than blanking the roster — invalid enum fields come back null (Unclassified).
  const partial = (err as { data?: { listDrivers?: { items?: Driver[] } } })?.data
  if (partial?.listDrivers?.items) {
    console.warn('[listDrivers] partial errors (stale records?) — showing valid items', err)
    return Promise.all(partial.listDrivers.items.filter(Boolean).map(resolveDriverPhotoUrl))
  }
  throw err
}

// Stale/unset enum fields (e.g. legacy lowercase driverType, or an onboardingStatus that
// was never classified) make AppSync return field errors *alongside* the valid written
// data — the mutation still persisted. Surface the partial driver instead of throwing, so
// saving a driver that has legacy data doesn't look like it failed (matches listDrivers).
function driverFromPartial(err: unknown, key: 'createDriver' | 'updateDriver'): Driver | null {
  const data = (err as { data?: Record<string, Driver | null> }).data
  return data?.[key] ?? null
}

export async function createDriver(
  input: Omit<Driver, 'id' | 'createdAt' | 'updatedAt'>
): Promise<Driver> {
  try {
    const result = await client.graphql({
      query: `mutation CreateDriver($input: CreateDriverInput!) { createDriver(input: $input) { ${driverFields()} } }`,
      variables: { input },
    }) as { data: { createDriver: Driver } }
    return result.data.createDriver
  } catch (err: unknown) {
    const partial = driverFromPartial(err, 'createDriver')
    if (partial) return partial
    throw err
  }
}

export async function updateDriver(
  id: string,
  patch: Partial<Omit<Driver, 'id' | 'createdAt'>>
): Promise<Driver> {
  const { photoUrl: _skip, ...all } = patch as typeof patch & { photoUrl?: string }
  const { assignedTrailerId: _t, fleetGroup: _f, ...withoutNewFields } = all
  const { motiveDriverId: _m, ...withoutMotive } = all
  const { dispatcherPrimary: _dp, dispatcherBackup: _db, ivanApp: _ia, timeClock: _tc, unitType: _ut, bobtail: _bt, ptoEligible: _pe, ptoAdjustment: _pa, ...withoutDispatcher } = all

  // The SELECTION matters as much as the input. Building it from `driversHaveTrailer`
  // meant a stale flag returned a driver with fleetGroup/assignedTrailerId missing —
  // the write succeeded and the response then overwrote local state without them, so a
  // saved value instantly read as unsaved. Ask for them on the optimistic attempt.
  const run = async (input: Record<string, unknown>, withNewFields: boolean) => {
    const fields = withNewFields
      ? `${DRIVER_BASE_FIELDS} ${driversHaveCompliance ? 'onboardingStatus complianceStatus' : ''} assignedTrailerId fleetGroup motiveDriverId dispatcherPrimary dispatcherBackup ivanApp timeClock unitType bobtail ptoEligible ptoAdjustment`
      : driverFields()
    return client.graphql({
      query: `mutation UpdateDriver($input: UpdateDriverInput!) { updateDriver(input: $input) { ${fields} } }`,
      variables: { input: { id, ...wireDriverJson(input) } },
    }) as Promise<{ data: { updateDriver: Driver } }>
  }

  // ALWAYS attempt the full patch first, then fall back if the backend rejects a newer
  // field. Deciding up-front from `driversHaveTrailer` was a silent data loss: that flag
  // is set for the life of the page by the first read, so a tab opened before the deploy
  // kept dropping fleetGroup/assignedTrailerId from every save while still reporting
  // success — the user set a value, saw it accepted, and it was never written.
  try {
    const result = await run(all, true)
    driversHaveTrailer = true   // proven supported — re-enable it for reads too
    return resolveDriverPhotoUrl(result.data.updateDriver)
  } catch (err: unknown) {
    const partial = driverFromPartial(err, 'updateDriver')
    if (partial) return resolveDriverPhotoUrl(partial)

    if (isTrailerFieldUndefined(err)) {
      console.warn('[apiClient] backend has no assignedTrailerId/fleetGroup yet — saving without them')
      driversHaveTrailer = false
      const result = await run(withoutNewFields, false)
      return resolveDriverPhotoUrl(result.data.updateDriver)
    }
    if (isMotiveFieldUndefined(err)) {
      // Same silent-data-loss trap as above: retry WITHOUT the field rather than deciding
      // up-front from the flag, so a tab opened before the deploy still saves everything else.
      console.warn('[apiClient] backend has no motiveDriverId yet — saving without it')
      driversHaveMotive = false
      const result = await run(withoutMotive, false)
      return resolveDriverPhotoUrl(result.data.updateDriver)
    }
    if (isDispatcherFieldUndefined(err)) {
      console.warn('[apiClient] backend has no dispatcherPrimary/dispatcherBackup yet — saving without them')
      driversHaveDispatcher = false
      const result = await run(withoutDispatcher, false)
      return resolveDriverPhotoUrl(result.data.updateDriver)
    }
    throw err
  }
}

export async function deleteDriver(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteDriver($input: DeleteDriverInput!) { deleteDriver(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Audit log ─────────────────────────────────────────────────────────────────

/**
 * The audit log, every page. The table has no index on `entityId`, so a read is a scan that
 * DynamoDB cuts off at 1 MB: stopping at the first page returned an arbitrary slice that
 * drops recent rows once the table is large. `entityIds` narrows it server-side to those
 * records' rows.
 */
export async function listAuditLogs(entityIds?: string[]): Promise<AuditLogEntry[]> {
  type Page = { data: { listAuditLogs: { items: (Omit<AuditLogEntry, 'changes'> & { changes: string })[]; nextToken?: string | null } } }
  const filter = entityIds && entityIds.length > 0 ? { or: entityIds.map((id) => ({ entityId: { eq: id } })) } : null
  const entries: AuditLogEntry[] = []
  let nextToken: string | null = null
  do {
    const result = await client.graphql({
      query: `query ListAuditLogs($filter: ModelAuditLogFilterInput, $nextToken: String) { listAuditLogs(filter: $filter, limit: 10000, nextToken: $nextToken) { items { ${AUDIT_FIELDS} } nextToken } }`,
      variables: { filter, nextToken },
    }) as Page
    for (const e of result.data.listAuditLogs.items ?? []) entries.push({ ...e, changes: JSON.parse(e.changes ?? '{}') })
    nextToken = result.data.listAuditLogs.nextToken ?? null
  } while (nextToken)
  return entries
}

/** Raw AuditLog row as the generated queries return it (`changes` is a JSON string). */
type RawAuditLog = Omit<AuditLogEntry, 'changes'> & { changes: string | null }
const parseAudit = (e: RawAuditLog): AuditLogEntry => ({ ...e, changes: JSON.parse(e.changes ?? '{}') })

// Flipped off the first time the backend answers that the (entityType, entityId) index is not
// there (frontend deployed ahead of the data stack); the old filtered scan then serves.
let auditLogsHaveEntityIndex = true

/**
 * The audit rows of exactly these records, through the `AuditLog (entityType, entityId)` index:
 * one aliased request per 100 records instead of a filtered scan of the whole table. Returns the
 * same rows `listAuditLogs([ids])` returned for the same records (that call matched `entityId`
 * alone; here the type is part of the key, as the writers always set both).
 */
export async function listAuditLogsFor(
  entities: readonly { entityType: string; entityId: string }[],
): Promise<AuditLogEntry[]> {
  if (entities.length === 0) return []
  if (auditLogsHaveEntityIndex) {
    try {
      const rows = await batchByIndexPairs<RawAuditLog>(
        {
          query: 'listAuditLogByEntityTypeAndEntityId',
          keyArg: 'entityType', keyType: 'String!',
          sortArg: 'entityId', sortType: 'String!',
          fields: AUDIT_FIELDS,
        },
        entities.map((e) => ({ key: e.entityType, sort: e.entityId })),
        { perAliasLimit: 1000 },
      )
      return rows.map(parseAudit)
    } catch (err) {
      if (!/listAuditLogByEntityTypeAndEntityId/.test(safeStringify(err))
        || !/Cannot query field|FieldUndefined|not defined/i.test(safeStringify(err))) throw err
      console.warn('[apiClient] backend has no AuditLog entity index yet — scanning until deploy')
      auditLogsHaveEntityIndex = false
    }
  }
  const wanted = new Set(entities.map((e) => `${e.entityType}\u0000${e.entityId}`))
  const all = await listAuditLogs([...new Set(entities.map((e) => e.entityId))])
  return all.filter((e) => wanted.has(`${e.entityType}\u0000${e.entityId}`))
}

export async function createAuditLog(entry: {
  entityType: EntityType
  entityId: string
  action: AuditAction
  user: string
  changes: AuditLogEntry['changes']
}): Promise<void> {
  await client.graphql({
    query: `mutation CreateAuditLog($input: CreateAuditLogInput!) { createAuditLog(input: $input) { id } }`,
    variables: {
      input: {
        ...entry,
        changes: JSON.stringify(entry.changes),
      },
    },
  })
}

// ── Fuel transactions ─────────────────────────────────────────────────────────

export interface FuelTransaction {
  id: string
  transactionDate: string
  cardNumber: string
  invoiceNumber?: string
  unitNumber?: string
  truckId?: string
  driverName?: string
  odometer?: number
  locationName?: string
  city?: string
  state?: string
  fees?: number
  fuelType: string
  itemCategory?: string
  pricePerUnit: number
  quantity: number
  amount: number
  currency?: string
  sourceFile?: string
  importedAt?: string
  createdAt: string
  updatedAt: string
}

const FUEL_TX_FIELDS = `
  id transactionDate cardNumber invoiceNumber unitNumber truckId driverName
  odometer locationName city state fees fuelType itemCategory pricePerUnit quantity amount
  currency sourceFile importedAt createdAt updatedAt
`

/**
 * Every FuelTransaction, following nextToken. One DynamoDB scan page is capped at 1 MB, so
 * a single request silently stops short once the table outgrows that, and every fuel
 * figure downstream (settlements, truck cost) would quietly lose the newest rows.
 */
async function fetchAllFuelTransactions(): Promise<FuelTransaction[]> {
  type Page = { data: { listFuelTransactions: { items: FuelTransaction[]; nextToken?: string | null } } }
  const out: FuelTransaction[] = []
  let nextToken: string | null = null
  do {
    const result = await client.graphql({
      query: `query ListFuelTransactions($nextToken: String) { listFuelTransactions(limit: 10000, nextToken: $nextToken) { items { ${FUEL_TX_FIELDS} } nextToken } }`,
      variables: { nextToken },
    }) as Page
    out.push(...(result.data.listFuelTransactions.items ?? []))
    nextToken = result.data.listFuelTransactions.nextToken ?? null
  } while (nextToken)
  return out
}

export async function listFuelTransactions(filter?: {
  truckId?: string
  cardNumber?: string
  startDate?: string
  endDate?: string
}): Promise<FuelTransaction[]> {
  // Load all and filter client-side for simplicity (dataset is small enough)
  let items = await sharedRead('fuelTransactions', fetchAllFuelTransactions)
  if (filter?.truckId)   items = items.filter((t) => t.truckId === filter.truckId)
  if (filter?.cardNumber) items = items.filter((t) => t.cardNumber === filter.cardNumber)
  if (filter?.startDate) items = items.filter((t) => t.transactionDate >= filter.startDate!)
  if (filter?.endDate)   items = items.filter((t) => t.transactionDate <= filter.endDate!)
  return items
}

export async function createFuelTransaction(
  input: Omit<FuelTransaction, 'id' | 'createdAt' | 'updatedAt'>
): Promise<FuelTransaction> {
  const result = await client.graphql({
    query: `mutation CreateFuelTransaction($input: CreateFuelTransactionInput!) { createFuelTransaction(input: $input) { ${FUEL_TX_FIELDS} } }`,
    variables: { input },
  }) as { data: { createFuelTransaction: FuelTransaction } }
  return result.data.createFuelTransaction
}

export async function updateFuelTransaction(
  id: string,
  patch: Partial<Omit<FuelTransaction, 'id' | 'createdAt' | 'updatedAt'>>,
): Promise<FuelTransaction> {
  const result = await client.graphql({
    query: `mutation UpdateFuelTransaction($input: UpdateFuelTransactionInput!) { updateFuelTransaction(input: $input) { ${FUEL_TX_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateFuelTransaction: FuelTransaction } }
  return result.data.updateFuelTransaction
}

export async function deleteFuelTransaction(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteFuelTransaction($input: DeleteFuelTransactionInput!) { deleteFuelTransaction(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

/**
 * One-time cleanup: finds and deletes duplicate FuelTransaction records, keeping the
 * oldest (smallest createdAt) of each. Uses the shared invoice-agnostic identity
 * (date|card|fuelType|amount|gallons) so the same fill re-imported with a different
 * invoice number is recognised as a duplicate.
 *
 * Returns counts of removed vs kept records.
 */
export async function cleanupDuplicateFuelTransactions(): Promise<{ removed: number; kept: number }> {
  const all = await listFuelTransactions()
  const seen = new Map<string, FuelTransaction>()
  const toDelete: string[] = []

  // Sort oldest-first so we always keep the original import
  const sorted = [...all].sort((a, b) => a.createdAt.localeCompare(b.createdAt))

  for (const tx of sorted) {
    const key = fuelDedupKey(tx)
    if (seen.has(key)) toDelete.push(tx.id)
    else seen.set(key, tx)
  }

  console.log(`[cleanupDuplicates] ${all.length} total, ${toDelete.length} duplicates to remove`)
  for (const id of toDelete) await deleteFuelTransaction(id)
  return { removed: toDelete.length, kept: seen.size }
}

/**
 * The identity keys (see fuelDedupKey) of every stored fill, read fresh, for skipping
 * fills that are already stored when a report is uploaded.
 *
 * This replaces a per-row filtered query with `limit: 1`. DynamoDB applies the limit
 * BEFORE the filter, so that query only ever looked at one arbitrary row and nearly always
 * answered "not stored": overlapping uploads were re-inserted as duplicates (the two PDF
 * uploads on 2026-06-12 and 2026-11-08 left seven twin pairs behind).
 */
export async function loadStoredFuelKeys(): Promise<Set<string>> {
  return new Set((await fetchAllFuelTransactions()).map((t) => fuelDedupKey(t)))
}

/** One-off check of a single fill. A whole upload should call loadStoredFuelKeys once instead. */
export async function checkFuelTxExists(
  transactionDate: string,
  cardNumber: string,
  fuelType: string,
  amount: number,
  quantity: number,
): Promise<boolean> {
  return (await loadStoredFuelKeys()).has(fuelDedupKey({ transactionDate, cardNumber, fuelType, amount, quantity }))
}

// ── Intake items ──────────────────────────────────────────────────────────────

import type { IntakeItem, IntakeStatus } from '@/types'

const INTAKE_FIELDS = `
  id source status assignedTo receivedAt fromEmail subject
  bodyText bodyHtml s3KeyPdfAttachments
  externalSource externalId externalUrl slackChannelId slackMessageTs
  gmailMessageId extractedMetadata builtLoadId proNumber notes createdAt updatedAt
  slackRepliedAt lastReplyText lastReplyAt lastReplyUser replyCount threadSyncedAt
`

export async function listIntakeItems(filter?: { assignedTo?: string; source?: string }): Promise<IntakeItem[]> {
  let filterArg = ''
  const vars: Record<string, unknown> = {}
  if (filter?.assignedTo) { filterArg = '(filter: { assignedTo: { eq: $assignedTo } })'; vars['assignedTo'] = filter.assignedTo }
  else if (filter?.source) { filterArg = '(filter: { source: { eq: $source } })'; vars['source'] = filter.source }

  const varDef = filter?.assignedTo ? '($assignedTo: String)' : filter?.source ? '($source: String)' : ''
  try {
    const result = await client.graphql({
      query: `query ListIntakeItems${varDef} { listIntakeItems${filterArg}(limit: 200) { items { ${INTAKE_FIELDS} } } }`,
      variables: vars,
    }) as { data: { listIntakeItems: { items: IntakeItem[] } } }
    return result.data.listIntakeItems.items ?? []
  } catch (err: unknown) {
    // AppSync returns partial errors (e.g. invalid enum on stale records) as a thrown object
    // with both .data and .errors — extract whatever valid items came back rather than blanking the UI
    const partial = (err as { data?: { listIntakeItems?: { items?: IntakeItem[] } } }).data
    if (partial?.listIntakeItems?.items) {
      console.warn('[listIntakeItems] partial errors (stale records?) — showing valid items', err)
      return partial.listIntakeItems.items.filter(Boolean) as IntakeItem[]
    }
    throw err
  }
}

export async function getIntakeItem(id: string): Promise<IntakeItem | null> {
  const result = await client.graphql({
    query: `query GetIntakeItem($id: ID!) { getIntakeItem(id: $id) { ${INTAKE_FIELDS} } }`,
    variables: { id },
  }) as { data: { getIntakeItem: IntakeItem | null } }
  return result.data.getIntakeItem
}

export async function updateIntakeItem(id: string, patch: {
  status?: IntakeStatus
  assignedTo?: string
  notes?: string
  builtLoadId?: string | null
  proNumber?: string | null
}): Promise<IntakeItem> {
  const result = await client.graphql({
    query: `mutation UpdateIntakeItem($input: UpdateIntakeItemInput!) { updateIntakeItem(input: $input) { ${INTAKE_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateIntakeItem: IntakeItem } }
  return result.data.updateIntakeItem
}

export async function deleteIntakeItem(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteIntakeItem($input: DeleteIntakeItemInput!) { deleteIntakeItem(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

/** Create a task/intake item by hand (externalSource 'manual'); shows in Tasks + the dashboard Open Tasks. */
export async function createIntakeItem(input: {
  source: 'IVAN_CARTAGE' | 'BCAT_LOGISTICS'
  subject: string
  assignedTo?: string | null
  bodyText?: string | null
}): Promise<IntakeItem> {
  const result = await client.graphql({
    query: `mutation CreateIntakeItem($input: CreateIntakeItemInput!) { createIntakeItem(input: $input) { ${INTAKE_FIELDS} } }`,
    variables: {
      input: {
        source: input.source,
        status: 'NEW',
        subject: input.subject,
        assignedTo: input.assignedTo ?? null,
        bodyText: input.bodyText ?? null,
        externalSource: 'manual',
        externalId: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        receivedAt: new Date().toISOString(),
      },
    },
  }) as { data: { createIntakeItem: IntakeItem } }
  return result.data.createIntakeItem
}

// ── Factoring items ───────────────────────────────────────────────────────────

// Every field the UI reads. The OTR columns were missing here, which left OtrPanel
// permanently in its "not yet prepared" branch: the Lambda caches readiness on the
// row and the browser simply never asked for it.
const FACTORING_ITEM_FIELDS = `
  id proNumber status subject fromEmail receivedAt messageId createdAt updatedAt
  loadId otrManualFields otrReadiness
  brokerMcChecked brokerCheckResult brokerCheckedAt
  otrInvoiceId otrSubmittedAt otrSubmittedBy
  otrStatus otrScheduleId otrAmount otrStatusSyncedAt
  otrDocsUploaded otrError
  customerId manualReason manualSteps apEmail manualInvoicedAt
`
// Step F's columns: a row this system raised from an issued invoice rather than one an
// intake e-mail did. Its own flag, like every other generation here — one unhandled
// throw on a backend that predates the deploy empties the whole factoring queue.
const FACTORING_ITEM_V2_FIELDS = ['source', 'invoiceId', 'orderId', 'shipmentId']
let factoringItemsHaveTms = true
// When the customer paid, and the OTR invoices a resend replaced. Same idiom, own flag, so a
// browser ahead of the backend deploy still lists the queue.
const FACTORING_ITEM_V3_FIELDS = ['customerPaidOn', 'customerPaymentRef', 'customerPaidSetBy', 'customerPaidSetAt', 'otrPriorInvoices']
let factoringItemsHavePaid = true

/** Every FactoringItem read or write, with each optional field group dropped and retried pre-deploy. */
async function readFactoring<T>(run: (fields: string) => Promise<T>): Promise<T> {
  for (;;) {
    const selection = [
      FACTORING_ITEM_FIELDS,
      factoringItemsHaveTms ? FACTORING_ITEM_V2_FIELDS.join(' ') : '',
      factoringItemsHavePaid ? FACTORING_ITEM_V3_FIELDS.join(' ') : '',
    ].filter(Boolean).join(' ')
    try {
      return await run(selection)
    } catch (err) {
      if (factoringItemsHavePaid && fieldNamed(FACTORING_ITEM_V3_FIELDS, err)) {
        console.warn('[apiClient] backend has no customer-paid fields on FactoringItem yet — querying without them until deploy')
        factoringItemsHavePaid = false
        continue
      }
      if (!factoringItemsHaveTms || !fieldNamed(FACTORING_ITEM_V2_FIELDS, err)) throw err
      console.warn('[apiClient] backend has no TMS fields on FactoringItem yet — querying without them until deploy')
      factoringItemsHaveTms = false
    }
  }
}

/**
 * AppSync hands an `a.json()` column back as a JSON *string*, so the three JSON columns
 * on a FactoringItem have to be parsed before anything can read a property off them.
 * A column that will not parse is dropped rather than thrown: one malformed cached
 * readiness must not blank the whole factoring queue.
 */
const FACTORING_JSON_FIELDS = ['otrManualFields', 'otrReadiness', 'otrDocsUploaded', 'manualSteps', 'otrPriorInvoices'] as const

function parseFactoringJson(item: FactoringItem): FactoringItem {
  const out = { ...item } as unknown as Record<string, unknown>
  for (const field of FACTORING_JSON_FIELDS) {
    const value = out[field]
    if (typeof value !== 'string') continue
    try {
      out[field] = JSON.parse(value)
    } catch {
      console.warn('[factoring] could not parse', field, 'on', item.id)
      out[field] = null
    }
  }
  return out as unknown as FactoringItem
}

/** Fetch every FactoringItem page so direct DynamoDB email inserts are never missed. */
export async function listFactoringItems(): Promise<FactoringItem[]> {
  return readFactoring(async (fields) => {
    const items: FactoringItem[] = []
    let nextToken: string | null = null
    do {
      const result = await client.graphql({
        query: `query ListFactoringItems($nextToken: String) { listFactoringItems(limit: 1000, nextToken: $nextToken) { items { ${fields} } nextToken } }`,
        variables: { nextToken },
      }) as { data: { listFactoringItems: { items: (FactoringItem | null)[]; nextToken?: string | null } } }
      const page = result.data.listFactoringItems
      for (const item of page.items ?? []) {
        if (item) items.push(parseFactoringJson(item))
      }
      nextToken = page.nextToken ?? null
    } while (nextToken)
    return items
  })
}

/** One OTR queue row by id (the PRO), or null when it is gone. */
export async function getFactoringItem(id: string): Promise<FactoringItem | null> {
  return readFactoring(async (fields) => {
    const result = await client.graphql({
      query: `query GetFactoringItem($id: ID!) { getFactoringItem(id: $id) { ${fields} } }`,
      variables: { id },
    }) as { data: { getFactoringItem: FactoringItem | null } }
    const item = result.data.getFactoringItem
    return item ? parseFactoringJson(item) : null
  })
}

/** MOVE_TO_MANUAL_INVOICE: an OTR-rejected load back to Ready to invoice, and its customer to manual invoice. */
export async function moveToManualInvoice(input: { factoringItemId: string }): Promise<{
  proNumber: string; orderId: string; customerId: string; voidedInvoice: string | null; note: string
  /** The invoice that stays on the books, now manual (it is owed until paid, credited, written off or voided). Null when the load had no live invoice. */
  keptInvoiceId?: string | null
}> {
  return financeAction('MOVE_TO_MANUAL_INVOICE', input)
}

/** Staff may update status; email intake owns creation. */
export async function updateFactoringItem(
  id: string,
  patch: { status: FactoringItemStatus },
): Promise<FactoringItem> {
  return readFactoring(async (fields) => {
    const result = await client.graphql({
      query: `mutation UpdateFactoringItem($input: UpdateFactoringItemInput!) { updateFactoringItem(input: $input) { ${fields} } }`,
      variables: { input: { id, ...patch } },
    }) as { data: { updateFactoringItem: FactoringItem } }
    return parseFactoringJson(result.data.updateFactoringItem)
  })
}

/**
 * Write the field values a human typed on a factoring queue row.
 *
 * These are the top precedence tier in src/lib/otrInvoice.ts, which existed with no
 * writer at all: the queue could show a field as missing and offer no way to supply
 * it. Overrides replace the whole map, so the caller merges first; a value trimmed to
 * empty is removed rather than stored blank, so clearing a bad entry falls back to
 * whatever the load or the rate confirmation says.
 *
 * The column is `a.json()`, which AppSync expects as a JSON string on the way in.
 */
export async function setFactoringManualFields(
  id: string,
  fields: Record<string, string>,
): Promise<FactoringItem> {
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(fields)) {
    const v = (value ?? '').trim()
    if (v) cleaned[key] = v
  }
  return readFactoring(async (selection) => {
    const result = await client.graphql({
      query: `mutation UpdateFactoringItem($input: UpdateFactoringItemInput!) { updateFactoringItem(input: $input) { ${selection} } }`,
      variables: { input: { id, otrManualFields: JSON.stringify(cleaned) } },
    }) as { data: { updateFactoringItem: FactoringItem } }
    return parseFactoringJson(result.data.updateFactoringItem)
  })
}

/** The model authorizes deletion only for the Cognito ADMIN group. */
export async function deleteFactoringItem(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteFactoringItem($input: DeleteFactoringItemInput!) { deleteFactoringItem(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Vendor profiles (Ryne 2026-12-08) ────────────────────────────────────────
const VENDOR_PROFILE_FIELDS = `
  id name nameKey aliases paymentMethod autopayAmountCents autopayDay paidBy payableTo payableToNote grokbotAutoSend isMaintenance
  contactEmail remitEmail remitAddress accountNumber notes archivedAt createdAt updatedAt
`

export async function listVendorProfiles(): Promise<VendorProfile[]> {
  const items: VendorProfile[] = []
  let nextToken: string | null = null
  do {
    const result = await client.graphql({
      query: `query ListVendorProfiles($nextToken: String) { listVendorProfiles(limit: 1000, nextToken: $nextToken) { items { ${VENDOR_PROFILE_FIELDS} } nextToken } }`,
      variables: { nextToken },
    }) as { data: { listVendorProfiles: { items: (VendorProfile | null)[]; nextToken?: string | null } } }
    const page = result.data.listVendorProfiles
    for (const item of page.items) if (item) items.push(item)
    nextToken = page.nextToken ?? null
  } while (nextToken)
  return items
}

export type VendorProfileInput = Partial<Omit<VendorProfile, 'id' | 'createdAt' | 'updatedAt' | 'nameKey'>> & { name: string }

export async function createVendorProfile(input: VendorProfileInput): Promise<VendorProfile> {
  const result = await client.graphql({
    query: `mutation CreateVendorProfile($input: CreateVendorProfileInput!) { createVendorProfile(input: $input) { ${VENDOR_PROFILE_FIELDS} } }`,
    variables: { input: { ...input, nameKey: vendorKey(input.name) } },
  }) as { data: { createVendorProfile: VendorProfile } }
  return result.data.createVendorProfile
}

export async function updateVendorProfile(id: string, patch: Partial<VendorProfileInput>): Promise<VendorProfile> {
  const result = await client.graphql({
    query: `mutation UpdateVendorProfile($input: UpdateVendorProfileInput!) { updateVendorProfile(input: $input) { ${VENDOR_PROFILE_FIELDS} } }`,
    variables: { input: { id, ...patch, ...(patch.name ? { nameKey: vendorKey(patch.name) } : {}) } },
  }) as { data: { updateVendorProfile: VendorProfile } }
  return result.data.updateVendorProfile
}

// ── Vendor accounts payable ──────────────────────────────────────────────────

const VENDOR_PAYABLE_FIELDS = `
  id status source statementPayableId sourceInvoiceId sourceMessageId subject vendor invoiceNumber
  amount invoiceDate dueDate vendorEmail confirmationSentAt confirmationSentTo extractedAt extractionNote description fromEmail attachments receivedAt payAsap
  paymentMethod paymentDate paymentReference paidBy paidAt apInboxItemId apInboxSourceUrl createdAt updatedAt
`
type VendorPayableRecord = Omit<VendorPayable, 'attachments'> & {
  attachments?: VendorApAttachment[] | string | null
}

function vendorPayableFromRecord(record: VendorPayableRecord): VendorPayable {
  const attachments = typeof record.attachments === 'string'
    ? JSON.parse(record.attachments) as VendorApAttachment[]
    : record.attachments ?? []
  return { ...record, attachments }
}

export async function listVendorPayables(): Promise<VendorPayable[]> {
  const items: VendorPayable[] = []
  let nextToken: string | null = null
  do {
    const result = await client.graphql({
      query: `query ListVendorPayables($nextToken: String) { listVendorPayables(limit: 1000, nextToken: $nextToken) { items { ${VENDOR_PAYABLE_FIELDS} } nextToken } }`,
      variables: { nextToken },
    }) as { data: { listVendorPayables: { items: (VendorPayableRecord | null)[]; nextToken?: string | null } } }
    const page = result.data.listVendorPayables
    for (const item of page.items) if (item) items.push(vendorPayableFromRecord(item))
    nextToken = page.nextToken ?? null
  } while (nextToken)
  return items
}

export async function getVendorPayable(id: string): Promise<VendorPayable> {
  const result = await client.graphql({
    query: `query GetVendorPayable($id: ID!) { getVendorPayable(id: $id) { ${VENDOR_PAYABLE_FIELDS} emailBody } }`,
    variables: { id },
  }) as { data: { getVendorPayable: VendorPayableRecord | null } }
  if (!result.data.getVendorPayable) throw new Error('This invoice is no longer in Vendor AP. Refresh the queue.')
  return vendorPayableFromRecord(result.data.getVendorPayable)
}

async function vendorPayableAction(
  action: 'SEND_MAINTENANCE' | 'UPDATE_DETAILS' | 'COMPLETE' | 'REOPEN' | 'SET_ATTACHMENTS',
  args: { id?: string; maintenanceInvoiceId?: string; input?: object },
): Promise<{ item: VendorPayable; duplicate: boolean }> {
  try {
    const result = await client.graphql({
      query: `mutation ManageVendorPayable($action: String!, $id: ID, $maintenanceInvoiceId: ID, $input: AWSJSON) {
        manageVendorPayable(action: $action, id: $id, maintenanceInvoiceId: $maintenanceInvoiceId, input: $input)
      }`,
      variables: { ...args, action, input: args.input ? JSON.stringify(args.input) : undefined },
    }) as { data: { manageVendorPayable: string | { item: VendorPayableRecord; duplicate?: boolean } } }
    const raw = result.data.manageVendorPayable
    const value = typeof raw === 'string' ? JSON.parse(raw) as { item: VendorPayableRecord; duplicate?: boolean } : raw
    if (!value?.item) throw new Error('Vendor AP did not return the saved invoice. Refresh and try again.')
    return { item: vendorPayableFromRecord(value.item), duplicate: value.duplicate === true }
  } catch (err) {
    throw new Error(vendorApErrorMessage(err), { cause: err })
  }
}

/** Vendor AP mutations surface the Lambda's own message; nothing here is a screenshot import. */
function vendorApErrorMessage(err: unknown): string {
  return graphqlErrorText(err) || 'Vendor AP request failed. Refresh the queue and try again.'
}

/**
 * A vendor was just tagged maintenance: its unpaid e-mailed bills that have an amount also go to Fleet > Invoices for Jason to allocate.
 * Returns how many went and how many had no amount yet.
 */
export async function routeMaintenanceVendor(vendor: string, aliases: readonly string[] = []): Promise<{ routed: number; skippedNoAmount: number }> {
  try {
    const result = await client.graphql({
      query: `mutation ManageVendorPayable($action: String!, $input: AWSJSON) { manageVendorPayable(action: $action, input: $input) }`,
      variables: { action: 'ROUTE_MAINTENANCE_VENDOR', input: JSON.stringify({ vendor, aliases }) },
    }) as { data: { manageVendorPayable: string | { routed: number; skippedNoAmount: number } } }
    const raw = result.data.manageVendorPayable
    const value = typeof raw === 'string' ? JSON.parse(raw) as { routed: number; skippedNoAmount: number } : raw
    return { routed: value?.routed ?? 0, skippedNoAmount: value?.skippedNoAmount ?? 0 }
  } catch (err) {
    throw new Error(vendorApErrorMessage(err), { cause: err })
  }
}

/** One remittance e-mail for several paid bills, to the addresses given. Rejects with the reason when it could not be sent. */
export async function sendVendorRemittance(ids: readonly string[], to: readonly string[], payee: string): Promise<{ sent: number; to: string[] }> {
  try {
    const result = await client.graphql({
      query: `mutation ManageVendorPayable($action: String!, $input: AWSJSON) { manageVendorPayable(action: $action, input: $input) }`,
      variables: { action: 'SEND_REMITTANCE', input: JSON.stringify({ ids, to, payee }) },
    }) as { data: { manageVendorPayable: string | { sent: number; to: string[] } } }
    const raw = result.data.manageVendorPayable
    const value = typeof raw === 'string' ? JSON.parse(raw) as { sent: number; to: string[] } : raw
    return { sent: value?.sent ?? 0, to: value?.to ?? [] }
  } catch (err) {
    throw new Error(vendorApErrorMessage(err), { cause: err })
  }
}

export async function sendMaintenanceInvoiceToVendorAp(maintenanceInvoiceId: string): Promise<{ item: VendorPayable; duplicate: boolean }> {
  return vendorPayableAction('SEND_MAINTENANCE', { maintenanceInvoiceId })
}

export async function updateVendorPayable(id: string, patch: VendorPayableDetails, expectedUpdatedAt: string): Promise<VendorPayable> {
  return (await vendorPayableAction('UPDATE_DETAILS', { id, input: { ...patch, expectedUpdatedAt } })).item
}

export async function completeVendorPayable(id: string, payment: VendorPayment, expectedUpdatedAt: string): Promise<VendorPayable> {
  return (await vendorPayableAction('COMPLETE', { id, input: { ...payment, expectedUpdatedAt } })).item
}

export async function reopenVendorPayable(id: string, expectedUpdatedAt: string): Promise<VendorPayable> {
  return (await vendorPayableAction('REOPEN', { id, input: { expectedUpdatedAt } })).item
}

export async function deleteVendorPayable(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteVendorPayable($input: DeleteVendorPayableInput!) { deleteVendorPayable(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

/**
 * Reads an e-mailed vendor invoice again (the AP workflow agent runs it from the top) and fills only
 * what the row still has blank. Answers once the reading is done; nothing is e-mailed or paid.
 */
export async function rereadVendorPayable(id: string): Promise<void> {
  await workflowAction<unknown>('REREAD_PAYABLE', { payableId: id })
}

/** Upload one invoice file for a Vendor AP bill. It is not on the bill until `setVendorPayableAttachments` lists it. */
export async function uploadVendorApFile(payableId: string, file: File): Promise<VendorApAttachment> {
  const safe = (file.name || 'invoice.pdf').replace(/[^\w.-]+/g, '_').slice(-120)
  const key = `vendor-ap-files/${payableId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`
  const contentType = file.type || (safe.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream')
  await uploadData({ path: key, data: file, options: { contentType } }).result
  return { key, name: file.name || safe, contentType, size: file.size }
}

/** Replace the bill's whole file list (add, swap or drop files). */
export async function setVendorPayableAttachments(id: string, attachments: VendorApAttachment[], expectedUpdatedAt: string): Promise<VendorPayable> {
  return (await vendorPayableAction('SET_ATTACHMENTS', { id, input: { attachments, expectedUpdatedAt } })).item
}

export async function getVendorApAttachmentUrl(key: string): Promise<string> {
  if (!key.startsWith('intake-pdfs/vendor-ap/') && !key.startsWith('vendor-ap-files/')) throw new Error('Invalid Vendor AP attachment')
  return getIntakePdfUrl(key)
}


// ── Team members / helpers ───────────────────────────────────────────────────━

/**
 * The task a NEEDS-TO-BE-MOVED appointment creates: an IntakeItem assigned to Dennis,
 * shown on the Appt Changes page. externalId carries load+stop so the record is
 * traceable; the timestamp suffix lets the same stop be re-flagged after a past task
 * was completed without colliding with it.
 */
export const APPT_MOVE_ASSIGNEE = 'dennis@bcatcorp.com'
export const APPT_MOVE_PREFIX = 'appt-move:'
export const APPT_TASK_PREFIX = 'appt-task:'

/**
 * A workflow task on the Appt Changes queue — used for the Batory ladder: Dennis's
 * "request pickup for 12pm" on load build, Ruben's "pick the delivery time", and
 * Dennis's "book the delivery for X" once Ruben has picked.
 */
export async function createApptTask(args: {
  loadId: string
  kind: 'request_pickup' | 'pick_delivery_time' | 'book_delivery'
  assignee: string
  subject: string
  bodyText: string
  aljexId?: string | null
}): Promise<IntakeItem> {
  const result = await client.graphql({
    query: `mutation CreateIntakeItem($input: CreateIntakeItemInput!) { createIntakeItem(input: $input) { ${INTAKE_FIELDS} } }`,
    variables: {
      input: {
        source: 'IVAN_CARTAGE', status: 'NEW',
        subject: args.subject, bodyText: args.bodyText,
        assignedTo: args.assignee, externalSource: 'manual',
        externalId: `${APPT_TASK_PREFIX}${args.kind}:${args.loadId}:${Date.now()}`,
        proNumber: args.aljexId ?? null, builtLoadId: args.loadId,
        receivedAt: new Date().toISOString(),
      },
    },
  }) as { data: { createIntakeItem: IntakeItem } }
  return result.data.createIntakeItem
}

export async function createApptMoveTask(args: {
  loadId: string
  stopId: string
  stopKind: 'pickup' | 'delivery'
  aljexId?: string | null
  pickupNumber?: string | null
  customer?: string | null
  location?: string | null
  apptLabel?: string | null
  actorName?: string | null
}): Promise<IntakeItem> {
  const kind = args.stopKind === 'delivery' ? 'Delivery' : 'Pickup'
  const ref = [args.aljexId ? `Pro# ${args.aljexId}` : null, args.customer].filter(Boolean).join(' · ')
  const result = await client.graphql({
    query: `mutation CreateIntakeItem($input: CreateIntakeItemInput!) { createIntakeItem(input: $input) { ${INTAKE_FIELDS} } }`,
    variables: {
      input: {
        source: 'IVAN_CARTAGE',
        status: 'NEW',
        subject: `Move ${kind.toLowerCase()} appt — ${ref || 'load'}`,
        bodyText: [
          `${kind} appointment needs to be MOVED.`,
          args.apptLabel ? `Currently booked: ${args.apptLabel}` : null,
          args.location ? `Location: ${args.location}` : null,
          args.pickupNumber ? `PU# ${args.pickupNumber}` : null,
          args.actorName ? `Flagged by ${args.actorName}` : null,
        ].filter(Boolean).join('\n'),
        assignedTo: APPT_MOVE_ASSIGNEE,
        externalSource: 'manual',
        externalId: `${APPT_MOVE_PREFIX}${args.loadId}:${args.stopId}:${Date.now()}`,
        proNumber: args.aljexId ?? null,
        builtLoadId: args.loadId,
        receivedAt: new Date().toISOString(),
      },
    },
  }) as { data: { createIntakeItem: IntakeItem } }
  return result.data.createIntakeItem
}

// ── Directory: customers, locations, divisions, settings ─────────────────────
//
// Every write goes through the tmsDirectoryActions Lambda (server-side invariants: CAS on
// updatedAt, no links to archived/merged records, geocode proof). Reads use the generated
// list queries. Errors propagate — a directory that fails to load must say so, not render
// empty.

export type { CustomerRecord, LocationRecord, Division, TmsSettings, GeocodeResult, AutocompleteSuggestion, LocationMergePreview, LocationMergeJob } from '@/types/tms'

const CUSTOMER_FIELDS_BASE = `
  id name contactName contactEmail contactPhone notes
  mcNumber dotNumber factored billingEmail billingContactName billingPhone billingAddress
  paymentTermsDays creditLimitCents creditHoldFlag requiredDocsForInvoice
  defaultDivisionKey defaultSalesRepId aliases normalizedName active apptWorkflow invoiceChannel mergedIntoId
  createdAt updatedAt
`
const CUSTOMER_V2_FIELDS = [
  'status', 'statusReason', 'statusChangedAt', 'statusChangedBy', 'replacementCustomerId',
  'leadSource', 'industry', 'serviceTier', 'website',
  'freeCreditRequired', 'creditUsageWarningBps', 'maxDaysLate',
  'contacts', 'billToParties', 'requiredReferences', 'chargeCodeOverrides', 'defaultCharges',
  'pricingDefaults', 'quotingDefaults',
  'rateConTerms', 'teamKey', 'operatedById', 'accountOwnerIds',
  'invoiceFrequency', 'visibilityPrefs', 'gpSplitBps',
]
// Step J's per-customer integration pointers. Its own flag, like the settings
// generations above: a backend without them keeps serving every v2 field.
const CUSTOMER_V3_FIELDS = ['project44CustomerId', 'hubspotId', 'ediSettings', 'haulpayDebtorId']
// Step K's per-party AI memory. Its own flag again: a backend that predates the field
// must keep serving every v3 field rather than losing the whole directory.
const CUSTOMER_V4_FIELDS = ['aiMemory']
// Step P3's flow defaults: the carrier queue, the margin, the required-field list and
// the check-call plan a new load for this customer inherits. Its own flag again, so a
// backend that predates Step P keeps serving every v4 field.
const CUSTOMER_V5_FIELDS = [
  'defaultCarrierTeamKey', 'defaultCarrierRepId', 'marginTargetBps', 'marginFloorBps',
  'quoteAutoReply', 'requiredLoadFields', 'checkCallPlan',
]
// Step V: the default tracker a new shipment inherits and the automation policy override.
const CUSTOMER_V6_FIELDS = ['defaultTrackerId', 'trackingAutomation', 'trackingMode', 'trackingMethod', 'driverSmsTarget']
const CUSTOMER_JSON_FIELDS: (keyof CustomerRecord)[] = ['billingAddress', 'contacts', 'billToParties', 'requiredReferences', 'chargeCodeOverrides', 'defaultCharges', 'pricingDefaults', 'quotingDefaults', 'visibilityPrefs', 'ediSettings', 'aiMemory', 'checkCallPlan', 'trackingAutomation']
let customersHaveV2 = true
let customersHaveV3 = true
let customersHaveV4 = true
let customersHaveV5 = true
let customersHaveV6 = true
// Aljex-exit: the legacy flag (imported, terms/credit not reviewed yet).
const CUSTOMER_V7_FIELDS = ['legacyImported', 'legacySource']
let customersHaveV7 = true
// Step AP: the per-customer Load Review requirements.
const CUSTOMER_V8_FIELDS = ['reviewRequirements']
let customersHaveV8 = true
// The billing setup the list, badges and chips read: never selected before, so every row looked unset.
const CUSTOMER_V9_FIELDS = ['billingMethod', 'apEmail', 'apEmailsExtra', 'noaEmail', 'invoiceCopyEmails', 'billingNeedsReview']
let customersHaveV9 = true
// Broker or shipper (Ryne 2026-11-14): only a factored broker needs an MC.
const CUSTOMER_V10_FIELDS = ['customerType']
let customersHaveV10 = true
const customerFields = () => [
  CUSTOMER_FIELDS_BASE,
  customersHaveV2 ? CUSTOMER_V2_FIELDS.join(' ') : '',
  customersHaveV3 ? CUSTOMER_V3_FIELDS.join(' ') : '',
  customersHaveV4 ? CUSTOMER_V4_FIELDS.join(' ') : '',
  customersHaveV5 ? CUSTOMER_V5_FIELDS.join(' ') : '',
  customersHaveV6 ? CUSTOMER_V6_FIELDS.join(' ') : '',
  customersHaveV7 ? CUSTOMER_V7_FIELDS.join(' ') : '',
  customersHaveV8 ? CUSTOMER_V8_FIELDS.join(' ') : '',
  customersHaveV9 ? CUSTOMER_V9_FIELDS.join(' ') : '',
  customersHaveV10 ? CUSTOMER_V10_FIELDS.join(' ') : '',
].filter(Boolean).join(' ')

const LOCATION_FIELDS = `
  id name city customerName apptContactName apptContactEmail apptContactPhone notes
  street state zip country lat lng timezone geohash6 placeId geocodedAt geocodeExpiresAt
  facilityType hours apptRule apptLeadTimeHours dockNotes lumperNotes detentionNotes
  contacts driverNotes customerIds aliases normalizedName normalizedAddress mergedIntoId mergeJobId active
  createdAt updatedAt
`
const DIVISION_FIELDS = `
  id key name legalName mcNumber dotNumber scac remitToName remitToAddress remitToEmail
  invoicePrefix fleetGroup active
  taxId phone physicalAddress primaryContact billingContact payablesContact
  termsUrl paymentInstructions invoiceVerbiage logoKey isPrimary
  createdAt updatedAt
`
const DIVISION_JSON_FIELDS: (keyof Division)[] = ['remitToAddress', 'physicalAddress', 'primaryContact', 'billingContact', 'payablesContact', 'paymentInstructions']

const TMS_SETTINGS_FIELDS_BASE = `id marginFloorBps defaultPaymentTermsDays accessorialCodes loadStatusRules invoiceNumberFormat autoClearPastAppts createdAt updatedAt`
const TMS_SETTINGS_V2_FIELDS = [
  'defaultCreditLimitCents', 'defaultFreeCreditRequired', 'defaultCreditUsageWarningBps', 'defaultMaxDaysLate',
  'requireCustomerApproval', 'defaultRequiredDocs', 'defaultRequiredReferences', 'chargeCodes', 'rateConTerms',
]
// Step B's settings. A separate flag from V2 so a backend that has the credit fields
// but not these keeps serving the credit ones instead of losing both.
const TMS_SETTINGS_V3_FIELDS = [
  'shipmentPrefix', 'nextShipmentNumber', 'cancelDeleteAdminOnly',
  'arUnbilledStage', 'apInReviewStage', 'defaultMode',
]
// Step C's carrier booking settings. Its own flag again, for the same reason.
const TMS_SETTINGS_V4_FIELDS = [
  'allowedCarrierStatuses', 'requireCarrierApproval', 'requiredCarrierDocs',
  'bookingRequiredFields', 'defaultCarrierTermsDays', 'quickPayTiers',
  'rateConExpiryHours', 'rateConRequiredFields', 'insuranceWarnDays',
]
// Step D's tracking and check-call settings. Same treatment once more.
const TMS_SETTINGS_V5_FIELDS = [
  'checkCallDefaultIntervalHours', 'checkCallGraceMinutes', 'checkCallNotifyChannel',
  'checkCallSlackChannelId', 'trackingLinkExpiryHours', 'customerLinkExpiryDays',
  'customerLinkShowsCarrier', 'customerLinkShowsPosition', 'trackingContact', 'trackingSmsTemplate',
]
// Step E's document and notice settings. Its own flag again, for the same reason.
const TMS_SETTINGS_V6_FIELDS = [
  'milestoneNoticesEnabled', 'podRequestEnabled', 'requiredCarrierUploadTypes', 'uploadLinkExpiryDays',
  'milestoneEmailTemplate', 'podRequestEmailTemplate', 'bolTerms', 'documentDeleteAdminOnly',
]
// Step F's AR settings. Its own flag again, for the same reason.
const TMS_SETTINGS_V7_FIELDS = [
  'nextInvoiceNumber', 'invoiceTerms', 'invoiceEmailTemplate', 'invoiceAttachTypes',
  'factorRemitTo', 'factorFeeBps', 'payDiffAutoAcceptCents', 'payAcceptAsEntered', 'arPostingAdminOnly', 'invoiceBatchEmail',
]
// Step G's AP settings. Its own flag again, for the same reason.
const TMS_SETTINGS_V8_FIELDS = [
  'apApprovalAdminOnly', 'apPostingAdminOnly', 'apRequireSignedRateCon',
  'remittanceEmailTemplate', 'remittanceCcEmails', 'apBillDocsRequired', 'chaseAch',
]
// Step H's quotes & rates settings. Its own flag again, for the same reason.
const TMS_SETTINGS_V9_FIELDS = [
  'hoursToQuote', 'offerExpiryHours', 'quoteNumberFormat', 'nextQuoteNumber',
  'quoteEmailTemplate', 'counterEmailTemplate', 'offerRequestEmailTemplate',
  'quoteTermsText', 'quoteBelowMinMarginAdminOnly', 'quoteOffersCarrierSeesBookNow',
]
// Step I's teams, view limits and commission settings. Its own flag again, for the same reason.
const TMS_SETTINGS_V10_FIELDS = [
  'teams', 'limitCustomerRepView', 'limitCarrierRepView',
  'commissionsEnabled', 'commissionTrigger', 'commissionPlans', 'commissionPaySchedule',
  'commissionApprovalAdminOnly', 'commissionPayAdminOnly',
]
// Step J's integration settings: the shared tracking toggles nothing reads until a
// tracking provider is live, the postal-code aliases the lane key consults, and the two
// pointers the integration pages store. Its own flag again, for the same reason.
const TMS_SETTINGS_V11_FIELDS = [
  'trackByDefault', 'autoStatusFromGeofence', 'trackingIntervalMin', 'trackingDurationHours',
  'postalCodeAliases', 'hubspotPortalId', 'integrationsNotifyChannel',
]
// Step K's AI agent settings: the one human-edited blob the workflow agent reads and
// never writes. Its own flag again, for the same reason.
const TMS_SETTINGS_V12_FIELDS = ['aiAgents']
// Step P3's org defaults: the target margin (and its per-mode overrides), the required
// fields a built load must carry, the org check-call plan and the demo seed's stamp.
const TMS_SETTINGS_V13_FIELDS = [
  'marginTargetBps', 'marginTargetBpsByMode', 'quoteAutoReplyDefault',
  'defaultRequiredLoadFields', 'defaultCheckCallPlan', 'demoSeedVersion', 'demoSeededAt',
]
// My Brokerage (Step L): branding, customer settings, carrier documents,
// consolidation, notifications, and org payment terms.
const TMS_SETTINGS_V14_FIELDS = [
  'brandLogoSquareKey', 'brandLogoWideKey', 'brandLogoDocumentKey', 'brandAccent', 'brandTheme',
  'brandSenders', 'emailSignatureTemplate', 'whiteLabel', 'customerPortalDefaults', 'customerTags',
  'rateConTemplate', 'carrierAgreementTemplate', 'consolidationRules', 'notificationSubscriptions',
  'notificationWebhooks', 'notificationDefaults', 'paymentTerms',
]
// Step V: the tracking automation policy. Its own flag again, for the same reason.
const TMS_SETTINGS_V15_FIELDS = ['trackingAutomation']
// Step AP: the org default Load Review requirements. Its own flag again, for the same reason.
const TMS_SETTINGS_V16_FIELDS = ['reviewRequirements']
// Step AW: company-wide invoice always-copy list, the Aljex cutoff and sales rep by division. Its own flag again.
const TMS_SETTINGS_V17_FIELDS = ['invoiceAlwaysCopyEmails', 'aljexCutoffAt', 'divisionSalesReps']
// Check-call cadence texts wait while the driver updates automatically. Its own flag again.
const TMS_SETTINGS_V18_FIELDS = ['checkCallSkipWhenDriverActive']
// Settings > Progress steps. Its own flag again, so a backend without it keeps serving everything else.
const TMS_SETTINGS_V19_FIELDS = ['progressSteps']
// Dispatch > Empty trucks: the daily value of an idle truck. Its own flag again.
const TMS_SETTINGS_V20_FIELDS = ['emptyTruckDailyValueCents']
const TMS_SETTINGS_JSON_FIELDS: (keyof TmsSettings)[] = ['accessorialCodes', 'loadStatusRules', 'defaultRequiredReferences', 'chargeCodes', 'quickPayTiers', 'trackingContact', 'factorRemitTo', 'teams', 'commissionPlans', 'commissionPaySchedule', 'postalCodeAliases', 'aiAgents', 'marginTargetBpsByMode', 'defaultCheckCallPlan', 'brandSenders', 'whiteLabel', 'customerPortalDefaults', 'customerTags', 'rateConTemplate', 'carrierAgreementTemplate', 'consolidationRules', 'notificationSubscriptions', 'notificationWebhooks', 'notificationDefaults', 'paymentTerms', 'trackingAutomation', 'divisionSalesReps', 'progressSteps', 'chaseAch']
let settingsHaveV2 = true
let settingsHaveV3 = true
let settingsHaveV4 = true
let settingsHaveV5 = true
let settingsHaveV6 = true
let settingsHaveV7 = true
let settingsHaveV8 = true
let settingsHaveV9 = true
let settingsHaveV10 = true
let settingsHaveV11 = true
let settingsHaveV12 = true
let settingsHaveV13 = true
let settingsHaveV14 = true
let settingsHaveV15 = true
let settingsHaveV16 = true
let settingsHaveV17 = true
let settingsHaveV18 = true
let settingsHaveV19 = true
let settingsHaveV20 = true
const tmsSettingsFields = () => [
  TMS_SETTINGS_FIELDS_BASE,
  settingsHaveV2 ? TMS_SETTINGS_V2_FIELDS.join(' ') : '',
  settingsHaveV3 ? TMS_SETTINGS_V3_FIELDS.join(' ') : '',
  settingsHaveV4 ? TMS_SETTINGS_V4_FIELDS.join(' ') : '',
  settingsHaveV5 ? TMS_SETTINGS_V5_FIELDS.join(' ') : '',
  settingsHaveV6 ? TMS_SETTINGS_V6_FIELDS.join(' ') : '',
  settingsHaveV7 ? TMS_SETTINGS_V7_FIELDS.join(' ') : '',
  settingsHaveV8 ? TMS_SETTINGS_V8_FIELDS.join(' ') : '',
  settingsHaveV9 ? TMS_SETTINGS_V9_FIELDS.join(' ') : '',
  settingsHaveV10 ? TMS_SETTINGS_V10_FIELDS.join(' ') : '',
  settingsHaveV11 ? TMS_SETTINGS_V11_FIELDS.join(' ') : '',
  settingsHaveV12 ? TMS_SETTINGS_V12_FIELDS.join(' ') : '',
  settingsHaveV13 ? TMS_SETTINGS_V13_FIELDS.join(' ') : '',
  settingsHaveV14 ? TMS_SETTINGS_V14_FIELDS.join(' ') : '',
  settingsHaveV15 ? TMS_SETTINGS_V15_FIELDS.join(' ') : '',
  settingsHaveV16 ? TMS_SETTINGS_V16_FIELDS.join(' ') : '',
  settingsHaveV17 ? TMS_SETTINGS_V17_FIELDS.join(' ') : '',
  settingsHaveV18 ? TMS_SETTINGS_V18_FIELDS.join(' ') : '',
  settingsHaveV19 ? TMS_SETTINGS_V19_FIELDS.join(' ') : '',
  settingsHaveV20 ? TMS_SETTINGS_V20_FIELDS.join(' ') : '',
].filter(Boolean).join(' ')
const fieldNamed = (names: string[], err: unknown) => {
  const msg = safeStringify(err)
  return names.some((f) => new RegExp(`['"]${f}['"]`).test(msg))
}
const MERGE_JOB_FIELDS = `id sourceId targetId status processedCount remainingCount error createdAt updatedAt`
const IMPORT_JOB_FIELDS = `
  id entity status fileName fileHash rowCount errorKey dryRun note createdBy appliedAt appliedBy createdAt updatedAt
`
const IMPORT_JOB_JSON_FIELDS: (keyof ImportJob)[] = ['mapping', 'counts']

// Both custom-op wrappers rethrow AppSync's `{errors:[…]}` payload as an Error carrying
// the Lambda's message, so every caller's toast shows the real reason, not `[object Object]`.
async function directoryAction<T>(action: string, input: unknown): Promise<T> {
  let r: { data: { tmsDirectoryActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsDirectoryActions($action: String!, $input: AWSJSON!) { tmsDirectoryActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsDirectoryActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = unwrapJson(r.data.tmsDirectoryActions)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

// Step N1: Aljex bulk import. Same error-rethrow contract as directoryAction.
async function aljexImportAction<T>(action: string, input: unknown): Promise<T> {
  let r: { data: { tmsAljexImport: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsAljexImport($action: String!, $input: AWSJSON!) { tmsAljexImport(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsAljexImport: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = unwrapJson(r.data.tmsAljexImport)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

/** AWSJSON columns arrive as strings through the generated list queries. */
function unwrapJsonFields<T extends object>(row: T, keys: (keyof T)[]): T {
  const out = { ...row }
  for (const key of keys) if (out[key] != null) out[key] = unwrapJson(out[key]) as T[typeof key]
  return out
}

async function listAll<T>(name: string, fields: string, limit: number): Promise<T[]> {
  const rows: T[] = []
  let nextToken: string | null = null
  do {
    const r = await client.graphql({
      query: `query ${name}($nextToken: String) { ${name}(limit: ${limit}, nextToken: $nextToken) { items { ${fields} } nextToken } }`,
      variables: { nextToken },
    }) as { data: Record<string, { items: (T | null)[]; nextToken?: string | null }> }
    const page = r.data[name]
    for (const item of page.items) if (item) rows.push(item)
    nextToken = page.nextToken ?? null
  } while (nextToken)
  return rows
}

// Customer.apptWorkflow decides the appointment ladder for every load linked to it. The
// policy is stamped onto loads at read time (never persisted) so the calendar, Appts
// board and drawer read one field; this map is refreshed by every customer read/write.
const customerPolicies: Record<string, CustomerRecord['apptWorkflow']> = {}
function rememberCustomerPolicy(c: CustomerRecord): CustomerRecord {
  customerPolicies[c.id] = c.apptWorkflow ?? null
  return c
}
/** Stamp the linked customer's appointment policy (from the last customer read) onto a load. */
export function withCustomerPolicy<T extends Pick<Load, 'customerId' | 'customerApptWorkflow'>>(load: T): T {
  return { ...load, customerApptWorkflow: load.customerId ? customerPolicies[load.customerId] ?? null : null }
}

/** Active customers only unless asked; archived and merged records stay out of pickers. */
export async function listCustomers(opts?: { includeArchived?: boolean }): Promise<CustomerRecord[]> {
  // One fetch of the archived superset serves both views: the filter below is what the
  // uncached read always did client-side.
  const rows = await cachedDirectory('customers', fetchAllCustomers)
  return opts?.includeArchived ? rows : rows.filter(isActiveDirectoryRecord)
}
async function fetchAllCustomers(): Promise<CustomerRecord[]> {
  const run = async () => (await listAll<CustomerRecord>('listCustomers', customerFields(), 1000))
    .map((c) => rememberCustomerPolicy(unwrapJsonFields(c, CUSTOMER_JSON_FIELDS)))

  for (let attempt = 0; ; attempt++) {
    try {
      const rows = await run()
      return rows
    } catch (err) {
      if (attempt >= 8) throw err
      if (customersHaveV10 && fieldNamed(CUSTOMER_V10_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer type yet — querying without it until deploy')
        customersHaveV10 = false
        continue
      }
      if (customersHaveV9 && fieldNamed(CUSTOMER_V9_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer billing setup fields yet — querying without them until deploy')
        customersHaveV9 = false
        continue
      }
      if (customersHaveV8 && fieldNamed(CUSTOMER_V8_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer review requirements yet — querying without them until deploy')
        customersHaveV8 = false
        continue
      }
      if (customersHaveV7 && fieldNamed(CUSTOMER_V7_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer legacy flag yet — querying without it until deploy')
        customersHaveV7 = false
        continue
      }
      if (customersHaveV6 && fieldNamed(CUSTOMER_V6_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer tracker/automation fields yet — querying without them until deploy')
        customersHaveV6 = false
        continue
      }
      if (customersHaveV5 && fieldNamed(CUSTOMER_V5_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer flow defaults yet — querying without them until deploy')
        customersHaveV5 = false
        continue
      }
      if (customersHaveV4 && fieldNamed(CUSTOMER_V4_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer AI memory yet — querying without it until deploy')
        customersHaveV4 = false
        continue
      }
      if (customersHaveV3 && fieldNamed(CUSTOMER_V3_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer integration fields yet — querying without them until deploy')
        customersHaveV3 = false
        continue
      }
      if (customersHaveV2 && fieldNamed(CUSTOMER_V2_FIELDS, err)) {
        console.warn('[apiClient] backend has no Customer v2 fields yet — querying without them until deploy')
        customersHaveV2 = false
        continue
      }
      throw err
    }
  }
}
export async function createCustomer(input: Omit<CustomerRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<CustomerRecord> {
  return rememberCustomerPolicy(await directoryAction<CustomerRecord>('UPSERT_CUSTOMER', input))
}
/** `expectedUpdatedAt` = the record the caller last saw; the server refuses stale writes. */
/**
 * A customer edit. `changeReason` is recorded on the customer's History and is required by the
 * server when payment method, terms, factoring or a billing/invoice e-mail changes;
 * `changeSource` names where the edit was made (defaults to "Customer profile").
 */
export type CustomerPatch = Partial<Omit<CustomerRecord, 'id' | 'createdAt' | 'updatedAt'>> & { changeReason?: string; changeSource?: string }
/**
 * A customer's billing method decides how its unsent invoices go out, but each draft copied it when it was made. After a
 * save that names the method, the drafts follow (best effort, in the background: a person without Invoicing access, or a
 * draft the factor's gate refuses, simply leaves it as it was; the customer save has already succeeded).
 */
function followBillingMethod(saved: CustomerRecord, patch: CustomerPatch): void {
  if (!('billingMethod' in patch) && !('factored' in patch)) return
  void syncCustomerMethod(saved.id)
    .then((result) => {
      if (result.changed.length > 0 && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(INVOICE_METHOD_SYNCED_EVENT, { detail: { customerName: saved.name, ...result } }))
    })
    .catch((err) => console.warn('[customer] drafts did not follow the new billing method', err))
}
export async function updateCustomer(id: string, patch: CustomerPatch, expectedUpdatedAt: string): Promise<CustomerRecord> {
  const saved = rememberCustomerPolicy(await directoryAction<CustomerRecord>('UPSERT_CUSTOMER', { id, expectedUpdatedAt, ...patch }))
  followBillingMethod(saved, patch)
  return saved
}
/** Changes only the fields given; everything else on the customer keeps what is stored (Load Review's rail). */
export async function patchCustomer(id: string, patch: CustomerPatch, expectedUpdatedAt: string): Promise<CustomerRecord> {
  const saved = rememberCustomerPolicy(await directoryAction<CustomerRecord>('UPSERT_CUSTOMER', { ...patch, id, expectedUpdatedAt, patch: true }))
  followBillingMethod(saved, patch)
  return saved
}
export async function archiveCustomer(id: string, expectedUpdatedAt: string, changeReason?: string): Promise<CustomerRecord> {
  return rememberCustomerPolicy(await directoryAction<CustomerRecord>('ARCHIVE_CUSTOMER', { id, expectedUpdatedAt, ...(changeReason ? { changeReason } : {}) }))
}
// Admin customer removal (tms-directory-actions/customerDelete.ts): owner/ADMIN only, enforced server-side.
export interface CustomerLinkCount { key: string; label: string; count: number; blocking: boolean }
export interface CustomerDeletePreview {
  customer: { id: string; name: string; active: boolean }
  links: CustomerLinkCount[]
  blockingTotal: number
  canHardDelete: boolean
}
export async function previewDeleteCustomer(id: string): Promise<CustomerDeletePreview> {
  return directoryAction<CustomerDeletePreview>('PREVIEW_DELETE_CUSTOMER', { id })
}
export async function deleteCustomer(id: string, confirmName: string): Promise<{ deleted: boolean; id: string }> {
  return directoryAction<{ deleted: boolean; id: string }>('DELETE_CUSTOMER', { id, confirmName })
}
export interface CustomerMergeResult { status: 'DONE' | 'PARTIAL'; sourceId: string; targetId: string; moved: Record<string, number> }
/** Repeats the server's resumable merge until it reports DONE (each call stops before AppSync's 30 s limit). */
export async function mergeCustomer(sourceId: string, targetId: string, confirmName: string): Promise<CustomerMergeResult> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const out = await directoryAction<CustomerMergeResult>('MERGE_CUSTOMER', { sourceId, targetId, confirmName })
    if (out.status === 'DONE') return out
  }
  throw new Error('The merge is still moving records — run it again to finish')
}
export async function restoreCustomer(id: string): Promise<CustomerRecord> {
  return rememberCustomerPolicy(await directoryAction<CustomerRecord>('RESTORE_CUSTOMER', { id }))
}
/** The tracking mailbox and this shipment's thread address: what goes on CC when a rate con is sent by hand. */
export async function getTrackingMailbox(shipmentId: string): Promise<{ tracking: string; thread: string }> {
  return shipmentAction<{ tracking: string; thread: string }>('GET_TRACKING_MAILBOX', { shipmentId })
}

/** Status transitions go through a dedicated action so CAS and transition rules live server-side. */
export async function setCustomerStatus(
  id: string,
  expectedUpdatedAt: string,
  input: { status: CustomerRecord['status']; reason?: string; replacementCustomerId?: string },
): Promise<CustomerRecord> {
  return rememberCustomerPolicy(await directoryAction<CustomerRecord>('SET_CUSTOMER_STATUS', { id, expectedUpdatedAt, ...input }))
}

export async function listLocations(opts?: { includeArchived?: boolean }): Promise<LocationRecord[]> {
  const rows = await cachedDirectory('locations', fetchAllLocations)
  return opts?.includeArchived ? rows : rows.filter(isActiveDirectoryRecord)
}
async function fetchAllLocations(): Promise<LocationRecord[]> {
  // driverNotes is AWSJSON too: the driver app appends to it as a native list, and
  // AppSync hands that back as a JSON STRING. Left wrapped, the load drawer called
  // .map on it and blanked the page for every load touching that location.
  return (await listAll<LocationRecord>('listLocations', LOCATION_FIELDS, 1000)).map((l) => unwrapJsonFields(l, ['contacts', 'driverNotes']))
}
/**
 * Coordinates are accepted only with the `geocodeToken` the tmsGeocode call returned for
 * them; a plain postal address without coordinates is always fine.
 */
export async function createLocation(input: Omit<LocationRecord, 'id' | 'createdAt' | 'updatedAt'> & { geocodeToken?: string }): Promise<LocationRecord> {
  return directoryAction<LocationRecord>('UPSERT_LOCATION', input)
}
export async function updateLocation(id: string, patch: Partial<Omit<LocationRecord, 'id' | 'createdAt' | 'updatedAt'>> & { geocodeToken?: string }, expectedUpdatedAt: string): Promise<LocationRecord> {
  return directoryAction<LocationRecord>('UPSERT_LOCATION', { id, expectedUpdatedAt, ...patch })
}
export async function archiveLocation(id: string, expectedUpdatedAt: string): Promise<LocationRecord> {
  return directoryAction<LocationRecord>('ARCHIVE_LOCATION', { id, expectedUpdatedAt })
}

/** Staff remove one driver comment from a place. Returns the location as it now stands. */
export async function removeLocationDriverNote(locationId: string, note: { at: string; driverId?: string }): Promise<LocationRecord> {
  return unwrapJsonFields(await directoryAction<LocationRecord>('REMOVE_DRIVER_NOTE', { id: locationId, at: note.at, driverId: note.driverId }), ['contacts', 'driverNotes'])
}

// ── Location merge — a resumable job, never a single transaction ──────────────
export async function previewLocationMerge(sourceId: string, targetId: string): Promise<LocationMergePreview> {
  return directoryAction<LocationMergePreview>('PREVIEW_MERGE_LOCATIONS', { sourceId, targetId })
}
export async function startLocationMerge(sourceId: string, targetId: string): Promise<LocationMergeJob> {
  return directoryAction<LocationMergeJob>('MERGE_LOCATIONS', { sourceId, targetId })
}
export async function resumeLocationMerge(jobId: string): Promise<LocationMergeJob> {
  return directoryAction<LocationMergeJob>('RESUME_MERGE', { jobId })
}
export async function listLocationMergeJobs(): Promise<LocationMergeJob[]> {
  return listAll<LocationMergeJob>('listDirectoryMergeJobs', MERGE_JOB_FIELDS, 1000)
}

// ── Divisions & TMS settings (ADMIN writes; nothing is seeded with guessed values) ──
export async function listDivisions(): Promise<Division[]> {
  return (await listAll<Division>('listDivisions', DIVISION_FIELDS, 1000)).map((d) => unwrapJsonFields(d, DIVISION_JSON_FIELDS))
}
export async function saveDivision(input: Omit<Division, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }, expectedUpdatedAt?: string): Promise<Division> {
  return directoryAction<Division>('SAVE_DIVISION', { expectedUpdatedAt, ...input })
}
export async function getTmsSettings(): Promise<TmsSettings | null> {
  const run = async () => {
    const r = await client.graphql({
      query: `query GetTmsSettings { getTmsSettings(id: "default") { ${tmsSettingsFields()} } }`,
    }) as { data: { getTmsSettings: TmsSettings | null } }
    if (!r.data.getTmsSettings) return null
    const settings = unwrapJsonFields(r.data.getTmsSettings, TMS_SETTINGS_JSON_FIELDS)
    // The usual accessorial types are always on offer; whatever the company saved wins by code.
    return { ...settings, chargeCodes: withDefaultChargeCodes(settings.chargeCodes) } as TmsSettings
  }

  // Each generation drops on its own, so a backend missing only the newest group
  // keeps serving every older one.
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (err) {
      if (attempt >= 19) throw err
      if (settingsHaveV20 && fieldNamed(TMS_SETTINGS_V20_FIELDS, err)) {
        console.warn('[apiClient] backend has no empty-truck value setting yet — querying without it until deploy')
        settingsHaveV20 = false
        continue
      }
      if (settingsHaveV19 && fieldNamed(TMS_SETTINGS_V19_FIELDS, err)) {
        console.warn('[apiClient] backend has no progress-steps setting yet — querying without it until deploy')
        settingsHaveV19 = false
        continue
      }
      if (settingsHaveV18 && fieldNamed(TMS_SETTINGS_V18_FIELDS, err)) {
        console.warn('[apiClient] backend has no skip-text setting yet — querying without it until deploy')
        settingsHaveV18 = false
        continue
      }
      if (settingsHaveV17 && fieldNamed(TMS_SETTINGS_V17_FIELDS, err)) {
        console.warn('[apiClient] backend has no Step AW billing settings yet — querying without them until deploy')
        settingsHaveV17 = false
        continue
      }
      if (settingsHaveV16 && fieldNamed(TMS_SETTINGS_V16_FIELDS, err)) {
        console.warn('[apiClient] backend has no Load Review requirement settings yet — querying without them until deploy')
        settingsHaveV16 = false
        continue
      }
      if (settingsHaveV15 && fieldNamed(TMS_SETTINGS_V15_FIELDS, err)) {
        console.warn('[apiClient] backend has no tracking automation settings yet — querying without them until deploy')
        settingsHaveV15 = false
        continue
      }
      if (settingsHaveV14 && fieldNamed(TMS_SETTINGS_V14_FIELDS, err)) {
        console.warn('[apiClient] backend has no Step L My Brokerage fields yet — querying without them until deploy')
        settingsHaveV14 = false
        continue
      }
      if (settingsHaveV13 && fieldNamed(TMS_SETTINGS_V13_FIELDS, err)) {
        console.warn('[apiClient] backend has no Step P org defaults yet — querying without them until deploy')
        settingsHaveV13 = false
        continue
      }
      if (settingsHaveV12 && fieldNamed(TMS_SETTINGS_V12_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings AI agent fields yet — querying without them until deploy')
        settingsHaveV12 = false
        continue
      }
      if (settingsHaveV11 && fieldNamed(TMS_SETTINGS_V11_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings integration fields yet — querying without them until deploy')
        settingsHaveV11 = false
        continue
      }
      if (settingsHaveV10 && fieldNamed(TMS_SETTINGS_V10_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings commission fields yet — querying without them until deploy')
        settingsHaveV10 = false
        continue
      }
      if (settingsHaveV9 && fieldNamed(TMS_SETTINGS_V9_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings quote fields yet — querying without them until deploy')
        settingsHaveV9 = false
        continue
      }
      if (settingsHaveV8 && fieldNamed(TMS_SETTINGS_V8_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings AP fields yet — querying without them until deploy')
        settingsHaveV8 = false
        continue
      }
      if (settingsHaveV7 && fieldNamed(TMS_SETTINGS_V7_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings AR fields yet — querying without them until deploy')
        settingsHaveV7 = false
        continue
      }
      if (settingsHaveV6 && fieldNamed(TMS_SETTINGS_V6_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings document fields yet — querying without them until deploy')
        settingsHaveV6 = false
        continue
      }
      if (settingsHaveV5 && fieldNamed(TMS_SETTINGS_V5_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings tracking fields yet — querying without them until deploy')
        settingsHaveV5 = false
        continue
      }
      if (settingsHaveV4 && fieldNamed(TMS_SETTINGS_V4_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings carrier fields yet — querying without them until deploy')
        settingsHaveV4 = false
        continue
      }
      if (settingsHaveV3 && fieldNamed(TMS_SETTINGS_V3_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings shipment fields yet — querying without them until deploy')
        settingsHaveV3 = false
        continue
      }
      if (settingsHaveV2 && fieldNamed(TMS_SETTINGS_V2_FIELDS, err)) {
        console.warn('[apiClient] backend has no TmsSettings v2 fields yet — querying without them until deploy')
        settingsHaveV2 = false
        continue
      }
      throw err
    }
  }
}
type TmsSettingsPatch = Partial<Omit<TmsSettings, 'id' | 'createdAt' | 'updatedAt' | 'trackingAutomation'>>

/** Order-insensitive structural equality for the JSON-shaped values a settings row holds. */
function sameSettingValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const keys = Object.keys(ao)
  return keys.length === Object.keys(bo).length && keys.every((k) => k in bo && sameSettingValue(ao[k], bo[k]))
}

/**
 * Saves part of the one TmsSettings row. The server wants the row's `updatedAt` as an
 * optimistic-concurrency token the moment the row exists, but a page that loaded before the
 * row was first created holds no token (`expectedUpdatedAt` undefined = "there was no row").
 * When that save is refused with "expectedUpdatedAt is required", someone created the row in
 * between: refetch it and retry ONCE with its current token. This is never a silent overwrite:
 * if the new row already holds a different value for any field being saved, the caller sees the
 * same conflict error a stale token produces. Any other error, and a failed retry, propagate.
 */
export async function saveTmsSettings(patch: TmsSettingsPatch, expectedUpdatedAt?: string): Promise<TmsSettings> {
  try {
    return await directoryAction<TmsSettings>('SAVE_SETTINGS', { id: 'default', expectedUpdatedAt, ...patch })
  } catch (err) {
    if (expectedUpdatedAt !== undefined || !(err instanceof Error) || !/expectedUpdatedAt is required/.test(err.message)) throw err
    const current = await getTmsSettings()
    if (!current?.updatedAt) throw err
    const row = current as unknown as Record<string, unknown>
    const changed = Object.entries(patch).some(([field, value]) => value !== undefined && row[field] != null && !sameSettingValue(row[field], value))
    if (changed) throw new Error('This settings was changed by someone else — reload and try again.', { cause: err })
    return directoryAction<TmsSettings>('SAVE_SETTINGS', { id: 'default', expectedUpdatedAt: current.updatedAt, ...patch })
  }
}

// ── Settings > Cost to run ──────────────────────────────────────────────────
// Daily costs live in DashboardRollup 'COST:*' rows (scripts/costCollector.mjs); the fixed
// monthly costs an admin types in live on TmsSettings.costManualEntries.

export interface CostToRunData {
  meta: CostMeta | null
  months: CostMonthRow[]
  manual: CostManualEntry[]
  settingsUpdatedAt: string | null
}

export async function getCostToRun(lastMonth: string, monthCount = 15): Promise<CostToRunData> {
  const ids = [...costMonthIds(lastMonth, monthCount), 'COST:META']
  const rows = modelAvailable('DashboardRollup')
    ? await batchGet<{ id: string; payload: unknown }>({ query: 'getDashboardRollup', fields: 'id payload' }, ids)
    : new Map<string, { id: string; payload: unknown }>()
  let manual: CostManualEntry[] = []
  let settingsUpdatedAt: string | null = null
  try {
    const r = await client.graphql({
      query: 'query GetCostManual { getTmsSettings(id: "default") { id updatedAt costManualEntries } }',
    }) as { data: { getTmsSettings: { updatedAt?: string | null; costManualEntries?: unknown } | null } }
    const parsed = parseJsonField(r.data.getTmsSettings?.costManualEntries)
    manual = Array.isArray(parsed) ? (parsed as CostManualEntry[]) : []
    settingsUpdatedAt = r.data.getTmsSettings?.updatedAt ?? null
  } catch (err) {
    // A backend without the field yet: no manual entries until it deploys.
    console.warn('[apiClient] cost-to-run manual entries unavailable', err)
  }
  const months = ids.slice(0, -1).map((id) => (rows.get(id) ? toMonthRow(id, rows.get(id)!.payload) : null)).filter((r): r is CostMonthRow => r != null)
  const metaRow = rows.get('COST:META')
  return { meta: metaRow ? toMeta(metaRow.payload) : null, months, manual, settingsUpdatedAt }
}

export async function saveCostManualEntries(entries: CostManualEntry[], expectedUpdatedAt?: string | null): Promise<void> {
  await saveTmsSettings({ costManualEntries: entries }, expectedUpdatedAt ?? undefined)
}

// ── My Brokerage (Step L) ───────────────────────────────────────────────────

export type ImportEntity = 'CUSTOMER' | 'LOCATION' | 'CARRIER' | 'CARRIER_FACTOR' | 'CHARGE_CODE' | 'PAYMENT_TERM' | 'VENDOR_CONTACT'

export interface PreviewImportInput {
  entity: ImportEntity
  fileName: string
  fileHash: string
  mapping: Record<string, string>
  rows: unknown[]
}

export interface RunImportInput {
  jobId: string
  rows: unknown[]
  page?: number
}

export interface AccountInfo {
  stack: {
    userPoolId: string
    appSyncUrl: string
    region: string
    storageBucket: string
  }
  integrations: IntegrationRecord[]
}

export async function rotateWebhookSecret(webhookId: string): Promise<{ webhookId: string; secret: string }> {
  return directoryAction<{ webhookId: string; secret: string }>('ROTATE_WEBHOOK_SECRET', { webhookId })
}

export interface AcademyArticleRef {
  slug: string
  title: string
  content: string
}

export interface AcademyAnswer {
  answer: string
  citations: string[]
}

export async function askAcademy(question: string, articles: AcademyArticleRef[]): Promise<AcademyAnswer> {
  return directoryAction<AcademyAnswer>('ASK_ACADEMY', { question, articles })
}

export async function previewImport(input: PreviewImportInput): Promise<ImportJob> {
  return directoryAction<ImportJob>('PREVIEW_IMPORT', input)
}

export async function runImport(input: RunImportInput): Promise<ImportJob> {
  return directoryAction<ImportJob>('RUN_IMPORT', input)
}

export async function listImportJobs(entity?: ImportEntity): Promise<ImportJob[]> {
  const rows = await listAll<ImportJob>('listImportJobs', IMPORT_JOB_FIELDS, 1000)
  const unwrapped = rows.map((j) => unwrapJsonFields(j, IMPORT_JOB_JSON_FIELDS))
  return entity ? unwrapped.filter((j) => j.entity === entity) : unwrapped
}

// Aljex-exit Phase 0: import pipeline. Every call is owner/ADMIN only (enforced by the Lambda).
export async function prepareAljexImport(input: PrepareAljexImportInput): Promise<PrepareAljexImportResult> {
  return aljexImportAction<PrepareAljexImportResult>('IMPORT_PREPARE', input)
}

/** Starts STAGE on an uploaded file. Returns the job immediately; the worker continues in the background. */
export async function stageAljexImport(jobId: string): Promise<AljexImportJob> {
  const r = await aljexImportAction<{ job: AljexImportJob }>('IMPORT_STAGE', { jobId })
  return r.job
}

export async function getAljexImport(jobId: string): Promise<AljexImportJob> {
  const r = await aljexImportAction<{ job: AljexImportJob }>('IMPORT_GET', { jobId })
  return r.job
}

export async function listAljexImports(): Promise<AljexImportJob[]> {
  const r = await aljexImportAction<{ jobs: AljexImportJob[] }>('IMPORT_LIST', {})
  return r.jobs ?? []
}

export async function getAljexProfile(layoutId: string): Promise<AljexMappingProfile | null> {
  const r = await aljexImportAction<{ profile: AljexMappingProfile | null }>('IMPORT_GET_PROFILE', { layoutId })
  return r.profile ?? null
}

export async function saveAljexProfile(input: AljexProfileInput): Promise<AljexMappingProfile> {
  const r = await aljexImportAction<{ profile: AljexMappingProfile }>('IMPORT_SAVE_PROFILE', input)
  return r.profile
}

export async function planAljexImport(input: PlanAljexImportInput): Promise<AljexImportJob> {
  const r = await aljexImportAction<{ job: AljexImportJob }>('IMPORT_PLAN', input)
  return r.job
}

export async function applyAljexImport(input: ApplyAljexImportInput): Promise<AljexImportJob> {
  const r = await aljexImportAction<{ job: AljexImportJob }>('IMPORT_APPLY', input)
  return r.job
}

export async function pauseAljexImport(jobId: string): Promise<AljexImportJob> {
  const r = await aljexImportAction<{ job: AljexImportJob }>('IMPORT_PAUSE', { jobId })
  return r.job
}

export async function resumeAljexImport(jobId: string): Promise<AljexImportJob> {
  const r = await aljexImportAction<{ job: AljexImportJob }>('IMPORT_RESUME', { jobId })
  return r.job
}

export async function cancelAljexImport(jobId: string): Promise<AljexImportJob> {
  const r = await aljexImportAction<{ job: AljexImportJob }>('IMPORT_CANCEL', { jobId })
  return r.job
}

export async function reconcileAljexImport(jobId: string): Promise<{ job: AljexImportJob; summary: ImportReportSummary | null }> {
  return aljexImportAction('IMPORT_RECONCILE', { jobId })
}

export async function getAljexReportLinks(jobId: string): Promise<AljexReportLink[]> {
  const r = await aljexImportAction<{ links: AljexReportLink[] }>('IMPORT_REPORT_LINKS', { jobId })
  return r.links ?? []
}

// Step AW stage E3: Aljex reconciliation (report per entity, decisions, sign-off).
import type { ReconEntity, ReconJobSummary, ReconPage, ReconOutcome } from './aljexReconcile'

export async function startAljexReconcile(input: { entity: ReconEntity; sourceJobId: string; customersJobId?: string | null }): Promise<{ job: ReconJobSummary }> {
  return aljexImportAction<{ job: ReconJobSummary }>('IMPORT_RECONCILE_ENTITY', input)
}

export async function listAljexReconcile(): Promise<{ jobs: ReconJobSummary[] }> {
  return aljexImportAction<{ jobs: ReconJobSummary[] }>('IMPORT_RECONCILE_GET', {})
}

export async function getAljexReconcile(input: { jobId: string; kind?: string; state?: 'OPEN' | 'DECIDED' | 'ALL'; q?: string; offset?: number; limit?: number; exportCsv?: boolean }): Promise<ReconPage> {
  return aljexImportAction<ReconPage>('IMPORT_RECONCILE_GET', input)
}

/** Needs the per-user `page-aljexSignoff` grant; the Lambda refuses everyone else, admins included. */
export async function decideAljexReconcile(input: { jobId: string; keys: string[]; filter?: { kind?: string; q?: string }; outcome: ReconOutcome; reason: string }): Promise<{ job: ReconJobSummary; decided: number }> {
  return aljexImportAction<{ job: ReconJobSummary; decided: number }>('IMPORT_DECIDE', input)
}

export async function signoffAljexReconcile(input: { jobId: string; note?: string }): Promise<{ job: ReconJobSummary }> {
  return aljexImportAction<{ job: ReconJobSummary }>('IMPORT_SIGNOFF', input)
}

/** Mapped fields of up to 5 user-chosen data rows of the uploaded file; customer/carrier names masked unless `unmask`. */
export async function sampleAljexImport(jobId: string, rows: number[], unmask = false): Promise<AljexSampleRow[]> {
  const r = await aljexImportAction<{ rows: AljexSampleRow[] }>('IMPORT_SAMPLE', { jobId, rows, unmask })
  return r.rows ?? []
}

export async function seedProCounter(input: SeedProCounterInput = {}): Promise<SeedProCounterResult> {
  return aljexImportAction<SeedProCounterResult>('IMPORT_SEED_COUNTER', input)
}

/** Per-file Aljex imports (customers, carriers, AP, AR, active-shipments check): PLAN is a dry run, APPLY writes. Owner/ADMIN only. */
export async function runAljexFileImport(action: AljexFileImportAction, input: AljexFileImportInput): Promise<AljexFileImportResult> {
  return aljexImportAction<AljexFileImportResult>(action, input)
}

export async function syncImportedCarriers(jobId?: string | null): Promise<SyncImportedCarriersResult> {
  return aljexImportAction<SyncImportedCarriersResult>('IMPORT_SYNC_CARRIERS', { jobId: jobId ?? null })
}

/** The lossless source row for a PRO: every non-empty Aljex column with its header (owner/ADMIN). */
export async function getLegacyAljexRow(pro: string): Promise<LegacyAljexRowResult> {
  return aljexImportAction<LegacyAljexRowResult>('IMPORT_LEGACY_ROW', { pro })
}

// Aljex code mapping (Settings > Users). Owner/ADMIN only (enforced by the Lambda).
export async function listAljexCodes(): Promise<AljexCodeSummary[]> {
  const r = await shipmentAction<{ codes: AljexCodeSummary[] }>('LIST_ALJEX_CODES', {})
  return r.codes ?? []
}

/** Saves the code -> user crosswalk only; no shipment changes until a reassign runs. */
export async function setAljexCodeMap(input: SetAljexCodeMapInput): Promise<AljexCodeMapRecord> {
  const r = await shipmentAction<{ map: AljexCodeMapRecord }>('SET_ALJEX_CODE_MAP', input)
  return r.map
}

/** Reassigns every shipment carrying the Aljex Salesrep code. Call again while `hasMore`. */
export async function reassignShipmentsByRepCode(input: ReassignByRepCodeInput): Promise<ReassignByRepCodeResult> {
  return shipmentAction<ReassignByRepCodeResult>('REASSIGN_SHIPMENTS_BY_REP_CODE', input)
}

// Aljex-exit Phase 0: data safety (PITR status, S3 export, export-everything CSV). Owner/ADMIN only.
async function dataSafetyAction<T>(action: string, input: unknown): Promise<T> {
  let r: { data: { tmsDataSafety: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsDataSafety($action: String!, $input: AWSJSON!) { tmsDataSafety(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsDataSafety: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = unwrapJson(r.data.tmsDataSafety)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

export async function getDataStatus(): Promise<DataStatus> {
  return dataSafetyAction<DataStatus>('DATA_STATUS', {})
}

export async function exportNow(): Promise<{ job: DataExportJob }> {
  return dataSafetyAction<{ job: DataExportJob }>('EXPORT_NOW', {})
}

export async function startCsvExport(input: CsvExportStartInput): Promise<{ job: DataExportJob }> {
  return dataSafetyAction<{ job: DataExportJob }>('CSV_EXPORT_START', input)
}

export async function getCsvExport(jobId: string): Promise<{ job: DataExportJob }> {
  return dataSafetyAction<{ job: DataExportJob }>('CSV_EXPORT_STATUS', { jobId })
}

export async function getCsvExportLinks(jobId: string): Promise<DataExportLinks> {
  return dataSafetyAction<DataExportLinks>('CSV_EXPORT_LINKS', { jobId })
}

export async function startAccountingExport(input: { from?: string; to?: string; status?: string } = {}): Promise<{ job: DataExportJob }> {
  return dataSafetyAction<{ job: DataExportJob }>('ACCOUNTING_EXPORT', input)
}

export async function listExports(): Promise<{ jobs: DataExportJob[] }> {
  return dataSafetyAction<{ jobs: DataExportJob[] }>('EXPORT_LIST', {})
}

export async function uploadBrandAsset(file: File, keyPrefix?: string): Promise<{ key: string; url: string }> {
  let prefix = keyPrefix || 'brand/logos'
  if (!prefix.startsWith('brand/')) prefix = `brand/${prefix}`
  prefix = prefix.replace(/\/+$/, '')
  const safeName = file.name.replace(/[^\w.-]+/g, '_').slice(-80) || 'asset'
  const ext = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg'
  const key = `${prefix}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}.${ext}`
  await uploadData({ path: key, data: file, options: { contentType: file.type || 'application/octet-stream' } }).result
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return { key, url: result.url.toString() }
}

export async function getAccountInfo(): Promise<AccountInfo> {
  const rawOutputs = outputs as {
    auth?: { user_pool_id?: string }
    data?: { url?: string }
    storage?: { aws_region?: string; bucket_name?: string }
  }
  const stack = {
    userPoolId: rawOutputs.auth?.user_pool_id ?? '',
    appSyncUrl: rawOutputs.data?.url ?? '',
    region: rawOutputs.storage?.aws_region ?? '',
    storageBucket: rawOutputs.storage?.bucket_name ?? '',
  }
  const integrations = await listIntegrations()
  return { stack, integrations }
}

// ── Integrations (tmsDirectoryActions, owner/ADMIN) ──────────────────────────
//
// Every call is the same router the directory writes go through, so there is no new
// Lambda and no new permission: the handler's `authorize` refuses anybody but the
// owner and an ADMIN. No credential value ever comes back — a row carries last-4
// masks and nothing else — and no action here can reach a Shipment, an Invoice or a
// factoring row, which is what keeps the release gate the only door into AR.

/** Every provider row, created from the registry on the first call. */
export async function listIntegrations(): Promise<IntegrationRecord[]> {
  if (!modelAvailable('Integration')) return []
  return directoryAction<IntegrationRecord[]>('LIST_INTEGRATIONS', {})
}
/** PAGE providers only: the values go to SSM, the row gets the masks. */
export async function connectIntegration(provider: string, credentials: Record<string, string>): Promise<IntegrationRecord> {
  return directoryAction<IntegrationRecord>('CONNECT_INTEGRATION', { provider, credentials })
}
/** The one read call the descriptor declares; the answer is the row's health. */
export async function validateIntegration(provider: string): Promise<IntegrationRecord> {
  return directoryAction<IntegrationRecord>('VALIDATE_INTEGRATION', { provider })
}

/** Start (or resume) "Pull all monitored carriers" from MyCarrierPackets. Returns at once; poll getMcpPullStatus. */
export async function startMcpPull(restart = false): Promise<void> {
  await directoryAction<{ started: boolean }>('MYCARRIERPACKETS_PULL_START', { restart })
}

/** MyCarrierPackets pull progress: counts, cursor, unmatched both ways, last sync and error. Null before the first run. */
export async function getMcpPullStatus(): Promise<McpPullState | null> {
  return (await directoryAction<{ state: McpPullState | null }>('MYCARRIERPACKETS_PULL_STATUS', {})).state
}

/** Pull one carrier's full profile from MyCarrierPackets onto its row. */
export async function pullMcpCarrier(carrierId: string): Promise<{ carrierId: string; result: 'SYNCED' | 'NO_PACKET' | null }> {
  return directoryAction('MYCARRIERPACKETS_SYNC_CARRIER', { carrierId })
}
// ── Carriers › Find & Invite (tmsDirectoryActions; the MyCarrierPackets calls run in the Lambda) ──

export type McpFindMode = 'LIVE' | 'STUB'

export interface McpLookupResult {
  mode: McpFindMode
  /** Why the answer is a stub (no credentials, not validated...); null when LIVE. */
  reason: string | null
  card: McpReviewCard | null
  notFound: boolean
}

export interface McpInviteResult {
  mode: McpFindMode
  sent: boolean
  message: string
  /** Step AS. The addresses the invitation went to. */
  emails?: string[]
  failed?: Array<{ email: string; error: string }>
  mcpResponse?: { status: number; bodyKeys: string[]; message: string | null }
  invitedAt?: string
  /** Step AM. With `ensureCarrier`: the directory row the invitation created or matched. */
  carrierId?: string | null
  carrierCreated?: boolean
  /** Set when the invitation went out but the PENDING row could not be made (no second invite needed). */
  carrierError?: string | null
  carrierLogged: boolean
  threadLogged: boolean
}

/** PreviewCarrier: profile, FMCSA status, risk assessment, certificates, approved e-mails. */
export async function mcpPreviewCarrier(ref: { mcNumber?: string; dotNumber?: string }): Promise<McpLookupResult> {
  return directoryAction<McpLookupResult>('MCP_PREVIEW_CARRIER', ref)
}
/** GetCarrierData: the full record (packet, contacts, equipment, lanes, monitoring). */
export async function mcpGetCarrier(ref: { mcNumber?: string; dotNumber?: string }): Promise<McpLookupResult> {
  return directoryAction<McpLookupResult>('MCP_GET_CARRIER', ref)
}
/** EmailPacketInvitation; logs on the Carrier row, the audit and (from a load) the shipment thread. */
export async function mcpSendInvite(input: {
  mcNumber?: string
  dotNumber?: string
  /** One recipient (kept for compatibility); additive with `emails`. */
  email?: string
  /** Step AS. The recipients. Omit both `emails` and `email` for the default: every address MCP returns. */
  emails?: string[]
  carrierId?: string
  carrierName?: string
  shipmentId?: string
  loadId?: string
  /** Step AM. Create the PENDING Carrier row from MyCarrierPackets after the invitation is sent. */
  ensureCarrier?: boolean
}): Promise<McpInviteResult> {
  return directoryAction<McpInviteResult>('MCP_SEND_INVITE', input)
}
/** Create the Carrier row from MyCarrierPackets (MCP values win; audited). Refused in STUB mode. */
export async function mcpAddCarrier(ref: { mcNumber?: string; dotNumber?: string }): Promise<{ carrierId: string; created: boolean; matchedBy: string | null }> {
  return directoryAction('MCP_ADD_CARRIER', ref)
}
export async function saveIntegrationSettings(
  provider: string,
  settings: Record<string, unknown>,
  expectedVersion?: number,
): Promise<IntegrationRecord> {
  return directoryAction<IntegrationRecord>('SAVE_INTEGRATION_SETTINGS', { provider, settings, expectedVersion })
}
/** Deletes the stored credential. The row, its settings and its history are kept. */
export async function disconnectIntegration(provider: string): Promise<IntegrationRecord> {
  return directoryAction<IntegrationRecord>('DISCONNECT_INTEGRATION', { provider })
}
/**
 * A stub run: the descriptor's sample in, a `STUB —` result out, one audit row written
 * and no business record touched anywhere. There is no shipment argument on purpose.
 */
export async function runIntegrationStub(
  provider: string,
  capability: Capability,
  sample?: Record<string, unknown>,
): Promise<{ row: IntegrationRecord; result: AdapterResult }> {
  return directoryAction<{ row: IntegrationRecord; result: AdapterResult }>('RUN_STUB', { provider, capability, sample })
}
/** Finishes Intuit's authorization-code redirect; the refresh token never leaves SSM. */
export async function connectQuickBooks(input: { code: string; realmId: string; redirectUri: string }): Promise<IntegrationRecord> {
  return directoryAction<IntegrationRecord>('CONNECT_QUICKBOOKS', input)
}
export async function refreshQuickBooks(): Promise<IntegrationRecord> {
  return directoryAction<IntegrationRecord>('REFRESH_QUICKBOOKS', {})
}
/** Builds the QuickBooks payload and sends nothing — the answer is always `STUB`. */
export async function previewQboSync(input: {
  kind: 'INVOICE' | 'BILL' | 'PAYMENT'
  record: Record<string, unknown>
  mappings?: Record<string, unknown>
}): Promise<{ payload: unknown; mode: 'STUB' }> {
  return directoryAction<{ payload: unknown; mode: 'STUB' }>('PREVIEW_QBO_SYNC', input)
}
/** The secret is returned once and stored nowhere; only its hash is kept. */
export async function issueApiClient(name: string, scopes: string[]): Promise<{ row: IntegrationRecord; clientId: string; secret: string }> {
  return directoryAction<{ row: IntegrationRecord; clientId: string; secret: string }>('ISSUE_API_CLIENT', { name, scopes })
}
export async function revokeApiClient(clientId: string): Promise<IntegrationRecord> {
  return directoryAction<IntegrationRecord>('REVOKE_API_CLIENT', { clientId })
}

// ── Shipments · Orders · Load money (tmsShipmentActions) ─────────────────────
//
// Reads come straight off the generated queries and their GSIs; every write goes
// through the one Lambda, which owns the transaction across the five tables. The
// board polls — these models have no subscriptions.

export type {
  ShipmentRecord, OrderRecord, LoadCarrierRecord, LoadFinancialsRecord, LoadChargeRecord,
  LoadChargeInput, ShipmentBundle, ShipmentLoad, ShipmentStatus, LoadWorkflowStatus,
  ShipmentMode, ArStatus, AssignmentType, ShipmentColumnTemplateRecord,
} from '@/types/tms'

const SHIPMENT_FIELDS = `
  id number status previousStatus statusChangedAt statusChangedBy
  holdReason cancelReason tenderRejectReason deletedAt deletedBy
  customerId customerName mode parentShipmentId orderIds loadIds
  pickupAppt deliveryAppt pickupMonth originCity destinationCity searchKey source
  createdBy updatedBy version createdAt updatedAt
`
// Step E stamps the shipment when every load has delivered and remembers the last
// notice it sent. Its own flag, like the settings generations above: one unhandled
// throw on a pre-deploy backend empties the whole board.
const SHIPMENT_DELIVERY_FIELDS = ['deliveredAt', 'lastNoticeAt', 'lastNoticeStatus']
let shipmentsHaveDelivery = true
// Step R's revenue tags, the Void stamp and the DAT post. One group, one flag, one
// deploy — and the same reason as every generation above it: an unhandled throw on a
// backend that predates them empties the whole board.
const SHIPMENT_REV_FIELDS = [
  'revDivision', 'revSubdivision', 'revTagSource', 'revRuleId', 'revTaggedBy', 'salesRepId',
  'voidedAt', 'voidedBy', 'voidReason', 'datPostedAt',
]
let shipmentsHaveRevTag = true
const SHIPMENT_COVERAGE_FIELDS = ['carrierRepId', 'carrierTeamKey']
let shipmentsHaveCoverage = true
// Step AM: the ladder rung mirrored onto the shipment. Own flag, same reason.
const SHIPMENT_ASSIGNMENT_FIELDS = ['carrierAssignmentStatus']
let shipmentsHaveAssignment = true
// Step U: who reviewed the intake load this shipment was moved from. Own flag, same reason.
const SHIPMENT_INTAKE_FIELDS = ['intakeLoadId', 'intakeReviewedBy', 'intakeReviewedAt']
let shipmentsHaveIntake = true
// Step V: the person tracking the shipment. Own flag, same reason.
const SHIPMENT_TRACKER_FIELDS = ['trackerId']
let shipmentsHaveTracker = true
// Step AJ: the per-shipment tracking override (one JSON field). Own flag, same reason.
const SHIPMENT_TRACKING_PREFS_FIELDS = ['trackingPrefs']
let shipmentsHaveTrackingPrefs = true
// Detention flag (Ryne 2026-11-13): one JSON field. Own flag, same reason.
const SHIPMENT_DETENTION_FIELDS = ['detentionFlag']
let shipmentsHaveDetention = true
// TONU flag (Ryne 2026-11-16): one JSON field. Own flag, same reason.
const SHIPMENT_TONU_FIELDS = ['tonuFlag']
let shipmentsHaveTonu = true
// To-void flag (Ryne 2026-11-18): one JSON field. Own flag, same reason.
const SHIPMENT_TO_VOID_FIELDS = ['toVoidFlag']
let shipmentsHaveToVoid = true
// Invoice hold (Ryne 2026-12-08): one JSON field. Own flag, same reason.
const SHIPMENT_INVOICE_HOLD_FIELDS = ['invoiceHold']
let shipmentsHaveInvoiceHold = true
/** AppSync hands the AWSJSON back as a string, the Lambda bundle as an object: normalise both so consumers see `TrackingPrefsOverride | null`. */
function withParsedPrefs<T>(result: T): T {
  const fix = (row: unknown) => {
    if (row && typeof row === 'object' && 'trackingPrefs' in row) {
      row.trackingPrefs = parseTrackingPrefs(row.trackingPrefs)
    }
    if (row && typeof row === 'object' && 'detentionFlag' in row) {
      row.detentionFlag = parseDetentionFlag(row.detentionFlag)
    }
    if (row && typeof row === 'object' && 'tonuFlag' in row) {
      row.tonuFlag = parseTonuFlag(row.tonuFlag)
    }
    if (row && typeof row === 'object' && 'toVoidFlag' in row) {
      row.toVoidFlag = parseToVoidFlag(row.toVoidFlag)
    }
    if (row && typeof row === 'object' && 'invoiceHold' in row) {
      row.invoiceHold = parseInvoiceHold(row.invoiceHold)
    }
  }
  if (Array.isArray(result)) result.forEach(fix)
  else if (result instanceof Map) result.forEach(fix)
  else fix(result)
  return result
}
// Aljex-exit: verbatim Aljex codes (mapped to people in Settings > Users) and the OSD flag.
const SHIPMENT_ALJEX_FIELDS = ['salesRepCode', 'createdByCode', 'serviceRepCode', 'dispatcherCode', 'osd']
let shipmentsHaveAljexCodes = true
// Step AP: the Load Review push stamp. Own flag, same reason.
const SHIPMENT_REVIEW_PUSH_FIELDS = ['loadReviewPushedAt', 'loadReviewPushedBy', 'loadReviewHeldAt', 'loadReviewHeldBy', 'loadReviewHeldNote', 'docsWaivedAt', 'docsWaivedBy', 'docsWaivedNote']
let shipmentsHaveReviewPush = true

/** Every Shipment read, with each newer group dropped and retried if the backend predates it. */
async function readShipments<T>(run: (fields: string) => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return withParsedPrefs(await run([
        SHIPMENT_FIELDS,
        shipmentsHaveDelivery ? SHIPMENT_DELIVERY_FIELDS.join(' ') : '',
        shipmentsHaveTracker ? SHIPMENT_TRACKER_FIELDS.join(' ') : '',
        shipmentsHaveTrackingPrefs ? SHIPMENT_TRACKING_PREFS_FIELDS.join(' ') : '',
        shipmentsHaveDetention ? SHIPMENT_DETENTION_FIELDS.join(' ') : '',
        shipmentsHaveTonu ? SHIPMENT_TONU_FIELDS.join(' ') : '',
        shipmentsHaveToVoid ? SHIPMENT_TO_VOID_FIELDS.join(' ') : '',
        shipmentsHaveInvoiceHold ? SHIPMENT_INVOICE_HOLD_FIELDS.join(' ') : '',
        shipmentsHaveRevTag ? SHIPMENT_REV_FIELDS.join(' ') : '',
        shipmentsHaveCoverage ? SHIPMENT_COVERAGE_FIELDS.join(' ') : '',
        shipmentsHaveAssignment ? SHIPMENT_ASSIGNMENT_FIELDS.join(' ') : '',
        shipmentsHaveIntake ? SHIPMENT_INTAKE_FIELDS.join(' ') : '',
        shipmentsHaveAljexCodes ? SHIPMENT_ALJEX_FIELDS.join(' ') : '',
        shipmentsHaveReviewPush ? SHIPMENT_REVIEW_PUSH_FIELDS.join(' ') : '',
      ].filter(Boolean).join(' ')))
    } catch (err) {
      if (shipmentsHaveReviewPush && fieldNamed(SHIPMENT_REVIEW_PUSH_FIELDS, err)) {
        console.warn('[apiClient] backend has no Load Review push stamp on Shipment yet — querying without it until deploy')
        shipmentsHaveReviewPush = false
        continue
      }
      if (shipmentsHaveAljexCodes && fieldNamed(SHIPMENT_ALJEX_FIELDS, err)) {
        console.warn('[apiClient] backend has no Aljex code fields on Shipment yet — querying without them until deploy')
        shipmentsHaveAljexCodes = false
        continue
      }
      if (shipmentsHaveDetention && fieldNamed(SHIPMENT_DETENTION_FIELDS, err)) {
        shipmentsHaveDetention = false
        continue
      }
      if (shipmentsHaveTonu && fieldNamed(SHIPMENT_TONU_FIELDS, err)) {
        shipmentsHaveTonu = false
        continue
      }
      if (shipmentsHaveToVoid && fieldNamed(SHIPMENT_TO_VOID_FIELDS, err)) {
        shipmentsHaveToVoid = false
        continue
      }
      if (shipmentsHaveInvoiceHold && fieldNamed(SHIPMENT_INVOICE_HOLD_FIELDS, err)) {
        shipmentsHaveInvoiceHold = false
        continue
      }
      if (shipmentsHaveTrackingPrefs && fieldNamed(SHIPMENT_TRACKING_PREFS_FIELDS, err)) {
        shipmentsHaveTrackingPrefs = false
        continue
      }
      if (shipmentsHaveTracker && fieldNamed(SHIPMENT_TRACKER_FIELDS, err)) {
        shipmentsHaveTracker = false
        continue
      }
      if (shipmentsHaveIntake && fieldNamed(SHIPMENT_INTAKE_FIELDS, err)) {
        shipmentsHaveIntake = false
        continue
      }
      if (shipmentsHaveAssignment && fieldNamed(SHIPMENT_ASSIGNMENT_FIELDS, err)) {
        shipmentsHaveAssignment = false
        continue
      }
      if (shipmentsHaveCoverage && fieldNamed(SHIPMENT_COVERAGE_FIELDS, err)) {
        shipmentsHaveCoverage = false
        continue
      }
      if (shipmentsHaveRevTag && fieldNamed(SHIPMENT_REV_FIELDS, err)) {
        console.warn('[apiClient] backend has no revenue tags on Shipment yet — querying without them until deploy')
        shipmentsHaveRevTag = false
        continue
      }
      if (!shipmentsHaveDelivery || !fieldNamed(SHIPMENT_DELIVERY_FIELDS, err)) throw err
      console.warn('[apiClient] backend has no delivery fields on Shipment yet — querying without them until deploy')
      shipmentsHaveDelivery = false
    }
  }
}
const ORDER_FIELDS = `
  id shipmentId customerId customerName customerContactId customerRepId billToId costCenter
  mode rateType references equipmentType equipmentLengthFt specialRequirements freight
  customerNotes internalNotes customerRateCents revenueCents
  arStatus arStatusChangedAt invoiceId invoiceEarly readyToInvoiceAt pickupAppt
  createdBy updatedBy version createdAt updatedAt
`
const ORDER_JSON_FIELDS: (keyof OrderRecord)[] = ['references', 'specialRequirements', 'freight']
// Step E's cached verdict of the required-document gate. Same self-heal, same reason.
const ORDER_DOC_FIELDS = [
  'docsRequired', 'docsMissing', 'docsPresent', 'docsPendingReview', 'docsCheckedAt', 'docsOverrideAt', 'docsOverrideBy', 'docsOverrideNote',
]
let ordersHaveDocs = true
// Step F's cached invoice facts, so a board row can show the number and what is still
// owed without opening the Invoice. Its own flag and its own retry, one generation
// later than the document fields above.
const ORDER_AR_FIELDS = ['invoiceNumber', 'invoicedAt', 'paidAt', 'arBalanceCents', 'factoringItemId']
let ordersHaveAr = true

/** Every Order read, with each newer group dropped and retried if the backend predates it. */
async function readOrders<T>(run: (fields: string) => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await run([
        ORDER_FIELDS,
        ordersHaveDocs ? ORDER_DOC_FIELDS.join(' ') : '',
        ordersHaveAr ? ORDER_AR_FIELDS.join(' ') : '',
      ].filter(Boolean).join(' '))
    } catch (err) {
      if (ordersHaveAr && fieldNamed(ORDER_AR_FIELDS, err)) {
        console.warn('[apiClient] backend has no AR fields on Order yet — querying without them until deploy')
        ordersHaveAr = false
        continue
      }
      if (!ordersHaveDocs || !fieldNamed(ORDER_DOC_FIELDS, err)) throw err
      console.warn('[apiClient] backend has no document fields on Order yet — querying without them until deploy')
      ordersHaveDocs = false
    }
  }
}
const LOAD_CARRIER_FIELDS = `
  id loadId shipmentId kind status removalReason removedAt removedBy sequence
  carrierId carrierName carrierMc carrierRepId dispatcherName dispatcherPhone dispatcherEmail
  driverId driverName driverPhone driver2Name driver2Phone
  truckId truckNumber trailerId trailerNumber plates vin sealNumber tripNumber
  pickupEtaAt deliveryEtaAt priorDeliveryAt priorDeliveryNote
  rateConSignedAt rateConKey chargesFinalizedAt
  carrierRateCents costCents apStatus invoiceId createdBy updatedBy createdAt updatedAt
`
// Step C's booking layer on the assignment row: quick pay, the rate-con lifecycle and
// dispatch. One flag for the whole group — they deploy together — and the same self-heal
// as the settings generations, because one unhandled throw here blanks the shipment drawer.
const LOAD_CARRIER_V2_FIELDS = [
  'quickPay', 'quickPayDays', 'quickPayFeeBps', 'quickPayFeeCents', 'paymentTermsDays',
  'rateConStatus', 'rateConToken', 'rateConSentAt', 'rateConSentTo', 'rateConExpiresAt',
  'rateConDocumentId', 'rateConSignerName', 'rateConSignerIp', 'rateConVersion',
  'bookedAt', 'bookingWarnings', 'dispatchedAt', 'dispatchNote', 'removalNote',
  'assignmentStatus', 'assignmentTimes',
]
let loadCarriersHaveCarrierV2 = true
// Step E's upload link, the carrier's outstanding paperwork and the rating the office
// gave them. A third generation with its own flag, because it deploys after step C's.
const LOAD_CARRIER_V3_FIELDS = [
  'uploadLinkId', 'podRequestedAt', 'docsMissing', 'ratingStars', 'ratingNote', 'ratedAt', 'ratedBy',
]
let loadCarriersHaveDocuments = true
// Step G's AP facts on the assignment: the sparse open marker, when the rung last moved,
// what is still owed on it and when it was paid. A fourth generation with its own flag.
const LOAD_CARRIER_V4_FIELDS = ['apOpen', 'apStatusChangedAt', 'apBalanceCents', 'apPaidAt']
let loadCarriersHaveAp = true
// AT-plan (several carriers on one load): the legs a carrier covers and its optional tracking
// override. A fifth generation with its own flag, shipped with the schema.
const LOAD_CARRIER_V5_FIELDS = ['legStopIds', 'trackingPrefs']
let loadCarriersHaveLegs = true
// The driver's tracking link on the assignment: sent, stopped and (new) accepted. The board chips read these; they were never in the board's
// field list, so a row could not tell a sent link from none. Own flag, dropped and retried on a backend that predates trackingAcceptedAt.
const LOAD_CARRIER_V6_FIELDS = ['trackingLinkId', 'trackingStartedAt', 'trackingStoppedAt', 'trackingAcceptedAt']
let loadCarriersHaveTracking = true
// When tracking-automation texted the link by itself (2026-11-16). Own flag, dropped and retried before the deploy.
const LOAD_CARRIER_V7_FIELDS = ['autoTrackingClaimAt']
let loadCarriersHaveAutoTracking = true
const loadCarrierFields = () => [
  LOAD_CARRIER_FIELDS,
  loadCarriersHaveCarrierV2 ? LOAD_CARRIER_V2_FIELDS.join(' ') : '',
  loadCarriersHaveDocuments ? LOAD_CARRIER_V3_FIELDS.join(' ') : '',
  loadCarriersHaveAp ? LOAD_CARRIER_V4_FIELDS.join(' ') : '',
  loadCarriersHaveLegs ? LOAD_CARRIER_V5_FIELDS.join(' ') : '',
  loadCarriersHaveTracking ? LOAD_CARRIER_V6_FIELDS.join(' ') : '',
  loadCarriersHaveAutoTracking ? LOAD_CARRIER_V7_FIELDS.join(' ') : '',
].filter(Boolean).join(' ')

/** Every LoadCarrier read, with a group dropped and retried if the backend predates it. */
async function readLoadCarriers<T>(run: (fields: string) => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return withParsedPrefs(await run(loadCarrierFields()))
    } catch (err) {
      if (loadCarriersHaveAutoTracking && fieldNamed(LOAD_CARRIER_V7_FIELDS, err)) {
        console.warn('[apiClient] backend has no autoTrackingClaimAt on LoadCarrier yet — querying without it until deploy')
        loadCarriersHaveAutoTracking = false
        continue
      }
      if (loadCarriersHaveTracking && fieldNamed(LOAD_CARRIER_V6_FIELDS, err)) {
        console.warn('[apiClient] backend has no tracking-link fields on LoadCarrier yet — querying without them until deploy')
        loadCarriersHaveTracking = false
        continue
      }
      if (loadCarriersHaveLegs && fieldNamed(LOAD_CARRIER_V5_FIELDS, err)) {
        console.warn('[apiClient] backend has no leg fields on LoadCarrier yet — querying without them until deploy')
        loadCarriersHaveLegs = false
        continue
      }
      if (loadCarriersHaveAp && fieldNamed(LOAD_CARRIER_V4_FIELDS, err)) {
        console.warn('[apiClient] backend has no AP fields on LoadCarrier yet — querying without them until deploy')
        loadCarriersHaveAp = false
        continue
      }
      if (loadCarriersHaveDocuments && fieldNamed(LOAD_CARRIER_V3_FIELDS, err)) {
        console.warn('[apiClient] backend has no document fields on LoadCarrier yet — querying without them until deploy')
        loadCarriersHaveDocuments = false
        continue
      }
      if (!loadCarriersHaveCarrierV2 || !fieldNamed(LOAD_CARRIER_V2_FIELDS, err)) throw err
      console.warn('[apiClient] backend has no carrier booking fields on LoadCarrier yet — querying without them until deploy')
      loadCarriersHaveCarrierV2 = false
    }
  }
}

/** The four index reads of the assignment table; `args` maps the generated arguments. */
function listLoadCarriersByIndex(name: string, args: Record<string, string>): Promise<LoadCarrierRecord[]> {
  return readLoadCarriers((fields) => listAllByIndex<LoadCarrierRecord>(name, args, fields, 1000))
}
const LOAD_FINANCIALS_FIELDS = `
  id loadId shipmentId orderId customerRateCents revenueCents carrierRateCents costCents
  profitCents marginBps topSpendCents targetBuyCents frozenAt frozenBy updatedBy version
  createdAt updatedAt
`
const LOAD_CHARGE_FIELDS = `
  id shipmentId side orderId loadId loadCarrierId code label calculatedBy
  rateCents count amountCents isRate release sortOrder note createdBy createdAt updatedAt
`

/**
 * Page a secondary-index query to the end. `args` maps the generated argument names to
 * their values; most index keys are Strings, but an enum-backed key (Shipment.status) is
 * generated as its own GraphQL type and AppSync rejects a `String!` variable there, so
 * `argTypes` names the exception.
 */
async function listAllByIndex<T>(
  name: string,
  args: Record<string, string>,
  fields: string,
  limit: number,
  argTypes: Record<string, string> = {},
  /** A server-side filter: the generated `Model<X>FilterInput` type name and its value. */
  filter?: { type: string; value: unknown },
): Promise<T[]> {
  const names = Object.keys(args)
  const decls = names.map((n) => `$${n}: ${argTypes[n] ?? 'String!'}`).join(', ') + (filter ? `, $filter: ${filter.type}` : '')
  const passed = names.map((n) => `${n}: $${n}`).join(', ') + (filter ? ', filter: $filter' : '')
  const rows: T[] = []
  let nextToken: string | null = null
  do {
    const r = await client.graphql({
      query: `query ${name}(${decls}, $nextToken: String) { ${name}(${passed}, limit: ${limit}, nextToken: $nextToken) { items { ${fields} } nextToken } }`,
      variables: { ...args, ...(filter ? { filter: filter.value } : {}), nextToken },
    }) as { data: Record<string, { items: (T | null)[]; nextToken?: string | null }> }
    const page = r.data[name]
    for (const item of page.items) if (item) rows.push(item)
    nextToken = page.nextToken ?? null
  } while (nextToken)
  return rows
}

/**
 * Every shipment write. Same contract as `directoryAction`: the Lambda's own message
 * is rethrown, so a refusal ("customer is on credit hold") reaches the toast intact
 * instead of `[object Object]`.
 */
/** Edit actions the server gates behind a change reason once a shipment has an invoice (mirror of POST_INVOICE_GUARDED_ACTIONS). */
const POST_INVOICE_GUARDED = new Set(['SAVE_ORDER_FORM', 'UPDATE_ORDER_DETAILS', 'UPDATE_STOP', 'UPDATE_LOAD_CARRIER_DETAILS', 'RECALC_CHARGES', 'UPDATE_CARRIER_CHARGES'])
let postInvoiceReason: string | null = null
/** Runs `fn` with `reason` attached to every guarded edit action it makes (the shipment form's save of an invoiced shipment). */
export async function withPostInvoiceReason<T>(reason: string | null, fn: () => Promise<T>): Promise<T> {
  postInvoiceReason = reason
  try { return await fn() } finally { postInvoiceReason = null }
}

export async function shipmentAction<T>(action: string, input: unknown): Promise<T> {
  if (postInvoiceReason && POST_INVOICE_GUARDED.has(action) && input && typeof input === 'object' && !('changeReason' in input)) {
    input = { ...(input as Record<string, unknown>), changeReason: postInvoiceReason }
  }
  let r: { data: { tmsShipmentActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsShipmentActions($action: String!, $input: AWSJSON!) { tmsShipmentActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsShipmentActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = withParsedStops(unwrapJson(r.data.tmsShipmentActions))
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

/**
 * The Lambda returns raw rows, and a Load's `stops` (AWSJSON) can come back as a JSON string, a keyed object or a list. Every bundle the
 * actions return, bare or wrapped as `{ bundle, totals }`, leaves here with `stops` as a list on each load, so no reader of the bundle
 * after a save has to guess (a string has no `.some`, and the page went blank: Ryne, Save on a load). Anything that is not a bundle is
 * returned as it came.
 */
export function withParsedStops(v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v
  const o = v as Record<string, unknown>
  let out = o
  if (Array.isArray(o.loads)) {
    out = { ...out, loads: o.loads.map((l) => {
      const stops = l && typeof l === 'object' ? (l as { stops?: unknown }).stops : undefined
      return stops == null || Array.isArray(stops) ? l : { ...(l as object), stops: stopsList(stops) }
    }) }
  }
  if (o.bundle && typeof o.bundle === 'object') out = { ...out, bundle: withParsedStops(o.bundle) }
  return out
}

// ── Writes ───────────────────────────────────────────────────────────────────
// Every one takes the action's input object verbatim and returns the whole
// ShipmentBundle, already parsed out of AWSJSON, so a caller swaps the response in
// rather than re-reading the shipment. `expectedUpdatedAt` is the CAS token: the
// record as the caller last saw it. It is optional only on the actions whose target
// row the board does not hold a copy of.

/**
 * The one door freight comes in through.
 *
 * Exactly one of `customerId` / `customerName` is required. A resolved `customerId` runs
 * the ACTIVE and free-credit checks exactly as it always has; `customerName` is the
 * operator's typed text for a broker no directory record matched, and the shipment then
 * carries no `customerId` at all until SET_SHIPMENT_CUSTOMER links one. No Customer
 * record is ever created from here and no name is ever invented.
 *
 * `pro` is the PRO a legacy entrypoint already owns; absent, the leg takes the derived
 * `<shipmentNumber>-<leg>`. Either way the server claims it, atomically and forever.
 *
 * `load` is a whitelisted leg bag — the server refuses anything outside it (notably
 * `readyToInvoice`, which would walk straight past the release gate). `rateCents` becomes
 * a CUSTOMER LINEHAUL charge priced through the shipment, never a raw `Load.rate`.
 */
export interface CreateShipmentLoadBag {
  stops?: Stop[]
  pickupAppt?: string
  pickupApptEnd?: string
  pickupApptType?: ApptType
  deliveryAppt?: string
  deliveryApptEnd?: string
  deliveryApptType?: ApptType
  originName?: string
  originCity?: string
  destinationName?: string
  destinationCity?: string
  pickupDriverId?: string | null
  deliveryDriverId?: string | null
  truckId?: string | null
  tmsId?: string
  pickupNumber?: string
  commodity?: string
  weight?: number
  pieces?: number
  piecesUnit?: string
  cargoValueCents?: number
  miles?: number
  notes?: string
  hot?: boolean
  unscheduled?: boolean
  equipmentType?: string
  rateCents?: number
}
export interface CreateShipmentInput {
  customerId?: string
  customerName?: string
  mode?: ShipmentMode
  pro?: string
  /** `TENDER` is a workflow proposal a person applied; the server opens it TENDER_PENDING. */
  source?: 'MANUAL' | 'DUPLICATE' | 'FACTORING' | 'BACKFILL' | 'TENDER'
  /** The WorkflowRun this came from. Read-only afterwards: only CREATE_SHIPMENT writes it. */
  workflowRunId?: string
  load?: CreateShipmentLoadBag
  /** Auto shipper (invoiced through Square): who gets the invoice and the vehicle. Only for a customer on the Square channel. */
  carShipping?: Pick<import('@/lib/squareInvoicing').CarShippingData, 'payer' | 'vehicle'>
}
export async function createShipment(input: CreateShipmentInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('CREATE_SHIPMENT', input)
}

/**
 * The only writer of customer identity on a shipment that was recorded with typed text.
 *
 * Runs the same ACTIVE and free-credit checks CREATE_SHIPMENT runs, then writes the
 * Shipment, the Order and every Load together — the alternative, editing `Load.customer`
 * in the leg drawer, left the shipment and the order unresolved while the calendar looked
 * linked, and the gates then disagreed with what was on screen.
 */
export async function setShipmentCustomer(input: { shipmentId: string; customerId: string }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SET_SHIPMENT_CUSTOMER', input)
}

/** One shipment that carries a typed customer name but no customer record (LIST_UNLINKED_SHIPMENTS). */
export interface UnlinkedShipment {
  id: string
  number: string | null
  customerName: string
  originCity: string | null
  destinationCity: string | null
  pickupAppt: string | null
  deliveryAppt: string | null
  status: string | null
  inLoadReview: boolean
  updatedAt: string | null
}

/** Every live shipment still waiting for a customer link, newest PRO first (capped; `total` is the full count). */
export async function listUnlinkedShipments(): Promise<{ rows: UnlinkedShipment[]; total: number }> {
  return shipmentAction<{ rows: UnlinkedShipment[]; total: number }>('LIST_UNLINKED_SHIPMENTS', {})
}

/**
 * Move a leg's PRO. `aljexId` is field-level read-only to clients, so this is the only
 * route: it claims the new PRO and never releases the old one, which is what makes a PRO
 * permanent on edit as well as on create.
 */
export interface SetLoadProResult {
  bundle: ShipmentBundle
  load: Load
}
export async function setLoadPro(input: { loadId: string; pro: string; expectedUpdatedAt?: string }): Promise<SetLoadProResult> {
  return shipmentAction<SetLoadProResult>('SET_LOAD_PRO', input)
}

/** The TMS # and PU # of a load: read-only to a direct Load write, so they go through `SET_LOAD_REFS`. A blank one falls back to the PRO. */
export async function setLoadRefs(input: { loadId: string; tmsId?: string | null; pickupNumber?: string | null }): Promise<{ load: Load }> {
  return shipmentAction<{ load: Load }>('SET_LOAD_REFS', input)
}

/** Driver (or none) per stop: unassign, or a relay. The whole-load single driver is `assignAsset`. */
export async function setStopDrivers(input: { loadId: string; assignments: { stopId: string; driverId: string | null }[] }): Promise<{ load: Load }> {
  return shipmentAction<{ load: Load }>('SET_STOP_DRIVERS', input)
}

export interface SaveOrderFormInput {
  shipmentId: string
  expectedUpdatedAt: string
  order: Partial<Omit<OrderRecord, 'id' | 'shipmentId' | 'createdAt' | 'updatedAt'>>
  stops?: Stop[]
  charges?: LoadChargeInput[]
  loadFields?: Partial<ShipmentLoadFields> & { miles?: number | null; notes?: string | null }
}
export async function saveOrderForm(input: SaveOrderFormInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SAVE_ORDER_FORM', input)
}

/** Read-only: what the customer owes today, and whether `projectedCents` would fit. */
export interface CheckCreditInput {
  customerId: string
  projectedCents?: number
}
export async function checkCredit(input: CheckCreditInput): Promise<CreditSummary> {
  return shipmentAction<CreditSummary>('CHECK_CREDIT', { projectedCents: 0, ...input })
}

export interface SubmitOrderInput {
  shipmentId: string
  expectedUpdatedAt: string
  carrierRepId?: string
}
export async function submitOrder(input: SubmitOrderInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SUBMIT_ORDER', input)
}

/** UNCANCEL is its own verb: it restores `previousStatus`, it does not set one. */
export type ShipmentStatusAction = 'ON_HOLD' | 'OPEN' | 'CANCELED' | 'UNCANCEL'
export interface SetShipmentStatusInput {
  shipmentId: string
  expectedUpdatedAt: string
  status: ShipmentStatusAction
  reason?: string
}
export async function setShipmentStatus(input: SetShipmentStatusInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SET_SHIPMENT_STATUS', input)
}

export interface SetLoadStatusInput {
  loadId: string
  status: LoadWorkflowStatus
  expectedUpdatedAt?: string
}
export async function setLoadStatus(input: SetLoadStatusInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SET_LOAD_STATUS', input)
}

/**
 * Void — how every staff member takes a shipment out of the working set (Ryne, 2026-10-28).
 *
 * The row, its PRO number, its history and its documents all stay, the number is
 * never reused, and a voided shipment can never be invoiced. It stays readable on the
 * Shipments board's Voided tab. Who may void is decided in the Lambda from the
 * caller's identity, never from the UI.
 */
export async function voidShipment(input: { shipmentId: string; reason: string; expectedUpdatedAt?: string }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('VOID_SHIPMENT', input)
}

export interface ShipmentLockResult { locked: boolean; lockedBy: string | null; expiresAt: string | null }

/** Take (or refresh) the 10-minute edit lock. `locked: false` names who holds it. */
export async function lockShipment(shipmentId: string, takeOver = false): Promise<ShipmentLockResult> {
  return shipmentAction<ShipmentLockResult>('LOCK_SHIPMENT', { shipmentId, ...(takeOver ? { takeOver: true } : {}) })
}

/** Release the caller's lock (an ADMIN can `force` another person's). */
export async function unlockShipment(shipmentId: string, force = false): Promise<{ released: boolean }> {
  return shipmentAction<{ released: boolean }>('UNLOCK_SHIPMENT', { shipmentId, ...(force ? { force: true } : {}) })
}

/** The way back from a void. Owner/ADMIN only. */
export async function unvoidShipment(input: { shipmentId: string; reason: string; expectedUpdatedAt?: string | null }): Promise<unknown> {
  return shipmentAction<unknown>('UNVOID_SHIPMENT', input)
}

export type DeleteShipmentOutcome = 'DELETED' | 'PREVIEW' | 'REFUSED_BILLING' | 'REFUSED_SETTLEMENT' | 'NOT_FOUND' | 'FAILED'

/** What billing a shipment carries, row for row. Present on previews and refusals. */
export interface DeleteBillingSummary {
  invoices: Array<{ id: string; number: string | null; status: string | null; totalCents: number | null; balanceCents: number | null }>
  carrierBills: Array<{ id: string; billNumber: string | null; status: string | null; netCents: number | null; paidCents: number | null }>
  commissions: Array<{ id: string; repName: string | null; status: string | null; netCents: number | null }>
  factoringItems: Array<{ id: string; proNumber: string | null; status: string | null }>
  payments: Array<{ id: string; model: 'ArPayment' | 'ApPayment'; kind: string | null; amountCents: number | null }>
  /** Order/leg fields that say money exists even when no row was found. */
  markers: string[]
}

export interface DeleteShipmentResult {
  shipmentId: string
  number: string | null
  ok: boolean
  outcome: DeleteShipmentOutcome
  message?: string
  /** Rows per model that were (or, on a preview, would be) removed. */
  counts: Record<string, number>
  billing?: DeleteBillingSummary
}

export interface DeleteShipmentsInput {
  shipmentIds: string[]
  dryRun?: boolean
  force?: boolean
  confirm: 'DELETE'
  forceConfirm?: 'FORCE'
}

export interface DeleteShipmentsResponse {
  dryRun: boolean
  force: boolean
  /** Where the exported rows live; null on a preview or when nothing was deleted. */
  exportPrefix: string | null
  results: DeleteShipmentResult[]
  deleted: number
  failed: number
}

/** Hard delete, owner only (the Lambda checks the verified token). Exports every row first; `dryRun` previews. */
export async function deleteShipments(input: DeleteShipmentsInput): Promise<DeleteShipmentsResponse> {
  return shipmentAction<DeleteShipmentsResponse>('DELETE_SHIPMENTS', input)
}

/** Finds the caller's last verified export even if the delete request did not return. */
export async function latestDeleteExport(): Promise<{ exportPrefix: string | null; createdAt: string | null }> {
  return shipmentAction('LATEST_DELETE_EXPORT', {})
}

export interface RestoreDeletedShipmentsResponse {
  dryRun: boolean
  exportPrefix: string
  shipments: Array<{ id: string; number: string | null }>
  tables: Record<string, { rows: number; restored: number; alreadyPresent: number; failed: number }>
}

/** Puts a delete's exported rows back, put-if-absent. Owner only. */
export async function restoreDeletedShipments(input: { exportPrefix: string; dryRun?: boolean }): Promise<RestoreDeletedShipmentsResponse> {
  return shipmentAction<RestoreDeletedShipmentsResponse>('RESTORE_DELETED_SHIPMENTS', input)
}

/** Re-point a linked shipment's customer. Owner/ADMIN only; throws INVOICED: when billed. */
export async function repointShipmentCustomer(input: { shipmentId: string; customerId: string; reason: string; expectedUpdatedAt?: string | null }): Promise<unknown> {
  return shipmentAction<unknown>('REPOINT_SHIPMENT_CUSTOMER', input)
}

/** Create a Shipment for a legacy Load that does not have one. Owner/ADMIN only. */
export async function createShipmentForLoad(loadId: string): Promise<unknown> {
  return shipmentAction<unknown>('BACKFILL_SHIPMENT', { loadIds: [loadId], dryRun: false })
}

/**
 * The invoiced half of a re-point. Owner/ADMIN only, and the only path that may move
 * freight whose customer has already been billed: it credits the original invoice —
 * which is never edited — and puts the order back on the gate so the new customer is
 * rebilled the normal way. `idempotencyKey` is minted once per dialog, so a double
 * click cannot credit the same invoice twice.
 */
export async function repointInvoicedCustomer(
  input: { shipmentId: string; customerId: string; reason: string; idempotencyKey: string; acknowledgePaid?: boolean },
): Promise<unknown> {
  return financeAction<unknown>('REPOINT_INVOICED_CUSTOMER', input)
}

/**
 * Re-resolve one shipment's revenue tag from the rules as they read now. The
 * invoiced half of a customer re-point runs in the finance Lambda, which cannot
 * reach the ownership tables, and a rule that keys on the customer is wrong the
 * moment the customer moves. A tag somebody set by hand still wins.
 */
export async function resolveRevTag(input: { shipmentId: string }): Promise<unknown> {
  return shipmentAction<unknown>('RESOLVE_REV_TAG', input)
}

// ── Revenue tags (tmsShipmentActions) ────────────────────────────────────────

/** Tag by hand. A hand tag beats the rules and survives a carrier or driver change. */
export async function setRevTag(input: { shipmentId: string; divisionCode: string; subdivisionCode?: string }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SET_REV_TAG', input)
}
/** Drop the hand tag and let the rules answer again. */
export async function clearRevTag(input: { shipmentId: string }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('CLEAR_REV_TAG', input)
}
/** `repId` is a Cognito username, or null to clear the rep. */
export async function setSalesRep(input: { shipmentId: string; repId: string | null }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SET_SALES_REP', input)
}

export interface AssignTrackerResult { updated: string[]; skipped: { shipmentId: string; reason: string }[] }
/** Assign (or clear, with null) the tracker of 1–100 shipments; one shape for single and bulk. */
export async function assignTracker(input: { shipmentIds: string[]; trackerId: string | null }): Promise<AssignTrackerResult> {
  return shipmentAction<AssignTrackerResult>('ASSIGN_TRACKER', input)
}

/** What a re-tag did, or would do: `dryRun` writes nothing and reports the same counts. */
export interface RetagReport {
  dryRun: boolean
  scanned: number
  changed: number
  byDivision: Record<string, number>
  bySubdivision: Record<string, number>
  /** Left alone because somebody tagged them by hand. */
  handTagged: number
}
/** Re-run the rules over every rule-tagged shipment. Admin only, server-side. */
export async function retagShipments(input: { dryRun: boolean }): Promise<RetagReport> {
  return shipmentAction<RetagReport>('RETAG_SHIPMENTS', input)
}

/** The rule editor's "test a shipment": what the rules say, and what the row holds now. */
export interface OwnershipRuleTest {
  context: ResolveContext
  resolution: Resolution
  current: { revDivision: string | null; revSubdivision: string | null; revTagSource: RevTagSource | null }
}
export async function testOwnershipRules(input: { shipmentId: string }): Promise<OwnershipRuleTest> {
  return shipmentAction<OwnershipRuleTest>('TEST_OWNERSHIP_RULES', input)
}

// ── Revenue ownership & department views (Step R) ────────────────────────────
/*
 * Three small tables the whole app reads and only tmsDirectoryActions writes: the
 * division tree (the sidebar's sections, the dashboard's grouping), the ordered
 * rules that tag a shipment, and the saved Shipments views. Tens of rows each, so
 * `list` is the read and there is no index.
 *
 * They all arrive with step R's deploy. Until then AppSync has no such query at
 * all and the error names the QUERY, not a field, so the field-level self-heal
 * cannot see it — the same bargain the quote models struck: degrade to "nothing
 * configured" and let the caller fall back to the seed, rather than throwing on
 * every page that renders a sidebar.
 */
const OWNERSHIP_DIVISION_FIELDS = `
  id code name brand parentId color sortOrder active owners flows intakeEmail intakeEmailConfirmed
  createdBy updatedBy version createdAt updatedAt
`
const OWNERSHIP_RULE_FIELDS = `
  id name sortOrder active condition divisionCode
  createdBy updatedBy version createdAt updatedAt
`

let ownershipModelsAvailable = modelsAvailable(['OwnershipDivision', 'OwnershipRule', 'ShipmentView'])
const isMissingOwnershipModel = (err: unknown) =>
  /[\\'"](get|list)(OwnershipDivision|OwnershipRule|ShipmentView)\w*[\\'"]|Unknown type [\\'"]+(OwnershipDivision|OwnershipRule|ShipmentView)/i
    .test(safeStringify(err))

/** False once a read proved the backend predates the ownership models. */
export const ownershipModelsDeployed = () => ownershipModelsAvailable

function forgetOwnershipModels(err: unknown): void {
  if (!isMissingOwnershipModel(err)) throw err
  console.warn('[apiClient] backend has no ownership models yet — using the seed taxonomy until deploy')
  ownershipModelsAvailable = false
}

/** The division tree, active and archived. Empty = not configured (or not deployed). */
export async function listOwnershipDivisions(): Promise<OwnershipDivisionRecord[]> {
  if (!ownershipModelsAvailable) return []
  return cachedDirectory('ownershipDivisions', async () => {
    try {
      const rows = await listAll<OwnershipDivisionRecord>('listOwnershipDivisions', OWNERSHIP_DIVISION_FIELDS, 200)
      return rows.map((d) => unwrapJsonFields(d, ['owners', 'flows']))
    } catch (err) {
      forgetOwnershipModels(err)
      return []
    }
  })
}

/** Every rule, in whatever order DynamoDB answers; `resolveDivision` sorts them. */
export async function listOwnershipRules(): Promise<OwnershipRuleRecord[]> {
  if (!ownershipModelsAvailable) return []
  try {
    const rows = await listAll<OwnershipRuleRecord>('listOwnershipRules', OWNERSHIP_RULE_FIELDS, 200)
    return rows.map((r) => unwrapJsonFields(r, ['condition']))
  } catch (err) {
    forgetOwnershipModels(err)
    return []
  }
}

export type OwnershipDivisionInput =
  Partial<Omit<OwnershipDivisionRecord, 'createdBy' | 'updatedBy' | 'version' | 'createdAt' | 'updatedAt'>>
  // Required by callers; the server refuses an empty one on an active division (an
  // archived division may send ''). Omitting the key keeps the stored address.
  & { code: string; name: string; intakeEmail: string }

export async function saveOwnershipDivision(input: OwnershipDivisionInput): Promise<OwnershipDivisionRecord> {
  return directoryAction<OwnershipDivisionRecord>('SAVE_OWNERSHIP_DIVISION', input)
}
/** Archive, never delete: a division a shipment is tagged with has to stay resolvable. */
export async function archiveOwnershipDivision(input: { id: string }): Promise<OwnershipDivisionRecord> {
  return directoryAction<OwnershipDivisionRecord>('ARCHIVE_OWNERSHIP_DIVISION', input)
}

// ── Intake loads (Step U) ─────────────────────────────────────────────────────
//
// Partially built loads staged from tender e-mails. Read through the generated status
// index; written only by tmsShipmentActions. Until the step-U deploy AppSync has no such
// query, so reads degrade to "nothing waiting" rather than throwing on every shell render.

const INTAKE_LOAD_FIELDS = `
  id status divisionCode toAddress toAddresses runId sourceKey
  subject fromEmail fromName receivedAt bodyText attachments
  parseState parseNote format fields autoFields meta confirmed missingFields
  shipmentId shipmentNumber reviewedBy reviewedAt lastEditedBy lastEditedAt
  dismissedBy dismissedAt dismissReason emailLog alreadyBuilt alreadyBuiltCheckedAt notes createdBy updatedBy version createdAt updatedAt
`
const INTAKE_LOAD_JSON_FIELDS: (keyof IntakeLoadRecord)[] = ['attachments', 'fields', 'autoFields', 'meta', 'emailLog', 'alreadyBuilt', 'notes']

let intakeModelAvailable = modelAvailable('IntakeLoad')
const isMissingIntakeModel = (err: unknown) =>
  /[\\'"](get|list)IntakeLoad\w*[\\'"]|Unknown type [\\'"]+IntakeLoad/i.test(safeStringify(err))

function forgetIntakeModel(err: unknown): void {
  if (!isMissingIntakeModel(err)) throw err
  console.warn('[apiClient] backend has no IntakeLoad model yet — intake stays empty until deploy')
  intakeModelAvailable = false
}

function intakeRow(row: IntakeLoadRecord): IntakeLoadRecord {
  const r = unwrapJsonFields(row, INTAKE_LOAD_JSON_FIELDS)
  return { ...r, toAddresses: r.toAddresses ?? [], attachments: r.attachments ?? [], confirmed: r.confirmed ?? [], missingFields: r.missingFields ?? [], meta: r.meta ?? {} }
}

/** Loads in one status, newest first. Defaults to the OPEN worklist. */
export async function listIntakeLoads(opts: { status?: IntakeLoadStatus; limit?: number } = {}): Promise<IntakeLoadRecord[]> {
  if (!intakeModelAvailable) return []
  try {
    const rows = await listAllByIndex<IntakeLoadRecord>(
      'listIntakeLoadByStatusAndReceivedAt', { status: opts.status ?? 'OPEN' }, INTAKE_LOAD_FIELDS, 200,
      { status: 'IntakeLoadStatus!' },
    )
    const sorted = rows.map(intakeRow).sort((a, b) => (b.receivedAt ?? '').localeCompare(a.receivedAt ?? ''))
    return opts.limit ? sorted.slice(0, opts.limit) : sorted
  } catch (err) {
    forgetIntakeModel(err)
    return []
  }
}

export async function getIntakeLoad(id: string): Promise<IntakeLoadRecord | null> {
  if (!intakeModelAvailable) return null
  try {
    const r = await client.graphql({
      query: `query GetIntakeLoad($id: ID!) { getIntakeLoad(id: $id) { ${INTAKE_LOAD_FIELDS} } }`,
      variables: { id },
    }) as { data: { getIntakeLoad: IntakeLoadRecord | null } }
    return r.data.getIntakeLoad ? intakeRow(r.data.getIntakeLoad) : null
  } catch (err) {
    forgetIntakeModel(err)
    return null
  }
}

/** How many loads are waiting for review — the Intake badge. Selects only the key. */
export async function countOpenIntakeLoads(): Promise<number> {
  if (!intakeModelAvailable) return 0
  try {
    return (await listAllByIndex<{ id: string }>(
      'listIntakeLoadByStatusAndReceivedAt', { status: 'OPEN' }, 'id', 1000, { status: 'IntakeLoadStatus!' },
    )).length
  } catch (err) {
    forgetIntakeModel(err)
    return 0
  }
}

type IntakeFieldsPatch = Partial<Omit<IntakeFields, 'stops'>> & { stops?: Array<Partial<IntakeFields['stops'][number]>> }

export async function saveIntakeDraft(input: {
  intakeId: string
  expectedVersion: number
  fields: IntakeFieldsPatch
  confirm?: { add: string[]; remove: string[] }
}): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_SAVE_DRAFT', input))
}

export async function markIntakeReviewed(input: { intakeId: string; expectedVersion: number }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_MARK_REVIEWED', input))
}
export async function moveIntakeToActive(input: {
  intakeId: string
  expectedVersion: number
}): Promise<{ intake: IntakeLoadRecord; shipmentId: string; shipmentNumber: string; /** Set when the picked driver could not be booked; the shipment was still created. */ driverError?: string }> {
  const r = await shipmentAction<{ intake: IntakeLoadRecord; shipmentId: string; shipmentNumber: string; driverError?: string }>('INTAKE_MOVE_TO_ACTIVE', input)
  return { ...r, intake: intakeRow(r.intake) }
}

/** File the intake e-mail's rate confirmation PDF on the shipment that was built from it (idempotent; for a shipment built before the PDF reached the row). */
export async function attachIntakeFiles(input: { intakeId: string; shipmentId: string }): Promise<{ attached: number; available: number }> {
  return shipmentAction<{ attached: number; available: number }>('INTAKE_ATTACH_FILES', input)
}

/** Step AH: the create form built a shipment from this intake load's pre-fill; link them and mark the row MOVED. */
export async function linkIntakeShipment(input: { intakeId: string; shipmentId: string }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_LINK_SHIPMENT', input))
}

/** "I already built this as PRO N" (Ryne 2026-11-16): link an intake e-mail to an existing shipment by hand. A shipment another e-mail already points at needs `confirmRelink`. */
export async function markIntakeBuilt(input: { intakeId: string; shipmentId: string; confirmRelink?: boolean }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_LINK_SHIPMENT', { ...input, via: 'MANUAL' }))
}

/** Undo a link: the e-mail goes back to the Intake queue and is never auto-linked to that shipment again. */
export async function unlinkIntakeShipment(input: { intakeId: string }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_UNLINK_SHIPMENT', input))
}

/** Tie every open intake row whose reference belongs to exactly one built shipment to that shipment (the server decides which). */
export async function autolinkIntakeBuilt(): Promise<{ linked: number }> {
  return shipmentAction<{ linked: number }>('INTAKE_AUTOLINK_BUILT', {})
}

/** Owner/ADMIN: remove a load from the Intake queue (it never touches a shipment built from it). */
export async function deleteIntake(input: { intakeId: string; expectedVersion: number; reason?: string }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_DELETE', input))
}

/** Anyone who reviews Intake: clear an e-mail whose load is already built (the server verifies that; the shipment is never touched; audited). */
export async function dismissBuiltIntake(input: { intakeId: string; expectedVersion: number; reason?: string }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_DISMISS_BUILT', input))
}

/** Anyone on the Build tab: clear an open load off Intake with a picked reason. Intake row only; a built shipment is never touched; audited. */
export async function clearIntake(input: { intakeId: string; expectedVersion: number; reasonCode: string; reason?: string }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_CLEAR', input))
}

/** "Not a duplicate": the badge stays away from this row. */
export async function markIntakeNotDuplicate(input: { intakeId: string; expectedVersion: number }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_NOT_DUPLICATE', input))
}

/** Leave a team note on an intake row (anyone who can review). */
export async function addIntakeNote(input: { intakeId: string; expectedVersion: number; text: string }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_ADD_NOTE', input))
}

export async function dismissIntake(input: { intakeId: string; expectedVersion: number; reason: string }): Promise<IntakeLoadRecord> {
  return intakeRow(await shipmentAction<IntakeLoadRecord>('INTAKE_DISMISS', input))
}

export type OwnershipRuleInput =
  Omit<OwnershipRuleRecord, 'id' | 'createdBy' | 'updatedBy' | 'version' | 'createdAt' | 'updatedAt'>
  & { id?: string }

/**
 * The whole ordered list, every time. Order IS the rule ("first match wins"), so it
 * is saved as one array and the server assigns `sortOrder` from the array index —
 * two editors cannot interleave their drags into a list nobody meant.
 */
export async function saveOwnershipRules(input: { rules: OwnershipRuleInput[] }): Promise<OwnershipRuleRecord[]> {
  return directoryAction<OwnershipRuleRecord[]>('SAVE_OWNERSHIP_RULES', input)
}

// ── Shipment column templates (tmsDirectoryActions) ───────────────────────────
//
// Saved column sets are read by every authenticated client and written by the
// directory Lambda. Like ownership views, they arrive with their own model; until
// then the picker degrades to the default column set rather than failing.

const SHIPMENT_COLUMN_TEMPLATE_FIELDS = `
  id name columns widths pinned ownerEmail shared createdBy updatedBy version createdAt updatedAt
`

let shipmentColumnTemplateModelsAvailable = modelAvailable('ShipmentColumnTemplate')
const isMissingShipmentColumnTemplateModel = (err: unknown) =>
  /[\\'"](get|list)ShipmentColumnTemplate\w*[\\'"]|Unknown type [\\'"]+ShipmentColumnTemplate/i.test(safeStringify(err))

function forgetShipmentColumnTemplates(err: unknown): void {
  if (!isMissingShipmentColumnTemplateModel(err)) throw err
  console.warn('[apiClient] backend has no ShipmentColumnTemplate model yet — column templates stay empty until deploy')
  shipmentColumnTemplateModelsAvailable = false
}

/** Every reusable column set visible to the caller. */
export async function listShipmentColumnTemplates(): Promise<ShipmentColumnTemplateRecord[]> {
  if (!shipmentColumnTemplateModelsAvailable) return []
  try {
    const rows = await listAll<ShipmentColumnTemplateRecord>('listShipmentColumnTemplates', SHIPMENT_COLUMN_TEMPLATE_FIELDS, 200)
    return rows.map((r) => unwrapJsonFields(r, ['columns', 'widths', 'pinned']))
  } catch (err) {
    forgetShipmentColumnTemplates(err)
    return []
  }
}

export interface SaveColumnTemplateInput {
  id?: string
  name: string
  columns: string[]
  widths?: Record<string, number>
  pinned?: string[]
  shared: boolean
}

export async function saveShipmentColumnTemplate(input: SaveColumnTemplateInput): Promise<unknown> {
  return directoryAction('SAVE_COLUMN_TEMPLATE', input)
}

export async function deleteShipmentColumnTemplate(input: { id: string }): Promise<unknown> {
  return directoryAction('DELETE_COLUMN_TEMPLATE', input)
}

/** Idempotent: writes the seed divisions, rules and views that are not there yet. */
export async function ensureOwnershipSeed(): Promise<{ divisionsCreated: number; rulesCreated: number; viewsCreated: number }> {
  return directoryAction('ENSURE_OWNERSHIP_SEED', {})
}

export interface TenderRespondInput {
  shipmentId: string
  expectedUpdatedAt: string
  decision: 'ACCEPT' | 'REJECT' | 'RESET'
  reason?: string
}
export async function tenderRespond(input: TenderRespondInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('TENDER_RESPOND', input)
}

export interface DuplicateShipmentCopy {
  pickupAppt: string
  deliveryAppt: string
}
export interface DuplicateShipmentInput {
  shipmentId: string
  copies: DuplicateShipmentCopy[]
  /**
   * Which leg to copy. Without it the server takes the shipment's first load, which is
   * wrong when the operator right-clicked the second leg of a multi-leg shipment.
   */
  loadId?: string
  /**
   * Keep the source leg's driver and truck. `shiftStops` clears both and the copy is then
   * written NEED_TO_COVER, which lands an own-fleet dispatcher's duplicate off the driver
   * lane it was copied from.
   */
  keepDriver?: boolean
  /** The copy starts with a blank customer ref (PO). */
  clearReference?: boolean
}
/**
 * Returns the SOURCE shipment's bundle plus `created`, the new shipment ids in the order
 * `copies` asked for them — `created[0]` is what a caller opens the detail on.
 */
export interface DuplicateShipmentResult extends ShipmentBundle {
  created: string[]
}
export async function duplicateShipment(input: DuplicateShipmentInput): Promise<DuplicateShipmentResult> {
  return shipmentAction<DuplicateShipmentResult>('DUPLICATE_SHIPMENT', input)
}

export interface AssignCarrierRepInput {
  shipmentId: string
  repId?: string | null
  teamKey?: string | null
  expectedUpdatedAt?: string
}
export async function assignCarrierRep(input: AssignCarrierRepInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('ASSIGN_CARRIER_REP', input)
}

export interface BatchShipmentTaskInput {
  task: BatchShipmentTask
  shipmentIds: string[]
  params?: Record<string, unknown>
}
export async function batchShipmentTask(input: BatchShipmentTaskInput): Promise<BatchShipmentTaskResult> {
  return shipmentAction<BatchShipmentTaskResult>('BATCH_SHIPMENT_TASK', input)
}

// ── Step AP — board push to Load Review, Load Review batch release ───────────
// Both are BATCH_SHIPMENT_TASK rows with per-row results (`ok`, `message`, `reasons`).
// The server refuses more than MAX_REVIEW_BATCH ids with a thrown error.
/** Move every delivered shipment that passes the Load Review requirement verdict into Load Review. */
export async function pushReadyToLoadReview(): Promise<{ checked: number; pushed: number }> {
  return shipmentAction<{ checked: number; pushed: number }>('PUSH_READY_TO_LOAD_REVIEW', {})
}

/** Push shipments into Load Review. A row that misses the customer's requirements comes back `ok: false` with `reasons`. */
export async function pushToLoadReview(shipmentIds: string[]): Promise<BatchShipmentTaskResult> {
  return batchShipmentTask({ task: 'PUSH_TO_LOAD_REVIEW', shipmentIds })
}
/** Move shipments back out of Load Review to the Active board (refused once they are in billing or invoiced). */
export async function returnToActive(shipmentIds: string[], note?: string): Promise<BatchShipmentTaskResult> {
  return batchShipmentTask({ task: 'RETURN_TO_ACTIVE', shipmentIds, params: note ? { note } : {} })
}
/** Load Review's release to billing; the marker is what makes the server run the review gate. Reviewer grant only. */
export async function releaseFromLoadReview(shipmentIds: string[]): Promise<BatchShipmentTaskResult> {
  return batchShipmentTask({ task: 'RELEASE_TO_BILLING', shipmentIds, params: { review: { source: 'LOAD_REVIEW' } } })
}

export type StopOp =
  | 'ADD' | 'REMOVE' | 'SWAP' | 'SET_APPT' | 'SET_REQUESTED'
  | 'SET_TIMES' | 'SET_TYPE' | 'SET_REFS' | 'SET_LOCATION'
export interface UpdateStopChange {
  op: StopOp
  stopId?: string
  patch?: Partial<Stop> & { withStopId?: string }
}
/** One stop change, or `ops`: several applied together, with the stop order checked once on the result. */
export type UpdateStopInput = { loadId: string; expectedUpdatedAt?: string } & (UpdateStopChange | { ops: UpdateStopChange[] })
export async function updateStop(input: UpdateStopInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('UPDATE_STOP', input)
}

/**
 * Mirrors what `ASSIGN_ASSET` actually reads. The second driver is a nested object
 * server-side — the Lambda flattens it onto `LoadCarrier.driver2Name/driver2Phone` —
 * so sending flat `driver2Name` here would silently drop it.
 */
export interface AssignAssetInput {
  loadId: string
  expectedUpdatedAt?: string
  driverId: string
  flattenSplit?: boolean
  payOverrideReason?: string | null
  truckId?: string | null
  truckNumber?: string | null
  trailerId?: string | null
  trailerNumber?: string | null
  driver2?: { name?: string | null; phone?: string | null } | null
}
export async function assignAsset(input: AssignAssetInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('ASSIGN_ASSET', input)
}

/**
 * Mirrors what `ASSIGN_CARRIER` actually reads. Equipment is the ORDER's (the customer
 * agreed to it), not the assignment's, so it is edited on the order form and is not
 * part of this call.
 */
export interface AssignCarrierInput {
  loadId: string
  expectedUpdatedAt?: string
  carrierName: string
  carrierMc?: string | null
  dispatcherName?: string | null
  dispatcherPhone?: string | null
  dispatcherEmail?: string | null
  driverName?: string | null
  driverPhone?: string | null
  truckNumber?: string | null
  trailerNumber?: string | null
  plates?: string | null
  vin?: string | null
  carrierRateCents?: number | null
}
export async function assignCarrier(input: AssignCarrierInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('ASSIGN_CARRIER', input)
}

/**
 * A removal always has a reason — it is the carrier history the next booker reads. The
 * reason is a code so the history is countable; anything the dispatcher wants to say in
 * their own words goes in `note` (<=250 chars).
 */
export type RemoveLoadCarrierReason =
  | 'CARRIER_CANNOT_TAKE' | 'GAVE_BACK' | 'REJECTED_RATE_CON'
  | 'CUSTOMER_NOT_READY' | 'CONSIGNEE_NOT_READY' | 'FORGOT_TO_BOUNCE'
  | 'OTHER'
export interface RemoveLoadCarrierInput {
  loadCarrierId: string
  outcome: 'BOUNCED' | 'TONU'
  reason: RemoveLoadCarrierReason
  note?: string
  /** Step AM. Optional, default off: put the freight back on DAT (the POST_LOAD path) after the carrier comes off. */
  repostToDat?: boolean
}
/** `repost` is present only when `repostToDat` was asked for; a failed repost never undoes the removal. */
export async function removeLoadCarrier(input: RemoveLoadCarrierInput): Promise<ShipmentBundle & { repost?: { ok: boolean; message: string } }> {
  return shipmentAction<ShipmentBundle>('REMOVE_LOAD_CARRIER', input)
}

/** Full replace per side. `expectedVersion` is the LoadFinancials row's. */
export interface RecalcChargesInput {
  shipmentId: string
  expectedVersion: number
  charges: LoadChargeInput[]
  /** Required (5+ characters) once the shipment has an invoice: the post-invoice change rule audits it. */
  changeReason?: string
}
export async function recalcCharges(input: RecalcChargesInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('RECALC_CHARGES', input)
}

/** UNPAID and PAID belong to step F's invoicing and are refused here. */
export interface SetArStatusInput {
  orderId: string
  status: 'DOCS_NEEDED' | 'UNBILLED' | 'INVOICE_NOT_NEEDED'
  /** Required (and admin-only) for INVOICE_NOT_NEEDED: why this load closes with no bill. */
  reason?: string
  expectedUpdatedAt?: string
}
export async function setArStatus(input: SetArStatusInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SET_AR_STATUS', input)
}

// ── Reads ────────────────────────────────────────────────────────────────────

export async function listShipmentsByStatus(status: ShipmentStatus): Promise<ShipmentRecord[]> {
  // The index key is the Shipment.status enum, so the variable must be declared as one.
  return readShipments((fields) => listAllByIndex<ShipmentRecord>(
    'listShipmentByStatusAndPickupAppt', { status }, fields, 1000, { status: 'ShipmentStatus!' },
  ))
}
export async function listShipmentsByCustomer(customerId: string): Promise<ShipmentRecord[]> {
  return readShipments((fields) => listAllByIndex<ShipmentRecord>('listShipmentByCustomerIdAndPickupAppt', { customerId }, fields, 1000))
}
/** `month` is 'YYYY-MM' — the board's default window. */
export async function listShipmentsByMonth(month: string): Promise<ShipmentRecord[]> {
  return readShipments((fields) => listAllByIndex<ShipmentRecord>('listShipmentByPickupMonthAndPickupAppt', { pickupMonth: month }, fields, 1000))
}
/** The shipment fields the Needs review list reads (Ryne 2026-11-13). */
export type FinanceReviewShipment = Pick<ShipmentRecord, 'id' | 'number' | 'customerName' | 'status' | 'deliveredAt' | 'financeReviewAt' | 'financeReviewReason' | 'financeReviewApNote'>

/** Every shipment flagged for AR/AP review: a filtered scan, since the flag is rare and has no index. */
export async function listFinanceReviewShipments(): Promise<FinanceReviewShipment[]> {
  const rows: FinanceReviewShipment[] = []
  let nextToken: string | null = null
  do {
    const r = await client.graphql({
      query: `query ListFinanceReview($nextToken: String) { listShipments(filter: { financeReviewAt: { attributeExists: true } }, limit: 1000, nextToken: $nextToken) { items { id number customerName status deliveredAt financeReviewAt financeReviewReason financeReviewApNote } nextToken } }`,
      variables: { nextToken },
    }) as { data: { listShipments: { items: (FinanceReviewShipment | null)[]; nextToken?: string | null } } }
    for (const item of r.data.listShipments.items) if (item) rows.push(item)
    nextToken = r.data.listShipments.nextToken ?? null
  } while (nextToken)
  return rows
}

/** Ryne 2026-11-13: set when a shipment delivered (`YYYY-MM-DD`); answers a "Missing delivered date" review flag and re-dates a car-shipping bill to delivered + 2. */
export async function setDeliveredDate(input: { shipmentId: string; deliveredDate: string }): Promise<{ shipmentId: string; deliveredAt: string; reviewCleared: boolean; reviewReason: string | null; redatedBills: number }> {
  return financeAction('SET_DELIVERED_DATE', input)
}

export async function listShipments(): Promise<ShipmentRecord[]> {
  return readShipments((fields) => listAll<ShipmentRecord>('listShipments', fields, 1000))
}

export async function listOrders(): Promise<OrderRecord[]> {
  const rows = await readOrders((fields) => listAll<OrderRecord>('listOrders', fields, 1000))
  return rows.map((o) => unwrapJsonFields(o, ORDER_JSON_FIELDS))
}
export async function listOrdersByCustomer(customerId: string): Promise<OrderRecord[]> {
  const rows = await readOrders((fields) => listAllByIndex<OrderRecord>('listOrderByCustomerIdAndPickupAppt', { customerId }, fields, 1000))
  return rows.map((o) => unwrapJsonFields(o, ORDER_JSON_FIELDS))
}

/**
 * Everything one shipment page renders, in one round trip's worth of parallel reads.
 * LoadFinancials has no index — its `id` IS the load id, so each one is a GetItem.
 */
export async function getShipmentBundle(shipmentId: string): Promise<ShipmentBundle> {
  const [shipment, orders, loads, loadCarriers, charges, documents] = await Promise.all([
    getShipment(shipmentId),
    readOrders((fields) => listAllByIndex<OrderRecord>('listOrderByShipmentId', { shipmentId }, fields, 1000)),
    listAllByIndex<Load>('listLoadByShipmentId', { shipmentId }, loadFields(), 1000),
    listLoadCarriersByIndex('listLoadCarrierByShipmentId', { shipmentId }),
    listAllByIndex<LoadChargeRecord>('listLoadChargeByShipmentIdAndSortOrder', { shipmentId }, LOAD_CHARGE_FIELDS, 1000),
    listShipmentDocuments(shipmentId),
  ])
  if (!shipment) throw new Error('Shipment not found')
  // The car-shipping details (payer, vehicle, Square ids) ride a narrow read of their own, so the shared shipment read stays as it was.
  const carShipping = (await listCarShippingByShipmentIds([shipmentId])).get(shipmentId) ?? null
  const financials = (await Promise.all(loads.map((l) => getLoadFinancials(l.id))))
    .filter((f): f is LoadFinancialsRecord => f != null)
  return {
    shipment: carShipping ? { ...shipment, carShipping } : shipment,
    orders: orders.map((o) => unwrapJsonFields(o, ORDER_JSON_FIELDS)),
    loads: (withParsedStops({ loads }) as { loads: typeof loads }).loads,
    loadCarriers,
    charges,
    financials,
    documents,
  }
}

export async function getShipment(id: string): Promise<ShipmentRecord | null> {
  return readShipments(async (fields) => {
    const r = await client.graphql({
      query: `query GetShipment($id: ID!) { getShipment(id: $id) { ${fields} } }`,
      variables: { id },
    }) as { data: { getShipment: ShipmentRecord | null } }
    return r.data.getShipment
  })
}

export async function getLoadFinancials(loadId: string): Promise<LoadFinancialsRecord | null> {
  const r = await client.graphql({
    query: `query GetLoadFinancials($id: ID!) { getLoadFinancials(id: $id) { ${LOAD_FINANCIALS_FIELDS} } }`,
    variables: { id: loadId },
  }) as { data: { getLoadFinancials: LoadFinancialsRecord | null } }
  return r.data.getLoadFinancials
}

// LoadFinancials lands with the shipment layer; until then the board leaves money empty.
let loadFinancialsModelsAvailable = modelAvailable('LoadFinancials')
const isMissingLoadFinancialsModel = (err: unknown) =>
  /[\\'"](get|list)LoadFinancials\w*[\\'"]|Unknown type [\\'"]+LoadFinancials/i.test(safeStringify(err))

function forgetLoadFinancials(err: unknown): void {
  if (!isMissingLoadFinancialsModel(err)) throw err
  console.warn('[apiClient] backend has no LoadFinancials model yet — board money stays empty until deploy')
  loadFinancialsModelsAvailable = false
}

/** Every cached load total; the board aggregates these per shipment. */
export async function listLoadFinancials(): Promise<LoadFinancialsRecord[]> {
  if (!loadFinancialsModelsAvailable) return []
  try {
    return await listAll<LoadFinancialsRecord>('listLoadFinancials', LOAD_FINANCIALS_FIELDS, 10000)
  } catch (err) {
    forgetLoadFinancials(err)
    return []
  }
}

/**
 * Just enough of every load to colour a board row: no stops detail beyond the stop
 * list the STOPS column counts, no rate-con URLs.
 *
 * Step R widened it: the MVMNT shipments board shows CARRIER / DRIVER / TRUCK /
 * STOPS / DIVISION, and the department views filter on tracking, so the summary
 * carries the active assignment, the own-fleet driver and truck ids, the stop list
 * and the mirrored revenue tags. Each newer group rides the flag it deploys with,
 * so a frontend ahead of the backend still fills the board.
 */
export interface LoadBoardSummary {
  id: string
  shipmentId?: string | null
  orderId?: string | null
  status?: LoadWorkflowStatus | null
  assignmentType?: AssignmentType | null
  // Step D — what the board's Last update, Next check call and Exceptions columns read.
  lastKnownAt?: string | null
  lastKnownCity?: string | null
  lastKnownState?: string | null
  lastKnownLat?: number | null
  lastKnownLng?: number | null
  // Step P8 — prior ping for two-fix motion evidence on the tracking board.
  lastKnownPreviousAt?: string | null
  lastKnownPreviousCity?: string | null
  lastKnownPreviousState?: string | null
  lastKnownPreviousLat?: number | null
  lastKnownPreviousLng?: number | null
  lastCheckCallAt?: string | null
  nextCheckCallAt?: string | null
  checkCallOpen?: 'OPEN' | null
  openIncidentCount?: number | null
  // Step R — the MVMNT board's columns and the department views' tracking clause.
  activeLoadCarrierId?: string | null
  carrierName?: string | null
  trackingProvider?: string | null
  deliveredAt?: string | null
  pickupAppt?: string | null
  deliveryAppt?: string | null
  pickupDriverId?: string | null
  deliveryDriverId?: string | null
  truckId?: string | null
  stops?: Stop[] | null
  customerId?: string | null
  revDivision?: string | null
  revSubdivision?: string | null
  revTagSource?: string | null
  revRuleId?: string | null
  salesRepId?: string | null
  // Step R2 — facets the board projects onto the shipment row.
  carrierRepId?: string | null
  statusChangedBy?: string | null
  equipmentType?: string | null
  commodity?: string | null
  originName?: string | null
  destinationName?: string | null
  // A load with no `shipmentId` is still a row on the one Shipments list, so the
  // board reads its own identifiers and facts off the load itself.
  aljexId?: string | null
  loadNumber?: string | null
  customer?: string | null
  rate?: number | null
  originCity?: string | null
  destinationCity?: string | null
  createdAt?: string | null
  voidedAt?: string | null
  // Step R2 — the full catalog the column picker will need.
  tmsId?: string | null
  pickupNumber?: string | null
  pickupApptEnd?: string | null
  pickupApptType?: string | null
  deliveryApptEnd?: string | null
  deliveryApptType?: string | null
  trailerNumber?: string | null
  miles?: number | null
  hot?: boolean | null
  weight?: number | null
  pieces?: number | null
  piecesUnit?: string | null
  paperworkLocation?: unknown | null
  eldLogsReviewedAt?: string | null
  eldLogsReviewedBy?: string | null
  readyToInvoice?: boolean | null
  rateConfirmKey?: string | null
  divisionKey?: string | null
  nextCheckCallNote?: string | null
  lastCheckCallType?: string | null
  lastKnownSource?: string | null
  cargoValueCents?: number | null
  notes?: string | null
  podNotes?: string | null
}
const LOAD_SUMMARY_FIELDS = `
  id shipmentId orderId status assignmentType
  lastKnownAt lastKnownCity lastKnownState lastKnownLat lastKnownLng
  lastKnownPreviousAt lastKnownPreviousCity lastKnownPreviousState lastKnownPreviousLat lastKnownPreviousLng
  lastCheckCallAt
  nextCheckCallAt checkCallOpen openIncidentCount
  activeLoadCarrierId carrierName trackingProvider deliveredAt
  pickupAppt deliveryAppt pickupDriverId deliveryDriverId truckId
  loadNumber aljexId customer rate originName originCity destinationName destinationCity createdAt
  carrierRepId statusChangedBy equipmentType commodity
  tmsId pickupNumber pickupApptEnd pickupApptType deliveryApptEnd deliveryApptType
  trailerNumber miles hot weight pieces piecesUnit paperworkLocation
  eldLogsReviewedAt eldLogsReviewedBy readyToInvoice rateConfirmKey divisionKey
  nextCheckCallNote lastCheckCallType lastKnownSource cargoValueCents notes podNotes
`
/**
 * One load-summary read: the Load field groups a backend predates are dropped and the read
 * retried (up to four attempts — `stops`, `customerId`, the revenue tags and the mirrored void
 * each deploy on their own, and a board that drops one of them is better than a board with
 * none). Empty while the shipment group itself is not deployed.
 */
async function readLoadSummaries<T>(run: (fields: string) => Promise<T[]>): Promise<T[]> {
  if (!loadsHaveShipment) return []
  for (let attempt = 0; ; attempt++) {
    try {
      return await run([
        LOAD_SUMMARY_FIELDS,
        loadsHaveStops ? 'stops' : '',
        loadsHaveCustomerId ? 'customerId' : '',
        loadsHaveRevTag ? LOAD_REV_FIELDS : '',
        loadsHaveVoided ? 'voidedAt' : '',
      ].filter(Boolean).join(' '))
    } catch (err) {
      const u = undefinedLoadFields(err)
      if (u.shipment) {
        console.warn('[apiClient] backend has no shipment fields on Load yet — board facets stay empty until deploy')
        loadsHaveShipment = false
        return []
      }
      if (attempt >= 3) throw err
      let changed = false
      if (loadsHaveStops && u.stops) {
        console.warn("[apiClient] backend has no 'stops' field yet — the board's STOPS column stays empty until deploy")
        loadsHaveStops = false; changed = true
      }
      if (loadsHaveCustomerId && u.customerId) {
        console.warn("[apiClient] backend has no 'customerId' on Load yet — querying load summaries without it until deploy")
        loadsHaveCustomerId = false; changed = true
      }
      if (loadsHaveRevTag && u.revTag) {
        console.warn('[apiClient] backend has no revenue tags on Load yet — querying load summaries without them until deploy')
        loadsHaveRevTag = false; changed = true
      }
      if (loadsHaveVoided && u.voided) {
        console.warn('[apiClient] backend has no voidedAt on Load yet — querying load summaries without it until deploy')
        loadsHaveVoided = false; changed = true
      }
      if (!changed) throw err
    }
  }
}

const unwrapSummary = (l: LoadBoardSummary) => unwrapJsonFields(l, ['stops', 'paperworkLocation'])

export async function listLoadSummaries(): Promise<LoadBoardSummary[]> {
  return readLoadSummaries(async (fields) => (await listAll<LoadBoardSummary>('listLoads', fields, 10000)).map(unwrapSummary))
}

// ── Windowed board reads (PERF) ──────────────────────────────────────────────
//
// What `boardData.ts` and the legacy store read instead of whole tables. Every one reuses an
// existing index; the joins are aliased batches (many lookups per request) so the cost follows
// the window, not the table. They run through the same self-heal wrappers as the full reads.

// Index batches stay at 100 aliases (200 x perAliasLimit 50 hits AppSync's 10k-item cap and 500 financials aliases fail: both "Unknown error", measured).
const BOARD_BATCH = { chunk: 100, concurrency: 8 }
const ID_BATCH = { chunk: 100, concurrency: 12 }
/** The stage-2 check reads five scalar fields per id: 500 aliases measured at 0.75 s, a size refusal halves and retries. */
/** `getLoadFinancials` rows are small: 250 aliases per request measured fine on a 761-shipment window, 500 was refused. */
const FINANCIALS_BATCH = { chunk: 250, concurrency: 6 }
const NARROW_ID_BATCH = { chunk: 500, concurrency: 4 }
/**
 * The server drops voided shipments; `deletedAt` stays client-side (a NULL-typed one would hide a live row).
 * A NULL-typed `voidedAt` would hide a live row here too: DUPLICATE_SHIPMENT used to write one (fixed, and the
 * seven copies it hid were cleaned 2026-11-16), so nothing may ever write `voidedAt: null` straight to DynamoDB.
 */
const NOT_VOIDED = { type: 'ModelShipmentFilterInput', value: { voidedAt: { attributeExists: false } } }

/** Several status partitions in ONE aliased request (paged per alias past 1000 rows); one index partition per status. */
export async function listShipmentsByStatusesFiltered(
  statuses: readonly ShipmentStatus[],
  opts?: { includeVoided?: boolean },
): Promise<ShipmentRecord[]> {
  return readShipments(async (fields) => {
    const byStatus = await batchByIndex<ShipmentRecord>(
      {
        query: 'listShipmentByStatusAndPickupAppt', keyArg: 'status', keyType: 'ShipmentStatus!', fields,
        ...(!opts?.includeVoided && shipmentsHaveRevTag ? { filter: NOT_VOIDED } : {}),
      },
      statuses,
      { chunk: 50, concurrency: 4, perAliasLimit: 1000 },
    )
    return [...byStatus.values()].flat()
  })
}

/** One pickup month ('YYYY-MM'), voided rows excluded server-side unless asked for. */
export async function listShipmentsByMonthFiltered(
  month: string,
  opts?: { includeVoided?: boolean },
): Promise<ShipmentRecord[]> {
  return readShipments((fields) => listAllByIndex<ShipmentRecord>(
    'listShipmentByPickupMonthAndPickupAppt', { pickupMonth: month }, fields, 1000, {},
    !opts?.includeVoided && shipmentsHaveRevTag ? NOT_VOIDED : undefined,
  ))
}

/** Exact PRO lookup. The `number` index includes voided shipments (the PRO stays taken). */
export async function listShipmentsByNumber(number: string): Promise<ShipmentRecord[]> {
  if (!modelAvailable('Shipment')) return []
  return readShipments((fields) => listAllByIndex<ShipmentRecord>('listShipmentByNumber', { number }, fields, 100))
}

/**
 * Shipments whose search key contains any of these reference values (lower-cased, 5+ characters): the Intake "already built" check.
 * One filtered scan per chunk of 25 values (the key is not indexed, so DynamoDB reads the table once per chunk); the caller does the
 * exact whole-word match. Narrow fields only; voided rows come back with `voidedAt` set and are dropped by the match.
 */
export async function listShipmentsBySearchKeys(values: readonly string[]): Promise<ShipmentKeyRow[]> {
  if (!modelAvailable('Shipment')) return []
  const unique = [...new Set(values.map((v) => v.trim().toLowerCase()).filter((v) => v.length >= 5))]
  const out = new Map<string, ShipmentKeyRow>()
  const fields = `${narrowShipmentFields()} customerName searchKey`
  for (let i = 0; i < unique.length; i += 25) {
    const filter = { or: unique.slice(i, i + 25).map((v) => ({ searchKey: { contains: v } })) }
    let nextToken: string | null = null
    do {
      const r = await client.graphql({
        query: `query ShipmentsBySearchKey($filter: ModelShipmentFilterInput, $nextToken: String) { listShipments(filter: $filter, limit: 1000, nextToken: $nextToken) { items { ${fields} } nextToken } }`,
        variables: { filter, nextToken },
      }) as { data: { listShipments: { items: (ShipmentKeyRow | null)[]; nextToken?: string | null } } }
      const page = r.data.listShipments
      for (const item of page.items) if (item) out.set(item.id, item)
      nextToken = page.nextToken ?? null
    } while (nextToken)
  }
  return [...out.values()]
}
/**
 * Board search: ids of shipments whose search key contains `term` (lower-cased), every pickup year and voided ones included.
 * The key is not indexed, so this is one filtered table scan per call; the board debounces it and caches per term. The scan stops
 * once `limit` ids are in, and `capped` says there were more.
 */
export async function listShipmentIdsBySearch(term: string, limit = 300): Promise<{ ids: string[]; capped: boolean }> {
  const needle = term.trim().toLowerCase()
  if (!modelAvailable('Shipment') || needle.length < 3) return { ids: [], capped: false }
  const ids: string[] = []
  let nextToken: string | null = null
  do {
    const r = await client.graphql({
      query: `query ShipmentIdsBySearch($filter: ModelShipmentFilterInput, $nextToken: String) { listShipments(filter: $filter, limit: 1000, nextToken: $nextToken) { items { id } nextToken } }`,
      variables: { filter: { searchKey: { contains: needle } }, nextToken },
    }) as { data: { listShipments: { items: ({ id: string } | null)[]; nextToken?: string | null } } }
    const page = r.data.listShipments
    for (const item of page.items) if (item) ids.push(item.id)
    if (ids.length > limit) return { ids: ids.slice(0, limit), capped: true }
    nextToken = page.nextToken ?? null
  } while (nextToken)
  return { ids, capped: false }
}
export type ShipmentKeyRow = {
  id: string; number: string | null; customerId: string | null; customerName?: string | null
  searchKey: string | null; voidedAt?: string | null; deletedAt?: string | null
}

/**
 * Ids only of every shipment picked up in any of these months, voided ones dropped server-side unless asked for.
 * The legacy store's window read uses the default: a month of import debris is thousands of voided shipments whose
 * full loads nobody renders. Voided loads stay reachable by id / PRO on demand (`getLoads`, `proConflictAllHistory`).
 */
export async function listShipmentIdsByMonths(months: readonly string[], opts?: { includeVoided?: boolean }): Promise<string[]> {
  const perMonth = await Promise.all([...new Set(months)].map((m) => (
    readShipments(() => listAllByIndex<{ id: string }>(
      'listShipmentByPickupMonthAndPickupAppt', { pickupMonth: m }, 'id', 1000, {},
      !opts?.includeVoided && shipmentsHaveRevTag ? NOT_VOIDED : undefined,
    ))
  )))
  return [...new Set(perMonth.flat().map((r) => r.id))]
}

/** Decoration + release-check fields; the flagged groups follow the same self-heal flags as the full read. */
const narrowShipmentFields = () => [
  'id number status customerId deletedAt',
  shipmentsHaveDelivery ? 'deliveredAt' : '',
  shipmentsHaveRevTag ? 'voidedAt' : '',
].filter(Boolean).join(' ')

/**
 * Shipments by id, one aliased request per 100; an id that does not exist is absent. `narrow`
 * reads just what the working-set check needs (`id status deletedAt voidedAt`).
 */
export async function getShipmentsBatch(ids: readonly string[], narrow = false): Promise<Map<string, ShipmentRecord>> {
  return readShipments((fields) => batchGet<ShipmentRecord>(
    { query: 'getShipment', fields: narrow ? narrowShipmentFields() : fields },
    ids,
    narrow ? NARROW_ID_BATCH : ID_BATCH,
  ))
}

/** The narrow order row the working-set check reads. */
export type DocsNeededOrder = Pick<OrderRecord, 'id' | 'shipmentId' | 'arStatus' | 'readyToInvoiceAt' | 'invoiceId'>

/** Orders still waiting for documents (`arStatus` DOCS_NEEDED), just enough to test release. */
export async function listDocsNeededOrdersNarrow(): Promise<DocsNeededOrder[]> {
  if (!arModelsAvailable) return []
  try {
    // Shared: the shell's working set and the invoicing worklist ask for this list at the same page load.
    return await sharedRead<DocsNeededOrder>('docsNeededOrdersNarrow', () => listAllByIndex<DocsNeededOrder>(
      'listOrderByArStatusAndArStatusChangedAt', { arStatus: 'DOCS_NEEDED' },
      'id shipmentId arStatus readyToInvoiceAt invoiceId', 5000, { arStatus: 'OrderArStatus!' },
    ))
  } catch (err) {
    forgetArModels(err)
    return []
  }
}

/** Every order of these shipments, in the shape `listOrders` returns. */
export async function listOrdersByShipmentIds(ids: readonly string[]): Promise<OrderRecord[]> {
  const byShipment = await readOrders((fields) => batchByIndex<OrderRecord>(
    { query: 'listOrderByShipmentId', keyArg: 'shipmentId', keyType: 'String!', fields }, ids, BOARD_BATCH,
  ))
  return [...byShipment.values()].flat().map((o) => unwrapJsonFields(o, ORDER_JSON_FIELDS))
}

/** Board summaries of every load of these shipments, in the shape `listLoadSummaries` returns. */
export async function listLoadSummariesByShipmentIds(ids: readonly string[]): Promise<LoadBoardSummary[]> {
  const byShipment = await readLoadSummaries(async (fields) => [await batchByIndex<LoadBoardSummary>(
    { query: 'listLoadByShipmentId', keyArg: 'shipmentId', keyType: 'String!', fields }, ids, BOARD_BATCH,
  )])
  return byShipment.flatMap((m) => [...m.values()].flat()).map(unwrapSummary)
}

/** Every assignment of these shipments, in the shape `listLoadCarriers` returns. */
export async function listLoadCarriersByShipmentIds(ids: readonly string[]): Promise<LoadCarrierRecord[]> {
  const byShipment = await readLoadCarriers((fields) => batchByIndex<LoadCarrierRecord>(
    { query: 'listLoadCarrierByShipmentId', keyArg: 'shipmentId', keyType: 'String!', fields }, ids, BOARD_BATCH,
  ))
  return [...byShipment.values()].flat()
}

/** Cached load totals for these load ids (`LoadFinancials.id` is the load id). */
export async function listLoadFinancialsByLoadIds(loadIds: readonly string[]): Promise<LoadFinancialsRecord[]> {
  if (!loadFinancialsModelsAvailable) return []
  try {
    const rows = await batchGet<LoadFinancialsRecord>({ query: 'getLoadFinancials', fields: LOAD_FINANCIALS_FIELDS }, loadIds, FINANCIALS_BATCH)
    return [...rows.values()]
  } catch (err) {
    forgetLoadFinancials(err)
    return []
  }
}

/**
 * The car-shipping details (payer, vehicle, Square ids) of these shipments, by shipment id. One narrow read of two fields,
 * so the Auto shipper loads page does not widen the shared shipment read. A backend without the field, or a failed read,
 * answers an empty map: the page then shows the customer's own name and no vehicle.
 */
export async function listCarShippingByShipmentIds(ids: readonly string[]): Promise<Map<string, import('@/lib/squareInvoicing').CarShippingData | null>> {
  const out = new Map<string, import('@/lib/squareInvoicing').CarShippingData | null>()
  if (ids.length === 0) return out
  try {
    const rows = await batchGet<{ id: string; carShipping?: unknown }>({ query: 'getShipment', fields: 'id carShipping' }, ids, ID_BATCH)
    for (const [id, row] of rows) {
      const raw = row?.carShipping == null ? null : unwrapJson(row.carShipping)
      out.set(id, raw && typeof raw === 'object' ? (raw as import('@/lib/squareInvoicing').CarShippingData) : null)
    }
  } catch (err) {
    console.warn('[apiClient] car-shipping details could not be read:', err)
  }
  return out
}

type RawLoad = Load & { rateConfirmKey?: string }

/** The full-`Load` read: self-healing field groups, then the same customer-policy and rate-con post-processing as `listLoads`. Voided loads are included. */
async function readFullLoads(fetch: (fields: string) => Promise<RawLoad[]>): Promise<Load[]> {
  // The customer policy map must be current before loads are stamped with it.
  const customersReady = listCustomers({ includeArchived: true })
  let raw: RawLoad[]
  for (;;) {
    try { raw = await fetch(loadFields()); break }
    catch (err) { if (!healLoadFields(err)) throw err }
  }
  await customersReady
  return Promise.all(raw.map((l) => resolveRateConfirmUrl(withCustomerPolicy(l))))
}

/** Every load of these shipments, voided included, shaped exactly like `listLoads` rows. */
export async function listLoadsByShipmentIds(ids: readonly string[]): Promise<Load[]> {
  return readFullLoads(async (fields) => [...(await batchByIndex<RawLoad>(
    { query: 'listLoadByShipmentId', keyArg: 'shipmentId', keyType: 'String!', fields }, ids, BOARD_BATCH,
  )).values()].flat())
}

/** Loads by id (the factoring queue's lookups), shaped like `listLoads` rows. */
export async function getLoads(ids: readonly string[]): Promise<Load[]> {
  return readFullLoads(async (fields) => [...(await batchGet<RawLoad>({ query: 'getLoad', fields }, ids, ID_BATCH)).values()])
}

/** Every assignment of these loads, grouped by load (replaces one `listLoadCarriersByLoad` per load). */
export async function listLoadCarriersByLoads(loadIds: readonly string[]): Promise<Map<string, LoadCarrierRecord[]>> {
  if (!modelAvailable('LoadCarrier')) return new Map()
  return readLoadCarriers((fields) => batchByIndex<LoadCarrierRecord>(
    { query: 'listLoadCarrierByLoadId', keyArg: 'loadId', keyType: 'String!', fields }, loadIds, BOARD_BATCH,
  ))
}

/** Every load of one customer (the `customerId` index), shaped like `listLoads` rows. */
export async function listLoadsByCustomer(customerId: string): Promise<Load[]> {
  return readFullLoads((fields) => listAllByIndex<RawLoad>('listLoadByCustomerId', { customerId }, fields, 1000))
}

/** Statuses at which a load is done as far as dispatch is concerned. */
const CLOSED_LOAD_STATUSES: readonly LoadWorkflowStatus[] = ['DELIVERED', 'INVOICING', 'CANCELED']

/** Every load that is not delivered/invoicing/canceled, all time (Dispatch, Appts, truck map). Voided included. */
export async function listOpenLoads(): Promise<Load[]> {
  const open = LOAD_WORKFLOW_STATUSES.filter((s) => !CLOSED_LOAD_STATUSES.includes(s))
  return readFullLoads(async (fields) => (await Promise.all(open.map((status) => listAllByIndex<RawLoad>(
    'listLoadByStatus', { status }, fields, 1000, { status: 'LoadStatus!' },
  )))).flat())
}

// ── Carriers (tmsCarrierActions) ─────────────────────────────────────────────
//
// The outside-carrier directory: who we may book, what they are insured for, who to
// pay and the paperwork behind it. Reads come off the generated queries and their
// GSIs; every write goes through the one Lambda, which owns the dedupe, the status
// table and the document protocol. No subscriptions — the board refreshes.

export type {
  CarrierRecord, CarrierContactRecord, CarrierPaymentMethodRecord, CarrierDocumentRecord,
  CarrierBundle, CarrierType, CarrierStatus, CarrierStatusReason, CarrierInactiveReason,
  CarrierDoNotUseReason, CarrierContactType, CarrierDocumentType, CarrierDocumentSource,
  CarrierPaymentMethodKind, CarrierPayeeType, AuthorityStatus, SafetyRating,
  ComplianceCheckStatus, CarrierEquipment, InsurancePolicy, InsurancePolicyType,
  QuickPayTier, RateConStatus, RateConRequiredField, BookingRequiredField,
} from '@/types/tms'

const CARRIER_FIELDS_BASE = `
  id name dbaName normalizedName type status statusReason statusNote statusChangedAt statusChangedBy
  mcNumber dotNumber scac inFmcsa
  authorityStatus authorityGrantedAt authorityExpiresAt
  safetyRating safetyRatingAt reviewType reviewedAt
  driverInspections driverOos vehicleInspections vehicleOos
  insurancePolicies equipment cargoTypes powerUnits trailerCount driverCount
  address phone email website dispatcherName dispatcherPhone dispatcherEmail
  paymentTermsDays quickPayEligible defaultQuickPayDays factorPaymentMethodId
  highwayStatus rmisStatus mcpStatus accountOwnerIds teamKey internalNotes
  loadCount lastLoadAt createdBy updatedBy version createdAt updatedAt
`
// Step K's per-party AI memory. Its own flag, like the Customer group above: a backend
// that predates the field must keep serving every other carrier field.
const CARRIER_V2_FIELDS = ['aiMemory']
let carriersHaveV2 = true
// Step N2's MCP risk score. Dropped and retried if the backend predates the field.
const CARRIER_V3_FIELDS = ['mcpRiskScore']
let carriersHaveV3 = true
// Aljex-exit: CA Intrastate / TX PUC numbers + expiries and the legacy flag; MyCarrierPackets review status, packet completion and last sync.
const CARRIER_V4_FIELDS = ['caIntrastateNumber', 'caIntrastateExpiresAt', 'txPucNumber', 'txPucExpiresAt', 'legacyImported', 'legacySource', 'mcpReviewStatus', 'mcpPacketCompletedAt', 'mcpSyncedAt', 'mcpInvitedAt', 'mcpInvitedTo', 'mcpInvitedBy']
let carriersHaveV4 = true
// Encrypted tax-ID vault mirror (masked last four, type, when it went on file). Dropped and retried if the backend predates it.
const CARRIER_V5_FIELDS = ['taxIdLast4', 'taxIdType', 'taxIdOnFileAt']
let carriersHaveV5 = true
const CARRIER_JSON_FIELDS: (keyof CarrierRecord)[] = ['insurancePolicies', 'address', 'aiMemory']
const CARRIER_CONTACT_FIELDS = `
  id carrierId name types email phone isPrimary rateConRecipient active
  createdBy updatedBy createdAt updatedAt
`
const CARRIER_PAYMENT_METHOD_FIELDS = `
  id carrierId method recipientType factorName factorAddress bankName accountName
  accountLast4 routingLast4 bankDetailsKey bankDetailsOnFileAt bankAccountType payeeEmail remitToAddress isPreferred status
  createdBy updatedBy createdAt updatedAt
`
const CARRIER_PAYMENT_METHOD_JSON_FIELDS: (keyof CarrierPaymentMethodRecord)[] = ['factorAddress', 'remitToAddress']
const CARRIER_DOCUMENT_FIELDS = `
  id carrierId type name s3Key contentType sizeBytes expiresAt loadCarrierId source
  uploadedBy createdAt updatedAt
`

/** Every Carrier read, with the newest group dropped and retried if the backend predates it. */
async function readCarriers<T>(run: (fields: string) => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await run([
        CARRIER_FIELDS_BASE,
        carriersHaveV2 ? CARRIER_V2_FIELDS.join(' ') : '',
        carriersHaveV3 ? CARRIER_V3_FIELDS.join(' ') : '',
        carriersHaveV4 ? CARRIER_V4_FIELDS.join(' ') : '',
        carriersHaveV5 ? CARRIER_V5_FIELDS.join(' ') : '',
      ].filter(Boolean).join(' '))
    } catch (err) {
      if (carriersHaveV5 && fieldNamed(CARRIER_V5_FIELDS, err)) {
        console.warn('[apiClient] backend has no Carrier tax-ID mirror fields yet — querying without them until deploy')
        carriersHaveV5 = false
        continue
      }
      if (carriersHaveV4 && fieldNamed(CARRIER_V4_FIELDS, err)) {
        console.warn('[apiClient] backend has no Carrier compliance/legacy fields yet — querying without them until deploy')
        carriersHaveV4 = false
        continue
      }
      if (carriersHaveV3 && fieldNamed(CARRIER_V3_FIELDS, err)) {
        console.warn('[apiClient] backend has no Carrier MCP risk score yet — querying without it until deploy')
        carriersHaveV3 = false
        continue
      }
      if (!carriersHaveV2 || !fieldNamed(CARRIER_V2_FIELDS, err)) throw err
      console.warn('[apiClient] backend has no Carrier AI memory yet — querying without it until deploy')
      carriersHaveV2 = false
    }
  }
}

/**
 * Every carrier write. Same contract as `directoryAction`: the Lambda's own message is
 * rethrown, so a refusal ("MC 123456 already belongs to Acme Trucking") reaches the
 * toast intact instead of `[object Object]`.
 */
export async function carrierAction<T>(action: string, input: unknown): Promise<T> {
  let r: { data: { tmsCarrierActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsCarrierActions($action: String!, $input: AWSJSON!) { tmsCarrierActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsCarrierActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = unwrapJson(r.data.tmsCarrierActions)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

// ── Carrier tax ID (encrypted vault; Docs/tms-build/AW_TAXID_DESIGN.md) ───────
//
// The number lives only in the Lambda-owned KMS vault. The Carrier row carries the masked mirror
// (taxIdLast4/taxIdType/taxIdOnFileAt). The clear value exists in exactly two places: the argument
// of setTaxId (typed by an ADMIN) and the revealTaxId response; callers keep it in component state,
// and nothing here logs, caches or stores it.

export interface TaxIdStatus {
  onFile: boolean
  last4?: string | null
  type?: 'EIN' | 'SSN' | null
  setAt?: string | null
  source?: 'ALJEX' | 'MCP' | 'MANUAL' | null
}
export type SetTaxIdResult =
  | { ok: true; last4: string; type: 'EIN' | 'SSN' }
  | { ok: false; duplicateOf: string }

export const getTaxIdStatus = (carrierId: string) => carrierAction<TaxIdStatus>('GET_TAX_ID_STATUS', { carrierId })
export const setTaxId = (carrierId: string, value: string, type?: 'EIN' | 'SSN') =>
  carrierAction<SetTaxIdResult>('SET_TAX_ID', { carrierId, value, ...(type ? { type } : {}) })
export const revealTaxId = (carrierId: string, reason: string) =>
  carrierAction<{ value: string; expiresInSeconds: number }>('REVEAL_TAX_ID', { carrierId, reason })
export const clearTaxId = (carrierId: string, reason: string) =>
  carrierAction<{ ok: true }>('CLEAR_TAX_ID', { carrierId, reason })

// ── Reads ────────────────────────────────────────────────────────────────────

export async function listCarriers(): Promise<CarrierRecord[]> {
  if (!modelAvailable('Carrier')) return []
  return cachedDirectory('carriers', async () => {
    const rows = await readCarriers((fields) => listAll<CarrierRecord>('listCarriers', fields, 1000))
    return rows.map((c) => unwrapJsonFields(c, CARRIER_JSON_FIELDS))
  })
}
export async function listCarriersByStatus(status: CarrierStatus): Promise<CarrierRecord[]> {
  if (!modelAvailable('Carrier')) return []
  // The index key is the Carrier.status enum, so the variable must be declared as one.
  const rows = await readCarriers((fields) => listAllByIndex<CarrierRecord>(
    'listCarrierByStatusAndName', { status }, fields, 1000, { status: 'CarrierStatus!' },
  ))
  return rows.map((c) => unwrapJsonFields(c, CARRIER_JSON_FIELDS))
}
/** MC and DOT are the two numbers a broker dedupes on; both indexes answer with a list. */
export async function carriersByMc(mcNumber: string): Promise<CarrierRecord[]> {
  const rows = await readCarriers((fields) => listAllByIndex<CarrierRecord>('listCarrierByMcNumber', { mcNumber }, fields, 1000))
  return rows.map((c) => unwrapJsonFields(c, CARRIER_JSON_FIELDS))
}
export async function carriersByDot(dotNumber: string): Promise<CarrierRecord[]> {
  const rows = await readCarriers((fields) => listAllByIndex<CarrierRecord>('listCarrierByDotNumber', { dotNumber }, fields, 1000))
  return rows.map((c) => unwrapJsonFields(c, CARRIER_JSON_FIELDS))
}
export async function getCarrier(id: string): Promise<CarrierRecord | null> {
  const r = await readCarriers(async (fields) => await client.graphql({
    query: `query GetCarrier($id: ID!) { getCarrier(id: $id) { ${fields} } }`,
    variables: { id },
  }) as { data: { getCarrier: CarrierRecord | null } })
  return r.data.getCarrier ? unwrapJsonFields(r.data.getCarrier, CARRIER_JSON_FIELDS) : null
}
/** Every document in the system — the board's "missing required docs" filter reads it. */
export async function listCarrierDocuments(): Promise<CarrierDocumentRecord[]> {
  if (!modelAvailable('CarrierDocument')) return []
  return listAll<CarrierDocumentRecord>('listCarrierDocuments', CARRIER_DOCUMENT_FIELDS, 1000)
}

/** One paginated directory read for remit flags; no bank details or per-carrier requests. */
export interface CarrierPayInfo { id?: string | null; accountLast4?: string | null; bankDetailsOnFileAt?: string | null; carrierId: string; payeeEmail?: string | null; recipientType?: string | null; factorName?: string | null; accountName?: string | null; method?: string | null; isPreferred?: boolean | null; status?: string | null }
export async function listCarrierRemitEmails(): Promise<CarrierPayInfo[]> {
  if (!modelAvailable('CarrierPaymentMethod')) throw new Error('Carrier payment methods are unavailable')
  return listAll('listCarrierPaymentMethods', 'id carrierId payeeEmail recipientType factorName accountName method accountLast4 bankDetailsOnFileAt isPreferred status', 1000)
}

/**
 * Where each carrier's money goes, for the AP board's Pay to and Payment info columns. Masked by
 * design: the bank name and the last four of the account and routing numbers are all the app
 * ever stores (`bankDetailsKey` is never read here), and MyCarrierPackets' full numbers are
 * dropped before they reach a row.
 */
export interface CarrierPaymentInfo {
  id: string
  carrierId: string
  method?: string | null
  recipientType?: string | null
  factorName?: string | null
  bankName?: string | null
  accountName?: string | null
  accountLast4?: string | null
  routingLast4?: string | null
  /** Set when the full routing + account numbers are on file for the Chase ACH file. */
  bankDetailsOnFileAt?: string | null
  payeeEmail?: string | null
  /** The method's own remit-to address: where a check is mailed. */
  remitToAddress?: { street?: string | null; city?: string | null; state?: string | null; zip?: string | null } | null
  /** A factor method's address, where a check to the factor is mailed. */
  factorAddress?: { street?: string | null; city?: string | null; state?: string | null; zip?: string | null } | null
  isPreferred?: boolean | null
  status?: string | null
  /** The carrier's own address, stamped on by the board once the carriers have loaded: a check's fallback address. */
  carrierAddress?: { street?: string | null; city?: string | null; state?: string | null; zip?: string | null } | null
  /**
   * The carrier's own `factorPaymentMethodId`, stamped on by the board once the carriers have loaded (it lives on the
   * carrier, not on the method). Unset means "not known yet"; null means the carrier names none.
   */
  carrierFactorMethodId?: string | null
}
export async function listCarrierPaymentInfo(): Promise<CarrierPaymentInfo[]> {
  if (!modelAvailable('CarrierPaymentMethod')) throw new Error('Carrier payment methods are unavailable')
  const rows = await listAll<CarrierPaymentInfo>('listCarrierPaymentMethods', 'id carrierId method recipientType factorName bankName accountName accountLast4 routingLast4 bankDetailsOnFileAt payeeEmail remitToAddress factorAddress isPreferred status', 1000)
  return rows.map((row) => unwrapJsonFields(row, ['remitToAddress', 'factorAddress'] as (keyof CarrierPaymentInfo)[]))
}

/** Everything one carrier profile renders, in one round trip's worth of parallel reads. */
export async function getCarrierBundle(id: string): Promise<CarrierBundle> {
  const [carrier, contacts, paymentMethods, documents, loadCarriers] = await Promise.all([
    getCarrier(id),
    listAllByIndex<CarrierContactRecord>('listCarrierContactByCarrierId', { carrierId: id }, CARRIER_CONTACT_FIELDS, 1000),
    listAllByIndex<CarrierPaymentMethodRecord>('listCarrierPaymentMethodByCarrierId', { carrierId: id }, CARRIER_PAYMENT_METHOD_FIELDS, 1000),
    listAllByIndex<CarrierDocumentRecord>('listCarrierDocumentByCarrierIdAndType', { carrierId: id }, CARRIER_DOCUMENT_FIELDS, 1000),
    listLoadCarriersByIndex('listLoadCarrierByCarrierId', { carrierId: id }),
  ])
  if (!carrier) throw new Error('Carrier not found')
  return {
    carrier,
    contacts,
    paymentMethods: paymentMethods.map((p) => unwrapJsonFields(p, CARRIER_PAYMENT_METHOD_JSON_FIELDS)),
    documents,
    loadCarriers,
  }
}

// ── Writes ───────────────────────────────────────────────────────────────────
// `expectedUpdatedAt` is the CAS token: the record as the caller last saw it. It is
// absent on a create. The server derives normalizedName, the status audit stamps and
// the load counters, so none of them are part of an input.

export type UpsertCarrierInput = { id?: string; expectedUpdatedAt?: string } & Partial<Omit<
  CarrierRecord,
  'id' | 'createdAt' | 'updatedAt' | 'createdBy' | 'updatedBy' | 'version'
  | 'normalizedName' | 'statusChangedAt' | 'statusChangedBy' | 'loadCount' | 'lastLoadAt'
  | 'taxIdLast4' | 'taxIdType' | 'taxIdOnFileAt'
>>
export async function upsertCarrier(input: UpsertCarrierInput): Promise<CarrierRecord> {
  return carrierAction<CarrierRecord>('UPSERT_CARRIER', input)
}

/** Status transitions go through a dedicated action so CAS and the transition table live server-side. */
export interface SetCarrierStatusInput {
  id: string
  expectedUpdatedAt: string
  status: CarrierStatus
  reason?: CarrierStatusReason
  note?: string
}
export async function setCarrierStatus(input: SetCarrierStatusInput): Promise<CarrierRecord> {
  return carrierAction<CarrierRecord>('SET_CARRIER_STATUS', input)
}

export interface UpsertCarrierContactInput {
  id?: string
  carrierId: string
  expectedUpdatedAt?: string
  name: string
  types?: CarrierContactType[]
  email?: string | null
  phone?: string | null
  isPrimary?: boolean
  rateConRecipient?: boolean
  active?: boolean
}
export async function upsertCarrierContact(input: UpsertCarrierContactInput): Promise<CarrierContactRecord> {
  return carrierAction<CarrierContactRecord>('UPSERT_CONTACT', input)
}
export async function archiveCarrierContact(input: { id: string; expectedUpdatedAt: string }): Promise<CarrierContactRecord> {
  return carrierAction<CarrierContactRecord>('ARCHIVE_CONTACT', input)
}

/** Only the last four digits ever leave the browser — the full numbers live in `bankDetailsKey`. */
export interface UpsertCarrierPaymentMethodInput {
  id?: string
  carrierId: string
  expectedUpdatedAt?: string
  method: CarrierPaymentMethodKind
  recipientType: CarrierPayeeType
  factorName?: string | null
  factorAddress?: Record<string, unknown> | null
  bankName?: string | null
  accountName?: string | null
  accountLast4?: string | null
  routingLast4?: string | null
  bankDetailsKey?: string | null
  payeeEmail?: string | null
  remitToAddress?: Record<string, unknown> | null
  isPreferred?: boolean
  status?: 'ACTIVE' | 'INACTIVE'
}
export async function upsertCarrierPaymentMethod(input: UpsertCarrierPaymentMethodInput): Promise<CarrierPaymentMethodRecord> {
  return carrierAction<CarrierPaymentMethodRecord>('UPSERT_PAYMENT_METHOD', input)
}
/**
 * Full routing + account numbers for the Chase ACH file. Admin only, server-side. The numbers travel in this one
 * request, are encrypted by the Lambda and are never returned: the response is the safe mirror (last fours).
 */
export interface SetCarrierBankDetailsInput {
  methodId: string
  expectedUpdatedAt: string
  routingNumber: string
  accountNumber: string
  accountType: 'CHECKING' | 'SAVINGS'
}
export async function setCarrierBankDetails(input: SetCarrierBankDetailsInput): Promise<CarrierPaymentMethodRecord> {
  return carrierAction<CarrierPaymentMethodRecord>('SET_BANK_DETAILS', input)
}
export async function clearCarrierBankDetails(input: { methodId: string; expectedUpdatedAt: string }): Promise<CarrierPaymentMethodRecord> {
  return carrierAction<CarrierPaymentMethodRecord>('CLEAR_BANK_DETAILS', input)
}
export async function archiveCarrierPaymentMethod(input: { id: string; expectedUpdatedAt: string }): Promise<CarrierPaymentMethodRecord> {
  return carrierAction<CarrierPaymentMethodRecord>('ARCHIVE_PAYMENT_METHOD', input)
}

/** Two steps, as in vendor-ap intake: presign, upload straight to S3, then commit the row. */
export async function prepareCarrierDocument(input: {
  carrierId: string
  type: CarrierDocumentType
  name: string
  contentType: string
  sizeBytes: number
}): Promise<{ uploadUrl: string; s3Key: string }> {
  return carrierAction<{ uploadUrl: string; s3Key: string }>('PREPARE_DOCUMENT', input)
}
export async function commitCarrierDocument(input: {
  carrierId: string
  type: CarrierDocumentType
  name: string
  s3Key: string
  contentType: string
  sizeBytes: number
  expiresAt?: string | null
}): Promise<CarrierDocumentRecord> {
  return carrierAction<CarrierDocumentRecord>('COMMIT_DOCUMENT', input)
}
export async function deleteCarrierDocument(input: { id: string }): Promise<{ id: string }> {
  return carrierAction<{ id: string }>('DELETE_DOCUMENT', input)
}

/** The nine booking fields on TmsSettings. Admin only, server-side. */
export interface CarrierSettingsPatch {
  allowedCarrierStatuses?: string[] | null
  requireCarrierApproval?: boolean | null
  requiredCarrierDocs?: string[] | null
  bookingRequiredFields?: string[] | null
  defaultCarrierTermsDays?: number | null
  quickPayTiers?: QuickPayTier[] | null
  rateConExpiryHours?: number | null
  rateConRequiredFields?: string[] | null
  insuranceWarnDays?: number | null
}
export async function saveCarrierSettings(patch: CarrierSettingsPatch, expectedUpdatedAt?: string): Promise<TmsSettings> {
  return carrierAction<TmsSettings>('SAVE_CARRIER_SETTINGS', { id: 'default', expectedUpdatedAt, ...patch })
}

/** Upload to the presigned PUT from PREPARE_DOCUMENT. `contentType` must be the value the
 *  URL was signed for (the browser's file.type may be empty) — so must the length. */
export async function uploadCarrierDocumentFile(file: File, uploadUrl: string, contentType: string): Promise<void> {
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    body: file,
    headers: { 'content-type': contentType, 'content-length': String(file.size) },
  })
  if (!res.ok) throw new Error(`Upload failed: ${res.status} ${res.statusText}`)
}

export async function getCarrierDocumentUrl(s3Key: string): Promise<string> {
  return getRateConfirmUrl(s3Key) // same bucket, same presigned URL mechanism
}

// ── Booking · rate con · dispatch (tmsShipmentActions) ───────────────────────
// These five live on the shipment Lambda, not the carrier one: they move load money
// and load status inside its transaction, so they answer with the whole ShipmentBundle.

export interface BookCarrierInput {
  loadId: string
  expectedUpdatedAt: string
  carrierId: string
  carrierRepId?: string | null
  carrierRateCents: number
  /** Extra CARRIER-side lines beside the LINEHAUL the rate itself creates. */
  charges?: LoadChargeInput[]
  contactId?: string | null
  dispatcherName?: string | null
  dispatcherPhone?: string | null
  dispatcherEmail?: string | null
  /** Ivan Cartage only (Step AQ): the roster driver id; a typed name is refused. */
  driverId?: string | null
  driverName?: string | null
  driverPhone?: string | null
  driver2Name?: string | null
  driver2Phone?: string | null
  truckNumber?: string | null
  trailerNumber?: string | null
  plates?: string | null
  vin?: string | null
  equipmentType?: string | null
  trackingProvider?: string | null
  quickPayDays?: number | null
  paymentTermsDays?: number | null
  /** The `key` of every warning the booker ticked off. Blocks can never be acknowledged. */
  acknowledgeWarnings?: string[]
  /** Admin only: book past the insurance / packet / risk blocks; the reason is kept in the audit trail. */
  overrideReason?: string
}
export async function bookCarrier(input: BookCarrierInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('BOOK_CARRIER', input)
}

/** AT-plan: another outside carrier next to the live ones (up to four). `legStopIds` empty/absent = all stops. */
export type AddCarrierInput = BookCarrierInput & { legStopIds?: string[] }
/** Books by directory carrier (`carrierId`); a typed carrier (`carrierName`) is the server's other branch. */
export async function addCarrier(input: AddCarrierInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('ADD_CARRIER', input)
}

/** `quickPayDays: null` clears the election; any other value must match a configured tier. */
export async function setQuickPay(input: { loadCarrierId: string; quickPayDays: number | null }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SET_QUICK_PAY', input)
}

/** The PDF is built in the browser (`buildRateConPdf`); a re-send voids the prior token. */
export async function sendRateCon(input: {
  loadCarrierId: string
  pdfBase64: string
  to: string[]
  cc?: string[]
  expiresHours?: number
  /** What this PDF printed (and its change list), stored so the next send can say what moved. */
  snapshot?: RateConSnapshot
}): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SEND_RATE_CON', input)
}
/** The version last sent on an assignment and what it printed (null before snapshots existed). */
export async function getRateConRevision(loadCarrierId: string): Promise<{ version: number; snapshot: RateConSnapshot | null }> {
  return shipmentAction<{ version: number; snapshot: RateConSnapshot | null }>('GET_RATE_CON_REVISION', { loadCarrierId })
}
export async function voidRateCon(input: { loadCarrierId: string }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('VOID_RATE_CON', input)
}

export interface DispatchLoadInput {
  loadId: string
  /** Required when the load has two or more carriers: the one that is rolling. */
  loadCarrierId?: string | null
  dispatchedAt: string
  pickupEtaAt?: string | null
  driverName?: string | null
  driverPhone?: string | null
  truckNumber?: string | null
  trailerNumber?: string | null
  trackingProvider?: string | null
  nextCheckCallAt?: string | null
  nextCheckCallNote?: string | null
  note?: string | null
}
export async function dispatchLoad(input: DispatchLoadInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('DISPATCH_LOAD', input)
}

// ── Tracking & check calls (tmsTrackingActions) ──────────────────────────────
//
// Step D. The event log (LoadCheckCall) and the tokenised links (TrackingLink). The
// writes split by what they touch: anything that moves a Load's status or its money
// stays on the shipment router and returns the bundle; the link, text and settings
// actions live on their own router because they reach Twilio, SES and Cognito.

export type {
  CheckCallType, CheckCallSource, IncidentType, LoadCheckCallRecord, TrackingLinkRecord,
  TrackingLinkKind, TrackingLinkStatus, TrackingLinkChannel, TrackingContact,
  CheckCallNotifyChannel, CheckCallChargeSnapshot,
} from '@/types/tms'

const LOAD_CHECK_CALL_FIELDS = `
  id loadId shipmentId loadCarrierId stopId at type source
  incidentType incidentOpen resolvedAt resolvedBy resolutionNote
  statusBefore statusAfter city state lat lng accuracyM
  personName note driverMessageId charges
  nextCheckCallAt nextCheckCallNote pickupEtaAt deliveryEtaAt
  createdBy createdAt updatedAt
`
const LOAD_CHECK_CALL_JSON_FIELDS: (keyof LoadCheckCallRecord)[] = ['charges']

const TRACKING_LINK_FIELDS = `
  id kind shipmentId shipmentNumber customerId customerName url notes loadId loadCarrierId status expiresAt
  sentTo sentVia sentAt smsMessageId contactName contactEmail contactPhone
  showCarrier showPosition openCount lastOpenedAt requestCount
  pingCount lastPingAt lastPingLat lastPingLng lastPingAccuracyM
  provider providerRef consentAt
  revokedAt revokedBy createdBy createdAt updatedAt
`
// Step E's carrier upload portal counts its files on the link row. Its own flag, as
// everywhere else: the tracking tab must still list links on a pre-deploy backend.
const TRACKING_LINK_UPLOAD_FIELDS = ['uploadCount', 'lastUploadAt', 'neededTypes']
let trackingLinksHaveUploads = true

/**
 * Every tracking write. Same contract as `carrierAction`: the Lambda's own refusal
 * ("own trucks track through Motive and the driver app") reaches the toast intact.
 */
export async function trackingAction<T>(action: string, input: unknown): Promise<T> {
  let r: { data: { tmsTrackingActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsTrackingActions($action: String!, $input: AWSJSON!) { tmsTrackingActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsTrackingActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = unwrapJson(r.data.tmsTrackingActions)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

// ── Writes ───────────────────────────────────────────────────────────────────

/** A charge an incident asks for. BOTH bills the customer and pays the carrier. */
export interface CheckCallChargeInput {
  side: ChargeSide | 'BOTH'
  code: string
  label?: string | null
  rateCents: number
  count?: number | null
}

export interface LogCheckCallInput {
  loadId: string
  /** The Load's `updatedAt` as the dialog read it. */
  expectedUpdatedAt: string
  at: string
  type: CheckCallType
  stopId?: string | null
  incidentType?: IncidentType | null
  city?: string | null
  state?: string | null
  lat?: number | null
  lng?: number | null
  personName?: string | null
  note?: string | null
  charges?: CheckCallChargeInput[]
  /** `null` clears the reminder; omitted leaves it alone. */
  nextCheckCallAt?: string | null
  nextCheckCallNote?: string | null
}

/**
 * Every check-call write answers the same way: the whole bundle, plus the LoadCheckCall
 * row it wrote. `event` is null for the one action that schedules without logging.
 */
export interface CheckCallResult {
  bundle: ShipmentBundle
  event: LoadCheckCallRecord | null
}

export async function logCheckCall(input: LogCheckCallInput): Promise<CheckCallResult> {
  return shipmentAction<CheckCallResult>('LOG_CHECK_CALL', input)
}

export async function resolveIncident(input: { checkCallId: string; note?: string | null }): Promise<CheckCallResult> {
  return shipmentAction<CheckCallResult>('RESOLVE_INCIDENT', input)
}

/** The banner's Edit reminder / Snooze / No reminder. `nextCheckCallAt: null` clears it. */
export async function setNextCheckCall(input: {
  loadId: string
  expectedUpdatedAt: string
  nextCheckCallAt: string | null
  note?: string | null
}): Promise<CheckCallResult> {
  return shipmentAction<CheckCallResult>('SET_NEXT_CHECK_CALL', input)
}

/** ETAs live on the ACTIVE assignment, so this is keyed by LoadCarrier, not Load. */
export async function setEta(input: {
  loadCarrierId: string
  expectedUpdatedAt: string
  pickupEtaAt?: string | null
  deliveryEtaAt?: string | null
  note?: string | null
}): Promise<CheckCallResult> {
  return shipmentAction<CheckCallResult>('SET_ETA', input)
}

/** What the server did with the text. `url` is copyable whatever the status says. */
export type TrackingSmsStatus = 'SENT' | 'COPY' | 'NOT_CONFIGURED' | 'FAILED'
export interface SendTrackingLinkResult {
  link: TrackingLinkRecord
  url: string
  smsStatus: TrackingSmsStatus
  smsError: string | null
  messageId: string | null
}
export async function sendTrackingLink(input: {
  loadCarrierId: string
  to?: string | null
  via: 'SMS' | 'COPY'
  message?: string | null
}): Promise<SendTrackingLinkResult> {
  return trackingAction<SendTrackingLinkResult>('SEND_TRACKING_LINK', input)
}

export async function revokeTrackingLink(input: { trackingLinkId: string }): Promise<{ link: TrackingLinkRecord }> {
  return trackingAction<{ link: TrackingLinkRecord }>('REVOKE_TRACKING_LINK', input)
}

export type CustomerLinkEmailStatus = 'SENT' | 'COPY' | 'NOT_SENT'
export interface SendCustomerLinkResult {
  link: TrackingLinkRecord
  url: string
  emailStatus: CustomerLinkEmailStatus
  emailError: string | null
  /** The patched shipment, so the next call's `expectedVersion` needs no refetch. */
  shipment: ShipmentRecord
}
export async function sendCustomerLink(input: {
  shipmentId: string
  expectedVersion: number
  expiresAt?: string
  customerId?: string | null
  notes?: string | null
  to: string[]
  cc?: string[]
  message?: string | null
  via: 'EMAIL' | 'COPY'
  regenerate?: boolean
}): Promise<SendCustomerLinkResult> {
  return trackingAction<SendCustomerLinkResult>('SEND_CUSTOMER_LINK', input)
}

export async function revokeCustomerLink(input: { trackingLinkId: string }): Promise<{ link: TrackingLinkRecord }> {
  return trackingAction<{ link: TrackingLinkRecord }>('REVOKE_CUSTOMER_LINK', input)
}
export async function extendCustomerLink(input: { trackingLinkId: string; expiresAt: string }): Promise<{ link: TrackingLinkRecord; url: string }> {
  return trackingAction('EXTEND_CUSTOMER_LINK', input)
}

export async function listCustomerLinks(): Promise<TrackingLinkRecord[]> {
  return listTrackingIndex<TrackingLinkRecord>({
    name: 'listTrackingLinks',
    decls: '$filter: ModelTrackingLinkFilterInput',
    args: 'filter: $filter',
    variables: { filter: { kind: { eq: 'CUSTOMER_VIEW' } } },
    fields: TRACKING_LINK_FIELDS,
    limit: 200,
  })
}

/** The check-call dialog's "text this to the driver". Never undoes the check call. */
export async function textDriver(input: { loadCarrierId: string; body: string }): Promise<{
  messageId: string | null
  smsStatus: TrackingSmsStatus
  smsError: string | null
}> {
  return trackingAction<{ messageId: string | null; smsStatus: TrackingSmsStatus; smsError: string | null }>(
    'TEXT_DRIVER', input,
  )
}

/** The fourteen tracking fields on TmsSettings. Admin only, validated server-side. */
export interface TrackingSettingsPatch {
  checkCallDefaultIntervalHours?: number | null
  checkCallGraceMinutes?: number | null
  checkCallNotifyChannel?: CheckCallNotifyChannel | null
  checkCallSlackChannelId?: string | null
  trackingLinkExpiryHours?: number | null
  customerLinkExpiryDays?: number | null
  customerLinkShowsCarrier?: boolean | null
  customerLinkShowsPosition?: boolean | null
  checkCallSkipWhenDriverActive?: boolean | null
  trackingContact?: TrackingContact | null
  trackingSmsTemplate?: string | null
  /**
   * Step J's shared tracking defaults. Stored and shown now, read by nothing until a
   * tracking provider is live — the provider pages say so rather than implying a
   * setting is in force.
   */
  trackByDefault?: boolean | null
  autoStatusFromGeofence?: boolean | null
  trackingIntervalMin?: number | null
  trackingDurationHours?: number | null
}
export async function saveTrackingSettings(patch: TrackingSettingsPatch, expectedUpdatedAt?: string): Promise<TmsSettings> {
  return trackingAction<TmsSettings>('SAVE_TRACKING_SETTINGS', { id: 'default', expectedUpdatedAt, ...patch })
}

// ── Reads ────────────────────────────────────────────────────────────────────

/**
 * Page a tracking index to the end. Separate from `listAllByIndex` because these
 * queries need a sort direction and, for the Motive history, a key range — neither of
 * which a map of scalar arguments can express.
 */
async function listTrackingIndex<T>(opts: {
  name: string
  /** Variable declarations without the paging token, e.g. `$loadId: String!`. */
  decls: string
  /** The arguments as the query passes them, e.g. `loadId: $loadId`. */
  args: string
  variables: Record<string, unknown>
  fields: string
  limit: number
  sortDirection?: 'ASC' | 'DESC'
}): Promise<T[]> {
  const dir = opts.sortDirection ? `, sortDirection: ${opts.sortDirection}` : ''
  const rows: T[] = []
  let nextToken: string | null = null
  do {
    const r = await client.graphql({
      query: `query ${opts.name}(${opts.decls}, $nextToken: String) {
        ${opts.name}(${opts.args}, limit: ${opts.limit}${dir}, nextToken: $nextToken) {
          items { ${opts.fields} } nextToken
        }
      }`,
      variables: { ...opts.variables, nextToken },
    }) as { data: Record<string, { items: (T | null)[]; nextToken?: string | null }> }
    const page = r.data[opts.name]
    for (const item of page.items) if (item) rows.push(item)
    nextToken = page.nextToken ?? null
  } while (nextToken)
  return rows
}

/** One load's event log, newest first — the order the Tracking tab renders. */
export async function listCheckCallsByLoad(loadId: string): Promise<LoadCheckCallRecord[]> {
  const rows = await listTrackingIndex<LoadCheckCallRecord>({
    name: 'listLoadCheckCallByLoadIdAndAt',
    decls: '$loadId: String!',
    args: 'loadId: $loadId',
    variables: { loadId },
    fields: LOAD_CHECK_CALL_FIELDS,
    limit: 500,
    sortDirection: 'DESC',
  })
  return rows.map((r) => unwrapJsonFields(r, LOAD_CHECK_CALL_JSON_FIELDS))
}

/** Every unresolved incident across the book, newest first. The sparse key is the filter. */
export async function listOpenIncidents(): Promise<LoadCheckCallRecord[]> {
  const rows = await listTrackingIndex<LoadCheckCallRecord>({
    name: 'listLoadCheckCallByIncidentOpenAndAt',
    decls: '$incidentOpen: String!',
    args: 'incidentOpen: $incidentOpen',
    variables: { incidentOpen: 'OPEN' },
    fields: LOAD_CHECK_CALL_FIELDS,
    limit: 500,
    sortDirection: 'DESC',
  })
  return rows.map((r) => unwrapJsonFields(r, LOAD_CHECK_CALL_JSON_FIELDS))
}

export async function listTrackingLinksByShipment(shipmentId: string): Promise<TrackingLinkRecord[]> {
  for (;;) {
    const fields = trackingLinksHaveUploads
      ? `${TRACKING_LINK_FIELDS} ${TRACKING_LINK_UPLOAD_FIELDS.join(' ')}`
      : TRACKING_LINK_FIELDS
    try {
      return await listAllByIndex<TrackingLinkRecord>('listTrackingLinkByShipmentId', { shipmentId }, fields, 200)
    } catch (err) {
      if (!trackingLinksHaveUploads || !fieldNamed(TRACKING_LINK_UPLOAD_FIELDS, err)) throw err
      console.warn('[apiClient] backend has no upload fields on TrackingLink yet — querying without them until deploy')
      trackingLinksHaveUploads = false
    }
  }
}

/**
 * Every ACTIVE carrier-ping link, for the Errors tab's "this truck has gone quiet" rule.
 *
 * This is a filtered list, not a query, and the cost is worth stating plainly:
 * `TrackingLink` is indexed on `shipmentId` and `loadId` only, so there is no key that
 * answers "which links are live" and the filter is applied by the server after it reads
 * the table. What comes back is bounded — a ping link is minted when a load is dispatched
 * and revoked or expired when it delivers, so the rows are the trucks currently rolling —
 * but the read behind it is not, which is why both the rows kept and the pages walked are
 * capped here and why the Errors tab asks once a minute rather than on every render.
 *
 * The alternative is one `listTrackingLinkByShipmentId` per in-transit shipment on every
 * poll, which is a query per shipment instead of a request per poll — worse, and it grows
 * with the board. The upload fields stay out of the selection, so this read needs none of
 * `listTrackingLinksByShipment`'s pre-deploy flag.
 */
export async function listCarrierPingLinks(limit = 500): Promise<TrackingLinkRecord[]> {
  const rows: TrackingLinkRecord[] = []
  let nextToken: string | null = null
  // A filtered page can come back empty with more behind it, so paging stops on the rows
  // collected or on the page budget, never on an empty page.
  for (let page = 0; page < 8; page += 1) {
    const r = await client.graphql({
      query: `query ListTrackingLinks($filter: ModelTrackingLinkFilterInput, $nextToken: String) {
        listTrackingLinks(filter: $filter, limit: 1000, nextToken: $nextToken) {
          items { ${TRACKING_LINK_FIELDS} } nextToken
        }
      }`,
      variables: {
        filter: { status: { eq: 'ACTIVE' }, kind: { eq: 'CARRIER_PING' } },
        nextToken,
      },
    }) as { data: { listTrackingLinks: { items: (TrackingLinkRecord | null)[]; nextToken?: string | null } } }
    const got = r.data.listTrackingLinks
    for (const item of got.items) if (item) rows.push(item)
    nextToken = got.nextToken ?? null
    if (!nextToken || rows.length >= limit) break
  }
  return rows.length > limit ? rows.slice(0, limit) : rows
}

/** Motive breadcrumbs for one truck inside a window, oldest → newest. */
export async function listTruckPositions(truckId: string, from: string, to: string): Promise<TruckLocation[]> {
  return listTrackingIndex<TruckLocation>({
    name: 'listTruckLocationHistoryByTruckIdAndLocatedAt',
    decls: '$truckId: String!, $from: String!, $to: String!',
    args: 'truckId: $truckId, locatedAt: { between: [$from, $to] }',
    variables: { truckId, from, to },
    fields: TRUCK_LOCATION_HISTORY_FIELDS,
    limit: 1000,
    sortDirection: 'ASC',
  })
}

// ── Step AO block: load breadcrumbs, the planned route, provider tracking ───────

/** The load-keyed columns Step AO adds to TruckLocationHistory. */
const LOAD_BREADCRUMB_FIELDS = 'truckId unitNumber lat lon bearing speed locatedAt description source syncedAt loadId accuracyM approx'

/**
 * Every position filed against one load inside a window (driver link, shared pin,
 * geocoded reply, provider), oldest → newest. Motive / Blue Ink rows are NOT here —
 * they are read by the leg's truck through `listTruckPositions`.
 */
export async function listLoadBreadcrumbs(loadId: string, from: string, to: string): Promise<TrackingFix[]> {
  const rows = await listTrackingIndex<Record<string, unknown>>({
    name: 'listTruckLocationHistoryByTruckIdAndLocatedAt',
    decls: '$truckId: String!, $from: String!, $to: String!',
    args: 'truckId: $truckId, locatedAt: { between: [$from, $to] }',
    variables: { truckId: loadPingKey(loadId), from, to },
    fields: LOAD_BREADCRUMB_FIELDS,
    limit: 1000,
    sortDirection: 'ASC',
  })
  return rows.map(fixOfRow).filter((f): f is TrackingFix => f !== null)
}

export interface LoadRoute {
  encoded: string | null; meters: number | null; seconds: number | null
  source: 'ROUTES_API' | 'DIRECTIONS_LEGACY' | 'ESTIMATE' | 'NONE'
  cached: boolean; fetchedAt: string | null
  waypoints: Array<{ type: 'pickup' | 'delivery' | 'stop'; lat: number; lng: number; name: string | null }>
  /** Why the route is an estimate / absent ("No server Maps key", "Delivery address has no coordinates", Google's status). */
  reason: string | null
}

/** The load's planned route (server-side Routes API, cached per lane). Never throws for a Google problem. */
export async function getLoadRoute(loadId: string): Promise<LoadRoute> {
  return trackingAction<LoadRoute>('GET_LOAD_ROUTE', { loadId })
}

export async function startProviderTracking(input: { loadCarrierId: string; provider: string }): Promise<{ link: TrackingLinkRecord; mode: 'STUB' | 'LIVE'; message: string }> {
  return trackingAction<{ link: TrackingLinkRecord; mode: 'STUB' | 'LIVE'; message: string }>('START_PROVIDER_TRACKING', input)
}

export async function stopProviderTracking(input: { linkId: string }): Promise<{ link: TrackingLinkRecord }> {
  return trackingAction<{ link: TrackingLinkRecord }>('STOP_PROVIDER_TRACKING', input)
}
// ── end Step AO block ────────────────────────────────────────────────────────────

/**
 * Every load with a check call on the clock, soonest first. `checkCallOpen` is the
 * sparse GSI key, so this reads only the loads that are actually being tracked.
 */
export async function listCheckCallWorklist(): Promise<Load[]> {
  const rows = await listTrackingIndex<Load>({
    name: 'listLoadByCheckCallOpenAndNextCheckCallAt',
    decls: '$checkCallOpen: String!',
    args: 'checkCallOpen: $checkCallOpen',
    variables: { checkCallOpen: 'OPEN' },
    fields: loadFields(),
    limit: 1000,
    sortDirection: 'ASC',
  })
  return rows.map((l) => unwrapJsonFields(l, ['stops']))
}

/** One load's assignments — the worklist reads the ACTIVE one for carrier and driver phone. */
export async function listLoadCarriersByLoad(loadId: string): Promise<LoadCarrierRecord[]> {
  return listLoadCarriersByIndex('listLoadCarrierByLoadId', { loadId })
}

/**
 * Every assignment in the book. The shipments board reads the ACTIVE leg of each load
 * for its CARRIER / DRIVER / TRUCK / AP columns, and the Brokerage dashboard groups by
 * carrier; both need the whole table rather than one load's legs, and the bounced and
 * TONU rows come with it because "who hauled it before" is part of that history.
 */
export async function listLoadCarriers(): Promise<LoadCarrierRecord[]> {
  return readLoadCarriers((fields) => listAll<LoadCarrierRecord>('listLoadCarriers', fields, 10000))
}

// ── Documents & delivery (tmsShipmentActions · tmsTrackingActions) ───────────
//
// Step E. ShipmentDocument is the shipment's index of every file it has, wherever the
// bytes live; ShipmentNotice is every e-mail the system tried to send, with the text it
// rendered. The writes split the way step D's did: the rows and the AR gate belong to
// the shipment router, the links and SES to the tracking router. Neither model has
// subscriptions, so the Documents tab polls (src/hooks/useShipmentDocuments.ts).

export type {
  ShipmentDocumentRecord, ShipmentDocumentType, ShipmentDocumentSource, ShipmentDocumentAudience,
  ShipmentDocumentStatus, ShipmentDocumentReviewStatus, ShipmentDocumentSection,
  ShipmentNoticeRecord, ShipmentNoticeKind, ShipmentNoticeStatus, DocGateResult,
} from '@/types/tms'

const SHIPMENT_DOCUMENT_FIELDS = `
  id shipmentId orderId loadId loadCarrierId stopId
  type name s3Key contentType sizeBytes originalS3Key originalContentType pdfConversion pages source sourceRef audience
  status version supersedesId
  reviewStatus reviewedAt reviewedBy reviewNote uploadLinkId
  voidedAt voidedBy voidReason uploadedBy uploadedAt
  createdBy createdAt updatedAt
`
const SHIPMENT_NOTICE_FIELDS = `
  id shipmentId loadId loadCarrierId kind milestone channel
  to cc subject body attachments status error messageId sentAt trackingLinkId
  deliveryStatus deliveredAt deliveryError deliveryLog
  at createdBy createdAt updatedAt
`
const SHIPMENT_NOTICE_JSON_FIELDS: (keyof ShipmentNoticeRecord)[] = ['attachments', 'deliveryLog']

// Both models arrive with step E's deploy, and until it lands AppSync has no such
// query at all — the error names the query, not a field, so the field-level self-heal
// above cannot see it. Degrade to "this shipment has no documents" (the same bargain
// `payCreditsDeployed` strikes) rather than failing every shipment page mid-deploy.
let documentModelsAvailable = modelsAvailable(['ShipmentDocument', 'ShipmentNotice'])
const isMissingDocumentModel = (err: unknown) =>
  /Cannot query field ['"]listShipment(Document|Notice)|Unknown type ['"]ShipmentDocument/i.test(safeStringify(err))

/** False once a read proved the backend predates the document models. */
export const shipmentDocumentsDeployed = () => documentModelsAvailable

function forgetDocumentModels(err: unknown): void {
  if (!isMissingDocumentModel(err)) throw err
  console.warn('[apiClient] backend has no document models yet — reading no documents until deploy')
  documentModelsAvailable = false
}

/**
 * One shipment's documents, oldest first — the order `ShipmentBundle.documents` comes
 * back in from the Lambda, so a page that swaps a write's bundle in sees the same
 * sequence it read. A view that wants newest first sorts its own copy.
 */
export async function listShipmentDocuments(shipmentId: string): Promise<ShipmentDocumentRecord[]> {
  if (!documentModelsAvailable) return []
  try {
    return await listTrackingIndex<ShipmentDocumentRecord>({
      name: 'listShipmentDocumentByShipmentIdAndUploadedAt',
      decls: '$shipmentId: String!',
      args: 'shipmentId: $shipmentId',
      variables: { shipmentId },
      fields: SHIPMENT_DOCUMENT_FIELDS,
      limit: 500,
      sortDirection: 'ASC',
    })
  } catch (err) {
    forgetDocumentModels(err)
    return []
  }
}

/**
 * Every carrier-portal upload still waiting on a person, oldest first: the queue is
 * worked in the order the carriers sent them. The index is sparse — only CARRIER_PORTAL
 * rows ever carry PENDING — so this reads exactly the worklist however big the book is.
 */
export async function listDocumentReviewQueue(): Promise<ShipmentDocumentRecord[]> {
  if (!documentModelsAvailable) return []
  try {
    return await listTrackingIndex<ShipmentDocumentRecord>({
      // The index key is the model's own enum, so the variable must be declared as one.
      name: 'listShipmentDocumentByReviewStatusAndUploadedAt',
      decls: '$reviewStatus: ShipmentDocumentReviewStatus!',
      args: 'reviewStatus: $reviewStatus',
      variables: { reviewStatus: 'PENDING' },
      fields: SHIPMENT_DOCUMENT_FIELDS,
      limit: 500,
      sortDirection: 'ASC',
    })
  } catch (err) {
    forgetDocumentModels(err)
    return []
  }
}

/** One shipment's e-mail history, newest first. A NOT_SENT row is still readable. */
export async function listShipmentNotices(shipmentId: string): Promise<ShipmentNoticeRecord[]> {
  if (!documentModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<ShipmentNoticeRecord>({
      name: 'listShipmentNoticeByShipmentIdAndAt',
      decls: '$shipmentId: String!',
      args: 'shipmentId: $shipmentId',
      variables: { shipmentId },
      fields: SHIPMENT_NOTICE_FIELDS,
      limit: 200,
      sortDirection: 'DESC',
    })
    return rows.map((n) => unwrapJsonFields(n, SHIPMENT_NOTICE_JSON_FIELDS))
  } catch (err) {
    forgetDocumentModels(err)
    return []
  }
}

// ── Document writes (tmsShipmentActions) ─────────────────────────────────────

export interface PrepareDocumentUploadInput {
  shipmentId: string
  type: ShipmentDocumentType
  name: string
  contentType: string
  sizeBytes: number
}
/** A presigned PUT pinned to the type and the length, good for five minutes. */
export interface PreparedDocumentUpload {
  uploadUrl: string
  s3Key: string
  documentId: string
}
export async function prepareDocumentUpload(input: PrepareDocumentUploadInput): Promise<PreparedDocumentUpload> {
  return shipmentAction<PreparedDocumentUpload>('PREPARE_DOCUMENT_UPLOAD', input)
}

/**
 * Every document write answers the same way: the whole bundle (its `documents`, the
 * order's re-cached `docsMissing`) plus the row it wrote, so a dialog swaps the
 * response in rather than re-reading the shipment.
 */
export interface DocumentResult {
  bundle: ShipmentBundle
  document: ShipmentDocumentRecord
}

export interface CommitDocumentInput {
  shipmentId: string
  /** Both from the PREPARE_DOCUMENT_UPLOAD that signed the PUT. */
  documentId: string
  s3Key: string
  type: ShipmentDocumentType
  name: string
  contentType: string
  sizeBytes: number
  /** Which section the row lands in: order → Customer, assignment → Carrier, neither → Shipment. */
  orderId?: string | null
  loadId?: string | null
  loadCarrierId?: string | null
  stopId?: string | null
  /** Defaults to the type's own audience; INTERNAL keeps a file in the building. */
  audience?: ShipmentDocumentAudience | null
  /**
   * Replace: the ACTIVE POD or customer rate confirmation this file takes over. It is retired as SUPERSEDED (kept, bytes and all)
   * in the same transaction, and the swap is audited on the shipment. Refused once the invoice has gone out.
   */
  replacesDocumentId?: string | null
  replaceReason?: string | null
}
export async function commitDocument(input: CommitDocumentInput): Promise<DocumentResult> {
  return shipmentAction<DocumentResult>('COMMIT_DOCUMENT', input)
}

export interface SaveGeneratedDocumentInput {
  shipmentId: string
  type: 'BOL' | 'LOAD_SUMMARY' | 'RATE_CON'
  loadId?: string | null
  loadCarrierId?: string | null
  /** BOL only: one delivery stop's own BOL (its own version chain). */
  stopId?: string | null
  /** BOL only: a customer copy with rates; stored for the customer only, its own version chain. */
  rated?: boolean
  /** `[A-Za-z0-9-]{1,20}`; goes into the stored file name (e.g. `d2`, `rated`). */
  referenceSuffix?: string | null
  /** The PDF the browser built, base64 with no data: prefix. */
  pdfBase64: string
  filename: string
}
export async function saveGeneratedDocument(input: SaveGeneratedDocumentInput): Promise<DocumentResult> {
  return shipmentAction<DocumentResult>('SAVE_GENERATED_DOCUMENT', input)
}

export interface EmailBolInput {
  shipmentId: string
  /** A stored, ACTIVE, plain (not rated) BOL of this shipment. */
  documentId: string
  to: string[]
  cc?: string[]
  message?: string | null
  party: 'CARRIER' | 'DISPATCHER' | 'DRIVER' | 'CUSTOMER'
}
export interface EmailBolResult {
  message: ShipmentMessageRecord
  emailStatus: 'SENT' | 'NOT_SENT'
  emailError: string | null
  /** Presigned link to the stored PDF, present when the e-mail was not sent. */
  downloadUrl?: string | null
}
export async function emailBol(input: EmailBolInput): Promise<EmailBolResult> {
  return shipmentAction<EmailBolResult>('EMAIL_BOL', input)
}

/** E-mails the carrier's dispatcher the load's stops (addresses, appointments, refs); never money, never dispatches. */
export interface SendAddressDetailsInput {
  loadCarrierId: string
  to: string[]
  cc?: string[]
}
export interface SendAddressDetailsResult { sent: boolean; to: string[]; cc: string[]; subject: string }
export async function sendAddressDetails(input: SendAddressDetailsInput): Promise<SendAddressDetailsResult> {
  return shipmentAction<SendAddressDetailsResult>('SEND_ADDRESS_DETAILS', input)
}

/** Points a shipment at a file the driver app already holds; the bytes are never copied. */
export interface AttachDriverDocInput {
  shipmentId: string
  loadId: string
  submissionDocId: string
  type: 'POD' | 'RATE_CON' | 'PHOTO' | 'OTHER'
}
export async function attachDriverDoc(input: AttachDriverDocInput): Promise<DocumentResult> {
  return shipmentAction<DocumentResult>('ATTACH_DRIVER_DOC', input)
}

/** PENDING carrier-portal rows only. Nothing a carrier sent satisfies a gate until this. */
export interface ReviewDocumentInput {
  documentId: string
  decision: 'ACCEPT' | 'REJECT'
  /** ACCEPT may retype the upload, within what a carrier is allowed to send. */
  type?: ShipmentDocumentType
  audience?: ShipmentDocumentAudience
  note?: string | null
}
export async function reviewDocument(input: ReviewDocumentInput): Promise<DocumentResult> {
  return shipmentAction<DocumentResult>('REVIEW_DOCUMENT', input)
}

/** ACTIVE rows that own their bytes; a generated row may change audience only. */
export interface UpdateDocumentInput {
  documentId: string
  name?: string
  type?: ShipmentDocumentType
  audience?: ShipmentDocumentAudience
  orderId?: string | null
  loadCarrierId?: string | null
}
export async function updateDocument(input: UpdateDocumentInput): Promise<DocumentResult> {
  return shipmentAction<DocumentResult>('UPDATE_DOCUMENT', input)
}

/** The row goes VOID and stops counting; the file itself is never deleted. */
export async function voidDocument(input: { documentId: string; reason: string }): Promise<DocumentResult> {
  return shipmentAction<DocumentResult>('VOID_DOCUMENT', input)
}

/**
 * The documents one load needs on top of the customer's list (POD and, with an outside carrier,
 * the rate confirmation are defaults and are not sent here). An empty list clears the extras.
 */
export async function setLoadRequiredDocs(input: {
  shipmentId: string
  loadId: string
  requiredDocTypes: string[]
}): Promise<{ bundle: ShipmentBundle; unchanged?: boolean }> {
  return shipmentAction<{ bundle: ShipmentBundle; unchanged?: boolean }>('SET_LOAD_REQUIRED_DOCS', input)
}

/**
 * Admin only: let one shipment go to Load Review and accounting without its documents (POD / rate confirmation).
 * Needs a note; audited; refused for a customer we factor. `waived: false` puts the requirement back.
 */
export async function setDocumentsWaived(input: {
  shipmentId: string
  waived: boolean
  note?: string
}): Promise<{ bundle: ShipmentBundle; unchanged?: boolean }> {
  return shipmentAction<{ bundle: ShipmentBundle; unchanged?: boolean }>('SET_DOCUMENTS_WAIVED', input)
}

/**
 * Dollars of a load's total the driver was paid directly (a lumper the broker handed them), so
 * their settlement works their share off the rest. The customer invoice and the factored amount
 * are untouched. 0 clears it. Audited; refuses more than the load's total.
 */
export async function setLoadPaidDirect(input: {
  loadId: string
  paidDirectDollars: number
  reason?: string
}): Promise<{ loadId: string; paidDirectCents: number; previousCents: number; unchanged?: boolean }> {
  return shipmentAction('SET_LOAD_PAID_DIRECT', input)
}

export interface ReadyToInvoiceInput {
  review?: { source: 'LOAD_REVIEW' }
  orderId: string
  /** The Order's `updatedAt` as the page read it. */
  expectedUpdatedAt: string
  // No override: Ryne, 2026-10-28 — nothing may bypass the release gate, not an
  // admin with a note, not batch invoicing, not the factoring hand-off.
}
/**
 * `gate` is what the required-document check decided; `releaseGate` is the whole
 * release-to-accounting verdict, with the exact sentence to show for each thing
 * that is missing.
 */
export interface ReadyToInvoiceResult {
  bundle: ShipmentBundle
  gate: DocGateResult
  releaseGate: ReleaseGateResult
}
export async function readyToInvoice(input: ReadyToInvoiceInput): Promise<ReadyToInvoiceResult> {
  return shipmentAction<ReadyToInvoiceResult>('READY_TO_INVOICE', input)
}
export interface LoadReviewResult {
  shipmentId: string
  orderId: string
  orderUpdatedAt: string
  arStatus: string | null
  releaseGate: ReleaseGateResult
  extras: LoadReviewReason[]
  salesRepId: string | null
  revDivision: string | null
  revSubdivision: string | null
  legacyImported: boolean
  pendingDocReviewCount?: number
}

/** One released load missing from AR, AP, or both (see `src/lib/billingReconcile`). */
export interface BillingGap {
  orderId: string
  shipmentId: string
  shipmentNumber: string | null
  customerName: string | null
  releasedAt: string | null
  arStatus: string | null
  arMissing: boolean
  arReason: string | null
  apMissing: { loadCarrierId: string; carrierName: string; grossCents: number }[]
  apUnbillable: { loadCarrierId: string; carrierName: string; reasons: string[] }[]
}

/** Every load moved to billing that has not reached AR or AP. Read-only. */
export async function reconcileBilling(): Promise<{ gaps: BillingGap[]; checked: number; truncated?: boolean }> {
  return shipmentAction('RECONCILE_BILLING', {})
}

/** Create one released order's missing carrier AP records (the same idempotent writer the release uses). */
export async function createMissingApRecords(orderId: string): Promise<{ gaps: BillingGap[] }> {
  return shipmentAction('RECONCILE_BILLING', { createMissingFor: orderId })
}

export async function reviewLoad(input: { shipmentId: string }): Promise<LoadReviewResult> {
  return shipmentAction<LoadReviewResult>('REVIEW_LOAD', input)
}

/** How the office rates the carrier once their load is done. One to five stars. */
export async function rateCarrier(input: {
  loadCarrierId: string
  stars: number
  note?: string
}): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('RATE_CARRIER', input)
}

// ── Upload links & notices (tmsTrackingActions) ──────────────────────────────

/** NOT_SENT is an honest outcome: the notice and its text exist, SES refused it. */
export type NoticeEmailStatus = 'SENT' | 'COPY' | 'NOT_SENT'

export interface SendUploadLinkInput {
  loadCarrierId: string
  /** Defaults to the assignment's dispatcher e-mail. */
  to?: string[]
  via: 'EMAIL' | 'COPY'
  message?: string | null
  /** Ask before the load has delivered; refused without it. */
  early?: boolean
  /** Revoke the assignment's link and mint a new token. */
  regenerate?: boolean
}
export interface SendUploadLinkResult {
  link: TrackingLinkRecord
  /** Copyable whatever the e-mail did. */
  url: string
  /** Written before the send, so the text exists even when SES refused it. */
  notice: ShipmentNoticeRecord
  emailStatus: NoticeEmailStatus
  emailError: string | null
}
export async function sendUploadLink(input: SendUploadLinkInput): Promise<SendUploadLinkResult> {
  return trackingAction<SendUploadLinkResult>('SEND_UPLOAD_LINK', input)
}

export async function revokeUploadLink(input: { trackingLinkId: string }): Promise<{ link: TrackingLinkRecord }> {
  return trackingAction<{ link: TrackingLinkRecord }>('REVOKE_UPLOAD_LINK', input)
}

/** The manual send of a milestone the stream has already passed, or never sent. */
export interface SendMilestoneNoticeInput {
  shipmentId: string
  milestone: CustomerNotification
  /** Defaults to the customer contacts subscribed to that milestone. */
  to?: string[]
  message?: string | null
  via: 'EMAIL' | 'COPY'
}
export interface SendMilestoneNoticeResult {
  notice: ShipmentNoticeRecord
  /** Who the server actually addressed it to. */
  to: string[]
  emailStatus: NoticeEmailStatus
  emailError: string | null
  /** The patched shipment, so `lastNoticeAt` needs no refetch. */
  shipment: ShipmentRecord
}
export async function sendMilestoneNotice(input: SendMilestoneNoticeInput): Promise<SendMilestoneNoticeResult> {
  return trackingAction<SendMilestoneNoticeResult>('SEND_MILESTONE_NOTICE', input)
}

export interface EmailDocumentsInput {
  shipmentId: string
  documentIds: string[]
  to: string[]
  cc?: string[]
  subject?: string | null
  message?: string | null
  /** Decides which audiences may go out; INTERNAL rows are refused either way. */
  recipientKind: 'CUSTOMER' | 'CARRIER'
}
export interface EmailDocumentsResult {
  notice: ShipmentNoticeRecord
  emailStatus: NoticeEmailStatus
  emailError: string | null
  /** Empty on a send; one-hour presigned GETs to hand over when SES refused. */
  downloads: { documentId: string; name: string; url: string }[]
}
export async function emailDocuments(input: EmailDocumentsInput): Promise<EmailDocumentsResult> {
  return trackingAction<EmailDocumentsResult>('EMAIL_DOCUMENTS', input)
}

/** The eight document settings on TmsSettings. ADMIN only, validated server-side. */
export interface DocumentSettingsPatch {
  milestoneNoticesEnabled?: boolean | null
  podRequestEnabled?: boolean | null
  requiredCarrierUploadTypes?: string[] | null
  uploadLinkExpiryDays?: number | null
  milestoneEmailTemplate?: string | null
  podRequestEmailTemplate?: string | null
  bolTerms?: string | null
  documentDeleteAdminOnly?: boolean | null
}
export async function saveDocumentSettings(patch: DocumentSettingsPatch, expectedUpdatedAt?: string): Promise<TmsSettings> {
  return trackingAction<TmsSettings>('SAVE_DOCUMENT_SETTINGS', { id: 'default', expectedUpdatedAt, ...patch })
}

/**
 * Send the bytes to a presigned PUT. Both the staff dialog and the public carrier
 * portal upload through this one implementation: the Content-Type has to be exactly
 * what the Lambda signed or S3 rejects the PUT, and Amplify's uploadData cannot be
 * used here — the portal has no credentials at all.
 */
export async function putPresignedFile(uploadUrl: string, file: Blob, contentType: string): Promise<void> {
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    body: file,
    headers: { 'Content-Type': contentType },
  })
  if (!res.ok) {
    throw new Error(`Upload failed (${res.status}). The upload link may have expired — try again.`)
  }
}

// ── Google geocoding proxy (tmsGeocode) — real upstream errors, no fallbacks ─────
async function geocodeAction<T>(action: string, input: unknown): Promise<T> {
  let r: { data: { tmsGeocode: unknown } }
  try {
    r = await client.graphql({
      query: `query TmsGeocode($action: String!, $input: AWSJSON!) { tmsGeocode(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsGeocode: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = unwrapJson(r.data.tmsGeocode)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}
export async function geocodeAddress(address: string): Promise<GeocodeResult> {
  return geocodeAction<GeocodeResult>('GEOCODE', { address })
}
export async function autocompleteAddress(query: string, sessionToken: string): Promise<AutocompleteSuggestion[]> {
  return (await geocodeAction<{ suggestions: AutocompleteSuggestion[] }>('AUTOCOMPLETE', { query, sessionToken })).suggestions
}
export async function getPlaceDetails(placeId: string, sessionToken: string): Promise<GeocodeResult> {
  return geocodeAction<GeocodeResult>('PLACE_DETAILS', { placeId, sessionToken })
}

export async function notifySlackStatusChange(args: {
  intakeItemId: string
  oldStatus?: string | null
  newStatus: string
  actorName?: string | null
  proNumber?: string | null
  reassignedTo?: string | null
}): Promise<void> {
  try {
    await client.graphql({
      query: `mutation NotifySlack(
        $intakeItemId: ID!, $oldStatus: String, $newStatus: String!,
        $actorName: String, $proNumber: String, $reassignedTo: String
      ) {
        notifySlackStatusChange(
          intakeItemId: $intakeItemId, oldStatus: $oldStatus, newStatus: $newStatus,
          actorName: $actorName, proNumber: $proNumber, reassignedTo: $reassignedTo
        )
      }`,
      variables: args,
    })
  } catch (err) {
    // Fire-and-forget — log but don't surface to the user
    console.error('[notifySlackStatusChange] failed', err)
  }
}

/**
 * A signed GET for an intake-side object. The prefixes that reach here are
 * `intake-pdfs/` (Slack and vendor-AP PDFs), `intake-attachments/` (files that came in on a
 * tender) and, from Step K, `workflow-inbox/` — the agent's own copy of an inbox message and
 * its attachments, which RunTrace links to. The allow-list itself is the `access` map in
 * `amplify/storage/resource.ts`; this helper only mints the URL, so a prefix missing there
 * fails at S3 rather than here.
 */
export async function getIntakePdfUrl(s3Key: string): Promise<string> {
  return getRateConfirmUrl(s3Key) // same bucket, same presigned URL mechanism
}

/** Email a driver their weekly pay statement (PDF attachment built client-side). */
export async function sendDriverPayEmail(args: {
  to: string
  cc?: string
  driverName?: string
  periodLabel?: string
  subject?: string
  bodyText?: string
  filename?: string
  pdfBase64: string
}): Promise<{ sent: boolean; to?: string; error?: string }> {
  const res = await client.graphql({
    query: `mutation SendDriverPayEmail(
      $to: String!, $cc: String, $driverName: String, $periodLabel: String,
      $subject: String, $bodyText: String, $filename: String, $pdfBase64: String!
    ) {
      sendDriverPayEmail(
        to: $to, cc: $cc, driverName: $driverName, periodLabel: $periodLabel,
        subject: $subject, bodyText: $bodyText, filename: $filename, pdfBase64: $pdfBase64
      )
    }`,
    variables: args,
  })
  // The mutation returns AWSJSON, which the client hands back as a JSON *string* —
  // parse it so callers can read { sent, to, error }.
  let data: unknown = (res as { data?: { sendDriverPayEmail?: unknown } }).data?.sendDriverPayEmail
  if (typeof data === 'string') { try { data = JSON.parse(data) } catch { /* leave as-is */ } }
  return (data ?? { sent: false, error: 'no-response' }) as { sent: boolean; to?: string; error?: string }
}

// ── Trip screenshot parsing (Driver Pay import) ────────────────────────────────

export interface ScreenshotTrip {
  loadId: string | null
  origin: string | null
  destination: string | null
  miles: number | null
  equipment: string | null
  freightAmount: number
  ratePerMile: number | null
  status: string | null
  date: string | null
}

/**
 * Read an Amazon Relay trips-list screenshot into structured trip rows (Claude
 * vision, server-side). The caller downscales the image first — AppSync caps the
 * request at ~1MB — and previews the rows before importing.
 */
export async function sendApptRequestEmail(args: {
  to: string; cc?: string | null; subject: string; body: string; replyTo?: string | null
}): Promise<{ ok: boolean; error?: string | null }> {
  let res: unknown
  try {
    res = await client.graphql({
      query: `mutation SendApptRequestEmail($to: String!, $cc: String, $subject: String!, $body: String!, $replyTo: String) {
        sendApptRequestEmail(to: $to, cc: $cc, subject: $subject, body: $body, replyTo: $replyTo)
      }`,
      variables: args,
    })
  } catch (err) { return { ok: false, error: graphqlErrorMessage(err) } }
  let data: unknown = (res as { data?: { sendApptRequestEmail?: unknown } }).data?.sendApptRequestEmail
  if (typeof data === 'string') { try { data = JSON.parse(data) } catch { /* leave */ } }
  return (data ?? { ok: false, error: 'no-response' }) as { ok: boolean; error?: string | null }
}

export interface ParsedRateconAppt { date: string | null; time: string | null; timeEnd: string | null }
export async function parseRateConfirm(args: {
  fileBase64: string
  mediaType?: string
  todayISO?: string
}): Promise<{
  appts: { pickup: ParsedRateconAppt; delivery: ParsedRateconAppt } | null
  /** The billing fields off the same single pass. Null when the parser could not read them. */
  invoice?: RateConExtract | null
  /** What is on the truck, off the same pass. */
  freight?: RateConFreight | null
  error?: string | null
}> {
  let res: unknown
  try {
    res = await client.graphql({
      query: `mutation ParseRateConfirm($fileBase64: String!, $mediaType: String, $todayISO: String) {
        parseRateConfirm(fileBase64: $fileBase64, mediaType: $mediaType, todayISO: $todayISO)
      }`,
      variables: args,
    })
  } catch (err) {
    return { appts: null, error: graphqlErrorMessage(err) }
  }
  let data: unknown = (res as { data?: { parseRateConfirm?: unknown } }).data?.parseRateConfirm
  if (typeof data === 'string') { try { data = JSON.parse(data) } catch { /* leave */ } }
  return (data ?? { appts: null, error: 'no-response' }) as {
    appts: { pickup: ParsedRateconAppt; delivery: ParsedRateconAppt } | null
    invoice?: RateConExtract | null
    error?: string | null
  }
}

export async function parseTripScreenshot(args: {
  imageBase64: string
  mediaType?: string
  todayISO?: string
}): Promise<{ trips: ScreenshotTrip[] | null; error?: string | null }> {
  let res: unknown
  try {
    res = await client.graphql({
      query: `mutation ParseTripScreenshot($imageBase64: String!, $mediaType: String, $todayISO: String) {
        parseTripScreenshot(imageBase64: $imageBase64, mediaType: $mediaType, todayISO: $todayISO)
      }`,
      variables: args,
    })
  } catch (err) {
    // Amplify rejects with a plain { data, errors } object, NOT an Error. Callers that
    // did `String(e)` on it printed "[object Object]" and hid the real cause — which is
    // usually the resolver timing out on a large screenshot.
    return { trips: null, error: graphqlErrorMessage(err) }
  }
  let data: unknown = (res as { data?: { parseTripScreenshot?: unknown } }).data?.parseTripScreenshot
  if (typeof data === 'string') { try { data = JSON.parse(data) } catch { /* leave as-is */ } }
  return (data ?? { trips: null, error: 'no-response' }) as { trips: ScreenshotTrip[] | null; error?: string | null }
}

/**
 * A readable message out of whatever the GraphQL client threw.
 *
 * Amplify rejects with `{ data, errors: [{ message }] }` — a plain object, so `instanceof
 * Error` is false and `String(err)` yields "[object Object]". Every rung of the error
 * path has to unwrap it or the user is told nothing at all.
 */
export function graphqlErrorMessage(err: unknown): string {
  const core = graphqlErrorText(err)
  if (core) return /timeout|timed out/i.test(core)
    ? 'The screenshot took too long to read. Crop to just the trips table (or split a long list into two screenshots) and try again.'
    : core
  return 'Something went wrong reading the screenshot.'
}

/**
 * Neutral core: Error.message → errors[].message joined → string → ''. No feature copy,
 * so directory/geocode/vendor-AP callers can surface the Lambda's own words.
 */
export function graphqlErrorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  const errors = (err as { errors?: { message?: string }[] } | null)?.errors
  if (Array.isArray(errors) && errors.length > 0) {
    const joined = errors.map((e) => e?.message).filter(Boolean).join('; ')
    if (joined) return joined
  }
  return typeof err === 'string' ? err : ''
}

/**
 * An error for a screen, in plain words: a raw validation message from a Lambda ("name must be a string") means the
 * request was missing a field, which says nothing to the person at the screen, so it becomes a sentence they can act on.
 */
export function plainSaveError(err: unknown, fallback: string): string {
  const text = graphqlErrorText(err)
  if (!text) return fallback
  if (/^[\w.[\]]+ must be (a|an) (string|number|boolean|array|object|integer)\b/i.test(text)) {
    return `${fallback}: a field was missing from the save. Reload the page and try again.`
  }
  return text
}

// ── Vehicle quote email (Best Care Auto Transport) ─────────────────────────────

/**
 * Send the branded HTML vehicle-transport quote. `html` is built on the frontend
 * (src/lib/quoteEmail.ts) so the preview and the sent email match. The Lambda sends
 * from ruben@bcatcorp.com and always CCs cars@bcatcorp.com (visible to the customer).
 */
export async function sendVehicleQuoteEmail(args: {
  to: string
  subject: string
  html: string
  replyTo?: string
}): Promise<{ sent: boolean; to?: string; cc?: string; error?: string }> {
  const res = await client.graphql({
    query: `mutation SendVehicleQuoteEmail(
      $to: String!, $subject: String!, $html: String!, $replyTo: String
    ) {
      sendVehicleQuoteEmail(to: $to, subject: $subject, html: $html, replyTo: $replyTo)
    }`,
    variables: args,
  })
  let data: unknown = (res as { data?: { sendVehicleQuoteEmail?: unknown } }).data?.sendVehicleQuoteEmail
  if (typeof data === 'string') { try { data = JSON.parse(data) } catch { /* leave as-is */ } }
  return (data ?? { sent: false, error: 'no-response' }) as { sent: boolean; to?: string; cc?: string; error?: string }
}

export interface GoogleReviewsResult {
  configured: boolean
  ok: boolean
  rating: number | null
  total: number | null
  url: string | null
  error?: string
}

/** Live Google rating + review count for the Best Care Auto Transport listing. */
export async function getGoogleReviews(): Promise<GoogleReviewsResult> {
  const res = await client.graphql({ query: `query GetGoogleReviews { getGoogleReviews }` })
  let data: unknown = (res as { data?: { getGoogleReviews?: unknown } }).data?.getGoogleReviews
  if (typeof data === 'string') { try { data = JSON.parse(data) } catch { /* leave as-is */ } }
  return (data ?? { configured: false, ok: false, rating: null, total: null, url: null }) as GoogleReviewsResult
}

// ── User management ───────────────────────────────────────────────────────────

export interface CognitoUser {
  username: string
  email: string
  status: string
  enabled: boolean
  createdAt: string
  /** Step I: the `UserProfile` row the Lambda joined on, absent until the deploy lands. */
  profile?: UserProfileRecord | null
  /** The caller's Cognito groups, as the Lambda read them — `role-*`, `claim-*`, `page-*`. */
  groups?: string[]
}

// AppSync AWSJSON round-trips can return a parsed value, a JSON string, or even a
// double-encoded JSON string (the Lambda does JSON.stringify(...) into an a.json()
// field). Unwrap string layers until we reach the real value so a double-encoded
// array doesn't end up as a string (which callers then treat as empty).
function unwrapJson(raw: unknown): unknown {
  let v = raw
  for (let i = 0; i < 4 && typeof v === 'string'; i++) {
    try { v = JSON.parse(v) } catch { break }
  }
  return v
}

export async function listCognitoUsers(): Promise<CognitoUser[]> {
  const result = await client.graphql({
    query: `query ManageUsers($action: String!) { manageUsers(action: $action) }`,
    variables: { action: 'list' },
  }) as { data: { manageUsers: unknown } }
  const v = unwrapJson(result.data.manageUsers)
  if (Array.isArray(v)) return v as CognitoUser[]
  // null means the Lambda didn't return a value — surface as error instead of silently showing 0 users
  if (v == null) {
    throw new Error('manageUsers returned null — Lambda may not be deployed or USER_POOL_ID may be misconfigured.')
  }
  throw new Error(`manageUsers returned an unexpected shape (${typeof v}): ${JSON.stringify(v).slice(0, 300)}`)
}

/**
 * Invite a user. `opts` is step I's addition: the role and teams the profile is created
 * with, carried in the generic `input` payload so the plain one-argument call is untouched.
 */
export async function createCognitoUser(email: string, opts?: { name?: string; role?: RoleKey; teamKeys?: string[] }): Promise<void> {
  if (!opts) {
    await client.graphql({
      query: `query ManageUsers($action: String!, $email: String) { manageUsers(action: $action, email: $email) }`,
      variables: { action: 'create', email },
    })
    return
  }
  await client.graphql({
    query: `query ManageUsers($action: String!, $email: String, $input: String) { manageUsers(action: $action, email: $email, input: $input) }`,
    variables: { action: 'create', email, input: JSON.stringify(opts) },
  })
}

export async function disableCognitoUser(username: string): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String) { manageUsers(action: $action, username: $username) }`,
    variables: { action: 'disable', username },
  })
}

export async function enableCognitoUser(username: string): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String) { manageUsers(action: $action, username: $username) }`,
    variables: { action: 'enable', username },
  })
}

/** Remove the user from the pool entirely. Owner only; the owner account itself is refused. */
export async function deleteCognitoUser(username: string): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String) { manageUsers(action: $action, username: $username) }`,
    variables: { action: 'delete', username },
  })
}

export async function getUserGroups(username: string): Promise<string[]> {
  const result = await client.graphql({
    query: `query ManageUsers($action: String!, $username: String) { manageUsers(action: $action, username: $username) }`,
    variables: { action: 'getGroups', username },
  }) as { data: { manageUsers: unknown } }
  const v = unwrapJson(result.data.manageUsers)
  return Array.isArray(v) ? v as string[] : []
}

export async function setUserPageGroups(username: string, pages: string[]): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $pages: String) { manageUsers(action: $action, username: $username, pages: $pages) }`,
    variables: { action: 'setPageGroups', username, pages: JSON.stringify(pages) },
  })
}

export async function resetCognitoPassword(username: string): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String) { manageUsers(action: $action, username: $username) }`,
    variables: { action: 'resetPassword', username },
  })
}

export async function setUserAdmin(username: string, isAdmin: boolean): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $isAdmin: Boolean) { manageUsers(action: $action, username: $username, isAdmin: $isAdmin) }`,
    variables: { action: 'setAdmin', username, isAdmin },
  })
}

// ── Staff profiles & roles (Step I) ──────────────────────────────────────────
//
// A role is data on `UserProfile`, projected onto the Cognito groups; every write goes
// through `manageUsers`, which owns both halves. The read below is the exception: it is
// readable by any authenticated user because it is what every rep picker renders.

export type { UserProfileRecord, RoleKey, ClaimKey, UserStatus, Team, TeamSenderAddresses } from '@/types/tms'

const USER_PROFILE_FIELDS = `
  id email name role teamKeys divisions managerId claims extraPages status
  title phone datEmail invitedAt invitedBy lastRoleChangeAt lastRoleChangeBy
  createdBy updatedBy version createdAt updatedAt
`

// UserProfile arrives with step I's deploy, and until then AppSync has no such query at
// all — the error names the query, not a field, so the field-level self-heal cannot see
// it. Degrade to "no staff" rather than breaking every picker on the page. The quoting
// and the delimiters are the `quoteModelsAvailable` bargain, for the same reasons.
let userProfilesAvailable = modelAvailable('UserProfile')
const isMissingUserProfileModel = (err: unknown) =>
  /[\\'"](get|list)UserProfile\w*[\\'"]|Unknown type [\\'"]+UserProfile/i.test(safeStringify(err))

function forgetUserProfiles(err: unknown): void {
  if (!isMissingUserProfileModel(err)) throw err
  console.warn('[apiClient] backend has no UserProfile model yet — reading no staff until deploy')
  userProfilesAvailable = false
}

/** Every staff login, for the rep and team pickers. Any authenticated user may read it. */
export async function listUserProfiles(): Promise<UserProfileRecord[]> {
  if (!userProfilesAvailable) return []
  return cachedDirectory('userProfiles', async () => {
    try {
      return await listAll<UserProfileRecord>('listUserProfiles', USER_PROFILE_FIELDS, 1000)
    } catch (err) {
      forgetUserProfiles(err)
      return []
    }
  })
}

/** Owner-only when `role` is ADMIN; the Lambda refuses a lock-out with its own message. */
export async function setUserRole(username: string, role: RoleKey): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $role: String) { manageUsers(action: $action, username: $username, role: $role) }`,
    variables: { action: 'setRole', username, role },
  })
}

export async function setUserTeams(username: string, teamKeys: string[]): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $input: String) { manageUsers(action: $action, username: $username, input: $input) }`,
    variables: { action: 'setTeams', username, input: JSON.stringify({ teamKeys }) },
  })
}

/** Which businesses this person works in; a division-scoped Shipment view is matched against it. */
export async function setUserDivisions(username: string, divisions: string[]): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $input: String) { manageUsers(action: $action, username: $username, input: $input) }`,
    variables: { action: 'setDivisions', username, input: JSON.stringify({ divisions }) },
  })
}

export async function setUserClaims(username: string, claims: string[]): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $input: String) { manageUsers(action: $action, username: $username, input: $input) }`,
    variables: { action: 'setClaims', username, input: JSON.stringify({ claims }) },
  })
}

/** The profile fields that carry no permission: everything else has its own action. */
export async function updateUserProfile(
  username: string,
  patch: { name?: string; title?: string; phone?: string; managerId?: string; datEmail?: string },
): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $input: String) { manageUsers(action: $action, username: $username, input: $input) }`,
    variables: { action: 'updateProfile', username, input: JSON.stringify(patch) },
  })
}

/** Re-send the invitation to a user who never signed in. */
export async function reinviteUser(username: string): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $input: String) { manageUsers(action: $action, username: $username, input: $input) }`,
    variables: { action: 'reinvite', username, input: JSON.stringify({ username }) },
  })
}

/** Revoke every session: the next request with an old token is refused. */
export async function forceSignOut(username: string): Promise<void> {
  await client.graphql({
    query: `query ManageUsers($action: String!, $username: String, $input: String) { manageUsers(action: $action, username: $username, input: $input) }`,
    variables: { action: 'forceSignOut', username, input: JSON.stringify({ username }) },
  })
}

// ── Driver availability ────────────────────────────────────────────────────────

export interface DriverAvailability {
  id: string
  driverId: string
  type: TimeOffType
  startDate: string
  endDate: string
  time?: string | null
  note?: string | null
  /** Absent on rows from before requests existed: read it with statusOf() (src/lib/timeOff.ts). */
  status?: TimeOffStatus | null
  hours?: number | null
  source?: 'DRIVER' | 'STAFF' | null
  reviewedBy?: string | null
  reviewedAt?: string | null
  reviewNote?: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

const DA_FIELDS = `id driverId type startDate endDate time note status hours source reviewedBy reviewedAt reviewNote createdBy createdAt updatedAt`

export async function listDriverAvailabilities(): Promise<DriverAvailability[]> {
  const result = await client.graphql({
    query: `query ListDriverAvailabilities { listDriverAvailabilities(limit: 2000) { items { ${DA_FIELDS} } } }`,
  }) as { data: { listDriverAvailabilities: { items: DriverAvailability[] } } }
  return result.data.listDriverAvailabilities.items ?? []
}

export async function createDriverAvailability(
  input: Omit<DriverAvailability, 'id' | 'createdAt' | 'updatedAt'>
): Promise<DriverAvailability> {
  const result = await client.graphql({
    query: `mutation CreateDriverAvailability($input: CreateDriverAvailabilityInput!) { createDriverAvailability(input: $input) { ${DA_FIELDS} } }`,
    variables: { input },
  }) as { data: { createDriverAvailability: DriverAvailability } }
  return result.data.createDriverAvailability
}

export async function updateDriverAvailability(
  id: string,
  patch: Partial<Omit<DriverAvailability, 'id' | 'createdAt' | 'updatedAt'>>
): Promise<DriverAvailability> {
  const result = await client.graphql({
    query: `mutation UpdateDriverAvailability($input: UpdateDriverAvailabilityInput!) { updateDriverAvailability(input: $input) { ${DA_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateDriverAvailability: DriverAvailability } }
  return result.data.updateDriverAvailability
}

export async function deleteDriverAvailability(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteDriverAvailability($input: DeleteDriverAvailabilityInput!) { deleteDriverAvailability(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

/**
 * Real-time driver-availability changes — keeps every open calendar in sync when any
 * user adds, edits, or removes a time-off / availability entry. Mirrors
 * subscribeToLoadChanges. Returns an unsubscribe function.
 */
export function subscribeToDriverAvailabilityChanges(callbacks: {
  onCreate?: (a: DriverAvailability) => void
  onUpdate?: (a: DriverAvailability) => void
  onDelete?: (id: string) => void
}): () => void {
  const handles: SubscriptionHandle[] = []
  function wire<T>(query: string, pick: (data: T) => void) {
    const handle = (client.graphql({ query }) as unknown as Subscribable<T>)
      .subscribe({ next: ({ data }) => pick(data), error: (e) => console.warn('[subscription] error:', e) })
    handles.push(handle)
  }
  if (callbacks.onCreate) {
    const cb = callbacks.onCreate
    wire<{ onCreateDriverAvailability: DriverAvailability }>(
      `subscription OnCreateDriverAvailability { onCreateDriverAvailability { ${DA_FIELDS} } }`,
      (d) => { if (d.onCreateDriverAvailability) cb(d.onCreateDriverAvailability) },
    )
  }
  if (callbacks.onUpdate) {
    const cb = callbacks.onUpdate
    wire<{ onUpdateDriverAvailability: DriverAvailability }>(
      `subscription OnUpdateDriverAvailability { onUpdateDriverAvailability { ${DA_FIELDS} } }`,
      (d) => { if (d.onUpdateDriverAvailability) cb(d.onUpdateDriverAvailability) },
    )
  }
  if (callbacks.onDelete) {
    const cb = callbacks.onDelete
    wire<{ onDeleteDriverAvailability: { id: string } }>(
      `subscription OnDeleteDriverAvailability { onDeleteDriverAvailability { id } }`,
      (d) => { if (d.onDeleteDriverAvailability?.id) cb(d.onDeleteDriverAvailability.id) },
    )
  }
  return () => handles.forEach((h) => h.unsubscribe())
}

// ── Amazon disputes ─────────────────────────────────────────────────────────────

import type { AmazonDispute, DisputeEvidence } from '@/types/dispute'

const DISPUTE_BASE_FIELDS = `
  id driverName tripNumber shipmentDate payPeriod amountPaid amountRequested
  description photoUrl status resolvedAmount submittedAt source externalId
  notes createdAt updatedAt
`

// Fields added after an earlier deploy. During the ~2 min Amplify rollout the live schema
// can still be missing them, and AppSync fails the WHOLE query on an unknown selection —
// which used to empty the disputes page. A read drops exactly the fields the error names
// and retries; the next read asks for everything again, so it heals itself once deployed.
const DISPUTE_PENDING_FIELDS = [
  'evidence', 'amazonResponse', 'amazonResponseAt', 'amazonResponseBy',
  'settlementPeriodStart', 'settlementTripId', 'settlementDriverId',
] as const

const disputeFields = (dropped: ReadonlySet<string> = new Set()) =>
  [DISPUTE_BASE_FIELDS, ...DISPUTE_PENDING_FIELDS.filter((f) => !dropped.has(f))].join(' ')

/** Newer dispute fields an AppSync error reports as undefined (backend predates them). */
export function undefinedDisputeFields(err: unknown): string[] {
  const text = safeStringify(err)
  return DISPUTE_PENDING_FIELDS.filter((f) => text.includes(`'${f}'`))
}

/**
 * Writes never silently drop a field: losing the Amazon response text staff just typed
 * while reporting success is worse than refusing the save.
 */
function rethrowDisputeWriteError(err: unknown): never {
  const missing = undefinedDisputeFields(err)
  if (missing.length > 0) {
    throw new Error(
      `The backend hasn't deployed ${missing.join(', ')} yet — nothing was saved. Retry once the Amplify deploy finishes.`,
    )
  }
  throw err
}

function parseEvidence(raw: unknown): DisputeEvidence[] | null {
  if (raw == null) return null
  if (Array.isArray(raw)) return raw as DisputeEvidence[]
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as DisputeEvidence[]) : null
    } catch {
      return null
    }
  }
  return null
}

function normalizeDispute(d: AmazonDispute): AmazonDispute {
  return { ...d, evidence: parseEvidence(d.evidence as unknown) }
}

function serializeDisputeInput<T extends { evidence?: unknown }>(input: T): T {
  if (!('evidence' in (input as object))) return input
  const { evidence, ...rest } = input as T & { evidence?: unknown }
  if (evidence == null) return rest as T
  return { ...rest, evidence: JSON.stringify(evidence) } as T
}

export async function listAmazonDisputes(): Promise<AmazonDispute[]> {
  const run = async (dropped: ReadonlySet<string>) => {
    const items: AmazonDispute[] = []
    let nextToken: string | null = null
    do {
      const result = await client.graphql({
        query: `query ListAmazonDisputes($nextToken: String) { listAmazonDisputes(limit: 1000, nextToken: $nextToken) { items { ${disputeFields(dropped)} } nextToken } }`,
        variables: { nextToken },
      }) as {
        data: {
          listAmazonDisputes: {
            items: (AmazonDispute | null)[]
            nextToken?: string | null
          }
        }
      }
      const page = result.data.listAmazonDisputes
      for (const item of page.items ?? []) if (item) items.push(item)
      nextToken = page.nextToken ?? null
    } while (nextToken)
    return items
  }

  const dropped = new Set<string>()
  for (;;) {
    try {
      const items = await run(dropped)
      return items.map(normalizeDispute)
    } catch (err) {
      const missing = undefinedDisputeFields(err).filter((f) => !dropped.has(f))
      if (missing.length === 0) throw err
      console.warn(`[apiClient] backend has no ${missing.join(', ')} on AmazonDispute yet — querying without them until deploy`)
      for (const f of missing) dropped.add(f)
    }
  }
}

export async function createAmazonDispute(
  input: Omit<AmazonDispute, 'id' | 'createdAt' | 'updatedAt'>,
): Promise<AmazonDispute> {
  try {
    const result = await client.graphql({
      query: `mutation CreateAmazonDispute($input: CreateAmazonDisputeInput!) { createAmazonDispute(input: $input) { ${disputeFields()} } }`,
      variables: { input: serializeDisputeInput(input) },
    }) as { data: { createAmazonDispute: AmazonDispute } }
    return normalizeDispute(result.data.createAmazonDispute)
  } catch (err) {
    rethrowDisputeWriteError(err)
  }
}

export async function updateAmazonDispute(
  id: string,
  patch: Partial<Omit<AmazonDispute, 'id' | 'createdAt' | 'updatedAt'>>,
): Promise<AmazonDispute> {
  try {
    const result = await client.graphql({
      query: `mutation UpdateAmazonDispute($input: UpdateAmazonDisputeInput!) { updateAmazonDispute(input: $input) { ${disputeFields()} } }`,
      variables: { input: serializeDisputeInput({ id, ...patch }) },
    }) as { data: { updateAmazonDispute: AmazonDispute } }
    return normalizeDispute(result.data.updateAmazonDispute)
  } catch (err) {
    rethrowDisputeWriteError(err)
  }
}

export async function deleteAmazonDispute(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteAmazonDispute($input: DeleteAmazonDisputeInput!) { deleteAmazonDispute(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

export async function getDisputeEvidenceUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

/**
 * Staff upload of Amazon's reply. Driver uploads live under dispute-proofs/ and staff have
 * no write grant there — keeping Amazon screenshots in their own prefix leaves the driver's
 * evidence untouchable while staff can replace their own.
 */
export async function uploadDisputeResponseImage(disputeId: string, file: File): Promise<string> {
  const safeName = file.name.replace(/[^\w.-]+/g, '_').slice(-80) || 'amazon-response'
  const key = `dispute-responses/${disputeId}/${Date.now()}-${safeName}`
  await uploadData({ path: key, data: file, options: { contentType: file.type || 'application/octet-stream' } }).result
  return key
}

export async function deleteDisputeResponseImage(key: string): Promise<void> {
  await remove({ path: key })
}

/**
 * Staff upload of manual dispute proof. Driver portal uploads live under dispute-proofs/
 * and staff have no write grant there; staff-created manual disputes keep their proof in
 * a separate prefix so staff can manage their own files without touching the driver's.
 */
export async function uploadDisputeStaffProof(
  disputeId: string,
  file: File,
  kind: 'CONFIRMATION' | 'PHOTO',
): Promise<string> {
  const safeName = file.name.replace(/[^\w.-]+/g, '_').slice(-80) || kind.toLowerCase()
  const key = `dispute-staff-proofs/${disputeId}/${Date.now()}-${kind.toLowerCase()}-${safeName}`
  await uploadData({
    path: key,
    data: file,
    options: { contentType: fileContentType(file) || 'application/octet-stream' },
  }).result
  return key
}

export async function deleteDisputeStaffProof(key: string): Promise<void> {
  await remove({ path: key })
}

// ── S3 rate confirmations ─────────────────────────────────────────────────────

export async function uploadRateConfirm(loadId: string, file: File): Promise<string> {
  const ext = file.name.split('.').pop() ?? 'jpg'
  const key = `rate-confirms/${loadId}/rate-confirm.${ext}`
  await uploadData({ path: key, data: file, options: { contentType: file.type } }).result
  return key
}

// ── Appointment booking proofs (Appts page) ────────────────────────────────────
// One screenshot per (stop, slot): slot 'e2open' = the E2Open update, 'email' = the
// email confirmation. Pasted images arrive as Blobs with no name; type decides the ext.

export type ApptProofSlot = 'request' | 'e2open' | 'email'

export async function uploadApptProof(loadId: string, stopId: string, slot: ApptProofSlot, file: Blob): Promise<string> {
  const ext = file.type === 'image/png' ? 'png' : 'jpg'
  // Timestamped so a re-upload never collides with a cached old proof.
  const key = `appt-proofs/${loadId}/${stopId.replace(/[^\w.-]+/g, '_')}/${slot}-${Date.now()}.${ext}`
  await uploadData({ path: key, data: file, options: { contentType: file.type || 'image/jpeg' } }).result
  return key
}

// ── Capacity board screenshots ────────────────────────────────────────────────
// The options found for a truck, pasted or uploaded on its card. They sit under appt-proofs/capacity/{cardId}/ so they ride the
// existing appt-proofs access grant (no new storage rule); the card keeps only the key, in TmsSettings.capacityBoard.

export async function uploadCapacityShot(cardId: string, file: Blob): Promise<string> {
  const ext = file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg'
  const key = `${capacityShotPrefix(cardId)}${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
  await uploadData({ path: key, data: file, options: { contentType: file.type || 'image/jpeg' } }).result
  return key
}

export async function getCapacityShotUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

export async function deleteCapacityShotFile(key: string): Promise<void> {
  await remove({ path: key })
}

export async function getApptProofUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

export async function deleteApptProof(key: string): Promise<void> {
  await remove({ path: key })
}

export async function getRateConfirmUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

/**
 * Presigned GET for a shipment document's bytes. Deliberately keyed by the row's own
 * `s3Key` rather than a prefix: a pointer row's bytes live where the driver app or the
 * old rate-con store already put them, and the browser's read grant covers all three.
 */
export async function getShipmentDocumentUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

export async function deleteRateConfirm(key: string): Promise<void> {
  await remove({ path: key })
}

// ── S3 driver-pay master CSV archive ───────────────────────────────────────────

export async function uploadPayMasterFile(periodStart: string, fileName: string, text: string): Promise<{ key: string; size: number }> {
  const safe = (fileName || 'master.csv').replace(/[^\w.-]+/g, '_')
  const key = `driver-pay-masters/${periodStart}/${Date.now()}-${safe}`
  await uploadData({ path: key, data: text, options: { contentType: 'text/csv' } }).result
  return { key, size: new Blob([text]).size }
}

export async function getPayMasterUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

export async function deletePayMasterFile(key: string): Promise<void> {
  await remove({ path: key })
}

// ── S3 driver photos ──────────────────────────────────────────────────────────

export async function uploadDriverPhoto(driverId: string, file: File): Promise<string> {
  const ext = file.name.split('.').pop() ?? 'jpg'
  const key = `driver-photos/${driverId}.${ext}`
  await uploadData({ path: key, data: file, options: { contentType: file.type } }).result
  return key
}

export async function getDriverPhotoUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

export async function deleteDriverPhoto(key: string): Promise<void> {
  await remove({ path: key })
}

// ── Expense types ─────────────────────────────────────────────────────────────

export type ExpenseCategory = 'FUEL' | 'INSURANCE' | 'FINANCING' | 'LEASE' | 'MAINTENANCE' | 'PERMITS' | 'TOLLS' | 'OTHER'
export type EntryMethod = 'FIXED' | 'MANUAL' | 'AUTO_INGESTED'

export interface ExpenseTypeData {
  id: string
  name: string
  category: ExpenseCategory
  defaultEntryMethod: EntryMethod
  active: boolean
  notes?: string
  createdAt: string
  updatedAt: string
}

export interface TruckExpenseAllocationData {
  id: string
  expenseTypeId: string
  allocationMethod: 'DIRECT' | 'SPLIT_EVEN'
  truckIds?: string[]
  notes?: string
  createdAt: string
  updatedAt: string
}

export interface ExpenseRecordData {
  id: string
  expenseTypeId: string
  allocationId?: string | null
  amount: number
  periodMonth?: string | null    // "2026-05"
  transactionDate?: string | null
  entryMethod?: EntryMethod | null
  directTruckId?: string | null
  notes?: string | null
  source?: string | null
  createdAt: string
  updatedAt: string
}

export interface RecurringExpenseData {
  id: string
  expenseTypeId: string
  allocationId: string
  monthlyAmount: number
  startMonth: string
  endMonth?: string | null
  /** The day the amount took effect / stopped (YYYY-MM-DD); the boundary months are prorated by day. */
  startDate?: string | null
  endDate?: string | null
  active: boolean
  notes?: string | null
  createdAt: string
  updatedAt: string
}

const EXPENSE_TYPE_FIELDS = `id name category defaultEntryMethod active notes createdAt updatedAt`
const ALLOCATION_FIELDS   = `id expenseTypeId allocationMethod truckIds notes createdAt updatedAt`
const EXPENSE_REC_FIELDS  = `id expenseTypeId allocationId amount periodMonth transactionDate entryMethod directTruckId notes source createdAt updatedAt`
const RECURRING_FIELDS    = `id expenseTypeId allocationId monthlyAmount startMonth endMonth startDate endDate active notes createdAt updatedAt`

export async function listExpenseTypes(): Promise<ExpenseTypeData[]> {
  return sharedRead('listExpenseTypes', async () => {
    const result = await client.graphql({
      query: `query ListExpenseTypes { listExpenseTypes(limit: 1000) { items { ${EXPENSE_TYPE_FIELDS} } } }`,
    }) as { data: { listExpenseTypes: { items: ExpenseTypeData[] } } }
    return result.data.listExpenseTypes.items ?? []
  })
}

export async function createExpenseType(input: Omit<ExpenseTypeData, 'id' | 'createdAt' | 'updatedAt'>): Promise<ExpenseTypeData> {
  const result = await client.graphql({
    query: `mutation CreateExpenseType($input: CreateExpenseTypeInput!) { createExpenseType(input: $input) { ${EXPENSE_TYPE_FIELDS} } }`,
    variables: { input },
  }) as { data: { createExpenseType: ExpenseTypeData } }
  return result.data.createExpenseType
}

export async function updateExpenseType(id: string, patch: Partial<Omit<ExpenseTypeData, 'id' | 'createdAt'>>): Promise<ExpenseTypeData> {
  const result = await client.graphql({
    query: `mutation UpdateExpenseType($input: UpdateExpenseTypeInput!) { updateExpenseType(input: $input) { ${EXPENSE_TYPE_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateExpenseType: ExpenseTypeData } }
  return result.data.updateExpenseType
}

export async function deleteExpenseType(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteExpenseType($input: DeleteExpenseTypeInput!) { deleteExpenseType(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

export async function listAllocations(): Promise<TruckExpenseAllocationData[]> {
  return sharedRead('listTruckExpenseAllocations', async () => {
    const result = await client.graphql({
      query: `query ListTruckExpenseAllocations { listTruckExpenseAllocations(limit: 1000) { items { ${ALLOCATION_FIELDS} } } }`,
    }) as { data: { listTruckExpenseAllocations: { items: TruckExpenseAllocationData[] } } }
    return result.data.listTruckExpenseAllocations.items ?? []
  })
}

export async function createAllocation(input: Omit<TruckExpenseAllocationData, 'id' | 'createdAt' | 'updatedAt'>): Promise<TruckExpenseAllocationData> {
  const result = await client.graphql({
    query: `mutation CreateTruckExpenseAllocation($input: CreateTruckExpenseAllocationInput!) { createTruckExpenseAllocation(input: $input) { ${ALLOCATION_FIELDS} } }`,
    variables: { input },
  }) as { data: { createTruckExpenseAllocation: TruckExpenseAllocationData } }
  return result.data.createTruckExpenseAllocation
}

export async function updateAllocation(id: string, patch: Partial<Omit<TruckExpenseAllocationData, 'id' | 'createdAt'>>): Promise<TruckExpenseAllocationData> {
  const result = await client.graphql({
    query: `mutation UpdateTruckExpenseAllocation($input: UpdateTruckExpenseAllocationInput!) { updateTruckExpenseAllocation(input: $input) { ${ALLOCATION_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateTruckExpenseAllocation: TruckExpenseAllocationData } }
  return result.data.updateTruckExpenseAllocation
}

export async function deleteAllocation(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteTruckExpenseAllocation($input: DeleteTruckExpenseAllocationInput!) { deleteTruckExpenseAllocation(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

export async function listExpenseRecords(): Promise<ExpenseRecordData[]> {
  return sharedRead('listExpenseRecords', async () => {
    const result = await client.graphql({
      query: `query ListExpenseRecords { listExpenseRecords(limit: 10000) { items { ${EXPENSE_REC_FIELDS} } } }`,
    }) as { data: { listExpenseRecords: { items: ExpenseRecordData[] } } }
    return result.data.listExpenseRecords.items ?? []
  })
}

export async function createExpenseRecord(input: Omit<ExpenseRecordData, 'id' | 'createdAt' | 'updatedAt'>): Promise<ExpenseRecordData> {
  const result = await client.graphql({
    query: `mutation CreateExpenseRecord($input: CreateExpenseRecordInput!) { createExpenseRecord(input: $input) { ${EXPENSE_REC_FIELDS} } }`,
    variables: { input },
  }) as { data: { createExpenseRecord: ExpenseRecordData } }
  return result.data.createExpenseRecord
}

export async function updateExpenseRecord(id: string, patch: Partial<Omit<ExpenseRecordData, 'id' | 'createdAt'>>): Promise<ExpenseRecordData> {
  const result = await client.graphql({
    query: `mutation UpdateExpenseRecord($input: UpdateExpenseRecordInput!) { updateExpenseRecord(input: $input) { ${EXPENSE_REC_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateExpenseRecord: ExpenseRecordData } }
  return result.data.updateExpenseRecord
}

export async function deleteExpenseRecord(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteExpenseRecord($input: DeleteExpenseRecordInput!) { deleteExpenseRecord(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

export async function listRecurringExpenses(): Promise<RecurringExpenseData[]> {
  return sharedRead('listRecurringExpenses', async () => {
    const result = await client.graphql({
      query: `query ListRecurringExpenses { listRecurringExpenses(limit: 1000) { items { ${RECURRING_FIELDS} } } }`,
    }) as { data: { listRecurringExpenses: { items: RecurringExpenseData[] } } }
    return result.data.listRecurringExpenses.items ?? []
  })
}

export async function createRecurringExpense(input: Omit<RecurringExpenseData, 'id' | 'createdAt' | 'updatedAt'>): Promise<RecurringExpenseData> {
  const result = await client.graphql({
    query: `mutation CreateRecurringExpense($input: CreateRecurringExpenseInput!) { createRecurringExpense(input: $input) { ${RECURRING_FIELDS} } }`,
    variables: { input },
  }) as { data: { createRecurringExpense: RecurringExpenseData } }
  return result.data.createRecurringExpense
}

export async function updateRecurringExpense(id: string, patch: Partial<Omit<RecurringExpenseData, 'id' | 'createdAt'>>): Promise<RecurringExpenseData> {
  const result = await client.graphql({
    query: `mutation UpdateRecurringExpense($input: UpdateRecurringExpenseInput!) { updateRecurringExpense(input: $input) { ${RECURRING_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateRecurringExpense: RecurringExpenseData } }
  return result.data.updateRecurringExpense
}

export async function deleteRecurringExpense(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteRecurringExpense($input: DeleteRecurringExpenseInput!) { deleteRecurringExpense(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Internal helpers ──────────────────────────────────────────────────────────

/** ptoAdjustment is an a.json() field: AppSync takes it as a JSON string and hands it back as one. */
function wireDriverJson(input: Record<string, unknown>): Record<string, unknown> {
  if (!('ptoAdjustment' in input)) return input
  const v = input.ptoAdjustment
  return { ...input, ptoAdjustment: v == null ? null : JSON.stringify(v) }
}

async function resolveDriverPhotoUrl(driver: Driver): Promise<Driver> {
  if ('ptoAdjustment' in driver) driver = { ...driver, ptoAdjustment: parsePtoAdjustment(driver.ptoAdjustment) }
  if (!driver.photoKey) return driver
  try {
    const url = await getDriverPhotoUrl(driver.photoKey)
    return { ...driver, photoUrl: url }
  } catch {
    return driver
  }
}

// `stops` is an a.json() field — AppSync may return it as a (possibly double-encoded)
// string. Unwrap to a real array; null/garbage → undefined so getStops() falls back to
// the legacy pickup/delivery synthesis rather than crashing a view.
function normalizeLoadStops<T extends { stops?: unknown; paperworkLocation?: unknown }>(load: T): T {
  // paperworkLocation is a.json() too; same unwrap, object or nothing.
  const pl = load.paperworkLocation == null ? load.paperworkLocation : unwrapJson(load.paperworkLocation)
  const withPl = { ...load, paperworkLocation: pl && typeof pl === 'object' ? pl : null }
  if (load.stops == null) return withPl
  const v = unwrapJson(load.stops)
  return { ...withPl, stops: Array.isArray(v) ? v : undefined }
}

async function resolveRateConfirmUrl(
  raw: Load & { rateConfirmKey?: string }
): Promise<Load> {
  const load = normalizeLoadStops(raw)
  if (!load.rateConfirmKey) return load
  try {
    const url = await getRateConfirmUrl(load.rateConfirmKey)
    return { ...load, rateConfirmUrl: url }
  } catch {
    return load
  }
}

// ── TruckConfig ───────────────────────────────────────────────────────────────

export interface TruckConfig {
  truckId:             string
  unitNumber:          string
  ownershipType?:      'COMPANY' | 'OWNER_OPERATOR' | 'LEASED'
  motiveVehicleId?:    number | null
  motiveVehicleNumber?: string | null
  // DOT onboarding / compliance (internal only)
  onboardingStatus?:      'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETE' | null
  complianceStatus?:      'COMPLIANT' | 'EXPIRING_SOON' | 'NON_COMPLIANT' | 'UNKNOWN' | null
  assignedFuelCardNumber?: string | null   // LAST 4 ONLY
  assignedPhone?:         string | null
  /** Steps AJ/AK. The work phone in this truck, E.164; null = none. Not `assignedPhone` (DOT onboarding inventory). */
  phone?:                 string | null
  phoneLabel?:            string | null
  assignedTablet?:        string | null
  eldSerialNumber?:       string | null
  inServiceDate?:         string | null
  createdAt:           string
  updatedAt:           string
}

const TRUCK_CONFIG_FIELDS = `truckId unitNumber ownershipType motiveVehicleId motiveVehicleNumber onboardingStatus complianceStatus assignedFuelCardNumber assignedPhone assignedTablet eldSerialNumber inServiceDate createdAt updatedAt`
// Steps AJ/AK: the work phone in the truck. Own flag, same reason as the other newer groups.
const TRUCK_CONFIG_PHONE_FIELDS = ['phone', 'phoneLabel']
let truckConfigsHavePhone = true
const truckConfigFields = () => (truckConfigsHavePhone ? `${TRUCK_CONFIG_FIELDS} ${TRUCK_CONFIG_PHONE_FIELDS.join(' ')}` : TRUCK_CONFIG_FIELDS)

export async function listTruckConfigs(): Promise<TruckConfig[]> {
  for (;;) {
    try {
      return await listAll<TruckConfig>('listTruckConfigs', truckConfigFields(), 1000)
    } catch (err) {
      if (!truckConfigsHavePhone || !fieldNamed(TRUCK_CONFIG_PHONE_FIELDS, err)) throw err
      console.warn('[apiClient] backend has no TruckConfig phone fields yet — querying without them until deploy')
      truckConfigsHavePhone = false
    }
  }
}

/** `phone` is E.164 (`normalizeTruckPhone`); send `null` for `phone`/`phoneLabel` to clear. */
export async function upsertTruckConfig(
  input: Pick<TruckConfig, 'truckId' | 'unitNumber'> & Partial<Omit<TruckConfig, 'truckId' | 'unitNumber' | 'createdAt' | 'updatedAt'>>,
): Promise<TruckConfig> {
  // Try update first; if it doesn't exist, create it
  try {
    const result = await client.graphql({
      query: `mutation UpdateTruckConfig($input: UpdateTruckConfigInput!) { updateTruckConfig(input: $input) { ${truckConfigFields()} } }`,
      variables: { input },
    }) as { data: { updateTruckConfig: TruckConfig } }
    return result.data.updateTruckConfig
  } catch {
    const result = await client.graphql({
      query: `mutation CreateTruckConfig($input: CreateTruckConfigInput!) { createTruckConfig(input: $input) { ${truckConfigFields()} } }`,
      variables: { input },
    }) as { data: { createTruckConfig: TruckConfig } }
    return result.data.createTruckConfig
  }
}

// ── Company phones (Ivan local drivers) ─────────────────────────────────────────

export interface CompanyPhone {
  label: string
  number?: string | null
  assignedDriverId?: string | null
  sortOrder?: number | null
}

const COMPANY_PHONE_FIELDS = `label number assignedDriverId sortOrder`

export async function listCompanyPhones(): Promise<CompanyPhone[]> {
  if (!modelAvailable('CompanyPhone')) return []
  const result = await client.graphql({
    query: `query ListCompanyPhones { listCompanyPhones(limit: 1000) { items { ${COMPANY_PHONE_FIELDS} } } }`,
  }) as { data: { listCompanyPhones: { items: CompanyPhone[] } } }
  return (result.data.listCompanyPhones.items ?? [])
    .sort((a, b) => (a.sortOrder ?? 99) - (b.sortOrder ?? 99) || a.label.localeCompare(b.label))
}

export async function createCompanyPhone(input: CompanyPhone): Promise<CompanyPhone> {
  const result = await client.graphql({
    query: `mutation CreateCompanyPhone($input: CreateCompanyPhoneInput!) { createCompanyPhone(input: $input) { ${COMPANY_PHONE_FIELDS} } }`,
    variables: { input },
  }) as { data: { createCompanyPhone: CompanyPhone } }
  return result.data.createCompanyPhone
}

export async function updateCompanyPhone(input: Pick<CompanyPhone, 'label'> & Partial<CompanyPhone>): Promise<CompanyPhone> {
  const result = await client.graphql({
    query: `mutation UpdateCompanyPhone($input: UpdateCompanyPhoneInput!) { updateCompanyPhone(input: $input) { ${COMPANY_PHONE_FIELDS} } }`,
    variables: { input },
  }) as { data: { updateCompanyPhone: CompanyPhone } }
  return result.data.updateCompanyPhone
}

// ── Equipment (Fleet) ───────────────────────────────────────────────────────────
// Stored field-for-field; the client supplies `id` on create so local/server ids stay aligned.

// Amplify manages createdAt/updatedAt — strip them from create inputs (id is kept).
function withoutTimestamps<T extends object>(o: T): Omit<T, 'createdAt' | 'updatedAt'> {
  const rest = { ...o } as Record<string, unknown>
  delete rest.createdAt
  delete rest.updatedAt
  return rest as Omit<T, 'createdAt' | 'updatedAt'>
}

const EQUIPMENT_FIELDS = `
  id type unitNumber nickname vin plate make model year mileage
  ownership insured active
  dotInspectionDate iftaExpirationDate irpExpirationDate insuranceExpirationDate bobtailInsuranceDate
  assignedDriverId fleetManagerAssignee onTollwayAccount fuelCardNumbers
  eldSource eldSerialNumber motiveVehicleNumber fleetGroup lastPmDate lastPmMileage notes trackingUrl trackingCode inactiveSince
  createdAt updatedAt
`

export async function listEquipment(): Promise<Equipment[]> {
  const result = await client.graphql({
    query: `query ListEquipment { listEquipment(limit: 1000) { items { ${EQUIPMENT_FIELDS} } } }`,
  }) as { data: { listEquipment: { items: Equipment[] } } }
  return result.data.listEquipment.items ?? []
}

export async function createEquipment(input: Equipment): Promise<Equipment> {
  const result = await client.graphql({
    query: `mutation CreateEquipment($input: CreateEquipmentInput!) { createEquipment(input: $input) { ${EQUIPMENT_FIELDS} } }`,
    variables: { input: withoutTimestamps(input) },
  }) as { data: { createEquipment: Equipment } }
  return result.data.createEquipment
}

export async function updateEquipment(
  id: string,
  patch: Partial<Omit<Equipment, 'id' | 'createdAt' | 'updatedAt'>>,
): Promise<Equipment> {
  const result = await client.graphql({
    query: `mutation UpdateEquipment($input: UpdateEquipmentInput!) { updateEquipment(input: $input) { ${EQUIPMENT_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateEquipment: Equipment } }
  return result.data.updateEquipment
}

export async function deleteEquipment(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteEquipment($input: DeleteEquipmentInput!) { deleteEquipment(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Maintenance tasks ───────────────────────────────────────────────────────────

const MAINT_TASK_FIELDS = `
  id equipmentId title dueDate priority status completedDate notes autoDot assignee createdAt updatedAt
`

export async function listMaintenanceTasks(): Promise<MaintenanceTask[]> {
  const result = await client.graphql({
    query: `query ListMaintenanceTasks { listMaintenanceTasks(limit: 5000) { items { ${MAINT_TASK_FIELDS} } } }`,
  }) as { data: { listMaintenanceTasks: { items: MaintenanceTask[] } } }
  return result.data.listMaintenanceTasks.items ?? []
}

export async function createMaintenanceTask(input: MaintenanceTask): Promise<MaintenanceTask> {
  const result = await client.graphql({
    query: `mutation CreateMaintenanceTask($input: CreateMaintenanceTaskInput!) { createMaintenanceTask(input: $input) { ${MAINT_TASK_FIELDS} } }`,
    variables: { input: withoutTimestamps(input) },
  }) as { data: { createMaintenanceTask: MaintenanceTask } }
  return result.data.createMaintenanceTask
}

export async function updateMaintenanceTask(
  id: string,
  patch: Partial<Omit<MaintenanceTask, 'id' | 'createdAt' | 'updatedAt'>>,
): Promise<MaintenanceTask> {
  const result = await client.graphql({
    query: `mutation UpdateMaintenanceTask($input: UpdateMaintenanceTaskInput!) { updateMaintenanceTask(input: $input) { ${MAINT_TASK_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateMaintenanceTask: MaintenanceTask } }
  return result.data.updateMaintenanceTask
}

export async function deleteMaintenanceTask(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteMaintenanceTask($input: DeleteMaintenanceTaskInput!) { deleteMaintenanceTask(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Maintenance invoices ──────────────────────────────────────────────────────────

const MAINT_INVOICE_FIELDS = `
  id equipmentId date vendor description amount invoiceNumber paymentMethod paymentDate assignee source status reviewedBy externalId vendorPayableId createdAt updatedAt
`

export async function listMaintenanceInvoices(): Promise<MaintenanceInvoice[]> {
  const invoices: MaintenanceInvoice[] = []
  let nextToken: string | null = null
  do {
    const result = await client.graphql({
      query: `query ListMaintenanceInvoices($nextToken: String) { listMaintenanceInvoices(limit: 1000, nextToken: $nextToken) { items { ${MAINT_INVOICE_FIELDS} } nextToken } }`,
      variables: { nextToken },
    }) as { data: { listMaintenanceInvoices: { items: (MaintenanceInvoice | null)[]; nextToken?: string | null } } }
    const page = result.data.listMaintenanceInvoices
    for (const invoice of page.items ?? []) {
      if (invoice) invoices.push(invoice)
    }
    nextToken = page.nextToken ?? null
  } while (nextToken)
  return invoices
}

export async function createMaintenanceInvoice(input: MaintenanceInvoice): Promise<MaintenanceInvoice> {
  const result = await client.graphql({
    query: `mutation CreateMaintenanceInvoice($input: CreateMaintenanceInvoiceInput!) { createMaintenanceInvoice(input: $input) { ${MAINT_INVOICE_FIELDS} } }`,
    variables: { input: withoutTimestamps(input) },
  }) as { data: { createMaintenanceInvoice: MaintenanceInvoice } }
  return result.data.createMaintenanceInvoice
}

export async function updateMaintenanceInvoice(
  id: string,
  patch: Partial<Omit<MaintenanceInvoice, 'id' | 'createdAt' | 'updatedAt'>>,
): Promise<MaintenanceInvoice> {
  const result = await client.graphql({
    query: `mutation UpdateMaintenanceInvoice($input: UpdateMaintenanceInvoiceInput!) { updateMaintenanceInvoice(input: $input) { ${MAINT_INVOICE_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateMaintenanceInvoice: MaintenanceInvoice } }
  return result.data.updateMaintenanceInvoice
}

export async function deleteMaintenanceInvoice(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteMaintenanceInvoice($input: DeleteMaintenanceInvoiceInput!) { deleteMaintenanceInvoice(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── TruckMileage ──────────────────────────────────────────────────────────────

export interface TruckMileage {
  truckId:     string
  unitNumber:  string
  periodStart: string   // YYYY-MM-DD
  periodType:  string   // 'WEEK' | 'MONTH'
  miles:       number
  /** US gallons from Motive, driving plus idle. Null when Motive had no fuel for it. */
  gallons?:    number | null
  source:      string
  syncedAt:    string
  createdAt:   string
  updatedAt:   string
}

const TRUCK_MILEAGE_FIELDS = `truckId unitNumber periodStart periodType miles gallons source syncedAt createdAt updatedAt`

/**
 * List mileage records. With a truckId, returns that truck's full history (all
 * period types). Without, returns the whole fleet — pass a periodType to fetch only
 * that granularity (DAY/WEEK/MONTH/YEAR), which keeps payloads small as DAY records
 * accumulate.
 */
export async function listTruckMileages(truckId?: string, periodType?: string): Promise<TruckMileage[]> {
  if (truckId) {
    const result = await client.graphql({
      query: `query ListByTruck($truckId: String!) {
        listTruckMileageByTruckIdAndPeriodStart(truckId: $truckId, limit: 2000) {
          items { ${TRUCK_MILEAGE_FIELDS} }
        }
      }`,
      variables: { truckId },
    }) as { data: { listTruckMileageByTruckIdAndPeriodStart: { items: TruckMileage[] } } }
    return result.data.listTruckMileageByTruckIdAndPeriodStart.items ?? []
  }
  const result = await client.graphql({
    query: `query ListTruckMileages($filter: ModelTruckMileageFilterInput) {
      listTruckMileages(limit: 10000, filter: $filter) { items { ${TRUCK_MILEAGE_FIELDS} } }
    }`,
    variables: periodType ? { filter: { periodType: { eq: periodType } } } : {},
  }) as { data: { listTruckMileages: { items: TruckMileage[] } } }
  return result.data.listTruckMileages.items ?? []
}

// ── TruckLocation ───────────────────────────────────────────────────────────────

export interface TruckLocation {
  truckId:      string
  unitNumber:   string
  lat:          number
  lon:          number
  bearing:      number | null
  speed:        number | null
  locatedAt:    string   // ISO timestamp Motive reported the fix
  description:  string | null
  motion:       string | null   // 'MOVING' | 'STATIONARY'
  motionSince:  string | null   // ISO timestamp the truck entered its current motion state
  odometer:     number | null   // latest odometer (miles) from Motive, if reported
  source:       string
  syncedAt:     string
  createdAt:    string
  updatedAt:    string
}

const TRUCK_LOCATION_FIELDS = `truckId unitNumber lat lon bearing speed locatedAt description motion motionSince odometer source syncedAt createdAt updatedAt`

/** Current location of every truck (one row per truck, latest fix). */
export async function listTruckLocations(): Promise<TruckLocation[]> {
  const result = await client.graphql({
    query: `query ListTruckLocations { listTruckLocations(limit: 5000) { items { ${TRUCK_LOCATION_FIELDS} } } }`,
  }) as { data: { listTruckLocations: { items: TruckLocation[] } } }
  return result.data.listTruckLocations.items ?? []
}

// ── TruckFaultCode ──────────────────────────────────────────────────────────────

export interface TruckFaultCode {
  truckId:          string
  faultId:          string
  unitNumber:       string
  code:             string
  description?:     string | null
  sourceLabel?:     string | null
  fmiDescription?:  string | null
  faultType?:       string | null
  occurrenceCount?: number | null
  firstObservedAt?: string | null
  lastObservedAt?:  string | null
  vehicleMake?:     string | null
  vehicleModel?:    string | null
  network?:         string | null
  source:           string
  syncedAt:         string
}

const TRUCK_FAULT_CODE_FIELDS = `truckId faultId unitNumber code description sourceLabel fmiDescription faultType occurrenceCount firstObservedAt lastObservedAt vehicleMake vehicleModel network source syncedAt`

/**
 * Every fault code Motive currently reports as open. The sync deletes rows Motive
 * stops reporting, so what comes back IS the live fault list. Returns nothing until
 * the model is deployed rather than breaking the dashboard around it.
 */
export async function listTruckFaultCodes(): Promise<TruckFaultCode[]> {
  try {
    const result = await client.graphql({
      query: `query ListTruckFaultCodes { listTruckFaultCodes(limit: 5000) { items { ${TRUCK_FAULT_CODE_FIELDS} } } }`,
    }) as { data: { listTruckFaultCodes: { items: TruckFaultCode[] } } }
    return result.data.listTruckFaultCodes.items ?? []
  } catch (err) {
    if (/TruckFaultCode/i.test(safeStringify(err))) {
      console.warn('[apiClient] TruckFaultCode not deployed yet — no fault codes shown')
      return []
    }
    throw err
  }
}

const TRUCK_LOCATION_HISTORY_FIELDS = `truckId unitNumber lat lon bearing speed locatedAt description source syncedAt`

/** Breadcrumb history for one truck, oldest → newest, for drawing its trail. */
export async function listTruckLocationHistory(truckId: string): Promise<TruckLocation[]> {
  const result = await client.graphql({
    query: `query ListByTruck($truckId: String!) {
      listTruckLocationHistoryByTruckIdAndLocatedAt(truckId: $truckId, limit: 500) {
        items { ${TRUCK_LOCATION_HISTORY_FIELDS} }
      }
    }`,
    variables: { truckId },
  }) as { data: { listTruckLocationHistoryByTruckIdAndLocatedAt: { items: TruckLocation[] } } }
  return result.data.listTruckLocationHistoryByTruckIdAndLocatedAt.items ?? []
}

// ── DriverPayPeriod ─────────────────────────────────────────────────────────────
// Manual biweekly gross-pay entry. `source` is the Paychex integration seam.

export interface DriverPayPeriod {
  id:          string
  driverId:    string
  periodStart: string   // YYYY-MM-DD (inclusive)
  periodEnd:   string   // YYYY-MM-DD (inclusive)
  grossPay:    number   // dollars
  source?:     'MANUAL' | 'PAYCHEX' | null
  notes?:      string | null
  createdAt:   string
  updatedAt:   string
}

const DRIVER_PAY_FIELDS = `id driverId periodStart periodEnd grossPay source notes createdAt updatedAt`

export async function listDriverPayPeriods(): Promise<DriverPayPeriod[]> {
  const result = await client.graphql({
    query: `query ListDriverPayPeriods { listDriverPayPeriods(limit: 5000) { items { ${DRIVER_PAY_FIELDS} } } }`,
  }) as { data: { listDriverPayPeriods: { items: DriverPayPeriod[] } } }
  return result.data.listDriverPayPeriods.items ?? []
}

export async function createDriverPayPeriod(
  input: Omit<DriverPayPeriod, 'id' | 'createdAt' | 'updatedAt'>,
): Promise<DriverPayPeriod> {
  const result = await client.graphql({
    query: `mutation CreateDriverPayPeriod($input: CreateDriverPayPeriodInput!) { createDriverPayPeriod(input: $input) { ${DRIVER_PAY_FIELDS} } }`,
    variables: { input },
  }) as { data: { createDriverPayPeriod: DriverPayPeriod } }
  return result.data.createDriverPayPeriod
}

export async function updateDriverPayPeriod(
  id: string,
  patch: Partial<Omit<DriverPayPeriod, 'id' | 'createdAt' | 'updatedAt'>>,
): Promise<DriverPayPeriod> {
  const result = await client.graphql({
    query: `mutation UpdateDriverPayPeriod($input: UpdateDriverPayPeriodInput!) { updateDriverPayPeriod(input: $input) { ${DRIVER_PAY_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateDriverPayPeriod: DriverPayPeriod } }
  return result.data.updateDriverPayPeriod
}

export async function deleteDriverPayPeriod(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteDriverPayPeriod($input: DeleteDriverPayPeriodInput!) { deleteDriverPayPeriod(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Amazon driver pay ────────────────────────────────────────────────────────

export interface AmazonTrip {
  id:            string
  driverId:      string
  periodStart:   string
  loadId?:       string | null
  origin?:       string | null
  destination?:  string | null
  miles?:        number | null
  equipment?:    string | null
  freightAmount: number
  ratePerMile?:  number | null
  dispatcher?:   string | null
  status?:       string | null
  notes?:        string | null
  sortOrder?:    number | null
  createdAt:     string
  updatedAt:     string
}

const AMAZON_TRIP_FIELDS_BASE = `id driverId periodStart loadId origin destination miles equipment freightAmount ratePerMile dispatcher status notes createdAt updatedAt`
// sortOrder is a newer field; until the backend schema deploys it, querying it errors.
// Detect that once and fall back so existing settlements never disappear during a deploy.
let amazonHasSortOrder = true
const amazonTripFields = () => (amazonHasSortOrder ? `${AMAZON_TRIP_FIELDS_BASE} sortOrder` : AMAZON_TRIP_FIELDS_BASE)
const isMissingSortOrder = (err: unknown) => /sortOrder/i.test(JSON.stringify(err ?? ''))

export async function listAmazonTrips(): Promise<AmazonTrip[]> {
  try {
    const result = await client.graphql({
      query: `query ListAmazonTrips { listAmazonTrips(limit: 10000) { items { ${amazonTripFields()} } } }`,
    }) as { data: { listAmazonTrips: { items: AmazonTrip[] } } }
    return result.data.listAmazonTrips.items ?? []
  } catch (err) {
    if (amazonHasSortOrder && isMissingSortOrder(err)) {
      console.warn("[apiClient] AmazonTrip 'sortOrder' not deployed yet — querying without it")
      amazonHasSortOrder = false
      return listAmazonTrips()
    }
    throw err
  }
}

export async function createAmazonTrip(input: Omit<AmazonTrip, 'id' | 'createdAt' | 'updatedAt'>): Promise<AmazonTrip> {
  const { sortOrder: _so, ...rest } = input
  const safeInput = amazonHasSortOrder ? input : rest // drop sortOrder until the field exists
  const result = await client.graphql({
    query: `mutation CreateAmazonTrip($input: CreateAmazonTripInput!) { createAmazonTrip(input: $input) { ${amazonTripFields()} } }`,
    variables: { input: safeInput },
  }) as { data: { createAmazonTrip: AmazonTrip } }
  return result.data.createAmazonTrip
}

export async function updateAmazonTrip(id: string, patch: Partial<Omit<AmazonTrip, 'id' | 'createdAt' | 'updatedAt'>>): Promise<AmazonTrip> {
  const { sortOrder: _so, ...rest } = patch
  const safePatch = amazonHasSortOrder ? patch : rest // skip sortOrder writes until the field exists
  const result = await client.graphql({
    query: `mutation UpdateAmazonTrip($input: UpdateAmazonTripInput!) { updateAmazonTrip(input: $input) { ${amazonTripFields()} } }`,
    variables: { input: { id, ...safePatch } },
  }) as { data: { updateAmazonTrip: AmazonTrip } }
  return result.data.updateAmazonTrip
}

export async function deleteAmazonTrip(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteAmazonTrip($input: DeleteAmazonTripInput!) { deleteAmazonTrip(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Amazon pay master uploads (archive of source CSVs) ──────────────────────────

export interface AmazonPayMaster {
  id:           string
  fileName:     string
  periodStart:  string
  s3Key:        string
  uploadedAt:   string
  uploadedBy?:  string | null
  rowCount?:    number | null
  tripCount?:   number | null
  driverCount?: number | null
  sizeBytes?:   number | null
  notes?:       string | null
  createdAt:    string
  updatedAt:    string
}

const PAY_MASTER_FIELDS = `id fileName periodStart s3Key uploadedAt uploadedBy rowCount tripCount driverCount sizeBytes notes createdAt updatedAt`

export async function listAmazonPayMasters(): Promise<AmazonPayMaster[]> {
  const result = await client.graphql({
    query: `query ListAmazonPayMasters { listAmazonPayMasters(limit: 1000) { items { ${PAY_MASTER_FIELDS} } } }`,
  }) as { data: { listAmazonPayMasters: { items: AmazonPayMaster[] } } }
  return result.data.listAmazonPayMasters.items ?? []
}

export async function createAmazonPayMaster(input: Omit<AmazonPayMaster, 'id' | 'createdAt' | 'updatedAt'>): Promise<AmazonPayMaster> {
  const result = await client.graphql({
    query: `mutation CreateAmazonPayMaster($input: CreateAmazonPayMasterInput!) { createAmazonPayMaster(input: $input) { ${PAY_MASTER_FIELDS} } }`,
    variables: { input },
  }) as { data: { createAmazonPayMaster: AmazonPayMaster } }
  return result.data.createAmazonPayMaster
}

export async function deleteAmazonPayMaster(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteAmazonPayMaster($input: DeleteAmazonPayMasterInput!) { deleteAmazonPayMaster(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Box-truck driver pay (Ivan Cartage biweekly shipments) ──────────────────────

export interface BoxTruckTrip {
  id:            string
  driverId:      string
  periodStart:   string
  loadId?:       string | null   // source Load.id when pulled from the calendar
  date?:         string | null   // YYYY-MM-DD shipment/delivery date
  aljexPro?:     string | null   // Aljex PRO # (Load.aljexId)
  proNumber?:    string | null   // PU / TMS #
  customer?:     string | null
  salesRep?:     string | null
  loadDesc?:     string | null
  customerRate?: number | null
  carrierCost?:  number | null
  grossProfit:   number
  status?:       string | null
  notes?:        string | null
  sortOrder?:    number | null
  createdAt:     string
  updatedAt:     string
}

const BOX_TRUCK_FIELDS_BASE = `id driverId periodStart proNumber customer salesRep loadDesc customerRate carrierCost grossProfit status notes createdAt updatedAt`
// These ship in the same migration as the model; fall back if the backend predates them.
const BOX_TRUCK_FIELDS_EXT = `sortOrder loadId date aljexPro`
let boxTruckHasExt = true
const boxTruckFields = () => (boxTruckHasExt ? `${BOX_TRUCK_FIELDS_BASE} ${BOX_TRUCK_FIELDS_EXT}` : BOX_TRUCK_FIELDS_BASE)
const isMissingBtExt = (err: unknown) => /sortOrder|loadId|aljexPro|\bdate\b/i.test(JSON.stringify(err ?? ''))
const stripBtExt = <T extends object>(o: T): Record<string, unknown> => {
  const { sortOrder: _s, loadId: _l, date: _d, aljexPro: _a, ...rest } = o as Record<string, unknown>
  return rest
}

export async function listBoxTruckTrips(): Promise<BoxTruckTrip[]> {
  try {
    const result = await client.graphql({
      query: `query ListBoxTruckTrips { listBoxTruckTrips(limit: 10000) { items { ${boxTruckFields()} } } }`,
    }) as { data: { listBoxTruckTrips: { items: BoxTruckTrip[] } } }
    return result.data.listBoxTruckTrips.items ?? []
  } catch (err) {
    if (boxTruckHasExt && isMissingBtExt(err)) {
      console.warn('[apiClient] BoxTruckTrip extended fields not deployed yet — querying without them')
      boxTruckHasExt = false
      return listBoxTruckTrips()
    }
    throw err
  }
}

export async function createBoxTruckTrip(input: Omit<BoxTruckTrip, 'id' | 'createdAt' | 'updatedAt'>): Promise<BoxTruckTrip> {
  const safeInput = boxTruckHasExt ? input : stripBtExt(input)
  const result = await client.graphql({
    query: `mutation CreateBoxTruckTrip($input: CreateBoxTruckTripInput!) { createBoxTruckTrip(input: $input) { ${boxTruckFields()} } }`,
    variables: { input: safeInput },
  }) as { data: { createBoxTruckTrip: BoxTruckTrip } }
  return result.data.createBoxTruckTrip
}

export async function updateBoxTruckTrip(id: string, patch: Partial<Omit<BoxTruckTrip, 'id' | 'createdAt' | 'updatedAt'>>): Promise<BoxTruckTrip> {
  const safePatch = boxTruckHasExt ? patch : stripBtExt(patch)
  const result = await client.graphql({
    query: `mutation UpdateBoxTruckTrip($input: UpdateBoxTruckTripInput!) { updateBoxTruckTrip(input: $input) { ${boxTruckFields()} } }`,
    variables: { input: { id, ...safePatch } },
  }) as { data: { updateBoxTruckTrip: BoxTruckTrip } }
  return result.data.updateBoxTruckTrip
}

export async function deleteBoxTruckTrip(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteBoxTruckTrip($input: DeleteBoxTruckTripInput!) { deleteBoxTruckTrip(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

/** Calendar-dated expense revisions, persisted intact in the existing JSON field. */
export type FixedExpense = FixedExpenseInput

export interface DriverPaySetting {
  id:                    string
  driverId:              string
  payGroup?:             'AMAZON' | 'LOCAL' | 'BOX_TRUCK' | 'OWNER_OPERATOR' | null
  payPercent:            number
  expensesBeforePercent: boolean
  email?:                string | null
  fuelCardNumber?:       string | null
  /** Dated card windows — see FuelCardWindow in src/lib/driverFuel.ts. */
  fuelCardHistory?:      import('./driverFuel').FuelCardWindow[] | null
  fixedExpenses?:        FixedExpense[] | null
  /** Pinned past rate windows — see PayRateOverride in src/lib/driverPay.ts. */
  rateHistory?:          import('./driverPay').PayRateOverride[] | null
  /** Hourly pay for time-card drivers (src/lib/hoursPay.ts). Staff only: never read by the driver API. */
  hourlyRate?:           number | null
  hourlyRateHistory?:    import('./hoursPay').HourlyRateWindow[] | null
  active?:               boolean | null
  notes?:                string | null
  createdAt:             string
  updatedAt:             string
}

const PAY_SETTING_FIELDS = `id driverId payGroup payPercent expensesBeforePercent email fuelCardNumber fuelCardHistory fixedExpenses rateHistory hourlyRate hourlyRateHistory active notes createdAt updatedAt`

function normalizePaySetting(raw: DriverPaySetting & { fixedExpenses?: unknown; rateHistory?: unknown; fuelCardHistory?: unknown; hourlyRateHistory?: unknown }): DriverPaySetting {
  const v = unwrapJson(raw.fixedExpenses)
  const h = unwrapJson(raw.rateHistory)
  const c = unwrapJson(raw.fuelCardHistory)
  const hh = unwrapJson(raw.hourlyRateHistory)
  return {
    ...raw,
    fixedExpenses: Array.isArray(v) ? v as FixedExpense[] : [],
    rateHistory: Array.isArray(h) ? h as DriverPaySetting['rateHistory'] : [],
    fuelCardHistory: Array.isArray(c) ? c as DriverPaySetting['fuelCardHistory'] : [],
    hourlyRateHistory: Array.isArray(hh) ? hh as DriverPaySetting['hourlyRateHistory'] : [],
  }
}

export async function listDriverPaySettings(): Promise<DriverPaySetting[]> {
  const rows = await sharedRead('driverPaySettings', async () => {
    const result = await client.graphql({
      query: `query ListDriverPaySettings { listDriverPaySettings(limit: 1000) { items { ${PAY_SETTING_FIELDS} } } }`,
    }) as { data: { listDriverPaySettings: { items: DriverPaySetting[] } } }
    return result.data.listDriverPaySettings.items ?? []
  })
  return rows.map(normalizePaySetting)
}

function serializePaySetting<T extends { fixedExpenses?: unknown; rateHistory?: unknown; fuelCardHistory?: unknown; hourlyRateHistory?: unknown }>(input: T): T {
  let out: T = input
  if (out.fixedExpenses != null) out = { ...out, fixedExpenses: JSON.stringify(out.fixedExpenses) }
  if (out.rateHistory != null) out = { ...out, rateHistory: JSON.stringify(out.rateHistory) }
  if (out.fuelCardHistory != null) out = { ...out, fuelCardHistory: JSON.stringify(out.fuelCardHistory) }
  if (out.hourlyRateHistory != null) out = { ...out, hourlyRateHistory: JSON.stringify(out.hourlyRateHistory) }
  return out
}

export async function createDriverPaySetting(input: Omit<DriverPaySetting, 'id' | 'createdAt' | 'updatedAt'>): Promise<DriverPaySetting> {
  const result = await client.graphql({
    query: `mutation CreateDriverPaySetting($input: CreateDriverPaySettingInput!) { createDriverPaySetting(input: $input) { ${PAY_SETTING_FIELDS} } }`,
    variables: { input: serializePaySetting(input) },
  }) as { data: { createDriverPaySetting: DriverPaySetting } }
  return normalizePaySetting(result.data.createDriverPaySetting)
}

export async function updateDriverPaySetting(
  id: string,
  patch: Partial<Omit<DriverPaySetting, 'id' | 'createdAt' | 'updatedAt'>>,
  expectedUpdatedAt: string,
): Promise<DriverPaySetting> {
  if (!expectedUpdatedAt) throw new Error('Reload driver pay settings before saving changes.')
  try {
    const result = await client.graphql({
      query: `mutation UpdateDriverPaySetting($input: UpdateDriverPaySettingInput!, $condition: ModelDriverPaySettingConditionInput) { updateDriverPaySetting(input: $input, condition: $condition) { ${PAY_SETTING_FIELDS} } }`,
      variables: { input: serializePaySetting({ id, ...patch }), condition: { updatedAt: { eq: expectedUpdatedAt } } },
    }) as { data: { updateDriverPaySetting: DriverPaySetting } }
    return normalizePaySetting(result.data.updateDriverPaySetting)
  } catch (err) {
    const errors = (err as { errors?: { errorType?: string }[] })?.errors
    if (errors?.some((error) => error.errorType?.includes('ConditionalCheckFailed'))) {
      throw new Error('These pay settings changed since you opened them. Reload before saving to preserve expense history.', { cause: err })
    }
    throw err
  }
}

export async function deleteDriverPaySetting(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteDriverPaySetting($input: DeleteDriverPaySettingInput!) { deleteDriverPaySetting(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

export interface DriverPayDeduction {
  id:          string
  driverId:    string
  periodStart: string
  label:       string
  amount:      number
  date?:       string | null
  createdAt:   string
  updatedAt:   string
}

const PAY_DEDUCTION_FIELDS = `id driverId periodStart label amount date createdAt updatedAt`

export async function listDriverPayDeductions(): Promise<DriverPayDeduction[]> {
  const result = await client.graphql({
    query: `query ListDriverPayDeductions { listDriverPayDeductions(limit: 10000) { items { ${PAY_DEDUCTION_FIELDS} } } }`,
  }) as { data: { listDriverPayDeductions: { items: DriverPayDeduction[] } } }
  return result.data.listDriverPayDeductions.items ?? []
}

export async function createDriverPayDeduction(input: Omit<DriverPayDeduction, 'id' | 'createdAt' | 'updatedAt'>): Promise<DriverPayDeduction> {
  const result = await client.graphql({
    query: `mutation CreateDriverPayDeduction($input: CreateDriverPayDeductionInput!) { createDriverPayDeduction(input: $input) { ${PAY_DEDUCTION_FIELDS} } }`,
    variables: { input },
  }) as { data: { createDriverPayDeduction: DriverPayDeduction } }
  return result.data.createDriverPayDeduction
}

export async function deleteDriverPayDeduction(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteDriverPayDeduction($input: DeleteDriverPayDeductionInput!) { deleteDriverPayDeduction(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Driver pay credits (extra pay added to a check, e.g. detention / bonus) ─────
// Reason codes live in src/lib/payCredits.ts — stored as a plain string here.

export interface DriverPayCredit {
  id:          string
  driverId:    string
  periodStart: string
  /** null/'CREDIT' = added to the check; 'DEBIT' = subtracted at 100% after the net. */
  kind?:       'CREDIT' | 'DEBIT' | null
  reasonCode:  string
  label?:      string | null
  amount:      number          // dollars ADDED to the check (positive)
  miles?:      number | null   // optional mileage basis for per-mile charges
  costPerMile?: number | null  // optional mileage rate for per-mile charges
  date?:       string | null
  loadRef?:    string | null
  createdBy?:  string | null
  notes?:      string | null
  /** null = approved (legacy / owner-added). PENDING credits stay off the check. */
  approvalStatus?:  'PENDING' | 'APPROVED' | 'REJECTED' | null
  requestedBy?:     string | null
  requestedAt?:     string | null
  approvedBy?:      string | null
  approvedAt?:      string | null
  rejectionReason?: string | null
  createdAt:   string
  updatedAt:   string
}

export type DriverPayCreditInput = Omit<DriverPayCredit, 'id' | 'createdAt' | 'updatedAt'>

const PAY_CREDIT_FIELDS = `id driverId periodStart kind reasonCode label amount miles costPerMile date loadRef createdBy notes approvalStatus requestedBy requestedAt approvedBy approvedAt rejectionReason createdAt updatedAt`

/**
 * Approval gate for a credit (pay-credit-approval Lambda): NOTIFY DMs Ryne about a
 * pending credit; APPROVE / REJECT are owner/ADMIN-only and stamp the row server-side.
 */
export async function managePayCredit(action: 'NOTIFY' | 'APPROVE' | 'REJECT', creditId: string, reason?: string | null): Promise<Record<string, unknown>> {
  const result = await client.graphql({
    query: `mutation ManagePayCredit($action: String!, $creditId: ID!, $reason: String) { managePayCredit(action: $action, creditId: $creditId, reason: $reason) }`,
    variables: { action, creditId, reason: reason ?? null },
  }) as { data: { managePayCredit: unknown } }
  const raw = result.data.managePayCredit
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>
}

// The model ships with this feature; until the backend migration lands the API has no
// such type. Degrade to "no credits" rather than breaking the whole pay page.
let payCreditsAvailable = true
const isMissingCreditModel = (err: unknown) => /DriverPayCredit/i.test(JSON.stringify(err ?? ''))

/** True once a call has proven the backend doesn't have the credit model deployed. */
export const payCreditsDeployed = () => payCreditsAvailable

export async function listDriverPayCredits(): Promise<DriverPayCredit[]> {
  if (!payCreditsAvailable) return []
  try {
    const result = await client.graphql({
      query: `query ListDriverPayCredits { listDriverPayCredits(limit: 10000) { items { ${PAY_CREDIT_FIELDS} } } }`,
    }) as { data: { listDriverPayCredits: { items: DriverPayCredit[] } } }
    return result.data.listDriverPayCredits.items ?? []
  } catch (err) {
    if (isMissingCreditModel(err)) {
      console.warn('[apiClient] DriverPayCredit not deployed yet — treating credits as empty')
      payCreditsAvailable = false
      return []
    }
    throw err
  }
}

export async function createDriverPayCredit(input: DriverPayCreditInput): Promise<DriverPayCredit> {
  const result = await client.graphql({
    query: `mutation CreateDriverPayCredit($input: CreateDriverPayCreditInput!) { createDriverPayCredit(input: $input) { ${PAY_CREDIT_FIELDS} } }`,
    variables: { input },
  }) as { data: { createDriverPayCredit: DriverPayCredit } }
  return result.data.createDriverPayCredit
}

export async function updateDriverPayCredit(id: string, patch: Partial<DriverPayCreditInput>): Promise<DriverPayCredit> {
  const result = await client.graphql({
    query: `mutation UpdateDriverPayCredit($input: UpdateDriverPayCreditInput!) { updateDriverPayCredit(input: $input) { ${PAY_CREDIT_FIELDS} } }`,
    variables: { input: { id, ...patch } },
  }) as { data: { updateDriverPayCredit: DriverPayCredit } }
  return result.data.updateDriverPayCredit
}

export async function deleteDriverPayCredit(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteDriverPayCredit($input: DeleteDriverPayCreditInput!) { deleteDriverPayCredit(input: $input) { id } }`,
    variables: { input: { id } },
  })
}


// ── Owner operator debt ledger (what an owner operator owes the company; see src/lib/ownerOperatorDebt.ts) ──
export interface OwnerOperatorDebtEntry {
  id: string
  driverId: string
  periodStart: string
  kind: 'CHARGE' | 'PAYMENT'
  amount: number
  reason?: string | null
  notes?: string | null
  date?: string | null
  createdBy?: string | null
  createdAt: string
  updatedAt: string
}
export type OwnerOperatorDebtEntryInput = Omit<OwnerOperatorDebtEntry, 'id' | 'createdAt' | 'updatedAt'>
const DEBT_FIELDS = 'id driverId periodStart kind amount reason notes date createdBy createdAt updatedAt'

export async function listOwnerOperatorDebtEntries(): Promise<OwnerOperatorDebtEntry[]> {
  try {
    const result = await client.graphql({
      query: `query ListOwnerOperatorDebtEntries { listOwnerOperatorDebtEntries(limit: 10000) { items { ${DEBT_FIELDS} } } }`,
    }) as { data: { listOwnerOperatorDebtEntries: { items: OwnerOperatorDebtEntry[] } } }
    return result.data.listOwnerOperatorDebtEntries.items ?? []
  } catch (err) {
    // The model ships with this feature: until the backend deploy lands there is no such type, so the ledger reads as empty.
    if (/OwnerOperatorDebtEntr/i.test(JSON.stringify(err ?? ''))) return []
    throw err
  }
}

export async function createOwnerOperatorDebtEntry(input: OwnerOperatorDebtEntryInput): Promise<OwnerOperatorDebtEntry> {
  const result = await client.graphql({
    query: `mutation CreateOwnerOperatorDebtEntry($input: CreateOwnerOperatorDebtEntryInput!) { createOwnerOperatorDebtEntry(input: $input) { ${DEBT_FIELDS} } }`,
    variables: { input },
  }) as { data: { createOwnerOperatorDebtEntry: OwnerOperatorDebtEntry } }
  return result.data.createOwnerOperatorDebtEntry
}

export async function deleteOwnerOperatorDebtEntry(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteOwnerOperatorDebtEntry($input: DeleteOwnerOperatorDebtEntryInput!) { deleteOwnerOperatorDebtEntry(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

/**
 * Tell #appts-ivan about an appointment.
 *
 * Returns the Slack message ts on a 'needed' post so the caller can persist it as the
 * stop's apptThreadTs and later reply in that thread. Returns null on any failure:
 * fire-and-forget, because a Slack outage must never block saving a load.
 */
export async function notifyApptNeeded(args: {
  stopKind: 'pickup' | 'delivery'
  kind?: 'needed' | 'updated' | 'move' | 'moved' | 'book'
  threadTs?: string | null
  apptLabel?: string | null
  aljexId?: string | null
  pickupNumber?: string | null
  customer?: string | null
  location?: string | null
  apptDate?: string | null
  actorName?: string | null
}): Promise<string | null> {
  try {
    const res = await client.graphql({
      query: `mutation NotifyApptNeeded(
        $stopKind: String!, $kind: String, $threadTs: String, $apptLabel: String,
        $aljexId: String, $pickupNumber: String,
        $customer: String, $location: String, $apptDate: String, $actorName: String
      ) {
        notifyApptNeeded(
          stopKind: $stopKind, kind: $kind, threadTs: $threadTs, apptLabel: $apptLabel,
          aljexId: $aljexId, pickupNumber: $pickupNumber,
          customer: $customer, location: $location, apptDate: $apptDate, actorName: $actorName
        )
      }`,
      variables: args,
    }) as { data?: { notifyApptNeeded?: unknown } }
    const payload = unwrapJson(res.data?.notifyApptNeeded) as { ok?: boolean; ts?: string } | null
    return payload?.ok && payload.ts ? payload.ts : null
  } catch (err) {
    console.error('[notifyApptNeeded] failed', err)
    return null
  }
}



// ── Time clock ────────────────────────────────────────────────────────────────

const TIME_CLOCK_FIELDS = `
  id driverId workDate kind clockInAt clockOutAt minutes note source
  correctedBy correctedAt originalMinutes truckId clockInOdometer clockOutOdometer createdAt updatedAt
`

/**
 * Every time clock row in a date range, for the staff hours page.
 *
 * Filtered client-side like the other small datasets here: the whole table is one row per
 * punch for a handful of employee drivers, so a server-side index would cost more to
 * maintain than it saves.
 */
export async function listTimeClockEntries(range?: {
  from?: string
  to?: string
  driverId?: string
}): Promise<TimeClockEntry[]> {
  const result = await client.graphql({
    query: `query ListTimeClockEntries { listTimeClockEntries(limit: 10000) { items { ${TIME_CLOCK_FIELDS} } } }`,
  }) as { data: { listTimeClockEntries: { items: TimeClockEntry[] } } }
  let items = result.data.listTimeClockEntries.items ?? []
  if (range?.from)     items = items.filter((e) => e.workDate >= range.from!)
  if (range?.to)       items = items.filter((e) => e.workDate <= range.to!)
  if (range?.driverId) items = items.filter((e) => e.driverId === range.driverId)
  return items
}

/** One driver's time-clock rows for a range of Chicago work days (YYYY-MM-DD), via the driverId/workDate index. */
export async function listTimeClockByDriver(driverId: string, from: string, to: string): Promise<TimeClockEntry[]> {
  return listTrackingIndex<TimeClockEntry>({
    name: 'listTimeClockEntryByDriverIdAndWorkDate',
    decls: '$driverId: ID!, $from: String!, $to: String!',
    args: 'driverId: $driverId, workDate: { between: [$from, $to] }',
    variables: { driverId, from, to },
    fields: TIME_CLOCK_FIELDS,
    limit: 100,
  })
}

/**
 * Correct one row, on the record.
 *
 * `correctedBy` and `originalMinutes` are written here rather than left to the caller, so a
 * correction cannot be made anonymously or lose what the figure used to be — which is the
 * only thing that makes a disagreement about a paycheck settleable by looking.
 */
export async function correctTimeClockEntry(
  entry: TimeClockEntry,
  patch: { minutes?: number; note?: string; kind?: TimeClockEntry['kind']; clockInAt?: string | null; clockOutAt?: string | null },
  staffEmail: string,
): Promise<TimeClockEntry> {
  const result = await client.graphql({
    query: `mutation UpdateTimeClockEntry($input: UpdateTimeClockEntryInput!) { updateTimeClockEntry(input: $input) { ${TIME_CLOCK_FIELDS} } }`,
    variables: {
      input: {
        id: entry.id,
        ...patch,
        correctedBy: staffEmail,
        correctedAt: new Date().toISOString(),
        // Kept from the FIRST correction, so it is the driver's original figure and not
        // whatever the previous correction happened to set.
        originalMinutes: entry.originalMinutes ?? entry.minutes ?? 0,
      },
    },
  }) as { data: { updateTimeClockEntry: TimeClockEntry } }
  return result.data.updateTimeClockEntry
}

/** Staff adding a row a driver never recorded — a forgotten shift, a holiday, PTO. */
export async function createTimeClockEntry(
  input: Omit<TimeClockEntry, 'id' | 'createdAt' | 'updatedAt'>,
): Promise<TimeClockEntry> {
  const result = await client.graphql({
    query: `mutation CreateTimeClockEntry($input: CreateTimeClockEntryInput!) { createTimeClockEntry(input: $input) { ${TIME_CLOCK_FIELDS} } }`,
    variables: { input },
  }) as { data: { createTimeClockEntry: TimeClockEntry } }
  return result.data.createTimeClockEntry
}

export async function deleteTimeClockEntry(id: string): Promise<void> {
  await client.graphql({
    query: `mutation DeleteTimeClockEntry($input: DeleteTimeClockEntryInput!) { deleteTimeClockEntry(input: $input) { id } }`,
    variables: { input: { id } },
  })
}

// ── Dispatch (Twilio texts + calls with drivers) ─────────────────────────────

const DISPATCH_CONVERSATION_FIELDS = `
  id phone driverId driverName displayName status lastMessageAt lastPreview lastDirection lastKind lastSentBy lastStatusAt lastStatusText
  unreadCount assignedTo assignedBackup lastReadAt lastReadBy slackChannelId slackChannelName createdAt updatedAt
`
const DISPATCH_MESSAGE_FIELDS = `
  id conversationId phone direction kind body media twilioSid status errorCode errorMessage sentBy at
  callDurationSec recordingKey transcript via slackTs createdAt updatedAt
`

export async function listDispatchConversations(): Promise<DispatchConversation[]> {
  return sharedRead('dispatchConversations', () => listAll<DispatchConversation>('listDispatchConversations', DISPATCH_CONVERSATION_FIELDS, 1000), 3_000) // the inbox polls every 10 s: this only merges the mounts of one page load
}

/** The thread for one conversation, oldest first. */
export async function listDispatchMessages(conversationId: string): Promise<DispatchMessage[]> {
  const rows: DispatchMessage[] = []
  let nextToken: string | null = null
  do {
    const r = await client.graphql({
      query: `query DispatchThread($conversationId: String!, $nextToken: String) {
        listDispatchMessageByConversationIdAndAt(conversationId: $conversationId, sortDirection: ASC, limit: 500, nextToken: $nextToken) {
          items { ${DISPATCH_MESSAGE_FIELDS} } nextToken
        }
      }`,
      variables: { conversationId, nextToken },
    }) as { data: { listDispatchMessageByConversationIdAndAt: { items: (DispatchMessage | null)[]; nextToken?: string | null } } }
    const page = r.data.listDispatchMessageByConversationIdAndAt
    for (const item of page.items) if (item) rows.push(unwrapJsonFields(item, ['media']))
    nextToken = page.nextToken ?? null
  } while (nextToken)
  return rows
}

/** Every message across every conversation, for the cost report. */
export async function listAllDispatchMessages(): Promise<DispatchMessage[]> {
  const rows = await listAll<DispatchMessage>('listDispatchMessages', DISPATCH_MESSAGE_FIELDS, 1000)
  return rows.map((r) => unwrapJsonFields(r, ['media']))
}

export type DispatchAction =
  | 'send' | 'sendIntro' | 'start' | 'markRead' | 'assign' | 'link' | 'archive' | 'reopen' | 'delete' | 'note' | 'mediaUrl' | 'slackUrl' | 'createSlackChannel'
  | 'status' | 'getSettings' | 'saveSettings' | 'listStaff' | 'slackInvite'

export async function dispatchAction<T = Record<string, unknown>>(action: DispatchAction, input: object = {}): Promise<T> {
  try {
    const result = await client.graphql({
      query: `mutation ManageDispatch($action: String!, $input: AWSJSON) { manageDispatch(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { manageDispatch: unknown } }
    const value = unwrapJson(result.data.manageDispatch) as T & { message?: { media?: unknown }; settings?: { forwardTo?: unknown; slackInviteEmails?: unknown } }
    if (value && typeof value === 'object' && value.message) value.message = unwrapJsonFields(value.message, ['media'])
    if (value && typeof value === 'object' && value.settings) value.settings = unwrapJsonFields(value.settings, ['forwardTo', 'slackInviteEmails'])
    return value
  } catch (err) {
    throw new Error(graphqlErrorText(err) || 'Dispatch request failed. Refresh and try again.', { cause: err })
  }
}

/** Stage a picture the office is about to text. Returns the S3 key the send action takes. */
export async function uploadDispatchMedia(file: File): Promise<string> {
  const ext = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg'
  const key = `dispatch-media/out/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
  await uploadData({ path: key, data: file, options: { contentType: file.type || 'application/octet-stream' } }).result
  return key
}

// ── AR: invoicing & payments (tmsFinanceActions, Step F) ─────────────────────
//
// Money is posted by exactly one Lambda, the way the shipment layer is: every write is
// an action on `tmsFinanceActions`, and the reads come straight off the Invoice and
// ArPayment indexes. Both models arrive with step F's deploy — until it lands AppSync
// has no such query at all, so the reads degrade to "no invoices" rather than failing
// the page, the same bargain the document models strike above.

export type {
  InvoiceRecord, InvoiceAdjustment, InvoiceLine, InvoiceStatus, InvoiceBillTo, InvoiceBatchEmailMode, RemitTo,
  ArPaymentRecord, ArPaymentKind, ArPaymentMethod, PaymentApplication, CreditApplication,
  ArSettings,
} from '@/types/tms'

const INVOICE_FIELDS = `
  id number orderId shipmentId shipmentNumber customerId customerName billToId billTo
  divisionKey status invoiceDate issuedAt issuedBy dueAt termsDays invoiceMonth
  lines references subtotalCents totalCents paidCents writtenOffCents balanceCents
  arOpen paidAt remitTo factored factoringItemId
  pdfKey pdfSizeBytes pdfVersion attachDocumentIds
  sentAt sentTo sentCount markedSentAt markedSentBy factorSubmittedAt lastNoticeId aljexDueDate aljexTerms
  voidedAt voidedBy voidReason note otrOffset external
  createdBy updatedBy version createdAt updatedAt
`
const INVOICE_JSON_FIELDS: (keyof InvoiceRecord)[] = ['billTo', 'lines', 'references', 'remitTo', 'otrOffset', 'external']

const AR_PAYMENT_FIELDS = `
  id customerId kind receivedAt method reference
  amountCents appliedCents unappliedCents applications creditApplications
  invoiceId reversesPaymentId reversedByPaymentId note
  createdBy createdAt updatedAt
`
const AR_PAYMENT_JSON_FIELDS: (keyof ArPaymentRecord)[] = ['applications', 'creditApplications']

/**
 * Parse the `a.json()` columns of one AR row, the way `parseFactoringJson` does for the
 * factoring queue: AppSync hands them back as JSON *strings* (sometimes double-encoded,
 * because the Lambda stringifies into the column), so nothing can read a property off
 * `invoice.lines` until they are unwrapped.
 *
 * A column that is absent or will not parse comes back `null` rather than throwing or
 * leaking the raw string: one malformed line snapshot must not blank the whole AR page,
 * and a caller reading `lines ?? []` then sees an empty invoice instead of a crash.
 */
export function parseArJson<T extends object>(row: T, fields: readonly (keyof T)[]): T {
  const out = { ...row }
  for (const field of fields) {
    const value: unknown = out[field]
    if (value == null) {
      out[field] = null as T[typeof field]
      continue
    }
    if (typeof value !== 'string') continue
    const parsed = unwrapJson(value)
    if (typeof parsed === 'string') {
      console.warn('[ar] could not parse', String(field), 'on', (row as { id?: string }).id)
      out[field] = null as T[typeof field]
      continue
    }
    out[field] = parsed as T[typeof field]
  }
  return out
}

// Invoice, ArPayment and the Order arStatus index all arrive with step F's deploy, and
// until then the error names the *query*, not a field, so the field-level self-heal
// cannot see it. Degrade to an empty book rather than throwing on every AR read.
let arModelsAvailable = modelsAvailable(['Invoice', 'ArPayment', 'Order'])
const isMissingArModel = (err: unknown) =>
  /Cannot query field ['"](listInvoice|getInvoice|listArPayment|listOrderByArStatus)|Unknown type ['"](Invoice|ArPayment|ArStatus)/i
    .test(safeStringify(err))

/** False once a read proved the backend predates the AR models. */
export const arModelsDeployed = () => arModelsAvailable

function forgetArModels(err: unknown): void {
  if (!isMissingArModel(err)) throw err
  console.warn('[apiClient] backend has no AR models yet — reading no invoices until deploy')
  arModelsAvailable = false
}

/**
 * Every AR write. Same contract as `shipmentAction`: the Lambda's own refusal ("order
 * is not UNBILLED", "payment exceeds the balance") is rethrown as the Error message, so
 * the toast shows the real reason instead of `[object Object]`.
 */
export async function financeAction<T>(action: string, input: unknown): Promise<T> {
  let r: { data: { tmsFinanceActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsFinanceActions($action: String!, $input: AWSJSON!) { tmsFinanceActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsFinanceActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = unwrapJson(r.data.tmsFinanceActions)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

// ── Auto shipper → Square (tmsFinanceActions) ────────────────────────────────

/** What the Square actions hand back: where the Square side of the shipment stands now. */
export interface SquareActionResult {
  square?: import('@/lib/squareInvoicing').CarShippingSquare
  /** A plain-words reason nothing was done (Square invoicing is switched off). */
  skipped?: string
  existing?: boolean
  deleted?: boolean
  synced?: boolean
}

/** Make the Square customer, order and DRAFT invoice. Nothing reaches the payer. Safe to repeat: it resumes. */
/** Put a shipment on invoice hold (or take it off with `hold: null`). While held it cannot be invoiced, factored or e-mailed. The Lambda stamps who and when. */
export const setInvoiceHold = (input: { shipmentId: string; hold: InvoiceHoldInput | null }) =>
  financeAction<{ shipmentId: string; invoiceHold: unknown }>('SET_INVOICE_HOLD', input)
export const createSquareInvoice = (input: { shipmentId: string }) => financeAction<SquareActionResult>('SQUARE_CREATE_INVOICE', input)
/** Publish the draft: Square e-mails the payer and BCAT Ops writes the invoice. */
export const sendSquareInvoice = (input: { shipmentId: string }) => financeAction<SquareActionResult>('SQUARE_SEND_INVOICE', input)
/** Re-read the invoice from Square and apply its status and payments. */
export const syncSquareInvoice = (input: { shipmentId: string }) => financeAction<SquareActionResult>('SQUARE_SYNC', input)
/** Delete a draft, or cancel a sent invoice (the BCAT invoice is voided with it when nothing was paid). */
export const cancelSquareInvoice = (input: { shipmentId: string; reason?: string }) => financeAction<SquareActionResult>('SQUARE_CANCEL', input)
/** Cancel the sent invoice and make the next one as <PRO>-2 at the shipment's current price (a draft; not sent). */
export const reissueSquareInvoice = (input: { shipmentId: string }) => financeAction<SquareActionResult>('SQUARE_REISSUE', input)
/** Change the payer or vehicle while the invoice is still a draft. */
export const saveSquareDetails = (input: { shipmentId: string; carShipping: Pick<import('@/lib/squareInvoicing').CarShippingData, 'payer' | 'vehicle'> }) =>
  financeAction<SquareActionResult & { carShipping?: unknown }>('SQUARE_SAVE_DETAILS', input)

// ── AR reads ─────────────────────────────────────────────────────────────────

export async function getInvoice(id: string): Promise<InvoiceRecord | null> {
  if (!arModelsAvailable) return null
  try {
    const r = await client.graphql({
      query: `query GetInvoice($id: ID!) { getInvoice(id: $id) { ${INVOICE_FIELDS} } }`,
      variables: { id },
    }) as { data: { getInvoice: InvoiceRecord | null } }
    return r.data.getInvoice ? parseArJson(r.data.getInvoice, INVOICE_JSON_FIELDS) : null
  } catch (err) {
    forgetArModels(err)
    return null
  }
}

/** One customer's bills, newest issued first — the order the customer AR tab renders. */
export async function listInvoicesByCustomer(customerId: string): Promise<InvoiceRecord[]> {
  if (!arModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<InvoiceRecord>({
      name: 'listInvoiceByCustomerIdAndIssuedAt',
      decls: '$customerId: String!',
      args: 'customerId: $customerId',
      variables: { customerId },
      fields: INVOICE_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((inv) => parseArJson(inv, INVOICE_JSON_FIELDS))
  } catch (err) {
    forgetArModels(err)
    return []
  }
}

/**
 * The open book: every invoice still carrying a balance, oldest due date first.
 *
 * `arOpen` is the sparse marker 'OPEN' — carried only while ISSUED or PARTIAL — so this
 * reads exactly the money outstanding however many invoices have ever been issued, and
 * the aging report is this one query.
 */
export async function listOpenInvoices(): Promise<InvoiceRecord[]> {
  if (!arModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<InvoiceRecord>({
      name: 'listInvoiceByArOpenAndDueAt',
      decls: '$arOpen: String!',
      args: 'arOpen: $arOpen',
      variables: { arOpen: 'OPEN' },
      fields: INVOICE_FIELDS,
      limit: 500,
      sortDirection: 'ASC',
    })
    return rows.map((inv) => parseArJson(inv, INVOICE_JSON_FIELDS))
  } catch (err) {
    forgetArModels(err)
    return []
  }
}

/** Everything issued in one 'YYYY-MM', newest first — the Paid/history tab's window. */
export async function listInvoicesByMonth(month: string): Promise<InvoiceRecord[]> {
  if (!arModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<InvoiceRecord>({
      name: 'listInvoiceByInvoiceMonthAndIssuedAt',
      decls: '$invoiceMonth: String!',
      args: 'invoiceMonth: $invoiceMonth',
      variables: { invoiceMonth: month },
      fields: INVOICE_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((inv) => parseArJson(inv, INVOICE_JSON_FIELDS))
  } catch (err) {
    forgetArModels(err)
    return []
  }
}

/**
 * Every customer cash row (receipts, credits, write-offs, reversals), all customers — the
 * Payments Received report. A paginated list: the table is small (≈1.6k rows) and has no
 * index by date, so one read covers any range without a per-customer fan-out.
 */
export async function listArPayments(): Promise<ArPaymentRecord[]> {
  if (!arModelsAvailable) return []
  try {
    const rows = await listAll<ArPaymentRecord>('listArPayments', AR_PAYMENT_FIELDS, 1000)
    return rows.map((p) => parseArJson(p, AR_PAYMENT_JSON_FIELDS))
  } catch (err) {
    forgetArModels(err)
    return []
  }
}

/** One customer's cash rows — receipts, credits, write-offs, reversals — newest first. */
export async function listArPaymentsByCustomer(customerId: string): Promise<ArPaymentRecord[]> {
  if (!arModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<ArPaymentRecord>({
      name: 'listArPaymentByCustomerIdAndReceivedAt',
      decls: '$customerId: String!',
      args: 'customerId: $customerId',
      variables: { customerId },
      fields: AR_PAYMENT_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((p) => parseArJson(p, AR_PAYMENT_JSON_FIELDS))
  } catch (err) {
    forgetArModels(err)
    return []
  }
}

/**
 * One rung of the AR ladder, oldest change first — the worklist tabs.
 *
 * The index key is the `ArStatus` enum, so the variable must be declared as one; the
 * index is sparse on `arStatusChangedAt`, so an order nobody has moved is not a row.
 */
export async function listOrdersByArStatus(status: ArStatus): Promise<OrderRecord[]> {
  if (!arModelsAvailable) return []
  // The sidebar badge, the AR page's tabs and the shell counts read the same rung inside a second of each other: one request per window.
  return [...(await cachedList(`ar:ordersByStatus:${status}`, () => readOrdersByArStatus(status), { ttlMs: 15_000 }))]
}

async function readOrdersByArStatus(status: ArStatus): Promise<OrderRecord[]> {
  try {
    const rows = await readOrders((fields) => listAllByIndex<OrderRecord>(
      // Amplify names an inline model enum `<Model><Field>`, not `<Field>`: the
      // deployed schema calls this one OrderArStatus, and a wrong name is a hard
      // validation error rather than an empty list.
      'listOrderByArStatusAndArStatusChangedAt', { arStatus: status }, fields, 1000, { arStatus: 'OrderArStatus!' },
    ))
    return rows.map((o) => unwrapJsonFields(o, ORDER_JSON_FIELDS))
  } catch (err) {
    forgetArModels(err)
    return []
  }
}

/** Presigned GET for one invoice PDF under `invoices/*`. */
export async function getInvoicePdfUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

// ── AR writes (tmsFinanceActions) ────────────────────────────────────────────

/** What `PREVIEW_INVOICE` shows before anybody commits a number. It writes nothing. */
export interface InvoicePreview {
  readiness: { ready: boolean; reasons: string[] }
  gate: DocGateResult
  /** The release-to-accounting verdict, with the sentence to show per blocker. */
  releaseGate: ReleaseGateResult
  /** The invoice as it would be issued — never persisted. */
  snapshot: InvoiceRecord
  recipients: { to: string[]; cc: string[] }
  attachments: { id: string; type: string; name: string; sizeBytes: number }[]
}

export async function previewInvoice(input: {
  orderId: string
  invoiceDate?: string
  billToId?: string
}): Promise<InvoicePreview> {
  return financeAction<InvoicePreview>('PREVIEW_INVOICE', input)
}

export async function generateInvoice(input: {
  orderId: string
  invoiceDate?: string
  dueAt?: string
  billToId?: string
  attachDocumentIds?: string[]
  note?: string
}): Promise<{ invoice: InvoiceRecord; gate: DocGateResult; documentFiled?: boolean }> {
  return financeAction<{ invoice: InvoiceRecord; gate: DocGateResult; documentFiled?: boolean }>('GENERATE_INVOICE', input)
}

/** One row per order: the invoice it issued, or the reason it refused. Nothing throws. */
export async function batchGenerateInvoices(input: {
  orderIds: string[]
  invoiceDate?: string
}): Promise<{ results: { orderId: string; invoiceId?: string; number?: string; totalCents?: number; error?: string; releaseGate?: ReleaseGateResult }[] }> {
  return financeAction('BATCH_GENERATE', input)
}

export async function renderInvoicePdf(input: { invoiceId: string }): Promise<{ invoice: InvoiceRecord; documentFiled?: boolean }> {
  return financeAction<{ invoice: InvoiceRecord; documentFiled?: boolean }>('RENDER_INVOICE_PDF', input)
}

/**
 * What one invoice e-mail did — or did not do.
 *
 * SES is denied outside production, so `emailStatus` comes back NOT_SENT with the
 * reason in `emailError` and the signed `downloads` to hand over by other means. The
 * UI must say exactly that; a notice row is written either way.
 */
export interface InvoiceEmailResult {
  notice: ShipmentNoticeRecord
  emailStatus: 'SENT' | 'NOT_SENT' | 'COPY'
  emailError: string | null
  subject: string
  body: string
  to: string[]
  cc: string[]
  downloads: { name: string; url: string }[]
}

export async function emailInvoice(input: {
  invoiceId: string
  to?: string[]
  cc?: string[]
  message?: string
  via?: 'EMAIL' | 'COPY'
}): Promise<InvoiceEmailResult> {
  return financeAction<InvoiceEmailResult>('EMAIL_INVOICE', input)
}

export async function batchEmailInvoices(input: {
  invoiceIds: string[]
}): Promise<{ results: { invoiceId: string; emailStatus?: string; emailError?: string | null; error?: string }[] }> {
  return financeAction('BATCH_EMAIL', input)
}

/** "I sent this myself" — the note is required, because it is the only record of how. */
export async function markInvoiceSent(input: { invoiceId: string; note: string }): Promise<{ invoice: InvoiceRecord }> {
  return financeAction<{ invoice: InvoiceRecord }>('MARK_SENT', input)
}

/**
 * MARK_INVOICED: move Ready to invoice orders to Invoiced without e-mailing anyone (loads billed outside the standard
 * template, e.g. in Square). One row per order: the invoice it made, or why it did not. Nothing is sent to the customer or OTR.
 */
export async function markInvoiced(input: { orderIds: string[]; reference?: string; note?: string; invoiceDate?: string }): Promise<{ results: { orderId: string; invoiceId?: string; number?: string; totalCents?: number; error?: string; releaseGate?: ReleaseGateResult }[] }> {
  return financeAction('MARK_INVOICED', input)
}

/** Flag (or, with `clear`, un-flag) invoices OTR Solutions offset against our payments. Internal marker only: no money moves. */
export async function setOtrOffset(input: { invoiceIds: string[]; note?: string; clear?: boolean }): Promise<{ done: { invoiceId: string }[]; skipped: { invoiceId: string; reason: string }[] }> {
  return financeAction('SET_OTR_OFFSET', input)
}

export async function voidInvoice(input: { invoiceId: string; reason: string }): Promise<{ invoice: InvoiceRecord }> {
  return financeAction<{ invoice: InvoiceRecord }>('VOID_INVOICE', input)
}

/** An invoice deleted at OTR while OTR was still waiting on it: admin only, reason required. Never changes the customer's billing method. */
export async function voidOtrDeletedInvoice(input: { invoiceId: string; reason: string }): Promise<{ invoice: InvoiceRecord }> {
  return financeAction<{ invoice: InvoiceRecord }>('VOID_OTR_DELETED_INVOICE', input)
}

/** A queue row whose OTR invoice was deleted at OTR (status Dead, never funded): back to Need to factor so Send to Factor can link the new bill. Admin only, reason required, calls nothing at OTR. */
export async function releaseDeadOtrSubmission(input: { proNumber: string; reason: string }): Promise<{ factoringItem: FactoringItem }> {
  return financeAction<{ factoringItem: FactoringItem }>('RELEASE_DEAD_OTR_SUBMISSION', input)
}

/**
 * What a posted row leaves behind: the ArPayment itself and every invoice it moved.
 *
 * `duplicate` is true when the `clientRequestId` had already posted — a double click or
 * a retried request returns the original row rather than taking the money twice.
 */
export interface PostedRow {
  payment: ArPaymentRecord
  invoices: InvoiceRecord[]
  duplicate: boolean
}

export async function recordPayment(input: {
  customerId: string
  receivedAt: string
  method: ArPaymentMethod
  reference?: string
  amountCents: number
  applications: PaymentApplication[]
  creditApplications: CreditApplication[]
  note?: string
  clientRequestId: string
  /** Overpaid: record the extra as accepted instead of keeping it as customer credit. */
  acceptOverage?: boolean
  overageReason?: string
}): Promise<PostedRow> {
  return financeAction<PostedRow>('RECORD_PAYMENT', input)
}

export async function createCredit(input: {
  customerId: string
  memoDate: string
  reference?: string
  amountCents: number
  note: string
  clientRequestId: string
}): Promise<PostedRow> {
  return financeAction<PostedRow>('CREATE_CREDIT', input)
}

export async function writeOffInvoice(input: {
  invoiceId: string
  amountCents: number
  reason: string
  clientRequestId: string
}): Promise<PostedRow> {
  return financeAction<PostedRow>('WRITE_OFF', input)
}

export interface AcceptDifferencesResult {
  results: Array<{ key: string; ok: boolean; error?: string }>
  accepted: number
  failed: number
}

/** Accept open short pays and overpays as paid in full, many at once; each item is refused if its amount changed. */
export async function acceptDifferences(input: {
  items: Array<{ kind: 'SHORT' | 'OVER'; invoiceId?: string; paymentId?: string; expectedCents: number }>
  note?: string
  clientRequestId: string
}): Promise<AcceptDifferencesResult> {
  return financeAction<AcceptDifferencesResult>('ACCEPT_DIFFERENCES', input)
}

export interface AgingStatementResult {
  preview: boolean
  to: string[]
  cc: string[]
  subject: string
  body: string
  filename: string
  url: string
  emailStatus?: string
  emailError?: string | null
  sentAt?: string | null
  statement: { rows: number; totalCents: number; companyName: string; byBucket: Record<string, number>; factoredExcluded?: number }
}

/** Save edits into the existing invoice: re-read charges, replace hand adjustments, recompute, re-render (Rev N once sent). */
/** Move an issued invoice (and its shipment) to another customer in place; nothing is e-mailed (CHANGE_INVOICE_CUSTOMER). */
export async function changeInvoiceCustomer(input: { invoiceId: string; customerId: string; billToId?: string | null; reason: string }): Promise<{ invoice: InvoiceRecord; wholeShipment: boolean }> {
  return financeAction<{ invoice: InvoiceRecord; wholeShipment: boolean }>('CHANGE_INVOICE_CUSTOMER', input)
}

export async function reviseInvoice(input: { invoiceId: string; adjustments: InvoiceAdjustment[]; reason?: string }): Promise<{ invoice: InvoiceRecord; revision: number }> {
  return financeAction<{ invoice: InvoiceRecord; revision: number }>('REVISE_INVOICE', input)
}

/** A customer's aging statement: preview it (send false) or e-mail it (send true). */
export async function agingStatement(input: { customerId: string; send?: boolean }): Promise<AgingStatementResult> {
  return financeAction<AgingStatementResult>('AGING_STATEMENT', input)
}

export interface PastDueReminderResult {
  preview: boolean
  to: string[]
  cc: string[]
  defaultTo?: string[]
  subject: string
  body: string
  rows?: { invoiceId: string; invoiceNumber: string; pro: string; po: string | null; invoiceDate: string; dueAt: string; totalCents: number; balanceCents: number; daysPastDue: number }[]
  recent?: { invoiceNumber: string; sentAt: string }[]
  cooldownDays?: number
  emailStatus?: string
  emailError?: string | null
  sentAt?: string | null
  summary: { customerId: string; customerName: string; count: number; totalCents: number; companyName: string }
}

/** A past-due reminder to one customer about some of its invoices: preview it (send false) or e-mail it (send true). */
export async function pastDueReminder(input: { invoiceIds: string[]; send?: boolean; to?: string[]; cc?: string[]; confirmRecent?: boolean }): Promise<PastDueReminderResult> {
  return financeAction<PastDueReminderResult>('PAST_DUE_REMINDER', input)
}

/** Nothing deletes a posted row; a mistake gets a REVERSAL that restores the balances. */
export async function reversePayment(input: { paymentId: string; reason: string }): Promise<PostedRow> {
  return financeAction<PostedRow>('REVERSE_PAYMENT', input)
}

/** What the factoring queue row would carry, and whether anything blocks writing it. */
export async function previewFactor(input: { invoiceId: string }): Promise<{
  ready: boolean
  refusal: string | null
  releaseGate: ReleaseGateResult
  proNumber?: string
  fields?: Record<string, string>
  existing?: { id: string; status: string } | null
}> {
  return financeAction('PREVIEW_FACTOR', input)
}

/**
 * Raise the OTR queue row for an issued invoice. This writes the row and prefills its
 * typed fields; submitting it to OTR stays a separate human act on `/factoring`.
 * `reused` is true when the invoice already had a row — it is never written twice.
 */
/** Ready to factor, per Ready-to-invoice order (PREVIEW_FACTOR_READY). Reads only. At most 50 orders a call. */
export interface FactorReadyResult {
  orderId: string
  /** The customer is billed through the factor (billing method FACTOR). */
  factorBilled: boolean
  ready: boolean
  /** Every reason it cannot be factored now, in the server's words. */
  missing: string[]
  invoiceId?: string | null
  factoringItemId?: string | null
}

export async function previewFactorReady(input: { orderIds: string[] }): Promise<{ results: FactorReadyResult[] }> {
  return financeAction('PREVIEW_FACTOR_READY', input)
}

export async function sendToFactor(input: { invoiceId: string }): Promise<{
  factoringItem: FactoringItem
  invoice: InvoiceRecord
  reused: boolean
}> {
  const result = await financeAction<{ factoringItem: FactoringItem; invoice: InvoiceRecord; reused: boolean }>('SEND_TO_FACTOR', input)
  return { ...result, factoringItem: parseFactoringJson(result.factoringItem) }
}

/**
 * SET_INVOICE_METHOD: one unsent invoice, factored or by hand (the "Change method" link). `scope: 'invoice'` pins the
 * choice to this invoice; `'customer'` (the default) also moves the customer's profile to match. Nothing is e-mailed
 * and nothing goes to OTR; Send to Factor and the e-mail step stay the separate presses.
 */
export interface InvoiceMethodResult {
  invoice: InvoiceRecord
  changed: boolean
  customerChanged: boolean
  from: 'FACTOR' | 'MANUAL'
  to: 'FACTOR' | 'MANUAL'
  warnings: string[]
}
export async function setInvoiceMethod(input: { invoiceId: string; method: 'FACTOR' | 'MANUAL'; scope?: 'invoice' | 'customer' }): Promise<InvoiceMethodResult> {
  return financeAction<InvoiceMethodResult>('SET_INVOICE_METHOD', input)
}

/** SYNC_CUSTOMER_METHOD: every unsent draft of the customer follows the customer's current billing method. */
export interface CustomerMethodSyncResult {
  customerId: string
  changed: { invoiceId: string; number: string; from: 'FACTOR' | 'MANUAL'; to: 'FACTOR' | 'MANUAL'; warnings: string[] }[]
  skipped: { invoiceId: string; why: string }[]
}
export async function syncCustomerMethod(customerId: string): Promise<CustomerMethodSyncResult> {
  return financeAction<CustomerMethodSyncResult>('SYNC_CUSTOMER_METHOD', { customerId })
}

export async function saveArSettings(input: Partial<ArSettings>): Promise<{ settings: TmsSettings }> {
  return financeAction<{ settings: TmsSettings }>('SAVE_AR_SETTINGS', input)
}

// ── Step AW stage D: release to billing, send invoice, factoring-queue change sync ──
// Release needs Load review or Invoicing access; sending and the factoring sync need Invoicing (src/lib/accountingAccess.ts).

export interface ReleaseToBillingResult {
  invoice: InvoiceRecord
  factoringItem: FactoringItem | null
  billingMethod: 'FACTOR' | 'MANUAL'
  alreadyReleased: boolean
  /** MANUAL only: the invoice is issued and waiting for Send invoice. */
  readyToSend: boolean
  /** e.g. OVER_CREDIT_LIMIT: shown, never blocking. */
  warnings: string[]
}

export async function releaseToBilling(input: { orderId: string; clientRequestId?: string }): Promise<ReleaseToBillingResult> {
  const result = await financeAction<ReleaseToBillingResult>('RELEASE_TO_BILLING', input)
  return { ...result, factoringItem: result.factoringItem ? parseFactoringJson(result.factoringItem) : null }
}

/** E-mails the PDF to the customer's AP address, the customer copy list and the company always-copy list. */
/** What each invoice's e-mail would carry right now (invoice PDF, POD, the customer's rate con on Ivan invoices). Read-only. */
export async function getInvoiceAttachmentPlans(invoiceIds: string[]): Promise<InvoiceAttachmentPlanRow[]> {
  const out = await financeAction<{ plans: InvoiceAttachmentPlanRow[] }>('INVOICE_ATTACHMENTS', { invoiceIds })
  return out.plans ?? []
}

/** The invoice exactly as it goes out: the invoice PDF with its POD pages merged in, plus the files that ride separately. */
export interface InvoicePacketPreview {
  invoiceId: string
  name: string
  url: string | null
  pages: { name: string; pages: number }[]
  separate: { name: string; sizeBytes: number }[]
  /** Set when a POD was lightened for the e-mail ("POD compressed from 22.8 MB to 0.4 MB for e-mail"); the POD kept in the shipment is untouched. */
  note?: string | null
  /** Why the packet could not be built (a POD that will not merge, no invoice PDF yet). The send would be refused too. */
  error: string | null
}

export async function previewInvoicePacket(input: { invoiceId: string; excludeDocumentIds?: string[] }): Promise<InvoicePacketPreview> {
  return financeAction<InvoicePacketPreview>('PREVIEW_INVOICE_PACKET', input)
}

export async function sendInvoice(input: {
  invoiceId: string
  message?: string
  /** Documents taken out of this e-mail in the review. */
  excludeDocumentIds?: string[]
  /** Admin only: send past a carrier-pay content flag (never a carrier-document flag). */
  carrierPayOverrideReason?: string
}): Promise<InvoiceEmailResult> {
  return financeAction<InvoiceEmailResult>('SEND_INVOICE', input)
}

/** A factoring-queue edit propagated to the invoice, order and charge; `changeReason` is required. */
export async function syncFactoringChange(input: {
  proNumber: string
  changeReason: string
  changes: { invoiceAmountCents?: number; poNumber?: string; otrManualFields?: Record<string, string> }
}): Promise<{ invoice: InvoiceRecord; factoringItem: FactoringItem; order: Record<string, unknown>; changed: string[] }> {
  const result = await financeAction<{ invoice: InvoiceRecord; factoringItem: FactoringItem; order: Record<string, unknown>; changed: string[] }>('SYNC_FACTORING_CHANGE', input)
  return { ...result, factoringItem: parseFactoringJson(result.factoringItem) }
}

// ── AP: carrier bills & payments (tmsFinanceActions, Step G) ─────────────────
//
// The AP twin of the AR section above, and deliberately its shape: every write is an
// action on `tmsFinanceActions`, and the reads come straight off the CarrierBill,
// ApPayment and LoadCarrier indexes. Both models arrive with step G's deploy — until it
// lands AppSync has no such query at all, so the reads degrade to "no bills" rather than
// failing the page, the same bargain AR strikes above.

export type {
  CarrierBillRecord, CarrierBillLine, CarrierBillStatus, ApPayeeKind, ApRemitTo,
  ApPaymentRecord, ApPaymentKind, ApPaymentMethod, ApPaymentApplication, ApSettings,
} from '@/types/tms'

const CARRIER_BILL_FIELDS = `
  id loadCarrierId loadId shipmentId shipmentNumber loadNumber
  carrierId carrierName carrierMc payeeKind paymentMethodId remitTo divisionKey
  status billNumber billDate billMonth recordedAt recordedBy recordedEarly datesPending invoiceAmountCents selectedForPayment selectedAt selectedBy
  dueAt termsDays quickPay quickPayDays quickPayFeeBps
  lines grossCents quickPayFeeCents netCents billedCents varianceCents
  paidCents creditedCents balanceCents apOpen documentId
  approvedAt approvedBy approvalWarnings docsOverrideAt docsOverrideBy docsOverrideNote
  paidAt voidedAt voidedBy voidReason archivedAt archivedBy archivedReason achExportedAt achExportedBy achExportId note
  apInboxItemId apInboxSourceUrl apInboxAppliedAt
  createdBy updatedBy version createdAt updatedAt
`
const CARRIER_BILL_JSON_FIELDS: (keyof CarrierBillRecord)[] = ['remitTo', 'lines']

const AP_PAYMENT_FIELDS = `
  id carrierId payeeKind kind paidAt method reference
  amountCents appliedCents unappliedCents applications creditApplications remitTo
  loadCarrierId reversesPaymentId reversedByPaymentId
  pdfKey pdfVersion remittanceSentAt remittanceSentTo remittanceSentCc remittanceCount remittanceAttempts
  markedSentAt markedSentBy markedSentNote lastNoticeId note
  archivedAt archivedBy archivedReason
  createdBy createdAt updatedAt
`
const AP_PAYMENT_JSON_FIELDS: (keyof ApPaymentRecord)[] = ['applications', 'creditApplications', 'remitTo']

// CarrierBill, ApPayment and the LoadCarrier apOpen index all arrive with step G's
// deploy, and until then the error names the *query*, not a field, so the field-level
// self-heal cannot see it. Degrade to an empty book rather than throwing on every AP read.
let apModelsAvailable = modelsAvailable(['CarrierBill', 'ApPayment', 'LoadCarrier'])
const isMissingApModel = (err: unknown) =>
  /Cannot query field ['"](listCarrierBill|getCarrierBill|listApPayment|listLoadCarrierByApOpen)|Unknown type ['"](CarrierBill|ApPayment|LoadCarrierApStatus)/i
    .test(safeStringify(err))

/** False once a read proved the backend predates the AP models. */
export const apModelsDeployed = () => apModelsAvailable

function forgetApModels(err: unknown): void {
  if (!isMissingApModel(err)) throw err
  console.warn('[apiClient] backend has no AP models yet — reading no carrier bills until deploy')
  apModelsAvailable = false
}

// ── AP reads ─────────────────────────────────────────────────────────────────
// `parseArJson` is the AR parser by name only: the AWSJSON columns on a bill and on an
// AP payment arrive double-encoded in exactly the same way, and one malformed line
// snapshot must blank that column rather than the whole AP board.

export async function getCarrierBill(id: string): Promise<CarrierBillRecord | null> {
  if (!apModelsAvailable) return null
  try {
    const r = await client.graphql({
      query: `query GetCarrierBill($id: ID!) { getCarrierBill(id: $id) { ${CARRIER_BILL_FIELDS} } }`,
      variables: { id },
    }) as { data: { getCarrierBill: CarrierBillRecord | null } }
    return r.data.getCarrierBill ? parseArJson(r.data.getCarrierBill, CARRIER_BILL_JSON_FIELDS) : null
  } catch (err) {
    forgetApModels(err)
    return null
  }
}

/**
 * One carrier's bills, newest recorded first — the order the carrier AP tab renders. Bills paid outside BCAT Ops
 * (archived, Ryne 2026-11-18) are left out unless `includeArchived`.
 */
export async function listBillsByCarrier(carrierId: string, opts: { includeArchived?: boolean } = {}): Promise<CarrierBillRecord[]> {
  if (!apModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<CarrierBillRecord>({
      name: 'listCarrierBillByCarrierIdAndRecordedAt',
      decls: '$carrierId: String!',
      args: 'carrierId: $carrierId',
      variables: { carrierId },
      fields: CARRIER_BILL_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.filter((bill) => opts.includeArchived || !bill.archivedAt).map((bill) => parseArJson(bill, CARRIER_BILL_JSON_FIELDS))
  } catch (err) {
    forgetApModels(err)
    return []
  }
}

/**
 * Everything we still owe a carrier, oldest due date first — the pay run's working set.
 *
 * `apOpen` is the sparse marker 'OPEN', carried only while IN_REVIEW, TO_BE_PAID or
 * PARTIAL, so this reads exactly the money outstanding however many bills have ever been
 * recorded, and the AP aging is this one query.
 */
export async function listOpenBills(): Promise<CarrierBillRecord[]> {
  if (!apModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<CarrierBillRecord>({
      name: 'listCarrierBillByApOpenAndDueAt',
      decls: '$apOpen: String!',
      args: 'apOpen: $apOpen',
      variables: { apOpen: 'OPEN' },
      fields: CARRIER_BILL_FIELDS,
      limit: 500,
      sortDirection: 'ASC',
    })
    return rows.map((bill) => parseArJson(bill, CARRIER_BILL_JSON_FIELDS))
  } catch (err) {
    forgetApModels(err)
    return []
  }
}

/** Everything recorded in one 'YYYY-MM', newest first — the paid/history tab's window. */
export async function listBillsByMonth(month: string): Promise<CarrierBillRecord[]> {
  if (!apModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<CarrierBillRecord>({
      name: 'listCarrierBillByBillMonthAndRecordedAt',
      decls: '$billMonth: String!',
      args: 'billMonth: $billMonth',
      variables: { billMonth: month },
      fields: CARRIER_BILL_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((bill) => parseArJson(bill, CARRIER_BILL_JSON_FIELDS))
  } catch (err) {
    forgetApModels(err)
    return []
  }
}

/**
 * Every carrier money row, all carriers: the method and check/ref # behind each paid bill. Payments made outside
 * BCAT Ops (archived, Ryne 2026-11-18) are left out unless `includeArchived`.
 */
export async function listApPayments(opts: { includeArchived?: boolean } = {}): Promise<ApPaymentRecord[]> {
  if (!apModelsAvailable) return []
  try {
    const rows = await listAll<ApPaymentRecord>('listApPayments', AP_PAYMENT_FIELDS, 1000)
    return rows.filter((p) => opts.includeArchived || !p.archivedAt).map((p) => parseArJson(p, AP_PAYMENT_JSON_FIELDS))
  } catch (err) {
    forgetApModels(err)
    return []
  }
}

/** One carrier's money rows — payments, credits and reversals — newest paid first (archived rows only with `includeArchived`). */
export async function listApPaymentsByCarrier(carrierId: string, opts: { includeArchived?: boolean } = {}): Promise<ApPaymentRecord[]> {
  if (!apModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<ApPaymentRecord>({
      name: 'listApPaymentByCarrierIdAndPaidAt',
      decls: '$carrierId: String!',
      args: 'carrierId: $carrierId',
      variables: { carrierId },
      fields: AP_PAYMENT_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.filter((p) => opts.includeArchived || !p.archivedAt).map((p) => parseArJson(p, AP_PAYMENT_JSON_FIELDS))
  } catch (err) {
    forgetApModels(err)
    return []
  }
}

/**
 * Every carrier assignment still owing money, oldest change first — the AP worklist.
 *
 * `apOpen` is sparse: a leg nobody has to pay (own fleet, a bounced booking, one already
 * paid) is not a row, so the whole ladder is one query. `apStatus` narrows it to a single
 * rung for a tab; it is not the index key, so it goes through a filter — and Amplify names
 * an inline model enum `<Model><Field>`, so the deployed schema calls that argument's type
 * LoadCarrierApStatus. A wrong name is a hard validation error, not an empty list.
 */
export async function listOpenApAssignments(apStatus?: ApStatus): Promise<LoadCarrierRecord[]> {
  if (!apModelsAvailable) return []
  try {
    return await readLoadCarriers((fields) => listTrackingIndex<LoadCarrierRecord>({
      name: 'listLoadCarrierByApOpenAndApStatusChangedAt',
      decls: apStatus ? '$apOpen: String!, $apStatus: LoadCarrierApStatus' : '$apOpen: String!',
      args: apStatus ? 'apOpen: $apOpen, filter: { apStatus: { eq: $apStatus } }' : 'apOpen: $apOpen',
      variables: apStatus ? { apOpen: 'OPEN', apStatus } : { apOpen: 'OPEN' },
      fields,
      limit: 1000,
      sortDirection: 'ASC',
    }))
  } catch (err) {
    forgetApModels(err)
    return []
  }
}

/** Presigned GET for one remittance advice PDF under `remittances/*`. */
export async function getRemittancePdfUrl(key: string): Promise<string> {
  const result = await getUrl({ path: key, options: { expiresIn: 3600 } })
  return result.url.toString()
}

// ── AP writes (tmsFinanceActions) ────────────────────────────────────────────

/** What `PREVIEW_BILL` shows before anybody records a bill. It writes nothing. */
export interface BillPreview {
  readiness: { ready: boolean; reasons: string[] }
  /** The carrier-scope paperwork gate, evaluated live rather than off the cache. */
  gate: DocGateResult
  /** The bill as it would be recorded — never persisted. */
  snapshot: CarrierBillRecord
  payee: { kind: ApPayeeKind; paymentMethodId: string | null; remitTo: ApRemitTo | null }
  /** This assignment's carrier-side documents, so the dialog can name the invoice. */
  documents: { id: string; type: string; name: string; sizeBytes: number }[]
}

export async function previewBill(input: { loadCarrierId: string }): Promise<BillPreview> {
  return financeAction<BillPreview>('PREVIEW_BILL', input)
}

/**
 * Every bill write answers with the row it wrote, so a caller swaps the record it is
 * showing rather than re-reading it. `RECORD_BILL` adds the live paperwork gate, because
 * the review stage is where somebody has to see what is still missing.
 */
export async function recordBill(input: {
  loadCarrierId: string
  expectedUpdatedAt?: string
  billNumber?: string
  billDate?: string
  billedCents?: number
  dueAt?: string
  documentId?: string
  note?: string
  /** Record and approve in one press — the server still runs every approval block. */
  approve?: boolean
}): Promise<{ bill: CarrierBillRecord; gate: DocGateResult }> {
  return financeAction<{ bill: CarrierBillRecord; gate: DocGateResult }>('RECORD_BILL', input)
}

/**
 * Move a reviewed bill to TO_BE_PAID.
 *
 * `acknowledgeWarnings` is the warning keys the approver ticked — the record of what
 * they were told and signed off on; the blocks are not acknowledgeable at all.
 * `docsOverrideNote` is required to approve past missing carrier paperwork, and is the
 * only record of why.
 */
export async function approveBill(input: {
  billId: string
  acknowledgeWarnings?: string[]
  docsOverrideNote?: string
}): Promise<{ bill: CarrierBillRecord }> {
  return financeAction<{ bill: CarrierBillRecord }>('APPROVE_BILL', input)
}

export async function unapproveBill(input: { billId: string; reason: string }): Promise<{ bill: CarrierBillRecord }> {
  return financeAction<{ bill: CarrierBillRecord }>('UNAPPROVE_BILL', input)
}

export async function voidBill(input: { billId: string; reason: string }): Promise<{ bill: CarrierBillRecord }> {
  return financeAction<{ bill: CarrierBillRecord }>('VOID_BILL', input)
}

/** Delete a payable: coded reason plus optional detail; the shipment's history records who did it. */
export type BillDeleteReason = 'DUPLICATE' | 'WRONG_CARRIER' | 'LOAD_CANCELLED' | 'ENTERED_IN_ERROR' | 'OTHER'
export async function deleteBill(input: { billId: string; reasonCode: BillDeleteReason; reason?: string }): Promise<{ bill: CarrierBillRecord }> {
  return financeAction<{ bill: CarrierBillRecord }>('DELETE_BILL', input)
}

/** The carrier invoice's own dates (and number) for a bill still in review; clears `datesPending`. */
export async function setBillDates(input: {
  billId: string
  billDate: string
  dueAt: string
  billNumber?: string | null
  /** Set quick pay in the same write: 2 or 10 days, or null for standard terms. Left out, quick pay is untouched. */
  quickPayDays?: 2 | 10 | number | null
  /** The amount on the carrier's invoice when the payable is kept as it is: the bill is flagged Amount mismatch. null clears the flag; left out, it is untouched. */
  invoiceAmountCents?: number | null
}): Promise<{ bill: CarrierBillRecord }> {
  return financeAction<{ bill: CarrierBillRecord }>('SET_BILL_DATES', input)
}

/** Send a bill back to Expected: dates and quick pay cleared, an approved bill taken back to review. Refused once money has moved or the bill is on a pay run. */
export async function returnBillToExpected(input: { billId: string; reason?: string }): Promise<{ bill: CarrierBillRecord }> {
  return financeAction<{ bill: CarrierBillRecord }>('RETURN_BILL_TO_EXPECTED', input)
}

/** Put a bill on AP quick pay (2 days at 6%, 10 days at 3%), or back on standard terms with `quickPayDays: null`. */
export async function setBillQuickPay(input: { billId: string; quickPayDays: 2 | 10 | null }): Promise<{ bill: CarrierBillRecord }> {
  return financeAction<{ bill: CarrierBillRecord }>('SET_BILL_QUICK_PAY', input)
}

/** Put approved, dated bills on the next pay run. Bills that cannot go are returned with the reason. */
export async function selectBillsForPayment(input: { billIds: string[] }): Promise<{ selected: string[]; skipped: { billId: string; reason: string }[] }> {
  return financeAction<{ selected: string[]; skipped: { billId: string; reason: string }[] }>('SELECT_BILLS_FOR_PAYMENT', input)
}

/** Take bills back off the pay run. */
export async function unselectBills(input: { billIds: string[] }): Promise<{ unselected: string[]; skipped: { billId: string; reason: string }[] }> {
  return financeAction<{ unselected: string[]; skipped: { billId: string; reason: string }[] }>('UNSELECT_BILLS', input)
}

/**
 * What a posted AP row leaves behind: the ApPayment itself and every bill it moved.
 *
 * `duplicate` is true when the `clientRequestId` had already posted — a double click or a
 * retried request returns the original row rather than paying the carrier twice.
 */
export interface ApPostedRow {
  payment: ApPaymentRecord
  bills: CarrierBillRecord[]
  duplicate: boolean
}

export async function recordApPayment(input: {
  carrierId: string
  paidAt: string
  method: ApPaymentMethod
  reference?: string
  amountCents: number
  applications: ApPaymentApplication[]
  creditApplications: CreditApplication[]
  note?: string
  clientRequestId: string
  /** The payment already went out outside the app: record it without e-mailing a remittance. */
  suppressRemittance?: boolean
}): Promise<ApPostedRow> {
  return financeAction<ApPostedRow>('RECORD_AP_PAYMENT', input)
}

/**
 * Pay the full balance of bills from several carriers that share one pay-to: one payment per carrier, one remittance
 * e-mail to the pay-to. The server refuses a selection whose pay-to (or remit address) differs.
 */
export interface ApPostedGroup {
  payments: ApPaymentRecord[]
  bills: CarrierBillRecord[]
  duplicate: boolean
  remittance: { status: string; to: string[] }
}

export async function recordApPaymentGroup(input: {
  billIds: string[]
  paidAt: string
  method: ApPaymentMethod
  reference?: string
  note?: string
  clientRequestId: string
  suppressRemittance?: boolean
}): Promise<ApPostedGroup> {
  return financeAction<ApPostedGroup>('RECORD_AP_PAYMENT_GROUP', input)
}

/** Money the carrier owes us back — a TONU adjustment, a claim — held against them. */
export async function createApCredit(input: {
  carrierId: string
  memoDate: string
  reference?: string
  amountCents: number
  reason: string
  loadCarrierId?: string
  clientRequestId: string
}): Promise<ApPostedRow> {
  return financeAction<ApPostedRow>('CREATE_AP_CREDIT', input)
}

/** Nothing deletes a posted row; a mistake gets a REVERSAL that restores the balances. */
export async function reverseApPayment(input: { paymentId: string; reason: string }): Promise<ApPostedRow> {
  return financeAction<ApPostedRow>('REVERSE_AP_PAYMENT', input)
}

/**
 * What one remittance e-mail did — or did not do.
 *
 * SES is denied outside production, so `emailStatus` comes back NOT_SENT with the reason
 * in `emailError` and the signed `downloads` to hand over by other means. The UI must say
 * exactly that; a notice row is written either way.
 */
export interface RemittanceEmailResult {
  payment: ApPaymentRecord
  notice: ShipmentNoticeRecord
  emailStatus: 'SENT' | 'NOT_SENT' | 'COPY'
  emailError: string | null
  subject: string
  body: string
  to: string[]
  cc: string[]
  downloads: { name: string; url: string }[]
}

export async function sendRemittance(input: {
  paymentId: string
  to?: string[]
  cc?: string[]
  message?: string
  via?: 'EMAIL' | 'COPY'
}): Promise<RemittanceEmailResult> {
  return financeAction<RemittanceEmailResult>('SEND_REMITTANCE', input)
}

/** Save the e-mail a payee's remittance goes to, filed under the pay-to name the bill is paid to (a factor or the payee). */
export async function setPayeeRemitEmail(input: { billId?: string; carrierId?: string; email: string }): Promise<{ paymentMethodId: string; carrierId: string; email: string; factorName?: string; payeeName?: string }> {
  return financeAction<{ paymentMethodId: string; carrierId: string; email: string; factorName?: string; payeeName?: string }>('SET_REMIT_EMAIL', input)
}

/**
 * Every pay-to's one remittance e-mail (a factoring company's or a direct payee's), keyed by normalized name.
 * A deploy that predates the field answers with an empty map, so the columns simply fall back to each
 * carrier's own copy.
 */
export async function getFactorRemitEmails(): Promise<FactorRemitMap> {
  try {
    const r = await client.graphql({
      query: 'query GetFactorRemitEmails { getTmsSettings(id: "default") { factorRemitEmails } }',
    }) as { data: { getTmsSettings: { factorRemitEmails?: unknown } | null } }
    return parseFactorRemitMap(r.data.getTmsSettings?.factorRemitEmails)
  } catch (err) {
    console.warn('[factorRemit] could not read factor e-mails', err)
    return {}
  }
}

/** The Calendar's Capacity board (trucks to fill): read straight from the one settings field, newest state on every call. */
export async function getCapacityBoard(): Promise<CapacityBoard> {
  const r = await client.graphql({
    query: 'query GetCapacityBoard { getTmsSettings(id: "default") { capacityBoard } }',
  }) as { data: { getTmsSettings: { capacityBoard?: unknown } | null } }
  return parseCapacityBoard(r.data.getTmsSettings?.capacityBoard)
}

/** One change to the Capacity board (save, move, cover, reopen, delete, restore, or the list of states we do not travel to); the answer is the whole board and the changed card. */
export async function capacityBoardOp(op: CapacityOp): Promise<{ board: CapacityBoard; card: CapacityCard | null }> {
  const r = await directoryAction<{ cards: CapacityCard[]; noGoStates?: string[]; card: CapacityCard | null }>('CAPACITY_BOARD', op)
  return { board: parseCapacityBoard({ cards: r.cards, noGoStates: r.noGoStates }), card: r.card }
}

/** Set (or clear, with '') a pay-to's remittance e-mail (a factor's or a direct payee's). One address serves every carrier paid to that name. */
export async function setFactorRemitEmail(input: { factorName?: string; payeeName?: string; email: string }): Promise<{ factorKey: string; factorName: string; email: string | null }> {
  return financeAction<{ factorKey: string; factorName: string; email: string | null }>('SET_FACTOR_REMIT_EMAIL', input)
}

/** A pay-to profile as the editor sends it: only the fields given change, '' (or an empty list) clears. */
export interface PayToProfileInput {
  payeeName: string
  name?: string
  email?: string
  aliases?: string[]
  remitAddress?: string
  paymentMethod?: string
}

/** Save a pay-to profile: name, other spellings, remit address, remit e-mail and payment method. */
export async function setPayToProfile(input: PayToProfileInput): Promise<{ key: string; name: string; profile: FactorRemitEntry | null }> {
  return financeAction<{ key: string; name: string; profile: FactorRemitEntry | null }>('SET_PAYTO_PROFILE', input)
}

/** Move one carrier to a different pay-to (its factor, or itself for direct pay). Bank details are not touched. */
export async function setCarrierPayTo(input: { carrierId: string; payToName: string }): Promise<{ carrierId: string; paymentMethodId: string; payTo: string; via: 'FACTOR' | 'DIRECT' }> {
  return financeAction<{ carrierId: string; paymentMethodId: string; payTo: string; via: 'FACTOR' | 'DIRECT' }>('SET_CARRIER_PAYTO', input)
}

/** Change who one unpaid bill pays: the carrier itself (pass its name) or a factor. `updateCarrier` (default true) moves the carrier's payment method too. */
export async function setBillPayTo(input: { billId: string; payToName: string; updateCarrier?: boolean }): Promise<{ bill: CarrierBillRecord }> {
  return financeAction<{ bill: CarrierBillRecord }>('SET_BILL_PAYTO', input)
}

export async function renderRemittancePdf(input: { paymentId: string }): Promise<{ payment: ApPaymentRecord }> {
  return financeAction<{ payment: ApPaymentRecord }>('RENDER_REMITTANCE_PDF', input)
}

/** "I sent this myself" — the note is required, because it is the only record of how. */
export async function markRemittanceSent(input: { paymentId: string; note: string }): Promise<{ payment: ApPaymentRecord }> {
  return financeAction<{ payment: ApPaymentRecord }>('MARK_REMITTANCE_SENT', input)
}

export async function saveApSettings(input: Partial<ApSettings>): Promise<{ settings: TmsSettings }> {
  return financeAction<{ settings: TmsSettings }>('SAVE_AP_SETTINGS', input)
}

// ── Chase ACH file (AP Selected tab). Owner/ADMIN only, server-side. ──

export interface ChaseAchSettingsInput {
  companyName: string
  companyId: string
  odfiRouting: string
  secCode: 'CCD' | 'PPD'
  entryDescription: string
}
export async function saveChaseAchSettings(input: ChaseAchSettingsInput): Promise<{ chaseAch: ChaseAchSettingsInput }> {
  return financeAction<{ chaseAch: ChaseAchSettingsInput }>('SAVE_CHASE_ACH_SETTINGS', input)
}

/** One bill's line in the preview. Last four only: a full number never reaches a browser. */
export interface ChaseAchPreviewRow {
  billId: string
  status: 'READY' | 'BLOCKED' | 'SKIPPED'
  reason?: string
  warnings?: string[]
  pro: string
  payeeName: string
  payeeKind: 'CARRIER' | 'FACTOR'
  method: string
  last4: string | null
  amountCents: number
  alreadyExportedAt: string | null
}
export interface ChaseAchPreview {
  settingsReady: boolean
  settingsProblem: string | null
  effectiveDate: string
  effectiveDateProblem: string | null
  rows: ChaseAchPreviewRow[]
  readyCount: number
  readyTotalCents: number
  blockedCount: number
  skippedCount: number
  alreadyExportedCount: number
}
export async function previewChaseAch(input: { billIds: string[]; effectiveDate?: string }): Promise<ChaseAchPreview> {
  return financeAction<ChaseAchPreview>('PREVIEW_CHASE_ACH', input)
}
/** NACHA is the fixed-width .ach file; CSV is Chase's spreadsheet template for the same payments. */
export type ChaseAchFormat = 'NACHA' | 'CSV'
export interface ChaseAchExport {
  exportId: string
  format?: ChaseAchFormat
  fileName: string
  fileText: string
  entryCount: number
  totalCents: number
  effectiveDate: string
  exportedBillIds: string[]
  notExported: { billId: string; reason: string }[]
}
export async function exportChaseAch(input: { billIds: string[]; effectiveDate?: string; includeAlreadyExported?: boolean; format?: ChaseAchFormat }): Promise<ChaseAchExport> {
  return financeAction<ChaseAchExport>('EXPORT_CHASE_ACH', input)
}
export async function clearChaseAchMark(input: { billIds: string[] }): Promise<{ cleared: string[] }> {
  return financeAction<{ cleared: string[] }>('CLEAR_CHASE_ACH_MARK', input)
}

/**
 * Edit the carrier side of a shipment's charges — the AP twin of the customer-side save,
 * and a shipment write rather than a finance one: it moves LoadCharge rows and the cached
 * cost. Refused once the assignment's charges are finalized, which recording a bill does.
 */
export async function updateCarrierCharges(input: {
  loadCarrierId: string
  expectedVersion: number
  charges: LoadChargeInput[]
  /** Required once the shipment has a customer invoice (REASON_REQUIRED otherwise); written to the post-invoice audit entry. */
  changeReason?: string
  /** Why the carrier's bill total moved, for the shipment's own audit entry; only read when a bill in review is re-priced. */
  amountReason?: string
}): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('UPDATE_CARRIER_CHARGES', input)
}

// ── Quotes, carrier offers & lane history (Step H) ───────────────────────────
//
// Sell-side quotes and buy-side carrier offers are one model with two sides, and every
// write is an action on `tmsShipmentActions` — the same Lambda that owns conversion and
// booking, so a quote becoming a shipment and an offer booking a carrier stay inside one
// transaction. The reads come straight off the Quote and LaneRateSample indexes.
//
// Both models arrive with step H's deploy; until it lands AppSync has no such query at
// all, so the reads degrade to "no quotes" rather than failing the page — the bargain
// the AR and AP models strike above.

export type {
  QuoteRecord, QuoteSide, QuoteStatus, QuoteEvent, QuoteLostReason, QuoteResponseKind,
  QuoteSettings, QuotePublicView, LaneRateSampleRecord, LaneStats, LaneStatsFilters,
} from '@/types/tms'

const QUOTE_FIELDS = `
  id side status groupId quoteDate quoteMonth
  customerId customerName contactName contactEmail customerRepId
  carrierId carrierName carrierMc carrierEmail
  shipmentId shipmentNumber orderId loadId loadNumber divisionKey
  mode rateType equipmentType equipmentLengthFt stops laneKey laneKey3
  pickupAppt deliveryAppt commodity weightLbs miles references lines
  amountCents customerRateCents targetBuyCents topSpendCents marginBps
  bookNowRateCents counterCents counterBy rounds expiresAt
  linkToken linkVersion requestCount
  sentAt sentTo sendCount lastSendStatus
  respondedAt response responderName responderEmail responderIp acceptedVia
  lostReason lostNote wonAt closedAt duplicatedFromId pricingWarnings quoteOpen
  customerMessage internalNotes events
  createdBy updatedBy version createdAt updatedAt
`
// `pricingWarnings` is a String list, not a json column: it needs no unwrapping.
const QUOTE_JSON_FIELDS: (keyof QuoteRecord)[] = ['stops', 'references', 'lines', 'events']

// LaneRateSample has no `a.json()` columns at all — every field is a scalar — so there
// is no JSON list beside this one.
const LANE_SAMPLE_FIELDS = `
  id laneKey laneKey3 date loadId shipmentId shipmentNumber orderId
  customerId customerName carrierId carrierName assignmentKind divisionKey
  mode rateType equipmentType miles
  customerRateCents revenueCents carrierRateCents costCents profitCents marginBps
  loadStatus excluded source sampledAt version createdAt updatedAt
`

// Quote and LaneRateSample both arrive with step H's deploy, and until then the error
// names the *query*, not a field, so the field-level self-heal cannot see it. Degrade to
// an empty board rather than throwing on every quote read.
//
// Both wordings are matched because AppSync and graphql-js disagree: AppSync answers a
// query it has never heard of with `Validation error of type FieldUndefined: Field
// 'getQuote' in type 'Query' is undefined`, graphql-js with `Cannot query field
// "getQuote"`. Either way the name is quoted, and the quote may have been escaped by
// the `JSON.stringify` inside `safeStringify` — hence the backslash in the class. The
// delimiters are what keep "Not Authorized to access getQuote" out: a permission
// refusal is a real error and must still reach the caller.
let quoteModelsAvailable = modelAvailable('Quote')
const isMissingQuoteModel = (err: unknown) =>
  /[\\'"](get|list)(Quote|LaneRateSample)\w*[\\'"]|Unknown type [\\'"]+(Quote|LaneRateSample)/i
    .test(safeStringify(err))

/** False once a read proved the backend predates the quote models. */
export const quoteModelsDeployed = () => quoteModelsAvailable

function forgetQuoteModels(err: unknown): void {
  if (!isMissingQuoteModel(err)) throw err
  console.warn('[apiClient] backend has no quote models yet — reading no quotes until deploy')
  quoteModelsAvailable = false
}

// ── Quote reads ──────────────────────────────────────────────────────────────

/** One quote by its number — the id *is* the number, so the detail page is a GetItem. */
export async function getQuote(id: string): Promise<QuoteRecord | null> {
  if (!quoteModelsAvailable) return null
  try {
    const r = await client.graphql({
      query: `query GetQuote($id: ID!) { getQuote(id: $id) { ${QUOTE_FIELDS} } }`,
      variables: { id },
    }) as { data: { getQuote: QuoteRecord | null } }
    return r.data.getQuote ? parseArJson(r.data.getQuote, QUOTE_JSON_FIELDS) : null
  } catch (err) {
    forgetQuoteModels(err)
    return null
  }
}

/** One customer's quotes, newest first — the customer profile's Quotes tab. */
export async function listQuotesByCustomer(customerId: string): Promise<QuoteRecord[]> {
  if (!quoteModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<QuoteRecord>({
      name: 'listQuoteByCustomerIdAndQuoteDate',
      decls: '$customerId: String!',
      args: 'customerId: $customerId',
      variables: { customerId },
      fields: QUOTE_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((q) => parseArJson(q, QUOTE_JSON_FIELDS))
  } catch (err) {
    forgetQuoteModels(err)
    return []
  }
}

/**
 * Every offer ever made on one leg, newest first — open and closed both, because the
 * card shows the round that booked beside the ones that did not.
 */
export async function listOffersByLoad(loadId: string): Promise<QuoteRecord[]> {
  if (!quoteModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<QuoteRecord>({
      name: 'listQuoteByLoadIdAndQuoteDate',
      decls: '$loadId: String!',
      args: 'loadId: $loadId',
      variables: { loadId },
      fields: QUOTE_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((q) => parseArJson(q, QUOTE_JSON_FIELDS))
  } catch (err) {
    forgetQuoteModels(err)
    return []
  }
}

/**
 * The whole open board — both sides — soonest to expire first.
 *
 * `quoteOpen` is the sparse marker 'OPEN', carried from DRAFT through RECEIVED_COUNTER
 * and REMOVEd the moment a quote closes, so this reads exactly what is still live
 * however many quotes have ever been priced. The sweep and the badge are this one query.
 */
export async function listOpenQuotes(): Promise<QuoteRecord[]> {
  if (!quoteModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<QuoteRecord>({
      name: 'listQuoteByQuoteOpenAndExpiresAt',
      decls: '$quoteOpen: String!',
      args: 'quoteOpen: $quoteOpen',
      variables: { quoteOpen: 'OPEN' },
      fields: QUOTE_FIELDS,
      limit: 500,
      sortDirection: 'ASC',
    })
    return rows.map((q) => parseArJson(q, QUOTE_JSON_FIELDS))
  } catch (err) {
    forgetQuoteModels(err)
    return []
  }
}

/**
 * Every quote ever priced, both sides. The shipments board needs it to know which
 * shipments were sold off a quote (the Sales department view), and the Brokerage
 * dashboard counts quotes by customer; neither can ride an index, because both ask
 * about the whole book rather than one customer, lane or month.
 */
export async function listQuotes(): Promise<QuoteRecord[]> {
  if (!quoteModelsAvailable) return []
  return cachedDirectory('quotes', async () => {
    try {
      const rows = await listAll<QuoteRecord>('listQuotes', QUOTE_FIELDS, 2000)
      return rows.map((q) => parseArJson(q, QUOTE_JSON_FIELDS))
    } catch (err) {
      forgetQuoteModels(err)
      return []
    }
  })
}

/** Everything quoted in one 'YYYY-MM', newest first — the Won / Lost tab's window. */
export async function listQuotesByMonth(month: string): Promise<QuoteRecord[]> {
  if (!quoteModelsAvailable) return []
  try {
    const rows = await listTrackingIndex<QuoteRecord>({
      name: 'listQuoteByQuoteMonthAndQuoteDate',
      decls: '$quoteMonth: String!',
      args: 'quoteMonth: $quoteMonth',
      variables: { quoteMonth: month },
      fields: QUOTE_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((q) => parseArJson(q, QUOTE_JSON_FIELDS))
  } catch (err) {
    forgetQuoteModels(err)
    return []
  }
}

/**
 * One lane's delivered history, newest first. `fromDate` is a 'YYYY-MM-DD' floor on the
 * sort key, so a 90-day window is 90 days of rows off the wire rather than the lane's
 * whole life filtered in the browser.
 */
export async function listLaneSamples(laneKey: string, fromDate?: string): Promise<LaneRateSampleRecord[]> {
  if (!modelAvailable('LaneRateSample')) return []
  if (!quoteModelsAvailable || !laneKey) return []
  try {
    return await listTrackingIndex<LaneRateSampleRecord>({
      name: 'listLaneRateSampleByLaneKeyAndDate',
      decls: fromDate ? '$laneKey: String!, $from: String!' : '$laneKey: String!',
      args: fromDate ? 'laneKey: $laneKey, date: { ge: $from }' : 'laneKey: $laneKey',
      variables: fromDate ? { laneKey, from: fromDate } : { laneKey },
      fields: LANE_SAMPLE_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
  } catch (err) {
    forgetQuoteModels(err)
    return []
  }
}

/** The ZIP3 neighbourhood's history — what the panel falls back to on a cold lane. */
export async function listLaneSamplesByZip3(laneKey3: string, fromDate?: string): Promise<LaneRateSampleRecord[]> {
  if (!modelAvailable('LaneRateSample')) return []
  if (!quoteModelsAvailable || !laneKey3) return []
  try {
    return await listTrackingIndex<LaneRateSampleRecord>({
      name: 'listLaneRateSampleByLaneKey3AndDate',
      decls: fromDate ? '$laneKey3: String!, $from: String!' : '$laneKey3: String!',
      args: fromDate ? 'laneKey3: $laneKey3, date: { ge: $from }' : 'laneKey3: $laneKey3',
      variables: fromDate ? { laneKey3, from: fromDate } : { laneKey3 },
      fields: LANE_SAMPLE_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
  } catch (err) {
    forgetQuoteModels(err)
    return []
  }
}

// ── Quote writes (tmsShipmentActions) ────────────────────────────────────────
//
// Every one answers with the quote row it wrote, so a caller swaps the record it is
// showing rather than re-reading it. `expectedVersion` is the CAS token: the row as the
// caller last saw it, refused server-side when somebody else has moved it since.

/** What a send-shaped action did — or did not do. */
export interface QuoteSendResult {
  quote: QuoteRecord
  /** The public link, present even when SES refused: on dev it is the only delivery. */
  link: string | null
  sent: boolean
  subject: string
  body: string
}

export interface SaveQuoteInput {
  /** Step AB: links the quote to its spot request; the server refuses a change once set. */
  spotRequestId?: string | null
  /** Absent on create: the number is minted server-side from the settings counter. */
  quoteId?: string
  expectedVersion?: number
  side?: QuoteSide
  /** An inbound request nobody has priced yet starts REQUESTED rather than DRAFT. */
  intake?: boolean
  customerId?: string | null
  customerName?: string | null
  contactName?: string | null
  contactEmail?: string | null
  customerRepId?: string | null
  divisionKey?: string | null
  stops?: Stop[]
  pickupAppt?: string | null
  deliveryAppt?: string | null
  mode?: ShipmentMode | null
  rateType?: RateType | null
  equipmentType?: string | null
  equipmentLengthFt?: number | null
  commodity?: string | null
  weightLbs?: number | null
  miles?: number | null
  references?: OrderReference[]
  lines?: LoadChargeInput[]
  targetBuyCents?: number | null
  topSpendCents?: number | null
  customerMessage?: string | null
  internalNotes?: string | null
  /** The WorkflowRun a person applied to raise this quote; the server stores it once. */
  workflowRunId?: string
}

/** The saved row and what pricing made of it — the totals plus every warning raised. */
export async function saveQuote(input: SaveQuoteInput): Promise<{ quote: QuoteRecord; pricing: QuotePricingResult }> {
  return shipmentAction<{ quote: QuoteRecord; pricing: QuotePricingResult }>('SAVE_QUOTE', input)
}

export interface SendQuoteInput {
  quoteId: string
  expectedVersion?: number
  /** Omitted: the server addresses the quote's own contact. */
  to?: string[]
  cc?: string[]
  message?: string
  /** COPY mints the link and writes the thread without asking SES to send anything. */
  via?: 'EMAIL' | 'COPY'
  /** The `key` of every pricing warning the sender ticked off. Blocks cannot be ticked. */
  acknowledgeWarnings?: string[]
}
export async function sendQuote(input: SendQuoteInput): Promise<QuoteSendResult> {
  return shipmentAction<QuoteSendResult>('SEND_QUOTE', input)
}

export interface CounterQuoteInput {
  quoteId: string
  expectedVersion?: number
  /** Either the re-priced lines, or one number for `absorbCounter` to spread over them. */
  lines?: LoadChargeInput[]
  amountCents?: number
  message?: string
  to?: string[]
  cc?: string[]
  via?: 'EMAIL' | 'COPY'
  acknowledgeWarnings?: string[]
}
export async function counterQuote(input: CounterQuoteInput): Promise<QuoteSendResult> {
  return shipmentAction<QuoteSendResult>('COUNTER_QUOTE', input)
}

/** Take their number as ours: the lines absorb the counter and the quote becomes ours to convert. */
export async function acceptCounter(input: { quoteId: string; expectedVersion?: number }): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('ACCEPT_COUNTER', input)
}

export async function markQuoteLost(input: {
  quoteId: string
  expectedVersion?: number
  reason: QuoteLostReason
  note?: string
}): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('MARK_QUOTE_LOST', input)
}

/** The rep's own word that the customer took a quote (no shipment yet; converting a quote is WON by itself). */
export async function markQuoteWon(input: {
  quoteId: string
  expectedVersion?: number
  note?: string
}): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('MARK_QUOTE_WON', input)
}

/** Back onto the board at QUOTED — without a link, which a lost round has already spent. */
export async function restoreQuote(input: { quoteId: string; expectedVersion?: number }): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('RESTORE_QUOTE', input)
}

export async function cancelQuote(input: {
  quoteId: string
  expectedVersion?: number
  reason?: string
}): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('CANCEL_QUOTE', input)
}

/** The buy side's "no truck": the carrier is out of this round, the load is not. */
export async function passQuote(input: {
  quoteId: string
  expectedVersion?: number
  note?: string
}): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('PASS_QUOTE', input)
}

/**
 * Close every open quote past its expiry. Idempotent and conditioned server-side, so the
 * board may fire it on every mount without racing another desk doing the same.
 */
export async function sweepExpiredQuotes(): Promise<{ expired: number }> {
  return shipmentAction<{ expired: number }>('SWEEP_EXPIRED_QUOTES', {})
}

/**
 * Copy one quote into `count` drafts — the multi-truck ask, priced once.
 *
 * `exposure` is what those drafts would add to the customer's open book against their
 * credit limit: a warning on the dialog, and a block at conversion, never here.
 */
export interface DuplicateQuotesResult {
  quotes: QuoteRecord[]
  exposure: { projectedCents: number; creditLimitCents: number | null; overLimit: boolean }
}
export async function duplicateQuotes(input: {
  quoteId: string
  count: number
  /** One pickup appointment per copy, when the trucks are not all the same day. */
  pickupAppts?: (string | null)[]
}): Promise<DuplicateQuotesResult> {
  return shipmentAction<DuplicateQuotesResult>('DUPLICATE_QUOTE', input)
}

/** The won quote and the shipment it just became, in one transaction. */
export async function convertQuote(input: {
  quoteId: string
  expectedVersion?: number
  acceptedVia?: QuoteAcceptedVia
  divisionKey?: string | null
  customerRepId?: string | null
}): Promise<{ quote: QuoteRecord; bundle: ShipmentBundle }> {
  return shipmentAction<{ quote: QuoteRecord; bundle: ShipmentBundle }>('CONVERT_QUOTE', input)
}

/** The only way back out of WON: the shipment is undone and its quote is open again. */
export async function revertToQuote(input: {
  /** The shipment being undone, or the quote it came from — either names the pair. */
  shipmentId?: string
  quoteId?: string
  reason: string
}): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('REVERT_TO_QUOTE', input)
}

// ── Carrier offers (buy side) ────────────────────────────────────────────────

/** One REQUESTED offer per carrier, and what each send did. */
export interface RequestOffersResult {
  offers: QuoteRecord[]
  sends: { quoteId: string; link: string | null; sent: boolean; subject: string; body: string; to: string[] }[]
}
export async function requestOffers(input: {
  shipmentId?: string
  loadId: string
  carrierIds: string[]
  message?: string
  /** The number a carrier may accept outright on the link, when settings allow it. */
  bookNowRateCents?: number | null
  via?: 'EMAIL' | 'COPY'
  /** Overrides `offerExpiryHours`; still capped at the first pickup appointment. */
  expiryHours?: number
}): Promise<RequestOffersResult> {
  return shipmentAction<RequestOffersResult>('REQUEST_OFFERS', input)
}

/** A number that came in by phone: the offer row a carrier never clicked a link to make. */
export async function logOffer(input: {
  shipmentId?: string
  loadId: string
  carrierId: string
  amountCents: number
  note?: string
  contactName?: string | null
  carrierEmail?: string | null
}): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('LOG_OFFER', input)
}

export async function counterOffer(input: {
  quoteId: string
  expectedVersion?: number
  amountCents: number
  message?: string
  via?: 'EMAIL' | 'COPY'
}): Promise<QuoteSendResult> {
  return shipmentAction<QuoteSendResult>('COUNTER_OFFER', input)
}

export async function rejectOffer(input: {
  quoteId: string
  expectedVersion?: number
  reason?: QuoteLostReason
  note?: string
}): Promise<{ quote: QuoteRecord }> {
  return shipmentAction<{ quote: QuoteRecord }>('REJECT_OFFER', input)
}

/**
 * Book the carrier at their number. Everything `BOOK_CARRIER` demands is demanded here
 * too — the same gate, the same refusals verbatim — and the offer's group closes in the
 * booking transaction, so answering an offer can never leave a load double-covered.
 */
export type AcceptOfferInput = Omit<BookCarrierInput, 'carrierId' | 'carrierRateCents'> & {
  quoteId: string
  expectedVersion?: number
  /** Omitted: the carrier is booked at the offer's own `amountCents`. */
  carrierRateCents?: number
}
export async function acceptOffer(input: AcceptOfferInput): Promise<{ quote: QuoteRecord; bundle: ShipmentBundle }> {
  return shipmentAction<{ quote: QuoteRecord; bundle: ShipmentBundle }>('ACCEPT_OFFER', input)
}

/** ADMIN only. Templates must carry `{link}` and the number format `{n}`; the server checks. */
export async function saveQuoteSettings(input: Partial<QuoteSettings> & { expectedUpdatedAt?: string }): Promise<{ settings: TmsSettings }> {
  return shipmentAction<{ settings: TmsSettings }>('SAVE_QUOTE_SETTINGS', input)
}

// ── Step P — postings, build gate, carrier offers ────────────────────────────────────────
//
// Every write below is an action on a Lambda that already owns the records it
// touches: postings, the build gate, carrier offers and the market
// rate go to `tmsShipmentActions`, which owns Shipment/Order/Load/Quote; the
// shipment thread, the check-call agent and the POD review go to
// `tmsTrackingActions`, which is the only Lambda wired to Twilio and SES for a
// shipment. Nothing here writes a record from the browser.

export type {
  ShipmentPostingRecord, ShipmentMessageRecord, ShipmentBuildState,
  PostingStatus, ShipmentMessageChannel, ShipmentMessageKind, ShipmentMessageParty,
  ShipmentMessageStatus, CheckCallPlan, CheckCallChannel, CheckCallMilestone, RateViewAnswer,
} from '@/types/tms'
import type {
  ShipmentPostingRecord, ShipmentMessageRecord, CheckCallPlan, RateViewAnswer, TrackingAutomationSettings,
} from '@/types/tms'

const POSTING_FIELDS = `
  id shipmentId loadId provider status mode boardPostingId message
  postedAt postedBy unpostedAt unpostedBy
  originCity originState destinationCity destinationState pickupAppt
  equipmentType lengthFt weightLbs rateCents contactEmail contactPhone note offerCount
  createdBy updatedBy version createdAt updatedAt
`

const SHIPMENT_MESSAGE_FIELDS = `
  id shipmentId threadKey loadId loadCarrierId direction channel kind party
  to from cc subject body status error messageId inReplyTo providerRef
  attachments documentIds trackingLinkId workflowRunId authorKind authorName at createdBy createdAt updatedAt
`

/** Every board this shipment is, or was, posted to — newest first. */
export async function listShipmentPostings(shipmentId: string): Promise<ShipmentPostingRecord[]> {
  const rows = await listAllByIndex<ShipmentPostingRecord>(
    'listShipmentPostingByShipmentId', { shipmentId }, POSTING_FIELDS, 200,
  )
  return rows.sort((a, b) => String(b.postedAt ?? '').localeCompare(String(a.postedAt ?? '')))
}

/** Every live posting on the stack, for the Dispatch workstation's coverage column. */
export async function listActivePostings(): Promise<ShipmentPostingRecord[]> {
  return listAllByIndex<ShipmentPostingRecord>(
    'listShipmentPostingByStatusAndPostedAt', { status: 'POSTED' }, POSTING_FIELDS, 200,
  )
}

export interface PostLoadInput {
  shipmentId: string
  loadId?: string | null
  providers: string[]
  rateCents?: number | null
  note?: string | null
  contactEmail?: string | null
  contactPhone?: string | null
}

/** Post to one or more boards. Refused while the shipment is still Building. */
export async function postLoad(input: PostLoadInput): Promise<{ postings: ShipmentPostingRecord[] }> {
  return shipmentAction<{ postings: ShipmentPostingRecord[] }>('POST_LOAD', input)
}

export async function unpostLoad(input: { shipmentId: string; providers: string[] }): Promise<{ postings: ShipmentPostingRecord[] }> {
  return shipmentAction<{ postings: ShipmentPostingRecord[] }>('UNPOST_LOAD', input)
}

export interface PostQuoteLoadInput {
  /** Post a customer quote's lane; or, with no quote yet, a spot request's (then the lane fields are required). */
  quoteId?: string | null
  spotRequestId?: string | null
  providers?: string[]
  rateCents?: number | null
  note?: string | null
  originCity?: string | null
  originState?: string | null
  destinationCity?: string | null
  destinationState?: string | null
  equipmentType?: string | null
  pickupDate?: string | null
  weightLbs?: number | null
}

/** Step AE: Push to DAT from a quote / spot request — the same board posting as a shipment's, with no shipment. */
export async function postQuoteLoad(input: PostQuoteLoadInput): Promise<{ postings: ShipmentPostingRecord[] }> {
  return shipmentAction<{ postings: ShipmentPostingRecord[] }>('POST_QUOTE_LOAD', input)
}

export async function unpostQuoteLoad(input: { quoteId?: string | null; spotRequestId?: string | null; providers?: string[] }): Promise<{ postings: ShipmentPostingRecord[] }> {
  return shipmentAction<{ postings: ShipmentPostingRecord[] }>('UNPOST_QUOTE_LOAD', input)
}

export interface BuildGateResult {
  shipment: ShipmentRecord
  missingFields: string[]
  requiredFields: string[]
}

/** Recompute the Needs: list and flip BUILDING → BUILT when nothing is missing. */
export async function completeBuild(input: { shipmentId: string; expectedUpdatedAt?: string }): Promise<BuildGateResult> {
  return shipmentAction<BuildGateResult>('COMPLETE_BUILD', input)
}

/** What this shipment still needs, without writing anything. */
export async function checkBuildGate(shipmentId: string): Promise<BuildGateResult> {
  return shipmentAction<BuildGateResult>('CHECK_BUILD_GATE', { shipmentId })
}

export interface MarketRateResult {
  answer: RateViewAnswer
  targetBps: number
  floorBps: number
  suggestedSellCents: number
  belowFloor: boolean
  floorSellCents: number
  marginAtSuggested: number
}

/** Ask DAT (or the labelled stub) for this lane, and price it at the customer's margin. */
export async function priceFromMarket(input: {
  quoteId?: string | null
  shipmentId?: string | null
  customerId?: string | null
  originCity: string
  originState: string
  destinationCity: string
  destinationState: string
  equipmentType: string
  pickupDate?: string | null
  miles?: number | null
  mode?: string | null
  save?: boolean
  expectedUpdatedAt?: string
}): Promise<MarketRateResult & { quote?: QuoteRecord }> {
  return shipmentAction<MarketRateResult & { quote?: QuoteRecord }>('PRICE_FROM_MARKET', input)
}

/**
 * Step AE. The Rate-intelligence panel's two history sections for one lane: what we ran it for
 * (LaneRateSample, incl. the imported Aljex history) and what we quoted it for (Quote outcomes), last
 * 24 months, computed server-side from indexed reads.
 */
export async function getLaneIntelligence(input: {
  originCity?: string | null
  originState?: string | null
  originZip?: string | null
  destinationCity?: string | null
  destinationState?: string | null
  destinationZip?: string | null
  equipmentType?: string | null
  /** The quote the panel sits on: it is not its own history. */
  excludeQuoteId?: string | null
  /** BROKERAGE or IVAN: only runs on the same side of the business as the load being priced. */
  laneClass?: 'BROKERAGE' | 'IVAN' | null
}): Promise<LaneIntelligence> {
  return shipmentAction<LaneIntelligence>('LANE_INTELLIGENCE', input)
}

/** Log a carrier's answer to a posting as a BUY-side offer on the shipment. */
export async function recordCarrierOffer(input: {
  shipmentId: string
  carrierName: string
  carrierMc?: string | null
  carrierEmail?: string | null
  contactName?: string | null
  contactPhone?: string | null
  amountCents: number
  equipmentType?: string | null
  availableAt?: string | null
  source: 'EMAIL' | 'PHONE' | 'BOARD' | 'MANUAL'
  postingId?: string | null
  messageRef?: string | null
  notes?: string | null
}): Promise<{ quote: QuoteRecord; carrierId: string | null; vetting: CarrierOfferVetting }> {
  return shipmentAction<{ quote: QuoteRecord; carrierId: string | null; vetting: CarrierOfferVetting }>(
    'RECORD_CARRIER_OFFER', input,
  )
}

export interface CarrierOfferVetting {
  known: boolean
  bookable: boolean
  /** Why the carrier cannot be booked right now, in the gate's own words. */
  blockers: string[]
  warnings: string[]
  status: string | null
  mcpStatus: string | null
}

/** Step AL3: the carrier's directory risk, resolved server-side (nulls/false when the carrier is not in the directory). */
export interface CarrierOfferRisk { mcpRiskScore: number | null; mcpStatus: string | null; packetComplete: boolean }
export type CarrierOfferRow = QuoteRecord & { vetting: CarrierOfferVetting; carrierRisk?: CarrierOfferRisk }

/** The offers on a shipment, with each carrier's standing resolved. */
export async function listCarrierOffers(shipmentId: string): Promise<{ offers: CarrierOfferRow[] }> {
  return shipmentAction<{ offers: CarrierOfferRow[] }>(
    'LIST_CARRIER_OFFERS', { shipmentId },
  )
}

/** MyCarrierPackets setup packet for an unknown or unvetted carrier (Step J adapter). */
export async function sendSetupPacket(input: {
  shipmentId: string
  quoteId: string
  email: string
}): Promise<{ sent: boolean; mode: 'STUB' | 'LIVE'; message: string }> {
  return shipmentAction<{ sent: boolean; mode: 'STUB' | 'LIVE'; message: string }>('SEND_SETUP_PACKET', input)
}

/** MyCarrierPackets setup packet sent directly from a carrier profile (Step N2). */
export async function sendCarrierSetupPacket(input: {
  carrierId: string
  email: string
}): Promise<{ sent: boolean; mode: 'STUB' | 'LIVE'; message: string }> {
  return shipmentAction<{ sent: boolean; mode: 'STUB' | 'LIVE'; message: string }>('SEND_CARRIER_SETUP_PACKET', input)
}

// ── The shipment thread, the tracking agent and the POD (tmsTrackingActions) ──

export async function listShipmentMessages(shipmentId: string): Promise<ShipmentMessageRecord[]> {
  const rows = await listAllByIndex<ShipmentMessageRecord>(
    'listShipmentMessageByShipmentIdAndAt', { shipmentId }, SHIPMENT_MESSAGE_FIELDS, 200,
  )
  return rows
    .map((row) => ({ ...row, attachments: messageAttachments(row.attachments) }))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
}

export async function sendShipmentMessage(input: {
  shipmentId: string
  channel: 'EMAIL' | 'SMS'
  documentIds?: string[]
  party?: 'DRIVER' | 'DISPATCHER'
  kind?: string
  loadCarrierId?: string | null
  to?: string | null
  subject?: string | null
  body: string
  inReplyTo?: string | null
  authorName?: string | null
}): Promise<{ message: ShipmentMessageRecord }> {
  return trackingAction<{ message: ShipmentMessageRecord }>('SEND_SHIPMENT_MESSAGE', input)
}

/** Run the check-call plan for one shipment now, and say what it did. */
export async function runCheckCallPlan(input: { shipmentId: string }): Promise<{
  action: string
  reason: string
  messages: ShipmentMessageRecord[]
  nextDueAt: string | null
}> {
  return trackingAction<{ action: string; reason: string; messages: ShipmentMessageRecord[]; nextDueAt: string | null }>(
    'RUN_CHECK_CALL_PLAN', input,
  )
}

/** Save the cadence and channels for one load, overriding the customer's plan. Pass null to clear the override and fall back to inheritance. */
export async function saveLoadCheckCallPlan(input: {
  loadId: string
  plan: CheckCallPlan | null
  expectedUpdatedAt?: string
}): Promise<{ plan: CheckCallPlan | null }> {
  return trackingAction<{ plan: CheckCallPlan | null }>('SAVE_CHECK_CALL_PLAN', input)
}

export async function requestPod(input: { shipmentId: string }): Promise<{ messages: ShipmentMessageRecord[] }> {
  return trackingAction<{ messages: ShipmentMessageRecord[] }>('REQUEST_POD', input)
}

export interface AutomationRunResult {
  mode: 'AUTO' | 'MANUAL'
  checked: number; acted: number; deferred: number; escalated: number; skipped: number; errors: number
  pod: { checked: number; requested: number; skipped: number; deferred: number }
  trackingLinks?: { due: number; sent: number; off: number }
  reasons: string[]
}

export interface AutoTrackingPreviewRow {
  shipmentId: string
  shipmentNumber: string
  loadId: string
  loadCarrierId: string
  carrierName: string | null
  driverName: string | null
  /** Masked, e.g. (312) ***-**67. */
  phone: string
  pickupAppt: string | null
  decision: { kind: 'SEND' | 'WAIT' | 'SKIP'; sendAt: string | null; reason?: string }
}
/** Read-only: what the automatic tracking-link send would do for today's and tomorrow's pickups. Never sends. */
export async function previewAutoTrackingLinks(): Promise<AutoTrackingPreviewRow[]> {
  const out = await trackingAction<{ rows: AutoTrackingPreviewRow[] }>('PREVIEW_AUTO_TRACKING_LINKS', {})
  return out.rows ?? []
}
/** One sweep of the tracking automation: `AUTO` honours the policy switches, `MANUAL` (admin) ignores them. */
export async function runTrackingAutomation(input?: { mode?: 'AUTO' | 'MANUAL'; shipmentIds?: string[] }): Promise<AutomationRunResult> {
  return trackingAction<AutomationRunResult>('RUN_TRACKING_AUTOMATION', input ?? {})
}

/**
 * Save the automation policy and/or the org check-call plan in one write (owner/ADMIN; CAS on
 * `TmsSettings.updatedAt`). Omitted = keep, null = clear.
 */
export async function saveTrackingAutomation(input: {
  expectedUpdatedAt: string
  trackingAutomation?: TrackingAutomationSettings | null
  defaultCheckCallPlan?: CheckCallPlan | null
}): Promise<TmsSettings> {
  return trackingAction<TmsSettings>('SAVE_TRACKING_AUTOMATION', input)
}

export interface PodReviewOutcome {
  verdict: 'PASS' | 'FAIL'
  reasons: string[]
  attempt: number
  /** True when the app has now asked twice and handed it to a person. */
  flaggedForHuman: boolean
}

/** Review a POD already on the shipment: legibility, page count, signature and date. */
export async function reviewShipmentPod(input: {
  shipmentId: string
  documentId: string
}): Promise<PodReviewOutcome> {
  return trackingAction<PodReviewOutcome>('REVIEW_SHIPMENT_POD', input)
}

// ── Commissions (tmsFinanceActions, Step I) ──────────────────────────────────
//
// Same bargain as AR and AP: every write is an action on the one finance Lambda, which
// owns the transaction across Commission, CommissionPayPeriod and the invoice it was
// triggered by; the reads come straight off the Commission indexes. Nothing is computed,
// written or shown until `commissionsEnabled` is on.

export type {
  CommissionRecord, CommissionPayPeriodRecord, CommissionPayPeriodRepRow, CommissionSettings,
  CommissionStatus, CommissionKind, CommissionTrigger, CommissionPlan, CommissionPlanRole,
  CommissionRoleName, CommissionPaySchedule, ShipmentSettings,
} from '@/types/tms'

const COMMISSION_FIELDS = `
  id kind adjustsId orderId shipmentId shipmentNumber invoiceId invoiceNumber
  customerId customerName carrierId carrierName divisionKey teamKey
  repId repName managerId roleName planId planName
  rateType rateBps rateCents tierLabel splitBps basis basisCents
  revenueCents costCents profitCents marginBps
  amountCents overrideCents overrideBy overrideNote netCents
  basisNote needsReview costFinal status
  counterCents counterBy counterNote approvedAt approvedBy cancelledAt cancelReason
  trigger triggerAt commissionMonth payPeriodId paidAt paymentRef
  source computedAt events
  createdBy updatedBy version createdAt updatedAt
`
const COMMISSION_JSON_FIELDS: (keyof CommissionRecord)[] = ['events']

const PAY_PERIOD_FIELDS = `
  id periodStart periodEnd payDate status commissionCount totalCents byRep
  submittedAt submittedBy approvedAt approvedBy paidAt paidBy paymentRef note
  createdBy updatedBy version createdAt updatedAt
`
const PAY_PERIOD_JSON_FIELDS: (keyof CommissionPayPeriodRecord)[] = ['byRep']

// Commission and CommissionPayPeriod both arrive with step I's deploy, and until then
// the error names the *query*, not a field — the same blind spot the quote models have,
// answered the same way: one flag for both models, an empty board instead of a throw.
// The delimiters keep "Not Authorized to access listCommissions" out: a permission
// refusal is a real error and must still reach the caller.
let commissionModelsAvailable = modelsAvailable(['Commission', 'CommissionPayPeriod'])
const isMissingCommissionModel = (err: unknown) =>
  /[\\'"](get|list)Commission\w*[\\'"]|Unknown type [\\'"]+Commission/i.test(safeStringify(err))

/** False once a read proved the backend predates the commission models. */
export const commissionModelsDeployed = () => commissionModelsAvailable

function forgetCommissionModels(err: unknown): void {
  if (!isMissingCommissionModel(err)) throw err
  console.warn('[apiClient] backend has no commission models yet — reading no commissions until deploy')
  commissionModelsAvailable = false
}

// ── Commission reads ─────────────────────────────────────────────────────────
//
// The index query names below are Amplify's own derivations, which pluralise
// irregularly: each one is verified against the deployed schema before use (the lead
// confirms them post-deploy, the `66785d3` lesson).

/** One rep's rows, newest first — the Mine tab. `month` is a 'YYYY-MM' window. */
export async function listCommissionsByRep(repId: string, month?: string): Promise<CommissionRecord[]> {
  if (!commissionModelsAvailable || !repId) return []
  try {
    const rows = await listTrackingIndex<CommissionRecord>({
      name: 'listCommissionByRepIdAndCommissionMonth',
      decls: month ? '$repId: String!, $month: String!' : '$repId: String!',
      args: month ? 'repId: $repId, commissionMonth: { eq: $month }' : 'repId: $repId',
      variables: month ? { repId, month } : { repId },
      fields: COMMISSION_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((c) => unwrapJsonFields(c, COMMISSION_JSON_FIELDS))
  } catch (err) {
    forgetCommissionModels(err)
    return []
  }
}

/** Everything one invoice earned — the Commission card on the invoice detail. */
export async function listCommissionsByInvoice(invoiceId: string): Promise<CommissionRecord[]> {
  if (!commissionModelsAvailable || !invoiceId) return []
  try {
    const rows = await listTrackingIndex<CommissionRecord>({
      name: 'listCommissionByInvoiceId',
      decls: '$invoiceId: String!',
      args: 'invoiceId: $invoiceId',
      variables: { invoiceId },
      fields: COMMISSION_FIELDS,
      limit: 500,
    })
    return rows.map((c) => unwrapJsonFields(c, COMMISSION_JSON_FIELDS))
  } catch (err) {
    forgetCommissionModels(err)
    return []
  }
}

/** One 'YYYY-MM' across every rep, newest trigger first — the To approve and History tabs. */
export async function listCommissionsByMonth(month: string): Promise<CommissionRecord[]> {
  if (!commissionModelsAvailable || !month) return []
  try {
    const rows = await listTrackingIndex<CommissionRecord>({
      name: 'listCommissionByCommissionMonthAndTriggerAt',
      decls: '$month: String!',
      args: 'commissionMonth: $month',
      variables: { month },
      fields: COMMISSION_FIELDS,
      limit: 500,
      sortDirection: 'DESC',
    })
    return rows.map((c) => unwrapJsonFields(c, COMMISSION_JSON_FIELDS))
  } catch (err) {
    forgetCommissionModels(err)
    return []
  }
}

/** Every row a pay period gathered — what the statement and the per-rep totals read. */
export async function listCommissionsByPayPeriod(payPeriodId: string): Promise<CommissionRecord[]> {
  if (!commissionModelsAvailable || !payPeriodId) return []
  try {
    const rows = await listTrackingIndex<CommissionRecord>({
      name: 'listCommissionByPayPeriodId',
      decls: '$payPeriodId: String!',
      args: 'payPeriodId: $payPeriodId',
      variables: { payPeriodId },
      fields: COMMISSION_FIELDS,
      limit: 1000,
    })
    return rows.map((c) => unwrapJsonFields(c, COMMISSION_JSON_FIELDS))
  } catch (err) {
    forgetCommissionModels(err)
    return []
  }
}

export async function listPayPeriods(): Promise<CommissionPayPeriodRecord[]> {
  if (!commissionModelsAvailable) return []
  try {
    const rows = await listAll<CommissionPayPeriodRecord>('listCommissionPayPeriods', PAY_PERIOD_FIELDS, 500)
    return rows.map((p) => unwrapJsonFields(p, PAY_PERIOD_JSON_FIELDS))
  } catch (err) {
    forgetCommissionModels(err)
    return []
  }
}

// Step I's six reporting columns, and step R's division/tracking/POD facts. Both
// ride only on the month read — the lane panel does not need them — and step R's
// group has its own flag so a dashboard opened before the deploy still charts the
// money, just not the new series.
const LANE_SAMPLE_REPORT_FIELDS = 'sampleMonth customerRepId carrierRepId teamKey invoiceId invoiceMonth'
const LANE_SAMPLE_REV_FIELDS = [
  'revDivision', 'revSubdivision', 'salesRepId', 'deliveredAt', 'podReceivedAt',
  'trackingProvider', 'firstPingAt', 'datPostedAt', 'checkCallsDue', 'checkCallsMet',
]
let laneSamplesHaveRevTag = true

/**
 * Every delivered sample stamped with one 'YYYY-MM' — a report period is read month by
 * month off the `sampleMonth` index rather than the whole lane history filtered here.
 */
export async function listLaneSamplesByMonth(ym: string): Promise<LaneRateSampleRecord[]> {
  if (!modelAvailable('LaneRateSample')) return []
  if (!quoteModelsAvailable || !ym) return []
  for (;;) {
    try {
      return await listTrackingIndex<LaneRateSampleRecord>({
        name: 'listLaneRateSampleBySampleMonthAndDate',
        decls: '$sampleMonth: String!',
        args: 'sampleMonth: $sampleMonth',
        variables: { sampleMonth: ym },
        fields: [
          LANE_SAMPLE_FIELDS,
          LANE_SAMPLE_REPORT_FIELDS,
          laneSamplesHaveRevTag ? LANE_SAMPLE_REV_FIELDS.join(' ') : '',
        ].filter(Boolean).join(' '),
        limit: 1000,
        sortDirection: 'ASC',
      })
    } catch (err) {
      if (laneSamplesHaveRevTag && fieldNamed(LANE_SAMPLE_REV_FIELDS, err)) {
        console.warn('[apiClient] backend has no division facts on LaneRateSample yet — charting without them until deploy')
        laneSamplesHaveRevTag = false
        continue
      }
      forgetQuoteModels(err)
      return []
    }
  }
}

// ── Commission writes (tmsFinanceActions) ────────────────────────────────────

/** What one invoice's re-run did, row by row: the counters `RUN_COMMISSIONS` answers with. */
export interface CommissionRunReport {
  invoiceId: string
  puts: number
  updates: number
  adjustments: number
  cancels: number
  reversals: number
  untouched: number
  /** Set instead of the counters when the invoice was passed over, with the reason. */
  skipped?: string
}

/** Compute (or recompute) one invoice's rows, or re-run a whole 'YYYY-MM'. */
export async function runCommissions(input: { invoiceId?: string; month?: string }): Promise<{ reports: CommissionRunReport[] }> {
  return financeAction<{ reports: CommissionRunReport[] }>('RUN_COMMISSIONS', input)
}

/**
 * What the plans would pay on one order today — computed, never written. An order that
 * is not invoiced yet answers with no `rows` and a `note` saying so.
 */
export interface CommissionPreview {
  rows: CommissionRecord[]
  /** The rows already written for the order, to compare the preview against. */
  existing?: CommissionRecord[]
  enabled?: boolean
  note?: string
}
export async function previewCommissions(input: { orderId: string }): Promise<CommissionPreview> {
  return financeAction<CommissionPreview>('PREVIEW_COMMISSIONS', input)
}

/** Manager/admin: pay a different number than the plan said. `amountCents` is the net. */
export async function overrideCommission(input: { commissionId: string; amountCents: number; note: string }): Promise<{ commission: CommissionRecord }> {
  return financeAction<{ commission: CommissionRecord }>('OVERRIDE_COMMISSION', input)
}

export async function approveCommission(input: { commissionId: string }): Promise<{ commission: CommissionRecord }> {
  return financeAction<{ commission: CommissionRecord }>('APPROVE_COMMISSION', input)
}

/** The rep's own counter-offer; a manager accepts it with `acceptCommissionCounter`. */
export async function counterCommission(input: { commissionId: string; amountCents: number; note: string }): Promise<{ commission: CommissionRecord }> {
  return financeAction<{ commission: CommissionRecord }>('COUNTER_COMMISSION', input)
}

export async function acceptCommissionCounter(input: { commissionId: string }): Promise<{ commission: CommissionRecord }> {
  return financeAction<{ commission: CommissionRecord }>('ACCEPT_COMMISSION_COUNTER', input)
}

export async function cancelCommission(input: { commissionId: string; reason: string }): Promise<{ commission: CommissionRecord }> {
  return financeAction<{ commission: CommissionRecord }>('CANCEL_COMMISSION', input)
}

/** Open the next period. `periodStart` omitted: the schedule in settings picks it. */
export async function openPayPeriod(input: { periodStart?: string }): Promise<{ payPeriod: CommissionPayPeriodRecord }> {
  return financeAction<{ payPeriod: CommissionPayPeriodRecord }>('OPEN_PAY_PERIOD', input)
}

/** `claimed` is how many commission rows the period gathered as it closed. */
export async function submitPayPeriod(input: { payPeriodId: string }): Promise<{ payPeriod: CommissionPayPeriodRecord; claimed: number }> {
  return financeAction<{ payPeriod: CommissionPayPeriodRecord; claimed: number }>('SUBMIT_PAY_PERIOD', input)
}

export async function approvePayPeriod(input: { payPeriodId: string }): Promise<{ payPeriod: CommissionPayPeriodRecord }> {
  return financeAction<{ payPeriod: CommissionPayPeriodRecord }>('APPROVE_PAY_PERIOD', input)
}

/** `paid` is how many rows were stamped paid with the reference. */
export async function payPayPeriod(input: { payPeriodId: string; paidAt: string; reference: string }): Promise<{ payPeriod: CommissionPayPeriodRecord; paid: number }> {
  return financeAction<{ payPeriod: CommissionPayPeriodRecord; paid: number }>('PAY_PAY_PERIOD', input)
}

/** One rep's statement for the period: the S3 key it was written to and a link to it. */
export async function renderCommissionStatement(input: { payPeriodId: string; repId: string }): Promise<{ key: string; url: string; payPeriodId: string; repId: string }> {
  return financeAction<{ key: string; url: string; payPeriodId: string; repId: string }>('RENDER_COMMISSION_STATEMENT', input)
}

/** ADMIN only, like the AR and AP settings beside it. */
export async function saveCommissionSettings(patch: CommissionSettings): Promise<{ settings: TmsSettings }> {
  return financeAction<{ settings: TmsSettings }>('SAVE_COMMISSION_SETTINGS', patch)
}

/** The shipment half of the settings row — numbering, the cancel gate, the AR/AP stages. */
export async function saveShipmentSettings(patch: ShipmentSettings): Promise<{ settings: TmsSettings }> {
  return shipmentAction<{ settings: TmsSettings }>('SAVE_SHIPMENT_SETTINGS', patch)
}

// ── Workflows & AI agents (tmsWorkflowActions, Step K) ───────────────────────
//
// One router again, the same contract as `shipmentAction`: the Lambda's own refusal
// ("this run is already APPLIED") is rethrown as the Error message, so a toast shows the
// real reason instead of `[object Object]`. Nothing here deletes a row — a run is
// DISMISSED or RESOLVED — and no call applies a proposal: a person does that through
// CREATE_SHIPMENT / SAVE_QUOTE / REVIEW_DOCUMENT with their own identity, and then links
// the run with `linkWorkflowRun`.

export type { WorkflowRunRecord, WorkflowAgentKey } from '@/types/tms'

/**
 * The round trip itself, kept separate from the null guard below: `GET_RUN` answers with
 * `null` for an id nothing matches, which is an answer rather than a failure.
 */
async function callWorkflow(action: string, input: unknown): Promise<unknown> {
  let r: { data: { tmsWorkflowActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsWorkflowActions($action: String!, $input: AWSJSON!) { tmsWorkflowActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsWorkflowActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  return unwrapJson(r.data.tmsWorkflowActions)
}

export async function workflowAction<T>(action: string, input: unknown): Promise<T> {
  const v = await callWorkflow(action, input)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

/**
 * Newest first. Without an agent the server merges one query per agent, so the cost is the
 * same either way; `limit` above 200 is refused.
 */
export async function listWorkflowRuns(agent?: WorkflowAgentKey, limit?: number): Promise<WorkflowRunRecord[]> {
  return workflowAction<WorkflowRunRecord[]>('LIST_RUNS', { agent, limit })
}

/** `null` is an id nothing matches — the trace page renders "run not found", not an error. */
export async function getWorkflowRun(id: string): Promise<WorkflowRunRecord | null> {
  const v = await callWorkflow('GET_RUN', { id })
  return (v ?? null) as WorkflowRunRecord | null
}

/** Every run that touched one shipment, for the detail page's AI Agent tab. */
export async function listWorkflowRunsForShipment(shipmentId: string): Promise<WorkflowRunRecord[]> {
  return workflowAction<WorkflowRunRecord[]>('LIST_RUNS_FOR_SHIPMENT', { shipmentId })
}

/** The open AI exceptions, off the sparse `exceptionOpen` index. Capped at 200 server-side. */
export async function listWorkflowExceptions(): Promise<WorkflowRunRecord[]> {
  return workflowAction<WorkflowRunRecord[]>('LIST_EXCEPTIONS', { limit: 200 })
}

/**
 * Run it again from the top. The server refuses a run that is not retryable — one already
 * APPLIED, or past the five-attempt cap — and refuses a stale `expectedVersion`.
 */
/** Intake: read an e-mail the agent saved without reading (spending cap, a failed read). The server finds the run's version itself. */
export async function rereadIntake(runId: string): Promise<WorkflowRunRecord> {
  return workflowAction<WorkflowRunRecord>('REREAD_INTAKE', { runId })
}

export async function retryWorkflowRun(id: string, expectedVersion: number): Promise<WorkflowRunRecord> {
  return workflowAction<WorkflowRunRecord>('RETRY_RUN', { id, expectedVersion })
}

/**
 * Point a PROPOSED run at the shipment or quote a person just created from it. The server
 * refuses any other outcome, a target that does not exist or is voided, and a stale version.
 */
export async function linkWorkflowRun(
  id: string,
  link: { shipmentId?: string; quoteId?: string },
  expectedVersion: number,
): Promise<WorkflowRunRecord> {
  return workflowAction<WorkflowRunRecord>('LINK_RUN', { id, ...link, expectedVersion })
}

/**
 * Name the party the matcher could not. The server refuses a run whose outcome is not
 * UNKNOWN_PARTY; on success it clears the exception and re-runs from the match step on.
 */
export async function setWorkflowRunParty(
  id: string,
  party: { partyKind: string; partyId: string },
  expectedVersion: number,
): Promise<WorkflowRunRecord> {
  return workflowAction<WorkflowRunRecord>('SET_RUN_PARTY', { id, ...party, expectedVersion })
}

/** The proposal is not wanted. The server refuses a blank reason and a stale version. */
export async function dismissWorkflowRun(id: string, reason: string, expectedVersion: number): Promise<WorkflowRunRecord> {
  return workflowAction<WorkflowRunRecord>('DISMISS_RUN', { id, reason, expectedVersion })
}

/** Clears `exceptionOpen` and nothing else: status and outcome are left as they were. */
export async function resolveWorkflowException(id: string, reason?: string): Promise<WorkflowRunRecord> {
  return workflowAction<WorkflowRunRecord>('RESOLVE_EXCEPTION', { id, reason })
}

/** Twenty entries per run; the server drops the oldest rather than refusing the write. */
export async function saveWorkflowFeedback(id: string, rating: 'UP' | 'DOWN', text?: string): Promise<WorkflowRunRecord> {
  return workflowAction<WorkflowRunRecord>('SAVE_FEEDBACK', { id, rating, text })
}

/**
 * A real run against typed text, for the AI Agents settings page. Owner or ADMIN only —
 * the server refuses everybody else — and it sends nothing: the result is a run row.
 */
export async function runWorkflowSample(input: {
  agent: WorkflowAgentKey
  subject: string
  body: string
  fromEmail: string
}): Promise<WorkflowRunRecord> {
  return workflowAction<WorkflowRunRecord>('RUN_SAMPLE', input)
}

// ── Step AB: spot quoter (tmsSpotActions) + CRM (tmsCrmActions) ──────────────
//
// Two routers with the `workflowAction` contract: the Lambda's own refusal ("Sending is
// disabled on the dev stack…") is rethrown as the Error message. Neither call ever
// carries a token or client secret; the browser only receives the Google authorization
// URL and posts back the one-time `code`.

import type { SpotActionName, SpotActionMap } from '@/lib/spot/types'
import type { CrmActionName } from '@/lib/crm/types'

export type { SpotActionName, SpotActionMap } from '@/lib/spot/types'
export type { CrmActionName } from '@/lib/crm/types'

async function callSpot(action: string, input: unknown): Promise<unknown> {
  let r: { data: { tmsSpotActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsSpotActions($action: String!, $input: AWSJSON!) { tmsSpotActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsSpotActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  return unwrapJson(r.data.tmsSpotActions)
}

/** Typed door into `tmsSpotActions`. A `null` answer is an error except where the action's output type allows it. */
export async function spotAction<A extends SpotActionName>(
  action: A,
  input: SpotActionMap[A]['input'],
): Promise<SpotActionMap[A]['output']> {
  const v = await callSpot(action, input)
  return v as SpotActionMap[A]['output']
}

async function callCrm(action: string, input: unknown): Promise<unknown> {
  let r: { data: { tmsCrmActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsCrmActions($action: String!, $input: AWSJSON!) { tmsCrmActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsCrmActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  return unwrapJson(r.data.tmsCrmActions)
}

/** Untyped CRM router; the slice that owns a response shape types its own helper over this. */
export async function crmAction<T>(action: CrmActionName, input: unknown): Promise<T> {
  const v = await callCrm(action, input)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

export const spotStatus = () => spotAction('SPOT_STATUS', {})
export const spotOauthStart = (redirectUri: string) => spotAction('SPOT_OAUTH_START', { redirectUri })
export const spotOauthFinish = (code: string, state: string, redirectUri: string) =>
  spotAction('SPOT_OAUTH_FINISH', { code, state, redirectUri })
export const spotConnectSimulated = () => spotAction('SPOT_CONNECT_SIMULATED', {})
export const spotDisconnect = (purge = false) => spotAction('SPOT_DISCONNECT', { purge })
export const spotSetPaused = (paused: boolean) => spotAction('SPOT_SET_PAUSED', { paused })
export const spotPollNow = (o: SpotActionMap['SPOT_POLL_NOW']['input'] = {}) => spotAction('SPOT_POLL_NOW', o)
export const spotListRequests = (o: SpotActionMap['SPOT_LIST_REQUESTS']['input'] = {}) =>
  spotAction('SPOT_LIST_REQUESTS', o)
export const spotGetRequest = (id: string) => spotAction('SPOT_GET_REQUEST', { id })
export const spotCount = (userId?: string) => spotAction('SPOT_COUNT', userId ? { userId } : {})

// ── Step AL: Carrier Sales inbound offers hub (append-only block) ────────────
// `CS_*` rides the existing tmsSpotActions mutation (the read regex above knows the prefix, so
// CS_STATUS does not wipe list caches). Assign/dismiss are tmsShipmentActions; the Unmatched
// bucket is ShipmentMessage rows under shipmentId='UNMATCHED' read with a dedicated selection
// that includes `offer` (the generic SHIPMENT_MESSAGE_FIELDS is deliberately not widened).
import type { AssignInboundOfferInput, CsAction, DismissInboundOfferInput } from '@/lib/carrierInbox/types'
import { UNMATCHED_SHIPMENT_ID } from '@/lib/carrierInbox/types'

/** Untyped CS_* door; the slice that owns a response shape types its own helper over this. */
export async function csAction<T>(action: CsAction, input: unknown = {}): Promise<T> {
  const v = await callSpot(action, input)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

export const assignInboundOffer = (input: AssignInboundOfferInput) =>
  shipmentAction<{ messageId: string; shipmentId: string; loadId: string | null; quoteId: string | null; outcome: 'FILED' | 'THREAD_ONLY' | 'COVERED_LATE' }>('ASSIGN_INBOUND_OFFER', input)
export const dismissInboundOffer = (input: DismissInboundOfferInput) =>
  shipmentAction<{ messageId: string; dismissed: true }>('DISMISS_INBOUND_OFFER', input)

const UNMATCHED_MESSAGE_FIELDS = `${SHIPMENT_MESSAGE_FIELDS} offer ttlEpoch`
/** The Unmatched bucket, newest first. Rows expire by TTL (default 30 days). */
export async function listUnmatchedMessages(): Promise<ShipmentMessageRecord[]> {
  const rows = await listAllByIndex<ShipmentMessageRecord>(
    'listShipmentMessageByShipmentIdAndAt', { shipmentId: UNMATCHED_SHIPMENT_ID }, UNMATCHED_MESSAGE_FIELDS, 200,
  )
  return rows
    .map((r) => unwrapJsonFields(r, ['offer', 'attachments']))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
}

/** One load's CARRIER_OFFER thread (e-mail and call rows with the classified `offer`), oldest first. */
export async function listOfferThread(shipmentId: string): Promise<ShipmentMessageRecord[]> {
  const rows = await listAllByIndex<ShipmentMessageRecord>(
    'listShipmentMessageByShipmentIdAndAt', { shipmentId }, UNMATCHED_MESSAGE_FIELDS, 200,
  )
  return rows
    .filter((r) => r.kind === 'CARRIER_OFFER')
    .map((r) => unwrapJsonFields(r, ['offer', 'attachments']))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
}

/**
 * Every rep's Gmail connection, for the org page (ADMIN only: the schema grants read to
 * the ADMIN group and nobody else). The pending OAuth state is deliberately not selected.
 */
export async function listGmailConnections(): Promise<import('@/lib/spot/types').SpotConnectionView[]> {
  const rows = await listAll<import('@/lib/spot/types').SpotConnectionView>(
    'listGmailConnections',
    'id userEmail mode status googleEmail connectedAt lastPollAt lastPollOk lastPollStats settings version',
    1000,
  )
  return rows.map((r) => unwrapJsonFields(r, ['lastPollStats', 'settings']))
}

// ── Step AH — Aljex-parity create / edit shipment form (append-only block) ───

/** `SAVE_ORDER_FORM` additions: Save draft skips only the equipment and required-reference rules; `shipmentFlags` writes Shipment.osd. */
export interface SaveOrderFormInput {
  draftSave?: boolean
  shipmentFlags?: { osd?: boolean }
}

/** The `Load` columns `SAVE_ORDER_FORM` / `UPDATE_ORDER_DETAILS` write (present key written, `null` clears). */
export interface OrderFormLoadFields {
  miles?: number | null
  weight?: number | null
  commodity?: string | null
  pieces?: number | null
  piecesUnit?: string | null
  cargoValueCents?: number | null
  hot?: boolean | null
  notes?: string | null
}

/** Order columns `UPDATE_ORDER_DETAILS` writes on a shipment that has left DRAFT. */
export type OrderDetailsOrderPatch = Partial<Pick<OrderRecord,
  'references' | 'equipmentType' | 'equipmentLengthFt' | 'specialRequirements' | 'freight'
  | 'customerNotes' | 'internalNotes' | 'customerContactId' | 'costCenter' | 'billToId' | 'quoteId'>>

export interface UpdateOrderDetailsInput {
  shipmentId: string
  expectedUpdatedAt: string
  order?: OrderDetailsOrderPatch
  loadFields?: OrderFormLoadFields
  shipmentFlags?: { osd?: boolean }
}
/** Edit order extras after the draft stage (refused on a DRAFT: that is SAVE_ORDER_FORM). */
export async function updateOrderDetails(input: UpdateOrderDetailsInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('UPDATE_ORDER_DETAILS', input)
}

/** Correct the shipment type (and stored mode) of an open, uninvoiced shipment that has left DRAFT. */
export async function setShipmentType(input: { shipmentId: string; expectedUpdatedAt: string; shipmentType: string }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('SET_SHIPMENT_TYPE', input)
}

export interface UpdateLoadCarrierDetailsInput {
  loadCarrierId: string
  /** The LoadCarrier row's own `updatedAt`. */
  expectedUpdatedAt: string
  dispatcherName?: string | null
  dispatcherPhone?: string | null
  dispatcherEmail?: string | null
  /** Ivan Cartage only (Step AQ): the roster driver id; a typed name is refused. */
  driverId?: string | null
  driverName?: string | null
  driverPhone?: string | null
  driver2Name?: string | null
  driver2Phone?: string | null
  truckNumber?: string | null
  trailerNumber?: string | null
  plates?: string | null
  vin?: string | null
  sealNumber?: string | null
  tripNumber?: string | null
  /** The stops this carrier covers; `[]` or null = all stops. */
  legStopIds?: string[] | null
  /** Per-carrier tracking override; null clears it back to the shipment's. */
  trackingPrefs?: TrackingPrefsOverride | null
}
/** Seal # and Carrier Ref # are not BOOK_CARRIER inputs; this is the only writer on an ACTIVE outside-carrier assignment. */
export async function updateLoadCarrierDetails(input: UpdateLoadCarrierDetailsInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('UPDATE_LOAD_CARRIER_DETAILS', input)
}

/** `UPDATE_STOP` op `SET_DETAILS`: the three stop fields no other op sets. `null` clears. */
export interface UpdateStopDetailsInput {
  loadId: string
  expectedUpdatedAt?: string
  stopId: string
  patch: { instructions?: string | null; pieces?: number | null; weightLbs?: number | null }
}
export async function updateStopDetails(input: UpdateStopDetailsInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('UPDATE_STOP', { ...input, op: 'SET_DETAILS' })
}

// ── Steps AJ/AK ───────────────────────────────────────────────────────────────

/**
 * Set (or clear, with null / all-inherit) the per-shipment tracking override, or with `loadCarrierId` that carrier's own (Step AT).
 * Resolves against the customer at read time; see `effectiveTrackingPrefs`.
 */
export async function setTrackingPrefs(
  input: { shipmentId: string; prefs: TrackingPrefsOverride | null; expectedUpdatedAt?: string; loadCarrierId?: string },
): Promise<{ shipment: ShipmentRecord; loadCarrier?: LoadCarrierRecord }> {
  const r = await shipmentAction<{ shipment: ShipmentRecord; loadCarrier?: LoadCarrierRecord }>('SET_TRACKING_PREFS', input)
  return { shipment: withParsedPrefs(r.shipment), ...(r.loadCarrier ? { loadCarrier: withParsedPrefs(r.loadCarrier) } : {}) }
}

/** Flag a shipment for detention (or clear it with `flag: null`). The Lambda stamps who and when and logs it in Activity. */
export async function setDetentionFlag(
  input: { shipmentId: string; flag: DetentionFlagInput | null },
): Promise<{ shipment: ShipmentRecord }> {
  const r = await shipmentAction<{ shipment: ShipmentRecord }>('SET_DETENTION_FLAG', input)
  return { shipment: withParsedPrefs(r.shipment) }
}

/** Flag a shipment as waiting for a TONU (or clear it with `flag: null`). The Lambda stamps who and when and logs it in Activity. */
export async function setTonuFlag(
  input: { shipmentId: string; flag: TonuFlagInput | null },
): Promise<{ shipment: ShipmentRecord }> {
  const r = await shipmentAction<{ shipment: ShipmentRecord }>('SET_TONU_FLAG', input)
  return { shipment: withParsedPrefs(r.shipment) }
}

/** Flag a shipment to be voided (or clear it with `flag: null`). A review marker: the shipment stays live until it is voided. The Lambda stamps who and when and logs it in Activity. */
export async function setToVoidFlag(
  input: { shipmentId: string; flag: ToVoidFlagInput | null },
): Promise<{ shipment: ShipmentRecord }> {
  const r = await shipmentAction<{ shipment: ShipmentRecord }>('SET_TO_VOID_FLAG', input)
  return { shipment: withParsedPrefs(r.shipment) }
}

// ── Step AM · cover flow and the carrier assignment ladder ────────────────────

export interface CoverCarrierInput extends BookCarrierInput {
  /** The directory Carrier to assign. Not ACTIVE = assigned waiting on MyCarrierPackets setup (invite must have been sent). */
  carrierId: string
}
/** Assign a carrier (ACTIVE or still in MCP setup) and cover the shipment. UNACCEPTABLE refuses; acknowledge `MCP_MODERATE`. */
export async function coverCarrier(input: CoverCarrierInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('COVER_CARRIER', input)
}

/** The signed PDF is uploaded first (PREPARE_DOCUMENT_UPLOAD + COMMIT_DOCUMENT, type RATE_CON); `documentId` names it. */
export async function markRateConSigned(input: { loadCarrierId: string; documentId: string }): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('MARK_RATE_CON_SIGNED', input)
}

export interface EnterDriverInfoInput {
  loadCarrierId: string
  /** Ivan Cartage only (Step AQ): the roster driver; the server fills the rest from the record. */
  driverId?: string
  driverName: string
  driverPhone: string
  truckNumber: string
  trailerNumber: string
}
/** All four are mandatory; dispatch is blocked until they are on the assignment. */
export async function enterDriverInfo(input: EnterDriverInfoInput): Promise<ShipmentBundle> {
  return shipmentAction<ShipmentBundle>('ENTER_DRIVER_INFO', input)
}

// ── Step AG · Accounting > AP inbox (append-only block) ──────────────────────
// `AP_INBOX_*` rides its own mutation; the read regex above knows the prefix so STATUS and
// PREVIEW_LINK never wipe list caches. Typed helpers live in `features/ap/inbox/apInboxClient.ts`.
import type { ApInboxAction } from '@/lib/apInbox/actions'
import type { ApInboxItemRecord, ApInboxStatus } from '@/lib/apInbox/types'

/** Untyped door into `tmsApInboxActions`; the Lambda's own refusal text is rethrown as the Error message. */
export async function apInboxAction<T>(action: ApInboxAction, input: unknown = {}): Promise<T> {
  let r: { data: { tmsApInboxActions: unknown } }
  try {
    r = await client.graphql({
      query: `mutation TmsApInboxActions($action: String!, $input: AWSJSON!) { tmsApInboxActions(action: $action, input: $input) }`,
      variables: { action, input: JSON.stringify(input) },
    }) as { data: { tmsApInboxActions: unknown } }
  } catch (err) {
    throw new Error(graphqlErrorText(err) || `${action} failed`, { cause: err })
  }
  const v = unwrapJson(r.data.tmsApInboxActions)
  if (v == null) throw new Error(`${action} returned no result`)
  return v as T
}

const AP_INBOX_ITEM_FIELDS = `
  id messageId threadId mailbox mode receivedAt fromEmail fromName subject kind status reviewReason
  extraction match target applied attachments sourceUrl runId resolvedAt resolvedBy dismissReason version
`

/** One status of the queue, newest first. `sinceIso` bounds `receivedAt` (the history chips look back 30 days). */
export async function listApInboxItems(status: ApInboxStatus, sinceIso?: string): Promise<ApInboxItemRecord[]> {
  if (!modelAvailable('ApInboxItem')) return []
  const rows = await listAllByIndex<ApInboxItemRecord>(
    'listApInboxItemByStatusAndReceivedAt', { status }, AP_INBOX_ITEM_FIELDS, 200, { status: 'ApInboxItemStatus!' },
  )
  const parsed = rows.map((r) => unwrapJsonFields(r, ['extraction', 'match', 'target', 'applied', 'attachments']))
  return parsed
    .filter((r) => !sinceIso || String(r.receivedAt) >= sinceIso)
    .sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)))
}

// ── Step AI: conversational dashboards (rides tmsCrmActions) ─────────────────
// Read-verb action names so the cache only clears on SAVE/ARCHIVE. Visibility is enforced
// by the Lambda; these wrappers carry no data rules.
import type {
  DashChatInput, DashChatResult, DashOptions, DashRunResult, DashboardRecord, DashboardSpec,
  DashboardSummary, DashboardWindow,
} from '@/lib/dashboards/types'

export type DashboardRunTarget =
  | { spec: DashboardSpec; window?: DashboardWindow }
  | { id: string; window?: DashboardWindow }
  | { builtin: 'OVERVIEW'; window?: DashboardWindow }

export interface DashboardSaveInput {
  id?: string
  spec: DashboardSpec
  sharedWith?: { userIds: string[]; teamKeys: string[] }
  expectedVersion?: number
}

/** One model turn; never throws for a model outage (`modelError` carries it). */
export async function dashboardChat(input: DashChatInput): Promise<DashChatResult> {
  return crmAction<DashChatResult>('PREVIEW_DASHBOARD_CHAT', input)
}

export interface AssistantReply {
  reply: string
  /** Names of the lookups the assistant ran for this answer. */
  toolsUsed: string[]
  modelError: string | null
  ms: number
}

/** One turn of the ops assistant. Read-only; the server enforces the caller's own data visibility. */
export async function askAssistant(messages: { role: 'user' | 'assistant'; text: string }[]): Promise<AssistantReply> {
  return crmAction<AssistantReply>('PREVIEW_ASSISTANT_CHAT', { messages })
}

/** Runs a spec, a saved dashboard or the built-in Overview under the caller's own visibility. */
export async function dashboardPreview(target: DashboardRunTarget): Promise<DashRunResult> {
  return crmAction<DashRunResult>('PREVIEW_DASHBOARD', target)
}

export async function listDashboards(): Promise<{ company: DashboardSummary[]; mine: DashboardSummary[] }> {
  return crmAction('LIST_DASHBOARDS', {})
}

export async function getDashboard(id: string): Promise<{ dashboard: DashboardRecord; canEdit: boolean }> {
  return crmAction('GET_DASHBOARD', { id })
}

export async function dashboardOptions(): Promise<DashOptions> {
  return crmAction<DashOptions>('GET_DASHBOARD_OPTIONS', {})
}

export async function saveDashboard(input: DashboardSaveInput): Promise<DashboardRecord> {
  return crmAction<DashboardRecord>('SAVE_DASHBOARD', input)
}

export async function archiveDashboard(id: string, expectedVersion: number): Promise<{ id: string; archivedAt: string }> {
  return crmAction('ARCHIVE_DASHBOARD', { id, expectedVersion })
}
