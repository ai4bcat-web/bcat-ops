import { describe, it, expect } from 'vitest'
import { blankDraft, draftFor, patchDraft, resolveDraft } from './hoursEdit'
import type { TimeClockRow } from './timeClock'

const TODAY = '2026-10-20'
const row = (over: Partial<TimeClockRow> = {}): TimeClockRow =>
  ({ id: 'r', driverId: 'a', workDate: '2026-10-12', kind: 'WORK', clockInAt: '2026-10-12T12:00:41.000Z', clockOutAt: '2026-10-12T20:00:12.000Z', minutes: 479, ...over })

describe('time card edits', () => {
  it('shows an entry in Chicago wall time', () => {
    expect(draftFor(row())).toMatchObject({ clockIn: '07:00', clockOut: '15:00', hours: '7.98' })
  })

  it('leaves untouched clock instants alone when only the hours or note change', () => {
    const r = resolveDraft(patchDraft(draftFor(row()), { hours: '7', note: 'lunch' }), row(), TODAY)
    expect(r).toEqual({ ok: true, values: { minutes: 420, note: 'lunch' } })
  })

  it('a clock-out before the clock-in is the next morning', () => {
    const d = patchDraft(patchDraft(blankDraft('a', '2026-10-12'), { clockIn: '22:00' }), { clockOut: '06:00' })
    expect(d.hours).toBe('8')
    expect(resolveDraft(d, null, TODAY)).toMatchObject({ ok: true, values: { clockInAt: '2026-10-13T03:00:00.000Z', clockOutAt: '2026-10-13T11:00:00.000Z' } })
  })

  it('closes a forgotten clock-out', () => {
    const open = row({ clockOutAt: null, minutes: null })
    const r = resolveDraft(patchDraft(draftFor(open), { clockOut: '15:30' }), open, TODAY)
    expect(r).toMatchObject({ ok: true, values: { minutes: 510, clockOutAt: '2026-10-12T20:30:00.000Z' } })
  })

  it('a running shift can have its start fixed and stay running', () => {
    const open = row({ clockOutAt: null, minutes: null })
    const r = resolveDraft(patchDraft(draftFor(open), { clockIn: '06:45' }), open, TODAY)
    expect(r).toMatchObject({ ok: true, values: { minutes: null, clockInAt: '2026-10-12T11:45:00.000Z', clockOutAt: null } })
  })

  it('refuses half a pair of times, impossible hours and work in the future', () => {
    expect(resolveDraft({ ...blankDraft('a', '2026-10-12'), clockIn: '07:00', hours: '8' }, null, TODAY)).toMatchObject({ ok: false })
    expect(resolveDraft({ ...blankDraft('a', '2026-10-12'), hours: '25' }, null, TODAY)).toMatchObject({ ok: false })
    expect(resolveDraft({ ...blankDraft('a', '2026-10-21'), hours: '8' }, null, TODAY)).toMatchObject({ ok: false })
  })

  it('drops the PTO signature from the note being edited, so saving does not stack another', () => {
    expect(draftFor(row({ kind: 'PTO', note: 'dentist (PTO entered by x@y.com)' })).note).toBe('dentist')
  })
})
