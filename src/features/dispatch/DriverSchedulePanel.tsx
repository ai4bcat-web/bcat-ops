import { useState } from 'react'
import { ChevronDown, ChevronRight, CheckCircle2, CircleDot, Circle } from 'lucide-react'
import type { Driver, Load } from '@/types'
import type { DispatchMessage } from '@/lib/dispatch'
import { chicagoDateStr } from '@/lib/date'
import { driverProgramOf } from '@/lib/driverProgram'
import { ivanDaySchedule, ownerOperatorWeek, type StopState, type LoadState } from '@/lib/driverSchedule'
import { laneLabel, currentLoadForDriver } from '@/lib/driverJourney'
import { routeProgress, routeProgressForStops, type LatLng } from '@/lib/routeProgress'
import { RouteStrip } from './RouteStrip'

export function StateIcon({ state }: { state: StopState | LoadState }) {
  if (state === 'DONE' || state === 'COMPLETED') return <CheckCircle2 className="size-3.5 shrink-0" style={{ color: 'var(--tms-badge-green)' }} />
  if (state === 'IN_PROGRESS') return <CircleDot className="size-3.5 shrink-0" style={{ color: 'var(--tms-badge-orange)' }} />
  return <Circle className="size-3.5 shrink-0" style={{ color: 'var(--tms-muted)' }} />
}

function time(iso: string | null | undefined): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return ''
  return new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' })
}

function day(iso: string | null | undefined): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return ''
  return new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric' })
}

export function Progress({ done, total, color }: { done: number; total: number; color: string }) {
  const pct = total ? Math.round((done / total) * 100) : 0
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <div style={{ flex: 1, height: 6, borderRadius: 3, background: 'var(--tms-surface-hover)', overflow: 'hidden' }}>
        <div style={{ width: `${pct}%`, height: '100%', background: color, transition: 'width .2s' }} />
      </div>
      <span style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums', color: 'var(--tms-text-2)', whiteSpace: 'nowrap' }}>{done} of {total}</span>
    </div>
  )
}

/**
 * The driver's schedule beside their thread: Ivan's drivers get today's stops and how far
 * through them they are; owner operators get the week's shipments and their state.
 */
export function DriverSchedulePanel({ driver, loads, today, weekStart, truck, now, hasPod, onMarkDelivered, messages = [], daysOff = '' }: { driver: Driver; loads: readonly Load[]; today: string; weekStart: string; truck?: LatLng | null; now: number; hasPod?: (load: Load) => boolean; /** The office's record that an owner operator delivered a shipment the POD has not come in for. */ onMarkDelivered?: (load: Load) => void; /** The driver's thread — the app's STATUS lines in it are today's update log. */ messages?: readonly DispatchMessage[]; /** Approved days off still ahead ("Dec 3, Dec 10"), blank when there are none. */ daysOff?: string }) {
  const [open, setOpen] = useState(true)
  const ivan = driverProgramOf(driver) === 'PAPERWORK'
  const dayPlan = ivan ? ivanDaySchedule(loads, driver.id, today) : null
  const week = ivan ? null : ownerOperatorWeek(loads, driver.id, weekStart, hasPod)
  // The load under way: Ivan's drivers place the truck by their stop taps plus position;
  // owner operators do not tap, so position alone decides.
  const current = currentLoadForDriver(loads as Load[], driver.id, now)
  // Ivan's drivers run a day across several loads, so their strip is the whole day: once a
  // delivery is done the marker moves onto the leg to the next pickup. Owner operators
  // run one shipment at a time, so theirs is the load under way.
  const dayStops = ivan ? ivanDaySchedule(loads, driver.id, today).stops.map((x) => x.stop) : []
  const nowIso = new Date(now).toISOString()
  // An owner operator's "current" shipment is the first of the week not yet delivered
  // (POD in): once the POD is submitted the strip moves on, or shows nothing.
  const ooCurrent = !ivan && week ? (week.loads.find((w) => w.state !== 'COMPLETED')?.load ?? null) : current
  const route = ivan && dayStops.length
    ? routeProgressForStops(dayStops, truck ?? null, { useTaps: true, nowIso })
    : ivan && current ? routeProgress(current, truck ?? null, { useTaps: true, nowIso })
    : ooCurrent ? routeProgress(ooCurrent, truck ?? null, { useTaps: false, nowIso }) : null
  const routeTitle = ivan && dayStops.length ? "Today's route" : `Current route · PRO ${(ivan ? current : ooCurrent)?.aljexId || '—'}`
  // Ivan's drivers: every status the app recorded today (clock in, on site, departed,
  // delivered, POD sent, paperwork), oldest first — the day as it actually happened.
  const updates = ivan
    ? messages.filter((m) => m.kind === 'STATUS' && chicagoDateStr(m.at) === today).sort((a, b) => a.at.localeCompare(b.at))
    : []
  const title = ivan ? 'Today' : 'This week'
  const summary = ivan
    ? `${updates.length} update${updates.length === 1 ? '' : 's'} from the app${dayPlan!.total ? ` · ${dayPlan!.done} of ${dayPlan!.total} stops done` : ''}`
    : (week!.loads.length ? `${week!.completed} delivered · ${week!.inProgress} under way · ${week!.upcoming} to go` : 'No shipments this week')

  return (
    <div style={{ borderBottom: '1px solid var(--tms-border)', background: 'var(--tms-card)' }}>
      <button type="button" onClick={() => setOpen((o) => !o)} style={{ all: 'unset', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8, width: '100%', boxSizing: 'border-box', padding: '8px 14px' }}>
        {open ? <ChevronDown className="size-3.5" style={{ color: 'var(--tms-muted)' }} /> : <ChevronRight className="size-3.5" style={{ color: 'var(--tms-muted)' }} />}
        <span style={{ fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--tms-muted)' }}>{title}</span>
        <span style={{ fontSize: 12, color: 'var(--tms-text-2)' }}>{summary}</span>
      </button>
      {daysOff ? <div data-testid="driver-days-off" style={{ padding: '0 14px 8px', fontSize: 12, color: 'var(--tms-text-2)' }}><span style={{ fontWeight: 700, color: 'var(--tms-badge-red)' }}>Approved days off</span> · {daysOff}</div> : null}
      {open ? (
        <div style={{ padding: '0 14px 10px', display: 'grid', gap: 6 }}>
          {ivan ? (
            updates.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--tms-muted)', padding: '2px 0 4px' }}>No updates from the app yet today.</div>
            ) : (
              <div style={{ display: 'grid', gap: 4 }}>
                {updates.map((m) => (
                  <div key={m.id} style={{ display: 'grid', gridTemplateColumns: '64px 1fr', gap: 10, alignItems: 'baseline', fontSize: 12 }}>
                    <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--tms-muted)', whiteSpace: 'nowrap', textAlign: 'right' }}>{time(m.at)}</span>
                    <span style={{ color: 'var(--tms-text)', overflowWrap: 'anywhere' }}>{(m.body ?? '').trim()}</span>
                  </div>
                ))}
              </div>
            )
          ) : week ? (
            <>
              {route ? <div style={{ padding: '4px 0 8px', borderBottom: '1px solid var(--tms-border)', marginBottom: 4 }}><RouteStrip progress={route} title={routeTitle} /></div> : null}
              {week.loads.length ? <Progress done={week.completed} total={week.loads.length} color="var(--tms-primary)" /> : null}
              {week.loads.map(({ load, state, startsAt, stopsDone, stopsTotal }) => (
                <div key={load.id} style={{ display: 'grid', gridTemplateColumns: 'auto 1fr auto', gap: 8, alignItems: 'center', fontSize: 12, color: state === 'COMPLETED' ? 'var(--tms-muted)' : 'var(--tms-text)' }}>
                  <StateIcon state={state} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <span style={{ fontWeight: 600 }}>PRO {load.aljexId || '—'}</span> {laneLabel(load)}
                    <span style={{ color: 'var(--tms-muted)' }}> · {state === 'COMPLETED' ? 'delivered' : state === 'IN_PROGRESS' ? `under way · ${stopsDone}/${stopsTotal} stops` : 'not started'}</span>
                  </span>
                  <span style={{ color: 'var(--tms-muted)', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {day(startsAt)}
                    {state !== 'COMPLETED' && onMarkDelivered ? (
                      <button
                        type="button"
                        onClick={() => onMarkDelivered(load)}
                        title="Record that this shipment was delivered. The driver still owes the POD."
                        style={{ fontSize: 11, fontWeight: 600, color: 'var(--tms-primary)', background: 'none', border: '1px solid var(--tms-border)', borderRadius: 6, padding: '1px 6px', cursor: 'pointer' }}
                      >
                        Mark delivered
                      </button>
                    ) : null}
                  </span>
                </div>
              ))}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
