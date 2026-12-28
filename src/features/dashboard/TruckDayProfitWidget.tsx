import { useMemo, useState } from 'react'
import { Truck } from 'lucide-react'
import { useTruckDayProfit } from '@/hooks/useTruckDayProfit'
import { isWeekday, type Handoff, type TruckDay } from '@/lib/truckDayProfit'

const money0 = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`
const money2 = (n: number) => `$${n.toFixed(2)}`
const color = (n: number) => (n > 0 ? 'var(--tms-badge-green)' : n < 0 ? 'var(--tms-badge-red)' : 'var(--tms-text-2)')
const tint = (n: number) => `color-mix(in srgb, ${n > 0 ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)'} 13%, transparent)`
const shortDay = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const weekday = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const WINDOWS = [7, 14, 30] as const
const TH = { fontWeight: 500, padding: '2px 3px', textAlign: 'center' } as const

/** "Load 20416 split between trucks: Sam picked up, Lee delivered. This truck ran the pickup ($500 credited here)." */
function handoffText(h: Handoff): string {
  const who = `${h.pickupBy ?? 'one driver'} picked up, ${h.deliveredBy ?? 'another driver'} delivered`
  return `Load ${h.ref ?? ''} split between trucks: ${who}. This truck ran the ${h.role === 'PICKUP' ? 'pickup' : 'delivery'} (${money0(h.amount)} credited here).`
}

function cellTitle(d: TruckDay, partial: boolean): string {
  return [
    `${d.unitNumber} · ${weekday(d.date)} ${shortDay(d.date)} · ${money0(d.profit)}${partial ? ' so far' : ''}`,
    `Revenue ${money0(d.revenue)} · Diesel ${money0(d.fuel)} · Driver ${money0(d.driverCost)} · Fixed ${money0(d.fixed)}`,
    ...d.handoffs.map(handoffText),
    partial ? 'Today is not finished: miles, fuel and clock hours post later, so this will change.' : '',
    d.noHours ? 'No clock hours: driver cost not counted' : d.noRate ? 'No hourly rate on file: driver cost not counted' : '',
  ].filter(Boolean).join('\n')
}

function Line({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontWeight: strong ? 700 : 400, color: tone }}>
      <span style={{ color: strong ? undefined : 'var(--tms-muted)' }}>{label}</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{value}</span>
    </div>
  )
}

/**
 * Was each of our own trucks profitable each day? One row per truck, one column per day, each cell that
 * truck's profit that day. Revenue is pro-rated across the days a load was out, minus fuel-card-price diesel,
 * the driver's clock hours × hourly rate, and the truck's fixed costs. Formula: lib/truckDayProfit.
 * Today is shown "so far" and left out of the tallies: its fuel, miles and hours have not posted yet.
 */
export function TruckDayProfitWidget() {
  const [window, setWindow] = useState<(typeof WINDOWS)[number]>(14)
  const [picked, setPicked] = useState<{ truckId: string; date: string } | null>(null)
  const { data, loading, error, range } = useTruckDayProfit(window)

  const dates = useMemo(() => {
    const out: string[] = []
    for (let d = range.start; d <= range.end; d = addDays(d, 1)) if (isWeekday(d)) out.push(d)
    return out
  }, [range.start, range.end])

  const grid = useMemo(() => {
    const cells = new Map<string, TruckDay>()
    for (const d of data?.days ?? []) cells.set(`${d.truckId}|${d.date}`, d)
    const rows = (data?.byTruck ?? []).map((t) => {
      const mine = (data?.days ?? []).filter((d) => d.truckId === t.truckId && d.date !== range.end)
      return { ...t, driverName: t.driverName, done: mine.length, good: mine.filter((d) => d.verdict === 'PROFIT').length, profit: mine.reduce((n, d) => n + d.profit, 0) }
    }).sort((a, b) => a.unitNumber.localeCompare(b.unitNumber, undefined, { numeric: true }))
    const colTotal = new Map(dates.map((d) => [d, (data?.days ?? []).filter((x) => x.date === d).reduce((n, x) => n + x.profit, 0)]))
    return { cells, rows, colTotal }
  }, [data, dates, range.end])

  const finished = (data?.days ?? []).filter((d) => d.date !== range.end)
  const good = finished.filter((d) => d.verdict === 'PROFIT').length
  const sel = picked ? grid.cells.get(`${picked.truckId}|${picked.date}`) ?? null : null
  const selTruck = picked ? grid.rows.find((r) => r.truckId === picked.truckId) : null

  const toggle = (active: boolean) => ({ fontSize: 12, padding: '2px 8px', borderRadius: 6, border: '1px solid var(--tms-border)', cursor: 'pointer', background: active ? 'var(--tms-primary)' : 'transparent', color: active ? '#fff' : 'var(--tms-text)' }) as const

  return (
    <div className="tms-card" data-testid="truck-day-profit">
      <div style={{ padding: '14px 20px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <Truck size={15} style={{ color: 'var(--tms-primary)' }} />
        <span style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--tms-text)' }}>Truck profit by day · own trucks</span>
        <span style={{ fontSize: 12, color: 'var(--tms-muted)' }}>
          {loading ? 'Loading…' : error ? error : `${good} of ${finished.length} truck-days profitable (today not counted)${data?.dieselPerGallon ? ` · diesel ${money2(data.dieselPerGallon)}/gal (fuel-card avg)` : ''}`}
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
          {WINDOWS.map((w) => <button key={w} type="button" onClick={() => setWindow(w)} data-testid={`truck-day-window-${w}`} style={toggle(w === window)}>{w}d</button>)}
        </span>
      </div>

      <div style={{ padding: '0 20px 14px', overflowX: 'auto' }}>
        {data && (
          <table style={{ width: '100%', fontSize: 12, borderCollapse: 'separate', borderSpacing: 2, fontVariantNumeric: 'tabular-nums' }} data-testid="truck-day-grid">
            <thead>
              <tr style={{ color: 'var(--tms-muted)' }}>
                <th style={{ ...TH, textAlign: 'left' }}>Truck</th>
                {dates.map((d) => (
                  <th key={d} style={{ ...TH, opacity: d === range.end ? 0.6 : 1 }}>
                    <div>{weekday(d)}</div><div>{shortDay(d)}{d === range.end ? ' ·so far' : ''}</div>
                  </th>
                ))}
                <th style={TH}>Profitable</th><th style={TH}>Total</th>
              </tr>
            </thead>
            <tbody>
              {grid.rows.map((t) => (
                <tr key={t.truckId} data-testid={`truck-day-row-${t.unitNumber}`}>
                  <td style={{ textAlign: 'left', whiteSpace: 'nowrap', paddingRight: 8 }}><b>{t.unitNumber}</b> <span style={{ color: 'var(--tms-muted)' }}>{t.driverName ?? ''}</span></td>
                  {dates.map((d) => {
                    const c = grid.cells.get(`${t.truckId}|${d}`)
                    const partial = d === range.end
                    const on = picked?.truckId === t.truckId && picked.date === d
                    if (!c) return <td key={d} style={{ textAlign: 'center', color: 'var(--tms-border)' }}>·</td>
                    return (
                      <td key={d} title={cellTitle(c, partial)} onClick={() => setPicked(on ? null : { truckId: t.truckId, date: d })} data-testid={`truck-day-cell-${t.unitNumber}-${d}`}
                        style={{ textAlign: 'center', cursor: 'pointer', borderRadius: 4, padding: '4px 3px', minWidth: 46, fontWeight: 600, color: partial ? 'var(--tms-muted)' : color(c.profit), background: partial ? 'transparent' : tint(c.profit), outline: on ? '2px solid var(--tms-primary)' : partial ? '1px dashed var(--tms-border)' : 'none', opacity: partial ? 0.75 : 1 }}>
                        {money0(c.profit)}
                        {c.handoffs.length > 0 && <sup title={c.handoffs.map(handoffText).join('\n')} style={{ color: 'var(--tms-badge-purple)' }}>⇄</sup>}
                        {(c.noHours || c.noRate) && <sup title="Driver cost not counted: no clock hours or hourly rate" style={{ color: 'var(--tms-badge-amber, #b45309)' }}>?</sup>}
                      </td>
                    )
                  })}
                  <td style={{ textAlign: 'center', color: 'var(--tms-text-2)' }}>{t.good}/{t.done}</td>
                  <td style={{ textAlign: 'center', fontWeight: 700, color: color(t.profit) }}>{money0(t.profit)}</td>
                </tr>
              ))}
              <tr style={{ borderTop: '1px solid var(--tms-border)' }}>
                <td style={{ textAlign: 'left', fontWeight: 700, paddingTop: 6 }}>All trucks</td>
                {dates.map((d) => {
                  const v = grid.colTotal.get(d) ?? 0
                  return <td key={d} style={{ textAlign: 'center', fontWeight: 700, paddingTop: 6, color: d === range.end ? 'var(--tms-muted)' : color(v) }}>{money0(v)}</td>
                })}
                <td style={{ textAlign: 'center', fontWeight: 700 }}>{good}/{finished.length}</td>
                <td style={{ textAlign: 'center', fontWeight: 700, color: color(grid.rows.reduce((n, r) => n + r.profit, 0)) }}>{money0(grid.rows.reduce((n, r) => n + r.profit, 0))}</td>
              </tr>
            </tbody>
          </table>
        )}

        {sel && selTruck && (
          <div data-testid="truck-day-detail" style={{ marginTop: 10, padding: '10px 14px', border: '1px solid var(--tms-border)', borderRadius: 8, fontSize: 12.5, maxWidth: 440 }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>Truck {sel.unitNumber}{sel.driverName ? ` · ${sel.driverName}` : ''} · {weekday(sel.date)} {shortDay(sel.date)}{sel.date === range.end ? ' (so far)' : ''}</div>
            <Line label="Revenue (pro-rated)" value={money0(sel.revenue)} />
            <Line label={`Diesel${sel.gallons != null ? ` · ${sel.gallons.toFixed(1)} gal${sel.gallonsEstimated ? ' (est.)' : ''}` : ''}`} value={`−${money0(sel.fuel)}`} />
            <Line label={`Driver${sel.hours != null ? ` · ${sel.hours.toFixed(1)} h` : ''}`} value={`−${money0(sel.driverCost)}`} />
            <Line label="Fixed costs" value={`−${money0(sel.fixed)}`} />
            {sel.fixedParts.map((p) => <div key={p.label} style={{ display: 'flex', justifyContent: 'space-between', paddingLeft: 12, fontSize: 11.5, color: 'var(--tms-muted)' }}><span>{p.label}</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{money0(p.amount)}</span></div>)}
            <div style={{ borderTop: '1px solid var(--tms-border)', margin: '4px 0' }} />
            <Line label="Profit" value={money0(sel.profit)} strong tone={color(sel.profit)} />
            <div style={{ color: 'var(--tms-muted)', marginTop: 6 }}>
              {sel.miles} mi{sel.revenuePerHour != null ? ` · ${money0(sel.revenuePerHour)}/h earned vs ${money0(sel.breakEvenPerHour ?? 0)}/h to break even` : ''}
            </div>
            {sel.handoffs.map((h) => <div key={`${h.loadId}-${h.role}`} style={{ marginTop: 6, color: 'var(--tms-badge-purple)' }}>{handoffText(h)}</div>)}
            {sel.date === range.end && <div style={{ marginTop: 6, color: 'var(--tms-muted)' }}>Today is not finished: miles, fuel and clock hours post later, so this will change.</div>}
            {(sel.noHours || sel.noRate) && <div style={{ marginTop: 6, color: 'var(--tms-muted)' }}>{sel.noHours ? 'No clock hours for this driver, so driver cost is not counted.' : 'No hourly rate on file for this driver, so driver cost is not counted.'}</div>}
          </div>
        )}

        <div style={{ fontSize: 11, color: 'var(--tms-muted)', marginTop: 8 }}>
          Each cell is that truck's profit for the day. Revenue is spread evenly over the days a load was out; when one driver picks a load up and another delivers it, each truck gets the days it ran (a same-day handoff splits 50/50), marked ⇄. Diesel = gallons × the fuel-card average ($/gal). Driver = clock hours × hourly rate (? = no hours or rate, so not counted). Fixed = per weekday: the truck loan, insurance, plates, ELD, yard and trailer loans/lease, plus the 90-day average for maintenance and tolls (so a single repair bill doesn't swing one day), plus the Ivan trailers' costs shared across the Ivan trucks; a truck that sits idle on a weekday shows these as a loss. Weekends are not shown: revenue and costs are made on weekdays, and anything that did happen on a Saturday or Sunday counts on the Monday after. Owner operators and their equipment are excluded. Click a cell for its breakdown.
        </div>
      </div>
    </div>
  )
}
