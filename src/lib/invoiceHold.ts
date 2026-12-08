/**
 * Invoice hold (Ryne 2026-12-08): a shipment in Ready to invoice that must not be billed yet ("waiting for the detention rate
 * confirmation"). While the hold is on, the shipment cannot be invoiced, sent to the factor, e-mailed or marked sent; the row
 * shows "On hold · reason" and cannot be selected. Someone takes the hold off by hand, and then it bills as usual.
 *
 * Stored as one JSON object on the Shipment (`Shipment.invoiceHold`), written only by the tms-finance-actions SET_INVOICE_HOLD
 * action, which stamps who and when. null = not on hold.
 *
 * Pure: shared by the Lambda and the UI.
 */

export interface InvoiceHold {
  /** Why billing waits. Required. */
  reason: string
  note?: string | null
  heldAt: string
  heldBy: string
}

/** What a caller may send; the action stamps heldAt / heldBy. */
export type InvoiceHoldInput = Omit<InvoiceHold, 'heldAt' | 'heldBy'>

export const INVOICE_HOLD_REASON_MAX = 300
export const INVOICE_HOLD_NOTE_MAX = 500

/** One-tap reasons the hold dialog offers; any text is allowed. */
export const INVOICE_HOLD_REASONS = [
  'Waiting for detention rate confirmation',
  'Waiting for accessorial rate confirmation',
  'Waiting for a corrected rate confirmation',
  'Customer dispute',
] as const

export function validateInvoiceHoldInput(raw: unknown): InvoiceHoldInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invoice hold: send the hold details')
  const r = raw as Record<string, unknown>
  if (typeof r.reason !== 'string' || !r.reason.trim()) throw new Error('Invoice hold: say why this shipment is on hold')
  const reason = r.reason.trim()
  if (reason.length > INVOICE_HOLD_REASON_MAX) throw new Error(`Invoice hold: the reason is too long (${INVOICE_HOLD_REASON_MAX} characters at most)`)
  let note: string | null = null
  if (r.note != null) {
    if (typeof r.note !== 'string') throw new Error('Invoice hold: the note must be text')
    const t = r.note.trim()
    if (t.length > INVOICE_HOLD_NOTE_MAX) throw new Error(`Invoice hold: the note is too long (${INVOICE_HOLD_NOTE_MAX} characters at most)`)
    note = t || null
  }
  return { reason, note }
}

/** The stored hold, or null. Tolerates the JSON string AppSync sometimes hands back. */
export function parseInvoiceHold(raw: unknown): InvoiceHold | null {
  let v = raw
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { return null }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const r = v as Record<string, unknown>
  if (typeof r.heldAt !== 'string' || typeof r.reason !== 'string') return null
  return r as unknown as InvoiceHold
}

/** "On hold: Waiting for detention rate confirmation" */
export function invoiceHoldSummary(hold: InvoiceHold): string {
  return `On hold: ${hold.reason}`
}

/** The sentence a refused action throws. */
export function invoiceHoldMessage(hold: InvoiceHold, doing: string): string {
  return `INVOICE_HOLD: this shipment is on invoice hold (${hold.reason}), so ${doing} is blocked. Take the hold off first.`
}

/** Throws when the shipment is on hold. `doing` completes "…so ___ is blocked", e.g. "invoicing it". */
export function assertNotOnInvoiceHold(shipment: { invoiceHold?: unknown } | null | undefined, doing: string): void {
  const hold = parseInvoiceHold(shipment?.invoiceHold)
  if (hold) throw new Error(invoiceHoldMessage(hold, doing))
}

/** Multi-line hover text: reason, note, who and when. `formatTime` renders an ISO instant. */
export function invoiceHoldTooltip(hold: InvoiceHold, formatTime: (iso: string) => string): string {
  const lines = [`On invoice hold: ${hold.reason}`]
  if (hold.note) lines.push(hold.note)
  lines.push(`Held by ${hold.heldBy} · ${formatTime(hold.heldAt)}`)
  return lines.join('\n')
}
