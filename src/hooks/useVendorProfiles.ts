import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { createVendorProfile, listVendorProfiles, routeMaintenanceVendor, updateVendorProfile, type VendorProfileInput } from '@/lib/apiClient'
import type { VendorProfile } from '@/types/vendorAp'
import { findVendorProfile } from '@/lib/vendorStatement'

/** Vendor profiles (Ryne 2026-12-08): load once, and keep the list in step with every save. */
export function useVendorProfiles() {
  const [profiles, setProfiles] = useState<VendorProfile[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(() => {
    listVendorProfiles()
      .then((rows) => { setProfiles(rows); setError(null) })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load vendor profiles'))
      .finally(() => setLoading(false))
  }, [])
  useEffect(() => { refresh() }, [refresh])

  /** A vendor just became a maintenance vendor: its open bills also go to Fleet > Invoices for Jason. Never fails the save. */
  const routeOpenBills = useCallback(async (row: VendorProfile) => {
    try {
      const { routed, skippedNoAmount } = await routeMaintenanceVendor(row.name, row.aliases ?? [])
      if (routed > 0) toast.success(`${routed} open bill${routed === 1 ? '' : 's'} from ${row.name} sent to Fleet > Invoices for Jason to allocate`)
      if (skippedNoAmount > 0) toast.message(`${skippedNoAmount} ${row.name} bill${skippedNoAmount === 1 ? ' has' : 's have'} no amount yet, so ${skippedNoAmount === 1 ? 'it was' : 'they were'} not sent. Fill the amount in, then save the vendor tag again.`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send the open bills to Fleet > Invoices')
    }
  }, [])

  const create = useCallback(async (input: VendorProfileInput) => {
    // Never a second profile for the same vendor: look at the saved list (not just what this page loaded) and fold into it.
    const saved = await listVendorProfiles().catch(() => profiles)
    const existing = findVendorProfile(saved, input.name)
    if (existing) {
      const { name: _name, ...rest } = input
      const merged = await updateVendorProfile(existing.id, { ...rest, aliases: [...new Set([...(existing.aliases ?? []), ...(input.aliases ?? [])])] })
      setProfiles((prev) => (prev.some((p) => p.id === merged.id) ? prev.map((p) => (p.id === merged.id ? merged : p)) : [...prev, merged]))
      return merged
    }
    const row = await createVendorProfile(input)
    setProfiles((prev) => [...prev, row])
    if (row.isMaintenance) void routeOpenBills(row)
    return row
  }, [routeOpenBills, profiles])
  const update = useCallback(async (id: string, patch: Partial<VendorProfileInput>) => {
    const before = profiles.find((p) => p.id === id)
    const row = await updateVendorProfile(id, patch)
    setProfiles((prev) => prev.map((p) => (p.id === id ? row : p)))
    if (row.isMaintenance && !before?.isMaintenance) void routeOpenBills(row)
    return row
  }, [profiles, routeOpenBills])

  return { profiles, loading, error, refresh, create, update }
}
