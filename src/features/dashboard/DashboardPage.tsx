import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Package, DollarSign, Fuel,
  RefreshCw, Plus, Wrench, Sparkles,
} from 'lucide-react'
import type { RevenueSplit, LoadsSplit } from '@/lib/revenueByFleet'
import { TZ } from '@/lib/date'
import { ComplianceAlertsWidget } from './ComplianceAlertsWidget'
import { VendorApCard } from './VendorApCard'
import { DriverLeaderboardWidget } from './DriverLeaderboardWidget'
import { YearProfitWidget } from './YearProfitWidget'
import { TruckDayProfitWidget } from './TruckDayProfitWidget'
import { LocalFleetCostShareCard } from './LocalFleetCostShareCard'
import { useAuth } from '@/hooks/useAuth'
import { TmsScrollPage } from '@/features/tms/kit/TmsScrollPage'
import { useLegacyDashboardKpis, type DateRangeKey } from './useLegacyDashboardKpis'
import { useFuelTransactions } from '@/hooks/useFuelTransactions'
import { fuelSpend, fuelingTrucks, fuelTrend, type FuelFleet } from '@/lib/fuelSpend'
import { BrokerageSection } from './BrokerageDashboardPage'
import { LazyWidget } from './LazyWidget'
import { Sparkline, type TrendPoint } from './Sparkline'
import { useLegacyTrend } from './useLegacyTrend'
import { PayablesCard, ReceivablesCard } from './AccountingSection'
import './dashboardGrid.css'
import { DeliveryToReviewCard } from './DeliveryToReviewCard'
import { DashCard, DashChip, DashChips, Headline, SplitBar } from './DashCard'
import { OpenLoadsStrip } from './OpenLoadsStrip'
import { TruckLocationsCard } from './TruckLocationsCard'
import { dashCents } from './dashFormat'
import { useAppStore } from '@/store/useAppStore'
import { isPosted } from '@/lib/invoiceStatus'
import { maintenanceMoM, maintenanceTrend } from '@/lib/maintenanceMoM'
import { AssistantChat } from '@/features/dashboards/assistant/AssistantChat'
import { MonthOverMonthView } from './MonthOverMonthView'
import { OwnerOperatorMomCard } from './OwnerOperatorMomCard'
import { FuelDetailCard } from './FuelDetailCard'

const cents = dashCents
const money0 = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n)
const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ })


/** Maintenance spend this month to date against the same days last month (posted repair/vendor invoices by invoice date). */
function MaintenanceCard() {
  const invoices = useAppStore((s) => s.maintenanceInvoices)
  const m = useMemo(() => maintenanceMoM(invoices.filter(isPosted), todayIso()), [invoices])
  const trend = useMemo(() => maintenanceTrend(invoices.filter(isPosted), todayIso()), [invoices])
  const up = m.delta > 0
  return (
    <DashCard label="Maintenance" dept="Ivan Cartage" icon={<Wrench size={16} />} accent="var(--tms-badge-purple)">
      <Headline value={cents(m.mtd)} delta={`${m.delta >= 0 ? '+' : '−'}${cents(Math.abs(m.delta))}`} deltaDir={up ? 'down' : m.delta < 0 ? 'up' : 'neutral'} caption="Month to date" />
      <Sparkline points={trend} label="Maintenance" format={cents} color="var(--tms-badge-purple)" />
      <DashChips>
        <DashChip color="var(--tms-chart-9)" label="Same days last month" value={cents(m.lastSamePeriod)} />
        <DashChip color="var(--tms-badge-purple)" label="Last month total" value={cents(m.lastMonthTotal)} />
      </DashChips>
      <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>{m.invoices} posted invoice{m.invoices === 1 ? '' : 's'} this month</div>
    </DashCard>
  )
}

const FLEET_COLORS: Record<string, string> = {
  OWNER_OP: 'var(--tms-chart-6)', IVAN: 'var(--tms-chart-5)', BOX_TRUCK: 'var(--tms-chart-4)',
  BROKER: 'var(--tms-badge-purple)', UNASSIGNED: 'var(--tms-chart-9)',
}

/**
 * Revenue, and which fleet earned it. One total answers "how did we do"; the bar is the shape of the month and the
 * rows are the numbers. Broker-covered and driverless loads keep their own rows so the parts add up to the headline.
 */
function RevenueCard({ split, delta, deltaDir, sublabel, connected, trend }: {
  split: RevenueSplit
  delta?: string
  deltaDir: 'up' | 'down' | 'neutral'
  sublabel: string
  connected: boolean
  trend?: TrendPoint[]
}) {
  const shown = split.byBucket.filter((b) => b.revenue > 0)
  return (
    <DashCard label="Revenue" dept="Ivan Cartage" icon={<DollarSign size={16} />} accent="var(--tms-badge-green)">
      <Headline value={connected ? cents(split.total) : '$0'} delta={connected ? delta : undefined} deltaDir={deltaDir} caption={sublabel} />
      {trend && <Sparkline points={trend} label="Revenue" format={cents} color="var(--tms-badge-green)" />}
      <SplitBar parts={shown.map((b) => ({ key: b.bucket, value: b.revenue, color: FLEET_COLORS[b.bucket], title: `${b.label}: ${cents(b.revenue)}` }))} />
      <DashChips>
        {shown.map((b) => (
          <DashChip key={b.bucket} color={FLEET_COLORS[b.bucket]} label={b.label} count={b.loads} value={cents(b.revenue)} />
        ))}
      </DashChips>
      {split.unrated > 0 && (
        <div style={{ fontSize: 11.5, color: 'var(--tms-muted)' }}>
          {split.unrated} load{split.unrated === 1 ? '' : 's'} with no rate — not counted
        </div>
      )}
    </DashCard>
  )
}

/**
 * Total loads, and which fleet ran them — the same shape as the revenue card beside it. The breakdown counts every
 * load, rated or not, so it always adds to the headline.
 */
function LoadsCard({ split, delta, deltaDir, sublabel, trend }: {
  split: LoadsSplit
  delta: string
  deltaDir: 'up' | 'down' | 'neutral'
  sublabel: string
  trend?: TrendPoint[]
}) {
  const shown = split.byBucket.filter((b) => b.loads > 0)
  return (
    <DashCard label="Total loads" dept="Ivan Cartage" icon={<Package size={16} />} accent="var(--tms-chart-1)">
      <Headline value={split.total} delta={delta} deltaDir={deltaDir} caption={sublabel} />
      {trend && <Sparkline points={trend} label="Total loads" format={(v) => `${v} loads`} color="var(--tms-chart-1)" />}
      <SplitBar parts={shown.map((b) => ({ key: b.bucket, value: b.loads, color: FLEET_COLORS[b.bucket], title: `${b.label}: ${b.loads}` }))} />
      <DashChips>
        {shown.map((b) => <DashChip key={b.bucket} color={FLEET_COLORS[b.bucket]} label={b.label} value={b.loads} />)}
      </DashChips>
    </DashCard>
  )
}

const FUEL_FLEETS: { key: FuelFleet; label: string; color: string }[] = [
  { key: 'LOCAL', label: 'Ivan drivers', color: FLEET_COLORS.IVAN },
  { key: 'BOX_TRUCK', label: 'Box trucks', color: FLEET_COLORS.BOX_TRUCK },
  { key: 'OTHER', label: 'Other', color: FLEET_COLORS.UNASSIGNED },
]

/** Fuel spend this month to date (the headline) and this week, each against the same days before (fuel card transactions). */
function FuelCard() {
  const { transactions, loading } = useFuelTransactions()
  const equipment = useAppStore((st) => st.equipment)
  const f = useMemo(() => fuelSpend(transactions, todayIso()), [transactions])
  const trend = useMemo(() => fuelTrend(transactions, todayIso()), [transactions])
  const trucks = useMemo(() => {
    const byId = new Map(equipment.map((e) => [e.id, e]))
    const byUnit = new Map(equipment.filter((e) => e.type === 'truck').map((e) => [e.unitNumber, e]))
    return fuelingTrucks(transactions, todayIso(), (t) => {
      const e = (t.truckId ? byId.get(t.truckId) : undefined) ?? (t.unitNumber ? byUnit.get(t.unitNumber) : undefined)
      return e?.fleetGroup === 'LOCAL' ? 'LOCAL' : e?.fleetGroup === 'BOX_TRUCK' || e?.fleetGroup === 'AMAZON' ? 'BOX_TRUCK' : null
    })
  }, [transactions, equipment])
  if (loading && transactions.length === 0) return <KpiSkeleton label="Fuel" />
  const chip = (cur: number, prev: number) => ({ text: `${cur >= prev ? '+' : '−'}${money0(Math.abs(cur - prev))}`, dir: (cur > prev ? 'down' : cur < prev ? 'up' : 'neutral') as 'up' | 'down' | 'neutral' })
  const w = chip(f.week, f.lastWeekSame)
  const m = chip(f.month, f.lastMonthSame)
  return (
    <DashCard label="Fuel" dept="Ivan Cartage" icon={<Fuel size={16} />} accent="var(--tms-badge-orange)">
      <Headline value={money0(f.month)} delta={m.text} deltaDir={m.dir} caption={`Month to date · vs same days last month (${money0(f.lastMonthSame)})`} />
      <Sparkline points={trend} label="Fuel" format={money0} color="var(--tms-badge-orange)" />
      <SplitBar parts={FUEL_FLEETS.map((fl) => ({ key: fl.key, value: trucks.byFleet[fl.key], color: fl.color, title: `${fl.label}: ${trucks.byFleet[fl.key]}` }))} />
      <DashChips>
        {FUEL_FLEETS.filter((fl) => trucks.byFleet[fl.key] > 0).map((fl) => <DashChip key={fl.key} color={fl.color} label={fl.label} value={trucks.byFleet[fl.key]} />)}
      </DashChips>
      <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>{trucks.total} truck{trucks.total === 1 ? '' : 's'} fueled this week</div>
      <DashChips>
        <DashChip color="var(--tms-badge-orange)" label="This week" value={money0(f.week)} />
        <DashChip color="var(--tms-chart-9)" label="Last week" value={money0(f.lastWeekTotal)} />
      </DashChips>
      <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>
        This week <span style={{ color: w.dir === 'down' ? 'var(--tms-badge-red)' : w.dir === 'up' ? 'var(--tms-badge-green)' : undefined }}>{w.text}</span> vs same days last week
      </div>
    </DashCard>
  )
}

/** Placeholder with the card's footprint while its figures are unknown: no numbers, never a zero. */
function KpiSkeleton({ label }: { label: string }) {
  const bar = (w: string, h: number): React.CSSProperties => ({ height: h, width: w, borderRadius: 6, background: 'var(--tms-bg)' })
  return (
    <DashCard label={label} icon={<span />} ariaBusy>
      <div aria-label={`${label} loading`} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={bar('45%', 30)} />
        <div style={bar('100%', 6)} />
        <div style={bar('70%', 12)} />
        <div style={bar('55%', 12)} />
      </div>
    </DashCard>
  )
}

/** A grid cell of the dashboard's tile and panel rows (dashboardGrid.css). */
function Cell({ children }: { children: React.ReactNode }) {
  return <div className="dash-cell">{children}</div>
}

function asOfLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ })
}

function IconBtn({ children, label }: { children: React.ReactNode; label?: string }) {
  return <button type="button" title={label} className="dash-hero-btn">{children}</button>
}

// ── Range chips ───────────────────────────────────────────────────────────────

const RANGES: { value: DateRangeKey; label: string }[] = [
  { value: 'today',        label: 'Today'      },
  { value: 'this-week',    label: 'This Week'  },
  { value: 'this-month',   label: 'This Month' },
  { value: 'this-quarter', label: 'Quarter'    },
]

// ── Page ──────────────────────────────────────────────────────────────────────

export function DashboardPage() {
  const [rangeKey, setRangeKey] = useState<DateRangeKey>('this-month')
  // 'Snapshot' is the cards; 'Month over month' lines every category up by month.
  const [view, setView] = useState<'snapshot' | 'mom'>('snapshot')
  const kpi = useLegacyDashboardKpis(rangeKey)
  const metrics = kpi.kpis
  const kpiFinal = kpi.state !== 'loading'
  const trend = useLegacyTrend()
  // Loads and Revenue count a load on the day it was delivered (the Finances rule); say so on each card.
  const compare = `${kpi.compareLabel} · by delivery date`

  const navigate = useNavigate()
  const { hasPageAccess, isAdmin } = useAuth()
  // The assistant's door is the same as the dashboards' (owner, ADMIN or the TMS page); the Lambda enforces it again.
  const canAsk = isAdmin || hasPageAccess('tms')
  const [askOpen, setAskOpen] = useState(false)

  const now = new Date()
  const dateLabel = now.toLocaleDateString('en-US', { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' })

  return (
    <TmsScrollPage
      width="full"
      className="tms-phone-keep dash-page"
      title="Operations Dashboard"
      subtitle={`Live snapshot · ${dateLabel}`}
      actions={(
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {/* Snapshot cards, or every category compared month over month */}
          <div className="dash-range" role="group" aria-label="View">
            {([['snapshot', 'Snapshot'], ['mom', 'Month over month']] as const).map(([v, label]) => (
              <button key={v} type="button" className="dash-range-btn" data-testid={`dash-view-${v}`} aria-pressed={view === v} onClick={() => setView(v)}>{label}</button>
            ))}
          </div>
          {/* Range chips */}
          {view === 'snapshot' && <div className="dash-range" role="group" aria-label="Period">
            {RANGES.map((r) => (
              <button
                key={r.value}
                type="button"
                className="dash-range-btn"
                aria-pressed={rangeKey === r.value}
                onClick={() => setRangeKey(r.value)}
              >
                {r.label}
              </button>
            ))}
          </div>}
          {view === 'snapshot' && kpi.asOf && (
            <span
              data-testid="legacy-asof"
              className="dash-asof"
              data-stale={kpi.state === 'stale' || undefined}
            >
              as of {asOfLabel(kpi.asOf)}
            </span>
          )}
          {canAsk && (
            <button
              type="button"
              data-testid="ask-bcat-toggle"
              aria-pressed={askOpen}
              onClick={() => setAskOpen((v) => !v)}
              className="dash-hero-btn"
            >
              <Sparkles size={13} /> Ask BCAT
            </button>
          )}
          <IconBtn label="Refresh"><RefreshCw size={13} /> Refresh</IconBtn>
          {hasPageAccess('loads') && (
            <button
              onClick={() => navigate('/tms/shipments/new')}
              className="dash-hero-btn dash-hero-btn-primary"
            >
              <Plus size={13} /> New Load
            </button>
          )}
        </div>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>

        {canAsk && askOpen && <AssistantChat />}

        {view === 'mom' && <MonthOverMonthView />}

        {view === 'snapshot' && <>

        {/* ── Top cards: four KPI tiles, then four panels, on one four-column module (dashboardGrid.css) ── */}
        <div className="dash-top">
          <div
            className="dash-stack"
            data-testid="legacy-kpis-all"
            data-state={kpi.state}
            data-source={kpi.source ?? ''}
            data-asof={kpi.asOf ?? ''}
            data-kpi-flips={kpi.flips}
          >
            <div className="dash-tiles">
              {/* Loads and Revenue come from the rollup together; `display: contents` keeps them grid items. */}
              <div
                data-testid="legacy-kpis"
                data-state={kpi.state}
                data-source={kpi.source ?? ''}
                data-asof={kpi.asOf ?? ''}
                data-kpi-flips={kpi.flips}
                style={{ display: 'contents' }}
              >
                <Cell>
                  {metrics ? (
                    <LoadsCard
                      split={metrics.loadsSplit}
                      delta={metrics.totalLoadsDelta > 0 ? `+${metrics.totalLoadsDelta}` : String(metrics.totalLoadsDelta)}
                      deltaDir={metrics.totalLoadsDelta > 0 ? 'up' : metrics.totalLoadsDelta < 0 ? 'down' : 'neutral'}
                      sublabel={compare}
                      trend={trend?.loads}
                    />
                  ) : <KpiSkeleton label="Total Loads" />}
                </Cell>
                <Cell>
                  {metrics ? (
                    <RevenueCard
                      split={metrics.revenueSplit}
                      connected={metrics.revenueConnected}
                      delta={metrics.revenueConnected ? `${metrics.revenueDelta >= 0 ? '+' : '−'}${cents(Math.abs(metrics.revenueDelta))}` : undefined}
                      deltaDir={metrics.revenueDelta > 0 ? 'up' : metrics.revenueDelta < 0 ? 'down' : 'neutral'}
                      sublabel={metrics.revenueConnected ? compare : 'Connect rates to loads'}
                      trend={trend?.revenue}
                    />
                  ) : <KpiSkeleton label="Revenue" />}
                </Cell>
              </div>
              {(isAdmin || hasPageAccess('fuel')) && <Cell><FuelCard /></Cell>}
              <Cell><MaintenanceCard /></Cell>
            </div>

            <div className="dash-panels">
              {/* Accounts receivable (with Factoring) and Accounts payable, each on its own accounting grant. */}
              {hasPageAccess('invoicing') && (
                <Cell><LazyWidget enabled={kpiFinal} minHeight={190} label="accounting-ar"><ReceivablesCard /></LazyWidget></Cell>
              )}
              {hasPageAccess('carrierPay') && (
                <Cell><LazyWidget enabled={kpiFinal} minHeight={190} label="accounting-ap"><PayablesCard /></LazyWidget></Cell>
              )}
              {/* Owner operators month over month (Ryne 2026-12-21), where Delivery → Load review used to sit. */}
              {(isAdmin || hasPageAccess('invoicing') || hasPageAccess('carrierPay')) && (
                <Cell><LazyWidget enabled={kpiFinal} minHeight={190} label="owner-operator-mom"><OwnerOperatorMomCard /></LazyWidget></Cell>
              )}
              {/* Vendor (non-carrier) bills, next to carrier AP. */}
              <Cell><VendorApCard onOpen={() => navigate('/tms/vendors')} /></Cell>
            </div>

            {/* Truck locations (ELD map) on the left; on the right the local drivers revenue and cost share under the driver leaderboard (hours for Ivan local, gross for owner-operators and the box truck) (Ryne 2026-12-09). The map is positions only; the cost share is internal money, same access as AR/AP. */}
            <div className="dash-charts">
              {(hasPageAccess('loads') || hasPageAccess('tms')) && (
                <div className="dash-cell dash-cell-map"><LazyWidget enabled={kpiFinal} minHeight={250} label="truck-map"><TruckLocationsCard /></LazyWidget></div>
              )}
              <div className="dash-cell dash-cell-local" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <LazyWidget enabled={kpiFinal} minHeight={420} label="driver-leaderboard"><DriverLeaderboardWidget /></LazyWidget>
                {(isAdmin || hasPageAccess('invoicing') || hasPageAccess('carrierPay')) && (
                  <LazyWidget enabled={kpiFinal} minHeight={250} label="local-fleet-cost-share"><LocalFleetCostShareCard /></LazyWidget>
                )}
              </div>
            </div>

            {/* Open loads right now, by where each one is (the board's working set). Anyone who works loads. */}
            {(hasPageAccess('loads') || hasPageAccess('tms')) && (
              <LazyWidget enabled={kpiFinal} minHeight={78} label="open-loads-strip"><OpenLoadsStrip /></LazyWidget>
            )}

          </div>
        </div>

        {/* ── Combined profit (above Brokerage), month over month by source ─── */}
        <LazyWidget enabled={kpiFinal} minHeight={320} label="year-profit"><YearProfitWidget /></LazyWidget>
        <LazyWidget enabled={kpiFinal} minHeight={240} label="truck-day-profit"><TruckDayProfitWidget /></LazyWidget>

        {/* ── Brokerage (BCAT Logistics): right under the top cards ─ */}
        <LazyWidget enabled={kpiFinal} minHeight={420} label="brokerage"><BrokerageSection /></LazyWidget>

        {/* ── Compliance alerts ─────────────────────────────────────────────── */}
        <LazyWidget enabled={kpiFinal} minHeight={260} label="compliance-alerts"><ComplianceAlertsWidget /></LazyWidget>

        {/* ── Delivery → Load review, week over week: moved to the bottom (Ryne 2026-12-21); anyone who works loads ── */}
        {/* …next to Fuel detail (spend, gallons and cost per gallon, week and month over month), Ryne 2026-12-22. */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: 10, alignItems: 'stretch' }}>
          {(hasPageAccess('loads') || hasPageAccess('tms')) && (
            <LazyWidget enabled={kpiFinal} minHeight={190} label="delivery-to-review"><DeliveryToReviewCard /></LazyWidget>
          )}
          {(isAdmin || hasPageAccess('fuel')) && (
            <LazyWidget enabled={kpiFinal} minHeight={190} label="fuel-detail"><FuelDetailCard /></LazyWidget>
          )}
        </div>
        </>}
      </div>
    </TmsScrollPage>
  )
}
