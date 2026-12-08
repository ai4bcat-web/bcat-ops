/**
 * Put a shipment on invoice hold (Ryne 2026-12-08): the reason is required, and the shipment cannot be invoiced, factored or
 * e-mailed until someone takes the hold off. A few common reasons are one tap; any text works.
 */
import { useState } from 'react'
import { TmsButton, TmsDialog, TmsField, TmsInput, TmsTextarea } from '@/features/tms/kit'
import { INVOICE_HOLD_REASONS, INVOICE_HOLD_REASON_MAX, INVOICE_HOLD_NOTE_MAX, type InvoiceHoldInput } from '@/lib/invoiceHold'

export function InvoiceHoldDialog({ pro, busy, onClose, onConfirm }: {
  pro: string
  busy: boolean
  onClose: () => void
  onConfirm: (hold: InvoiceHoldInput) => void
}) {
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  return (
    <TmsDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title={`Hold ${pro} from invoicing`}
      description="While it is on hold this shipment cannot be invoiced, sent to the factor or e-mailed. Take the hold off when it is ready to bill."
      footer={
        <>
          <TmsButton variant="ghost" onClick={onClose} disabled={busy} aria-label="Cancel">Cancel</TmsButton>
          <TmsButton
            variant="primary"
            data-testid="invoice-hold-confirm"
            aria-label="Put on hold"
            disabled={busy || reason.trim().length === 0}
            onClick={() => onConfirm({ reason: reason.trim(), note: note.trim() || null })}
          >
            Put on hold
          </TmsButton>
        </>
      }
    >
      <div className="flex flex-wrap gap-1.5" style={{ marginBottom: 10 }}>
        {INVOICE_HOLD_REASONS.map((r) => (
          <button key={r} type="button" className="tms-badge tms-badge-blue" data-testid="invoice-hold-preset" onClick={() => setReason(r)}>{r}</button>
        ))}
      </div>
      <TmsField label="Why it is on hold" htmlFor="invoice-hold-reason">
        <TmsInput id="invoice-hold-reason" aria-label="Why it is on hold" maxLength={INVOICE_HOLD_REASON_MAX} value={reason} onChange={(e) => setReason(e.target.value)} />
      </TmsField>
      <TmsField label="Note (optional)" htmlFor="invoice-hold-note">
        <TmsTextarea id="invoice-hold-note" aria-label="Note" rows={2} maxLength={INVOICE_HOLD_NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} />
      </TmsField>
    </TmsDialog>
  )
}
