import { useMemo, useState } from 'react'
import { useAppStore } from '@/store/useAppStore'
import { apptTimeLabel } from '@/lib/date'
import { splitIntoSections } from './fleetSections'
import { groupByDriver, splitHandoffs, type DriverEntry } from './agendaByDriver'
import { getColor } from '@/lib/driverColors'
import { loadStatusText } from './loadStatusText'
import { agendaForDay, agendaUnscheduled, chicagoDateStr } from './calendarAgenda'
import type { Load, Driver } from '@/types'

/**
 * The calendar's Day on a phone (Ryne 2026-11-14, by driver 2026-12-03): compact rows instead of the wide board. Each day is split
 * into the Day board's sections, and inside them one block per driver with that driver's loads numbered in the order they are
 * worked, so several drivers fit on one screen. Nothing is cut off and every line wraps. A tap opens the load the same way a tap on
 * a Day row does (its shipment when it has one). Every day shown is listed, empty ones included, unless `skipEmptyDays` is set.
 */
export function MobileLoadAgenda({ loads, drivers, days, skipEmptyDays = false }: {
  loads: Load[]; drivers: Driver[]; days: readonly Date[]; skipEmptyDays?: boolean
}) {
  const [showUnscheduled, setShowUnscheduled] = useState(false)
  const driverById = useMemo(() => new Map(drivers.map((d) => [d.id, d])), [drivers])
  const groups = useMemo(() => days.map((d) => {
    const dayStr = chicagoDateStr(d.toISOString()) ?? ''
    return { dayStr, label: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }), sections: splitIntoSections(splitHandoffs(agendaForDay(loads, dayStr)), drivers) }
  }), [loads, days, drivers])
  const unscheduled = useMemo(() => agendaUnscheduled(loads), [loads])
  const shown = skipEmptyDays ? groups.filter((g) => g.sections.length > 0) : groups
  const oneDay = days.length === 1

  const nameOf = (id: string | null | undefined) => (id ? (driverById.get(id)?.name ?? 'Driver') : 'Unassigned')
  const row = (e: DriverEntry, order?: number) => <AgendaRow key={e.key} entry={e} order={order} nameOf={nameOf} />

  return (
    <div style={{ height: '100%', overflowY: 'auto' }} data-testid="calendar-list">
      {unscheduled.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowUnscheduled((v) => !v)}
            aria-expanded={showUnscheduled}
            style={{ ...sectionHead, width: '100%', minHeight: 44, border: 'none', textAlign: 'left', cursor: 'pointer', color: 'var(--tms-badge-orange)' }}
          >
            Unscheduled · {unscheduled.length} {showUnscheduled ? '▾' : '▸'}
          </button>
          {showUnscheduled && unscheduled.map((e) => row(e))}
        </div>
      )}
      {shown.length === 0 && (
        <div style={{ padding: 24, textAlign: 'center', color: 'var(--tms-muted)', fontSize: 13 }}>{oneDay ? 'No loads on this day.' : 'No loads in this range.'}</div>
      )}
      {shown.map((g) => (
        <div key={g.dayStr} data-testid="calendar-list-day">
          {!oneDay && <div style={dayHead}>{g.label}</div>}
          {!oneDay && g.sections.length === 0 && (
            <div style={{ padding: '8px 12px', fontSize: 12, color: 'var(--tms-muted)', borderBottom: '1px solid var(--tms-border)' }}>No loads</div>
          )}
          {g.sections.map((s) => (
            <div key={s.key}>
              <div style={subHead}>{s.label} · {s.entries.length}</div>
              {s.key === 'UNASSIGNED'
                ? s.entries.map((e) => row(e))
                : groupByDriver(s.entries).map((block) => {
                  const color = getColor(driverById.get(block.driverId)?.colorKey).dot
                  return (
                    <section key={block.driverId} data-testid="calendar-list-driver" aria-label={nameOf(block.driverId)} style={{ borderLeft: `4px solid ${color}` }}>
                      <h3 style={driverHead}>
                        <span>{nameOf(block.driverId)}</span>
                        <span style={{ fontWeight: 500, color: 'var(--tms-muted)' }}>{block.entries.length} load{block.entries.length === 1 ? '' : 's'}</span>
                      </h3>
                      {block.entries.map((e, i) => row(e, i + 1))}
                    </section>
                  )
                })}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

const dayHead: React.CSSProperties = {
  position: 'sticky', top: 0, zIndex: 2, display: 'block', background: 'var(--tms-card)', padding: '10px 12px',
  fontSize: 13, fontWeight: 700, color: 'var(--tms-text)', borderBottom: '1px solid var(--tms-border)',
}

const subHead: React.CSSProperties = {
  display: 'block', background: 'var(--tms-bg)', padding: '6px 12px',
  fontSize: 11, fontWeight: 600, color: 'var(--tms-text-2)', borderBottom: '1px solid var(--tms-border)',
}

const driverHead: React.CSSProperties = {
  display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, margin: 0, background: 'var(--tms-card)',
  padding: '7px 10px 3px', fontSize: 13, fontWeight: 700, color: 'var(--tms-text)', borderTop: '1px solid var(--tms-border)',
}

const sectionHead: React.CSSProperties = {
  position: 'sticky', top: 0, zIndex: 1, display: 'block', background: 'var(--tms-bg)', padding: '8px 12px',
  fontSize: 12, fontWeight: 600, color: 'var(--tms-text-2)', borderBottom: '1px solid var(--tms-border)',
}

function AgendaRow({ entry, order, nameOf }: { entry: DriverEntry; order?: number; nameOf: (id: string | null | undefined) => string }) {
  const { load: l, role, handoffTo, handoffFrom } = entry
  const pu = role === 'delivery' ? (handoffFrom ? `from ${nameOf(handoffFrom)}` : 'Yard') : apptTimeLabel(l.pickupAppt, l.pickupApptType, l.pickupApptEnd)
  const de = role === 'pickup' ? (handoffTo ? `to ${nameOf(handoffTo)}` : 'Yard') : apptTimeLabel(l.deliveryAppt, l.deliveryApptType, l.deliveryApptEnd)
  const status = loadStatusText(l)
  return (
    <button
      type="button"
      onClick={() => useAppStore.getState().setSelectedLoad(l.id, 'view')}
      data-testid="calendar-list-card"
      style={{
        display: 'flex', alignItems: 'flex-start', gap: 8, width: '100%', minHeight: 44, textAlign: 'left',
        background: 'var(--tms-card)', border: 'none', borderBottom: '1px solid var(--tms-border)', padding: '5px 10px', cursor: 'pointer',
        overflowWrap: 'anywhere',
      }}
    >
      {order != null && <span data-testid="calendar-list-order" style={orderDot}>{order}</span>}
      <span style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1, minWidth: 0 }}>
        <span style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 8, fontSize: 12, color: 'var(--tms-text)', fontVariantNumeric: 'tabular-nums' }}>
          <span><span style={{ fontWeight: 600, color: 'var(--tms-badge-blue)' }}>PU</span> {pu}</span>
          <span><span style={{ fontWeight: 600, color: 'var(--tms-badge-purple)' }}>DE</span> {de}</span>
          <span style={{ fontWeight: 700 }}>{l.aljexId || l.tmsId || 'No PRO'}</span>
          {status && <span style={{ marginLeft: 'auto', fontSize: 10, fontWeight: 600, color: 'var(--tms-text-2)' }}>{status}</span>}
        </span>
        <span style={{ fontSize: 11.5, lineHeight: 1.35, color: 'var(--tms-text-2)' }}>
          {l.originCity || l.originName || '—'} → {l.destinationCity || l.destinationName || '—'}
          {l.customer && <span style={{ color: 'var(--tms-muted)' }}> · {l.customer}</span>}
        </span>
      </span>
    </button>
  )
}

const orderDot: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, width: 18, height: 18, marginTop: 1,
  borderRadius: 9, border: '1px solid var(--tms-border)', background: 'var(--tms-bg)', fontSize: 11, fontWeight: 700, color: 'var(--tms-text)',
}
