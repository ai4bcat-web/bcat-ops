import { describe, it, expect } from 'vitest'
import { assertNotOnInvoiceHold, invoiceHoldSummary, invoiceHoldTooltip, parseInvoiceHold, validateInvoiceHoldInput } from './invoiceHold'

const held = { reason: 'Waiting for detention rate confirmation', note: null, heldAt: '2026-12-08T10:00:00.000Z', heldBy: 'a@b.c' }

describe('invoice hold', () => {
  it('needs a reason and trims what it keeps', () => {
    expect(() => validateInvoiceHoldInput({ note: 'x' })).toThrow(/say why/)
    expect(() => validateInvoiceHoldInput(null)).toThrow(/hold details/)
    expect(validateInvoiceHoldInput({ reason: '  Waiting ', note: ' n ' })).toEqual({ reason: 'Waiting', note: 'n' })
    expect(() => validateInvoiceHoldInput({ reason: 'x'.repeat(301) })).toThrow(/too long/)
  })
  it('parses the stored object or the JSON string, and nothing else', () => {
    expect(parseInvoiceHold(held)).toEqual(held)
    expect(parseInvoiceHold(JSON.stringify(held))).toEqual(held)
    expect(parseInvoiceHold(null)).toBeNull()
    expect(parseInvoiceHold({ reason: 'x' })).toBeNull()
    expect(parseInvoiceHold('nope')).toBeNull()
  })
  it('refuses an action on a held shipment and allows the rest', () => {
    expect(() => assertNotOnInvoiceHold({ invoiceHold: held }, 'invoicing it')).toThrow(/INVOICE_HOLD.*invoicing it is blocked/)
    expect(() => assertNotOnInvoiceHold({ invoiceHold: null }, 'invoicing it')).not.toThrow()
    expect(() => assertNotOnInvoiceHold(null, 'invoicing it')).not.toThrow()
  })
  it('words the summary and the tooltip', () => {
    expect(invoiceHoldSummary(held)).toBe('On hold: Waiting for detention rate confirmation')
    expect(invoiceHoldTooltip({ ...held, note: 'call Sam' }, (i) => i.slice(0, 10))).toBe('On invoice hold: Waiting for detention rate confirmation\ncall Sam\nHeld by a@b.c · 2026-12-08')
  })
})
