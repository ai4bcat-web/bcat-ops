/**
 * tms-directory-actions Lambda handler — Phase 1.
 *
 * Actions:
 *   UPSERT_CUSTOMER, ARCHIVE_CUSTOMER
 *   UPSERT_LOCATION, ARCHIVE_LOCATION
 *   SAVE_DIVISION, SAVE_SETTINGS
 *   PREVIEW_MERGE_LOCATIONS, MERGE_LOCATIONS, RESUME_MERGE
 *
 * Customer/Location/Division/TmsSettings/DirectoryMergeJob are written directly
 * to DynamoDB. Load repoints during merge use the generated AppSync mutation
 * (updateLoad) with IAM auth so subscriptions fire.
 */
import { splitEmailText } from '../../../src/lib/apEmails'
import { FLEET_PROFILES_NO_CREATE_MESSAGE, FLEET_PROFILES_ONLY_MESSAGE, isFleetProfilesOnly } from '../../../src/lib/profileAccess'
import { applyCapacityOp, parseCapacityBoard, todayChicagoYmd, type CapacityOp } from '../../../src/lib/capacityBoard'
import { getAmplifyDataClientConfig, type DataClientEnv } from '@aws-amplify/backend-function/runtime'
import { Amplify } from 'aws-amplify'
import { generateClient } from 'aws-amplify/data'
import {
  DynamoDBClient,
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  UpdateItemCommand,
  ScanCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb'
import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import Anthropic from '@anthropic-ai/sdk'
import { validateCommissionPlans, validatePaySchedule } from '../../../src/lib/commission'
import { validateAutomationPatch } from '../../../src/lib/trackingAutomation'
import { CUSTOMER_TRACKING_MODES, DRIVER_SMS_TARGETS, TRACKING_METHODS } from '../../../src/lib/trackingPrefs'
import { CUSTOMER_TYPES } from '../../../src/lib/factorBilling'
import { customerMcRequiredError } from '../../../src/lib/factorReadyAtCreate'
import { teamMembership, validateTeams } from '../../../src/lib/teams'
import { REVIEW_REQUIREMENTS, customerApEmailRequired, isAutoShipperCustomer, normalizeReviewRequirements } from '../../../src/lib/reviewRequirements'
import { SEED_DIVISIONS, SEED_RULES, validateDivisions, validateRules } from '../../../src/lib/ownership'
import { checkIntakeEmail, normalizeIntakeEmail } from '../../../src/lib/intakeMail'
import { isOwnPersonalTemplateId, isPersonalTemplateId } from '../../../src/lib/personalColumnLayout'
import { RETIRED_SEED_VIEWS, SEED_VIEWS, slugify, validateView, BOARD_COLUMN_KEYS } from '../../../src/lib/shipmentViewDefs'
import { validateAiAgents, validatePartyMemory } from '../../../src/lib/workflows/memory'
import { BILLING_METHODS, validateBillingFields, type BillingMethod } from '../../../src/lib/billingMethod'
import {
  DEFAULT_NEW_CUSTOMER_CREDIT_LIMIT_CENTS,
  DEFAULT_NEW_CUSTOMER_DIVISION,
  newCustomerProblems,
  withRequiredCopyEmail,
} from '../../../src/lib/newCustomerRules'
import {
  CHECK_CALL_CHANNELS,
  CHECK_CALL_MILESTONES,
  DEFAULT_CHECK_CALL_PLAN,
  type CheckCallChannel,
  type CheckCallMilestone,
} from '../../../src/lib/checkCallPlan'
import { REQUIRED_FIELD_CATALOG } from '../../../src/lib/flowDefaults'
import {
  BRAND_ACCENTS,
  BRAND_THEMES,
  SIGNATURE_TOKENS,
  brandKey,
  logoKeyOk,
  validateBrandSenders,
} from '../../../src/lib/brokerage/branding'
import {
  validateCustomerPortalDefaults,
  validateCustomerTags,
} from '../../../src/lib/brokerage/customerSettings'
import {
  validateRateConTemplate,
  validateCarrierAgreementTemplate,
} from '../../../src/lib/brokerage/carrierDocuments'
import { validateConsolidationRules } from '../../../src/lib/brokerage/consolidation'
import {
  validateNotificationDefaults,
  validateNotificationSubscriptions,
  validateNotificationWebhooks,
} from '../../../src/lib/brokerage/notifications'
import { DIVISION_REP_KEYS, parseDivisionRepConfigs } from '../../../src/lib/divisionSalesRep'
import { validatePaymentTerms } from '../../../src/lib/brokerage/paymentTerms'
import {
  IMPORT_ENTITIES,
  type ImportEntity,
  planImport,
  validateImportJob,
  validateRows,
} from '../../../src/lib/brokerage/import'
import { validateWhiteLabel, type WhiteLabel } from '../../../src/lib/brokerage/whiteLabel'
import { writeRawParameter, parameterNameFor } from '../_shared/integrationSecrets'
import { normalizeAddress, normalizeName, type AddressShape } from '../_shared/directoryKeys'
import { refreshQueueBrokerMc } from './queueBrokerMc'
import { authorityDigits, duplicateCustomerMessage, findDuplicateCustomer, type CustomerDuplicate, type ExistingCustomerLike } from '../../../src/lib/customerCreateDuplicates'
import type {
  CarrierAgreementTemplate,
  CommissionTrigger,
  NotificationWebhook,
  OwnershipDivisionRecord,
  OwnershipRuleRecord,
  ShipmentViewFilters,
  ShipmentViewRecord,
  Team,
} from '../../../src/types/tms'
import {
  INTEGRATION_ACTIONS,
  runIntegrationAction,
  type IntegrationActionName,
  type IntegrationDeps,
} from './integrations'
import { MCP_FIND_ACTIONS, runMcpFindAction, type McpFindActionName, type McpFindDeps } from './mcpFind'
import { parsePoints, routeMiles } from './routeMiles'
import { syncCustomerName } from './customerRename'
import { deleteCustomer, mergeCustomer, previewDeleteCustomer, restoreCustomer, type DeleteDeps } from './customerDelete'
import { validateProgressSteps } from '../../../src/lib/progressSteps'
import { auditCustomerChange, changeNeedsReason, diffCustomer, REASON_REQUIRED_MESSAGE } from '../_shared/customerAudit'

const dynamo = new DynamoDBClient({})
const cognito = new CognitoIdentityProviderClient({})

/**
 * Table names. Lambda refuses environment variables over 4 KB, and 17 full table names were what
 * pushed this function past it (deploy 158). The stack passes ONE `DATA_TABLE_SUFFIX`
 * (`<apiId>-NONE`) and every table is `<Model>-<suffix>`; an explicit `<X>_TABLE_NAME` still wins
 * (tests, rehearsal stacks).
 */
const TABLE_NAME = process.env.TABLE_NAME ?? ''
const DATA_TABLE_SUFFIX = process.env.DATA_TABLE_SUFFIX ?? ''
const tableOf = (envName: string, model: string, fallback = ''): string =>
  process.env[envName] ?? (DATA_TABLE_SUFFIX ? `${model}-${DATA_TABLE_SUFFIX}` : fallback)
const CUSTOMER_TABLE_NAME = tableOf('CUSTOMER_TABLE_NAME', 'Customer', TABLE_NAME)
const LOCATION_TABLE_NAME = tableOf('LOCATION_TABLE_NAME', 'Location', TABLE_NAME)
const DIVISION_TABLE_NAME = tableOf('DIVISION_TABLE_NAME', 'Division', TABLE_NAME)
const SETTINGS_TABLE_NAME = tableOf('SETTINGS_TABLE_NAME', 'TmsSettings', TABLE_NAME)
const MERGE_JOB_TABLE_NAME = tableOf('MERGE_JOB_TABLE_NAME', 'DirectoryMergeJob', TABLE_NAME)
const LOAD_TABLE_NAME = tableOf('LOAD_TABLE_NAME', 'Load')
const FACTORING_ITEM_TABLE_NAME = tableOf('FACTORING_ITEM_TABLE_NAME', 'FactoringItem')
const USER_PROFILE_TABLE_NAME = tableOf('USER_PROFILE_TABLE_NAME', 'UserProfile')
// Step R — the self-serve revenue taxonomy and the saved department views. This
// Lambda is their only writer; the client reads the three tables directly.
const OWNERSHIP_DIVISION_TABLE_NAME = tableOf('OWNERSHIP_DIVISION_TABLE_NAME', 'OwnershipDivision')
const OWNERSHIP_RULE_TABLE_NAME = tableOf('OWNERSHIP_RULE_TABLE_NAME', 'OwnershipRule')
const SHIPMENT_VIEW_TABLE_NAME = tableOf('SHIPMENT_VIEW_TABLE_NAME', 'ShipmentView')
const SHIPMENT_COLUMN_TEMPLATE_TABLE_NAME = tableOf('SHIPMENT_COLUMN_TEMPLATE_TABLE_NAME', 'ShipmentColumnTemplate')
const AUDIT_LOG_TABLE_NAME = tableOf('AUDIT_LOG_TABLE_NAME', 'AuditLog')
// Step J — one row per integration provider, API client and webhook receipt.
// This Lambda is its only writer apart from tracking-api's `lastUsedAt` stamp.
const INTEGRATION_TABLE_NAME = tableOf('INTEGRATION_TABLE_NAME', 'Integration')
// Step L — spreadsheet import jobs. Small table; list action scans.
const IMPORT_JOB_TABLE_NAME = tableOf('IMPORT_JOB_TABLE_NAME', 'ImportJob')
// Step N2: MyCarrierPackets sync writes compliance data back onto Carrier rows.
const CARRIER_TABLE_NAME = tableOf('CARRIER_TABLE_NAME', 'Carrier')
// Step AD: Find & Invite notes the invitation on the load's thread.
const SHIPMENT_MESSAGE_TABLE_NAME = tableOf('SHIPMENT_MESSAGE_TABLE_NAME', 'ShipmentMessage')
const GEOCODE_TOKEN_SECRET = process.env.GEOCODE_TOKEN_SECRET ?? ''
const USER_POOL_ID = process.env.USER_POOL_ID ?? 'us-east-1_IbPKPNJC9'

const OWNER_EMAIL = 'ryne@bcatcorp.com'
const ADMIN_GROUP = 'ADMIN'
/** Step R: the one BROKERAGE grant. The Shipments page is where loads are built now. */
const TMS_PAGE_GROUP = 'page-tms'

// ── AppSync data client (used only for Load update during merge) ─────────────

// Narrow wrapper around the Amplify data client: this Lambda only uses Load.update.
interface DataClient {
  models: {
    Load: {
      update: (
        input: Record<string, unknown>,
        options?: { condition?: unknown },
      ) => Promise<{ data: Record<string, unknown> | null; errors?: unknown }>
    }
  }
}
let dataClient: DataClient | null = null

async function getDataClient(): Promise<DataClient> {
  if (dataClient) return dataClient
  const env = process.env as unknown as DataClientEnv
  const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env)
  Amplify.configure(resourceConfig, libraryOptions)
  // Generate the typed Amplify client; cast through unknown because the library's
  // full return type is implementation-internal. This module only uses Load.update.
  dataClient = generateClient() as unknown as DataClient
  return dataClient
}

// ── Types ────────────────────────────────────────────────────────────────────

type Action =
  | 'UPSERT_CUSTOMER'
  | 'SET_CUSTOMER_STATUS'
  | 'UPSERT_LOCATION'
  | 'ARCHIVE_CUSTOMER'
  | 'ARCHIVE_LOCATION'
  | 'REMOVE_DRIVER_NOTE'
  | 'SAVE_DIVISION'
  | 'SAVE_SETTINGS'
  | 'CAPACITY_BOARD'
  | 'PREVIEW_MERGE_LOCATIONS'
  | 'MERGE_LOCATIONS'
  | 'RESUME_MERGE'
  | 'SAVE_OWNERSHIP_DIVISION'
  | 'ARCHIVE_OWNERSHIP_DIVISION'
  | 'SAVE_OWNERSHIP_RULES'
  | 'SAVE_SHIPMENT_VIEW'
  | 'ARCHIVE_SHIPMENT_VIEW'
  | 'SAVE_COLUMN_TEMPLATE'
  | 'DELETE_COLUMN_TEMPLATE'
  | 'ENSURE_OWNERSHIP_SEED'
  // Step L — My Brokerage settings, divisions, webhook secrets and import jobs.
  | 'ROTATE_WEBHOOK_SECRET'
  | 'PREVIEW_IMPORT'
  | 'RUN_IMPORT'
  | 'LIST_IMPORT_JOBS'
  // Step M — Academy Ask assistant.
  | 'ASK_ACADEMY'
  // Step J — the integration framework. Owner/ADMIN only, every one of them.
  | IntegrationActionName
  // Step AD — Carriers › Find & Invite (MyCarrierPackets lookups, invitation, add to carriers).
  | McpFindActionName
  // Step AH — road miles for the shipment form (Distance Matrix, else a labelled estimate).
  | 'GET_ROUTE_MILES'
  // Ryne 2026-11-12 — admins delete customers: preview the links, hard delete, merge, restore.
  | 'PREVIEW_DELETE_CUSTOMER'
  | 'DELETE_CUSTOMER'
  | 'MERGE_CUSTOMER'
  | 'RESTORE_CUSTOMER'
  // Ryne 2026-11-19 — copy the profile name onto every record that holds a copy of it (resumable).
  | 'SYNC_CUSTOMER_NAME'

interface AppSyncIdentity {
  sub: string
  username: string
  claims: Record<string, unknown>
}

interface AppSyncEvent {
  arguments: {
    action: string
    input?: string | Record<string, unknown> | null
  }
  identity?: AppSyncIdentity | null
}

interface Caller {
  email: string
  sub: string
  groups?: string[]
}

// ── Auth ─────────────────────────────────────────────────────────────────────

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
    console.warn('[tms-directory-actions] could not resolve caller email:', String(err))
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

function isIntegrationAction(action: Action): action is IntegrationActionName {
  return Object.prototype.hasOwnProperty.call(INTEGRATION_ACTIONS, action)
}

function isMcpFindAction(action: Action): action is McpFindActionName {
  return Object.prototype.hasOwnProperty.call(MCP_FIND_ACTIONS, action)
}

const PROFILE_PAGE_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  'SET_CUSTOMER_STATUS', 'ARCHIVE_CUSTOMER', 'ARCHIVE_LOCATION', 'PREVIEW_MERGE_LOCATIONS', 'MERGE_LOCATIONS', 'RESUME_MERGE',
  'PREVIEW_DELETE_CUSTOMER', 'DELETE_CUSTOMER', 'MERGE_CUSTOMER', 'RESTORE_CUSTOMER', 'SYNC_CUSTOMER_NAME',
])

/** Someone limited to the fleet profiles uses the customers, locations and carriers that exist; the office adds a new one. */
function assertMayCreate(caller: Caller): void {
  if (isFleetProfilesOnly(caller.email, caller.groups)) throw new Error(FLEET_PROFILES_NO_CREATE_MESSAGE)
}

async function authorize(action: Action, identity?: AppSyncIdentity | null): Promise<Caller> {
  if (!identity) throw new Error('Unauthorized: missing identity')
  const email = await getCallerEmail(identity)
  if (!email) throw new Error('Unauthorized: could not resolve caller email')
  const groups = getGroups(identity)
  // Jason's Profiles access is Assets and Drivers only: the actions only the Customers and Locations profile pages use are closed to him.
  // Adding a customer or location (a create through UPSERT_*) is closed to him too: see assertMayCreate.
  if (PROFILE_PAGE_ONLY_ACTIONS.has(action) && isFleetProfilesOnly(email, groups)) throw new Error(FLEET_PROFILES_ONLY_MESSAGE)
  const isOwner = email === OWNER_EMAIL
  const isAdmin = groups.includes(ADMIN_GROUP)

  const directoryActions: Partial<Record<Action, true>> = {
    UPSERT_CUSTOMER: true,
    SET_CUSTOMER_STATUS: true,
    ARCHIVE_CUSTOMER: true,
    UPSERT_LOCATION: true,
    ARCHIVE_LOCATION: true,
    REMOVE_DRIVER_NOTE: true,
    SAVE_COLUMN_TEMPLATE: true,
    DELETE_COLUMN_TEMPLATE: true,
  }
  // Divisions, rules, views and the seed decide who earns every shipment and what
  // each department sees: shared configuration, owner/ADMIN only, like TMS settings.
  const settingsActions: Partial<Record<Action, true>> = {
    SAVE_DIVISION: true,
    SAVE_SETTINGS: true,
    SAVE_OWNERSHIP_DIVISION: true,
    ARCHIVE_OWNERSHIP_DIVISION: true,
    SAVE_OWNERSHIP_RULES: true,
    SAVE_SHIPMENT_VIEW: true,
    ARCHIVE_SHIPMENT_VIEW: true,
    ENSURE_OWNERSHIP_SEED: true,
    ROTATE_WEBHOOK_SECRET: true,
    PREVIEW_IMPORT: true,
    RUN_IMPORT: true,
    LIST_IMPORT_JOBS: true,
  }
  const mergeActions: Partial<Record<Action, true>> = {
    PREVIEW_MERGE_LOCATIONS: true,
    MERGE_LOCATIONS: true,
    RESUME_MERGE: true,
    // Removing a customer rewrites history across shipments, invoices and payments: owner/ADMIN only.
    PREVIEW_DELETE_CUSTOMER: true,
    DELETE_CUSTOMER: true,
    MERGE_CUSTOMER: true,
    RESTORE_CUSTOMER: true,
    SYNC_CUSTOMER_NAME: true,
  }
  // The Academy Ask assistant answers questions from any user who can open the Academy.
  const assistantActions: Partial<Record<Action, true>> = {
    ASK_ACADEMY: true,
  }

  if (directoryActions[action]) {
    // Anyone who builds loads can create the customer/facility the load needs (inline
    // create) — and from Step R the one Shipments page is where loads are built, so
    // `page-tms` opens the same door `page-loads` always did.
    const ok =
      isOwner || isAdmin ||
      groups.includes('page-customers') || groups.includes('page-locations') ||
      groups.includes('page-loads') || groups.includes(TMS_PAGE_GROUP)
    if (!ok) {
      throw new Error(
        `Forbidden: ${action} requires owner, ADMIN, page-customers, page-locations, page-loads, or ${TMS_PAGE_GROUP}`,
      )
    }
  } else if (isIntegrationAction(action)) {
    // Credentials for every outside system the brokerage holds: owner/ADMIN only,
    // and not grantable through a page claim (spec §8.1's "Broker Admin only").
    if (!isOwner && !isAdmin) throw new Error(`Forbidden: ${action} requires owner or ADMIN`)
  } else if (isMcpFindAction(action)) {
    // Finding and inviting a carrier is carrier-desk work, not credential management: the page
    // groups that open Carriers or build loads may use it (the credentials stay in this Lambda).
    const ok = isOwner || isAdmin || groups.includes('page-carriers') || groups.includes('page-loads') || groups.includes(TMS_PAGE_GROUP)
    if (!ok) throw new Error(`Forbidden: ${action} requires owner, ADMIN, page-carriers, page-loads, or ${TMS_PAGE_GROUP}`)
  } else if (action === 'GET_ROUTE_MILES') {
    // Read-only measuring for whoever builds loads; the key never leaves this Lambda.
    const ok = isOwner || isAdmin || groups.includes('page-loads') || groups.includes(TMS_PAGE_GROUP)
    if (!ok) throw new Error(`Forbidden: ${action} requires owner, ADMIN, page-loads, or ${TMS_PAGE_GROUP}`)
  } else if (action === 'CAPACITY_BOARD') {
    // The Calendar's Capacity board: dispatch work for whoever can open the Calendar. Someone limited to the fleet profiles
    // (Jason) is not one of them: the board carries the rates the office is asking for.
    if (isFleetProfilesOnly(email, groups)) throw new Error(FLEET_PROFILES_ONLY_MESSAGE)
    const ok = isOwner || isAdmin || groups.includes('page-calendar') || groups.includes('page-dispatch') || groups.includes('page-loads') || groups.includes(TMS_PAGE_GROUP)
    if (!ok) throw new Error(`Forbidden: ${action} requires owner, ADMIN, page-calendar, page-dispatch, page-loads, or ${TMS_PAGE_GROUP}`)
  } else if (assistantActions[action]) {
    const ok = isOwner || isAdmin || groups.includes(TMS_PAGE_GROUP)
    if (!ok) throw new Error(`Forbidden: ${action} requires owner, ADMIN, or ${TMS_PAGE_GROUP}`)
  } else if (settingsActions[action] || mergeActions[action]) {
    // Divisions, TMS settings and merges rewrite shared configuration/history: ADMIN only.
    if (!isOwner && !isAdmin) throw new Error(`Forbidden: ${action} requires owner or ADMIN`)
  }

  return { email, sub: identity.sub, groups }
}

// ── Input helpers ──────────────────────────────────────────────────────────────

export function parseInput(input: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (input == null) return {}
  if (typeof input === 'string') {
    if (!input.trim()) return {}
    const parsed: unknown = JSON.parse(input)
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
      throw new Error('Invalid input: must be a JSON object')
    }
    return parsed as Record<string, unknown>
  }
  if (Array.isArray(input) || typeof input !== 'object') throw new Error('Invalid input: must be an object')
  return input
}

function assertDefined<T>(value: T | null | undefined, label: string): T {
  if (value == null) throw new Error(`${label} is required`)
  return value
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${label} cannot be empty`)
  return trimmed
}

/** Enum columns: a value outside the schema enum breaks the generated list queries for everyone. */
function optionalEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T | null {
  const v = optionalString(value, 32)
  if (v == null) return null
  if (!(allowed as readonly string[]).includes(v)) throw new Error(`${field} must be one of ${allowed.join(', ')}`)
  return v as T
}

/** Validate a template string, refusing tokens outside the allowed set. */
function templateString(value: unknown, maxLen: number, allowedTokens: readonly string[]): string | null {
  const v = optionalString(value, maxLen)
  if (v == null) return null
  const allowed: Record<string, true> = Object.fromEntries(allowedTokens.map((t) => [t, true]))
  const bad: string[] = []
  const seen: Record<string, true> = {}
  for (const match of v.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    const token = match[1]
    if (seen[token] || allowed[token]) continue
    seen[token] = true
    bad.push(token)
  }
  if (bad.length) {
    throw new Error(`Unknown template token${bad.length > 1 ? 's' : ''}: ${bad.join(', ')}.`)
  }
  return v
}

function optionalString(value: unknown, maxLen?: number): string | null {
  if (value == null) return null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (maxLen != null && trimmed.length > maxLen) throw new Error(`Field exceeds maximum length of ${maxLen}`)
  return trimmed
}

function optionalInteger(value: unknown, options?: { min?: number; max?: number }): number | null {
  if (value == null) return null
  let num: number
  if (typeof value === 'number') num = value
  else if (typeof value === 'string') num = Number(value)
  else throw new Error('Value must be an integer')
  if (!Number.isFinite(num) || !Number.isInteger(num)) throw new Error('Value must be an integer')
  if (options?.min != null && num < options.min) throw new Error(`Value must be at least ${options.min}`)
  if (options?.max != null && num > options.max) throw new Error(`Value must be at most ${options.max}`)
  return num
}

function optionalFloat(value: unknown): number | null {
  if (value == null) return null
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) throw new Error('Value must be a finite number')
  return num
}

function optionalBoolean(value: unknown): boolean | null {
  if (value == null) return null
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error('Value must be a boolean')
}

/**
 * Step AP: a Load Review requirement list. Null clears it (customer -> org default,
 * org -> built-in seven); an empty array is a deliberate "nothing required"; an unknown
 * key is refused rather than silently dropped.
 */
function validateReviewRequirements(value: unknown): string[] | null {
  if (value == null) return null
  if (!Array.isArray(value)) throw new Error('reviewRequirements must be an array')
  const unknown = value.filter((item) => !(REVIEW_REQUIREMENTS as readonly unknown[]).includes(item))
  if (unknown.length > 0) throw new Error(`Unknown review requirement: ${unknown.map(String).join(', ')}`)
  return normalizeReviewRequirements(value)
}

function optionalStringArray(value: unknown, maxLen?: number): string[] | null {
  if (value == null) return null
  if (!Array.isArray(value)) throw new Error('Value must be an array')
  return value
    .map((v, i) => {
      if (typeof v !== 'string') throw new Error(`Array element ${i} must be a string`)
      const trimmed = v.trim()
      if (!trimmed) throw new Error(`Array element ${i} cannot be empty`)
      if (maxLen != null && trimmed.length > maxLen) throw new Error(`Array element ${i} exceeds maximum length of ${maxLen}`)
      return trimmed
    })
}

function optionalJsonObject(value: unknown): Record<string, unknown> | null {
  if (value == null) return null
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Value must be a JSON object')
  return value as Record<string, unknown>
}

function optionalJsonArray(value: unknown): unknown[] | null {
  if (value == null) return null
  if (!Array.isArray(value)) throw new Error('Value must be a JSON array')
  return value
}

function validateAwsIntegerCents(value: unknown, label: string): number | null {
  const num = optionalInteger(value, { min: 0 })
  if (num == null) return null
  if (num < -2_147_483_648 || num > 2_147_483_647) throw new Error(`${label} exceeds GraphQL integer range`)
  return num
}

/** Division logo keys live under brand/ so they are not mistaken for documents. */
function divisionLogoKey(value: unknown): string | null {
  const key = optionalString(value, 300)
  if (key && !logoKeyOk(key)) {
    throw new Error('Division logo keys must start with "brand/".')
  }
  return key
}

/** Terms & Conditions URL printed on every invoice must be https. */
function divisionTermsUrl(value: unknown): string | null {
  const url = optionalString(value, 300)
  if (url && !url.startsWith('https://')) {
    throw new Error('Terms & Conditions URL must use https.')
  }
  return url
}

// ── Customer v2 validators ───────────────────────────────────────────────────

const CUSTOMER_STATUSES = [
  'NEW', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NURTURING',
  'PENDING', 'ACTIVE', 'DORMANT', 'CLOSED', 'BLOCKED',
] as const
type CustomerStatus = (typeof CUSTOMER_STATUSES)[number]

const CUSTOMER_CONTACT_TYPES = ['PRIMARY', 'BILLING', 'OPERATIONS', 'SALES', 'CLAIMS', 'OTHER'] as const
const CUSTOMER_NOTIFICATIONS = [
  'APPT_SCHEDULED', 'LOADING', 'PICKED_UP', 'IN_TRANSIT',
  'OUT_FOR_DELIVERY', 'UNLOADING', 'DELIVERED', 'INVOICE_SENT',
] as const
const REFERENCE_LEVELS = ['ORDER', 'HANDLING_UNIT', 'PACKAGE', 'STOP'] as const
const CHARGE_CALCS = ['FLAT', 'PER_MILE', 'PER_CWT', 'PERCENT'] as const
const PRICING_MODES = ['MARGIN', 'MARKUP', 'PROFIT'] as const
const INVOICE_FREQUENCIES = ['DAILY', 'TWICE_WEEKLY', 'WEEKLY', 'MONTHLY'] as const

function assertArrayOf<T>(
  value: unknown,
  label: string,
  maxLen: number,
  validate: (item: unknown, index: number) => T,
): T[] | null {
  const arr = optionalJsonArray(value)
  if (arr == null) return null
  if (arr.length > maxLen) throw new Error(`${label} must have at most ${maxLen} elements`)
  return arr.map((item, i) => validate(item, i))
}

function assertRecord(item: unknown, index: number, label: string): Record<string, unknown> {
  if (item == null || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`${label} element ${index} must be an object`)
  }
  return item as Record<string, unknown>
}

function assertNonEmptyString(value: unknown, label: string): string {
  const s = assertString(value, label)
  if (!s) throw new Error(`${label} cannot be empty`)
  return s
}

function assertStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  return value.map((v, i) => {
    if (typeof v !== 'string' || !v.trim()) throw new Error(`${label} element ${i} must be a non-empty string`)
    return v.trim()
  })
}

function assertEnum<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const s = assertString(value, label)
  if (!(allowed as readonly string[]).includes(s)) throw new Error(`${label} must be one of ${allowed.join(', ')}`)
  return s as T
}

function optionalEnumStrict<T extends string>(value: unknown, allowed: readonly T[], label: string): T | null {
  if (value == null) return null
  return assertEnum(value, allowed, label)
}

function optionalAddress(value: unknown): Record<string, unknown> | null {
  const obj = optionalJsonObject(value)
  if (obj == null) return null
  return {
    street: optionalString(obj.street, 255),
    city: optionalString(obj.city, 100),
    state: optionalString(obj.state, 50),
    zip: optionalString(obj.zip, 20),
    country: optionalString(obj.country, 50),
  }
}

function validateCustomerContacts(value: unknown, billToIds: Set<string>): Record<string, unknown>[] | null {
  return assertArrayOf(value, 'contacts', 100, (item, i) => {
    const c = assertRecord(item, i, 'contacts')
    const id = assertNonEmptyString(c.id, `contacts[${i}].id`)
    const types = assertStringArray(c.types ?? [], `contacts[${i}].types`)
    for (const t of types) {
      if (!CUSTOMER_CONTACT_TYPES.includes(t as (typeof CUSTOMER_CONTACT_TYPES)[number])) {
        throw new Error(`contacts[${i}].types contains invalid value: ${t}`)
      }
    }
    const notifications = assertStringArray(c.notifications ?? [], `contacts[${i}].notifications`)
    for (const n of notifications) {
      if (!CUSTOMER_NOTIFICATIONS.includes(n as (typeof CUSTOMER_NOTIFICATIONS)[number])) {
        throw new Error(`contacts[${i}].notifications contains invalid value: ${n}`)
      }
    }
    const billToId = c.billToId == null ? null : optionalString(c.billToId, 100)
    if (billToId && !billToIds.has(billToId)) {
      throw new Error(`contacts[${i}].billToId references a bill-to not present in this payload`)
    }
    return {
      id,
      name: assertNonEmptyString(c.name, `contacts[${i}].name`),
      email: optionalString(c.email, 254),
      phone: optionalString(c.phone, 50),
      title: optionalString(c.title, 100),
      types,
      billToId,
      notifications,
      active: optionalBoolean(c.active) ?? true,
    }
  })
}

/**
 * Payment terms are required on every customer (Ryne 2026-11-14): AR due dates come from them.
 * A blank value keeps what the customer already has; a new customer with none gets Net 30.
 * An edit never invents a value on its own, so it cannot trip the reason-required rule for terms.
 */
export const DEFAULT_PAYMENT_TERMS_DAYS = 30
export function resolvePaymentTermsDays(value: unknown, existing: unknown, isCreate: boolean): number | null {
  const requested = value === '' ? null : optionalInteger(value, { min: 0 })
  if (requested != null) return requested
  if (typeof existing === 'number' && Number.isInteger(existing) && existing >= 0) return existing
  return isCreate ? DEFAULT_PAYMENT_TERMS_DAYS : null
}

function validateBillToParties(value: unknown): { items: Record<string, unknown>[]; defaultId: string | null; ids: Set<string> } {
  const items = assertArrayOf(value, 'billToParties', 100, (item, i) => {
    const b = assertRecord(item, i, 'billToParties')
    return {
      id: assertNonEmptyString(b.id, `billToParties[${i}].id`),
      name: assertNonEmptyString(b.name, `billToParties[${i}].name`),
      address: optionalAddress(b.address),
      email: optionalString(b.email, 254),
      phone: optionalString(b.phone, 50),
      paymentTermsDays: optionalInteger(b.paymentTermsDays, { min: 0 }),
      isDefault: optionalBoolean(b.isDefault) ?? false,
    }
  })
  const ids = new Set(items?.map((b) => String(b.id)) ?? [])
  const defaults = items?.filter((b) => b.isDefault) ?? []
  if (defaults.length > 1) throw new Error('At most one bill-to party may be default')
  return { items: items ?? [], defaultId: (defaults[0]?.id as string) ?? null, ids }
}

function validateRequiredReferences(value: unknown): Record<string, unknown>[] | null {
  return assertArrayOf(value, 'requiredReferences', 100, (item, i) => {
    const r = assertRecord(item, i, 'requiredReferences')
    const code = assertNonEmptyString(r.code, `requiredReferences[${i}].code`)
    const level = assertEnum(r.level, REFERENCE_LEVELS, `requiredReferences[${i}].level`)
    const count = optionalInteger(r.countOnNewOrder, { min: 0, max: 10 }) ?? 0
    return { code, label: optionalString(r.label, 100), level, display: optionalBoolean(r.display) ?? true, countOnNewOrder: count }
  })
}

function validateChargeCodeOverrides(value: unknown): Record<string, unknown>[] | null {
  return assertArrayOf(value, 'chargeCodeOverrides', 100, (item, i) => {
    const o = assertRecord(item, i, 'chargeCodeOverrides')
    return {
      code: assertNonEmptyString(o.code, `chargeCodeOverrides[${i}].code`),
      display: optionalBoolean(o.display) ?? true,
      customerCode: optionalString(o.customerCode, 50),
      label: optionalString(o.label, 100),
      category: optionalString(o.category, 100),
      calculatedBy: optionalEnumStrict(o.calculatedBy, CHARGE_CALCS, `chargeCodeOverrides[${i}].calculatedBy`),
      defaultAmountCents: validateAwsIntegerCents(o.defaultAmountCents, `chargeCodeOverrides[${i}].defaultAmountCents`),
    }
  })
}

function validateChargeCodes(value: unknown): Record<string, unknown>[] | null {
  return assertArrayOf(value, 'chargeCodes', 1000, (item, i) => {
    const d = assertRecord(item, i, 'chargeCodes')
    return {
      code: assertNonEmptyString(d.code, `chargeCodes[${i}].code`),
      label: assertNonEmptyString(d.label, `chargeCodes[${i}].label`),
      category: optionalString(d.category, 100),
      calculatedBy: assertEnum(d.calculatedBy, CHARGE_CALCS, `chargeCodes[${i}].calculatedBy`),
      defaultAmountCents: validateAwsIntegerCents(d.defaultAmountCents, `chargeCodes[${i}].defaultAmountCents`),
    }
  })
}

function validateDefaultCharges(value: unknown): Record<string, unknown>[] | null {
  return assertArrayOf(value, 'defaultCharges', 100, (item, i) => {
    const d = assertRecord(item, i, 'defaultCharges')
    return {
      code: assertNonEmptyString(d.code, `defaultCharges[${i}].code`),
      amountCents: validateAwsIntegerCents(d.amountCents, `defaultCharges[${i}].amountCents`) ?? 0,
      count: optionalInteger(d.count, { min: 0 }),
    }
  })
}

function validatePricingDefaults(value: unknown): Record<string, unknown> | null {
  const obj = optionalJsonObject(value)
  if (obj == null) return null
  const mode = assertEnum(obj.mode, PRICING_MODES, 'pricingDefaults.mode')
  return {
    mode,
    defaultBps: optionalInteger(obj.defaultBps, { min: 0, max: 10000 }),
    defaultProfitCents: validateAwsIntegerCents(obj.defaultProfitCents, 'pricingDefaults.defaultProfitCents'),
    minProfitCents: validateAwsIntegerCents(obj.minProfitCents, 'pricingDefaults.minProfitCents'),
    maxProfitCents: validateAwsIntegerCents(obj.maxProfitCents, 'pricingDefaults.maxProfitCents'),
    singleChargeCode: optionalString(obj.singleChargeCode, 50),
    distribution: optionalString(obj.distribution, 100),
    gpSplitBps: optionalInteger(obj.gpSplitBps, { min: 0, max: 10000 }),
  }
}

function validateQuotingDefaults(value: unknown): Record<string, unknown> | null {
  const obj = optionalJsonObject(value)
  if (obj == null) return null
  const portalStatusMask = optionalStringArray(obj.portalStatusMask, 50)
  const blockedLtlCarrierIds = optionalStringArray(obj.blockedLtlCarrierIds, 100)
  const selfQuoteCarrierIds = optionalStringArray(obj.selfQuoteCarrierIds, 100)
  return {
    defaultMode: optionalString(obj.defaultMode, 50),
    hoursToQuote: optionalInteger(obj.hoursToQuote, { min: 0 }),
    notes: optionalString(obj.notes, 4000),
    portalLtlDispatchMode: optionalString(obj.portalLtlDispatchMode, 50),
    portalStatusMask,
    blockedLtlCarrierIds,
    selfQuoteCarrierIds,
  }
}

function validateVisibilityPrefs(value: unknown): Record<string, unknown> | null {
  const obj = optionalJsonObject(value)
  if (obj == null) return null
  return {
    milestoneEmails: optionalBoolean(obj.milestoneEmails) ?? false,
    sharedTrackingLink: optionalBoolean(obj.sharedTrackingLink) ?? false,
    shipperPortal: optionalBoolean(obj.shipperPortal) ?? false,
  }
}

const ALLOWED_FIELD_KEYS: Record<string, true> = Object.fromEntries(
  REQUIRED_FIELD_CATALOG.map((f) => [f.key, true]),
)

function validateRequiredLoadFields(value: unknown): string[] | null {
  const arr = optionalStringArray(value, 50)
  if (arr == null) return null
  for (const key of arr) {
    if (!ALLOWED_FIELD_KEYS[key]) throw new Error(`Unknown required-load field: ${key}`)
  }
  return arr
}

function assertFlowInt(value: unknown, label: string, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (value === undefined || value === null || !Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${label} must be ${min}–${max}`)
  }
  return Math.round(n)
}

function validateCheckCallPlan(value: unknown): Record<string, unknown> | null {
  const obj = optionalJsonObject(value)
  if (obj == null) return null
  const interval = assertFlowInt(obj.intervalHours, 'checkCallPlan.intervalHours', 1, 24)
  const escalate = assertFlowInt(obj.escalateAfterMinutes, 'checkCallPlan.escalateAfterMinutes', 5, 1440)
  const channels = optionalStringArray(obj.channels, 10)
  const milestones = optionalStringArray(obj.milestones, 20)
  for (const ch of channels ?? []) {
    if (!CHECK_CALL_CHANNELS.includes(ch as CheckCallChannel)) {
      throw new Error(`Unknown check-call channel: ${ch}`)
    }
  }
  for (const ms of milestones ?? []) {
    if (!CHECK_CALL_MILESTONES.includes(ms as CheckCallMilestone)) {
      throw new Error(`Unknown check-call milestone: ${ms}`)
    }
  }
  return {
    intervalHours: interval,
    escalateAfterMinutes: escalate,
    channels: channels?.length ? channels : [...DEFAULT_CHECK_CALL_PLAN.channels],
    milestones: milestones?.length ? milestones : [...DEFAULT_CHECK_CALL_PLAN.milestones],
    emailDispatcher: optionalBoolean(obj.emailDispatcher) ?? true,
  }
}

function assertBasisPoints(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 9999) {
    throw new Error(`${label} must be 0–9999 basis points`)
  }
  return Math.round(n)
}

function validateMarginTargetBpsByMode(value: unknown): Record<string, number> | null {
  const obj = optionalJsonObject(value)
  if (obj == null) return null
  const out: Record<string, number> = {}
  for (const [mode, raw] of Object.entries(obj)) {
    const n = assertBasisPoints(raw, `marginTargetBpsByMode.${mode}`)
    if (n != null) out[mode.toUpperCase()] = n
  }
  return Object.keys(out).length ? out : null
}

function throwIfFloorAboveTarget(target: number | null, floor: number | null, labels: { target: string; floor: string }): void {
  if (target != null && floor != null && floor > target) {
    throw new Error(`${labels.floor} cannot be above ${labels.target}`)
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function newId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`
}

/** ES2020 lib lacks the ErrorOptions constructor; attach the cause explicitly. */
function conflictError(itemLabel: string, cause: unknown): Error {
  const error = new Error(`This ${itemLabel} was changed by someone else — reload and try again.`)
  ;(error as Error & { cause?: unknown }).cause = cause
  return error
}

// ── Normalization ─────────────────────────────────────────────────────────────
// `normalizeName` / `normalizeAddress` / `AddressShape` live in `_shared/directoryKeys.ts` (the import engine shares them).

// ── Geocode token verification ───────────────────────────────────────────────

function base64UrlDecode(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

function verifyGeocodeToken(token: string): { lat: number; lng: number; placeId: string; geocodedAt: string; geocodeExpiresAt: string } {
  if (!GEOCODE_TOKEN_SECRET) throw new Error('Geocode token secret is not configured')
  if (!token || typeof token !== 'string') throw new Error('Invalid geocode token')
  const parts = token.split('.')
  if (parts.length !== 2) throw new Error('Malformed geocode token')
  const [payloadB64, sigB64] = parts
  const payloadJson = base64UrlDecode(payloadB64).toString('utf8')
  // Same bytes tms-geocode signed: the JSON payload (see tms-geocode/handler.ts signGeocodePayload).
  const computed = createHmac('sha256', GEOCODE_TOKEN_SECRET).update(payloadJson, 'utf8').digest()
  const provided = base64UrlDecode(sigB64)
  if (computed.length !== provided.length || !timingSafeEqual(computed, provided)) {
    throw new Error('Geocode token signature mismatch')
  }
  const payload = JSON.parse(payloadJson) as Record<string, unknown>
  const lat = optionalFloat(payload.lat)
  const lng = optionalFloat(payload.lng)
  const placeId = assertString(String(payload.placeId ?? ''), 'placeId')
  const geocodedAt = assertString(String(payload.geocodedAt ?? ''), 'geocodedAt')
  const geocodeExpiresAt = assertString(String(payload.geocodeExpiresAt ?? ''), 'geocodeExpiresAt')
  if (lat == null || lng == null) throw new Error('Geocode token missing coordinates')
  if (geocodeExpiresAt <= nowIso()) throw new Error('Geocode token has expired')
  return { lat, lng, placeId, geocodedAt, geocodeExpiresAt }
}

// ── DynamoDB helpers ─────────────────────────────────────────────────────────

async function getById(tableName: string, id: string): Promise<Record<string, unknown> | null> {
  if (!tableName) throw new Error('Table name is not configured')
  const result = await dynamo.send(new GetItemCommand({ TableName: tableName, Key: marshall({ id }), ConsistentRead: true }))
  if (!result.Item) return null
  return unmarshall(result.Item)
}

async function getDivisionByKey(key: string): Promise<Record<string, unknown> | null> {
  if (!DIVISION_TABLE_NAME) throw new Error('Division table name is not configured')
  const result = await dynamo.send(new GetItemCommand({ TableName: DIVISION_TABLE_NAME, Key: marshall({ key }), ConsistentRead: true }))
  if (!result.Item) return null
  return unmarshall(result.Item)
}

async function getSettings(): Promise<Record<string, unknown> | null> {
  if (!SETTINGS_TABLE_NAME) throw new Error('Settings table name is not configured')
  const result = await dynamo.send(new GetItemCommand({ TableName: SETTINGS_TABLE_NAME, Key: marshall({ id: 'default' }), ConsistentRead: true }))
  if (!result.Item) return null
  return unmarshall(result.Item)
}

/** Every customer that has not been merged away, active or not: what a new customer may not duplicate. */
async function scanUnmergedCustomers(): Promise<Record<string, unknown>[]> {
  if (!CUSTOMER_TABLE_NAME) throw new Error('Customer table name is not configured')
  const items: Record<string, unknown>[] = []
  let lastKey: Record<string, AttributeValue> | undefined
  do {
    const result = await dynamo.send(
      new ScanCommand({
        TableName: CUSTOMER_TABLE_NAME,
        FilterExpression: 'attribute_not_exists(mergedIntoId) OR mergedIntoId = :noMerge',
        ExpressionAttributeValues: { ':noMerge': { NULL: true } },
        ProjectionExpression: 'id, #n, aliases, mcNumber, dotNumber, mergedIntoId',
        ExpressionAttributeNames: { '#n': 'name' },
        ExclusiveStartKey: lastKey,
        Limit: 500,
      }),
    )
    if (result.Items) items.push(...result.Items.map((i) => unmarshall(i)))
    lastKey = result.LastEvaluatedKey
  } while (lastKey)
  return items
}

function isOwnerOrAdminCaller(caller: Caller): boolean {
  return caller.email === OWNER_EMAIL || (caller.groups ?? []).includes(ADMIN_GROUP)
}

async function scanActiveCustomers(): Promise<Record<string, unknown>[]> {
  if (!CUSTOMER_TABLE_NAME) throw new Error('Customer table name is not configured')
  const items: Record<string, unknown>[] = []
  let lastKey: Record<string, AttributeValue> | undefined
  do {
    const result = await dynamo.send(
      new ScanCommand({
        TableName: CUSTOMER_TABLE_NAME,
        // A Lambda-written row carries mergedIntoId = NULL, and a NULL attribute EXISTS in DynamoDB.
        FilterExpression: '(attribute_not_exists(active) OR active = :active) AND (attribute_not_exists(mergedIntoId) OR mergedIntoId = :noMerge)',
        ExpressionAttributeValues: { ':active': { BOOL: true }, ':noMerge': { NULL: true } },
        ExclusiveStartKey: lastKey,
        Limit: 500,
      }),
    )
    if (result.Items) items.push(...result.Items.map((i) => unmarshall(i)))
    lastKey = result.LastEvaluatedKey
  } while (lastKey)
  return items
}

async function scanActiveLocations(): Promise<Record<string, unknown>[]> {
  if (!LOCATION_TABLE_NAME) throw new Error('Location table name is not configured')
  const items: Record<string, unknown>[] = []
  let lastKey: Record<string, AttributeValue> | undefined
  do {
    const result = await dynamo.send(
      new ScanCommand({
        TableName: LOCATION_TABLE_NAME,
        // A Lambda-written row carries mergedIntoId = NULL, and a NULL attribute EXISTS in DynamoDB.
        FilterExpression: '(attribute_not_exists(active) OR active = :active) AND (attribute_not_exists(mergedIntoId) OR mergedIntoId = :noMerge)',
        ExpressionAttributeValues: { ':active': { BOOL: true }, ':noMerge': { NULL: true } },
        ExclusiveStartKey: lastKey,
        Limit: 500,
      }),
    )
    if (result.Items) items.push(...result.Items.map((i) => unmarshall(i)))
    lastKey = result.LastEvaluatedKey
  } while (lastKey)
  return items
}

async function scanLoads(): Promise<Record<string, unknown>[]> {
  if (!LOAD_TABLE_NAME) throw new Error('Load table name is not configured')
  const items: Record<string, unknown>[] = []
  let lastKey: Record<string, AttributeValue> | undefined
  do {
    const result = await dynamo.send(new ScanCommand({ TableName: LOAD_TABLE_NAME, ExclusiveStartKey: lastKey, Limit: 1000 }))
    if (result.Items) items.push(...result.Items.map((i) => unmarshall(i)))
    lastKey = result.LastEvaluatedKey
  } while (lastKey)
  return items
}

/** `stops` is AWSJSON: a list once AppSync parsed it, but a raw JSON string if a client double-encoded. */
function loadStops(load: Record<string, unknown>): StopShape[] {
  let v = load.stops
  for (let i = 0; i < 4 && typeof v === 'string'; i++) { try { v = JSON.parse(v) } catch { break } }
  return Array.isArray(v) ? v.filter((s): s is StopShape => !!s && typeof s === 'object') : []
}

function hasStopWithLocationId(load: Record<string, unknown>, locationId: string): boolean {
  return loadStops(load).some((s) => s.locationId === locationId)
}

// ── CAS helpers ───────────────────────────────────────────────────────────────

function updatedAtCondition(expectedUpdatedAt: string): { updatedAt: { eq: string } } | { updatedAt: { attributeExists: false } } {
  if (!expectedUpdatedAt) return { updatedAt: { attributeExists: false } }
  return { updatedAt: { eq: expectedUpdatedAt } }
}

function buildDynamoCasCondition(values: Record<string, AttributeValue>, expectedUpdatedAt: string): string {
  values[':casExpectedUpdatedAt'] = { S: expectedUpdatedAt }
  values[':casEmpty'] = { S: '' }
  return '((attribute_exists(updatedAt) AND updatedAt = :casExpectedUpdatedAt) OR (attribute_not_exists(updatedAt) AND :casExpectedUpdatedAt = :casEmpty))'
}

function assertExpectedUpdatedAt(input: Record<string, unknown>): string {
  const value = assertDefined(input.expectedUpdatedAt, 'expectedUpdatedAt')
  if (typeof value !== 'string') throw new Error('expectedUpdatedAt must be a string')
  return value
}

// ── Stop / legacy mirror helpers ──────────────────────────────────────────────

interface StopShape {
  id?: string
  type?: string
  name?: string | null
  city?: string | null
  appt?: string
  apptType?: string | null
  apptEnd?: string | null
  driverId?: string | null
  colorKey?: string | null
  sequence?: number
  locationId?: string | null
  address?: Record<string, unknown> | null
  refs?: unknown[] | null
  contact?: Record<string, unknown> | null
  arrivedAt?: string | null
  departedAt?: string | null
  pieces?: number | null
  weightLbs?: number | null
  instructions?: string | null
  [key: string]: unknown
}

function deriveLegacyFields(stops: StopShape[]): Record<string, unknown> {
  if (stops.length === 0) return {}
  const pickups = stops.filter((s) => s.type === 'pickup').sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
  const deliveries = stops.filter((s) => s.type === 'delivery').sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
  const firstPickup = pickups[0] ?? stops[0]
  const lastDelivery = deliveries[deliveries.length - 1] ?? stops[stops.length - 1]
  return {
    pickupAppt: firstPickup.appt ?? '',
    pickupApptEnd: firstPickup.apptEnd ?? null,
    pickupApptType: firstPickup.apptType ?? null,
    deliveryAppt: lastDelivery.appt ?? '',
    deliveryApptEnd: lastDelivery.apptEnd ?? null,
    deliveryApptType: lastDelivery.apptType ?? null,
    originName: firstPickup.name ?? null,
    originCity: firstPickup.city ?? null,
    destinationName: lastDelivery.name ?? null,
    destinationCity: lastDelivery.city ?? null,
    pickupDriverId: firstPickup.driverId ?? null,
    deliveryDriverId: lastDelivery.driverId ?? null,
  }
}

// ── Customer actions ───────────────────────────────────────────────────────────

function isLeadStatus(status: CustomerStatus | null): boolean {
  if (status == null) return false
  return ['NEW', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NURTURING'].includes(status)
}

function isInactiveStatus(status: CustomerStatus | null): boolean {
  return status === 'CLOSED' || status === 'BLOCKED'
}

function deriveActiveFromStatus(status: CustomerStatus | null): boolean {
  if (status == null) return true
  return !isInactiveStatus(status)
}

interface BillingFieldsState {
  billingMethod: BillingMethod | null
  apEmail: string | null
  apEmailsExtra: string[] | null
  noaEmail: string | null
  invoiceCopyEmails: string[] | null
  billingNeedsReview: string | null
}

/**
 * Step AW stage D. Absent keys keep the stored value (a save of another field, or the EDI patch that sends the
 * whole record back, never clears them). When a person changes the method, AP e-mail or copy list the review flag
 * is cleared unless the request names a different one. Validation only runs when the billing fields change, so a
 * customer with a flagged import can still be edited for anything else.
 */
function resolveBillingFields(
  input: Record<string, unknown>,
  existing: Record<string, unknown> | null,
  isCreate: boolean,
): { after: BillingFieldsState; before: BillingFieldsState; changed: boolean } {
  const before: BillingFieldsState = {
    billingMethod: (existing?.billingMethod as BillingMethod | undefined) ?? null,
    apEmail: (existing?.apEmail as string | undefined) ?? null,
    apEmailsExtra: (existing?.apEmailsExtra as string[] | undefined) ?? null,
    noaEmail: (existing?.noaEmail as string | undefined) ?? null,
    invoiceCopyEmails: (existing?.invoiceCopyEmails as string[] | undefined) ?? null,
    billingNeedsReview: (existing?.billingNeedsReview as string | undefined) ?? null,
  }
  const method = 'billingMethod' in input ? optionalEnumStrict(input.billingMethod, BILLING_METHODS, 'billingMethod') : before.billingMethod
  // The AUTO SHIPPER customer is never factored (Ryne 2026-11-27): FACTOR cannot be chosen for it, however the save arrives.
  if (
    method === 'FACTOR' &&
    isAutoShipperCustomer({
      name: typeof input.name === 'string' ? input.name : (existing?.name as string | undefined),
      invoiceChannel: 'invoiceChannel' in input ? (input.invoiceChannel as string | null | undefined) : (existing?.invoiceChannel as string | null | undefined),
    })
  ) {
    throw new Error('Auto shipper invoices are never factored, so its billing method cannot be Factor.')
  }
  const apRaw = 'apEmail' in input ? optionalString(input.apEmail, 254) : before.apEmail
  const noaRaw = 'noaEmail' in input ? optionalString(input.noaEmail, 254) : before.noaEmail
  const extraRaw = 'apEmailsExtra' in input ? optionalStringArray(input.apEmailsExtra, 254) : before.apEmailsExtra
  const copyRaw = 'invoiceCopyEmails' in input ? optionalStringArray(input.invoiceCopyEmails, 254) : before.invoiceCopyEmails
  const copy = copyRaw ? [...new Set(copyRaw.map((e) => e.toLowerCase()))] : null
  // A pasted "a@x.com, b@x.com" in either field becomes one address per entry: the first is the main AP e-mail,
  // the rest go to the extras (src/lib/apEmails.ts). Extras are lowercased, de-duplicated, never repeat the main one.
  const apTokens = splitEmailText(apRaw)
  const apLower = apTokens[0] ?? null
  const extraTokens = [...apTokens.slice(1), ...(extraRaw ?? []).flatMap((e) => splitEmailText(e))]
  const extra = extraRaw || apTokens.length > 1 ? [...new Set(extraTokens)].filter((e) => e !== apLower) : null
  const after: BillingFieldsState = {
    billingMethod: method,
    apEmail: apLower,
    apEmailsExtra: extra && extra.length > 0 ? extra : null,
    noaEmail: noaRaw ? noaRaw.toLowerCase() : null,
    invoiceCopyEmails: copy && copy.length > 0 ? copy : null,
    billingNeedsReview: 'billingNeedsReview' in input ? optionalString(input.billingNeedsReview, 500) : before.billingNeedsReview,
  }
  const changed =
    after.billingMethod !== before.billingMethod ||
    after.apEmail !== before.apEmail ||
    JSON.stringify(after.apEmailsExtra) !== JSON.stringify(before.apEmailsExtra) ||
    after.noaEmail !== before.noaEmail ||
    JSON.stringify(after.invoiceCopyEmails) !== JSON.stringify(before.invoiceCopyEmails)
  if (changed || (isCreate && (after.billingMethod || after.apEmail || after.invoiceCopyEmails))) {
    // A customer whose Load Review list unticks "AP e-mail" (AUTO SHIPPER) saves as MANUAL without one; never when factored.
    const reviewRequirements = 'reviewRequirements' in input ? input.reviewRequirements : existing?.reviewRequirements
    const errors = validateBillingFields(after, {
      apEmailRequired: customerApEmailRequired({ reviewRequirements: Array.isArray(reviewRequirements) ? (reviewRequirements as string[]) : null, billingMethod: after.billingMethod }, null),
    })
    const first = Object.values(errors)[0]
    if (first) throw new Error(first)
    if (after.billingNeedsReview === before.billingNeedsReview) after.billingNeedsReview = null
  }
  return { after, before, changed: changed || (isCreate && (after.billingMethod != null || after.apEmail != null || after.invoiceCopyEmails != null)) }
}

async function auditBillingChange(id: string, name: string, billing: { before: BillingFieldsState; after: BillingFieldsState; changed: boolean }, caller: Caller): Promise<void> {
  if (!billing.changed) return
  await writeAudit('CUSTOMER', id, 'BILLING_METHOD_SET', caller, { name, before: billing.before, after: billing.after })
}


/**
 * Ryne's New Customer rules, applied on CREATE only. A create must carry a name, an address, a billing
 * method (no default), a default rev division (ASSETS when absent, and a real top-level OwnershipDivision), a valid
 * AP e-mail 1 and valid copy-to e-mails; invoices@bcatcorp.com is forced into the stored copy list whatever the
 * client sent. Lead-stage creates (the spot-quote prospect) and the CSV importer are exempt: they are not
 * billable customers yet and bring their own defaults. Edits never come through here.
 */
async function applyNewCustomerRules(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { ...input }
  const division = typeof input.defaultDivisionKey === 'string' && input.defaultDivisionKey.trim()
    ? input.defaultDivisionKey.trim()
    : DEFAULT_NEW_CUSTOMER_DIVISION
  out.defaultDivisionKey = division
  const copy = Array.isArray(input.invoiceCopyEmails) ? input.invoiceCopyEmails.map((e) => String(e)) : []
  out.invoiceCopyEmails = withRequiredCopyEmail(copy)
  // An unknown method keeps its own enum error from resolveBillingFields' shared check.
  const method = optionalEnumStrict(input.billingMethod, BILLING_METHODS, 'billingMethod')
  const address = input.billingAddress
  const problems = newCustomerProblems({
    name: typeof input.name === 'string' ? input.name : null,
    billingAddress: address && typeof address === 'object' && !Array.isArray(address) ? address as Record<string, string | null> : null,
    billingMethod: method,
    defaultDivisionKey: division,
    apEmail: typeof input.apEmail === 'string' ? input.apEmail : null,
    invoiceCopyEmails: out.invoiceCopyEmails as string[],
  })
  if (problems.length) throw new Error(`Missing or invalid customer fields: ${problems.map((p) => `${p.label} (${p.message})`).join('; ')}`)
  const rows = await listDivisionRows()
  const pool: Array<{ code: string; parentId?: string | null; active?: boolean }> = rows.length ? rows : SEED_DIVISIONS
  if (!pool.some((d) => d.code === division && !d.parentId && d.active !== false)) {
    throw new Error(`Default rev division must be an active top-level division: ${division}`)
  }
  return out
}

/**
 * Fields a patch never takes from the stored row: they are worked out on every save (identity,
 * status, timestamps), or already keep the stored value when the request leaves them out (billing
 * e-mails and method, tracking, customer type, AI memory).
 */
const PATCH_COMPUTED_FIELDS = new Set([
  'id', 'name', 'normalizedName', 'active', 'status', 'statusReason', 'statusChangedAt', 'statusChangedBy',
  'replacementCustomerId', 'mergedIntoId', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy',
  'billingMethod', 'apEmail', 'apEmailsExtra', 'noaEmail', 'invoiceCopyEmails', 'billingNeedsReview',
  'customerType', 'defaultTrackerId', 'trackingAutomation', 'trackingMode', 'trackingMethod', 'driverSmsTarget', 'aiMemory',
])

/** A patch save: every field the request did not carry is put back to what is stored, so nothing is cleared by omission. */
export function overlayStoredFields(item: Record<string, unknown>, stored: Record<string, unknown>, patchKeys: ReadonlySet<string>): void {
  for (const key of Object.keys(item)) {
    if (patchKeys.has(key) || PATCH_COMPUTED_FIELDS.has(key)) continue
    item[key] = stored[key] ?? null
  }
}

async function upsertCustomer(
  rawInput: Record<string, unknown>,
  caller: Caller,
  opts: { imported?: boolean } = {},
): Promise<Record<string, unknown>> {
  // A patch (Load Review's rail) carries only the fields it changes. Every other field keeps what is
  // stored (see the overlay after `item` is built); the name is the stored one unless the patch renames.
  // An edit of an existing customer that carries no name can only be a partial change: it is treated as a patch, so a
  // caller that forgets the flag gets "keep everything not sent" instead of a refusal ("name must be a string").
  const isPartialEdit = rawInput.patch !== true && typeof rawInput.id === 'string' && rawInput.id !== '' && !('name' in rawInput)
  const patchKeys = rawInput.patch === true || isPartialEdit ? new Set(Object.keys(rawInput)) : null
  let patchBase: Record<string, unknown> | null = null
  if (patchKeys) {
    if (typeof rawInput.id !== 'string' || !rawInput.id) throw new Error('A customer patch needs the customer id')
    patchBase = await getById(CUSTOMER_TABLE_NAME, rawInput.id)
    if (!patchBase) throw new Error(`Customer not found: ${rawInput.id}`)
    if (!('name' in rawInput)) rawInput = { ...rawInput, name: patchBase.name }
    // A patch only writes the fields it carries, so it is checked against the row as read just now, not against the copy the
    // rail loaded minutes ago: another save of other fields in between is not a conflict.
    rawInput = { ...rawInput, expectedUpdatedAt: patchBase.updatedAt }
  }
  let input = rawInput
  const name = assertString(input.name, 'name')
  const normalizedName = normalizeName(name)
  const aliases = optionalStringArray(input.aliases, 255)
  const normalizedAliases = aliases?.map(normalizeName) ?? []
  const allNames = [normalizedName, ...normalizedAliases]

  let id: string
  let isCreate = false
  let existing: Record<string, unknown> | null
  if (typeof input.id === 'string' && input.id) {
    id = input.id
    existing = await getById(CUSTOMER_TABLE_NAME, id)
    if (!existing) throw new Error(`Customer not found: ${id}`)
  } else {
    // A create never silently adopts an existing record — the duplicate check below
    // rejects collisions and the client shows its review step with the candidate.
    existing = null
    id = newId()
    isCreate = true
    if (!opts.imported) assertMayCreate(caller)
  }

  const enforceNewRules = isCreate && !opts.imported && !isLeadStatus(optionalEnumStrict(rawInput.status, CUSTOMER_STATUSES, 'status'))
  if (enforceNewRules) input = await applyNewCustomerRules(rawInput)

  const existingStatus = (existing?.status as CustomerStatus | undefined) ?? null

  if (existing) {
    if (existing.mergedIntoId) throw new Error('Cannot edit a merged customer')
    // Legacy archived rows (no status, active=false) require explicit reactivation.
    // Once a status exists, active is derived and edits go through SET_CUSTOMER_STATUS.
    if (existingStatus == null && existing.active === false && input.active !== true) {
      throw new Error('Cannot edit an archived customer; unarchive via another action')
    }
  }

  // Status may only change through SET_CUSTOMER_STATUS.
  if (!isCreate && input.status !== undefined) {
    const requested = optionalEnumStrict(input.status, CUSTOMER_STATUSES, 'status')
    if (requested !== existingStatus) {
      throw new Error('Change status with SET_CUSTOMER_STATUS')
    }
  }

  // Ryne 2026-11-12: a create never makes a duplicate. MC, DOT and the suffix-blind name are
  // checked against EVERY customer that is not merged away (inactive ones too); only an admin,
  // giving a reason, may create a genuinely different company that shares a name.
  const overrideReason = optionalString(rawInput.duplicateOverrideReason, 500)?.trim() || null
  if (overrideReason && !isOwnerOrAdminCaller(caller)) throw new Error('Forbidden: creating a duplicate customer requires owner or ADMIN')
  let duplicateOverridden: CustomerDuplicate | null = null
  if (isCreate && !opts.imported) {
    const dup = findDuplicateCustomer(
      { name, mcNumber: optionalString(input.mcNumber, 50), dotNumber: optionalString(input.dotNumber, 50) },
      (await scanUnmergedCustomers()) as unknown as ExistingCustomerLike[],
    )
    if (dup && !overrideReason) throw new Error(duplicateCustomerMessage(dup))
    if (dup && dup.reason !== 'NAME') throw new Error(`${duplicateCustomerMessage(dup)} — an MC or DOT number cannot be shared`)
    duplicateOverridden = dup
  } else if (!isCreate && existing) {
    // An edit may not move a customer onto another customer's MC or DOT.
    const changedMc = optionalString(input.mcNumber, 50)
    const changedDot = optionalString(input.dotNumber, 50)
    const probe = {
      mcNumber: changedMc && authorityDigits(changedMc) !== authorityDigits(existing.mcNumber as string | undefined) ? changedMc : null,
      dotNumber: changedDot && authorityDigits(changedDot) !== authorityDigits(existing.dotNumber as string | undefined) ? changedDot : null,
    }
    if (probe.mcNumber || probe.dotNumber) {
      const dup = findDuplicateCustomer(probe, (await scanUnmergedCustomers()) as unknown as ExistingCustomerLike[], { excludeId: id })
      if (dup) throw new Error(duplicateCustomerMessage(dup))
    }
  }

  const others = duplicateOverridden ? [] : (await scanActiveCustomers()).filter((c) => c.id !== id)
  for (const other of others) {
    const otherNames = [normalizeName(String(other.name ?? '')), ...((other.aliases as string[] | undefined) ?? []).map(normalizeName)]
    if (allNames.some((n) => otherNames.includes(n))) {
      throw new Error(`Duplicate customer name: ${other.name} (id ${other.id}) — pick the existing record or add the name as its alias`)
    }
  }

  // ── JSON array validation (order matters: bill-to IDs are referenced by contacts) ─
  const { items: billToParties, ids: billToIds } = validateBillToParties(input.billToParties)
  const contacts = validateCustomerContacts(input.contacts, billToIds)
  const requiredReferences = validateRequiredReferences(input.requiredReferences)
  const chargeCodeOverrides = validateChargeCodeOverrides(input.chargeCodeOverrides)
  const defaultCharges = validateDefaultCharges(input.defaultCharges)
  const pricingDefaults = validatePricingDefaults(input.pricingDefaults)
  const quotingDefaults = validateQuotingDefaults(input.quotingDefaults)
  const visibilityPrefs = validateVisibilityPrefs(input.visibilityPrefs)

  // ── Step P3 — flow defaults ────────────────────────────────────────────────
  const marginTargetBps = assertBasisPoints(input.marginTargetBps, 'marginTargetBps')
  const marginFloorBps = assertBasisPoints(input.marginFloorBps, 'marginFloorBps')
  throwIfFloorAboveTarget(marginTargetBps, marginFloorBps, { target: 'marginTargetBps', floor: 'marginFloorBps' })
  const requiredLoadFields = validateRequiredLoadFields(input.requiredLoadFields)
  const checkCallPlan = validateCheckCallPlan(input.checkCallPlan)
  const trackingAutomation = input.trackingAutomation == null ? null : validateAutomationPatch(input.trackingAutomation)

  // ── Admin-only credit fields ───────────────────────────────────────────────
  const isAdmin = caller.email === OWNER_EMAIL || (caller.groups ?? []).includes(ADMIN_GROUP)
  const creditFields = ['creditLimitCents', 'creditHoldFlag', 'freeCreditRequired', 'creditUsageWarningBps', 'maxDaysLate'] as const
  // Step I. `claim-CREDIT_LIMIT_EDIT` is the one claim these fields answer to: a
  // credit manager who is not an admin sets limits, and nothing else admin-only.
  const mayEditCredit = isAdmin || (caller.groups ?? []).includes('claim-CREDIT_LIMIT_EDIT')
  for (const field of creditFields) {
    // The form's own default limit is not a privileged edit: a new customer gets it whoever creates it.
    const isDefaultLimit = enforceNewRules && field === 'creditLimitCents' && input[field] === DEFAULT_NEW_CUSTOMER_CREDIT_LIMIT_CENTS
    if (input[field] !== undefined && !mayEditCredit && !isDefaultLimit) {
      const existingValue = existing?.[field]
      const requestedValue = field === 'creditLimitCents'
        ? validateAwsIntegerCents(input[field], field)
        : field === 'creditUsageWarningBps'
          ? optionalInteger(input[field], { min: 0, max: 10000 })
          : field === 'maxDaysLate'
            ? optionalInteger(input[field], { min: 0 })
            : optionalBoolean(input[field])
      const coerceBoolean = (field === 'creditHoldFlag' || field === 'freeCreditRequired')
      const normalizedRequested = coerceBoolean ? (requestedValue ?? false) : requestedValue
      const normalizedExisting = coerceBoolean ? (existingValue ?? false) : (existingValue ?? null)
      if (JSON.stringify(normalizedRequested) !== JSON.stringify(normalizedExisting)) {
        throw new Error(`Forbidden: ${field} requires owner or ADMIN`)
      }
    }
  }

  // ── Status defaults and approvals ──────────────────────────────────────────
  const settings = await getSettings()
  const requireApproval = settings?.requireCustomerApproval === true

  let status: CustomerStatus | null = null
  if (isCreate) {
    const requested = optionalEnumStrict(input.status, CUSTOMER_STATUSES, 'status')
    if (requested != null) {
      status = requested
    } else if (input.active === false) {
      // The form's Active switch, off: the customer is created inactive.
      status = 'CLOSED'
    } else {
      // No status requested: default to ACTIVE, or PENDING if approval is required
      // and the caller is not an owner/admin or primary owner of this account.
      const autoActive = !requireApproval || isAdmin
      status = autoActive ? 'ACTIVE' : 'PENDING'
    }
  }
  // Updates keep existingStatus (status changes are handled by SET_CUSTOMER_STATUS).
  const finalStatus = isCreate ? status : existingStatus
  const active = finalStatus != null ? deriveActiveFromStatus(finalStatus) : (optionalBoolean(input.active) ?? true)

  const now = nowIso()
  const billing = resolveBillingFields(input, existing, isCreate)
  // Step K — the standing notes the AI agents read before they propose anything for
  // this customer. Human-edited here and nowhere else; the agent only reads it.
  const aiMemory = validatePartyMemory(input.aiMemory, existing?.aiMemory, caller.email, now)
  const item: Record<string, unknown> = {
    id,
    name,
    contactName: optionalString(input.contactName, 255),
    contactEmail: optionalString(input.contactEmail, 254),
    contactPhone: optionalString(input.contactPhone, 50),
    notes: optionalString(input.notes, 4000),
    mcNumber: optionalString(input.mcNumber, 50),
    dotNumber: optionalString(input.dotNumber, 50),
    // Ryne 2026-11-14: only a broker we factor needs an MC. Unset stays unset (shown as "needs a type").
    customerType: 'customerType' in input
      ? optionalEnum(input.customerType, CUSTOMER_TYPES, 'customerType')
      : (existing?.customerType as string | undefined) ?? null,
    billingEmail: optionalString(input.billingEmail, 254),
    billingContactName: optionalString(input.billingContactName, 255),
    billingPhone: optionalString(input.billingPhone, 50),
    billingAddress: optionalJsonObject(input.billingAddress),
    paymentTermsDays: resolvePaymentTermsDays(input.paymentTermsDays, existing?.paymentTermsDays, isCreate),
    creditLimitCents: validateAwsIntegerCents(
      input.creditLimitCents === undefined && enforceNewRules ? DEFAULT_NEW_CUSTOMER_CREDIT_LIMIT_CENTS : input.creditLimitCents,
      'creditLimitCents',
    ),
    creditHoldFlag: optionalBoolean(input.creditHoldFlag),
    requiredDocsForInvoice: optionalStringArray(input.requiredDocsForInvoice, 50),
    reviewRequirements: validateReviewRequirements(input.reviewRequirements),
    defaultDivisionKey: optionalString(input.defaultDivisionKey, 50),
    defaultSalesRepId: optionalString(input.defaultSalesRepId, 100),
    aliases,
    normalizedName,
    active,
    // Unset stays null: the /batory/i name fallback remains in force until an admin decides.
    apptWorkflow: optionalEnum(input.apptWorkflow, ['NONE', 'BATORY'] as const, 'apptWorkflow'),
    // Auto shipper: invoiced through Square. An admin decision (it changes how every shipment for the customer is billed);
    // anyone else keeps what is already there.
    invoiceChannel: isAdmin
      ? optionalEnum(input.invoiceChannel, ['SQUARE'] as const, 'invoiceChannel')
      : ((existing?.invoiceChannel as string | undefined) ?? null),
    mergedIntoId: undefined,

    // Customer v2
    status: finalStatus,
    statusReason: isCreate ? null : (existing?.statusReason as string | undefined) ?? null,
    statusChangedAt: isCreate ? null : (existing?.statusChangedAt as string | undefined) ?? null,
    statusChangedBy: isCreate ? null : (existing?.statusChangedBy as string | undefined) ?? null,
    replacementCustomerId: isCreate ? null : (existing?.replacementCustomerId as string | undefined) ?? null,
    leadSource: optionalString(input.leadSource, 100),
    industry: optionalString(input.industry, 100),
    serviceTier: optionalString(input.serviceTier, 100),
    website: optionalString(input.website, 255),
    freeCreditRequired: optionalBoolean(input.freeCreditRequired),
    creditUsageWarningBps: optionalInteger(input.creditUsageWarningBps, { min: 0, max: 10000 }),
    maxDaysLate: optionalInteger(input.maxDaysLate, { min: 0 }),
    contacts,
    billToParties,
    requiredReferences,
    chargeCodeOverrides,
    defaultCharges,
    pricingDefaults,
    quotingDefaults,
    invoiceFrequency: optionalEnumStrict(input.invoiceFrequency, INVOICE_FREQUENCIES, 'invoiceFrequency'),
    gpSplitBps: optionalInteger(input.gpSplitBps, { min: 0, max: 10000 }),
    rateConTerms: optionalString(input.rateConTerms, 8000),
    visibilityPrefs,
    teamKey: optionalString(input.teamKey, 100),
    operatedById: optionalString(input.operatedById, 100),
    accountOwnerIds: optionalStringArray(input.accountOwnerIds, 100),

    // Step J — the ids this customer is known by in an outside system. Stored
    // now; the syncs that read them are stubs until those providers are live.
    project44CustomerId: optionalString(input.project44CustomerId, 100),
    hubspotId: optionalString(input.hubspotId, 100),
    haulpayDebtorId: optionalString(input.haulpayDebtorId, 100),
    ediSettings: optionalJsonObject(input.ediSettings),
    aiMemory,

    // Step P3 — flow defaults (customer override of TmsSettings).
    defaultCarrierTeamKey: optionalString(input.defaultCarrierTeamKey, 100),
    defaultCarrierRepId: optionalString(input.defaultCarrierRepId, 100),
    marginTargetBps,
    marginFloorBps,
    quoteAutoReply: optionalBoolean(input.quoteAutoReply),
    requiredLoadFields,
    checkCallPlan,
    // Step V — the tracker a new shipment inherits, and the automation policy override.
    // Absent keys keep what is stored so a patch that predates the fields never clears them.
    defaultTrackerId: 'defaultTrackerId' in input ? optionalString(input.defaultTrackerId, 100) : (existing?.defaultTrackerId as string | undefined) ?? null,
    trackingAutomation: 'trackingAutomation' in input ? trackingAutomation : (existing?.trackingAutomation as Record<string, unknown> | undefined) ?? null,
    // Steps AJ/AK — how the customer's loads are tracked and which driver number is texted.
    // Absent keys keep what is stored (a profile save of another field must never wipe them); null clears.
    trackingMode: 'trackingMode' in input ? optionalEnumStrict(input.trackingMode, CUSTOMER_TRACKING_MODES, 'trackingMode') : (existing?.trackingMode as string | undefined) ?? null,
    trackingMethod: 'trackingMethod' in input ? optionalEnumStrict(input.trackingMethod, TRACKING_METHODS, 'trackingMethod') : (existing?.trackingMethod as string | undefined) ?? null,
    driverSmsTarget: 'driverSmsTarget' in input ? optionalEnumStrict(input.driverSmsTarget, DRIVER_SMS_TARGETS, 'driverSmsTarget') : (existing?.driverSmsTarget as string | undefined) ?? null,
    // Step AW stage D — how this customer is billed. Absent keys keep what is stored.
    billingMethod: billing.after.billingMethod,
    apEmail: billing.after.apEmail,
    apEmailsExtra: billing.after.apEmailsExtra,
    noaEmail: billing.after.noaEmail,
    invoiceCopyEmails: billing.after.invoiceCopyEmails,
    billingNeedsReview: billing.after.billingNeedsReview,

    createdBy: isCreate ? caller.email : (existing?.createdBy as string) ?? caller.email,
    updatedBy: caller.email,
    createdAt: isCreate ? now : (existing?.createdAt as string) ?? now,
    updatedAt: now,
  }

  if (patchKeys && patchBase) overlayStoredFields(item, patchBase, patchKeys)

  // Ryne 2026-11-14: every customer change is recorded field by field, with why. A person
  // changing payment method, terms, factoring or a billing/invoice e-mail must say why.
  const changeReason = optionalString(rawInput.changeReason, 500)?.trim() || null
  const changeSource = opts.imported ? 'Import' : optionalString(rawInput.changeSource, 100)?.trim() || 'Customer profile'
  if (!isCreate && !opts.imported && !changeReason && changeNeedsReason(diffCustomer(existing, item))) {
    throw new Error(REASON_REQUIRED_MESSAGE)
  }
  // Ryne 2026-11-14: a broker we factor carries an MC from the day it is created. Imports keep what the source had.
  const mcError = opts.imported ? null : customerMcRequiredError(item as Parameters<typeof customerMcRequiredError>[0])
  if (mcError) throw new Error(mcError)
  const auditCustomer = (before: Record<string, unknown> | null, after: Record<string, unknown>) =>
    auditCustomerChange(
      (entityType, entityId, auditAction, changes) => writeAudit(entityType, entityId, auditAction, caller, changes),
      { customerId: id, before, after, source: changeSource, reason: changeReason ?? overrideReason },
    )

  if (isCreate) {
    await dynamo.send(
      new PutItemCommand({
        TableName: CUSTOMER_TABLE_NAME,
        Item: marshall(item, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(id)',
      }),
    )
    await auditBillingChange(id, name, billing, caller)
    await auditCustomer(null, item)
    if (duplicateOverridden && overrideReason) {
      await writeAudit('CUSTOMER', id, 'DUPLICATE_CUSTOMER_OVERRIDE', caller, {
        name,
        matchedId: duplicateOverridden.id,
        matchedName: duplicateOverridden.name,
        reason: overrideReason,
      })
    }
    return item
  }

  const expectedUpdatedAt = assertExpectedUpdatedAt(input)
  const values: Record<string, AttributeValue> = {}
  const names: Record<string, string> = {}
  const sets: string[] = []
  for (const [key, value] of Object.entries(item)) {
    if (key === 'id' || key === 'createdAt' || key === 'createdBy' || key === 'mergedIntoId') continue
    // An undefined value is a field this request did not carry (aiMemory on a customer that has none): marshall drops it, so
    // naming it in SET would reference an undefined `:key` and DynamoDB would refuse the whole update.
    if (value === undefined) continue
    names[`#${key}`] = key
    values[`:${key}`] = marshall({ [key]: value }, { removeUndefinedValues: true })[key]
    sets.push(`#${key} = :${key}`)
  }
  // mergedIntoId is managed by customer merge (future), not normal edits.

  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: CUSTOMER_TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: buildDynamoCasCondition(values, expectedUpdatedAt),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Customer update failed')
    await auditBillingChange(id, name, billing, caller)
    const saved = unmarshall(result.Attributes)
    await auditCustomer(existing, saved)
    await refreshFactoringQueueMc(id, existing?.mcNumber, saved.mcNumber)
    await propagateCustomerName(id, existing?.name, saved.name, caller)
    return saved
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('customer', err)
    }
    throw err
  }
}

/**
 * A changed customer MC reaches the unsubmitted factoring rows that copied the old one (Send to
 * Factor prefills BrokerMC from the customer, and a prefilled value outranks the record). The
 * customer save has already succeeded, so a failure here is logged and never fails the save.
 */
async function refreshFactoringQueueMc(customerId: string, oldMc: unknown, newMc: unknown): Promise<void> {
  try {
    const out = await refreshQueueBrokerMc(
      {
        scanQueue: () => scanTable(FACTORING_ITEM_TABLE_NAME),
        now: nowIso,
        setBrokerMc: async (rowId, storedMc, mc) => {
          try {
            await dynamo.send(
              new UpdateItemCommand({
                TableName: FACTORING_ITEM_TABLE_NAME,
                Key: marshall({ id: rowId }),
                UpdateExpression:
                  'SET otrManualFields.#k = :mc, updatedAt = :u REMOVE brokerCheckResult, brokerMcChecked, brokerCheckedAt, otrError',
                ConditionExpression:
                  'attribute_type(otrManualFields, :m) AND otrManualFields.#k = :stored AND attribute_not_exists(otrInvoiceId) AND #st = :need',
                ExpressionAttributeNames: { '#k': 'BrokerMC', '#st': 'status' },
                ExpressionAttributeValues: marshall({ ':mc': mc, ':u': nowIso(), ':m': 'M', ':stored': storedMc, ':need': 'NEED_TO_FACTOR' }),
              }),
            )
            return true
          } catch (err) {
            if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false
            throw err
          }
        },
      },
      customerId,
      oldMc,
      newMc,
    )
    if (out.refreshed.length || out.skipped.length) console.log('[tms-directory-actions] factoring queue MC refreshed', { customerId, ...out })
  } catch (err) {
    console.warn('[tms-directory-actions] factoring queue MC refresh failed; the customer save stands', { customerId, err })
  }
}

/**
 * A renamed customer profile reaches the shipments, orders, loads, invoices, quotes and the rest that copied
 * the name. The save has already succeeded, so a failure is logged and never fails it; SYNC_CUSTOMER_NAME
 * finishes whatever a slow run left.
 */
async function propagateCustomerName(customerId: string, oldName: unknown, newName: unknown, caller: Caller): Promise<void> {
  if (String(oldName ?? '').trim() === String(newName ?? '').trim()) return
  try {
    const deadline = Date.now() + 20_000
    const out = await syncCustomerName(customerDeleteDeps(caller, () => deadline - Date.now()), customerId)
    console.log('[tms-directory-actions] customer name propagated', { customerId, status: out.status, updated: out.updated })
  } catch (err) {
    console.warn('[tms-directory-actions] customer name propagation failed; the customer save stands', { customerId, err })
  }
}

async function setCustomerStatus(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const id = assertString(input.id, 'id')
  const expectedUpdatedAt = assertExpectedUpdatedAt(input)
  const requested = assertEnum(input.status, CUSTOMER_STATUSES, 'status')

  if (requested === 'DORMANT') throw new Error('DORMANT is derived, not a stored status')

  const existing = await getById(CUSTOMER_TABLE_NAME, id)
  if (!existing) throw new Error(`Customer not found: ${id}`)
  if (existing.mergedIntoId) throw new Error('Cannot change status of a merged customer')

  const current = (existing.status as CustomerStatus | undefined) ?? null
  const settings = await getSettings()
  const requireApproval = settings?.requireCustomerApproval === true
  const isAdmin = caller.email === OWNER_EMAIL || (caller.groups ?? []).includes(ADMIN_GROUP)

  // Transition rules
  let nextStatus: CustomerStatus = requested

  if (requested === 'CLOSED' && !isLeadStatus(current)) {
    throw new Error('CLOSED is only allowed from a lead stage')
  }

  if (requested === 'BLOCKED') {
    const reason = assertString(input.reason ?? '', 'reason')
    if (reason.length > 250) throw new Error('reason must be at most 250 characters')
    const replacementId = optionalString(input.replacementCustomerId, 100)
    if (replacementId) {
      if (replacementId === id) throw new Error('replacementCustomerId cannot be the customer itself')
      const replacement = await getById(CUSTOMER_TABLE_NAME, replacementId)
      if (!replacement) throw new Error(`Replacement customer not found: ${replacementId}`)
      if (replacement.mergedIntoId) throw new Error('Replacement customer is merged')
      const replacementStatus = (replacement.status as CustomerStatus | undefined) ?? null
      const replacementActive = replacementStatus != null ? deriveActiveFromStatus(replacementStatus) : replacement.active !== false
      if (!replacementActive) throw new Error('Replacement customer is inactive')
    }
  }

  if (requested === 'ACTIVE') {
    if (current === 'PENDING') {
      if (!isAdmin) throw new Error('PENDING → ACTIVE requires owner or ADMIN')
      nextStatus = 'ACTIVE'
    } else if (current === null || isLeadStatus(current) || current === 'BLOCKED') {
      if (requireApproval && !isAdmin) {
        nextStatus = 'PENDING'
      } else {
        nextStatus = 'ACTIVE'
      }
    } else {
      // ACTIVE → ACTIVE or any other non-terminal transition to ACTIVE is fine.
      nextStatus = 'ACTIVE'
    }
  }

  // Lead stages may transition freely among themselves; nothing extra to enforce.
  // PENDING/BLOCKED/null → ACTIVE handled above. BLOCKED → lead? Plan doesn't mention,
  // so treat as allowed (blocked rows can be reactivated to any open state).

  const now = nowIso()
  const reason = requested === 'BLOCKED' ? assertString(input.reason ?? '', 'reason') : optionalString(input.reason, 250)
  const replacementCustomerId = optionalString(input.replacementCustomerId, 100)
  const statusReason = requested === 'BLOCKED' && reason ? reason : (requested === 'CLOSED' ? reason : null)

  const values: Record<string, AttributeValue> = {
    ':status': { S: nextStatus },
    ':statusReason': statusReason == null ? { NULL: true } : { S: statusReason },
    ':statusChangedAt': { S: now },
    ':statusChangedBy': { S: caller.email },
    ':replacementCustomerId': replacementCustomerId == null ? { NULL: true } : { S: replacementCustomerId },
    ':active': { BOOL: deriveActiveFromStatus(nextStatus) },
    ':updatedAt': { S: now },
    ':updatedBy': { S: caller.email },
  }

  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: CUSTOMER_TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: buildDynamoCasCondition(values, expectedUpdatedAt),
        UpdateExpression: 'SET #status = :status, statusReason = :statusReason, statusChangedAt = :statusChangedAt, statusChangedBy = :statusChangedBy, replacementCustomerId = :replacementCustomerId, active = :active, updatedAt = :updatedAt, updatedBy = :updatedBy',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Customer status update failed')
    const saved = unmarshall(result.Attributes)
    await auditCustomerChange(
      (entityType, entityId, auditAction, changes) => writeAudit(entityType, entityId, auditAction, caller, changes),
      {
        customerId: id, before: existing, after: saved, action: 'CUSTOMER_STATUS_CHANGED',
        source: optionalString(input.changeSource, 100)?.trim() || 'Customer profile',
        reason: reason ?? null,
      },
    )
    return saved
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('customer', err)
    }
    throw err
  }
}

async function archiveCustomer(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const id = assertString(input.id, 'id')
  const expectedUpdatedAt = assertExpectedUpdatedAt(input)
  const existing = await getById(CUSTOMER_TABLE_NAME, id)
  if (!existing) throw new Error(`Customer not found: ${id}`)
  if (existing.mergedIntoId) throw new Error('Cannot archive a merged customer')

  const values: Record<string, AttributeValue> = {
    ':active': { BOOL: false },
    ':updatedAt': { S: nowIso() },
    ':updatedBy': { S: caller.email },
  }

  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: CUSTOMER_TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: buildDynamoCasCondition(values, expectedUpdatedAt),
        UpdateExpression: 'SET active = :active, updatedAt = :updatedAt, updatedBy = :updatedBy',
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Customer archive failed')
    const saved = unmarshall(result.Attributes)
    await auditCustomerChange(
      (entityType, entityId, auditAction, changes) => writeAudit(entityType, entityId, auditAction, caller, changes),
      { customerId: id, before: existing, after: saved, action: 'CUSTOMER_ARCHIVED', source: 'Customer directory', reason: optionalString(input.changeReason, 500) ?? null },
    )
    return saved
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('customer', err)
    }
    throw err
  }
}

// ── Location actions ───────────────────────────────────────────────────────────

const LOCATION_CREATED_FROM = ['shipment-form', 'intake'] as const

async function upsertLocation(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const name = assertString(input.name, 'name')
  const customerIds = optionalStringArray(input.customerIds, 100)

  let id: string
  let isCreate = false
  let existing: Record<string, unknown> | null
  if (typeof input.id === 'string' && input.id) {
    id = input.id
    existing = await getById(LOCATION_TABLE_NAME, id)
    if (!existing) throw new Error(`Location not found: ${id}`)
  } else {
    // A create never silently adopts an existing record (a same-name facility in another
    // city is a different place); the duplicate check below rejects real collisions.
    existing = null
    id = newId()
    isCreate = true
    assertMayCreate(caller)
  }

  if (existing) {
    if (existing.mergedIntoId) throw new Error('Cannot edit a merged location')
    if (existing.active === false && input.active !== true) {
      throw new Error('Cannot edit an archived location; unarchive via another action')
    }
  }

  if (customerIds && customerIds.length > 0) {
    for (const cid of customerIds) {
      const customer = await getById(CUSTOMER_TABLE_NAME, cid)
      if (!customer) throw new Error(`Linked customer not found: ${cid}`)
      if (customer.active === false) throw new Error(`Linked customer is archived: ${cid}`)
      if (customer.mergedIntoId) throw new Error(`Linked customer is merged: ${cid}`)
    }
  }

  const addressChanged = !!existing && (
    normalizeAddress({
      street: optionalString(input.street, 255), city: optionalString(input.city, 100), state: optionalString(input.state, 50),
      zip: optionalString(input.zip, 20), country: optionalString(input.country, 50) ?? 'US',
    }) !== normalizeAddress(existing as AddressShape)
  )
  const geocodeToken = optionalString(input.geocodeToken)
  const inputLat = optionalFloat(input.lat)
  const inputLng = optionalFloat(input.lng)
  const inputPlaceId = optionalString(input.placeId)
  let lat: number | null
  let lng: number | null
  let placeId: string | null
  let geocodedAt: string | null
  let geocodeExpiresAt: string | null
  if (geocodeToken) {
    // New coordinates: only the values tmsGeocode signed are stored — never client-asserted ones.
    const verified = verifyGeocodeToken(geocodeToken)
    if ((inputLat != null && verified.lat !== inputLat) || (inputLng != null && verified.lng !== inputLng)) {
      throw new Error('Geocode token does not match the supplied coordinates')
    }
    if (inputPlaceId && inputPlaceId !== verified.placeId) throw new Error('Geocode token does not match the supplied placeId')
    lat = verified.lat
    lng = verified.lng
    placeId = verified.placeId
    geocodedAt = verified.geocodedAt
    geocodeExpiresAt = verified.geocodeExpiresAt
  } else if (existing && !addressChanged && (inputLat == null || inputLat === optionalFloat(existing.lat)) && (inputLng == null || inputLng === optionalFloat(existing.lng))) {
    // Editing hours/contacts/etc.: the stored geocode was verified when written; keep it.
    lat = optionalFloat(existing.lat)
    lng = optionalFloat(existing.lng)
    placeId = optionalString(existing.placeId)
    geocodedAt = optionalString(existing.geocodedAt)
    geocodeExpiresAt = optionalString(existing.geocodeExpiresAt)
  } else if (inputLat != null || inputLng != null || inputPlaceId) {
    throw new Error('Geocoded coordinates require a verified geocode token')
  } else {
    // Address changed (or plain postal address): the old pin no longer describes it.
    lat = null
    lng = null
    placeId = null
    geocodedAt = null
    geocodeExpiresAt = null
  }

  const address: AddressShape = {
    street: optionalString(input.street, 255),
    city: optionalString(input.city, 100),
    state: optionalString(input.state, 50),
    zip: optionalString(input.zip, 20),
    country: optionalString(input.country, 50) ?? 'US',
  }
  const normalizedName = normalizeName(name)
  const normalizedAddress = normalizeAddress(address)

  // Same name in the same city, or the same street address, is a collision the client
  // must resolve (pick the existing record / add an alias); same name elsewhere is a
  // different facility.
  const normalizedCity = normalizeName(address.city ?? '')
  // "Has an address" = any real part supplied; `country` defaults to US so it never counts.
  // Without one, normalizedAddress is omitted (a GSI key may not be '' or NULL) and the
  // address-collision check is skipped — name+city is still enforced above.
  const hasAddress = !!(address.street || address.city || address.state || address.zip)
  const effectiveNormalizedAddress = hasAddress ? normalizedAddress : undefined

  const others = (await scanActiveLocations()).filter((l) => l.id !== id)
  for (const other of others) {
    if (normalizedName.length > 0 && normalizeName(String(other.name ?? '')) === normalizedName && normalizeName(String(other.city ?? '')) === normalizedCity) {
      throw new Error(`Duplicate location name in ${address.city ?? 'this city'}: ${other.name} (id ${other.id}) — pick the existing record or add its name as an alias`)
    }
    if (effectiveNormalizedAddress && effectiveNormalizedAddress.length > 0 && normalizeAddress(other as AddressShape) === effectiveNormalizedAddress) {
      throw new Error(`Duplicate location address: ${other.name} (id ${other.id}) — pick the existing record`)
    }
  }

  const now = nowIso()
  const item: Record<string, unknown> = {
    id,
    name,
    city: address.city,
    customerName: optionalString(input.customerName, 255),
    apptContactName: optionalString(input.apptContactName, 255),
    apptContactEmail: optionalString(input.apptContactEmail, 254),
    apptContactPhone: optionalString(input.apptContactPhone, 50),
    notes: optionalString(input.notes, 4000),
    street: address.street,
    state: address.state,
    zip: address.zip,
    country: address.country,
    lat,
    lng,
    timezone: optionalString(input.timezone, 100),
    geohash6: optionalString(input.geohash6, 20),
    placeId,
    geocodedAt,
    geocodeExpiresAt,
    facilityType: optionalEnum(input.facilityType, ['SHIPPER', 'RECEIVER', 'BOTH', 'YARD', 'TRUCK_STOP', 'OTHER'] as const, 'facilityType'),
    hours: optionalString(input.hours, 1000),
    apptRule: optionalEnum(input.apptRule, ['FCFS', 'APPT', 'EITHER'] as const, 'apptRule'),
    apptLeadTimeHours: optionalInteger(input.apptLeadTimeHours, { min: 0 }),
    dockNotes: optionalString(input.dockNotes, 2000),
    lumperNotes: optionalString(input.lumperNotes, 2000),
    detentionNotes: optionalString(input.detentionNotes, 2000),
    contacts: optionalJsonArray(input.contacts),
    customerIds,
    aliases: optionalStringArray(input.aliases, 255),
    normalizedName,
    normalizedAddress: effectiveNormalizedAddress,
    mergedIntoId: undefined,
    mergeJobId: undefined,
    active: optionalBoolean(input.active) ?? true,
    createdBy: isCreate ? caller.email : (existing?.createdBy as string) ?? caller.email,
    updatedBy: caller.email,
    createdAt: isCreate ? now : (existing?.createdAt as string) ?? now,
    updatedAt: now,
  }

  if (isCreate) {
    await dynamo.send(
      new PutItemCommand({
        TableName: LOCATION_TABLE_NAME,
        Item: marshall(item, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(id)',
      }),
    )
    // Where the row was created from (no schema field for it): one audit row, only when the caller says.
    const createdFrom = optionalEnum(input.createdFrom, LOCATION_CREATED_FROM, 'createdFrom')
    if (createdFrom) await writeAudit('LOCATION', id, 'CREATE_LOCATION', caller, { name, createdFrom })
    return item
  }

  const expectedUpdatedAt = assertExpectedUpdatedAt(input)
  const values: Record<string, AttributeValue> = {}
  const names: Record<string, string> = {}
  const sets: string[] = []
  const removes: string[] = []
  for (const [key, value] of Object.entries(item)) {
    // mergedIntoId/mergeJobId are managed by MERGE_LOCATIONS, never by a normal edit.
    if (key === 'id' || key === 'createdAt' || key === 'createdBy' || key === 'mergedIntoId' || key === 'mergeJobId') continue
    names[`#${key}`] = key
    if (value === undefined) {
      // A GSI key attribute (normalizedAddress) cannot be SET to NULL or '' — drop it.
      removes.push(`#${key}`)
      continue
    }
    values[`:${key}`] = marshall({ [key]: value }, { removeUndefinedValues: true })[key]
    sets.push(`#${key} = :${key}`)
  }
  const updateExpression = `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`

  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: LOCATION_TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: buildDynamoCasCondition(values, expectedUpdatedAt),
        UpdateExpression: updateExpression,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Location update failed')
    return unmarshall(result.Attributes)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('location', err)
    }
    throw err
  }
}

async function archiveLocation(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const id = assertString(input.id, 'id')
  const expectedUpdatedAt = assertExpectedUpdatedAt(input)
  const existing = await getById(LOCATION_TABLE_NAME, id)
  if (!existing) throw new Error(`Location not found: ${id}`)
  if (existing.mergedIntoId) throw new Error('Cannot archive a merged location')

  const values: Record<string, AttributeValue> = {
    ':active': { BOOL: false },
    ':updatedAt': { S: nowIso() },
    ':updatedBy': { S: caller.email },
  }

  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: LOCATION_TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: buildDynamoCasCondition(values, expectedUpdatedAt),
        UpdateExpression: 'SET active = :active, updatedAt = :updatedAt, updatedBy = :updatedBy',
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Location archive failed')
    return unmarshall(result.Attributes)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('location', err)
    }
    throw err
  }
}

/**
 * Staff take a driver's comment off a place (a wrong gate code, a note on the wrong
 * facility). Driver notes are appended by the driver app, never by UPSERT_LOCATION, so this
 * is the one staff write to the field: it re-reads the row, drops the one note keyed by its
 * timestamp (and driver, when the note carries one), and writes the rest back only if
 * nothing else touched the row in between.
 */
async function removeDriverNote(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const id = assertString(input.id, 'id')
  const at = assertString(input.at, 'at')
  const driverId = typeof input.driverId === 'string' ? input.driverId : undefined
  const existing = await getById(LOCATION_TABLE_NAME, id)
  if (!existing) throw new Error(`Location not found: ${id}`)
  const raw = typeof existing.driverNotes === 'string' ? JSON.parse(existing.driverNotes) : existing.driverNotes
  const notes = (Array.isArray(raw) ? raw : []) as Array<{ at?: string; driverId?: string }>
  const next = notes.filter((n) => !(n.at === at && (driverId === undefined || n.driverId === driverId)))
  if (next.length === notes.length) throw new Error('That note is already gone')

  const values: Record<string, AttributeValue> = {
    ':notes': marshall({ v: next }).v,
    ':updatedAt': { S: nowIso() },
    ':updatedBy': { S: caller.email },
  }
  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: LOCATION_TABLE_NAME,
        Key: marshall({ id }),
        ConditionExpression: buildDynamoCasCondition(values, String(existing.updatedAt ?? '')),
        UpdateExpression: 'SET driverNotes = :notes, updatedAt = :updatedAt, updatedBy = :updatedBy',
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Removing the note failed')
    return unmarshall(result.Attributes)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('location', err)
    }
    throw err
  }
}

// ── Division / Settings ────────────────────────────────────────────────────────

async function saveDivision(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const key = assertString(input.key, 'key')
  const name = assertString(input.name, 'name')
  const existing = await getDivisionByKey(key)
  const isCreate = existing == null

  const now = nowIso()
  const item: Record<string, unknown> = {
    id: key,
    key,
    name,
    legalName: optionalString(input.legalName, 255),
    mcNumber: optionalString(input.mcNumber, 50),
    dotNumber: optionalString(input.dotNumber, 50),
    scac: optionalString(input.scac, 10),
    remitToName: optionalString(input.remitToName, 255),
    remitToAddress: optionalJsonObject(input.remitToAddress),
    remitToEmail: optionalString(input.remitToEmail, 254),
    invoicePrefix: optionalString(input.invoicePrefix, 10),
    fleetGroup: optionalEnum(input.fleetGroup, ['LOCAL', 'AMAZON', 'BOX_TRUCK'] as const, 'fleetGroup'),

    // Step L — billing entity identity, contacts, payment instructions and invoice footer.
    taxId: optionalString(input.taxId, 32),
    phone: optionalString(input.phone, 32),
    physicalAddress: optionalJsonObject(input.physicalAddress),
    primaryContact: optionalJsonObject(input.primaryContact),
    billingContact: optionalJsonObject(input.billingContact),
    payablesContact: optionalJsonObject(input.payablesContact),
    termsUrl: divisionTermsUrl(input.termsUrl),
    paymentInstructions: optionalJsonObject(input.paymentInstructions),
    invoiceVerbiage: optionalString(input.invoiceVerbiage, 2000),
    logoKey: divisionLogoKey(input.logoKey),
    isPrimary: optionalBoolean(input.isPrimary),

    active: optionalBoolean(input.active) ?? true,
    createdBy: isCreate ? caller.email : (existing?.createdBy as string) ?? caller.email,
    updatedBy: caller.email,
    createdAt: isCreate ? now : (existing?.createdAt as string) ?? now,
    updatedAt: now,
  }

  // Step L — enforce exactly one primary billing entity.
  if (item.isPrimary === true && (isCreate || existing?.isPrimary !== true)) {
    const others = await scanTable(DIVISION_TABLE_NAME)
    const alreadyPrimary = others.find((d) => d.key !== key && d.isPrimary === true)
    if (alreadyPrimary) {
      throw new Error(`Another division is already primary: ${alreadyPrimary.name ?? alreadyPrimary.key}. Clear it first.`)
    }
  }

  if (isCreate) {
    await dynamo.send(
      new PutItemCommand({
        TableName: DIVISION_TABLE_NAME,
        Item: marshall(item, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(#key)',
        ExpressionAttributeNames: { '#key': 'key' },
      }),
    )
    return item
  }

  const expectedUpdatedAt = assertExpectedUpdatedAt(input)
  const values: Record<string, AttributeValue> = {}
  const names: Record<string, string> = {}
  const sets: string[] = []
  for (const [k, value] of Object.entries(item)) {
    if (k === 'id' || k === 'key' || k === 'createdAt' || k === 'createdBy') continue
    names[`#${k}`] = k
    values[`:${k}`] = marshall({ [k]: value }, { removeUndefinedValues: true })[k]
    sets.push(`#${k} = :${k}`)
  }

  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: DIVISION_TABLE_NAME,
        Key: marshall({ key }),
        ConditionExpression: buildDynamoCasCondition(values, expectedUpdatedAt),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Division update failed')
    return unmarshall(result.Attributes)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('division', err)
    }
    throw err
  }
}

/**
 * Step I. `UserProfile.teamKeys` is a mirror of the `teams` list the settings card
 * edits — the list is where membership is decided, this is the copy every rep-scoped
 * query reads. Best effort, row by row: a staff row that would not take the write is
 * logged the way the audit write is, and never refuses the settings save that caused it.
 */
async function mirrorTeamKeys(teams: Team[], caller: Caller): Promise<void> {
  if (!USER_PROFILE_TABLE_NAME) return
  const membership = teamMembership(teams)
  try {
    let lastKey: Record<string, AttributeValue> | undefined
    do {
      const result = await dynamo.send(
        new ScanCommand({ TableName: USER_PROFILE_TABLE_NAME, ExclusiveStartKey: lastKey, Limit: 500 }),
      )
      for (const raw of result.Items ?? []) {
        const row = unmarshall(raw)
        const id = typeof row.id === 'string' ? row.id : ''
        if (!id) continue
        const keys = membership[id.trim().toLowerCase()] ?? []
        const current = Array.isArray(row.teamKeys)
          ? row.teamKeys.filter((key): key is string => typeof key === 'string')
          : []
        // Only the rows whose membership actually moved are written.
        if (current.length === keys.length && current.every((key, i) => key === keys[i])) continue
        try {
          await dynamo.send(
            new UpdateItemCommand({
              TableName: USER_PROFILE_TABLE_NAME,
              Key: marshall({ id }),
              UpdateExpression: 'SET teamKeys = :keys, updatedBy = :by, updatedAt = :now',
              ExpressionAttributeValues: marshall({ ':keys': keys, ':by': caller.email, ':now': nowIso() }),
            }),
          )
        } catch (err: unknown) {
          console.warn(`[tms-directory-actions] team mirror failed for ${id}:`, String(err))
        }
      }
      lastKey = result.LastEvaluatedKey
    } while (lastKey)
  } catch (err: unknown) {
    console.warn('[tms-directory-actions] team mirror scan failed:', String(err))
  }
}

const COST_CATEGORIES = ['hosting', 'backend', 'email', 'auth', 'phone', 'ai', 'thirdparty', 'dev', 'other']
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

/** Settings > Cost to run: fixed monthly costs an admin types in for services with no billing API. */
export function validateCostManualEntries(v: unknown): Array<Record<string, unknown>> | null {
  if (v == null) return null
  const list = typeof v === 'string' ? JSON.parse(v) : v
  if (!Array.isArray(list)) throw new Error('costManualEntries must be a list')
  if (list.length > 60) throw new Error('costManualEntries: at most 60 entries')
  const ids = new Set<string>()
  return list.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new Error(`costManualEntries[${i}] must be an object`)
    const e = raw as Record<string, unknown>
    const id = typeof e.id === 'string' && e.id.trim() ? e.id.trim().slice(0, 60) : `m${i}`
    if (ids.has(id)) throw new Error(`costManualEntries: duplicate id ${id}`)
    ids.add(id)
    const label = typeof e.label === 'string' ? e.label.trim().slice(0, 120) : ''
    if (!label) throw new Error(`costManualEntries[${i}]: a name is required`)
    const category = typeof e.category === 'string' && COST_CATEGORIES.includes(e.category) ? e.category : 'other'
    const monthlyCents = e.monthlyCents
    if (typeof monthlyCents !== 'number' || !Number.isInteger(monthlyCents) || monthlyCents < 0 || monthlyCents > 100_000_000) {
      throw new Error(`costManualEntries[${i}]: monthly cost must be a whole number of cents, 0 or more`)
    }
    const month = (m: unknown, field: string): string | null => {
      if (m == null || m === '') return null
      if (typeof m !== 'string' || !MONTH_RE.test(m)) throw new Error(`costManualEntries[${i}].${field} must be YYYY-MM`)
      return m
    }
    const startMonth = month(e.startMonth, 'startMonth')
    const endMonth = month(e.endMonth, 'endMonth')
    if (startMonth && endMonth && endMonth < startMonth) throw new Error(`costManualEntries[${i}]: end month is before start month`)
    const note = typeof e.note === 'string' && e.note.trim() ? e.note.trim().slice(0, 300) : null
    return { id, label, category, monthlyCents, startMonth, endMonth, note }
  })
}

async function saveSettings(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const id = 'default'
  const existing = await getSettings()
  const isCreate = existing == null

  const now = nowIso()

  /*
   * A field the caller did not mention keeps the value it already had.
   *
   * This used to rebuild the whole record from the input, so every caller had to send every
   * setting or silently erase the ones it left out — which meant any second editor of this
   * record would wipe the first one's fields. `undefined` (absent) now means "leave it
   * alone"; an explicit `null` still clears, which is how the settings card clears a field.
   */
  const keep = <T,>(raw: unknown, parse: (v: unknown) => T, field: string): T | undefined =>
    raw === undefined ? (existing?.[field] as T | undefined) : parse(raw)

  const defaultPaymentTermsDays = keep(input.defaultPaymentTermsDays, (v) => optionalInteger(v, { min: 0 }), 'defaultPaymentTermsDays')

  const item: Record<string, unknown> = {
    id,
    marginFloorBps: keep(input.marginFloorBps, (v) => optionalInteger(v, { min: 0 }), 'marginFloorBps'),
    defaultPaymentTermsDays,
    accessorialCodes: keep(input.accessorialCodes, optionalJsonArray, 'accessorialCodes'),
    loadStatusRules: keep(input.loadStatusRules, optionalJsonObject, 'loadStatusRules'),
    invoiceNumberFormat: keep(input.invoiceNumberFormat, (v) => optionalString(v, 50), 'invoiceNumberFormat'),
    autoClearPastAppts: keep(input.autoClearPastAppts, (v) => (typeof v === 'boolean' ? v : undefined), 'autoClearPastAppts'),

    // Customer v2 org defaults
    defaultCreditLimitCents: keep(input.defaultCreditLimitCents, (v) => validateAwsIntegerCents(v, 'defaultCreditLimitCents'), 'defaultCreditLimitCents'),
    defaultFreeCreditRequired: keep(input.defaultFreeCreditRequired, (v) => (typeof v === 'boolean' ? v : undefined), 'defaultFreeCreditRequired'),
    defaultCreditUsageWarningBps: keep(input.defaultCreditUsageWarningBps, (v) => optionalInteger(v, { min: 0, max: 10000 }), 'defaultCreditUsageWarningBps'),
    defaultMaxDaysLate: keep(input.defaultMaxDaysLate, (v) => optionalInteger(v, { min: 0 }), 'defaultMaxDaysLate'),
    requireCustomerApproval: keep(input.requireCustomerApproval, (v) => (typeof v === 'boolean' ? v : undefined), 'requireCustomerApproval'),
    defaultRequiredDocs: keep(input.defaultRequiredDocs, (v) => optionalStringArray(v, 50), 'defaultRequiredDocs'),
    reviewRequirements: keep(input.reviewRequirements, validateReviewRequirements, 'reviewRequirements'),
    defaultRequiredReferences: keep(input.defaultRequiredReferences, validateRequiredReferences, 'defaultRequiredReferences'),
    chargeCodes: keep(input.chargeCodes, (v) => validateChargeCodes(v), 'chargeCodes'),
    rateConTerms: keep(input.rateConTerms, (v) => optionalString(v, 8000), 'rateConTerms'),

    // Step P3 — flow defaults (org level; customer may override).
    marginTargetBps: keep(input.marginTargetBps, (v) => assertBasisPoints(v, 'marginTargetBps'), 'marginTargetBps'),
    marginTargetBpsByMode: keep(input.marginTargetBpsByMode, validateMarginTargetBpsByMode, 'marginTargetBpsByMode'),
    quoteAutoReplyDefault: keep(input.quoteAutoReplyDefault, (v) => (typeof v === 'boolean' ? v : undefined), 'quoteAutoReplyDefault'),
    defaultRequiredLoadFields: keep(input.defaultRequiredLoadFields, validateRequiredLoadFields, 'defaultRequiredLoadFields'),
    defaultCheckCallPlan: keep(input.defaultCheckCallPlan, validateCheckCallPlan, 'defaultCheckCallPlan'),

    // Step I — teams, the two rep-scoped view limits and the commission defaults.
    teams: keep(input.teams, validateTeams, 'teams'),
    limitCustomerRepView: keep(input.limitCustomerRepView, (v) => (typeof v === 'boolean' ? v : undefined), 'limitCustomerRepView'),
    limitCarrierRepView: keep(input.limitCarrierRepView, (v) => (typeof v === 'boolean' ? v : undefined), 'limitCarrierRepView'),
    commissionsEnabled: keep(input.commissionsEnabled, (v) => (typeof v === 'boolean' ? v : undefined), 'commissionsEnabled'),
    commissionTrigger: keep(input.commissionTrigger, (v) => {
      if (v == null) return null
      if (v !== 'GENERATE_INVOICE' && v !== 'INVOICE_PAID') {
        throw new Error('commissionTrigger must be GENERATE_INVOICE or INVOICE_PAID')
      }
      return v as CommissionTrigger
    }, 'commissionTrigger'),
    commissionPlans: keep(input.commissionPlans, validateCommissionPlans, 'commissionPlans'),
    commissionPaySchedule: keep(input.commissionPaySchedule, validatePaySchedule, 'commissionPaySchedule'),
    commissionApprovalAdminOnly: keep(input.commissionApprovalAdminOnly, (v) => (typeof v === 'boolean' ? v : undefined), 'commissionApprovalAdminOnly'),
    commissionPayAdminOnly: keep(input.commissionPayAdminOnly, (v) => (typeof v === 'boolean' ? v : undefined), 'commissionPayAdminOnly'),

    // Step K — the org's AI agent settings and their standing instructions. The
    // validator bumps a memory revision only when the markdown actually changed, so
    // re-saving the settings card does not invent a new revision every time.
    aiAgents: keep(input.aiAgents, (v) => validateAiAgents(v, existing?.aiAgents, caller.email, now), 'aiAgents'),

    // Step L — My Brokerage: branding, customer settings, carrier documents,
    // consolidation, notifications and payment terms.
    brandLogoSquareKey: keep(input.brandLogoSquareKey, brandKey, 'brandLogoSquareKey'),
    brandLogoWideKey: keep(input.brandLogoWideKey, brandKey, 'brandLogoWideKey'),
    brandLogoDocumentKey: keep(input.brandLogoDocumentKey, brandKey, 'brandLogoDocumentKey'),
    brandAccent: keep(input.brandAccent, (v) => optionalEnum(v, BRAND_ACCENTS, 'brandAccent'), 'brandAccent'),
    brandTheme: keep(input.brandTheme, (v) => {
      const theme = optionalEnum(v, BRAND_THEMES, 'brandTheme')
      if (theme && theme !== 'DARK') {
        throw new Error('Only the dark theme is built; LIGHT and SYSTEM will be available when a second stylesheet exists.')
      }
      return theme
    }, 'brandTheme'),
    brandSenders: keep(input.brandSenders, validateBrandSenders, 'brandSenders'),
    emailSignatureTemplate: keep(input.emailSignatureTemplate, (v) => templateString(v, 4000, SIGNATURE_TOKENS), 'emailSignatureTemplate'),
    whiteLabel: keep(input.whiteLabel, (v) => validateWhiteLabel(v, existing?.whiteLabel as WhiteLabel | null | undefined, caller.email, now), 'whiteLabel'),
    customerPortalDefaults: keep(input.customerPortalDefaults, validateCustomerPortalDefaults, 'customerPortalDefaults'),
    customerTags: keep(input.customerTags, validateCustomerTags, 'customerTags'),
    rateConTemplate: keep(input.rateConTemplate, validateRateConTemplate, 'rateConTemplate'),
    carrierAgreementTemplate: keep(input.carrierAgreementTemplate, (v) => validateCarrierAgreementTemplate(v, existing?.carrierAgreementTemplate as CarrierAgreementTemplate | null | undefined, caller.email, now), 'carrierAgreementTemplate'),
    consolidationRules: keep(input.consolidationRules, validateConsolidationRules, 'consolidationRules'),
    notificationSubscriptions: keep(input.notificationSubscriptions, (v) => validateNotificationSubscriptions(v, { teams: item.teams as Team[] | undefined }), 'notificationSubscriptions'),
    notificationWebhooks: keep(input.notificationWebhooks, (v) => validateNotificationWebhooks(v, existing?.notificationWebhooks as NotificationWebhook[] | undefined), 'notificationWebhooks'),
    notificationDefaults: keep(input.notificationDefaults, validateNotificationDefaults, 'notificationDefaults'),
    divisionSalesReps: keep(input.divisionSalesReps, (v) => {
      if (v === null) return null
      const map = parseDivisionRepConfigs(v)
      const bad = Object.keys(map).filter((k) => !(DIVISION_REP_KEYS as readonly string[]).includes(k))
      if (bad.length) throw new Error(`divisionSalesReps: unknown division ${bad.join(', ')}`)
      return Object.fromEntries(Object.entries(map).map(([k, c]) => [k, c.allowed.length > 1 ? c : c.default]))
    }, 'divisionSalesReps'),
    progressSteps: keep(input.progressSteps, validateProgressSteps, 'progressSteps'),
    emptyTruckDailyValueCents: keep(input.emptyTruckDailyValueCents, (v) => optionalInteger(v, { min: 0 }), 'emptyTruckDailyValueCents'),
    costManualEntries: keep(input.costManualEntries, validateCostManualEntries, 'costManualEntries'),
    paymentTerms: keep(input.paymentTerms, (v) => validatePaymentTerms(v, { defaultPaymentTermsDays: defaultPaymentTermsDays as number | undefined }), 'paymentTerms'),

    updatedBy: caller.email,
    createdAt: isCreate ? now : (existing?.createdAt as string) ?? now,
    updatedAt: now,
  }

  throwIfFloorAboveTarget(
    (item.marginTargetBps as number | undefined) ?? null,
    (item.marginFloorBps as number | undefined) ?? null,
    { target: 'marginTargetBps', floor: 'marginFloorBps' },
  )

  if (isCreate) {
    await dynamo.send(
      new PutItemCommand({
        TableName: SETTINGS_TABLE_NAME,
        Item: marshall(item, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(id)',
      }),
    )
    if (input.teams !== undefined) await mirrorTeamKeys(item.teams as Team[], caller)
    return item
  }

  const expectedUpdatedAt = assertExpectedUpdatedAt(input)
  const values: Record<string, AttributeValue> = {}
  const names: Record<string, string> = {}
  const sets: string[] = []
  for (const [key, value] of Object.entries(item)) {
    if (key === 'id' || key === 'createdAt') continue
    /*
     * A field nobody has ever saved reads back `undefined` from `keep`, and naming it
     * in the SET clause with no value is a DynamoDB validation error that fails the
     * whole save — every other setting on the card with it. `null` is different: it is
     * an explicit clear and marshals to NULL, so it is still written.
     */
    if (value === undefined) continue
    names[`#${key}`] = key
    values[`:${key}`] = marshall({ [key]: value }, { removeUndefinedValues: true })[key]
    sets.push(`#${key} = :${key}`)
  }

  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: SETTINGS_TABLE_NAME,
        Key: marshall({ id: 'default' }),
        ConditionExpression: buildDynamoCasCondition(values, expectedUpdatedAt),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error('Settings update failed')
    if (input.teams !== undefined) await mirrorTeamKeys(item.teams as Team[], caller)
    return unmarshall(result.Attributes)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('settings', err)
    }
    throw err
  }
}

// ── The Calendar's Capacity board ────────────────────────────────────────────

/**
 * One operation on the board (save, move, cover, reopen, delete, restore), applied to `TmsSettings.capacityBoard` with a
 * compare-and-swap, so two people editing at once never lose a card: a write that finds the board changed re-reads and applies its
 * operation again, three times, then says so. Returns the whole board, which the page shows. No new table: the board is one field.
 */
async function capacityBoardAction(input: Record<string, unknown>, caller: Caller): Promise<{ cards: unknown[]; noGoStates: string[]; card: unknown }> {
  if (!SETTINGS_TABLE_NAME) throw new Error('Settings table name is not configured')
  const opName = assertString(input.op, 'op')
  if (!['save', 'move', 'cover', 'reopen', 'delete', 'restore', 'setNoGo', 'addShot', 'captionShot', 'removeShot'].includes(opName)) throw new Error(`Unknown capacity operation: ${opName}`)
  const op = { ...input, op: opName } as unknown as CapacityOp
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await dynamo.send(new GetItemCommand({ TableName: SETTINGS_TABLE_NAME, Key: marshall({ id: 'default' }), ConsistentRead: true }))
    const settings = result.Item ? unmarshall(result.Item) : null
    if (!settings) throw new Error('TMS settings have not been created yet')
    const before = settings.capacityBoard
    const now = nowIso()
    const { board, card } = applyCapacityOp(parseCapacityBoard(before), op, { today: todayChicagoYmd(), nowIso: now, user: caller.email, newId: () => randomUUID() })
    const names: Record<string, string> = { '#board': 'capacityBoard' }
    const values: Record<string, AttributeValue> = { ':board': marshall({ board }, { removeUndefinedValues: true }).board }
    let condition = 'attribute_not_exists(#board)'
    if (before != null) {
      condition = '#board = :before'
      values[':before'] = marshall({ before }, { removeUndefinedValues: true }).before
    }
    try {
      await dynamo.send(new UpdateItemCommand({
        TableName: SETTINGS_TABLE_NAME,
        Key: marshall({ id: 'default' }),
        ConditionExpression: condition,
        UpdateExpression: 'SET #board = :board',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }))
    } catch (err) {
      if (attempt < 2 && /ConditionalCheckFailed/i.test(String(err))) continue
      if (/ConditionalCheckFailed/i.test(String(err))) {
        // ES2020 lib lacks the ErrorOptions constructor, so the cause is attached the way conflictError does.
        const lost = new Error('The capacity board changed while you were saving. Try again.')
        ;(lost as Error & { cause?: unknown }).cause = err
        throw lost
      }
      throw err
    }
    if (!card) {
      // The list of states we do not travel to belongs to the board, not to a card.
      await writeAudit('CapacityBoard', 'noGoStates', 'CAPACITY_SETNOGO', caller, {
        op: opName,
        actor: caller.email,
        before: parseCapacityBoard(before).noGoStates ?? [],
        after: board.noGoStates ?? [],
      })
      return { cards: board.cards, noGoStates: board.noGoStates ?? [], card: null }
    }
    // The actor is the signed-in caller, so the cross-system audit trail names who covered, reopened, moved or deleted which card.
    await writeAudit('CapacityCard', card.id, `CAPACITY_${opName.toUpperCase()}`, caller, {
      op: opName,
      cardId: card.id,
      actor: caller.email,
      origin: card.origin,
      destination: card.destination,
      availableFrom: card.availableFrom,
      availableTo: card.availableTo,
      status: card.status,
      ...(typeof input.key === 'string' && opName.endsWith('Shot') ? { shotKey: input.key } : {}),
    })
    return { cards: board.cards, noGoStates: board.noGoStates ?? [], card }
  }
  throw new Error('The capacity board changed while you were saving. Try again.')
}

// ── Step M: Academy Ask assistant ───────────────────────────────────────────

const ASK_MODEL = 'claude-sonnet-5'
const ASK_MAX_TOKENS = 1500

const ASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'citations'],
  properties: {
    answer: { type: 'string', description: 'Concise answer to the question, based only on the provided Academy articles.' },
    citations: { type: 'array', items: { type: 'string' }, description: 'Slugs of the Academy articles used to answer the question.' },
  },
} as const

function anthropicClient(): Anthropic {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set')
  return new Anthropic({ apiKey })
}

function assertArticle(value: unknown, index: number): { slug: string; title: string; content: string } {
  if (!value || typeof value !== 'object') throw new Error(`articles[${index}] must be an object`)
  const row = value as Record<string, unknown>
  return {
    slug: assertString(row.slug, `articles[${index}].slug`),
    title: assertString(row.title, `articles[${index}].title`),
    content: assertString(row.content, `articles[${index}].content`),
  }
}

async function askAcademy(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const question = assertString(input.question, 'question')
  const rawArticles = Array.isArray(input.articles) ? input.articles : []
  if (rawArticles.length === 0) throw new Error('At least one Academy article is required')
  const articles = rawArticles.map((a, i) => assertArticle(a, i))

  const context = articles
    .map((a) => `### ${a.slug}: ${a.title}\n\n${a.content}`)
    .join('\n\n---\n\n')

  const system = `You are the BCAT Ops Academy assistant. Answer the user's question using ONLY the provided Academy articles. Be concise and factual. Cite the article slugs you used in the "citations" array. If the articles do not contain the answer, say so and set citations to an empty array.`
  const user = `Articles:\n${context}\n\nQuestion: ${question}`

  const response = await anthropicClient().messages.stream({
    model: ASK_MODEL,
    max_tokens: ASK_MAX_TOKENS,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: ASK_SCHEMA } },
    system,
    messages: [{ role: 'user', content: user }],
  })
  const final = await response.finalMessage()
  const body = final.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
  const parsed = JSON.parse(body) as { answer: string; citations: string[] }
  await writeAudit('TmsSettings', 'default', 'ACADEMY_QUESTION_ASKED', caller, { question, citations: parsed.citations })
  return parsed
}

// ── Step L: My Brokerage settings helpers ───────────────────────────────────

async function rotateWebhookSecret(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const webhookId = assertString(input.webhookId, 'webhookId')
  const existing = await getSettings()
  const webhooks = Array.isArray(existing?.notificationWebhooks) ? (existing.notificationWebhooks as Record<string, unknown>[]) : []
  const target = webhooks.find((w) => w.id === webhookId)
  if (!target) throw new Error(`Webhook not found: ${webhookId}`)

  const secret = randomBytes(32).toString('base64url')
  await writeRawParameter(`WEBHOOK:${webhookId}`, { secret })

  const secretLast4 = secret.slice(-4)
  const now = nowIso()
  const updated = webhooks.map((w) =>
    w.id === webhookId
      ? { ...w, secretRef: parameterNameFor(`WEBHOOK:${webhookId}`), secretLast4 }
      : w,
  )

  await dynamo.send(
    new UpdateItemCommand({
      TableName: SETTINGS_TABLE_NAME,
      Key: marshall({ id: 'default' }),
      UpdateExpression: 'SET notificationWebhooks = :webhooks, updatedAt = :now, updatedBy = :by',
      ExpressionAttributeValues: marshall({ ':webhooks': updated, ':now': now, ':by': caller.email }),
    }),
  )
  await writeAudit('TmsSettings', 'default', 'WEBHOOK_SECRET_ROTATED', caller, { webhookId })
  return { webhookId, secret }
}

function importJobId(entity: ImportEntity, fileHash: string): string {
  return `imp:${fileHash.slice(0, 20)}:${entity}`
}

async function loadDirectoryByKey(entity: ImportEntity): Promise<Record<string, Record<string, unknown>>> {
  let rows: Record<string, unknown>[]
  if (entity === 'CUSTOMER') rows = await scanActiveCustomers()
  else if (entity === 'LOCATION') rows = await scanActiveLocations()
  else rows = []
  const byKey: Record<string, Record<string, unknown>> = {}
  for (const row of rows) {
    const key = entity === 'CUSTOMER' || entity === 'CARRIER_FACTOR' || entity === 'LOCATION'
      ? normalizeName(String(row.name ?? ''))
      : entity === 'CARRIER'
        ? (String(row.mcNumber ?? '').trim() ? `mc:${String(row.mcNumber).trim().toLowerCase()}` : normalizeName(String(row.name ?? '')))
        : entity === 'CHARGE_CODE'
          ? String(row.code ?? '').trim().toUpperCase()
          : entity === 'PAYMENT_TERM'
            ? String(row.key ?? '').trim().toLowerCase()
            : entity === 'VENDOR_CONTACT'
              ? String(row.email ?? '').trim().toLowerCase()
              : null
    if (key) byKey[key] = row
  }
  return byKey
}

async function previewImport(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const rows = Array.isArray(input.rows) ? (input.rows as Record<string, unknown>[]) : []
  if (rows.length > 500) throw new Error('At most 500 rows may be previewed at once.')

  const meta = validateImportJob({ ...input, createdBy: caller.email })
  const entity = meta.entity
  const { ok, errors } = validateRows(rows, meta.mapping, entity)
  const existingByKey = await loadDirectoryByKey(entity)
  const plan = planImport(ok, existingByKey, entity)

  const counts = {
    created: plan.create.length,
    updated: plan.update.length,
    skipped: plan.skip.length,
    errored: errors.length,
  }

  const now = nowIso()
  const jobId = importJobId(entity, meta.fileHash)
  const jobItem: Record<string, unknown> = {
    id: jobId,
    entity,
    status: errors.length === 0 ? 'VALIDATED' : 'DRAFT',
    fileName: meta.fileName,
    fileHash: meta.fileHash,
    mapping: meta.mapping,
    rowCount: rows.length,
    counts,
    errorKey: null,
    dryRun: true,
    note: meta.note,
    createdBy: caller.email,
    appliedAt: null,
    appliedBy: null,
    createdAt: now,
    updatedAt: now,
  }

  try {
    await dynamo.send(
      new PutItemCommand({
        TableName: IMPORT_JOB_TABLE_NAME,
        Item: marshall(jobItem, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(id)',
      }),
    )
  } catch (err: unknown) {
    if (isConditionalCheckFailed(err)) {
      // Return the first job idempotently; the caller already has the same plan.
      return { jobId, existed: true, counts, errors: errors.slice(0, 50), changes: plan.update.slice(0, 20).map((u) => u.changes) }
    }
    throw err
  }

  return {
    jobId,
    existed: false,
    counts,
    errors: errors.slice(0, 50),
    changes: plan.update.slice(0, 20).map((u) => u.changes),
  }
}

async function runImport(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const rows = Array.isArray(input.rows) ? (input.rows as Record<string, unknown>[]) : []
  if (rows.length > 500) throw new Error('At most 500 rows may be imported at once.')

  const meta = validateImportJob({ ...input, createdBy: caller.email })
  const entity = meta.entity
  if (entity !== 'CUSTOMER' && entity !== 'LOCATION') {
    throw new Error(`Import apply is not yet supported for ${entity}. Use preview to validate the file.`)
  }

  const { ok, errors } = validateRows(rows, meta.mapping, entity)
  if (errors.length > 0) {
    throw new Error(`Cannot apply: ${errors.length} row(s) failed validation. Preview first.`)
  }
  const existingByKey = await loadDirectoryByKey(entity)
  const plan = planImport(ok, existingByKey, entity)

  const now = nowIso()
  const jobId = importJobId(entity, meta.fileHash)
  let created = 0
  let updated = 0
  const skipped = plan.skip.length

  for (const row of plan.create) {
    if (entity === 'CUSTOMER') {
      await upsertCustomer(row, caller, { imported: true })
    } else if (entity === 'LOCATION') {
      await upsertLocation(row, caller)
    }
    created += 1
  }

  for (const { existing, changes } of plan.update) {
    if (entity === 'CUSTOMER') {
      await upsertCustomer({ id: existing.id, ...changes, expectedUpdatedAt: existing.updatedAt ?? '' }, caller)
    } else if (entity === 'LOCATION') {
      await upsertLocation({ id: existing.id, ...changes, expectedUpdatedAt: existing.updatedAt ?? '' }, caller)
    }
    updated += 1
  }

  const jobItem: Record<string, unknown> = {
    id: jobId,
    entity,
    status: 'APPLIED',
    fileName: meta.fileName,
    fileHash: meta.fileHash,
    mapping: meta.mapping,
    rowCount: rows.length,
    counts: { created, updated, skipped, errored: 0 },
    errorKey: null,
    dryRun: false,
    note: meta.note,
    createdBy: caller.email,
    appliedAt: now,
    appliedBy: caller.email,
    createdAt: now,
    updatedAt: now,
  }

  try {
    await dynamo.send(
      new PutItemCommand({
        TableName: IMPORT_JOB_TABLE_NAME,
        Item: marshall(jobItem, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(id)',
      }),
    )
  } catch (err: unknown) {
    if (isConditionalCheckFailed(err)) {
      return { jobId, existed: true, counts: jobItem.counts }
    }
    throw err
  }

  return { jobId, existed: false, counts: jobItem.counts }
}

async function listImportJobs(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const entity = typeof input.entity === 'string' ? (input.entity.trim().toUpperCase() as ImportEntity) : null
  if (entity && !IMPORT_ENTITIES.includes(entity)) throw new Error(`"${entity}" is not an importable entity.`)
  const rows = await scanTable(IMPORT_JOB_TABLE_NAME)
  const filtered = entity ? rows.filter((r) => r.entity === entity) : rows
  return {
    jobs: (filtered as Record<string, unknown>[])
      .map((r) => ({ ...r, mapping: asJson(r.mapping), counts: asJson(r.counts) } as Record<string, unknown>))
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))),
  }
}

// ── Merge actions ──────────────────────────────────────────────────────────────

const MERGE_PAGE_SIZE = 25

async function loadMergeContext(input: Record<string, unknown>): Promise<{
  sourceId: string
  targetId: string
  sourceLoc: Record<string, unknown>
  targetLoc: Record<string, unknown>
  loads: Record<string, unknown>[]
}> {
  const sourceId = assertString(input.sourceId, 'sourceId')
  const targetId = assertString(input.targetId, 'targetId')
  if (sourceId === targetId) throw new Error('Source and target must differ')

  const [sourceLoc, targetLoc] = await Promise.all([
    getById(LOCATION_TABLE_NAME, sourceId),
    getById(LOCATION_TABLE_NAME, targetId),
  ])
  if (!sourceLoc) throw new Error(`Source location not found: ${sourceId}`)
  if (!targetLoc) throw new Error(`Target location not found: ${targetId}`)
  if (sourceLoc.active === false) throw new Error('Source location is archived')
  if (targetLoc.active === false) throw new Error('Target location is archived')
  if (sourceLoc.mergedIntoId) throw new Error('Source location is already merged')
  if (targetLoc.mergedIntoId) throw new Error('Target location is already merged')

  let cursor: string | null = targetId
  const visited = new Set<string>()
  while (cursor) {
    if (visited.has(cursor)) throw new Error('Merge cycle detected')
    visited.add(cursor)
    const next = await getById(LOCATION_TABLE_NAME, cursor)
    cursor = next && typeof next.mergedIntoId === 'string' ? next.mergedIntoId : null
  }
  if (visited.has(sourceId)) throw new Error('Merge cycle detected')

  const loads = (await scanLoads()).filter((l) => hasStopWithLocationId(l, sourceId))
  return { sourceId, targetId, sourceLoc, targetLoc, loads }
}

async function previewMergeLocations(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { sourceId, targetId, loads } = await loadMergeContext(input)
  return { sourceId, targetId, loadCount: loads.length }
}

async function createMergeJob(
  jobId: string,
  sourceId: string,
  targetId: string,
  loadCount: number,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const now = nowIso()
  const item: Record<string, unknown> = {
    id: jobId,
    sourceId,
    targetId,
    status: 'RUNNING',
    processedCount: 0,
    remainingCount: loadCount,
    error: null,
    createdBy: caller.email,
    updatedBy: caller.email,
    createdAt: now,
    updatedAt: now,
  }
  await dynamo.send(
    new PutItemCommand({
      TableName: MERGE_JOB_TABLE_NAME,
      Item: marshall(item, { removeUndefinedValues: true }),
      ConditionExpression: 'attribute_not_exists(id)',
    }),
  )
  return item
}

async function updateMergeJob(
  jobId: string,
  patch: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const values: Record<string, AttributeValue> = { ':updatedAt': { S: nowIso() }, ':updatedBy': { S: caller.email } }
  const names: Record<string, string> = { '#updatedAt': 'updatedAt', '#updatedBy': 'updatedBy' }
  const sets: string[] = ['#updatedAt = :updatedAt', '#updatedBy = :updatedBy']
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'id' || key === 'createdAt' || key === 'createdBy') continue
    names[`#${key}`] = key
    values[`:${key}`] = marshall({ [key]: value }, { removeUndefinedValues: true })[key]
    sets.push(`#${key} = :${key}`)
  }
  const result = await dynamo.send(
    new UpdateItemCommand({
      TableName: MERGE_JOB_TABLE_NAME,
      Key: marshall({ id: jobId }),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }),
  )
  if (!result.Attributes) throw new Error('Merge job update failed')
  return unmarshall(result.Attributes)
}

async function freezeSourceLocation(
  sourceId: string,
  targetId: string,
  jobId: string,
  caller: Caller,
  sourceUpdatedAt?: string,
): Promise<void> {
  const values: Record<string, AttributeValue> = {
    ':targetId': { S: targetId },
    ':jobId': { S: jobId },
    ':active': { BOOL: false },
    ':updatedAt': { S: nowIso() },
    ':updatedBy': { S: caller.email },
  }
  values[':noMerge'] = { NULL: true }
  const conditionParts = ['attribute_exists(id)', '(attribute_not_exists(mergedIntoId) OR mergedIntoId = :noMerge)']
  if (sourceUpdatedAt) {
    values[':sourceUpdatedAt'] = { S: sourceUpdatedAt }
    conditionParts.push('updatedAt = :sourceUpdatedAt')
  }
  try {
    await dynamo.send(
      new UpdateItemCommand({
        TableName: LOCATION_TABLE_NAME,
        Key: marshall({ id: sourceId }),
        ConditionExpression: conditionParts.join(' AND '),
        UpdateExpression:
          'SET mergedIntoId = :targetId, mergeJobId = :jobId, active = :active, updatedAt = :updatedAt, updatedBy = :updatedBy',
        ExpressionAttributeValues: values,
      }),
    )
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('ConditionalCheckFailed') || msg.includes('TransactionCanceled')) {
      throw conflictError('location', err)
    }
    throw err
  }
}

function buildRepointedStops(load: Record<string, unknown>, sourceId: string, targetId: string): {
  stops: StopShape[]
  derived: Record<string, unknown>
} {
  const stops = loadStops(load)
  const modifiedStops = stops.map((s) =>
    s.locationId === sourceId
      ? {
          ...s,
          locationId: targetId,
          address: { ...(s.address ?? {}), mergedFromLocationId: sourceId },
        }
      : s,
  )
  const derived = deriveLegacyFields(modifiedStops)
  return { stops: modifiedStops, derived }
}

async function repointLoadsPage(
  page: Record<string, unknown>[],
  sourceId: string,
  targetId: string,
  caller: Caller,
  _job: { id: string },
): Promise<void> {
  const client = await getDataClient()
  const maxAttempts = 3
  for (let currentLoad of page) {
    const loadId = String(currentLoad.id)
    let succeeded = false
    let attempts = 0
    while (!succeeded && attempts < maxAttempts) {
      const { stops, derived } = buildRepointedStops(currentLoad, sourceId, targetId)
      const result = await client.models.Load.update(
        {
          id: loadId,
          stops: JSON.stringify(stops),  // AWSJSON travels as a string (same as src/lib/apiClient.ts)
          originName: derived.originName as string | null,
          originCity: derived.originCity as string | null,
          destinationName: derived.destinationName as string | null,
          destinationCity: derived.destinationCity as string | null,
          pickupDriverId: derived.pickupDriverId as string | null,
          deliveryDriverId: derived.deliveryDriverId as string | null,
          pickupAppt: derived.pickupAppt as string,
          deliveryAppt: derived.deliveryAppt as string,
          updatedBy: caller.email,
        },
        { condition: updatedAtCondition(String(currentLoad.updatedAt ?? '')) },
      )
      const rawErrors = result.errors
      const errors = Array.isArray(rawErrors) ? rawErrors : rawErrors ? [rawErrors] : []
      if (result.data != null && errors.length === 0) {
        succeeded = true
      } else {
        attempts++
        if (attempts >= maxAttempts) {
          throw new Error(`Load ${loadId} could not be repointed after ${maxAttempts} attempts`)
        }
        const fresh = await getById(LOAD_TABLE_NAME, loadId)
        if (!fresh || !hasStopWithLocationId(fresh, sourceId)) {
          // Already handled by another writer; count as done.
          succeeded = true
        } else {
          currentLoad = fresh
        }
      }
    }
  }
}

async function executeMergeJob(
  job: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const sourceId = String(job.sourceId)
  const targetId = String(job.targetId)
  const processedBefore = Number(job.processedCount ?? 0)
  const loads = (await scanLoads()).filter((l) => hasStopWithLocationId(l, sourceId))
  const page = loads.slice(0, MERGE_PAGE_SIZE)
  const remainingCount = Math.max(loads.length - page.length, 0)
  try {
    if (page.length > 0) {
      await repointLoadsPage(page, sourceId, targetId, caller, { id: String(job.id) })
    }
    const processedCount = processedBefore + page.length
    return await updateMergeJob(
      String(job.id),
      {
        status: remainingCount > 0 ? 'RUNNING' : 'COMPLETED',
        processedCount,
        remainingCount,
        error: null,
      },
      caller,
    )
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err)
    return await updateMergeJob(
      String(job.id),
      { status: 'FAILED', error, processedCount: processedBefore, remainingCount },
      caller,
    )
  }
}

async function mergeLocations(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const { sourceId, targetId, sourceLoc, loads } = await loadMergeContext(input)
  const jobId = newId()
  const job = await createMergeJob(jobId, sourceId, targetId, loads.length, caller)
  try {
    await freezeSourceLocation(sourceId, targetId, jobId, caller, sourceLoc.updatedAt as string | undefined)
  } catch (err: unknown) {
    // Never leave a RUNNING job behind a source that was not frozen.
    await updateMergeJob(jobId, { status: 'FAILED', error: err instanceof Error ? err.message : String(err), remainingCount: loads.length }, caller)
    throw err
  }
  return executeMergeJob(job, caller)
}

async function resumeMerge(input: Record<string, unknown>, caller: Caller): Promise<Record<string, unknown>> {
  const jobId = assertString(input.jobId, 'jobId')
  const job = await getById(MERGE_JOB_TABLE_NAME, jobId)
  if (!job) throw new Error(`Merge job not found: ${jobId}`)
  if (job.status === 'COMPLETED') return job

  const sourceLoc = await getById(LOCATION_TABLE_NAME, String(job.sourceId))
  if (!sourceLoc) throw new Error(`Source location not found: ${job.sourceId}`)
  if (sourceLoc.mergedIntoId !== job.targetId) {
    throw new Error('Source location is not frozen for this merge job')
  }

  return executeMergeJob(job, caller)
}

// ── Step R: revenue ownership taxonomy and department views ───────────────────
//
// `OwnershipDivision`, `OwnershipRule` and `ShipmentView` are data an admin edits —
// the three businesses, Ivan's subsidiaries and the department slices are SEED ROWS,
// not constants. This Lambda is their only writer. The rules decide which division
// earns a shipment, so a broken tree (a cycle, a rule pointing at nothing) would
// silently untag the board: every save is validated against the WHOLE resulting set
// by the same pure functions the client and `tmsShipmentActions` resolve with.
//
// Nothing here deletes. Archiving sets `active false`, so a shipment already tagged
// with a division stays resolvable and a rule that was retired can still be read in
// the history.

/** One audit row per write. Best effort: history must not refuse a saved division. */
async function writeAudit(
  entityType: string,
  entityId: string,
  action: string,
  caller: Caller,
  changes: Record<string, unknown>,
): Promise<void> {
  if (!AUDIT_LOG_TABLE_NAME) return
  const now = nowIso()
  try {
    await dynamo.send(
      new PutItemCommand({
        TableName: AUDIT_LOG_TABLE_NAME,
        Item: marshall(
          {
            id: randomUUID(),
            __typename: 'AuditLog',
            entityType,
            entityId,
            action,
            user: caller.email,
            changes: JSON.stringify(changes),
            createdAt: now,
            updatedAt: now,
          },
          { removeUndefinedValues: true },
        ),
      }),
    )
  } catch (err) {
    console.warn('[tms-directory-actions] audit log write failed:', String(err))
  }
}

function isConditionalCheckFailed(err: unknown): boolean {
  const name = err instanceof Error ? err.name : ''
  const msg = err instanceof Error ? err.message : String(err)
  return name === 'ConditionalCheckFailedException' || msg.includes('ConditionalCheckFailed')
}

async function scanTable(tableName: string): Promise<Record<string, unknown>[]> {
  if (!tableName) throw new Error('Table is not configured on this function')
  const items: Record<string, unknown>[] = []
  let startKey: Record<string, AttributeValue> | undefined
  do {
    const page: { Items?: Record<string, AttributeValue>[]; LastEvaluatedKey?: Record<string, AttributeValue> } =
      await dynamo.send(new ScanCommand({ TableName: tableName, ExclusiveStartKey: startKey }))
    for (const item of page.Items ?? []) items.push(unmarshall(item))
    startKey = page.LastEvaluatedKey
  } while (startKey)
  return items
}

/**
 * An `a.json()` column is an AWSJSON string through AppSync but a map when it was
 * written with the raw SDK, and both shapes are on the table. Read either.
 */
function asJson<T>(value: unknown): T | null {
  if (value == null) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    try {
      return JSON.parse(trimmed) as T
    } catch {
      return null
    }
  }
  return value as T
}

async function listDivisionRows(): Promise<OwnershipDivisionRecord[]> {
  const rows = await scanTable(OWNERSHIP_DIVISION_TABLE_NAME)
  return rows.map((row) => ({
    ...(row as unknown as OwnershipDivisionRecord),
    owners: asJson(row.owners),
    flows: asJson(row.flows),
  }))
}

async function listRuleRows(): Promise<OwnershipRuleRecord[]> {
  const rows = await scanTable(OWNERSHIP_RULE_TABLE_NAME)
  return rows.map((row) => ({
    ...(row as unknown as OwnershipRuleRecord),
    condition: asJson(row.condition) ?? { kind: 'ALWAYS', value: null },
  }))
}

async function listViewRows(): Promise<ShipmentViewRecord[]> {
  const rows = await scanTable(SHIPMENT_VIEW_TABLE_NAME)
  // Read-time fallback: a view that points at a deleted column template resolves
  // to its own `columns` array, so deleting a template never breaks the views
  // that reference it.
  const templates = await scanTable(SHIPMENT_COLUMN_TEMPLATE_TABLE_NAME)
  const templatesById = new Map(templates.map((t) => [String(t.id), t]))
  return rows.map((row) => {
    const view = {
      ...(row as unknown as ShipmentViewRecord),
      filters: asJson(row.filters) ?? {},
      sort: asJson(row.sort),
      audience: asJson(row.audience),
    } as ShipmentViewRecord
    const resolved = resolveViewColumns(view as unknown as Record<string, unknown>, templatesById)
    ;(view as unknown as Record<string, unknown>).resolvedColumns = resolved
    return view
  })
}

export function resolveViewColumns(
  view: Record<string, unknown>,
  templatesById: Map<string, Record<string, unknown>>,
): string[] | null {
  const fallback = Array.isArray(view.columns) ? (view.columns as string[]) : null
  const templateId = typeof view.columnTemplateId === 'string' ? view.columnTemplateId : null
  if (!templateId) return fallback
  const template = templatesById.get(templateId)
  if (!template) return fallback
  return Array.isArray(template.columns) ? (template.columns as string[]) : fallback
}

/** The next free slot at the end of a list, so a new row never lands in the middle. */
function nextSortOrder(rows: { sortOrder?: number | null }[], step: number): number {
  let max = 0
  for (const row of rows) {
    const value = typeof row.sortOrder === 'number' && Number.isFinite(row.sortOrder) ? row.sortOrder : 0
    if (value > max) max = value
  }
  return max + step
}

/**
 * Write a whole row back under its version. There is no `expectedUpdatedAt` on these
 * three tables' client inputs, so the CAS token is the `version` this call just read:
 * a second editor who saved in between bumps it and this write is refused.
 */
async function putVersioned(
  tableName: string,
  item: Record<string, unknown>,
  expectedVersion: number | null,
  label: string,
): Promise<Record<string, unknown>> {
  try {
    await dynamo.send(
      new PutItemCommand({
        TableName: tableName,
        Item: marshall(item, { removeUndefinedValues: true }),
        ConditionExpression: expectedVersion == null ? 'attribute_not_exists(id)' : '#version = :expectedVersion',
        ExpressionAttributeNames: expectedVersion == null ? undefined : { '#version': 'version' },
        ExpressionAttributeValues:
          expectedVersion == null ? undefined : { ':expectedVersion': { N: String(expectedVersion) } },
      }),
    )
    return item
  } catch (err: unknown) {
    if (isConditionalCheckFailed(err)) throw conflictError(label, err)
    throw err
  }
}

/** `active false`, version bumped, nothing removed. The only retirement there is. */
async function archiveVersioned(
  tableName: string,
  id: string,
  existing: { version?: number | null },
  caller: Caller,
  label: string,
): Promise<Record<string, unknown>> {
  const values: Record<string, AttributeValue> = {
    ':active': { BOOL: false },
    ':updatedAt': { S: nowIso() },
    ':updatedBy': { S: caller.email },
    ':version': { N: String((existing.version ?? 0) + 1) },
    ':expectedVersion': { N: String(existing.version ?? 0) },
  }
  try {
    const result = await dynamo.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall({ id }),
        ConditionExpression: '#version = :expectedVersion',
        UpdateExpression: 'SET active = :active, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = :version',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    )
    if (!result.Attributes) throw new Error(`${label} archive failed`)
    return unmarshall(result.Attributes)
  } catch (err: unknown) {
    if (isConditionalCheckFailed(err)) throw conflictError(label, err)
    throw err
  }
}

async function saveOwnershipDivision(
  input: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const code = assertString(input.code, 'code')
  const name = assertString(input.name, 'name')
  const givenId = optionalString(input.id, 64)
  // The id IS the code, so a rename never orphans a shipment already tagged with it.
  if (givenId != null && givenId !== code) {
    throw new Error("A division's code cannot be changed — archive this one and add the new code.")
  }

  const divisions = await listDivisionRows()
  const existing = divisions.find((d) => d.id === code) ?? null
  if (existing == null && givenId != null) {
    throw new Error(`Division not found: ${givenId}`)
  }
  if (existing != null && givenId == null) {
    throw new Error(`Division code "${code}" already exists — open it to edit it.`)
  }

  // Step U3. An older client that omits the key must not erase the stored address; sending
  // null or '' clears it, and clearing is only allowed on a division that is not active.
  const intakeEmail = normalizeIntakeEmail(
    'intakeEmail' in input ? input.intakeEmail : existing?.intakeEmail,
  )

  // Phase 0. An address nobody has confirmed (the seeded placeholders) is badged UNCONFIRMED. An
  // explicit flag wins; otherwise a person changing the address confirms it, and a save that
  // leaves the address alone (or omits it) keeps whatever was stored.
  const explicitConfirmed = optionalBoolean(input.intakeEmailConfirmed)
  const intakeEmailConfirmed =
    explicitConfirmed ??
    ('intakeEmail' in input && intakeEmail != null && intakeEmail !== (existing?.intakeEmail ?? null)
      ? true
      : existing?.intakeEmailConfirmed ?? null)

  const now = nowIso()
  const item: Record<string, unknown> = {
    id: code,
    __typename: 'OwnershipDivision',
    code,
    name,
    brand: optionalString(input.brand, 120),
    parentId: optionalString(input.parentId, 64),
    color: optionalString(input.color, 32),
    sortOrder:
      optionalInteger(input.sortOrder, { min: 0, max: 1_000_000 }) ??
      existing?.sortOrder ??
      nextSortOrder(divisions, 10),
    active: optionalBoolean(input.active) ?? existing?.active ?? true,
    owners: optionalJsonObject(input.owners),
    flows: optionalJsonObject(input.flows),
    intakeEmail,
    intakeEmailConfirmed,
    createdBy: existing?.createdBy ?? caller.email,
    updatedBy: caller.email,
    version: (existing?.version ?? 0) + 1,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }

  // Required on every save of an ACTIVE division — checked for the row being saved only,
  // so editing or archiving one division never fails on another that still has no address.
  if (item.active === true && intakeEmail == null) {
    throw new Error(
      `A division needs an intake e-mail address — choose the address tender e-mails for ${name} arrive at`,
    )
  }
  if (intakeEmail != null) {
    const check = checkIntakeEmail(intakeEmail)
    if (check.problem) throw new Error(check.message ?? 'Invalid intake e-mail address')
  }

  // Validated over the resulting SET, not over this row: a parent that closes a cycle
  // is only visible from the whole tree.
  const next = divisions
    .filter((d) => d.id !== code)
    .concat(item as unknown as OwnershipDivisionRecord)
  const errors = validateDivisions(next)
  if (errors.length > 0) throw new Error(errors.join(' '))

  // Structure is not enough: an active subdivision under an archived parent would
  // tag shipments with a top-level code the sidebar and the dashboards no longer
  // list, because `resolveDivision` reads only the matched row's `active` and then
  // rolls up through `parentId`. Every ancestor has to be active too.
  if (item.active === true) {
    const byId = new Map(next.map((d) => [d.id, d]))
    const seen = new Set<string>([code])
    let parentId = optionalString(item.parentId, 64)
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = byId.get(parentId)
      if (!parent) break
      if (!parent.active) {
        throw new Error(`"${name}" cannot be active under the archived division "${parent.name}"`)
      }
      parentId = parent.parentId ?? null
    }
  }

  await putVersioned(OWNERSHIP_DIVISION_TABLE_NAME, item, existing ? existing.version ?? 0 : null, 'division')
  await writeAudit('OwnershipDivision', code, 'SAVE_OWNERSHIP_DIVISION', caller, {
    created: existing == null,
    name,
    parentId: item.parentId,
    active: item.active,
    intakeEmail: { before: existing?.intakeEmail ?? null, after: intakeEmail },
  })
  return item
}

async function archiveOwnershipDivision(
  input: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const id = assertString(input.id, 'id')
  const divisions = await listDivisionRows()
  const existing = divisions.find((d) => d.id === id) ?? null
  if (!existing) throw new Error(`Division not found: ${id}`)

  const child = divisions.find((d) => d.id !== id && d.active && d.parentId === existing.code)
  if (child) {
    throw new Error(
      `"${existing.name}" still has an active subsidiary ("${child.name}") — archive the subsidiary first.`,
    )
  }
  const rules = await listRuleRows()
  const rule = rules.find((r) => r.active && r.divisionCode === existing.code)
  if (rule) {
    throw new Error(
      `An active rule ("${rule.name ?? rule.id}") still tags shipments as "${existing.name}" — change or deactivate it first.`,
    )
  }

  const archived = await archiveVersioned(OWNERSHIP_DIVISION_TABLE_NAME, id, existing, caller, 'division')
  await writeAudit('OwnershipDivision', id, 'ARCHIVE_OWNERSHIP_DIVISION', caller, { name: existing.name })
  return archived
}

/**
 * The whole ordered list, every time. Order IS the rule ("first match wins"), so
 * `sortOrder` is the array index × 10 and a rule left out of the list is deactivated
 * rather than deleted — the history of what tagged a shipment has to stay readable.
 */
async function saveOwnershipRules(
  input: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>[]> {
  const rules = optionalJsonArray(input.rules)
  if (rules == null) throw new Error('rules is required')
  if (rules.length > 200) throw new Error('rules cannot hold more than 200 entries')

  const divisions = await listDivisionRows()
  const existingRules = await listRuleRows()
  const priorById = new Map(existingRules.map((r) => [r.id, r]))
  const now = nowIso()
  const seenIds = new Set<string>()

  const items = rules.map((raw, index) => {
    const row = assertRecord(raw, index, 'rules')
    const id = optionalString(row.id, 64) ?? `rule-${randomUUID()}`
    if (seenIds.has(id)) throw new Error(`rules[${index}] repeats the rule id "${id}"`)
    seenIds.add(id)
    const prior = priorById.get(id) ?? null
    const condition = optionalJsonObject(row.condition)
    if (!condition) throw new Error(`rules[${index}].condition is required`)
    return {
      id,
      __typename: 'OwnershipRule',
      name: optionalString(row.name, 120),
      sortOrder: index * 10,
      active: optionalBoolean(row.active) ?? true,
      condition: {
        kind: assertString(condition.kind, `rules[${index}].condition.kind`),
        value: optionalString(condition.value, 400),
      },
      divisionCode: assertString(row.divisionCode, `rules[${index}].divisionCode`),
      createdBy: prior?.createdBy ?? caller.email,
      updatedBy: caller.email,
      version: (prior?.version ?? 0) + 1,
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    } as Record<string, unknown>
  })

  const errors = validateRules(items as unknown as OwnershipRuleRecord[], divisions)
  if (errors.length > 0) throw new Error(errors.join(' '))

  for (const item of items) {
    const prior = priorById.get(item.id as string) ?? null
    await putVersioned(OWNERSHIP_RULE_TABLE_NAME, item, prior ? prior.version ?? 0 : null, 'ownership rule')
  }

  const deactivated: string[] = []
  for (const prior of existingRules) {
    if (seenIds.has(prior.id) || !prior.active) continue
    await archiveVersioned(OWNERSHIP_RULE_TABLE_NAME, prior.id, prior, caller, 'ownership rule')
    deactivated.push(prior.id)
  }

  await writeAudit('OwnershipRule', 'list', 'SAVE_OWNERSHIP_RULES', caller, {
    saved: items.map((r) => r.id),
    deactivated,
  })
  return items
}

/** Every clause a saved view may carry. An unknown key is a typo that would filter nothing. */
const SHIPMENT_VIEW_FILTER_KEYS: Record<keyof ShipmentViewFilters, 'list' | 'text' | 'flag' | 'json'> = {
  divisions: 'list',
  subdivisions: 'list',
  statuses: 'list',
  carrierType: 'text',
  repId: 'text',
  pickupWindow: 'text',
  docsState: 'text',
  trackingState: 'text',
  arStatuses: 'list',
  apStatuses: 'list',
  quoteToBooked: 'flag',
  search: 'text',
  board: 'json',
}

const BOARD_COLUMN_KEYS_LOOKUP: Record<string, true> = Object.fromEntries(
  BOARD_COLUMN_KEYS.map((key) => [key, true]),
)

function validateViewFilters(value: unknown): ShipmentViewFilters {
  const raw = optionalJsonObject(value) ?? {}
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (entry == null) continue
    const kind = SHIPMENT_VIEW_FILTER_KEYS[key as keyof ShipmentViewFilters]
    if (!kind) throw new Error(`"${key}" is not a shipment filter.`)
    if (kind === 'list') out[key] = optionalStringArray(entry, 64)
    else if (kind === 'flag') out[key] = optionalBoolean(entry)
    else if (kind === 'json') out[key] = optionalJsonObject(entry)
    else out[key] = optionalString(entry, 200)
  }
  return out as ShipmentViewFilters
}

async function saveShipmentView(
  input: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const name = assertString(input.name, 'name')
  // The slug IS the id and the URL. A new view gets it from its name; an existing one
  // keeps the one its links already carry.
  const slug = optionalString(input.id, 80) ?? optionalString(input.slug, 80) ?? slugify(name)
  if (!slug) throw new Error('The view needs a name with letters or numbers.')

  const views = await listViewRows()
  const existing = views.find((v) => v.id === slug) ?? null
  const now = nowIso()
  const item: Record<string, unknown> = {
    id: slug,
    __typename: 'ShipmentView',
    slug,
    name,
    department: optionalString(input.department, 80),
    description: optionalString(input.description, 400),
    filters: validateViewFilters(input.filters),
    columns: optionalStringArray(input.columns, 64),
    columnTemplateId:
      optionalString(input.columnTemplateId, 64) ??
      ((existing as unknown as Record<string, unknown> | null)?.columnTemplateId as string | null | undefined) ??
      null,
    sort: optionalJsonObject(input.sort),
    isDefault: optionalBoolean(input.isDefault) ?? existing?.isDefault ?? false,
    audience: optionalJsonObject(input.audience),
    sortOrder:
      optionalInteger(input.sortOrder, { min: 0, max: 1_000_000 }) ??
      existing?.sortOrder ??
      nextSortOrder(views, 10),
    active: optionalBoolean(input.active) ?? existing?.active ?? true,
    createdBy: existing?.createdBy ?? caller.email,
    updatedBy: caller.email,
    version: (existing?.version ?? 0) + 1,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }

  const errors = validateView(item as unknown as ShipmentViewRecord)
  if (errors.length > 0) throw new Error(errors.join(' '))

  await putVersioned(SHIPMENT_VIEW_TABLE_NAME, item, existing ? existing.version ?? 0 : null, 'shipment view')
  await writeAudit('ShipmentView', slug, 'SAVE_SHIPMENT_VIEW', caller, {
    created: existing == null,
    name,
    filters: item.filters,
  })
  return item
}

async function archiveShipmentView(
  input: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const id = assertString(input.id, 'id')
  const existing = await getById(SHIPMENT_VIEW_TABLE_NAME, id)
  if (!existing) throw new Error(`Shipment view not found: ${id}`)
  const archived = await archiveVersioned(
    SHIPMENT_VIEW_TABLE_NAME,
    id,
    existing as { version?: number | null },
    caller,
    'shipment view',
  )
  await writeAudit('ShipmentView', id, 'ARCHIVE_SHIPMENT_VIEW', caller, { name: existing.name ?? null })
  return archived
}

/** The Shipments column layouts everybody sees: All (the original id), Active and Voided. Keep in step with src/features/shipments/teamColumnLayout.ts. */
const TEAM_DEFAULT_COLUMN_TEMPLATE_ID = 'shipments-team-default'
const TEAM_DEFAULT_COLUMN_TEMPLATE_IDS: ReadonlySet<string> = new Set([
  TEAM_DEFAULT_COLUMN_TEMPLATE_ID,
  `${TEAM_DEFAULT_COLUMN_TEMPLATE_ID}-active`,
  `${TEAM_DEFAULT_COLUMN_TEMPLATE_ID}-voided`,
])

/**
 * The owner's shared layout for one dense grid (Load Review tabs, AR/AP lists, …). Keep in step with
 * GRID_DEFAULT_PREFIX in src/features/tms/grid/orgGridDefault.ts. Only the owner writes these;
 * their keys are that grid's own columns, not the board's.
 */
const GRID_DEFAULT_TEMPLATE_PREFIX = 'grid-default:'

function isGridDefaultTemplate(id: string): boolean {
  return id.startsWith(GRID_DEFAULT_TEMPLATE_PREFIX)
}

function isTeamDefaultTemplate(id: string): boolean {
  return TEAM_DEFAULT_COLUMN_TEMPLATE_IDS.has(id) || isGridDefaultTemplate(id)
}

function isColumnLayoutAdmin(caller: Caller): boolean {
  return caller.email === OWNER_EMAIL || (caller.groups ?? []).includes(ADMIN_GROUP)
}

/**
 * A person's own Shipments layout (src/lib/personalColumnLayout.ts) lives under an id built from their
 * login, so it can only be written, changed or deleted by that login: an id that names anybody else is refused.
 */
function assertOwnPersonalTemplate(id: string, caller: Caller): void {
  if (isPersonalTemplateId(id) && !isOwnPersonalTemplateId(id, caller.email)) {
    throw new Error('Forbidden: a personal column layout can only be saved by its owner')
  }
}

function assertCanWriteTeamDefault(id: string, caller: Caller): void {
  assertOwnPersonalTemplate(id, caller)
  if (isGridDefaultTemplate(id) && caller.email !== OWNER_EMAIL) {
    throw new Error('Forbidden: only the owner sets the shared column layout')
  }
  if (isTeamDefaultTemplate(id) && !isColumnLayoutAdmin(caller)) {
    throw new Error('Forbidden: only an admin can set the team default column layout')
  }
}

function authorizeColumnTemplateMutation(
  existing: Record<string, unknown>,
  caller: Caller,
): void {
  const ownerEmail = String(existing.ownerEmail ?? '')
  const shared = !!existing.shared
  const isOwner = caller.email === ownerEmail
  const isAdmin = caller.groups?.includes(ADMIN_GROUP) || caller.email === OWNER_EMAIL
  if (!isOwner && !(shared && isAdmin)) {
    throw new Error(
      shared
        ? 'Forbidden: only the owner or an admin can change a shared column template'
        : 'Forbidden: only the owner can change a private column template',
    )
  }
}

function assertColumnTemplateColumns(value: unknown, anyGridKeys = false): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('columns cannot be empty')
  }
  if (anyGridKeys && value.length > 150) throw new Error('too many columns')
  const columns: string[] = []
  for (let i = 0; i < value.length; i++) {
    const key = assertString(value[i], `columns[${i}]`)
    if (anyGridKeys) {
      if (key.length > 80) throw new Error(`"${key.slice(0, 20)}…" is not a column key`)
      columns.push(key)
      continue
    }
    if (!BOARD_COLUMN_KEYS_LOOKUP[key]) {
      throw new Error(`"${key}" is not a board column`)
    }
    columns.push(key)
  }
  return columns
}

async function saveColumnTemplate(
  input: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const name = assertString(input.name, 'name')
  // A grid default's keys belong to its own grid; its id can be longer than a template's.
  const rawId = typeof input.id === 'string' ? input.id : ''
  const gridDefault = isGridDefaultTemplate(rawId)
  const columns = assertColumnTemplateColumns(input.columns, gridDefault)
  const widths = optionalJsonObject(input.widths) ?? {}
  // Pins are part of the layout, not a second list of columns: a pinned key that is
  // not among the chosen columns would render nowhere, so it is refused here.
  // No pins is normal (nothing is locked): an empty list is valid here, unlike `columns`.
  const pinned = input.pinned == null || (Array.isArray(input.pinned) && input.pinned.length === 0) ? [] : assertColumnTemplateColumns(input.pinned, gridDefault)
  for (const key of pinned) {
    if (!columns.includes(key)) throw new Error(`"${key}" is pinned but is not one of the template's columns`)
  }
  const id = optionalString(input.id, gridDefault ? 120 : 64) ?? newId()
  assertCanWriteTeamDefault(id, caller)
  // The team default is read by everyone by definition; a personal layout is never shared.
  const shared = isTeamDefaultTemplate(id) ? true : isPersonalTemplateId(id) ? false : optionalBoolean(input.shared) ?? false

  const tableName = SHIPMENT_COLUMN_TEMPLATE_TABLE_NAME
  const existing = await getById(tableName, id)
  if (existing && !isTeamDefaultTemplate(id)) {
    authorizeColumnTemplateMutation(existing, caller)
  }

  const now = nowIso()
  const item: Record<string, unknown> = {
    id,
    __typename: 'ShipmentColumnTemplate',
    name,
    columns,
    widths,
    pinned,
    ownerEmail: existing?.ownerEmail ?? caller.email,
    shared,
    createdBy: existing?.createdBy ?? caller.email,
    updatedBy: caller.email,
    version: Number(existing?.version ?? 0) + 1,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }

  await putVersioned(tableName, item, existing ? Number(existing.version ?? 0) : null, 'column template')
  await writeAudit('ShipmentColumnTemplate', id, 'SAVE_COLUMN_TEMPLATE', caller, {
    created: existing == null,
    name,
    columns,
  })
  return item
}

async function deleteColumnTemplate(
  input: Record<string, unknown>,
  caller: Caller,
): Promise<Record<string, unknown>> {
  const id = assertString(input.id, 'id')
  assertCanWriteTeamDefault(id, caller)
  const tableName = SHIPMENT_COLUMN_TEMPLATE_TABLE_NAME
  const existing = await getById(tableName, id)
  if (!existing) throw new Error(`Column template not found: ${id}`)
  if (!isTeamDefaultTemplate(id)) authorizeColumnTemplateMutation(existing, caller)

  try {
    await dynamo.send(
      new DeleteItemCommand({
        TableName: tableName,
        Key: marshall({ id }),
        ConditionExpression: '#version = :expectedVersion',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':expectedVersion': { N: String(existing.version ?? 0) } },
      }),
    )
  } catch (err: unknown) {
    if (isConditionalCheckFailed(err)) throw conflictError('column template', err)
    throw err
  }

  await writeAudit('ShipmentColumnTemplate', id, 'DELETE_COLUMN_TEMPLATE', caller, {
    name: existing.name ?? null,
  })
  return { id, deleted: true }
}

/**
 * Resolve the Auto Shipper customer id by normalized name. The CAR_SHIPPING seed
 * rule points at this id; when the customer does not exist the rule is written
 * inactive with an explanatory name and counted, rather than inventing a customer.
 */
async function resolveAutoShipperCustomerId(): Promise<string | null> {
  try {
    const target = normalizeName('Auto Shipper')
    const customers = await scanActiveCustomers()
    const found = customers.find(
      (c) => typeof c.name === 'string' && normalizeName(c.name) === target,
    )
    return found && typeof found.id === 'string' ? found.id : null
  } catch (err: unknown) {
    console.warn('[tms-directory-actions] could not resolve Auto Shipper customer:', err)
    return null
  }
}

/**
 * The three businesses, Ivan's subsidiaries, the seed rules and the ten department
 * views, written once. Divisions and views stay `attribute_not_exists(id)` idempotent
 * so an admin edit is never overwritten. Rules converge instead: an existing seed id
 * is updated in place, a rule no longer in the seed is deactivated, and every change
 * is counted so a re-seed is observable.
 */
async function ensureOwnershipSeed(caller: Caller): Promise<Record<string, unknown>> {
  const now = nowIso()
  const stamp = (row: Record<string, unknown>, typename: string): Record<string, unknown> => ({
    ...row,
    __typename: typename,
    createdBy: 'seed',
    updatedBy: 'seed',
    version: 1,
    createdAt: now,
    updatedAt: now,
  })

  const putIfAbsent = async (tableName: string, item: Record<string, unknown>): Promise<boolean> => {
    try {
      await dynamo.send(
        new PutItemCommand({
          TableName: tableName,
          Item: marshall(item, { removeUndefinedValues: true }),
          ConditionExpression: 'attribute_not_exists(id)',
        }),
      )
      return true
    } catch (err: unknown) {
      if (isConditionalCheckFailed(err)) return false
      throw err
    }
  }

  // Resolve the one rule whose value lives in Customer data, not in source code.
  const autoShipperId = await resolveAutoShipperCustomerId()
  const seedRules = SEED_RULES.map((r) => {
    if (r.id !== 'rule-seed-auto-shipper') return r
    if (autoShipperId) {
      return {
        ...r,
        name: 'Auto Shipper customer',
        condition: { ...r.condition, value: autoShipperId },
        active: true,
      }
    }
    return {
      ...r,
      name: 'Auto Shipper customer (not found — rule inactive)',
      condition: { ...r.condition, value: '' },
      active: false,
    }
  })

  let divisionsCreated = 0
  for (const division of SEED_DIVISIONS) {
    if (await putIfAbsent(OWNERSHIP_DIVISION_TABLE_NAME, stamp({ ...division }, 'OwnershipDivision'))) {
      divisionsCreated += 1
    }
  }

  const existingRules = await listRuleRows()
  const existingById = new Map(existingRules.map((r) => [r.id, r]))
  let rulesCreated = 0
  let rulesUpdated = 0
  let rulesUnchanged = 0
  const seenIds = new Set<string>()

  for (let i = 0; i < seedRules.length; i++) {
    const seed = seedRules[i]
    seenIds.add(seed.id)
    const existing = existingById.get(seed.id)

    const desired: Record<string, unknown> = {
      id: seed.id,
      __typename: 'OwnershipRule',
      name: seed.name,
      sortOrder: i * 10,
      active: seed.active,
      condition: seed.condition,
      divisionCode: seed.divisionCode,
    }

    if (!existing) {
      await putVersioned(
        OWNERSHIP_RULE_TABLE_NAME,
        { ...desired, createdBy: 'seed', updatedBy: 'seed', version: 1, createdAt: now, updatedAt: now },
        null,
        'ownership rule',
      )
      rulesCreated += 1
      continue
    }

    const same =
      existing.name === desired.name &&
      existing.sortOrder === desired.sortOrder &&
      existing.active === desired.active &&
      existing.divisionCode === desired.divisionCode &&
      JSON.stringify(existing.condition) === JSON.stringify(desired.condition)

    if (same) {
      rulesUnchanged += 1
      continue
    }

    await putVersioned(
      OWNERSHIP_RULE_TABLE_NAME,
      {
        ...existing,
        ...desired,
        createdBy: existing.createdBy ?? 'seed',
        createdAt: existing.createdAt ?? now,
        updatedBy: caller.email,
        updatedAt: now,
        version: (existing.version ?? 0) + 1,
      },
      existing.version ?? 0,
      'ownership rule',
    )
    rulesUpdated += 1
  }

  let rulesDeactivated = 0
  for (const existing of existingRules) {
    // The seed only owns rule-seed-* rows. A person-authored rule-<uuid> must never
    // be deactivated by re-seeding, or its freight would silently fall through to
    // the BROKERAGE catch-all.
    if (!existing.id.startsWith('rule-seed-') || seenIds.has(existing.id) || !existing.active) continue
    await archiveVersioned(OWNERSHIP_RULE_TABLE_NAME, existing.id, existing, caller, 'ownership rule')
    rulesDeactivated += 1
  }

  let viewsCreated = 0
  for (const view of SEED_VIEWS) {
    if (await putIfAbsent(SHIPMENT_VIEW_TABLE_NAME, stamp({ ...view }, 'ShipmentView'))) viewsCreated += 1
  }

  // The views R2's follow-up turned into pages leave the sidebar the same way a
  // dropped seed rule leaves the stack: deactivated, never deleted.
  let viewsDeactivated = 0
  for (const id of RETIRED_SEED_VIEWS) {
    const existing = await getById(SHIPMENT_VIEW_TABLE_NAME, id)
    if (!existing || existing.active === false) continue
    await archiveVersioned(SHIPMENT_VIEW_TABLE_NAME, id, existing, caller, 'shipment view')
    viewsDeactivated += 1
  }

  const report = {
    divisionsCreated,
    rulesCreated,
    rulesUpdated,
    rulesDeactivated,
    rulesUnchanged,
    viewsCreated,
    viewsDeactivated,
    divisionsPresent: SEED_DIVISIONS.length,
    rulesPresent: seedRules.length,
    viewsPresent: SEED_VIEWS.length,
  }
  if (divisionsCreated + rulesCreated + rulesUpdated + rulesDeactivated + viewsCreated + viewsDeactivated > 0) {
    await writeAudit('OwnershipDivision', 'seed', 'ENSURE_OWNERSHIP_SEED', caller, report)
  }
  return report
}

// ── Step J: the integration framework ──────────────────────────────────────────
// `integrations.ts` takes the DynamoDB client and the audit writer rather than
// building its own, so there is one client, one audit shape and no import cycle.
const integrationDeps: IntegrationDeps = {
  dynamo,
  integrationTableName: INTEGRATION_TABLE_NAME,
  carrierTableName: CARRIER_TABLE_NAME,
  writeAudit: (entityType, entityId, auditAction, caller, changes) =>
    writeAudit(entityType, entityId, auditAction, caller, changes),
}

const mcpFindDeps: McpFindDeps = {
  ...integrationDeps,
  shipmentMessageTableName: SHIPMENT_MESSAGE_TABLE_NAME,
}

// ── Customer delete / merge / restore (customerDelete.ts) ────────────────────

async function queryAll(table: string, index: string, key: string, value: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = []
  let startKey: Record<string, AttributeValue> | undefined
  do {
    const page = await dynamo.send(new QueryCommand({
      TableName: table,
      IndexName: index,
      KeyConditionExpression: '#k = :v',
      ExpressionAttributeNames: { '#k': key },
      ExpressionAttributeValues: { ':v': { S: value } },
      ExclusiveStartKey: startKey,
    }))
    for (const item of page.Items ?? []) items.push(unmarshall(item))
    startKey = page.LastEvaluatedKey
  } while (startKey)
  return items
}

async function updateIf(table: string, id: string, set: Record<string, unknown>, field: string, expected: unknown): Promise<boolean> {
  const names: Record<string, string> = { '#cf': field }
  const values: Record<string, AttributeValue> = {}
  const parts: string[] = []
  Object.entries(set).forEach(([k, v], i) => {
    names[`#f${i}`] = k
    values[`:v${i}`] = v == null ? { NULL: true } : marshall({ x: v }, { removeUndefinedValues: true }).x
    parts.push(`#f${i} = :v${i}`)
  })
  let condition = 'attribute_exists(id) AND '
  if (expected == null) condition += '(attribute_not_exists(#cf) OR #cf = :nullv)'
  else condition += '#cf = :cv'
  if (expected == null) values[':nullv'] = { NULL: true }
  else values[':cv'] = marshall({ x: expected }).x
  try {
    await dynamo.send(new UpdateItemCommand({
      TableName: table,
      Key: marshall({ id }),
      UpdateExpression: `SET ${parts.join(', ')}`,
      ConditionExpression: condition,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }))
    return true
  } catch (err) {
    if (isConditionalCheckFailed(err)) return false
    throw err
  }
}

function customerDeleteDeps(caller: Caller, timeLeftMs?: () => number): DeleteDeps {
  return {
    tableOf: (model) => {
      const name = tableOf(`${model.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}_TABLE_NAME`, model)
      if (!name) throw new Error(`${model} table is not configured`)
      return name
    },
    get: getById,
    queryIndex: queryAll,
    scan: scanTable,
    updateIf,
    remove: async (table, id) => { await dynamo.send(new DeleteItemCommand({ TableName: table, Key: marshall({ id }) })) },
    audit: (entityId, action, changes) => writeAudit('Customer', entityId, action, caller, changes),
    now: nowIso,
    timeLeftMs,
  }
}

// ── Main handler ───────────────────────────────────────────────────────────────

export const handler = async (event: AppSyncEvent, context?: { getRemainingTimeInMillis?: () => number }): Promise<Record<string, unknown>> => {
  const action = event.arguments.action as Action
  const caller = await authorize(action, event.identity)
  const input = parseInput(event.arguments.input)

  if (isIntegrationAction(action)) {
    // LIST_INTEGRATIONS answers an array and RUN_STUB a two-part result; both ride
    // the same AWSJSON return as SAVE_OWNERSHIP_RULES already does.
    const result = await runIntegrationAction(action, input, caller, integrationDeps)
    return result as Record<string, unknown>
  }

  if (isMcpFindAction(action)) {
    // Adding a carrier through MyCarrierPackets, whether by Add or by an invitation that also makes the row, is a create.
    if (action === 'MCP_ADD_CARRIER' || (action === 'MCP_SEND_INVITE' && input.ensureCarrier === true && !input.carrierId)) assertMayCreate(caller)
    return (await runMcpFindAction(action, input, caller, mcpFindDeps)) as Record<string, unknown>
  }

  switch (action) {
    case 'UPSERT_CUSTOMER':
      return upsertCustomer(input, caller)
    case 'SET_CUSTOMER_STATUS':
      return setCustomerStatus(input, caller)
    case 'UPSERT_LOCATION':
      return upsertLocation(input, caller)
    case 'ARCHIVE_CUSTOMER':
      return archiveCustomer(input, caller)
    case 'ARCHIVE_LOCATION':
      return archiveLocation(input, caller)
    case 'REMOVE_DRIVER_NOTE':
      return removeDriverNote(input, caller)
    case 'SAVE_DIVISION':
      return saveDivision(input, caller)
    case 'SAVE_SETTINGS':
      return saveSettings(input, caller)
    case 'CAPACITY_BOARD':
      return capacityBoardAction(input, caller)
    case 'ROTATE_WEBHOOK_SECRET':
      return rotateWebhookSecret(input, caller)
    case 'ASK_ACADEMY':
      return askAcademy(input, caller)
    case 'PREVIEW_IMPORT':
      return previewImport(input, caller)
    case 'RUN_IMPORT':
      return runImport(input, caller)
    case 'LIST_IMPORT_JOBS':
      return listImportJobs(input)
    case 'PREVIEW_MERGE_LOCATIONS':
      return previewMergeLocations(input)
    case 'MERGE_LOCATIONS':
      return mergeLocations(input, caller)
    case 'RESUME_MERGE':
      return resumeMerge(input, caller)
    case 'SAVE_OWNERSHIP_DIVISION':
      return saveOwnershipDivision(input, caller)
    case 'ARCHIVE_OWNERSHIP_DIVISION':
      return archiveOwnershipDivision(input, caller)
    case 'SAVE_OWNERSHIP_RULES': {
      // The one action whose payload is a list: order IS the rule, so the whole
      // ordered array goes back. AWSJSON carries an array as happily as an object
      // and `saveOwnershipRules` in apiClient.ts is typed to receive one.
      const rules = await saveOwnershipRules(input, caller)
      return rules as unknown as Record<string, unknown>
    }
    case 'SAVE_SHIPMENT_VIEW':
      return saveShipmentView(input, caller)
    case 'ARCHIVE_SHIPMENT_VIEW':
      return archiveShipmentView(input, caller)
    case 'SAVE_COLUMN_TEMPLATE':
      return saveColumnTemplate(input, caller)
    case 'DELETE_COLUMN_TEMPLATE':
      return deleteColumnTemplate(input, caller)
    case 'ENSURE_OWNERSHIP_SEED':
      return ensureOwnershipSeed(caller)
    case 'PREVIEW_DELETE_CUSTOMER':
      return { ...(await previewDeleteCustomer(customerDeleteDeps(caller), assertString(input.id, 'id'))) }
    case 'DELETE_CUSTOMER':
      return deleteCustomer(customerDeleteDeps(caller), assertString(input.id, 'id'), input.confirmName)
    case 'MERGE_CUSTOMER':
      return { ...(await mergeCustomer(
        customerDeleteDeps(caller, context?.getRemainingTimeInMillis ? () => context.getRemainingTimeInMillis!() : undefined),
        assertString(input.sourceId, 'sourceId'),
        assertString(input.targetId, 'targetId'),
        input.confirmName,
      )) }
    case 'SYNC_CUSTOMER_NAME':
      return { ...(await syncCustomerName(
        customerDeleteDeps(caller, context?.getRemainingTimeInMillis ? () => context.getRemainingTimeInMillis!() : undefined),
        assertString(input.id, 'id'),
      )) }
    case 'RESTORE_CUSTOMER':
      return restoreCustomer(customerDeleteDeps(caller), assertString(input.id, 'id'))
    case 'GET_ROUTE_MILES':
      return { ...(await routeMiles(parsePoints(input.stops), {
        apiKey: process.env.GOOGLE_MAPS_API_KEY ?? '',
        fetchJson: async (url) => (await fetch(url)).json(),
      })) }
    default:
      throw new Error(`Unknown action: ${action}`)
  }
}
