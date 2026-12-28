// @vitest-environment jsdom
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { TruckDay } from '@/lib/truckDayProfit'

const day = (truckId: string, unit: string, date: string, over: Partial<TruckDay> = {}): TruckDay => ({
  truckId, unitNumber: unit, driverName: 'Sam', date, revenue: 500, miles: 100, gallons: 20, gallonsEstimated: false, fuel: 90, hours: 8, driverCost: 240, fixed: 50, fixedParts: [{ label: 'Truck loan', amount: 30 }, { label: 'Maintenance (90-day avg)', amount: 20 }],
  profit: 120, revenuePerHour: 62, breakEvenPerHour: 47, handoffs: [], noHours: false, noRate: false, verdict: 'PROFIT', ...over,
})
const days = [
  day('t1', '27', '2026-12-24'),
  day('t1', '27', '2026-12-25', { profit: -80, verdict: 'LOSS', handoffs: [{ loadId: 'a', ref: '20416', role: 'PICKUP', pickupBy: 'Sam', deliveredBy: 'Lee', amount: 250 }] }),
  day('t2', '12', '2026-12-25'),
  day('t1', '27', '2026-12-28', { profit: 400 }), // today: not finished
]
vi.mock('@/hooks/useTruckDayProfit', () => ({
  useTruckDayProfit: () => ({
    loading: false, error: null, range: { start: '2026-12-24', end: '2026-12-28' },
    data: { days, dieselPerGallon: 4.5, fleetMpg: 6, byTruck: [{ truckId: 't1', unitNumber: '27', driverName: 'Sam' }, { truckId: 't2', unitNumber: '12', driverName: 'Lee' }] },
  }),
}))

import { TruckDayProfitWidget } from './TruckDayProfitWidget'

describe('TruckDayProfitWidget grid', () => {
  it('shows one row per truck and one column per day, leaves today out of the tally, and opens a cell breakdown', () => {
    render(<TruckDayProfitWidget />)
    expect(screen.getByTestId('truck-day-row-27')).toBeTruthy()
    expect(screen.getByTestId('truck-day-row-12')).toBeTruthy()
    expect(screen.getByTestId('truck-day-cell-27-2026-12-24').textContent).toContain('$120')
    expect(screen.getByTestId('truck-day-cell-27-2026-12-25').textContent).toContain('−$80')
    expect(screen.getByText(/2 of 3 truck-days profitable \(today not counted\)/)).toBeTruthy()
    expect(screen.queryByText('Sat')).toBeNull() // weekdays only
    expect(screen.queryByText('Sun')).toBeNull()
    fireEvent.click(screen.getByTestId('truck-day-cell-27-2026-12-25'))
    const detail = screen.getByTestId('truck-day-detail')
    expect(detail.textContent).toContain('Load 20416 split between trucks')
    expect(detail.textContent).toContain('Profit')
    expect(detail.textContent).toContain('Maintenance (90-day avg)$20')
  })
})
