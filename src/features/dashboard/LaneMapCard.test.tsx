// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/hooks/useShipments', () => ({
  useShipments: () => ({
    loading: false,
    shipments: [
      { shipDate: '2026-12-01T08:00', fromState: 'IL', toState: 'WI' },
      { shipDate: '2026-12-02T08:00', fromState: 'IL', toState: 'WI' },
      { shipDate: '2026-12-02T08:00', fromState: 'AZ', toState: 'IL' },
      { shipDate: '2026-12-02T08:00', fromState: null, toState: 'IL' },
      { shipDate: '2026-11-20T08:00', fromState: 'CA', toState: 'NV' },
    ],
  }),
}))
vi.mock('us-atlas/states-10m.json', () => new Promise(() => {}))

import { LaneMapCard } from './LaneMapCard'
import { arcPath } from '@/lib/dashboardPanels'

describe('arcPath', () => {
  it('bows the curve up by a share of the distance', () => {
    expect(arcPath([0, 100], [100, 100])).toBe('M 0.0 100.0 Q 50.0 72.0 100.0 100.0')
  })
})

describe('LaneMapCard', () => {
  it('counts the loads picked up in the period and names what it left off', () => {
    render(<LaneMapCard from="2026-12-01" to="2026-12-31" periodName="This month" />)
    expect(screen.getByText(/3 loads picked up this month, by pickup and delivery state · 1 left off, no state on file/)).toBeTruthy()
    expect(screen.getByRole('img', { name: /Map of 3 loads picked up this month, busiest lane IL to WI with 2/ })).toBeTruthy()
  })

  it('says so when nothing was picked up in the period', () => {
    render(<LaneMapCard from="2027-01-01" to="2027-01-31" periodName="This month" />)
    expect(screen.getByText(/No loads picked up this month yet/)).toBeTruthy()
  })
})
