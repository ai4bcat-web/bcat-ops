import type { DriverPaySetting } from '@/lib/apiClient'

/**
 * One pay setting per driver (settlement page and driver profile). A driver can end up with two pay-setting rows (a save retried while a dialog was stuck made two for
 * Daniel Palmer), and each used to produce its own chip and statement. The row carrying the dated owner-operator window (the date the
 * driver was switched) wins, because it is the one that knows which weeks belong here; otherwise the most recently saved row.
 */
export function onePaySettingPerDriver(settings: DriverPaySetting[]): DriverPaySetting[] {
  const hasWindow = (s: DriverPaySetting) => (s.rateHistory ?? []).some((w) => w.ownerOpFrom || w.ownerOpTo)
  const best = new Map<string, DriverPaySetting>()
  for (const s of settings) {
    const cur = best.get(s.driverId)
    if (!cur) { best.set(s.driverId, s); continue }
    const better = hasWindow(s) !== hasWindow(cur) ? hasWindow(s) : (s.updatedAt ?? '') > (cur.updatedAt ?? '')
    if (better) best.set(s.driverId, s)
  }
  const keep = new Set(best.values())
  return settings.filter((s) => keep.has(s))
}
