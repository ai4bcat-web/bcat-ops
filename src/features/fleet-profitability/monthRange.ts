import { startOfMonth, endOfMonth, addMonths, format } from 'date-fns'
import type { DateRange } from '@/lib/fleetProfitability'

/**
 * The calendar month `offset` months before the current one (0 = this month,
 * 1 = last month …), as inclusive YYYY-MM-DD bounds. The current month ends TODAY
 * (month to date), matching the dashboard: monthly costs are prorated to the range, so
 * a full-month range would charge a whole month of costs against half a month of revenue.
 */
export function monthRange(offset: number, ref: Date = new Date()): DateRange {
  const base = addMonths(ref, -offset)
  const monthEnd = format(endOfMonth(base), 'yyyy-MM-dd')
  const today = format(ref, 'yyyy-MM-dd')
  return {
    start: format(startOfMonth(base), 'yyyy-MM-dd'),
    end: offset === 0 && today < monthEnd ? today : monthEnd,
  }
}

/** Human label, e.g. "June 2026". */
export function monthLabel(range: DateRange): string {
  return new Date(`${range.start}T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}
