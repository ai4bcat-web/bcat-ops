// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import { useAppStore } from '@/store/useAppStore'
import { MobileLoadAgenda } from './MobileLoadAgenda'
import type { Driver, Load } from '@/types'

const load = (over: Partial<Load>): Load => ({ id: 'x', aljexId: '1', tmsId: '', pickupDriverId: null, deliveryDriverId: null, ...over }) as Load
// Noon local, so the Chicago date is the date written.
const day = (d: number) => new Date(2026, 10, d, 12)

describe('MobileLoadAgenda', () => {
  const loads = [
    load({ id: 'a', aljexId: '20031', pickupAppt: '2026-11-16T16:00:00Z', deliveryAppt: '2026-11-16T20:00:00Z' }),
    load({ id: 'b', aljexId: '20039', pickupAppt: '2026-11-18T16:00:00Z', deliveryAppt: '2026-11-18T20:00:00Z' }),
  ]

  it('shows a week as one heading per day with that day\'s cards, empty days included', () => {
    render(<MobileLoadAgenda loads={loads} drivers={[]} days={[day(16), day(17), day(18)]} />)
    expect(screen.getAllByTestId('calendar-list-day')).toHaveLength(3)
    expect(screen.getAllByTestId('calendar-list-card').map((c) => c.textContent)).toEqual([
      expect.stringContaining('20031'), expect.stringContaining('20039'),
    ])
    expect(screen.getByText('No loads')).toBeTruthy()
  })

  it('shows the pickup reference number when the load has one', () => {
    render(<MobileLoadAgenda loads={[{ ...loads[0], pickupNumber: 'PU-77421' } as Load, loads[1]]} drivers={[]} days={[day(16), day(18)]} />)
    const refs = screen.getAllByTestId('calendar-list-pu-ref')
    expect(refs).toHaveLength(1)
    expect(refs[0].textContent).toContain('PU-77421')
  })

  it('shows the TMS number and every pickup number on a load that has several', () => {
    render(<MobileLoadAgenda loads={[{ ...loads[0], tmsId: 'SHI000001746', pickupNumber: 'SO-1767344, SO-1767346' } as Load, loads[1]]} drivers={[]} days={[day(16), day(18)]} />)
    expect(screen.getByTestId('calendar-list-tms-ref').textContent).toContain('SHI000001746')
    expect(screen.getByTestId('calendar-list-pu-ref').textContent).toMatch(/SO-1767344.*SO-1767346/)
  })

  it('skips empty days for a month', () => {
    render(<MobileLoadAgenda loads={loads} drivers={[]} days={[day(16), day(17), day(18)]} skipEmptyDays />)
    expect(screen.getAllByTestId('calendar-list-day')).toHaveLength(2)
  })
})

describe('MobileLoadAgenda grouped by driver', () => {
  const drivers = [
    { id: 'john', name: 'John Brittich', type: 'LOCAL', fleetGroup: 'IVAN' },
    { id: 'jason', name: 'Jason Smith', type: 'LOCAL', fleetGroup: 'IVAN' },
  ] as unknown as Driver[]
  const on = (id: string, pro: string, hour: number, pickup: string | null, over: Partial<Load> = {}) => load({
    id, aljexId: pro, pickupDriverId: pickup, deliveryDriverId: pickup,
    pickupAppt: `2026-11-16T${hour}:00:00Z`, deliveryAppt: `2026-11-16T${hour + 2}:00:00Z`, ...over,
  })
  const blocks = () => screen.getAllByTestId('calendar-list-driver').map((b) => ({
    driver: b.getAttribute('aria-label'),
    rows: within(b).getAllByTestId('calendar-list-card').map((r) => r.textContent ?? ''),
  }))

  it('gives each driver one block with their loads numbered in the order worked', () => {
    render(<MobileLoadAgenda drivers={drivers} days={[day(16)]} loads={[
      on('a', '20146', 12, 'john'), on('b', '20220', 13, 'jason'), on('c', '20300', 18, 'john'), on('d', '20400', 19, null),
    ]} />)
    const [john, jason] = blocks()
    expect(blocks()).toHaveLength(2)
    expect(john.driver).toBe('John Brittich')
    expect(john.rows).toEqual([expect.stringMatching(/^1.*20146/), expect.stringMatching(/^2.*20300/)])
    expect(jason.rows).toEqual([expect.stringMatching(/^1.*20220/)])
    // Nobody on it: listed under Unassigned, outside any driver's block.
    expect(screen.getByText(/Unassigned \/ need to cover · 1/)).toBeTruthy()
    expect(screen.getAllByTestId('calendar-list-card')).toHaveLength(4)
  })

  it('follows the slot numbers the office set, as the Day board does', () => {
    render(<MobileLoadAgenda drivers={drivers} days={[day(16)]} loads={[
      on('a', '20146', 12, 'john', { daySlot: 2 }), on('c', '20300', 18, 'john', { daySlot: 1 }),
    ]} />)
    expect(blocks()[0].rows).toEqual([expect.stringContaining('20300'), expect.stringContaining('20146')])
  })

  it('puts a handed-off load on both drivers, each naming the other', () => {
    render(<MobileLoadAgenda drivers={drivers} days={[day(16)]} loads={[on('a', '20146', 12, 'john', { deliveryDriverId: 'jason' })]} />)
    const [john, jason] = blocks()
    expect(john.rows[0]).toContain('to Jason Smith')
    expect(jason.rows[0]).toContain('from John Brittich')
  })
})

describe('MobileLoadAgenda edit mode', () => {
  const drivers = [
    { id: 'john', name: 'John Brittich', type: 'LOCAL', fleetGroup: 'IVAN', active: true },
    { id: 'jason', name: 'Jason Smith', type: 'LOCAL', fleetGroup: 'IVAN', active: true },
  ] as unknown as Driver[]
  const mk = (id: string, pro: string, hour: number) => load({
    id, aljexId: pro, pickupDriverId: 'john', deliveryDriverId: 'john', daySlot: null,
    pickupAppt: `2026-11-16T${hour}:00:00Z`, deliveryAppt: `2026-11-16T${hour + 2}:00:00Z`,
    stops: [
      { id: `${id}-p`, type: 'pickup', appt: `2026-11-16T${hour}:00:00Z`, driverId: 'john' },
      { id: `${id}-d`, type: 'delivery', appt: `2026-11-16T${hour + 2}:00:00Z`, driverId: 'john' },
    ],
  } as Partial<Load>)
  const updateLoad = vi.fn().mockResolvedValue(undefined)
  beforeEach(() => { updateLoad.mockClear(); useAppStore.setState({ updateLoad } as never) })

  it('hides the editors until Edit is pressed', () => {
    render(<MobileLoadAgenda drivers={drivers} days={[day(16)]} loads={[mk('a', '20146', 12)]} />)
    expect(screen.queryByTestId('calendar-list-edit')).toBeNull()
    fireEvent.click(screen.getByTestId('calendar-list-edit-toggle'))
    expect(screen.getByTestId('calendar-list-edit')).toBeTruthy()
  })

  it('moves a load down by renumbering the driver\'s day', async () => {
    render(<MobileLoadAgenda drivers={drivers} days={[day(16)]} loads={[mk('a', '20146', 12), mk('b', '20220', 15)]} />)
    fireEvent.click(screen.getByTestId('calendar-list-edit-toggle'))
    fireEvent.click(screen.getAllByTestId('calendar-list-move-down')[0])
    await waitFor(() => expect(updateLoad).toHaveBeenCalledTimes(2))
    expect(updateLoad).toHaveBeenCalledWith('b', { daySlot: 1 })
    expect(updateLoad).toHaveBeenCalledWith('a', { daySlot: 2 })
  })

  it('assigns another driver through the stops', async () => {
    render(<MobileLoadAgenda drivers={drivers} days={[day(16)]} loads={[mk('a', '20146', 12)]} />)
    fireEvent.click(screen.getByTestId('calendar-list-edit-toggle'))
    fireEvent.change(screen.getByTestId('calendar-list-driver-select'), { target: { value: 'jason' } })
    await waitFor(() => expect(updateLoad).toHaveBeenCalled())
    const [id, patch] = updateLoad.mock.calls[0] as [string, { stops: { driverId: string }[] }]
    expect(id).toBe('a')
    expect(patch.stops.map((s) => s.driverId)).toEqual(['jason', 'jason'])
  })
})
