// @vitest-environment jsdom
/**
 * The Hire date box sits in Driver Details (not the collapsed Compliance section) for every driver, the profile's "Add hire date"
 * link opens the drawer on it, and filling it in on an owner operator saves with no owner-operator date question.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import type { Driver } from '@/types'

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
globalThis.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver
if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}

const base: Driver = { id: 'd1', name: 'Pat Driver', phone: '(847) 334-2600', active: true, type: 'driver', fleetGroup: 'OWNER_OPERATOR', colorKey: 'driver-2', createdAt: '', updatedAt: '' }
const updateDriver = vi.fn(async () => {})
const live = vi.hoisted(() => ({ drivers: [] as Driver[] }))
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
const record = vi.hoisted(() => vi.fn(async () => {}))

vi.mock('sonner', () => ({ toast }))
vi.mock('@/hooks/useAuth', () => ({ useAuthUser: () => ({ email: 'ryne@example.com' }) }))
vi.mock('@/hooks/useDrivers', () => ({ useDrivers: () => ({ drivers: [base], addDriver: vi.fn(), updateDriver, deleteDriver: vi.fn() }) }))
vi.mock('@/store/useAppStore', () => {
  const state = { get drivers() { return live.drivers }, equipment: [], assignTruckToDriver: vi.fn(async () => {}) }
  const useAppStore = Object.assign((sel: (s: typeof state) => unknown) => sel(state), { getState: () => state })
  return { useAppStore }
})
vi.mock('@/hooks/useDriverTypes', () => ({
  useDriverTypes: () => ({ optionsFor: () => [{ value: 'LOCAL', label: 'Local' }, { value: 'OWNER_OPERATOR', label: 'Owner operator' }, { value: 'BOX_TRUCK', label: 'Box truck' }] }),
}))
vi.mock('@/hooks/useAllComplianceDocuments', () => ({ useAllComplianceDocuments: () => ({ docFor: () => undefined }) }))
vi.mock('@/hooks/useTruckConfigs', () => ({ useTruckConfigs: () => ({ byId: new Map() }) }))
vi.mock('@/hooks/usePtoUsed', () => ({ usePtoUsed: () => ({ year: '2026', days: null }) }))
vi.mock('@/lib/apiClient', () => ({ uploadDriverPhoto: vi.fn(), deleteDriverPhoto: vi.fn() }))
vi.mock('@/lib/ownerOperatorChange', async (orig) => ({ ...(await orig<typeof import('@/lib/ownerOperatorChange')>()), recordOwnerOperatorChange: record }))
vi.mock('@/components/DriverPhones', () => ({ DriverPhones: () => null }))
vi.mock('@/features/files/SidePanel', () => ({
  SidePanel: ({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) => <div>{children}<div data-testid="footer">{footer}</div></div>,
}))

const { DriverDrawer } = await import('./DriverDrawer')
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const open = async (driver: Driver, focusHireDate = false) => { live.drivers = [driver]; render(<DriverDrawer open driver={driver} focusHireDate={focusHireDate} onClose={vi.fn()} />); await settle(); await act(async () => { await new Promise((r) => setTimeout(r, 80)) }) }

beforeEach(() => vi.clearAllMocks())

describe('hire date in the driver drawer', () => {
  it('is visible up front for an owner operator, without opening Compliance', async () => {
    await open(base)
    const box = screen.getByTestId('driver-hire-date') as HTMLInputElement
    expect(box).toBeTruthy()
    expect(screen.getByText('Hire date (first day of work)')).toBeTruthy()
    expect(screen.getByText('owner operator settlements and PTO start from it')).toBeTruthy()
  })

  it('is focused when opened from the profile\'s Add hire date link', async () => {
    await open(base, true)
    expect(document.activeElement).toBe(screen.getByTestId('driver-hire-date'))
  })

  it('is not focused on a plain Edit', async () => {
    await open(base, false)
    expect(document.activeElement).not.toBe(screen.getByTestId('driver-hire-date'))
  })

  it('saves a hire date on an owner operator without the owner operator date question', async () => {
    await open(base)
    fireEvent.change(screen.getByTestId('driver-hire-date'), { target: { value: '2026-11-30' } })
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))
    await settle()
    expect(screen.queryByText('Owner operator effective from', { selector: 'h2' })).toBeNull()
    expect(updateDriver).toHaveBeenCalledTimes(1)
    expect(updateDriver).toHaveBeenCalledWith('d1', expect.objectContaining({ hireDate: '2026-11-30' }))
    expect(record).not.toHaveBeenCalled()
  })
})
