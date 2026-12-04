/** A paid holiday on a Saturday or Sunday is not paid automatically: the office is asked which day to pay. */
import { useEffect, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { TmsAlert } from '@/features/tms/kit'
import { listTimeClockEntries } from '@/lib/apiClient'
import { FLAG_DAYS_AFTER, FLAG_DAYS_BEFORE, weekendHolidaysToDecide, type DatedHoliday } from '@/lib/holidayCalendar'

const shift = (date: string, days: number) => {
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

const longDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })

export function WeekendHolidayFlag({ today, refreshKey, onDecide }: {
  today: string
  /** Changes when the cards are re-read, so a filed holiday clears its flag. */
  refreshKey: unknown
  onDecide: (holiday: DatedHoliday) => void
}) {
  const [pending, setPending] = useState<DatedHoliday[]>([])
  useEffect(() => {
    // Nothing near: no read at all.
    if (weekendHolidaysToDecide(today, []).length === 0) return
    let stale = false
    listTimeClockEntries({ from: shift(today, -(FLAG_DAYS_AFTER + 4)), to: shift(today, FLAG_DAYS_BEFORE + 4) })
      .then((rows) => { if (!stale) setPending(weekendHolidaysToDecide(today, rows)) })
      // Unreadable cards must not hide the question; the dialog skips anyone already paid.
      .catch(() => { if (!stale) setPending(weekendHolidaysToDecide(today, [])) })
    return () => { stale = true }
  }, [today, refreshKey])

  return (
    <>
      {pending.map((h) => (
        <TmsAlert key={h.date} tone="orange" icon={AlertTriangle} className="print:hidden">
          {h.label} falls on {longDay(h.date)}. Holiday pay is not added automatically on a weekend.
          <button type="button" className="ml-2 font-semibold underline" onClick={() => onDecide(h)}>Choose the day to pay</button>
        </TmsAlert>
      ))}
    </>
  )
}
