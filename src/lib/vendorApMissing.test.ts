import { describe, it, expect } from 'vitest'
import { missingFields, missingLabels, needsReview } from './vendorApMissing'
import type { VendorPayable } from '@/types/vendorAp'

const bill = (over: Partial<VendorPayable> = {}): VendorPayable => ({
  id: 'p1', status: 'NEED_TO_PAY', source: 'EMAIL', subject: 's', attachments: [], receivedAt: '2026-12-08T10:00:00.000Z', createdAt: '', updatedAt: '',
  vendor: 'Kriete', invoiceNumber: '12', amount: 1000, dueDate: '2026-12-30', ...over,
})

describe('missing bill details', () => {
  it('lists the blanks in invoice order, and treats 0 dollars as present but empty text as blank', () => {
    expect(missingFields({ vendor: '  ', invoiceNumber: null, amount: 0, dueDate: '' })).toEqual(['vendor', 'invoiceNumber', 'dueDate'])
    expect(missingLabels(['amount', 'dueDate'])).toEqual(['amount', 'due date'])
    expect(missingFields(bill())).toEqual([])
  })

  it('flags only unpaid e-mailed bills with blanks', () => {
    expect(needsReview(bill({ amount: null }))).toBe(true)
    expect(needsReview(bill())).toBe(false)
    expect(needsReview(bill({ amount: null, status: 'DONE' }))).toBe(false)
    expect(needsReview(bill({ amount: null, status: 'STATEMENT' }))).toBe(false)
    expect(needsReview(bill({ amount: null, source: 'MAINTENANCE' }))).toBe(false)
  })
})
