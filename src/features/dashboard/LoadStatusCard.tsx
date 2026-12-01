/**
 * Load status: one ring of where the work stands. The Delivered slice is the same count as the Total loads card for
 * the chosen period; every other slice is open right now (the Shipments board's working set). See
 * src/lib/dashboardPanels.ts.
 */
import { useMemo } from 'react'
import { PieChart } from 'lucide-react'
import { useShipments } from '@/hooks/useShipments'
import { openLoadCounts } from '@/lib/dashboardOpenLoads'
import { loadStatusSlices } from '@/lib/dashboardPanels'
import { DashCard } from './DashCard'
import { Donut } from './Donut'

const COLORS: Record<string, string> = {
  delivered: 'var(--tms-badge-green)',
  'in-transit': 'var(--tms-chart-1)',
  'at-pickup': 'var(--tms-chart-4)',
  'at-delivery': 'var(--tms-chart-11)',
  booked: 'var(--tms-chart-6)',
  'not-covered': 'var(--tms-chart-9)',
  held: 'var(--tms-chart-7)',
}

export function LoadStatusCard({ delivered, periodName }: { delivered: number | null; periodName: string }) {
  const { shipments, loading } = useShipments({ kind: 'working' })
  const open = useMemo(() => openLoadCounts(shipments), [shipments])
  const slices = useMemo(() => loadStatusSlices(delivered ?? 0, open), [delivered, open])
  const total = slices.reduce((s, x) => s + x.value, 0)
  const waiting = delivered === null || (loading && shipments.length === 0)
  const rows = slices.filter((s) => s.value > 0)
  const pct = (v: number) => (total > 0 ? `${((v / total) * 100).toFixed(1)}%` : '—')
  return (
    <DashCard label="Load status" icon={<PieChart size={16} />} accent="var(--tms-badge-green)" testId="dash-load-status" ariaBusy={waiting} hint={`Delivered ${periodName.toLowerCase()}, and every load that is open right now`}>
      <div className="dash-status">
        <Donut
          size={132}
          label={`Load status: ${rows.map((s) => `${s.label} ${s.value}`).join(', ') || 'no loads'}`}
          slices={slices.map((s) => ({ key: s.key, value: s.value, color: COLORS[s.key] }))}
        >
          <span className="dash-donut-big">{waiting ? '—' : total}</span>
          <span className="dash-donut-sub">Total loads</span>
        </Donut>
        <ul className="dash-legend" aria-label="Load status counts">
          {slices.map((s) => (
            <li key={s.key} className="dash-legend-row" data-zero={s.value === 0 || undefined}>
              <span className="dash-legend-dot" style={{ background: COLORS[s.key] }} aria-hidden />
              <span className="dash-legend-label">{s.label}</span>
              <span className="dash-legend-n">{waiting ? '—' : s.value}</span>
              <span className="dash-legend-pct">{waiting ? '' : pct(s.value)}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="dash-panel-note">Delivered is {periodName.toLowerCase()}; the rest are open right now.</div>
    </DashCard>
  )
}
