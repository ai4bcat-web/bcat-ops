// @vitest-environment jsdom
/** The dispatch rail marks a driver with an approved day off, in plain words and only for drivers. */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { DispatchConversation } from '@/lib/dispatch'

vi.mock('@/hooks/useDrivers', () => ({ useDrivers: () => ({ drivers: [{ id: 'd1', name: 'Zak Pace', fleetGroup: 'LOCAL' }] }) }))

import { ConversationList } from './ConversationList'

const row = (over: Partial<DispatchConversation>): DispatchConversation =>
  ({ id: 'c1', driverId: 'd1', phone: '+13125550111', status: 'OPEN', unreadCount: 0, lastMessageAt: '2026-12-01T15:00:00Z', lastPreview: 'hi', ...over }) as DispatchConversation

describe('ConversationList day off badge', () => {
  it('shows the badge text for a driver and leaves it off when there is none', () => {
    const { rerender } = render(<ConversationList rows={[row({})]} selectedId={null} onSelect={() => {}} now={new Date('2026-12-01T16:00:00Z')} dayOff={() => 'Off today'} />)
    expect(screen.getByTestId('day-off-badge').textContent).toBe('Off today')
    rerender(<ConversationList rows={[row({})]} selectedId={null} onSelect={() => {}} now={new Date('2026-12-01T16:00:00Z')} dayOff={() => null} />)
    expect(screen.queryByTestId('day-off-badge')).toBeNull()
  })
  it('never marks a conversation that is not a driver', () => {
    render(<ConversationList rows={[row({ driverId: null })]} selectedId={null} onSelect={() => {}} now={new Date('2026-12-01T16:00:00Z')} dayOff={() => 'Off today'} />)
    expect(screen.queryByTestId('day-off-badge')).toBeNull()
  })
})
