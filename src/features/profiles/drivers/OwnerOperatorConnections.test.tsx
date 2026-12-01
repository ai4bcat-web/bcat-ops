// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Driver } from '@/types'
import type { Equipment } from '@/types/equipment'
import type { DriverPaySetting } from '@/lib/apiClient'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const { OwnerOperatorConnections } = await import('./OwnerOperatorConnections')

const driver = { id: 'd1', name: 'Chad Oo', active: true, fleetGroup: 'OWNER_OPERATOR', motiveDriverId: null } as Driver
const truck = { id: 't1', unitNumber: '214', eldSource: 'motive' } as Equipment
const setting = { id: 's1', driverId: 'd1', payGroup: 'OWNER_OPERATOR', payPercent: 0.88, expensesBeforePercent: true, updatedAt: 'x' } as DriverPaySetting

const mount = (over: Partial<Parameters<typeof OwnerOperatorConnections>[0]> = {}) => {
  const props = {
    driver, truck, setting, todayIso: '2026-11-28', canEditFuel: true,
    onSaveMotive: vi.fn().mockResolvedValue(undefined), onSaveFuel: vi.fn().mockResolvedValue(undefined), onOpenPay: vi.fn(),
    ...over,
  }
  render(<OwnerOperatorConnections {...props} />)
  return props
}

describe('OwnerOperatorConnections', () => {
  it('flags both as missing and saves a Motive id and a fuel card', async () => {
    const p = mount()
    expect(screen.getByText('Not connected')).toBeTruthy()
    expect(screen.getByText('Missing')).toBeTruthy()
    fireEvent.change(screen.getByTestId('oo-motive-input'), { target: { value: '3580563' } })
    fireEvent.click(screen.getByTestId('oo-motive-save'))
    await waitFor(() => expect(p.onSaveMotive).toHaveBeenCalledWith(3580563))
    fireEvent.change(screen.getByTestId('oo-fuel-input'), { target: { value: '00049' } })
    fireEvent.click(screen.getByTestId('oo-fuel-save'))
    await waitFor(() => expect(p.onSaveFuel).toHaveBeenCalledWith('00049'))
  })

  it('warns about an odd value but still lets it save', async () => {
    const p = mount()
    fireEvent.change(screen.getByTestId('oo-motive-input'), { target: { value: '12' } })
    expect(screen.getByTestId('oo-motive-warning').textContent).toMatch(/still save/)
    fireEvent.click(screen.getByTestId('oo-motive-save'))
    await waitFor(() => expect(p.onSaveMotive).toHaveBeenCalledWith(12))
  })

  it('shows connected state, and sends a card swap to pay settings', () => {
    const p = mount({ driver: { ...driver, motiveDriverId: 3580563 } as Driver, setting: { ...setting, fuelCardNumber: '00049' } })
    expect(screen.getByText('Connected')).toBeTruthy()
    expect(screen.getByText('On file')).toBeTruthy()
    fireEvent.click(screen.getByTestId('oo-fuel-change'))
    expect(p.onOpenPay).toHaveBeenCalled()
  })

  it('asks for pay setup first when there is no pay setting', () => {
    const p = mount({ setting: undefined })
    fireEvent.click(screen.getByTestId('oo-fuel-setup'))
    expect(p.onOpenPay).toHaveBeenCalled()
  })

  it('shows no fuel entry to someone limited to Assets and Drivers', () => {
    mount({ canEditFuel: false })
    expect(screen.queryByTestId('oo-fuel-input')).toBeNull()
    expect(screen.getByText(/office enters the fuel card/)).toBeTruthy()
  })

  it('writes a failed fuel card save into the section instead of only a toast', async () => {
    mount({ onSaveFuel: vi.fn().mockRejectedValue(new Error('These pay settings changed since you opened them.')) })
    fireEvent.change(screen.getByTestId('oo-fuel-input'), { target: { value: '00163' } })
    fireEvent.click(screen.getByTestId('oo-fuel-save'))
    await waitFor(() => expect(screen.getByTestId('oo-fuel-error').textContent).toMatch(/Not saved: These pay settings changed/))
  })
})
