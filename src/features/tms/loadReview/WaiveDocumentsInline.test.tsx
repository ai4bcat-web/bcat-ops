// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const setDocumentsWaived = vi.fn()
let email = 'ryne@bcatcorp.com'
vi.mock('@/lib/apiClient', () => ({ setDocumentsWaived: (...a: unknown[]) => setDocumentsWaived(...a) }))
vi.mock('@/hooks/useAuth', () => ({ useAuthUser: () => ({ email, groups: [] }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { WaiveDocumentsInline } from './WaiveDocumentsInline'

describe('WaiveDocumentsInline', () => {
  beforeEach(() => { setDocumentsWaived.mockReset().mockResolvedValue({}); email = 'ryne@bcatcorp.com' })

  it('waives with a note, then asks the drawer to re-check', async () => {
    const onDone = vi.fn().mockResolvedValue(undefined)
    render(<WaiveDocumentsInline shipmentId="shp-1" disabled={false} onDone={onDone} />)
    const button = screen.getByTestId('lr-waive-confirm') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.change(screen.getByTestId('lr-waive-note'), { target: { value: 'No POD needed' } })
    fireEvent.click(button)
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(setDocumentsWaived).toHaveBeenCalledWith({ shipmentId: 'shp-1', waived: true, note: 'No POD needed' })
  })

  it('is hidden from anyone who is not an admin', () => {
    email = 'jenny@bcatcorp.com'
    render(<WaiveDocumentsInline shipmentId="shp-1" disabled={false} onDone={vi.fn()} />)
    expect(screen.queryByTestId('lr-waive-inline')).toBeNull()
  })
})
