import { describe, it, expect, vi } from 'vitest'
import { autoPaidHolidayOn, getsHolidayPay, holidaysIn, weekendHolidaysToDecide } from './holidayCalendar'
import { addHolidayPay } from '../../amplify/functions/driver-app-api/holidayPay'

describe('holiday dates', () => {
  it('computes the six for a year', () => {
    expect(holidaysIn(2026).map((h) => h.date)).toEqual(['2026-01-01', '2026-05-25', '2026-07-04', '2026-09-07', '2026-11-26', '2026-12-25'])
    expect(holidaysIn(2027).map((h) => h.date)).toEqual(['2027-01-01', '2027-05-31', '2027-07-04', '2027-09-06', '2027-11-25', '2027-12-25'])
  })

  it('pays a weekday holiday automatically and never a weekend one', () => {
    expect(autoPaidHolidayOn('2026-12-25')?.label).toBe('Christmas Day')
    expect(autoPaidHolidayOn('2027-07-04')).toBeNull()
    expect(autoPaidHolidayOn('2027-07-05')).toBeNull()
    expect(autoPaidHolidayOn('2026-12-24')).toBeNull()
  })
})

describe('weekend flag', () => {
  it('asks from 30 days before to 14 after, until pay is filed', () => {
    expect(weekendHolidaysToDecide('2027-06-03', [])).toEqual([])
    expect(weekendHolidaysToDecide('2027-06-04', []).map((h) => h.date)).toEqual(['2027-07-04'])
    expect(weekendHolidaysToDecide('2027-07-18', []).map((h) => h.date)).toEqual(['2027-07-04'])
    expect(weekendHolidaysToDecide('2027-07-19', [])).toEqual([])
    const filed = [{ workDate: '2027-07-05', kind: 'HOLIDAY', note: 'Independence Day (entered by x@y.com)' }]
    expect(weekendHolidaysToDecide('2027-07-01', filed)).toEqual([])
  })

  it('sees New Year across the year end', () => {
    expect(weekendHolidaysToDecide('2027-12-20', []).map((h) => h.date)).toEqual(['2027-12-25', '2028-01-01'])
  })
})

describe('who is paid', () => {
  const local = { id: 'a', active: true, type: 'driver', fleetGroup: 'LOCAL' }

  it('is active time clock drivers hired by that day', () => {
    expect(getsHolidayPay(local, '2026-12-25')).toBe(true)
    expect(getsHolidayPay({ ...local, active: false }, '2026-12-25')).toBe(false)
    expect(getsHolidayPay({ ...local, timeClock: false }, '2026-12-25')).toBe(false)
    expect(getsHolidayPay({ ...local, hireDate: '2027-01-04' }, '2026-12-25')).toBe(false)
    expect(getsHolidayPay({ id: 'b', fleetGroup: 'OWNER_OPERATOR' }, '2026-12-25')).toBe(false)
    expect(getsHolidayPay({ id: 'c', fleetGroup: 'BOX_TRUCK' }, '2026-12-25')).toBe(false)
  })

  const run = (date: string, send = vi.fn().mockResolvedValue({})) => ({
    send,
    result: addHolidayPay({
      date, ddb: { send } as never, table: 'T',
      drivers: async () => [local, { ...local, id: 'paid' }, { id: 'oo', fleetGroup: 'OWNER_OPERATOR' }],
      paySettings: async () => [],
      entries: async () => [{ driverId: 'paid', workDate: date, kind: 'HOLIDAY' }],
    }),
  })

  it('adds 8 hours once to each driver not already paid', async () => {
    const { send, result } = run('2026-12-25')
    expect((await result).added).toEqual(['a'])
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].input.Item).toMatchObject({ id: 'holiday-a-2026-12-25', kind: 'HOLIDAY', minutes: 480, note: 'Christmas Day (added automatically)' })
  })

  it('does nothing on an ordinary day, and tolerates a retried run', async () => {
    const plain = run('2026-12-24')
    expect((await plain.result).added).toEqual([])
    expect(plain.send).not.toHaveBeenCalled()
    const dupe = run('2026-12-25', vi.fn().mockRejectedValue(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' })))
    expect((await dupe.result).added).toEqual([])
  })
})
