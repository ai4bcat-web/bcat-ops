// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { AuthContext } from '@/hooks/useAuth'
import type { FormCtx } from '../sectionProps'
import { ChangeDivision } from './ChangeDivision'

const setRevTag = vi.hoisted(() => vi.fn(async () => ({})))
const listOwnershipDivisions = vi.hoisted(() => vi.fn(async () => []))
const listOwnershipRules = vi.hoisted(() => vi.fn(async () => []))
vi.mock('aws-amplify/data', () => ({ generateClient: () => ({ graphql: vi.fn(), models: {}, queries: {}, mutations: {} }) }))
vi.mock('@/lib/apiClient', async () => ({ ...(await vi.importActual<typeof import('@/lib/apiClient')>('@/lib/apiClient')), setRevTag, listOwnershipDivisions, listOwnershipRules }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const division = (code: string, name: string, extra: Record<string, unknown> = {}) => ({ id: code, code, name, active: true, parentId: null, sortOrder: 0, ...extra })
const refreshBundle = vi.fn(async () => {})
const ctx = {
  busy: false,
  refreshBundle,
  bundle: { shipment: { id: 'S1', revDivision: 'ASSETS', revSubdivision: null } },
  divisions: [{ division: division('ASSETS', 'Assets'), depth: 0 }, { division: division('BROKERAGE', 'Brokerage'), depth: 0 }],
} as unknown as FormCtx

const withAuth = (value: object | null) => render(
  <AuthContext.Provider value={value as never}><ChangeDivision ctx={ctx} /></AuthContext.Provider>,
)

beforeEach(() => vi.clearAllMocks())

describe('ChangeDivision (locked shipment)', () => {
  it('is not offered to someone who may not tag', () => {
    withAuth({ isAdmin: false, isOwner: false, hasPageAccess: () => false })
    expect(screen.queryByTestId('change-division')).toBeNull()
  })

  it('needs the typed word, then re-tags through SET_REV_TAG and reloads the form', async () => {
    withAuth({ isAdmin: true, isOwner: false, hasPageAccess: () => false })
    fireEvent.click(screen.getByTestId('change-division'))
    fireEvent.change(await screen.findByLabelText('Division'), { target: { value: 'BROKERAGE' } })
    const confirm = screen.getByRole('button', { name: 'Set tag' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type update to confirm'), { target: { value: 'update' } })
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    await waitFor(() => expect(setRevTag).toHaveBeenCalledWith({ shipmentId: 'S1', divisionCode: 'BROKERAGE', subdivisionCode: undefined }))
    await waitFor(() => expect(refreshBundle).toHaveBeenCalled())
  })
})
