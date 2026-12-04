/** Puts a weekday paid holiday on every time clock driver's card. Runs once, early on each day. */
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { autoPaidHolidayOn, getsHolidayPay } from '../../../src/lib/holidayCalendar'
import { STANDARD_DAY_MINUTES } from '../../../src/lib/timeClock'

type Driver = Parameters<typeof getsHolidayPay>[0] & { id: string }

export async function addHolidayPay(deps: {
  date: string
  ddb: Pick<DynamoDBDocumentClient, 'send'>
  table: string
  drivers: () => Promise<Driver[]>
  paySettings: () => Promise<Array<{ driverId: string; active?: boolean | null; payGroup?: string | null }>>
  entries: () => Promise<Array<{ driverId: string; workDate: string; kind: string }>>
}): Promise<{ holiday: string | null; added: string[] }> {
  const holiday = autoPaidHolidayOn(deps.date)
  if (!holiday) return { holiday: null, added: [] }
  const [drivers, settings, entries] = await Promise.all([deps.drivers(), deps.paySettings(), deps.entries()])
  // The office may have filed it already by hand.
  const have = new Set(entries.filter((e) => e.kind === 'HOLIDAY' && e.workDate === deps.date).map((e) => e.driverId))
  const added: string[] = []
  const now = new Date().toISOString()
  for (const d of drivers) {
    const payGroup = settings.find((s) => s.driverId === d.id && s.active !== false)?.payGroup
    if (have.has(d.id) || !getsHolidayPay({ ...d, payGroup }, deps.date)) continue
    try {
      // One id per driver and day, so a retried run cannot pay it twice.
      await deps.ddb.send(new PutCommand({
        TableName: deps.table,
        Item: {
          id: `holiday-${d.id}-${deps.date}`, __typename: 'TimeClockEntry', driverId: d.id, workDate: deps.date, kind: 'HOLIDAY',
          minutes: STANDARD_DAY_MINUTES, note: `${holiday.label} (added automatically)`, source: 'STAFF', createdAt: now, updatedAt: now,
        },
        ConditionExpression: 'attribute_not_exists(id)',
      }))
      added.push(d.id)
    } catch (err) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err
    }
  }
  return { holiday: holiday.label, added }
}
