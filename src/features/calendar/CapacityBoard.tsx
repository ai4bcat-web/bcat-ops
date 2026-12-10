import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useInRouterContext } from 'react-router-dom'
import { Plus, Trash2, Pencil, Check, RotateCcw, CalendarRange, CircleDollarSign, Clock, User, Ban, History, Copy, CalendarPlus, ArrowRight } from 'lucide-react'
import { TmsButton } from '@/features/tms/kit/TmsButton'
import { CapacityCardDialog } from './CapacityCardDialog'
import { shiftDay, initialValues } from './capacityFormValues'
import { searchCities } from '@/lib/zipLookup'
import { copyText } from './copyText'
import { BCAT_DOT, BCAT_MC } from '@/lib/companyAuthority'
import { CapacityNoGoStrip } from './CapacityNoGoStrip'
import { CapacityShotStrip, CapacityShotsDialog, CapacityShotsPanel } from './CapacityShots'
import { CapacityTruckArt } from './CapacityTruckArt'
import { assignAccents, CAPACITY_ACCENTS, truckKindFor } from './capacityCardStyle'
import './capacityBoard.css'
import { useCapacityBoard } from './useCapacityBoard'
import {
  canonicalEquipment, capacityColumns, capacityHeadline, capacityPostingText, isValidZip, zipForPlace, clampCapacityRange, formatCapacityTimes, formatMaxWeight, formatRatePerMile, rangeDays, readCapacityHistory,
  summarizeNoGoStates, todayChicagoYmd,
  type CapacityCard,
} from '@/lib/capacityBoard'
import { displayName } from '@/lib/roles'
import type { Driver } from '@/types'

const WEEKDAY = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' })
const MONTH_DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

function dayParts(day: string): { weekday: string; date: string } {
  const d = new Date(`${day}T00:00:00Z`)
  return { weekday: WEEKDAY.format(d), date: MONTH_DAY.format(d) }
}

/** "Mon Nov 30 – Wed Dec 2" for a card offered on more than one day; '' for a single day. */
function spanLabel(c: Pick<CapacityCard, 'availableFrom' | 'availableTo'>): string {
  if (c.availableFrom === c.availableTo) return ''
  const a = dayParts(c.availableFrom)
  const b = dayParts(c.availableTo)
  return `${a.weekday} ${a.date} – ${b.weekday} ${b.date}`
}

const WHEN = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' })

/** "Sat Nov 28, 2:15 PM" in Chicago time, the office's clock. */
function formatWhen(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : WHEN.format(d).replace(/^(\w{3}),/, '$1')
}

const EVENT_VERB = { created: 'Created', covered: 'Marked covered', reopened: 'Reopened' } as const

const DRAG_TYPE = 'application/x-bcat-capacity-card'

/** What a dragged card carries: its id and the day it was picked up from. Anything else dropped on a column is ignored. */
function readDragPayload(raw: string): { id: string; fromDay: string } | null {
  try {
    const v = JSON.parse(raw) as { id?: unknown; fromDay?: unknown }
    return typeof v.id === 'string' && typeof v.fromDay === 'string' && v.id && v.fromDay ? { id: v.id, fromDay: v.fromDay } : null
  } catch {
    return null
  }
}

/**
 * The Calendar's Capacity board: one column per day across the chosen range, a card for each truck the office needs to fill. A card
 * is dragged to another day to move it, marked Covered when a load is found (it stays, greyed, until its last day passes), and
 * deleted with an Undo. On a phone the days stack, one under another.
 */
export function CapacityBoard({ from, to, onRangeChange, drivers, phone, userEmail }: {
  from: string
  to: string
  onRangeChange: (from: string, to: string) => void
  drivers: Driver[]
  phone: boolean
  userEmail: string
}) {
  const { board, loading, error, save, move, cover, reopen, remove, setNoGoStates, addShots, captionShot, removeShot } = useCapacityBoard(true, userEmail)
  const [showCovered, setShowCovered] = useState(true)
  const [query, setQuery] = useState('')
  const [dialog, setDialog] = useState<{ card: CapacityCard | null; day: string; copyOf?: CapacityCard } | null>(null)
  const [dragOver, setDragOver] = useState<string | null>(null)
  // The card whose screenshots are open (by id, so the dialog always shows the latest copy from the board).
  const [shotsFor, setShotsFor] = useState<string | null>(null)
  const days = useMemo(() => rangeDays(from, to), [from, to])
  const columns = useMemo(() => capacityColumns(board, days, showCovered, query), [board, days, showCovered, query])
  // Colors are settled over the whole board, not the visible slice, so a card keeps its color whatever range or filter is on screen.
  const accents = useMemo(() => assignAccents(board.cards), [board.cards])
  const driverName = useMemo(() => new Map(drivers.map((d) => [d.id, d.name])), [drivers])
  const today = todayChicagoYmd()
  const totalOpen = columns.reduce((n, c) => n + c.open, 0)
  const noGoStates = board.noGoStates ?? []

  const inputStyle: React.CSSProperties = {
    height: 30, padding: '0 8px', borderRadius: 6, border: '1px solid var(--tms-border)', background: 'var(--tms-bg)',
    color: 'var(--tms-text)', fontSize: 12.5, fontFamily: 'inherit',
  }

  function onDrop(e: React.DragEvent, toDay: string) {
    e.preventDefault()
    setDragOver(null)
    const payload = readDragPayload(e.dataTransfer.getData(DRAG_TYPE) || e.dataTransfer.getData('text/plain'))
    if (!payload || payload.fromDay === toDay) return
    void move(payload.id, payload.fromDay, toDay)
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }} data-testid="capacity-board">
      {/* Controls: the range, the covered filter, a search, and the New card button. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: phone ? '8px' : '10px 14px', borderBottom: '1px solid var(--tms-border)', flexShrink: 0 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--tms-text-2)' }}>
          From
          <input type="date" aria-label="Capacity range from" value={from} style={inputStyle}
            onChange={(e) => { if (e.target.value) { const r = clampCapacityRange(e.target.value, to); onRangeChange(r.from, r.to) } }} />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--tms-text-2)' }}>
          Through
          <input type="date" aria-label="Capacity range through" value={to} min={from} style={inputStyle}
            onChange={(e) => { if (e.target.value) { const r = clampCapacityRange(from, e.target.value); onRangeChange(r.from, r.to) } }} />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--tms-text-2)', cursor: 'pointer' }}>
          <input type="checkbox" checked={showCovered} onChange={(e) => setShowCovered(e.target.checked)} />
          Show covered
        </label>
        <input
          type="search" aria-label="Search capacity cards" placeholder="Search origin, destination, equipment…" value={query}
          onChange={(e) => setQuery(e.target.value)} style={{ ...inputStyle, flex: '1 1 180px', minWidth: 140, maxWidth: 320 }}
        />
        <span style={{ fontSize: 12, color: 'var(--tms-muted)' }} aria-live="polite">{totalOpen} open in range</span>
        <TmsButton variant="primary" onClick={() => setDialog({ card: null, day: days[0] ?? today })} style={{ marginLeft: 'auto' }}>
          <Plus size={14} aria-hidden="true" /> New card
        </TmsButton>
      </div>

      <CapacityNoGoStrip states={noGoStates} onSave={setNoGoStates} phone={phone} />

      {error && <p role="alert" style={{ margin: 0, padding: '8px 14px', fontSize: 12.5, color: 'var(--tms-badge-red)' }}>{error}</p>}

      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: phone ? 8 : 12 }}>
        {loading ? (
          <p style={{ color: 'var(--tms-muted)', fontSize: 13 }}>Loading the capacity board…</p>
        ) : (
          <div
            style={{
              display: 'grid', gap: 10, alignItems: 'start',
              gridTemplateColumns: phone ? '1fr' : `repeat(${Math.max(columns.length, 1)}, minmax(220px, 1fr))`,
            }}
          >
            {columns.map((col) => {
              const { weekday, date } = dayParts(col.day)
              const isToday = col.day === today
              const isPast = col.day < today
              const over = dragOver === col.day
              return (
                <section
                  key={col.day}
                  aria-label={`${weekday} ${date}`}
                  data-day={col.day}
                  onDragOver={(e) => { e.preventDefault(); if (dragOver !== col.day) setDragOver(col.day) }}
                  onDragLeave={() => setDragOver((cur) => (cur === col.day ? null : cur))}
                  onDrop={(e) => onDrop(e, col.day)}
                  style={{
                    display: 'flex', flexDirection: 'column', gap: 8, minHeight: phone ? 0 : 220, padding: 8, borderRadius: 10,
                    border: `1px solid ${over ? 'var(--tms-primary)' : 'var(--tms-border)'}`,
                    background: over ? 'var(--tms-primary-tint)' : 'var(--tms-bg)', opacity: isPast ? 0.8 : 1,
                  }}
                >
                  <header style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--tms-text)' }}>
                        {weekday} {date}{isToday && <span style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 700, color: 'var(--tms-primary)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Today</span>}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--tms-muted)' }} data-testid={`count-${col.day}`}>
                        {col.open} open{col.covered > 0 ? ` · ${col.covered} covered` : ''}
                      </div>
                    </div>
                    <button
                      type="button" aria-label={`Add a card on ${weekday} ${date}`} onClick={() => setDialog({ card: null, day: col.day })}
                      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: phone ? 36 : 26, height: phone ? 36 : 26, borderRadius: 7, border: '1px solid var(--tms-border)', background: 'var(--tms-card)', color: 'var(--tms-text-2)', cursor: 'pointer' }}
                    >
                      <Plus size={14} />
                    </button>
                  </header>
                  {col.cards.length === 0 && (
                    <p style={{ margin: 0, padding: '14px 4px', fontSize: 12, color: 'var(--tms-muted)', textAlign: 'center' }}>
                      {col.covered > 0 ? 'All covered' : 'No trucks to fill'}
                    </p>
                  )}
                  {col.cards.map((card) => (
                    <CapacityCardView
                      key={card.id} card={card} day={col.day} noGoStates={noGoStates} accent={CAPACITY_ACCENTS[accents.get(card.id) ?? 0].hex} driverId={card.driverId} driverName={card.driverId ? driverName.get(card.driverId) : undefined}
                      onEdit={() => setDialog({ card, day: col.day })}
                      onNextDay={() => void move(card.id, col.day, shiftDay(col.day, 1))}
                      onDuplicate={() => setDialog({ card: null, day: shiftDay(col.day, 1), copyOf: card })} onShots={() => setShotsFor(card.id)}
                      onSaveZip={async (field, zip) => (await save({ ...initialValues(card, col.day), [field]: zip }, card.id)) !== null}
                      onCover={() => void cover(card.id)} onReopen={() => void reopen(card.id)} onDelete={() => void remove(card.id)}
                    />
                  ))}
                </section>
              )
            })}
          </div>
        )}
      </div>

      {dialog && (() => {
        // The edit form reads the live copy of its card, so a screenshot added inside it shows at once.
        const live = dialog.card ? board.cards.find((c) => c.id === dialog.card?.id) ?? dialog.card : null
        return (
          <CapacityCardDialog
            card={dialog.card} copyOf={dialog.copyOf} day={dialog.day} drivers={drivers} noGoStates={noGoStates} onSave={save} onClose={() => setDialog(null)}
            shotsPanel={live ? (
              <CapacityShotsPanel
                card={live} onAdd={(files) => addShots(live.id, files)}
                onCaption={(key, caption) => captionShot(live.id, key, caption)} onRemove={(key) => removeShot(live.id, key)}
              />
            ) : undefined}
          />
        )
      })()}
      {(() => {
        const open = shotsFor ? board.cards.find((c) => c.id === shotsFor && !c.deletedAt) : undefined
        return open ? (
          <CapacityShotsDialog
            card={open} onClose={() => setShotsFor(null)} onAdd={(files) => addShots(open.id, files)}
            onCaption={(key, caption) => captionShot(open.id, key, caption)} onRemove={(key) => removeShot(open.id, key)}
          />
        ) : null
      })()}
    </div>
  )
}

function CapacityCardView({ card, day, noGoStates, accent, driverId, driverName, onEdit, onNextDay, onDuplicate, onShots, onSaveZip, onCover, onReopen, onDelete }: {
  card: CapacityCard
  day: string
  noGoStates: readonly string[]
  accent: string
  driverId: string | undefined
  driverName: string | undefined
  onEdit: () => void
  /** Slide the card to the next day. */
  onNextDay: () => void
  /** Open a copy of the card, dated the next day, to change the date (or anything) before adding. */
  onDuplicate: () => void
  onShots: () => void
  /** Save one ZIP typed (or confirmed) on the card itself; true once the server has it. */
  onSaveZip: (field: 'originZip' | 'destinationZip', zip: string) => Promise<boolean>
  onCover: () => void
  onReopen: () => void
  onDelete: () => void
}) {
  const covered = card.status === 'COVERED'
  const span = spanLabel(card)
  const rate = formatRatePerMile(card.minRatePerMileCents)
  const times = formatCapacityTimes(card)
  const kind = truckKindFor(card.equipment)
  const equipment = canonicalEquipment(card.equipment)
  const [historyOpen, setHistoryOpen] = useState(false)
  const history = readCapacityHistory(card)
  const coveredWhen = covered && card.coveredBy ? `Covered by ${displayName(card.coveredBy)}${card.coveredAt ? ` · ${formatWhen(card.coveredAt)}` : ''}` : ''
  const noGo = summarizeNoGoStates(noGoStates)
  const originZip = zipForPlace(card.origin, card.originZip)
  const destZip = card.destination ? zipForPlace(card.destination, card.destinationZip) : ''
  const chips = [equipment, `${card.lengthFt} ft`, card.loadType === 'PARTIAL' ? 'Partial' : 'Full', formatMaxWeight(card.weightLbs)].filter(Boolean)
  return (
    <article
      className="cap-card"
      draggable
      data-testid="capacity-card"
      data-card-id={card.id}
      data-status={card.status}
      data-accent={accent}
      style={{ '--cap-accent': accent } as React.CSSProperties}
      onDragStart={(e) => {
        const payload = JSON.stringify({ id: card.id, fromDay: day })
        e.dataTransfer.setData(DRAG_TYPE, payload)
        e.dataTransfer.setData('text/plain', payload)
        e.dataTransfer.effectAllowed = 'move'
      }}
    >
      <div className="cap-art">
        <CapacityTruckArt kind={kind} accent={accent} label={`${equipment || 'Dry Van'} truck`} />
        {span && <span className="cap-span"><CalendarRange size={11} aria-hidden="true" />{span}</span>}
        <span className="cap-pill" title={coveredWhen || undefined}>{covered && <Check size={11} aria-hidden="true" />}{covered ? 'Covered' : 'Open'}</span>
      </div>
      <div className="cap-body">
        <div className="cap-route">{capacityHeadline(card)}</div>
        <div className="cap-zips" data-testid="card-zips">
          <ZipSlot label="Pickup ZIP" zip={originZip} place={card.origin} onSave={(z) => onSaveZip('originZip', z)} />
          {card.destination && <ZipSlot label="Drop ZIP" zip={destZip} place={card.destination} onSave={(z) => onSaveZip('destinationZip', z)} />}
        </div>
        <div className="cap-authority" data-testid="card-authority">
          <CopyChip big label="MC" value={BCAT_MC} text={`MC ${BCAT_MC}`} />
          <CopyChip big label="DOT" value={BCAT_DOT} text={`DOT ${BCAT_DOT}`} />
        </div>
        <div className="cap-chips">{chips.map((c, i) => <span key={`${c}-${i}`} className="cap-chip">{c}</span>)}</div>
        {rate && <div className="cap-line"><CircleDollarSign size={13} aria-hidden="true" /><span>{rate}</span></div>}
        {times && <div className="cap-line"><Clock size={13} aria-hidden="true" /><span>{times}</span></div>}
        {driverName && (
          <div className="cap-line"><User size={13} aria-hidden="true" /><span>Driver <DriverLink id={driverId} name={driverName} /></span></div>
        )}
        {card.comments && <div className="cap-note">{card.comments}</div>}
        {noGo.shown.length > 0 && (
          <div className="cap-line cap-line--nogo" data-testid="card-nogo" title={`We do not travel to: ${noGo.all}`}>
            <Ban size={13} aria-hidden="true" />
            <span>No-go: {noGo.shown.join(', ')}{noGo.more > 0 ? ` +${noGo.more}` : ''}</span>
          </div>
        )}
        <CapacityShotStrip card={card} onOpen={onShots} />
        {coveredWhen && <div className="cap-covered-by" data-testid="covered-by">{coveredWhen}</div>}
        {historyOpen && history.length > 0 && (
          <ul className="cap-history" aria-label="Card history" data-testid="card-history">
            {[...history].reverse().map((e, i) => (
              <li key={`${e.at}-${i}`}><strong>{EVENT_VERB[e.action]}</strong> by {displayName(e.by)} · {formatWhen(e.at)}</li>
            ))}
          </ul>
        )}
        <div className="cap-actions">
          {covered ? (
            <button type="button" className="cap-btn cap-btn--reopen" onClick={onReopen} aria-label="Reopen" title="Move back to open"><RotateCcw size={13} aria-hidden="true" /> Reopen</button>
          ) : (
            <button type="button" className="cap-btn cap-btn--cover" onClick={onCover} aria-label="Mark as covered" title="Mark this truck as covered"><Check size={13} aria-hidden="true" /> Mark as covered</button>
          )}
          <CopyPostingButton text={capacityPostingText(card, { mc: BCAT_MC, dot: BCAT_DOT })} />
          {history.length > 0 && (
            <button type="button" className="cap-btn" onClick={() => setHistoryOpen((o) => !o)} aria-label="History" aria-expanded={historyOpen} title="Who did what, and when"><History size={13} /></button>
          )}
          <button type="button" className="cap-btn" onClick={onNextDay} aria-label="Move to next day" title="Slide this card to the next day"><ArrowRight size={13} /></button>
          <button type="button" className="cap-btn" onClick={onDuplicate} aria-label="Duplicate card" title="Duplicate this card on another day"><CalendarPlus size={13} /></button>
          <button type="button" className="cap-btn" onClick={onEdit} aria-label="Edit card" title="Edit"><Pencil size={13} /></button>
          <button type="button" className="cap-btn cap-btn--danger" onClick={onDelete} aria-label="Delete card" title="Delete"><Trash2 size={13} /></button>
        </div>
      </div>
    </article>
  )
}

/**
 * One ZIP on a card. With a ZIP it is the tap-to-copy chip. Without one it still shows, as "add": tap it to type the ZIP right on the
 * card, or tap the suggestion (the first ZIP of the card's city, from the offline ZIP table) to use it. A suggestion is never stored
 * until someone taps it, and a ZIP that is not 5 digits only draws a warning.
 */
function ZipSlot({ label, zip, place, onSave }: { label: string; zip: string; place: string; onSave: (zip: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [suggested, setSuggested] = useState('')
  useEffect(() => {
    if (zip) return
    let live = true
    void searchCities(place, { limit: 1 }).then((found) => { if (live) setSuggested(found[0]?.zip ?? '') })
    return () => { live = false }
  }, [zip, place])
  if (zip) return <CopyChip label={label} value={zip} />
  const commit = async (value: string) => {
    const z = value.trim()
    if (!z) { setEditing(false); return }
    setSaving(true)
    try {
      if (await onSave(z)) setEditing(false)
    } finally {
      setSaving(false)
    }
  }
  if (editing) {
    return (
      <form className="cap-zip-form" onSubmit={(e) => { e.preventDefault(); void commit(draft) }}>
        <input
          className="cap-zip-input" aria-label={`${label}, type the ZIP`} inputMode="numeric" maxLength={10} autoFocus draggable={false}
          placeholder="ZIP" value={draft} onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" className="cap-btn" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" className="cap-btn" onClick={() => setEditing(false)}>Cancel</button>
        {!isValidZip(draft) && <span className="cap-warn" role="status">A ZIP is 5 digits (or 5+4). It will still save.</span>}
      </form>
    )
  }
  return (
    <>
      <button type="button" className="cap-copy cap-copy--empty" draggable={false} aria-label={`${label}: add`} title={`Type the ${label}`} onClick={() => { setDraft(''); setEditing(true) }}>
        <span className="cap-copy-label">{label}</span>
        <span className="cap-copy-value cap-copy-value--empty">add</span>
      </button>
      {suggested && (
        <button
          type="button" className="cap-copy cap-copy--suggest" draggable={false} disabled={saving} aria-label={`Use suggested ${label} ${suggested}`}
          title="Suggested from the city. Check it before you post." onClick={() => void commit(suggested)}
        >
          <span className="cap-copy-value">{suggested}</span>
          <span className="cap-copy-label">suggested · tap to use</span>
        </button>
      )}
    </>
  )
}

/** Briefly true after `flash()`, so a button can say "Copied". */
function useFlash(ms = 1500): [boolean, () => void] {
  const [on, setOn] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  return [on, () => {
    setOn(true)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setOn(false), ms)
  }]
}

/** A value the office copies as is (a ZIP, the MC, the DOT): tap it and it says "Copied". `big` is the company-number style. */
function CopyChip({ label, value, text, big }: { label: string; value: string; text?: string; big?: boolean }) {
  const [copied, flash] = useFlash()
  return (
    <button
      type="button" className={big ? 'cap-copy cap-copy--big' : 'cap-copy'} draggable={false}
      aria-label={`Copy ${label} ${value}`} title={`Copy ${label} ${value}`}
      onClick={() => { void copyText(text ?? value).then((ok) => { if (ok) flash() }) }}
    >
      <span className="cap-copy-label">{label}</span>
      <span className="cap-copy-value">{value}</span>
      {copied && <span className="cap-copied" role="status">Copied</span>}
    </button>
  )
}

/** Copies the whole posting (where, when, truck, MC and DOT) as plain text. */
function CopyPostingButton({ text }: { text: string }) {
  const [copied, flash] = useFlash()
  return (
    <button
      type="button" className="cap-btn cap-btn--copy" aria-label="Copy posting" title="Copy this posting as text for a load board"
      onClick={() => { void copyText(text).then((ok) => { if (ok) flash() }) }}
    >
      <Copy size={13} aria-hidden="true" /> {copied ? 'Copied' : 'Copy posting'}
    </button>
  )
}

/** The driver's name as a link to the Driver info page, in a new tab so the board stays open. Outside a router (a bare test render) it is a plain anchor. */
function DriverLink({ id, name }: { id: string | undefined; name: string }) {
  const inRouter = useInRouterContext()
  if (!id) return <>{name}</>
  const to = '/driver-info'
  return inRouter
    ? <Link to={to} target="_blank" rel="noopener noreferrer" className="cap-driver-link" draggable={false} title="Open driver info">{name}</Link>
    : <a href={to} target="_blank" rel="noopener noreferrer" className="cap-driver-link" draggable={false} title="Open driver info">{name}</a>
}
