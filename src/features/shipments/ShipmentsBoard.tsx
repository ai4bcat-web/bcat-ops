/**
 * The one Shipments board — Aljex-style layout inside the MVMNT shell.
 *
 * The page owns all state and every backend call. The presentational pieces in
 * `src/features/shipments/board/` are given values and callbacks; the page decides
 * what to fetch, what to filter, what to select and what to batch.
 *
 * A single pane handles the normal view. Split Screen renders two independent panes,
 * each with its own list (Active, All or Voided), filters and selection.
 */
import { CurrentlyViewing } from './components/CurrentlyViewing'
import { deliveryPhase, deliveryPhaseText } from '@/lib/deliveryPhase'
import { phaseInputOfRow } from './deliveryPhaseInputs'
import './deliveryTimeline.css'
import { TrackingModeNotSetRowChip } from './trackingModeControl/TrackingModeNotSetChip'
import { StatusPill } from './StatusPill'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  AlertTriangle,
  CalendarX,
  Check,
  Clock,
  Columns3,
  Download,
  FileX,
  Lock,
  Search,
  Trash2,
  UserX,
} from 'lucide-react'
import { toast } from 'sonner'

import { BoardFooterBar } from './board/BoardFooterBar'
import { IconKeyDialog, type BoardToneKey, type BoardExceptionKey } from './board/IconKeyDialog'
import { BatchTaskDialog, type BatchTaskAction, type BatchTaskResult } from './board/BatchTaskDialog'
import { BoardMapView } from './board/BoardMapView'
import { ColumnsDialog } from '@/features/tms/grid/ColumnsDialog'
import { TmsBadge, TmsButton, TmsInput, TmsSegmentedTabs, TmsSelect, statusTone } from '@/features/tms/kit'
import { DenseGrid } from '@/features/tms/grid/DenseGrid'
import {
  ClearFiltersButton,
  DensityToggle,
  DenseKpiStrip,
  type DenseKpi,
} from '@/features/tms/grid/DenseControls'
import {
  activeFilterCount,
  filterRows,
  nextSort,
  reorderKeys,
  sortDenseRows,
  type DenseColumnFilter,
  type DenseFilters,
  type DenseSort,
} from '@/features/tms/grid/denseGridModel'
import { useDenseGridPrefs } from '@/features/tms/grid/useDenseGridPrefs'
import { useOwnershipDivisions } from '@/features/tms/useOwnershipDivisions'
import { lockHeldByOther } from '@/lib/shipmentLock'
import { useAuth } from '@/hooks/useAuth'
import { useDirectory } from '@/hooks/useDirectory'
import { useCarriers } from '@/hooks/useCarriers'
import { useDrivers } from '@/hooks/useDrivers'
import { useTrucks } from '@/hooks/useTrucks'
import { useShipments } from '@/hooks/useShipments'
import { useStaff } from '@/hooks/useStaff'
import {
  batchShipmentTask,
  duplicateShipment,
  getTmsSettings,
  deleteShipmentColumnTemplate,
  listShipmentColumnTemplates,
  listShipmentsByNumber,
  listShipmentIdsBySearch,
  saveShipmentColumnTemplate,
  setShipmentStatus,
  tenderRespond,
} from '@/lib/apiClient'
import { saveBlob } from '@/lib/download'
import { activeUnits } from '@/lib/fleetActive'
import { checkCallState } from '@/lib/checkCalls'
import { formatCents } from '@/lib/invoiceBuild'
import { customerDisplayName, isCustomerUnresolved } from '@/lib/customerResolution'
import { displayName } from '@/lib/roles'
import { inShipmentList, monthsOfYear, parseShipmentList, shipmentYears, type ShipmentList, type ShipmentYear } from '@/lib/shipmentLists'
import { chicagoYear, formatBoardDate } from '@/lib/date'
import { currentMonth, monthsCovering } from '@/lib/shipmentWindows'
import { SEED_DIVISIONS, topLevelOf } from '@/lib/ownership'
import { cn } from '@/lib/utils'
import { DetentionDialog, DetentionPill } from './components/Detention'
import { TonuDialog, TonuPill } from './components/Tonu'
import { ToVoidDialog, ToVoidPill } from './components/ToVoid'
import { detentionStopGuess } from './detentionStop'
import { ShipmentRowActions, type ShipmentActionHandlers } from './components/StatusActions'
import { DeleteShipmentsDialog } from './components/DeleteShipmentsDialog'
import { useAppStore } from '@/store/useAppStore'
import { UnvoidShipmentDialog } from './components/UnvoidShipmentDialog'
import { CoverCarrierDialog } from '@/features/carriers/cover/CoverCarrierDialog'
import { needsCover } from '@/features/tms/carrierSales/carrierSalesQueue'
import { RepointCustomerDialog } from './components/RepointCustomerDialog'

import {
  BOARD_COLUMNS,
  boardRowTone,
  boardStatusOf,
  carrierHoverText,
  carrierLabel,
  driverNamesOf,
  setFleetDrivers,
  matchesQuery,
  needsDriver,
  toCsv,
  podStatusOf,
  docCellOf,
  docsMissingOf,
  type ShipmentRow,
  profitByDivision,
  invoiceStatusOfRow,
  isInvoicedStage,
} from './shipmentViews'
import { useRowsWithInvoiceStatus } from './useBoardInvoiceStatus'
import { loadInvoiceStatusText } from '@/lib/loadInvoiceStatus'
import {
  ACTIONS_COLUMN,
  SHIPMENT_COLUMN_KEYS,
  SHIPMENT_DEFAULT_COLUMNS,
  SHIPMENT_DEFAULT_FROZEN,
  SHIPMENT_INTRODUCED_COLUMNS,
  SHIPMENT_GRID_COLUMNS,
  READY_FOR_REVIEW_FILTER_VALUE,
  pastDeliveryOnly,
  sentence,
} from './shipmentGridColumns'
import {
  fitColumnWidths,
  listLabel,
  resolveListLayout,
  teamTemplateIdFor,
  teamTemplateNameFor,
  type TeamColumnLayout,
} from './teamColumnLayout'
import {
  allowedColumnKeys, holdsAnyAccountingPage, limitLayoutToAllowed, personalRow, pickLayout, readLayoutMode, readSeenTeamUpdate,
  resolvePersonalLayout, teamDefaultIsNewer, teamUpdatedAtFor, writeLayoutMode, writeSeenTeamUpdate, type LayoutMode,
} from './personalLayout'
import { personalTemplateId } from '@/lib/personalColumnLayout'
import { GRID_DEFAULT_PREFIX } from '@/features/tms/grid/orgGridDefault'
import type { BatchShipmentTask, CustomerRecord, ShipmentColumnTemplateRecord, TmsSettings, UserProfileRecord } from '@/types/tms'
import { REVIEW_BILLING_LABEL, needsBillingReview, reviewBillingNote } from '@/lib/reviewBilling'
import { matchesFlags, pastDeliveryOf, pastDueDaysOf, type BoardFlag } from './boardChips'
import { boardReqsOfRow, boardReqsText, readyForReviewOf, setBoardReqSources } from './boardReqs'
import { boardListKey, boardViewKey, clearBoardView, readBoardView, readText, writeBoardView, writeText } from './boardViewState'
import { BatchActionBar } from './board/BatchActionBar'
import {
  MAX_REVIEW_BATCH,
  outcomesFromServer,
  pushRefusals,
  selectAllUpToCap,
  toggleSelection,
  type BatchOutcome,
} from './batchReview'
import { shipmentEditorPath } from '@/lib/shipmentLinks'

const DELIVERED_ONLY_TIP = 'Counts only delivered shipments in this list.'

type Period = { key: 'this' | 'last' | 'last3' } | { key: 'month'; month: string }

/** An exact PRO or reference-sized token: shorter text is a filter, not a lookup. */
const PRO_PATTERN = /^[A-Za-z0-9-]{5,}$/
/** A search on Active reaches every year and voided shipments from this many characters; the scan returns at most this many. */
const SEARCH_ALL_MIN = 3
const SEARCH_ALL_CAP = 300

/** The month `n` before (negative) or after (positive) `month`, 'YYYY-MM'. */
function shiftMonth(month: string, n: number): string {
  const span = monthsCovering(month, month, Math.abs(n))
  return n < 0 ? span[0] : span[span.length - 1]
}

/** The pickup months a period names, oldest first. */
function periodMonths(period: Period, thisMonth: string): string[] {
  if (period.key === 'month') return [period.month]
  if (period.key === 'last') return [shiftMonth(thisMonth, -1)]
  if (period.key === 'last3') return monthsCovering(shiftMonth(thisMonth, -2), thisMonth, 0)
  return [thisMonth]
}

const MAPS_KEY = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined) ?? ''
const MAPS_MAP_ID = (import.meta.env.VITE_GOOGLE_MAPS_MAP_ID as string | undefined) ?? undefined

const REFRESH_SECONDS = 60
/** A hundred rows a page; the grid virtualises them, so the DOM holds only the rows in view. */
const PAGE_SIZE_INITIAL = 100
const PAGE_SIZE_INCREMENT = 100

/** Kept for the one place the board still reasons about standard page sizes. */
const PAGE_SIZES = [20, 50, 100]

/** A chosen page size must not silently revert (the old board's bug). */
function normalizePageSize(size: number): number {
  return Number.isFinite(size) && size > 0 ? size : PAGE_SIZES[1]
}

const SETTABLE_STATUSES = ['ON_HOLD', 'OPEN', 'CANCELED', 'UNCANCEL'] as const

const DEFAULT_SORT: DenseSort = { key: 'pickupShip', dir: 'asc' }

const COLUMN_BY_KEY = Object.fromEntries(SHIPMENT_GRID_COLUMNS.map((c) => [c.key, c]))

/**
 * The footer's Batch task offers one flat list of choices; the router takes a task and
 * its parameters. This is the one place the two vocabularies meet.
 */
function batchTaskOf(
  action: string,
  driverParams?: (driverId: string) => Record<string, unknown>,
): { task: BatchShipmentTask; params: Record<string, unknown> } | null {
  if (action === 'flag:detention') return { task: 'FLAG_DETENTION', params: {} }
  if (action === 'flag:detentionClear') return { task: 'CLEAR_DETENTION', params: {} }
  if (action === 'flag:tonu') return { task: 'FLAG_TONU', params: {} }
  if (action === 'flag:tonuClear') return { task: 'CLEAR_TONU', params: {} }
  if (action.startsWith('rep:')) return { task: 'SET_SALES_REP', params: { repId: action.slice(4) } }
  if (action.startsWith('carrierRep:')) return { task: 'SET_CARRIER_REP', params: { repId: action.slice(11) } }
  if (action.startsWith('carrierTeam:')) return { task: 'SET_CARRIER_REP', params: { teamKey: action.slice(12) } }
  if (action.startsWith('division:')) {
    const [divisionCode, subdivisionCode] = action.slice(9).split(':')
    return { task: 'SET_REV_DIVISION', params: subdivisionCode ? { divisionCode, subdivisionCode } : { divisionCode } }
  }
  if (action.startsWith('status:')) {
    return { task: 'SET_STATUS', params: { status: action.slice(7), reason: 'Batch task' } }
  }
  if (action.startsWith('driver:')) {
    const driverId = action.slice(7)
    return { task: 'ASSIGN_DRIVER', params: driverParams ? driverParams(driverId) : { driverId } }
  }
  return null
}

/** Step W: a live Ivan Cartage shipment nobody is driving. */
const NEEDS_DRIVER_MEANING = 'Ivan Cartage load with no driver'

function exceptionIcons(row: ShipmentRow): Array<{ icon: ReactNode; meaning: string }> {
  const out: Array<{ icon: ReactNode; meaning: string }> = []
  if ((row.openIncidentCount ?? 0) > 0) {
    out.push({ icon: <AlertTriangle size={14} />, meaning: `${row.openIncidentCount} open incident(s)` })
  }
  if (row.checkCallOpen === 'OPEN') {
    const state = checkCallState({ nextCheckCallAt: row.nextCheckCallAt }, Date.now())
    out.push({
      icon: <Clock size={14} />,
      meaning: state === 'OVERDUE' ? 'Overdue check call' : 'Open check call',
    })
  }
  const late = pastDeliveryOf(row, Date.now())
  if (late) {
    out.push({ icon: <CalendarX size={14} />, meaning: late.tooltip })
  }
  const missingDocs = docsMissingOf(row)
  if (missingDocs.length > 0) {
    out.push({ icon: <FileX size={14} />, meaning: `Missing documents: ${missingDocs.join(', ')}` })
  }
  if (isCustomerUnresolved(row)) {
    out.push({ icon: <UserX size={14} />, meaning: 'Customer not linked' })
  }
  if (needsDriver(row)) {
    out.push({ icon: <UserX size={14} />, meaning: NEEDS_DRIVER_MEANING })
  }
  return out
}

function toneRows(): BoardToneKey[] {
  return [
    { key: 'delivered', label: 'Delivered', statuses: ['DELIVERED'] },
    { key: 'dispatched', label: 'Dispatched', statuses: ['DISPATCHED'] },
    { key: 'departed', label: 'Departed', statuses: ['DEPARTED'] },
    { key: 'arrived', label: 'Arrived', statuses: ['ARRIVED'] },
    { key: 'covered', label: 'Covered', statuses: ['COVERED'] },
    { key: 'open', label: 'Open', statuses: ['OPEN'] },
    { key: 'hold', label: 'Hold', statuses: ['HOLD'] },
    { key: 'voided', label: 'Voided', statuses: ['VOIDED'] },
  ]
}

/** Columns locked to the left edge of the grid, whatever the team layout says. */

/** Status carries the past-delivery pill, Carrier the tracking pill and Customer the Not linked badge beside their text: Fit widths leaves room for them. */
function withChipRoom(widths: Record<string, number>): Record<string, number> {
  const out = { ...widths }
  if (out.status != null) out.status = Math.max(out.status, 240)
  if (out.carrier != null) out.carrier = Math.max(out.carrier, 260)
  if (out.customerName != null) out.customerName = Math.max(out.customerName, 240)
  return out
}

/** The carrier profile a row's Carrier cell links to: by MC number, else by exact name. Own fleet and multi-carrier rows have none. */
function carrierIdOfRow(row: ShipmentRow, carriers: readonly { id: string; name: string; mcNumber?: string | null }[]): string | null {
  if (row.assignmentType === 'OWN_ASSET' || (row.carriers && row.carriers.length >= 2) || !row.carrierName) return null
  const mc = (row.carrierMc ?? '').trim()
  const byMc = mc ? carriers.find((c) => (c.mcNumber ?? '').trim() === mc) : undefined
  const name = row.carrierName.trim().toLowerCase()
  return (byMc ?? carriers.find((c) => c.name.trim().toLowerCase() === name))?.id ?? null
}

export function ShipmentsBoard() {
  const { isAdmin, isOwner, user } = useAuth()
  const email = user?.email ?? ''
  const { shipments: workingRows, loading: workingLoading, partial: workingPartial, error: workingError, refresh: refreshWorking } = useShipments({ kind: 'working' })
  const { customers } = useDirectory()
  const staff = useStaff(email)
  const [params, setListParams] = useSearchParams()
  const list = parseShipmentList(params.get('list'))
  // Coming back to the board with no list in the link opens the one this person had last (Active, All, Voided).
  const listKey = boardListKey(user?.userId)
  const urlList = params.get('list')
  useEffect(() => {
    if (urlList) return
    const last = readText(listKey)
    if (last && last !== 'active' && parseShipmentList(last) === last) {
      setListParams((prev) => {
        const next = new URLSearchParams(prev)
        next.set('list', last)
        return next
      }, { replace: true })
    }
    // Only on arrival: once a list is in the URL, the person's own clicks decide.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => { writeText(listKey, list) }, [listKey, list])
  const [period, setPeriod] = useState<Period>({ key: 'this' })
  const [thisMonth] = useState(() => currentMonth(new Date()))
  const [reports, setReports] = useState<Record<'left' | 'right', PaneReport>>({ left: { query: '' }, right: { query: '' } })
  const report = useCallback((pane: 'left' | 'right', next: PaneReport) => {
    setReports((prev) => (prev[pane].query === next.query ? prev : { ...prev, [pane]: next }))
  }, [])
  const [columnTemplates, setColumnTemplates] = useState<ShipmentColumnTemplateRecord[]>([])
  const [settings, setSettings] = useState<TmsSettings | null>(null)
  const [split, setSplit] = useState(false)
  const [rightList, setRightList] = useState<ShipmentList>('all')

  useEffect(() => {
    let cancelled = false
    getTmsSettings().then((s) => { if (!cancelled) setSettings(s) }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  const visiblePanes: Array<'left' | 'right'> = split ? ['left', 'right'] : ['left']
  /** The stats strip's Voided chip: the left pane follows the URL's list. */
  const openLeftList = useCallback((next: ShipmentList) => {
    setListParams((prev) => {
      const out = new URLSearchParams(prev)
      out.set('list', next)
      return out
    })
  }, [setListParams])
  // A search typed on Active reaches every shipment (the All list's data), so All's rows load for it too.
  const searchesAll = visiblePanes.some((pane) => (pane === 'left' ? list : rightList) === 'active' && reports[pane].query.trim() !== '')
  const wantsAllList = searchesAll || visiblePanes.some((pane) => (pane === 'left' ? list : rightList) === 'all')
  const wantsVoidedList = visiblePanes.some((pane) => (pane === 'left' ? list : rightList) === 'voided')
  // The All list is scoped by year (default: this Chicago year). A specific year reads that year's
  // twelve pickup months; All years reads the whole table. All never lists voided shipments: the
  // Voided list reads its own pickup-month period with the void filter dropped.
  const [year, setYear] = useState<ShipmentYear>(() => chicagoYear())
  const [seenYears, setSeenYears] = useState<number[]>(() => [chicagoYear()])
  const months = useMemo(() => periodMonths(period, thisMonth), [period, thisMonth])
  const windowMonths = wantsAllList && year !== 'all' ? monthsOfYear(year) : []
  const { shipments: windowRows, loading: windowLoading, partial: windowPartial, error: windowError, refresh: refreshWindow } = useShipments({
    kind: 'window', months: windowMonths,
  })
  const { shipments: voidedRows, loading: voidedLoading, error: voidedError, refresh: refreshVoided } = useShipments({
    // Off the Voided list this month's voided shipments are still read, so the stats strip's Voided chip has a count (Ryne 2026-11-18).
    kind: 'window', months: wantsVoidedList ? months : [thisMonth], includeVoided: true,
  })
  const { shipments: allYearsRows, loading: allYearsLoading, error: allYearsError, refresh: refreshAllYears } = useShipments(
    wantsAllList && year === 'all' ? { kind: 'all' } : { kind: 'ids', ids: [] },
  )

  // An exact PRO typed on All adds its number-index match, but list scope still excludes
  // every voided row. Debounced: one read per pause.
  const typedPro = wantsAllList ? visiblePanes.map((pane) => reports[pane].query.trim()).find((q) => PRO_PATTERN.test(q)) ?? '' : ''
  const [proIds, setProIds] = useState<{ query: string; ids: string[] }>({ query: '', ids: [] })
  useEffect(() => {
    if (!typedPro) return undefined
    let live = true
    const timer = setTimeout(() => {
      listShipmentsByNumber(typedPro)
        .then((found) => { if (live) setProIds({ query: typedPro, ids: found.map((s) => s.id) }) })
        .catch(() => { /* the typed search still filters the rows already loaded */ })
    }, 400)
    return () => { live = false; clearTimeout(timer) }
  }, [typedPro])
  const { shipments: proRows, refresh: refreshPro } = useShipments({ kind: 'ids', ids: typedPro && proIds.query === typedPro ? proIds.ids : [] })

  // A search typed on Active also reaches every pickup year and voided shipments: one debounced, per-term cached scan of the
  // search key returns ids (capped), and their rows load by id. A stale answer is dropped when the term has moved on.
  const typedSearch = searchesAll ? visiblePanes.filter((pane) => (pane === 'left' ? list : rightList) === 'active').map((pane) => reports[pane].query.trim()).find((q) => q.length >= SEARCH_ALL_MIN) ?? '' : ''
  const searchCache = useRef(new Map<string, { ids: string[]; capped: boolean }>())
  const [searchHits, setSearchHits] = useState<{ query: string; ids: string[]; capped: boolean }>({ query: '', ids: [], capped: false })
  useEffect(() => {
    if (!typedSearch) return undefined
    const cached = searchCache.current.get(typedSearch.toLowerCase())
    if (cached) { setSearchHits({ query: typedSearch, ...cached }); return undefined }
    let live = true
    const timer = setTimeout(() => {
      listShipmentIdsBySearch(typedSearch, SEARCH_ALL_CAP)
        .then((found) => {
          searchCache.current.set(typedSearch.toLowerCase(), found)
          if (live) setSearchHits({ query: typedSearch, ...found })
        })
        .catch(() => { /* the typed search still filters the rows already loaded */ })
    }, 500)
    return () => { live = false; clearTimeout(timer) }
  }, [typedSearch])
  const searchIds = useMemo(() => (typedSearch && searchHits.query === typedSearch ? searchHits.ids : []), [typedSearch, searchHits])
  const searchCapped = !!typedSearch && searchHits.query === typedSearch && searchHits.capped
  const searchIdSet = useMemo<ReadonlySet<string>>(() => new Set(searchIds), [searchIds])
  const { shipments: searchRows, refresh: refreshSearch } = useShipments({ kind: 'ids', ids: searchIds })
  const loading = workingLoading || windowLoading || allYearsLoading || voidedLoading
  const partial = workingPartial || windowPartial
  const error = workingError ?? windowError ?? allYearsError ?? voidedError

  const refresh = useCallback(async () => {
    await Promise.all([refreshWorking(), refreshWindow(), refreshAllYears(), refreshVoided(), refreshPro(), refreshSearch()])
  }, [refreshWorking, refreshWindow, refreshAllYears, refreshVoided, refreshPro, refreshSearch])

  const loadTemplates = useCallback(() => {
    listShipmentColumnTemplates()
      // Grid defaults (the owner's layouts for other lists) share the table but are not board templates.
      .then((rows) => setColumnTemplates(rows.filter((r) => !String(r.id ?? '').startsWith(GRID_DEFAULT_PREFIX))))
      .catch(() => {})
  }, [])

  useEffect(() => { loadTemplates() }, [loadTemplates])

  // Union of working rows, All's year, Voided's period and exact PRO matches.
  // Each pane applies its own scope; voided rows can appear only in the Voided pane.
  const loadedRows = useMemo<ShipmentRow[]>(() => {
    const byId = new Map<string, ShipmentRow>()
    for (const set of [workingRows, windowRows, allYearsRows, voidedRows, proRows, searchRows]) for (const r of set) byId.set(r.id, r as ShipmentRow)
    return [...byId.values()]
  }, [workingRows, windowRows, allYearsRows, voidedRows, proRows, searchRows])
  // Released loads (All, or a search) carry their invoice status from the open invoices and the OTR queue.
  const allRows = useRowsWithInvoiceStatus(loadedRows, wantsAllList)


  // Every year the data has shown so far, kept after a narrower year is picked so the selector does not shrink.
  const foundYears = useMemo(() => shipmentYears(allRows), [allRows])
  if (foundYears.some((y) => !seenYears.includes(y))) setSeenYears([...new Set([...seenYears, ...foundYears])].sort((a, b) => b - a))
  const yearOptions = useMemo(
    () => [{ value: 'all', label: 'All years' }, ...seenYears.map((y) => ({ value: String(y), label: String(y) }))],
    [seenYears],
  )

  return (
    <div className="tms-dense-page tms-caps">
      {/* Create shipment sits in the toolbar below, so this row only appears when the All or Voided list has a year or period to pick. */}
      {(partial || wantsAllList || wantsVoidedList) && (
        <div className="tms-dense-bar">
          <div className="flex items-center gap-3">
            {partial && <TmsBadge tone="gray">Adding delivered loads…</TmsBadge>}
            {wantsAllList && (
              <TmsSelect
                aria-label="Year"
                className="tms-dense-select"
                value={String(year)}
                onChange={(e) => setYear(e.target.value === 'all' ? 'all' : Number(e.target.value))}
                options={yearOptions}
              />
            )}
            {wantsVoidedList && (
              <div className="flex items-center gap-1" role="group" aria-label="Period">
                <TmsButton size="sm" variant="ghost" aria-label="Previous month" onClick={() => setPeriod({ key: 'month', month: shiftMonth(months[0], -1) })}>‹</TmsButton>
                <TmsSegmentedTabs
                  aria-label="Period"
                  size="sm"
                  active={period.key}
                  onSelect={(key) => setPeriod(key === 'month' ? { key: 'month', month: months[0] } : { key: key as 'this' | 'last' | 'last3' })}
                  tabs={[
                    { key: 'this', label: 'This month' },
                    { key: 'last', label: 'Last month' },
                    { key: 'last3', label: 'Last 3 months' },
                    ...(period.key === 'month' ? [{ key: 'month', label: months[0] }] : []),
                  ]}
                />
                <TmsButton size="sm" variant="ghost" aria-label="Next month" disabled={months[months.length - 1] >= thisMonth} onClick={() => setPeriod({ key: 'month', month: shiftMonth(months[months.length - 1], 1) })}>›</TmsButton>
              </div>
            )}
          </div>
        </div>
      )}

      <div className={`flex min-h-0 flex-1 overflow-hidden ${split ? 'gap-1' : ''}`}>
        <BoardPane
          key={`left-${list}`}
          pane="left"
          list={list}
          year={year}
          searchIdSet={searchIdSet}
          searchCapped={searchCapped}
          onOpenList={openLeftList}
          allRows={allRows}
          loading={loading}
          error={error}
          refresh={refresh}
          customers={customers}
          settings={settings}
          staff={{ staff: staff.staff, me: staff.me, nameOf: staff.nameOf }}
          columnTemplates={columnTemplates}
          refreshTemplates={loadTemplates}
          isOwner={isOwner}
          isAdmin={isAdmin}
          email={email}
          userId={user?.userId ?? null}
          onSplit={() => setSplit((s) => !s)}
          onReport={report}
        />
        {split && (
          <BoardPane
            key={`right-${rightList}`}
            pane="right"
            list={rightList}
            year={year}
            searchIdSet={searchIdSet}
            searchCapped={searchCapped}
            onListChange={setRightList}
            onOpenList={setRightList}
            allRows={allRows}
            loading={loading}
            error={error}
            refresh={refresh}
            customers={customers}
            settings={settings}
            staff={{ staff: staff.staff, me: staff.me, nameOf: staff.nameOf }}
            columnTemplates={columnTemplates}
            refreshTemplates={loadTemplates}
            isOwner={isOwner}
            isAdmin={isAdmin}
            email={email}
            userId={user?.userId ?? null}
            onSplit={() => setSplit((s) => !s)}
            onReport={report}
          />
        )}
      </div>

    </div>
  )
}

interface StaffSnapshot {
  staff: UserProfileRecord[]
  me: UserProfileRecord | null
  nameOf: (id: string | null | undefined) => string
}

interface PaneReport {
  query: string
}

interface BoardPaneProps {
  pane: 'left' | 'right'
  list: ShipmentList
  /** The All list's year; Active ignores it. */
  year: ShipmentYear
  /** Ids the board's all-years search found (voided included); only a search on Active shows them. */
  searchIdSet?: ReadonlySet<string>
  /** True when the search found more shipments than the cap and showed the first ones only. */
  searchCapped?: boolean
  /** Only the split-screen's right pane picks its own list; the left one follows the URL. */
  onListChange?: (list: ShipmentList) => void
  /** Opens a list in this pane (the stats strip's Voided chip), whichever way the pane keeps its list. */
  onOpenList?: (list: ShipmentList) => void
  allRows: ShipmentRow[]
  loading?: boolean
  error?: string | null
  refresh: () => Promise<void>
  customers: CustomerRecord[]
  settings: TmsSettings | null
  staff: StaffSnapshot
  columnTemplates: ShipmentColumnTemplateRecord[]
  refreshTemplates: () => void
  isOwner: boolean
  isAdmin: boolean
  email: string
  /** Cognito sub: the key the board remembers this person's filters under. */
  userId: string | null
  onSplit: () => void
  onReport?: (pane: 'left' | 'right', report: PaneReport) => void
}

function BoardPane({
  pane,
  list,
  year,
  searchIdSet,
  searchCapped,
  onListChange,
  onOpenList,
  allRows,
  refresh,
  customers,
  settings,
  staff,
  columnTemplates,
  refreshTemplates,
  isOwner,
  isAdmin,
  email,
  userId,
  onSplit,
  onReport,
}: BoardPaneProps) {
  const navigate = useNavigate()
  // What this person left set on this pane and list (filters, flags, search, how far they had loaded and scrolled).
  const viewKey = boardViewKey(userId, pane, list)
  const [saved] = useState(() => readBoardView(viewKey))
  const { staff: staffProfiles } = staff
  const divisions = useOwnershipDivisions().divisions ?? SEED_DIVISIONS
  const { drivers } = useDrivers()
  const { carriers: directoryCarriers } = useCarriers()
  // Set during render so the Carrier column's text, sort and filter all see the mapping on the first paint.
  useMemo(() => setFleetDrivers(drivers), [drivers])
  // REQS reads each customer's Load Review list and the org default (boardReqs.ts), set before the grid renders.
  useMemo(() => setBoardReqSources({ customers, orgDefault: settings?.reviewRequirements }), [customers, settings])
  const { equipment } = useTrucks()
  // Step W: the roster the batch can book onto Ivan Cartage loads (active, not a broker placeholder).
  const ivanDrivers = useMemo(
    () => drivers.filter((d) => d.active && d.type !== 'broker').sort((a, b) => a.name.localeCompare(b.name)),
    [drivers],
  )
  // Step I teams are a property of the people, so the batch offers exactly the teams
  // somebody is actually on rather than a list nobody maintains.
  const teamKeys = useMemo(
    () => [...new Set(staffProfiles.flatMap((u) => u.teamKeys ?? []))].sort(),
    [staffProfiles],
  )

  const [params, setParams] = useSearchParams()
  const urlQuery = params.get('q')
  const [typed, setTyped] = useState(() => saved.query ?? '')
  const [pageSize, setPageSize] = useState(() => (saved.pageSize ? normalizePageSize(saved.pageSize) : PAGE_SIZE_INITIAL))
  const query = urlQuery ?? typed
  const setQuery = useCallback(
    (next: string) => {
      setTyped(next)
      setPageSize(PAGE_SIZE_INITIAL)
      if (urlQuery !== null) {
        setParams((prev) => {
          const nextParams = new URLSearchParams(prev)
          if (next) nextParams.set('q', next)
          else nextParams.delete('q')
          return nextParams
        }, { replace: true })
      }
    },
    [urlQuery, setParams, setPageSize],
  )

  // Searching on Active looks through every shipment (the All list's scope plus everything Active already shows),
  // so a typed PRO or customer ref finds it whatever its status. Clearing the search returns to plain Active.
  const searchingAll = list === 'active' && query.trim() !== ''
  const listRows = useMemo(
    () => allRows.filter((r) => (searchingAll ? inShipmentList(r, 'active') || inShipmentList(r, 'all', year) || !!searchIdSet?.has(r.id) : inShipmentList(r, list, year))),
    [allRows, list, year, searchingAll, searchIdSet],
  )

  // Density, sort and the summary strip persist per user and per pane. Columns, widths and pins do
  // not: everybody sees the team default, which only an admin edits (see teamColumnLayout.ts).
  const prefs = useDenseGridPrefs({
    gridId: `shipments-${pane}`,
    email,
    defaultColumns: SHIPMENT_DEFAULT_COLUMNS,
    validKeys: SHIPMENT_COLUMN_KEYS,
    defaultSort: DEFAULT_SORT,
    // The board's columns come from its own team layout (Edit layout), not the shared grid default.
    shareLayout: false,
  })
  // Active, All and Voided each have their own team layout (an Active search across all years still uses Active's).
  const teamLayout = useMemo(
    () => resolveListLayout(list, columnTemplates, SHIPMENT_COLUMN_KEYS, SHIPMENT_DEFAULT_COLUMNS, SHIPMENT_DEFAULT_FROZEN, SHIPMENT_INTRODUCED_COLUMNS),
    [list, columnTemplates],
  )
  // Everybody can keep a layout of their own for this list next to the team's. Money columns need an accounting page.
  const { user: authUser } = useAuth()
  const moneyAllowed = useMemo(() => holdsAnyAccountingPage(authUser?.groups, authUser?.email), [authUser?.groups, authUser?.email])
  const allowedKeys = useMemo(() => allowedColumnKeys(SHIPMENT_COLUMN_KEYS, moneyAllowed, teamLayout.columns), [moneyAllowed, teamLayout.columns])
  const layoutUserKey = userId ?? email
  const [layoutMode, setLayoutModeState] = useState<LayoutMode>(() => readLayoutMode(layoutUserKey, list))
  useEffect(() => { setLayoutModeState(readLayoutMode(layoutUserKey, list)) }, [layoutUserKey, list])
  const setLayoutMode = useCallback((mode: LayoutMode) => {
    setLayoutModeState(mode)
    writeLayoutMode(layoutUserKey, list, mode)
  }, [layoutUserKey, list])
  const myLayout = useMemo(() => {
    const own = resolvePersonalLayout(list, columnTemplates, email, SHIPMENT_COLUMN_KEYS, SHIPMENT_DEFAULT_COLUMNS, SHIPMENT_DEFAULT_FROZEN)
    return own ? limitLayoutToAllowed(own, allowedKeys) : null
  }, [list, columnTemplates, email, allowedKeys])
  const picked = pickLayout(layoutMode, myLayout, teamLayout)
  const [seenTeamAt, setSeenTeamAt] = useState<string | null>(() => readSeenTeamUpdate(layoutUserKey, list))
  useEffect(() => { setSeenTeamAt(readSeenTeamUpdate(layoutUserKey, list)) }, [layoutUserKey, list])
  const teamNewer = picked.source === 'mine' && teamDefaultIsNewer(list, columnTemplates, email, seenTeamAt)
  const markTeamSeen = useCallback(() => {
    const at = teamUpdatedAtFor(list, columnTemplates)
    if (!at) return
    writeSeenTeamUpdate(layoutUserKey, list, at)
    setSeenTeamAt(at)
  }, [list, columnTemplates, layoutUserKey])
  // An unsaved edit of the current list's layout, the team's (admins) or the person's own; null outside edit mode.
  // Switching lists drops it so an edit never lands on another list.
  const [layoutDraft, setLayoutDraft] = useState<TeamColumnLayout | null>(null)
  const [draftKind, setDraftKind] = useState<'team' | 'mine'>('team')
  useEffect(() => { setLayoutDraft(null) }, [list])
  const [layoutSaving, setLayoutSaving] = useState(false)
  const layout = layoutDraft ?? picked.layout
  const columnKeys = layout.columns
  const [columnsOpen, setColumnsOpen] = useState(false)
  const [filters, setFilters] = useState<DenseFilters>(() => saved.filters ?? {})
  const [flags, setFlags] = useState<ReadonlySet<BoardFlag>>(() => new Set(saved.flags ?? []))
  const [lastOpenedId, setLastOpenedId] = useState<string | null>(() => saved.lastOpenedId ?? null)
  const scrollTopRef = useRef(saved.scrollTop ?? 0)
  // The row a person opened last stays marked when they come back to the list.
  const openShipmentFromRow = useCallback((id: string) => {
    setLastOpenedId(id)
  }, [])
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [capRefusal, setCapRefusal] = useState<string | null>(null)
  const [barOutcomes, setBarOutcomes] = useState<BatchOutcome[] | undefined>()
  const [barRunning, setBarRunning] = useState(false)
  const [mapVisible, setMapVisible] = useState(false)
  const [iconKeyOpen, setIconKeyOpen] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchAction, setBatchAction] = useState('')
  const [batchResults, setBatchResults] = useState<BatchTaskResult[] | undefined>()
  const [batchRunning, setBatchRunning] = useState(false)
  const [dialogShipment, setDialogShipment] = useState<ShipmentRow | null>(null)
  // Frozen when opened: the auto-refresh must not pull the rows (and this dialog's Restore) out from under it.
  const [deleteTargets, setDeleteTargets] = useState<Array<{ id: string; number: string }> | null>(null)
  const [dialogKind, setDialogKind] = useState<'unvoid' | 'repoint' | 'cover' | 'detention' | 'tonu' | 'toVoid' | null>(null)

  // The page decides what to fetch, so it hears what this pane is asking for: a typed PRO
  // adds that exact row (R4, §4.3). The Voided list is its own pane list, never a facet of All.
  const wantsVoided = list === 'voided'
  useEffect(() => { onReport?.(pane, { query }) }, [onReport, pane, query])

  // Countdown refetch.
  const [secondsToRefresh, setSecondsToRefresh] = useState(REFRESH_SECONDS)
  const [autoRefresh, setAutoRefresh] = useState(true)
  useEffect(() => {
    if (!autoRefresh) return
    const t = setInterval(() => {
      setSecondsToRefresh((s) => {
        if (s <= 1) {
          void refresh()
          return REFRESH_SECONDS
        }
        return s - 1
      })
    }, 1000)
    return () => clearInterval(t)
  }, [autoRefresh, refresh])

  const handleRefresh = useCallback(() => {
    setSecondsToRefresh(REFRESH_SECONDS)
    return refresh()
  }, [refresh])

  // The frozen columns are whatever the layout pins, in the order it pins them (Edit layout > Columns: pin, drag into order); they lead the grid
  // and stay put while the rest scrolls sideways. The first column is always frozen.
  const frozenKeys = useMemo(() => layout.pinned.filter((k) => columnKeys.includes(k)), [layout.pinned, columnKeys])
  const lockedFirst = useMemo(() => [...frozenKeys, ...columnKeys.filter((k) => !frozenKeys.includes(k))], [frozenKeys, columnKeys])
  const gridColumns = useMemo(() => {
    const chosen = lockedFirst.map((k) => COLUMN_BY_KEY[k]).filter((c) => c != null)
    return [...chosen, ACTIONS_COLUMN]
  }, [lockedFirst])

  // List scope, then search, then the quick toggles, then voided rows (hidden unless the Status
  // header asks for them), then every header filter. `fitRows` is the list before the header
  // filters: the facet options and auto-fit widths are drawn from it so they do not shift as you filter.
  // The chips count this base: the list after search, scope and voided handling (a search on Active lets the voided
  // shipments its all-years scan found through; listRows already holds back every other voided row).
  const matchedRows = useMemo(
    () =>
      listRows.filter(
        (r) =>
          (!query || matchesQuery(r, query))
          && (wantsVoided || searchingAll || boardStatusOf(r) !== 'VOIDED'),
      ),
    [listRows, query, wantsVoided, searchingAll],
  )
  // Active never shows an invoiced load, not even through its search; the note says how many matches were left to All.
  const chipBase = useMemo(() => (list === 'active' ? matchedRows.filter((r) => !isInvoicedStage(r)) : matchedRows), [matchedRows, list])
  const invoicedHidden = matchedRows.length - chipBase.length
  // How many of a search's matches Active would not have shown (delivered, released, canceled), for the note by the search box.
  const outsideActive = useMemo(() => (searchingAll ? chipBase.filter((r) => !inShipmentList(r, 'active')).length : 0), [searchingAll, chipBase])
  const fitRows = useMemo(() => {
    if (flags.size === 0) return chipBase
    const nowMs = Date.now()
    return chipBase.filter((r) => matchesFlags(r, flags, nowMs))
  }, [chipBase, flags])
  const filteredRows = useMemo(() => filterRows(fitRows, gridColumns, filters), [fitRows, gridColumns, filters])
  // Looking at only the late loads (the Past delivery date stat or the Status filter's option) with no sort of one's own:
  // oldest first, i.e. most days past the delivery day (Ryne 2026-11-16).
  const lateOnly = flags.has('pastDeliveryDate') || pastDeliveryOnly(filters.status)
  const sortedRows = useMemo(() => {
    const ownSort = prefs.sort != null && !(prefs.sort.key === DEFAULT_SORT.key && prefs.sort.dir === DEFAULT_SORT.dir)
    if (lateOnly && !ownSort) {
      const nowMs = Date.now()
      return [...filteredRows].sort((a, b) => (pastDueDaysOf(b, nowMs) ?? -1) - (pastDueDaysOf(a, nowMs) ?? -1))
    }
    return sortDenseRows(filteredRows, gridColumns, prefs.sort)
  }, [filteredRows, gridColumns, prefs.sort, lateOnly])
  const shownRows = useMemo(() => sortedRows.slice(0, pageSize), [sortedRows, pageSize])

  const saveTeamLayout = useCallback(async () => {
    if (!layoutDraft) return
    setLayoutSaving(true)
    try {
      await saveShipmentColumnTemplate({
        id: teamTemplateIdFor(list),
        name: teamTemplateNameFor(list),
        columns: layoutDraft.columns,
        widths: layoutDraft.widths,
        pinned: layoutDraft.pinned,
        shared: true,
      })
      toast.success(
        myLayout && layoutMode === 'mine'
          ? `${listLabel(list)} team layout saved. You are looking at your own layout; switch to Team layout to see it.`
          : `${listLabel(list)} layout saved. Everyone sees it now.`,
      )
      setLayoutDraft(null)
      refreshTemplates()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setLayoutSaving(false)
    }
  }, [layoutDraft, refreshTemplates, list, myLayout, layoutMode])

  const saveMyLayout = useCallback(async () => {
    if (!layoutDraft || !email) return
    setLayoutSaving(true)
    try {
      await saveShipmentColumnTemplate({
        id: personalTemplateId(list, email),
        name: `My ${listLabel(list)} layout`,
        columns: layoutDraft.columns,
        widths: layoutDraft.widths,
        pinned: layoutDraft.pinned,
        shared: false,
      })
      toast.success(`Your ${listLabel(list)} layout is saved. Only you see it.`)
      setLayoutDraft(null)
      setLayoutMode('mine')
      markTeamSeen()
      refreshTemplates()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setLayoutSaving(false)
    }
  }, [layoutDraft, email, list, refreshTemplates, setLayoutMode, markTeamSeen])

  /** Drops this person's own layout for the list, so the team default shows again. */
  const resetMyLayout = useCallback(async () => {
    if (!email || !personalRow(list, columnTemplates, email)) return
    setLayoutSaving(true)
    try {
      await deleteShipmentColumnTemplate({ id: personalTemplateId(list, email) })
      toast.success(`Back to the team layout for ${listLabel(list)}.`)
      setLayoutDraft(null)
      setLayoutMode('team')
      refreshTemplates()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Reset failed')
    } finally {
      setLayoutSaving(false)
    }
  }, [email, list, columnTemplates, refreshTemplates, setLayoutMode])

  const stamp = () => new Date().toISOString().slice(0, 10)
  /** Every active shipment (the Active list, ignoring this page's tab and filters) in the board's columns. */
  const exportAllActive = useCallback(() => {
    const rows = allRows.filter((r) => inShipmentList(r, 'active'))
    saveBlob(new Blob([toCsv(rows, columnKeys)], { type: 'text/csv' }), `active-shipments-${stamp()}.csv`)
    toast.success(`Exported ${rows.length} active shipments`)
  }, [allRows, columnKeys])

  // Every shipment ever, voided too, in the board's columns (Ryne 2026-12-08). The board's own projection (drivers, equipment, carriers,
  // invoice status) is what makes those columns, so the full read goes through the same hook and the file is written once it lands.
  const [exportingAll, setExportingAll] = useState(false)
  const { shipments: everythingRows, loading: everythingLoading, error: everythingError } = useShipments(exportingAll ? { kind: 'all' } : { kind: 'ids', ids: [] })
  const everythingWithStatus = useRowsWithInvoiceStatus(everythingRows as ShipmentRow[], exportingAll)
  const exportEverything = useCallback(() => {
    setExportingAll(true)
    toast.message('Gathering every shipment…')
  }, [])
  // The file is written when the read finishes; each state write is in the promise chain, not synchronous in the effect body.
  useEffect(() => {
    if (!exportingAll || everythingLoading) return
    if (everythingError) { toast.error(everythingError); void Promise.resolve().then(() => setExportingAll(false)); return }
    if (everythingWithStatus.length === 0) return
    saveBlob(new Blob([toCsv(everythingWithStatus, columnKeys)], { type: 'text/csv' }), `all-shipments-${stamp()}.csv`)
    toast.success(`Exported ${everythingWithStatus.length} shipments`)
    void Promise.resolve().then(() => setExportingAll(false))
  }, [exportingAll, everythingLoading, everythingError, everythingWithStatus, columnKeys])

  const exportCsv = useCallback(() => {
    const csv = toCsv(filteredRows, columnKeys)
    saveBlob(new Blob([csv], { type: 'text/csv' }), `shipments-${new Date().toISOString().slice(0, 10)}.csv`)
    toast.success(`Exported ${filteredRows.length} displayed shipments`)
  }, [filteredRows, columnKeys])

  // Batch task actions. Everything but the CSV runs on the server: one call, one
  // audit row per shipment.
  const batchActions = useMemo<BatchTaskAction[]>(() => {
    const actions: BatchTaskAction[] = []
    actions.push({ key: 'flag:detention', label: 'Flag waiting for detention' })
    actions.push({ key: 'flag:tonu', label: 'Flag waiting for TONU' })
    actions.push({ key: 'flag:detentionClear', label: 'Clear detention flag' })
    actions.push({ key: 'flag:tonuClear', label: 'Clear TONU flag' })
    for (const u of staffProfiles) {
      actions.push({ key: `rep:${u.id}`, label: `Change sales rep to ${displayName(u)}` })
    }
    for (const d of divisions) {
      if (!d.active) continue
      const parent = d.parentId ? divisions.find((p) => p.id === d.parentId) ?? null : null
      actions.push({
        key: `division:${parent ? `${parent.code}:${d.code}` : d.code}`,
        label: `Change revenue division to ${parent ? `${parent.name} · ${d.name}` : d.name}`,
      })
    }
    for (const u of staffProfiles) {
      actions.push({ key: `carrierRep:${u.id}`, label: `Change carrier rep to ${displayName(u)}` })
    }
    for (const team of teamKeys) {
      actions.push({ key: `carrierTeam:${team}`, label: `Change carrier team to ${team}` })
    }
    for (const status of SETTABLE_STATUSES) {
      actions.push({ key: `status:${status}`, label: `Set status to ${sentence(status)}` })
    }
    for (const d of ivanDrivers) {
      actions.push({ key: `driver:${d.id}`, label: `Assign driver (Ivan Cartage): ${d.name}` })
    }
    actions.push({ key: 'export', label: 'Export selected' })
    return actions
  }, [staffProfiles, divisions, teamKeys, ivanDrivers])

  const selectedRows = useMemo(
    () => shownRows.filter((r) => selectedIds.includes(r.id)),
    [shownRows, selectedIds],
  )

  const runBatch = useCallback(async () => {
    if (!batchAction || selectedRows.length === 0) return
    setBatchRunning(true)
    setBatchResults(undefined)

    const labelOf = (shipmentId: string, fallback: string | null) =>
      selectedRows.find((r) => r.id === shipmentId)?.number ?? fallback ?? shipmentId

    if (batchAction === 'export') {
      const results: BatchTaskResult[] = []
      try {
        const csv = toCsv(selectedRows, columnKeys)
        saveBlob(new Blob([csv], { type: 'text/csv' }), `shipments-selected-${new Date().toISOString().slice(0, 10)}.csv`)
        results.push({ rowId: 'export', rowLabel: 'Export selected', success: true })
      } catch (err) {
        results.push({ rowId: 'export', rowLabel: 'Export selected', success: false, message: err instanceof Error ? err.message : 'Export failed' })
      }
      setBatchResults(results)
      setBatchRunning(false)
      return
    }

    // The driver's own truck and trailer ride along, as the single-load dialog pre-fills them.
    const driverParams = (driverId: string): Record<string, unknown> => {
      const d = ivanDrivers.find((x) => x.id === driverId)
      const truck = d?.assignedTruckId ? equipment.find((e) => e.id === d.assignedTruckId) : undefined
      const trailer = d?.assignedTrailerId ? activeUnits(equipment).find((e) => e.id === d.assignedTrailerId) : undefined
      return {
        driverId,
        ...(truck ? { truckId: truck.id, truckNumber: truck.unitNumber } : {}),
        ...(trailer ? { trailerId: trailer.id, trailerNumber: trailer.unitNumber } : {}),
      }
    }
    const task = batchTaskOf(batchAction, driverParams)
    if (!task) {
      setBatchResults([{ rowId: 'batch', rowLabel: 'Batch task', success: false, message: 'Unknown task' }])
      setBatchRunning(false)
      return
    }

    try {
      const res = await batchShipmentTask({
        task: task.task,
        shipmentIds: selectedRows.map((r) => r.id),
        params: task.params,
      })
      const results: BatchTaskResult[] = res.results.map((r) => ({
        rowId: r.shipmentId,
        rowLabel: labelOf(r.shipmentId, r.number),
        success: r.ok,
        message: r.message ?? undefined,
      }))
      setBatchResults(results)
      setBatchRunning(false)
      if (results.every((r) => r.success)) {
        setSelectedIds([])
        await handleRefresh()
      } else {
        await handleRefresh()
      }
    } catch (err) {
      setBatchResults(
        selectedRows.map((r) => ({
          rowId: r.id,
          rowLabel: r.number,
          success: false,
          message: err instanceof Error ? err.message : 'Batch failed',
        })),
      )
      setBatchRunning(false)
    }
  }, [batchAction, selectedRows, columnKeys, handleRefresh, ivanDrivers, equipment])

  const toggleRow = useCallback(
    (id: string) => {
      const next = toggleSelection(selectedIds, id)
      setSelectedIds(next.ids)
      setCapRefusal(next.refusal)
    },
    [selectedIds],
  )

  // Step AP: Push to Load Review. Rows that fail their customer's requirements are refused
  // here with every reason; the rest go to the server, which decides each row again.
  // Release is not here: Load Review is the only way into billing.
  // Pushes `rows` in batches of at most MAX_REVIEW_BATCH (the server's cap), reporting every row's outcome in their order.
  const pushRows = useCallback(async (rows: readonly ShipmentRow[]): Promise<BatchOutcome[]> => {
    const labelOf = (id: string, fallback: string | null) => rows.find((r) => r.id === id)?.number ?? fallback ?? id
    const refused = pushRefusals(rows, { customers, orgDefault: settings?.reviewRequirements })
    const refusedIds = new Set(refused.map((o) => o.rowId))
    const sendRows = rows.filter((r) => !refusedIds.has(r.id))
    const sent: BatchOutcome[] = []
    for (let i = 0; i < sendRows.length; i += MAX_REVIEW_BATCH) {
      const chunk = sendRows.slice(i, i + MAX_REVIEW_BATCH)
      try {
        const res = await batchShipmentTask({ task: 'PUSH_TO_LOAD_REVIEW', shipmentIds: chunk.map((r) => r.id), params: {} })
        sent.push(...outcomesFromServer(res.results, labelOf))
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Batch failed'
        sent.push(...chunk.map((r) => ({ rowId: r.id, rowLabel: r.number, ok: false, reasons: [message] })))
      }
    }
    const order = new Map(rows.map((r, i) => [r.id, i]))
    return [...refused, ...sent].sort((a, b) => (order.get(a.rowId) ?? 0) - (order.get(b.rowId) ?? 0))
  }, [customers, settings])

  const runPush = useCallback(async () => {
    if (selectedRows.length === 0) return
    setBarRunning(true)
    setBarOutcomes(undefined)
    const all = await pushRows(selectedRows)
    setBarOutcomes(all)
    setBarRunning(false)
    // Done rows leave the selection; the ones that failed stay selected so they can be fixed and retried.
    const failedIds = new Set(all.filter((o) => !o.ok).map((o) => o.rowId))
    setSelectedIds((prev) => prev.filter((id) => failedIds.has(id)))
    setCapRefusal(null)
    await handleRefresh()
  }, [selectedRows, pushRows, handleRefresh])

  // With the Ready for review filter on: push every ready row shown, nine at a time (Ryne 2026-11-16).
  const readyOnly = flags.has('readyForReview') || Boolean(filters.status && !filters.status.exclude && filters.status.values?.includes(READY_FOR_REVIEW_FILTER_VALUE))
  const readyRows = useMemo(() => (readyOnly ? sortedRows.filter((r) => readyForReviewOf(r)) : []), [readyOnly, sortedRows])
  const runPushAllReady = useCallback(async () => {
    if (readyRows.length === 0) return
    setBarRunning(true)
    setBarOutcomes(undefined)
    const all = await pushRows(readyRows)
    setBarOutcomes(all)
    setBarRunning(false)
    setSelectedIds([])
    setCapRefusal(null)
    await handleRefresh()
  }, [readyRows, pushRows, handleRefresh])

  const renderCell = useCallback(
    (row: ShipmentRow, columnKey: string): ReactNode => {
      if (columnKey === 'exceptions') {
        const icons = exceptionIcons(row)
        if (icons.length === 0) return null
        return (
          <span className="flex items-center gap-1">
            {icons.map((ex, i) => (
              <span key={i} title={ex.meaning} className="tms-board-exception">
                {ex.icon}
              </span>
            ))}
          </span>
        )
      }
      if (columnKey === 'proNumber') {
        const held = lockHeldByOther(row, email, Date.now())
        return (
          <>
            <Link className="tms-link tms-board-link" to={shipmentEditorPath(row.id)} onClick={(e) => { e.stopPropagation(); openShipmentFromRow(row.id) }}>{row.number ?? ''}</Link>
            {held ? <Lock size={12} aria-label={`${held.by} is editing`} data-testid="board-lock-icon" style={{ marginLeft: 4, verticalAlign: 'middle' }}><title>{`${held.by} is editing this shipment`}</title></Lock> : null}
          </>
        )
      }
      if (columnKey === 'status') {
        const late = pastDeliveryOf(row, Date.now())
        return (
          <span className="flex items-center gap-1">
            <StatusPill row={row} />
            {late && <TmsBadge tone="red" title={late.tooltip} data-testid="past-delivery-pill">Past delivery date · {late.daysLate} d</TmsBadge>}
            <DetentionPill flag={row.detentionFlag} onClick={() => { setDialogShipment(row); setDialogKind('detention') }} />
            <TonuPill flag={row.tonuFlag} onClick={() => { setDialogShipment(row); setDialogKind('tonu') }} />
            <ToVoidPill flag={row.toVoidFlag} onClick={() => { setDialogShipment(row); setDialogKind('toVoid') }} />
          </span>
        )
      }
      if (columnKey === 'delivery') {
        const r = deliveryPhase(phaseInputOfRow(row, Date.now()))
        return <span className="tms-dt-text" data-tone={r.tone} title={r.reason ?? undefined}>{deliveryPhaseText(r)}</span>
      }
      if (columnKey === 'customerName') {
        if (!isCustomerUnresolved(row) && row.customerId) {
          return <Link className="tms-link tms-board-link" to={`/tms/customers?customer=${encodeURIComponent(row.customerId)}`} onClick={(e) => e.stopPropagation()}>{customerDisplayName(row)}</Link>
        }
        if (!isCustomerUnresolved(row)) return <>{customerDisplayName(row)}</>
        return (
          <span className="flex items-center gap-1">
            <span className="tms-muted">{customerDisplayName(row)}</span>
            <TmsBadge tone="orange">Not linked</TmsBadge>
          </span>
        )
      }
      if (columnKey === 'driver') {
        const names = driverNamesOf(row)
        if (names.length === 0) return null
        return <span className="flex flex-nowrap items-center gap-1">{names.map((n) => <TmsBadge key={n} tone="gray">{n}</TmsBadge>)}</span>
      }
      if (columnKey === 'carrier') {
        const label = carrierLabel(row)
        const carrierId = carrierIdOfRow(row, directoryCarriers)
        // The tracking-link chip rides beside the carrier name (Ryne 2026-11-12); Status keeps only the past-delivery flag.
        const name = carrierId
          ? <Link className="tms-link tms-board-link" to={`/tms/carriers/${carrierId}`} title={carrierHoverText(row)} onClick={(e) => e.stopPropagation()}>{label}</Link>
          : <span className={cn(label === 'Need to cover' && 'tms-muted')} title={carrierHoverText(row)}>{label}</span>
        return <span className="flex items-center gap-1" data-testid="carrier-cell">{name}<TrackingModeNotSetRowChip row={row} /></span>
      }
      if (columnKey === 'factorInfo') {
        // REQS: one list of what Push to load review and (for a factored customer) OTR still need. The editor's rail
        // gets the same list through the link's state, so its What's missing count equals this chip.
        if (row.voidedAt || row.status === 'CANCELED') return null
        const reqs = boardReqsOfRow(row)
        if (reqs.length === 0) return <span className="text-[color:var(--tms-badge-green)]" title="Everything Load Review and factoring need is in" data-testid="reqs-ok"><Check size={14} aria-label="Complete" /></span>
        const list = reqs.map((r) => r.label).join(', ')
        return (
          <Link
            to={`${shipmentEditorPath(row.id)}?missing=1`}
            state={{ boardReqs: reqs }}
            className="tms-board-link"
            title={`Needs: ${list} — open the shipment to fill them in`}
            onClick={(e) => { e.stopPropagation(); openShipmentFromRow(row.id) }}
            data-testid="factor-info-link"
          >
            <TmsBadge tone={reqs.length > 2 ? 'red' : 'orange'} title={`Needs: ${list}`} data-testid="factor-info-pill">{boardReqsText(reqs)}</TmsBadge>
          </Link>
        )
      }
      if (columnKey === 'invoiceStatus') {
        const inv = invoiceStatusOfRow(row)
        return (
          <TmsBadge tone={inv.tone} title={inv.reason ?? undefined} data-testid="invoice-status-pill">
            {loadInvoiceStatusText(inv, formatBoardDate)}
          </TmsBadge>
        )
      }
      if (columnKey === 'arStatus' || columnKey === 'apStatus') {
        const value = columnKey === 'arStatus' ? row.arStatus : row.apStatus
        if (!value) return null
        return (
          <>
            <TmsBadge tone={statusTone(value)}>{sentence(value)}</TmsBadge>
            {columnKey === 'arStatus' && needsBillingReview(row) && (
              <> <TmsBadge tone="orange" title={reviewBillingNote(row)}>{REVIEW_BILLING_LABEL}</TmsBadge></>
            )}
          </>
        )
      }
      if (columnKey === 'podStatus') {
        const pod = podStatusOf(row)
        if (!pod) return <span className="tms-muted">—</span>
        if (pod === 'NA') return <span className="tms-muted" title="Car shipping: no POD to chase">NA</span>
        return pod === 'NO_POD'
          ? <TmsBadge tone="orange" title="No proof of delivery on file yet">No POD</TmsBadge>
          : <span className="text-[color:var(--tms-badge-green)]">POD in</span>
      }
      if (columnKey === 'podPresent' || columnKey === 'rateConPresent') {
        const docType = columnKey === 'podPresent' ? 'POD' : 'RATE_CON'
        const label = docType === 'POD' ? 'POD' : 'Rate confirmation'
        const cell = docCellOf(row, docType)
        if (cell === 'PRESENT') return <span className="text-[color:var(--tms-badge-green)]" title={`${label} on file`} data-testid={`doc-cell-${docType}`} data-state="present"><Check size={14} aria-label={`${label} on file`} /></span>
        if (cell === 'REVIEW') {
          return (
            <Link
              to={`/tms/shipments/${row.id}/edit#docs-${docType}`}
              className="tms-board-link"
              title={`${label} sent from the driver app, waiting for review: open it to accept`}
              data-testid={`doc-cell-${docType}`}
              data-state="review"
              onClick={(e) => e.stopPropagation()}
            >
              <TmsBadge tone="green"><Check size={12} aria-hidden /> Driver sent · review</TmsBadge>
            </Link>
          )
        }
        if (cell === 'NA') return <span className="tms-muted" title={`No ${label} to chase on this load`} data-testid={`doc-cell-${docType}`} data-state="na">N/A</span>
        if (cell === 'MISSING') {
          return (
            <Link
              to={`/tms/shipments/${row.id}/edit#docs-${docType}`}
              className="tms-board-link"
              title={`Need ${label}: open this shipment's Documents`}
              data-testid={`doc-cell-${docType}`}
              data-state="missing"
              onClick={(e) => e.stopPropagation()}
            >
              <TmsBadge tone="red">NEED</TmsBadge>
            </Link>
          )
        }
        return null
      }
      if (columnKey === 'docsMissing') {
        if (row.docsMissing == null) return null
        if (row.docsMissing.length === 0) {
          return <span className="text-[color:var(--tms-badge-green)]">Complete</span>
        }
        return (
          <TmsBadge tone="orange" title={row.docsMissing.join(', ')}>
            {row.docsMissing.length} missing
          </TmsBadge>
        )
      }
      if (columnKey === 'nextCheckCallAt') {
        const state = checkCallState({ nextCheckCallAt: row.nextCheckCallAt }, Date.now())
        const col = BOARD_COLUMNS.find((c) => c.key === columnKey)
        return (
          <span className={cn('tabular-nums', state === 'OVERDUE' && 'tms-overdue', state === 'DUE' && 'tms-due')}>
            {col ? col.value(row) : ''}
          </span>
        )
      }
      const col = BOARD_COLUMNS.find((c) => c.key === columnKey)
      return col ? col.value(row) : null
    },
    // customers / settings: the REQS cell reads them through setBoardReqSources, so a refresh of either redraws it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [directoryCarriers, email, openShipmentFromRow, customers, settings],
  )

  const rowHandlers = useCallback(
    (row: ShipmentRow): ShipmentActionHandlers => {
      const run = async (label: string, fn: () => Promise<unknown>) => {
        try {
          await fn()
          toast.success(label)
          await refresh()
        } catch (err) {
          toast.error(err instanceof Error ? err.message : `${label} failed`)
          throw err
        }
      }
      return {
        onDuplicate: (copies) =>
          run(`${copies.length} copy${copies.length === 1 ? '' : 'ies'} created`, () =>
            duplicateShipment({ shipmentId: row.id, copies })),
        onSetStatus: (status, reason) =>
          run('Status updated', () =>
            setShipmentStatus({ shipmentId: row.id, expectedUpdatedAt: row.updatedAt, status, reason })),
        onVoid: () => { toast.success(`${row.number} voided`); refresh().catch(() => {}) },
        onTenderRespond: (decision, reason) =>
          run('Tender updated', () =>
            tenderRespond({ shipmentId: row.id, expectedUpdatedAt: row.updatedAt, decision, reason })),
        onUnvoid: () => { setDialogShipment(row); setDialogKind('unvoid') },
        onRepointCustomer: () => { setDialogShipment(row); setDialogKind('repoint') },
        // Step AM: a load that still needs a truck offers Cover right on its row.
        ...(needsCover(row) ? { onCover: () => { setDialogShipment(row); setDialogKind('cover') } } : {}),
        onDetention: () => { setDialogShipment(row); setDialogKind('detention') },
        detentionFlagged: row.detentionFlag != null,
        onTonu: () => { setDialogShipment(row); setDialogKind('tonu') },
        tonuFlagged: row.tonuFlag != null,
        onToVoid: () => { setDialogShipment(row); setDialogKind('toVoid') },
        toVoidFlagged: row.toVoidFlag != null,
      }
    },
    [refresh],
  )

  const renderCellWithActions = useCallback(
    (row: ShipmentRow, key: string): ReactNode => {
      if (key === 'actions') {
        return (
          <ShipmentRowActions
            shipment={row}
            isAdmin={isAdmin}
            cancelDeleteAdminOnly={settings?.cancelDeleteAdminOnly === true}
            handlers={rowHandlers(row)}
          />
        )
      }
      return renderCell(row, key)
    },
    [renderCell, rowHandlers, isAdmin, settings?.cancelDeleteAdminOnly],
  )

  const exceptionsForKey = useMemo<BoardExceptionKey[]>(() => {
    const meanings = new Map<string, ReactNode>()
    for (const row of shownRows) {
      for (const ex of exceptionIcons(row)) {
        meanings.set(ex.meaning, ex.icon)
      }
    }
    return [...meanings.entries()].map(([meaning, icon]) => ({ icon, meaning }))
  }, [shownRows])

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const resetPage = useCallback(() => setPageSize(PAGE_SIZE_INITIAL), [])
  const setColumnFilter = useCallback(
    (key: string, next: DenseColumnFilter | null) => {
      setFilters((prev) => {
        const copy = { ...prev }
        if (next) copy[key] = next
        else delete copy[key]
        return copy
      })
      resetPage()
    },
    [resetPage],
  )
  // Remember where this person left the board until they press Clear filters. Scroll is written a beat
  // after it settles; everything else as it changes.
  const persistView = useCallback(() => {
    writeBoardView(viewKey, {
      filters,
      flags: [...flags],
      query: typed,
      pageSize,
      scrollTop: scrollTopRef.current,
      lastOpenedId,
    })
  }, [viewKey, filters, flags, typed, pageSize, lastOpenedId])
  useEffect(() => { persistView() }, [persistView])
  const scrollSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onGridScroll = useCallback((top: number) => {
    scrollTopRef.current = top
    if (scrollSaveTimer.current) clearTimeout(scrollSaveTimer.current)
    scrollSaveTimer.current = setTimeout(persistView, 300)
  }, [persistView])
  // Leaving the page (opening a shipment) writes the very last scroll position.
  const persistRef = useRef(persistView)
  persistRef.current = persistView
  useEffect(() => () => {
    if (scrollSaveTimer.current) clearTimeout(scrollSaveTimer.current)
    persistRef.current()
  }, [])

  const sortIsDefault = prefs.sort == null || (prefs.sort.key === DEFAULT_SORT.key && prefs.sort.dir === DEFAULT_SORT.dir)
  const clearFilterCount = activeFilterCount(filters) + flags.size + (query.trim() ? 1 : 0) + (sortIsDefault ? 0 : 1)
  const clearFilters = useCallback(() => {
    setFilters({})
    setFlags(new Set())
    setQuery('')
    prefs.setSort(DEFAULT_SORT)
    setLastOpenedId(null)
    scrollTopRef.current = 0
    clearBoardView(viewKey)
    resetPage()
  }, [resetPage, setQuery, prefs, viewKey])

  // Voided shipments the board has loaded: this month's off the Voided list, the chosen period's on it. The strip's Voided chip counts them.
  const voidedCount = useMemo(() => allRows.filter((r) => boardStatusOf(r) === 'VOIDED').length, [allRows])

  // The stats strip counts what the list shows now, so it follows every filter. It is always on.
  // Revenue and gross profit count only delivered shipments (DELIVERED is the shipment's last
  // status; released, invoiced and paid live on the order, so those loads are still DELIVERED here).
  const kpis = useMemo<DenseKpi[]>(() => {
    let open = 0
    let moving = 0
    let delivered = 0
    let docs = 0
    let pastDelivery = 0
    let detention = 0
    let tonu = 0
    let toVoid = 0
    let ready = 0
    let revenue = 0
    const nowMs = Date.now()
    const deliveredRows: ShipmentRow[] = []
    for (const r of filteredRows) {
      const status = boardStatusOf(r)
      if (status === 'OPEN') open += 1
      else if (status === 'DISPATCHED' || status === 'ARRIVED' || status === 'DEPARTED') moving += 1
      else if (status === 'DELIVERED') {
        delivered += 1
        deliveredRows.push(r)
        revenue += r.revenueCents ?? 0
      }
      if (docsMissingOf(r).length > 0) docs += 1
      if (pastDeliveryOf(r, nowMs)) pastDelivery += 1
      if (r.detentionFlag != null) detention += 1
      if (r.tonuFlag != null) tonu += 1
      if (r.toVoidFlag != null) toVoid += 1
      if (readyForReviewOf(r)) ready += 1
    }
    const split = profitByDivision(deliveredRows, (code) => topLevelOf(divisions, code))
    const margin = (d: { revenueCents: number; profitCents: number }) => (d.revenueCents > 0 ? ` (${Math.round((d.profitCents / d.revenueCents) * 100)}%)` : '')
    const part = (name: string, d: { revenueCents: number; profitCents: number }, muted = false) => (
      <span key={name} className={`tms-dg-kpi-part${d.profitCents < 0 ? ' tms-dg-kpi-part-bad' : ''}${muted ? ' tms-dg-kpi-part-muted' : ''}`}>
        <span className="tms-dg-kpi-part-name">{name}</span> {formatCents(d.profitCents)}{margin(d)}
      </span>
    )
    return [
      { label: 'Shipments', value: filteredRows.length },
      { label: 'Open', value: open },
      { label: 'In transit', value: moving },
      { label: 'Delivered', value: delivered },
      {
        label: 'Need docs',
        value: docs,
        tone: docs > 0 ? 'warn' : undefined,
        title: flags.has('docsMissing') ? 'Showing only shipments missing a document. Click to show all.' : 'Shipments missing a document. Click to show only these.',
        active: flags.has('docsMissing'),
        onClick: () => setFlags((prev) => {
          const next = new Set(prev)
          if (next.has('docsMissing')) next.delete('docsMissing')
          else next.add('docsMissing')
          return next
        }),
      },
      {
        label: 'Past delivery date',
        value: pastDelivery,
        tone: pastDelivery > 0 ? 'bad' : undefined,
        title: flags.has('pastDeliveryDate') ? 'Showing only shipments past their delivery date. Click to show all.' : 'Scheduled delivery day has passed and the shipment is not delivered. Click to show only these.',
        active: flags.has('pastDeliveryDate'),
        onClick: () => setFlags((prev) => {
          const next = new Set(prev)
          if (next.has('pastDeliveryDate')) next.delete('pastDeliveryDate')
          else next.add('pastDeliveryDate')
          return next
        }),
      },
      {
        label: 'Ready for review',
        value: ready,
        tone: ready > 0 ? 'good' : undefined,
        title: flags.has('readyForReview') ? 'Showing only delivered loads Push to load review would accept. Click to show all.' : 'Delivered loads that pass every check to go to Load Review. Click to show only these.',
        active: flags.has('readyForReview'),
        onClick: () => setFlags((prev) => {
          const next = new Set(prev)
          if (next.has('readyForReview')) next.delete('readyForReview')
          else next.add('readyForReview')
          return next
        }),
      },
      {
        label: 'Detention',
        value: detention,
        tone: detention > 0 ? 'warn' : undefined,
        title: flags.has('detention') ? 'Showing only shipments flagged for detention. Click to show all.' : 'Shipments flagged as needing detention. Click to show only these.',
        active: flags.has('detention'),
        onClick: () => setFlags((prev) => {
          const next = new Set(prev)
          if (next.has('detention')) next.delete('detention')
          else next.add('detention')
          return next
        }),
      },
      {
        label: 'TONU',
        value: tonu,
        tone: tonu > 0 ? 'warn' : undefined,
        title: flags.has('tonu') ? 'Showing only shipments waiting for a TONU. Click to show all.' : 'Shipments flagged as waiting for a TONU (truck order not used). Click to show only these.',
        active: flags.has('tonu'),
        onClick: () => setFlags((prev) => {
          const next = new Set(prev)
          if (next.has('tonu')) next.delete('tonu')
          else next.add('tonu')
          return next
        }),
      },
      {
        label: 'To void',
        value: toVoid,
        tone: toVoid > 0 ? 'bad' : undefined,
        title: flags.has('toVoid') ? 'Showing only shipments flagged to be voided. Click to show all.' : 'Shipments someone flagged as ones that should be voided. They stay live until voided. Click to show only these.',
        active: flags.has('toVoid'),
        onClick: () => setFlags((prev) => {
          const next = new Set(prev)
          if (next.has('toVoid')) next.delete('toVoid')
          else next.add('toVoid')
          return next
        }),
      },
      {
        label: 'Voided',
        value: voidedCount,
        title: list === 'voided' ? 'Showing the Voided list. Click to go back to Active.' : 'Voided shipments with a pickup this month. Click to open the Voided list.',
        active: list === 'voided',
        ...(onOpenList ? { onClick: () => onOpenList(list === 'voided' ? 'active' : 'voided') } : {}),
      },
      { label: 'Delivered revenue', value: <span title={DELIVERED_ONLY_TIP}>{formatCents(revenue)}</span> },
      {
        label: 'Delivered gross profit',
        value: (
          // Assets is left out until asset costs (driver pay, fuel, truck) are on the shipment:
          // with no carrier cost its profit equals its revenue, which read as a 100% margin.
          <span className="tms-dg-kpi-split" title={`${DELIVERED_ONLY_TIP} Assets is hidden until asset costs are attached.`}>
            {part('Brokerage', split.brokerage)}
            {split.other.count > 0 && split.other.profitCents !== 0 ? part('Other', split.other, true) : null}
          </span>
        ),
      },
    ]
  }, [filteredRows, divisions, flags, list, onOpenList, voidedCount])

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <div className="tms-dense-bar">
        <Search size={14} className="tms-muted" aria-hidden="true" />
        <TmsInput
          placeholder="Search"
          aria-label="Search shipments"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="tms-dense-search"
        />
        {searchingAll && (
          <span className="text-xs text-muted-foreground" role="status" data-testid="search-all-note" title="A search looks through every shipment in every year, voided ones too, except invoiced ones (find those on All). Clear it to go back to Active.">
            Searching all shipments (all years, incl. voided): {chipBase.length} {chipBase.length === 1 ? 'match' : 'matches'}{outsideActive > 0 ? `, ${outsideActive} not in Active` : ''}{invoicedHidden > 0 ? `. ${invoicedHidden} invoiced not shown (see All)` : ''}{searchCapped ? `. Showing the first ${SEARCH_ALL_CAP} — refine your search` : ''}
          </span>
        )}
        {onListChange && (
          <TmsSegmentedTabs
            aria-label="Shipment list"
            size="sm"
            active={list}
            onSelect={(key) => onListChange(parseShipmentList(key))}
            tabs={[{ key: 'active', label: 'Active' }, { key: 'all', label: 'All' }, { key: 'voided', label: 'Voided' }]}
          />
        )}
        <ClearFiltersButton count={clearFilterCount} onClear={clearFilters} />
        <span className="tms-dense-spacer" />
        <TmsButton size="sm" variant="secondary" data-testid="export-displayed-shipments" title="Only the shipments on screen now (your tab, filters and search), in the columns shown" onClick={exportCsv}>
          <Download size={14} aria-hidden="true" /> Export displayed
        </TmsButton>
        <TmsButton size="sm" variant="secondary" data-testid="export-active-shipments" title="Every active shipment, in the columns shown" onClick={exportAllActive}>
          <Download size={14} aria-hidden="true" /> Export all active
        </TmsButton>
        <TmsButton size="sm" variant="secondary" data-testid="export-all-shipments" title="Every shipment ever, voided ones too, in the columns shown" disabled={exportingAll} onClick={exportEverything}>
          <Download size={14} aria-hidden="true" /> {exportingAll ? 'Exporting…' : 'Export all shipments'}
        </TmsButton>
        {!layoutDraft && myLayout && (
          <TmsSegmentedTabs
            aria-label="Which layout to use"
            size="sm"
            active={picked.source}
            onSelect={(key) => setLayoutMode(key === 'team' ? 'team' : 'mine')}
            tabs={[{ key: 'mine', label: 'My layout' }, { key: 'team', label: 'Team layout' }]}
          />
        )}
        {!layoutDraft && (
          <TmsButton
            size="sm" variant="secondary" data-testid="customize-my-layout"
            title="Choose your own columns, order, widths and frozen columns. Only you see them."
            onClick={() => { setDraftKind('mine'); setLayoutDraft({ columns: [...picked.layout.columns], widths: { ...picked.layout.widths }, pinned: [...picked.layout.pinned] }) }}
          >
            <Columns3 size={14} aria-hidden="true" /> {myLayout ? 'Edit my layout' : 'Customize layout'}
          </TmsButton>
        )}
        {isAdmin && !layoutDraft && (
          <TmsButton
            size="sm" variant="secondary" title="Change the layout everyone starts from"
            onClick={() => { setDraftKind('team'); setLayoutDraft({ columns: [...teamLayout.columns], widths: { ...teamLayout.widths }, pinned: [...teamLayout.pinned] }) }}
          >
            <Columns3 size={14} aria-hidden="true" /> Edit team layout
          </TmsButton>
        )}
        {teamNewer && !layoutDraft && (
          <span className="flex items-center gap-2 text-xs text-muted-foreground" role="status" data-testid="team-layout-updated">
            The team layout was updated.
            <TmsButton size="sm" variant="ghost" onClick={() => { setLayoutMode('team'); markTeamSeen() }}>Switch to it</TmsButton>
            <TmsButton size="sm" variant="ghost" onClick={markTeamSeen}>Keep mine</TmsButton>
          </span>
        )}
        {layoutDraft && (
          <>
            <span className="text-xs text-muted-foreground" role="status">
              {draftKind === 'team'
                ? `Editing the team layout for ${listLabel(list)}: drag headers, resize, or use Columns.`
                : `Editing your own layout for ${listLabel(list)}: drag headers, resize, or use Columns. Only you see it.`}
            </span>
            {JSON.stringify(layoutDraft) !== JSON.stringify(draftKind === 'team' ? teamLayout : picked.layout) ? (
              <TmsBadge
                tone="orange" data-testid="layout-unsaved"
                title={draftKind === 'team'
                  ? 'Apply only changes this editing view. Save as team default to keep it for everyone.'
                  : 'Apply only changes this editing view. Save my layout to keep it.'}
              >Not saved yet</TmsBadge>
            ) : null}
            <TmsButton size="sm" variant="secondary" onClick={() => setColumnsOpen(true)}>
              <Columns3 size={14} aria-hidden="true" /> Columns
            </TmsButton>
            <TmsButton
              size="sm" variant="secondary" title="Set every column to the width of its longest value"
              onClick={() => setLayoutDraft((d) => (d ? { ...d, widths: withChipRoom(fitColumnWidths(gridColumns.filter((c) => d.columns.includes(c.key)), filteredRows)) } : d))}
            >
              Fit widths
            </TmsButton>
            {draftKind === 'team' ? (
              <TmsButton size="sm" variant="primary" disabled={layoutSaving} onClick={() => void saveTeamLayout()}>
                Save as team default
              </TmsButton>
            ) : (
              <>
                <TmsButton size="sm" variant="primary" disabled={layoutSaving} onClick={() => void saveMyLayout()}>
                  Save my layout
                </TmsButton>
                {myLayout && (
                  <TmsButton size="sm" variant="ghost" disabled={layoutSaving} title="Delete your own layout and use the team layout" onClick={() => void resetMyLayout()}>
                    Reset to team layout
                  </TmsButton>
                )}
              </>
            )}
            <TmsButton size="sm" variant="ghost" disabled={layoutSaving} onClick={() => setLayoutDraft(null)}>
              Cancel
            </TmsButton>
          </>
        )}
        <DensityToggle density={prefs.density} onChange={prefs.setDensity} />
        <TmsButton size="sm" variant="primary" data-testid="create-shipment" onClick={() => navigate('/tms/shipments/new')}>
          Create shipment
        </TmsButton>
      </div>
      <DenseKpiStrip open items={kpis} />
      <CurrentlyViewing rows={allRows} onOpen={(id) => navigate(shipmentEditorPath(id))} onChanged={handleRefresh} />
      {isOwner && selectedIds.length > 0 && (
        <div className="tms-dense-bar" data-testid="delete-selected-bar">
          <TmsButton size="sm" variant="destructive" data-testid="delete-selected" onClick={() => setDeleteTargets(selectedRows.map((r) => ({ id: r.id, number: r.number })))}>
            <Trash2 size={14} aria-hidden="true" /> Delete selected ({selectedIds.length})
          </TmsButton>
        </div>
      )}
      {readyRows.length > 0 && (
        <div className="tms-dense-bar" data-testid="push-all-ready-bar">
          <TmsButton size="sm" data-testid="push-all-ready" disabled={barRunning} onClick={() => void runPushAllReady()}>
            Push all ready ({readyRows.length}) to Load Review
          </TmsButton>
          <span className="text-xs">Sent {MAX_REVIEW_BATCH} at a time.</span>
        </div>
      )}
      <BatchActionBar
        actionLabel="Push to Load Review"
        selectedCount={selectedIds.length}
        running={barRunning}
        refusal={capRefusal}
        outcomes={barOutcomes}
        onRun={() => void runPush()}
        onClear={() => { setSelectedIds([]); setCapRefusal(null); setBarOutcomes(undefined) }}
      />

      <div className="tms-dense-body">
        {mapVisible ? (
          <BoardMapView
            rows={shownRows}
            apiKey={MAPS_KEY}
            mapId={MAPS_MAP_ID}
            onOpenShipment={(id) => { openShipmentFromRow(id); navigate(shipmentEditorPath(id)) }}
          />
        ) : (
          <DenseGrid<ShipmentRow>
            uppercase
            aria-label="Shipments"
            recentKey={`tms:shipments:recent:${email}`}
            resetKey={`${query}|${flags.size}|${JSON.stringify(filters)}|${JSON.stringify(prefs.sort)}`}
            initialScrollTop={saved.scrollTop}
            onScrollTop={onGridScroll}
            rowAttrs={(r): Record<string, string> => (r.id === lastOpenedId ? { 'data-last-opened': 'true' } : {})}
            columns={gridColumns}
            rows={shownRows}
            fitRows={fitRows}
            rowKey={(r) => r.id}
            renderCell={renderCellWithActions}
            density={prefs.density}
            userWidths={layout.widths}
            stickyCount={Math.max(1, frozenKeys.length)}
            sort={prefs.sort}
            onSort={(key) => prefs.setSort(nextSort(prefs.sort, key))}
            filters={filters}
            onFilterChange={setColumnFilter}
            onReorder={layoutDraft ? (from, to) => setLayoutDraft((d) => {
              if (!d) return d
              const columns = reorderKeys(d.columns, from, to)
              return { ...d, columns, pinned: d.pinned.filter((k) => columns.includes(k)) }
            }) : undefined}
            onResize={layoutDraft ? (key, width) => setLayoutDraft((d) => (d ? { ...d, widths: { ...d.widths, [key]: width } } : d)) : undefined}
            selectable
            selectedIds={selectedSet}
            toneOf={boardRowTone}
            onToggle={toggleRow}
            onToggleAll={() => {
              const next = selectAllUpToCap(selectedIds, shownRows.map((r) => r.id))
              setSelectedIds(next.ids)
              setCapRefusal(next.refusal)
            }}
            empty="No shipments match."
            cardLayout={{ title: 'proNumber', party: 'customerName', amount: 'customerTotalRate', pills: ['status', 'invoiceStatus'], detailCount: 5 }}
          />
        )}
      </div>

      <BoardFooterBar
        shown={shownRows.length}
        total={filteredRows.length}
        secondsToRefresh={secondsToRefresh}
        autoRefresh={autoRefresh}
        onToggleAutoRefresh={() => setAutoRefresh((a) => !a)}
        pageSize={PAGE_SIZE_INCREMENT}
        onNextPage={() => setPageSize((s) => normalizePageSize(s + PAGE_SIZE_INCREMENT))}
        onRefresh={handleRefresh}
        onExportCsv={exportCsv}
        onShowMap={() => setMapVisible((m) => !m)}
        onIconKey={() => setIconKeyOpen(true)}
        onNewTab={() => window.open(window.location.href, '_blank')}
        onBatchTask={() => setBatchOpen(true)}
        onSplitScreen={onSplit}
        mapVisible={mapVisible}
        selectedCount={selectedIds.length}
      />

      <IconKeyDialog
        open={iconKeyOpen}
        onOpenChange={setIconKeyOpen}
        tones={toneRows()}
        exceptions={exceptionsForKey}
      />

      <BatchTaskDialog<ShipmentRow>
        open={batchOpen}
        onOpenChange={(open) => { setBatchOpen(open); if (!open) setBatchResults(undefined) }}
        selectedRows={selectedRows}
        rowLabel={(r) => r.number}
        rowKey={(r) => r.id}
        actions={batchActions}
        selectedAction={batchAction}
        onSelectAction={setBatchAction}
        onRun={runBatch}
        running={batchRunning}
        results={batchResults}
      />

      {layoutDraft && (
        <ColumnsDialog
          catalog={draftKind === 'team' ? SHIPMENT_GRID_COLUMNS : SHIPMENT_GRID_COLUMNS.filter((c) => allowedKeys.includes(c.key))}
          title={`Columns for ${listLabel(list)}`}
          open={columnsOpen}
          onOpenChange={setColumnsOpen}
          columns={layoutDraft.columns}
          widths={layoutDraft.widths}
          pinned={layoutDraft.pinned}
          onApply={(next) => {
            setLayoutDraft({ columns: next.columns, widths: next.widths, pinned: next.pinned })
            toast.success(
              draftKind === 'team'
                ? `Applied: ${next.columns.length} columns, ${next.pinned.length} frozen. Click Save as team default to keep it for everyone.`
                : `Applied: ${next.columns.length} columns, ${next.pinned.length} frozen. Click Save my layout to keep it.`,
            )
          }}
        />
      )}

      {deleteTargets && (
        <DeleteShipmentsDialog
          shipments={deleteTargets}
          onClose={() => setDeleteTargets(null)}
          onDeleted={() => { setSelectedIds([]); setCapRefusal(null); void handleRefresh() }}
        />
      )}

      {dialogShipment && dialogKind === 'unvoid' && (
        <UnvoidShipmentDialog
          shipment={dialogShipment}
          open
          onOpenChange={(open) => { if (!open) setDialogShipment(null) }}
          onUnvoided={async () => { setDialogShipment(null); void useAppStore.getState().refreshCalendarData(); await handleRefresh() }}
        />
      )}

      {dialogShipment && dialogKind === 'cover' && (
        <CoverCarrierDialog
          shipmentId={dialogShipment.id}
          shipmentNumber={dialogShipment.number}
          onClose={() => setDialogShipment(null)}
          onCovered={() => { void handleRefresh() }}
        />
      )}

      {dialogShipment && dialogKind === 'detention' && (
        <DetentionDialog
          target={{ ...dialogShipment, defaultStop: detentionStopGuess(dialogShipment) }}
          onClose={() => setDialogShipment(null)}
          onSaved={() => { void handleRefresh() }}
        />
      )}

      {dialogShipment && dialogKind === 'toVoid' && (
        <ToVoidDialog
          target={dialogShipment}
          onClose={() => setDialogShipment(null)}
          onSaved={() => { void handleRefresh() }}
          onVoided={() => { void handleRefresh() }}
        />
      )}

      {dialogShipment && dialogKind === 'tonu' && (
        <TonuDialog
          target={dialogShipment}
          onClose={() => setDialogShipment(null)}
          onSaved={() => { void handleRefresh() }}
        />
      )}

      {dialogShipment && dialogKind === 'repoint' && (
        <RepointCustomerDialog
          shipment={dialogShipment}
          customers={customers}
          open
          onOpenChange={(open) => { if (!open) setDialogShipment(null) }}
          onRepointed={async () => { setDialogShipment(null); await handleRefresh() }}
        />
      )}
    </div>
  )
}
