/**
 * The Vendors page header strip: totals, the source filter, the Bills / Vendors toggle
 * and the pointer card for what is deliberately not in this queue. Display only — the
 * numbers come from `vendorApTotals` and the page owns every piece of state.
 */
import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { TmsAlert, TmsSegmentedTabs, TmsStatRow } from '@/features/tms/kit'
import { useAuth } from '@/hooks/useAuth'
import { formatCents } from '@/features/maintenance/maintenanceUi'
import type { VendorApTotals } from '@/lib/vendorApSources'

export type VendorView = 'bills' | 'vendors'

const VIEW_TABS: Array<{ key: VendorView; label: string }> = [
  { key: 'bills', label: 'Bills' },
  { key: 'vendors', label: 'Vendors' },
]

function billsLabel(n: number): string {
  return `${n} bill${n === 1 ? '' : 's'}`
}

export function VendorSourceStrip({
  totals,
  view,
  onView,
  statusTabs,
}: {
  totals: VendorApTotals
  view: VendorView
  onView: (view: VendorView) => void
  /** The payable-status tabs (All, Need to pay, Quickpay, Done…), shown where the source filter used to be; absent in the Vendors view. */
  statusTabs?: ReactNode
}) {
  const { hasPageAccess } = useAuth()
  // A link only for a viewer who can open the page; plain text otherwise.
  const pointer = (to: string, label: string, ...pages: string[]): ReactNode =>
    pages.some((p) => hasPageAccess(p)) ? <Link to={to}>{label}</Link> : <strong>{label}</strong>

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <TmsStatRow
        aria-label="Vendor payables"
        columns={5}
        compact
        items={[
          { key: 'outstanding', label: 'Outstanding', value: formatCents(totals.outstandingCents), sub: billsLabel(totals.outstandingCount) },
          { key: 'overdue', label: 'Overdue', value: String(totals.overdueCount), tone: totals.overdueCount > 0 ? 'bad' : undefined },
          { key: 'week', label: 'Due this week', value: String(totals.dueThisWeekCount) },
          { key: 'paid', label: 'Paid last 30 days', value: formatCents(totals.paidLast30Cents) },
          { key: 'unvalued', label: 'Unvalued', value: String(totals.unvaluedCount), sub: 'no amount yet' },
        ]}
      />
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        {statusTabs}
        <TmsSegmentedTabs
          size="sm"
          aria-label="View"
          tabs={VIEW_TABS}
          active={view}
          onSelect={(key) => onView(key as VendorView)}
        />
      </div>
      <TmsAlert tone="blue" icon={false} title="Not in this queue">
        Carrier bills → {pointer('/tms/invoicing/payable', 'Accounts Payable', 'carrierPay', 'tms')}. Driver settlements and
        payroll (every Wednesday) → {pointer('/driver-pay', 'Assets › settlements', 'driverPay', 'tms')}. Fuel-card
        statements → {pointer('/fuel', 'Assets › Fuel', 'fuel', 'tms')} (they reconcile in Expenses; they are not payable here).
      </TmsAlert>
    </div>
  )
}
