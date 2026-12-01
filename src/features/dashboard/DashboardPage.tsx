import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Package, DollarSign, CalendarClock,
  RefreshCw, Plus, Handshake, Sparkles,
} from 'lucide-react'
import type { RevenueSplit, LoadsSplit } from '@/lib/revenueByFleet'
import { TZ } from '@/lib/date'
import { ComplianceAlertsWidget } from './ComplianceAlertsWidget'
import { RepairInvoicesWidget } from './RepairInvoicesWidget'
import { VendorApCard } from './VendorApCard'
import { DriverLeaderboardWidget } from './DriverLeaderboardWidget'
import { YearProfitWidget } from './YearProfitWidget'
import { LocalFleetCostShareCard } from './LocalFleetCostShareCard'
import { DieselPriceWidget } from './DieselPriceWidget'
import { useIsMobile } from '@/hooks/useIsMobile'
import { useAuth } from '@/hooks/useAuth'
import { TmsScrollPage } from '@/features/tms/kit/TmsScrollPage'
import { useLegacyDashboardKpis, type DateRangeKey } from './useLegacyDashboardKpis'
import { legacyWindow } from './legacyKpiMath'
import { useBatoryApptCount } from './useBatoryApptCount'
import { BrokerageSection } from './BrokerageDashboardPage'
import { LazyWidget } from './LazyWidget'
import { Sparkline, type TrendPoint } from './Sparkline'
import { useLegacyTrend } from './useLegacyTrend'
import { PayablesCard, ReceivablesCard } from './AccountingSection'
import './dashboardGrid.css'
import { DeliveryToReviewCard } from './DeliveryToReviewCard'
import { DashCard, DashChip, DashChips, Headline, SplitBar } from './DashCard'
import { OpenLoadsStrip } from './OpenLoadsStrip'
import { LaneMapCard } from './LaneMapCard'
import { LoadStatusCard } from './LoadStatusCard'
import { WeeklyVolumeCard } from './WeeklyVolumeCard'
import { dashCents } from './dashFormat'
import { AssistantChat } from '@/features/dashboards/assistant/AssistantChat'

const cents = dashCents

const signed = (n: number, fmt: (v: number) => string) => `${n >= 0 ? '+' : '−'}${fmt(Math.abs(n))}`
const dirOf = (n: number): 'up' | 'down' | 'neutral' => (n > 0 ? 'up' : n < 0 ? 'down' : 'neutral')

function BrokerCoveredCard({ count, countDelta, revenue, revenueDelta, sublabel, trend }: {
  count: number; countDelta: number; revenue: number; revenueDelta: number; sublabel: string; trend?: TrendPoint[]
}) {
  return (
    <DashCard label="Broker covered" icon={<Handshake size={16} />} accent="var(--tms-badge-purple)">
      <Headline value={<>{count} <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--tms-muted)' }}>loads</span></>} delta={signed(countDelta, String)} deltaDir={dirOf(countDelta)} />
      {trend && <Sparkline points={trend} label="Broker-covered loads" format={(v) => `${v} load${v === 1 ? '' : 's'}`} color="var(--tms-badge-purple)" />}
      <DashChips>
        <DashChip color="var(--tms-badge-purple)" label="Revenue" value={cents(revenue)} />
        <DashChip color="var(--tms-chart-9)" label="Change" value={<span style={{ color: revenueDelta > 0 ? 'var(--tms-badge-green)' : revenueDelta < 0 ? 'var(--tms-badge-red)' : undefined }}>{signed(revenueDelta, cents)}</span>} />
      </DashChips>
      <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>{sublabel}</div>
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
    <DashCard label="Revenue" icon={<DollarSign size={16} />} accent="var(--tms-badge-green)">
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
    <DashCard label="Total loads" icon={<Package size={16} />} accent="var(--tms-chart-1)">
      <Headline value={split.total} delta={delta} deltaDir={deltaDir} caption={sublabel} />
      {trend && <Sparkline points={trend} label="Total loads" format={(v) => `${v} loads`} color="var(--tms-chart-1)" />}
      <SplitBar parts={shown.map((b) => ({ key: b.bucket, value: b.loads, color: FLEET_COLORS[b.bucket], title: `${b.label}: ${b.loads}` }))} />
      <DashChips>
        {shown.map((b) => <DashChip key={b.bucket} color={FLEET_COLORS[b.bucket]} label={b.label} value={b.loads} />)}
      </DashChips>
    </DashCard>
  )
}

/** Batory stops still on the appointment ladder: a count and one line, the same shell as its neighbours. */
function BatoryCard({ count }: { count: number | null }) {
  if (count === null) return <KpiSkeleton label="Batory appts to book" />
  return (
    <DashCard label="Batory appts to book" icon={<CalendarClock size={16} />} accent="var(--tms-badge-orange)">
      <Headline value={count} caption={count > 0 ? 'Stops still on the Batory ladder' : 'All booked'} />
      <CalendarClock aria-hidden className="dash-watermark" size={120} strokeWidth={1.25} />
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

/** How each period reads in a sentence: "Delivered this month", "picked up today". */
const PERIOD_NAME: Record<DateRangeKey, string> = {
  'today': 'Today', 'this-week': 'This week', 'this-month': 'This month', 'this-quarter': 'This quarter', 'this-year': 'This year',
}

// ── Page ──────────────────────────────────────────────────────────────────────

export function DashboardPage() {
  const [rangeKey, setRangeKey] = useState<DateRangeKey>('this-month')
  const kpi = useLegacyDashboardKpis(rangeKey)
  const metrics = kpi.kpis
  const kpiFinal = kpi.state !== 'loading'
  const needsAppt = useBatoryApptCount()
  const trend = useLegacyTrend()
  // Loads, Revenue and Broker covered count a load on the day it was delivered (the Finances rule); say so on each card.
  const compare = `${kpi.compareLabel} · by delivery date`
  // The chart panels read the same days as the cards above them.
  const days = useMemo(() => legacyWindow(rangeKey, new Date()), [rangeKey])

  const navigate = useNavigate()
  const { hasPageAccess, isAdmin } = useAuth()
  // The assistant's door is the same as the dashboards' (owner, ADMIN or the TMS page); the Lambda enforces it again.
  const canAsk = isAdmin || hasPageAccess('tms')
  const [askOpen, setAskOpen] = useState(false)
  const isMobile = useIsMobile()
  const col1 = isMobile ? '1fr' : undefined   // stack any multi-col row on mobile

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
          {/* Range chips */}
          <div className="dash-range" role="group" aria-label="Period">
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
          </div>
          {kpi.asOf && (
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

        {/* ── Top cards: four KPI tiles, then four panels, on one four-column module (dashboardGrid.css) ── */}
        <div className="dash-top">
          <div
            className="dash-stack"
            data-testid="legacy-kpis-all"
            data-state={kpiFinal && needsAppt !== null ? kpi.state : 'loading'}
            data-source={kpi.source ?? ''}
            data-asof={kpi.asOf ?? ''}
            data-kpi-flips={kpi.flips}
          >
            <div className="dash-tiles">
              {/* Loads, Revenue and Broker covered come from the rollup together; `display: contents` keeps them grid items. */}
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
                <Cell>
                  {metrics ? (
                    <BrokerCoveredCard
                      count={metrics.brokerLoads}
                      countDelta={metrics.brokerLoadsDelta}
                      revenue={metrics.brokerRevenue}
                      revenueDelta={metrics.brokerRevenueDelta}
                      sublabel={compare}
                      trend={trend?.broker}
                    />
                  ) : <KpiSkeleton label="Broker Covered" />}
                </Cell>
              </div>
              <Cell><BatoryCard count={needsAppt} /></Cell>
            </div>

            <div className="dash-panels">
              {/* Accounts receivable (with Factoring) and Accounts payable, each on its own accounting grant. */}
              {hasPageAccess('invoicing') && (
                <Cell><LazyWidget enabled={kpiFinal} minHeight={190} label="accounting-ar"><ReceivablesCard /></LazyWidget></Cell>
              )}
              {hasPageAccess('carrierPay') && (
                <Cell><LazyWidget enabled={kpiFinal} minHeight={190} label="accounting-ap"><PayablesCard /></LazyWidget></Cell>
              )}
              {/* Delivery → Load review, week over week (Ryne 2026-11-15); anyone who works loads. */}
              {(hasPageAccess('loads') || hasPageAccess('tms')) && (
                <Cell><LazyWidget enabled={kpiFinal} minHeight={190} label="delivery-to-review"><DeliveryToReviewCard /></LazyWidget></Cell>
              )}
              {/* Vendor (non-carrier) bills, next to carrier AP. */}
              <Cell><VendorApCard onOpen={() => navigate('/tms/vendors')} /></Cell>
            </div>

            {/* Where loads went (map), where the work stands (status ring) and how busy each week was (bars). Counts only: no money. */}
            {(hasPageAccess('loads') || hasPageAccess('tms')) && (
              <div className="dash-charts">
                <div className="dash-cell dash-cell-map"><LazyWidget enabled={kpiFinal} minHeight={250} label="lane-map"><LaneMapCard from={days.from} to={days.to} periodName={PERIOD_NAME[rangeKey]} /></LazyWidget></div>
                <div className="dash-cell"><LazyWidget enabled={kpiFinal} minHeight={250} label="load-status"><LoadStatusCard delivered={metrics ? metrics.totalLoads : null} periodName={PERIOD_NAME[rangeKey]} /></LazyWidget></div>
                <div className="dash-cell"><LazyWidget enabled={kpiFinal} minHeight={250} label="weekly-volume"><WeeklyVolumeCard /></LazyWidget></div>
              </div>
            )}

            {/* Open loads right now, by where each one is (the board's working set). Anyone who works loads. */}
            {(hasPageAccess('loads') || hasPageAccess('tms')) && (
              <LazyWidget enabled={kpiFinal} minHeight={78} label="open-loads-strip"><OpenLoadsStrip /></LazyWidget>
            )}

            {/* Local drivers: revenue by month and the share spent on fuel, driver pay, insurance and maintenance (Ryne 2026-11-19). Internal money: same access as AR/AP. */}
            {(isAdmin || hasPageAccess('invoicing') || hasPageAccess('carrierPay')) && (
              <div className="dash-cell dash-cell-wide"><LazyWidget enabled={kpiFinal} minHeight={330} label="local-fleet-cost-share"><LocalFleetCostShareCard /></LazyWidget></div>
            )}
          </div>
        </div>

        {/* ── Brokerage (BCAT Logistics): right under the top cards ─ */}
        <LazyWidget enabled={kpiFinal} minHeight={420} label="brokerage"><BrokerageSection /></LazyWidget>

        {/* ── The year so far: combined profit, month over month by source ─── */}
        <LazyWidget enabled={kpiFinal} minHeight={320} label="year-profit"><YearProfitWidget /></LazyWidget>

        {/* ── Driver leaderboard: hours (Ivan local), gross (owner-operators, box truck) ─ */}
        <LazyWidget enabled={kpiFinal} minHeight={420} label="driver-leaderboard"><DriverLeaderboardWidget /></LazyWidget>

        {/* ── Current diesel price (fleet average, week-over-week) ──────────── */}
        <LazyWidget enabled={kpiFinal} minHeight={160} label="diesel-price"><DieselPriceWidget /></LazyWidget>

        {/* ── Compliance alerts + recent repair invoices ────────────────────── */}
        <div style={{ display: 'grid', gridTemplateColumns: col1 ?? '1fr 1fr', gap: 16 }}>
          <LazyWidget enabled={kpiFinal} minHeight={260} label="compliance-alerts"><ComplianceAlertsWidget /></LazyWidget>
          <LazyWidget enabled={kpiFinal} minHeight={260} label="repair-invoices"><RepairInvoicesWidget /></LazyWidget>
        </div>
      </div>
    </TmsScrollPage>
  )
}
