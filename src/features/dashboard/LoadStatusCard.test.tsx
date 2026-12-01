// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/hooks/useShipments', () => ({
  useShipments: () => ({
    loading: false,
    shipments: [
      { status: 'OPEN' }, { status: 'OPEN' }, { status: 'BOOKED' }, { status: 'LOADING' },
      { status: 'IN_TRANSIT' }, { status: 'IN_TRANSIT' }, { status: 'OUT_FOR_DELIVERY' }, { status: 'ON_HOLD' },
      { status: 'DRAFT' }, { status: 'IN_TRANSIT', voidedAt: '2026-12-01' },
    ],
  }),
}))

import { LoadStatusCard } from './LoadStatusCard'

describe('LoadStatusCard', () => {
  it('adds the delivered count to the open loads and shows each count with its share', () => {
    render(<LoadStatusCard delivered={12} periodName="This month" />)
    // 12 delivered + 2 not covered + 1 booked + 1 at pickup + 2 in transit + 1 at delivery + 1 held = 20 (the draft is not work).
    expect(screen.getByText('Total loads').previousElementSibling?.textContent).toBe('20')
    const rows = screen.getAllByRole('listitem')
    const text = (label: string) => rows.find((r) => r.textContent?.startsWith(label))?.textContent
    expect(text('Delivered')).toBe('Delivered1260.0%')
    expect(text('In transit')).toBe('In transit210.0%')
    expect(text('On hold')).toBe('On hold15.0%')
    expect(screen.getByRole('img', { name: /Delivered 12, In transit 2/ })).toBeTruthy()
  })

  it('says what the Delivered slice covers', () => {
    render(<LoadStatusCard delivered={0} periodName="Today" />)
    expect(screen.getByText(/Delivered is today; the rest are open right now/)).toBeTruthy()
  })

  it('shows dashes, never a zero total, until the delivered count is known', () => {
    render(<LoadStatusCard delivered={null} periodName="This month" />)
    expect(screen.getByText('Total loads').previousElementSibling?.textContent).toBe('—')
  })
})
