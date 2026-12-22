import { useState } from 'react'
import { TmsButton, TmsDialog, TmsField } from '@/features/tms/kit'

const MIN = 5

/**
 * An invoiced shipment can still be edited, but the server wants to know why (the post-invoice change rule): the reason is
 * written on the shipment's history with what changed. Asked once, as the save starts; Cancel leaves the form as it is.
 */
export function ChangeReasonDialog({ open, onAnswer }: { open: boolean; onAnswer: (reason: string | null) => void }) {
  const [reason, setReason] = useState('')
  const ok = reason.trim().length >= MIN
  const submit = () => { if (!ok) return; const r = reason.trim(); setReason(''); onAnswer(r) }
  return (
    <TmsDialog
      open={open}
      onOpenChange={(o) => { if (!o) { setReason(''); onAnswer(null) } }}
      title="Why is this invoiced shipment being changed?"
      description="This shipment already has an invoice. The reason is kept on its history with what changed."
      footer={(
        <>
          <TmsButton data-testid="change-reason-cancel" onClick={() => { setReason(''); onAnswer(null) }}>Cancel</TmsButton>
          <TmsButton variant="primary" data-testid="change-reason-save" disabled={!ok} onClick={submit}>Save changes</TmsButton>
        </>
      )}
    >
      <TmsField label="Reason (at least 5 characters)">
        <textarea
          data-testid="change-reason-input"
          autoFocus
          rows={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit() }}
          style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--tms-border)', font: 'inherit' }}
          placeholder="e.g. Customer moved the pickup date"
        />
      </TmsField>
    </TmsDialog>
  )
}
