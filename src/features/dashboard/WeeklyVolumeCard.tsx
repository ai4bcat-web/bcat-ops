/**
 * Weekly load volume: loads delivered per Sunday-to-Saturday week for the last six weeks, from the same stored month
 * rows as the Total loads card (src/lib/dashboardPanels.ts weeklyLoadVolume).
 */
import { useEffect, useMemo, useState } from 'react'
import { BarChart3 } from 'lucide-react'
import { chicagoDateStr } from '@/lib/date'
import { readRollupRows, type RawRollupRow } from '@/lib/dashboardRollupClient'
import { LEGACY_SCHEMA_VERSION, type LegacyMonthPayload } from '@/lib/dashboardRollupLegacy'
import { axisMax, monthsForWeeks, weeklyLoadVolume } from '@/lib/dashboardPanels'
import { DashCard } from './DashCard'

const WEEKS = 6
const W = 300
const H = 150
const PAD_L = 28
const PAD_B = 22
const PAD_T = 8

function usable(rows: RawRollupRow[]): LegacyMonthPayload[] {
  const out: LegacyMonthPayload[] = []
  for (const r of rows) {
    const p = r.payload as Partial<LegacyMonthPayload> | null | undefined
    if (r.schemaVersion !== LEGACY_SCHEMA_VERSION || !p || p.v !== 1 || typeof p.days !== 'object' || p.days === null) continue
    out.push(p as LegacyMonthPayload)
  }
  return out
}

export function WeeklyVolumeCard() {
  const today = chicagoDateStr(new Date())
  const months = useMemo(() => monthsForWeeks(today, WEEKS), [today])
  const [rows, setRows] = useState<RawRollupRow[] | null>(null)
  useEffect(() => {
    let live = true
    const { value, fresh } = readRollupRows(months.map((m) => `LG:${m}`))
    if (value) void Promise.resolve().then(() => { if (live) setRows(value) })
    fresh.then((r) => { if (live) setRows(r) }).catch(() => { /* no bars until the rows come */ })
    return () => { live = false }
  }, [months])

  const bars = useMemo(() => (rows ? weeklyLoadVolume(usable(rows), today, WEEKS) : null), [rows, today])
  const top = bars ? axisMax(Math.max(...bars.map((b) => b.loads), 0)) : 4
  const plotW = W - PAD_L - 6
  const plotH = H - PAD_T - PAD_B
  const slot = plotW / WEEKS
  const barW = slot * 0.62
  const y = (v: number) => PAD_T + plotH - (v / top) * plotH
  const ticks = [0, top / 2, top]
  return (
    <DashCard label="Weekly load volume" icon={<BarChart3 size={16} />} accent="var(--tms-chart-1)" testId="dash-weekly-volume" ariaBusy={!bars} hint="Loads delivered per week, Sunday to Saturday">
      {bars ? (
        <svg viewBox={`0 0 ${W} ${H}`} className="dash-bars" role="img" aria-label={`Loads delivered per week: ${bars.map((b) => `${b.label} ${b.loads}`).join(', ')}`}>
          <defs>
            <linearGradient id="dash-bar-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--tms-hero-accent)" />
              <stop offset="100%" stopColor="var(--tms-chart-12)" />
            </linearGradient>
          </defs>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD_L} x2={W - 4} y1={y(t)} y2={y(t)} stroke="var(--tms-chart-grid)" strokeWidth={0.8} strokeDasharray={t === 0 ? undefined : '3 3'} />
              <text x={PAD_L - 5} y={y(t)} textAnchor="end" dominantBaseline="central" fontSize={9} fill="var(--tms-chart-axis)" style={{ fontVariantNumeric: 'tabular-nums' }}>{t}</text>
            </g>
          ))}
          {bars.map((b, i) => {
            const x = PAD_L + i * slot + (slot - barW) / 2
            const h = Math.max(b.loads > 0 ? 2 : 0, y(0) - y(b.loads))
            return (
              <g key={b.start}>
                <rect x={x} y={y(0) - h} width={barW} height={h} rx={3} fill="url(#dash-bar-grad)" fillOpacity={b.partial ? 0.7 : 1}>
                  <title>{`${b.label}: ${b.loads} load${b.loads === 1 ? '' : 's'}${b.partial ? ' so far' : ''}`}</title>
                </rect>
                <text x={x + barW / 2} y={y(0) - h - 3} textAnchor="middle" fontSize={9.5} fontWeight={700} fill="var(--tms-text)" style={{ fontVariantNumeric: 'tabular-nums' }}>{b.loads}</text>
                <text x={x + barW / 2} y={H - 7} textAnchor="middle" fontSize={9} fill="var(--tms-chart-axis)">{b.label}</text>
              </g>
            )
          })}
        </svg>
      ) : (
        <div className="dash-panel-wait">Loading…</div>
      )}
      <div className="dash-panel-note">Loads delivered per week, Sunday to Saturday. The last bar is the week so far.</div>
    </DashCard>
  )
}
