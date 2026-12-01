// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ shipments: [] as { status: string; voidedAt?: string | null }[], loading: false }))
vi.mock('@/hooks/useShipments', () => ({ useShipments: () => ({ shipments: state.shipments, loading: state.loading }) }))

import { OpenLoadsStrip } from './OpenLoadsStrip'

const show = () => render(<MemoryRouter><OpenLoadsStrip /></MemoryRouter>)

describe('OpenLoadsStrip', () => {
  it('shows the open total and one count per place a load can be', () => {
    state.loading = false
    state.shipments = [
      { status: 'OPEN' }, { status: 'BOOKED' }, { status: 'DISPATCHED' }, { status: 'LOADING' },
      { status: 'IN_TRANSIT' }, { status: 'IN_TRANSIT' }, { status: 'UNLOADING' },
      { status: 'DELIVERED' }, { status: 'IN_TRANSIT', voidedAt: '2026-11-01T00:00:00Z' },
    ]
    show()
    expect(screen.getByTestId('dash-open-total').textContent).toBe('7')
    expect(screen.getByTestId('dash-open-not-covered').textContent).toContain('1')
    expect(screen.getByTestId('dash-open-booked').textContent).toContain('2')
    expect(screen.getByTestId('dash-open-at-pickup').textContent).toContain('1')
    expect(screen.getByTestId('dash-open-in-transit').textContent).toContain('2')
    expect(screen.getByTestId('dash-open-at-delivery').textContent).toContain('1')
  })

  it('shows a dash, never a zero, while the first read is still loading', () => {
    state.loading = true
    state.shipments = []
    show()
    expect(screen.getByTestId('dash-open-total').textContent).toBe('—')
    expect(screen.getByTestId('dash-open-in-transit').textContent).toContain('—')
  })
})
