export type EquipmentType = 'truck' | 'trailer'
export type Ownership = 'owned' | 'leased' | 'rented' | 'financed'
export type EldSource = 'motive' | 'manual' | 'blueink'
export type OwnershipType = 'COMPANY' | 'OWNER_OPERATOR'
export type FleetGroup = 'LOCAL' | 'AMAZON' | 'BOX_TRUCK'
/** A driver's fleet: the truck fleets, plus owner operators who run their own truck. */
export type DriverFleet = FleetGroup | 'OWNER_OPERATOR'
export type TaskPriority = 'high' | 'med' | 'low'
export type TaskStatus = 'upcoming' | 'complete'

export interface Equipment {
  id: string
  type: EquipmentType
  unitNumber: string
  nickname?: string
  vin?: string
  plate?: string
  make: string
  model: string
  year?: number
  mileage?: number
  ownership: Ownership
  insured: boolean
  active: boolean
  /** The day the truck or trailer was marked inactive (YYYY-MM-DD). */
  inactiveSince?: string | null
  dotInspectionDate?: string | null // YYYY-MM-DD; null clears it
  iftaExpirationDate?: string | null // null clears it
  irpExpirationDate?: string | null
  insuranceExpirationDate?: string | null
  bobtailInsuranceDate?: string
  assignedDriverId?: string | null
  fleetManagerAssignee?: string     // 'jason' | 'ryne' | ''
  onTollwayAccount: boolean
  fuelCardNumbers?: string[]    // EFS card # prefixes, e.g. ["00007"]
  eldSource?: EldSource         // 'motive' (auto-sync) | 'manual' (own ELD); default motive
  eldSerialNumber?: string      // own-ELD device serial (manual trucks)
  motiveVehicleNumber?: string | null // Motive vehicle # when it differs from unitNumber (ELD carried over from a retired truck)
  /** Motive Share Live Location link for this truck, pasted once from Fleet View. */
  trackingUrl?: string | null
  /** Code behind the truck's permanent BCAT tracking link; regenerate to revoke every copy. */
  trackingCode?: string | null
  fleetGroup?: FleetGroup | null // LOCAL (Ivan) | AMAZON — source of truth for profitability grouping
  lastPmDate?: string           // YYYY-MM-DD of the last preventive-maintenance service
  lastPmMileage?: number        // odometer (mi) at the last PM — next PM due at +25k
  notes?: string
  createdAt: string
  updatedAt: string
}

export interface MaintenanceTask {
  id: string
  equipmentId: string
  title: string
  dueDate?: string                  // YYYY-MM-DD
  priority: TaskPriority
  status: TaskStatus
  completedDate?: string | null     // YYYY-MM-DD — stamped when marked complete, cleared on reopen
  notes?: string
  autoDot: boolean
  assignee?: string
  createdAt: string
  updatedAt: string
}

export interface MaintenanceInvoice {
  id: string
  equipmentId: string
  date?: string                     // YYYY-MM-DD
  vendor?: string
  description?: string
  amount: number                    // cents
  invoiceNumber?: string
  paymentMethod?: string
  paymentDate?: string
  assignee?: string
  source?: string | null            // 'EMAIL' (repairs@ pipeline) | 'MANUAL'
  status?: InvoiceStatus | null     // 'PENDING' | 'POSTED' | 'ARCHIVED'; null ≈ POSTED (legacy/manual)
  reviewedBy?: string | null        // who posted/archived it
  externalId?: string | null        // stable identity of the source document (ingest dedup)
  vendorPayableId?: string | null   // the Vendors-page payable this invoice already has
  createdAt: string
  updatedAt: string
}

export type InvoiceStatus = 'PENDING' | 'POSTED' | 'ARCHIVED'
