import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ChevronDown, ChevronUp, Pencil } from 'lucide-react'
import { useLoads } from '@/hooks/useLoads'
import { assignDriver } from './assignDriver'
import type { DriverAvailability } from '@/lib/apiClient'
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
export function MobileLoadAgenda({ loads, drivers, days, skipEmptyDays = false, availabilities = [] }: {
  loads: Load[]; drivers: Driver[]; days: readonly Date[]; skipEmptyDays?: boolean; availabilities?: readonly DriverAvailability[]
}) {
  const [showUnscheduled, setShowUnscheduled] = useState(false)
  const [editing, setEditing] = useState(false)
  const { updateLoad } = useLoads()
  const driverById = useMemo(() => new Map(drivers.map((d) => [d.id, d])), [drivers])
  const groups = useMemo(() => days.map((d) => {
    const dayStr = chicagoDateStr(d.toISOString()) ?? ''
    return { dayStr, label: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }), sections: splitIntoSections(splitHandoffs(agendaForDay(loads, dayStr)), drivers) }
  }), [loads, days, drivers])
  const unscheduled = useMemo(() => agendaUnscheduled(loads), [loads])
  const shown = skipEmptyDays ? groups.filter((g) => g.sections.length > 0) : groups
  const oneDay = days.length === 1

  const nameOf = (id: string | null | undefined) => (id ? (driverById.get(id)?.name ?? 'Driver') : 'Unassigned')
  const activeDrivers = useMemo(() => drivers.filter((d) => d.active), [drivers])
  const row = (e: DriverEntry, order?: number, block?: DriverEntry[], dayStr?: string) => (
    <AgendaRow
      key={e.key} entry={e} order={order} nameOf={nameOf}
      edit={editing ? { drivers: activeDrivers, availabilities, updateLoad, block, dayStr } : undefined}
    />
  )

  return (
    <div style={{ height: '100%', overflowY: 'auto' }} data-testid="calendar-list">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 10px', borderBottom: '1px solid var(--tms-border)', background: 'var(--tms-card)' }}>
        <span style={{ fontSize: 11.5, color: 'var(--tms-muted)' }}>{editing ? 'Pick a driver or move a load up or down.' : 'Tap a load to open it.'}</span>
        <button
          type="button" data-testid="calendar-list-edit-toggle" aria-pressed={editing} onClick={() => setEditing((v) => !v)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 36, padding: '0 12px', borderRadius: 8, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
            border: '1px solid var(--tms-border)', background: editing ? 'var(--tms-primary)' : 'var(--tms-bg)', color: editing ? 'var(--tms-on-primary)' : 'var(--tms-text-2)' }}
        >
          <Pencil size={14} /> {editing ? 'Done' : 'Edit'}
        </button>
      </div>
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
                ? s.entries.map((e) => row(e, undefined, undefined, g.dayStr))
                : groupByDriver(s.entries).map((block) => {
                  const color = getColor(driverById.get(block.driverId)?.colorKey).dot
                  return (
                    <section key={block.driverId} data-testid="calendar-list-driver" aria-label={nameOf(block.driverId)} style={{ borderLeft: `4px solid ${color}` }}>
                      <h3 style={driverHead}>
                        <span>{nameOf(block.driverId)}</span>
                        <span style={{ fontWeight: 500, color: 'var(--tms-muted)' }}>{block.entries.length} load{block.entries.length === 1 ? '' : 's'}</span>
                      </h3>
                      {block.entries.map((e, i) => row(e, i + 1, block.entries, g.dayStr))}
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

interface RowEdit {
  drivers: Driver[]
  availabilities: readonly DriverAvailability[]
  updateLoad: (id: string, patch: Partial<Load>) => Promise<unknown> | unknown
  /** The driver's loads this day, in the order shown; the up/down buttons renumber them. */
  block?: DriverEntry[]
  dayStr?: string
}

function AgendaRow({ entry, order, nameOf, edit }: { entry: DriverEntry; order?: number; nameOf: (id: string | null | undefined) => string; edit?: RowEdit }) {
  const { load: l, role, handoffTo, handoffFrom } = entry
  const pu = role === 'delivery' ? (handoffFrom ? `from ${nameOf(handoffFrom)}` : 'Yard') : apptTimeLabel(l.pickupAppt, l.pickupApptType, l.pickupApptEnd)
  const de = role === 'pickup' ? (handoffTo ? `to ${nameOf(handoffTo)}` : 'Yard') : apptTimeLabel(l.deliveryAppt, l.deliveryApptType, l.deliveryApptEnd)
  const status = loadStatusText(l)
  // A shipment can carry several pickup numbers in one field (comma separated); show each.
  const pickupRefs = (l.pickupNumber ?? '').split(/[,;\n]/).map((x) => x.trim()).filter((x) => x && x !== l.aljexId)
  const card = (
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
        {(l.tmsId || pickupRefs.length > 0) && (
          <span data-testid="calendar-list-refs" style={{ display: 'flex', flexWrap: 'wrap', columnGap: 10, fontSize: 11.5, color: 'var(--tms-text-2)', fontVariantNumeric: 'tabular-nums' }}>
            {l.tmsId && l.tmsId !== l.aljexId && (
              <span data-testid="calendar-list-tms-ref"><span style={{ fontWeight: 600, color: 'var(--tms-badge-purple)' }}>TMS</span> {l.tmsId}</span>
            )}
            {pickupRefs.length > 0 && (
              <span data-testid="calendar-list-pu-ref"><span style={{ fontWeight: 600, color: 'var(--tms-badge-blue)' }}>PU#</span> {pickupRefs.join(' · ')}</span>
            )}
          </span>
        )}
      </span>
    </button>
  )
  if (!edit) return card
  return (
    <div>
      {card}
      <RowEditor entry={entry} edit={edit} />
    </div>
  )
}

/** The phone's edit strip under a load: who drives it, and where it sits in that driver's day. */
function RowEditor({ entry, edit }: { entry: DriverEntry; edit: RowEdit }) {
  const { load, role } = entry
  const [busy, setBusy] = useState(false)
  const current = (role === 'delivery' ? load.deliveryDriverId : load.pickupDriverId) ?? ''
  const block = edit.block
  const at = block ? block.findIndex((b) => b.key === entry.key) : -1
  const pick = async (driverId: string) => {
    setBusy(true)
    const ok = await assignDriver({ load, role, day: edit.dayStr, driverId: driverId || null, drivers: edit.drivers, timeOff: edit.availabilities, updateLoad: edit.updateLoad })
    setBusy(false)
    if (ok) toast.success(driverId ? `Assigned to ${edit.drivers.find((d) => d.id === driverId)?.name ?? 'driver'}` : 'Unassigned')
  }
  const move = async (delta: -1 | 1) => {
    if (!block || at < 0) return
    const to = at + delta
    if (to < 0 || to >= block.length) return
    const next = [...block]
    ;[next[at], next[to]] = [next[to], next[at]]
    setBusy(true)
    try {
      // The Day board orders a driver's loads by slot number, so renumber the whole run 1..n.
      await Promise.all(next.map((b, i) => (b.load.daySlot === i + 1 ? null : edit.updateLoad(b.load.id, { daySlot: i + 1 }))))
    } catch { /* the store already told the user what was refused */ } finally { setBusy(false) }
  }
  const arrow: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 44, minHeight: 44, borderRadius: 8, border: '1px solid var(--tms-border)', background: 'var(--tms-bg)', color: 'var(--tms-text)', cursor: 'pointer' }
  return (
    <div data-testid="calendar-list-edit" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px 8px', background: 'var(--tms-bg)', borderBottom: '1px solid var(--tms-border)' }}>
      <select
        aria-label="Driver" data-testid="calendar-list-driver-select" value={current} disabled={busy} onChange={(e) => { void pick(e.target.value) }}
        style={{ flex: 1, minWidth: 0, minHeight: 44, padding: '0 8px', borderRadius: 8, border: '1px solid var(--tms-border)', background: 'var(--tms-card)', color: 'var(--tms-text)', fontSize: 16 }}
      >
        <option value="">Unassigned</option>
        {edit.drivers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
      </select>
      {block && block.length > 1 && (
        <>
          <button type="button" aria-label="Move up" data-testid="calendar-list-move-up" disabled={busy || at <= 0} onClick={() => { void move(-1) }} style={{ ...arrow, opacity: at <= 0 ? 0.4 : 1 }}><ChevronUp size={18} /></button>
          <button type="button" aria-label="Move down" data-testid="calendar-list-move-down" disabled={busy || at < 0 || at >= block.length - 1} onClick={() => { void move(1) }} style={{ ...arrow, opacity: at >= block.length - 1 ? 0.4 : 1 }}><ChevronDown size={18} /></button>
        </>
      )}
    </div>
  )
}

const orderDot: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, width: 18, height: 18, marginTop: 1,
  borderRadius: 9, border: '1px solid var(--tms-border)', background: 'var(--tms-bg)', fontSize: 11, fontWeight: 700, color: 'var(--tms-text)',
}
