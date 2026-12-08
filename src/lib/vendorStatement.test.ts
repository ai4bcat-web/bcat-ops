import { describe, it, expect } from 'vitest'
import { findVendorProfile, invoiceKey, planStatement, sameVendor, statementNote, vendorKey } from './vendorStatement'

const line = (invoiceNumber: string | null, amountDollars = 100) => ({ invoiceNumber, amountDollars, invoiceDate: null, dueDate: null, description: null })

describe('vendor statements', () => {
  it('compares vendors and invoice numbers loosely', () => {
    expect(vendorKey('Kriete Truck Centers, Inc.')).toBe('krietetruckcentersinc')
    expect(invoiceKey('INV-00123')).toBe('inv00123')
    expect(sameVendor('Kriete Truck Centers, Inc.', 'KRIETE TRUCK CENTERS')).toBe(true)
    expect(sameVendor('Kriete Truck Centers', 'Kriete Truck Centers - Milwaukee')).toBe(true)
    expect(sameVendor('Kriete', 'Kriete Truck Centers')).toBe(true)
    expect(sameVendor('Acme Tire', 'Acme Tools')).toBe(false)
    expect(sameVendor(null, 'Acme')).toBe(false)
  })

  it('adds only the invoices BCAT Ops does not have, once each', () => {
    const plan = planStatement('Kriete Truck Centers', [line('1001'), line('1002'), line('INV-1003'), line('1002'), line(null)], [
      { vendor: 'KRIETE TRUCK CENTERS INC', invoiceNumber: '1001' },
      { vendor: 'Someone Else', invoiceNumber: '1002' },
      { vendor: 'Kriete Truck Centers', invoiceNumber: 'inv1003' },
    ])
    expect(plan.toAdd.map((l) => l.invoiceNumber)).toEqual(['1002'])
    expect(plan.existing).toEqual(['1001', 'INV-1003'])
    expect(plan.unreadable).toHaveLength(1)
    expect(statementNote(plan)).toBe('Statement: 1 invoice added, 2 already in BCAT Ops, 1 with no invoice number to check')
  })

  it('treats a number from a different vendor as a different invoice', () => {
    const plan = planStatement('Acme Tire', [line('5000')], [{ vendor: 'Kriete', invoiceNumber: '5000' }])
    expect(plan.toAdd).toHaveLength(1)
  })

  it('finds a profile by name key, alias, or a close name, and skips archived ones', () => {
    const profiles = [
      { name: 'Kriete Truck Centers', nameKey: 'krietetruckcenters', aliases: ['Kriete Milwaukee'], archivedAt: null },
      { name: 'Old Vendor', nameKey: 'oldvendor', aliases: [], archivedAt: '2026-01-01T00:00:00.000Z' },
    ]
    expect(findVendorProfile(profiles, 'KRIETE TRUCK CENTERS')?.name).toBe('Kriete Truck Centers')
    expect(findVendorProfile(profiles, 'kriete milwaukee')?.name).toBe('Kriete Truck Centers')
    expect(findVendorProfile(profiles, 'Kriete Truck Centers Inc')?.name).toBe('Kriete Truck Centers')
    expect(findVendorProfile(profiles, 'Old Vendor')).toBeNull()
    expect(findVendorProfile(profiles, '')).toBeNull()
  })
})
