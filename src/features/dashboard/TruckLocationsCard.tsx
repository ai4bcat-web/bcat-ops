/**
 * Truck locations: the fleet on a US map from the latest ELD fix of each truck, labelled with its unit number, with
 * the town of every truck listed underneath. Tap a truck below (or a label) to zoom to it.
 */
import { useEffect, useMemo, useState } from 'react'
import { formatDistanceToNow } from 'date-fns'
import { Truck } from 'lucide-react'
import { listTruckLocations, type TruckLocation } from '@/lib/apiClient'
import { canonicalUnit } from '@/lib/fleetGroups'
import { latestTruckPositions, truckPlace, truckState, type TruckState } from '@/lib/truckPositions'
import { useAppStore } from '@/store/useAppStore'
import { DashCard } from './DashCard'
import { FleetMiniMap, type LabelledTruck } from './FleetMiniMap'

const REFRESH_MS = 120_000

const STATE_WORD: Record<TruckState, string> = { moving: 'Moving', stopped: 'Stopped', stale: 'No recent signal' }

export function TruckLocationsCard() {
  const equipment = useAppStore((s) => s.equipment)
  const [locations, setLocations] = useState<TruckLocation[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [focus, setFocus] = useState<{ id: string; at: number } | null>(null)

  useEffect(() => {
    let alive = true
    const load = () => {
      listTruckLocations()
        .then((rows) => { if (alive) { setLocations(rows); setFailed(false); setNow(Date.now()) } })
        .catch((err) => { console.error('[TruckLocationsCard] could not load truck locations', err); if (alive) setFailed(true) })
    }
    load()
    const id = setInterval(load, REFRESH_MS)
    return () => { alive = false; clearInterval(id) }
  }, [])

  const trucks = useMemo(
    () => latestTruckPositions(locations ?? [], equipment).map((loc) => {
      const unit = canonicalUnit(loc.unitNumber)
      const state = truckState(loc, now)
      const place = truckPlace(loc)
      const seen = formatDistanceToNow(new Date(loc.locatedAt), { addSuffix: true })
      const truck: LabelledTruck & { place: string } = { id: loc.truckId, unit, lat: loc.lat, lon: loc.lon, state, place, title: `#${unit} · ${place} · ${STATE_WORD[state]} · ${seen}` }
      return truck
    }),
    [locations, equipment, now],
  )
  const moving = trucks.filter((t) => t.state === 'moving').length
  const silent = trucks.filter((t) => t.state === 'stale').length

  return (
    <DashCard label="Truck locations" icon={<Truck size={16} />} accent="var(--tms-chart-1)" testId="dash-truck-map" ariaBusy={locations === null && !failed} hint="Each truck's latest ELD position">
      <div className="dash-truckmap">
        <FleetMiniMap trucks={trucks} focus={focus} />
      </div>
      {trucks.length > 0 && (
        <div className="dash-truckmap-list">
          {trucks.map((t) => (
            <button key={t.id} type="button" className="dash-truckmap-chip" data-state={t.state} title={t.title} onClick={() => setFocus({ id: t.id, at: Date.now() })}>
              <span aria-hidden className="dash-truckmap-dot" />
              <b>#{t.unit}</b> {t.place}
            </button>
          ))}
        </div>
      )}
      <div className="dash-panel-note">
        {locations === null
          ? failed ? 'Could not load truck locations.' : 'Loading truck locations…'
          : trucks.length === 0
            ? 'No truck positions yet.'
            : `${trucks.length} truck${trucks.length === 1 ? '' : 's'} · ${moving} moving (green) · ${silent} with no signal for 2+ hours (grey)`}
      </div>
    </DashCard>
  )
}
