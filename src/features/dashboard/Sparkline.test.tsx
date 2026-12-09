// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { Sparkline, type TrendPoint } from './Sparkline'
import { legacyTrendFrom } from './useLegacyTrend'
import { LEGACY_SCHEMA_VERSION } from '@/lib/dashboardRollupLegacy'

const pts = (partialLast: boolean): TrendPoint[] => [
  { month: '2026-09', label: 'Sep 2026', value: 100 },
  { month: '2026-10', label: 'Oct 2026', value: 140 },
  { month: '2026-11', label: 'Nov 2026', value: 20, partial: partialLast },
]

describe('Sparkline', () => {
  it('draws the month in progress dashed so a half month is not read as a drop', () => {
    render(<Sparkline points={pts(true)} label="Loads" format={(v) => `${v} loads`} />)
    expect(screen.getByTestId('kpi-sparkline-partial')).toBeInTheDocument()
    expect(screen.getByTestId('kpi-sparkline')).toHaveTextContent('Nov 2026 · so far')
    expect(screen.getByRole('img')).toHaveAccessibleName(/Nov 2026 20 loads \(to date\)/)
  })
  it('has no dashed segment when every month is finished, and nothing with fewer than two months', () => {
    const { rerender } = render(<Sparkline points={pts(false)} label="Loads" format={String} />)
    expect(screen.queryByTestId('kpi-sparkline-partial')).not.toBeInTheDocument()
    rerender(<Sparkline points={pts(false).slice(0, 1)} label="Loads" format={String} />)
    expect(screen.queryByTestId('kpi-sparkline')).not.toBeInTheDocument()
  })
})

describe('Sparkline hover', () => {
  it('shows the month, year and amount of the nearest point', () => {
    render(<Sparkline points={pts(true)} label="Loads" format={(v) => `$${v}`} />)
    expect(screen.queryByTestId('kpi-sparkline-tip')).not.toBeInTheDocument()
    fireEvent.mouseMove(screen.getByRole('img'), { clientX: 0 })
    expect(screen.getByTestId('kpi-sparkline-tip')).toHaveTextContent('Sep 2026 · $100')
    fireEvent.mouseMove(screen.getByRole('img'), { clientX: 10000 })
    expect(screen.getByTestId('kpi-sparkline-tip')).toHaveTextContent('Nov 2026 · $20 so far')
    fireEvent.mouseLeave(screen.getByTestId('kpi-sparkline'))
    expect(screen.queryByTestId('kpi-sparkline-tip')).not.toBeInTheDocument()
  })
})

describe('legacyTrendFrom', () => {
  const row = (month: string, n: number, rev: number) => ({
    id: `LG:${month}`, schemaVersion: LEGACY_SCHEMA_VERSION, computedAt: '2026-11-17T12:00:00Z',
    payload: { v: 1, days: { [`${month}-05`]: { 'd1|d1': { n, rev, rated: n } } } },
  }) as never
  it('turns month rows into one point per month, skipping months with no row and marking the current one', () => {
    const drivers = [{ id: 'd1', type: 'owner_op' }] as never
    const t = legacyTrendFrom([row('2026-10', 8, 800_000), row('2026-11', 2, 150_000)], ['2026-09', '2026-10', '2026-11'], '2026-11', drivers)
    expect(t.loads.map((p) => [p.month, p.value, !!p.partial])).toEqual([['2026-10', 8, false], ['2026-11', 2, true]])
    expect(t.revenue.map((p) => p.value)).toEqual([800_000, 150_000])
  })

  it('draws the month in progress to date: days after today are left out, a finished month stays whole', () => {
    const later = {
      id: 'LG:2026-11', schemaVersion: LEGACY_SCHEMA_VERSION, computedAt: '2026-11-17T12:00:00Z',
      payload: { v: 1, days: { '2026-11-05': { 'd1|d1': { n: 2, rev: 150_000, rated: 2 } }, '2026-11-25': { 'd1|d1': { n: 9, rev: 900_000, rated: 9 } } } },
    } as never
    const drivers = [{ id: 'd1', type: 'owner_op' }] as never
    const t = legacyTrendFrom([row('2026-10', 8, 800_000), later], ['2026-10', '2026-11'], '2026-11', drivers, '2026-11-18')
    expect(t.loads.map((p) => p.value)).toEqual([8, 2])
  })
})
