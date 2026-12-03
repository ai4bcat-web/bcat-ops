/** Put an eight hour PTO day on your own card, for a day you have the balance for. Asks twice: only the office can take it back. */
import { useState } from 'react'
import { Plane } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { addPtoDay } from '../driverApi'
import { addDaysISO, describeRange, PTO_DAYS_AHEAD, PTO_DAYS_BACK, PTO_HOURS, yearOf } from '@/lib/timeOff'
import { errorText } from '@/lib/errorText'

export function PtoCard({ today, remaining, disabled, onAdded }: {
  today: string
  remaining: { year: string; days: number }
  disabled: boolean
  onAdded: () => void
}) {
  const [date, setDate] = useState(today)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const left = Math.max(0, remaining.days)
  // The balance shown is this year's; for another year the server decides.
  const none = yearOf(date || today) === remaining.year && left < 1

  const add = async () => {
    setBusy(true)
    setError(null)
    try {
      await addPtoDay(date)
      toast.success(`PTO added for ${describeRange(date, date)}`)
      onAdded()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  return (
    <section className="mt-5 flex flex-col gap-2 rounded-xl border border-border bg-card p-4" aria-label="Use PTO">
      <p className="text-base font-semibold text-foreground">Use PTO</p>
      <p className="text-sm text-muted-foreground">{left} {left === 1 ? 'day' : 'days'} left in {remaining.year}</p>
      <label className="text-sm font-medium text-muted-foreground">
        PTO date
        <input
          type="date" aria-label="PTO date" value={date} disabled={disabled || busy}
          min={addDaysISO(today, -PTO_DAYS_BACK)} max={addDaysISO(today, PTO_DAYS_AHEAD)}
          className="mt-1 h-11 w-full rounded-md border border-border bg-background px-3 text-base text-foreground disabled:opacity-60"
          onChange={(e) => { setDate(e.target.value); setConfirming(false); setError(null) }}
        />
      </label>
      <Button variant={confirming ? 'default' : 'outline'} className="h-12" disabled={disabled || busy || none || !date} onClick={() => (confirming ? void add() : setConfirming(true))}>
        <Plane className="mr-2 h-4 w-4" aria-hidden="true" />
        {busy ? 'Adding…' : confirming ? `Confirm ${PTO_HOURS} hours on ${describeRange(date, date)}` : `Add ${PTO_HOURS} hours of PTO`}
      </Button>
      {error && <p role="alert" className="text-sm text-[color:var(--tms-badge-red)]">{error}</p>}
    </section>
  )
}
