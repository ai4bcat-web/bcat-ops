import { useId, useState, type ReactNode } from 'react'
import { TmsDialog } from '@/features/tms/kit/TmsDialog'
import { TmsButton } from '@/features/tms/kit/TmsButton'
import { CityInput } from '@/features/tms/kit/CityInput'
import { parseCapacityFields, canonicalEquipment, noGoStateOf, isValidZip, CAPACITY_EQUIPMENT, CAPACITY_MAX_SPAN_DAYS, type CapacityCard } from '@/lib/capacityBoard'
import type { Driver } from '@/types'

/** The card's fields as the form holds them: everything text, so a half-typed number never fights the person. */
interface FormValues {
  availableFrom: string
  availableTo: string
  origin: string
  destination: string
  originZip: string
  destinationZip: string
  originRadiusMi: string
  destinationRadiusMi: string
  pickupTimeFrom: string
  pickupTimeTo: string
  deliveryTimeFrom: string
  deliveryTimeTo: string
  equipment: string
  loadType: string
  lengthFt: string
  weightLbs: string
  minRatePerMile: string
  comments: string
  driverId: string
}

function initialValues(card: CapacityCard | null, day: string): FormValues {
  if (card) {
    return {
      availableFrom: card.availableFrom, availableTo: card.availableTo,
      origin: card.origin, destination: card.destination, originZip: card.originZip ?? '', destinationZip: card.destinationZip ?? '',
      originRadiusMi: card.originRadiusMi != null ? String(card.originRadiusMi) : '', destinationRadiusMi: card.destinationRadiusMi != null ? String(card.destinationRadiusMi) : '',
      pickupTimeFrom: card.pickupTimeFrom ?? '', pickupTimeTo: card.pickupTimeTo ?? '', deliveryTimeFrom: card.deliveryTimeFrom ?? '', deliveryTimeTo: card.deliveryTimeTo ?? '',
      equipment: canonicalEquipment(card.equipment), loadType: card.loadType,
      lengthFt: String(card.lengthFt), weightLbs: card.weightLbs != null ? String(card.weightLbs) : '',
      minRatePerMile: card.minRatePerMileCents != null ? (card.minRatePerMileCents / 100).toFixed(2) : '',
      comments: card.comments ?? '', driverId: card.driverId ?? '',
    }
  }
  return {
    availableFrom: day, availableTo: day, origin: '', destination: '', originZip: '', destinationZip: '', originRadiusMi: '', destinationRadiusMi: '',
    pickupTimeFrom: '', pickupTimeTo: '', deliveryTimeFrom: '', deliveryTimeTo: '', equipment: CAPACITY_EQUIPMENT[0].value, loadType: 'FULL', lengthFt: String(CAPACITY_EQUIPMENT[0].defaultLengthFt),
    weightLbs: '', minRatePerMile: '', comments: '', driverId: '',
  }
}

const inputStyle: React.CSSProperties = {
  height: 34, padding: '0 10px', borderRadius: 7, width: '100%', boxSizing: 'border-box',
  border: '1px solid var(--tms-border)', background: 'var(--tms-bg)', color: 'var(--tms-text)', fontSize: 13, fontFamily: 'inherit',
}
const labelStyle: React.CSSProperties = {
  display: 'block', marginBottom: 4, fontSize: 11, fontWeight: 600, color: 'var(--tms-text-2)', textTransform: 'uppercase', letterSpacing: '0.05em',
}

/**
 * New or edit form for a Capacity card, laid out like DAT's Post Truck form: when, where from, where to (empty = anywhere),
 * what equipment, how long, and the rate the office wants. Origin, equipment and length are required.
 */
export function CapacityCardDialog({ card, day, drivers, noGoStates = [], shotsPanel, onSave, onClose }: {
  /** The card being edited, or null for a new one. */
  card: CapacityCard | null
  /** The day a new card starts on (the column's "+"). */
  day: string
  drivers: Driver[]
  /** The board's states we do not travel to; an origin or destination in one gets a warning (saving is still allowed). */
  noGoStates?: readonly string[]
  /** The screenshots section, shown under the form when editing an existing card (a new card has no id to hang pictures on yet). */
  shotsPanel?: ReactNode
  onSave: (fields: Record<string, unknown>, id?: string) => Promise<CapacityCard | null>
  onClose: () => void
}) {
  const uid = useId()
  const [v, setV] = useState<FormValues>(() => initialValues(card, day))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const set = (key: keyof FormValues) => (value: string) => setV((cur) => ({ ...cur, [key]: value }))
  // "Anywhere" has nothing to measure a radius from, so emptying the destination clears its radius too.
  const setDestination = (value: string) => setV((cur) => ({ ...cur, destination: value, ...(value.trim() ? {} : { destinationRadiusMi: '', destinationZip: '' }) }))
  const field = (key: keyof FormValues) => ({ value: v[key], onChange: (e: { target: { value: string } }) => set(key)(e.target.value) })
  const id = (name: string) => `${uid}-${name}`
  const hasDestination = v.destination.trim() !== ''
  const originNoGo = noGoStateOf(v.origin, noGoStates)
  const destNoGo = noGoStateOf(v.destination, noGoStates)
  const activeDrivers = drivers.filter((d) => d.active).sort((a, b) => a.name.localeCompare(b.name))

  // An older card may hold a type that is not in the list (free text); it stays selectable so editing never changes it silently.
  const equipmentOptions = CAPACITY_EQUIPMENT.some((o) => o.value === v.equipment) || !v.equipment
    ? CAPACITY_EQUIPMENT.map((o) => o.value)
    : [v.equipment, ...CAPACITY_EQUIPMENT.map((o) => o.value)]
  // Picking a type fills in its usual length; the length stays editable.
  function pickEquipment(value: string) {
    const fill = CAPACITY_EQUIPMENT.find((o) => o.value === value)?.defaultLengthFt
    setV((cur) => ({ ...cur, equipment: value, ...(fill ? { lengthFt: String(fill) } : {}) }))
  }

  async function submit() {
    setError(null)
    // The same check the server runs, so a mistake is named before anything is sent.
    try {
      const fields = parseCapacityFields({ ...v, availableTo: v.availableTo || v.availableFrom })
      setSaving(true)
      const saved = await onSave({ ...v, availableTo: v.availableTo || v.availableFrom, lengthFt: fields.lengthFt }, card?.id)
      if (saved) onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Check the form')
    } finally {
      setSaving(false)
    }
  }

  return (
    <TmsDialog
      open
      onOpenChange={(o) => { if (!o) onClose() }}
      title={card ? 'Edit capacity card' : 'New capacity card'}
      description="A truck we need to fill. Cards show on every day in the range."
      footer={(
        <>
          <TmsButton variant="ghost" onClick={onClose}>Cancel</TmsButton>
          <TmsButton variant="primary" onClick={() => void submit()} disabled={saving}>{saving ? 'Saving…' : card ? 'Save changes' : 'Add card'}</TmsButton>
        </>
      )}
    >
      <form
        onSubmit={(e) => { e.preventDefault(); void submit() }}
        style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}
      >
        <div>
          <label style={labelStyle} htmlFor={id('from')}>Available from *</label>
          <input id={id('from')} type="date" style={inputStyle} {...field('availableFrom')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('to')}>Available through</label>
          <input id={id('to')} type="date" min={v.availableFrom} style={inputStyle} {...field('availableTo')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('origin')}>Origin (city, ST or ZIP) *</label>
          <CityInput id={id('origin')} value={v.origin} onChange={set('origin')} onPick={(o) => set('origin')(`${o.city}, ${o.state}`)} placeholder="Chicago, IL" />
          {originNoGo && <p className="cap-warn" role="status">We do not travel to {originNoGo}</p>}
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('dest')}>Destination (city, ST or zone)</label>
          <CityInput id={id('dest')} value={v.destination} onChange={setDestination} onPick={(o) => setDestination(`${o.city}, ${o.state}`)} placeholder="Leave empty to go anywhere" />
          {destNoGo && <p className="cap-warn" role="status">We do not travel to {destNoGo}</p>}
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('ozip')}>Pickup ZIP (for copy and paste)</label>
          <input id={id('ozip')} inputMode="numeric" style={inputStyle} placeholder="60601" {...field('originZip')} />
          {!isValidZip(v.originZip) && <p className="cap-warn" role="status">A ZIP is 5 digits (or 5+4). It will still save.</p>}
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('dzip')}>Drop ZIP (optional)</label>
          <input
            id={id('dzip')} inputMode="numeric" disabled={!hasDestination}
            style={{ ...inputStyle, ...(hasDestination ? {} : { opacity: 0.55, cursor: 'not-allowed' }) }} placeholder="75201" {...field('destinationZip')}
          />
          {hasDestination && !isValidZip(v.destinationZip) && <p className="cap-warn" role="status">A ZIP is 5 digits (or 5+4). It will still save.</p>}
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('oradius')}>Pickup radius (miles)</label>
          <input id={id('oradius')} inputMode="numeric" style={inputStyle} placeholder="50" {...field('originRadiusMi')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('dradius')}>Destination radius (miles, optional)</label>
          <input
            id={id('dradius')} inputMode="numeric" disabled={!hasDestination} aria-describedby={hasDestination ? undefined : id('dradius-hint')}
            style={{ ...inputStyle, ...(hasDestination ? {} : { opacity: 0.55, cursor: 'not-allowed' }) }} placeholder="50" {...field('destinationRadiusMi')}
          />
          {!hasDestination && <p id={id('dradius-hint')} style={{ margin: '4px 0 0', fontSize: 11.5, color: 'var(--tms-muted)' }}>Enter a destination to use a radius</p>}
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('puf')}>Pickup time from</label>
          <input id={id('puf')} type="time" style={inputStyle} {...field('pickupTimeFrom')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('put')}>Pickup time to</label>
          <input id={id('put')} type="time" style={inputStyle} {...field('pickupTimeTo')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('delf')}>Delivery time from</label>
          <input id={id('delf')} type="time" style={inputStyle} {...field('deliveryTimeFrom')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('delt')}>Delivery time to</label>
          <input id={id('delt')} type="time" style={inputStyle} {...field('deliveryTimeTo')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('equip')}>Equipment *</label>
          <select id={id('equip')} style={inputStyle} value={v.equipment} onChange={(e) => pickEquipment(e.target.value)}>
            {equipmentOptions.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('type')}>Load type</label>
          <select id={id('type')} style={inputStyle} {...field('loadType')}>
            <option value="FULL">Full</option>
            <option value="PARTIAL">Partial</option>
          </select>
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('len')}>Length (ft) *</label>
          <input id={id('len')} inputMode="numeric" style={inputStyle} placeholder="53" {...field('lengthFt')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('wt')}>Maximum weight (lbs)</label>
          <input id={id('wt')} inputMode="numeric" style={inputStyle} placeholder="45,000" {...field('weightLbs')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('rate')}>Min. rate / mile ($)</label>
          <input id={id('rate')} inputMode="decimal" style={inputStyle} placeholder="2.50" {...field('minRatePerMile')} />
        </div>
        <div>
          <label style={labelStyle} htmlFor={id('driver')}>Driver (optional)</label>
          <select id={id('driver')} style={inputStyle} {...field('driverId')}>
            <option value="">No driver linked</option>
            {activeDrivers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <label style={labelStyle} htmlFor={id('comments')}>Comments</label>
          <textarea id={id('comments')} rows={2} style={{ ...inputStyle, height: 'auto', padding: 8, resize: 'vertical' }} {...field('comments')} />
        </div>
        <p style={{ gridColumn: '1 / -1', margin: 0, fontSize: 12, color: 'var(--tms-muted)' }}>
          A card can be offered for up to {CAPACITY_MAX_SPAN_DAYS} days.
        </p>
        {error && <p role="alert" style={{ gridColumn: '1 / -1', margin: 0, fontSize: 12.5, color: 'var(--tms-badge-red)' }}>{error}</p>}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
      <section aria-label="Screenshots" style={{ marginTop: 14 }}>
        <div style={labelStyle}>Screenshots</div>
        {shotsPanel ?? <p style={{ margin: 0, fontSize: 12, color: 'var(--tms-muted)' }}>Add the card first, then you can paste or upload screenshots of the options found for it.</p>}
      </section>
    </TmsDialog>
  )
}
