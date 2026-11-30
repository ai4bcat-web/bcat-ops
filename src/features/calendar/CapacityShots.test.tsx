// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import type { CapacityCard } from '@/lib/capacityBoard'

vi.mock('@/lib/apiClient', () => ({ getCapacityShotUrl: async (key: string) => `https://files.test/${key}` }))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

import { toast } from 'sonner'
import { CapacityShotsPanel, CapacityShotStrip } from './CapacityShots'

const card = (shots: CapacityCard['shots'] = []): CapacityCard => ({
  id: 'k1', status: 'OPEN', availableFrom: '2026-11-30', availableTo: '2026-11-30', origin: 'Chicago, IL', destination: '', equipment: 'Dry Van', loadType: 'FULL', lengthFt: 53,
  createdAt: '2026-11-30T10:00:00.000Z', createdBy: 'x', updatedAt: '2026-11-30T10:00:00.000Z', updatedBy: 'x', ...(shots.length ? { shots } : {}),
})
const shot = (n: string, extra: object = {}) => ({ key: `appt-proofs/capacity/k1/${n}.png`, name: `${n}.png`, by: 'ruben@bcatcorp.com', at: '2026-11-30T16:00:00.000Z', ...extra })
const png = (name = 'a.png') => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' })

function setup(shots: CapacityCard['shots'] = []) {
  const onAdd = vi.fn(async (files: unknown[]) => files.length)
  const onCaption = vi.fn(async () => undefined)
  const onRemove = vi.fn(async () => true)
  render(<CapacityShotsPanel card={card(shots)} onAdd={onAdd} onCaption={onCaption} onRemove={onRemove} />)
  return { onAdd, onCaption, onRemove }
}
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('CapacityShotsPanel', () => {
  it('adds pictures picked with the upload button', async () => {
    const { onAdd } = setup()
    fireEvent.change(screen.getByTestId('capacity-shot-input'), { target: { files: [png('one.png'), png('two.png')] } })
    await waitFor(() => expect(onAdd).toHaveBeenCalled())
    expect((onAdd.mock.calls[0][0] as { name: string }[]).map((f) => f.name)).toEqual(['one.png', 'two.png'])
  })

  it('adds a pasted screenshot, naming it when the clipboard gives no name', async () => {
    const { onAdd } = setup()
    fireEvent.paste(screen.getByTestId('capacity-shot-drop'), { clipboardData: { files: [png('image.png')] } })
    await waitFor(() => expect(onAdd).toHaveBeenCalled())
    expect((onAdd.mock.calls[0][0] as { name: string }[])[0].name).toBe('Pasted screenshot')
  })

  it('adds pictures dropped on the zone', async () => {
    const { onAdd } = setup()
    fireEvent.drop(screen.getByTestId('capacity-shot-drop'), { dataTransfer: { files: [png('drop.png')] } })
    await waitFor(() => expect(onAdd).toHaveBeenCalled())
  })

  it('skips anything that is not a PNG, JPG or WebP and says so', async () => {
    const { onAdd } = setup()
    fireEvent.drop(screen.getByTestId('capacity-shot-drop'), { dataTransfer: { files: [new File(['x'], 'bol.pdf', { type: 'application/pdf' })] } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/PNG, JPG and WebP/)))
    expect(onAdd).not.toHaveBeenCalled()
  })

  it('leaves pasted text alone', () => {
    const { onAdd } = setup([shot('a')])
    fireEvent.click(screen.getByTestId('capacity-shot-thumb'))
    const ev = fireEvent.paste(screen.getByPlaceholderText(/What is this/), { clipboardData: { files: [], getData: () => 'hello' } })
    expect(ev).toBe(true) // not cancelled
    expect(onAdd).not.toHaveBeenCalled()
  })

  it('opens a picture large, saves its note, and deletes it only after a confirmation', async () => {
    const { onCaption, onRemove } = setup([shot('a')])
    fireEvent.click(screen.getByTestId('capacity-shot-thumb'))
    const note = screen.getByPlaceholderText(/What is this/)
    fireEvent.change(note, { target: { value: 'DAT $2.40/mi' } })
    fireEvent.blur(note)
    expect(onCaption).toHaveBeenCalledWith('appt-proofs/capacity/k1/a.png', 'DAT $2.40/mi')
    expect(screen.getByText(/Added by/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete screenshot' }))
    expect(onRemove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Keep it/ }))
    expect(onRemove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete screenshot' }))
    fireEvent.click(screen.getByRole('button', { name: /Yes, delete/ }))
    await waitFor(() => expect(onRemove).toHaveBeenCalledWith('appt-proofs/capacity/k1/a.png'))
  })

  it('stops at twelve', () => {
    const many = Array.from({ length: 12 }, (_, i) => shot(String(i)))
    const { onAdd } = setup(many)
    fireEvent.drop(screen.getByTestId('capacity-shot-drop'), { dataTransfer: { files: [png()] } })
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/12 screenshots at most/))
    expect(onAdd).not.toHaveBeenCalled()
  })
})

describe('CapacityShotStrip', () => {
  it('offers to add when there are none, and counts when there are some', () => {
    const open = vi.fn()
    const { rerender } = render(<CapacityShotStrip card={card()} onOpen={open} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add screenshots' }))
    expect(open).toHaveBeenCalledTimes(1)
    rerender(<CapacityShotStrip card={card([shot('a'), shot('b')])} onOpen={open} />)
    expect(screen.getByRole('button', { name: 'Screenshots (2)' })).toBeTruthy()
    expect(screen.getAllByTestId('capacity-shot-thumb')).toHaveLength(2)
  })
})
