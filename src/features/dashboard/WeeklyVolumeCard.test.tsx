// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'

const today = '2026-12-01'
vi.mock('@/lib/date', async (orig) => ({ ...(await orig<typeof import('@/lib/date')>()), chicagoDateStr: () => today }))
const readRollupRows = vi.fn()
vi.mock('@/lib/dashboardRollupClient', () => ({ readRollupRows: (...a: unknown[]) => readRollupRows(...a) }))

import { WeeklyVolumeCard } from './WeeklyVolumeCard'
import { axisMax } from '@/lib/dashboardPanels'

const row = (month: string, days: Record<string, number>) => ({
  id: `LG:${month}`, schemaVersion: 2, computedAt: new Date().toISOString(),
  payload: { v: 1, days: Object.fromEntries(Object.entries(days).map(([d, n]) => [d, { 'a|b': { n, rev: 0, rated: 0 } }])) },
})

describe('axisMax', () => {
  it('rounds the tallest bar up to a tidy axis top', () => {
    expect([0, 3, 7, 23, 48, 130, 260].map(axisMax)).toEqual([4, 4, 10, 25, 50, 200, 500])
  })
})

describe('WeeklyVolumeCard', () => {
  it('draws one bar per week with the loads delivered that week', async () => {
    readRollupRows.mockReturnValue({ fresh: Promise.resolve([row('2026-10', { '2026-10-28': 3 }), row('2026-11', { '2026-11-03': 4, '2026-11-30': 2 }), row('2026-12', { '2026-12-01': 5 })]) })
    render(<WeeklyVolumeCard />)
    await act(async () => { await Promise.resolve() })
    const img = screen.getByRole('img', { name: /Loads delivered per week/ })
    expect(img.getAttribute('aria-label')).toBe('Loads delivered per week: Oct 25 3, Nov 1 4, Nov 8 0, Nov 15 0, Nov 22 0, This week 7')
  })

  it('waits quietly while the rows load', () => {
    readRollupRows.mockReturnValue({ fresh: new Promise(() => {}) })
    render(<WeeklyVolumeCard />)
    expect(screen.getByText('Loading…')).toBeTruthy()
  })
})
