/**
 * The employee time clock, for Ivan's own drivers.
 *
 * One big button, because that is the whole job: a driver standing by a truck taps in or
 * out. Everything else on the page — this week's hours, previous weeks, holiday and PTO —
 * is there to answer "how many hours do I have" without phoning the office.
 *
 * Hours are hours: no overtime, by design. See src/lib/timeClock.ts.
 *
 * Corrections are deliberately NOT possible here. A driver editing their own card after the
 * fact is the one thing that would make these numbers arguable, so a mistake goes to staff
 * on the hours page, who correct it on the record with their name against it. The one thing
 * a driver adds to a day themselves is a PTO day they have the balance for (PtoCard).
 *
 * An installed app is resumed far more often than it is opened, so the card is re-read when the
 * app comes back to the front and every minute while it is showing: an office correction reaches
 * the phone without the driver closing anything.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Clock, Loader2, Moon, PartyPopper, RefreshCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { fetchTimeClock, punchTimeClock, type TimeClockResponse } from '../driverApi'
import { TimeOffSection } from './TimeOffSection'
import { PtoCard } from './PtoCard'
import { minutesLabel, PAID_HOLIDAYS } from '@/lib/timeClock'
import { errorText } from '@/lib/errorText'
import { fetchPaperwork } from '../driverApi'
import { chicagoDateStr } from '@/lib/date'
import { weekStartOfISO } from '@/features/driver-pay/week'
import { pickupsNeedingPaperworkLocation, deliveriesNeedingPaperworkConfirm } from '@/lib/paperworkLocation'
import { EndOfDayPaperworkDialog, StartOfDayPaperworkDialog, type WhereItem, type ConfirmItem } from '../paperwork/PaperworkGates'
import { useDriverTruck, useDriverProfile } from '../useDriverProgram'
import { TruckPickerDialog, TruckLine } from '../TruckPicker'
import { TrailerPickerDialog, TrailerLine } from '../TrailerPicker'

/** How often a card that is on screen is re-read. */
const REFRESH_MS = 60_000

/** Cents to "$1,500.00" — a figure a driver checks against what they were paid. */
function money(cents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)
}

/** "Mon, Oct 6" — a driver scans their week by weekday. */
function dayLabel(date: string): string {
  const d = new Date(`${date}T12:00:00Z`)
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

function clockLabel(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' })
}

function weekLabel(weekStart: string): string {
  const s = new Date(`${weekStart}T12:00:00Z`)
  const e = new Date(s)
  e.setUTCDate(e.getUTCDate() + 6)
  const f = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  return `${f(s)} – ${f(e)}`
}

export function TimeClockPage() {
  const [data, setData] = useState<TimeClockResponse | null>(null)
  // The paperwork questions that gate the clock: where it went (out), do you have it (in).
  const [whereItems, setWhereItems] = useState<WhereItem[] | null>(null)
  const [confirmItems, setConfirmItems] = useState<ConfirmItem[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Clocking in is the start of the day: the moment to say which truck, if not said yet.
  const { truck, loaded: truckLoaded } = useDriverTruck()
  const [pickTruck, setPickTruck] = useState(false)
  const [pickTrailer, setPickTrailer] = useState(false)
  const [timeOffKey, setTimeOffKey] = useState(0)
  const ivanLocal = useDriverProfile()?.ivanLocal === true

  /*
   * No synchronous setLoading here: this runs from an effect on mount, and a setState in an
   * effect body cascades renders (react-hooks/set-state-in-effect). `loading` starts true,
   * and the handlers that call this from an event set it themselves.
   */
  // The week on screen (undefined: whatever is current), and which request is the newest.
  const shownWeek = useRef<string | undefined>(undefined)
  const latest = useRef(0)
  const load = useCallback((week?: string) => {
    const mine = ++latest.current
    fetchTimeClock(week)
      .then((d) => {
        // An older answer arriving late must not put back an older card or another week.
        if (mine !== latest.current) return
        shownWeek.current = d.week.weekStart === d.weeks[0] ? undefined : d.week.weekStart
        setData(d); setSelected(d.week.weekStart); setError(null)
      })
      .catch((e) => { if (mine === latest.current) setError(errorText(e)) })
      .finally(() => { if (mine === latest.current) setLoading(false) })
  }, [])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    const refresh = () => { if (document.visibilityState !== 'hidden') load(shownWeek.current) }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    const timer = setInterval(refresh, REFRESH_MS)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
      clearInterval(timer)
    }
  }, [load])

  const loadWeek = (week: string) => { setLoading(true); setSelected(week); shownWeek.current = week; load(week) }

  /*
   * Clocking in asks about paperwork for today's deliveries picked up earlier; clocking out
   * asks where today's pickups' paperwork went. If the week cannot be read the clock still
   * works: the gate is a reminder, not a lock on getting paid.
   */
  const gatedPunch = async (action: 'IN' | 'OUT') => {
    setBusy(true)
    try {
      const today = chicagoDateStr(new Date())
      const week = await fetchPaperwork(weekStartOfISO(today))
      if (action === 'OUT') {
        const items = pickupsNeedingPaperworkLocation(week.loads, today)
        if (items.length) { setWhereItems(items); return }
      } else {
        const items = deliveriesNeedingPaperworkConfirm(week.loads, today)
        if (items.length) { setConfirmItems(items); return }
      }
    } catch (e) {
      console.warn('[timeclock] paperwork gate skipped', e)
    } finally {
      setBusy(false)
    }
    await punch(action)
  }

  const punch = async (action: 'IN' | 'OUT' | 'HOLIDAY', opts?: { date?: string }) => {
    setBusy(true)
    try {
      await punchTimeClock(action, opts)
      toast.success(action === 'IN' ? 'Clocked in' : action === 'OUT' ? 'Clocked out' : 'Holiday added')
      load(shownWeek.current)
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  if (loading && !data) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-10 text-center">
        <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" aria-hidden="true" />
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-10">
        <p className="text-sm text-muted-foreground">{error}</p>
        <Button className="mt-4" onClick={() => { setLoading(true); load() }}>
          <RefreshCcw className="mr-2 h-4 w-4" aria-hidden="true" /> Try again
        </Button>
      </div>
    )
  }

  if (!data) return null
  const { week, openShift } = data
  const isThisWeek = selected === data.weeks[0]
  // Staff viewing a driver's app. The server refuses a punch; the button says so first.
  const readOnly = data.readOnly === true

  return (
    <div className="mx-auto w-full max-w-md px-4 py-5">
      <h1 className="mb-4 text-xl font-bold text-foreground">Time clock</h1>

      {/* The button, and the only thing most visits are for. The card itself says which
          state the driver is in — green while on the clock — so it reads from across the
          cab before a single word does. */}
      <div className={`mb-5 rounded-xl border p-4 ${openShift ? 'border-[color:var(--tms-badge-green)]/30 bg-[color:var(--tms-badge-green-tint)]' : 'border-border bg-card'}`}>
        <p className={`flex items-center gap-2 text-base font-semibold ${openShift ? 'text-[color:var(--tms-badge-green)]' : 'text-foreground'}`}>
          {openShift && (
            <span className="relative flex h-2.5 w-2.5" aria-hidden="true">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[color:var(--tms-badge-green)] opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[color:var(--tms-badge-green)]" />
            </span>
          )}
          {openShift ? `On the clock since ${clockLabel(openShift.clockInAt)}` : 'Not clocked in'}
        </p>
        <Button
          className={`mt-3 h-16 w-full text-lg font-bold ${openShift ? 'border-[color:var(--tms-badge-green)]/60 bg-background text-foreground hover:bg-[color:var(--tms-badge-green-tint)]' : ''}`}
          variant={openShift ? 'outline' : 'default'}
          disabled={busy || readOnly}
          title={readOnly ? 'You are viewing this driver\u2019s app; only they can punch their clock' : undefined}
          onClick={() => {
            // Ivan's local drivers say which truck and trailer they are starting with every
            // day; anyone else is only asked for a truck when none is on their file.
            if (!openShift && (ivanLocal || (truckLoaded && !truck))) { setPickTruck(true); return }
            void gatedPunch(openShift ? 'OUT' : 'IN')
          }}
        >
          <Clock className="mr-2 h-5 w-5" aria-hidden="true" />
          {busy ? 'Working…' : openShift ? 'Clock out' : 'Clock in'}
        </Button>
        {readOnly && (
          <p className="mt-2 text-xs text-muted-foreground">
            Viewing only &mdash; a driver&rsquo;s clock can only be punched by them.
          </p>
        )}
        {openShift && (
          /*
           * An open shift is worth nothing until it closes — said out loud so a driver is
           * not left wondering why today still reads 0h while they are standing there
           * working. See rowMinutes in src/lib/timeClock.ts.
           */
          <p className="mt-2 text-sm text-[color:var(--tms-badge-green)]">
            Today&rsquo;s hours are counted once you clock out.
          </p>
        )}
      </div>

      {/* Picked the wrong truck at clock in? Change it here any time; the ELD, the map and
          the mile readings follow the truck on file from that moment on. */}
      {openShift && <TruckLine />}
      {/* The trailer can change any time, on or off the clock. */}
      <TrailerLine />

      <TruckPickerDialog open={pickTruck} onClose={() => setPickTruck(false)} onPicked={() => { if (ivanLocal) setPickTrailer(true); else void gatedPunch('IN') }} />
      <TrailerPickerDialog open={pickTrailer} onClose={() => setPickTrailer(false)} onPicked={() => void gatedPunch('IN')} />

      {whereItems ? <EndOfDayPaperworkDialog items={whereItems} truckUnit={truck?.unitNumber ?? null} onClose={() => setWhereItems(null)} onDone={() => { setWhereItems(null); void punch('OUT') }} /> : null}

      {confirmItems ? <StartOfDayPaperworkDialog items={confirmItems} onClose={() => setConfirmItems(null)} onDone={() => { setConfirmItems(null); void punch('IN') }} /> : null}

      {data.weeks.length > 0 && (
        <div className="mb-4">
          <label htmlFor="tc-week" className="mb-1.5 block text-sm font-medium text-muted-foreground">
            Week
          </label>
          <Select value={selected ?? ''} onValueChange={loadWeek}>
            <SelectTrigger id="tc-week" className="h-12 w-full text-base">
              <SelectValue placeholder="Choose a week" />
            </SelectTrigger>
            <SelectContent>
              {data.weeks.map((w, i) => (
                <SelectItem key={w} value={w} className="text-base">
                  {weekLabel(w)}{i === 0 ? ' · This week' : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      <div className="mb-4 rounded-xl border border-border bg-card p-4">
        <div className="flex items-baseline justify-between">
          <p className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Week total</p>
          <p className="text-3xl font-bold tabular-nums text-foreground">
            {minutesLabel(week.totalMinutes)}
          </p>
        </div>
        <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-border pt-3">
          <div><dt className="text-xs text-muted-foreground">Worked</dt><dd className="text-base font-bold tabular-nums text-foreground">{minutesLabel(week.workedMinutes)}</dd></div>
          <div><dt className="text-xs text-muted-foreground">Holiday</dt><dd className="text-base font-bold tabular-nums text-foreground">{minutesLabel(week.holidayMinutes)}</dd></div>
          <div><dt className="text-xs text-muted-foreground">PTO</dt><dd className="text-base font-bold tabular-nums text-foreground">{minutesLabel(week.ptoMinutes)}</dd></div>
        </dl>
      </div>

      {/*
        The pay period's overnight runs, and what they came to.
        The only money in the Ivan app, and it lives here because this is where a driver
        looks to see what a period was worth. Gross: Ivan drivers have nothing deducted, so
        a "net" line would be the same number wearing a label that invites a hunt for the
        difference. Scoped to the same Monday-to-Sunday week as the card above it.
      */}
      {data.overnight && data.overnight.loads.length > 0 && (
        <section className="mb-4 rounded-xl border border-[color:var(--tms-badge-blue)]/30 bg-[color:var(--tms-badge-blue-tint)] p-4">
          <div className="flex items-baseline justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[color:var(--tms-badge-blue)]">
              <Moon className="h-4 w-4" aria-hidden="true" /> Overnight loads
            </h2>
            <p className="text-lg font-bold tabular-nums text-[color:var(--tms-badge-blue)]">
              {money(data.overnight.grossCents)}
            </p>
          </div>
          <p className="mt-0.5 text-xs text-[color:var(--tms-text-2)]">
            {data.overnight.loads.length} run{data.overnight.loads.length === 1 ? '' : 's'} this
            period &middot; gross
          </p>
          <ul className="mt-2.5 flex flex-col gap-1.5">
            {data.overnight.loads.map((l) => (
              <li key={l.id} className="flex items-baseline justify-between gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate text-foreground">
                  <span className="font-semibold">{l.reference}</span>
                  {l.origin || l.destination
                    ? ` · ${[l.origin, l.destination].filter(Boolean).join(' → ')}`
                    : ''}
                </span>
                <span className="shrink-0 font-semibold tabular-nums text-foreground">
                  {l.rateCents != null ? money(l.rateCents) : '—'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <ul className="flex flex-col gap-2">
        {week.days.map((d) => {
          // Today stands out so the driver finds their own day without reading dates; a
          // day with hours on it reads brighter than an empty one.
          const isToday = d.date === data.today
          const hasHours = d.open || d.totalMinutes > 0
          return (
          <li
            key={d.date}
            className={`rounded-lg border p-3 ${isToday ? 'border-primary/70 bg-[color:var(--tms-primary-tint)]' : 'border-border bg-card'}`}
          >
            <div className="flex items-baseline justify-between">
              <p className="text-base font-semibold text-foreground">
                {dayLabel(d.date)}
                {isToday && <span className="ml-2 text-xs font-semibold uppercase tracking-wide text-primary">Today</span>}
              </p>
              {d.open ? (
                <span className="rounded-full bg-[color:var(--tms-badge-green-tint)] px-2.5 py-0.5 text-sm font-bold text-[color:var(--tms-badge-green)]">
                  On the clock
                </span>
              ) : (
                <p className={`text-base font-bold tabular-nums ${hasHours ? 'text-foreground' : 'text-muted-foreground'}`}>
                  {minutesLabel(d.totalMinutes)}
                </p>
              )}
            </div>
            {d.rows.map((r) => (
              <p key={r.id} className="mt-1 text-sm text-muted-foreground">
                {r.kind === 'WORK'
                  ? `${clockLabel(r.clockInAt)} – ${r.clockOutAt ? clockLabel(r.clockOutAt) : 'now'}`
                  : r.kind === 'HOLIDAY' ? 'Paid holiday' : 'PTO'}
                {r.note ? ` · ${r.note}` : ''}
                {/* Shown, not hidden: a driver should see their card was changed. */}
                {r.correctedBy ? ' · corrected by the office' : ''}
              </p>
            ))}
          </li>
          )
        })}
      </ul>

      {isThisWeek && (
        <div className="mt-5 flex flex-col gap-2">
          <Button
            variant="outline"
            className="h-12"
            disabled={busy || readOnly}
            onClick={() => void punch('HOLIDAY', { date: data.today })}
          >
            <PartyPopper className="mr-2 h-4 w-4" aria-hidden="true" />
            Add a paid holiday for today
          </Button>
          <p className="text-xs text-muted-foreground">
            Paid holidays: {PAID_HOLIDAYS.map((h) => h.label).join(', ')}. Something wrong on
            your card? The office can correct it.
          </p>
        </div>
      )}

      {/* Only PTO-eligible drivers with an allowance this year see this; everyone else sees nothing about PTO. */}
      {data.ptoEligible && data.ptoRemaining && (
        <PtoCard
          today={data.today} remaining={data.ptoRemaining} disabled={busy || readOnly}
          onAdded={() => { load(selected ?? undefined); setTimeOffKey((k) => k + 1) }}
        />
      )}

      <TimeOffSection today={data.today} readOnly={readOnly} refreshKey={timeOffKey} />
    </div>
  )
}
