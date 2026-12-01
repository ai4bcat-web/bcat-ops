import { useEffect, useMemo, useState } from 'react'
import { Fuel, ArrowUp, ArrowDown, Table2, LineChart as LineChartIcon, ChevronLeft, ChevronRight } from 'lucide-react'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { useFuelTransactions, type FuelTransaction } from '@/hooks/useFuelTransactions'
import { listDriverPaySettings } from '@/lib/apiClient'
import { fuelDedupKey, normalizeCard } from '@/lib/driverFuel'
import { sundayOf, shiftWeek } from '@/features/driver-pay/week'
import { useAppStore } from '@/store/useAppStore'

// Diesel + blends only — excludes DEF, discount/cardlock, scale, cash.
const DIESEL_TYPES = new Set(['ULSD', 'FUEL', 'B5', 'B20', 'REG', 'PREM', 'DSL', 'BIO'])
const isDiesel = (tx: FuelTransaction) => DIESEL_TYPES.has((tx.fuelType ?? '').toUpperCase().trim())

const WEEKS = 12
const MONTHS = 12
const perGal = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 3, maximumFractionDigits: 3 })
const perGal2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })
const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

function weekStartISO(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() - d.getUTCDay()) // back to Sunday
  return d.toISOString().slice(0, 10)
}
function weekLabel(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', timeZone: 'UTC' })
}
function monthLabel(key: string): string {
  return new Date(`${key}-01T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })
}

const navBtn = (disabled: boolean): React.CSSProperties => ({
  display: 'flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 26,
  borderRadius: 6, border: 'none', background: 'transparent', padding: 0,
  cursor: disabled ? 'default' : 'pointer',
  color: disabled ? 'var(--tms-muted)' : 'var(--tms-text)', opacity: disabled ? 0.4 : 1,
})

const TH: React.CSSProperties = { fontSize: 10.5, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', padding: '8px 16px', textAlign: 'right', whiteSpace: 'nowrap' }
const TD: React.CSSProperties = { fontSize: 13, color: 'var(--tms-text)', padding: '9px 16px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }

type View = 'week' | 'month'
type Mode = 'graph' | 'table'

/**
 * Current average diesel price for the Ivan/fleet trucks — gallons-weighted from our own
 * fuel purchases, by week or by month. Amazon drivers' cards are excluded. The window can
 * be paged back through history (prev/next) and viewed as a chart or a table.
 *
 * `perTruck` (Fleet Manager Dashboard) adds a truck selector so the price/gallons/spend
 * can be filtered to a single truck, plus a Spend column in the table view. When a
 * specific truck is chosen the Amazon-card exclusion is bypassed (you asked for THAT truck).
 */
export function DieselPriceWidget({ perTruck = false }: { perTruck?: boolean } = {}) {
  const { transactions, loading } = useFuelTransactions()
  const equipment = useAppStore((s) => s.equipment)
  const [view, setView] = useState<View>('week')
  const [mode, setMode] = useState<Mode>('graph')
  const [offset, setOffset] = useState(0)   // 0 = window ending now, 1 = one period earlier, …
  const [amazonCards, setAmazonCards] = useState<Set<string>>(new Set())
  const [truckId, setTruckId] = useState<string>('all')

  const trucks = useMemo(
    () => equipment.filter((e) => e.type === 'truck').sort((a, b) => a.unitNumber.localeCompare(b.unitNumber, undefined, { numeric: true })),
    [equipment],
  )

  // Matcher for the selected truck: by truckId, unit number, or one of its fuel cards.
  const truckMatch = useMemo(() => {
    if (truckId === 'all') return null
    const eq = equipment.find((e) => e.id === truckId)
    if (!eq) return null
    const cards = new Set((eq.fuelCardNumbers ?? []).map(normalizeCard).filter(Boolean))
    return (t: FuelTransaction) =>
      t.truckId === eq.id ||
      (!!eq.unitNumber && t.unitNumber === eq.unitNumber) ||
      cards.has(normalizeCard(t.cardNumber))
  }, [truckId, equipment])

  // Switching the period unit makes the offset ambiguous — jump back to current.
  const changeView = (v: View) => { setView(v); setOffset(0) }

  // Amazon driver fuel cards — excluded from the fleet diesel average.
  useEffect(() => {
    let alive = true
    listDriverPaySettings()
      .then((settings) => {
        if (!alive) return
        // Current card AND every pinned past card: a swapped card's old fills are still
        // the owner operator's, and must not start counting as company diesel.
        const cards = settings
          .filter((s) => (s.payGroup ?? 'AMAZON') === 'AMAZON' && s.active !== false)
          .flatMap((s) => [s.fuelCardNumber, ...(s.fuelCardHistory ?? []).map((w) => w.cardNumber)])
          .map((c) => normalizeCard(c))
          .filter(Boolean)
        setAmazonCards(new Set(cards))
      })
      .catch(() => { /* if it fails, just don't exclude — better than blank */ })
    return () => { alive = false }
  }, [])

  const { series, current, delta } = useMemo(() => {
    const key = (iso: string) => (view === 'week' ? weekStartISO(iso) : iso.slice(0, 7))

    // Fleet diesel fills (exclude Amazon cards + non-diesel), de-duplicated, by period.
    const seen = new Set<string>()
    const byPeriod = new Map<string, { amount: number; qty: number }>()
    for (const t of transactions) {
      if (!isDiesel(t) || !(t.quantity > 0)) continue
      // Filtering to one truck? Keep only its fills (and don't apply the Amazon exclusion —
      // the manager explicitly asked for THIS truck). Otherwise exclude Amazon driver cards.
      if (truckMatch) { if (!truckMatch(t)) continue }
      else if (amazonCards.has(normalizeCard(t.cardNumber))) continue
      const k = fuelDedupKey(t)
      if (seen.has(k)) continue
      seen.add(k)
      const p = key(t.transactionDate)
      const acc = byPeriod.get(p) ?? { amount: 0, qty: 0 }
      acc.amount += t.amount || 0; acc.qty += t.quantity || 0
      byPeriod.set(p, acc)
    }

    // Ordered period buckets (oldest → newest), shifted back by `offset` periods.
    const buckets: { id: string; label: string }[] = []
    if (view === 'week') {
      for (let i = WEEKS - 1; i >= 0; i--) { const ws = shiftWeek(sundayOf(), -(i + offset)); buckets.push({ id: ws, label: weekLabel(ws) }) }
    } else {
      const now = new Date()
      for (let i = MONTHS - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i - offset, 1)
        const id = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        buckets.push({ id, label: monthLabel(id) })
      }
    }

    const series = buckets.map(({ id, label }) => {
      const acc = byPeriod.get(id)
      return {
        period: label,
        price: acc && acc.qty > 0 ? Math.round((acc.amount / acc.qty) * 1000) / 1000 : null,
        gallons: acc ? acc.qty : 0,
        spend: acc ? acc.amount : 0,
      }
    })
    const withData = series.filter((s) => s.price != null)
    const current = withData.length ? withData[withData.length - 1].price : null
    const prev = withData.length >= 2 ? withData[withData.length - 2].price : null
    const delta = current != null && prev != null ? current - prev : null
    return { series, current, delta }
  }, [transactions, amazonCards, view, offset, truckMatch])

  // Newest-first rows for the table, each with its change vs the prior (older) period.
  const rows = useMemo(
    () => series.map((s, i) => ({
      ...s,
      change: i > 0 && s.price != null && series[i - 1].price != null ? s.price - (series[i - 1].price as number) : null,
    })).reverse(),
    [series],
  )

  return (
    <div className="tms-card">
      <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--tms-border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Fuel size={16} style={{ color: 'var(--tms-primary)' }} />
          <div>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--tms-text)' }}>Diesel price{perTruck && truckId !== 'all' ? ` · #${equipment.find((e) => e.id === truckId)?.unitNumber ?? ''}` : ''}</div>
            <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>
              {truckId === 'all' ? 'Fleet average' : 'Truck average'} $/gal · last {view === 'week' ? WEEKS : MONTHS} {view}s{offset > 0 ? ' (history)' : ''}
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          {perTruck && (
            <select
              value={truckId}
              onChange={(e) => { setTruckId(e.target.value); setOffset(0) }}
              aria-label="Filter by truck"
              style={{ height: 30, borderRadius: 8, border: '1px solid var(--tms-border)', background: 'var(--tms-card)', color: 'var(--tms-text)', fontSize: 12.5, padding: '0 8px', fontFamily: 'inherit', cursor: 'pointer' }}
            >
              <option value="all">All fleet trucks</option>
              {trucks.map((t) => (
                <option key={t.id} value={t.id}>#{t.unitNumber}{t.nickname ? ` · ${t.nickname}` : ''}</option>
              ))}
            </select>
          )}
          {current != null && (
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: 26, fontWeight: 800, color: 'var(--tms-text)', fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em', lineHeight: 1 }}>
                {perGal.format(current)}<span style={{ fontSize: 12, fontWeight: 600, color: 'var(--tms-muted)', letterSpacing: 0 }}>/gal</span>
              </div>
              {delta != null && Math.abs(delta) >= 0.001 && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 12, fontWeight: 600, marginTop: 2, color: delta < 0 ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)' }}>
                  {delta < 0 ? <ArrowDown size={13} /> : <ArrowUp size={13} />}{perGal.format(Math.abs(delta))} <span style={{ fontWeight: 500, color: 'var(--tms-muted)' }}>{view === 'week' ? 'wk/wk' : 'mo/mo'}</span>
                </div>
              )}
            </div>
          )}
          {/* History navigation — page the window through previous periods */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {offset > 0 && (
              <button onClick={() => setOffset(0)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 600, color: 'var(--tms-primary)', fontFamily: 'inherit', padding: '0 2px' }}>
                Now
              </button>
            )}
            <div style={{ display: 'flex', gap: 2, background: 'var(--tms-bg)', borderRadius: 8, padding: 2 }}>
              <button onClick={() => setOffset((o) => o + 1)} aria-label="Earlier periods" style={navBtn(false)}>
                <ChevronLeft size={15} />
              </button>
              <button onClick={() => setOffset((o) => Math.max(0, o - 1))} disabled={offset === 0} aria-label="Later periods" style={navBtn(offset === 0)}>
                <ChevronRight size={15} />
              </button>
            </div>
          </div>
          {/* Week / month period */}
          <div style={{ display: 'flex', gap: 2, background: 'var(--tms-bg)', borderRadius: 8, padding: 2 }}>
            {(['week', 'month'] as View[]).map((v) => {
              const active = view === v
              return (
                <button key={v} onClick={() => changeView(v)}
                  style={{ padding: '5px 10px', borderRadius: 6, border: 'none', fontSize: 12, fontWeight: 600, cursor: 'pointer', textTransform: 'capitalize',
                    background: active ? 'var(--tms-card)' : 'transparent', color: active ? 'var(--tms-text)' : 'var(--tms-text-2)', boxShadow: active ? 'var(--tms-shadow)' : 'none' }}>
                  {v}
                </button>
              )
            })}
          </div>
          {/* Graph / table view */}
          <div style={{ display: 'flex', gap: 2, background: 'var(--tms-bg)', borderRadius: 8, padding: 2 }}>
            {([['table', Table2], ['graph', LineChartIcon]] as const).map(([m, Icon]) => {
              const active = mode === m
              return (
                <button key={m} onClick={() => setMode(m)} aria-label={m === 'table' ? 'Table view' : 'Graph view'}
                  style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '5px 10px', borderRadius: 6, border: 'none', fontSize: 12, fontWeight: 600, cursor: 'pointer', textTransform: 'capitalize',
                    background: active ? 'var(--tms-card)' : 'transparent', color: active ? 'var(--tms-text)' : 'var(--tms-text-2)', boxShadow: active ? 'var(--tms-shadow)' : 'none' }}>
                  <Icon size={13} /> {m}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      {loading && current == null ? (
        <div style={{ height: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, color: 'var(--tms-muted)' }}>Loading…</div>
      ) : current == null ? (
        <div style={{ height: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, color: 'var(--tms-muted)' }}>No fleet diesel purchases recorded for this window.</div>
      ) : mode === 'graph' ? (
        <div style={{ padding: '12px 12px 6px' }}>
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={series} margin={{ top: 8, right: 20, bottom: 4, left: 4 }}>
              <CartesianGrid stroke="var(--tms-chart-grid)" strokeDasharray="3 4" vertical={false} />
              <XAxis dataKey="period" tick={{ fill: 'var(--tms-chart-axis)', fontSize: 11 }} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={(v) => perGal2.format(Number(v))} domain={['auto', 'auto']} tick={{ fill: 'var(--tms-chart-axis)', fontSize: 11 }} axisLine={false} tickLine={false} width={56} />
              <Tooltip formatter={(v) => [perGal.format(Number(v)), 'Avg $/gal']}
                contentStyle={{ background: 'var(--tms-card)', color: 'var(--tms-text)', border: '1px solid var(--tms-border)', borderRadius: 8, fontSize: 12, boxShadow: 'var(--tms-shadow-pop)' }} />
              <Line type="monotone" dataKey="price" name="Avg $/gal" stroke="var(--tms-chart-1)" strokeWidth={2} dot={{ r: 3 }} connectNulls />
            </LineChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--tms-border)' }}>
                <th style={{ ...TH, textAlign: 'left' }}>{view === 'week' ? 'Week of' : 'Month'}</th>
                <th style={TH}>Gallons</th>
                {perTruck && <th style={TH}>Spend</th>}
                <th style={TH}>Avg $/gal</th>
                <th style={TH}>Change</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i} style={{ borderBottom: '1px solid var(--tms-border)' }}>
                  <td style={{ ...TD, textAlign: 'left', fontWeight: 600 }}>{r.period}</td>
                  <td style={{ ...TD, color: r.gallons ? 'var(--tms-text)' : 'var(--tms-muted)' }}>{r.gallons ? Math.round(r.gallons).toLocaleString('en-US') : '—'}</td>
                  {perTruck && <td style={{ ...TD, color: r.spend ? 'var(--tms-text)' : 'var(--tms-muted)' }}>{r.spend ? usd0.format(r.spend) : '—'}</td>}
                  <td style={{ ...TD, fontWeight: 600, color: r.price == null ? 'var(--tms-muted)' : 'var(--tms-text)' }}>{r.price == null ? '—' : perGal.format(r.price)}</td>
                  <td style={{ ...TD, color: r.change == null || Math.abs(r.change) < 0.001 ? 'var(--tms-muted)' : r.change < 0 ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)' }}>
                    {r.change == null || Math.abs(r.change) < 0.001 ? '—' : `${r.change < 0 ? '−' : '+'}${perGal.format(Math.abs(r.change))}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
