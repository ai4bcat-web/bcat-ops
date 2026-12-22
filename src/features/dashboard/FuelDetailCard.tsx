/**
 * Fuel in detail (Ryne 2026-12-22): spend, diesel gallons and cost per gallon, week over week and month over month, each
 * against the same days of the period before, with the cost-per-gallon trend under them. Same transactions as the Fuel
 * card; the math is src/lib/fuelDetail.ts (cost per gallon is diesel only, DEF is left out of it).
 */
import { useMemo } from 'react'
import { Fuel } from 'lucide-react'
import { useFuelTransactions } from '@/hooks/useFuelTransactions'
import { fuelDetail, monthlyCpg, weeklyCpg, type FuelComparison, type FuelPeriod } from '@/lib/fuelDetail'
import { pctChange } from '@/lib/monthOverMonth'
import { TZ } from '@/lib/date'
import { DashCard } from './DashCard'
import { Sparkline, type TrendPoint } from './Sparkline'

const money0 = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n)
const money3 = (n: number) => `$${n.toFixed(3)}`
const gal0 = (n: number) => `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(n)} gal`

const ROWS: { key: string; label: string; get: (p: FuelPeriod) => number | null; fmt: (n: number) => string }[] = [
  { key: 'spend', label: 'Spend', get: (p) => p.spend, fmt: money0 },
  { key: 'gallons', label: 'Diesel gallons', get: (p) => p.gallons, fmt: gal0 },
  { key: 'cpg', label: 'Cost per gallon', get: (p) => p.cpg, fmt: money3 },
]

const HEAD: React.CSSProperties = { fontSize: 11.5, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--tms-muted)' }

function Block({ title, c, testId }: { title: string; c: FuelComparison; testId: string }) {
  const num: React.CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', padding: '4px 0 4px 10px', whiteSpace: 'nowrap' }
  return (
    <div data-testid={testId}>
      <div style={{ ...HEAD, marginBottom: 2 }}>{title}</div>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
        <thead>
          <tr style={{ color: 'var(--tms-muted)', fontSize: 11 }}>
            <th />
            <th style={{ ...num, color: 'var(--tms-text)' }}>{c.label}</th>
            <th style={num}>{c.prevLabel}</th>
            <th style={num}>Change</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map((r) => {
            const cur = r.get(c.cur)
            const prev = r.get(c.prev)
            const d = cur != null && prev != null ? pctChange(prev, cur) : null
            // Fuel is a cost: more spend, more gallons or a higher price is bad news.
            const color = d == null || d === 0 ? 'var(--tms-muted)' : d > 0 ? 'var(--tms-badge-red)' : 'var(--tms-badge-green)'
            return (
              <tr key={r.key} data-testid={`${testId}-${r.key}`} style={{ borderTop: '1px solid var(--tms-border)' }}>
                <td style={{ padding: '4px 0', color: 'var(--tms-text-2)' }}>{r.label}</td>
                <td style={{ ...num, fontWeight: 700, color: 'var(--tms-text)' }}>{cur == null ? '—' : r.fmt(cur)}</td>
                <td style={num}>{prev == null ? '—' : r.fmt(prev)}</td>
                <td style={{ ...num, fontWeight: 600, color }}>{d == null ? '—' : `${d > 0 ? '+' : ''}${d}%`}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function FuelDetailCard() {
  const { transactions, loading } = useFuelTransactions()
  const today = useMemo(() => new Date().toLocaleDateString('en-CA', { timeZone: TZ }), [])
  const detail = useMemo(() => fuelDetail(transactions, today), [transactions, today])
  const weekly = useMemo<TrendPoint[]>(() => weeklyCpg(transactions, today, 8).map((p) => ({ month: p.key, label: p.label, value: p.value, partial: p.partial })), [transactions, today])
  const monthly = useMemo<TrendPoint[]>(() => monthlyCpg(transactions, today, 6).map((p) => ({ month: p.key, label: p.label, value: p.value, partial: p.partial })), [transactions, today])
  const waiting = loading && transactions.length === 0
  return (
    <DashCard
      label="Fuel detail" dept="Ivan Cartage" icon={<Fuel size={16} />} accent="var(--tms-badge-orange)" ariaBusy={waiting}
      hint="Spend counts diesel and DEF; gallons and cost per gallon are diesel only. Each period is compared with the same days of the one before."
    >
      {waiting ? <div style={{ color: 'var(--tms-muted)', fontSize: 13, padding: '20px 0' }}>Loading fuel…</div> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 8 }}>
          <Block title="Week over week" c={detail.week} testId="fuel-detail-week" />
          <Block title="Month over month" c={detail.month} testId="fuel-detail-month" />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
            <div data-testid="fuel-detail-cpg-weekly">
              <div style={HEAD}>Cost per gallon · by week</div>
              <Sparkline points={weekly} label="Cost per gallon by week" format={money3} color="var(--tms-badge-orange)" />
            </div>
            <div data-testid="fuel-detail-cpg-monthly">
              <div style={HEAD}>Cost per gallon · by month</div>
              <Sparkline points={monthly} label="Cost per gallon by month" format={money3} color="var(--tms-badge-orange)" />
            </div>
          </div>
        </div>
      )}
    </DashCard>
  )
}
