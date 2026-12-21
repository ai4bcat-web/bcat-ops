/**
 * Month over month, every dashboard category side by side (Ryne 2026-12-21: "a view on this page to see comparisons
 * month over month for all these categories"). One row per category, one column per month for the last six, the
 * current month to date at the right, and the last completed month's change against the one before it. Each row reads
 * the same source as its dashboard card, so a month here is the card's month.
 */
import { useEffect, useMemo, useState } from 'react'
import { TrendingDown, TrendingUp } from 'lucide-react'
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
    return out
  }, [metrics, transactions, fuelLoading, maintenance, vendorItems, vendorLoading, invoices, bills, months, showFuel, showAr, showAp])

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
              <tr key={r.key} data-testid={`mom-row-${r.key}`} style={{ borderTop: '1px solid var(--tms-border)' }}>
                <td style={{ ...td, textAlign: 'left' }}>
                  {(i === 0 || rows[i - 1].group !== r.group) && <div style={{ fontSize: 10.5, letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--tms-muted)', marginBottom: 2 }}>{r.group}</div>}
                  <div style={{ fontWeight: 600, color: 'var(--tms-text)' }}>{r.label}</div>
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
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const th: React.CSSProperties = { padding: '10px 14px', fontWeight: 600, whiteSpace: 'nowrap' }
const td: React.CSSProperties = { padding: '9px 14px', textAlign: 'right', whiteSpace: 'nowrap', verticalAlign: 'middle' }
