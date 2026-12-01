import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  createDriverPaySetting, listDriverPaySettings, updateDriverPaySetting, type DriverPaySetting,
} from '@/lib/apiClient'
import { invalidateLists } from '@/lib/listCache'
import { onePaySettingPerDriver } from '@/lib/paySettingChoice'

export type PaySettingPatch = Omit<DriverPaySetting, 'id' | 'createdAt' | 'updatedAt' | 'driverId'>

/**
 * Every driver's stored pay setting, and the one save path. These are the SAME DriverPaySetting
 * rows the Amazon, Box Truck and Owner Operator settlement pages read and write (same list, create
 * and update calls, the same optimistic-concurrency `expectedUpdatedAt`), so editing pay on a
 * profile changes the next settlement exactly as editing it on the settlement page does.
 */
export function useDriverPaySettings() {
  const [settings, setSettings] = useState<DriverPaySetting[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => listDriverPaySettings()
    .then((rows) => { setSettings(rows); setError(null) })
    .catch((err: unknown) => { setError(err instanceof Error ? err.message : String(err)) })
    .finally(() => setLoading(false)), [])
  useEffect(() => { void load() }, [load])

  // One row per driver, chosen the same way the settlement page chooses it. A driver can hold two rows (a retried save made two for Daniel
  // Palmer); the profile must show, and save to, the SAME row. It used to show the last row but save to the first, so every save failed the
  // 'changed since you opened them' check.
  const rows = useMemo(() => onePaySettingPerDriver(settings), [settings])
  const byDriver = useMemo(() => new Map(rows.map((s) => [s.driverId, s])), [rows])

  const save = useCallback(async (driverId: string, patch: PaySettingPatch, expectedUpdatedAt: string | undefined) => {
    const existing = rows.find((s) => s.driverId === driverId)
    if (existing) {
      const updated = await updateDriverPaySetting(existing.id, patch, expectedUpdatedAt ?? '')
      setSettings((prev) => prev.map((s) => (s.id === existing.id ? updated : s)))
      return updated
    }
    const created = await createDriverPaySetting({ driverId, ...patch })
    setSettings((prev) => [...prev, created])
    return created
  }, [rows])

  /**
   * Fuel card only. Touches no other field, and when the stored row has moved on since the page loaded it reloads the rows and tries once
   * more, so nobody has to reload the page to enter a card.
   */
  const saveFuelCard = useCallback(async (driverId: string, cardNumber: string) => {
    const write = async (current: DriverPaySetting[]) => {
      const target = onePaySettingPerDriver(current).find((s) => s.driverId === driverId)
      if (!target) throw new Error('Set up this driver’s pay first, then the card goes in with it.')
      return updateDriverPaySetting(target.id, { fuelCardNumber: cardNumber }, target.updatedAt)
    }
    let updated: DriverPaySetting
    try {
      updated = await write(settings)
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes('changed since you opened')) throw err
      invalidateLists('shared:driverPaySettings')
      const fresh = await listDriverPaySettings()
      setSettings(fresh)
      updated = await write(fresh)
    }
    setSettings((prev) => prev.map((s) => (s.id === updated.id ? updated : s)))
    return updated
  }, [settings])

  return { settings, byDriver, loading, error, save, saveFuelCard, refresh: load }
}
