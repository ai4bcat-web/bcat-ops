/**
 * When the paid holidays fall, and who gets one added to their time card.
 *
 * A holiday on a weekday is paid automatically on the day. One on a Saturday or Sunday is not:
 * which day is paid is decided case by case, so the Hours page flags it for the office instead.
 */
import { driverProgramOf, timeClockFor, type ProgramInputs } from './driverProgram'
import { PAID_HOLIDAYS, type PaidHolidayKey } from './timeClock'

export interface DatedHoliday { key: PaidHolidayKey; label: string; date: string }

const iso = (y: number, month: number, day: number) => new Date(Date.UTC(y, month - 1, day, 12)).toISOString().slice(0, 10)
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay()

/** The nth (1-based) given weekday of a month. */
function nthWeekday(y: number, month: number, dow: number, n: number): string {
  const first = weekday(iso(y, month, 1))
  return iso(y, month, 1 + ((dow - first + 7) % 7) + (n - 1) * 7)
}

function lastMonday(y: number, month: number): string {
  const end = new Date(Date.UTC(y, month, 0, 12))
  end.setUTCDate(end.getUTCDate() - ((end.getUTCDay() + 6) % 7))
  return end.toISOString().slice(0, 10)
}

export function holidaysIn(year: number): DatedHoliday[] {
  const dates: Record<PaidHolidayKey, string> = {
    NEW_YEARS: iso(year, 1, 1),
    MEMORIAL: lastMonday(year, 5),
    JULY_4: iso(year, 7, 4),
    LABOR: nthWeekday(year, 9, 1, 1),
    THANKSGIVING: nthWeekday(year, 11, 4, 4),
    CHRISTMAS: iso(year, 12, 25),
  }
  return PAID_HOLIDAYS.map((h) => ({ key: h.key, label: h.label, date: dates[h.key] }))
}

export const isWeekend = (date: string) => weekday(date) === 0 || weekday(date) === 6

/** The holiday to pay automatically on this date: a paid holiday that falls on a weekday. */
export function autoPaidHolidayOn(date: string): DatedHoliday | null {
  const hit = holidaysIn(Number(date.slice(0, 4))).find((h) => h.date === date)
  return hit && !isWeekend(date) ? hit : null
}

/** Active time clock drivers hired by that day. */
export function getsHolidayPay(
  driver: ProgramInputs & { active?: boolean | null; type?: string | null; hireDate?: string | null },
  date: string,
): boolean {
  if (driver.active === false || driver.type === 'broker') return false
  if (driver.hireDate && driver.hireDate > date) return false
  return driverProgramOf(driver) === 'PAPERWORK' && timeClockFor(driver)
}

const DAY_MS = 86_400_000
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / DAY_MS)

/** How long before and after a weekend holiday the office is asked about it. */
export const FLAG_DAYS_BEFORE = 30
export const FLAG_DAYS_AFTER = 14
/** Holiday pay filed this close to the holiday, under its name, settles it. */
const SETTLED_WITHIN_DAYS = 4

/** Weekend holidays near today that have no holiday pay filed for them yet. */
export function weekendHolidaysToDecide(
  today: string,
  entries: ReadonlyArray<{ workDate: string; kind: string; note?: string | null }>,
): DatedHoliday[] {
  const year = Number(today.slice(0, 4))
  return [year - 1, year, year + 1].flatMap(holidaysIn).filter((h) => {
    const away = daysBetween(today, h.date)
    if (!isWeekend(h.date) || away > FLAG_DAYS_BEFORE || away < -FLAG_DAYS_AFTER) return false
    return !entries.some((e) => e.kind === 'HOLIDAY' && (e.note ?? '').startsWith(h.label) && Math.abs(daysBetween(h.date, e.workDate)) <= SETTLED_WITHIN_DAYS)
  })
}
