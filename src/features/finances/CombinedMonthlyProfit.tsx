import { useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Wallet } from 'lucide-react'
import { useFleetMonthlyNet } from '@/hooks/useFleetMonthlyNet'
import { useAmazonProfitability, aggregateAmazon } from '@/hooks/useAmazonProfitability'
import { useOwnerOperatorProfitability, aggregateOwnerOperator } from '@/hooks/useOwnerOperatorProfitability'
import { useIsMobile } from '@/hooks/useIsMobile'
import { monthRange, monthLabel } from '@/features/fleet-profitability/monthRange'

const money = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n)
const netColor = (n: number) => (n > 0 ? 'var(--tms-badge-green)' : n < 0 ? 'var(--tms-badge-red)' : 'var(--tms-text-2)')
const navBtn: React.CSSProperties = { width: 28, height: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--tms-card)', border: '1px solid var(--tms-border)', borderRadius: 7, cursor: 'pointer', color: 'var(--tms-text-2)' }

/**
 * Combined monthly profitability — Ivan (LOCAL fleet net) + Amazon (driver profit to
 * the company), summed for the month. Uses the same math as the Monthly P&L cards.
 */
export function CombinedMonthlyProfit() {
  const isMobile = useIsMobile()
  const [monthOffset, setMonthOffset] = useState(0)
  const range = monthRange(monthOffset)
  const ivan = useFleetMonthlyNet(range)
  const { rows: amzRows, loading: amzLoading } = useAmazonProfitability()
  const { rows: ownerOpRows, loading: ownerOpLoading } = useOwnerOperatorProfitability()
  const amazon = useMemo(() => aggregateAmazon(amzRows, range.start, range.end, { prorate: true }), [amzRows, range.start, range.end])
  const ownerOp = useMemo(() => aggregateOwnerOperator(ownerOpRows, range.start, range.end, { prorate: true }), [ownerOpRows, range.start, range.end])
  const combined = ivan.net + ownerOp.profit + amazon.profit
  // ANY source still loading means the total is partial. This was `&&`, so the figure
  // settled as soon as the first source arrived and then jumped as the others landed.
  const loading = ivan.loading || amzLoading || ownerOpLoading

  return (
    <div style={{ background: 'var(--tms-card)', border: '1px solid var(--tms-border)', borderRadius: 12, boxShadow: 'var(--tms-shadow)', overflow: 'hidden' }}>
      <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--tms-border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Wallet size={16} style={{ color: 'var(--tms-primary)' }} />
          <div>
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--tms-text)' }}>Total monthly profitability</div>
            <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>Ivan + owner operators + Amazon · {monthLabel(range)}</div>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button onClick={() => setMonthOffset((o) => o + 1)} style={navBtn} aria-label="Previous month"><ChevronLeft size={15} /></button>
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--tms-text-2)', minWidth: 120, textAlign: 'center' }}>
            {monthOffset === 0 ? 'This month to date' : monthLabel(range)}
          </span>
          <button onClick={() => setMonthOffset((o) => Math.max(0, o - 1))} disabled={monthOffset === 0} style={{ ...navBtn, opacity: monthOffset === 0 ? 0.4 : 1 }} aria-label="Next month"><ChevronRight size={15} /></button>
        </div>
      </div>

      <div style={{ padding: '20px' }}>
        {loading ? (
          <div style={{ padding: '12px 0', textAlign: 'center', fontSize: 13, color: 'var(--tms-muted)' }}>Loading…</div>
        ) : (
          <div style={{ display: 'flex', alignItems: isMobile ? 'stretch' : 'flex-end', flexDirection: isMobile ? 'column' : 'row', gap: isMobile ? 16 : 24 }}>
            <div style={{ minWidth: 200 }}>
              <div style={{ fontSize: 11, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Combined profit</div>
              <div style={{ fontSize: isMobile ? 30 : 34, fontWeight: 800, lineHeight: 1.1, marginTop: 2, color: netColor(combined), fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em' }}>{money(combined)}</div>
            </div>
            <div style={{
              display: 'flex', gap: 24, flex: 1, minWidth: 220,
              borderLeft: isMobile ? 'none' : '1px solid var(--tms-border)', paddingLeft: isMobile ? 0 : 24,
              borderTop: isMobile ? '1px solid var(--tms-border)' : 'none', paddingTop: isMobile ? 14 : 0,
            }}>
              <div style={{ flex: 1, minWidth: 120 }}>
                <div style={{ fontSize: 11, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Ivan (fleet net)</div>
                <div style={{ fontSize: 20, fontWeight: 700, marginTop: 2, color: netColor(ivan.net), fontVariantNumeric: 'tabular-nums' }}>{money(ivan.net)}</div>
              </div>
              <div style={{ flex: 1, minWidth: 120 }}>
                <div style={{ fontSize: 11, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Owner operators (profit)</div>
                <div style={{ fontSize: 20, fontWeight: 700, marginTop: 2, color: netColor(ownerOp.profit), fontVariantNumeric: 'tabular-nums' }}>{money(ownerOp.profit)}</div>
              </div>
              <div style={{ flex: 1, minWidth: 120 }}>
                <div style={{ fontSize: 11, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Amazon (profit)</div>
                <div style={{ fontSize: 20, fontWeight: 700, marginTop: 2, color: netColor(amazon.profit), fontVariantNumeric: 'tabular-nums' }}>{money(amazon.profit)}</div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
