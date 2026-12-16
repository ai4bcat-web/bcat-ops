import { useMemo, useState } from 'react'
import { TmsScrollPage } from '@/features/tms/kit/TmsScrollPage'
import { buildYtd, addCell, emptyCell, type PayLine, type PayCell } from './payYtd'

const money = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n)
const TH: React.CSSProperties = { textAlign: 'right', padding: '8px 12px', fontSize: 11.5, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', borderBottom: '1px solid var(--tms-border)' }
const TD: React.CSSProperties = { textAlign: 'right', padding: '8px 12px', fontSize: 13, fontVariantNumeric: 'tabular-nums', borderBottom: '1px solid var(--tms-border)' }
const THL: React.CSSProperties = { ...TH, textAlign: 'left' }
const TDL: React.CSSProperties = { ...TD, textAlign: 'left' }

/**
 * Year to date by driver: totals per driver, and per period (newest first) for the driver picked.
 * `periods` oldest→newest; `linesFor` returns that period's statements (from the settlement hook).
 */
export function PayYtdPanel({ title, subtitle, switcher, periods, periodLabel, linesFor, loading, periodNoun }: {
  title: React.ReactNode
  subtitle: React.ReactNode
  switcher?: React.ReactNode
  periods: string[]
  periodLabel: (period: string) => string
  linesFor: (period: string) => PayLine[]
  loading: boolean
  periodNoun: 'Week' | 'Period'
}) {
  const [picked, setPicked] = useState<string | null>(null)
  const drivers = useMemo(() => (loading ? [] : buildYtd(periods, linesFor)), [loading, periods, linesFor])
  const grand = drivers.reduce<PayCell>((a, d) => addCell(a, d.total), emptyCell())
  const sel = drivers.find((d) => d.driverId === picked) ?? null

  const row = (key: string, label: React.ReactNode, c: PayCell, opts?: { bold?: boolean; onClick?: () => void; active?: boolean }) => (
    <tr key={key} onClick={opts?.onClick} style={{ cursor: opts?.onClick ? 'pointer' : 'default', fontWeight: opts?.bold ? 700 : 400, background: opts?.active ? 'var(--tms-primary-tint)' : undefined }}>
      <td style={TDL}>{label}</td>
      <td style={TD}>{money(c.gross)}</td>
      <td style={TD}>{c.deductions ? `−${money(c.deductions)}` : money(0)}</td>
      <td style={TD}>{money(c.credits)}</td>
      <td style={{ ...TD, fontWeight: 700 }}>{money(c.net)}</td>
    </tr>
  )
  const head = (first: string) => (
    <thead><tr><th style={THL}>{first}</th><th style={TH}>Gross</th><th style={TH}>Deductions</th><th style={TH}>Credits</th><th style={TH}>Net pay</th></tr></thead>
  )

  return (
    <TmsScrollPage title={title} subtitle={subtitle} toolbar={switcher}>
      {loading ? (
        <div style={{ padding: 24, color: 'var(--tms-muted)', fontSize: 13 }}>Loading the year…</div>
      ) : drivers.length === 0 ? (
        <div style={{ padding: 24, color: 'var(--tms-muted)', fontSize: 13 }}>No pay statements yet this year.</div>
      ) : (
        <div style={{ display: 'grid', gap: 20 }}>
          <div style={{ background: 'var(--tms-card)', border: '1px solid var(--tms-border)', borderRadius: 12, overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }} aria-label="Year to date by driver">
              {head('Driver — year to date')}
              <tbody>
                {drivers.map((d) => row(d.driverId, d.name, d.total, { onClick: () => setPicked(d.driverId === picked ? null : d.driverId), active: d.driverId === picked }))}
                {row('all', 'All drivers', grand, { bold: true })}
              </tbody>
            </table>
          </div>
          <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>
            Gross is freight on the paid loads. Deductions include fixed charges, fuel card, one-offs, the factoring fee and debits. Net pay is the check after the driver&rsquo;s pay split, deductions, credits and debits. Click a driver for {periodNoun === 'Week' ? 'week' : 'period'} by {periodNoun === 'Week' ? 'week' : 'period'}.
          </div>
          {sel && (
            <div style={{ background: 'var(--tms-card)', border: '1px solid var(--tms-border)', borderRadius: 12, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }} aria-label={`${sel.name} by ${periodNoun.toLowerCase()}`}>
                {head(`${sel.name} — by ${periodNoun.toLowerCase()}`)}
                <tbody>
                  {[...sel.periods].reverse().map((p) => row(p.period, periodLabel(p.period), p))}
                  {row('total', 'Year to date', sel.total, { bold: true })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </TmsScrollPage>
  )
}
