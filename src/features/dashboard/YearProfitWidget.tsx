import { useMemo, useState } from 'react'
import { Wallet } from 'lucide-react'
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceLine, ReferenceDot } from 'recharts'
import { useProfitReview } from '@/hooks/useProfitReview'
import { monthMetrics } from '@/lib/profitReview'
import { useAmazonProfitability, aggregateAmazon } from '@/hooks/useAmazonProfitability'
import { useOwnerOperatorProfitability, aggregateOwnerOperator } from '@/hooks/useOwnerOperatorProfitability'
import { useIsMobile } from '@/hooks/useIsMobile'
import { startOfMonth, endOfMonth, format, getMonth } from 'date-fns'

const money0 = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n)
const moneyK = (n: number) => `${n < 0 ? '−' : ''}$${Math.round(Math.abs(n) / 1000)}k`
const netColor = (n: number) => (n > 0 ? 'var(--tms-badge-green)' : n < 0 ? 'var(--tms-badge-red)' : 'var(--tms-text-2)')
const COLORS = { ivan: 'var(--tms-chart-5)', oo: 'var(--tms-chart-6)', amazon: 'var(--tms-chart-4)', total: 'var(--tms-chart-3)' }

/**
 * The year so far, month over month, each profit source on its own: Ivan local + box
 * truck (fleet net, same math as the Finances P&L and the Profit Review), owner-operators
 * (profit to the company) and Amazon (profit to the company), with the combined line on
 * top. Kept short so the rest of the dashboard stays above the fold.
 */
/** Expense data starts here; earlier months have revenue but no costs and read as losses. */
const PROFIT_START = '2026-06'

type MonthRow = { month: string; key: string; ivan: number; oo: number; amazon: number; total: number; partial: boolean }

/** Hover card for a month: the combined profit and what each source contributed. */
export function MonthTip({ active, payload }: { active?: boolean; payload?: { payload?: MonthRow }[] }) {
  const d = active ? payload?.[0]?.payload : undefined
  if (!d) return null
  const rows = [['Local (Ivan + box truck)', d.ivan, COLORS.ivan], ['Owner operators', d.oo, COLORS.oo], ['Amazon', d.amazon, COLORS.amazon]] as const
  return (
    <div data-testid="year-profit-tip" style={{ background: 'var(--tms-card)', color: 'var(--tms-text)', border: '1px solid var(--tms-border)', borderRadius: 8, fontSize: 12, boxShadow: 'var(--tms-shadow-pop)', padding: '8px 10px', minWidth: 200 }}>
      <div style={{ fontWeight: 700, marginBottom: 4 }}>{d.month}{d.partial ? ' (to date)' : ''} · {money0(d.total)}</div>
      {rows.map(([label, v, c]) => (
        <div key={label} style={{ display: 'flex', justifyContent: 'space-between', gap: 14 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--tms-muted)' }}><span style={{ width: 8, height: 8, borderRadius: 2, background: c, display: 'inline-block' }} />{label}</span>
          <span style={{ fontWeight: 600, color: netColor(v), fontVariantNumeric: 'tabular-nums' }}>{money0(v)}</span>
        </div>
      ))}
      <div style={{ marginTop: 4, color: 'var(--tms-muted)', fontSize: 11 }}>Click the dot to pin this month on the left</div>
    </div>
  )
}

export function YearProfitWidget() {
  const isMobile = useIsMobile()
  const now = new Date()
  const monthsThisYear = getMonth(now) + 1
  const { months: allIvanMonths, loading: ivanLoading } = useProfitReview(monthsThisYear)
  const ivanMonths = useMemo(() => allIvanMonths.filter((m) => m.key >= PROFIT_START), [allIvanMonths])
  const { rows: amzRows, loading: amzLoading } = useAmazonProfitability()
  const { rows: ooRows, loading: ooLoading } = useOwnerOperatorProfitability()

  const data = useMemo(() => ivanMonths.map((m) => {
    const base = new Date(`${m.key}-15T12:00:00`)
    const start = format(startOfMonth(base), 'yyyy-MM-dd'), end = format(endOfMonth(base), 'yyyy-MM-dd')
    const ivan = monthMetrics(m).net
    const oo = aggregateOwnerOperator(ooRows, start, end, { prorate: true }).profit
    const amazon = aggregateAmazon(amzRows, start, end, { prorate: true }).profit
    return { month: format(base, 'MMM'), key: m.key, ivan, oo, amazon, total: ivan + oo + amazon, partial: m.daysElapsed < m.daysInMonth }
  }), [ivanMonths, amzRows, ooRows])

  const ytd = useMemo(() => data.reduce((acc, d) => ({ ivan: acc.ivan + d.ivan, oo: acc.oo + d.oo, amazon: acc.amazon + d.amazon, total: acc.total + d.total }), { ivan: 0, oo: 0, amazon: 0, total: 0 }), [data])
  const loading = (ivanLoading && ivanMonths.every((m) => m.revenue === 0)) || amzLoading || ooLoading
  // Click a month on the chart to see its breakdown on the left; click it again (or "Back to this month") to return.
  const [pickedKey, setPickedKey] = useState<string | null>(null)
  const latest = data[data.length - 1]
  const thisMonth = data.find((d) => d.key === pickedKey) ?? latest
  const isCurrent = thisMonth === latest
  const pick = (key: string | undefined) => { if (key) setPickedKey((cur) => (cur === key || key === latest?.key ? null : key)) }

  return (
    <div className="tms-card">
      <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', alignItems: 'stretch' }}>
        {/* This month to date, by source; the year so far underneath */}
        <div style={{ padding: '14px 20px', minWidth: isMobile ? undefined : 300, borderRight: isMobile ? 'none' : '1px solid var(--tms-border)', borderBottom: isMobile ? '1px solid var(--tms-border)' : 'none' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Wallet size={15} style={{ color: 'var(--tms-primary)' }} />
            <span style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--tms-text)' }}>Combined profit · {thisMonth ? `${thisMonth.month} ${thisMonth.key.slice(0, 4)}${thisMonth.partial ? ' to date' : ''}` : 'this month'}</span>
          </div>
          <div style={{ fontSize: 30, fontWeight: 800, lineHeight: 1.1, marginTop: 6, color: netColor(thisMonth?.total ?? 0), fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em' }}>{loading || !thisMonth ? '…' : money0(thisMonth.total)}</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, auto)', gap: '6px 16px', marginTop: 10, fontSize: 11.5 }}>
            {([['Ivan + box truck', thisMonth?.ivan ?? 0, COLORS.ivan], ['Owner operators', thisMonth?.oo ?? 0, COLORS.oo], ['Amazon', thisMonth?.amazon ?? 0, COLORS.amazon]] as const).map(([label, v, color]) => (
              <div key={label}>
                <div style={{ color: 'var(--tms-muted)', display: 'flex', alignItems: 'center', gap: 5 }}><span style={{ width: 8, height: 8, borderRadius: 2, background: color, display: 'inline-block' }} />{label}</div>
                <div style={{ fontWeight: 700, color: netColor(v), fontVariantNumeric: 'tabular-nums' }}>{loading ? '…' : money0(v)}</div>
              </div>
            ))}
          </div>
          {!isCurrent && (
            <button type="button" onClick={() => setPickedKey(null)} data-testid="year-profit-back" style={{ marginTop: 8, fontSize: 11.5, color: 'var(--tms-primary)', background: 'none', border: 0, padding: 0, cursor: 'pointer' }}>← Back to {latest?.month}</button>
          )}
          {!loading && data.length > 0 && (
            <div style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--tms-border)', fontSize: 11.5, color: 'var(--tms-muted)' }}>
              {data[0].month} {now.getFullYear()} to date: <span style={{ fontWeight: 700, color: netColor(ytd.total) }}>{money0(ytd.total)}</span>
              <span style={{ marginLeft: 8 }}>· Ivan {money0(ytd.ivan)} · OO {money0(ytd.oo)} · Amazon {money0(ytd.amazon)}</span>
            </div>
          )}
        </div>

        {/* Month over month: one line, the combined profit. The three sources are the figures on the left. */}
        <div style={{ flex: 1, minWidth: 0, padding: '14px 12px 6px' }}>
          <div style={{ fontSize: 12.5, color: 'var(--tms-muted)', padding: '0 8px 4px' }}>Combined profit by month · click a month for its breakdown</div>
          <ResponsiveContainer width="100%" height={190}>
            <AreaChart data={data} margin={{ top: 8, right: 14, bottom: 0, left: 0 }} style={{ cursor: 'pointer' }}
              onClick={(e) => { const i = Number((e as { activeIndex?: number | string | null } | null)?.activeIndex); if (Number.isInteger(i)) pick(data[i]?.key) }}>
              <defs>
                <linearGradient id="yearProfitFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--tms-chart-5)" stopOpacity={0.35} />
                  <stop offset="100%" stopColor="var(--tms-chart-5)" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="var(--tms-chart-grid)" strokeDasharray="3 4" vertical={false} />
              <XAxis dataKey="month" tick={{ fill: 'var(--tms-chart-axis)', fontSize: 11 }} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={(v) => moneyK(Number(v))} tick={{ fill: 'var(--tms-chart-axis)', fontSize: 11 }} axisLine={false} tickLine={false} width={48} />
              <ReferenceLine y={0} stroke="var(--tms-chart-9)" />
              <Tooltip content={<MonthTip />} cursor={{ stroke: 'var(--tms-border)' }} />
              <Area type="monotone" dataKey="total" name="Combined profit" stroke="var(--tms-chart-5)" strokeWidth={2} fill="url(#yearProfitFill)" dot={(p: { cx?: number; cy?: number; index?: number; payload?: { key?: string } }) => (
                <g key={p.index} onClick={(e) => { e.stopPropagation(); pick(p.payload?.key) }} style={{ cursor: 'pointer' }} data-testid={`year-profit-dot-${p.payload?.key}`}>
                  <circle cx={p.cx} cy={p.cy} r={11} fill="transparent" />
                  <circle cx={p.cx} cy={p.cy} r={p.payload?.key === thisMonth?.key ? 5 : 3} fill="var(--tms-card)" stroke="var(--tms-chart-5)" strokeWidth={2} />
                </g>
              )} activeDot={{ r: 5, onClick: (_: unknown, ev: unknown) => { const i = (ev as { index?: number } | null)?.index; if (typeof i === 'number') pick(data[i]?.key) }, style: { cursor: 'pointer' } }} />
              {!isCurrent && <ReferenceDot x={thisMonth.month} y={thisMonth.total} r={6} fill="var(--tms-chart-5)" stroke="var(--tms-card)" strokeWidth={2} />}
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  )
}
