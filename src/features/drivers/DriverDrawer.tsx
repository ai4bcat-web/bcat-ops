/**
 * The full driver editor — create and edit every field on a Driver record.
 *
 * Extracted from the old Drivers page so the Files hub owns it: the Drivers page was the
 * ONLY place able to create a driver or edit their phone, email, CDL, dates, calendar
 * colour, photo, broker flag or classification. Several of those are invisible on the
 * form itself but drive behaviour elsewhere — colour drives Calendar load colours, the
 * photo is the avatar shown app-wide, and type='broker' excludes a driver from pay.
 *
 * Truck and trailer assignment go through the store's assignTruckToDriver / driver
 * update so there is still exactly ONE assignment path, shared with the Fleet page.
 */
import { useState, useRef, useEffect } from 'react'
import { useForm, useWatch, Controller } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Trash2, Building2, Truck, Camera, Check, ShieldCheck, User } from 'lucide-react'
import { FormSection, Field } from '@/components/ui/form-section'
import { errorMessage } from '@/lib/utils/errorMessage'
import { activeUnits } from '@/lib/fleetActive'
import { useDrivers } from '@/hooks/useDrivers'
import { useAppStore } from '@/store/useAppStore'
import { uploadDriverPhoto, deleteDriverPhoto } from '@/lib/apiClient'
import { ownerOperatorChange, recordOwnerOperatorChange, type OwnerOperatorChange } from '@/lib/ownerOperatorChange'
import { OwnerOperatorDateDialog } from './OwnerOperatorDateDialog'
import { COLOR_MAP } from '@/lib/driverColors'
import { useDriverTypes } from '@/hooks/useDriverTypes'
import { classificationForFleet, driverExpiry } from '@/lib/fileHub'
import { useAllComplianceDocuments } from '@/hooks/useAllComplianceDocuments'
import type { ColorKey } from '@/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { SidePanel } from '@/features/files/SidePanel'
import { DriverPhones } from '@/components/DriverPhones'
import { useTruckConfigs } from '@/hooks/useTruckConfigs'
import { workPhoneFor } from '@/lib/workPhone'
import { panelBtn } from '@/lib/ui/panel-btn'
import { driverSchema, driverWarnings, type DriverFormValues } from '@/lib/schemas'
import type { Driver } from '@/types'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { usePtoUsed } from '@/hooks/usePtoUsed'

function PtoUsed({ driverId }: { driverId: string }) {
  const { year, days } = usePtoUsed(driverId)
  return (
    <span className="ml-auto text-xs text-muted-foreground tabular-nums">
      PTO used in {year}: {days === null ? '—' : `${days} ${days === 1 ? 'day' : 'days'}`}
    </span>
  )
}

/** Field names for the footer when a hard rule blocks the save. */
const HARD_FIELD_LABELS: Record<string, string> = {
  name: 'Name', type: 'Type', colorKey: 'Calendar colour', fleetGroup: 'Fleet', unitType: 'Unit type', motiveDriverId: 'Motive driver id',
}

function getInitials(name: string): string {
  return name.split(' ').slice(0, 2).map((n) => n[0] ?? '').join('').toUpperCase()
}

const DRIVER_COLOR_KEYS: ColorKey[] = [
  'driver-1','driver-2','driver-3','driver-4','driver-5','driver-6',
  'driver-7','driver-8','driver-9','driver-10','driver-11','driver-12',
]

function randomDriverColor(): ColorKey {
  return DRIVER_COLOR_KEYS[Math.floor(Math.random() * DRIVER_COLOR_KEYS.length)]
}

function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '').replace(/^1/, '')
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
  return raw
}

// ── Driver Drawer ─────────────────────────────────────────────────────────────

interface DriverDrawerProps {
  open: boolean
  driver: Driver | null
  onClose: () => void
  /** Open with the Hire date box focused (the profile banner's "Add hire date" link). */
  focusHireDate?: boolean
}

/** A value the driver file owns — shown here with where it came from, never typed. */
function ReadOnly({ label, value, from }: { label: string; value: string; from: string }) {
  return (
    <div>
      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 13, color: value === '—' ? 'var(--tms-muted)' : 'var(--tms-text)' }}>{value}</div>
      <div style={{ fontSize: 10.5, color: 'var(--tms-muted)', marginTop: 2 }}>{from}</div>
    </div>
  )
}

export function DriverDrawer({ open, driver: driverProp, onClose, focusHireDate }: DriverDrawerProps) {
  const { optionsFor } = useDriverTypes()
  // The prop is a snapshot from when Edit was clicked; anything uploaded or changed
  // since would be invisible. Prefer the live record.
  const liveDrivers = useAppStore((s) => s.drivers)
  const driver = driverProp ? (liveDrivers.find((d) => d.id === driverProp.id) ?? driverProp) : driverProp
  const { addDriver, updateDriver, deleteDriver } = useDrivers()
  const isEdit = driver !== null
  // An existing driver switched to or from owner operator: ask which date before saving.
  const [ownerOpAsk, setOwnerOpAsk] = useState<{ values: DriverFormValues; change: OwnerOperatorChange } | null>(null)

  // Photo state
  const photoInputRef = useRef<HTMLInputElement>(null)
  const [photoFile, setPhotoFile] = useState<File | null>(null)
  const [photoPreview, setPhotoPreview] = useState<string | null>(null)
  const [shouldDeletePhoto, setShouldDeletePhoto] = useState(false)

  const {
    register, handleSubmit, reset, control, setValue, setFocus,
    formState: { errors, isSubmitting },
  } = useForm<DriverFormValues>({
    resolver: zodResolver(driverSchema),
    defaultValues: { name: '', phone: '', active: true, type: 'driver', colorKey: undefined, notes: '', email: '', cdl: '', cdlExpiration: '', medCardExpiration: '', drugTestDate: '', hireDate: '', assignedTruckId: null, assignedTrailerId: null, fleetGroup: null, motiveDriverId: null, dispatcherPrimary: '', dispatcherBackup: '', ivanApp: null, timeClock: null, unitType: null, bobtail: null, ptoEligible: null },
  })

  // Trucks available to assign (manually-added or Motive-connected — both are Equipment).
  const trucks = activeUnits(useAppStore((s) => s.equipment), 'truck')
  const trailers = activeUnits(useAppStore((s) => s.equipment), 'trailer')

  // Read the DOCUMENTS, not just the driver record. The record only carries an expiry if
  // someone typed one during upload, so a CDL that is plainly on file could leave this
  // section empty — which is exactly what it looked like.
  const { docFor } = useAllComplianceDocuments()
  const docState = (documentType: string, recordDate?: string | null) => {
    const doc = driver ? docFor('DRIVER', driver.id, documentType) : undefined
    const info = driverExpiry(recordDate, doc)
    if (!doc?.s3Key && !info.date) return { value: 'Not on file', from: 'upload it in the driver file' }
    if (!info.date) return { value: 'On file', from: 'no expiry recorded — add one on the tile' }
    return {
      value: info.date,
      from: doc?.s3Key ? 'from the uploaded document' : 'on the driver record',
    }
  }

  const [watchType, watchName, watchColorKey, watchFleet, watchTruckId, watchBobtail] = useWatch({
    control,
    name: ['type', 'name', 'colorKey', 'fleetGroup', 'assignedTruckId', 'bobtail'],
  })
  // Problems that never block a save: shown beside the field and in the footer, and noted when it saves.
  const [wPhone, wEmail, wDispatcher, wBackup] = useWatch({ control, name: ['phone', 'email', 'dispatcherPrimary', 'dispatcherBackup'] })
  const warnings = driverWarnings({ phone: wPhone, email: wEmail, dispatcherPrimary: wDispatcher, dispatcherBackup: wBackup })
  const warningFor = (field: string) => warnings.find((w) => w.field === field)
  const warningNames = Array.from(new Set(warnings.map((w) => w.label)))

  // The work phone belongs to the truck selected in the form, so it follows the select live.
  // The personal number is the editable Phone field above it, so it is left out here.
  const { byId: truckConfigs } = useTruckConfigs()
  const workPhones = (() => {
    const phones = workPhoneFor({
      driver: { assignedTruckId: watchTruckId ?? null },
      truck: (id) => truckConfigs.get(id),
      unitNumber: trucks.find((t) => t.id === watchTruckId)?.unitNumber ?? null,
    })
    return { ...phones, personal: null, personalRaw: null }
  })()

  // Photo state follows the drawer: a fresh draft each time it opens or the driver changes.
  // Derived during render (not in an effect) so the form never paints the previous driver's photo.
  const photoKey = open ? (driver?.id ?? 'new') : null
  const [prevPhotoKey, setPrevPhotoKey] = useState<string | null>(null)
  if (prevPhotoKey !== photoKey) {
    setPrevPhotoKey(photoKey)
    if (photoKey !== null) {
      setPhotoFile(null)
      setPhotoPreview(driver?.photoUrl ?? null)
      setShouldDeletePhoto(false)
    }
  }

  // Reset the form whenever the drawer opens or the driver changes
  useEffect(() => {
    if (open) {
      reset(driver
        ? {
            name: driver.name, phone: driver.phone, active: driver.active,
            type: driver.type ?? 'driver', colorKey: driver.colorKey, notes: driver.notes ?? '',
            email: driver.email ?? '', cdl: driver.cdl ?? '',
            cdlExpiration: driver.cdlExpiration ?? '', medCardExpiration: driver.medCardExpiration ?? '',
            drugTestDate: driver.drugTestDate ?? '', hireDate: driver.hireDate ?? '',
            assignedTruckId: driver.assignedTruckId ?? null,
            motiveDriverId: driver.motiveDriverId ?? null,
            dispatcherPrimary: driver.dispatcherPrimary ?? '',
            dispatcherBackup: driver.dispatcherBackup ?? '',
            ivanApp: driver.ivanApp ?? null,
            timeClock: driver.timeClock ?? null,
            bobtail: driver.bobtail ?? null,
            ptoEligible: driver.ptoEligible ?? null,
            unitType: driver.unitType ?? null,
            assignedTrailerId: driver.assignedTrailerId ?? null,
            fleetGroup: driver.fleetGroup ?? null,
          }
        : { name: '', phone: '', active: true, type: 'driver', colorKey: undefined, notes: '', email: '', cdl: '', cdlExpiration: '', medCardExpiration: '', drugTestDate: '', hireDate: '', assignedTruckId: null, assignedTrailerId: null, fleetGroup: null, motiveDriverId: null, dispatcherPrimary: '', dispatcherBackup: '', ivanApp: null, timeClock: null, unitType: null, bobtail: null, ptoEligible: null })
    }
  }, [open, driver?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // "Add hire date" on the profile opens the drawer on that box.
  useEffect(() => {
    if (!open || !focusHireDate) return
    const t = window.setTimeout(() => {
      document.getElementById('driver-hire-date')?.scrollIntoView?.({ block: 'center' })
      try { setFocus('hireDate') } catch { /* box not mounted yet */ }
    }, 50)
    return () => window.clearTimeout(t)
  }, [open, focusHireDate, setFocus])


  const handlePhotoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setPhotoFile(file)
    setShouldDeletePhoto(false)
    const reader = new FileReader()
    reader.onload = (ev) => setPhotoPreview(ev.target?.result as string)
    reader.readAsDataURL(file)
    // Reset input so selecting same file again still triggers onChange
    e.target.value = ''
  }

  const handleRemovePhoto = () => {
    setPhotoFile(null)
    setPhotoPreview(null)
    setShouldDeletePhoto(true)
  }

  const allDrivers = useAppStore((st) => st.drivers)
  // Staff emails already set as somebody's dispatcher, so the next entry is a pick, not a retype.
  const knownDispatchers = Array.from(new Set(
    allDrivers.flatMap((d) => [d.dispatcherPrimary ?? '', d.dispatcherBackup ?? '']).map((e) => e.trim().toLowerCase()).filter(Boolean),
  )).sort()

  const onSubmit = async (values: DriverFormValues) => {
    const change = isEdit ? ownerOperatorChange(driver.fleetGroup, values.fleetGroup) : null
    if (change) { setOwnerOpAsk({ values, change }); return }
    await save(values)
  }

  const save = async (values: DriverFormValues, ownerOp?: { change: OwnerOperatorChange; day: string; who: string }) => {
    // Auto-assign a color if none chosen
    const autoColor = values.colorKey ?? randomDriverColor()
    const normalized = { ...values, phone: normalizePhone(values.phone), colorKey: autoColor, dispatcherPrimary: values.dispatcherPrimary || null, dispatcherBackup: values.dispatcherBackup || null }
    try {
      let driverId: string
      if (isEdit) {
        await updateDriver(driver.id, normalized)
        driverId = driver.id
      } else {
        // NOT_STARTED marks a new hire as onboardable. Established drivers carry null
        // and are deliberately never offered onboarding.
        const newDriver = await addDriver({ ...normalized, onboardingStatus: 'NOT_STARTED' })
        driverId = newDriver.id
      }

      // The date asked for when they were switched to or from owner operator: it decides which settlement weeks are theirs.
      if (ownerOp && isEdit) {
        try {
          await recordOwnerOperatorChange({
            driverId, driverName: normalized.name, change: ownerOp.change, day: ownerOp.day, who: ownerOp.who,
            fromFleet: driver.fleetGroup, toFleet: normalized.fleetGroup,
          })
        } catch (err) {
          console.error('Owner operator date save error:', err)
          toast.error(`Driver saved, but the owner operator date was not recorded: ${errorMessage(err)}. Open the driver and save again.`)
        }
      }

      // Enforce one-driver-per-truck via the single shared assignment path, which also
      // keeps Equipment.assignedDriverId in step.
      const previousTruckId = isEdit ? (driver.assignedTruckId ?? null) : null
      if (normalized.assignedTruckId) {
        await useAppStore.getState().assignTruckToDriver(normalized.assignedTruckId, driverId)
      } else if (previousTruckId) {
        // Clearing the truck must RELEASE it — otherwise Equipment.assignedDriverId keeps
        // pointing at this driver and the fleet shows a truck that is no longer theirs.
        await useAppStore.getState().assignTruckToDriver(previousTruckId, null)
      }

      // Handle photo upload / removal separately
      try {
        if (shouldDeletePhoto && driver?.photoKey) {
          await deleteDriverPhoto(driver.photoKey)
          await updateDriver(driverId, { photoKey: '' })
        } else if (photoFile) {
          const key = await uploadDriverPhoto(driverId, photoFile)
          await updateDriver(driverId, { photoKey: key })
        }
      } catch {
        toast.error('Driver saved but photo upload failed')
      }

      const saved = isEdit ? 'Driver updated' : 'Driver added'
      const noted = driverWarnings(normalized)
      toast(noted.length ? `${saved} with ${noted.length} ${noted.length === 1 ? 'warning' : 'warnings'}` : saved, {
        description: noted.length ? `${normalized.name}: check ${Array.from(new Set(noted.map((w) => w.label))).join(', ')}` : normalized.name,
      })
      onClose()
    } catch (err) {
      // Log the raw error so GraphQL error objects are visible in the console
      console.error('Driver save error:', err)
      // @aws-amplify/data throws { errors: [...] } (not Error instances) for GraphQL errors
      toast.error(errorMessage(err))
    }
  }

  const handleDelete = () => {
    if (!driver) return
    if (!confirm(`Delete driver "${driver.name}"? This cannot be undone.`)) return
    deleteDriver(driver.id)
    toast('Driver deleted', { description: driver.name })
    onClose()
  }

  // SidePanel has no `open` prop of its own — the Sheet it replaced honoured one, so
  // without this the editor rendered permanently over the Files page.
  if (!open) return null

  return (
    <>
    <SidePanel
      title={isEdit ? driver.name : 'Add driver'}
      subtitle={isEdit ? 'Edit driver' : 'New driver'}
      onClose={onClose}
      footer={
        <>
          {isEdit && (
            <button type="button" onClick={handleDelete} style={panelBtn.danger}>
              <Trash2 size={14} /> Delete
            </button>
          )}
          <div style={{ flex: 1 }} />
          {Object.keys(errors).length > 0 ? (
            <span style={{ fontSize: 11.5, color: 'var(--tms-badge-red)', marginRight: 8 }}>
              Can't save yet. Fix: {Object.keys(errors).map((k) => HARD_FIELD_LABELS[k] ?? k).join(', ')}.
            </span>
          ) : warningNames.length > 0 && (
            <span style={{ fontSize: 11.5, color: 'var(--tms-badge-orange)', marginRight: 8 }}>
              Check: {warningNames.join(', ')}. You can still save.
            </span>
          )}
          <button type="button" onClick={onClose} style={panelBtn.secondary}>Cancel</button>
          <button type="submit" form="driver-form" disabled={isSubmitting}
            style={{ ...panelBtn.primary, opacity: isSubmitting ? 0.6 : 1, cursor: isSubmitting ? 'wait' : 'pointer' }}>
            {isSubmitting ? 'Saving…' : isEdit ? 'Save changes' : 'Add driver'}
          </button>
        </>
      }
    >

        <form id="driver-form" noValidate onSubmit={handleSubmit(onSubmit)}>
          <div>
            <input ref={photoInputRef} type="file" accept="image/*" className="hidden" onChange={handlePhotoSelect} />

            <div style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>

              {/* ── Driver Details ─────────────────────────────────────────── */}
              <FormSection icon={<User size={15} />} title="Driver Details" subtitle="Identity, type & calendar color">
                {/* Photo column beside stacked Name + Phone */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div
                      className="relative group cursor-pointer"
                      onClick={() => photoInputRef.current?.click()}
                      title="Click to upload photo"
                    >
                      {photoPreview ? (
                        <img src={photoPreview} alt="Driver" className="size-16 rounded-full object-cover border-2 border-border" />
                      ) : (
                        <div className="size-16 rounded-full bg-muted flex items-center justify-center text-xl font-bold text-muted-foreground border-2 border-dashed border-border select-none">
                          {getInitials(watchName || driver?.name || '?') || '?'}
                        </div>
                      )}
                      <div className="absolute inset-0 rounded-full flex items-center justify-center bg-[color:var(--tms-overlay)] opacity-0 group-hover:opacity-100 transition-opacity">
                        <Camera className="size-6 text-[color:var(--tms-on-primary)]" />
                      </div>
                    </div>
                    <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs px-2.5" onClick={() => photoInputRef.current?.click()}>
                      <Camera className="size-3" /> {photoPreview ? 'Change' : 'Photo'}
                    </Button>
                    {photoPreview && (
                      <button type="button" onClick={handleRemovePhoto} className="text-xs text-destructive hover:underline">Remove</button>
                    )}
                  </div>

                  {/* Same 2-up grid as the Fleet and maintenance drawers. */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 14 }}>
                    <Field label="Full Name *">
                      <Input {...register('name')} placeholder="Full name" className={cn('h-9', errors.name && 'border-destructive')} />
                      {errors.name && <p className="text-xs text-destructive mt-1">{errors.name.message}</p>}
                    </Field>
                    <Field label="Personal phone" hint="10-digit US">
                      <Input {...register('phone')} placeholder="(312) 555-0100" type="tel" className={cn('h-9', errors.phone && 'border-destructive')} />
                      {errors.phone && <p className="text-xs text-destructive mt-1">{errors.phone.message}</p>}
                      {warningFor('phone') && <p className="text-xs mt-1" style={{ color: 'var(--tms-badge-orange)' }}>{warningFor('phone')!.message} You can still save.</p>}
                      {workPhones.truckId && (
                        <div style={{ fontSize: 12, marginTop: 4 }} data-testid="driver-drawer-work-phone">
                          <DriverPhones phones={workPhones} variant="stacked" />
                        </div>
                      )}
                    </Field>
                    <Field label="Email" hint="for onboarding portal invite">
                      <Input {...register('email')} placeholder="driver@example.com" className="h-9" type="email" />
                      {warningFor('email') && <p className="text-xs mt-1" style={{ color: 'var(--tms-badge-orange)' }}>{warningFor('email')!.message} You can still save.</p>}
                    </Field>
                    <Field label="Hire date (first day of work)" hint="owner operator settlements and PTO start from it">
                      <Input id="driver-hire-date" {...register('hireDate')} placeholder="YYYY-MM-DD" className="h-9" type="date" data-testid="driver-hire-date" />
                    </Field>
                  </div>
                </div>

                <Field label="Fleet" hint="decides which documents this driver's file requires">
                  <Controller
                    name="fleetGroup"
                    control={control}
                    render={({ field }) => (
                      <select value={field.value ?? ''} onChange={(e) => field.onChange(e.target.value || null)} className="h-9 w-full rounded-md border border-input bg-card px-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/20">
                        <option value="">— Unclassified —</option>
                        {optionsFor(field.value).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    )}
                  />
                </Field>

                {/* Type toggle */}
                <Field label="Type">
                  <Controller
                    name="type"
                    control={control}
                    render={({ field }) => (
                      <ToggleGroup type="single" className="w-full grid grid-cols-2" value={field.value} onValueChange={(v) => v && field.onChange(v)}>
                        <ToggleGroupItem value="driver" className="gap-2"><Truck className="size-3.5" /> Own Driver</ToggleGroupItem>
                        <ToggleGroupItem value="broker" className="gap-2"><Building2 className="size-3.5" /> Broker / 3PL</ToggleGroupItem>
                      </ToggleGroup>
                    )}
                  />
                  {watchType === 'broker' && <p className="text-xs text-muted-foreground mt-1.5">Broker entries appear at the bottom of the calendar.</p>}
                </Field>

                {/* Assigned truck (own drivers only) */}
                {watchType === 'driver' && (
                  <>
                  <Field label="Assigned Trailer" hint="TBD until one is handed out">
                    <Controller
                      name="assignedTrailerId"
                      control={control}
                      render={({ field }) => (
                        <select value={field.value ?? ''} onChange={(e) => {
                          field.onChange(e.target.value || null)
                          // A trailer picked here ends a bobtail the driver reported from the app.
                          if (e.target.value) setValue('bobtail', false, { shouldDirty: true })
                        }} className="h-9 w-full rounded-md border border-input bg-card px-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/20">
                          <option value="">{watchBobtail ? '— Bobtail (no trailer) —' : '— No trailer set —'}</option>
                          {trailers.map((t) => (
                            <option key={t.id} value={t.id}>#{t.unitNumber}{t.nickname ? ` · ${t.nickname}` : ''}</option>
                          ))}
                        </select>
                      )}
                    />
                  </Field>
                  <Field label="Assigned Truck" hint="from Fleet">
                    <Controller
                      name="assignedTruckId"
                      control={control}
                      render={({ field }) => (
                        <select value={field.value ?? ''} onChange={(e) => field.onChange(e.target.value || null)} className="h-9 w-full rounded-md border border-input bg-card px-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/20">
                          <option value="">— No truck assigned —</option>
                          {trucks.map((t) => (
                            <option key={t.id} value={t.id}>#{t.unitNumber}{t.nickname ? ` · ${t.nickname}` : ''}{(t.make || t.model) ? ` — ${[t.make, t.model].filter(Boolean).join(' ')}` : ''}</option>
                          ))}
                        </select>
                      )}
                    />
                  </Field>
                  <Field
                    label="Motive Driver ID"
                    hint="links their ELD logs — find it in Motive under the driver"
                  >
                    <Controller
                      name="motiveDriverId"
                      control={control}
                      render={({ field }) => (
                        <input
                          type="number"
                          inputMode="numeric"
                          value={field.value ?? ''}
                          onChange={(e) => field.onChange(e.target.value === '' ? null : Number(e.target.value))}
                          placeholder="e.g. 3580563"
                          className="h-9 w-full rounded-md border border-input bg-card px-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/20"
                        />
                      )}
                    />
                  </Field>
                  {/*
                    * The dedicated dispatcher: a new Dispatch conversation from this driver is
                    * assigned to them, and both are invited to the driver's Slack channel.
                    */}
                  <Field label="Dispatcher" hint="owns this driver's texts and calls on the Dispatch page">
                    <Input type="email" list="bcat-dispatcher-emails" placeholder="jenny@bcatcorp.com" {...register('dispatcherPrimary')} />
                    {warningFor('dispatcherPrimary') && <p className="text-xs mt-1" style={{ color: 'var(--tms-badge-orange)' }}>{warningFor('dispatcherPrimary')!.message} Calls will not route to them until it is fixed.</p>}
                  </Field>
                  <Field label="Backup dispatcher" hint="covers when the dispatcher is out">
                    <Input type="email" list="bcat-dispatcher-emails" placeholder="dennis@bcatcorp.com" {...register('dispatcherBackup')} />
                    {warningFor('dispatcherBackup') && <p className="text-xs mt-1" style={{ color: 'var(--tms-badge-orange)' }}>{warningFor('dispatcherBackup')!.message}</p>}
                  </Field>
                  <datalist id="bcat-dispatcher-emails">
                    {knownDispatchers.map((e) => <option key={e} value={e} />)}
                  </datalist>
                  {/* App settings: which app, and whether they punch a clock. Fleet decides unless overridden. */}
                  <Field label="Ivan driver app" hint="Local and Box truck fleets get it by fleet; switch on for anyone else">
                    <Controller name="ivanApp" control={control} render={({ field }) => (
                      <div className="flex items-center gap-3">
                        <Switch checked={field.value === true} onCheckedChange={(v) => field.onChange(v ? true : null)} />
                        <span className="text-xs text-muted-foreground">{field.value === true ? 'Forced on' : 'By fleet (Ivan local and box truck)'}</span>
                      </div>
                    )} />
                  </Field>
                  <Field label="Unit type" hint="what they pull; Ivan local is dry van unless set">
                    <Controller name="unitType" control={control} render={({ field }) => (
                      <ToggleGroup type="single" value={field.value ?? 'auto'} onValueChange={(v) => v && field.onChange(v === 'auto' ? null : v)}>
                        <ToggleGroupItem value="auto">By fleet</ToggleGroupItem>
                        <ToggleGroupItem value="DRY_VAN">Dry van</ToggleGroupItem>
                        <ToggleGroupItem value="FLATBED">Flatbed</ToggleGroupItem>
                        <ToggleGroupItem value="POWER_ONLY">Power only</ToggleGroupItem>
                      </ToggleGroup>
                    )} />
                  </Field>
                  <Field label="Time clock" hint="Hours tab in the app; by fleet means on for Ivan local, off for box truck">
                    <Controller name="timeClock" control={control} render={({ field }) => (
                      <div className="flex items-center gap-3">
                        <ToggleGroup type="single" value={field.value === true ? 'on' : field.value === false ? 'off' : 'auto'} onValueChange={(v) => v && field.onChange(v === 'on' ? true : v === 'off' ? false : null)}>
                          <ToggleGroupItem value="auto">By fleet</ToggleGroupItem>
                          <ToggleGroupItem value="on">On</ToggleGroupItem>
                          <ToggleGroupItem value="off">Off</ToggleGroupItem>
                        </ToggleGroup>
                      </div>
                    )} />
                  </Field>
                  <Field label="PTO eligible" hint="Lets the driver request PTO days (8 hours each) in their app">
                    <Controller name="ptoEligible" control={control} render={({ field }) => (
                      <div className="flex items-center gap-3">
                        <Switch checked={field.value === true} onCheckedChange={(v) => field.onChange(v ? true : null)} />
                        <span className="text-xs text-muted-foreground">{field.value === true ? 'Eligible' : 'Not eligible'}</span>
                        {isEdit && <PtoUsed driverId={driver.id} />}
                      </div>
                    )} />
                  </Field>
                  </>
                )}

                {/* Calendar color */}
                <Field label="Calendar Color" hint={!watchColorKey ? 'auto if none' : undefined}>
                  <div className="flex items-center gap-2 flex-wrap">
                    {(Object.entries(COLOR_MAP) as [ColorKey, typeof COLOR_MAP[ColorKey]][])
                      .filter(([key]) => key !== 'broker')
                      .map(([key, c]) => (
                        <button key={key} type="button" title={key} onClick={() => setValue('colorKey', key, { shouldDirty: true })}
                          className="relative size-7 rounded-full transition-transform hover:scale-110 focus:outline-none"
                          style={{ background: c.border, boxShadow: watchColorKey === key ? `0 0 0 3px var(--tms-card), 0 0 0 5px ${c.border}` : undefined }}>
                          {watchColorKey === key && <Check className="absolute inset-0 m-auto size-3.5 text-[color:var(--tms-on-primary)]" strokeWidth={3} />}
                        </button>
                      ))}
                  </div>
                </Field>

                <Field label="Notes">
                  <Textarea {...register('notes')} placeholder="CDL class, preferred lanes, equipment…" rows={2} />
                </Field>
              </FormSection>

              {/* ── Compliance & Documents (collapsed) ─────────────────────── */}
              <FormSection icon={<ShieldCheck size={15} />} title="Compliance" subtitle="Most of this comes from the driver's file" collapsible defaultOpen={false}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 14 }}>
                  <Field label="CDL Number"><Input {...register('cdl')} placeholder="CDL-A IL-8823901" className="h-9" /></Field>
                </div>

                {/* Derived, not entered. These used to be typed here AND set by uploading
                    the document, so the two could disagree — and the classification field
                    was mislabelled "CDL Class" while actually setting company vs
                    owner-operator, which the fleet now decides. */}
                <div style={{ marginTop: 14, borderTop: '1px solid var(--tms-border)', paddingTop: 12, display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 14 }}>
                  <ReadOnly label="Classification"
                    value={watchFleet ? (classificationForFleet(watchFleet) === 'OWNER_OPERATOR' ? 'Owner operator' : 'Company driver') : '—'}
                    from={watchFleet ? 'from the fleet above' : 'set a fleet above'} />
                  <ReadOnly label="CDL" {...docState('cdl_copy', driver?.cdlExpiration)} />
                  <ReadOnly label="Medical card" {...docState('medical_card', driver?.medCardExpiration)} />
                  <ReadOnly label="Last Drug Test"
                    value={driver?.drugTestDate || '—'}
                    from="from the onboarding checklist" />
                </div>
              </FormSection>

              {/* ── Active toggle card ─────────────────────────────────────── */}
              <Controller
                name="active"
                control={control}
                render={({ field }) => (
                  <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 14px', borderRadius: 10, cursor: 'pointer',
                    border: `1.5px solid ${field.value ? 'var(--tms-badge-green)' : 'var(--tms-border)'}`, background: field.value ? 'var(--tms-badge-green-tint)' : 'var(--tms-card)' }}>
                    <div>
                      <div style={{ fontSize: 13.5, fontWeight: 600, color: field.value ? 'var(--tms-badge-green)' : 'var(--tms-text)' }}>Active driver</div>
                      <div style={{ fontSize: 12, color: 'var(--tms-muted)', marginTop: 1 }}>Inactive drivers won't appear on the calendar</div>
                    </div>
                    <Switch checked={field.value} onCheckedChange={field.onChange} />
                  </label>
                )}
              />
            </div>
          </div>

        </form>
    </SidePanel>
    {ownerOpAsk && isEdit && (
      <OwnerOperatorDateDialog
        change={ownerOpAsk.change}
        driverName={ownerOpAsk.values.name}
        onCancel={() => setOwnerOpAsk(null)}
        onConfirm={(day, who) => { const ask = ownerOpAsk; setOwnerOpAsk(null); void save(ask.values, { change: ask.change, day, who }) }}
      />
    )}
    </>
  )
}

// ── Drivers Page ──────────────────────────────────────────────────────────────
