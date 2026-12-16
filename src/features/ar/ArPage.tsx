/**
 * The receivable half of `/tms/invoicing` (spec §3.6, §6.6; `TMS_DESIGN` §4.12).
 *
 * The queue holds only shipments released to billing from Load Review, and follows each one
 * to paid in three statuses: Ready to invoice, Invoiced, Paid (`arQueue.ts` decides which).
 * Paperwork chasing lives in Load Review, not here. Aging is the ledger view after the queue; payments,
 * credits and debits have their own page, Accounting → Payments Received. Every number is integer cents formatted once, by `formatCents`.
 *
 * On dev, SES is denied: an invoice e-mail comes back NOT_SENT with the refusal and a
 * signed download. The page reports exactly that and never claims a send that did not
 * happen — a false "sent" here is a customer who never got their bill.
 */
import { InvoiceEditDrawer } from './components/InvoiceEditDrawer'
import { ChangeInvoiceCustomerDialog } from './components/ChangeInvoiceCustomerDialog'
import { NOT_IN_OTR_QUEUE, billsThroughOtr, invoiceErrorText, isQueueOnlyRow, ordersNeedingInvoice, unsentLabel } from './autoInvoice'
import { isFactoredLoad } from '@/lib/factorBilling'
import { ArSummaryStrip } from './ArSummaryStrip'
import { readyQueueRows, receivablesSummary, useArSummaryModel } from './useArSummaryModel'
import { tabFromUrl } from '@/features/finance/accountingLinks'
import { divisionKeyOf } from './arSummary'
import { arCompactItems, arTabs, paidInMonthOf } from './arTabs'
import { paidTabRedirect, paymentsReceivedPath } from '@/features/payments/links'
import { ageInvoices } from '@/lib/arAging'
import { OwedFilterBar } from './components/OwedFilterBar'
import { OwedSummary } from './components/OwedSummary'
import {
  divisionMatches, inDueBucket, owedFilterActive, owedFilterCount, owedSelectionLabel, partyOptions,
  readOwedFilter, summarizeOwed, writeOwedFilter, type OwedFilter, type OwedOption,
} from './owedFilters'
import { SendReviewCarousel } from './components/SendReviewCarousel'
import { EditInvoiceRateDialog } from './components/EditInvoiceRateDialog'
import { rateEditBlock } from './invoiceRateEdit'
import { AgingStatementDialog } from './components/AgingStatementDialog'
import { BulkAgingStatementDialog, type BulkStatementCustomer } from './components/BulkAgingStatementDialog'
import { PastDueReminderDialog, type PastDueGroup } from './components/PastDueReminderDialog'
import { isPastDueReminderEligible } from '@/lib/pastDueReminder'
import { allApEmails } from '@/lib/billingMethod'
import { useAuthUser } from '@/hooks/useAuth'
import { isOwnerOrAdmin } from '@/lib/accountingAccess'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { Download, FileBarChart, Landmark, Mail } from 'lucide-react'
import { toast } from 'sonner'
import { BillingGapsPanel } from './components/BillingGapsPanel'
import { Eye, FileText, RefreshCw } from 'lucide-react'
import {
  TmsBadge, TmsButton, TmsCard, TmsDialog, TmsHeadBand, TmsSelect, TmsSummaryChips, TmsTabStrip, TmsTabs,
  type TmsTabGroup,
} from '@/features/tms/kit'
import { ArDenseTable, type ArColumn, type ArGrid } from './components/ArDenseTable'
import { SelectAllBox } from './components/SelectAllBox'
import { useShipments, type ShipmentListRow } from '@/hooks/useShipments'
import { readyFactsOf } from './readyFacts'
import { exportOutstandingReceivables } from '@/lib/opsExports'
import { useDirectory } from '@/hooks/useDirectory'
import { EditCustomerBillingDialog } from '@/features/shipments/form/EditCustomerBillingDialog'
import { ChangeInvoiceMethodDialog } from './components/ChangeInvoiceMethodDialog'
import { canChangeMethod, INVOICE_METHOD_SYNCED_EVENT, isMethodPinned, methodForLoad } from '@/lib/invoiceMethod'
import {
  batchGenerateInvoices, getTmsSettings, graphqlErrorText, markInvoiced, setOtrOffset, setInvoiceHold, voidInvoice,
} from '@/lib/apiClient'
import { NeedsReviewList } from '@/features/finance/NeedsReview'
import { openReviewCount, useNeedsReview } from '@/features/finance/useNeedsReview'
import {
  AR_AGING_BUCKETS, AR_AGING_BUCKET_LABEL, agingCsv,
  type AgingSummary,
} from '@/lib/arAging'
import { chicagoDateStr } from '@/lib/date'
import { saveBlob } from '@/lib/download'
import { formatCents } from '@/lib/invoiceBuild'
import { otrStatusLabel } from '@/lib/otrInvoiceStatus'
import { otrRejection } from '@/lib/otrRejection'
import {
  BATCH_GENERATE_LIMIT,
  agingChipFor, formatDay, lastThreeMonths, monthLabel,
} from './arViews'
import {
  AR_BILLED_BY_LABEL, AR_GROUP_BY_LABEL, AR_QUEUE_STATUS_LABEL, arStatusText, billedByMatches, buildPaidRows, groupKeyOf, groupTotals,
  orderByGroup, type ArBilledBy, type ArGroupBy, type ArQueueRow, type ArQueueStatus,
} from './arQueue'
import { CreditMemoDialog } from './components/CreditMemoDialog'
import { ReasonDialog } from './components/ReasonDialog'
import { InvoiceHoldDialog } from './components/InvoiceHoldDialog'
import { parseInvoiceHold, invoiceHoldTooltip, type InvoiceHold, type InvoiceHoldInput } from '@/lib/invoiceHold'
import { useCustomerPaymentFacts, type CustomerPaymentFacts } from '@/hooks/useCustomerPaymentFacts'
import { PAYMENT_METHOD_LABEL, averageDaysToPay, daysToPayText, settlementOf } from '@/lib/daysToPay'
import { SendToFactorDialog } from './components/SendToFactorDialog'
import { BatchFactorDialog } from './components/BatchFactorDialog'
import { BATCH_FACTOR_LIMIT } from './batchFactor'
import { useFactorReadiness, type FactorReadiness } from './useFactorReadiness'
import { useBillingGrant, BILLING_GRANT_MESSAGE } from './useBillingGrant'
import { attachmentStateText, useInvoiceAttachmentPlans } from './useInvoiceAttachmentPlans'
import { DOCS_LOCKED_MESSAGE, DOC_FIXABLE, docsLockedReason } from './arDocuments'
import { ArDocumentsDrawer } from './components/ArDocumentsDrawer'
import type { InvoiceAttachmentPlanRow } from '@/lib/invoiceDelivery'
import type { FactoringItem } from '@/types'
import { noBuyColumnText, otrNoBuyByCustomer, type OtrNoBuyByCustomer } from '@/lib/otrNoBuy'
import { AccountingReportsDialog } from '@/features/finance/AccountingReportsDialog'
import type { AccountingReportKind } from '@/features/finance/accountingReports'
import { useDeliveredNotReady } from './useDeliveredNotReady'
import { buildAgingReport, type AgingReport } from './agingReport'
import { AgingReportTable } from './components/AgingReportTable'
import { customerRefOf } from '@/lib/customerRef'
import { ArInvoicedCard, ArReadyCard, ProfitCheckCard, ReviewReasonCard } from '@/features/finance/AccountingCards'
import { arInvoicedStats, arReadyStats, reviewReasonCounts } from '@/features/finance/accountingStats'
import type { CustomerRecord, InvoiceRecord, ShipmentRecord } from '@/types/tms'
import { SquareSendDialog } from '@/features/car-shipping/SquareSendDialog'
import { useCarShipping } from '@/features/car-shipping/useCarShipping'
import { useShipmentActions } from '@/features/car-shipping/useShipmentActions'
import { squareCardState, type CarShippingData } from '@/lib/squareInvoicing'

/** Which dialog is open, and the one thing it is open about. Mount is the `open` flag. */
type ArDialog =
  | { kind: 'edit'; invoice: InvoiceRecord }
  | { kind: 'review'; invoices: InvoiceRecord[] }
  | { kind: 'statement'; customerId: string; customerName: string }
  | { kind: 'statementPreview'; customerId: string; customerName: string }
  | { kind: 'bulkStatement'; customers: BulkStatementCustomer[] }
  | { kind: 'pastDue'; groups: PastDueGroup[] }
  | { kind: 'otrOffset'; invoiceIds: string[]; clear: boolean }
  | { kind: 'markInvoiced'; orderIds: string[] }
  | { kind: 'squareSend'; row: ArQueueRow }
  | { kind: 'credit'; customerId: string; customerName: string }
  | { kind: 'factor'; invoiceId: string }
  | { kind: 'batchFactor'; rows: ArQueueRow[] }
  | { kind: 'void'; invoice: InvoiceRecord }
  | { kind: 'changeCustomer'; invoice: InvoiceRecord }
  | { kind: 'changeMethod'; invoice: InvoiceRecord }
  | { kind: 'editAmount'; invoice: InvoiceRecord }
  | { kind: 'hold'; rows: ArQueueRow[] }
  | { kind: 'why'; pro: string; reason: string; customerId?: string | null; shipmentId?: string | null; row?: ArQueueRow }
  | { kind: 'docs'; row: ArQueueRow }
  | { kind: 'editCustomer'; customerId: string }

/** One shipment the batch would not bill, and exactly what the release gate said. */
interface BatchRefusal {
  orderId: string
  shipmentNumber: string
  reasons: string[]
}

/**
 * One view's half of the page: the head actions, the banner above the table and the grid
 * itself. Columns, rows and `rowKey` are built together by the view that owns them, so the
 * row type is erased here and the page renders them all.
 */
interface ListView {
  actions?: ReactNode
  banner?: ReactNode
  grid: ArGrid<never>
  /** A view that draws its own body (the Aging report) instead of the dense grid. */
  body?: ReactNode
}

function view<T>(config: Omit<ListView, 'grid'> & { grid: ArGrid<T> }): ListView {
  return config as unknown as ListView
}

/**
 * Two queue statuses, then the two ledger views. There is no Paid tab (Ryne 2026-11-16): what was paid
 * lives on Accounting → Payments Received, and an old `?tab=paid` link goes there.
 */
export type ArPageTab = 'ready' | 'invoiced' | 'aging' | 'review'

const AR_PAGE_TABS: readonly ArPageTab[] = ['ready', 'invoiced', 'aging', 'review']

const QUEUE_TAB_STATUS: Record<'ready' | 'invoiced', ArQueueStatus> = {
  ready: 'READY',
  invoiced: 'INVOICED',
}


/** Blocked-row reasons that live on the customer: the Why dialog offers the billing / MC editor for these. */
const CUSTOMER_FIXABLE = /billing method|payment method|\bMC\b|AP e-?mail/i
const BILLING_LABEL: Record<string, string> = { FACTOR: 'Factor (OTR)', MANUAL: 'Manual invoice' }

/** "3 loads are in Ready to Invoice for this customer." — what the change touches right now. */
function readyLoadsText(rows: readonly ArQueueRow[], customerId: string): string {
  const n = rows.filter((row) => row.customerId === customerId).length
  return n === 0 ? '' : `${n} load${n === 1 ? ' is' : 's are'} in Ready to Invoice for this customer.`
}

const GROUP_BY_KEY = 'tms:ar:groupBy'
const BILLED_BY_KEY = 'tms:ar:billedBy'

function readBilledBy(): ArBilledBy {
  try {
    const v = localStorage.getItem(BILLED_BY_KEY)
    return v === 'factored' || v === 'all' ? v : 'manual'
  } catch {
    return 'manual'
  }
}

function readGroupBy(): ArGroupBy {
  try {
    const v = localStorage.getItem(GROUP_BY_KEY)
    return v === 'division' || v === 'customer' || v === 'rep' ? v : 'none'
  } catch {
    return 'none'
  }
}

export function ArPage({ viewTabs }: { viewTabs?: TmsTabGroup } = {}) {
  // One clock for the whole page: the chips, the buckets and the CSV all answer as of the
  // same day, so a row cannot read "Current" next to a 1–30 column it was counted in.
  const [asOf] = useState(() => chicagoDateStr(new Date()))

  // `?tab=` opens a status tab directly (the Operations Dashboard's Accounting cards link here).
  const [tab, setTab] = useState<ArPageTab>(() => tabFromUrl(AR_PAGE_TABS, 'ready'))
  const needsReview = useNeedsReview()
  const [dialog, setDialog] = useState<ArDialog | null>(null)
  /** Invoices whose amount was changed this session, so the review-and-send batch can mark them 'Edited' (Ryne 2026-11-18). */
  const [editedIds, setEditedIds] = useState<ReadonlySet<string>>(() => new Set())
  const markEdited = (invoiceId: string) => setEditedIds((prev) => new Set(prev).add(invoiceId))
  const [reportsOpen, setReportsOpen] = useState<AccountingReportKind | 'menu' | null>(null)
  const [busy, setBusy] = useState(false)
  // Invoice holds set or released this session, ahead of the next shipment read (Ryne 2026-12-08).
  const [holdOverrides, setHoldOverrides] = useState<Map<string, InvoiceHold | null>>(new Map())
  const canRelease = useBillingGrant()
  const authUser = useAuthUser()
  // Voiding is an admin act (owner or ADMIN); Invoicing access alone does not include it.
  const canVoid = isOwnerOrAdmin(authUser?.groups, authUser?.email)
  const [groupBy, setGroupByState] = useState<ArGroupBy>(readGroupBy)
  // Manually invoiced (the default) vs factored through OTR; the OTR queue itself is the Factored view.
  const [billedBy, setBilledByState] = useState<ArBilledBy>(readBilledBy)
  const setBilledBy = (next: ArBilledBy) => {
    setBilledByState(next)
    setSelected([])
    try { localStorage.setItem(BILLED_BY_KEY, next) } catch { /* per-viewer convenience only */ }
  }
  const setGroupBy = (next: ArGroupBy) => {
    setGroupByState(next)
    try { localStorage.setItem(GROUP_BY_KEY, next) } catch { /* per-viewer convenience only */ }
  }

  const { customers, refresh: refreshDirectory } = useDirectory({ locations: false })
  const [selected, setSelected] = useState<string[]>([])
  /** The Late card: show the late invoices, most days past due first. */
  const [sortRequest, setSortRequest] = useState<{ key: string; dir: 'asc' | 'desc'; nonce: number } | null>(null)
  // Customer / rev division / due filters live in the URL (`?customer=…&div=…&due=…`) so a
  // filtered view can be shared; the division card writes the same state.
  const [searchParams, setSearchParams] = useSearchParams()
  const owed = useMemo(() => readOwedFilter(searchParams, 'customer'), [searchParams])
  const setOwed = useCallback((next: OwedFilter) => {
    setSelected([])
    setSearchParams((prev) => writeOwedFilter(prev, next, 'customer'), { replace: true })
  }, [setSearchParams, setSelected])
  /** Customers ticked on the Aging tab for a bulk statement send. */
  const [statementSelected, setStatementSelected] = useState<string[]>([])
  /** What the last batch generated, so "Batch e-mail" bills exactly those invoices. */
  /** What the last batch refused, with the release gate's own sentences. */
  const [refusals, setRefusals] = useState<BatchRefusal[]>([])
  // Batch Factor: the factor's name for the confirmation, and a counter that re-asks readiness after a run.
  const [factorName, setFactorName] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    getTmsSettings()
      .then((st) => { if (alive) setFactorName(st?.factorRemitTo?.name?.trim() || null) })
      .catch(() => { /* the confirmation says none is set up */ })
    return () => { alive = false }
  }, [])
  const [factorVersion, setFactorVersion] = useState(0)

  const months = useMemo(() => lastThreeMonths(asOf), [asOf])
  const [month, setMonth] = useState(() => months[0])

  // The reads, the drafts split and the summary are shared with the Operations Dashboard's Accounting cards.
  const {
    unbilled, invoiced, open, factoringItems, refreshFactoring, paidInvoices, loadMonth,
    recentPaid, recentLoaded, loadRecent, factorByItemId, lookups, split, sentOpen, summarize, summaryAll,
  } = useArSummaryModel(asOf, month)
  // Paid = settled in the chosen month by paid date: the same rule as "Collected this month", from the same read.
  const paidInMonth = useMemo(() => paidInMonthOf(recentPaid, month), [recentPaid, month])

  const queue: Record<ArQueueStatus, ArQueueRow[]> = useMemo(() => {
    // `byBilled` is false for Ready to invoice: a factored draft is waiting on its Factor click whichever way the
    // Billed view is set, so the Billed filter must not hide it (Ryne 2026-11-17, 14902 / 14868 / 14916).
    const keepAll = (rows: ArQueueRow[], due: boolean, byBilled = true) => rows.filter((row) => (!byBilled || billedByMatches(row, billedBy))
      && (owed.parties.length === 0 || owed.parties.includes(row.customerId ?? ''))
      && divisionMatches(divisionKeyOf(lookups.shipmentsById.get(row.shipmentId) ?? { revDivision: row.revDivision }), owed.divisions)
      && (!due || inDueBucket(row.dueAt, asOf, owed.due)))
    const keep = (rows: ArQueueRow[]) => keepAll(rows, true)
    const keepReady = (rows: ArQueueRow[]) => keepAll(rows, true, false)
    return {
      // The loads the To factor tab held: queue rows not yet at OTR. Always listed, whatever the billed-by view.
      READY: readyQueueRows({
        unbilledRows: unbilled.rows, drafts: split.drafts, monthInvoices: paidInvoices, openInvoices: open.invoices, factoringItems, lookups,
      }, keepReady),
      INVOICED: keep(split.invoiced),
      // Paid rows owe nothing, so the due bucket does not narrow them.
      PAID: keepAll(buildPaidRows(paidInMonth, lookups), false),
    }
  }, [unbilled.rows, open.invoices, paidInvoices, paidInMonth, split, lookups, billedBy, factoringItems, owed, asOf])

  // Needs review's PRO opens the shipment's live (not void) invoice, newest first, when it has one.
  const liveInvoiceByShipment = useMemo(() => {
    const out = new Map<string, InvoiceRecord>()
    const live = [...open.invoices, ...paidInvoices].filter((inv) => inv.status !== 'VOID')
      .sort((a, b) => String(b.issuedAt ?? '').localeCompare(String(a.issuedAt ?? '')))
    for (const inv of live) if (!out.has(inv.shipmentId)) out.set(inv.shipmentId, inv)
    return out
  }, [open.invoices, paidInvoices])

  // Paid date / ACH-check / ref # and days to pay, read for the customers on the Invoiced and Paid tabs.
  const [paymentsVersion, setPaymentsVersion] = useState(0)
  const factCustomerIds = useMemo(() => {
    if (tab === 'invoiced' && (groupBy === 'customer' || owed.parties.length > 0)) return queue.INVOICED.map((r) => r.customerId ?? '')
    // The Aging report shows each customer's average days to pay.
    if (tab === 'aging') return open.invoices.map((inv) => inv.customerId)
    return []
  }, [tab, queue, groupBy, owed.parties.length, open.invoices])
  const paymentFacts = useCustomerPaymentFacts(factCustomerIds, paymentsVersion)

  // Ready to invoice reads each shipment's board row for its reference, lane, carrier and carrier pay (internal only).
  const readyShipmentIds = useMemo(
    () => (tab === 'ready' ? [...new Set(queue.READY.map((row) => row.shipmentId))] : []),
    [tab, queue],
  )
  const readyBoard = useShipments({ kind: 'ids', ids: readyShipmentIds })
  const boardById = useMemo(() => new Map(readyBoard.shipments.map((row) => [row.id, row])), [readyBoard.shipments])

  // What each Ready / Invoiced invoice's e-mail carries (invoice PDF, POD, rate con), for the columns.
  const planIds = useMemo(
    () => (tab === 'ready' || tab === 'invoiced' ? queue[tab === 'ready' ? 'READY' : 'INVOICED'] : [])
      .map((row) => row.invoiceId).filter((id): id is string => !!id),
    [tab, queue],
  )
  const { plans: attachmentPlans, refresh: refreshPlans } = useInvoiceAttachmentPlans(planIds)

  // The customer filter narrows every figure; the division filter narrows the totals card while the
  // division card keeps showing each division's share (of the selected customers) to pick from.
  const byParty = useCallback((inv: InvoiceRecord) => owed.parties.length === 0 || owed.parties.includes(inv.customerId),
    [owed.parties])
  const byDivision = useCallback((inv: InvoiceRecord) => divisionMatches(divisionKeyOf(lookups.shipmentsById.get(inv.shipmentId)), owed.divisions),
    [owed.divisions, lookups])
  const partyOpen = useMemo(() => sentOpen.filter(byParty), [sentOpen, byParty])
  const filteredOpen = useMemo(() => partyOpen.filter(byDivision), [partyOpen, byDivision])
  const summary = useMemo(() => receivablesSummary(summarize, {
    owned: filteredOpen,
    party: partyOpen,
    paid: recentPaid.filter((inv) => byParty(inv) && byDivision(inv)),
  }), [summarize, filteredOpen, partyOpen, recentPaid, byParty, byDivision])
  const owedSummary = useMemo(() => summarizeOwed(filteredOpen, asOf), [filteredOpen, asOf])
  // Aging re-ages only the selected customers' / divisions' invoices.
  // Aging ages the same invoices the Open AR card counts (sent, any billing), narrowed by customer / division.
  const aging = useMemo(() => ageInvoices(filteredOpen, new Date().toISOString(), { fromInvoiceDate: true }), [filteredOpen])
  const customerOptions: OwedOption[] = useMemo(() => partyOptions([
    ...open.invoices.map((inv) => ({ id: inv.customerId, name: inv.customerName })),
    ...unbilled.rows.map((row) => ({ id: row.customerId, name: row.customerName })),
    ...paidInvoices.map((inv) => ({ id: inv.customerId, name: inv.customerName })),
  ]), [open.invoices, unbilled.rows, paidInvoices])
  const divisionOptions: OwedOption[] = useMemo(() => {
    const out: OwedOption[] = []
    const seen = new Set<string>()
    for (const slice of [...summaryAll.byDivision].sort((a, b) => a.divisionLabel.localeCompare(b.divisionLabel) || (a.subLabel ?? '').localeCompare(b.subLabel ?? ''))) {
      if (!seen.has(slice.division)) { seen.add(slice.division); out.push({ key: slice.division, label: slice.divisionLabel }) }
      if (slice.key.includes('/')) out.push({ key: slice.key, label: slice.subLabel ?? slice.label, sub: true })
    }
    return out
  }, [summaryAll.byDivision])
  const customerLabel = (id: string) => customerOptions.find((o) => o.key === id)?.label ?? id
  const divisionLabel = (key: string) => divisionOptions.find((o) => o.key === key)?.label ?? key


  const refreshAll = () => {
    setPaymentsVersion((v) => v + 1)
    return Promise.all([unbilled.refresh(), invoiced.refresh(), open.refresh(), loadMonth(), loadRecent(), refreshFactoring()])
      .then(() => undefined)
  }

  const closeAndRefresh = () => {
    setDialog(null)
    void refreshAll()
  }

  /** The hold on a row's shipment: this session's change first, else what the shipment read carried. */
  const holdOf = (row: ArQueueRow): InvoiceHold | null =>
    holdOverrides.has(row.shipmentId) ? holdOverrides.get(row.shipmentId) ?? null : parseInvoiceHold(lookups.shipmentsById.get(row.shipmentId)?.invoiceHold)
  const applyHold = (targets: ArQueueRow[], hold: InvoiceHoldInput | null) => {
    setBusy(true)
    void (async () => {
      let done = 0
      for (const row of targets) {
        try {
          const r = await setInvoiceHold({ shipmentId: row.shipmentId, hold })
          setHoldOverrides((prev) => new Map(prev).set(row.shipmentId, parseInvoiceHold(r.invoiceHold)))
          // A held row cannot stay picked.
          if (hold) setSelected((prev) => prev.filter((id) => id !== row.orderId))
          done += 1
        } catch (e: unknown) {
          toast.error(`${row.shipmentNumber ?? 'Shipment'}: ${graphqlErrorText(e) || 'Could not change the hold'}`)
        }
      }
      if (done > 0) toast.success(hold ? `${done} shipment${done === 1 ? '' : 's'} on hold` : `${done} hold${done === 1 ? '' : 's'} removed`)
      setDialog(null)
      setBusy(false)
    })()
  }

  // A POD or rate confirmation was replaced, deleted or uploaded: the chips, the "Why?" reasons and the Factor button re-read.
  const docsChanged = async () => {
    refreshPlans()
    setFactorVersion((v) => v + 1)
    await refreshAll()
  }

  // A customer's billing method changed elsewhere (profile, rail, quick edit) and its unsent drafts followed: re-read.
  const refreshAllRef = useRef(refreshAll)
  useEffect(() => { refreshAllRef.current = refreshAll })
  useEffect(() => {
    const onSynced = (event: Event) => {
      const detail = (event as CustomEvent<{ customerName?: string; changed?: unknown[] }>).detail
      const n = detail?.changed?.length ?? 0
      if (n > 0) toast.success(`${n} unsent invoice${n === 1 ? '' : 's'} for ${detail?.customerName ?? 'the customer'} now follow its new billing method`)
      setFactorVersion((v) => v + 1)
      void refreshAllRef.current()
    }
    window.addEventListener(INVOICE_METHOD_SYNCED_EVENT, onSynced)
    return () => window.removeEventListener(INVOICE_METHOD_SYNCED_EVENT, onSynced)
  }, [])

  const factorReadiness = useFactorReadiness(queue.READY, tab === 'ready', factorVersion)
  const deliveredNotReady = useDeliveredNotReady(tab === 'ready')
  const navigate = useNavigate()
  // The Paid tab is gone: an old `?tab=paid` link lands on Payments Received instead.
  useEffect(() => {
    const to = paidTabRedirect(window.location.search)
    if (to) navigate(to, { replace: true })
  }, [navigate])

  const runBatchGenerate = () => {
    setBusy(true)
    const byOrder = new Map(unbilled.rows.map((r) => [r.orderId, r]))
    // Queue rows (the folded-in To factor loads) have no order to generate; Factor sends them.
    batchGenerateInvoices({ orderIds: selected.filter((id) => !id.startsWith('factor:')) })
      .then(({ results }) => {
        const made = results.flatMap((r) => (r.invoiceId ? [r.invoiceId] : []))
        const failed = results.filter((r) => r.error)
        // What was just generated stays ticked, so "Send N invoices" reviews exactly that batch next.
        setSelected(results.flatMap((r) => (r.invoiceId ? [r.orderId] : [])))
        // The gate's own sentences, row by row — a toast per refusal scrolls away before
        // anybody can act on eleven of them.
        setRefusals(failed.map((f) => ({
          orderId: f.orderId,
          shipmentNumber: byOrder.get(f.orderId)?.shipmentNumber ?? f.orderId,
          reasons: f.releaseGate && !f.releaseGate.ok
            ? f.releaseGate.missing.map((m) => m.message)
            : [f.error ?? 'Refused'],
        })))
        if (made.length > 0) toast.success(`${made.length} invoice${made.length === 1 ? '' : 's'} generated`)
        if (failed.length > 0) {
          toast.error(`${failed.length} shipment${failed.length === 1 ? '' : 's'} refused — the reasons are listed above the table`)
        }
        return refreshAll()
      })
      .catch((e: unknown) => toast.error(graphqlErrorText(e) || 'Batch generate failed'))
      .finally(() => setBusy(false))
  }

  // Ready to invoice has no Generate button (Ryne 2026-11-14): a released load's missing invoice is made here,
  // once per order per visit, and never sent. A refusal stays on its row with Retry.
  const autoAttempted = useRef<Set<string>>(new Set())
  const [autoErrors, setAutoErrors] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [autoRunning, setAutoRunning] = useState<ReadonlySet<string>>(() => new Set())
  const refreshRef = useRef(refreshAll)
  useEffect(() => { refreshRef.current = refreshAll })
  const generateMissing = useCallback((orderIds: string[]) => {
    if (orderIds.length === 0) return
    for (const id of orderIds) autoAttempted.current.add(id)
    const chunks: string[][] = []
    for (let i = 0; i < orderIds.length; i += BATCH_GENERATE_LIMIT) chunks.push(orderIds.slice(i, i + BATCH_GENERATE_LIMIT))
    void chunks.reduce<Promise<void>>((done, chunk) => done.then(() => batchGenerateInvoices({ orderIds: chunk }))
      .then((answer) => {
        setAutoErrors((prev) => {
          const next = new Map(prev)
          for (const r of answer?.results ?? []) {
            if (r.invoiceId) next.delete(r.orderId)
            else next.set(r.orderId, r.releaseGate && !r.releaseGate.ok ? r.releaseGate.missing.map((m) => m.message).join(' ') : invoiceErrorText(r.error ?? 'Refused'))
          }
          return next
        })
      })
      .catch((e: unknown) => {
        const message = invoiceErrorText(graphqlErrorText(e) || 'The invoice could not be made')
        setAutoErrors((prev) => new Map([...prev, ...chunk.map((id) => [id, message] as const)]))
      }), Promise.resolve().then(() => setAutoRunning((prev) => new Set([...prev, ...orderIds]))))
      .then(() => refreshRef.current())
      .catch(() => undefined)
      .finally(() => setAutoRunning((prev) => new Set([...prev].filter((id) => !orderIds.includes(id)))))
  }, [])
  // Auto shippers are invoiced through Square (Send Square invoice on the row), never from the standard template: they are left
  // out of the automatic invoice run, and the run waits until the details are read so it never tries one first.
  const [squareVersion, setSquareVersion] = useState(0)
  const { byShipment: squareByShipment, loaded: squareLoaded } = useCarShipping(readyShipmentIds, squareVersion)
  const refreshAfterSquare = useCallback(async () => { setSquareVersion((v) => v + 1); await refreshRef.current() }, [])
  const squareActions = useShipmentActions(refreshAfterSquare)
  useEffect(() => {
    if (tab === 'ready' && canRelease && squareLoaded) {
      generateMissing(ordersNeedingInvoice(queue.READY.filter((row) => !squareByShipment.has(row.shipmentId)), autoAttempted.current))
    }
  }, [tab, canRelease, queue.READY, generateMissing, squareLoaded, squareByShipment])
  const retryInvoice = useCallback((orderId: string) => {
    setAutoErrors((prev) => { const next = new Map(prev); next.delete(orderId); return next })
    generateMissing([orderId])
  }, [generateMissing])



  const runVoid = (invoice: InvoiceRecord, reason: string) => {
    setBusy(true)
    voidInvoice({ invoiceId: invoice.id, reason })
      .then(() => {
        toast.success(`Invoice ${invoice.number} voided`)
        closeAndRefresh()
      })
      .catch((e: unknown) => toast.error(graphqlErrorText(e) || 'Could not void the invoice'))
      .finally(() => setBusy(false))
  }

  const downloadAgingCsv = () => {
    saveBlob(new Blob([agingCsv(aging.byCustomer, (id) => customerById.get(id)?.agingStatementSentAt ?? null)], { type: 'text/csv' }), `ar-aging-${asOf}.csv`)
  }

  const queueTotal = (status: ArQueueStatus) => formatCents(queue[status].reduce((sum, r) => sum + (status === 'INVOICED' ? r.balanceCents : r.amountCents), 0))
  const tabs = arTabs({
    billedBy,
    ready: { count: queue.READY.length, total: queueTotal('READY') },
    invoiced: { count: queue.INVOICED.length, total: queueTotal('INVOICED') },
    aging: { count: filteredOpen.length, total: formatCents(aging.totalCents) },
    review: openReviewCount(needsReview.rows, needsReview.questions, 'AR'),
  })

  const error = unbilled.error ?? invoiced.error ?? open.error
  const errorBanner = error
    ? <p style={{ color: 'var(--tms-badge-red)' }} className="text-sm">{error}</p>
    : null

  const customerById = new Map(customers.map((c) => [c.id, c]))
  const noBuy = useMemo(() => otrNoBuyByCustomer(factoringItems), [factoringItems])
  // The Aging report: same invoices as Open AR, aged from the invoice date like the statement.
  const lastPaidByCustomer = new Map<string, string>()
  for (const inv of [...recentPaid, ...filteredOpen]) {
    const at = inv.paidAt?.slice(0, 10)
    if (at && at > (lastPaidByCustomer.get(inv.customerId) ?? '')) lastPaidByCustomer.set(inv.customerId, at)
  }
  const agingReport: AgingReport = buildAgingReport(filteredOpen, asOf, {
    refOf: (inv) => customerRefOf(inv.references) ?? boardById.get(inv.shipmentId)?.customerReference ?? null,
    termsOf: (id) => customerById.get(id)?.paymentTermsDays ?? null,
    lastPaidOf: (id) => lastPaidByCustomer.get(id) ?? null,
    lastStatementOf: (id) => {
      const c = customerById.get(id)
      return c ? { at: c.agingStatementSentAt ?? null, to: c.agingStatementSentTo ?? null } : null
    },
    avgDaysToPayOf: (id) => paymentFacts.daysToPayByCustomer.get(id)?.averageDays ?? null,
  })
  const openInvoiceById = new Map(filteredOpen.map((inv) => [inv.id, inv]))
  // Bulk statements always preview and confirm first; nothing is mailed straight from the tick boxes.
  const runBulkStatements = () => {
    const names = new Map(aging.byCustomer.map((row) => [row.customerId, row.customerName]))
    setDialog({ kind: 'bulkStatement', customers: statementSelected.map((id) => ({ id, name: customerById.get(id)?.name ?? names.get(id) ?? id })) })
  }

  const groupControl = (
    <>
    <label className="flex items-center gap-1 text-sm">
      <span className="tms-muted">Billed</span>
      <TmsSelect aria-label="Billed" value={billedBy} onChange={(e) => setBilledBy(e.target.value as ArBilledBy)}>
        {(Object.keys(AR_BILLED_BY_LABEL) as ArBilledBy[]).map((k) => <option key={k} value={k}>{AR_BILLED_BY_LABEL[k]}</option>)}
      </TmsSelect>
    </label>
    <label className="flex items-center gap-1 text-sm">
      <span className="tms-muted">Group by</span>
      <TmsSelect aria-label="Group by" value={groupBy} onChange={(e) => setGroupBy(e.target.value as ArGroupBy)}>
        {(Object.keys(AR_GROUP_BY_LABEL) as ArGroupBy[]).map((k) => <option key={k} value={k}>{AR_GROUP_BY_LABEL[k]}</option>)}
      </TmsSelect>
    </label>
    </>
  )

  const current =
    // queueView only builds columns and handlers: onRetryInvoice (which touches refs) runs on a click, never during render.
    // eslint-disable-next-line react-hooks/refs
    tab === 'ready' || tab === 'invoiced' ? queueView({
      status: QUEUE_TAB_STATUS[tab],
      noBuy,
      rows: queue[QUEUE_TAB_STATUS[tab]],
      groupBy,
      groupControl,
      banner: (
        <>
          {errorBanner}
          {tab === 'ready' && <RefusalsCard refusals={refusals} onDismiss={() => setRefusals([])} />}
          {tab === 'ready' && (
            <p className="text-sm tms-muted" data-testid="ar-ready-note">
              Shipments moved to billing from <Link to="/tms/load-review">Load Review</Link> appear here, and so do auto shippers once they are Delivered (they skip Load Review). Paperwork and undelivered loads stay in Load Review.
            </p>
          )}
        </>
      ),
      asOf,
      busy,
      canRelease,
      selected,
      factorByItemId,
      customerById,
      attachmentPlans,
      boardById,
      shipmentsById: lookups.shipmentsById,
      months,
      month,
      paidLoading: !recentLoaded,
      onMonth: (ym: string) => setMonth(ym),
      onSelect: setSelected,
      invoiceErrors: autoErrors,
      invoicesRunning: autoRunning,
      onRetryInvoice: retryInvoice,
      onBatchGenerate: runBatchGenerate,
      onMarkInvoiced: (orderIds: string[]) => { if (orderIds.length > 0) setDialog({ kind: 'markInvoiced', orderIds }) },
      squareFor: (row: ArQueueRow) => squareByShipment.get(row.shipmentId) ?? null,
      squareBusyId: squareActions.busyId,
      onSquareAction: (kind: 'CREATE_DRAFT' | 'SEND_INVOICE', row: ArQueueRow) => {
        if (kind === 'SEND_INVOICE') setDialog({ kind: 'squareSend', row })
        else void squareActions.run('CREATE_DRAFT', row.shipmentId)
      },
      factorReadiness,
      onBatchFactor: (rows) => setDialog({ kind: 'batchFactor', rows }),
      onWhy: (row: ArQueueRow, reason: string) => setDialog({ kind: 'why', pro: String(row.shipmentNumber ?? row.orderId), reason, customerId: row.customerId, shipmentId: row.shipmentId, row }),
      onDocs: (row: ArQueueRow) => setDialog({ kind: 'docs', row }),
      onEditCustomer: (customerId: string) => setDialog({ kind: 'editCustomer', customerId }),
      onChangeMethod: (inv) => setDialog({ kind: 'changeMethod', invoice: inv }),
      onEditAmount: (inv) => setDialog({ kind: 'editAmount', invoice: inv }),
      holdOf,
      onHold: (rows: ArQueueRow[]) => setDialog({ kind: 'hold', rows }),
      onReleaseHold: (row: ArQueueRow) => applyHold([row], null),
      editedIds,
      onReview: (invs) => setDialog({ kind: 'review', invoices: invs }),
      onEdit: (inv) => setDialog({ kind: 'edit', invoice: inv }),
      onStatement: (customerId, customerName) => setDialog({ kind: 'statement', customerId, customerName }),
      onPastDue: (groups) => { if (groups.length > 0) setDialog({ kind: 'pastDue', groups }) },
      onOtrOffset: (invoiceIds, clear) => { if (invoiceIds.length > 0) setDialog({ kind: 'otrOffset', invoiceIds, clear }) },
      paymentFacts,
    })
    : agingView({
      errorBanner,
      aging,
      onCsv: downloadAgingCsv,
      customerById,
      statementSelected,
      onStatementSelect: setStatementSelected,
      onStatement: (customerId, customerName) => setDialog({ kind: 'statement', customerId, customerName }),
      onBulkStatements: runBulkStatements,
      busy,
      report: agingReport,
      onPreview: (customerId, customerName) => setDialog({ kind: 'statementPreview', customerId, customerName }),
      onOpenInvoice: (id) => {
        const inv = openInvoiceById.get(id)
        if (inv) setDialog({ kind: 'edit', invoice: inv })
      },
    })

  const onParty = (id: string | null) => setOwed({ ...owed, parties: id ? [id] : [] })
  const compactSummary = <TmsSummaryChips aria-label="Receivables at a glance" testId="ar-summary-compact" items={arCompactItems(summary)} />
  const tabCard = tab === 'ready' ? (
      <ArReadyCard stats={arReadyStats(queue.READY, factorReadiness, asOf)} deliveredNotReady={deliveredNotReady} onLoadReview={() => navigate('/tms/load-review')} />
    )
    : tab === 'invoiced' ? (
      <ArInvoicedCard stats={arInvoicedStats(queue.INVOICED, asOf)} due={owed.due} onDue={(due) => setOwed({ ...owed, due })} parties={owed.parties} onParty={onParty} />
    )
    : tab === 'review' ? <ReviewReasonCard counts={reviewReasonCounts(needsReview.rows)} total={openReviewCount(needsReview.rows, needsReview.questions, 'AR')} questions={openReviewCount([], needsReview.questions, 'AR')} />
    : null

  return (
    <>
      <div className="tms-page">
        <div className="tms-page-head">
          <h1>Invoicing</h1>
          {viewTabs ? <span className="tms-views-btn"><Eye size={15} aria-hidden="true" />Views</span> : null}
          <div className="tms-page-actions">
            <button type="button" className="tms-btn tms-btn-secondary tms-btn-sm" data-testid="export-outstanding-receivables" title="Every open invoice with every field"
              onClick={() => { exportOutstandingReceivables().then((n) => toast.success(`Exported ${n} outstanding receivables`)).catch((e: unknown) => toast.error(graphqlErrorText(e) || 'Could not export')) }}>
              <Download size={14} aria-hidden="true" /> Export outstanding
            </button>
            <button type="button" className="tms-btn tms-btn-secondary tms-btn-sm" data-testid="ar-reports" onClick={() => setReportsOpen('menu')}>
              <FileBarChart size={14} aria-hidden="true" /> Reports
            </button>
            {tab !== 'review' && current.actions}
          </div>
        </div>
        <TmsHeadBand
          collapseKey="ar.invoicing.cards"
          compact={compactSummary}
          top={(
            <>
              {viewTabs ? <TmsTabs tabs={viewTabs.tabs} active={viewTabs.active} onSelect={viewTabs.onSelect} /> : null}
              <div className="tms-filter-row">
                <button type="button" className="tms-icon-btn tms-icon-btn-plain" aria-label="Refresh" onClick={() => void refreshAll()}>
                  <RefreshCw size={15} />
                </button>
                <OwedFilterBar partyLabel="Customer" parties={customerOptions} divisions={divisionOptions} filter={owed} onChange={setOwed} testId="ar-owed-filters" />
              </div>
              <BillingGapsPanel onFixed={() => void refreshAll()} />
            </>
          )}
          cards={(
            <>
              <ArSummaryStrip
                summary={summary}
                division={owed.divisions.length === 1 ? owed.divisions[0] : null}
                onDivision={(key) => setOwed({ ...owed, divisions: key ? [key] : [], due: owed.due })}
                onCollected={(period) => navigate(paymentsReceivedPath(period))}
                onLate={() => {
                  // "Late" counts every open invoice past its due date, whoever bills it.
                  setBilledBy('all')
                  setOwed({ ...owed, due: 'past' })
                  setSelected([])
                  setTab('invoiced')
                  setSortRequest({ key: 'pastDue', dir: 'desc', nonce: Date.now() })
                }}
              />
              {tabCard}
              <ProfitCheckCard asOf={asOf} onOpenReport={setReportsOpen} testId="ar-profit-check" />
              {owedFilterActive(owed) && (
                <OwedSummary
                  title={owedSelectionLabel(owed, customerLabel, divisionLabel)}
                  summary={owedSummary}
                  unit="invoice"
                  due={owed.due}
                  onDue={(due) => setOwed({ ...owed, due })}
                  testId="ar-owed-summary"
                />
              )}
            </>
          )}
          bottom={<TmsTabStrip aria-label="Invoicing status" tabs={tabs} active={tab} onSelect={(key) => { setSelected([]); setTab(key as ArPageTab) }} />}
        />
        {tab === 'review' ? (
          <NeedsReviewList
            side="AR" rows={needsReview.rows} error={needsReview.error} onCleared={needsReview.refresh}
            questions={needsReview.questions} onQuestionSaved={needsReview.replaceQuestion}
            invoiceFor={(shipmentId) => liveInvoiceByShipment.get(shipmentId)}
            onOpenInvoice={(inv) => setDialog({ kind: 'edit', invoice: inv })}
          />
        ) : (
          <>
            {current.banner}
            {current.body ?? <ArDenseTable<never> key={tab} grid={current.grid} sortRequest={sortRequest} pageFilters={{ count: owedFilterCount(owed), onClear: () => setOwed({ parties: [], divisions: [], due: null }) }} />}
          </>
        )}
      </div>

      {reportsOpen && <AccountingReportsDialog side="AR" asOf={asOf} initialKind={reportsOpen === 'menu' ? null : reportsOpen} onClose={() => setReportsOpen(null)} />}
      {dialog?.kind === 'edit' && (
        <InvoiceEditDrawer
          invoice={dialog.invoice}
          customer={customerById.get(dialog.invoice.customerId)}
          shipment={lookups.shipmentsById.get(dialog.invoice.shipmentId)}
          factoringItem={dialog.invoice.factoringItemId ? factorByItemId.get(dialog.invoice.factoringItemId) : undefined}
          canEdit={canRelease}
          canVoid={canVoid}
          onClose={() => setDialog(null)}
          onSaved={() => void refreshAll()}
          onSend={(inv) => setDialog({ kind: 'review', invoices: [inv] })}
          onFactor={(inv) => setDialog({ kind: 'factor', invoiceId: inv.id })}
          onVoid={(inv) => setDialog({ kind: 'void', invoice: inv })}
          onChangeCustomer={(inv) => setDialog({ kind: 'changeCustomer', invoice: inv })}
        />
      )}
      {dialog?.kind === 'why' && (
        <TmsDialog
          open onOpenChange={(open) => { if (!open) setDialog(null) }} title={`Why ${dialog.pro} can't be picked`} description={dialog.reason}
          footer={<>
            {dialog.customerId && customerById.has(dialog.customerId) && CUSTOMER_FIXABLE.test(dialog.reason) && (
              <TmsButton data-testid="ar-why-edit-customer" onClick={() => setDialog({ kind: 'editCustomer', customerId: dialog.customerId as string })}>Edit customer billing / MC</TmsButton>
            )}
            {dialog.row && DOC_FIXABLE.test(dialog.reason) && (
              <TmsButton data-testid="ar-why-docs" onClick={() => setDialog({ kind: 'docs', row: dialog.row as ArQueueRow })}>Open documents</TmsButton>
            )}
            <TmsButton variant="primary" onClick={() => setDialog(null)}>Close</TmsButton>
          </>}
        />
      )}
      {dialog?.kind === 'docs' && (
        <ArDocumentsDrawer
          pro={String(dialog.row.shipmentNumber ?? dialog.row.orderId)}
          shipmentId={dialog.row.shipmentId}
          lockedReason={dialog.row.status === 'READY'
            ? docsLockedReason(dialog.row.invoice, dialog.row.invoice?.factoringItemId ? factorByItemId.get(dialog.row.invoice.factoringItemId) : dialog.row.factorItem)
            : DOCS_LOCKED_MESSAGE}
          onClose={() => setDialog(null)}
          onChanged={docsChanged}
        />
      )}
      {dialog?.kind === 'editCustomer' && customerById.get(dialog.customerId) && (
        <EditCustomerBillingDialog
          key={dialog.customerId}
          customer={customerById.get(dialog.customerId)!}
          source="AR_READY_TO_INVOICE"
          reason="Fixed from Ready to Invoice"
          context={`This changes ${customerById.get(dialog.customerId)!.name} for all of its loads. ${readyLoadsText(queue.READY, dialog.customerId)} Setting Factor does not send anything to OTR; it only decides how this customer's invoices go out.`}
          onClose={() => setDialog(null)}
          onSaved={() => { void refreshDirectory(); setFactorVersion((v) => v + 1); void refreshAll() }}
        />
      )}
      {dialog?.kind === 'changeMethod' && (
        <ChangeInvoiceMethodDialog
          invoice={dialog.invoice}
          customer={customerById.get(dialog.invoice.customerId)}
          factoringRow={dialog.invoice.factoringItemId ? (factorByItemId.get(dialog.invoice.factoringItemId) ?? null) : null}
          onClose={() => setDialog(null)}
          onChanged={() => { void refreshDirectory(); setFactorVersion((v) => v + 1); void refreshAll() }}
        />
      )}
      {dialog?.kind === 'editAmount' && (
        <EditInvoiceRateDialog
          invoice={dialog.invoice}
          factoringItem={dialog.invoice.factoringItemId ? factorByItemId.get(dialog.invoice.factoringItemId) ?? null : null}
          plan={attachmentPlans.get(dialog.invoice.id)}
          onClose={() => setDialog(null)}
          onSaved={(fresh) => { markEdited(fresh.id); setDialog(null); void refreshAll() }}
          onFilesChanged={() => { void docsChanged() }}
        />
      )}
      {dialog?.kind === 'changeCustomer' && (
        <ChangeInvoiceCustomerDialog
          invoice={dialog.invoice}
          customers={customers}
          shipment={lookups.shipmentsById.get(dialog.invoice.shipmentId)}
          factoringRow={dialog.invoice.factoringItemId ? (factorByItemId.get(dialog.invoice.factoringItemId) ?? null) : null}
          onClose={() => setDialog(null)}
          onChanged={() => void refreshAll()}
          onReviewSend={(inv) => setDialog({ kind: 'review', invoices: [inv] })}
        />
      )}
      {dialog?.kind === 'review' && (
        <SendReviewCarousel
          invoices={dialog.invoices}
          customerById={customerById}
          shipmentsById={lookups.shipmentsById}
          isAdmin={canVoid}
          canEditAmount={canRelease}
          factorByItemId={factorByItemId}
          editedIds={editedIds}
          onEdited={markEdited}
          onClose={() => setDialog(null)}
          onDone={() => { setSelected([]); void refreshAll() }}
        />
      )}
      {dialog?.kind === 'statement' && (
        <AgingStatementDialog
          customerId={dialog.customerId}
          customerName={dialog.customerName}
          onClose={() => setDialog(null)}
          onSent={() => { setDialog(null); void refreshDirectory(); void refreshAll() }}
        />
      )}
      {dialog?.kind === 'statementPreview' && (
        <AgingStatementDialog
          previewOnly
          customerId={dialog.customerId}
          customerName={dialog.customerName}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'bulkStatement' && (
        <BulkAgingStatementDialog
          customers={dialog.customers}
          onClose={() => { setDialog(null); void refreshDirectory(); void refreshAll() }}
          onDone={() => { setDialog(null); setStatementSelected([]); void refreshDirectory(); void refreshAll() }}
        />
      )}
      {dialog?.kind === 'pastDue' && (
        <PastDueReminderDialog
          groups={dialog.groups}
          onClose={() => setDialog(null)}
          onSent={() => { setDialog(null); setSelected([]); void refreshAll() }}
        />
      )}
      {dialog?.kind === 'otrOffset' && (
        <ReasonDialog
          title={dialog.clear
            ? `Clear the OTR offset flag on ${dialog.invoiceIds.length} invoice${dialog.invoiceIds.length === 1 ? '' : 's'}`
            : `Flag ${dialog.invoiceIds.length} invoice${dialog.invoiceIds.length === 1 ? '' : 's'} as offset by OTR`}
          description={dialog.clear
            ? 'Removes the internal marker only. Nothing is sent and no balance changes.'
            : 'OTR Solutions offset our payment and said the customer paid us directly. This is an internal marker: nothing is sent, nothing is printed on the invoice and no balance changes.'}
          label={dialog.clear ? 'Why it is being cleared' : 'What OTR told you'}
          confirmLabel={dialog.clear ? 'Clear flag' : 'Flag as OTR offset'}
          tone="default"
          busy={busy}
          onClose={() => setDialog(null)}
          onConfirm={(note) => {
            setBusy(true)
            setOtrOffset({ invoiceIds: dialog.invoiceIds, note, clear: dialog.clear })
              .then((r) => {
                if (r.skipped.length > 0) toast.error(`${r.skipped.length} skipped: ${r.skipped[0].reason}`)
                else toast.success(dialog.clear ? 'OTR offset cleared' : 'Flagged as OTR offset')
                setSelected([])
                closeAndRefresh()
              })
              .catch((e: unknown) => toast.error(graphqlErrorText(e) || 'Could not update the flag'))
              .finally(() => setBusy(false))
          }}
        />
      )}
      {dialog?.kind === 'hold' && (
        <InvoiceHoldDialog
          pro={dialog.rows.length === 1 ? String(dialog.rows[0].shipmentNumber ?? dialog.rows[0].orderId) : `${dialog.rows.length} shipments`}
          busy={busy}
          onClose={() => setDialog(null)}
          onConfirm={(hold) => applyHold(dialog.rows, hold)}
        />
      )}
      {dialog?.kind === 'squareSend' && (() => {
        const car = squareByShipment.get(dialog.row.shipmentId)
        return (
          <SquareSendDialog
            target={{
              pro: String(dialog.row.shipmentNumber ?? dialog.row.orderId),
              payer: car?.payer?.company?.trim() || car?.payer?.name || dialog.row.customerName || '',
              payerEmail: car?.payer?.email?.trim() || null,
              amountCents: dialog.row.amountCents ?? null,
            }}
            busy={squareActions.busyId != null}
            onCancel={() => setDialog(null)}
            onConfirm={() => { const row = dialog.row; setDialog(null); void squareActions.run('SEND_INVOICE', row.shipmentId) }}
          />
        )
      })()}
      {dialog?.kind === 'markInvoiced' && (
        <ReasonDialog
          title={`Mark ${dialog.orderIds.length} load${dialog.orderIds.length === 1 ? '' : 's'} invoiced (no e-mail)`}
          description="Moves it to Invoiced with its normal invoice, due date and A/R balance. Nothing is e-mailed to the customer and nothing goes to OTR; record the payment on Payments Received when it arrives."
          label="Where the invoice was sent (for example, the Square invoice number)"
          confirmLabel="Mark invoiced"
          tone="default"
          busy={busy}
          onClose={() => setDialog(null)}
          onConfirm={(reference) => {
            setBusy(true)
            markInvoiced({ orderIds: dialog.orderIds, reference: reference.slice(0, 80) })
              .then(({ results }) => {
                const made = results.filter((r) => r.invoiceId)
                const failed = results.filter((r) => r.error)
                if (made.length > 0) toast.success(`${made.length} invoice${made.length === 1 ? '' : 's'} marked invoiced; nothing was e-mailed`)
                if (failed.length > 0) toast.error(`${failed.length} not invoiced: ${failed[0].error}`)
                setSelected([])
                closeAndRefresh()
              })
              .catch((e: unknown) => toast.error(graphqlErrorText(e) || 'Could not mark it invoiced'))
              .finally(() => setBusy(false))
          }}
        />
      )}
      {dialog?.kind === 'credit' && (
        <CreditMemoDialog
          customerId={dialog.customerId}
          customerName={dialog.customerName}
          busy={busy}
          onClose={() => setDialog(null)}
          onDone={closeAndRefresh}
        />
      )}
      {dialog?.kind === 'factor' && (
        <SendToFactorDialog
          invoiceId={dialog.invoiceId}
          busy={busy}
          onClose={() => setDialog(null)}
          onDone={closeAndRefresh}
        />
      )}
      {dialog?.kind === 'batchFactor' && (
        <BatchFactorDialog
          rows={dialog.rows}
          factorName={factorName}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null)
            setSelected([])
            setFactorVersion((v) => v + 1)
            void refreshAll()
          }}
        />
      )}
      {dialog?.kind === 'void' && (
        <ReasonDialog
          title={`Void invoice ${dialog.invoice.number}`}
          description="Voiding reopens the shipment for a fresh invoice and leaves this one on the record. It cannot be undone."
          label="Why it is being voided"
          confirmLabel="Void invoice"
          busy={busy}
          onClose={() => setDialog(null)}
          onConfirm={(reason) => runVoid(dialog.invoice, reason)}
        />
      )}
    </>
  )
}

/** The chrome every AR view shares comes from `ArPage`; each view builds only its table. */

/* ── Unbilled ────────────────────────────────────────────────────────────── */

/**
 * What the release gate refused in the last batch, shipment by shipment. The gate is
 * server-side and absolute; the only thing this page can do is say exactly what is
 * missing so somebody can go and fix it.
 */
function RefusalsCard({ refusals, onDismiss }: { refusals: BatchRefusal[]; onDismiss: () => void }) {
  if (refusals.length === 0) return null
  return (
    <TmsCard
      title={`${refusals.length} shipment${refusals.length === 1 ? '' : 's'} not ready for accounting`}
      actions={<TmsButton variant="ghost" size="sm" onClick={onDismiss}>Dismiss</TmsButton>}
    >
      <ul className="flex flex-col gap-2 text-sm">
        {refusals.map((r) => (
          <li key={r.orderId}>
            <span className="font-medium">{r.shipmentNumber}</span>
            <ul className="mt-0.5 flex flex-col gap-0.5 text-[13px]" style={{ color: 'var(--tms-badge-red)' }}>
              {r.reasons.map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
          </li>
        ))}
      </ul>
    </TmsCard>
  )
}

/* ── Column helpers ──────────────────────────────────────────────────────── */

type Col<T> = ArColumn<T>

/** A money column: right-aligned, sorted by integer cents, filtered in dollars. */
function moneyCol<T>(key: string, header: string, cents: (row: T) => number, group = 'Amounts'): Col<T> {
  return {
    key, header, group, align: 'right',
    text: (row) => formatCents(cents(row)),
    sortValue: (row) => cents(row),
    filter: 'number', numberOf: (row) => cents(row) / 100, numberUnit: '$',
  }
}

const opt = (value: string | null | undefined) => (value ? [{ value, label: value }] : [])



/* ── The queue: Ready to invoice / Invoiced / Paid ──────────────────────────── */

function guardText(plan: InvoiceAttachmentPlanRow | undefined, invoiceId: string | null): string {
  if (!invoiceId) return '—'
  if (!plan || plan.error) return '…'
  return (plan.carrierPayFlags ?? []).length > 0 ? 'Carrier pay found' : 'Clear'
}

/** Invoice PDF / POD / RC / Attachments: what each invoice's e-mail carries, at a glance for a batch. */
function attachmentColumns(plans: Map<string, InvoiceAttachmentPlanRow>): Array<Col<ArQueueRow>> {
  const stateOf = (row: ArQueueRow, pick: 'invoicePdf' | 'pod' | 'rateCon') =>
    (row.invoiceId ? attachmentStateText(plans.get(row.invoiceId)?.[pick]) : '—')
  const col = (key: string, header: string, pick: 'invoicePdf' | 'pod' | 'rateCon'): Col<ArQueueRow> => ({
    key, header, group: 'Attachments', text: (row) => stateOf(row, pick),
    filter: 'multi', optionsOf: (row) => opt(stateOf(row, pick)),
  })
  return [
    col('attPdf', 'Invoice PDF', 'invoicePdf'),
    col('attPod', 'POD', 'pod'),
    col('attRc', 'RC', 'rateCon'),
    {
      key: 'attGuard', header: 'Carrier pay check', group: 'Attachments',
      text: (row) => guardText(row.invoiceId ? plans.get(row.invoiceId) : undefined, row.invoiceId),
      filter: 'multi', optionsOf: (row) => opt(guardText(row.invoiceId ? plans.get(row.invoiceId) : undefined, row.invoiceId)),
    },
    {
      key: 'attCount', header: 'Attachments', group: 'Attachments', align: 'right',
      text: (row) => String((row.invoiceId ? plans.get(row.invoiceId)?.count : null) ?? '—'),
      sortValue: (row) => (row.invoiceId ? plans.get(row.invoiceId)?.count : null) ?? -1,
    },
  ]
}

function dateCol<T>(key: string, header: string, of: (row: T) => string | null, group = 'Dates'): Col<T> {
  return { key, header, group, text: (row) => formatDay(of(row)), filter: 'date', dateOf: (row) => of(row), sortValue: (row) => of(row) ?? '' }
}

function queueView({
  status, noBuy, rows, groupBy, groupControl, banner, asOf, busy, canRelease, selected, factorByItemId, customerById,
  attachmentPlans, boardById, shipmentsById, months, month, paidLoading, onMonth, onSelect, invoiceErrors, invoicesRunning, onRetryInvoice, onBatchGenerate, onMarkInvoiced, squareFor, squareBusyId, onSquareAction, onReview, onEdit,
  onStatement, onPastDue, onOtrOffset, paymentFacts,
  factorReadiness, onBatchFactor, onWhy, onDocs, onEditCustomer, onChangeMethod, onEditAmount, editedIds, holdOf, onHold, onReleaseHold,
}: {
  status: ArQueueStatus
  /** Customers OTR has ever refused (staff-only column; never on a customer-facing document). */
  noBuy: OtrNoBuyByCustomer
  rows: ArQueueRow[]
  groupBy: ArGroupBy
  groupControl: ReactNode
  banner: ReactNode
  asOf: string
  busy: boolean
  canRelease: boolean
  selected: string[]
  factorByItemId: Map<string, FactoringItem>
  customerById: Map<string, CustomerRecord>
  attachmentPlans: Map<string, InvoiceAttachmentPlanRow>
  boardById: Map<string, ShipmentListRow>
  shipmentsById: Map<string, ShipmentRecord>
  months: string[]
  month: string
  paidLoading: boolean
  onMonth: (ym: string) => void
  onSelect: (ids: string[]) => void
  /** Ready to invoice: why an order's invoice could not be made (shown with Retry), by order id. */
  invoiceErrors?: ReadonlyMap<string, string>
  /** Ready to invoice: orders whose invoice is being made right now. */
  invoicesRunning?: ReadonlySet<string>
  onRetryInvoice?: (orderId: string) => void
  onBatchGenerate: () => void
  /** Ready to invoice: move these orders to Invoiced without e-mailing anyone (for loads billed outside the app, e.g. in Square). */
  onMarkInvoiced?: (orderIds: string[]) => void
  /** Ready to invoice: the auto shipper details of a row's shipment (null for a regular shipment). */
  squareFor?: (row: ArQueueRow) => CarShippingData | null
  squareBusyId?: string | null
  /** Ready to invoice, auto shipper row: make the Square draft or send it (the page confirms a send first). */
  onSquareAction?: (kind: 'CREATE_DRAFT' | 'SEND_INVOICE', row: ArQueueRow) => void
  /** Ready to factor per row key (Ready to invoice only). */
  factorReadiness?: Map<string, FactorReadiness>
  onBatchFactor?: (rows: ArQueueRow[]) => void
  /** Why a row's checkbox is disabled, said in a dialog (Ryne 2026-11-16). */
  onWhy: (row: ArQueueRow, reason: string) => void
  /** Open the row's POD / rate confirmation to replace, delete or upload (Ryne 2026-11-17). */
  onDocs: (row: ArQueueRow) => void
  /** Ready to invoice: open the customer's billing method / MC editor (Ryne 2026-11-16). */
  onEditCustomer: (customerId: string) => void
  /** Ready to invoice: bill an unsent draft through the factor or by hand ("Change method"). */
  onChangeMethod: (invoice: InvoiceRecord) => void
  /** Ready to invoice: change the draft's amount before it goes out. */
  onEditAmount: (invoice: InvoiceRecord) => void
  /** Invoices whose amount was changed this session. */
  editedIds: ReadonlySet<string>
  /** Ready to invoice: the invoice hold on the row's shipment, or null (Ryne 2026-12-08). */
  holdOf: (row: ArQueueRow) => InvoiceHold | null
  onHold: (rows: ArQueueRow[]) => void
  onReleaseHold: (row: ArQueueRow) => void
  onReview: (invoices: InvoiceRecord[]) => void
  onEdit: (invoice: InvoiceRecord) => void
  /** Invoiced, grouped by customer: e-mail that customer's aging report from the group header. */
  onStatement?: (customerId: string, customerName: string) => void
  /** Invoiced: e-mail a customer a past-due reminder for these invoices (previewed first). */
  onPastDue?: (groups: PastDueGroup[]) => void
  /** Invoiced: flag (or clear) the ticked invoices as offset by OTR Solutions, with a typed note. Internal marker only. */
  onOtrOffset?: (invoiceIds: string[], clear: boolean) => void
  paymentFacts: CustomerPaymentFacts
}): ListView {
  const ready = status === 'READY'
  const invoiced = status === 'INVOICED'
  const toggle = (orderId: string) => {
    onSelect(selected.includes(orderId) ? selected.filter((id) => id !== orderId) : [...selected, orderId])
  }
  // Sent invoices paid by hand. Factored ones are settled by OTR, not marked paid here.
  const settlement = (row: ArQueueRow) => (row.invoice ? settlementOf(row.invoice, paymentFacts.linesByInvoice.get(row.invoice.id)) : null)
  const paymentsText = (row: ArQueueRow) => {
    const lines = row.invoiceId ? paymentFacts.linesByInvoice.get(row.invoiceId) ?? [] : []
    return lines.map((l) => `${formatDay(l.receivedOn)} · ${l.method ? PAYMENT_METHOD_LABEL[l.method] ?? l.method : 'Write-off'}${l.reference ? ` #${l.reference}` : ''} · ${formatCents(l.amountCents)}`).join('\n')
  }
  // A factored row is never e-mailed (Ryne 2026-11-14): it goes through the OTR queue instead.
  const throughOtr = (row: ArQueueRow) => billsThroughOtr(row, row.customerId ? customerById.get(row.customerId) : undefined)
  const sentText = (row: ArQueueRow) =>
    row.sentAt ? `${formatDay(row.sentAt)}${row.sentTo ? ` → ${row.sentTo}` : ''}` : unsentLabel(row, throughOtr(row))
  const pastDueText = (row: ArQueueRow) =>
    row.dueAt && invoiced ? agingChipFor(row.dueAt, asOf).label : '—'
  // Who the invoice is (or will be) e-mailed to: the customer's AP addresses, and the copy list.
  const invoiceEmailsOf = (row: ArQueueRow): { to: string[]; cc: string[] } => {
    const c = row.customerId ? customerById.get(row.customerId) : undefined
    const to = allApEmails(c)
    const cc = (c?.invoiceCopyEmails ?? []).map((e) => e.trim().toLowerCase()).filter((e) => e && !to.includes(e))
    return { to, cc }
  }
  const factorText = (row: ArQueueRow) => {
    const inv = row.invoice
    if (!inv) return '—'
    const item = inv.factoringItemId ? factorByItemId.get(inv.factoringItemId) : undefined
    if (item && otrRejection(item)) return 'OTR rejected: invoice manually'
    const factor = otrStatusLabel(item?.otrStatus) ?? (inv.factoringItemId ? 'In the factoring queue' : null)
    return factor ?? (inv.factored ? 'Factored customer' : '—')
  }

  // Ready to factor: only for customers billed through the factor; everyone else keeps the normal invoice flow.
  const readinessOf = (row: ArQueueRow) => factorReadiness?.get(row.key)
  const factorReadyText = (row: ArQueueRow) => {
    const r = readinessOf(row)
    if (!r) return '…'
    if (!r.factorBilled) return r.missing.length ? r.missing.join('; ') : '—'
    return r.ready ? '✓ Ready to factor' : `Missing: ${r.missing.join('; ')}`
  }
  /**
   * A factor-billed load is picked only when it is Ready to factor ✓: the customer's rate confirmation and the POD, plus what OTR's
   * API itself takes (Ryne 2026-11-16). Any other load keeps its own rule. The reason is shown beside the box, not only on hover.
   */
  const selectBlocked = (row: ArQueueRow): string | null => {
    const hold = row.status === 'READY' ? holdOf(row) : null
    if (hold) return `On hold: ${hold.reason}. Take the hold off to invoice it.`
    if (row.reasons.length > 0) return row.reasons.join('; ')
    const r = readinessOf(row)
    if (row.factorItem && !r) return 'Checking whether it is ready to factor…'
    if (r?.factorBilled && !r.ready) return `Not ready to factor: ${r.missing.join('; ')}`
    return null
  }
  // The customer's own billing method and MC, editable in place from Ready to invoice (they decide Factor vs Manual and what OTR needs).
  const customerOf = (row: ArQueueRow) => (row.customerId ? customerById.get(row.customerId) : undefined)
  const billingOf = (row: ArQueueRow) => customerOf(row)?.billingMethod ?? (customerOf(row)?.factored ? 'FACTOR' : null)
  const billingText = (row: ArQueueRow) => (billingOf(row) ? BILLING_LABEL[billingOf(row) as string] ?? String(billingOf(row)) : 'Not set')
  const mcText = (row: ArQueueRow) => customerOf(row)?.mcNumber?.trim() || '—'
  const factorReadyRows = rows.filter((row) => selected.includes(row.orderId) && readinessOf(row)?.factorBilled && readinessOf(row)?.ready)

  // Internal only: carrier rate and profit never leave this screen (see readyFacts.ts).
  const facts = (row: ArQueueRow) => readyFactsOf(boardById.get(row.shipmentId), shipmentsById.get(row.shipmentId), row.amountCents)
  const optCents = (cents: number | null) => (cents == null ? '—' : formatCents(cents))
  const readyColumns: Array<Col<ArQueueRow>> = !ready ? [] : [
    { key: 'custRef', header: 'Cust Ref #', group: 'Shipment', text: (row) => facts(row).customerRef ?? '—' },
    { key: 'origin', header: 'Origin', group: 'Shipment', text: (row) => facts(row).origin ?? '—', filter: 'multi', optionsOf: (row) => opt(facts(row).origin) },
    { key: 'destination', header: 'Destination', group: 'Shipment', text: (row) => facts(row).destination ?? '—', filter: 'multi', optionsOf: (row) => opt(facts(row).destination) },
    { key: 'carrier', header: 'Carrier', group: 'Shipment', text: (row) => facts(row).carrier ?? '—', filter: 'multi', optionsOf: (row) => opt(facts(row).carrier) },
    {
      key: 'customerRate', header: 'Customer Rate', group: 'Amounts', align: 'right', text: (row) => optCents(facts(row).customerRateCents),
      sortValue: (row) => facts(row).customerRateCents ?? -Infinity, filter: 'number', numberOf: (row) => (facts(row).customerRateCents ?? 0) / 100, numberUnit: '$',
    },
    {
      key: 'carrierRate', header: 'Carrier Rate', group: 'Amounts', align: 'right', text: (row) => optCents(facts(row).carrierRateCents),
      sortValue: (row) => facts(row).carrierRateCents ?? -Infinity, filter: 'number', numberOf: (row) => (facts(row).carrierRateCents ?? 0) / 100, numberUnit: '$',
    },
    {
      key: 'profit', header: 'Profit', group: 'Amounts', align: 'right', text: (row) => optCents(facts(row).profitCents),
      sortValue: (row) => facts(row).profitCents ?? -Infinity, filter: 'number', numberOf: (row) => (facts(row).profitCents ?? 0) / 100, numberUnit: '$',
    },
  ]

  const columns: Array<Col<ArQueueRow>> = [
    ...(ready ? [{
      key: 'select', header: '', text: () => '', fixed: true, filter: false, sortable: false, width: 76,
      // Select all: the shown shipments that can be ticked (the ones with a blocker keep their Why? button).
      renderHeader: (shown) => <SelectAllBox ids={shown.filter((row) => selectBlocked(row) == null).map((row) => row.orderId)} selected={selected} onSelect={onSelect} noun="shipments" />,
    } as Col<ArQueueRow>] : []),
    ...(invoiced && onPastDue ? [{
      key: 'select', header: '', text: () => '', fixed: true, filter: false, sortable: false, width: 32,
      // Select all: every shown invoice (Export selected takes any row; the past due reminder still goes only to the eligible ones).
      renderHeader: (shown) => <SelectAllBox ids={shown.map((row) => row.orderId)} selected={selected} onSelect={onSelect} noun="invoices" />,
    } as Col<ArQueueRow>] : []),
    { key: 'shipment', header: 'PRO', group: 'Shipment', text: (row) => row.shipmentNumber ?? row.shipmentId, extraPx: 16 },
    { key: 'invoice', header: 'Invoice #', group: 'Invoice', text: (row) => row.invoiceNumber ?? '—' },
    {
      key: 'via', header: 'Invoiced via', group: 'Invoice', text: (row) => (row.factored ? 'OTR' : 'Manual'),
      filter: 'multi', optionsOf: (row) => opt(row.factored ? 'OTR' : 'Manual'),
    },
    {
      key: 'otrOffset', header: 'OTR offset', group: 'Invoice', text: (row) => (row.invoice?.otrOffset ? 'OTR offset' : '—'),
      filter: 'multi', optionsOf: (row) => opt(row.invoice?.otrOffset ? 'OTR offset' : 'Not flagged'),
    },
    {
      key: 'email', header: 'Invoice email', group: 'Invoice',
      text: (row) => invoiceEmailsOf(row).to.join(', ') || (row.factored ? '' : 'No AP email'),
    },
    { key: 'customer', header: 'Customer', group: 'Shipment', text: (row) => row.customerName, filter: 'multi', optionsOf: (row) => opt(row.customerName) },
    {
      key: 'noBuy', header: 'OTR no buy', group: 'Customer',
      text: (row) => noBuyColumnText(row.customerId ? noBuy.get(row.customerId) : undefined) || '—',
      filter: 'multi', optionsOf: (row) => opt(noBuyColumnText(row.customerId ? noBuy.get(row.customerId) : undefined) || 'Not flagged'),
    } as Col<ArQueueRow>,
    ...(ready ? [
      { key: 'billing', header: 'Payment method', group: 'Customer', text: billingText, filter: 'multi', optionsOf: (row: ArQueueRow) => opt(billingText(row)) } as Col<ArQueueRow>,
      { key: 'mc', header: 'MC #', group: 'Customer', text: mcText } as Col<ArQueueRow>,
    ] : []),
    ...readyColumns,
    { key: 'division', header: 'Rev division', group: 'Shipment', text: (row) => row.revDivisionName, filter: 'multi', optionsOf: (row) => opt(row.revDivisionName) },
    { key: 'rep', header: 'Sales rep', group: 'Shipment', text: (row) => row.salesRepName, filter: 'multi', optionsOf: (row) => opt(row.salesRepName) },
    dateCol<ArQueueRow>('delivered', 'Delivered', (row) => row.deliveredAt),
    dateCol<ArQueueRow>('released', 'Released', (row) => row.releasedAt),
    dateCol<ArQueueRow>('invoiceDate', 'Invoice date', (row) => row.invoiceDate),
    dateCol<ArQueueRow>('due', 'Due', (row) => row.dueAt),
    moneyCol<ArQueueRow>('amount', 'Amount', (row) => row.amountCents),
    moneyCol<ArQueueRow>('balance', 'Balance', (row) => row.balanceCents),
    { key: 'status', header: 'Status', group: 'Invoice', text: (row) => (row.status === 'READY' && holdOf(row) ? 'On hold' : arStatusText(row, throughOtr(row), formatCents)), filter: 'multi', optionsOf: (row) => opt(row.status === 'READY' && holdOf(row) ? 'On hold' : arStatusText({ ...row, shortPaid: false }, throughOtr(row), formatCents)) },
    { key: 'sent', header: 'Sent', group: 'Invoice', text: sentText, sortValue: (row) => row.sentAt ?? '' },
    {
      key: 'age', header: 'Days since invoice', group: 'Invoice', align: 'right',
      text: (row) => (row.daysSinceInvoice == null ? '—' : `${row.daysSinceInvoice}d`),
      sortValue: (row) => row.daysSinceInvoice ?? -1, filter: 'number', numberOf: (row) => row.daysSinceInvoice ?? 0, numberUnit: 'days',
    },
    {
      key: 'pastDue', header: 'Days past due', group: 'Invoice', align: 'right', text: pastDueText,
      sortValue: (row) => row.daysPastDue ?? -99999, filter: 'number', numberOf: (row) => row.daysPastDue ?? 0, numberUnit: 'days',
    },
    ...(ready ? [{
      key: 'factorReady', header: 'Ready to factor', group: 'Invoice', text: factorReadyText,
      filter: 'multi', optionsOf: (row: ArQueueRow) => opt(factorReadyText(row).startsWith('Missing') ? 'Missing factoring info' : factorReadyText(row)),
    } as Col<ArQueueRow>] : []),
    ...(ready || invoiced ? attachmentColumns(attachmentPlans) : []),
    ...(status === 'PAID' ? [
      dateCol<ArQueueRow>('paidAt', 'Paid on', (row) => settlement(row)?.paidOn ?? row.paidAt),
      {
        key: 'payMethod', header: 'Method', group: 'Payment', filter: 'multi',
        text: (row) => { const m = settlement(row)?.method; return m ? PAYMENT_METHOD_LABEL[m] ?? m : '—' },
        optionsOf: (row) => { const m = settlement(row)?.method; return opt(m ? PAYMENT_METHOD_LABEL[m] ?? m : '—') },
      } as Col<ArQueueRow>,
      { key: 'payRef', header: 'Check / ref #', group: 'Payment', text: (row) => settlement(row)?.reference ?? '—' } as Col<ArQueueRow>,
      {
        key: 'daysToPay', header: 'Days to pay', group: 'Payment', align: 'right',
        text: (row) => { const d = settlement(row)?.daysToPay; return d == null ? '—' : `${d}d` },
        sortValue: (row) => settlement(row)?.daysToPay ?? -1, filter: 'number', numberOf: (row) => settlement(row)?.daysToPay ?? 0, numberUnit: 'days',
      } as Col<ArQueueRow>,
    ] : []),
    ...(invoiced ? [{ key: 'reminder', header: 'Last reminder', group: 'Invoice', text: (row: ArQueueRow) => formatDay(row.invoice?.pastDueReminderSentAt ?? null) || '—', sortValue: (row: ArQueueRow) => row.invoice?.pastDueReminderSentAt ?? '' } as Col<ArQueueRow>] : []),
    ...(invoiced ? [{ key: 'factor', header: 'Factor', group: 'Invoice', text: factorText, filter: 'multi', optionsOf: (row: ArQueueRow) => opt(factorText(row)) } as Col<ArQueueRow>] : []),
    { key: 'actions', header: '', text: () => '', fixed: true, filter: false, sortable: false, width: ready ? 96 : invoiced && onPastDue ? 76 : 48 } as Col<ArQueueRow>,
  ]

  // Past-due reminder: only open, past-due invoices billed to the customer by hand (never a factored one).
  const canRemind = (row: ArQueueRow) => invoiced && row.invoice != null && isPastDueReminderEligible(row.invoice, asOf)
  const remindGroups = (list: ArQueueRow[]): PastDueGroup[] => {
    const byCustomer = new Map<string, PastDueGroup>()
    for (const row of list) {
      if (!canRemind(row) || !row.invoice) continue
      const g = byCustomer.get(row.customerId ?? '') ?? { customerId: row.customerId ?? '', customerName: row.customerName || row.customerId || '', invoiceIds: [] }
      g.invoiceIds.push(row.invoice.id)
      byCustomer.set(row.customerId ?? '', g)
    }
    return [...byCustomer.values()].filter((g) => g.customerId)
  }
  const remindSelected = invoiced ? rows.filter((row) => selected.includes(row.orderId) && canRemind(row)) : []
  const offsetSelected = invoiced ? rows.filter((row) => selected.includes(row.orderId) && row.invoiceId != null && row.invoice?.status !== 'VOID') : []

  const renderCell = (row: ArQueueRow, key: string): ReactNode => {
    switch (key) {
      case 'noBuy': {
        const events = row.customerId ? noBuy.get(row.customerId) : undefined
        return events ? <TmsBadge tone="red" title={`OTR said No buy on PRO ${events.map((e) => e.pro).join(', ')}`}>No buy</TmsBadge> : '—'
      }
      case 'select':
        if (invoiced) {
          return (
            <input type="checkbox" aria-label={`Select invoice ${row.invoiceNumber ?? row.orderId}`} checked={selected.includes(row.orderId)} onChange={() => toggle(row.orderId)} />
          )
        }
        return (
          <span className="flex items-center gap-1">
            <input
              type="checkbox"
              aria-label={`Select ${row.shipmentNumber ?? row.orderId}`}
              checked={selected.includes(row.orderId)}
              disabled={selectBlocked(row) != null}
              title={selectBlocked(row) ?? undefined}
              onChange={() => toggle(row.orderId)}
            />
            {selectBlocked(row) != null && (
              <button type="button" className="tms-badge tms-badge-orange" data-testid="ar-why" aria-label={`Why ${row.shipmentNumber ?? row.orderId} cannot be selected`} onClick={() => onWhy(row, selectBlocked(row) ?? '')}>Why?</button>
            )}
          </span>
        )
      // PRO and Invoice # open the invoice (Ryne, 2026-11-12) — never the shipment from here.
      case 'shipment': {
        const inv = row.invoice
        return inv
          ? <button type="button" className="tms-link" aria-label={`Open invoice for PRO ${row.shipmentNumber ?? row.shipmentId}`} onClick={() => onEdit(inv)}>{row.shipmentNumber ?? row.shipmentId}</button>
          : <span>{row.shipmentNumber ?? row.shipmentId}</span>
      }
      case 'invoice': {
        const inv = row.invoice
        return inv
          ? <button type="button" className="tms-link" aria-label={`Open invoice ${row.invoiceNumber}`} onClick={() => onEdit(inv)}>{row.invoiceNumber}</button>
          : <span className="tms-muted">—</span>
      }
      case 'email': {
        const { to, cc } = invoiceEmailsOf(row)
        const tip = [to.length ? `To: ${to.join(', ')}` : '', cc.length ? `Copy: ${cc.join(', ')}` : ''].filter(Boolean).join('\n')
        const factoredCustomer = row.customerId ? isFactoredLoad(customerById.get(row.customerId), row.revDivision) : false
        if (row.factored || factoredCustomer) {
          return <span className="tms-muted" title={`Not used — factored (OTR)${tip ? `\n${tip}` : ''}`}>{to[0] ?? '—'}{to.length > 1 ? ` +${to.length - 1}` : ''}</span>
        }
        if (to.length === 0) return <TmsBadge tone="red" title="This customer has no AP e-mail on file">No AP email</TmsBadge>
        return <span title={tip}>{to[0]}{to.length > 1 ? ` +${to.length - 1}` : ''}</span>
      }
      case 'customer': {
        // Opens the customer's profile (accounting / billing info) without leaving a stray row click.
        if (!row.customerId) return <span>{row.customerName}</span>
        return (
          <Link className="tms-link" data-testid="ar-customer-link" title="Open customer profile"
            to={`/tms/customers?customer=${encodeURIComponent(row.customerId)}`} onClick={(e) => e.stopPropagation()}>
            {row.customerName || row.customerId}
          </Link>
        )
      }
      case 'billing':
      case 'mc': {
        const c = customerOf(row)
        const text = key === 'billing' ? billingText(row) : mcText(row)
        const missing = key === 'billing' ? !billingOf(row) : text === '—'
        if (!c) return <span className="tms-muted">—</span>
        return (
          <span className="flex items-center gap-1">
            {missing ? <TmsBadge tone="red">{key === 'billing' ? 'Not set' : 'No MC'}</TmsBadge> : <span>{text}</span>}
            {canRelease && (
              <button type="button" className="tms-link text-xs" data-testid={`ar-edit-${key}`} aria-label={`Edit ${key === 'billing' ? 'payment method' : 'MC number'} for ${c.name}`} onClick={() => onEditCustomer(c.id)}>
                {missing ? 'Set' : 'Edit'}
              </button>
            )}
          </span>
        )
      }
      case 'via':
        return row.factored
          ? <TmsBadge tone="purple" title="Factored: sent to OTR">OTR</TmsBadge>
          : <TmsBadge tone="blue" title="Invoiced by hand: e-mailed to the customer">Manual</TmsBadge>
      case 'balance':
        return <span className="font-medium">{formatCents(row.balanceCents)}</span>
      case 'factorReady': {
        const r = readinessOf(row)
        if (!r) return <span className="tms-muted">…</span>
        if (!r.factorBilled) return <span className="tms-muted" title={r.missing.join('\n') || 'Not a factored customer: invoice it as usual'}>—</span>
        if (r.ready) return <TmsBadge tone="green" title="Everything OTR needs is here">✓ Ready to factor</TmsBadge>
        return (
          <span className="flex items-center gap-1" title={r.missing.join('\n')}>
            <TmsBadge tone="red">Missing for factoring</TmsBadge>
            <span style={{ color: 'var(--tms-badge-red)' }}>{r.missing.join('; ')}</span>
          </span>
        )
      }
      case 'profit': {
        const profit = facts(row).profitCents
        if (profit == null) return <span className="tms-muted" title="Carrier pay not on file yet">—</span>
        return <span className="font-medium" title="Internal: customer rate − carrier pay. Never shown to the customer." style={profit < 0 ? { color: 'var(--tms-badge-red)' } : undefined}>{formatCents(profit)}</span>
      }
      case 'status': {
        const held = row.status === 'READY' ? holdOf(row) : null
        if (held) {
          return (
            <span className="flex items-center gap-1">
              <TmsBadge tone="orange" data-testid="ar-on-hold" title={invoiceHoldTooltip(held, formatDay)}>On hold</TmsBadge>
              <span style={{ color: 'var(--tms-badge-orange)' }}>{held.reason}</span>
              {canRelease && row.shipmentId && (
                <button type="button" className="tms-link" data-testid="ar-release-hold" title="Take the hold off so it can be invoiced" disabled={busy} onClick={(e) => { e.stopPropagation(); onReleaseHold(row) }}>Remove hold</button>
              )}
            </span>
          )
        }
        const holdLink = row.status === 'READY' && canRelease && row.shipmentId
          ? <button type="button" className="tms-link" data-testid="ar-hold" title="Keep this from being invoiced until the hold is removed" onClick={(e) => { e.stopPropagation(); onHold([row]) }}>Hold</button>
          : null
        const base = ((): ReactNode => {
        if (row.shortPaid) {
          const history = paymentsText(row)
          return <TmsBadge tone="orange" title={history || undefined} data-testid="ar-partially-paid">Partially paid · {formatCents(row.balanceCents)} open</TmsBadge>
        }
        if (row.status === 'READY' && row.reasons.length > 0) {
          return <span className="flex items-center gap-1"><TmsBadge tone="red">Blocked</TmsBadge><span style={{ color: 'var(--tms-badge-red)' }}>{row.reasons.join('; ')}</span></span>
        }
        if (row.status === 'READY' && row.invoiceId) {
          const inv = row.invoice
          const item = row.factorItem ?? (inv?.factoringItemId ? factorByItemId.get(inv.factoringItemId) : undefined)
          const customer = row.customerId ? customerById.get(row.customerId) : undefined
          // The profile moved after this draft was made: say so, the link below puts the draft in step.
          const profileWants = customer ? methodForLoad(customer, row.revDivision) : null
          const behind = inv && profileWants && !isMethodPinned(item ?? null) && (profileWants === 'FACTOR') !== throughOtr(row)
          return (
            <span className="flex items-center gap-1">
              {throughOtr(row)
                ? <TmsBadge tone="blue" title="Factored: batch Factor sends it to OTR; no e-mail">Factor next</TmsBadge>
                : <TmsBadge tone="orange">Draft — not sent</TmsBadge>}
              {behind && <TmsBadge tone="orange" title="The customer's profile now bills this customer differently than this draft was made">Profile: {profileWants === 'FACTOR' ? 'Factor' : 'Manual'}</TmsBadge>}
              {inv && canChangeMethod(inv, item ?? null) && (
                <button
                  type="button"
                  className="tms-link"
                  data-testid="ar-change-method"
                  title="Bill this invoice through the factor or by hand"
                  onClick={(e) => { e.stopPropagation(); onChangeMethod(inv) }}
                >
                  Change method
                </button>
              )}
              {inv && canRelease && !rateEditBlock(inv, item ?? null) && (
                <button
                  type="button"
                  className="tms-link"
                  data-testid="ar-edit-amount"
                  title="Change what the customer is charged before this goes out"
                  onClick={(e) => { e.stopPropagation(); onEditAmount(inv) }}
                >
                  Edit amount
                </button>
              )}
              {inv && editedIds.has(inv.id) && <TmsBadge tone="gray" title="The amount was changed before sending">Edited</TmsBadge>}
            </span>
          )
        }
        return <TmsBadge tone={row.status === 'PAID' ? 'green' : row.status === 'INVOICED' ? 'blue' : 'gray'}>{AR_QUEUE_STATUS_LABEL[row.status]}</TmsBadge>
        })()
        return holdLink ? <span className="flex items-center gap-2">{base}{holdLink}</span> : base
      }
      case 'sent':
        if (!row.invoiceId) return <span className="tms-muted">—</span>
        if (row.sentAt) return <span title={row.sentTo ?? undefined}>✓ {formatDay(row.sentAt)}{row.sentCount > 1 ? ` (${row.sentCount}×)` : ''}</span>
        return throughOtr(row)
          ? (() => { const label = unsentLabel(row, true); const stuck = label === NOT_IN_OTR_QUEUE; return <TmsBadge tone={stuck ? 'orange' : 'gray'} title={stuck ? 'The invoice was made but never reached the OTR queue. Open it, fix what the factor refused, and press Send to Factor.' : 'Factored invoices are not e-mailed; OTR gets them through the queue'}>{label}</TmsBadge> })()
          : <TmsBadge tone="orange">Not sent</TmsBadge>
      case 'pastDue': {
        if (!invoiced || !row.dueAt) return <span className="tms-muted">—</span>
        const chip = agingChipFor(row.dueAt, asOf)
        return <TmsBadge tone={chip.late ? 'red' : 'gray'}>{chip.label}</TmsBadge>
      }
      case 'attPdf':
      case 'attPod':
      case 'attRc': {
        const plan = row.invoiceId ? attachmentPlans.get(row.invoiceId) : undefined
        if (!row.invoiceId) return <span className="tms-muted">—</span>
        if (plan?.error) return <span className="tms-muted" title={plan.error}>?</span>
        const state = key === 'attPdf' ? plan?.invoicePdf : key === 'attPod' ? plan?.pod : plan?.rateCon
        const tone = state === 'ATTACHED' ? 'green' : state === 'MISSING' ? (key === 'attRc' ? 'orange' : 'red') : 'gray'
        const tip = key === 'attRc' && state === 'NOT_INCLUDED'
          ? 'BCAT Logistics / brokerage invoices never carry a rate confirmation'
          : key === 'attRc' && state === 'MISSING' ? 'Ivan Cartage invoice: no customer rate confirmation on file'
            : key === 'attPod' && state === 'MISSING' ? 'No POD on file — the invoice will go without it' : undefined
        if (!state) return <span className="tms-muted">…</span>
        if (key === 'attPdf') return <TmsBadge tone={tone} title={tip}>{attachmentStateText(state)}</TmsBadge>
        // The POD and RC chips open the documents: replace, delete or upload without leaving the list.
        return (
          <button type="button" className="tms-link-reset" style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }} data-testid={`ar-docs-${key === 'attPod' ? 'pod' : 'rc'}`}
            aria-label={`${key === 'attPod' ? 'POD' : 'Rate confirmation'} for PRO ${row.shipmentNumber ?? row.shipmentId}: open the documents`}
            title={tip ?? 'Open the documents to replace, delete or upload'} onClick={() => onDocs(row)}>
            <TmsBadge tone={tone}>{attachmentStateText(state)}</TmsBadge>
          </button>
        )
      }
      case 'attGuard': {
        const plan = row.invoiceId ? attachmentPlans.get(row.invoiceId) : undefined
        if (!row.invoiceId) return <span className="tms-muted">—</span>
        if (!plan || plan.error) return <span className="tms-muted" title={plan?.error}>…</span>
        const flags = plan.carrierPayFlags ?? []
        return flags.length > 0
          ? <TmsBadge tone="red" title={flags.map((f) => `${f.name}: ${f.reason}`).join('\n')}>Carrier pay found</TmsBadge>
          : <TmsBadge tone="green">Clear</TmsBadge>
      }
      case 'attCount': {
        const plan = row.invoiceId ? attachmentPlans.get(row.invoiceId) : undefined
        if (!plan || plan.count == null) return <span className="tms-muted">{row.invoiceId ? '…' : '—'}</span>
        const names = (plan.items ?? []).map((item) => item.name).join('\n')
        return <span title={names} style={plan.tooBig ? { color: 'var(--tms-badge-red)' } : undefined}>{plan.count}{plan.tooBig ? ' (over 10 MB)' : ''}</span>
      }
      case 'actions': {
        // Sending, payments, factoring and void live in the invoice drawer; the row only opens it. Ready to invoice
        // makes a missing invoice by itself (Ryne 2026-11-14): no Generate button, only Retry when that failed.
        const inv = row.invoice
        if (ready && !inv) {
          if (row.orderId.startsWith('factor:')) return null
          const car = squareFor?.(row) ?? null
          if (car) {
            // Auto shipper: billed through Square. Make or send the Square invoice; Mark invoiced stays for one billed some other way.
            const state = squareCardState(car.square)
            const wording = state === 'NOT_CREATED'
              ? { kind: 'CREATE_DRAFT' as const, label: 'Create Square draft', title: 'Make the draft invoice in Square. Nothing is sent to the payer.' }
              : state === 'DRAFT'
                ? { kind: 'SEND_INVOICE' as const, label: 'Send Square invoice', title: 'Square e-mails the invoice to the payer' }
                : null
            return (
              <span className="flex items-center justify-end gap-1" data-testid="ar-square-actions">
                {wording && (
                  <TmsButton size="sm" variant="primary" aria-label={`${wording.label} for ${row.shipmentNumber ?? row.orderId}`}
                    disabled={busy || !canRelease || squareBusyId != null} title={canRelease ? wording.title : BILLING_GRANT_MESSAGE}
                    onClick={() => onSquareAction?.(wording.kind, row)}>
                    {squareBusyId === row.shipmentId ? 'Working…' : wording.label}
                  </TmsButton>
                )}
                {onMarkInvoiced && (
                  <TmsButton size="sm" aria-label={`Mark ${row.shipmentNumber ?? row.orderId} invoiced without e-mailing`}
                    disabled={busy || !canRelease} title={canRelease ? 'Move to Invoiced without e-mailing anyone' : BILLING_GRANT_MESSAGE} onClick={() => onMarkInvoiced([row.orderId])}>
                    Mark invoiced
                  </TmsButton>
                )}
              </span>
            )
          }
          const error = invoiceErrors?.get(row.orderId)
          if (error) {
            return (
              <span className="flex items-center justify-end gap-1">
                <TmsBadge tone="red" title={error}>Invoice not made</TmsBadge>
                {onMarkInvoiced && !throughOtr(row) && (
                  <TmsButton size="sm" aria-label={`Mark ${row.shipmentNumber ?? row.orderId} invoiced without e-mailing`}
                    disabled={busy || !canRelease} title={canRelease ? 'Move to Invoiced without e-mailing anyone' : BILLING_GRANT_MESSAGE} onClick={() => onMarkInvoiced([row.orderId])}>
                    Mark invoiced
                  </TmsButton>
                )}
                <TmsButton size="sm" aria-label={`Retry the invoice for ${row.shipmentNumber ?? row.orderId}`}
                  disabled={busy || !canRelease} title={canRelease ? error : BILLING_GRANT_MESSAGE} onClick={() => onRetryInvoice?.(row.orderId)}>
                  Retry
                </TmsButton>
              </span>
            )
          }
          if (row.reasons.length > 0) return <span className="tms-muted text-xs" title={row.reasons.join('\n')}>Not ready</span>
          return <span className="tms-muted text-xs" title={canRelease ? undefined : BILLING_GRANT_MESSAGE}>{invoicesRunning?.has(row.orderId) || canRelease ? 'Making invoice…' : 'Invoice pending'}</span>
        }
        if (!inv) return null
        return (
          <span className="flex items-center justify-end gap-1">
            {canRemind(row) && onPastDue && (
              <button type="button" className="tms-icon-btn tms-icon-btn-plain" aria-label={`Send a past due reminder for invoice ${inv.number}`} title="Send past due reminder" data-testid="ar-row-reminder"
                onClick={() => onPastDue(remindGroups([row]))}><Mail size={15} /></button>
            )}
            <button type="button" className="tms-icon-btn tms-icon-btn-plain" aria-label={`Documents for PRO ${row.shipmentNumber ?? row.shipmentId}`} title="POD and rate confirmation: replace or delete" data-testid="ar-docs-open" onClick={() => onDocs(row)}><FileText size={15} /></button>
            <button type="button" className="tms-icon-btn tms-icon-btn-plain" aria-label={`View or edit invoice ${inv.number}`} title="Open invoice" onClick={() => onEdit(inv)}><Eye size={15} /></button>
          </span>
        )
      }
      default:
        return columns.find((c) => c.key === key)?.text(row) ?? null
    }
  }

  // Drafts (auto-generated, not sent) ticked in Ready to invoice: the review carousel's batch.
  // Factored drafts are never e-mailed: their next step is batch Factor (Ryne 2026-11-14).
  // Ticked loads still waiting for an invoice (no invoice yet, not a factoring-queue-only row, not billed through OTR): what Mark invoiced can move.
  const markableRows = rows.filter((row) => !row.invoice && !isQueueOnlyRow(row) && !throughOtr(row) && selected.includes(row.orderId))
  const holdableRows = rows.filter((row) => row.status === 'READY' && row.shipmentId && selected.includes(row.orderId) && !holdOf(row))
  const selectedDrafts = rows.filter((row) => row.invoice && !throughOtr(row) && selected.includes(row.orderId)).map((row) => row.invoice as InvoiceRecord)
  const actions = (
    <>
      {groupControl}
      {ready && (
        <div className="tms-batch-actions" data-active={selected.length > 0 ? 'true' : undefined}>
          <span className="text-sm tms-muted">
            {selected.length} selected{selected.length > BATCH_GENERATE_LIMIT ? ` — ${BATCH_GENERATE_LIMIT} at a time` : ''}
          </span>
          <TmsButton
            variant="primary"
            aria-label="Batch generate invoices"
            disabled={busy || selected.length === 0 || selected.length > BATCH_GENERATE_LIMIT || !canRelease}
            title={canRelease ? undefined : BILLING_GRANT_MESSAGE}
            onClick={onBatchGenerate}
          >
            Batch generate
          </TmsButton>
          {onMarkInvoiced && (
            <TmsButton
              aria-label="Mark selected loads invoiced without e-mailing"
              data-testid="batch-mark-invoiced"
              disabled={busy || !canRelease || markableRows.length === 0 || markableRows.length > BATCH_GENERATE_LIMIT}
              title={!canRelease ? BILLING_GRANT_MESSAGE : markableRows.length === 0
                ? 'Tick loads waiting for an invoice to move them to Invoiced without sending anything'
                : 'Moves them to Invoiced without e-mailing the customer or OTR'}
              onClick={() => onMarkInvoiced(markableRows.map((row) => row.orderId))}
            >
              Mark invoiced (no e-mail){markableRows.length ? ` (${markableRows.length})` : ''}
            </TmsButton>
          )}
          <TmsButton
            aria-label="Hold selected loads from invoicing"
            data-testid="batch-hold"
            disabled={busy || !canRelease || holdableRows.length === 0}
            title={holdableRows.length === 0 ? 'Tick loads to keep from being invoiced until you remove the hold' : 'Keep these from being invoiced, factored or e-mailed until the hold is removed'}
            onClick={() => onHold(holdableRows)}
          >
            Hold{holdableRows.length ? ` (${holdableRows.length})` : ''}
          </TmsButton>
          <TmsButton
            variant="primary"
            aria-label="Factor selected loads with OTR"
            data-testid="batch-factor"
            disabled={busy || !canRelease || factorReadyRows.length === 0 || factorReadyRows.length > BATCH_FACTOR_LIMIT || !onBatchFactor}
            title={factorReadyRows.length === 0
              ? 'Tick factored loads that are Ready to factor ✓; you confirm before anything goes to OTR'
              : factorReadyRows.length > BATCH_FACTOR_LIMIT ? `${BATCH_FACTOR_LIMIT} at a time` : undefined}
            onClick={() => onBatchFactor?.(factorReadyRows)}
          >
            <Landmark size={14} /> Factor {factorReadyRows.length || ''}
          </TmsButton>
          <TmsButton
            variant="primary"
            aria-label="Review and send selected invoices"
            disabled={busy || !canRelease || selectedDrafts.length === 0}
            title={selectedDrafts.length === 0 ? 'Tick invoices to send; you review each one before anything goes out' : undefined}
            onClick={() => onReview(selectedDrafts)}
          >
            <Mail size={14} /> Send {selectedDrafts.length || ''} invoice{selectedDrafts.length === 1 ? '' : 's'}
          </TmsButton>
        </div>
      )}
      {invoiced && onPastDue && (
        <div className="tms-batch-actions" data-active={remindSelected.length > 0 ? 'true' : undefined}>
          <TmsButton
            aria-label="Send past due reminders for selected invoices"
            data-testid="batch-reminder"
            disabled={busy || remindSelected.length === 0}
            title={remindSelected.length === 0 ? 'Tick past-due invoices; you preview each customer\'s e-mail before anything goes out' : undefined}
            onClick={() => onPastDue(remindGroups(remindSelected))}
          >
            <Mail size={14} /> Past due reminder{remindSelected.length ? ` (${remindSelected.length})` : ''}
          </TmsButton>
          {onOtrOffset && (
            <>
              <TmsButton
                aria-label="Flag selected invoices as offset by OTR"
                data-testid="batch-otr-offset"
                disabled={busy || offsetSelected.length === 0}
                title={offsetSelected.length === 0 ? 'Tick invoices OTR Solutions offset; you type what they told you. No money moves.' : 'Internal marker only: nothing is sent and no balance changes'}
                onClick={() => onOtrOffset(offsetSelected.map((row) => row.invoiceId as string), false)}
              >
                Flag OTR offset{offsetSelected.length ? ` (${offsetSelected.length})` : ''}
              </TmsButton>
              {offsetSelected.some((row) => row.invoice?.otrOffset) && (
                <TmsButton
                  variant="ghost"
                  aria-label="Clear the OTR offset flag on selected invoices"
                  data-testid="batch-otr-offset-clear"
                  disabled={busy}
                  onClick={() => onOtrOffset(offsetSelected.filter((row) => row.invoice?.otrOffset).map((row) => row.invoiceId as string), true)}
                >
                  Clear OTR offset
                </TmsButton>
              )}
            </>
          )}
        </div>
      )}
      {invoiced && (
        <span className="text-sm tms-muted" data-testid="payments-recorded-note">Payments are recorded in Payments Received.</span>
      )}
      {status === 'PAID' && (
        <>
          <TmsSelect aria-label="Paid in" value={month} onChange={(e) => onMonth(e.target.value)}>
            {months.map((ym) => <option key={ym} value={ym}>{monthLabel(ym)}</option>)}
          </TmsSelect>
          {paidLoading && <span className="text-sm tms-muted">Loading…</span>}
        </>
      )}
    </>
  )

  const totals = groupTotals(rows)
  const kpis = [
    { label: ready ? 'Shipments' : 'Invoices', value: totals.count },
    { label: ready ? 'To invoice' : 'Amount', value: formatCents(totals.amountCents) },
    ...(invoiced
      ? [
        { label: 'Open balance', value: formatCents(totals.balanceCents) },
        { label: 'Past due', value: rows.filter((r) => (r.daysPastDue ?? 0) > 0).length, tone: 'bad' as const },
        { label: 'Short paid', value: rows.filter((r) => r.shortPaid).length, tone: 'warn' as const },
        { label: 'Not sent', value: rows.filter((r) => !r.sentAt && !throughOtr(r)).length, tone: 'warn' as const },
      ]
      : []),
    ...(ready ? [{ label: 'Blocked', value: rows.filter((r) => r.reasons.length > 0).length, tone: 'warn' as const }] : []),
  ]

  const gridId = ready ? 'ar-queue-ready' : invoiced ? 'ar-queue-invoiced' : 'ar-queue-paid'
  return view<ArQueueRow>({
    actions,
    banner,
    grid: {
      gridId,
      label: AR_QUEUE_STATUS_LABEL[status],
      columns,
      // OTR no buy arrived after people saved their column layouts: it is put into each one once, beside Customer.
      introduceColumns: [{ key: 'noBuy', after: 'customer' }],
      rows,
      rowKey: (row) => row.key,
      selection: ready || invoiced ? { ids: selected, idOf: (row) => row.orderId, filename: ready ? 'ready-to-invoice-selected' : 'invoiced-selected' } : undefined,
      renderCell,
      cardLayout: { title: 'shipment', party: 'customer', amount: invoiced ? 'balance' : 'amount', pills: ready ? ['factorReady'] : ['status'] },
      empty: ready
        ? 'Nothing released is waiting to be invoiced.'
        : invoiced ? 'No invoice has an open balance.' : `Nothing was collected in ${monthLabel(month)}.`,
      kpis,
      group: groupBy === 'none' ? undefined : {
        keyOf: (row) => groupKeyOf(row, groupBy),
        order: (shown, sorted) => orderByGroup(shown, groupBy, sorted),
        header: (key, shown) => {
          const t = groupTotals(shown)
          const customerId = groupBy === 'customer' ? shown.find((r) => r.customerId)?.customerId ?? null : null
          const dtp = customerId
            ? (status === 'PAID'
              ? averageDaysToPay(shown.map((r) => settlement(r)).filter((x): x is NonNullable<typeof x> => x != null))
              : paymentFacts.daysToPayByCustomer.get(customerId))
            : undefined
          return (
            <span className="flex items-center gap-3" data-testid="ar-group-head">
              <strong>{key}</strong>
              <span className="tms-muted">{t.count} {ready ? 'shipment' : 'invoice'}{t.count === 1 ? '' : 's'}</span>
              <span>{formatCents(t.amountCents)}</span>
              {invoiced && <span className="tms-muted">{formatCents(t.balanceCents)} open</span>}
              {dtp && <span className="tms-muted" data-testid="ar-group-days-to-pay" title={status === 'PAID' ? 'Invoices shown on this tab' : 'All of this customer\'s paid invoices'}>{daysToPayText(dtp)}</span>}
              {invoiced && customerId && onStatement && t.balanceCents > 0 && (
                <button type="button" className="tms-link text-sm" data-testid="ar-group-statement"
                  onClick={(e) => { e.stopPropagation(); onStatement(customerId, key) }}>
                  Email aging report
                </button>
              )}
              {invoiced && customerId && onPastDue && (() => {
                const groups = remindGroups(shown)
                return groups.length > 0 ? (
                  <button type="button" className="tms-link text-sm" data-testid="ar-group-reminder"
                    onClick={(e) => { e.stopPropagation(); onPastDue(groups) }}>
                    Past due reminder
                  </button>
                ) : null
              })()}
            </span>
          )
        },
      },
    },
  })
}

/* ── Aging ───────────────────────────────────────────────────────────────── */

function agingView({
  errorBanner, aging, onCsv, customerById, statementSelected, onStatementSelect, onStatement, onBulkStatements, busy,
  report, onPreview, onOpenInvoice,
}: {
  errorBanner: ReactNode
  aging: AgingSummary
  onCsv: () => void
  customerById: Map<string, CustomerRecord>
  statementSelected: string[]
  onStatementSelect: (ids: string[]) => void
  onStatement: (customerId: string, customerName: string) => void
  onBulkStatements: () => void
  busy: boolean
  report: AgingReport
  onPreview: (customerId: string, customerName: string) => void
  onOpenInvoice: (invoiceId: string) => void
}): ListView {
  type Row = AgingSummary['byCustomer'][number]
  const columns: Array<Col<Row>> = [
    {
      key: 'select', header: '', text: () => '', fixed: true, filter: false, sortable: false, width: 32,
      // Select all: the customers the table shows, for the bulk aging report.
      renderHeader: (shown) => <SelectAllBox ids={shown.map((row) => row.customerId)} selected={statementSelected} onSelect={onStatementSelect} noun="customers" />,
    },
    { key: 'customer', header: 'Customer', group: 'Customer', text: (row) => row.customerName || row.customerId },
    ...AR_AGING_BUCKETS.map((b) => moneyCol<Row>(b, AR_AGING_BUCKET_LABEL[b], (row) => row.byBucket[b], 'Buckets')),
    moneyCol<Row>('total', 'Total', (row) => row.totalCents, 'Buckets'),
    {
      key: 'late', header: 'Late', group: 'Late', align: 'right',
      text: (row) => String(row.lateCount || '—'), sortValue: (row) => row.lateCount,
      filter: 'number', numberOf: (row) => row.lateCount,
    },
    {
      key: 'oldest', header: 'Oldest', group: 'Late', align: 'right',
      text: (row) => (row.oldestDays ? `${row.oldestDays}d` : '—'), sortValue: (row) => row.oldestDays,
      filter: 'number', numberOf: (row) => row.oldestDays, numberUnit: 'days',
    },
    {
      key: 'lastStatement', header: 'Last aging report', group: 'Customer',
      text: (row) => {
        const at = customerById.get(row.customerId)?.agingStatementSentAt
        return at ? formatDay(chicagoDateStr(at)) : 'Never'
      },
      sortValue: (row) => customerById.get(row.customerId)?.agingStatementSentAt ?? '',
    },
    { key: 'statement', header: '', text: () => '', fixed: true, filter: false, sortable: false, width: 150 },
  ]
  const renderCell = (row: Row, key: string): ReactNode => {
    if (key === 'select') {
      return (
        <input
          type="checkbox"
          aria-label={`Select ${row.customerName || row.customerId}`}
          checked={statementSelected.includes(row.customerId)}
          onChange={() => onStatementSelect(statementSelected.includes(row.customerId)
            ? statementSelected.filter((id) => id !== row.customerId)
            : [...statementSelected, row.customerId])}
        />
      )
    }
    if (key === 'statement') {
      return (
        <TmsButton size="sm" aria-label={`Email aging report to ${row.customerName || row.customerId}`} disabled={busy}
          onClick={() => onStatement(row.customerId, row.customerName || row.customerId)}>
          <Mail size={12} /> Email aging report
        </TmsButton>
      )
    }
    // Every other column is plain text: DenseGrid draws what renderCell returns and does not fall
    // back to the column's text, so returning undefined here left every cell blank.
    return columns.find((c) => c.key === key)?.text(row) ?? null
  }

  return view<Row>({
    actions: (
      <>
        <TmsButton aria-label="Email aging reports to selected" disabled={busy || statementSelected.length === 0} onClick={onBulkStatements}>
          <Mail size={14} /> Email aging reports{statementSelected.length ? ` (${statementSelected.length})` : ''}
        </TmsButton>
        <TmsButton aria-label="Download aging CSV" onClick={onCsv}>
          <Download size={14} /> CSV
        </TmsButton>
      </>
    ),
    banner: (
      <>
        {errorBanner}
        <p className="text-sm tms-muted">
          Aged from the invoice date, the same as the statement the customer receives. Past due counts from the due date.
          Open a customer to see their invoices. Preview email shows exactly what would go out and sends nothing.
          Factored (OTR) invoices are counted here but left off the customer's statement: OTR collects them.
        </p>
      </>
    ),
    body: (
      <AgingReportTable
        report={report}
        onOpenInvoice={onOpenInvoice}
        onPreview={onPreview}
        onStatement={onStatement}
        selected={statementSelected}
        onSelect={onStatementSelect}
        busy={busy}
      />
    ),
    grid: {
      gridId: 'ar-aging',
      label: 'Aging by customer',
      columns,
      rows: aging.byCustomer,
      rowKey: (row) => row.customerId,
      renderCell,
      cardLayout: { title: 'customer', amount: 'total' },
      empty: 'Nothing is owed.',
    },
  })
}
