// @vitest-environment jsdom
/**
 * PlannerView interaction tests for the calendar status handoff flow.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { PlannerView } from './PlannerView'
import { fromDateInput, fromDateTimeInput } from '@/lib/date'
import type { Load, Stop } from '@/types'

const updateLoad = vi.fn().mockResolvedValue(undefined)
vi.mock('@/hooks/useLoads', () => ({ useLoads: () => ({ loads: [], updateLoad }) }))
vi.mock('@/hooks/useDrivers', () => ({
  useDrivers: () => ({ drivers: [{ id: 'd1', name: 'Zak Pace' }] }),
}))
vi.mock('@/store/useAppStore', () => ({
  useAppStore: (sel: (s: unknown) => unknown) =>
    sel({ setSelectedLoad: vi.fn(), currentUserEmail: 'ryne@bcatcorp.com' }),
}))

const podIndexMock = vi.hoisted(() => ({ index: null as unknown }))
vi.mock('@/hooks/useLoadPaperwork', () => ({
  useLoadPaperwork: () => ({ index: podIndexMock.index, known: true, loading: false, refresh: vi.fn() }),
  // The test index is a plain map of load id → cell; the real one is a PodIndex.
  paperworkFor: (index: Record<string, { has: boolean | null; pages?: number }> | null, load: { id: string }) => ({
    pod: index ? { ...index[load.id], ref: index[load.id]?.has ? { kind: 's3', key: 'k' } : null } : { has: null, ref: null },
    ratecon: { has: null, ref: null },
  }),
}))
vi.mock('@/lib/openPaperwork', () => ({ resolveDoc: vi.fn().mockResolvedValue({ url: 'https://x/pod.pdf', contentType: 'application/pdf' }) }))
vi.mock('@/features/documents/DocumentPreview', () => ({
  DocumentPreview: ({ title }: { title: string }) => <div data-testid="preview">{title}</div>,
}))

vi.mock('@/lib/apiClient', () => ({
  notifyApptNeeded: vi.fn().mockResolvedValue('1699999999.000100'),
  createApptMoveTask: vi.fn().mockResolvedValue({ id: 'task-1' }),
  createApptTask: vi.fn().mockResolvedValue({ id: 'task-2' }),
  updateIntakeItem: vi.fn().mockResolvedValue({}),
  listCustomers: vi.fn().mockResolvedValue([]),
  listLocations: vi.fn().mockResolvedValue([]),
}))

const deliveryStop = (over: Partial<Stop> = {}): Stop => ({
  id: 'd', type: 'delivery',
  appt: fromDateInput('2026-08-21'),
  apptType: 'tbd',
  driverId: null,
  sequence: 1,
  ...over,
})

const pickupStop = (over: Partial<Stop> = {}): Stop => ({
  id: 'p', type: 'pickup',
  appt: fromDateTimeInput('2026-08-21T08:00'),
  apptType: 'exact',
  driverId: null,
  sequence: 0,
  ...over,
})

const batoryLoad = (over: Partial<Load> = {}): Load => ({
  id: 'l1', aljexId: 'RUBENCAL', tmsId: '', pickupNumber: 'PU-1', customer: 'Batory Foods',
  pickupAppt: fromDateTimeInput('2026-08-21T08:00'), pickupApptType: 'exact',
  deliveryAppt: fromDateInput('2026-08-21'), deliveryApptType: 'tbd',
  readyToInvoice: false,
  createdBy: '', updatedBy: '', createdAt: '', updatedAt: '',
  stops: [pickupStop(), deliveryStop({ apptStatus: 'need_book' })],
  ...over,
} as unknown as Load)

beforeEach(() => { updateLoad.mockClear() })

describe('PlannerView NEED RUBEN chip', () => {
  it('opens the handoff popover and saves the stop as NEED DENNIS with the chosen time', async () => {
    const weekStart = new Date('2026-08-17T00:00:00-05:00')
    render(<PlannerView loads={[batoryLoad()]} drivers={[{ id: 'd1', name: 'Zak Pace' }]} weekStart={weekStart} numDays={7} />)

    const chip = screen.getByText('NEED RUBEN')
    fireEvent.click(chip)

    fireEvent.change(screen.getByLabelText('Appointment time'), { target: { value: '14:30' } })
    fireEvent.click(screen.getByText('Save'))

    await waitFor(() => expect(updateLoad).toHaveBeenCalled())

    // The first write comes from the popover commit and already advances the ladder.
    const firstPatch = updateLoad.mock.calls[0][1] as { stops: Stop[] }
    expect(firstPatch.stops).toBeDefined()
    const delivery = firstPatch.stops.find((s) => s.type === 'delivery')
    expect(delivery?.apptStatus).toBe('need_request')
    expect(delivery?.appt).toBe(fromDateTimeInput('2026-08-21T14:30'))
    expect(delivery?.apptType).toBe('exact')
  })
})

const { CalendarPaperworkProvider } = await import('./CalendarPaperwork')

describe('POD column', () => {
  const week = new Date('2026-08-17T12:00:00Z')
  const days = [new Date('2026-08-21T12:00:00Z')]

  it('marks the delivery row red when no POD is in, green with a page count when it is, and opens it', async () => {
    podIndexMock.index = { l1: { has: false }, l2: { has: true, pages: 3 } }
    const loads = [
      batoryLoad({ id: 'l1', aljexId: '14570' }),
      batoryLoad({ id: 'l2', aljexId: '14571' }),
    ]
    render(
      <CalendarPaperworkProvider loads={loads}>
        <PlannerView loads={loads} drivers={[]} weekStart={week} days={days} availabilities={[]} />
      </CalendarPaperworkProvider>,
    )
    expect(screen.getByText('POD')).toBeTruthy()
    // One mark per load, on its delivery row — the pickup row carries none.
    expect(screen.getAllByLabelText('POD missing')).toHaveLength(1)
    const onFile = screen.getByLabelText(/POD on file · 3 pages/)
    expect(onFile).toBeTruthy()
    fireEvent.click(onFile)
    await waitFor(() => expect(screen.getByTestId('preview').textContent).toBe('POD · PRO 14571'))
  })

  it('shows a PTO day and an ordinary day off the same way, as OFF', () => {
    podIndexMock.index = null
    const avail = [
      { id: 'a1', driverId: 'd1', type: 'PTO', startDate: '2026-08-21', endDate: '2026-08-21', status: 'APPROVED', createdBy: 'x', createdAt: '', updatedAt: '' },
    ] as never
    render(<PlannerView loads={[]} drivers={[{ id: 'd1', name: 'Zak Pace' }] as never} weekStart={week} days={days} availabilities={avail} />)
    expect(screen.getByText('OFF')).toBeTruthy()
    expect(screen.queryByText('PTO')).toBeNull()
  })

  it('reads as unknown, never missing, before the stores have answered', () => {
    podIndexMock.index = null
    const loads = [batoryLoad({ id: 'l1', aljexId: '14570' })]
    render(<PlannerView loads={loads} drivers={[]} weekStart={week} days={days} availabilities={[]} />)
    expect(screen.queryByLabelText('POD missing')).toBeNull()
    expect(screen.getAllByLabelText('POD: still loading').length).toBeGreaterThan(0)
  })
})

describe('PlannerView and a load the Shipment page created', () => {
  it('renders a timed appointment that carries no appt type instead of crashing', () => {
    const weekStart = new Date('2026-08-17T00:00:00-05:00')
    const load = batoryLoad({
      id: 'l2', aljexId: 'S000070-1',
      pickupApptType: null, deliveryApptType: null,
      stops: [pickupStop({ apptType: undefined }), deliveryStop({ appt: fromDateTimeInput('2026-08-21T15:00'), apptType: undefined })],
    } as unknown as Partial<Load>)
    render(<PlannerView loads={[load]} drivers={[{ id: 'd1', name: 'Zak Pace' }]} weekStart={weekStart} numDays={7} />)
    expect(screen.getByText('S000070-1')).toBeTruthy()
  })
})

describe('PlannerView date editing', () => {
  it('the appointment cell itself is the way in: click it and the date/time editor opens (no hover-only pencil to find)', () => {
    const weekStart = new Date('2026-08-17T00:00:00-05:00')
    const load = batoryLoad({ id: 'l3', aljexId: 'S000071-1' } as unknown as Partial<Load>)
    render(<PlannerView loads={[load]} drivers={[{ id: 'd1', name: 'Zak Pace' }]} weekStart={weekStart} numDays={7} />)
    fireEvent.click(screen.getAllByTestId('edit-pu-appt')[0])
    expect(screen.getByLabelText('Appointment date')).toBeTruthy()
    expect(screen.getByLabelText('Appointment time')).toBeTruthy()
  })
})

describe('PlannerView and a voided shipment', () => {
  const weekStart = new Date('2026-08-17T00:00:00-05:00')
  const drivers = [{ id: 'd1', name: 'Zak Pace' }] as never

  it('leaves a voided load out of the Unscheduled strip and off its count', () => {
    const live = batoryLoad({ id: 'l1', aljexId: 'LIVE-1', unscheduled: true } as unknown as Partial<Load>)
    const voided = batoryLoad({
      id: 'l2', aljexId: 'VOIDED-1', unscheduled: true, voidedAt: '2026-10-29T12:00:00.000Z',
    } as unknown as Partial<Load>)
    render(<PlannerView loads={[live, voided]} drivers={drivers} weekStart={weekStart} numDays={7} />)

    expect(screen.getByText('LIVE-1')).toBeTruthy()
    expect(screen.queryByText('VOIDED-1')).toBeNull()
    // The strip's own count is what a dispatcher reads as "work with no date".
    expect(screen.getByText('· 1 load with no firm date')).toBeTruthy()
  })

  it('leaves a voided load off its appointment day too', () => {
    const voided = batoryLoad({
      id: 'l3', aljexId: 'VOIDED-2', voidedAt: '2026-10-29T12:00:00.000Z',
    } as unknown as Partial<Load>)
    render(<PlannerView loads={[voided]} drivers={drivers} weekStart={weekStart} numDays={7} />)
    expect(screen.queryByText('VOIDED-2')).toBeNull()
  })

  it('leaves a legacy CANCELED load out of the Unscheduled strip and off its count', () => {
    const live = batoryLoad({ id: 'l4', aljexId: 'LIVE-2', unscheduled: true } as unknown as Partial<Load>)
    const canceled = batoryLoad({
      id: 'l5', aljexId: 'CANCELED-1', unscheduled: true, status: 'CANCELED',
    } as unknown as Partial<Load>)
    render(<PlannerView loads={[live, canceled]} drivers={drivers} weekStart={weekStart} numDays={7} />)

    expect(screen.getByText('LIVE-2')).toBeTruthy()
    expect(screen.queryByText('CANCELED-1')).toBeNull()
    expect(screen.getByText('· 1 load with no firm date')).toBeTruthy()
  })
})

describe('PlannerView always shows a built shipment', () => {
  const drivers = [{ id: 'd1', name: 'Zak Pace' }] as never

  it('a load shows only on its own pickup and delivery days, never carried onto today', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-10T17:00:00.000Z'))
    try {
      const weekStart = new Date('2026-11-09T00:00:00-06:00')
      const old = batoryLoad({
        id: 'l9', aljexId: 'OLD-OPEN', status: 'SOURCING',
        pickupAppt: '2026-08-27T13:00:00.000Z', deliveryAppt: '2026-08-27T15:00:00.000Z',
        stops: [pickupStop({ appt: '2026-08-27T13:00:00.000Z' }), deliveryStop({ appt: '2026-08-27T15:00:00.000Z', apptType: 'exact' })],
      } as unknown as Partial<Load>)
      const midWeek = batoryLoad({
        id: 'l10', aljexId: 'SPANNING', status: 'SOURCING',
        pickupAppt: '2026-11-09T13:00:00.000Z', deliveryAppt: '2026-11-16T23:00:00.000Z',
        stops: [pickupStop({ appt: '2026-11-09T13:00:00.000Z' }), deliveryStop({ appt: '2026-11-16T23:00:00.000Z', apptType: 'exact' })],
      } as unknown as Partial<Load>)
      render(<PlannerView loads={[old, midWeek]} drivers={drivers} weekStart={weekStart} days={[new Date('2026-11-10T00:00:00-06:00')]} />)
      expect(screen.queryByText('OLD-OPEN')).toBeNull()
      expect(screen.queryByText('SPANNING')).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('a load with no usable pickup date lands on the Unscheduled strip instead of vanishing', () => {
    const weekStart = new Date('2026-08-17T00:00:00-05:00')
    const load = batoryLoad({ id: 'l11', aljexId: 'NO-DATE', pickupAppt: '', stops: [] } as unknown as Partial<Load>)
    render(<PlannerView loads={[load]} drivers={drivers} weekStart={weekStart} numDays={7} />)
    expect(screen.getByText('NO-DATE')).toBeTruthy()
    expect(screen.getByText('· 1 load with no firm date')).toBeTruthy()
  })
})

describe('PlannerView on a phone', () => {
  it('a tap on the row opens the shipment, a tap on a control does not', async () => {
    const { tapOpensShipment } = await import('./tapOpensShipment')
    const narrow = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390)
    try {
      const row = document.createElement('div')
      const cell = document.createElement('span'); row.appendChild(cell)
      const button = document.createElement('button'); row.appendChild(button)
      expect(tapOpensShipment(cell)).toBe(true)
      expect(tapOpensShipment(button)).toBe(false)
    } finally { narrow.mockRestore() }
  })

  it('does nothing on a wide pointer-driven screen', async () => {
    const { tapOpensShipment } = await import('./tapOpensShipment')
    const wide = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1440)
    try { expect(tapOpensShipment(document.createElement('span'))).toBe(false) } finally { wide.mockRestore() }
  })
})

describe('PlannerView sections', () => {
  it('splits a day into Ivan drivers, owner operators and unassigned', () => {
    const weekStart = new Date('2026-08-17T00:00:00-05:00')
    const roster = [
      { id: 'iv', name: 'Charles Best', type: 'driver', active: true },
      { id: 'oo', name: 'Zak Pace', type: 'driver', active: true, fleetGroup: 'OWNER_OPERATOR' },
    ] as never
    const loads = [
      batoryLoad({ id: 'a', aljexId: 'IVAN-1', pickupDriverId: 'iv', deliveryDriverId: 'iv', deliveryAppt: fromDateTimeInput('2026-08-21T10:00') } as unknown as Partial<Load>),
      batoryLoad({ id: 'b', aljexId: 'OO-1', pickupDriverId: 'oo', deliveryDriverId: 'oo', deliveryAppt: fromDateTimeInput('2026-08-21T10:00') } as unknown as Partial<Load>),
      batoryLoad({ id: 'c', aljexId: 'NONE-1', pickupDriverId: null, deliveryDriverId: null, deliveryAppt: fromDateTimeInput('2026-08-21T10:00') } as unknown as Partial<Load>),
    ]
    render(<PlannerView loads={loads} drivers={roster} weekStart={weekStart} numDays={7} />)
    expect(screen.getByTestId('fleet-section-IVAN').textContent).toContain('IVAN-1')
    expect(screen.getByTestId('fleet-section-OWNER_OP').textContent).toContain('OO-1')
    expect(screen.getByTestId('fleet-section-UNASSIGNED').textContent).toContain('NONE-1')
    expect(screen.getByText('Owner operators')).toBeTruthy()
  })
})

describe('PlannerView driver stack', () => {
  it("numbers a driver's loads 1, 2 (never 1 and 1, never a dash) and keeps the driver's colour on a ready-to-invoice load", () => {
    const weekStart = new Date('2026-08-17T00:00:00-05:00')
    const roster = [{ id: 'iv', name: 'John Brittich', type: 'driver', active: true }] as never
    const mk = (id: string, hh: string, over: object) => batoryLoad({
      id, aljexId: id, pickupDriverId: 'iv', deliveryDriverId: 'iv', daySlot: 1,
      pickupAppt: fromDateTimeInput(`2026-08-21T${hh}:00`), deliveryAppt: fromDateTimeInput(`2026-08-21T${hh}:30`), ...over,
    } as unknown as Partial<Load>)
    render(<PlannerView loads={[mk('AAA', '06', { readyToInvoice: true }), mk('BBB', '09', {})]} drivers={roster} weekStart={weekStart} numDays={7} />)
    const section = screen.getByTestId('fleet-section-IVAN')
    const badges = [...section.querySelectorAll('span[title="Click to set slot number"]')].map((n) => n.textContent)
    expect(badges).toEqual(expect.arrayContaining(['1', '2']))
    expect(badges).not.toContain('–')
    const rti = [...section.querySelectorAll('[draggable="true"]')].find((n) => n.textContent?.includes('AAA')) as HTMLElement
    expect(rti.style.borderLeft).not.toContain('--tms-badge-green')
  })
})
