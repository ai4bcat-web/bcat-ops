/**
 * Year-to-date pay roll-up: one line per driver per pay period, from the SAME statements the
 * settlement pages compute (so these figures can never disagree with a statement).
 *   Gross       = freight on the paid loads
 *   Deductions  = everything taken off: fixed charges, fuel card, one-offs, factoring fee, plus
 *                 debits (which come off the check at 100%)
 *   Credits     = bonuses / detention added at 100%
 *   Net         = what the driver is paid (the check amount, after the pay split)
 */
import type { DriverPayStatement } from '@/lib/driverPay'

export interface PayCell { gross: number; deductions: number; credits: number; net: number }
export interface PayLine { driverId: string; name: string; statement: DriverPayStatement }
export interface DriverYtd { driverId: string; name: string; total: PayCell; periods: Array<{ period: string } & PayCell> }

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
export const emptyCell = (): PayCell => ({ gross: 0, deductions: 0, credits: 0, net: 0 })

export function cellOf(s: DriverPayStatement): PayCell {
  return { gross: s.gross, deductions: r2(s.totalDeductions + s.totalDebits), credits: s.totalCredits, net: s.checkAmount }
}
export function addCell(a: PayCell, b: PayCell): PayCell {
  return { gross: r2(a.gross + b.gross), deductions: r2(a.deductions + b.deductions), credits: r2(a.credits + b.credits), net: r2(a.net + b.net) }
}

/** Fold per-period statements into one entry per driver (periods oldest→newest, totals across them). */
export function buildYtd(periods: string[], linesFor: (period: string) => PayLine[]): DriverYtd[] {
  const byDriver = new Map<string, DriverYtd>()
  for (const period of periods) {
    for (const line of linesFor(period)) {
      const cell = cellOf(line.statement)
      const cur = byDriver.get(line.driverId) ?? { driverId: line.driverId, name: line.name, total: emptyCell(), periods: [] }
      const existing = cur.periods.find((p) => p.period === period)
      if (existing) Object.assign(existing, addCell(existing, cell)) // a driver on two statements the same week
      else cur.periods.push({ period, ...cell })
      cur.total = addCell(cur.total, cell)
      byDriver.set(line.driverId, cur)
    }
  }
  return [...byDriver.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Pay-period starts from the one holding `fromDay` up to the one holding `today`. */
export function periodsBetween(firstStart: string, lastStart: string, step: (s: string) => string): string[] {
  const out: string[] = []
  for (let s = firstStart, guard = 0; s <= lastStart && guard < 80; s = step(s), guard++) out.push(s)
  return out
}
