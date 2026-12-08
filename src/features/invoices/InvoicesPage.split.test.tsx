// @vitest-environment jsdom
/**
 * Jason allocates an invoice that came from a maintenance vendor: edit it, add a truck, split the total (Ryne 2026-12-09).
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const store = vi.hoisted(() => ({ add: vi.fn(), update: vi.fn() }))
const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('@/store/useAppStore', () => ({
  useAppStore: (sel: (s: unknown) => unknown) => sel({
    equipment: [
      { id: 'eq-1', type: 'truck', unitNumber: '101', active: true },
      { id: 'eq-2', type: 'truck', unitNumber: '102', active: true },
    ],
    maintenanceInvoices: [
      { id: 'vp:p1', equipmentId: 'unassigned', date: '2026-12-02', vendor: 'Kriete Truck Centers', description: 'Repairs', amount: 100000, invoiceNumber: '9', status: 'PENDING', source: 'VENDOR_AP', vendorPayableId: 'p1', createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
    ],
    maintenanceTasks: [],
    addMaintenanceInvoice: store.add,
    updateMaintenanceInvoice: store.update,
    deleteMaintenanceInvoice: vi.fn(),
    refreshMaintenanceInvoices: vi.fn().mockResolvedValue(undefined),
  }),
}))
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { email: 'jason@example.com' }, hasPageAccess: () => true }) }))
vi.mock('@/lib/apiClient', () => ({ sendMaintenanceInvoiceToVendorAp: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))

import { InvoicesPage } from './InvoicesPage'

describe('splitting a maintenance invoice across trucks', () => {
  it('keeps the first line on this record and makes each added line its own linked record; the lines must add up', () => {
    render(<MemoryRouter><InvoicesPage /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: /Review Queue/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit invoice' }))

    fireEvent.change(screen.getByLabelText('Equipment 1'), { target: { value: 'eq-1' } })
    fireEvent.change(screen.getByLabelText('Amount 1 ($)'), { target: { value: '600' } })
    fireEvent.click(screen.getByRole('button', { name: /Add equipment/ }))
    fireEvent.change(screen.getByLabelText('Amount 2 ($)'), { target: { value: '300' } })
    fireEvent.click(screen.getByRole('button', { name: /Save & split across 2 trucks/ }))
    expect(toasts.error).toHaveBeenCalledWith(expect.stringMatching(/add up to \$900\.00 but the invoice is \$1,000\.00/))
    expect(store.update).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Amount 2 ($)'), { target: { value: '400' } })
    fireEvent.change(screen.getByLabelText('Work done 2'), { target: { value: 'Tires' } })
    fireEvent.click(screen.getByRole('button', { name: /Save & split across 2 trucks/ }))
    expect(store.update).toHaveBeenCalledWith('vp:p1', expect.objectContaining({ equipmentId: 'eq-1', amount: 60000 }))
    expect(store.add).toHaveBeenCalledWith(expect.objectContaining({ equipmentId: 'eq-2', amount: 40000, description: 'Tires', status: 'PENDING', vendorPayableId: 'p1', source: 'VENDOR_AP', invoiceNumber: '9' }))
  })
})
