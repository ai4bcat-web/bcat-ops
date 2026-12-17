/**
 * PTO days, on the Employee hours page: every PTO day a driver has taken, added by staff.
 *
 * A PTO day is a paid day on the driver's time card, so it already counts in the fortnight's hours
 * and pay above; this section is where the days are recorded, corrected and removed, with the year's
 * days and hours per driver beside them. Each change is signed (who, and what the day said before).
 */
import { DenseTable } from '@/features/tms/grid/DenseTable'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { toast } from 'sonner'
import { TmsButton } from '@/features/tms/kit/TmsButton'
import { TmsDialog } from '@/features/tms/kit/TmsDialog'
import { TmsField } from '@/features/tms/kit/TmsField'
import { TmsInput, TmsTextarea } from '@/features/tms/kit/TmsInput'
import { TmsSelect } from '@/features/tms/kit/TmsSelect'
import { listTimeClockEntries } from '@/lib/apiClient'
import { errorText } from '@/lib/errorText'
import { decimalHours, type TimeClockRow } from '@/lib/timeClock'
import type { TimeClockEntry } from '@/types'
import {
  DEFAULT_PTO_MINUTES, expandPtoDates, filterPtoRows, planPtoDays, ptoMinutesFor, ptoRowsOf, ptoTotalsByDriver, sortDriversForPto,
  type PtoRow,
} from '@/lib/ptoDays'
import { addPtoDays, editPtoDay, removePtoDay } from '@/lib/ptoDaysApi'
import { earnsPto, formatDays, ptoAllowanceForYear, ptoBalance, ptoStartDate, untilLabel, validHireDate } from '@/lib/ptoAllowance'
import { adjustmentForYear, carriedOverLabel, PTO_ADJUSTMENT_MINUTES_PER_DAY, type PtoAdjustment } from '@/lib/ptoAdjustment'

export interface PtoDriver { id: string; name: string; ptoEligible?: boolean | null; fleetGroup?: string | null; hireDate?: string | null; ptoAdjustment?: unknown }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function dayLabel(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

/** "PTO starts Jan 1, 2027 (in 7 weeks)" — admin side only; the driver app never shows this. */
function startsText(hire: string | null | undefined, today: string): string | null {
  const start = ptoStartDate(hire)
  if (!start) return null
  const label = new Date(`${start}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  return start > today ? `PTO starts ${label} (${untilLabel(today, start)})` : null
}

/** One line per calendar year the new days land in: "Uses 3 of 5 days in 2027, 2 left". */
function balanceLines(driver: PtoDriver | undefined, add: readonly string[], minutes: number, existing: readonly PtoRow[], today: string): { text: string; warn: boolean }[] {
  if (!driver || add.length === 0) return []
  if (!validHireDate(driver.hireDate)) return [{ text: 'Needs hire date: no hire date in the driver file, so no PTO balance. Add it on the driver profile.', warn: true }]
  const mine = existing.filter((r) => r.driverId === driver.id)
  const groups = new Map<string, string[]>()
  for (const d of add) {
    const key = d < driver.hireDate! ? 'before' : d.slice(0, 4)
    groups.set(key, [...(groups.get(key) ?? []), d])
  }
  const out: { text: string; warn: boolean }[] = []
  for (const [key, dates] of groups) {
    if (key === 'before') { out.push({ text: `${dates.length === 1 ? 'A day is' : `${dates.length} days are`} before the hire date.`, warn: true }); continue }
    const allowance = ptoAllowanceForYear(driver.hireDate, key)
    if (allowance === 0) {
      const starts = startsText(driver.hireDate, today)
      out.push({ text: `No PTO allowance in ${key} yet${starts ? `. ${starts}` : ''}.`, warn: true })
      continue
    }
    const bal = ptoBalance(driver.hireDate, dates[0], mine)!
    const after = bal.used + (dates.length * minutes) / 480
    const left = Math.round((bal.allowance - after) * 100) / 100
    out.push({ text: `Uses ${formatDays(after)} of ${bal.allowance} days in ${key}, ${left >= 0 ? `${formatDays(left)} left` : `${formatDays(-left)} over`}.`, warn: left < 0 })
  }
  return out
}

function parseExtra(text: string): string[] {
  return text.split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean)
}

function AddDialog({
  drivers, existing, onClose, onSave, today,
}: {
  drivers: PtoDriver[]
  existing: readonly PtoRow[]
  onClose: () => void
  onSave: (v: { driverId: string; dates: string[]; minutes: number; note: string }) => Promise<void>
  today: string
}) {
  const ordered = useMemo(() => sortDriversForPto(drivers), [drivers])
  const [driverId, setDriverId] = useState(ordered[0]?.id ?? '')
  const [from, setFrom] = useState(today)
  const [to, setTo] = useState(today)
  const [weekends, setWeekends] = useState(false)
  const [extra, setExtra] = useState('')
  const [hours, setHours] = useState(String(DEFAULT_PTO_MINUTES / 60))
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  const driver = ordered.find((d) => d.id === driverId)
  const requested = useMemo(() => expandPtoDates({ from, to, extraDates: parseExtra(extra), includeWeekends: weekends }), [from, to, extra, weekends])
  const have = useMemo(() => new Set(existing.filter((r) => r.driverId === driverId).map((r) => r.workDate)), [existing, driverId])
  const plan = planPtoDays(requested, have)
  const minutes = ptoMinutesFor(Number(hours))
  const balance = useMemo(() => balanceLines(driver, plan.add, minutes, existing, today), [driver, plan.add, minutes, existing, today])
  const bad = parseExtra(extra).filter((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))
  const problem = !driverId ? 'Choose a driver.' : minutes <= 0 ? 'Hours per day must be more than zero.' : plan.error ?? (plan.add.length === 0 ? 'No new days to add.' : null)

  const save = async () => {
    setBusy(true)
    try { await onSave({ driverId, dates: plan.add, minutes, note }) } finally { setBusy(false) }
  }

  return (
    <TmsDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title="Add PTO days"
      description="Each day is a paid day on the driver's time card and goes on the calendar."
      footer={
        <>
          <TmsButton variant="ghost" onClick={onClose} disabled={busy}>Cancel</TmsButton>
          <TmsButton variant="primary" onClick={() => { void save() }} disabled={busy || problem !== null}>
            {plan.add.length > 1 ? `Add ${plan.add.length} days` : 'Add day'}
          </TmsButton>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <TmsField label="Driver" hint={driver && !earnsPto({ fleetGroup: driver.fleetGroup, ptoEligible: driver.ptoEligible }) ? 'Not marked PTO eligible in the driver file. You can still record the day.' : undefined}>
          <TmsSelect value={driverId} onChange={(e) => setDriverId(e.target.value)}>
            {ordered.map((d) => <option key={d.id} value={d.id}>{d.name}{earnsPto({ fleetGroup: d.fleetGroup, ptoEligible: d.ptoEligible }) ? '' : ' · not PTO eligible'}</option>)}
          </TmsSelect>
        </TmsField>
        <div className="grid grid-cols-2 gap-3">
          <TmsField label="From">
            <TmsInput type="date" value={from} onChange={(e) => { setFrom(e.target.value); if (to < e.target.value) setTo(e.target.value) }} />
          </TmsField>
          <TmsField label="To">
            <TmsInput type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
          </TmsField>
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" checked={weekends} onChange={(e) => setWeekends(e.target.checked)} /> Include weekends
        </label>
        <TmsField label="Other dates (optional)" hint="Backfill: type any other days, as YYYY-MM-DD, separated by commas or new lines." error={bad.length ? `Not a date: ${bad.join(', ')}` : undefined}>
          <TmsTextarea rows={2} value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="2026-03-02, 2026-03-03" />
        </TmsField>
        <div className="grid grid-cols-2 gap-3">
          <TmsField label="Hours per day">
            <TmsInput type="number" min={0.25} max={24} step={0.25} value={hours} onChange={(e) => setHours(e.target.value)} />
          </TmsField>
          <TmsField label="Note (optional)">
            <TmsInput value={note} onChange={(e) => setNote(e.target.value)} placeholder="Family trip" />
          </TmsField>
        </div>
        <p className="text-sm text-muted-foreground" role="status">
          {problem && plan.add.length === 0 && !plan.error ? problem : plan.error ? plan.error : `Adds ${plan.add.length} ${plan.add.length === 1 ? 'day' : 'days'} · ${decimalHours(minutes * plan.add.length)} h`}
          {plan.skipped.length > 0 && ` · skipping ${plan.skipped.length} that already ${plan.skipped.length === 1 ? 'has' : 'have'} PTO`}
        </p>
        {balance.map((b) => (
          <p key={b.text} className={`text-sm ${b.warn ? 'text-[color:var(--tms-badge-red)]' : 'text-muted-foreground'}`} aria-live="polite" data-testid="pto-balance">{b.text} {b.warn && 'You can still add it.'}</p>
        ))}
      </div>
    </TmsDialog>
  )
}

function EditDialog({ row, onClose, onSave }: { row: PtoRow; onClose: () => void; onSave: (minutes: number, note: string) => Promise<void> }) {
  const [hours, setHours] = useState(String(row.minutes / 60))
  const [note, setNote] = useState(row.note.replace(/\s*\(?PTO (?:entered|approved) by \S+?\)?$/, ''))
  const [busy, setBusy] = useState(false)
  const minutes = ptoMinutesFor(Number(hours))
  return (
    <TmsDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title="Edit PTO day"
      description={dayLabel(row.workDate)}
      footer={
        <>
          <TmsButton variant="ghost" onClick={onClose} disabled={busy}>Cancel</TmsButton>
          <TmsButton variant="primary" disabled={busy || minutes <= 0} onClick={() => { setBusy(true); void onSave(minutes, note).finally(() => setBusy(false)) }}>Save</TmsButton>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <TmsField label="Hours"><TmsInput type="number" min={0.25} max={24} step={0.25} value={hours} onChange={(e) => setHours(e.target.value)} /></TmsField>
        <TmsField label="Note"><TmsInput value={note} onChange={(e) => setNote(e.target.value)} /></TmsField>
      </div>
    </TmsDialog>
  )
}

/**
 * Admin-only: correct a driver's balance for the year without touching a time card. "Carried over" is
 * time already used that was never logged here; the allowance box replaces the hire-date rule.
 */
function AdjustDialog({
  driver, year, onClose, onSave,
}: {
  driver: PtoDriver
  year: string
  onClose: () => void
  onSave: (adj: PtoAdjustment | null, previous: PtoAdjustment | null) => Promise<void>
}) {
  const current = adjustmentForYear(driver.ptoAdjustment, year)
  const [days, setDays] = useState(current ? String(current.carriedOverMinutes / PTO_ADJUSTMENT_MINUTES_PER_DAY) : '0')
  const [allowance, setAllowance] = useState(current?.allowanceDays != null ? String(current.allowanceDays) : '')
  const [note, setNote] = useState(current?.note ?? '')
  const [busy, setBusy] = useState(false)
  const carried = Number(days)
  const override = allowance.trim() === '' ? null : Number(allowance)
  const problem =
    !Number.isFinite(carried) || carried < 0 || carried > 60 ? 'Carried-over days must be between 0 and 60.'
    : override !== null && (!Number.isFinite(override) || override < 0 || override > 60) ? 'Allowance must be between 0 and 60 days.'
    : null

  const save = async (clear: boolean) => {
    setBusy(true)
    try {
      await onSave(clear ? null : {
        year,
        carriedOverMinutes: Math.round(carried * PTO_ADJUSTMENT_MINUTES_PER_DAY),
        allowanceDays: override,
        note: note.trim().slice(0, 400) || null,
      }, current)
    } finally { setBusy(false) }
  }

  return (
    <TmsDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title={`Adjust PTO balance, ${year}`}
      description={`${driver.name}. This changes the balance only. It adds no time card row, so hours and pay stay as they are.`}
      footer={
        <>
          {current && <TmsButton variant="ghost" onClick={() => { void save(true) }} disabled={busy}>Remove adjustment</TmsButton>}
          <TmsButton variant="ghost" onClick={onClose} disabled={busy}>Cancel</TmsButton>
          <TmsButton variant="primary" disabled={busy || problem !== null} onClick={() => { void save(false) }}>Save</TmsButton>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <TmsField label="Carried-over days used" hint="Days already taken that are not logged as PTO days here. Logged days count on top.">
          <TmsInput type="number" min={0} max={60} step={0.5} value={days} onChange={(e) => setDays(e.target.value)} />
        </TmsField>
        <TmsField label={`Allowance for ${year} (days)`} hint="Leave blank to use the hire-date rule. Fill it in when the hire date is blank or the rule is wrong.">
          <TmsInput type="number" min={0} max={60} step={0.5} value={allowance} onChange={(e) => setAllowance(e.target.value)} />
        </TmsField>
        <TmsField label="Note"><TmsInput value={note} onChange={(e) => setNote(e.target.value)} /></TmsField>
        {problem && <p role="alert" className="text-sm text-[color:var(--tms-badge-red)]">{problem}</p>}
      </div>
    </TmsDialog>
  )
}

export function PtoDaysSection({
  drivers, staffEmail, today, onChanged, refreshKey = 0, canAdjust = false, onSaveAdjustment,
}: {
  drivers: PtoDriver[]
  staffEmail: string
  /** Admins and the owner may correct a balance by hand. */
  canAdjust?: boolean
  /** Writes (or clears, with null) the driver's adjustment; the caller signs and audits it. */
  onSaveAdjustment?: (driverId: string, adjustment: PtoAdjustment | null) => Promise<void>
  /** Chicago today, YYYY-MM-DD. */
  today: string
  /** Called after any add, edit or remove so the fortnight above re-reads its rows. */
  onChanged: () => void
  /** Bumped by the page when the day grid changed a card. */
  refreshKey?: number
}) {
  const [year, setYear] = useState(today.slice(0, 4))
  const [rows, setRows] = useState<TimeClockEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [driverId, setDriverId] = useState('')
  const [month, setMonth] = useState('')
  const [weekOf, setWeekOf] = useState('')
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<PtoRow | null>(null)
  const [removing, setRemoving] = useState<PtoRow | null>(null)
  const [adjusting, setAdjusting] = useState<PtoDriver | null>(null)

  const load = useCallback(() => {
    listTimeClockEntries({ from: `${Number(year) - 2}-01-01`, to: `${year}-12-31` })
      .then((r) => { setRows(r.filter((e) => e.kind === 'PTO')); setError(null) })
      .catch((e) => setError(errorText(e)))
  }, [year])
  useEffect(() => { load() }, [load, refreshKey])

  const names = useMemo(() => new Map(drivers.map((d) => [d.id, d.name])), [drivers])
  const all = useMemo(() => ptoRowsOf((rows ?? []) as unknown as TimeClockRow[] as never), [rows])
  const shown = useMemo(() => filterPtoRows(all.filter((r) => r.workDate.startsWith(year)), { driverId: driverId || undefined, month: month ? `${year}-${month}` : undefined, weekOf: weekOf || undefined }), [all, driverId, month, year, weekOf])
  const totals = useMemo(() => ptoTotalsByDriver(all, year).sort((a, b) => (names.get(a.driverId) ?? '').localeCompare(names.get(b.driverId) ?? '')), [all, year, names])
  // Balance as of today for the current year, else the year's last day.
  const asOf = year === today.slice(0, 4) ? today : `${year}-12-31`
  const balances = useMemo(() => {
    const used = new Map(totals.map((t) => [t.driverId, t]))
    return drivers
      .map((d) => ({ d, t: used.get(d.id), bal: ptoBalance(d.hireDate, asOf, all.filter((r) => r.driverId === d.id), d.ptoAdjustment) }))
      // A roster driver with no hire date always gets a chip, so it is visible who still needs one.
      .filter((x) => x.t || x.d.ptoEligible === true || (x.bal?.allowance ?? 0) > 0 || !validHireDate(x.d.hireDate) || adjustmentForYear(x.d.ptoAdjustment, year) !== null)
      .sort((a, b) => a.d.name.localeCompare(b.d.name))
  }, [drivers, totals, all, asOf, year])
  const years = useMemo(() => { const y = Number(today.slice(0, 4)); return [y + 1, y, y - 1, y - 2].map(String) }, [today])
  const entryOf = (id: string) => (rows ?? []).find((r) => r.id === id)

  const done = (message: string) => { toast.success(message); load(); onChanged() }

  return (
    <section className="mt-8 flex flex-col gap-3 print:hidden" aria-label="PTO days">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-base font-semibold">PTO days</h2>
        <TmsSelect aria-label="PTO year" value={year} onChange={(e) => setYear(e.target.value)} className="w-24">
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </TmsSelect>
        <TmsButton variant="primary" className="ml-auto" onClick={() => setAdding(true)}><Plus size={14} aria-hidden="true" /> Add PTO days</TmsButton>
      </div>

      {error && <p role="alert" className="text-sm text-[color:var(--tms-badge-red)]">PTO days could not be loaded: {error}</p>}

      <div className="flex flex-wrap gap-2" aria-label={`PTO used in ${year}`}>
        {totals.length === 0 && rows !== null && <span className="text-sm text-muted-foreground">No PTO days recorded for {year}.</span>}
        {balances.map(({ d, t, bal }) => (
          <span key={d.id} className="rounded-full border border-border px-3 py-1 text-sm">
            {d.name}: <b>{t?.days ?? 0}</b> {t?.days === 1 ? 'day' : 'days'} · {decimalHours(t?.minutes ?? 0)} h
            {bal && bal.allowance > 0
              ? <span className={bal.remaining < 0 ? 'text-[color:var(--tms-badge-red)]' : 'text-muted-foreground'}>{' '}· {formatDays(bal.used)} of {bal.allowance} used{bal.carriedOver > 0 ? ` (${formatDays(bal.carriedOver)} carried over)` : ''}, {bal.remaining >= 0 ? `${formatDays(bal.remaining)} left` : `${formatDays(-bal.remaining)} over`}</span>
              : validHireDate(d.hireDate)
                ? <span className="text-muted-foreground">{' '}· {startsText(d.hireDate, today) ?? `no allowance in ${year}`}</span>
                : <span>{' '}· <a href={`/profiles/drivers/${d.id}`} className="font-medium text-[color:var(--tms-badge-orange)] underline" data-testid={`pto-needs-hire-${d.id}`}>Needs hire date</a></span>}
            {(() => {
              const adj = adjustmentForYear(d.ptoAdjustment, year)
              return adj ? <span className="ml-1 text-xs text-muted-foreground" title={adj.note ?? undefined}>{carriedOverLabel(adj)}</span> : null
            })()}
            {canAdjust && onSaveAdjustment && (
              <button type="button" className="ml-2 text-xs font-medium underline" aria-label={`Adjust PTO balance for ${d.name}`} onClick={() => setAdjusting(d)}>Adjust</button>
            )}
          </span>
        ))}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <TmsField label="Driver">
          <TmsSelect value={driverId} onChange={(e) => setDriverId(e.target.value)}>
            <option value="">All drivers</option>
            {sortDriversForPto(drivers).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </TmsSelect>
        </TmsField>
        <TmsField label="Month">
          <TmsSelect value={month} onChange={(e) => setMonth(e.target.value)}>
            <option value="">Whole year</option>
            {MONTHS.map((m, i) => <option key={m} value={String(i + 1).padStart(2, '0')}>{m}</option>)}
          </TmsSelect>
        </TmsField>
        <TmsField label="Week containing">
          <TmsInput type="date" value={weekOf} onChange={(e) => setWeekOf(e.target.value)} />
        </TmsField>
        {(driverId || month || weekOf) && <TmsButton variant="ghost" onClick={() => { setDriverId(''); setMonth(''); setWeekOf('') }}>Clear filters</TmsButton>}
      </div>

      <DenseTable<(typeof shown)[number]>
        gridId="pto-days"
        aria-label="PTO days taken"
        rows={shown}
        rowKey={(r) => r.id}
        maxHeight="480px"
        empty={<span className="text-muted-foreground">{rows === null && !error ? 'Loading…' : 'No PTO days match.'}</span>}
        columns={[
          { key: 'date', header: 'Date', filter: 'date', dateOf: (r) => r.workDate || null, text: (r) => dayLabel(r.workDate) },
          { key: 'driver', header: 'Driver', filter: 'multi', text: (r) => names.get(r.driverId) ?? 'Driver' },
          {
            key: 'hours', header: 'Hours', align: 'right', filter: 'number', numberOf: (r) => r.minutes / 60, text: (r) => String(decimalHours(r.minutes)),
            render: (r) => <span className="tabular-nums">{decimalHours(r.minutes)}{r.corrected && <span className="ml-1 text-[10px] text-muted-foreground" title="Corrected">edited</span>}</span>,
          },
          { key: 'note', header: 'Note', text: (r) => r.note.replace(/\s*\(?PTO (?:entered|approved) by \S+?\)?$/, '') },
          { key: 'enteredBy', header: 'Entered by', filter: 'multi', text: (r) => r.enteredBy ?? '' },
          {
            key: 'actions', header: '', fixed: true, width: 140, sortable: false, filter: false, text: () => '',
            render: (r) => (
              <span className="whitespace-nowrap">
                <TmsButton size="sm" variant="ghost" aria-label={`Edit PTO ${r.workDate} ${names.get(r.driverId) ?? ''}`} onClick={() => setEditing(r)}>Edit</TmsButton>
                <TmsButton size="sm" variant="ghost" aria-label={`Remove PTO ${r.workDate} ${names.get(r.driverId) ?? ''}`} onClick={() => setRemoving(r)}>Remove</TmsButton>
              </span>
            ),
          },
        ]}
      />

      {adding && (
        <AddDialog
          drivers={drivers}
          existing={all}
          today={today}
          onClose={() => setAdding(false)}
          onSave={async (v) => {
            try {
              const { added } = await addPtoDays({ ...v, staffEmail })
              setAdding(false)
              done(`${added} PTO ${added === 1 ? 'day' : 'days'} added`)
            } catch (e) { toast.error(errorText(e)); load(); onChanged() }
          }}
        />
      )}
      {editing && (
        <EditDialog
          row={editing}
          onClose={() => setEditing(null)}
          onSave={async (minutes, note) => {
            const entry = entryOf(editing.id)
            if (!entry) { setEditing(null); return }
            try { await editPtoDay(entry, { minutes, note }, staffEmail); setEditing(null); done('PTO day updated') } catch (e) { toast.error(errorText(e)) }
          }}
        />
      )}
      {adjusting && onSaveAdjustment && (
        <AdjustDialog
          driver={adjusting}
          year={year}
          onClose={() => setAdjusting(null)}
          onSave={async (adj) => {
            try {
              await onSaveAdjustment(adjusting.id, adj ? { ...adj, by: staffEmail, at: new Date().toISOString() } : null)
              setAdjusting(null)
              toast.success(adj ? 'PTO balance adjusted' : 'PTO adjustment removed')
            } catch (e) { toast.error(errorText(e)) }
          }}
        />
      )}
      {removing && (
        <TmsDialog
          open
          onOpenChange={(open) => { if (!open) setRemoving(null) }}
          title="Remove this PTO day?"
          description={`${names.get(removing.driverId) ?? 'Driver'} · ${dayLabel(removing.workDate)} · ${decimalHours(removing.minutes)} h. It comes off the time card and the calendar.`}
          footer={
            <>
              <TmsButton variant="ghost" onClick={() => setRemoving(null)}>Keep</TmsButton>
              <TmsButton
                variant="destructive"
                onClick={() => { const r = removing; void removePtoDay({ id: r.id, driverId: r.driverId, workDate: r.workDate }).then(() => { setRemoving(null); done('PTO day removed') }).catch((e) => toast.error(errorText(e))) }}
              >Remove</TmsButton>
            </>
          }
        />
      )}
    </section>
  )
}
