// @vitest-environment jsdom
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('recharts', async (orig) => {
  const mod = await orig<typeof import('recharts')>()
  return { ...mod, ResponsiveContainer: ({ children }: { children: React.ReactElement }) => <div>{mod.ResponsiveContainer && <div style={{ width: 600, height: 190 }}>{children && (children as React.ReactElement<{ width?: number; height?: number }>) && (() => { const C = children; return <C.type {...C.props} width={600} height={190} /> })()}</div>}</div> }
})
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/useProfitReview', () => ({
  useProfitReview: () => ({ loading: false, months: [{ key: '2026-10', daysElapsed: 31, daysInMonth: 31, revenue: 1 }, { key: '2026-11', daysElapsed: 30, daysInMonth: 30, revenue: 1 }, { key: '2026-12', daysElapsed: 28, daysInMonth: 31, revenue: 1 }] }),
}))
vi.mock('@/lib/profitReview', () => ({ monthMetrics: (m: { key: string }) => ({ net: m.key === '2026-12' ? 1000 : m.key === '2026-11' ? 5000 : 9000 }) }))
vi.mock('@/hooks/useAmazonProfitability', () => ({ useAmazonProfitability: () => ({ rows: [], loading: false }), aggregateAmazon: () => ({ profit: 0 }) }))
vi.mock('@/hooks/useOwnerOperatorProfitability', () => ({ useOwnerOperatorProfitability: () => ({ rows: [], loading: false }), aggregateOwnerOperator: () => ({ profit: 100 }) }))

import { YearProfitWidget, MonthTip } from './YearProfitWidget'

describe('YearProfitWidget month click', () => {
  it('switches the left panel to the clicked month and back', () => {
    render(<YearProfitWidget />)
    expect(screen.getByText(/Combined profit · Dec 2026/)).toBeTruthy()
    fireEvent.click(screen.getByTestId('year-profit-dot-2026-11'))
    expect(screen.getByText(/Combined profit · Nov 2026/)).toBeTruthy()
    expect(screen.getByText('$5,100')).toBeTruthy()
    fireEvent.click(screen.getByTestId('year-profit-back'))
    expect(screen.getByText(/Combined profit · Dec 2026/)).toBeTruthy()
  })
})

describe('MonthTip', () => {
  it('splits the month into local, owner operators and amazon', () => {
    render(<MonthTip active payload={[{ payload: { month: 'Nov', key: '2026-11', ivan: 5000, oo: 100, amazon: -250, total: 4850, partial: false } }]} />)
    const tip = screen.getByTestId('year-profit-tip').textContent ?? ''
    expect(tip).toContain('Nov · $4,850')
    expect(tip).toContain('Local (Ivan + box truck)$5,000')
    expect(tip).toContain('Owner operators$100')
    expect(tip).toContain('Amazon−$250')
  })
})
