import { useMemo } from 'react'
import { Receipt } from 'lucide-react'
import { useVendorPayables } from '@/hooks/useVendorPayables'
import { vendorApTotals } from '@/lib/vendorApTotals'
import { toLocalDateString } from '@/lib/payPeriod'
import { DashCard, DashRow, Headline, ShareBar } from './DashCard'

function cents(n: number): string {
  return `$${(n / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/**
 * The vendor AP queue as money: what we owe, what is late, what is due this week. These are vendor
 * (non-carrier) bills from Vendors — repairs, maintenance, fuel, parts — not carrier pay, which is the
 * Accounts payable card.
 */
export function VendorApCard({ onOpen }: { onOpen: () => void }) {
  const { items, loading } = useVendorPayables()
  const totals = useMemo(() => vendorApTotals(items, toLocalDateString(new Date())), [items])
  const rows = [
    { label: 'Overdue', count: totals.overdue.count, amount: totals.overdue.amount, color: 'var(--tms-badge-red)' },
    { label: 'Due this week', count: totals.dueThisWeek.count, amount: totals.dueThisWeek.amount, color: 'var(--tms-badge-orange)' },
    { label: 'Paid last 30 days', count: null, amount: totals.paidLast30, color: 'var(--tms-badge-green)' },
  ]
  return (
    <DashCard label="Vendor bills" dept="BCAT + IVAN" hint="Vendor (non-carrier) bills from Vendors. Carrier pay is Accounts payable." icon={<Receipt size={16} />} accent="var(--tms-badge-orange)" onOpen={onOpen}>
      <Headline
        value={loading && items.length === 0 ? '—' : cents(totals.outstandingAmount)}
        caption={`to pay · ${totals.outstandingCount} invoice${totals.outstandingCount === 1 ? '' : 's'}${totals.unvalued ? ` · ${totals.unvalued} without an amount` : ''}${totals.nextDue ? ` · next due ${totals.nextDue}` : ''}`}
      />
      <ShareBar part={totals.overdue.amount} whole={totals.outstandingAmount} color="var(--tms-badge-red)" label="Overdue of to pay" />
      {/* Rows sit right under the headline, like the other panels (the tiles pin theirs to the bottom). */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
        {rows.map((r) => <DashRow key={r.label} color={r.color} label={r.label} count={r.count} value={cents(r.amount)} />)}
      </div>
    </DashCard>
  )
}
