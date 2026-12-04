/** Holiday pay for a day, for as many drivers as are ticked. A driver who already has that day as a paid holiday is skipped. */
import { useState } from 'react'
import { toast } from 'sonner'
import { TmsButton, TmsDialog, TmsField, TmsInput, TmsSelect } from '@/features/tms/kit'
import { listTimeClockEntries } from '@/lib/apiClient'
import { addDay } from '@/lib/hoursEditApi'
import { blankDraft } from '@/lib/hoursEdit'
import { PAID_HOLIDAYS, STANDARD_DAY_MINUTES } from '@/lib/timeClock'
import { errorText } from '@/lib/errorText'

const OTHER = 'Other paid holiday'

export function HolidayPayDialog({ drivers, today, initialHoliday, initialDate, staffEmail, onClose, onAdded }: {
  drivers: ReadonlyArray<{ id: string; name: string }>
  today: string
  /** Set when opened from a flagged weekend holiday. */
  initialHoliday?: string
  initialDate?: string
  staffEmail: string
  onClose: () => void
  /** Called after any write, successful or not: the page re-reads the cards. */
  onAdded: () => void
}) {
  const [date, setDate] = useState(initialDate ?? today)
  const [holiday, setHoliday] = useState<string>(initialHoliday ?? OTHER)
  const [hours, setHours] = useState(String(STANDARD_DAY_MINUTES / 60))
  const [picked, setPicked] = useState(() => new Set(drivers.map((d) => d.id)))
  const [busy, setBusy] = useState(false)
  const minutes = Math.round(Number(hours) * 60)
  const valid = Boolean(date) && minutes > 0 && minutes <= 24 * 60 && picked.size > 0

  const save = async () => {
    setBusy(true)
    let added = 0
    try {
      const onDay = await listTimeClockEntries({ from: date, to: date })
      const have = new Set(onDay.filter((e) => e.kind === 'HOLIDAY').map((e) => e.driverId))
      const targets = drivers.filter((d) => picked.has(d.id) && !have.has(d.id))
      const skipped = picked.size - targets.length
      for (const d of targets) {
        await addDay({ ...blankDraft(d.id, date), kind: 'HOLIDAY' }, { minutes, note: holiday }, staffEmail)
        added += 1
      }
      toast.success(`Holiday pay added for ${added} ${added === 1 ? 'driver' : 'drivers'}${skipped ? `, ${skipped} already had it` : ''}`)
      onClose()
    } catch (e) {
      toast.error(`${errorText(e)}${added ? ` (${added} added before this)` : ''}`)
    } finally {
      setBusy(false)
      onAdded()
    }
  }

  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })

  return (
    <TmsDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title="Add holiday pay"
      description="Puts paid holiday hours on each ticked driver's time card. Weekday paid holidays are added automatically on the day."
      footer={
        <>
          <TmsButton variant="ghost" onClick={onClose} disabled={busy}>Cancel</TmsButton>
          <TmsButton variant="primary" disabled={busy || !valid} onClick={() => void save()}>
            Add for {picked.size} {picked.size === 1 ? 'driver' : 'drivers'}
          </TmsButton>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <TmsField label="Date"><TmsInput type="date" aria-label="Holiday date" value={date} onChange={(e) => setDate(e.target.value)} /></TmsField>
          <TmsField label="Hours"><TmsInput type="number" aria-label="Holiday hours" min={0.25} max={24} step={0.25} value={hours} onChange={(e) => setHours(e.target.value)} /></TmsField>
        </div>
        <TmsField label="Holiday">
          <TmsSelect aria-label="Holiday" value={holiday} onChange={(e) => setHoliday(e.target.value)}>
            {PAID_HOLIDAYS.map((h) => <option key={h.key} value={h.label}>{h.label}</option>)}
            <option value={OTHER}>Other</option>
          </TmsSelect>
        </TmsField>
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 flex w-full justify-between text-sm font-medium">
            <span>Drivers</span>
            <button type="button" className="text-xs text-primary hover:underline" onClick={() => setPicked(picked.size === drivers.length ? new Set() : new Set(drivers.map((d) => d.id)))}>
              {picked.size === drivers.length ? 'Clear' : 'Select all'}
            </button>
          </legend>
          {drivers.map((d) => (
            <label key={d.id} className="flex cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(d.id)} /> {d.name}
            </label>
          ))}
        </fieldset>
      </div>
    </TmsDialog>
  )
}
