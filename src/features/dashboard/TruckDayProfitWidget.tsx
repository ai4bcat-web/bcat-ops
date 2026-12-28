import { Fragment, useState } from 'react'
import { Truck } from 'lucide-react'
import { useTruckDayProfit } from '@/hooks/useTruckDayProfit'
import type { TruckDay } from '@/lib/truckDayProfit'

const money0 = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`
const money2 = (n: number) => `$${n.toFixed(2)}`
const color = (n: number) => (n > 0 ? 'var(--tms-badge-green)' : n < 0 ? 'var(--tms-badge-red)' : 'var(--tms-text-2)')
const shortDay = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const WINDOWS = [7, 14, 30] as const

function dayTitle(d: TruckDay): string {
  return [
    `${d.unitNumber} · ${shortDay(d.date)} · ${money0(d.profit)}`,
    `Revenue ${money0(d.revenue)} (pro-rated) · Diesel ${money0(d.fuel)}${d.gallonsEstimated ? ' (est.)' : ''} · Driver ${money0(d.driverCost)} · Fixed ${money0(d.fixed)}`,
    `${d.miles} mi${d.hours != null ? ` · ${d.hours.toFixed(1)} h` : ''}${d.revenuePerHour != null ? ` · ${money0(d.revenuePerHour)}/h vs ${money0(d.breakEvenPerHour ?? 0)}/h to break even` : ''}`,
    d.noHours ? 'No clock hours: driver cost not counted' : d.noRate ? 'No hourly rate on file: driver cost not counted' : '',
  ].filter(Boolean).join('\n')
}

/**
 * Was each of our own trucks profitable each day? Revenue pro-rated across the days a load was out, minus
 * fuel-card-price diesel, the driver's hours × hourly rate, and the truck's fixed costs. Formula: lib/truckDayProfit.
 */
export function TruckDayProfitWidget() {
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(14)
  const [open, setOpen] = useState<string | null>(null)
  const { data, loading, error } = useTruckDayProfit(days)
  const all = data?.days ?? []
  const profitable = all.filter((d) => d.verdict === 'PROFIT').length

  return (
    <div className="tms-card" data-testid="truck-day-profit">
      <div style={{ padding: '14px 20px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <Truck size={15} style={{ color: 'var(--tms-primary)' }} />
        <span style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--tms-text)' }}>Truck profit by day · own trucks</span>
        <span style={{ fontSize: 12, color: 'var(--tms-muted)' }}>
          {loading ? 'Loading…' : error ? error : `${profitable} of ${all.length} truck-days profitable${data?.dieselPerGallon ? ` · diesel ${money2(data.dieselPerGallon)}/gal (fuel-card avg)` : ''}`}
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
          {WINDOWS.map((w) => (
            <button key={w} type="button" onClick={() => setDays(w)} data-testid={`truck-day-window-${w}`}
              style={{ fontSize: 12, padding: '2px 8px', borderRadius: 6, border: '1px solid var(--tms-border)', cursor: 'pointer', background: w === days ? 'var(--tms-primary)' : 'transparent', color: w === days ? '#fff' : 'var(--tms-text)' }}>{w}d</button>
          ))}
        </span>
      </div>
      <div style={{ padding: '0 20px 14px', overflowX: 'auto' }}>
        {data && (
          <table style={{ width: '100%', fontSize: 12.5, borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums' }}>
            <thead>
              <tr style={{ color: 'var(--tms-muted)', textAlign: 'right' }}>
                <th style={{ textAlign: 'left', fontWeight: 500 }}>Truck</th><th style={{ fontWeight: 500 }}>Profitable days</th><th style={{ fontWeight: 500 }}>Revenue</th>
                <th style={{ fontWeight: 500 }}>Diesel</th><th style={{ fontWeight: 500 }}>Driver</th><th style={{ fontWeight: 500 }}>Fixed</th><th style={{ fontWeight: 500 }}>Profit</th><th style={{ textAlign: 'left', fontWeight: 500, paddingLeft: 14 }}>Days</th>
              </tr>
            </thead>
            <tbody>
              {data.byTruck.map((t) => {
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
                    {isOpen && rows.map((d) => (
                      <tr key={`${t.truckId}-${d.date}`} style={{ textAlign: 'right', color: 'var(--tms-text-2)', background: 'var(--tms-surface)' }} title={dayTitle(d)}>
                        <td style={{ textAlign: 'left', paddingLeft: 12 }}>{shortDay(d.date)} · {d.miles} mi{d.hours != null ? ` · ${d.hours.toFixed(1)} h` : ''}</td>
                        <td>{d.revenuePerHour != null ? `${money0(d.revenuePerHour)}/h` : d.noHours ? 'no hours' : ''}</td>
                        <td>{money0(d.revenue)}</td><td>{money0(d.fuel)}{d.gallonsEstimated ? '*' : ''}</td><td>{money0(d.driverCost)}</td><td>{money0(d.fixed)}</td>
                        <td style={{ fontWeight: 600, color: color(d.profit) }}>{money0(d.profit)}</td><td />
                      </tr>
                    ))}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
        <div style={{ fontSize: 11, color: 'var(--tms-muted)', marginTop: 8 }}>
          Revenue is spread evenly over the days a load was out. Diesel = gallons × the fuel-card average ($/gal); * = gallons estimated from the truck's recent MPG. Driver = clock hours × hourly rate. Fixed = the truck's insurance, loan and other costs ÷ days. Click a truck for its days.
        </div>
      </div>
    </div>
  )
}
