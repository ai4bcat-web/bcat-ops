/**
 * Admins only: beside the "Fix N items first" list, when a document is what is blocking the load, a note and one button
 * waive this load's documents (SET_DOCUMENTS_WAIVED) so it can go to billing. The server records who and why, and
 * refuses a factored customer or an order that is already released; its message is shown as is.
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { TmsButton } from '@/features/tms/kit'
import { useAuthUser } from '@/hooks/useAuth'
import { setDocumentsWaived } from '@/lib/apiClient'
import { OWNER_EMAIL } from '@/lib/crm/visibility'

export function WaiveDocumentsInline({ shipmentId, disabled, onDone }: { shipmentId: string; disabled: boolean; onDone: () => Promise<void> }) {
  const authUser = useAuthUser()
  const isAdmin = (authUser?.email ?? '').trim().toLowerCase() === OWNER_EMAIL || (authUser?.groups ?? []).includes('ADMIN')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  if (!isAdmin) return null
  const waive = async () => {
    setSaving(true)
    try {
      await setDocumentsWaived({ shipmentId, waived: true, note: note.trim() })
      toast.success('Documents waived for this load')
      setNote('')
      await onDone()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not waive the documents')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="space-y-1" data-testid="lr-waive-inline">
      <label className="text-xs" htmlFor="lr-waive-note">Admin: this load needs no documents. Why?</label>
      <div className="flex gap-2">
        <input
          id="lr-waive-note" className="tms-input flex-1" maxLength={300} value={note} placeholder="e.g. customer does not require a POD"
          onChange={(e) => setNote(e.target.value)} data-testid="lr-waive-note"
        />
        <TmsButton size="sm" variant="primary" disabled={disabled || saving || note.trim().length < 3} onClick={() => { void waive() }} data-testid="lr-waive-confirm">
          Waive documents
        </TmsButton>
      </div>
    </div>
  )
}
