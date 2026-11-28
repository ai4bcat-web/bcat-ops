import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { UserPlus } from 'lucide-react'
import { TmsButton, TmsSegmentedTabs } from '@/features/tms/kit'
import { TmsScrollPage } from '@/features/tms/kit/TmsScrollPage'
import { ApDenseList } from '@/features/ap/ApDenseList'
import { driverColumns, rowMissing, type DriverRow } from './driverColumns'
import { isFleetProfilesOnly } from '@/lib/profileAccess'
import { useAppStore } from '@/store/useAppStore'
import { useAuth } from '@/hooks/useAuth'
import { useFileHub } from '@/hooks/useFileHub'
import { useDriverPaySettings } from './useDriverPaySettings'
import { docsSummary } from '../driverProfileModel'

type StatusTab = 'active' | 'inactive' | 'all'

/** Profiles ▸ Drivers: every driver in one searchable list. A row opens that driver's profile. */
export function DriversListPage() {
  const navigate = useNavigate()
  const { user, isAdmin } = useAuth()
  const drivers = useAppStore((s) => s.drivers)
  const equipment = useAppStore((s) => s.equipment)
  const hub = useFileHub()
  const { byDriver, loading: payLoading, error: payError } = useDriverPaySettings()
  const [tab, setTab] = useState<StatusTab>('active')
  const [missingOnly, setMissingOnly] = useState(false)
  const missingOpts = useMemo(() => ({ todayIso: new Date().toISOString().slice(0, 10), fuelKnown: !isFleetProfilesOnly(user?.email, user?.groups) && !payLoading && !payError }), [user?.email, user?.groups, payLoading, payError])

  const rows = useMemo<DriverRow[]>(() => {
    const byId = new Map(equipment.map((e) => [e.id, e]))
    return drivers
      .filter((d) => (d.type ?? 'driver') !== 'broker')
      .map((driver) => ({
        driver,
        truck: driver.assignedTruckId ? byId.get(driver.assignedTruckId) : undefined,
        trailer: driver.assignedTrailerId ? byId.get(driver.assignedTrailerId) : undefined,
        docs: docsSummary(driver.fleetGroup, (key) => hub.stateFor('DRIVER', driver.id, key), isAdmin),
        pay: byDriver.get(driver.id),
      }))
      .sort((a, b) => a.driver.name.localeCompare(b.driver.name))
  }, [drivers, equipment, hub, byDriver, isAdmin])

  const counts = useMemo(() => ({
    active: rows.filter((r) => r.driver.active).length,
    inactive: rows.filter((r) => !r.driver.active).length,
    all: rows.length,
    missing: rows.filter((r) => rowMissing(r, missingOpts).length > 0).length,
  }), [rows, missingOpts])
  const shown = useMemo(
    () => rows
      .filter((r) => (tab === 'all' ? true : tab === 'active' ? r.driver.active : !r.driver.active))
      .filter((r) => !missingOnly || rowMissing(r, missingOpts).length > 0),
    [rows, tab, missingOnly, missingOpts],
  )
  const columns = useMemo(() => driverColumns(missingOpts), [missingOpts])

  return (
    <TmsScrollPage
      title="Drivers"
      subtitle="Everyone who drives for you: pay, truck, documents and details in one profile"
      width="full"
      data-testid="drivers-page"
      actions={(
        <TmsButton variant="primary" onClick={() => navigate('/profiles/drivers/new')} data-testid="drivers-add">
          <UserPlus size={15} /> Add driver
        </TmsButton>
      )}
      toolbar={(
        <div className="flex flex-wrap items-center gap-2">
          <TmsSegmentedTabs
            aria-label="Driver status"
            active={tab}
            onSelect={(k) => setTab(k as StatusTab)}
            tabs={[
              { key: 'active', label: 'Active', count: counts.active },
              { key: 'inactive', label: 'Inactive', count: counts.inactive },
              { key: 'all', label: 'All', count: counts.all },
            ]}
          />
          {counts.missing > 0 || missingOnly ? (
            <TmsButton
              size="sm"
              variant={missingOnly ? 'primary' : 'secondary'}
              aria-pressed={missingOnly}
              onClick={() => setMissingOnly((v) => !v)}
              title="Active drivers missing a hire date, phone or driver type"
              data-testid="drivers-missing-filter"
            >
              Missing info ({counts.missing})
            </TmsButton>
          ) : null}
        </div>
      )}
    >
      <ApDenseList<DriverRow>
        email={user?.email}
        config={{
          gridId: 'profiles-drivers',
          columns,
          rows: shown,
          rowKey: (r) => r.driver.id,
          onRowClick: (r) => navigate(`/profiles/drivers/${r.driver.id}`),
          emptyText: 'No drivers match. Add one with “Add driver”.',
          searchPlaceholder: 'Search name, phone, truck, dispatcher…',
          ariaLabel: 'Drivers',
        }}
      />
    </TmsScrollPage>
  )
}
