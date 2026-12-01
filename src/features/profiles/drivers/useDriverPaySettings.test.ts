// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

// Daniel Palmer's shape: two rows saved seconds apart. The dated owner-operator row is the one every screen should use; the stray row
// came first in the list, which is the row the old save wrote to while the page showed the other one.
const stray = { id: 'stray', driverId: 'd1', payGroup: 'OWNER_OPERATOR', payPercent: 0.85, expensesBeforePercent: true, rateHistory: [], updatedAt: '2026-11-28T19:39:54Z' }
const dated = { id: 'dated', driverId: 'd1', payGroup: 'OWNER_OPERATOR', payPercent: 0, expensesBeforePercent: true, rateHistory: [{ ownerOpFrom: '2026-11-30' }], updatedAt: '2026-11-28T19:39:36Z' }

const api = vi.hoisted(() => ({
  rows: [] as unknown[],
  list: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
}))
vi.mock('@/lib/apiClient', () => ({
  listDriverPaySettings: api.list,
  updateDriverPaySetting: api.update,
  createDriverPaySetting: api.create,
}))
vi.mock('@/lib/listCache', () => ({ invalidateLists: vi.fn() }))

const { useDriverPaySettings } = await import('./useDriverPaySettings')

beforeEach(() => {
  api.list.mockReset().mockImplementation(() => Promise.resolve(api.rows))
  api.update.mockReset().mockImplementation((id: string, patch: object, expected: string) => Promise.resolve({ ...(api.rows as { id: string }[]).find((r) => r.id === id), ...patch, updatedAt: `${expected}+1` }))
  api.rows = [stray, dated]
})

describe('useDriverPaySettings with two rows for one driver', () => {
  it('shows the dated row and saves the fuel card onto that same row, touching only the card', async () => {
    const { result } = renderHook(() => useDriverPaySettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.byDriver.get('d1')?.id).toBe('dated')
    await act(async () => { await result.current.saveFuelCard('d1', '00163') })
    expect(api.update).toHaveBeenCalledTimes(1)
    expect(api.update).toHaveBeenCalledWith('dated', { fuelCardNumber: '00163' }, dated.updatedAt)
  })

  it('reloads and retries once when the row moved on since the page loaded', async () => {
    const { result } = renderHook(() => useDriverPaySettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    const moved = { ...dated, updatedAt: '2026-12-01T10:00:00Z' }
    api.rows = [stray, moved]
    api.update
      .mockRejectedValueOnce(new Error('These pay settings changed since you opened them. Reload before saving to preserve expense history.'))
      .mockImplementationOnce((id: string, patch: object) => Promise.resolve({ ...moved, ...patch, id }))
    await act(async () => { await result.current.saveFuelCard('d1', '00163') })
    expect(api.update).toHaveBeenCalledTimes(2)
    expect(api.update).toHaveBeenLastCalledWith('dated', { fuelCardNumber: '00163' }, moved.updatedAt)
    expect(result.current.byDriver.get('d1')?.fuelCardNumber).toBe('00163')
  })

  it('does not swallow other failures, and says so when there is no pay setting', async () => {
    const { result } = renderHook(() => useDriverPaySettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    api.update.mockRejectedValueOnce(new Error('Network down'))
    await expect(result.current.saveFuelCard('d1', '00163')).rejects.toThrow('Network down')
    await expect(result.current.saveFuelCard('nobody', '00163')).rejects.toThrow(/pay first/)
  })

  it('the general save also targets the shown row, not the first one in the list', async () => {
    const { result } = renderHook(() => useDriverPaySettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => { await result.current.save('d1', { payPercent: 0.9, expensesBeforePercent: true }, dated.updatedAt) })
    expect(api.update).toHaveBeenCalledWith('dated', expect.objectContaining({ payPercent: 0.9 }), dated.updatedAt)
  })
})
