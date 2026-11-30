/**
 * The Calendar's Capacity board (Ryne 2026-11-27): a card is a TRUCK WE NEED TO FILL, an open truck or driver the office has to find
 * a load for. The fields follow the DAT "Post Truck" form (available date(s), origin, destination or anywhere, equipment, load type,
 * length, maximum weight, minimum rate per mile, comments). The board is one column per day; a card with a date
 * range shows on every day in it; a covered card stays on the board, greyed, until its last day has passed.
 *
 * The board lives in ONE settings field (`TmsSettings.capacityBoard`, written only by tms-directory-actions with a compare-and-swap),
 * so there is no new table. This module is shared by the page and that Lambda: pure functions only, no I/O.
 */

export type CapacityLoadType = 'FULL' | 'PARTIAL'
export type CapacityStatus = 'OPEN' | 'COVERED'

/** The fields a person types; everything else on a card is bookkeeping. */
export interface CapacityFields {
  /** First and last day the truck is available, 'YYYY-MM-DD'. A single day has availableTo === availableFrom. */
  availableFrom: string
  availableTo: string
  /** City, ST or ZIP. */
  origin: string
  /** Optional ZIP codes the office copies into load boards; kept as typed ('60601' or '60601-1234'), a malformed one only draws a warning. */
  originZip?: string
  destinationZip?: string
  /** City, ST or a zone; '' means the truck will go anywhere. */
  destination: string
  /** Optional search radius around the origin / destination, whole miles. Destination radius only exists when there is a destination. */
  originRadiusMi?: number
  destinationRadiusMi?: number
  /** Optional wanted times, 'HH:MM' 24-hour. One time is the From alone; a window has both (To is not before From). They apply to the whole card. */
  pickupTimeFrom?: string
  pickupTimeTo?: string
  deliveryTimeFrom?: string
  deliveryTimeTo?: string
  equipment: string
  loadType: CapacityLoadType
  lengthFt: number
  /** Maximum weight in lbs (stored as `weightLbs`, the name older cards already use). */
  weightLbs?: number
  /** Minimum rate per mile in cents (250 = $2.50). */
  minRatePerMileCents?: number
  comments?: string
  /** Optional link to the driver the truck is (a Driver id). */
  driverId?: string
}

/** One entry in a card's short status history: who did what, and when. Always stamped by the server from the signed-in caller. */
export interface CapacityEvent {
  action: 'created' | 'covered' | 'reopened'
  /** The caller's login e-mail, the name every audit row carries; the page prints it as a display name. */
  by: string
  /** ISO time. */
  at: string
}

/** A card keeps its most recent events only, so the one settings row stays small. */
export const CAPACITY_HISTORY_MAX = 20

/** The history with one more event on the end, trimmed to the most recent CAPACITY_HISTORY_MAX. */
export function appendCapacityEvent(history: readonly CapacityEvent[] | undefined, event: CapacityEvent): CapacityEvent[] {
  return [...(history ?? []), event].slice(-CAPACITY_HISTORY_MAX)
}

/** A card's stored history, keeping only well-formed events (a stored card is data from the settings row, so it is read defensively). */
export function readCapacityHistory(card: { history?: unknown }): CapacityEvent[] {
  if (!Array.isArray(card.history)) return []
  return card.history.filter((e): e is CapacityEvent => {
    if (!e || typeof e !== 'object') return false
    const o = e as Record<string, unknown>
    return (o.action === 'created' || o.action === 'covered' || o.action === 'reopened') && typeof o.by === 'string' && typeof o.at === 'string'
  })
}

/**
 * One screenshot on a card: the options Ruben found for the truck. The picture itself lives in the bucket under `key`; the card keeps
 * only this small note. `by` and `at` are stamped by the server from the signed-in caller.
 */
export interface CapacityShot {
  /** The storage key, always `capacityShotPrefix(cardId)` followed by a file name. */
  key: string
  /** The file's name as the person had it ('Screenshot 2026-11-30.png'), or 'Pasted screenshot'. */
  name: string
  /** A short note, 'DAT load 1234, $2.40/mi'. */
  caption?: string
  by: string
  at: string
}

/** Most screenshots one card may hold, so the one settings row stays small. */
export const CAPACITY_SHOTS_MAX = 12
export const CAPACITY_SHOT_CAPTION_MAX = 140
/** The largest picture accepted, in bytes (the page shrinks bigger ones first). */
export const CAPACITY_SHOT_MAX_BYTES = 8 * 1024 * 1024
export const CAPACITY_SHOT_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp']

/** Where a card's screenshots live in the bucket. It reuses the existing `appt-proofs/` access grant, so no storage rule is added. */
export function capacityShotPrefix(cardId: string): string {
  return `appt-proofs/capacity/${cardId.replace(/[^\w.-]+/g, '_')}/`
}

/** A card's stored screenshots, keeping only well-formed ones (a stored card is data from the settings row, so it is read defensively). */
export function readCapacityShots(card: { shots?: unknown }): CapacityShot[] {
  if (!Array.isArray(card.shots)) return []
  return card.shots.filter((e): e is CapacityShot => {
    if (!e || typeof e !== 'object') return false
    const o = e as Record<string, unknown>
    return typeof o.key === 'string' && typeof o.name === 'string' && typeof o.by === 'string' && typeof o.at === 'string'
  })
}

export interface CapacityCard extends CapacityFields {
  id: string
  status: CapacityStatus
  /** Who marked the card Covered and when; cleared when it is reopened (the history keeps both). Stamped by the server. */
  coveredAt?: string
  coveredBy?: string
  /** Created / covered / reopened events, oldest first, at most CAPACITY_HISTORY_MAX. A card saved before this existed has none. */
  history?: CapacityEvent[]
  /** Screenshots of the options found for this truck, oldest first, at most CAPACITY_SHOTS_MAX. */
  shots?: CapacityShot[]
  /** Set when a card is deleted; it is hidden at once and dropped for good a week later, so Undo can bring it back. */
  deletedAt?: string
  deletedBy?: string
  createdAt: string
  createdBy: string
  updatedAt: string
  updatedBy: string
}

export interface CapacityBoard {
  cards: CapacityCard[]
  /**
   * States we do not travel to, two-letter codes, sorted. It is one list for the whole board, so it applies to every truck; a board
   * saved before the list existed has none, which reads as "no states excluded".
   */
  noGoStates?: string[]
}

export const EMPTY_CAPACITY_BOARD: CapacityBoard = { cards: [] }

/** A card may be offered for at most this many days, and the board shows at most this many columns. */
export const CAPACITY_MAX_SPAN_DAYS = 14
/** A deleted or finished card is kept this long (so Undo works and a covered card can be looked up), then dropped on the next write. */
export const CAPACITY_KEEP_DAYS = 7
/** A hard cap on live cards, so the one settings row can never grow past DynamoDB's item limit. */
export const CAPACITY_MAX_CARDS = 300

const YMD = /^\d{4}-\d{2}-\d{2}$/

export function isYmd(v: unknown): v is string {
  if (typeof v !== 'string' || !YMD.test(v)) return false
  const d = new Date(`${v}T00:00:00Z`)
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
}

/** The day `n` days after (or before, if negative) a 'YYYY-MM-DD' day. */
export function addDaysYmd(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** Whole days from `a` to `b` (negative when b is earlier). */
export function daysBetweenYmd(a: string, b: string): number {
  return Math.round((new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()) / 86_400_000)
}

/** Every day from `from` through `to`, inclusive; [] when the range is backwards. */
export function rangeDays(from: string, to: string): string[] {
  const n = daysBetweenYmd(from, to)
  if (n < 0) return []
  return Array.from({ length: n + 1 }, (_, i) => addDaysYmd(from, i))
}

/** Today's date in Chicago, the zone the office works in. */
export function todayChicagoYmd(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now)
}

/** Day of week of a 'YYYY-MM-DD' day: 0 Sunday … 6 Saturday. */
export function dayOfWeek(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay()
}

/**
 * The range the board opens on: today through the coming Sunday. On a Sunday that is the whole next week (today through next
 * Sunday), so the board is never a single column.
 */
export function defaultCapacityRange(today: string): { from: string; to: string } {
  const untilSunday = (7 - dayOfWeek(today)) % 7
  return { from: today, to: addDaysYmd(today, untilSunday === 0 ? 7 : untilSunday) }
}

/** Clamp a picked range into something the board can show: ordered, and at most CAPACITY_MAX_SPAN_DAYS days. */
export function clampCapacityRange(from: string, to: string): { from: string; to: string } {
  const a = isYmd(from) ? from : todayChicagoYmd()
  let b = isYmd(to) ? to : a
  if (b < a) b = a
  const last = addDaysYmd(a, CAPACITY_MAX_SPAN_DAYS - 1)
  return { from: a, to: b > last ? last : b }
}

// ── States we do not travel to ──────────────────────────────────────────────

/** The fifty states and DC, the codes a place's ", ST" can hold. */
export const US_STATES: readonly { code: string; name: string }[] = [
  { code: 'AL', name: 'Alabama' }, { code: 'AK', name: 'Alaska' }, { code: 'AZ', name: 'Arizona' }, { code: 'AR', name: 'Arkansas' },
  { code: 'CA', name: 'California' }, { code: 'CO', name: 'Colorado' }, { code: 'CT', name: 'Connecticut' }, { code: 'DE', name: 'Delaware' },
  { code: 'DC', name: 'District of Columbia' }, { code: 'FL', name: 'Florida' }, { code: 'GA', name: 'Georgia' }, { code: 'HI', name: 'Hawaii' },
  { code: 'ID', name: 'Idaho' }, { code: 'IL', name: 'Illinois' }, { code: 'IN', name: 'Indiana' }, { code: 'IA', name: 'Iowa' },
  { code: 'KS', name: 'Kansas' }, { code: 'KY', name: 'Kentucky' }, { code: 'LA', name: 'Louisiana' }, { code: 'ME', name: 'Maine' },
  { code: 'MD', name: 'Maryland' }, { code: 'MA', name: 'Massachusetts' }, { code: 'MI', name: 'Michigan' }, { code: 'MN', name: 'Minnesota' },
  { code: 'MS', name: 'Mississippi' }, { code: 'MO', name: 'Missouri' }, { code: 'MT', name: 'Montana' }, { code: 'NE', name: 'Nebraska' },
  { code: 'NV', name: 'Nevada' }, { code: 'NH', name: 'New Hampshire' }, { code: 'NJ', name: 'New Jersey' }, { code: 'NM', name: 'New Mexico' },
  { code: 'NY', name: 'New York' }, { code: 'NC', name: 'North Carolina' }, { code: 'ND', name: 'North Dakota' }, { code: 'OH', name: 'Ohio' },
  { code: 'OK', name: 'Oklahoma' }, { code: 'OR', name: 'Oregon' }, { code: 'PA', name: 'Pennsylvania' }, { code: 'RI', name: 'Rhode Island' },
  { code: 'SC', name: 'South Carolina' }, { code: 'SD', name: 'South Dakota' }, { code: 'TN', name: 'Tennessee' }, { code: 'TX', name: 'Texas' },
  { code: 'UT', name: 'Utah' }, { code: 'VT', name: 'Vermont' }, { code: 'VA', name: 'Virginia' }, { code: 'WA', name: 'Washington' },
  { code: 'WV', name: 'West Virginia' }, { code: 'WI', name: 'Wisconsin' }, { code: 'WY', name: 'Wyoming' },
]

const STATE_CODES: ReadonlySet<string> = new Set(US_STATES.map((s) => s.code))

/** The most states the list can hold: every one of them. */
export const CAPACITY_MAX_NOGO_STATES = US_STATES.length

/**
 * Check a list of states a person picked: two-letter codes, each a real state or DC, no repeats (a repeat is dropped), sorted. Throws an
 * Error whose message says what to fix; an empty list is fine and means no state is excluded.
 */
export function parseNoGoStates(raw: unknown): string[] {
  if (raw == null || raw === '') return []
  if (!Array.isArray(raw)) throw new Error('States we do not travel to must be a list')
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('Each state must be a two-letter code')
    const code = item.trim().toUpperCase()
    if (!STATE_CODES.has(code)) throw new Error(`"${item}" is not a state`)
    seen.add(code)
  }
  if (seen.size > CAPACITY_MAX_NOGO_STATES) throw new Error(`At most ${CAPACITY_MAX_NOGO_STATES} states can be listed`)
  return [...seen].sort()
}

/** Read a stored list leniently: whatever is not a state is dropped, so one bad entry never hides the rest. */
function readNoGoStates(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return parseNoGoStates(raw.filter((x): x is string => typeof x === 'string' && STATE_CODES.has(x.trim().toUpperCase())))
}

/**
 * The state a typed place is in: ", ST" at the end of the text, with or without a ZIP after it ("Chicago, IL", "Chicago, IL 60601").
 * '' for a bare ZIP, a zone ("Midwest") or anything that does not end in a state.
 */
export function stateOfPlace(place: string | undefined | null): string {
  const m = /,\s*([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*$/.exec((place ?? '').trim())
  const code = m ? m[1].toUpperCase() : ''
  return STATE_CODES.has(code) ? code : ''
}

/** The excluded state a place is in, or '' when it is not in one (or the list is empty). */
export function noGoStateOf(place: string | undefined | null, noGo: readonly string[] | undefined): string {
  const code = stateOfPlace(place)
  return code && noGo?.includes(code) ? code : ''
}

/** The list as a card reads it: the first few codes and how many more there are, plus every code for a tooltip. */
export function summarizeNoGoStates(states: readonly string[] | undefined, show = 6): { shown: string[]; more: number; all: string } {
  const list = states ?? []
  return { shown: list.slice(0, show), more: Math.max(0, list.length - show), all: list.join(', ') }
}

// ── Validation (the page and the Lambda use the same rules) ─────────────────

function text(value: unknown, label: string, max: number, required: boolean): string {
  if (value == null || value === '') {
    if (required) throw new Error(`${label} is required`)
    return ''
  }
  if (typeof value !== 'string') throw new Error(`${label} must be text`)
  const t = value.trim().replace(/\s+/g, ' ')
  if (!t && required) throw new Error(`${label} is required`)
  if (t.length > max) throw new Error(`${label} is too long (${max} characters at most)`)
  return t
}

function optionalNumber(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value == null || value === '') return undefined
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''))
  if (!Number.isFinite(n)) throw new Error(`${label} must be a number`)
  if (n < min || n > max) throw new Error(`${label} must be between ${min} and ${max}`)
  return n
}

/** The equipment choices on a card, by their trade names. Each carries the length a new card starts with; Power Only leaves length to the person. */
export const CAPACITY_EQUIPMENT: readonly { value: string; defaultLengthFt?: number }[] = [
  { value: 'Dry Van', defaultLengthFt: 53 },
  { value: 'Straight Truck', defaultLengthFt: 18 },
  { value: 'Power Only' },
  { value: 'Step Deck', defaultLengthFt: 48 },
  { value: 'Flatbed', defaultLengthFt: 48 },
  { value: 'Reefer', defaultLengthFt: 53 },
  { value: 'Container', defaultLengthFt: 40 },
  { value: 'Hotshot', defaultLengthFt: 40 },
  { value: 'Conestoga', defaultLengthFt: 48 },
]

const VAN_LIKE = /^(?:53\s*(?:ft|')?\s*)?(?:dry[\s-]*)?van$/i
const STRAIGHT_LIKE = /^(?:box|straight)[\s-]*(?:truck)?$/i

/**
 * The trade name a stored equipment value goes by. Cards saved before the names settled said "Van" or "Box truck"; those read as
 * Dry Van and Straight Truck. A value that is already a listed name comes back in the list's spelling, and anything else (older
 * free text) comes back as written.
 */
export function canonicalEquipment(value: string | undefined | null): string {
  const v = (value ?? '').trim()
  if (!v) return ''
  const listed = CAPACITY_EQUIPMENT.find((o) => o.value.toLowerCase() === v.toLowerCase())
  if (listed) return listed.value
  if (VAN_LIKE.test(v)) return 'Dry Van'
  if (STRAIGHT_LIKE.test(v)) return 'Straight Truck'
  return v
}

/** Maximum weight as the card reads it, 'max 40,000 lb'; '' when none. */
export function formatMaxWeight(lbs: number | undefined): string {
  return lbs ? `max ${lbs.toLocaleString('en-US')} lb` : ''
}

/** Biggest radius a card may ask for, in miles. */
export const CAPACITY_MAX_RADIUS_MI = 500

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

function optionalTime(value: unknown, label: string): string | undefined {
  if (value == null || value === '') return undefined
  if (typeof value !== 'string' || !HHMM.test(value.trim())) throw new Error(`${label} must be a time`)
  return value.trim()
}

/** A pair of wanted times: either, both, or neither; the end of a window is never before its start. */
function timeWindow(from: unknown, to: unknown, label: string): { from?: string; to?: string } {
  const f = optionalTime(from, `${label} time`)
  const t = optionalTime(to, `${label} time (to)`)
  if (f && t && t < f) throw new Error(`${label} window ends before it starts`)
  return { ...(f ? { from: f } : {}), ...(t ? { to: t } : {}) }
}

/**
 * Check and tidy what a person typed. Throws an Error whose message says what to fix. Origin, equipment and length are required,
 * as on DAT; a missing destination means "anywhere".
 */
export function parseCapacityFields(raw: Record<string, unknown>): CapacityFields {
  const availableFrom = raw.availableFrom
  const availableTo = raw.availableTo ?? raw.availableFrom
  if (!isYmd(availableFrom)) throw new Error('Available date is required')
  if (!isYmd(availableTo)) throw new Error('Available-through date is not a date')
  if (availableTo < availableFrom) throw new Error('The last available day is before the first')
  if (daysBetweenYmd(availableFrom, availableTo) + 1 > CAPACITY_MAX_SPAN_DAYS) {
    throw new Error(`A truck can be offered for ${CAPACITY_MAX_SPAN_DAYS} days at most`)
  }
  // Checked in the order the form asks: origin, destination, equipment, load type, length.
  const origin = text(raw.origin, 'Origin', 120, true)
  const destination = text(raw.destination, 'Destination', 120, false)
  const originZip = text(raw.originZip, 'Origin ZIP', 10, false)
  // "Anywhere" has no ZIP, as it has no radius.
  const destinationZip = destination ? text(raw.destinationZip, 'Destination ZIP', 10, false) : ''
  const originRadius = optionalNumber(raw.originRadiusMi, 'Pickup radius', 0, CAPACITY_MAX_RADIUS_MI)
  // "Anywhere" has no place to measure from, so a destination radius is ignored without a destination.
  const destRadius = destination ? optionalNumber(raw.destinationRadiusMi, 'Destination radius', 0, CAPACITY_MAX_RADIUS_MI) : undefined
  const pickup = timeWindow(raw.pickupTimeFrom, raw.pickupTimeTo, 'Pickup')
  const delivery = timeWindow(raw.deliveryTimeFrom, raw.deliveryTimeTo, 'Delivery')
  const equipment = text(raw.equipment, 'Equipment', 60, true)
  const loadType = raw.loadType == null || raw.loadType === '' ? 'FULL' : raw.loadType
  if (loadType !== 'FULL' && loadType !== 'PARTIAL') throw new Error('Load type must be Full or Partial')
  const lengthFt = optionalNumber(raw.lengthFt, 'Length', 1, 80)
  if (lengthFt === undefined) throw new Error('Length is required')
  const weightLbs = optionalNumber(raw.weightLbs, 'Maximum weight', 1, 200_000)
  const ratePerMile = optionalNumber(raw.minRatePerMile ?? (raw.minRatePerMileCents != null ? Number(raw.minRatePerMileCents) / 100 : undefined), 'Minimum rate per mile', 0, 50)
  const comments = text(raw.comments, 'Comments', 500, false)
  const driverId = text(raw.driverId, 'Driver', 80, false)
  return {
    availableFrom,
    availableTo,
    origin,
    destination,
    ...(originZip ? { originZip } : {}),
    ...(destinationZip ? { destinationZip } : {}),
    ...(originRadius ? { originRadiusMi: Math.round(originRadius) } : {}),
    ...(destRadius ? { destinationRadiusMi: Math.round(destRadius) } : {}),
    ...(pickup.from ? { pickupTimeFrom: pickup.from } : {}),
    ...(pickup.to ? { pickupTimeTo: pickup.to } : {}),
    ...(delivery.from ? { deliveryTimeFrom: delivery.from } : {}),
    ...(delivery.to ? { deliveryTimeTo: delivery.to } : {}),
    equipment,
    loadType,
    lengthFt,
    ...(weightLbs !== undefined ? { weightLbs: Math.round(weightLbs) } : {}),
    ...(ratePerMile !== undefined ? { minRatePerMileCents: Math.round(ratePerMile * 100) } : {}),
    ...(comments ? { comments } : {}),
    ...(driverId ? { driverId } : {}),
  }
}

// ── Reading a stored board ──────────────────────────────────────────────────

/** A stored board arrives as an object or as JSON text (AWSJSON); anything else is an empty board. */
export function parseCapacityBoard(raw: unknown): CapacityBoard {
  let v: unknown = raw
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { return { cards: [] } }
  }
  if (!v || typeof v !== 'object') return { cards: [] }
  const noGo = readNoGoStates((v as { noGoStates?: unknown }).noGoStates)
  const withList = (cards: CapacityCard[]): CapacityBoard => (noGo.length ? { cards, noGoStates: noGo } : { cards })
  const list = (v as { cards?: unknown }).cards
  if (!Array.isArray(list)) return withList([])
  const cards: CapacityCard[] = []
  for (const c of list) {
    if (!c || typeof c !== 'object') continue
    const o = c as Record<string, unknown>
    if (typeof o.id !== 'string' || !isYmd(o.availableFrom)) continue
    cards.push(o as unknown as CapacityCard)
  }
  return withList(cards)
}

// ── Day columns ─────────────────────────────────────────────────────────────

export function cardIsOnDay(card: Pick<CapacityCard, 'availableFrom' | 'availableTo'>, day: string): boolean {
  return card.availableFrom <= day && day <= card.availableTo
}

export function isLive(card: CapacityCard): boolean {
  return !card.deletedAt
}

export interface CapacityDayColumn {
  day: string
  /** The cards shown on this day: open first, then covered (only when covered cards are shown), each in the order they were made. */
  cards: CapacityCard[]
  open: number
  covered: number
}

/**
 * One column per day in `days`. A deleted card never shows. `showCovered` false hides covered cards from the column, while the day's
 * counts still say how many are open and covered, so the header always tells the whole story.
 */
export function capacityColumns(board: CapacityBoard, days: readonly string[], showCovered: boolean, query = ''): CapacityDayColumn[] {
  const q = query.trim().toLowerCase()
  const live = board.cards.filter((c) => isLive(c) && (!q || cardHaystack(c).includes(q)))
  return days.map((day) => {
    const onDay = live.filter((c) => cardIsOnDay(c, day))
    const sorted = [...onDay].sort((a, b) => (a.status === b.status ? a.createdAt.localeCompare(b.createdAt) : a.status === 'OPEN' ? -1 : 1))
    return {
      day,
      cards: showCovered ? sorted : sorted.filter((c) => c.status === 'OPEN'),
      open: onDay.filter((c) => c.status === 'OPEN').length,
      covered: onDay.filter((c) => c.status === 'COVERED').length,
    }
  })
}

function cardHaystack(c: CapacityCard): string {
  return [c.origin, c.originZip, c.destinationZip, c.originRadiusMi ? `${c.originRadiusMi} mi` : '', c.destination, c.destinationRadiusMi ? `${c.destinationRadiusMi} mi` : '', c.equipment, canonicalEquipment(c.equipment), c.weightLbs ? `max ${c.weightLbs}` : '', c.comments].filter(Boolean).join(' ').toLowerCase()
}

/**
 * Drag a card from one day to another: the card's whole range slides by the number of days between the two, so a Mon-Wed card dragged
 * from Tuesday to Thursday becomes Wed-Fri. A single-day card simply lands on the new day.
 */
export function shiftCardRange(card: Pick<CapacityCard, 'availableFrom' | 'availableTo'>, fromDay: string, toDay: string): { availableFrom: string; availableTo: string } {
  const delta = daysBetweenYmd(fromDay, toDay)
  return { availableFrom: addDaysYmd(card.availableFrom, delta), availableTo: addDaysYmd(card.availableTo, delta) }
}

// ── Operations (what the Lambda applies to the stored board) ────────────────

export type CapacityCardOp =
  | { op: 'save'; id?: string; fields: Record<string, unknown> }
  | { op: 'move'; id: string; fromDay: string; toDay: string }
  | { op: 'cover'; id: string }
  | { op: 'reopen'; id: string }
  | { op: 'delete'; id: string }
  | { op: 'restore'; id: string }
  | { op: 'addShot'; id: string; key: string; name?: string }
  | { op: 'captionShot'; id: string; key: string; caption: string }
  | { op: 'removeShot'; id: string; key: string }

/** Replace the board-wide list of states we do not travel to. */
export interface CapacitySetNoGoOp { op: 'setNoGo'; states: string[] }

export type CapacityOp = CapacityCardOp | CapacitySetNoGoOp

/** Drop what is old enough to forget: deleted cards a week after deletion, any card a week after its last available day. */
export function pruneBoard(board: CapacityBoard, today: string, nowIso: string): CapacityBoard {
  const cutoffDay = addDaysYmd(today, -CAPACITY_KEEP_DAYS)
  const cutoffTime = new Date(new Date(nowIso).getTime() - CAPACITY_KEEP_DAYS * 86_400_000).toISOString()
  return {
    ...board,
    cards: board.cards.filter((c) => {
      if (c.deletedAt) return c.deletedAt >= cutoffTime
      return c.availableTo >= cutoffDay
    }),
  }
}

export interface ApplyContext {
  today: string
  nowIso: string
  user: string
  /** A fresh card id (the Lambda passes randomUUID()). */
  newId: () => string
}

/**
 * Apply one operation and return the new board. Throws an Error whose message is shown to the person. A card operation also returns
 * the card it changed; changing the list of states we do not travel to changes no card, so its `card` is null.
 */
export function applyCapacityOp(current: CapacityBoard, op: CapacitySetNoGoOp, ctx: ApplyContext): { board: CapacityBoard; card: null }
export function applyCapacityOp(current: CapacityBoard, op: CapacityCardOp, ctx: ApplyContext): { board: CapacityBoard; card: CapacityCard }
export function applyCapacityOp(current: CapacityBoard, op: CapacityOp, ctx: ApplyContext): { board: CapacityBoard; card: CapacityCard | null }
export function applyCapacityOp(current: CapacityBoard, op: CapacityOp, ctx: ApplyContext): { board: CapacityBoard; card: CapacityCard | null } {
  const board = pruneBoard(current, ctx.today, ctx.nowIso)
  const stamp = { updatedAt: ctx.nowIso, updatedBy: ctx.user }

  if (op.op === 'setNoGo') {
    const states = parseNoGoStates(op.states)
    const { noGoStates: _old, ...rest } = board
    void _old
    return { board: { ...rest, ...(states.length ? { noGoStates: states } : {}) }, card: null }
  }

  if (op.op === 'save') {
    const fields = parseCapacityFields(op.fields)
    if (!op.id) {
      if (board.cards.filter(isLive).length >= CAPACITY_MAX_CARDS) throw new Error('The capacity board is full; mark some cards covered or delete old ones')
      const card: CapacityCard = {
        id: ctx.newId(), status: 'OPEN', ...fields, createdAt: ctx.nowIso, createdBy: ctx.user, ...stamp,
        history: [{ action: 'created', by: ctx.user, at: ctx.nowIso }],
      }
      return { board: { ...board, cards: [...board.cards, card] }, card }
    }
    const existing = board.cards.find((c) => c.id === op.id && isLive(c))
    if (!existing) throw new Error('That card is gone: it was deleted or has aged off the board')
    // Optional fields a person cleared must disappear, so rebuild from the checked fields rather than merging.
    const card: CapacityCard = {
      id: existing.id, status: existing.status,
      ...(existing.coveredAt ? { coveredAt: existing.coveredAt } : {}), ...(existing.coveredBy ? { coveredBy: existing.coveredBy } : {}),
      ...(existing.history ? { history: existing.history } : {}),
      ...(existing.shots ? { shots: existing.shots } : {}),
      ...fields, createdAt: existing.createdAt, createdBy: existing.createdBy, ...stamp,
    }
    return { board: { ...board, cards: board.cards.map((c) => (c.id === card.id ? card : c)) }, card }
  }

  const existing = board.cards.find((c) => c.id === op.id)
  if (!existing) throw new Error('That card is gone: it has aged off the board')
  let card: CapacityCard
  switch (op.op) {
    case 'move': {
      if (!isYmd(op.fromDay) || !isYmd(op.toDay)) throw new Error('Pick a day to move the card to')
      if (existing.deletedAt) throw new Error('That card was deleted')
      card = { ...existing, ...shiftCardRange(existing, op.fromDay, op.toDay), ...stamp }
      break
    }
    case 'cover': {
      if (existing.deletedAt) throw new Error('That card was deleted')
      // Who covered it is the signed-in caller, never anything the page sent. Covering a card that is already covered changes nothing.
      if (existing.status === 'COVERED') { card = existing; break }
      card = { ...existing, status: 'COVERED', coveredAt: ctx.nowIso, coveredBy: ctx.user, history: appendCapacityEvent(existing.history, { action: 'covered', by: ctx.user, at: ctx.nowIso }), ...stamp }
      break
    }
    case 'reopen': {
      if (existing.deletedAt) throw new Error('That card was deleted')
      if (existing.status === 'OPEN') { card = existing; break }
      // The "covered by" line goes away; the history keeps who covered it and who reopened it.
      const { coveredAt: _a, coveredBy: _b, ...rest } = existing
      void _a; void _b
      card = { ...rest, status: 'OPEN', history: appendCapacityEvent(existing.history, { action: 'reopened', by: ctx.user, at: ctx.nowIso }), ...stamp }
      break
    }
    case 'delete': {
      card = { ...existing, deletedAt: ctx.nowIso, deletedBy: ctx.user, ...stamp }
      break
    }
    case 'addShot': {
      if (existing.deletedAt) throw new Error('That card was deleted')
      const key = typeof op.key === 'string' ? op.key : ''
      // The key must sit under this card's own folder, so a card can never point at another card's (or another page's) file.
      if (!key.startsWith(capacityShotPrefix(existing.id)) || key.length > 300 || key.includes('..')) throw new Error('That screenshot does not belong to this card')
      const shots = readCapacityShots(existing)
      if (shots.some((x) => x.key === key)) { card = existing; break }
      if (shots.length >= CAPACITY_SHOTS_MAX) throw new Error(`A card holds ${CAPACITY_SHOTS_MAX} screenshots at most; remove one first`)
      const name = text(op.name, 'Screenshot name', 120, false) || 'Pasted screenshot'
      card = { ...existing, shots: [...shots, { key, name, by: ctx.user, at: ctx.nowIso }], ...stamp }
      break
    }
    case 'captionShot': {
      if (existing.deletedAt) throw new Error('That card was deleted')
      const shots = readCapacityShots(existing)
      if (!shots.some((x) => x.key === op.key)) throw new Error('That screenshot is gone')
      const caption = text(op.caption, 'Caption', CAPACITY_SHOT_CAPTION_MAX, false)
      card = { ...existing, shots: shots.map((x) => {
        if (x.key !== op.key) return x
        const { caption: _old, ...rest } = x
        void _old
        return caption ? { ...rest, caption } : rest
      }), ...stamp }
      break
    }
    case 'removeShot': {
      if (existing.deletedAt) throw new Error('That card was deleted')
      const shots = readCapacityShots(existing)
      if (!shots.some((x) => x.key === op.key)) { card = existing; break }
      const left = shots.filter((x) => x.key !== op.key)
      const { shots: _gone, ...rest } = existing
      void _gone
      card = { ...rest, ...(left.length ? { shots: left } : {}), ...stamp }
      break
    }
    case 'restore': {
      const { deletedAt: _c, deletedBy: _d, ...rest } = existing
      void _c; void _d
      card = { ...rest, ...stamp }
      break
    }
  }
  return { board: { ...board, cards: board.cards.map((c) => (c.id === card.id ? card : c)) }, card }
}

/** The text a card's phone and tooltip read: "Chicago, IL → anywhere · Dry Van · 53 ft". */
export function capacityHeadline(c: Pick<CapacityCard, 'origin' | 'destination'> & { originRadiusMi?: number; destinationRadiusMi?: number }): string {
  const place = (name: string, mi?: number) => (mi ? `${name} · ${mi} mi` : name)
  return `${place(c.origin, c.originRadiusMi)} → ${c.destination ? place(c.destination, c.destinationRadiusMi) : 'anywhere'}`
}

/** '14:30' → '2:30p', '08:00' → '8:00a'. */
export function formatClock(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')}${h < 12 ? 'a' : 'p'}`
}

function clockSpan(from?: string, to?: string): string {
  if (from && to) return `${formatClock(from)}–${formatClock(to)}`
  if (from) return formatClock(from)
  if (to) return `by ${formatClock(to)}`
  return ''
}

/** The wanted times on a card, 'PU 8:00a–12:00p · DEL 2:00p'; '' when none. */
export function formatCapacityTimes(c: Pick<CapacityCard, 'pickupTimeFrom' | 'pickupTimeTo' | 'deliveryTimeFrom' | 'deliveryTimeTo'>): string {
  const pu = clockSpan(c.pickupTimeFrom, c.pickupTimeTo)
  const del = clockSpan(c.deliveryTimeFrom, c.deliveryTimeTo)
  return [pu ? `PU ${pu}` : '', del ? `DEL ${del}` : ''].filter(Boolean).join(' · ')
}

/** Min rate per mile as dollars, '$2.50/mi'; '' when none. */
export function formatRatePerMile(cents: number | undefined): string {
  return cents == null ? '' : `$${(cents / 100).toFixed(2)}/mi`
}

// ── ZIP codes and the copy-paste posting ────────────────────────────────────

const ZIP_RE = /^\d{5}(?:-\d{4})?$/

/** Whether a typed ZIP is five digits, or five plus four. An empty one is fine (the field is optional). */
export function isValidZip(zip: string | undefined | null): boolean {
  const z = (zip ?? '').trim()
  return z === '' || ZIP_RE.test(z)
}

/**
 * The ZIP a card shows for a place: the one typed in the ZIP field, else a ZIP typed inside the place itself ("Chicago, IL 60601",
 * "60601"). '' when there is none.
 */
export function zipForPlace(place: string | undefined | null, explicit: string | undefined | null): string {
  const e = (explicit ?? '').trim()
  if (e) return e
  const m = /(?:^|[\s,])(\d{5}(?:-\d{4})?)\s*$/.exec((place ?? '').trim())
  return m ? m[1] : ''
}

/** The day range as a posting reads it, '11/30' or '11/30–12/02'. */
function postingDates(c: Pick<CapacityCard, 'availableFrom' | 'availableTo'>): string {
  const md = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}`
  return c.availableFrom === c.availableTo ? md(c.availableFrom) : `${md(c.availableFrom)}–${md(c.availableTo)}`
}

/**
 * The plain text the Copy posting button puts on the clipboard, for pasting into a load board or an e-mail. It carries where, when,
 * what truck and who we are (MC and DOT). It never carries the minimum rate, the comments, the driver or the states we do not
 * travel to: those are office notes, not part of a posting.
 */
export function capacityPostingText(card: CapacityCard, authority: { mc?: string; dot?: string } = {}): string {
  const place = (name: string, zip: string, mi?: number) => [name, zip && !name.includes(zip) ? zip : '', mi ? `(${mi} mi)` : ''].filter(Boolean).join(' ')
  const from = place(card.origin, zipForPlace(card.origin, card.originZip), card.originRadiusMi)
  const to = card.destination ? place(card.destination, zipForPlace(card.destination, card.destinationZip), card.destinationRadiusMi) : 'anywhere'
  const times = formatCapacityTimes(card)
  const truck = [canonicalEquipment(card.equipment), `${card.lengthFt} ft`, card.loadType === 'PARTIAL' ? 'Partial' : 'Full', formatMaxWeight(card.weightLbs)].filter(Boolean).join(' · ')
  return [
    `Truck available ${postingDates(card)}`,
    `From: ${from}`,
    `To: ${to}`,
    truck,
    times,
    [authority.mc ? `MC ${authority.mc}` : '', authority.dot ? `DOT ${authority.dot}` : ''].filter(Boolean).join(' · '),
  ].filter(Boolean).join('\n')
}
