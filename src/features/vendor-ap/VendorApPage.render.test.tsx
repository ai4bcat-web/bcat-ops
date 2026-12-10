// @vitest-environment jsdom
/**
 * Smoke render for the vendor AP queue: it opens on what is still owed, and the Done
 * tab swaps to the paid rows.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { VendorPayable } from '@/types/vendorAp'

const payable = (over: Partial<VendorPayable>): VendorPayable => ({
  id: 'vp-1',
  status: 'NEED_TO_PAY',
  source: 'EMAIL',
  subject: 'Fake bill',
  vendor: 'Fake Open Vendor',
  invoiceNumber: 'INV-1',
  amount: 12_500,
  attachments: [],
  receivedAt: '2026-01-02T12:00:00Z',
  createdAt: '2026-01-02T12:00:00Z',
  updatedAt: '2026-01-02T12:00:00Z',
  ...over,
})

const items = [
  payable({}),
  payable({ id: 'vp-3', vendor: 'Fake Cheap Vendor', invoiceNumber: 'INV-3', amount: 900, payAsap: true }),
  payable({ id: 'vp-2', status: 'DONE', vendor: 'Fake Paid Vendor', invoiceNumber: 'INV-2', paymentMethod: 'ACH' }),
]

const payApi = vi.hoisted(() => ({ recordPayment: vi.fn(async (id: string) => ({ id, status: 'DONE' })) }))
vi.mock('@/hooks/useVendorPayables', () => ({
  useVendorPayables: () => ({
    items,
    loading: false,
    error: null,
    pendingIds: new Set<string>(),
    refresh: vi.fn().mockResolvedValue(undefined),
    getPayableDetails: vi.fn(),
    updateDetails: vi.fn(),
    recordPayment: payApi.recordPayment,
    reopenPayable: vi.fn(),
    removePayable: vi.fn(),
    getAttachmentUrl: vi.fn(),
  }),
}))
const profileApi = vi.hoisted(() => ({ create: vi.fn(async () => ({})), update: vi.fn(async () => ({})), profiles: [] as unknown[] }))
vi.mock('@/hooks/useVendorProfiles', () => ({ useVendorProfiles: () => ({ profiles: profileApi.profiles, loading: false, error: null, refresh: () => {}, create: profileApi.create, update: profileApi.update }) }))
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { email: 'staff@example.test', groups: [] }, hasPageAccess: () => false }),
}))
vi.mock('@/store/useAppStore', () => ({
  useAppStore: (sel: (s: { maintenanceInvoices: never[]; equipment: never[] }) => unknown) =>
    sel({ maintenanceInvoices: [], equipment: [] }),
}))

import { VendorApPage } from './VendorApPage'

describe('VendorApPage render', () => {
  it('opens on the unpaid bills with the heading and search visible', () => {
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    expect(screen.getByRole('heading', { name: 'Vendors' })).toBeTruthy()
    expect(screen.getByPlaceholderText(/Search vendor/)).toBeTruthy()
    expect(screen.getByText('Fake Open Vendor')).toBeTruthy()
    expect(screen.queryByText('Fake Paid Vendor')).toBeNull()
  })

  it('selects several bills and marks them all paid in one go', async () => {
    payApi.recordPayment.mockClear()
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    fireEvent.click(screen.getAllByRole('checkbox', { name: /Select all/i })[0])
    expect(screen.getByTestId('bulk-bar').textContent).toContain('2 selected')
    fireEvent.click(screen.getByTestId('bulk-pay'))
    fireEvent.click(screen.getByRole('button', { name: 'ACH' }))
    fireEvent.click(screen.getByTestId('bulk-pay-save'))
    await waitFor(() => expect(payApi.recordPayment).toHaveBeenCalledTimes(2))
    expect(payApi.recordPayment).toHaveBeenCalledWith('vp-1', expect.objectContaining({ paymentMethod: 'ACH' }))
  })

  it('the Done tab shows the paid bill instead', () => {
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    fireEvent.click(screen.getByRole('tab', { name: /Done/ }))
    expect(screen.getByText('Fake Paid Vendor')).toBeTruthy()
    expect(screen.queryByText('Fake Open Vendor')).toBeNull()
  })

  it('draws the bills as a dense grid with sort, filter and column controls', () => {
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    const grid = screen.getByRole('table', { name: 'Vendor bills' })
    expect(within(grid).getByRole('columnheader', { name: /Vendor/ })).toBeTruthy()
    expect(within(grid).getByRole('button', { name: 'Filter Amount' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Columns/ })).toBeTruthy()
    expect(screen.getByTestId('vendor-count').textContent).toContain('Showing 2 of 2')
  })

  it('sorts the amount column by cents, not text', () => {
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    const vendors = () => within(screen.getByRole('table', { name: 'Vendor bills' })).getAllByRole('row').slice(1).map((r) => r.textContent?.match(/Fake \w+ Vendor/)?.[0])
    fireEvent.click(screen.getByRole('button', { name: /^Amount$/ }))
    expect(vendors()).toEqual(['Fake Cheap Vendor', 'Fake Open Vendor'])
    fireEvent.click(screen.getByRole('button', { name: /^Amount$/ }))
    expect(vendors()).toEqual(['Fake Open Vendor', 'Fake Cheap Vendor'])
  })

  it('the status tabs sit in the strip and are only Need to pay, Done, Needs details and Statements (Ryne 2026-12-09)', () => {
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    const tabs = within(screen.getByRole('tablist', { name: 'Payable status' })).getAllByRole('tab').map((t) => t.textContent?.replace(/\d+$/, '').trim())
    expect(tabs).toEqual(['Need to pay', 'Done', 'Needs details', 'Statements'])
    expect(screen.queryByRole('tab', { name: /^All/ })).toBeNull()
    expect(screen.queryByRole('tablist', { name: 'Source' })).toBeNull()
  })

  it('a pay-ASAP bill leads the Need to pay list', () => {
    localStorage.clear() // an earlier test's column sort is saved with the grid layout
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    const rows = within(screen.getByRole('table', { name: 'Vendor bills' })).getAllByRole('row').map((r) => r.textContent)
    expect(rows[1]).toContain('Fake Cheap Vendor')
  })

  it('Vendors swaps to the vendor grid, a row click opens the profile, and Open in Bills drills into that vendor', () => {
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    fireEvent.click(screen.getByRole('tab', { name: 'Vendors' }))
    const grid = screen.getByRole('table', { name: 'Vendors' })
    expect(within(grid).getByRole('columnheader', { name: /Owed/ })).toBeTruthy()
    expect(within(grid).getByRole('columnheader', { name: /Payable to/ })).toBeTruthy()
    fireEvent.click(within(grid).getByText('Fake Cheap Vendor'))
    expect(screen.getByTestId('vendor-profile-save')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Invoices & payments' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in Bills' }))
    expect(screen.getByRole('table', { name: 'Vendor bills' })).toBeTruthy()
    expect((screen.getByPlaceholderText(/Search vendor/) as HTMLInputElement).value).toBe('Fake Cheap Vendor')
  })

  it('tags a vendor as maintenance from a bill, making its profile when it has none', async () => {
    profileApi.create.mockClear()
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    fireEvent.click(screen.getAllByLabelText(/Maintenance vendor: Fake Open Vendor/)[0])
    await waitFor(() => expect(profileApi.create).toHaveBeenCalledWith({ name: 'Fake Open Vendor', isMaintenance: true }))
  })

  it('opens on the vendor profiles when it is the Profiles > Vendors page', () => {
    render(<MemoryRouter><VendorApPage initialView="vendors" /></MemoryRouter>)
    expect(screen.getByRole('table', { name: 'Vendors' })).toBeTruthy()
    expect(screen.getByTestId('add-vendor')).toBeTruthy()
  })

  it('keeps Mark done on an unpaid row', () => {
    render(<MemoryRouter><VendorApPage /></MemoryRouter>)
    expect(screen.getAllByRole('button', { name: /Mark done/ }).length).toBe(2)
  })
})
