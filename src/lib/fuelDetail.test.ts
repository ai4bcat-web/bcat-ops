import { describe, expect, it } from 'vitest'
import { fuelDetail, fuelPeriod, monthlyCpg, weeklyCpg, type FuelDetailTx } from './fuelDetail'

const diesel = (transactionDate: string, amount: number, quantity: number): FuelDetailTx => ({ transactionDate, amount, quantity, fuelType: 'ULSD', itemCategory: 'FUEL' })
const def = (transactionDate: string, amount: number, quantity: number): FuelDetailTx => ({ transactionDate, amount, quantity, fuelType: 'DEFD', itemCategory: 'FUEL' })

describe('fuelPeriod', () => {
  it('counts DEF in spend but not in gallons or cost per gallon, and skips non-fuel lines', () => {
    const p = fuelPeriod([
      diesel('2026-12-01', 300, 100), def('2026-12-01', 50, 10), { transactionDate: '2026-12-01', amount: 15, fuelType: 'SCALE', itemCategory: 'SCALE', quantity: 1 },
    ], '2026-12-01', '2026-12-31')
    expect(p.spend).toBe(350)
    expect(p.gallons).toBe(100)
    expect(p.cpg).toBe(3)
  })
  it('has no cost per gallon without diesel', () => {
    expect(fuelPeriod([def('2026-12-01', 50, 10)], '2026-12-01', '2026-12-31').cpg).toBeNull()
  })
})

describe('fuelDetail', () => {
  // Tue 2026-12-22: week starts Sun 12-20; last week 12-13..12-15 is the same three days; month 12-01..12-22 vs 11-01..11-22.
  const txs = [
    diesel('2026-12-21', 200, 50), diesel('2026-12-14', 100, 40), diesel('2026-12-17', 999, 999),
    diesel('2026-12-05', 400, 100), diesel('2026-11-10', 500, 200), diesel('2026-11-28', 777, 777),
  ]
  const d = fuelDetail(txs, '2026-12-22')
  it('compares the week to the same days last week', () => {
    expect(d.week.cur.spend).toBe(200)
    expect(d.week.prev.spend).toBe(100)
  })
  it('compares the month to the same days last month', () => {
    expect(d.month.cur.spend).toBe(200 + 100 + 999 + 400)
    expect(d.month.prev.spend).toBe(500)
    expect(d.month.prev.cpg).toBe(2.5)
  })
})

describe('trends', () => {
  const txs = [diesel('2026-12-21', 200, 50), diesel('2026-12-10', 120, 40), diesel('2026-11-15', 90, 30)]
  it('weekly cost per gallon skips weeks with no diesel and marks this week partial', () => {
    const w = weeklyCpg(txs, '2026-12-22', 4)
    expect(w.map((p) => p.value)).toEqual([3, 4])
    expect(w[w.length - 1].partial).toBe(true)
  })
  it('monthly cost per gallon, oldest first', () => {
    const m = monthlyCpg(txs, '2026-12-22', 3)
    expect(m.map((p) => p.key)).toEqual(['2026-11', '2026-12'])
    expect(m[0].value).toBe(3)
  })
})
