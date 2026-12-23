// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { OwnerOperatorDebtPage } from './OwnerOperatorDebtPage'
import { sundayOf, shiftWeek } from '@/features/driver-pay/week'

const thisWeek = sundayOf()
const lastWeek = shiftWeek(thisWeek, -1)

vi.mock('@/store/useAppStore', () => ({
  useAppStore: (sel: (s: unknown) => unknown) => sel({ drivers: [
    { id: 'oo1', name: 'Zak Pace', type: 'driver', fleetGroup: 'OWNER_OPERATOR', active: true },
    { id: 'iv1', name: 'Ivan Driver', type: 'driver', active: true },
  ] }),
}))
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { email: 'a@b.c' } }) }))
vi.mock('@/lib/apiClient', () => ({
  listOwnerOperatorDebtEntries: async () => [{ id: 'e1', driverId: 'oo1', periodStart: lastWeek, kind: 'CHARGE', amount: 3000, createdAt: 'x', updatedAt: 'x' }],
  listDriverPayCredits: async () => [{ id: 'c1', driverId: 'oo1', periodStart: thisWeek, kind: 'DEBIT', reasonCode: 'DEBT_PAYMENT', amount: 500, createdAt: 'x', updatedAt: 'x' }],
  createOwnerOperatorDebtEntry: vi.fn(),
  deleteOwnerOperatorDebtEntry: vi.fn(),
}))

describe('OwnerOperatorDebtPage', () => {
  it('lists owner operators only and carries the balance after a check contribution', async () => {
    render(<OwnerOperatorDebtPage />)
    await waitFor(() => expect(screen.getByTestId('debts-page')).toBeTruthy())
    expect(screen.getByTestId('debt-row-oo1').textContent).toContain('$2,500.00')
    expect(screen.queryByTestId('debt-row-iv1')).toBeNull()
    expect(screen.getByTestId('debts-total').textContent).toBe('$2,500.00')
  })
})
