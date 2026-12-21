import { useMemo } from 'react'
import { Truck } from 'lucide-react'
import { useOwnerOperatorProfitability, aggregateOwnerOperator } from '@/hooks/useOwnerOperatorProfitability'
import { useMonthlyMetrics } from '@/hooks/useMonthlyMetrics'
import { momMonths, pctChange } from '@/lib/monthOverMonth'
import { TZ } from '@/lib/date'
import { DashCard } from './DashCard'

const money0 = (n: number) => `${n < 0 ? '−' : ''}${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(Math.abs(n))}`

/**
 * Owner operators, month over month: revenue, loads and gross profit (what the company keeps after the driver's check and
 * the expenses charged to the driver, the same profit as the Combined profit widget) for the last two completed months
 * and this one to date. Revenue and profit come from the owner-operator pay weeks, prorated to the month; loads are
 * those delivered by owner operators in the month.
 */
export function OwnerOperatorMomCard() {
  const today = useMemo(() => new Date().toLocaleDateString('en-CA', { timeZone: TZ }), [])
  const months = useMemo(() => momMonths(today, 3), [today])
  const { rows, loading } = useOwnerOperatorProfitability()
  const metrics = useMonthlyMetrics(2)

  const data = useMemo(() => months.map((m) => {
    const [y, mo] = m.key.split('-').map(Number)
    const start = `${m.key}-01`
    const monthEnd = `${m.key}-${String(new Date(y, mo, 0).getDate()).padStart(2, '0')}`
    // Through the month's last day even while it is in progress, like Combined profit: the pay weeks hold only loads delivered so far.
    const agg = aggregateOwnerOperator(rows, start, monthEnd, { prorate: true })
    const loads = metrics.months.find((b) => b.key === m.key)?.loadsOwnerOp ?? 0
    return { ...m, revenue: agg.revenue, profit: agg.profit, loads }
  }), [months, rows, metrics.months, today])

  const [prev, last, cur] = data
  const lines = [
    { key: 'revenue', label: 'Revenue', fmt: money0, get: (d: typeof cur) => d.revenue },
    { key: 'loads', label: 'Loads', fmt: (n: number) => String(n), get: (d: typeof cur) => d.loads },
    { key: 'profit', label: 'Gross profit', fmt: money0, get: (d: typeof cur) => d.profit },
  ]
  const num: React.CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', padding: '5px 0 5px 10px', whiteSpace: 'nowrap' }
  return (
    <DashCard label="Owner operators" dept="Month over month" icon={<Truck size={16} />} accent="var(--tms-chart-6)" hint="Revenue and gross profit from owner-operator pay weeks, prorated to the month; loads delivered by owner operators.">
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
        <thead>
          <tr style={{ color: 'var(--tms-muted)', fontSize: 11 }}>
            <th />
            <th style={num}>{prev.label}</th>
            <th style={num}>{last.label}</th>
            <th style={{ ...num, color: 'var(--tms-text)' }}>{cur.label} to date</th>
            <th style={num}>{last.label} vs {prev.label}</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => {
            const d = pctChange(l.get(prev), l.get(last))
            return (
              <tr key={l.key} data-testid={`oo-mom-${l.key}`} style={{ borderTop: '1px solid var(--tms-border)' }}>
                <td style={{ padding: '5px 0', color: 'var(--tms-text-2)' }}>{l.label}</td>
                <td style={num}>{loading ? '…' : l.fmt(l.get(prev))}</td>
                <td style={num}>{loading ? '…' : l.fmt(l.get(last))}</td>
                <td style={{ ...num, fontWeight: 700, color: 'var(--tms-text)' }}>{loading ? '…' : l.fmt(l.get(cur))}</td>
                <td style={{ ...num, fontWeight: 600, color: d == null || d === 0 ? 'var(--tms-muted)' : d > 0 ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)' }}>{d == null ? '—' : `${d > 0 ? '+' : ''}${d}%`}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </DashCard>
  )
}
