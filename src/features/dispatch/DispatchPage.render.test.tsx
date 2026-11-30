// @vitest-environment jsdom
/**
 * Smoke render for the dispatch inbox: the page mounts under the TMS shell with every
 * data hook stubbed, shows its heading and primary action, and the filter control opens.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { email: 'staff@example.test' }, isAdmin: false, isOwner: false }),
}))
const phone = vi.hoisted(() => ({ on: false }))
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => phone.on }))
vi.mock('@/hooks/useDrivers', () => ({ useDrivers: () => ({ drivers: [], updateDriver: vi.fn() }) }))
vi.mock('@/hooks/useDriverAvailability', () => ({ useDriverAvailability: () => ({ availabilities: [] }) }))
vi.mock('@/hooks/useLoads', () => ({ useLoads: () => ({ loads: [], updateLoad: vi.fn() }) }))
vi.mock('@/hooks/useLoadPaperwork', () => ({ useLoadPaperwork: () => ({ index: null, refresh: vi.fn() }) }))
vi.mock('@/hooks/useTruckConfigs', () => ({ useDriverPhones: () => [] }))
vi.mock('@/hooks/useDispatch', () => ({
  useDispatch: () => ({
    conversations: [],
    selectedId: null,
    thread: [],
    threadLoading: false,
    loading: false,
    error: null,
    status: { configured: true, dispatchNumber: null, ringing: 0, slackBridge: false },
    select: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    markRead: vi.fn().mockResolvedValue(undefined),
  }),
}))
vi.mock('@/store/useAppStore', () => ({
  useAppStore: (sel: (s: { equipment: never[] }) => unknown) => sel({ equipment: [] }),
}))
vi.mock('@/lib/apiClient', () => ({ listTruckLocations: vi.fn().mockResolvedValue([]) }))
vi.mock('@/lib/driverSubmissionsClient', () => ({ staffUploadDriverDoc: vi.fn() }))
vi.mock('./GpsView', () => ({ GpsView: () => <div data-testid="gps-stub" /> }))

import { DispatchPage } from './DispatchPage'

describe('DispatchPage render', () => {
  it('shows the heading, the new-message action and the empty inbox', () => {
    render(<MemoryRouter><DispatchPage /></MemoryRouter>)
    expect(screen.getByRole('heading', { name: 'Dispatch' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /New message/ })).toBeTruthy()
    expect(screen.getByText('No conversations here.')).toBeTruthy()
  })

  it('opens the filter dialog from the list toolbar', () => {
    render(<MemoryRouter><DispatchPage /></MemoryRouter>)
    fireEvent.click(screen.getByTitle('Filter by driver type or driver'))
    expect(screen.getByText('Filter conversations')).toBeTruthy()
  })

  it('shows the conversations rail and the GPS map side by side, with no view switch, on a wide screen', () => {
    render(<MemoryRouter><DispatchPage /></MemoryRouter>)
    expect(screen.getByTestId('dispatch-rail')).toBeTruthy()
    expect(screen.getByText('No conversations here.')).toBeTruthy()
    expect(screen.getByTestId('gps-stub')).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Dispatch view' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Empty trucks' })).toBeNull()
  })

  it('on a phone shows one at a time: Messages or GPS, and an old ?view=empty link opens GPS', () => {
    phone.on = true
    try {
      const { unmount } = render(<MemoryRouter><DispatchPage /></MemoryRouter>)
      expect(screen.queryByTestId('gps-stub')).toBeNull()
      expect(screen.getByText('No conversations here.')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'GPS' }))
      expect(screen.getByTestId('gps-stub')).toBeTruthy()
      expect(screen.queryByText('No conversations here.')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Messages' }))
      expect(screen.queryByTestId('gps-stub')).toBeNull()
      unmount()
      render(<MemoryRouter initialEntries={['/dispatch?view=empty']}><DispatchPage /></MemoryRouter>)
      expect(screen.getByTestId('gps-stub')).toBeTruthy()
    } finally {
      phone.on = false
    }
  })

  it('keeps the always-on drawer to the conversations: no GPS, no view switch', () => {
    render(<MemoryRouter initialEntries={['/dispatch?view=empty']}><DispatchPage compact /></MemoryRouter>)
    expect(screen.queryByTestId('gps-stub')).toBeNull()
    expect(screen.queryByRole('group', { name: 'Dispatch view' })).toBeNull()
    expect(screen.getByText('No conversations here.')).toBeTruthy()
  })
})
