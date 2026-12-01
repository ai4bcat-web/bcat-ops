import { useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { Wrench, ChevronRight, Inbox } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useAuth } from '@/hooks/useAuth'
import { isPosted, isQueued } from '@/lib/invoiceStatus'

function money(cents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(cents / 100)
}

function money2(cents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)
}

function shortDate(d?: string): string {
  if (!d) return '—'
  const dt = new Date(`${d}T12:00:00`)
  if (isNaN(dt.getTime())) return d
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

// Start of the current calendar month, as YYYY-MM-DD.
function monthStart(): string {
  const n = new Date()
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-01`
}

/**
 * Recent repair invoices ingested from the repairs@bcatcorp.com pipeline (and any
 * added manually in Maintenance). Shows this-month spend plus the latest few.
 */
export function RepairInvoicesWidget() {
  const navigate = useNavigate()
  const { hasPageAccess } = useAuth()
  const canMaintenance = hasPageAccess('maintenance')
  const canInvoices = hasPageAccess('invoices')
  const allInvoices = useAppStore((s) => s.maintenanceInvoices)
  const equipment = useAppStore((s) => s.equipment)
  // Only posted invoices belong on the dashboard; pending (queued) and archived are excluded.
  const invoices = useMemo(() => allInvoices.filter(isPosted), [allInvoices])
  const pendingCount = useMemo(() => allInvoices.filter(isQueued).length, [allInvoices])

  const unitOf = useMemo(() => {
    const m = new Map(equipment.map((e) => [e.id, e]))
    return (id: string) => {
      const e = m.get(id)
      return e ? `#${e.unitNumber}${e.nickname ? ` · ${e.nickname}` : ''}` : '—'
    }
  }, [equipment])

  const sorted = useMemo(
    () => [...invoices].sort((a, b) => (b.date ?? b.createdAt).localeCompare(a.date ?? a.createdAt)),
    [invoices],
  )
  const recent = sorted.slice(0, 5)

  const ms = monthStart()
  const monthSpend = useMemo(
    () => invoices.filter((i) => (i.date ?? '') >= ms).reduce((s, i) => s + i.amount, 0),
    [invoices, ms],
  )
  const monthCount = useMemo(
    () => invoices.filter((i) => (i.date ?? '') >= ms).length,
    [invoices, ms],
  )

  return (
    <div className="tms-card" style={{ padding: '20px 20px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Wrench size={16} style={{ color: 'var(--tms-muted)' }} />
          <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--tms-text)' }}>Recent Repair Invoices</div>
        </div>
        {canMaintenance && (
          <button onClick={() => navigate('/maintenance')} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--tms-primary)', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontWeight: 500 }}>
            View all <ChevronRight size={12} />
          </button>
        )}
      </div>

      {/* Awaiting-review heads-up — links straight to the Review Queue. */}
      {pendingCount > 0 && (
        canInvoices ? (
          <button
            onClick={() => navigate('/invoices?tab=queue')}
            style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 12px', borderRadius: 8, background: 'var(--tms-badge-orange-tint)', border: '1px solid var(--tms-badge-orange)', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left', width: '100%' }}
          >
            <Inbox size={15} style={{ color: 'var(--tms-badge-orange)', flexShrink: 0 }} />
            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--tms-badge-orange)' }}>{pendingCount} invoice{pendingCount === 1 ? '' : 's'} awaiting review</span>
            <ChevronRight size={13} style={{ color: 'var(--tms-badge-orange)', marginLeft: 'auto' }} />
          </button>
        ) : (
          <div
            style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 12px', borderRadius: 8, background: 'var(--tms-badge-orange-tint)', border: '1px solid var(--tms-badge-orange)', fontFamily: 'inherit', textAlign: 'left', width: '100%' }}
          >
            <Inbox size={15} style={{ color: 'var(--tms-badge-orange)', flexShrink: 0 }} />
            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--tms-badge-orange)' }}>{pendingCount} invoice{pendingCount === 1 ? '' : 's'} awaiting review</span>
          </div>
        )
      )}

      {/* This-month summary */}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, background: 'var(--tms-bg)', border: '1px solid var(--tms-border)', borderRadius: 8, padding: '10px 14px' }}>
        <span style={{ fontSize: 22, fontWeight: 700, color: 'var(--tms-text)', fontVariantNumeric: 'tabular-nums' }}>{money(monthSpend)}</span>
        <span style={{ fontSize: 12, color: 'var(--tms-muted)' }}>this month · {monthCount} {monthCount === 1 ? 'invoice' : 'invoices'}</span>
      </div>

      {/* Latest invoices */}
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {recent.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--tms-muted)', padding: '8px 0' }}>No repair invoices yet.</div>
        ) : recent.map((inv) => {
          const body = (
            <>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--tms-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {inv.vendor || 'Unknown vendor'}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--tms-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {unitOf(inv.equipmentId)} · {shortDate(inv.date)}{inv.invoiceNumber ? ` · #${inv.invoiceNumber}` : ''}
                </div>
              </div>
              <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--tms-text)', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{money2(inv.amount)}</span>
            </>
          )
          return canMaintenance ? (
            <button
              key={inv.id}
              onClick={() => navigate('/maintenance')}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--tms-border)', background: 'none', border: 'none', borderBottomStyle: 'solid', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left', width: '100%' }}
            >
              {body}
            </button>
          ) : (
            <div
              key={inv.id}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--tms-border)' }}
            >
              {body}
            </div>
          )
        })}
      </div>
    </div>
  )
}
