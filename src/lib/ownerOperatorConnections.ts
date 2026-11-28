/**
 * Owner operators are only fully set up once two outside systems know who they are: Motive (their ELD,
 * which feeds the GPS map and their hours log) and the fuel card (which feeds their settlement fuel).
 * This is the pure check for both, so the profile, the driver list and the Document overview agree.
 *
 * Nothing here is new data. It reads the fields the rest of the app already matches on:
 *   - Driver.motiveDriverId        the Motive user id, set by staff (src/lib/motiveDriverMatch.ts)
 *   - DriverPaySetting.fuelCardNumber / fuelCardHistory   the EFS card prefix settlements match fuel on
 *   - Equipment.fuelCardNumbers    the truck's EFS card prefixes (a card on the truck counts too)
 *   - Equipment.eldSource          'manual' = the truck has its own ELD, so no Motive link is expected
 */
import type { Driver } from '@/types'
import type { Equipment } from '@/types/equipment'
import type { DriverPaySetting } from '@/lib/apiClient'
import { classificationForFleet } from './fileHub'

export type ConnectionKey = 'motive' | 'fuel_card'

export interface ConnectionGap {
  key: ConnectionKey
  /** Short name for a badge or list: "Motive", "Fuel card". */
  label: string
  /** One plain sentence for the profile and the overview. */
  message: string
}

type DriverLike = Pick<Driver, 'active' | 'type' | 'fleetGroup' | 'driverType' | 'motiveDriverId'>
type TruckLike = Pick<Equipment, 'eldSource' | 'fuelCardNumbers'>
type SettingLike = Pick<DriverPaySetting, 'fuelCardNumber' | 'fuelCardHistory'>

/** An active owner operator (Amazon drivers read as owner operators, as everywhere else). */
export function isOwnerOperatorDriver(d: Pick<DriverLike, 'active' | 'type' | 'fleetGroup' | 'driverType'>): boolean {
  if (d.active === false || d.type === 'broker') return false
  return classificationForFleet(d.fleetGroup) === 'OWNER_OPERATOR' || d.driverType === 'OWNER_OPERATOR'
}

export function hasMotiveLink(driver: Pick<DriverLike, 'motiveDriverId'>, truck?: Pick<TruckLike, 'eldSource'> | null): boolean {
  if (driver.motiveDriverId != null && Number.isFinite(Number(driver.motiveDriverId))) return true
  // The truck carries its own (non-Motive) ELD: there is no Motive account to link.
  return truck?.eldSource === 'manual'
}

export function hasFuelCard(setting: SettingLike | undefined | null, truck: Pick<TruckLike, 'fuelCardNumbers'> | undefined | null, todayIso: string): boolean {
  if (setting?.fuelCardNumber?.trim()) return true
  const windows = (setting?.fuelCardHistory ?? []) as Array<{ from?: string; until?: string; cardNumber?: string }>
  if (windows.some((w) => w.cardNumber?.trim() && (!w.from || w.from <= todayIso) && (!w.until || todayIso < w.until))) return true
  return (truck?.fuelCardNumbers ?? []).some((c) => c.trim())
}

/**
 * What is missing for one driver. Empty for anyone who is not an active owner operator.
 * `setting === undefined` means "no pay setting is loaded for them", which reads as no card.
 */
export function connectionGaps(args: {
  driver: DriverLike
  truck?: TruckLike | null
  setting?: SettingLike | null
  todayIso: string
  /** False when the pay settings could not be read (a person without access): the fuel card is then not judged. */
  fuelKnown?: boolean
}): ConnectionGap[] {
  const { driver, truck, setting, todayIso, fuelKnown = true } = args
  if (!isOwnerOperatorDriver(driver)) return []
  const gaps: ConnectionGap[] = []
  if (!hasMotiveLink(driver, truck)) {
    gaps.push({ key: 'motive', label: 'Motive', message: 'Motive (ELD) is not connected. Enter the Motive driver id so their GPS and hours log link up.' })
  }
  if (fuelKnown && !hasFuelCard(setting, truck, todayIso)) {
    gaps.push({ key: 'fuel_card', label: 'Fuel card', message: 'No fuel card is on file. Enter the card so their fuel lands on the settlement.' })
  }
  return gaps
}

/** The EFS card prefix as the importer matches it: digits only, at least one. A short entry is a warning, never a block. */
export function fuelCardWarning(raw: string): string | null {
  const t = raw.trim()
  if (!t) return null
  if (/\D/.test(t)) return 'A card is digits only. Letters or spaces will not match the fuel report.'
  if (t.length > 5) return 'Fuel reports carry the short card prefix (about 5 digits). A longer number may not match.'
  return null
}

export function motiveIdWarning(raw: string): string | null {
  const t = raw.trim()
  if (!t) return null
  if (!/^\d+$/.test(t)) return 'A Motive driver id is a number (for example 3580563).'
  if (t.length < 5) return 'That is shorter than the Motive ids we have seen. Check it in Motive under the driver.'
  return null
}
