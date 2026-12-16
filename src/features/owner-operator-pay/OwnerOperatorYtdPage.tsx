import { useCallback, useMemo } from 'react'
import { Banknote } from 'lucide-react'
import { useOwnerOperatorPay } from '@/hooks/useOwnerOperatorPay'
import { useAmazonPay } from '@/hooks/useAmazonPay'
import { OWNER_OP_FIRST_PERIOD } from '@/lib/ownerOperatorTrips'
import { sundayOf, shiftWeek, weekLabel } from '@/features/driver-pay/week'
import { PayYtdPanel } from '@/features/pay-ytd/PayYtdPanel'
import { periodsBetween, type PayLine } from '@/features/pay-ytd/payYtd'

/**
 * Year to date for owner operators: every week from Jan 1 to now, Amazon-style weeks (before the
 * Sep 27 changeover) and standard owner-operator weeks alike, from the same statements the weekly
 * views compute.
 */
export function OwnerOperatorYtdPage({ viewSwitch }: { viewSwitch?: React.ReactNode }) {
  const currentWeek = sundayOf()
  const year = new Date().getFullYear()
  const jan1 = `${year}-01-01`
  const weeks = useMemo(() => {
    let first = sundayOf(new Date(`${jan1}T12:00:00`))
    if (first < jan1) first = shiftWeek(first, 1)
    return periodsBetween(first, currentWeek, (s) => shiftWeek(s, 1))
  }, [jan1, currentWeek])

  const oo = useOwnerOperatorPay(currentWeek, { from: shiftWeek(weeks[0] ?? currentWeek, -1) })
  const amazon = useAmazonPay(currentWeek)

  const linesFor = useCallback((week: string): PayLine[] => {
    const lines: PayLine[] = amazon.rowsFor(week).map((r) => ({ driverId: r.driver.id, name: r.driver.name, statement: r.statement }))
    if (week >= OWNER_OP_FIRST_PERIOD) {
      for (const r of oo.rowsFor(week)) lines.push({ driverId: r.driver.id, name: r.driver.name, statement: r.statement })
    }
    return lines
  }, [amazon, oo])

  return (
    <PayYtdPanel
      title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Banknote size={20} /> Owner Operator Settlements</span>}
      subtitle={<>Year to date · gross, deductions and net pay by driver, week over week{viewSwitch}</>}
      periods={weeks}
      periodLabel={weekLabel}
      linesFor={linesFor}
      loading={oo.loading || amazon.loading}
      periodNoun="Week"
    />
  )
}
