/**
 * "Waive documents" (Documents card, admins only). Some loads need no paperwork to be billed. An admin can waive the
 * documents of this one load: Load Review and accounting stop asking for the POD and rate confirmation. A note is
 * required and the waiver is recorded with the admin's name; everyone sees the banner, only an admin can set or lift it.
 * A customer we factor cannot be waived (the server refuses: OTR will not buy an invoice without them).
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { TmsButton } from '@/features/tms/kit'
import { useAuthUser } from '@/hooks/useAuth'
import { setDocumentsWaived } from '@/lib/apiClient'
import { formatBoardDateTime } from '@/lib/date'
import { OWNER_EMAIL } from '@/lib/crm/visibility'
import type { ShipmentBundle } from '@/types/tms'

interface Props {
  bundle: ShipmentBundle | null
  disabled: boolean
  refreshBundle: () => Promise<void>
}

export function DocumentsWaiver({ bundle, disabled, refreshBundle }: Props) {
  const authUser = useAuthUser()
  const canWaive = (authUser?.email ?? '').toLowerCase() === OWNER_EMAIL || (authUser?.groups ?? []).includes('ADMIN')
  const [asking, setAsking] = useState(false)
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  if (!bundle?.shipment) return null
  const shipment = bundle.shipment
  const waivedAt = shipment.docsWaivedAt ?? null
  const released = (bundle.orders ?? []).some((o) => o.arStatus != null && o.arStatus !== 'DOCS_NEEDED')
  if (!waivedAt && (!canWaive || released)) return null

  const save = async (waived: boolean) => {
    setSaving(true)
    try {
      await setDocumentsWaived({ shipmentId: shipment.id, waived, note: waived ? note.trim() : undefined })
      await refreshBundle()
      setAsking(false)
      setNote('')
      toast.success(waived ? 'Documents waived for this load' : 'Documents are required for this load again')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not change the documents waiver')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="tms-card-req" data-testid="card-documents-waiver">
      <div className="tms-card-req-title">Waive documents (admin)</div>
      {waivedAt ? (
        <>
          <p className="text-xs" data-testid="card-documents-waived-banner">
            Documents waived by {shipment.docsWaivedBy ?? 'an admin'} on {formatBoardDateTime(waivedAt)}
            {shipment.docsWaivedNote ? `: ${shipment.docsWaivedNote}` : ''}. This load can go to Load Review and accounting without its POD or rate confirmation.
          </p>
          {canWaive ? (
            <TmsButton size="sm" disabled={disabled || saving} onClick={() => { void save(false) }} data-testid="card-documents-require-again">
              Require documents again
            </TmsButton>
          ) : null}
        </>
      ) : asking ? (
        <>
          <label className="text-xs" htmlFor="docs-waive-note">Why are the documents not needed?</label>
          <textarea
            id="docs-waive-note" className="tms-input" rows={2} maxLength={300} value={note}
            onChange={(e) => setNote(e.target.value)} data-testid="card-documents-waive-note"
          />
          <div className="flex gap-2">
            <TmsButton size="sm" variant="primary" disabled={disabled || saving || note.trim().length < 3} onClick={() => { void save(true) }} data-testid="card-documents-waive-confirm">
              Waive documents
            </TmsButton>
            <TmsButton size="sm" disabled={saving} onClick={() => { setAsking(false); setNote('') }}>Cancel</TmsButton>
          </div>
        </>
      ) : (
        <>
          <p className="tms-muted text-xs">Lets this one load go to Load Review and accounting without its POD or rate confirmation. Recorded with your name.</p>
          <TmsButton size="sm" disabled={disabled} onClick={() => setAsking(true)} data-testid="card-documents-waive">
            Waive documents for this load
          </TmsButton>
        </>
      )}
    </div>
  )
}
