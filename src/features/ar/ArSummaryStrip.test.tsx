// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ArSummaryStrip } from './ArSummaryStrip'
import { divisionRows } from './arDivisionRows'
import type { ArDivisionSlice, ArSummary } from './arSummary'
import { emptyFactoredBuckets } from '@/lib/factoredOpen'

const slice = (over: Partial<ArDivisionSlice>): ArDivisionSlice => ({
  key: 'BROKERAGE', label: 'BCAT Logistics', cents: 0, division: 'BROKERAGE', divisionLabel: 'BCAT Logistics', subLabel: null, count: 1, ...over,
})

const summary = (byDivision: ArDivisionSlice[]): ArSummary => ({
  pendingOtrCents: 300_00, pendingOtrCount: 2,
  factored: { ...emptyFactoredBuckets(), WAITING: { count: 1, cents: 100_00 }, APPROVED: { count: 1, cents: 200_00 } },
  pendingShippersCents: 700_00, pendingShippersCount: 3,
  lateCents: 100_00, lateCount: 1,
  otrDaysToPay: 4.1, shipperDaysToPay: 33.8,
  openCents: 1000_00, openCount: 5,
  collectedWeekCents: 0, collectedWeekCount: 0, collectedMonthCents: 0, collectedMonthCount: 0,
  byDivision,
})

describe('divisionRows', () => {
  it('groups sub-divisions under their division with a subtotal and shares of the total', () => {
    const rows = divisionRows([
      slice({ key: 'BROKERAGE', cents: 600_00 }),
      slice({ key: 'ASSETS/LOCAL', division: 'ASSETS', divisionLabel: 'Ivan Cartage', subLabel: 'Local drivers', cents: 300_00 }),
      slice({ key: 'ASSETS/BOX_TRUCK', division: 'ASSETS', divisionLabel: 'Ivan Cartage', subLabel: 'Box trucks', cents: 100_00 }),
    ], 1000_00)
    expect(rows.map((r) => [r.label, r.value, r.kind ?? 'row', r.share])).toEqual([
      ['BCAT Logistics', '$600.00', 'row', 0.6],
      ['Ivan Cartage', '$400.00', 'group', 0.4],
      ['Local drivers', '$300.00', 'sub', 0.3],
      ['Box trucks', '$100.00', 'sub', 0.1],
    ])
    // No division-only slice for Ivan Cartage: its group row cannot filter.
    expect(rows[1].readOnly).toBe(true)
  })
})

describe('ArSummaryStrip', () => {
  it('renders stat cards and filters by a division row', () => {
    const onDivision = vi.fn()
    render(<div className="tms-shell"><ArSummaryStrip summary={summary([slice({ cents: 1000_00 })])} division={null} onDivision={onDivision} /></div>)
    // The combined "Factored, open" stat is gone (Ryne 2026-11-18); the buckets stay.
    expect(screen.queryByText('Factored, open')).toBeNull()
    expect(screen.getByText('Waiting on OTR approval')).toBeTruthy()
    expect(screen.getByText('Approved by OTR, not marked paid')).toBeTruthy()
    // Empty buckets are not listed.
    expect(screen.queryByText('Manually invoiced')).toBeNull()
    expect(screen.getByText('4.1 d')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /BCAT Logistics/ }))
    expect(onDivision).toHaveBeenCalledWith('BROKERAGE')
  })
})

describe('ArSummaryStrip list cards', () => {
  it('shows two list cards, marks the active division, and toggles it off', () => {
    const onDivision = vi.fn()
    render(<div className="tms-shell"><ArSummaryStrip summary={summary([
      slice({ key: 'BROKERAGE', cents: 600_00 }),
      slice({ key: 'ASSETS/LOCAL', division: 'ASSETS', divisionLabel: 'Ivan Cartage', subLabel: 'Local drivers', cents: 400_00 }),
    ])} division="BROKERAGE" onDivision={onDivision} /></div>)
    expect(screen.getByRole('region', { name: 'Receivables totals' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Open AR by division' })).toBeTruthy()
    // Open AR in the totals card and the division card's total.
    expect(screen.getAllByText('$1,000.00')).toHaveLength(2)
    expect(screen.getByText('Open AR')).toBeTruthy()
    // The Ivan Cartage group has no division-only slice, so it is not a button.
    expect(screen.queryByRole('button', { name: /Ivan Cartage/ })).toBeNull()
    const active = screen.getByRole('button', { name: /BCAT Logistics/ })
    expect(active.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(active)
    expect(onDivision).toHaveBeenCalledWith(null)
  })
})

describe('ArSummaryStrip Late card', () => {
  it('opens the late invoices when clicked', () => {
    const onLate = vi.fn()
    render(<div className="tms-shell"><ArSummaryStrip summary={summary([slice({ cents: 1000_00 })])} division={null} onDivision={vi.fn()} onLate={onLate} /></div>)
    fireEvent.click(screen.getByRole('button', { name: /Late/ }))
    expect(onLate).toHaveBeenCalledTimes(1)
  })
})
