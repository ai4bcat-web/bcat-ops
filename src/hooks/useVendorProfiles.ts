import { useCallback, useEffect, useState } from 'react'
import { createVendorProfile, listVendorProfiles, updateVendorProfile, type VendorProfileInput } from '@/lib/apiClient'
import type { VendorProfile } from '@/types/vendorAp'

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

  const create = useCallback(async (input: VendorProfileInput) => {
    const row = await createVendorProfile(input)
    setProfiles((prev) => [...prev, row])
    return row
  }, [])
  const update = useCallback(async (id: string, patch: Partial<VendorProfileInput>) => {
    const row = await updateVendorProfile(id, patch)
    setProfiles((prev) => prev.map((p) => (p.id === id ? row : p)))
    return row
  }, [])

  return { profiles, loading, error, refresh, create, update }
}
