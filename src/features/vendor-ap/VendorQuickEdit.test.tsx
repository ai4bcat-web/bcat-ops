// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { VendorQuickEdit } from './VendorQuickEdit'
import { groupByVendor } from '@/lib/vendorApSources'
import type { VendorPayable, VendorProfile } from '@/types/vendorAp'

const profile = { id: 'p1', name: 'Vanguard Truck Leasing', nameKey: 'vanguardtruckleasing', aliases: [], paymentMethod: null, payableTo: null } as unknown as VendorProfile

describe('VendorQuickEdit', () => {
  it('saves how they are paid and who it is payable to', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    render(<VendorQuickEdit vendor="Vanguard" profile={profile} spellings={[]} payees={['Interstate Billing Services, Inc.']} remitOf={() => ({ email: '', address: '' })} onSaveRemit={vi.fn()} onSave={onSave} onMerge={vi.fn()} onOpenProfile={vi.fn()} />)
    expect((screen.getByTestId('vendor-quick-save') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('How they get paid'), { target: { value: 'ACH' } })
    fireEvent.change(screen.getByLabelText('Pay to'), { target: { value: 'Interstate Billing Services, Inc.' } })
    fireEvent.click(screen.getByTestId('vendor-quick-save'))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ paymentMethod: 'ACH', payableTo: 'Interstate Billing Services, Inc.', paidBy: null, isMaintenance: false, accountNumber: null }))
  })

  it('offers card-over-the-phone and saves who pays (Ivan or BCAT)', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    render(<VendorQuickEdit vendor="Lyons Truck Parts" profile={null} spellings={[]} payees={['Interstate Billing Services, Inc.']} remitOf={() => ({ email: '', address: '' })} onSaveRemit={vi.fn()} onSave={onSave} onMerge={vi.fn()} onOpenProfile={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('How they get paid'), { target: { value: 'CREDIT_CARD_PHONE' } })
    fireEvent.change(screen.getByLabelText('Paid from'), { target: { value: 'Ivan' } })
    fireEvent.click(screen.getByTestId('vendor-quick-save'))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ paymentMethod: 'CREDIT_CARD_PHONE', payableTo: null, paidBy: 'Ivan', isMaintenance: false, accountNumber: null }))
  })

  it('adds a new pay-to by typing it', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    render(<VendorQuickEdit vendor="Acme" profile={null} spellings={[]} payees={[]} remitOf={() => ({ email: '', address: '' })} onSaveRemit={vi.fn()} onSave={onSave} onMerge={vi.fn()} onOpenProfile={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Pay to'), { target: { value: '__new__' } })
    fireEvent.change(screen.getByLabelText('New pay to'), { target: { value: 'Acme Billing' } })
    fireEvent.click(screen.getByTestId('vendor-quick-save'))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ paymentMethod: null, payableTo: 'Acme Billing', paidBy: null, isMaintenance: false, accountNumber: null }))
  })

  it('tags the vendor as a maintenance vendor so its invoices go to Jason', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    render(<VendorQuickEdit vendor="Lyons" profile={null} spellings={[]} payees={[]} remitOf={() => ({ email: '', address: '' })} onSaveRemit={vi.fn()} onSave={onSave} onMerge={vi.fn()} onOpenProfile={vi.fn()} />)
    fireEvent.click(screen.getByTestId('vendor-maintenance'))
    fireEvent.click(screen.getByTestId('vendor-quick-save'))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ isMaintenance: true })))
  })

  it("saves a pay-to's own remittance e-mail and address", async () => {
    const onSaveRemit = vi.fn().mockResolvedValue(undefined)
    render(<VendorQuickEdit vendor="Vanguard" profile={null} spellings={[]} payees={['Interstate Billing Service']} remitOf={(n) => (n === 'Interstate Billing Service' ? { email: 'ap@ibs.test', address: 'PO Box 2208' } : { email: '', address: '' })} onSaveRemit={onSaveRemit} onSave={vi.fn()} onMerge={vi.fn()} onOpenProfile={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Pay to'), { target: { value: 'Interstate Billing Service' } })
    expect((screen.getByLabelText('Remittance e-mail') as HTMLInputElement).value).toBe('ap@ibs.test')
    fireEvent.change(screen.getByLabelText('Remittance e-mail'), { target: { value: 'ap@ibs.test, remit@ibs.test' } })
    fireEvent.click(screen.getByTestId('vendor-remit-save'))
    await waitFor(() => expect(onSaveRemit).toHaveBeenCalledWith('Interstate Billing Service', { remitEmail: 'ap@ibs.test, remit@ibs.test', remitAddress: 'PO Box 2208' }))
  })

  it('offers to make the other spellings one vendor', async () => {
    const onMerge = vi.fn().mockResolvedValue(3)
    render(<VendorQuickEdit vendor="Vanguard" profile={profile} payees={[]} remitOf={() => ({ email: '', address: '' })} onSaveRemit={vi.fn()} spellings={['Vanguard', 'Vanguard Truck Leasing (Interstate Billing Services, Inc.)']} onSave={vi.fn()} onMerge={onMerge} onOpenProfile={vi.fn()} />)
    expect(screen.getByTestId('vendor-spellings').textContent).toContain('Interstate Billing Services')
    fireEvent.click(screen.getByTestId('vendor-merge'))
    await waitFor(() => expect(onMerge).toHaveBeenCalled())
  })
})

describe('groupByVendor with one vendor name', () => {
  const bill = (id: string, vendor: string): VendorPayable => ({ id, vendor, status: 'NEED_TO_PAY', source: 'EMAIL', amount: 1000, receivedAt: '2026-12-01T00:00:00Z' } as unknown as VendorPayable)
  it('collapses spellings a profile covers into one row', () => {
    const rows = groupByVendor([bill('a', 'Vanguard'), bill('b', 'Vanguard Truck Leasing (Interstate Billing Services, Inc.)'), bill('c', 'Lyons Truck Parts')], '2026-12-10', (v) => (v?.toLowerCase().startsWith('vanguard') ? 'Vanguard Truck Leasing' : undefined))
    expect(rows.map((r) => r.vendor).sort()).toEqual(['Lyons Truck Parts', 'Vanguard Truck Leasing'])
    expect(rows.find((r) => r.vendor === 'Vanguard Truck Leasing')?.openCount).toBe(2)
  })

  it('saves our account number with the vendor', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    render(<VendorQuickEdit vendor="Vanguard" profile={profile} spellings={[]} payees={[]} remitOf={() => ({ email: '', address: '' })} onSaveRemit={vi.fn()} onSave={onSave} onMerge={vi.fn()} onOpenProfile={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Our account number'), { target: { value: '883567' } })
    fireEvent.click(screen.getByTestId('vendor-quick-save'))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ accountNumber: '883567' })))
  })
})
