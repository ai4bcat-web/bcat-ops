import { describe, expect, it } from 'vitest'
import { clusterPoints, overlap, placeLabels } from './mapLabels'

const p = (id: string, x: number, y: number) => ({ id, text: id, x, y })

describe('clusterPoints', () => {
  it('groups trucks that land on the same spot and keeps distant ones apart', () => {
    const c = clusterPoints([p('1', 100, 100), p('2', 105, 102), p('3', 300, 100)], 18)
    expect(c.map((x) => x.points.length)).toEqual([2, 1])
  })
})

describe('placeLabels', () => {
  it('keeps neighbouring labels off each other and inside the map', () => {
    const labels = placeLabels(clusterPoints([p('423166', 380, 100), p('89510', 400, 112), p('3890', 392, 132), p('009', 585, 4)], 18), 590, 360)
    expect(labels).toHaveLength(4)
    for (const [i, a] of labels.entries()) {
      expect(a.box.x).toBeGreaterThanOrEqual(0)
      expect(a.box.x + a.box.w).toBeLessThanOrEqual(590)
      for (const b of labels.slice(i + 1)) expect(overlap(a.box, b.box)).toBe(0)
    }
  })

  it('wraps a big group three to a row and skips trucks panned off the map', () => {
    const many = ['5', '1', '4', '2'].map((id) => p(id, 200, 200))
    const labels = placeLabels(clusterPoints([...many, p('9', -50, 10)], 18), 590, 360)
    expect(labels).toHaveLength(1)
    expect(labels[0].rows).toEqual(['1  2  4', '5'])
  })
})
