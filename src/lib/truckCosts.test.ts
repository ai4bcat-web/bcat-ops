import { describe, expect, it, vi, beforeEach } from 'vitest'

const api = vi.hoisted(() => ({
  listExpenseTypes: vi.fn(async () => [{ id: 't1', name: 'Truck Loan', category: 'FINANCING' }]),
  createExpenseType: vi.fn(),
  createAllocation: vi.fn(async () => ({ id: 'a1' })),
  createRecurringExpense: vi.fn(async () => ({})),
  updateRecurringExpense: vi.fn(async () => ({})),
}))
vi.mock('@/lib/apiClient', () => api)

import { applyTruckCosts, provisionTruckCosts, readTruckCosts } from './truckCosts'

beforeEach(() => { vi.clearAllMocks() })

describe('truck cost dates', () => {
  it('a new truck cost begins and ends on the given days', async () => {
    await provisionTruckCosts('tr1', '27', { loanMonthly: 1000, costStart: '2027-02-10', costEnd: '2027-09-30' })
    expect(api.createRecurringExpense).toHaveBeenCalledWith(expect.objectContaining({
      monthlyAmount: 1000, startMonth: '2027-02', startDate: '2027-02-10', endMonth: '2027-09', endDate: '2027-09-30',
    }))
  })
  it('editing sets the end date, and clearing it makes the cost ongoing again', async () => {
    const existing = [{ slot: 'loan' as const, category: 'FINANCING' as const, recurringId: 'r1', typeName: 'Truck Loan', monthlyAmount: 1000 }]
    await applyTruckCosts('tr1', '27', { loanMonthly: 1000, costEnd: '2027-03-31' }, existing)
    expect(api.updateRecurringExpense).toHaveBeenLastCalledWith('r1', expect.objectContaining({ endMonth: '2027-03', endDate: '2027-03-31' }))
    await applyTruckCosts('tr1', '27', { loanMonthly: 1000 }, existing)
    expect(api.updateRecurringExpense).toHaveBeenLastCalledWith('r1', expect.objectContaining({ endMonth: null, endDate: null }))
  })
  it('the edit form is prefilled with the dates on file', () => {
    const { inputs } = readTruckCosts(
      'tr1',
      [{ id: 'r1', expenseTypeId: 't1', allocationId: 'a1', monthlyAmount: 900, startMonth: '2026-05', startDate: '2026-05-12', endDate: '2099-01-31', active: true, createdAt: '', updatedAt: '' }] as never,
      [{ id: 'a1', expenseTypeId: 't1', allocationMethod: 'SPLIT_EVEN', truckIds: ['tr1'] }] as never,
      [{ id: 't1', name: 'Truck Loan', category: 'FINANCING' }] as never,
    )
    expect(inputs).toMatchObject({ loanMonthly: 900, costStart: '2026-05-12', costEnd: '2099-01-31' })
  })
})
