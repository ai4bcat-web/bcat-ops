import { useMemo, useCallback } from 'react'
import { useLoads, useEnsureLoadRange } from './useLoads'
import { useDrivers } from './useDrivers'
import { useTrucks } from './useTrucks'
import { useFuelTransactions, type FuelTransaction } from './useFuelTransactions'
import { useExpenseData } from './useExpenseData'
import { useTruckMileage } from './useTruckMileage'
import type { TruckMileage } from '@/lib/apiClient'
import { useDriverPay } from './useDriverPay'
import { driverForTruck } from '@/lib/assignments'
import { ORPHAN_UNITS_BY_GROUP, truckInFleet, orphanTruckId, combinedPayDriverId, isCombinedPayDriverId } from '@/lib/fleetGroups'
import { useCurrentInsurance } from './useCurrentInsurance'
import { isPosted } from '@/lib/invoiceStatus'
import { withResolvedTruckIds } from '@/lib/fuelTruckResolve'
import { calcFleetProfitability } from '@/lib/fleetProfitability'
import { getFleetExpenses, type TruckExpenseSummary } from '@/lib/expenseAllocation'
import type { DateRange, MemberTruck, FleetProfitabilityResult } from '@/lib/fleetProfitability'
import type { ExpenseRecordInput, ExpenseTypeRecord } from '@/lib/expenseAllocation'
import { useAppStore } from '@/store/useAppStore'
import type { FleetGroup } from '@/types/equipment'

/** Synthetic expense type used to fold MaintenanceInvoice rows into the engine. */
const MAINT_INVOICE_TYPE_ID = '__maintenance_invoice__'

export interface FleetProfitabilityHookResult {
  data:    FleetProfitabilityResult | null
  members: MemberTruck[]
  loading: boolean
  error:   string | null
  refresh: () => void
  /** Compute the result for any range from the same assembled data (for trend charts). */
  computeForRange: (range: DateRange) => FleetProfitabilityResult
  /** Fuel transactions with truckId resolved from the card number where it was missing. */
  fuelTxs: FuelTransaction[]
  /** Costs by equipment id over a range, by category (trucks and trailers). */
  expensesByTruck: (range: DateRange) => Record<string, TruckExpenseSummary>
  /** Motive DAY mileage rows (miles + gallons burned per truck per day). */
  mileageRows: TruckMileage[]
}

/**
 * Composes loads, equipment, drivers, fuel, expenses, mileage and driver pay into a
 * weekly profitability roll-up for one fleet group. Membership is driven by
 * Equipment.fleetGroup (source of truth), plus any Motive-only orphan units bridged
 * via ORPHAN_UNITS_BY_GROUP until they get Equipment records.
 */
export function useFleetProfitability(range: DateRange, group: FleetGroup): FleetProfitabilityHookResult {
  const { loads } = useLoads()
  const ready = useEnsureLoadRange(range.start, range.end)
  const { drivers } = useDrivers()
  const { equipment } = useTrucks()
  const fuel = useFuelTransactions()
  const exp = useExpenseData()
  const mileage = useTruckMileage('DAY')
  const pay = useDriverPay()
  const insurance = useCurrentInsurance()
  const insuranceRange = insurance.rangeByTruck
  const maintenanceInvoices = useAppStore((s) => s.maintenanceInvoices)

  // Fuel rows imported before their card was mapped on the truck record have no truckId;
  // attribute them by card number so the P&L counts every gallon.
  const fuelTxs = useMemo(() => withResolvedTruckIds(fuel.transactions, equipment), [fuel.transactions, equipment])

  const loading = fuel.loading || exp.loading || mileage.loading || pay.loading || !ready
  const error = fuel.error || exp.error || mileage.error || pay.error || null

  const refresh = useMemo(
    () => () => { fuel.refresh?.(); exp.refresh(); mileage.refresh(); pay.refresh() },
    [fuel, exp, mileage, pay],
  )

  const members = useMemo<MemberTruck[]>(() => {
    // 1. Equipment-backed members — fleetGroup is the source of truth. Inactive
    //    (retired) trucks stay: they own their historical months, and retirement has
    //    no date. Stop a retired truck's costs by ending its RecurringExpenses.
    const equipMembers: MemberTruck[] = equipment
      .filter((e) => e.type === 'truck' && truckInFleet(e.fleetGroup, group))
      .map((e) => ({
        truckId:      e.id,
        unitNumber:   e.unitNumber,
        driverName:   driverForTruck(e.id, drivers)?.name ?? null,
        hasEquipment: true,
        hasFuelCard:  (e.fuelCardNumbers ?? []).length > 0,
      }))

    // 2. Orphan Motive-only members (no Equipment record / no fuel card yet).
    //    A unit with ANY truck Equipment record is governed by Equipment.fleetGroup
    //    (the source of truth) — never bridge it via the orphan list, not even into a
    //    different group. So exclude every unit that already has an Equipment record,
    //    not just members of the current group (else a unit reassigned to another
    //    fleet would still be force-added here).
    const equipTruckUnits = new Set(
      equipment.filter((e) => e.type === 'truck').map((e) => e.unitNumber),
    )
    const orphanMembers: MemberTruck[] = (ORPHAN_UNITS_BY_GROUP[group] ?? [])
      .filter((unit) => !equipTruckUnits.has(unit))
      .map((unit) => {
        const truckId = orphanTruckId(unit)
        return {
          truckId,
          unitNumber:   unit,
          driverName:   driverForTruck(truckId, drivers)?.name ?? null,
          hasEquipment: false,
          hasFuelCard:  false,
        }
      })

    return [...equipMembers, ...orphanMembers].sort((a, b) => a.unitNumber.localeCompare(b.unitNumber))
  }, [equipment, drivers, group])

  /** Compute the result for ANY range from the already-assembled fleet data (reused to
   *  draw a week-over-week trend without re-fetching). */
  // A load is revenue on its delivery day. Loads booked for a later date are not delivered
  // yet, so the current month must not count them — the month's range runs to the 31st.
  const deliveredLoads = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10)
    return loads.filter((l) => !l.deliveryAppt || l.deliveryAppt.slice(0, 10) <= today)
  }, [loads])

  // Fold MaintenanceInvoice rows (amount in CENTS, attributed to the equipment they
  // were logged against) into the engine as DIRECT MAINTENANCE expense records, so
  // repair spend counts toward fleet net. Invoices on non-member equipment (e.g.
  // trailers not allocated to a truck) are dropped by the member filter.
  const { expenseRecords, expenseTypes } = useMemo(() => {
    const expenseRecords: ExpenseRecordInput[] = [
      ...exp.records.map((r) => ({ expenseTypeId: r.expenseTypeId, allocationId: r.allocationId, amount: r.amount, periodMonth: r.periodMonth, transactionDate: r.transactionDate, directTruckId: r.directTruckId })),
      ...maintenanceInvoices
        // Only POSTED invoices hit the P&L — pending (queued) and archived are excluded.
        .filter((inv) => inv.date && isPosted(inv))
        .map((inv) => ({ expenseTypeId: MAINT_INVOICE_TYPE_ID, allocationId: null, amount: inv.amount / 100, periodMonth: null, transactionDate: inv.date!, directTruckId: inv.equipmentId })),
    ]
    const expenseTypes: ExpenseTypeRecord[] = [
      ...exp.expenseTypes.map((t) => ({ id: t.id, category: t.category })),
      { id: MAINT_INVOICE_TYPE_ID, category: 'MAINTENANCE' },
    ]
    return { expenseRecords, expenseTypes }
  }, [exp.records, exp.expenseTypes, maintenanceInvoices])

  /** Every equipment id's costs over a range, by category: trucks AND trailers (the P&L only keeps member trucks). */
  const expensesByTruck = useCallback((r: DateRange): Record<string, TruckExpenseSummary> => getFleetExpenses(r.start, r.end, {
    fuelTxs: [], records: expenseRecords,
    recurring: exp.recurring.map((x) => ({ expenseTypeId: x.expenseTypeId, allocationId: x.allocationId, monthlyAmount: x.monthlyAmount, startMonth: x.startMonth, endMonth: x.endMonth, active: x.active })),
    allocations: exp.allocations.map((x) => ({ id: x.id, expenseTypeId: x.expenseTypeId, allocationMethod: x.allocationMethod, truckIds: x.truckIds ?? [] })),
    expenseTypes,
  }), [expenseRecords, expenseTypes, exp.recurring, exp.allocations])

  const computeForRange = useCallback((cfrRange: DateRange): FleetProfitabilityResult => {
    if (members.length === 0) {
      return { range: cfrRange, trucks: [], rollup: { revenue: 0, miles: 0, fuel: 0, insurance: 0, loan: 0, otherExpenses: 0, driverCost: 0, net: 0, revenuePerMile: null, fuelPerMile: null, categories: { insurance: 0, financing: 0, lease: 0, maintenance: 0, permits: 0, tolls: 0, other: 0 } }, revenueLeakage: { broker: 0, unattributed: 0, noTruck: 0 } }
    }

    return calcFleetProfitability(
      cfrRange,
      members,
      deliveredLoads.map((l) => ({ truckId: l.truckId, deliveryDriverId: l.deliveryDriverId, rate: l.rate, deliveryAppt: l.deliveryAppt })),
      fuelTxs.map((t) => ({ truckId: t.truckId, transactionDate: t.transactionDate, amount: t.amount, itemCategory: t.itemCategory, fuelType: t.fuelType, cardNumber: t.cardNumber, quantity: t.quantity })),
      expenseRecords,
      exp.recurring.map((r) => ({ expenseTypeId: r.expenseTypeId, allocationId: r.allocationId, monthlyAmount: r.monthlyAmount, startMonth: r.startMonth, endMonth: r.endMonth, active: r.active })),
      exp.allocations.map((a) => ({ id: a.id, expenseTypeId: a.expenseTypeId, allocationMethod: a.allocationMethod, truckIds: a.truckIds ?? [] })),
      expenseTypes,
      mileage.rows.map((m) => ({ truckId: m.truckId, periodStart: m.periodStart, periodType: m.periodType, miles: m.miles })),
      // Per-driver pay + this group's single "combined" entry; other groups' combined entries are excluded.
      pay.payPeriods
        .filter((p) => !isCombinedPayDriverId(p.driverId) || p.driverId === combinedPayDriverId(group))
        .map((p) => ({ driverId: p.driverId, periodStart: p.periodStart, periodEnd: p.periodEnd, grossPay: p.grossPay, combined: p.driverId === combinedPayDriverId(group) })),
      // Revenue follows the driver's fleet: a LOCAL driver's load is Ivan revenue whether or
      // not a truck is on file. The box truck rides inside the LOCAL P&L today.
      drivers.map((d) => ({ driverId: d.id, assignedTruckId: d.assignedTruckId, isBroker: d.type === 'broker', inFleet: d.fleetGroup === group || (group === 'LOCAL' && d.fleetGroup === 'BOX_TRUCK') })),
      // Insurance override: current-period premiums (truck + trailer share + WC share)
      // prorated to the range, replacing the legacy per-truck insurance in the P&L.
      insuranceRange(cfrRange),
    )
  }, [members, deliveredLoads, fuelTxs, expenseRecords, expenseTypes, exp.recurring, exp.allocations, mileage.rows, pay.payPeriods, drivers, maintenanceInvoices, group, insuranceRange])

  const data = useMemo<FleetProfitabilityResult | null>(() => computeForRange(range), [computeForRange, range])

  return { data, members, loading, error, refresh, computeForRange, expensesByTruck, fuelTxs, mileageRows: mileage.rows }
}
