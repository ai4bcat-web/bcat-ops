// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

const fix = (unitNumber: string, lat: number, lon: number, over: Record<string, unknown> = {}) => ({
  truckId: `eq-${unitNumber}`, unitNumber, lat, lon, locatedAt: new Date().toISOString(), motion: 'STATIONARY', source: 'motive', ...over,
})

vi.mock('@/lib/apiClient', () => ({
  listTruckLocations: vi.fn(async () => [
    fix('685', 42.4946, -87.9134, { description: 'Pleasant Prairie, WI' }),
    fix('89510', 42.4945, -87.9135, { description: 'Pleasant Prairie, WI' }),
    fix('423166', 35.02, -107.42, { description: '25.3 mi E of Laguna, NM', motion: 'MOVING' }),
    fix('0012', 29.77, -95.95, { description: 'Brookshire, TX', locatedAt: '2026-01-01T00:00:00Z' }),
    fix('299', 32.4, -99.38, { description: 'Baird, TX' }),
  ]),
}))
const equipment = vi.hoisted(() => [{ id: 'eq-299', type: 'truck', unitNumber: '299', active: false }])
vi.mock('@/store/useAppStore', () => ({ useAppStore: (sel: (s: unknown) => unknown) => sel({ equipment }) }))

import { TruckLocationsCard } from './TruckLocationsCard'

describe('TruckLocationsCard', () => {
  it('puts every active truck on the map by number, sharing a label for trucks in one yard', async () => {
    render(<TruckLocationsCard />)
    expect(await screen.findByText('4 trucks · 1 moving (green) · 1 with no signal for 2+ hours (grey)')).toBeTruthy()
    const clusters = await screen.findAllByTestId('truck-cluster', {}, { timeout: 5000 })
    expect(clusters).toHaveLength(3)
    const map = screen.getByRole('group', { name: 'Truck map' })
    expect(map.textContent).toContain('685  89510')
    expect(map.textContent).toContain('423166')
    expect(map.textContent).not.toContain('299 ·')
    expect(screen.getByRole('button', { name: /#423166\s*Laguna, NM/ })).toBeTruthy()
  })

  it('zooms in on a truck picked from the list', async () => {
    render(<TruckLocationsCard />)
    await screen.findAllByTestId('truck-cluster', {}, { timeout: 5000 })
    expect(screen.getByRole('button', { name: 'Zoom out' })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: /#423166/ }))
    expect(screen.getByRole('button', { name: 'Zoom out' })).toHaveProperty('disabled', false)
  })
})
