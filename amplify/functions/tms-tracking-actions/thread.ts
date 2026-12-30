/**
 * The shipment thread (Step P8 / N4) and the bridge that carries it.
 *
 * One Gmail thread per shipment, with plus-address routing and real Message-ID /
 * In-Reply-To headers. Every outbound message is claimed first and sent second, so a
 * crash after SES or Twilio still leaves the record of what we tried to say.
 */
import type { TransactWriteItem } from '@aws-sdk/client-dynamodb'
import {
  newMessageId,
  shipmentIdFromAddresses,
  shipmentIdFromMessageId,
  threadKeyFor,
  threadReplyAddress,
} from '../../../src/lib/shipmentThread'
import { looksLikePlace, parseLocationShare, type ShareParse } from '../../../src/lib/locationShare'
import type { PingInput } from '../../../src/lib/trackingPings'
import { assertEnum, assertString, optionalString, type Caller } from '../_shared/actionInputs'
import { resolveDriverSmsForLeg } from './driverPhone'
import { isConflict, putItem, type Row, updateItemTx } from '../_shared/shipmentStore'

export type ShipmentMessageChannel = 'EMAIL' | 'SMS' | 'VOICE'
export type ShipmentMessageDirection = 'IN' | 'OUT'
export type ShipmentMessageStatus = 'SENT' | 'NOT_SENT' | 'FAILED' | 'RECEIVED'
export type ShipmentMessageKind =
  | 'RATE_CON'
  | 'CHECK_CALL'
  | 'CHECK_CALL_REPLY'
  | 'POD_REQUEST'
  | 'POD_REPLY'
  | 'ESCALATION'
  | 'CARRIER_OFFER'
  | 'QUOTE'
  | 'TENDER'
  | 'NOTE'
  | 'OTHER'
export type ShipmentMessageParty = 'DRIVER' | 'DISPATCHER' | 'CARRIER' | 'CUSTOMER' | 'INTERNAL'

export interface SendEmailOutcome {
  status: 'SENT' | 'NOT_SENT' | 'FAILED'
  providerRef: string | null
  error: string | null
}

export interface SendSmsOutcome {
  status: 'SENT' | 'NOT_SENT' | 'FAILED'
  providerRef: string | null
  error: string | null
}

export interface EmailAttachment {
  filename: string
  contentType: string
  bytes: Uint8Array
}

export interface ThreadDeps {
  tables: {
    message: string
    shipment: string
    order: string
    load: string
    loadCarrier: string
    customer: string
    settings: string
    document: string
    checkCall: string
    trackingLink: string
    /** Step AK: Driver table, for the personal number / assigned truck. Absent = the leg's snapshot number only. */
    driver?: string
  }
  getById(tableName: string, id: string): Promise<Row | null>
  /** Step AK: TruckConfig by `truckId`. Absent = no work phones (driver texts use the leg's number). */
  getTruckConfig?(truckId: string): Promise<Row | null>
  queryIndex(tableName: string, indexName: string, keyName: string, keyValue: string): Promise<Row[]>
  transact(items: TransactWriteItem[]): Promise<void>
  readBundle(shipmentId: string): Promise<Row>
  getSettings(): Promise<Row>
  writeAudit(
    entityType: string,
    entityId: string,
    action: string,
    caller: Caller,
    changes: Row,
  ): Promise<void>
  sendEmail(input: {
    to: string
    cc?: string | null
    subject: string
    body: string
    messageId: string
    inReplyTo?: string | null
    replyTo: string
    attachments?: EmailAttachment[]
  }): Promise<SendEmailOutcome>
  sendSms(input: { to: string; body: string; label: Row }): Promise<SendSmsOutcome>
  /** Geocode a free-text driver reply. Null means the text named no place. `radiusM` is the size of the guess. */
  geocode(text: string): Promise<{ city: string; state: string; lat: number; lng: number; radiusM?: number } | null>
  /** Step AO: City / state of a shared pin. Null when unknown; never throws. */
  reverseGeocode?(lat: number, lng: number): Promise<{ city: string; state: string } | null>
  /** Step AO: follow a maps short link to its final URL (allow-listed hosts only). Null when refused. */
  resolveShareLink?(url: string): Promise<string | null>
  /** Step AO: file a breadcrumb. Absent = no ping store on this deployment. */
  putPing?(input: PingInput): Promise<unknown>
  /** Fetch a document's bytes out of storage (caller already validated the s3Key). */
  readDocumentBytes(s3Key: string): Promise<Uint8Array>
  now(): string
  randomId(): string
}

const MESSAGE_CHANNELS: readonly ShipmentMessageChannel[] = ['EMAIL', 'SMS', 'VOICE']
const MESSAGE_KINDS: readonly ShipmentMessageKind[] = [
  'RATE_CON',
  'CHECK_CALL',
  'CHECK_CALL_REPLY',
  'POD_REQUEST',
  'POD_REPLY',
  'ESCALATION',
  'CARRIER_OFFER',
  'QUOTE',
  'TENDER',
  'NOTE',
  'OTHER',
]
const MESSAGE_PARTIES: readonly ShipmentMessageParty[] = ['DRIVER', 'DISPATCHER', 'CARRIER', 'CUSTOMER', 'INTERNAL']
const OUTBOUND_STATUSES: readonly ShipmentMessageStatus[] = ['SENT', 'NOT_SENT', 'FAILED']

function cleanRecipient(value: unknown): string | null {
  const v = optionalString(value, 500)
  return v && v.trim() ? v.trim() : null
}

function to_lc(to: string | null): string[] {
  return (to ?? '').split(/[,;]/).map((a) => a.trim().toLowerCase()).filter(Boolean)
}

function cleanKind(value: unknown): ShipmentMessageKind {
  const v = optionalString(value, 40)
  return assertEnum(v ?? 'OTHER', MESSAGE_KINDS, 'kind')
}

function cleanParty(value: unknown): ShipmentMessageParty | null {
  const v = optionalString(value, 40)
  return v && (MESSAGE_PARTIES as readonly string[]).includes(v) ? (v as ShipmentMessageParty) : null
}

function firstNameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? ''
  const name = local.split(/[._-]/)[0] ?? ''
  if (!name) return 'BCAT'
  return name.charAt(0).toUpperCase() + name.slice(1)
}

function signatureFor(authorKind: 'AGENT' | 'PERSON', authorName: string | null): string {
  if (authorKind === 'PERSON' && authorName) return `— ${authorName}, BCAT Tracking`
  return '— BCAT Tracking Assistant'
}

/** Open the thread idempotently; a second call returns the existing threadKey. */
export async function openShipmentThread(deps: ThreadDeps, shipmentId: string, caller: Caller): Promise<Row> {
  const shipment = await deps.getById(deps.tables.shipment, shipmentId)
  if (!shipment) throw new Error(`Shipment not found: ${shipmentId}`)
  if (shipment.threadKey) {
    return { shipment, threadKey: shipment.threadKey, threadOpenedAt: shipment.threadOpenedAt }
  }

  const threadKey = threadKeyFor(shipmentId)
  const now = deps.now()
  const patch = {
    threadKey,
    threadOpenedAt: now,
    updatedAt: now,
    updatedBy: caller.email,
  }
  await deps.transact([
    updateItemTx(deps.tables.shipment, shipmentId, patch, String(shipment.updatedAt ?? '')),
  ])
  return { ...shipment, ...patch }
}

/**
 * Claim, send, record.
 *
 * The row is written with status NOT_SENT before the provider is asked, so a crash
 * after SES or Twilio never loses the message body. VOICE is refused outright because
 * voice is deferred in this build.
 */
export async function sendShipmentMessage(deps: ThreadDeps, input: Row, caller: Caller): Promise<Row> {
  const channel = assertEnum<ShipmentMessageChannel>(input.channel as string, MESSAGE_CHANNELS, 'channel')
  if (channel === 'VOICE') throw new Error('voice is not switched on yet')

  const shipmentId = assertString(input.shipmentId, 'shipmentId')
  const shipment = await deps.getById(deps.tables.shipment, shipmentId)
  if (!shipment) throw new Error(`Shipment not found: ${shipmentId}`)
  const threadKey = String(shipment.threadKey ?? '')
  if (!threadKey) throw new Error('Shipment thread has not been opened')

  const kind = cleanKind(input.kind)
  const now = deps.now()
  const isEmail = channel === 'EMAIL'
  const explicitTo = cleanRecipient(input.to)
  let cc = cleanRecipient(input.cc)
  let subject = optionalString(input.subject, 1000)
  const body = optionalString(input.body, 50000)
  let inReplyTo = optionalString(input.inReplyTo, 500)
  // An e-mail with no subject continues the shipment's own thread (Ryne 2026-11-10): the rate confirmation e-mail already carries the
  // order number in its subject, so the reply is "Re: <that subject>" and answers the newest message that has a Message-ID.
  if (isEmail && !subject) {
    const thread = await deps.queryIndex(deps.tables.message, 'shipmentMessagesByShipmentIdAndAt', 'shipmentId', shipmentId)
    const emails = thread.filter((m) => m.channel === 'EMAIL' && typeof m.subject === 'string' && m.subject).sort((a, b) => String(a.at).localeCompare(String(b.at)))
    const first = emails[0]
    if (first) {
      const base = String(first.subject).replace(/^(re:\s*)+/i, '')
      subject = `Re: ${base}`
      inReplyTo ??= [...emails].reverse().map((m) => optionalString(m.messageId, 500)).find(Boolean) ?? null
      // `copyThreadCc` (the signed-rate-con reply): everyone the thread's first e-mail copied, the BCAT sender included, stays on it,
      // so the person who sent the rate con sees it come back signed in the same thread.
      if (input.copyThreadCc === true) {
        const seen = new Set<string>()
        const merged: string[] = []
        for (const addr of `${cc ?? ''},${String(first.cc ?? '')}`.split(/[,;]/).map((a) => a.trim()).filter(Boolean)) {
          const k = addr.toLowerCase()
          if (!seen.has(k) && !(to_lc(explicitTo)).includes(k)) { seen.add(k); merged.push(addr) }
        }
        cc = merged.length ? merged.join(', ') : cc
      }
    }
  }
  const replyParty = cleanParty(input.party) ?? (isEmail ? 'DISPATCHER' : 'DRIVER')
  // Step AK: a driver text with no explicit number goes to the truck's work phone (personal as the fallback),
  // per the customer / shipment override. An explicit `to` always wins.
  let to = explicitTo
  if (!isEmail && !explicitTo && replyParty === 'DRIVER') {
    const loadCarrierId = optionalString(input.loadCarrierId, 100)
    const carrier = loadCarrierId ? await deps.getById(deps.tables.loadCarrier, loadCarrierId) : null
    if (carrier) {
      const target = await resolveDriverSmsForLeg(deps, { carrier, shipment })
      to = target.to
      if (!to) throw new Error(target.reason ?? 'No phone for this driver')
    }
  }
  const authorKind = input.authorKind === 'AGENT' ? 'AGENT' : 'PERSON'
  const authorName =
    typeof input.authorName === 'string' && input.authorName.trim()
      ? input.authorName.trim()
      : authorKind === 'PERSON'
        ? firstNameFromEmail(caller.email)
        : 'BCAT Tracking Assistant'
  const rfcMessageId = isEmail ? newMessageId(shipmentId, Number(input.seq ?? 0)) : null

  // Resolve validated document ids into attachment metadata + bytes.
  const sendAttachmentMeta: { name: string; contentType: string; sizeBytes?: number | null; s3Key?: string | null }[] = []
  const sendAttachmentBytes: EmailAttachment[] = []
  const documentIds = Array.isArray(input.documentIds)
    ? [...new Set(input.documentIds.map((v) => optionalString(v, 100)).filter(Boolean))]
    : []
  if (documentIds.length > 0 && !isEmail) {
    throw new Error('Attachments are e-mail only — switch the channel to E-mail')
  }
  if (documentIds.length > 0) {
    for (const rawId of documentIds) {
      const documentId = String(rawId)
      const doc = await deps.getById(deps.tables.document, documentId)
      if (!doc) throw new Error(`Attachment document not found: ${documentId}`)
      if (String(doc.shipmentId) !== shipmentId) {
        throw new Error(`${String(doc.name)} belongs to another shipment`)
      }
      const audience = String(doc.audience ?? 'ALL')
      if (audience === 'INTERNAL') {
        throw new Error(`${String(doc.name)} is internal only`)
      }
      if (audience === 'CUSTOMER') {
        throw new Error(`${String(doc.name)} is for the customer only`)
      }
      const s3Key = String(doc.s3Key ?? '')
      const attachablePrefixes = ['shipment-docs/', 'driver-docs/', 'rate-confirms/']
      if (!attachablePrefixes.some((p) => s3Key.startsWith(p))) {
        throw new Error(`${String(doc.name)} is not stored where the thread can read it`)
      }
      const name = String(doc.name ?? 'attachment')
      const contentType = String(doc.contentType ?? 'application/octet-stream')
      const sizeBytes = typeof doc.sizeBytes === 'number' ? doc.sizeBytes : null
      sendAttachmentMeta.push({ name, contentType, sizeBytes, s3Key })
      const bytes = await deps.readDocumentBytes(s3Key)
      sendAttachmentBytes.push({ filename: name, contentType, bytes })
    }
  }

  const signedBody = body ? `${body}\n\n${signatureFor(authorKind, authorName)}` : signatureFor(authorKind, authorName)

  const message: Row = {
    id: (input.id as string | undefined) || `msg:${shipmentId}:${deps.randomId()}`,
    __typename: 'ShipmentMessage',
    shipmentId,
    threadKey,
    loadId: optionalString(input.loadId, 100),
    loadCarrierId: optionalString(input.loadCarrierId, 100),
    direction: 'OUT',
    channel,
    kind,
    party: replyParty,
    to,
    from: process.env.FROM_ADDRESS || 'notifications@bcatcorp.com',
    cc,
    subject,
    body: signedBody,
    status: 'NOT_SENT',
    error: null,
    authorKind,
    authorName,
    ...(rfcMessageId ? { messageId: rfcMessageId } : {}),
    inReplyTo: inReplyTo ?? null,
    providerRef: null,
    attachments: sendAttachmentMeta.length > 0 ? sendAttachmentMeta : null,
    documentIds: documentIds.length > 0 ? documentIds : null,
    trackingLinkId: optionalString(input.trackingLinkId, 100),
    workflowRunId: optionalString(input.workflowRunId, 100),
    at: now,
    createdBy: caller.email,
    createdAt: now,
    updatedAt: now,
  }

  // Deterministic automation ids (`auto:…`) are claims: a second sweep that finds the
  // row already there has nothing to do — never a duplicate send, never an error.
  const isAutoClaim = String(message.id).startsWith('auto:')
  const duplicate = { id: message.id, shipmentId, duplicate: true, status: 'DUPLICATE' }
  if (isAutoClaim && (await deps.getById(deps.tables.message, String(message.id)))) return duplicate
  try {
    await deps.transact([putItem(deps.tables.message, message)])
  } catch (err) {
    // A concurrent sweep claimed it between the read above and this write.
    if (isAutoClaim && isConflict(err)) return duplicate
    throw err
  }

  let outcome: SendEmailOutcome | SendSmsOutcome
  if (isEmail) {
    if (!to) throw new Error('E-mail requires a recipient')
    if (!subject) throw new Error('E-mail requires a subject')
    if (!body) throw new Error('E-mail requires a body')
    outcome = await deps.sendEmail({
      to,
      cc,
      subject,
      body: signedBody,
      messageId: rfcMessageId as string,
      inReplyTo: inReplyTo ?? null,
      replyTo: threadReplyAddress(shipmentId),
      ...(sendAttachmentBytes.length > 0 ? { attachments: sendAttachmentBytes } : {}),
    })
  } else {
    if (!to) throw new Error('SMS requires a recipient number')
    if (!body) throw new Error('SMS requires a body')
    outcome = await deps.sendSms({ to, body: signedBody, label: (input.label as Row | undefined) ?? {} })
  }

  const status = (OUTBOUND_STATUSES as readonly string[]).includes(outcome.status) ? outcome.status : 'FAILED'
  const patch = {
    status,
    providerRef: outcome.providerRef ?? null,
    error: outcome.error ?? null,
    updatedAt: deps.now(),
  }
  await deps.transact([updateItemTx(deps.tables.message, String(message.id), patch, now)])

  deps.writeAudit('ShipmentMessage', String(message.id), 'SEND_SHIPMENT_MESSAGE', caller, {
    channel,
    kind,
    to,
    status,
  }).catch(() => undefined)

  return { ...message, ...patch }
}

interface TextPosition {
  city: string | null
  state: string | null
  lat: number
  lng: number
  approx: boolean
  /** Radius of the guess for an approximate fix; null for an exact pin. */
  accuracyM: number | null
  place: string | null
}

const MIN_APPROX_RADIUS_M = 2000
const MAX_APPROX_RADIUS_M = 50_000
const DEFAULT_APPROX_RADIUS_M = 5000

/**
 * Where a driver's text says they are. A shared pin (coordinates, Apple / Google Maps
 * link, short link) is exact; a text that merely looks like a place goes to the geocoder
 * and is approximate. Everything else ("Thanks") costs no geocoder call and yields no fix.
 */
async function positionOfText(deps: ThreadDeps, body: string): Promise<TextPosition | null> {
  const share = parseLocationShare(body)
  if (share) {
    let exact: Exclude<ShareParse, { kind: 'SHORT_LINK' }> | null
    if (share.kind === 'SHORT_LINK') {
      let resolved: string | null = null
      try {
        resolved = deps.resolveShareLink ? await deps.resolveShareLink(share.url) : null
      } catch (err) {
        console.warn('[tms-tracking-actions] share link not resolved', { err: String(err) })
      }
      const parsed = resolved ? parseLocationShare(resolved) : null
      exact = parsed && parsed.kind !== 'SHORT_LINK' ? parsed : null
    } else {
      exact = share
    }
    if (!exact) return null
    let rev: { city: string; state: string } | null
    try {
      rev = deps.reverseGeocode ? await deps.reverseGeocode(exact.lat, exact.lng) : null
    } catch {
      rev = null
    }
    const city = rev?.city || null
    const state = rev?.state || null
    const place = city && state ? `${city}, ${state}` : city ?? state ?? `${exact.lat.toFixed(3)}, ${exact.lng.toFixed(3)}`
    return { city, state, lat: exact.lat, lng: exact.lng, approx: false, accuracyM: null, place }
  }
  if (!looksLikePlace(body)) return null
  const geo = await deps.geocode(body)
  if (!geo) return null
  const radius = Math.min(MAX_APPROX_RADIUS_M, Math.max(MIN_APPROX_RADIUS_M, geo.radiusM ?? DEFAULT_APPROX_RADIUS_M))
  const place = geo.city && geo.state ? `${geo.city}, ${geo.state}` : geo.city || geo.state || null
  return { city: geo.city, state: geo.state, lat: geo.lat, lng: geo.lng, approx: true, accuracyM: Math.round(radius), place }
}

/**
 * Ingest an inbound message from e-mail or SMS.
 *
 * Routes from the plus address first, then from the Message-ID, then from an explicit
 * shipmentId. Deduplicates on messageId and clears the reply clock on every load in
 * the shipment that is waiting for one.
 */
/**
 * What an inbound message row keeps of its attachments: name, type and size, never the bytes.
 * The raw array carries each file's base64, and a PDF over ~300 KB pushed the row past DynamoDB's 400 KB item limit
 * ("Item size has exceeded the maximum allowed size"), so the e-mail was never filed and the bridge re-read it every run.
 * The bytes are filed separately as shipment documents by INGEST_ATTACHMENT.
 */
export function inboundAttachmentMeta(raw: unknown): { name: string; contentType: string; sizeBytes: number | null }[] | null {
  if (!Array.isArray(raw)) return null
  const out: { name: string; contentType: string; sizeBytes: number | null }[] = []
  for (const a of raw) {
    if (a == null || typeof a !== 'object') continue
    const att = a as Record<string, unknown>
    const name = optionalString(att.name, 200)
    if (!name) continue
    const base64 = typeof att.base64 === 'string' ? att.base64 : ''
    out.push({
      name,
      contentType: optionalString(att.contentType, 100) ?? 'application/octet-stream',
      sizeBytes: base64 ? Math.floor((base64.length * 3) / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0) : null,
    })
  }
  return out.length > 0 ? out : null
}

export async function ingestShipmentMessage(deps: ThreadDeps, input: Row, caller: Caller): Promise<Row> {
  const messageId = assertString(input.messageId, 'messageId')
  const to = optionalString(input.to, 500)
  const cc = optionalString(input.cc, 500)

  const fromPlus = shipmentIdFromAddresses([to, cc])
  const fromHeader = shipmentIdFromMessageId(messageId)
  const shipmentId = String(input.shipmentId ?? '') || fromPlus || fromHeader
  if (!shipmentId) {
    return { routed: false, reason: 'Could not route to a shipment from To/Cc or Message-ID' }
  }

  const existing = (
    await deps.queryIndex(deps.tables.message, 'shipmentMessagesByMessageId', 'messageId', messageId)
  )[0]
  if (existing) {
    return { routed: true, message: existing, duplicate: true }
  }

  const shipment = await deps.getById(deps.tables.shipment, shipmentId)
  if (!shipment) {
    return { routed: false, reason: `Shipment not found: ${shipmentId}` }
  }

  const threadKey = String(shipment.threadKey ?? threadKeyFor(shipmentId))
  const now = deps.now()
  const channel: ShipmentMessageChannel =
    cleanRecipient(input.channel) &&
    (MESSAGE_CHANNELS as readonly string[]).includes(cleanRecipient(input.channel) as string)
      ? (cleanRecipient(input.channel) as ShipmentMessageChannel)
      : 'EMAIL'

  const inbound: Row = {
    id: `msg:${shipmentId}:${deps.randomId()}`,
    __typename: 'ShipmentMessage',
    shipmentId,
    threadKey,
    loadId: optionalString(input.loadId, 100),
    loadCarrierId: optionalString(input.loadCarrierId, 100),
    direction: 'IN',
    channel,
    kind: cleanKind(input.kind ?? 'CHECK_CALL_REPLY'),
    party: cleanParty(input.party) ?? 'DRIVER',
    to: optionalString(input.to, 500),
    from: optionalString(input.from, 500),
    cc: cleanRecipient(input.cc),
    subject: optionalString(input.subject, 1000),
    // An inbound e-mail is never refused for being long: a rejection made the sender retry the same message every 5 minutes
    // forever. Keep the first 50,000 characters.
    body: optionalString(input.body)?.slice(0, 50000) ?? null,
    status: 'RECEIVED',
    error: null,
    messageId,
    inReplyTo: optionalString(input.inReplyTo, 500) ?? null,
    providerRef: null,
    attachments: inboundAttachmentMeta(input.attachments),
    documentIds: null,
    trackingLinkId: null,
    at: now,
    createdBy: caller.email,
    createdAt: now,
    updatedAt: now,
  }

  const loads = await deps.queryIndex(deps.tables.load, 'loadsByShipmentId', 'shipmentId', shipmentId)
  const clearAwaiting: TransactWriteItem[] = []
  for (const load of loads) {
    if (load.checkCallAwaitingSince) {
      clearAwaiting.push(
        updateItemTx(
          deps.tables.load,
          String(load.id),
          {
            updatedAt: now,
            updatedBy: caller.email,
          },
          String(load.updatedAt ?? ''),
          { remove: ['checkCallAwaitingSince'] },
        ),
      )
    }
  }

  const checkCalls: TransactWriteItem[] = []
  const loadPatches: TransactWriteItem[] = []
  const firstLoad = loads[0]
  const body = String(input.body ?? '')
  const fix = body ? await positionOfText(deps, body) : null
  const geo = fix


  if (firstLoad) {
    if (geo) {
      checkCalls.push(
        putItem(deps.tables.checkCall, {
          id: `lc:${firstLoad.id}:${deps.randomId()}`,
          __typename: 'LoadCheckCall',
          loadId: firstLoad.id,
          shipmentId,
          at: now,
          type: 'LOCATION_UPDATE',
          source: 'MANUAL',
          city: geo.city,
          state: geo.state,
          lat: geo.lat,
          lng: geo.lng,
          note: body,
          createdBy: 'thread',
          createdAt: now,
          updatedAt: now,
        }),
      )
      loadPatches.push(
        updateItemTx(
          deps.tables.load,
          String(firstLoad.id),
          {
            lastKnownAt: now,
            lastKnownCity: geo.city,
            lastKnownState: geo.state,
            lastKnownLat: geo.lat,
            lastKnownLng: geo.lng,
            // Step P8 — shift the existing fix to the previous slot before overwriting.
            ...(firstLoad.lastKnownAt
              ? {
                  lastKnownPreviousAt: firstLoad.lastKnownAt,
                  lastKnownPreviousCity: firstLoad.lastKnownCity ?? null,
                  lastKnownPreviousState: firstLoad.lastKnownState ?? null,
                  ...(firstLoad.lastKnownLat != null && firstLoad.lastKnownLng != null
                    ? { lastKnownPreviousLat: firstLoad.lastKnownLat, lastKnownPreviousLng: firstLoad.lastKnownLng }
                    : {}),
                }
              : {}),
            lastKnownSource: 'MANUAL',
            updatedAt: now,
            updatedBy: caller.email,
          },
          String(firstLoad.updatedAt ?? ''),
        ),
      )
    } else {
      checkCalls.push(
        putItem(deps.tables.checkCall, {
          id: `lc:${firstLoad.id}:${deps.randomId()}`,
          __typename: 'LoadCheckCall',
          loadId: firstLoad.id,
          shipmentId,
          at: now,
          type: 'NOTE',
          source: 'MANUAL',
          note: body,
          createdBy: 'thread',
          createdAt: now,
          updatedAt: now,
        }),
      )
    }
  }

  await deps.transact([putItem(deps.tables.message, inbound), ...clearAwaiting, ...checkCalls, ...loadPatches])

  // Step AO: one breadcrumb for the fix, after the message and check call are safe. A
  // failed ping write never undoes them. Ids only in the log, never a coordinate.
  if (fix && firstLoad && deps.putPing) {
    try {
      await deps.putPing({
        loadId: String(firstLoad.id),
        at: now,
        lat: fix.lat,
        lng: fix.lng,
        source: fix.approx ? 'sms-geocode' : 'sms-share',
        accuracyM: fix.accuracyM,
        approx: fix.approx,
        place: fix.place,
        refId: messageId,
        nowIso: now,
      })
    } catch (err) {
      console.warn('[tms-tracking-actions] ping write failed', { loadId: String(firstLoad.id), err: String(err) })
    }
  }

  return { routed: true, message: inbound }
}

/** List every message on a shipment's thread, oldest first. */
export async function listThread(deps: ThreadDeps, input: Row): Promise<Row> {
  const shipmentId = assertString(input.shipmentId, 'shipmentId')
  const rows = await deps.queryIndex(
    deps.tables.message,
    'shipmentMessagesByShipmentIdAndAt',
    'shipmentId',
    shipmentId,
  )
  return { messages: rows.sort((a, b) => String(a.at).localeCompare(String(b.at))) }
}
