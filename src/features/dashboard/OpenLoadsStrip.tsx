/**
 * The row of five tiles at the bottom of the dashboard's top block: open loads right now, by where each one is. The
 * counts are src/lib/dashboardOpenLoads.ts over the board's working set (the same read the Shipments board opens on),
 * so a tile equals that board's column. A tile opens the board.
 */
import { useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { CalendarCheck, MapPin, Package, PackageCheck, PackageSearch, Truck } from 'lucide-react'
import type { ReactNode } from 'react'
import { useShipments } from '@/hooks/useShipments'
import { openLoadCounts } from '@/lib/dashboardOpenLoads'

interface Tile { key: string; label: string; hint: string; value: number; icon: ReactNode; color: string }

export function OpenLoadsStrip() {
  const navigate = useNavigate()
  const { shipments, loading } = useShipments({ kind: 'working' })
  const c = useMemo(() => openLoadCounts(shipments), [shipments])
  const tiles: Tile[] = [
    { key: 'not-covered', label: 'Not covered yet', hint: 'Open loads nobody is hauling yet', value: c.notCovered, icon: <PackageSearch size={22} />, color: 'var(--tms-badge-orange)' },
    { key: 'booked', label: 'Booked', hint: 'Booked, planned or dispatched, not at the pickup yet', value: c.booked, icon: <CalendarCheck size={22} />, color: 'var(--tms-chart-6)' },
    { key: 'at-pickup', label: 'At pickup', hint: 'Loading at the shipper', value: c.atPickup, icon: <MapPin size={22} />, color: 'var(--tms-chart-4)' },
    { key: 'in-transit', label: 'In transit', hint: 'Picked up and on the road', value: c.inTransit, icon: <Truck size={22} />, color: 'var(--tms-chart-1)' },
    { key: 'at-delivery', label: 'At delivery', hint: 'Arrived, out for delivery or unloading', value: c.atDelivery, icon: <PackageCheck size={22} />, color: 'var(--tms-badge-green)' },
  ]
  const extra = [c.held > 0 ? `${c.held} on hold` : '', c.other > 0 ? `${c.other} draft or tender` : ''].filter(Boolean).join(' · ')
  return (
    <section className="dash-strip" aria-label="Open loads right now" data-testid="dash-open-loads">
      <div className="dash-strip-total">
        <span className="dash-strip-total-icon"><Package size={22} /></span>
        <span>
          <span className="dash-strip-total-value" data-testid="dash-open-total">{loading && shipments.length === 0 ? '—' : c.open}</span>
          <span className="dash-strip-total-label">open loads right now{extra ? ` · ${extra}` : ''}</span>
        </span>
      </div>
      {tiles.map((t) => (
        <button
          key={t.key}
          type="button"
          className="dash-strip-tile"
          title={t.hint}
          data-testid={`dash-open-${t.key}`}
          onClick={() => navigate('/tms/shipments')}
          style={{ ['--dash-accent' as string]: t.color }}
        >
          <span className="dash-strip-icon">{t.icon}</span>
          <span className="dash-strip-text">
            <span className="dash-strip-label">{t.label}</span>
            <span className="dash-strip-value">{loading && shipments.length === 0 ? '—' : t.value}</span>
          </span>
        </button>
      ))}
    </section>
  )
}
