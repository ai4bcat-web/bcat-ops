// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, render, screen, waitFor, act } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router-dom'
import { computeLegacyMonth, LEGACY_SCHEMA_VERSION, reduceLegacy, type LegacyMonthPayload, type LegacyLoadLite } from '@/lib/dashboardRollupLegacy'
import { monthsCovering } from '@/lib/shipmentWindows'
import type { RawRollupRow } from '@/lib/dashboardRollupClient'
import type { Driver, Load } from '@/types'
import { legacyKpisFromLoads, legacyWindow, type DateRangeKey } from './legacyKpiMath'

const NOW = '2026-11-04T18:00:00Z'

const readRollupRows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dashboardRollupClient', async (orig) => ({
  ...(await orig() as object),
  readRollupRows,
}))
vi.mock('@/lib/apiClient', () => ({}))
vi.mock('@/hooks/useFactoringItems', () => ({ useFactoringItems: () => ({ items: [], loading: false }) }))
vi.mock('@/hooks/useOpenInvoices', () => ({ useOpenInvoices: () => ({ invoices: [], loading: false, error: null, refresh: vi.fn() }) }))
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ hasPageAccess: () => true }) }))
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }))
vi.mock('./VendorApCard', () => ({ VendorApCard: () => null }))
vi.mock('./OpenLoadsStrip', () => ({ OpenLoadsStrip: () => <div data-testid="widget-OpenLoadsStrip" /> }))
vi.mock('./LaneMapCard', () => ({ LaneMapCard: () => <div data-testid="widget-LaneMapCard" /> }))
vi.mock('./LoadStatusCard', () => ({ LoadStatusCard: ({ delivered }: { delivered: number | null }) => <div data-testid="widget-LoadStatusCard" data-delivered={delivered ?? ''} /> }))
vi.mock('./WeeklyVolumeCard', () => ({ WeeklyVolumeCard: () => <div data-testid="widget-WeeklyVolumeCard" /> }))
vi.mock('./DeliveryToReviewCard', () => ({ DeliveryToReviewCard: () => <div data-testid="widget-DeliveryToReviewCard" /> }))
vi.mock('./LocalFleetCostShareCard', () => ({ LocalFleetCostShareCard: () => <div data-testid="widget-LocalFleetCostShareCard" /> }))
vi.mock('./YearProfitWidget', () => { return { YearProfitWidget: () => <div data-testid="widget-YearProfitWidget" /> } })
vi.mock('./DriverLeaderboardWidget', () => { return { DriverLeaderboardWidget: () => <div data-testid="widget-DriverLeaderboardWidget" /> } })
vi.mock('./DieselPriceWidget', () => { return { DieselPriceWidget: () => <div data-testid="widget-DieselPriceWidget" /> } })
vi.mock('./ComplianceAlertsWidget', () => { return { ComplianceAlertsWidget: () => <div data-testid="widget-ComplianceAlertsWidget" /> } })
vi.mock('./BrokerageDashboardPage', () => { return { BrokerageSection: () => <div data-testid="widget-BrokerageSection" /> } })
vi.mock('./RepairInvoicesWidget', () => { return { RepairInvoicesWidget: () => <div data-testid="widget-RepairInvoicesWidget" /> } })
vi.mock('./AccountingSection', () => ({ ReceivablesCard: () => <div data-testid="widget-ReceivablesCard" />, PayablesCard: () => <div data-testid="widget-PayablesCard" /> }))

const { useAppStore } = await import('@/store/useAppStore')
const { useLegacyDashboardKpis, usableLegacyRows } = await import('./useLegacyDashboardKpis')
const { DashboardPage } = await import('./DashboardPage')

const drivers = [
  { id: 'ivan', fleetGroup: 'COMPANY', driverType: 'COMPANY' },
  { id: 'oo', fleetGroup: 'AMAZON', driverType: 'OWNER_OPERATOR' },
  { id: 'box', fleetGroup: 'BOX_TRUCK', driverType: 'COMPANY' },
  { id: 'brk', type: 'broker' },
] as unknown as Driver[]

// Midday UTC: the same calendar day in Chicago and in the browser's zone. A load counts on its DELIVERY day (the first
// ten characters of deliveryAppt, as on Finances), so the store arithmetic and the rollup are comparable in any CI zone.
const PICKUPS = [
  '2026-07-14T17:00:00Z', '2026-08-18T17:00:00Z', '2026-09-28T17:00:00Z', '2026-10-05T17:00:00Z', '2026-10-27T17:00:00Z', '2026-10-30T17:00:00Z',
  '2026-11-02T17:00:00Z', '2026-11-03T17:00:00Z', '2026-11-04T17:00:00Z', '2026-11-12T17:00:00Z',
]
const PAIRS: Array<[string | null, string | null]> = [['ivan', 'ivan'], ['oo', null], [null, 'box'], ['brk', 'ivan'], [null, 'brk'], [null, null]]

const DAY_MS = 86_400_000
const plusDays = (iso: string, n: number) => new Date(Date.parse(iso) + n * DAY_MS).toISOString()

function fixture() {
  const loads: Load[] = []
  for (let i = 0; i < 48; i++) {
    const pickup = PICKUPS[i % PICKUPS.length]!
    const [p, d] = PAIRS[i % PAIRS.length]!
    const voided = i % 13 === 0
    // Delivered the next day, a few a month later, and some with no delivery date (in no period).
    const delivery = i % 7 === 6 ? undefined : plusDays(pickup, i % 9 === 8 ? 35 : 1)
    loads.push({
      id: `l${i}`, shipmentId: `s${i}`, pickupAppt: pickup, deliveryAppt: delivery, pickupDriverId: p ?? undefined, deliveryDriverId: d ?? undefined,
      rate: i % 4 === 0 ? undefined : 100_000 + i, voidedAt: voided ? 'v' : undefined,
    } as unknown as Load)
  }
  return { loads }
}

/** The month before the one `from` is in, from its first day: where the exact path starts reading loads. */
function loadFromOf(from: string): string {
  const [y = 0, m = 1] = from.slice(0, 7).split('-').map(Number)
  return m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`
}

async function legacyRows(rows: ReturnType<typeof fixture>, months: string[], computedAt: string): Promise<RawRollupRow[]> {
  const src = {
    loadsDeliveredIn: async (m: string) => rows.loads.filter((l) => (l.deliveryAppt ?? '').startsWith(m)) as unknown as LegacyLoadLite[],
  }
  return Promise.all(months.map(async (m) => ({
    id: `LG:${m}`, kind: 'LG', periodKey: m, schemaVersion: LEGACY_SCHEMA_VERSION, computedAt,
    payload: await computeLegacyMonth(src, m) as LegacyMonthPayload,
  })))
}

const ranges: DateRangeKey[] = ['today', 'this-week', 'this-month', 'this-quarter']

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(NOW))
  sessionStorage.clear()
  readRollupRows.mockReset()
})
afterEach(() => { vi.useRealTimers() })

function seedStore(over: Record<string, unknown> = {}) {
  useAppStore.setState({
    drivers, loads: [], loadedMonths: new Set<string>(), isLoading: false,
    ensureLoadRange: vi.fn(async () => undefined), loadReferenceData: vi.fn(async () => undefined),
    ...over,
  } as never)
}

describe('rollup reduction equals the store arithmetic', () => {
  it.each(ranges)('%s: same figures, previous-period deltas, broker delivery-driver rule, unrated, revenueConnected', async (key) => {
    const rows = fixture()
    const win = legacyWindow(key, new Date(NOW))
    const months = monthsCovering(win.prevFrom, win.to, 0)
    const payloads = (await legacyRows(rows, months, NOW)).map((r) => r.payload as LegacyMonthPayload)
    const rolled = reduceLegacy(payloads, win, drivers)
    const exact = legacyKpisFromLoads(rows.loads, drivers, win)
    expect(rolled).toEqual(exact)
    expect(exact.totalLoads).toBeGreaterThan(0)
    if (key !== 'today') expect(exact.brokerLoads).toBeGreaterThan(0)
  })
})

describe('useLegacyDashboardKpis', () => {
  it('paints nothing until the rows land, then the rollup figures without touching the load window', async () => {
    const rows = fixture()
    const win = legacyWindow('this-month', new Date(NOW))
    const months = monthsCovering(win.prevFrom, win.to, 0)
    const data = await legacyRows(rows, months, '2026-11-04T17:55:00Z')
    let resolve!: (r: RawRollupRow[]) => void
    readRollupRows.mockReturnValue({ fresh: new Promise<RawRollupRow[]>((r) => { resolve = r }) })
    seedStore()
    const ensure = useAppStore.getState().ensureLoadRange as ReturnType<typeof vi.fn>
    const { result } = renderHook(() => useLegacyDashboardKpis('this-month'))
    expect(result.current).toMatchObject({ kpis: null, state: 'loading' })
    await act(async () => { resolve(data) })
    expect(result.current.state).toBe('ready')
    expect(result.current.source).toBe('rollup')
    expect(result.current.asOf).toBe('2026-11-04T17:55:00Z')
    expect(result.current.kpis).toEqual(legacyKpisFromLoads(rows.loads, drivers, win))
    expect(ensure).not.toHaveBeenCalled()
  })

  it('labels a 15-minute-old hot row stale, and a 40-minute-old one is not trusted: exact path, window ensured', async () => {
    const rows = fixture()
    const win = legacyWindow('this-month', new Date(NOW))
    const months = monthsCovering(win.prevFrom, win.to, 0)
    readRollupRows.mockReturnValue({ fresh: legacyRows(rows, months, '2026-11-04T17:45:00Z') })
    seedStore()
    const a = renderHook(() => useLegacyDashboardKpis('this-month'))
    await waitFor(() => expect(a.result.current.state).toBe('stale'))
    a.unmount()

    readRollupRows.mockReturnValue({ fresh: legacyRows(rows, months, '2026-11-04T17:20:00Z') })
    seedStore({ loads: rows.loads })
    const ensure = useAppStore.getState().ensureLoadRange as ReturnType<typeof vi.fn>
    const b = renderHook(() => useLegacyDashboardKpis('this-month'))
    await waitFor(() => expect(ensure).toHaveBeenCalledWith(loadFromOf(win.prevFrom), win.to))
    // The window is not in yet: still no figures, never zeros.
    expect(b.result.current).toMatchObject({ kpis: null, state: 'loading' })
    act(() => { useAppStore.setState({ loadedMonths: new Set(monthsCovering(loadFromOf(win.prevFrom), win.to, 1)) }) })
    expect(b.result.current.source).toBe('live')
    expect(b.result.current.state).toBe('ready')
    expect(b.result.current.kpis).toEqual(legacyKpisFromLoads(rows.loads, drivers, win))
  })

  it('a missing or other-schema month falls back; a quarter read to date reaches no later than the current month', async () => {
    const rows = fixture()
    const win = legacyWindow('this-quarter', new Date(NOW))
    const months = monthsCovering(win.prevFrom, win.to, 0)
    expect(months.at(-1)).toBe('2026-11')
    const data = (await legacyRows(rows, months.filter((m) => m <= '2026-11'), NOW))
    readRollupRows.mockReturnValue({ fresh: Promise.resolve(data) })
    seedStore()
    const ok = renderHook(() => useLegacyDashboardKpis('this-quarter'))
    await waitFor(() => expect(ok.result.current.source).toBe('rollup'))
    ok.unmount()

    readRollupRows.mockReturnValue({ fresh: Promise.resolve(data.map((r) => (r.id === 'LG:2026-10' ? { ...r, schemaVersion: 99 } : r))) })
    seedStore()
    const ensure = useAppStore.getState().ensureLoadRange as ReturnType<typeof vi.fn>
    renderHook(() => useLegacyDashboardKpis('this-quarter'))
    await waitFor(() => expect(ensure).toHaveBeenCalled())
  })

  it('names what the badges are read against: the same days of the previous period', async () => {
    readRollupRows.mockReturnValue({ fresh: new Promise<RawRollupRow[]>(() => undefined) })
    seedStore()
    // NOW is Nov 4: the month so far is Nov 1-4, read against Oct 1-4.
    expect(renderHook(() => useLegacyDashboardKpis('this-month')).result.current.compareLabel).toBe('vs. Oct 1–4')
    expect(renderHook(() => useLegacyDashboardKpis('today')).result.current.compareLabel).toBe('vs. yesterday')
    expect(renderHook(() => useLegacyDashboardKpis('this-quarter')).result.current.compareLabel).toBe('vs. Jul 1 – Aug 4')
  })

  it('a cached paint that the fresh read confirms never flips', async () => {
    const rows = fixture()
    const win = legacyWindow('this-month', new Date(NOW))
    const months = monthsCovering(win.prevFrom, win.to, 0)
    const data = await legacyRows(rows, months, '2026-11-04T17:58:00Z')
    readRollupRows.mockReturnValue({ value: data, fresh: Promise.resolve(data) })
    seedStore()
    const { result } = renderHook(() => useLegacyDashboardKpis('this-month'))
    await waitFor(() => expect(result.current.state).toBe('ready'))
    expect(result.current.flips).toBe(0)
  })

  it('reload seed paints before the read returns, and is dropped when the rollup is unusable', async () => {
    const rows = fixture()
    const win = legacyWindow('this-month', new Date(NOW))
    const months = monthsCovering(win.prevFrom, win.to, 0)
    const data = await legacyRows(rows, months, '2026-11-04T17:58:00Z')
    readRollupRows.mockReturnValue({ fresh: Promise.resolve(data) })
    seedStore()
    const first = renderHook(() => useLegacyDashboardKpis('this-month'))
    await waitFor(() => expect(first.result.current.source).toBe('rollup'))
    first.unmount()

    readRollupRows.mockReturnValue({ fresh: new Promise(() => undefined) })
    const second = renderHook(() => useLegacyDashboardKpis('this-month'))
    expect(second.result.current.source).toBe('cache')
    expect(second.result.current.kpis).toEqual(legacyKpisFromLoads(rows.loads, drivers, win))
  })
})

describe('empty LG rows (the stage-3 incident)', () => {
  const emptyRow = (m: string): RawRollupRow => ({
    id: `LG:${m}`, kind: 'LG', periodKey: m, schemaVersion: LEGACY_SCHEMA_VERSION, computedAt: NOW,
    payload: { v: 1, days: {} }, sourceCounts: { shipments: 0 },
  })

  it('rows computed from an empty Shipment table are not trusted: exact path shows the store loads, not zeros', async () => {
    const rows = fixture()
    const win = legacyWindow('this-month', new Date(NOW))
    const months = monthsCovering(win.prevFrom, win.to, 0)
    readRollupRows.mockReturnValue({ fresh: Promise.resolve(months.map(emptyRow)) })
    seedStore({ loads: rows.loads, loadedMonths: new Set(monthsCovering(loadFromOf(win.prevFrom), win.to, 1)) })
    const { result } = renderHook(() => useLegacyDashboardKpis('this-month'))
    await waitFor(() => expect(result.current.source).toBe('live'))
    const exact = legacyKpisFromLoads(rows.loads, drivers, win)
    expect(exact.totalLoads).toBeGreaterThan(0)
    expect(result.current.kpis).toEqual(exact)
    expect(result.current.kpis?.totalLoads).not.toBe(0)
  })
})

describe('usableLegacyRows', () => {
  const NOW_MS = Date.parse(NOW)
  const lg = (month: string, extra: Partial<RawRollupRow> = {}): RawRollupRow => ({
    id: `LG:${month}`, kind: 'LG', periodKey: month, schemaVersion: LEGACY_SCHEMA_VERSION, computedAt: NOW,
    payload: { v: 1, days: { [`${month}-02`]: {} } }, ...extra,
  })

  it('a month with no counted days is not trusted, however it was computed', () => {
    expect(usableLegacyRows([lg('2026-10', { payload: { v: 1, days: {} } })], ['2026-10'], NOW_MS)).toBeNull()
  })

  it('a month with days stays usable, with or without sourceCounts', () => {
    expect(usableLegacyRows([lg('2026-10')], ['2026-10'], NOW_MS)?.payloads).toHaveLength(1)
    expect(usableLegacyRows([lg('2026-10', { sourceCounts: { shipments: 3, loads: 4 } })], ['2026-10'], NOW_MS)?.payloads).toHaveLength(1)
  })

  it('a stored v1 row (counted by pickup day) is never read as delivery figures', () => {
    expect(usableLegacyRows([lg('2026-10', { schemaVersion: 1 })], ['2026-10'], NOW_MS)).toBeNull()
  })

  it('an empty-source row is not trusted even when its payload has days', () => {
    expect(usableLegacyRows([lg('2026-10', { sourceCounts: { shipments: 0 } })], ['2026-10'], NOW_MS)).toBeNull()
  })
})

describe('DashboardPage', () => {
  it('shows skeletons and no 0-load figure until the KPIs are final; widgets mount only after', async () => {
    const rows = fixture()
    const win = legacyWindow('this-month', new Date(NOW))
    const months = monthsCovering(win.prevFrom, win.to, 0)
    const data = await legacyRows(rows, months, NOW)
    let resolve!: (r: RawRollupRow[]) => void
    readRollupRows.mockReturnValue({ fresh: new Promise<RawRollupRow[]>((r) => { resolve = r }) })
    seedStore()
    render(<MemoryRouter><DashboardPage /></MemoryRouter>)
    const kpis = screen.getByTestId('legacy-kpis')
    expect(kpis).toHaveAttribute('data-state', 'loading')
    expect(kpis.querySelectorAll('[aria-busy="true"]')).toHaveLength(3)
    expect(screen.getByTestId('legacy-kpis-all')).toHaveAttribute('data-state', 'loading')
    expect(screen.queryByText('Total Loads')).toBeInTheDocument() // skeleton label only
    expect(screen.queryByTestId('widget-YearProfitWidget')).toBeNull()
    expect(screen.queryByTestId('widget-LocalFleetCostShareCard')).toBeNull()

    await act(async () => { resolve(data) })
    expect(screen.getByTestId('legacy-kpis')).toHaveAttribute('data-state', 'ready')
    expect(screen.getByTestId('legacy-kpis')).toHaveAttribute('data-source', 'rollup')
    expect(screen.getByTestId('legacy-kpis').querySelectorAll('[aria-busy="true"]')).toHaveLength(0)
    expect(screen.getByTestId('legacy-kpis-all')).toHaveAttribute('data-state', 'ready')
    expect(screen.getByTestId('widget-YearProfitWidget')).toBeInTheDocument()
    expect(screen.getByTestId('widget-LocalFleetCostShareCard')).toBeInTheDocument()
    // The chart row mounts with the other widgets, and the status ring is handed the Total loads card's own count.
    expect(screen.getByTestId('widget-LaneMapCard')).toBeInTheDocument()
    expect(screen.getByTestId('widget-WeeklyVolumeCard')).toBeInTheDocument()
    expect(screen.getByTestId('widget-LoadStatusCard').getAttribute('data-delivered')).not.toBe('')
    expect(screen.getByTestId('legacy-asof')).toHaveTextContent(/as of/)
  })
})
