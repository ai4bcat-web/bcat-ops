/**
 * Cash growth target: how much monthly profit it takes to grow cash by a chosen amount.
 *
 * Profit here is the dashboard's: Ivan fleet net + owner operators + Amazon + brokerage. The monthly costs the
 * app does not carry (overhead) come out of it, plus any other cash that leaves the account (draws, taxes, loan
 * payments). What is left is the month's cash growth, assuming receivables and payables hold at their usual level.
 */
export interface MonthProfit {
  month: string // YYYY-MM
  ivan: number
  ownerOp: number
  amazon: number
  brokerage: number
}

export const GROWTH_TARGETS = [10_000, 15_000, 20_000] as const

export const totalProfit = (m: MonthProfit): number => m.ivan + m.ownerOp + m.amazon + m.brokerage

export interface TargetRow {
  growth: number
  /** Monthly profit that delivers `growth` after overhead and other cash out. */
  profitNeeded: number
  /** Trailing average profit minus what is needed: positive = ahead of target. */
  gap: number
  onTrack: boolean
}

export interface CashGrowthModel {
  months: Array<MonthProfit & { total: number; cashGrowth: number }>
  /** Average total profit over the months given (0 when there are none). */
  avgProfit: number
  /** Average monthly cash growth at the current overhead / other cash out. */
  avgCashGrowth: number
  rows: TargetRow[]
  /** The smallest profit that keeps cash flat. */
  breakEven: number
}

export function cashGrowthModel(months: readonly MonthProfit[], overhead: number, otherOut: number): CashGrowthModel {
  const fixed = overhead + otherOut
  const withTotals = months.map((m) => {
    const total = totalProfit(m)
    return { ...m, total, cashGrowth: total - fixed }
  })
  const avgProfit = withTotals.length ? withTotals.reduce((s, m) => s + m.total, 0) / withTotals.length : 0
  const rows = GROWTH_TARGETS.map((growth) => {
    const profitNeeded = fixed + growth
    const gap = avgProfit - profitNeeded
    return { growth, profitNeeded, gap, onTrack: withTotals.length > 0 && gap >= 0 }
  })
  return { months: withTotals, avgProfit, avgCashGrowth: avgProfit - fixed, rows, breakEven: fixed }
}
