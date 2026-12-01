import type { ReactNode } from 'react'
import { ringSegmentPath } from './donutMath'

export interface DonutSlice { key: string; value: number; color: string }

/**
 * A ring chart with a hole for a headline: the slices are drawn to scale in the order given, a thin gap between them.
 * With no value in any slice it draws a plain grey ring. `children` is the centre text (two lines at most).
 */
export function Donut({ slices, label, track = 'var(--tms-chart-9)', size = 150, testId, children, opacity = 1 }: {
  slices: DonutSlice[]
  label: string
  track?: string
  size?: number
  testId?: string
  children?: ReactNode
  opacity?: number
}) {
  const live = slices.filter((s) => s.value > 0)
  const total = live.reduce((sum, s) => sum + s.value, 0)
  let start = 0
  return (
    <div className="dash-donut" style={{ width: size, height: size }} data-testid={testId}>
      <svg viewBox="0 0 120 120" role="img" aria-label={label} style={{ width: '100%', height: '100%', display: 'block' }}>
        {total <= 0 ? (
          <path d={`${ringSegmentPath(0, 0.5)} ${ringSegmentPath(0.5, 1)}`} fill={track} fillOpacity={0.4} />
        ) : live.length === 1 ? (
          <path d={`${ringSegmentPath(0, 0.5)} ${ringSegmentPath(0.5, 0.9999)}`} fill={live[0].color} fillOpacity={opacity} />
        ) : (
          live.map((s) => {
            const a0 = start
            start += s.value / total
            return <path key={s.key} d={ringSegmentPath(a0, start)} fill={s.color} fillOpacity={opacity} stroke="var(--tms-card)" strokeWidth={1.2} strokeLinejoin="round" />
          })
        )}
      </svg>
      {children ? <div className="dash-donut-center">{children}</div> : null}
    </div>
  )
}
