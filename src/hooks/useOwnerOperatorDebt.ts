import { useCallback, useEffect, useState } from 'react'
import { listOwnerOperatorDebtEntries, listDriverPayCredits, type OwnerOperatorDebtEntry, type DriverPayCredit } from '@/lib/apiClient'
import { debtInputsFor, debtItems, debtWeeks, isDebtPaymentDebit, type DebtWeekDetail } from '@/lib/ownerOperatorDebt'
import { shiftWeek } from '@/features/driver-pay/week'

/**
 * Each driver's debt to the company for a given pay week (what the settlement PDFs print). Loads the ledger once;
 * `fetchDebt` re-reads it so a PDF built right after an edit is current. A failed load means "no debt shown", never a failed PDF.
 */
export function useOwnerOperatorDebt() {
  const [data, setData] = useState<{ entries: OwnerOperatorDebtEntry[]; credits: DriverPayCredit[] } | null>(null)
  const refresh = useCallback(async () => {
    try {
      const [entries, credits] = await Promise.all([listOwnerOperatorDebtEntries(), listDriverPayCredits()])
      setData({ entries, credits })
      return { entries, credits }
    } catch {
      return null
    }
  }, [])
  useEffect(() => { void refresh() }, [refresh])

  const weekFor = (d: { entries: OwnerOperatorDebtEntry[]; credits: DriverPayCredit[] } | null, driverId: string, periodStart: string): DebtWeekDetail | null => {
    if (!d) return null
    const mine = d.entries.filter((e) => e.driverId === driverId)
    const paid = d.credits.filter((c) => c.driverId === driverId && isDebtPaymentDebit(c)).map((c) => ({ periodStart: c.periodStart, amount: c.amount }))
    const week = debtWeeks(mine, paid, periodStart, (w) => shiftWeek(w, 1)).find((w) => w.periodStart === periodStart)
    if (!week) return null
    const { charges, payments } = debtInputsFor(d.entries, d.credits, driverId)
    return { ...week, items: debtItems(charges, payments, periodStart).items }
  }
  /** Fresh read, then the week. */
  const fetchDebt = useCallback(async (driverId: string, periodStart: string): Promise<DebtWeekDetail | null> => weekFor(await refresh(), driverId, periodStart), [refresh])
  return { debtFor: (driverId: string, periodStart: string) => weekFor(data, driverId, periodStart), fetchDebt }
}
