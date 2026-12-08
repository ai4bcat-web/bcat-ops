import { describe, it, expect, vi, beforeEach } from 'vitest'

const store = vi.hoisted(() => ({
  listVendorPayableRefs: vi.fn(),
  listMaintenanceInvoiceRefs: vi.fn(),
  listVendorProfiles: vi.fn(),
  putVendorPayable: vi.fn(),
  putMaintenanceInvoice: vi.fn(),
  updateVendorPayable: vi.fn(),
}))
vi.mock('../store', () => store)

import { routeToMaintenance, splitStatement } from './vendorIntake'

const NOW = '2026-12-08T15:00:00.000Z'
const statement = { id: 'p-stmt', fromEmail: 'ar@kriete.test', attachments: [{ key: 'k', name: 's.pdf', contentType: 'application/pdf', size: 1 }], receivedAt: NOW }
const line = (invoiceNumber: string | null, amountDollars: number) => ({ invoiceNumber, amountDollars, invoiceDate: '2026-11-20', dueDate: '2026-12-20', description: 'Repair' })

beforeEach(() => {
  Object.values(store).forEach((f) => f.mockReset())
  store.listVendorPayableRefs.mockResolvedValue([])
  store.listMaintenanceInvoiceRefs.mockResolvedValue([])
  store.listVendorProfiles.mockResolvedValue([])
  store.putVendorPayable.mockResolvedValue(true)
  store.putMaintenanceInvoice.mockResolvedValue(true)
  store.updateVendorPayable.mockResolvedValue(undefined)
})

describe('splitStatement', () => {
  it('adds each invoice the system lacks as its own payable and leaves the statement as a record', async () => {
    store.listVendorPayableRefs.mockResolvedValue([
      { id: 'p-stmt', vendor: 'Kriete', invoiceNumber: null },
      { id: 'p-old', vendor: 'Kriete Truck Centers', invoiceNumber: '1001' },
    ])
    store.listMaintenanceInvoiceRefs.mockResolvedValue([{ id: 'm1', vendor: 'KRIETE TRUCK CENTERS INC', invoiceNumber: '1002' }])
    const out = await splitStatement(statement, {
      vendor: 'Kriete Truck Centers', invoiceNumber: null, amountDollars: 1500, invoiceDate: null, dueDate: null, confidence: 'high', note: null,
      documentType: 'STATEMENT', statementInvoices: [line('1001', 500), line('1002', 400), line('1003', 600)],
    }, NOW)
    expect(out.added).toEqual(['1003'])
    expect(out.existing).toEqual(['1001', '1002'])
    expect(store.putVendorPayable).toHaveBeenCalledTimes(1)
    expect(store.putVendorPayable.mock.calls[0][0]).toMatchObject({ id: 'stmt:p-stmt:1003', status: 'NEED_TO_PAY', source: 'EMAIL', invoiceNumber: '1003', amount: 60000, statementPayableId: 'p-stmt' })
    expect(store.updateVendorPayable).toHaveBeenCalledWith('p-stmt', expect.objectContaining({ status: 'STATEMENT', extractionNote: 'Statement: 1 invoice added, 2 already in BCAT Ops' }))
  })

  it('also sends a split-out invoice from a maintenance vendor to Fleet > Invoices, linked both ways', async () => {
    store.listVendorProfiles.mockResolvedValue([{ id: 'v1', name: 'Kriete Truck Centers', nameKey: 'krietetruckcenters', isMaintenance: true }])
    await splitStatement(statement, {
      vendor: 'Kriete Truck Centers', invoiceNumber: null, amountDollars: 600, invoiceDate: null, dueDate: null, confidence: 'high', note: null,
      documentType: 'STATEMENT', statementInvoices: [line('1003', 600)],
    }, NOW)
    expect(store.putMaintenanceInvoice).toHaveBeenCalledWith(expect.objectContaining({ id: 'vp:stmt:p-stmt:1003', status: 'PENDING', equipmentId: 'unassigned', vendorPayableId: 'stmt:p-stmt:1003', amount: 60000 }))
    expect(store.updateVendorPayable).toHaveBeenCalledWith('stmt:p-stmt:1003', expect.objectContaining({ sourceInvoiceId: 'vp:stmt:p-stmt:1003' }))
  })
})

describe('routeToMaintenance', () => {
  const payable = { id: 'p1', vendor: 'Kriete Truck Centers', invoiceNumber: '9', amount: 12345, invoiceDate: '2026-12-01', subject: 'Invoice 9' }

  it('does nothing for a vendor that is not tagged maintenance', async () => {
    store.listVendorProfiles.mockResolvedValue([{ id: 'v1', name: 'Kriete Truck Centers', nameKey: 'krietetruckcenters', isMaintenance: false }])
    expect(await routeToMaintenance(payable, NOW)).toBeNull()
    expect(store.putMaintenanceInvoice).not.toHaveBeenCalled()
  })

  it('does nothing until the invoice has an amount', async () => {
    store.listVendorProfiles.mockResolvedValue([{ id: 'v1', name: 'Kriete Truck Centers', nameKey: 'krietetruckcenters', isMaintenance: true }])
    expect(await routeToMaintenance({ ...payable, amount: null }, NOW)).toBeNull()
  })

  it('creates one PENDING maintenance invoice and links the payable to it', async () => {
    store.listVendorProfiles.mockResolvedValue([{ id: 'v1', name: 'Kriete Truck Centers', nameKey: 'krietetruckcenters', aliases: [], isMaintenance: true }])
    expect(await routeToMaintenance(payable, NOW)).toBe('vp:p1')
    expect(store.putMaintenanceInvoice).toHaveBeenCalledWith(expect.objectContaining({ id: 'vp:p1', date: '2026-12-01', amount: 12345, source: 'VENDOR_AP', status: 'PENDING', externalId: 'vendorap:p1' }))
    expect(store.updateVendorPayable).toHaveBeenCalledWith('p1', expect.objectContaining({ sourceInvoiceId: 'vp:p1' }))
  })

  it('leaves a payable that is already linked alone', async () => {
    expect(await routeToMaintenance({ ...payable, sourceInvoiceId: 'vp:p1' }, NOW)).toBe('vp:p1')
    expect(store.putMaintenanceInvoice).not.toHaveBeenCalled()
  })
})
