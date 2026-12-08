/**
 * SET_INVOICE_HOLD (Ryne 2026-12-08): put a shipment on invoice hold, or take the hold off (`hold: null`).
 * While held it cannot be invoiced, sent to the factor, e-mailed or marked sent (each refuses via assertNotOnInvoiceHold).
 * Anyone with the Invoicing page may hold or release; who and when are stamped here (never client-supplied), a reason is
 * required, and both are logged in Activity.
 */
import { assertString, type Caller } from '../_shared/actionInputs'
import { SHIPMENT_TABLE_NAME, getById, nowIso, transact, updateTx, writeAudit, type Row } from './store'
import { parseInvoiceHold, validateInvoiceHoldInput, type InvoiceHold } from '../../../src/lib/invoiceHold'

export async function setInvoiceHold(input: Row, caller: Caller): Promise<Row> {
  const shipmentId = assertString(input.shipmentId, 'shipmentId')
  if (!('hold' in input)) throw new Error('hold is required; send null to take the hold off')
  const sent = input.hold == null ? null : validateInvoiceHoldInput(input.hold)
  const shipment = await getById(SHIPMENT_TABLE_NAME, shipmentId)
  if (!shipment) throw new Error(`Shipment not found: ${shipmentId}`)
  if (shipment.voidedAt) throw new Error('That shipment is voided')
  const prior = parseInvoiceHold(shipment.invoiceHold)
  if (!sent && !prior) return { shipmentId, invoiceHold: null }
  const now = nowIso()
  const hold: InvoiceHold | null = sent ? { ...sent, heldAt: now, heldBy: caller.email } : null
  await transact(
    [updateTx(SHIPMENT_TABLE_NAME, shipmentId, {
      ...(hold ? { invoiceHold: hold } : {}),
      updatedAt: now,
      updatedBy: caller.email,
      version: (typeof shipment.version === 'number' ? shipment.version : 1) + 1,
    }, { ...(hold ? {} : { remove: ['invoiceHold'] }), condition: 'attribute_exists(id)' })],
    'shipment invoice hold',
  )
  await writeAudit('SHIPMENT', shipmentId, hold ? 'INVOICE_HOLD' : 'INVOICE_HOLD_RELEASE', caller, {
    number: typeof shipment.number === 'string' ? shipment.number : null,
    from: prior,
    to: hold,
  })
  return { shipmentId, invoiceHold: hold }
}
