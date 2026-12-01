const C = 60
export const R_OUT = 56
export const R_IN = 37

/** SVG path of one ring segment from `a0` to `a1` (turns, 0 at 12 o'clock, clockwise). */
export function ringSegmentPath(a0: number, a1: number, rOut = R_OUT, rIn = R_IN): string {
  const pt = (t: number, r: number) => [C + r * Math.sin(t * 2 * Math.PI), C - r * Math.cos(t * 2 * Math.PI)]
  const [x0, y0] = pt(a0, rOut)
  const [x1, y1] = pt(a1, rOut)
  const [x2, y2] = pt(a1, rIn)
  const [x3, y3] = pt(a0, rIn)
  const large = a1 - a0 > 0.5 ? 1 : 0
  const f = (n: number) => n.toFixed(3)
  return `M ${f(x0)} ${f(y0)} A ${rOut} ${rOut} 0 ${large} 1 ${f(x1)} ${f(y1)} L ${f(x2)} ${f(y2)} A ${rIn} ${rIn} 0 ${large} 0 ${f(x3)} ${f(y3)} Z`
}
