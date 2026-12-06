/** Placing truck numbers on a small map: trucks that land on the same spot share one label, and labels keep apart. */

export interface MapPoint { id: string; text: string; x: number; y: number }
export interface PointCluster { x: number; y: number; points: MapPoint[] }
export interface Box { x: number; y: number; w: number; h: number }
export interface PlacedLabel { cluster: PointCluster; box: Box; rows: string[] }

export const LABEL_FONT = 12
const CHAR_W = 7.3
const LINE_H = 14
const PAD_X = 5
const PAD_Y = 3
const PER_ROW = 3

/** Points within `radius` of a cluster's centre join it. */
export function clusterPoints(points: readonly MapPoint[], radius: number): PointCluster[] {
  const out: PointCluster[] = []
  for (const p of [...points].sort((a, b) => a.x - b.x || a.y - b.y || a.id.localeCompare(b.id))) {
    const c = out.find((k) => Math.hypot(k.x - p.x, k.y - p.y) <= radius)
    if (!c) { out.push({ x: p.x, y: p.y, points: [p] }); continue }
    c.points.push(p)
    c.x += (p.x - c.x) / c.points.length
    c.y += (p.y - c.y) / c.points.length
  }
  return out
}

export const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

/** Each cluster on screen gets a label beside its dot, in the first spot that is clear of other labels and dots. */
export function placeLabels(clusters: readonly PointCluster[], width: number, height: number): PlacedLabel[] {
  const visible = clusters.filter((c) => c.x >= 0 && c.x <= width && c.y >= 0 && c.y <= height)
  const taken: Box[] = visible.map((c) => ({ x: c.x - 6, y: c.y - 6, w: 12, h: 12 }))
  const out: PlacedLabel[] = []
  // Biggest groups first: they are the hardest to fit.
  for (const cluster of [...visible].sort((a, b) => b.points.length - a.points.length)) {
    const names = cluster.points.map((p) => p.text).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    const rows: string[] = []
    for (let i = 0; i < names.length; i += PER_ROW) rows.push(names.slice(i, i + PER_ROW).join('  '))
    const w = Math.max(...rows.map((r) => r.length)) * CHAR_W + PAD_X * 2
    const h = rows.length * LINE_H + PAD_Y * 2
    const { x, y } = cluster
    const spots: Box[] = []
    for (const gap of [9, 26, 46]) {
      spots.push(
        { x: x + gap, y: y - h / 2, w, h }, { x: x - gap - w, y: y - h / 2, w, h },
        { x: x - w / 2, y: y - gap - h, w, h }, { x: x - w / 2, y: y + gap, w, h },
        { x: x + gap, y: y - gap - h, w, h }, { x: x + gap, y: y + gap, w, h },
        { x: x - gap - w, y: y - gap - h, w, h }, { x: x - gap - w, y: y + gap, w, h },
      )
    }
    const inside = spots.map((s) => ({ ...s, x: Math.max(1, Math.min(width - s.w - 1, s.x)), y: Math.max(1, Math.min(height - s.h - 1, s.y)) }))
    const cost = (s: Box) => taken.reduce((n, t) => n + overlap(s, t), 0)
    const box = inside.find((s) => cost(s) === 0) ?? inside.reduce((best, s) => (cost(s) < cost(best) ? s : best))
    taken.push(box)
    out.push({ cluster, box, rows })
  }
  return out
}

/** Where line `i` of a label's text sits. */
export const labelLine = (box: Box, i: number) => ({ x: box.x + PAD_X, y: box.y + PAD_Y + LINE_H * (i + 1) - 3 })
