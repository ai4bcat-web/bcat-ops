import { describe, expect, it } from 'vitest'
import { calcTruckDays, dieselPrice, loadDays } from './truckDayProfit'

const trucks = [{ truckId: 't1', unitNumber: '27', driverId: 'd1', driverName: 'Sam' }]
const base = {
  range: { start: '2026-12-22', end: '2026-12-23' }, today: '2026-12-28', trucks, driverTruck: {},
  loads: [], mileage: [], fuel: [], clock: [], hourlyRate: () => 30, fixedPerDay: () => 50,
}

describe('loadDays', () => {
  it('spreads a load over pickup day through delivery day', () => {
    expect(loadDays({ pickupAppt: '2026-12-22T15:00:00Z', deliveryAppt: '2026-12-23T15:00:00Z' })).toEqual(['2026-12-22', '2026-12-23'])
  })
  it('keeps a same-day load on one day and a stale pickup on the delivery day', () => {
    expect(loadDays({ pickupAppt: '2026-12-23T14:00:00Z', deliveryAppt: '2026-12-23T20:00:00Z' })).toEqual(['2026-12-23'])
    expect(loadDays({ pickupAppt: '2026-12-01', deliveryAppt: '2026-12-23' })).toEqual(['2026-12-23'])
  })
})

describe('dieselPrice', () => {
  it('is the fuel-card average per gallon, ignoring DEF and old rows', () => {
    const fuel = [
      { transactionDate: '2026-12-20', amount: 400, quantity: 100, itemCategory: 'FUEL', fuelType: 'ULSD' },
      { transactionDate: '2026-12-21', amount: 300, quantity: 100, itemCategory: 'FUEL', fuelType: 'ULSD' },
      { transactionDate: '2026-12-21', amount: 90, quantity: 10, itemCategory: 'FUEL', fuelType: 'DEFD' },
      { transactionDate: '2026-10-01', amount: 900, quantity: 100, itemCategory: 'FUEL', fuelType: 'ULSD' },
    ]
    expect(dieselPrice(fuel, '2026-12-28')).toBe(3.5)
  })
})

describe('calcTruckDays', () => {
  it('pro-rates a two-day load, prices diesel from the card average and pays the driver by the hour', () => {
    const r = calcTruckDays({
      ...base,
      loads: [{ id: 'a', rate: 100_000, pickupAppt: '2026-12-22T15:00:00Z', deliveryAppt: '2026-12-23T15:00:00Z', truckId: 't1' }],
      mileage: [{ truckId: 't1', periodStart: '2026-12-22', periodType: 'DAY', miles: 200, gallons: 40 }, { truckId: 't1', periodStart: '2026-12-23', periodType: 'DAY', miles: 100 }],
      fuel: [{ transactionDate: '2026-12-20', amount: 400, quantity: 100, itemCategory: 'FUEL', fuelType: 'ULSD' }],
      clock: [{ driverId: 'd1', workDate: '2026-12-22', minutes: 600 }, { driverId: 'd1', workDate: '2026-12-23', minutes: 300 }],
    })
    const [d22, d23] = r.days
    expect(d22.revenue).toBe(500)
    expect(d22.fuel).toBe(160) // 40 gal × $4.00
    expect(d22.driverCost).toBe(300)
    expect(d22.profit).toBe(-10) // 500 − 160 − 300 − 50
    expect(d22.verdict).toBe('LOSS')
    expect(d22.revenuePerHour).toBe(50)
    expect(d23.gallonsEstimated).toBe(true) // no gallons that day: miles ÷ the truck's own MPG (5.0)
    expect(d23.fuel).toBe(80)
    expect(d23.profit).toBe(500 - 80 - 150 - 50)
    expect(d23.verdict).toBe('PROFIT')
  })

  it('flags a driving day with no clock hours', () => {
    const r = calcTruckDays({ ...base, mileage: [{ truckId: 't1', periodStart: '2026-12-22', periodType: 'DAY', miles: 150 }] })
    expect(r.days[0].noHours).toBe(true)
    expect(r.days[0].driverCost).toBe(0)
  })

  it('does not count revenue for days after today', () => {
    const r = calcTruckDays({ ...base, today: '2026-12-22', loads: [{ id: 'a', rate: 100_000, pickupAppt: '2026-12-22', deliveryAppt: '2026-12-23', truckId: 't1' }] })
    expect(r.days.map((d) => d.revenue)).toEqual([500])
  })

  it('attributes a load with no truck through its driver', () => {
    const r = calcTruckDays({ ...base, driverTruck: { d1: 't1' }, loads: [{ id: 'a', rate: 60_000, deliveryAppt: '2026-12-22', deliveryDriverId: 'd1' }] })
    expect(r.days[0].revenue).toBe(600)
  })

  it('gives each truck the days it ran when one driver picks a load up and another delivers it', () => {
    const two = [{ truckId: 't1', unitNumber: '27', driverId: 'd1', driverName: 'Sam' }, { truckId: 't2', unitNumber: '12', driverId: 'd2', driverName: 'Lee' }]
    const load = { id: 'a', ref: '20416', rate: 100_000, pickupAppt: '2026-12-22T15:00:00Z', deliveryAppt: '2026-12-23T15:00:00Z', pickupDriverId: 'd1', deliveryDriverId: 'd2' }
    const r = calcTruckDays({ ...base, trucks: two, driverTruck: { d1: 't1', d2: 't2' }, driverNames: { d1: 'Sam', d2: 'Lee' }, loads: [load], mileage: [
      { truckId: 't1', periodStart: '2026-12-22', periodType: 'DAY', miles: 100 }, { truckId: 't2', periodStart: '2026-12-23', periodType: 'DAY', miles: 100 }] })
    const t1 = r.days.find((d) => d.truckId === 't1' && d.date === '2026-12-22')!
    const t2 = r.days.find((d) => d.truckId === 't2' && d.date === '2026-12-23')!
    expect(t1.revenue).toBe(500)
    expect(t1.handoffs[0]).toMatchObject({ ref: '20416', role: 'PICKUP', pickupBy: 'Sam', deliveredBy: 'Lee', amount: 500 })
    expect(t2.revenue).toBe(500)
    expect(t2.handoffs[0].role).toBe('DELIVERY')
    expect(r.days.reduce((n, d) => n + d.revenue, 0)).toBe(1000)
  })

  it('splits a same-day handoff in half, and credits only our truck when the other driver is not in the fleet', () => {
    const two = [{ truckId: 't1', unitNumber: '27', driverId: 'd1' }, { truckId: 't2', unitNumber: '12', driverId: 'd2' }]
    const load = { id: 'a', rate: 80_000, pickupAppt: '2026-12-22T14:00:00Z', deliveryAppt: '2026-12-22T20:00:00Z', pickupDriverId: 'd1', deliveryDriverId: 'd2' }
    const same = calcTruckDays({ ...base, trucks: two, driverTruck: { d1: 't1', d2: 't2' }, loads: [load], mileage: [
      { truckId: 't1', periodStart: '2026-12-22', periodType: 'DAY', miles: 50 }, { truckId: 't2', periodStart: '2026-12-22', periodType: 'DAY', miles: 50 }] })
    expect(same.days.filter((d) => d.date === '2026-12-22').map((d) => d.revenue)).toEqual([400, 400])
    const oo = calcTruckDays({ ...base, trucks: [two[0]], driverTruck: { d1: 't1', d2: 'oo-truck' }, loads: [load] })
    expect(oo.days.find((d) => d.date === '2026-12-22')!.revenue).toBe(400) // the other half belongs to a truck outside this fleet
  })

  it('builds the fixed cost from labelled lines, largest first', () => {
    const r = calcTruckDays({
      ...base, mileage: [{ truckId: 't1', periodStart: '2026-12-22', periodType: 'DAY', miles: 100 }],
      fixedParts: () => [{ label: 'Insurance', amount: 20 }, { label: 'Truck loan', amount: 45 }, { label: 'Tolls', amount: 0 }],
    })
    expect(r.days[0].fixed).toBe(65)
    expect(r.days[0].fixedParts.map((p) => p.label)).toEqual(['Truck loan', 'Insurance'])
  })

  it('shows an idle weekday as a loss of its fixed costs, and skips an idle weekend or a retired truck', () => {
    // 2026-12-25 Fri, 12-26 Sat, 12-27 Sun, 12-28 Mon
    const wk = { ...base, range: { start: '2026-12-25', end: '2026-12-28' }, today: '2026-12-28' }
    const r = calcTruckDays({ ...wk, fixedParts: (_t: string, d: string) => (d === '2026-12-26' || d === '2026-12-27' ? [] : [{ label: 'Truck loan', amount: 100 }]) })
    expect(r.days.map((d) => d.date)).toEqual(['2026-12-25', '2026-12-28'])
    expect(r.days[0]).toMatchObject({ revenue: 0, fixed: 100, profit: -100, verdict: 'LOSS' })
    const retired = calcTruckDays({ ...wk, trucks: [{ ...trucks[0], active: false }] })
    expect(retired.days).toHaveLength(0)
  })

  it('counts weekend work on the Monday after, and spreads a Friday-to-Monday load over its weekdays only', () => {
    // 2026-12-25 Fri, 12-26 Sat, 12-27 Sun, 12-28 Mon
    const r = calcTruckDays({
      ...base, range: { start: '2026-12-25', end: '2026-12-28' }, today: '2026-12-29',
      loads: [{ id: 'a', rate: 100_000, pickupAppt: '2026-12-25T15:00:00Z', deliveryAppt: '2026-12-28T15:00:00Z', truckId: 't1' }],
      mileage: [{ truckId: 't1', periodStart: '2026-12-27', periodType: 'DAY', miles: 120, gallons: 24 }, { truckId: 't1', periodStart: '2026-12-28', periodType: 'DAY', miles: 80, gallons: 16 }],
      fuel: [{ transactionDate: '2026-12-20', amount: 400, quantity: 100, itemCategory: 'FUEL', fuelType: 'ULSD' }],
    })
    expect(r.days.map((d) => d.date)).toEqual(['2026-12-25', '2026-12-28'])
    expect(r.days.map((d) => d.revenue)).toEqual([500, 500]) // not 250 each across four calendar days
    expect(r.days[1].miles).toBe(200) // Sunday's 120 + Monday's 80
    expect(r.days[1].gallons).toBe(40)
  })

  it('puts a load delivered on a weekend on the Monday after', () => {
    const r = calcTruckDays({ ...base, range: { start: '2026-12-25', end: '2026-12-28' }, today: '2026-12-29', loads: [{ id: 'a', rate: 60_000, pickupAppt: '2026-12-26', deliveryAppt: '2026-12-26', truckId: 't1' }] })
    expect(r.days.find((d) => d.date === '2026-12-28')!.revenue).toBe(600)
  })
})
