import { useEffect, useMemo, useState } from 'react'
import { Target } from 'lucide-react'
import { useFleetMonthlyNet } from '@/hooks/useFleetMonthlyNet'
import { useAmazonProfitability, aggregateAmazon } from '@/hooks/useAmazonProfitability'
import { useOwnerOperatorProfitability, aggregateOwnerOperator } from '@/hooks/useOwnerOperatorProfitability'
import { useBrokerageDashboard } from '@/features/dashboard/useBrokerageDashboard'
import { monthRows } from '@/lib/brokerageRevenue'
import { monthRange, monthLabel } from '@/features/fleet-profitability/monthRange'
import { cashGrowthModel, type MonthProfit } from './growthTargetModel'

const money = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n)
const color = (n: number) => (n > 0 ? 'var(--tms-badge-green)' : n < 0 ? 'var(--tms-badge-red)' : 'var(--tms-text-2)')
const LS_KEY = 'bcat.cashGrowthTarget.v1'
const label: React.CSSProperties = { fontSize: 11, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }
const cell: React.CSSProperties = { padding: '6px 10px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }

function loadInputs(): { overhead: number; otherOut: number } {
  try {
    const v = JSON.parse(localStorage.getItem(LS_KEY) ?? 'null') as { overhead?: number; otherOut?: number } | null
    if (v && Number.isFinite(v.overhead) && Number.isFinite(v.otherOut)) return { overhead: v.overhead as number, otherOut: v.otherOut as number }
  } catch { /* defaults */ }
  return { overhead: 30_000, otherOut: 0 }
}

function MoneyInput({ value, onChange, testId, title }: { value: number; onChange: (n: number) => void; testId: string; title: string }) {
  return (
    <input
      type="number" inputMode="numeric" step={500} min={0} value={Number.isFinite(value) ? value : 0} title={title} data-testid={testId}
      onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0))}
      style={{ width: 120, height: 32, padding: '0 8px', borderRadius: 7, border: '1px solid var(--tms-border)', background: 'var(--tms-bg)', color: 'var(--tms-text)', fontSize: 14, fontVariantNumeric: 'tabular-nums' }}
    />
  )
}

/**
 * Cash growth target — what monthly profit grows cash by $10k / $15k / $20k, read against the last three full months of the
 * same profit the cards above show. Overhead (costs the app does not carry) and any other cash that leaves the account are
 * typed in; both are remembered on this device.
 */
export function CashGrowthTarget() {
  const [inputs, setInputs] = useState(loadInputs)
  useEffect(() => { try { localStorage.setItem(LS_KEY, JSON.stringify(inputs)) } catch { /* private mode */ } }, [inputs])

  // The three last full months, oldest first. monthRange is cheap and its result only changes when the month does.
  const ranges = useMemo(() => [monthRange(3), monthRange(2), monthRange(1)], [])
  const [r3, r2, r1] = ranges
  const ivan1 = useFleetMonthlyNet(r1)
  const ivan2 = useFleetMonthlyNet(r2)
  const ivan3 = useFleetMonthlyNet(r3)
  const { rows: amzRows, loading: amzLoading } = useAmazonProfitability()
  const { rows: ooRows, loading: ooLoading } = useOwnerOperatorProfitability()
  const months = useMemo(() => ranges.map((r) => r.start.slice(0, 7)), [ranges])
  const brokerage = useBrokerageDashboard(months[0], months[2])
  const brokerageRows = useMemo(
    () => (brokerage.state === 'ready' && brokerage.scope === 'ALL' ? monthRows(brokerage.rows, months, brokerage.divisions) : null),
    [brokerage.state, brokerage.scope, brokerage.rows, brokerage.divisions, months],
  )

  const loading = ivan1.loading || ivan2.loading || ivan3.loading || amzLoading || ooLoading || brokerage.state === 'loading'
  const data: MonthProfit[] = useMemo(() => {
    const ivans = [ivan3.net, ivan2.net, ivan1.net]
    return ranges.map((r, i) => ({
      month: months[i],
      ivan: ivans[i],
      ownerOp: aggregateOwnerOperator(ooRows, r.start, r.end, { prorate: true }).profit,
      amazon: aggregateAmazon(amzRows, r.start, r.end, { prorate: true }).profit,
      brokerage: (brokerageRows?.[i]?.profitCents ?? 0) / 100,
    }))
  }, [ranges, months, ivan1.net, ivan2.net, ivan3.net, ooRows, amzRows, brokerageRows])
  const model = useMemo(() => cashGrowthModel(data, inputs.overhead, inputs.otherOut), [data, inputs])
  const brokerageMissing = !loading && brokerageRows === null

  return (
    <div data-testid="cash-growth-target" style={{ background: 'var(--tms-card)', border: '1px solid var(--tms-border)', borderRadius: 12, boxShadow: 'var(--tms-shadow)', overflow: 'hidden' }}>
      <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--tms-border)', display: 'flex', alignItems: 'center', gap: 10 }}>
        <Target size={16} style={{ color: 'var(--tms-primary)' }} />
        <div>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--tms-text)' }}>Cash growth target</div>
          <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>
            What monthly profit grows cash by $10–20k · last 3 full months · Ivan + owner operators + Amazon + brokerage
          </div>
        </div>
      </div>

      <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 18 }}>
        <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={label}>Monthly costs not in the app</span>
            <MoneyInput value={inputs.overhead} testId="cgt-overhead" title="Overhead the app does not carry" onChange={(n) => setInputs((p) => ({ ...p, overhead: n }))} />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={label}>Other cash out per month</span>
            <MoneyInput value={inputs.otherOut} testId="cgt-other" title="Owner draws, taxes, loan payments, equipment" onChange={(n) => setInputs((p) => ({ ...p, otherOut: n }))} />
          </label>
          <div style={{ fontSize: 12, color: 'var(--tms-muted)', maxWidth: 360 }}>
            Other cash out is anything that leaves the account that is not a cost above (draws, taxes, loan or lease payments). Assumes receivables and payables stay at their usual level.
          </div>
        </div>

        {loading ? (
          <div style={{ padding: '12px 0', textAlign: 'center', fontSize: 13, color: 'var(--tms-muted)' }}>Loading…</div>
        ) : (
          <>
            {brokerageMissing && (
              <div role="status" style={{ fontSize: 12.5, color: 'var(--tms-badge-orange)' }}>
                Brokerage profit is not available right now, so these totals leave it out and read low.
              </div>
            )}
            <div style={{ overflowX: 'auto' }}>
              <table data-testid="cgt-targets" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ ...label, borderBottom: '1px solid var(--tms-border)' }}>
                    <th style={{ ...cell, textAlign: 'left' }}>Cash growth per month</th>
                    <th style={cell}>Profit needed</th>
                    <th style={cell}>Your 3-month average</th>
                    <th style={cell}>Ahead / short</th>
                  </tr>
                </thead>
                <tbody>
                  {model.rows.map((r) => (
                    <tr key={r.growth} style={{ borderBottom: '1px solid var(--tms-border)' }}>
                      <td style={{ ...cell, textAlign: 'left', fontWeight: 600 }}>+{money(r.growth)}</td>
                      <td style={cell}>{money(r.profitNeeded)}</td>
                      <td style={cell}>{money(model.avgProfit)}</td>
                      <td style={{ ...cell, fontWeight: 700, color: color(r.gap) }}>{r.gap >= 0 ? '+' : '−'}{money(Math.abs(r.gap))} {r.onTrack ? '✓' : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ fontSize: 13, color: 'var(--tms-text-2)' }}>
              At the {money(model.avgProfit)} average, cash grows about{' '}
              <b style={{ color: color(model.avgCashGrowth) }}>{money(model.avgCashGrowth)}</b> a month. Break-even profit is {money(model.breakEven)}.
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table data-testid="cgt-months" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ ...label, borderBottom: '1px solid var(--tms-border)' }}>
                    <th style={{ ...cell, textAlign: 'left' }}>Month</th>
                    <th style={cell}>Ivan</th><th style={cell}>Owner operators</th><th style={cell}>Amazon</th><th style={cell}>Brokerage</th>
                    <th style={cell}>Total profit</th><th style={cell}>Cash growth</th>
                  </tr>
                </thead>
                <tbody>
                  {model.months.map((m, i) => (
                    <tr key={m.month} style={{ borderBottom: '1px solid var(--tms-border)' }}>
                      <td style={{ ...cell, textAlign: 'left', fontWeight: 600 }}>{monthLabel(ranges[i])}</td>
                      <td style={{ ...cell, color: color(m.ivan) }}>{money(m.ivan)}</td>
                      <td style={{ ...cell, color: color(m.ownerOp) }}>{money(m.ownerOp)}</td>
                      <td style={{ ...cell, color: color(m.amazon) }}>{money(m.amazon)}</td>
                      <td style={{ ...cell, color: color(m.brokerage) }}>{money(m.brokerage)}</td>
                      <td style={{ ...cell, fontWeight: 700 }}>{money(m.total)}</td>
                      <td style={{ ...cell, fontWeight: 700, color: color(m.cashGrowth) }}>{money(m.cashGrowth)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
