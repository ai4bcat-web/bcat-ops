/**
 * The one card shell every top card on the Operations Dashboard is built from (Ryne 2026-11-16: "make the UI for the
 * dashboard as clean as possible"): same padding, radius, label + icon header, headline figure, quiet delta chip and
 * compact breakdown rows. Amounts use tabular numerals and never shrink; labels truncate instead.
 */
import type { CSSProperties, ReactNode } from 'react'

const NUM: CSSProperties = { fontVariantNumeric: 'tabular-nums' }

export function DashCard({ label, dept, icon, hint, accent, onOpen, testId, ariaBusy, children }: {
  label: string
  /** The department(s) the figures cover, e.g. "Ivan Cartage" or "BCAT + IVAN". */
  dept?: string
  icon: ReactNode
  hint?: string
  /** Colour of the icon tile (a CSS colour or token); the tile is tinted from it. Defaults to the primary blue. */
  accent?: string
  onOpen?: () => void
  testId?: string
  ariaBusy?: boolean
  children: ReactNode
}) {
  const interactive = onOpen
    ? {
        onClick: onOpen, role: 'button' as const, tabIndex: 0,
        onKeyDown: (e: React.KeyboardEvent) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) onOpen() },
      }
    : {}
  return (
    <div
      className="tms-card dash-card"
      data-testid={testId}
      aria-busy={ariaBusy || undefined}
      {...interactive}
      style={{ minWidth: 0, height: '100%', boxSizing: 'border-box', overflow: 'hidden', cursor: onOpen ? 'pointer' : undefined, ['--dash-accent' as string]: accent }}
    >
      <div className="dash-card-body" style={{ display: 'flex', flexDirection: 'column', height: '100%', boxSizing: 'border-box' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ minWidth: 0 }}>
            <div className="dash-card-label" title={hint}>{label}</div>
            {dept && <div className="dash-card-dept" data-testid="dash-card-dept">{dept}</div>}
          </div>
          <div className="dash-card-icon">{icon}</div>
        </div>
        {children}
      </div>
    </div>
  )
}

/** The headline figure with an optional delta chip and a one-line caption under it. */
export function Headline({ value, delta, deltaDir = 'neutral', caption }: {
  value: ReactNode
  delta?: string
  deltaDir?: 'up' | 'down' | 'neutral'
  caption?: string
}) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <span className="dash-headline" style={{ whiteSpace: 'nowrap', ...NUM }}>{value}</span>
        {delta && <DeltaChip delta={delta} dir={deltaDir} />}
      </div>
      {caption && <div style={{ fontSize: 11.5, color: 'var(--tms-muted)', marginTop: 2 }}>{caption}</div>}
    </div>
  )
}

export function DeltaChip({ delta, dir }: { delta: string; dir: 'up' | 'down' | 'neutral' }) {
  const color = dir === 'up' ? 'var(--tms-badge-green)' : dir === 'down' ? 'var(--tms-badge-red)' : 'var(--tms-text-2)'
  return (
    <span className="dash-delta" style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 12.5, fontWeight: 700, color, whiteSpace: 'nowrap', padding: '2px 8px', borderRadius: 999, background: dir === 'neutral' ? 'var(--tms-bg)' : `color-mix(in srgb, ${color} 13%, transparent)`, ...NUM }}>
      {dir === 'up' ? '▲' : dir === 'down' ? '▼' : ''} {delta}
    </span>
  )
}

/** One breakdown row: coloured dot, label (wraps rather than clips), optional count, right-aligned value that never clips. */
export function DashRow({ color, label, count, value }: { color: string; label: string; count?: number | null; value: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, minWidth: 0 }}>
      <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 7, fontSize: 11.5, lineHeight: 1.3, color: 'var(--tms-text-2)', minWidth: 0 }}>
        <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: color, flexShrink: 0, marginTop: 5 }} />
        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{label}</span>
        {count != null && <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--tms-muted)', flexShrink: 0 }}>{count}</span>}
      </span>
      <span style={{ fontSize: 12, lineHeight: 1.3, fontWeight: 600, color: 'var(--tms-text)', flexShrink: 0, textAlign: 'right', whiteSpace: 'nowrap', ...NUM }}>{value}</span>
    </div>
  )
}

export function DashRows({ children }: { children: ReactNode }) {
  return <div className="dash-rows" style={{ display: 'flex', flexDirection: 'column', marginTop: 'auto' }}>{children}</div>
}

/** The shape of a split at a glance. */
export function SplitBar({ parts }: { parts: { key: string; value: number; color: string; title: string }[] }) {
  const total = parts.reduce((s, p) => s + p.value, 0)
  if (total <= 0) return null
  return (
    <div style={{ display: 'flex', height: 5, borderRadius: 999, overflow: 'hidden', background: 'var(--tms-bg)' }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <div key={p.key} title={p.title} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} />
      ))}
    </div>
  )
}

/** A compact breakdown cell for the top tiles: coloured dot and label over a bold figure, two to a row. */
export function DashChip({ color, label, count, value }: { color: string; label: string; count?: number | null; value: ReactNode }) {
  return (
    <div className="dash-chip" style={{ minWidth: 0 }}>
      <span className="dash-chip-label">
        <span aria-hidden className="dash-chip-dot" style={{ background: color }} />
        <span className="dash-chip-text">{label}</span>
        {count != null && <span className="dash-chip-count">{count}</span>}
      </span>
      <span className="dash-chip-value" style={NUM}>{value}</span>
    </div>
  )
}

export function DashChips({ children }: { children: ReactNode }) {
  return <div className="dash-chips">{children}</div>
}

/**
 * One thin bar for "this much of that": a part drawn over its whole. Draws nothing when the whole is unknown or
 * empty, or when the part is bigger than the whole (the figures would not be a share).
 */
export function ShareBar({ part, whole, color, label }: { part: number; whole: number; color: string; label: string }) {
  if (!(whole > 0) || part < 0 || part > whole) return null
  const pct = (part / whole) * 100
  return (
    <div className="dash-share" data-testid="dash-share-bar">
      <div className="dash-share-track" role="img" aria-label={`${label}: ${pct.toFixed(0)}%`}>
        <div className="dash-share-fill" style={{ width: `${Math.max(pct, part > 0 ? 2 : 0)}%`, background: color }} />
      </div>
      <div className="dash-share-label">{label} · {pct.toFixed(0)}%</div>
    </div>
  )
}
