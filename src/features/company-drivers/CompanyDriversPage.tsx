/**
 * Company Drivers — one page for Ivan's own drivers, two tabs:
 *   Hours      → the time cards (`/hours`, HoursPage)
 *   Ivan app   → each driver's app as they see it, via impersonation (`/ivan-driver-app`)
 * The tabs are routes, so existing links and the driver view's Back button still land
 * on the right tab. The share link for the drivers' app sits above both.
 */
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Check, Copy } from 'lucide-react'
import { useAuth } from '@/hooks/useAuth'
import { DRIVER_PORTAL_URL } from '@/lib/driverPortal'
import { HoursPage } from '@/features/hours/HoursPage'
import { IvanDriverAppPage } from '@/features/ivan-driver-app/IvanDriverAppPage'

export type CompanyDriversTab = 'hours' | 'app'

const tabStyle = (active: boolean): React.CSSProperties => ({
  padding: '8px 16px', fontSize: 13.5, fontWeight: 600, textDecoration: 'none',
  color: active ? 'var(--tms-primary)' : 'var(--tms-text-2)',
  borderBottom: `2px solid ${active ? 'var(--tms-primary)' : 'transparent'}`, marginBottom: -1,
})

export function CompanyDriversPage({ tab }: { tab: CompanyDriversTab }) {
  const { hasPageAccess } = useAuth()
  const [copied, setCopied] = useState(false)

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(DRIVER_PORTAL_URL)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch { /* clipboard blocked: the link is visible to copy by hand */ }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div style={{ flex: '0 0 auto', padding: '10px 24px 0', borderBottom: '1px solid var(--tms-border)', background: 'var(--tms-card)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12.5, color: 'var(--tms-text-2)', paddingBottom: 8 }}>
          <span>Company drivers&rsquo; app link:</span>
          <code style={{ fontSize: 12, color: 'var(--tms-text)', background: 'var(--tms-bg)', padding: '2px 6px', borderRadius: 6 }}>{DRIVER_PORTAL_URL}</code>
          <button type="button" onClick={copyLink} aria-label="Copy driver app link"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, height: 26, padding: '0 10px', borderRadius: 7, border: '1px solid var(--tms-border)', background: 'var(--tms-card)', color: 'var(--tms-text-2)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>
            {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? 'Copied' : 'Copy link'}
          </button>
          <span style={{ color: 'var(--tms-muted)' }}>New drivers: invite them from the Ivan app tab.</span>
        </div>
        <div role="tablist" style={{ display: 'flex', gap: 4 }}>
          {hasPageAccess('hours') && (
            <Link role="tab" aria-selected={tab === 'hours'} to="/hours" style={tabStyle(tab === 'hours')}>Hours</Link>
          )}
          {hasPageAccess('ivanDriverApp') && (
            <Link role="tab" aria-selected={tab === 'app'} to="/ivan-driver-app" style={tabStyle(tab === 'app')}>Ivan app</Link>
          )}
        </div>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        {tab === 'hours' ? <HoursPage /> : <IvanDriverAppPage />}
      </div>
    </div>
  )
}
