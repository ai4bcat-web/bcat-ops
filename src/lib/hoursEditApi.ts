/**
 * Writes for hand edits on the Employee hours day grid. Every add, change and delete is signed in the audit log,
 * which is the only place a deleted row (or the old clock times) can still be read. PTO goes through the PTO
 * writes so the calendar never disagrees with the time card.
 */
import { correctTimeClockEntry, createTimeClockEntry, deleteTimeClockEntry, createAuditLog } from './apiClient'
import { addPtoDays, editPtoDay, removePtoDay } from './ptoDaysApi'
import type { DayDraft, DayValues } from './hoursEdit'
import type { TimeClockEntry } from '@/types'

type Snapshot = Partial<Pick<TimeClockEntry, 'workDate' | 'kind' | 'clockInAt' | 'clockOutAt' | 'minutes' | 'note'>>
const FIELDS = ['workDate', 'kind', 'clockInAt', 'clockOutAt', 'minutes', 'note'] as const

async function audit(driverId: string, user: string, action: 'create' | 'update' | 'delete', before: Snapshot, after: Snapshot) {
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const f of FIELDS) {
    const from = before[f] ?? null
    const to = after[f] ?? null
    if (from !== to || f === 'workDate') changes[`timeClock.${f}`] = { from, to }
  }
  // The edit has already happened; a missed audit line must not report it as failed.
  await createAuditLog({ entityType: 'Driver', entityId: driverId, action, user, changes })
    .catch((e) => console.warn('[hours] time card audit not written', e))
}

export async function addDay(draft: DayDraft, values: DayValues, staffEmail: string): Promise<void> {
  const minutes = values.minutes ?? 0
  if (draft.kind === 'PTO') {
    await addPtoDays({ driverId: draft.driverId, dates: [draft.date], minutes, note: values.note, staffEmail })
  } else {
    const stamp = values.note ? `${values.note} (entered by ${staffEmail})` : `Entered by ${staffEmail}`
    await createTimeClockEntry({
      driverId: draft.driverId, workDate: draft.date, kind: draft.kind,
      clockInAt: values.clockInAt ?? null, clockOutAt: values.clockOutAt ?? null,
      minutes, note: stamp, source: 'STAFF',
    })
  }
  await audit(draft.driverId, staffEmail, 'create', {}, { workDate: draft.date, kind: draft.kind, ...values })
}

export async function changeDay(row: TimeClockEntry, values: DayValues, staffEmail: string): Promise<void> {
  if (row.kind === 'PTO') {
    await editPtoDay(row, { minutes: values.minutes ?? 0, note: values.note }, staffEmail)
  } else {
    const { minutes, ...rest } = values
    await correctTimeClockEntry(row, { ...rest, ...(minutes === null ? {} : { minutes }) }, staffEmail)
  }
  await audit(row.driverId, staffEmail, 'update', row, { ...row, ...values })
}

export async function removeDay(row: TimeClockEntry, staffEmail: string): Promise<void> {
  if (row.kind === 'PTO') await removePtoDay(row)
  else await deleteTimeClockEntry(row.id)
  await audit(row.driverId, staffEmail, 'delete', row, { workDate: row.workDate })
}
