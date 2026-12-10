// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  listVendorProfiles: vi.fn(), createVendorProfile: vi.fn(), updateVendorProfile: vi.fn(), routeMaintenanceVendor: vi.fn(),
}))
vi.mock('@/lib/apiClient', () => api)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }))
import { useVendorProfiles } from './useVendorProfiles'

const row = (o: object) => ({ id: 'p1', name: 'Vanguard Truck Leasing', nameKey: 'vanguardtruckleasing', aliases: ['Vanguard'], createdAt: '', updatedAt: '', ...o })

describe('useVendorProfiles.create', () => {
  beforeEach(() => { vi.clearAllMocks() })
  it('folds into the saved profile instead of making a second one for the same vendor', async () => {
    api.listVendorProfiles.mockResolvedValue([row({})])
    api.updateVendorProfile.mockImplementation(async (id: string, patch: object) => row({ id, ...patch }))
    const { result } = renderHook(() => useVendorProfiles())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => { await result.current.create({ name: 'VANGUARD truck leasing', paymentMethod: 'ACH' }) })
    expect(api.createVendorProfile).not.toHaveBeenCalled()
    expect(api.updateVendorProfile).toHaveBeenCalledWith('p1', expect.objectContaining({ paymentMethod: 'ACH', aliases: ['Vanguard'] }))
  })
  it('creates when the vendor is new', async () => {
    api.listVendorProfiles.mockResolvedValue([row({})])
    api.createVendorProfile.mockResolvedValue(row({ id: 'p2', name: 'Acme' }))
    const { result } = renderHook(() => useVendorProfiles())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => { await result.current.create({ name: 'Acme' }) })
    expect(api.createVendorProfile).toHaveBeenCalled()
  })
})
