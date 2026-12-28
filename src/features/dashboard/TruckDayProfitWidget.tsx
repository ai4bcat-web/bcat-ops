import { Fragment, useMemo, useState } from 'react'
import { Truck } from 'lucide-react'
import { useTruckDayProfit } from '@/hooks/useTruckDayProfit'
import type { Handoff, TruckDay } from '@/lib/truckDayProfit'

const money0 = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`
const money2 = (n: number) => `$${n.toFixed(2)}`
const color = (n: number) => (n > 0 ? 'var(--tms-badge-green)' : n < 0 ? 'var(--tms-badge-red)' : 'var(--tms-text-2)')
const shortDay = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const weekday = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
const WINDOWS = [7, 14, 30] as const
const TH = { fontWeight: 500 } as const

/** "Load 20416 split: picked up by Sam, delivered by Lee. This truck ran the pickup, $500 of its revenue." */
function handoffText(h: Handoff): string {
  const who = `${h.pickupBy ?? 'one driver'} picked up, ${h.deliveredBy ?? 'another driver'} delivered`
  return `Load ${h.ref ?? ''} split between trucks: ${who}. This truck ran the ${h.role === 'PICKUP' ? 'pickup' : 'delivery'} (${money0(h.amount)} credited here).`
}

function dayTitle(d: TruckDay): string {
  return [
    `${d.unitNumber} · ${shortDay(d.date)} · ${money0(d.profit)}`,
    `Revenue ${money0(d.revenue)} (pro-rated) · Diesel ${money0(d.fuel)}${d.gallonsEstimated ? ' (est.)' : ''} · Driver ${money0(d.driverCost)} · Fixed ${money0(d.fixed)}`,
    `${d.miles} mi${d.hours != null ? ` · ${d.hours.toFixed(1)} h` : ''}${d.revenuePerHour != null ? ` · ${money0(d.revenuePerHour)}/h vs ${money0(d.breakEvenPerHour ?? 0)}/h to break even` : ''}`,
    ...d.handoffs.map(handoffText),
    d.noHours ? 'No clock hours: driver cost not counted' : d.noRate ? 'No hourly rate on file: driver cost not counted' : '',
  ].filter(Boolean).join('\n')
}

/** One truck's line for one day: used under a day (By day) and under a truck (By truck). */
function TruckDayRow({ d, label }: { d: TruckDay; label: string }) {
  return (
    <>
      <tr style={{ textAlign: 'right', color: 'var(--tms-text-2)', background: 'var(--tms-surface)' }} title={dayTitle(d)} data-testid={`truck-day-${d.unitNumber}-${d.date}`}>
        <td style={{ textAlign: 'left', paddingLeft: 14, paddingTop: 3 }}>
          {label}{d.handoffs.length > 0 && <span title={d.handoffs.map(handoffText).join('\n')} style={{ marginLeft: 6, color: 'var(--tms-badge-purple)', fontWeight: 600 }}>⇄ split</span>}
        </td>
        <td>{d.miles} mi{d.hours != null ? ` · ${d.hours.toFixed(1)} h` : ''}</td>
        <td>{money0(d.revenue)}</td><td>{money0(d.fuel)}{d.gallonsEstimated ? '*' : ''}</td><td>{money0(d.driverCost)}</td><td>{money0(d.fixed)}</td>
        <td style={{ fontWeight: 600, color: color(d.profit) }}>{money0(d.profit)}</td>
        <td style={{ textAlign: 'left', paddingLeft: 14 }}>{d.revenuePerHour != null ? `${money0(d.revenuePerHour)}/h` : d.noHours ? 'no hours' : ''}</td>
      </tr>
      {d.handoffs.map((h) => (
        <tr key={`${h.loadId}-${h.role}`} style={{ background: 'var(--tms-surface)' }}>
          <td colSpan={8} style={{ paddingLeft: 28, paddingBottom: 3, fontSize: 11.5, color: 'var(--tms-badge-purple)' }}>{handoffText(h)}</td>
        </tr>
      ))}
    </>
  )
}

/**
 * Was each of our own trucks profitable each day? Revenue pro-rated across the days a load was out, minus
 * fuel-card-price diesel, the driver's hours × hourly rate, and the truck's fixed costs. Formula: lib/truckDayProfit.
 * By day (default): one line per calendar day, click it for each truck's day. By truck: one line per truck.
 */
export function TruckDayProfitWidget() {
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(14)
  const [view, setView] = useState<'DAY' | 'TRUCK'>('DAY')
  const [open, setOpen] = useState<string | null>(null)
  const { data, loading, error } = useTruckDayProfit(days)
  const all = useMemo(() => data?.days ?? [], [data])
  const profitable = all.filter((d) => d.verdict === 'PROFIT').length

  const byDate = useMemo(() => {
    const m = new Map<string, TruckDay[]>()
    for (const d of all) m.set(d.date, [...(m.get(d.date) ?? []), d])
    return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([date, rows]) => ({
      date, rows: rows.sort((a, b) => a.profit - b.profit),
      revenue: rows.reduce((n, r) => n + r.revenue, 0), fuel: rows.reduce((n, r) => n + r.fuel, 0),
      driverCost: rows.reduce((n, r) => n + r.driverCost, 0), fixed: rows.reduce((n, r) => n + r.fixed, 0),
      profit: rows.reduce((n, r) => n + r.profit, 0), good: rows.filter((r) => r.verdict === 'PROFIT').length,
      splits: rows.reduce((n, r) => n + r.handoffs.length, 0),
    }))
  }, [all])

  const toggle = (active: boolean) => ({ fontSize: 12, padding: '2px 8px', borderRadius: 6, border: '1px solid var(--tms-border)', cursor: 'pointer', background: active ? 'var(--tms-primary)' : 'transparent', color: active ? '#fff' : 'var(--tms-text)' }) as const

  return (
    <div className="tms-card" data-testid="truck-day-profit">
      <div style={{ padding: '14px 20px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <Truck size={15} style={{ color: 'var(--tms-primary)' }} />
        <span style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--tms-text)' }}>Truck profit by day · own trucks</span>
        <span style={{ fontSize: 12, color: 'var(--tms-muted)' }}>
          {loading ? 'Loading…' : error ? error : `${profitable} of ${all.length} truck-days profitable${data?.dieselPerGallon ? ` · diesel ${money2(data.dieselPerGallon)}/gal (fuel-card avg)` : ''}`}
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          <button type="button" onClick={() => { setView('DAY'); setOpen(null) }} style={toggle(view === 'DAY')} data-testid="truck-day-view-day">By day</button>
          <button type="button" onClick={() => { setView('TRUCK'); setOpen(null) }} style={toggle(view === 'TRUCK')} data-testid="truck-day-view-truck">By truck</button>
          <span style={{ width: 8 }} />
          {WINDOWS.map((w) => <button key={w} type="button" onClick={() => setDays(w)} data-testid={`truck-day-window-${w}`} style={toggle(w === days)}>{w}d</button>)}
        </span>
      </div>
      <div style={{ padding: '0 20px 14px', overflowX: 'auto' }}>
        {data && (
          <table style={{ width: '100%', fontSize: 12.5, borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums' }}>
            <thead>
              <tr style={{ color: 'var(--tms-muted)', textAlign: 'right' }}>
                <th style={{ textAlign: 'left', ...TH }}>{view === 'DAY' ? 'Day' : 'Truck'}</th>
                <th style={TH}>{view === 'DAY' ? 'Trucks profitable' : 'Profitable days'}</th><th style={TH}>Revenue</th>
                <th style={TH}>Diesel</th><th style={TH}>Driver</th><th style={TH}>Fixed</th><th style={TH}>Profit</th>
                <th style={{ textAlign: 'left', paddingLeft: 14, ...TH }}>{view === 'DAY' ? 'Trucks' : 'Days'}</th>
              </tr>
            </thead>
            <tbody>
              {view === 'DAY' && byDate.map((g) => {
                const isOpen = open === g.date
                return (
                  <Fragment key={g.date}>
                    <tr onClick={() => setOpen(isOpen ? null : g.date)} style={{ cursor: 'pointer', borderTop: '1px solid var(--tms-border)', textAlign: 'right' }} data-testid={`truck-day-date-${g.date}`}>
                      <td style={{ textAlign: 'left', padding: '6px 0' }}><b>{weekday(g.date)} {shortDay(g.date)}</b>{g.splits > 0 && <span title="A load on this day was picked up by one truck and delivered by another; revenue is split between them" style={{ marginLeft: 6, color: 'var(--tms-badge-purple)', fontWeight: 600 }}>⇄ {g.splits}</span>}</td>
                      <td>{g.good}/{g.rows.length}</td><td>{money0(g.revenue)}</td><td>{money0(g.fuel)}</td><td>{money0(g.driverCost)}</td><td>{money0(g.fixed)}</td>
                      <td style={{ fontWeight: 700, color: color(g.profit) }}>{money0(g.profit)}</td>
                      <td style={{ textAlign: 'left', paddingLeft: 14 }}>
                        <span style={{ display: 'inline-flex', gap: 2 }}>
                          {g.rows.map((d) => <span key={d.truckId} title={dayTitle(d)} style={{ width: 9, height: 9, borderRadius: 2, background: d.verdict === 'PROFIT' ? 'var(--tms-badge-green)' : d.verdict === 'LOSS' ? 'var(--tms-badge-red)' : 'var(--tms-border)' }} />)}
                        </span>
                      </td>
                    </tr>
                    {isOpen && g.rows.map((d) => <TruckDayRow key={d.truckId} d={d} label={`${d.unitNumber}${d.driverName ? ` · ${d.driverName}` : ''}`} />)}
                  </Fragment>
                )
              })}
              {view === 'TRUCK' && data.byTruck.map((t) => {
                const rows = all.filter((d) => d.truckId === t.truckId)
                const isOpen = open === t.truckId
                return (
                  <Fragment key={t.truckId}>
                    <tr onClick={() => setOpen(isOpen ? null : t.truckId)} style={{ cursor: 'pointer', borderTop: '1px solid var(--tms-border)', textAlign: 'right' }} data-testid={`truck-day-row-${t.unitNumber}`}>
                      <td style={{ textAlign: 'left', padding: '6px 0' }}><b>{t.unitNumber}</b> <span style={{ color: 'var(--tms-muted)' }}>{t.driverName ?? ''}</span></td>
                      <td>{t.profitableDays}/{t.days}</td><td>{money0(t.revenue)}</td><td>{money0(t.fuel)}</td><td>{money0(t.driverCost)}</td><td>{money0(t.fixed)}</td>
                      <td style={{ fontWeight: 700, color: color(t.profit) }}>{money0(t.profit)}</td>
                      <td style={{ textAlign: 'left', paddingLeft: 14 }}>
                        <span style={{ display: 'inline-flex', gap: 2 }}>
                          {rows.map((d) => <span key={d.date} title={dayTitle(d)} style={{ width: 9, height: 9, borderRadius: 2, background: d.verdict === 'PROFIT' ? 'var(--tms-badge-green)' : d.verdict === 'LOSS' ? 'var(--tms-badge-red)' : 'var(--tms-border)' }} />)}
                        </span>
                      </td>
                    </tr>
                    {isOpen && [...rows].sort((a, b) => b.date.localeCompare(a.date)).map((d) => <TruckDayRow key={`${t.truckId}-${d.date}`} d={d} label={`${weekday(d.date)} ${shortDay(d.date)}`} />)}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
        <div style={{ fontSize: 11, color: 'var(--tms-muted)', marginTop: 8 }}>
          Revenue is spread evenly over the days a load was out. When one driver picks a load up and another delivers it, each truck gets the days it ran (a same-day handoff splits 50/50) and is marked ⇄ split. Diesel = gallons × the fuel-card average ($/gal); * = gallons estimated from the truck's recent MPG. Driver = clock hours × hourly rate. Fixed = the truck's insurance, loan and other costs ÷ days. Click a row to open it.
        </div>
      </div>
    </div>
  )
}
