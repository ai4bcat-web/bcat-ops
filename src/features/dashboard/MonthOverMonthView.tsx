/**
 * Month over month, every dashboard category side by side (Ryne 2026-12-21: "a view on this page to see comparisons
 * month over month for all these categories"). One row per category, one column per month for the last six, the
 * current month to date at the right, and the last completed month's change against the one before it. Each row reads
 * the same source as its dashboard card, so a month here is the card's month.
 */
import { Fragment, useEffect, useMemo, useState } from 'react'
import { TrendingDown, TrendingUp, ChevronRight } from 'lucide-react'
import { Bar, BarChart, CartesianGrid, Cell, LabelList, ResponsiveContainer, Tooltip as RTooltip, XAxis, YAxis } from 'recharts'
import { useAuth } from '@/hooks/useAuth'
import { useAppStore } from '@/store/useAppStore'
import { useFuelTransactions } from '@/hooks/useFuelTransactions'
import { useMonthlyMetrics } from '@/hooks/useMonthlyMetrics'
import { useVendorPayables } from '@/hooks/useVendorPayables'
import { listBillsByMonth, listInvoicesByMonth } from '@/lib/apiClient'
import { isFuelSpend } from '@/lib/fuelSpend'
import { isPosted } from '@/lib/invoiceStatus'
import { momMonths, pctChange, sumByMonth } from '@/lib/monthOverMonth'
import { TZ } from '@/lib/date'
import { monthRows, monthRowsFromRep } from '@/lib/brokerageRevenue'
import { useBrokerageDashboard } from './useBrokerageDashboard'
import type { CarrierBillRecord, InvoiceRecord } from '@/types/tms'

const money0 = (cents: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(cents / 100)
const count = (n: number) => new Intl.NumberFormat('en-US').format(n)
const MONTHS = 6

interface Row {
  key: string
  label: string
  note: string
  group: string
  fmt: (n: number) => string
  /** Whether a rise is good news (revenue) or bad (a cost). */
  goodWhen: 'up' | 'down'
  values: Record<string, number> | null
}

export function MonthOverMonthView() {
  const { hasPageAccess, isAdmin } = useAuth()
  const today = useMemo(() => new Date().toLocaleDateString('en-CA', { timeZone: TZ }), [])
  const months = useMemo(() => momMonths(today, MONTHS), [today])

  const showFuel = isAdmin || hasPageAccess('fuel')
  const showAr = hasPageAccess('invoicing')
  const showAp = hasPageAccess('carrierPay')

  const metrics = useMonthlyMetrics(MONTHS - 1)
  const { transactions, loading: fuelLoading } = useFuelTransactions()
  const maintenance = useAppStore((s) => s.maintenanceInvoices)
  const { items: vendorItems, loading: vendorLoading } = useVendorPayables()

  // Brokerage (BCAT Logistics): the same rollup rows the Brokerage section reads; a rep sees only their own.
  const brokerage = useBrokerageDashboard(months[0].key, months[months.length - 1].key)
  const brokerageMonths = useMemo(() => {
    if (brokerage.state !== 'ready') return null
    const keys = months.map((m) => m.key)
    return brokerage.scope === 'OWN' ? monthRowsFromRep(brokerage.repMonths, keys, brokerage.divisions) : monthRows(brokerage.rows, keys, brokerage.divisions)
  }, [brokerage, months])

  // Invoices and carrier bills are read a month at a time; fetch the six once, only when this view is open.
  const [invoices, setInvoices] = useState<InvoiceRecord[] | null>(null)
  const [bills, setBills] = useState<CarrierBillRecord[] | null>(null)
  useEffect(() => {
    let live = true
    const keys = months.map((m) => m.key)
    if (showAr) Promise.all(keys.map((k) => listInvoicesByMonth(k).catch(() => [] as InvoiceRecord[]))).then((s) => { if (live) setInvoices(s.flat()) })
    if (showAp) Promise.all(keys.map((k) => listBillsByMonth(k).catch(() => [] as CarrierBillRecord[]))).then((s) => { if (live) setBills(s.flat()) })
    return () => { live = false }
  }, [months, showAr, showAp])

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    const fromBuckets = (pick: (b: (typeof metrics.months)[number]) => number) => Object.fromEntries(metrics.months.map((b) => [b.key, pick(b)]))
    out.push({ key: 'loads', label: 'Loads delivered', note: 'by delivery date', group: 'Operations', fmt: count, goodWhen: 'up', values: fromBuckets((b) => b.loads) })
    out.push({ key: 'revenue', label: 'Revenue', note: 'by delivery date', group: 'Operations', fmt: money0, goodWhen: 'up', values: fromBuckets((b) => b.revenue) })
    if (showFuel) {
      out.push({
        key: 'fuel', label: 'Fuel', note: 'card transactions', group: 'Costs', fmt: money0, goodWhen: 'down',
        values: fuelLoading && transactions.length === 0 ? null
          : sumByMonth(transactions.filter(isFuelSpend), months, (t) => t.transactionDate, (t) => Math.round(t.amount * 100)),
      })
    }
    out.push({
      key: 'maintenance', label: 'Maintenance', note: 'posted invoices', group: 'Costs', fmt: money0, goodWhen: 'down',
      values: sumByMonth(maintenance.filter(isPosted), months, (i) => i.date, (i) => i.amount),
    })
    out.push({
      key: 'vendor', label: 'Vendor bills', note: 'by invoice date', group: 'Costs', fmt: money0, goodWhen: 'down',
      values: vendorLoading && vendorItems.length === 0 ? null
        : sumByMonth(vendorItems.filter((v) => v.status !== 'STATEMENT' && v.amount != null), months, (v) => v.invoiceDate ?? v.createdAt, (v) => v.amount ?? 0),
    })
    if (showAr) {
      const live = (invoices ?? []).filter((i) => i.status !== 'VOID')
      out.push({ key: 'ar-invoiced', label: 'Invoiced', note: 'accounts receivable, by issue date', group: 'Receivable & payable', fmt: money0, goodWhen: 'up', values: invoices ? sumByMonth(live, months, (i) => i.invoiceMonth ?? i.issuedAt, (i) => i.totalCents) : null })
      out.push({ key: 'ar-collected', label: 'Collected', note: 'paid invoices, by paid date', group: 'Receivable & payable', fmt: money0, goodWhen: 'up', values: invoices ? sumByMonth(live.filter((i) => i.status === 'PAID'), months, (i) => i.paidAt, (i) => i.totalCents) : null })
    }
    if (showAp) {
      out.push({ key: 'ap-billed', label: 'Carrier bills', note: 'accounts payable, by bill date', group: 'Receivable & payable', fmt: money0, goodWhen: 'down', values: bills ? sumByMonth(bills.filter((b) => b.status !== 'VOID'), months, (b) => b.billMonth ?? b.billDate, (b) => b.grossCents) : null })
    }
    const fromBrokerage = (pick: (b: NonNullable<typeof brokerageMonths>[number]) => number) => brokerageMonths ? Object.fromEntries(brokerageMonths.map((b) => [b.month, pick(b)])) : null
    out.push({ key: 'bk-loads', label: 'Brokerage loads', note: 'BCAT Logistics, delivered', group: 'Brokerage', fmt: count, goodWhen: 'up', values: fromBrokerage((b) => b.loads) })
    out.push({ key: 'bk-revenue', label: 'Brokerage revenue', note: 'BCAT Logistics', group: 'Brokerage', fmt: money0, goodWhen: 'up', values: fromBrokerage((b) => b.revenueCents) })
    out.push({ key: 'bk-profit', label: 'Brokerage profit', note: 'revenue less carrier and other costs', group: 'Brokerage', fmt: money0, goodWhen: 'up', values: fromBrokerage((b) => b.profitCents) })
    return out
  }, [brokerageMonths, metrics, transactions, fuelLoading, maintenance, vendorItems, vendorLoading, invoices, bills, months, showFuel, showAr, showAp])

  // The row whose graph is open (click a row; click it again to close).
  const [openKey, setOpenKey] = useState<string | null>(null)
  const last = months.length - 2 // last completed month; the final column is this month to date
  return (
    <div className="tms-card" data-testid="mom-view" style={{ overflowX: 'auto' }}>
      <div style={{ padding: '14px 20px', borderBottom: '1px solid var(--tms-border)' }}>
        <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--tms-text)' }}>Month over month</div>
        <div style={{ fontSize: 12, color: 'var(--tms-muted)', marginTop: 2 }}>
          Last {MONTHS} months · {months[months.length - 1].label} is month to date · the change compares {months[last].label} with {months[last - 1].label}
        </div>
      </div>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums', fontSize: 13 }}>
        <thead>
          <tr style={{ color: 'var(--tms-muted)', fontSize: 11.5, textAlign: 'right' }}>
            <th style={{ ...th, textAlign: 'left' }}>Category</th>
            {months.map((m) => <th key={m.key} style={th}>{m.label}{m.partial ? ' (to date)' : ''}</th>)}
            <th style={th}>{months[last].label} vs {months[last - 1].label}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const prev = r.values?.[months[last - 1].key] ?? 0
            const cur = r.values?.[months[last].key] ?? 0
            const delta = r.values ? pctChange(prev, cur) : null
            const good = delta == null || delta === 0 ? null : (delta > 0) === (r.goodWhen === 'up')
            const color = good == null ? 'var(--tms-muted)' : good ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)'
            const Icon = delta != null && delta < 0 ? TrendingDown : TrendingUp
            return (
              <Fragment key={r.key}>
              <tr
                data-testid={`mom-row-${r.key}`}
                role="button" tabIndex={0} aria-expanded={openKey === r.key}
                title="Show the graph"
                onClick={() => setOpenKey(openKey === r.key ? null : r.key)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpenKey(openKey === r.key ? null : r.key) } }}
                style={{ borderTop: '1px solid var(--tms-border)', cursor: 'pointer', background: openKey === r.key ? 'var(--tms-surface-hover)' : undefined }}
              >
                <td style={{ ...td, textAlign: 'left' }}>
                  {(i === 0 || rows[i - 1].group !== r.group) && <div style={{ fontSize: 10.5, letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--tms-muted)', marginBottom: 2 }}>{r.group}</div>}
                  <div style={{ fontWeight: 600, color: 'var(--tms-text)', display: 'flex', alignItems: 'center', gap: 4 }}>
                    <ChevronRight size={13} style={{ transform: openKey === r.key ? 'rotate(90deg)' : undefined, transition: 'transform .12s', color: 'var(--tms-muted)' }} />{r.label}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--tms-muted)' }}>{r.note}</div>
                </td>
                {months.map((m) => (
                  <td key={m.key} style={{ ...td, color: 'var(--tms-text)', opacity: m.partial ? 0.7 : 1, fontStyle: m.partial ? 'italic' : undefined }}>
                    {r.values ? r.fmt(r.values[m.key] ?? 0) : '…'}
                  </td>
                ))}
                <td style={{ ...td, fontWeight: 600, color }}>
                  {delta == null ? '—' : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}><Icon size={12} />{delta > 0 ? '+' : ''}{delta}%</span>}
                </td>
              </tr>
              {openKey === r.key && (
                <tr data-testid={`mom-graph-${r.key}`}>
                  <td colSpan={months.length + 2} style={{ padding: '8px 20px 16px', background: 'var(--tms-surface-hover)' }}>
                    {r.values ? <RowGraph row={r} months={months} /> : <div style={{ padding: 24, color: 'var(--tms-muted)', fontSize: 13 }}>Still loading…</div>}
                  </td>
                </tr>
              )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const th: React.CSSProperties = { textAlign: 'right', padding: '10px 14px', fontWeight: 600, whiteSpace: 'nowrap' }
const td: React.CSSProperties = { padding: '9px 14px', textAlign: 'right', whiteSpace: 'nowrap', verticalAlign: 'middle' }

/** One category's months as bars, the current (partial) month faded; the tooltip adds the change from the month before. */
function RowGraph({ row, months }: { row: Row; months: { key: string; label: string; partial: boolean }[] }) {
  const data = months.map((m, i) => {
    const value = row.values?.[m.key] ?? 0
    const prev = i > 0 ? row.values?.[months[i - 1].key] ?? 0 : null
    return { label: m.label, value, partial: m.partial, change: prev == null ? null : pctChange(prev, value) }
  })
  const color = row.goodWhen === 'up' ? 'var(--tms-badge-green)' : 'var(--tms-chart-5)'
  return (
    <div>
      <div style={{ fontSize: 12, color: 'var(--tms-muted)', marginBottom: 6 }}>{row.label} by month · {row.note} · faded bar is the month so far</div>
      <ResponsiveContainer width="100%" height={220}>
        <BarChart data={data} margin={{ top: 22, right: 12, left: 4, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--tms-border)" />
          <XAxis dataKey="label" tick={{ fontSize: 11 }} tickLine={false} axisLine={false} />
          <YAxis tick={{ fontSize: 11 }} tickLine={false} axisLine={false} width={60} tickFormatter={(v) => row.fmt(v as number)} />
          <RTooltip
            cursor={{ fill: 'var(--tms-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.[0]) return null
              const d = payload[0].payload as (typeof data)[number]
              return (
                <div style={{ background: 'var(--tms-card)', border: '1px solid var(--tms-border)', borderRadius: 8, padding: '8px 12px', fontSize: 13, boxShadow: 'var(--tms-shadow-pop)' }}>
                  <div style={{ fontWeight: 600 }}>{d.label}{d.partial ? ' · to date' : ''}</div>
                  <div style={{ fontWeight: 700 }}>{row.fmt(d.value)}</div>
                  {d.change != null && <div style={{ color: 'var(--tms-muted)' }}>{d.change > 0 ? '+' : ''}{d.change}% vs the month before</div>}
                </div>
              )
            }}
          />
          <Bar dataKey="value" radius={[4, 4, 0, 0]} maxBarSize={64}>
            {data.map((d, i) => <Cell key={i} fill={color} fillOpacity={d.partial ? 0.45 : 1} />)}
            <LabelList dataKey="value" position="top" formatter={(v: unknown) => row.fmt(Number(v))} style={{ fontSize: 11, fill: 'var(--tms-text-2)' }} />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}
