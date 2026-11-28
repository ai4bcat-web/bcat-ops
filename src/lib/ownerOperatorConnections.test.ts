import { describe, expect, it } from 'vitest'
import { connectionGaps, fuelCardWarning, hasFuelCard, hasMotiveLink, isOwnerOperatorDriver, motiveIdWarning } from './ownerOperatorConnections'

const oo = { active: true, type: 'driver', fleetGroup: 'OWNER_OPERATOR', driverType: 'OWNER_OPERATOR', motiveDriverId: null } as const
const TODAY = '2026-11-28'

describe('isOwnerOperatorDriver', () => {
  it('is true for owner operators and Amazon drivers, false for company drivers, inactive drivers and brokers', () => {
    expect(isOwnerOperatorDriver(oo)).toBe(true)
    expect(isOwnerOperatorDriver({ ...oo, fleetGroup: 'AMAZON', driverType: null })).toBe(true)
    expect(isOwnerOperatorDriver({ ...oo, fleetGroup: 'LOCAL', driverType: 'COMPANY' })).toBe(false)
    expect(isOwnerOperatorDriver({ ...oo, active: false })).toBe(false)
    expect(isOwnerOperatorDriver({ ...oo, type: 'broker' })).toBe(false)
  })
})

describe('connectionGaps', () => {
  it('flags both when nothing is connected', () => {
    const gaps = connectionGaps({ driver: oo, setting: undefined, todayIso: TODAY })
    expect(gaps.map((g) => g.key)).toEqual(['motive', 'fuel_card'])
  })

  it('clears Motive with a driver id, and the card with a pay-setting card', () => {
    const gaps = connectionGaps({ driver: { ...oo, motiveDriverId: 3580563 }, setting: { fuelCardNumber: '00049' }, todayIso: TODAY })
    expect(gaps).toEqual([])
  })

  it('counts a truck-held card, a card window in force, and an own-ELD truck', () => {
    expect(hasFuelCard(undefined, { fuelCardNumbers: ['00007'] }, TODAY)).toBe(true)
    expect(hasFuelCard({ fuelCardNumber: null, fuelCardHistory: [{ from: '2026-10-01', until: '2026-12-01', cardNumber: '00056' }] }, undefined, TODAY)).toBe(true)
    expect(hasFuelCard({ fuelCardNumber: ' ', fuelCardHistory: [{ from: '2026-01-01', until: '2026-02-01', cardNumber: '00056' }] }, undefined, TODAY)).toBe(false)
    expect(hasMotiveLink({ motiveDriverId: null }, { eldSource: 'manual' })).toBe(true)
    expect(hasMotiveLink({ motiveDriverId: null }, { eldSource: 'motive' })).toBe(false)
  })

  it('does not judge the fuel card when the pay settings could not be read', () => {
    const gaps = connectionGaps({ driver: oo, setting: undefined, todayIso: TODAY, fuelKnown: false })
    expect(gaps.map((g) => g.key)).toEqual(['motive'])
  })

  it('flags nothing for a company driver', () => {
    expect(connectionGaps({ driver: { ...oo, fleetGroup: 'LOCAL', driverType: 'COMPANY' }, todayIso: TODAY })).toEqual([])
  })
})

describe('warnings never block', () => {
  it('warns on odd values and is quiet on good ones', () => {
    expect(motiveIdWarning('3580563')).toBeNull()
    expect(motiveIdWarning('abc')).toMatch(/number/)
    expect(motiveIdWarning('12')).toMatch(/shorter/)
    expect(fuelCardWarning('00049')).toBeNull()
    expect(fuelCardWarning('49 12')).toMatch(/digits/)
    expect(fuelCardWarning('1234567890123456')).toMatch(/short card prefix/)
    expect(fuelCardWarning('')).toBeNull()
  })
})
