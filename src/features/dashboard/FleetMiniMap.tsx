import { useEffect, useMemo, useRef, useState } from 'react'
import { geoAlbersUsa, geoPath, type GeoProjection } from 'd3-geo'
import { feature } from 'topojson-client'
import type { Topology } from 'topojson-specification'
import type { FeatureCollection } from 'geojson'
import { Plus, Minus, Maximize2 } from 'lucide-react'
import type { TruckLocation } from '@/lib/apiClient'
import { clusterPoints, labelLine, placeLabels, LABEL_FONT } from '@/lib/mapLabels'
import type { TruckState } from '@/lib/truckPositions'

const W = 590, H = 360
const MIN_K = 1, MAX_K = 14

const isMoving = (loc: TruckLocation) =>
  (loc.motion ?? '').toLowerCase() === 'driving' || (typeof loc.speed === 'number' && loc.speed > 1)

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))

/** A pin the caller places itself, coloured by how soon, over the same map. */
export interface MapMarker {
  id: string
  lat: number
  lon: number
  tone: 'now' | 'soon' | 'later'
  label: string
  /** Placed at the middle of its state, not the city. */
  approx?: boolean
}

const MARKER_FILL: Record<MapMarker['tone'], string> = {
  now: 'var(--tms-badge-red)',
  soon: 'var(--tms-badge-orange)',
  later: 'var(--tms-primary)',
}

/** A truck drawn with its number on the map. */
export interface LabelledTruck { id: string; unit: string; lat: number; lon: number; state: TruckState; title: string }

const TRUCK_FILL: Record<TruckState, string> = {
  moving: 'var(--tms-badge-green)',
  stopped: 'var(--tms-map-dot)',
  stale: 'var(--tms-chart-9)',
}
const CLUSTER_RADIUS = 18

/**
 * Real US map (Census state boundaries) with each truck's last-known position as a dot,
 * pan + zoom enabled (scroll / buttons to zoom toward the cursor, drag to pan) so trucks
 * clustered in one city can be separated. us-atlas TopoJSON + d3-geo Albers-USA — free,
 * no tiles, no API key. Map data lazy-loaded as its own chunk.
 */
export function FleetMiniMap({ locations = [], markers, selectedMarkerId, onMarkerClick, trucks, focus }: {
  /** Draws these trucks with their numbers instead of `locations`, and leaves the scroll wheel to the page. */
  trucks?: LabelledTruck[]
  /** Zoom in on one of `trucks`; `at` changes on every request so asking twice works. */
  focus?: { id: string; at: number } | null
  locations?: TruckLocation[]
  markers?: MapMarker[]
  selectedMarkerId?: string | null
  onMarkerClick?: (id: string) => void
}) {
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [statePaths, setStatePaths] = useState<string[]>([])
  const [projection, setProjection] = useState<GeoProjection | null>(null)
  // View transform on the map group: screen = translate(x,y) · scale(k).
  const [t, setT] = useState({ k: 1, x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ x: number; y: number } | null>(null)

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
        setStatePaths(fc.features.map((f) => path(f) ?? '').filter(Boolean))
      })
      .catch((err) => console.error('[FleetMiniMap] failed to load US map', err))
    return () => { alive = false }
  }, [])

  const dots = useMemo(() => {
    if (!projection) return []
    return locations
      .filter((l) => typeof l.lat === 'number' && typeof l.lon === 'number')
      .map((l) => {
        const xy = projection([l.lon as number, l.lat as number])
        return xy ? { id: l.truckId, unit: l.unitNumber, x: xy[0], y: xy[1], moving: isMoving(l) } : null
      })
      .filter((d): d is { id: string; unit: string; x: number; y: number; moving: boolean } => d !== null)
  }, [projection, locations])

  const pins = useMemo(() => {
    if (!projection || !markers) return []
    return markers
      .map((m) => {
        const xy = projection([m.lon, m.lat])
        return xy ? { ...m, x: xy[0], y: xy[1] } : null
      })
      .filter((p): p is MapMarker & { x: number; y: number } => p !== null)
  }, [projection, markers])

  const labelled = !!trucks
  const placed = useMemo(
    () => (projection && trucks
      ? trucks.flatMap((truck) => {
          const xy = projection([truck.lon, truck.lat])
          return xy ? [{ truck, x: xy[0], y: xy[1] }] : []
        })
      : []),
    [projection, trucks],
  )
  // Clusters and labels are worked out in screen units, so zooming in pulls trucks apart and text stays one size.
  const labels = useMemo(
    () => placeLabels(
      clusterPoints(placed.map((p) => ({ id: p.truck.id, text: p.truck.unit, x: t.x + p.x * t.k, y: t.y + p.y * t.k })), CLUSTER_RADIUS),
      W, H,
    ),
    [placed, t],
  )
  const centreOn = (x: number, y: number, k: number) => setT({ k, x: W / 2 - x * k, y: H / 2 - y * k })

  // Applied during render (not in an effect) once the map can place the truck asked for.
  const [focusedAt, setFocusedAt] = useState(0)
  const target = focus && focus.at !== focusedAt ? placed.find((p) => p.truck.id === focus.id) : undefined
  if (focus && target) {
    setFocusedAt(focus.at)
    centreOn(target.x, target.y, Math.max(t.k, 8))
  }

  // Pointer (client) → SVG viewBox coordinates.
  const toSvg = (clientX: number, clientY: number) => {
    const r = svgRef.current?.getBoundingClientRect()
    if (!r) return { x: 0, y: 0 }
    return { x: ((clientX - r.left) / r.width) * W, y: ((clientY - r.top) / r.height) * H }
  }

  // Zoom by `factor` keeping the point (sx,sy in SVG coords) fixed under the cursor.
  const zoomAt = (factor: number, sx: number, sy: number) => {
    setT((prev) => {
      const k = clamp(prev.k * factor, MIN_K, MAX_K)
      if (k === prev.k) return prev
      // group coord under the cursor stays put: sx = x + gx*k  →  x' = sx - gx*k'
      const gx = (sx - prev.x) / prev.k
      const gy = (sy - prev.y) / prev.k
      let x = sx - gx * k
      let y = sy - gy * k
      if (k === 1) { x = 0; y = 0 }
      return { k, x, y }
    })
  }

  // Non-passive wheel listener so preventDefault stops page scroll while zooming.
  useEffect(() => {
    const el = svgRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      // On a labelled map only a pinch (or Ctrl + scroll) zooms, so scrolling the page past it still works.
      if (labelled && !e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const { x, y } = toSvg(e.clientX, e.clientY)
      zoomAt(e.deltaY < 0 ? 1.2 : 1 / 1.2, x, y)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [labelled])

  const onPointerDown = (e: React.PointerEvent) => {
    if (t.k <= 1) return
    drag.current = { x: e.clientX, y: e.clientY }
    setDragging(true)
    ;(e.target as Element).setPointerCapture?.(e.pointerId)
  }
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current || !svgRef.current) return
    const r = svgRef.current.getBoundingClientRect()
    const dx = ((e.clientX - drag.current.x) / r.width) * W
    const dy = ((e.clientY - drag.current.y) / r.height) * H
    drag.current = { x: e.clientX, y: e.clientY }
    setT((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }))
  }
  const endDrag = () => {
    drag.current = null
    setDragging(false)
  }

  const zoomBtn = (factor: number) => zoomAt(factor, W / 2, H / 2)
  const reset = () => setT({ k: 1, x: 0, y: 0 })

  const ctrlBtn: React.CSSProperties = {
    width: 26, height: 26, display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'var(--tms-card)', border: '1px solid var(--tms-border)', borderRadius: 6,
    color: 'var(--tms-text-2)', cursor: 'pointer', padding: 0,
  }
  const k = t.k

  return (
    <div style={{ padding: labelled ? 0 : 12 }}>
      <div style={{ position: 'relative' }}>
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`} width="100%"
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerLeave={endDrag}
          style={{ display: 'block', borderRadius: 8, background: 'var(--tms-bg)', border: '1px solid var(--tms-border)',
            cursor: k > 1 ? (dragging ? 'grabbing' : 'grab') : 'default', touchAction: labelled && k <= 1 ? 'pan-y' : 'none' }}
          role={labelled ? 'group' : 'img'} aria-label={labelled ? 'Truck map' : 'Fleet map'}
        >
          {statePaths.length === 0 ? (
            <text x={W / 2} y={H / 2} textAnchor="middle" fontSize={13} fill="var(--tms-muted)">Loading map…</text>
          ) : (
            <g transform={`translate(${t.x} ${t.y}) scale(${k})`}>
              {statePaths.map((d, i) => (
                <path key={i} d={d} style={labelled ? { fill: 'var(--tms-map-land)', stroke: 'var(--tms-map-edge)' } : { fill: 'var(--tms-surface-hover)', stroke: 'var(--tms-border)' }} strokeWidth={0.6 / k} strokeLinejoin="round" />
              ))}
              {!markers && !labelled && dots.map((d) => (
                <g key={d.id} transform={`translate(${d.x} ${d.y})`}>
                  <title>{`#${d.unit}${d.moving ? ' · driving' : ' · stopped'}`}</title>
                  <circle r={6.5 / k} style={{ fill: d.moving ? 'var(--tms-primary-tint)' : 'var(--tms-surface-hover)' }} />
                  <circle r={3.5 / k} style={{ fill: d.moving ? 'var(--tms-primary)' : 'var(--tms-muted)', stroke: 'var(--tms-card)' }} strokeWidth={1 / k} />
                </g>
              ))}
              {pins.map((p) => {
                const selected = p.id === selectedMarkerId
                return (
                  <g
                    key={p.id}
                    transform={`translate(${p.x} ${p.y})`}
                    style={{ cursor: onMarkerClick ? 'pointer' : undefined }}
                    onClick={onMarkerClick ? (e) => { e.stopPropagation(); onMarkerClick(p.id) } : undefined}
                    data-testid={`map-pin-${p.id}`}
                  >
                    <title>{p.label}{p.approx ? ' (state centre)' : ''}</title>
                    {selected ? <circle r={11 / k} style={{ fill: 'none', stroke: MARKER_FILL[p.tone] }} strokeWidth={2 / k} /> : null}
                    <circle r={5 / k} style={{ fill: MARKER_FILL[p.tone], stroke: 'var(--tms-card)' }} strokeWidth={1.2 / k} opacity={p.approx ? 0.6 : 1} />
                  </g>
                )
              })}
            </g>
          )}
          {statePaths.length > 0 && labels.map(({ cluster, box, rows }) => {
            const inside = placed.filter((p) => cluster.points.some((c) => c.id === p.truck.id))
            const has = (s: TruckState) => inside.some((p) => p.truck.state === s)
            const fill = TRUCK_FILL[has('moving') ? 'moving' : has('stopped') ? 'stopped' : 'stale']
            const mid = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length
            return (
              <g
                key={cluster.points.map((p) => p.id).join()}
                onClick={() => centreOn(mid(inside.map((p) => p.x)), mid(inside.map((p) => p.y)), clamp(k * 3, MIN_K, MAX_K))}
                style={{ cursor: 'pointer' }}
                data-testid="truck-cluster"
              >
                <title>{inside.map((p) => p.truck.title).join('\n')}</title>
                <line x1={cluster.x} y1={cluster.y} x2={clamp(cluster.x, box.x, box.x + box.w)} y2={clamp(cluster.y, box.y, box.y + box.h)} style={{ stroke: fill }} strokeWidth={1.2} />
                <circle cx={cluster.x} cy={cluster.y} r={5} style={{ fill, stroke: 'var(--tms-card)' }} strokeWidth={1.4} />
                <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={4} style={{ fill: 'var(--tms-card)', stroke: fill }} strokeWidth={1.6} />
                {rows.map((row, i) => (
                  <text key={row} {...labelLine(box, i)} xmlSpace="preserve" fontSize={LABEL_FONT} fontWeight={700} style={{ fill: 'var(--tms-text)', fontFamily: 'var(--font-mono)' }}>{row}</text>
                ))}
              </g>
            )
          })}
        </svg>

        {/* Zoom controls */}
        {statePaths.length > 0 && (
          <div style={{ position: 'absolute', top: 8, right: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <button onClick={() => zoomBtn(1.4)} style={ctrlBtn} aria-label="Zoom in" title="Zoom in"><Plus size={14} /></button>
            <button onClick={() => zoomBtn(1 / 1.4)} style={ctrlBtn} aria-label="Zoom out" title="Zoom out" disabled={k <= 1}><Minus size={14} /></button>
            <button onClick={reset} style={{ ...ctrlBtn, opacity: k > 1 ? 1 : 0.5 }} aria-label="Reset zoom" title="Reset" disabled={k <= 1}><Maximize2 size={13} /></button>
          </div>
        )}
      </div>
      {labelled ? null : projection && markers && pins.length === 0 ? (
        <div style={{ fontSize: 11.5, color: 'var(--tms-muted)', textAlign: 'center', marginTop: 6 }}>Nothing to plot</div>
      ) : projection && !markers && dots.length === 0 ? (
        <div style={{ fontSize: 11.5, color: 'var(--tms-muted)', textAlign: 'center', marginTop: 6 }}>No GPS coordinates yet</div>
      ) : statePaths.length > 0 && (
        <div style={{ fontSize: 11, color: 'var(--tms-muted)', textAlign: 'center', marginTop: 6 }}>Scroll to zoom · drag to pan</div>
      )}
    </div>
  )
}
