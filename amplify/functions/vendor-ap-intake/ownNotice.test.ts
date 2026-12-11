import { describe, it, expect } from 'vitest'
import { isOwnPaymentNotice } from './ownNotice'

describe('isOwnPaymentNotice', () => {
  it('drops our remittance and payment-sent e-mails, forwarded or not', () => {
    expect(isOwnPaymentNotice('noreply@bcatcorp.com', 'Remittance: 1 invoice · $2,685.00 · BCAT Corp', null)).toBe(true)
    expect(isOwnPaymentNotice('someone@vendor.com', 'Fwd: Remittance: 5 invoices · $9.00 · BCAT Corp', 'BCAT Corp has sent payment for the following invoices:')).toBe(true)
    expect(isOwnPaymentNotice('noreply@bcatcorp.com', 'Payment sent: 123 · $5.00 · BCAT Corp', null)).toBe(true)
  })
  it('keeps real vendor bills', () => {
    expect(isOwnPaymentNotice('ar@vanguard.com', 'Invoice 60070683', 'Please remit payment')).toBe(false)
    expect(isOwnPaymentNotice('ar@vendor.com', 'Remittance: advice for your invoice', 'see attached')).toBe(false)
    expect(isOwnPaymentNotice('noreply@bcatcorp.com', 'Your invite', null)).toBe(false)
  })
})
