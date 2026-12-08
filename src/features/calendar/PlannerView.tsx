/**
 * PlannerView — dense spreadsheet-style weekly view
 *
 * Multi-day loads appear on BOTH their pickup and delivery day:
 *   Pickup day  : PU Appt = real time,  DE Appt = "Yard",  Route = Origin → Yard
 *   Delivery day: PU Appt = "Yard",     DE Appt = real time, Route = Yard → Destination
 *
 * Editable per row:
 *   • Color  — dot → palette popover → saves load.colorKey to DB
 *   • Slot   — badge → 1-5 picker   → saves load.daySlot to DB
 *   • Driver — driver cell → search → saves load.pickupDriverId to DB
 *   • Order  — drag handle → reorders within day (session state)
 */

import { useInRouterContext, useNavigate } from 'react-router-dom'
import { splitIntoSections } from './fleetSections'
import { tapOpensShipment } from './tapOpensShipment'
import { useState, useRef, useCallback, useMemo, useEffect } from 'react'
import { toast } from 'sonner'
import { offDaysOf, offConflictText } from '@/lib/daysOff'
import { TimeOffProvider, useTimeOff } from './TimeOffContext'
import { paperworkShortLabel, paperworkStatusLine } from '@/lib/paperworkLocation'
import { GripVertical, X, Plus, Pencil, CheckCircle, Circle, AlertCircle } from 'lucide-react'
import { addDays, formatDayHeader, formatApptTime, formatDateShort, needLabel, apptHasTime, PENDING_LABEL } from '@/lib/date'
import { getColor, LOAD_HIGHLIGHT_PALETTE, getHighlightHex } from '@/lib/driverColors'
import { useAppStore } from '@/store/useAppStore'
import { useLoads } from '@/hooks/useLoads'
import { updateStop, getStops } from '@/lib/stops'
import { ApptEditPopover } from '@/components/ApptEditPopover'
import { computeMoveDates, computeStopMove, type MoveRole } from '@/lib/calendarMoves'
import { compareByOrder, persistDragOrder, groupRowsByDriver } from '@/lib/calendarOrder'
import { loadStatusText } from './loadStatusText'
import { cn } from '@/lib/utils'
import type { Load, Driver, ColorKey, Stop } from '@/types'
import type { DriverAvailability } from '@/lib/apiClient'
import { apptWorkflowStatus, endStatus, statusLabel, STATUS_META, STATUS_TONE_COLORS, canSetChangeNeeded, type EffectiveApptStatus } from '@/lib/apptStatus'
import { requiresApptProofs } from '@/lib/apptQueue'
import { isLoadCanceled, isLoadVoided } from '@/lib/shipmentVoid'
import { PodMark } from './CalendarPaperwork'
import { AccessorialFlags } from '@/features/shipments/components/AccessorialFlags'
import { refreshCalendarFlags } from './useLoadReviewMarks'

// ── Column widths ─────────────────────────────────────────────────────────────
const COL = { color: 20, aljex: 60, pod: 40, shipStatus: 92, tms: 80, pu: 72, trailer: 70, paperwork: 96, puAppt: 130, deAppt: 130, status: 100, route: 260, driver: 160, notes: 200, rate: 68, locations: 220, flags: 128 } as const
const ROW_H = 28
const DRAG_HANDLE_W = 16

function StatusHandoff({ load, stop, kind, status }: {
  load: Load
  stop?: Stop
  kind: 'pickup' | 'delivery'
  status: EffectiveApptStatus | null
}) {
  const actor = useAppStore((s) => s.currentUserEmail)
  const [mode, setMode] = useState<'menu' | 'handoff' | null>(null)

  useEffect(() => {
    if (mode !== 'menu') return
    const close = () => setMode(null)
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [mode])

  if (!status) {
    return (
      <div className="shrink-0 flex items-center px-1 text-[11px] text-[color:var(--tms-disabled)]" style={{ width: COL.status }}>
        —
      </div>
    )
  }

  const tone = STATUS_TONE_COLORS[STATUS_META[status].tone]
  const label = statusLabel(status, kind)
  const canAct = canSetChangeNeeded(actor) && requiresApptProofs(load)
  const isNeedBook = status === 'need_book'
  const isTimedHandoff = kind === 'delivery' && (status === 'requested' || status === 'confirmed' || status === 'change_needed')
  const clickable = canAct && (isNeedBook || isTimedHandoff)
  const targetStop = stop ?? (kind === 'pickup'
    ? getStops(load).find((s) => s.type === 'pickup')
    : [...getStops(load)].reverse().find((s) => s.type === 'delivery'))
  const apptField = kind === 'pickup' ? 'pickupAppt' : 'deliveryAppt'
  const typeField = kind === 'pickup' ? 'pickupApptType' : 'deliveryApptType'

  const openHandoff = (e: React.MouseEvent) => {
    e.stopPropagation()
    setMode('handoff')
  }
  const openMenu = (e: React.MouseEvent) => {
    e.stopPropagation()
    setMode('menu')
  }

  return (
    <div className="relative shrink-0 flex items-center px-1" style={{ width: COL.status }}>
      <span
        className={cn(
          'text-[9px] font-bold rounded px-1 py-0.5 truncate',
          clickable && 'cursor-pointer hover:ring-1 hover:ring-offset-1 hover:ring-ring',
        )}
        style={{ background: tone.bg, color: tone.fg }}
        title={clickable ? (isNeedBook ? 'Click to set the time and send to Dennis' : 'Send to Dennis') : 'Same status as the Appts page'}
        onClick={clickable ? (isNeedBook ? openHandoff : openMenu) : undefined}
      >
        {label}
      </span>

      {mode === 'menu' && targetStop && (
        <div
          className="absolute z-50 top-full left-0 mt-1 rounded-lg border border-border bg-popover text-popover-foreground shadow-xl p-1"
          style={{ width: 140 }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            className="w-full text-left px-2 py-1 text-[11px] rounded hover:bg-accent font-medium"
            onClick={(e) => { e.stopPropagation(); setMode('handoff') }}
          >
            Send to Dennis
          </button>
        </div>
      )}

      {mode === 'handoff' && targetStop && (
        <ApptEditPopover
          load={load}
          stop={targetStop}
          apptField={apptField}
          typeField={typeField}
          intent="handoff"
          onClose={() => setMode(null)}
          className="absolute z-50 top-full left-0 mt-1"
        />
      )}
    </div>
  )
}

// ── Hex bg helper ─────────────────────────────────────────────────────────────
function hexBg(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  // eslint-disable-next-line no-restricted-syntax -- data colour (per-driver / highlight identity)
  return `rgba(${r},${g},${b},${alpha})`
}

// ── Day entry type ────────────────────────────────────────────────────────────
type Role = 'pickup' | 'delivery' | 'same-day'

interface DayEntry {
  load: Load
  role: Role
  /** Stable key for ordering/dragging: `${loadId}:${role}` (legacy) or `${loadId}:${stopId}` (multi-stop) */
  key:  string
  /** Present in multi-stop render mode: this row represents ONE stop, not a pickup/delivery half. */
  stop?: Stop
  /** The colour of the first load in this driver's stack for the day; every row in the stack wears it. */
  groupColorKey?: ColorKey | null
  /** A driver's only load of the day with no slot set reads as slot 1 (Ryne 2026-12-09). Display only: nothing is saved. */
  defaultSlot?: number | null
}

// ── Chicago date string ───────────────────────────────────────────────────────
function chicagoDateStr(iso: string | null | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (isNaN(d.getTime())) return null
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d).replace(/(\d+)\/(\d+)\/(\d+)/, '$3-$1-$2')
}

// ── Appt cell (date + time stacked) ──────────────────────────────────────────
function ApptCell({ iso, type, apptEnd, colorCls, yard, city }: {
  iso?: string; type?: string; apptEnd?: string; colorCls: string; yard?: boolean; city?: string
}) {
  const w = COL.puAppt

  if (yard) {
    return (
      <div className="flex items-center px-1.5 gap-1 leading-tight text-muted-foreground" style={{ width: w }}>
        <span className="text-[11px] font-medium shrink-0">Yard</span>
        {city && <span className="text-[10px] italic truncate">{city}</span>}
      </div>
    )
  }

  if (!iso) return <div className="px-1.5 text-[11px] text-[color:var(--tms-disabled)]" style={{ width: w }}>—</div>

  // An exact appt with no time is 'Pending' — treated as special so it renders as a
  // label rather than a misleading 12:00 AM.
  const noTime = type !== 'fcfs' && type !== 'tbd' && type !== 'range' && !apptHasTime(iso)
  const isSpecial = type === 'fcfs' || type === 'tbd' || noTime
  // A load the Shipment page created carries no appt type at all; it reads as exact.
  const specialLabel = type === 'tbd' ? needLabel(iso) : noTime ? PENDING_LABEL : (type ?? 'exact').toUpperCase()
  return (
    <div className={`flex flex-col justify-center px-1.5 leading-tight ${colorCls}`} style={{ width: w }}>
      <span className="text-[10px] text-muted-foreground truncate">{formatDateShort(iso)}</span>
      <span className="text-[11px] font-medium truncate">
        {isSpecial ? specialLabel : formatApptTime(iso, type, apptEnd)}
      </span>
    </div>
  )
}

// ── Color picker popover ──────────────────────────────────────────────────────
function ColorPicker({
  loadId, load, stopId, current, onClose, extraIds,
}: {
  loadId: string; load?: Load; stopId?: string; current?: ColorKey | null; onClose: () => void
  extraIds?: string[]
}) {
  const { updateLoad } = useLoads()
  const pick = async (key: ColorKey | null) => {
    const extras = extraIds ?? []
    if (extras.length === 0 && load && stopId) {
      // Single card → set this stop's colour only, so each day/card highlights
      // independently. Writes through stops (source of truth).
      await updateLoad(loadId, { stops: updateStop(load, stopId, { colorKey: key }) })
    } else {
      // Bulk (multi-select) → colour the whole load(s) at the load level.
      await Promise.all([loadId, ...extras].map((id) => updateLoad(id, { colorKey: key })))
    }
    onClose()
  }
  const multiCount = (extraIds?.length ?? 0) + 1
  return (
    <div
      className="absolute z-50 top-full left-0 mt-1 rounded-xl border border-border bg-card shadow-xl flex flex-col gap-2"
      style={{ width: 196, padding: '10px 10px 8px' }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {multiCount > 1 && (
        <div className="text-[10px] font-semibold text-muted-foreground">Apply to {multiCount} loads</div>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          className="rounded-lg border-2 border-dashed border-input flex items-center justify-center hover:bg-muted transition-colors"
          style={{ width: 26, height: 26 }}
          title="Remove color"
          onClick={() => pick(null)}
        >
          <X className="size-3 text-muted-foreground" />
        </button>
        {LOAD_HIGHLIGHT_PALETTE.map(({ key, hex, label }) => (
          <button
            key={key}
            className={cn(
              'rounded-lg transition-transform hover:scale-110 hover:shadow-md',
              key === current && 'ring-2 ring-offset-1 ring-ring scale-110',
            )}
            data-user-color={hex}
            style={{ width: 26, height: 26, background: hex, border: '1px solid color-mix(in srgb, var(--tms-text) 8%, transparent)' }}
            title={label}
            onClick={() => pick(key)}
          />
        ))}
      </div>
    </div>
  )
}

// ── Driver picker popover ─────────────────────────────────────────────────────
function DriverPicker({ loadId, load, stop, role, currentId, field, drivers, onClose, day }: {
  /** The day this row sits on. */
  day?: string | null
  loadId: string; load?: Load; stop?: Stop; role?: 'pickup' | 'delivery' | 'same-day'
  currentId: string | null; field: 'pickupDriverId' | 'deliveryDriverId'; drivers: Driver[]; onClose: () => void
}) {
  const { updateLoad } = useLoads()
  const timeOff = useTimeOff()
  const [query, setQuery]   = useState('')
  const [saving, setSaving] = useState(false)
  const filtered = drivers.filter((d) => d.active && d.name.toLowerCase().includes(query.toLowerCase()))

  const pick = useCallback(async (driverId: string | null) => {
    // Approved time off: refuse, and say why. The days that count are those of the stops this pick would put them on.
    if (driverId) {
      const stops = load ? getStops(load) : []
      const touched = stop ? [stop] : role === 'delivery' ? stops.slice(-1) : role === 'same-day' ? stops : stops.filter((s) => s.type === 'pickup').slice(0, 1)
      const days = [...touched.map((s) => chicagoDateStr(s.appt)), day].filter((d): d is string => !!d)
      const off = offDaysOf(timeOff, driverId, days)
      if (off.length > 0) {
        toast.error(offConflictText(drivers.find((d) => d.id === driverId)?.name ?? 'This driver', off))
        return
      }
    }
    setSaving(true)
    try {
      // Always write through the stops array (the source of truth). Writing only the
      // legacy pickupDriverId/deliveryDriverId mirror is ignored by getStops and gets
      // reverted on the next stops write — which is why inline assignments didn't stick.
      if (stop && load) {
        await updateLoad(loadId, { stops: updateStop(load, stop.id, { driverId }) })
      } else if (load) {
        const stops = getStops(load)
        const targetIds = new Set<string>()
        if (role === 'delivery') {
          const last = [...stops].reverse().find((s) => s.type === 'delivery') ?? stops[stops.length - 1]
          if (last) targetIds.add(last.id)
        } else if (role === 'same-day') {
          for (const s of stops) targetIds.add(s.id)   // single-driver load → all stops
        } else {
          // Assigning the PICKUP driver defaults the delivery driver to the same person,
          // unless the load is already split (a delivery has a different driver on purpose).
          const pickup = stops.find((s) => s.type === 'pickup') ?? stops[0]
          const prevPickupDriver = pickup?.driverId ?? null
          const split = stops.some((s) => s.type === 'delivery' && (s.driverId ?? null) !== null && (s.driverId ?? null) !== prevPickupDriver)
          if (pickup) targetIds.add(pickup.id)
          if (!split) for (const s of stops) targetIds.add(s.id)
        }
        await updateLoad(loadId, { stops: stops.map((s) => (targetIds.has(s.id) ? { ...s, driverId } : s)) })
      } else {
        await updateLoad(loadId, { [field]: driverId })
      }
    } catch { /* the store already told the user what was refused */ } finally { setSaving(false) }
    onClose()
  }, [updateLoad, loadId, load, stop, role, field, onClose, timeOff, day, drivers])

  return (
    <div
      className="absolute z-50 top-full left-0 mt-1 w-52 rounded-lg border border-border bg-card shadow-xl"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="p-2 border-b border-border">
        <input
          autoFocus
          type="text"
          placeholder="Search driver…"
          className="w-full h-7 px-2 text-[12px] rounded border border-border focus:outline-none focus:ring-1 focus:ring-[color:var(--tms-primary)]"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="max-h-48 overflow-y-auto py-1">
        <button
          className="flex w-full items-center gap-2 px-3 py-1.5 text-[11px] text-muted-foreground hover:bg-muted"
          onClick={() => pick(null)}
        >
          <X className="size-3" /> Unassigned
        </button>
        {filtered.map((d) => {
          const c = getColor(d.colorKey)
          const off = day ? offDaysOf(timeOff, d.id, [day]).length > 0 : false
          return (
            <button
              key={d.id}
              title={off ? 'Approved time off this day' : undefined}
              disabled={saving}
              className={cn('flex w-full items-center gap-2 px-3 py-1.5 text-[11px] text-foreground hover:bg-muted', d.id === currentId && 'font-semibold')}
              onClick={() => pick(d.id)}
            >
              <span className="size-2 rounded-full shrink-0" style={{ background: c.border }} />
              <span className={off ? 'line-through opacity-60' : undefined}>{d.name}</span>
              {off && <span className="ml-auto rounded px-1 text-[9px] font-bold" style={{ background: 'var(--tms-badge-red)', color: 'var(--tms-on-primary)' }}>OFF</span>}
            </button>
          )
        })}
        {filtered.length === 0 && <div className="px-3 py-2 text-[11px] text-muted-foreground">No drivers found</div>}
      </div>
    </div>
  )
}

// ── Editable text cell (TMS, PU#) ────────────────────────────────────────────
function EditableTextCell({ load, field, width }: {
  load: Load; field: 'tmsId' | 'pickupNumber'; width: number
}) {
  const { updateLoad } = useLoads()
  const [editing, setEditing] = useState(false)
  const [val, setVal]         = useState('')
  const current               = load[field]

  const commit = () => {
    const trimmed = val.trim()
    updateLoad(load.id, { [field]: trimmed || null }).catch(() => {})
    setEditing(false)
  }

  if (editing) {
    return (
      <div className="shrink-0 flex items-center px-1" style={{ width }}>
        <input
          autoFocus
          type="text"
          className="w-full h-5 px-1 text-[11px] rounded border border-[color:var(--tms-primary)] focus:outline-none"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false) }}
          onMouseDown={(e) => e.stopPropagation()}
        />
      </div>
    )
  }

  return (
    <div
      className={cn('group/cell shrink-0 flex items-center gap-0.5 px-1.5 cursor-pointer hover:bg-[color:var(--tms-overlay)] rounded text-muted-foreground')}
      style={{ width }}
      onClick={() => { setVal(current ?? ''); setEditing(true) }}
    >
      <span className="text-[11px] truncate flex-1">{current || '—'}</span>
      <Pencil className="size-2 text-[color:var(--tms-disabled)] opacity-0 group-hover/cell:opacity-100 shrink-0" />
    </div>
  )
}

// ── Appt edit popover ─────────────────────────────────────────────────────────
// ── Notes cell (inline edit) ──────────────────────────────────────────────────
function NotesCell({ load }: { load: Load }) {
  const { updateLoad } = useLoads()
  const [editing, setEditing] = useState(false)
  const [val, setVal]         = useState('')

  const commit = () => {
    updateLoad(load.id, { notes: val.trim() || null }).catch(() => {})
    setEditing(false)
  }

  if (editing) {
    return (
      <div className="shrink-0 flex items-center px-1" style={{ width: COL.notes }}>
        <input
          autoFocus
          type="text"
          className="w-full h-5 px-1 text-[11px] rounded border border-[color:var(--tms-primary)] focus:outline-none"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false) }}
          onMouseDown={(e) => e.stopPropagation()}
        />
      </div>
    )
  }

  return (
    <div
      className="group/notes shrink-0 flex items-center gap-0.5 px-1.5 cursor-pointer hover:bg-[color:var(--tms-overlay)] rounded"
      style={{ width: COL.notes }}
      onClick={() => { setVal(load.notes ?? ''); setEditing(true) }}
    >
      <span className="text-[11px] text-muted-foreground truncate flex-1 italic">{load.notes || ''}</span>
      <Pencil className="size-2 text-[color:var(--tms-disabled)] opacity-0 group-hover/notes:opacity-100 shrink-0" />
    </div>
  )
}

// ── Rate cell (inline edit) ───────────────────────────────────────────────────
function RateCell({ load }: { load: Load }) {
  const { updateLoad } = useLoads()
  const [editing, setEditing] = useState(false)
  const [val, setVal] = useState('')

  const display = load.rate != null
    ? `$${(load.rate / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
    : '—'

  const commit = () => {
    const dollars = parseFloat(val.replace(/[^0-9.]/g, ''))
    if (!isNaN(dollars) && dollars >= 0) updateLoad(load.id, { rate: Math.round(dollars * 100) }).catch(() => {})
    else if (val.trim() === '') updateLoad(load.id, { rate: null }).catch(() => {})
    setEditing(false)
  }

  if (editing) {
    return (
      <div className="shrink-0 flex items-center px-1" style={{ width: COL.rate }}>
        <input
          autoFocus
          type="text"
          className="w-full h-5 px-1 text-[11px] rounded border border-[color:var(--tms-primary)] focus:outline-none"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false) }}
          onMouseDown={(e) => e.stopPropagation()}
        />
      </div>
    )
  }

  return (
    <div
      className="shrink-0 flex items-center px-1.5 text-[11px] cursor-pointer hover:bg-[color:var(--tms-overlay)] rounded truncate"
      style={{ width: COL.rate, color: load.rate ? 'var(--tms-badge-green)' : 'var(--tms-badge-blue)' }}
      onClick={() => { setVal(load.rate != null ? String(load.rate / 100) : ''); setEditing(true) }}
    >
      {load.rate != null ? display : <span className="underline underline-offset-2">Add Rate</span>}
    </div>
  )
}

// ── Editable slot badge ───────────────────────────────────────────────────────
function EditableSlotBadge({ load, hex, readOnly, defaultSlot }: { load: Load; hex: string; readOnly?: boolean; defaultSlot?: number | null }) {
  const { updateLoad } = useLoads()
  const [editing, setEditing] = useState(false)
  const [val, setVal]         = useState('')

  const commit = () => {
    const n = parseInt(val, 10)
    if (!isNaN(n) && n > 0) updateLoad(load.id, { daySlot: n }).catch(() => {})
    else if (val.trim() === '') updateLoad(load.id, { daySlot: null })
    setEditing(false)
  }

  const display = load.daySlot != null ? String(load.daySlot) : defaultSlot != null ? String(defaultSlot) : '–'

  if (editing && !readOnly) {
    return (
      <input
        autoFocus
        type="text"
        inputMode="numeric"
        className="text-[9px] font-black rounded-full text-center leading-none shrink-0 border border-[color:var(--tms-primary)] focus:outline-none"
        style={{ background: hex, color: 'var(--tms-text)', width: 18, height: 18, padding: 0 }}
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false) }}
        onMouseDown={(e) => e.stopPropagation()}
      />
    )
  }

  return (
    <span
      className="text-[9px] font-black rounded-full flex items-center justify-center leading-none shrink-0"
      style={{ background: hex, color: 'var(--tms-text)', minWidth: 14, minHeight: 14, padding: '0 2px', cursor: readOnly ? 'default' : 'pointer' }}
      onClick={readOnly ? undefined : (e) => { e.stopPropagation(); setVal(load.daySlot != null ? String(load.daySlot) : ''); setEditing(true) }}
      title={readOnly ? undefined : 'Click to set slot number'}
    >
      {display}
    </span>
  )
}

// ── Planner row ───────────────────────────────────────────────────────────────
interface PlannerRowProps {
  entry:       DayEntry
  /** The calendar day the row sits on; absent for the Unscheduled strip. */
  day?:        string | null
  drivers:     Driver[]
  dragging:    boolean
  dragOver:    boolean
  selected:    boolean
  onDragStart: (key: string) => void
  onDragEnter: (key: string) => void
  onDragEnd:   () => void
  onSelect:    (loadId: string, e: React.MouseEvent) => void
  selectedIds: string[]
}

function PlannerRow({ entry, day, drivers, dragging, dragOver, selected, onDragStart, onDragEnter, onDragEnd, onSelect, selectedIds }: PlannerRowProps) {
  const { load, role, stop } = entry
  const stopMode = !!stop
  const [showColor,   setShowColor]   = useState(false)
  const [showDriver,  setShowDriver]  = useState(false)
  const [editingAppt, setEditingAppt] = useState<'pu' | 'de' | null>(null)
  const timeOffRows = useTimeOff()

  const driverField   = role === 'delivery' ? 'deliveryDriverId' : 'pickupDriverId'
  // In multi-stop mode the row is ONE stop → its own driver. Legacy mode keeps the role→field mapping.
  const relevantDriverId = stopMode ? stop!.driverId : (load[driverField] as string | null)

  // Per-card highlight: this row's stop colour (independent per day/card) falling back to
  // the load colour. In legacy mode resolve the role's stop (delivery → last, else first).
  const colorStop = stopMode
    ? stop
    : (role === 'delivery'
        ? [...getStops(load)].reverse().find((s) => s.type === 'delivery')
        : getStops(load).find((s) => s.type === 'pickup'))
  // A row in a driver's stack wears the stack's colour (its first load's); the first row and a row on its own wear their own.
  const cardColorKey = entry.groupColorKey ?? colorStop?.colorKey ?? load.colorKey
  const highlightHex = getHighlightHex(cardColorKey)
  const relevantDriver   = drivers.find((d) => d.id === relevantDriverId)
  // Flag a load that is on a day its driver is off (time off added after it was assigned).
  const driverOffToday = !!(relevantDriverId && day && offDaysOf(timeOffRows, relevantDriverId, [day]).length > 0)
  const driverName       = relevantDriver?.name ?? '—'
  const isDeliveryDay = role === 'delivery'
  const isFinalDest   = role !== 'pickup'  // delivery or same-day — load ends here
  const isNeed = stopMode
    ? stop!.apptType === 'tbd'
    : (load.pickupApptType === 'tbd' || load.deliveryApptType === 'tbd')

  // Per-column appt values. In multi-stop mode each row shows only THIS stop's appt
  // in the matching column (the other column renders an em dash, no Yard half-leg).
  const puIso  = stopMode ? (role === 'pickup'   ? stop!.appt     : undefined) : load.pickupAppt
  const puType = stopMode ? (role === 'pickup'   ? stop!.apptType : undefined) : load.pickupApptType
  const puEnd  = stopMode ? (role === 'pickup'   ? stop!.apptEnd  : undefined) : load.pickupApptEnd
  const puYard = stopMode ? false : isDeliveryDay
  const deIso  = stopMode ? (role === 'delivery' ? stop!.appt     : undefined) : load.deliveryAppt
  const deType = stopMode ? (role === 'delivery' ? stop!.apptType : undefined) : load.deliveryApptType
  const deEnd  = stopMode ? (role === 'delivery' ? stop!.apptEnd  : undefined) : load.deliveryApptEnd
  const deYard = stopMode ? false : (role === 'pickup')

  // Route text
  const route = (() => {
    if (stopMode)            return stop!.city || stop!.name || '—'
    if (role === 'pickup')   return [load.originCity, 'Yard'].filter(Boolean).join(' → ') || '—'
    if (role === 'delivery') return ['Yard', load.destinationCity].filter(Boolean).join(' → ') || '—'
    return [load.originCity, load.destinationCity].filter(Boolean).join(' → ') || '—'
  })()

  // Only close if focus left the container entirely (not moved to a child element)
  const closeOnBlur = (fn: () => void) => (e: React.FocusEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) setTimeout(fn, 150)
  }

  return (
    <div
      className={cn(
        'group flex items-center border-b border-border transition-colors',
        dragging && 'opacity-40',
        dragOver && 'ring-1 ring-inset ring-[color:var(--tms-badge-blue)]',
        selected && 'ring-1 ring-inset ring-[color:var(--tms-badge-purple)]',
      )}
      style={{
        // minHeight, not height: the appt cells stack date + time + status chip, and a
        // clipped row was unreadable. Rows now grow to whatever their content needs.
        minHeight: ROW_H,
        background: load.readyToInvoice
          ? (dragOver ? 'color-mix(in srgb, var(--tms-badge-green) 22%, var(--tms-card))' : 'var(--tms-badge-green-tint)')
          : dragOver    ? (highlightHex ? hexBg(highlightHex, 0.30) : 'color-mix(in srgb, var(--tms-muted) 30%, transparent)')
          : selected    ? (highlightHex ? hexBg(highlightHex, 0.28) : 'color-mix(in srgb, var(--tms-badge-purple) 28%, transparent)')
          : highlightHex
            ? hexBg(highlightHex, 0.28)
            : undefined,
        borderLeft: load.readyToInvoice
          ? '3px solid var(--tms-badge-green)'
          : highlightHex
            ? `3px solid ${highlightHex}`
            : '3px solid var(--tms-border)',
        borderRight: isNeed ? '3px solid var(--tms-badge-red)' : undefined,
      }}
      draggable
      onDragStart={() => onDragStart(entry.key)}
      onDragEnter={() => onDragEnter(entry.key)}
      onDragEnd={onDragEnd}
      onDragOver={(e) => e.preventDefault()}
      onClick={(e) => {
        if (e.shiftKey || e.ctrlKey || e.metaKey) { onSelect(load.id, e); return }
        // On a phone or tablet the PRO # column is usually scrolled out of sight, so a tap on the row itself opens the shipment.
        if (tapOpensShipment(e.target)) useAppStore.getState().setSelectedLoad(load.id, 'view')
      }}
    >

      {/* Drag handle — first column */}
      <div className="flex items-center justify-center shrink-0 opacity-0 group-hover:opacity-40 cursor-grab active:cursor-grabbing" style={{ width: DRAG_HANDLE_W }}>
        <GripVertical className="size-3 text-muted-foreground" />
      </div>

      {/* Color swatch — always editable */}
      <div
        className="relative flex items-center justify-center shrink-0"
        style={{ width: COL.color }}
        tabIndex={0}
        onClick={(e) => { if (!e.shiftKey && !e.ctrlKey && !e.metaKey) setShowColor((v) => !v) }}
        onBlur={(e) => closeOnBlur(() => setShowColor(false))(e)}
      >
        <span
          className="size-3 rounded transition-all cursor-pointer hover:ring-2 hover:ring-offset-1 hover:ring-ring"
          data-user-color={highlightHex ?? undefined}
          style={{ background: highlightHex ?? 'var(--tms-border)', border: '1px solid color-mix(in srgb, var(--tms-text) 10%, transparent)' }}
        />
        {showColor && (
          <ColorPicker
            loadId={load.id}
            load={load}
            stopId={colorStop?.id}
            current={cardColorKey}
            onClose={() => setShowColor(false)}
            extraIds={selectedIds.filter((id) => id !== load.id)}
          />
        )}
      </div>

      {/* Pro # — opens the load's full detail, PODs included, same as the loads page. */}
      <Cell width={COL.aljex} bold onClick={() => useAppStore.getState().setSelectedLoad(load.id, 'view')}>
        {load.hot && <span title="Hot load">🔥 </span>}{load.aljexId || '—'}
      </Cell>

      {/* POD — on the delivery row only; a pickup has nothing to sign for yet. */}
      <div className="shrink-0 flex items-center justify-center" style={{ width: COL.pod }}>
        {isFinalDest && <PodMark load={load} />}
      </div>

      {/* The shipment's current status, in the board's words. */}
      <div className="shrink-0 flex items-center px-1.5 truncate" data-testid="planner-ship-status" style={{ width: COL.shipStatus, fontSize: 11.5, fontWeight: 600, color: 'var(--tms-text)' }} title={`Shipment status: ${loadStatusText(load) || 'not set'}`}>
        {loadStatusText(load) || <span style={{ color: 'var(--tms-muted)', fontWeight: 400 }}>—</span>}
      </div>

      {/* Waiting for detention / waiting for TONU: the same flags the Shipments board sets. Only a load with a shipment can carry one. */}
      <div className="shrink-0 flex items-center px-1.5" style={{ width: COL.flags }}>
        {load.shipmentId && (
          <AccessorialFlags
            target={{
              id: load.shipmentId,
              number: load.aljexId,
              detentionFlag: load.detentionFlag,
              tonuFlag: load.tonuFlag,
              toVoidFlag: load.toVoidFlag,
              pickupName: load.originName,
              consigneeName: load.destinationName,
              originCity: load.originCity,
              destinationCity: load.destinationCity,
              defaultStop: role === 'delivery' ? 'delivery' : 'pickup',
            }}
            onChanged={refreshCalendarFlags}
          />
        )}
      </div>

      {/* TMS + PU# — editable inline */}
      <EditableTextCell load={load} field="tmsId"        width={COL.tms} />
      <EditableTextCell load={load} field="pickupNumber" width={COL.pu} />

      {/* Trailer — named by the driver as they leave the pickup; rides with the load to delivery. */}
      <div className="shrink-0 flex items-center px-1.5 font-mono tabular-nums" style={{ width: COL.trailer, fontSize: 12, color: load.trailerNumber ? 'var(--tms-text)' : 'var(--tms-muted)' }} title={load.trailerNumber ? `Trailer ${load.trailerNumber}` : 'No trailer yet'}>
        {load.trailerNumber || '—'}
      </div>

      {/* Where the pickup's paperwork went (filed by the driver at clock-out), and whether the next driver has it. */}
      {(() => {
        const short = paperworkShortLabel(load.paperworkLocation)
        const missing = short === 'Missing'
        return (
          <div className="shrink-0 flex items-center px-1.5 truncate" style={{ width: COL.paperwork, fontSize: 11.5, color: missing ? 'var(--tms-badge-red)' : short ? 'var(--tms-text)' : 'var(--tms-muted)', fontWeight: missing ? 700 : 500 }} title={paperworkStatusLine(load.paperworkLocation) ?? 'Paperwork location not filed yet'}>
            {short ?? '—'}
          </div>
        )
      })()}

      {/* PU / DE location names — single stop name in multi-stop mode */}
      <div className="shrink-0 flex flex-col justify-center px-1.5 leading-tight" style={{ width: COL.locations }}>
        {stopMode ? (
          stop!.name && <span className="text-[10px] text-muted-foreground truncate" title={stop!.name}>{stop!.name}</span>
        ) : (
          <>
            {load.originName && (
              <span className="text-[10px] text-muted-foreground truncate" title={load.originName}>{load.originName}</span>
            )}
            {load.destinationName && (
              <span className="text-[10px] text-muted-foreground truncate" title={load.destinationName}>{load.destinationName}</span>
            )}
          </>
        )}
      </div>

      {/* Route — bold when this is the final destination day */}
      <Cell width={COL.route} bold={isFinalDest} className={isFinalDest ? 'text-foreground' : 'text-muted-foreground'}>{route}</Cell>

      {/* PU Appt */}
      <div className="relative group/appt shrink-0">
        <ApptCell
          iso={puIso}
          type={puType}
          apptEnd={puEnd}
          colorCls="text-[color:var(--tms-primary-ink)]"
          yard={puYard}
          city={puYard ? load.destinationCity : undefined}
        />
        {(!stopMode || role === 'pickup') && (
          <button
            type="button"
            aria-label="Edit pickup date and time"
            data-testid="edit-pu-appt"
            title="Edit date and time"
            className="absolute inset-0 w-full cursor-pointer rounded hover:bg-[color:var(--tms-overlay)] text-muted-foreground"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); setEditingAppt('pu') }}
          >
            <Pencil className="size-2.5 absolute top-0.5 right-0.5 opacity-60 group-hover/appt:opacity-100" />
          </button>
        )}
        {editingAppt === 'pu' && (
          <ApptEditPopover load={load} stop={stop} apptField="pickupAppt" typeField="pickupApptType" onClose={() => setEditingAppt(null)} />
        )}
      </div>

      {/* PU Status — its own column so the chip never crowds the time */}
      <StatusHandoff kind="pickup" load={load} stop={stop}
        status={puYard ? null : stopMode ? (role === 'pickup' ? apptWorkflowStatus(stop!, load) : null) : endStatus(load, 'pickup')} />

      {/* DE Appt */}
      <div className="relative group/appt shrink-0">
        <ApptCell
          iso={deIso}
          type={deType}
          apptEnd={deEnd}
          colorCls="text-[color:var(--tms-badge-purple)]"
          yard={deYard}
          city={deYard ? load.destinationCity : undefined}
        />
        {(!stopMode || role === 'delivery') && (
          <button
            type="button"
            aria-label="Edit delivery date and time"
            data-testid="edit-de-appt"
            title="Edit date and time"
            className="absolute inset-0 w-full cursor-pointer rounded hover:bg-[color:var(--tms-overlay)] text-muted-foreground"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); setEditingAppt('de') }}
          >
            <Pencil className="size-2.5 absolute top-0.5 right-0.5 opacity-60 group-hover/appt:opacity-100" />
          </button>
        )}
        {editingAppt === 'de' && (
          <ApptEditPopover load={load} stop={stop} apptField="deliveryAppt" typeField="deliveryApptType" onClose={() => setEditingAppt(null)} />
        )}
      </div>

      {/* DE Status */}
      <StatusHandoff kind="delivery" load={load} stop={stop}
        status={deYard ? null : stopMode ? (role === 'delivery' ? apptWorkflowStatus(stop!, load) : null) : endStatus(load, 'delivery')} />

      {/* Driver (with slot badge) — pickup row sets pickupDriverId, delivery row sets deliveryDriverId */}
      <div
        className="relative shrink-0 flex items-center gap-1 px-1"
        style={{ width: COL.driver }}
        tabIndex={0}
        onClick={() => setShowDriver((v) => !v)}
        onBlur={(e) => closeOnBlur(() => setShowDriver(false))(e)}
      >
        {/* Slot badge — manually set, editable on pickup/same-day row */}
        <EditableSlotBadge load={load} hex={highlightHex ?? 'var(--tms-input-border)'} defaultSlot={entry.defaultSlot} />

        {/* Driver name */}
        <div className={cn(
          'flex-1 h-full flex items-center text-[11px] font-medium truncate rounded cursor-pointer hover:bg-[color:var(--tms-overlay)]',
          !relevantDriverId ? 'text-[color:var(--tms-primary-ink)]' : isDeliveryDay ? 'text-muted-foreground' : 'text-foreground',
          showDriver && 'ring-1 ring-[color:var(--tms-primary)] bg-[color:var(--tms-primary-tint)]',
        )}>
          {!relevantDriverId
            ? <span className="underline underline-offset-2">{isDeliveryDay ? 'DE Driver' : 'Assign Driver'}</span>
            : driverName}
          {driverOffToday && (
            <span
              data-testid="driver-off-flag"
              title="This driver has approved time off today"
              className="ml-1 shrink-0 rounded px-1 text-[9px] font-bold"
              style={{ background: 'var(--tms-badge-red)', color: 'var(--tms-on-primary)' }}
            >OFF</span>
          )}
        </div>
        {showDriver && (
          <DriverPicker
            loadId={load.id}
            load={load}
            stop={stop}
            role={role}
            currentId={relevantDriverId}
            day={day}
            field={driverField}
            drivers={drivers}
            onClose={() => setShowDriver(false)}
          />
        )}
      </div>

      {/* NEED indicator icon */}
      {isNeed && (
        <div className="shrink-0 flex items-center justify-center" style={{ width: 16 }} title="Needs appointment">
          <AlertCircle className="size-3 text-[color:var(--tms-badge-red)]" />
        </div>
      )}
      {!isNeed && <div className="shrink-0" style={{ width: 16 }} />}

      {/* Notes */}
      <NotesCell load={load} />

      {/* Rate — only for loads delivering to a real destination (not ending at yard) */}
      {role !== 'pickup' ? <RateCell load={load} /> : <div style={{ width: COL.rate }} className="shrink-0" />}

      {/* Load Review mark — only on final-destination rows. Not a switch: it shows the shipment's own state (in Load Review = green). */}
      {isFinalDest ? (
        <span
          className="shrink-0 flex items-center justify-center px-2"
          title={load.readyToInvoice ? 'In Load Review' : 'Not in Load Review yet: it moves in on its own once it has everything it needs'}
        >
          {load.readyToInvoice
            ? <CheckCircle className="size-4 text-[color:var(--tms-badge-green)]" />
            : <Circle className="size-4 text-[color:var(--tms-disabled)]" />}
        </span>
      ) : (
        <div className="shrink-0 px-2" style={{ width: 32 }} />
      )}

    </div>
  )
}

// ── Cell helper ───────────────────────────────────────────────────────────────
function Cell({ children, width, flex, bold, className, onClick }: {
  children: React.ReactNode; width?: number; flex?: boolean
  bold?: boolean; className?: string; onClick?: () => void
}) {
  return (
    <div
      className={cn('px-1.5 text-[11px] truncate', bold ? 'font-medium text-foreground' : 'text-muted-foreground', onClick && 'cursor-pointer hover:underline', className)}
      style={flex ? { flex: 1, minWidth: 0 } : { width, flexShrink: 0 }}
      onClick={onClick}
    >
      {children}
    </div>
  )
}

// ── ColHeader ─────────────────────────────────────────────────────────────────
function ColHeader({ children, width, flex }: { children: React.ReactNode; width?: number; flex?: boolean }) {
  return (
    <div
      className="px-1.5 text-[10px] font-semibold text-muted-foreground uppercase tracking-wide truncate"
      style={flex ? { flex: 1, minWidth: 0 } : { width, flexShrink: 0 }}
    >
      {children}
    </div>
  )
}

// ── Main view ─────────────────────────────────────────────────────────────────
interface PlannerViewProps {
  loads:           Load[]
  drivers:         Driver[]
  weekStart:       Date
  numDays?:        number
  days?:           Date[]   // explicit day columns (e.g. work-day day view); overrides numDays
  availabilities?: DriverAvailability[]
}

/** The day header's "+": the same create page the Shipments page opens. (Router-aware, so it lives in its own component.) */
function AddShipmentButton({ title }: { title: string }) {
  const navigate = useNavigate()
  return (
    <button
      className="ml-auto flex items-center justify-center size-4 rounded text-[color:var(--tms-on-primary)] transition-colors"
      style={{ background: 'var(--tms-primary)', border: 'none', cursor: 'pointer' }}
      title={title}
      onClick={() => navigate('/tms/shipments/new')}
    >
      <Plus className="size-3" />
    </button>
  )
}

export function PlannerView({ loads: allLoads, drivers, weekStart, numDays = 7, days: daysProp, availabilities = [] }: PlannerViewProps) {
  // Void is the only way a shipment leaves the working set (Ryne), and the
  // calendar is a working set: a voided shipment's load has no lane here, not a
  // dated one and not the Unscheduled strip. It stays readable on the Shipments
  // board's Voided tab and in the shipment's own history.
  const inRouter = useInRouterContext()
  const loads = useMemo(() => allLoads.filter((l) => !isLoadVoided(l)), [allLoads])
  const days = useMemo(
    () => daysProp ?? Array.from({ length: numDays }, (_, i) => addDays(weekStart, i)),
    [daysProp, weekStart, numDays],
  )

  // Pre-compute availability strips per calendar day
  const availStripsByDay = useMemo(() => {
    const map = new Map<string, { driverName: string; type: DriverAvailability['type']; time?: string | null }[]>()
    for (const a of availabilities) {
      const driver = drivers.find((d) => d.id === a.driverId)
      const driverName = driver?.name ?? 'Unknown'
      let cursor = a.startDate
      while (cursor <= a.endDate) {
        const arr = map.get(cursor) ?? []
        arr.push({ driverName, type: a.type, time: a.time })
        map.set(cursor, arr)
        const d = new Date(cursor + 'T12:00:00Z')
        d.setUTCDate(d.getUTCDate() + 1)
        cursor = d.toISOString().slice(0, 10)
      }
    }
    return map
  }, [availabilities, drivers])

  const { updateLoad } = useLoads()

  // Multi-select state — shift/ctrl-click to toggle load selection
  const [selectedLoadIds, setSelectedLoadIds] = useState<string[]>([])
  // Drag-over highlight for the Unscheduled drop zone.
  const [unschedDropOver, setUnschedDropOver] = useState(false)

  const handleSelect = useCallback((loadId: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setSelectedLoadIds((prev) =>
      prev.includes(loadId) ? prev.filter((id) => id !== loadId) : [...prev, loadId]
    )
  }, [])

  // Group loads into day entries — multi-day loads appear on BOTH pickup and delivery day
  const entriesByDay = useMemo(() => {
    const map = new Map<string, DayEntry[]>()

    const add = (dayStr: string, entry: DayEntry) => {
      if (!map.has(dayStr)) map.set(dayStr, [])
      map.get(dayStr)!.push(entry)
    }

    for (const l of loads) {
        if (l.unscheduled) continue  // orphans live in the Unscheduled section, not on a day
        const puDay = chicagoDateStr(l.pickupAppt)
        if (!puDay) continue  // no usable pickup date: it is on the Unscheduled strip (see unscheduledEntries), never dropped
        const deDay = chicagoDateStr(l.deliveryAppt) ?? puDay
        const isMultiDay = puDay !== deDay

        if (isMultiDay) {
          add(puDay, { load: l, role: 'pickup',   key: `${l.id}:pickup` })
          add(deDay, { load: l, role: 'delivery', key: `${l.id}:delivery` })
        } else {
          add(puDay, { load: l, role: 'same-day', key: `${l.id}:same-day` })
        }
      }

    // Sort by persisted drag position (hidden sortOrder) first so a manual order survives
    // navigation and matches week/month, then by appointment time. (The number badge is a
    // separate VISIBLE manual label and does NOT affect ordering.)
    const rowTime = (e: DayEntry) =>
      e.stop ? e.stop.appt
        : e.role === 'delivery' ? (e.load.deliveryAppt ?? e.load.pickupAppt ?? '')
        : (e.load.pickupAppt ?? '')
    const cmp = compareByOrder<DayEntry>((e) => e.load.sortOrder, rowTime)
    // The driver a row belongs to, and the colour it would wear on its own.
    const driverOf = (e: DayEntry): string | null =>
      e.stop ? (e.stop.driverId ?? null) : ((e.role === 'delivery' ? e.load.deliveryDriverId : e.load.pickupDriverId) ?? null)
    const ownColorOf = (e: DayEntry): ColorKey | null => {
      const colorStop = e.stop
        ? e.stop
        : (e.role === 'delivery'
            ? [...getStops(e.load)].reverse().find((s) => s.type === 'delivery')
            : getStops(e.load).find((s) => s.type === 'pickup'))
      return (colorStop?.colorKey ?? e.load.colorKey ?? null) as ColorKey | null
    }
    // Each driver's loads stacked together in slot order (1, 2, 3…), every row in the
    // stack in the colour of its first load. See groupRowsByDriver.
    for (const [day, arr] of map) {
      arr.sort(cmp)
      const { rows, firstByDriver } = groupRowsByDriver(arr, driverOf, (e) => e.load.daySlot)
      // A driver with no colour picked by hand gets the next free colour of the day, so
      // every driver on a day reads differently and all of one driver's loads match.
      const autoByDriver = new Map<string, ColorKey>()
      const rowsPerDriver = new Map<string, number>()
      for (const e of rows) { const d = driverOf(e); if (d) rowsPerDriver.set(d, (rowsPerDriver.get(d) ?? 0) + 1) }
      map.set(day, rows.map((e) => {
        const d = driverOf(e)
        if (!d) return e
        const first = firstByDriver.get(d) ?? e
        let color = ownColorOf(first)
        if (!color) {
          if (!autoByDriver.has(d)) autoByDriver.set(d, LOAD_HIGHLIGHT_PALETTE[autoByDriver.size % LOAD_HIGHLIGHT_PALETTE.length].key)
          color = autoByDriver.get(d)!
        }
        // No other load for this driver today: it is their first, slot 1.
        const defaultSlot = rowsPerDriver.get(d) === 1 && e.load.daySlot == null ? 1 : null
        return { ...e, groupColorKey: color, defaultSlot }
      }))
    }

    return map
  }, [loads])

  // Orphan / unscheduled loads — shown in their own section so they're visible here too.
  // Canceled freight is not unscheduled work, so it stays off the strip like voided freight.
  const unscheduledEntries = useMemo<DayEntry[]>(() => {
    const u = loads.filter((l) => (l.unscheduled || !chicagoDateStr(l.pickupAppt)) && !isLoadCanceled(l))
    return u.map((l) => ({ load: l, role: 'same-day', key: `${l.id}:same-day` }))
  }, [loads])

  // Map every draggable row key → its load id, so a drop onto the Unscheduled zone can
  // resolve which load to park (dragKey holds the row key during the drag).
  const keyToLoadId = useMemo(() => {
    const m = new Map<string, string>()
    for (const arr of entriesByDay.values()) for (const e of arr) m.set(e.key, e.load.id)
    for (const e of unscheduledEntries) m.set(e.key, e.load.id)
    return m
  }, [entriesByDay, unscheduledEntries])

  // Map row key → full entry (role/stop) so a drop onto a day can compute the new appt.
  const keyToEntry = useMemo(() => {
    const m = new Map<string, DayEntry>()
    for (const arr of entriesByDay.values()) for (const e of arr) m.set(e.key, e)
    for (const e of unscheduledEntries) m.set(e.key, e)
    return m
  }, [entriesByDay, unscheduledEntries])

  // Per-day local drag-to-reorder (session state, keys are DayEntry.key)
  const [dayOrder, setDayOrder]     = useState<Map<string, string[]>>(new Map())
  const dragKey  = useRef<string | null>(null)
  const dragDay  = useRef<string | null>(null)
  const dragFromUnsched = useRef(false)
  const [dragOverKey, setDragOverKey] = useState<string | null>(null)
  const [dropDay, setDropDay] = useState<string | null>(null)
  // Mirrors of the mutable drag refs that are read during render for row visuals.
  const [draggingKey, setDraggingKey] = useState<string | null>(null)

  const handleDragStart = useCallback((day: string, key: string) => {
    dragKey.current = key; dragDay.current = day; dragFromUnsched.current = false
    setDraggingKey(key)
  }, [])

  // Dragging a parked load out of the Unscheduled section.
  const handleUnschedDragStart = useCallback((key: string) => {
    dragKey.current = key; dragDay.current = null; dragFromUnsched.current = true
    setDraggingKey(key)
  }, [])

  // Drop a load onto a day → schedule it there (unscheduled: false + shift its appt).
  // Within-day drops are reorders and are handled by handleDragEnd instead.
  const handleDayDrop = useCallback((targetDayStr: string) => {
    const key = dragKey.current
    setDropDay(null)
    if (!key) return
    const fromUnsched = dragFromUnsched.current
    const sameDay = dragDay.current === targetDayStr
    if (!fromUnsched && sameDay) return // pure reorder — leave to handleDragEnd
    const entry = keyToEntry.get(key)
    if (!entry) return
    const load = loads.find((l) => l.id === entry.load.id)
    if (load) {
      const rowDriver = entry.stop ? entry.stop.driverId : (entry.role === 'delivery' ? load.deliveryDriverId : load.pickupDriverId)
      const off = rowDriver ? offDaysOf(availabilities, rowDriver, [targetDayStr]) : []
      if (off.length > 0) {
        toast.error(offConflictText(drivers.find((d) => d.id === rowDriver)?.name ?? 'This driver', off))
        dragKey.current = null; dragDay.current = null; dragFromUnsched.current = false
        setDraggingKey(null); setDragOverKey(null)
        return
      }
      const patch = entry.stop
        ? computeStopMove(load, entry.stop, targetDayStr)
        : computeMoveDates(load, entry.role as MoveRole, targetDayStr)
      updateLoad(load.id, { unscheduled: false, sortOrder: null, ...patch })
    }
    dragKey.current = null; dragDay.current = null; dragFromUnsched.current = false
    setDraggingKey(null)
    setDragOverKey(null); setDayOrder(new Map())
  }, [keyToEntry, loads, updateLoad, availabilities, drivers])

  const handleDragEnter = useCallback((day: string, key: string) => {
    if (dragKey.current === key || dragDay.current !== day) return
    setDragOverKey(key)
    setDayOrder((prev) => {
      const base  = (entriesByDay.get(day) ?? []).map((e) => e.key)
      const order = prev.get(day) ?? base
      const from  = order.indexOf(dragKey.current!)
      const to    = order.indexOf(key)
      if (from < 0 || to < 0 || from === to) return prev
      const next = [...order]; next.splice(from, 1); next.splice(to, 0, dragKey.current!)
      return new Map(prev).set(day, next)
    })
  }, [entriesByDay])

  const handleDragEnd = useCallback(() => {
    // Persist the reordered day to the hidden sortOrder so the position survives
    // navigation and matches week/month. Map final key order → unique load ids in order.
    const day = dragDay.current
    if (day) {
      const order = dayOrder.get(day)
      if (order) {
        const seen = new Set<string>()
        const loadIds: string[] = []
        for (const k of order) {
          const id = keyToLoadId.get(k)
          if (id && !seen.has(id)) { seen.add(id); loadIds.push(id) }
        }
        if (loadIds.length > 0) {
          const orderOf = (id: string) => loads.find((l) => l.id === id)?.sortOrder
          persistDragOrder(loadIds, orderOf, (id, patch) => updateLoad(id, patch))
        }
      }
    }
    dragKey.current = null; dragDay.current = null; dragFromUnsched.current = false; setDragOverKey(null)
    setDraggingKey(null)
    setDayOrder((prev) => {
      if (!day || !prev.has(day)) return prev
      const next = new Map(prev); next.delete(day); return next
    })
  }, [dayOrder, keyToLoadId, loads, updateLoad])

  const handleDayDragOver = useCallback((dayStr: string, e: React.DragEvent<HTMLDivElement>) => {
    if (!dragKey.current) return
    if (!dragFromUnsched.current && dragDay.current === dayStr) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDropDay((prev) => prev !== dayStr ? (dayStr ?? null) : prev)
  }, [])

  const handleDayDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropDay(null)
  }, [])

  function orderedEntries(dayStr: string): DayEntry[] {
    const base  = entriesByDay.get(dayStr) ?? []
    const order = dayOrder.get(dayStr)
    if (!order) return base
    const byKey = new Map(base.map((e) => [e.key, e]))
    return order.map((k) => byKey.get(k)).filter(Boolean) as DayEntry[]
  }

  const headerPad = 3 + COL.color + DRAG_HANDLE_W
  const todayStr  = chicagoDateStr(new Date().toISOString())

  return (
    <TimeOffProvider value={availabilities}>
    <div className="flex flex-col h-full overflow-auto select-none" style={{ background: 'var(--tms-bg)' }}>

      {/* Sticky column header */}
      <div
        className="flex items-center sticky top-0 z-20 shrink-0"
        // max-content: when the columns are wider than the window the header must grow
        // with them, or its background and the rows' end short of the last columns.
        style={{ height: ROW_H, paddingLeft: headerPad, minWidth: 'max-content', background: 'var(--tms-card)', borderBottom: '2px solid var(--tms-input-border)' }}
      >
        <ColHeader width={COL.aljex}>Pro #</ColHeader>
        <ColHeader width={COL.pod}>POD</ColHeader>
        <ColHeader width={COL.shipStatus}>Status</ColHeader>
        <ColHeader width={COL.flags}>Flags</ColHeader>
        <ColHeader width={COL.tms}>TMS</ColHeader>
        <ColHeader width={COL.pu}>PU #</ColHeader>
        <ColHeader width={COL.trailer}>Trailer</ColHeader>
        <ColHeader width={COL.paperwork}>Paperwork</ColHeader>
        <ColHeader width={COL.locations}>PU / DE Location</ColHeader>
        <ColHeader width={COL.route}>Route</ColHeader>
        <ColHeader width={COL.puAppt}>PU Appt</ColHeader>
        <ColHeader width={COL.status}>PU Status</ColHeader>
        <ColHeader width={COL.deAppt}>DE Appt</ColHeader>
        <ColHeader width={COL.status}>DE Status</ColHeader>
        <ColHeader width={COL.driver}>Driver</ColHeader>
        <ColHeader width={16}>{''}</ColHeader>
        <ColHeader width={COL.notes}>Notes</ColHeader>
        <ColHeader width={COL.rate}>Rate</ColHeader>
        <ColHeader width={32}>RTI</ColHeader>
      </div>

      {/* Unscheduled (orphan) section — always shown so it's a visible drop target.
          Drag a load here to park it (sets unscheduled: true). */}
      <div
        className="shrink-0"
        style={{
          minWidth: 'max-content',
          borderBottom: '1px solid var(--tms-border)',
          background: unschedDropOver ? 'var(--tms-badge-orange-tint)' : undefined,
          outline: unschedDropOver ? '2px solid var(--tms-badge-orange)' : undefined, outlineOffset: -2,
        }}
        onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move' }}
        onDragEnter={() => setUnschedDropOver(true)}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setUnschedDropOver(false) }}
        onDrop={(e) => {
          e.preventDefault()
          setUnschedDropOver(false)
          const id = dragKey.current ? keyToLoadId.get(dragKey.current) : null
          if (id) updateLoad(id, { unscheduled: true })
        }}
      >
        <div
          className="flex items-center gap-2 px-2 sticky z-10"
          style={{ top: ROW_H, height: 22, background: 'var(--tms-badge-orange-tint)', borderBottom: '1px solid var(--tms-border)' }}
        >
          <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--tms-badge-orange)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Unscheduled</span>
          <span style={{ fontSize: 10, color: 'var(--tms-badge-orange)' }}>
            {unscheduledEntries.length > 0
              ? `· ${unscheduledEntries.length} load${unscheduledEntries.length !== 1 ? 's' : ''} with no firm date`
              : '· drag a load here when the date isn’t set yet'}
          </span>
        </div>
        {unscheduledEntries.map((entry) => (
          <PlannerRow
            key={entry.key}
            entry={entry}
            drivers={drivers}
            dragging={false}
            dragOver={false}
            selected={selectedLoadIds.includes(entry.load.id)}
            selectedIds={selectedLoadIds}
            onDragStart={(k) => handleUnschedDragStart(k)}
            onDragEnter={() => {}}
            onDragEnd={handleDragEnd}
            onSelect={handleSelect}
          />
        ))}
      </div>

      {/* Day sections */}
      {days.map((day, di) => {
        const dayStr = chicagoDateStr(day.toISOString())
        const isPast = !!dayStr && !!todayStr && dayStr < todayStr
        const { weekday, date } = formatDayHeader(day.toISOString())
        const entries = orderedEntries(dayStr ?? '')
        const loadCount = entries.filter((e) => e.role !== 'delivery').length
        const tbdCount = entries.filter((e) => {
          if (e.stop) return e.stop.apptType === 'tbd'
          if (e.role === 'delivery') return e.load.deliveryApptType === 'tbd'
          return e.load.pickupApptType === 'tbd'
        }).length
        const needsInvoiceCount = isPast
          ? entries.filter((e) => e.role !== 'pickup' && !e.load.readyToInvoice).length
          : 0

        const isToday   = dayStr === todayStr
        const dayStrips = availStripsByDay.get(dayStr ?? '') ?? []
        return (
          <div
            key={di}
            className="shrink-0"
            style={{
              minWidth: 'max-content',
              borderBottom: '1px solid var(--tms-border)',
              background: dropDay === dayStr ? 'var(--tms-primary-tint)' : undefined,
              outline: dropDay === dayStr ? '2px solid var(--tms-primary)' : undefined, outlineOffset: -2,
            }}
            onDragOver={(e) => handleDayDragOver(dayStr ?? '', e)}
            onDragLeave={handleDayDragLeave}
            onDrop={(e) => { e.preventDefault(); handleDayDrop(dayStr ?? '') }}
          >
            <div
              className="flex items-center gap-2 px-2 sticky z-10"
              style={{
                top: ROW_H, height: 22,
                background: isToday ? 'var(--tms-primary-tint)' : 'var(--tms-surface)',
                borderBottom: '1px solid var(--tms-border)',
              }}
            >
              <span style={{ fontSize: 11, fontWeight: 600, color: isToday ? 'var(--tms-primary-ink)' : 'var(--tms-text-2)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{weekday}</span>
              <span style={{ fontSize: 11, color: 'var(--tms-muted)' }}>{date}</span>
              {isToday && (
                <span style={{ fontSize: 10, fontWeight: 600, background: 'var(--tms-primary)', color: 'var(--tms-on-primary)', padding: '1px 6px', borderRadius: 4 }}>Today</span>
              )}
              {loadCount > 0 && (
                <span style={{ fontSize: 10, color: 'var(--tms-muted)' }}>· {loadCount} load{loadCount !== 1 ? 's' : ''}</span>
              )}
              {tbdCount > 0 && (
                <span style={{ fontSize: 10, fontWeight: 600, color: 'var(--tms-badge-orange)', background: 'var(--tms-badge-orange-tint)', border: '1px solid color-mix(in srgb, var(--tms-badge-orange) 25%, transparent)', borderRadius: 4, padding: '1px 6px', lineHeight: 1 }}>
                  {tbdCount} NEED appt{tbdCount !== 1 ? 's' : ''}
                </span>
              )}
              {needsInvoiceCount > 0 && (
                <span style={{ fontSize: 10, fontWeight: 600, color: 'var(--tms-badge-red)', background: 'var(--tms-badge-red-tint)', border: '1px solid color-mix(in srgb, var(--tms-badge-red) 20%, transparent)', borderRadius: 4, padding: '1px 6px', lineHeight: 1 }}>
                  {needsInvoiceCount} uninvoiced
                </span>
              )}
              {inRouter && <AddShipmentButton title={`Add a shipment for ${weekday}`} />}
            </div>

            {/* Availability strips for this day */}
            {dayStrips.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: '3px 8px 4px', borderBottom: '1px solid var(--tms-border)' }}>
                {dayStrips.map((strip, i) => {
                  const isOff  = strip.type === 'FULL_DAY_OFF' || strip.type === 'PTO'
                  const label  = isOff ? 'OFF' : strip.type === 'EARLY_START' ? `In by ${strip.time ?? ''}`.trim() : `Late ${strip.time ?? ''}`.trim()
                  return (
                    <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px', borderRadius: 4, background: isOff ? 'var(--tms-badge-red-tint)' : 'var(--tms-badge-orange-tint)', fontSize: 10.5 }}>
                      <span style={{ width: 5, height: 5, borderRadius: '50%', background: isOff ? 'var(--tms-badge-red)' : 'var(--tms-badge-orange)', flexShrink: 0 }} />
                      <span style={{ fontWeight: 600, color: isOff ? 'var(--tms-badge-red)' : 'var(--tms-badge-orange)' }}>{strip.driverName}</span>
                      <span style={{ color: 'var(--tms-muted)' }}>{label}</span>
                    </span>
                  )
                })}
              </div>
            )}

            {entries.length === 0 ? (
              <div className="flex items-center px-6 italic" style={{ height: ROW_H, fontSize: 11, color: 'var(--tms-muted)' }}>
                No loads
              </div>
            ) : (
              splitIntoSections(entries, drivers).map((section) => (
                <div key={section.key} data-testid={`fleet-section-${section.key}`}>
                  <div
                    className="flex items-center gap-2 px-2"
                    style={{ height: 20, background: 'color-mix(in srgb, var(--tms-text) 4%, var(--tms-surface))', borderBottom: '1px solid var(--tms-border)', fontSize: 10.5, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase', color: 'var(--tms-text-2)' }}
                  >
                    {section.label}
                    <span style={{ fontWeight: 500, color: 'var(--tms-muted)', letterSpacing: 0 }}>· {section.entries.length}</span>
                  </div>
                  {section.entries.map((entry) => (
                    <PlannerRow
                      key={entry.key}
                      entry={entry}
                      day={dayStr}
                      drivers={drivers}
                      dragging={draggingKey === entry.key}
                      dragOver={dragOverKey === entry.key}
                      selected={selectedLoadIds.includes(entry.load.id)}
                      selectedIds={selectedLoadIds}
                      onDragStart={(k) => handleDragStart(dayStr ?? '', k)}
                      onDragEnter={(k) => handleDragEnter(dayStr ?? '', k)}
                      onDragEnd={handleDragEnd}
                      onSelect={handleSelect}
                    />
                  ))}
                </div>
              ))
            )}
          </div>
        )
      })}
    </div>
    </TimeOffProvider>
  )
}
