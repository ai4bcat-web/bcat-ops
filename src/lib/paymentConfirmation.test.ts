import { describe, it, expect } from 'vitest'
import { paymentConfirmationEmail, remittanceEmail } from './paymentConfirmation'

describe('paymentConfirmationEmail', () => {
  it('states invoice, amount, method, date and reference', () => {
    const e = paymentConfirmationEmail({ vendor: 'Lyons Truck Parts', invoiceNumber: '157588', amountCents: 123456, paymentMethod: 'ACH', paymentDate: '2026-10-10', paymentReference: 'TXN-9', payer: 'BCAT Corp' })
    expect(e.subject).toBe('Payment sent: invoice 157588 · $1,234.56 · BCAT Corp')
    expect(e.text).toContain('Amount: $1,234.56')
    expect(e.text).toContain('Method: ACH')
    expect(e.text).toContain('Reference: TXN-9')
    expect(e.text).toContain('1 to 3 business days')
  })
  it('copes with a check and a missing amount', () => {
    const e = paymentConfirmationEmail({ vendor: null, invoiceNumber: null, amountCents: null, paymentMethod: 'Check', paymentDate: '2026-10-10', paymentReference: null, payer: 'BCAT Corp' })
    expect(e.subject).toBe('Payment sent: your invoice · BCAT Corp')
    expect(e.text).toContain('mailing time')
    expect(e.text).not.toContain('Reference:')
  })
})

describe('remittanceEmail', () => {
  it('lists each invoice and adds the total', async () => {
    const { remittanceEmail } = await import('./paymentConfirmation')
    const r = remittanceEmail({
      payee: 'Interstate Billing Service', paymentMethod: 'ACH', paymentDate: '2026-12-10', paymentReference: 'R1', payer: 'BCAT Corp',
      lines: [{ vendor: 'Vanguard Truck Leasing', invoiceNumber: '60071605', amountCents: 101470 }, { vendor: 'Kriete Truck Center', invoiceNumber: 'X1', amountCents: 60513 }],
    })
    expect(r.subject).toContain('2 invoices')
    expect(r.subject).toContain('$1,619.83')
    expect(r.text).toContain('Invoice 60071605 (Vanguard Truck Leasing): $1,014.70')
    expect(r.text).toContain('Total: $1,619.83')
    expect(r.text).toContain('Reference: R1')
  })

  it('prints our account number on the remittance and the payment notice', () => {
    const r = remittanceEmail({ payee: 'Interstate Billing Service 883567', lines: [{ vendor: 'Vanguard Truck Leasing', invoiceNumber: '60070683', amountCents: 22332, accountNumber: '883567' }], paymentMethod: 'ACH', paymentDate: '2026-12-11', paymentReference: null, payer: 'BCAT Corp' })
    expect(r.text).toContain('Invoice 60070683 (Vanguard Truck Leasing) · Account # 883567: $223.32')
    const c = paymentConfirmationEmail({ vendor: 'Vanguard', invoiceNumber: '1', amountCents: 100, paymentMethod: 'ACH', paymentDate: '2026-12-11', paymentReference: null, payer: 'BCAT Corp', accountNumber: '883567' })
    expect(c.text).toContain('Account #: 883567')
  })
})
