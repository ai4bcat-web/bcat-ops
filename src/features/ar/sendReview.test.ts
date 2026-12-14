import { describe, expect, it } from 'vitest'
import { INVOICE_FROM_ADDRESS, isInternalAddress, sendBlockers } from './sendReview'

describe('isInternalAddress', () => {
  it('tags our own mailboxes, not the customer', () => {
    expect(isInternalAddress('Invoices@BCATCorp.com ')).toBe(true)
    expect(isInternalAddress('royalinvoices@teamtrg.com')).toBe(false)
    expect(isInternalAddress('someone@notbcatcorp.com.evil')).toBe(false)
  })
  it('sends from billing@', () => {
    expect(INVOICE_FROM_ADDRESS).toBe('billing@bcatcorp.com')
  })
})

describe('sendBlockers with documents waived', () => {
  const plan = { pod: 'MISSING', rateCon: 'MISSING' } as never
  it('stops on a missing POD, unless an admin waived the load\'s documents', () => {
    expect(sendBlockers({ factored: false, to: ['a@b.test'], plan, openFlags: 0 })).toContain('No POD on file')
    expect(sendBlockers({ factored: false, to: ['a@b.test'], plan, openFlags: 0, docsWaived: true })).toEqual([])
  })
})
