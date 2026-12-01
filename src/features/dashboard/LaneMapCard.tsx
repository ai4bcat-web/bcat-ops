/**
 * Load activity by region: a US map of where the period's loads started and ended, with the busiest state-to-state
 * lanes drawn as arcs. The loads are the board rows picked up in the period (the same window read the Shipments
 * pages use), placed by pickup and delivery state; see src/lib/dashboardPanels.ts. Map shapes are the Census state
 * boundaries from us-atlas, drawn by d3-geo, lazy-loaded as their own chunk (no tiles, no key, no network).
 */
import { useEffect, useMemo, useState } from 'react'
import { geoAlbersUsa, geoPath, type GeoProjection } from 'd3-geo'
import { feature } from 'topojson-client'
import type { Topology } from 'topojson-specification'
import type { FeatureCollection } from 'geojson'
import { MapPinned } from 'lucide-react'
import { useShipments } from '@/hooks/useShipments'
import { monthsCovering } from '@/lib/shipmentWindows'
import { arcPath, laneMapFrom, type LaneRow } from '@/lib/dashboardPanels'
import { DashCard } from './DashCard'

const W = 590
const H = 330

type Pt = readonly [number, number]

export function LaneMapCard({ from, to, periodName }: { from: string; to: string; periodName: string }) {
  const months = useMemo(() => monthsCovering(from, to, 0), [from, to])
  const { shipments, loading } = useShipments({ kind: 'window', months, financials: false })
  const data = useMemo(() => laneMapFrom(shipments as unknown as LaneRow[], from, to), [shipments, from, to])

  const [paths, setPaths] = useState<string[]>([])
  const [projection, setProjection] = useState<GeoProjection | null>(null)
  useEffect(() => {
    let alive = true
    import('us-atlas/states-10m.json')
      .then((mod) => {
        if (!alive) return
        const topo = (mod.default ?? mod) as unknown as Topology
        const fc = feature(topo, topo.objects.states) as unknown as FeatureCollection
        const proj = geoAlbersUsa().fitSize([W, H], fc)
        const path = geoPath(proj)
        setProjection(() => proj)
        setPaths(fc.features.map((f) => path(f) ?? '').filter(Boolean))
      })
      .catch((err) => console.error('[LaneMapCard] failed to load US map', err))
    return () => { alive = false }
  }, [])

  const at = useMemo(() => {
    const m = new Map<string, Pt>()
    if (!projection) return m
    for (const n of data.nodes) {
      const xy = projection([n.lon, n.lat])
      if (xy) m.set(n.state, [xy[0], xy[1]])
    }
    return m
  }, [projection, data.nodes])

  const maxLoads = Math.max(1, ...data.nodes.map((n) => n.loads))
  const maxLane = Math.max(1, ...data.arcs.map((a) => a.loads))
  const waiting = loading && shipments.length === 0
  const top = data.arcs[0]
  return (
    <DashCard label="Load activity by region" icon={<MapPinned size={16} />} accent="var(--tms-chart-1)" testId="dash-lane-map" ariaBusy={waiting} hint={`Loads picked up ${periodName.toLowerCase()}, by pickup and delivery state`}>
      <div className="dash-map">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Map of ${data.placed} loads picked up ${periodName.toLowerCase()}${top ? `, busiest lane ${top.from} to ${top.to} with ${top.loads}` : ''}`} style={{ display: 'block', width: '100%', height: 'auto' }}>
          <defs>
            <filter id="dash-map-glow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="3.2" result="b" />
              <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
            </filter>
          </defs>
          {paths.map((d, i) => <path key={i} d={d} fill="var(--tms-map-land)" stroke="var(--tms-map-edge)" strokeWidth={0.7} strokeLinejoin="round" />)}
          {data.arcs.map((a) => {
            const p = at.get(a.from)
            const q = at.get(a.to)
            if (!p || !q) return null
            return (
              <path key={`${a.from}>${a.to}`} d={arcPath(p, q)} fill="none" stroke="var(--tms-map-arc)" strokeOpacity={0.55 + 0.4 * (a.loads / maxLane)} strokeWidth={0.9 + 1.8 * (a.loads / maxLane)} strokeLinecap="round">
                <title>{`${a.from} to ${a.to}: ${a.loads} load${a.loads === 1 ? '' : 's'}`}</title>
              </path>
            )
          })}
          {data.nodes.map((n) => {
            const p = at.get(n.state)
            if (!p) return null
            const r = 3 + 6 * Math.sqrt(n.loads / maxLoads)
            return (
              <g key={n.state}>
                <circle cx={p[0]} cy={p[1]} r={r} fill="var(--tms-map-dot)" fillOpacity={0.9} filter="url(#dash-map-glow)">
                  <title>{`${n.state}: ${n.loads} load${n.loads === 1 ? '' : 's'} start or end here`}</title>
                </circle>
                <circle cx={p[0]} cy={p[1]} r={Math.max(1.6, r * 0.38)} fill="var(--tms-map-core)" />
              </g>
            )
          })}
        </svg>
        {!waiting && data.placed === 0 ? <div className="dash-map-empty">No loads picked up {periodName.toLowerCase()} yet.</div> : null}
      </div>
      <div className="dash-panel-note">
        {data.placed} load{data.placed === 1 ? '' : 's'} picked up {periodName.toLowerCase()}, by pickup and delivery state
        {data.unplaced > 0 ? ` · ${data.unplaced} left off, no state on file` : ''}.
      </div>
    </DashCard>
  )
}
