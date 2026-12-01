import { useState } from 'react'
import { toast } from 'sonner'
import { TmsAlert, TmsBadge, TmsButton, TmsField, TmsInput } from '@/features/tms/kit'
import type { Driver } from '@/types'
import type { Equipment } from '@/types/equipment'
import type { DriverPaySetting } from '@/lib/apiClient'
import { fuelCardWarning, hasFuelCard, hasMotiveLink, motiveIdWarning } from '@/lib/ownerOperatorConnections'
import { ProfileSection } from '../shared/ProfileSection'

interface Props {
  driver: Driver
  truck: Equipment | undefined
  setting: DriverPaySetting | undefined
  todayIso: string
  /** False for people limited to Assets and Drivers: they see the flag, not the pay record behind the card. */
  canEditFuel: boolean
  onSaveMotive: (motiveDriverId: number | null) => Promise<void>
  onSaveFuel: (cardNumber: string) => Promise<void>
  onOpenPay: () => void
}

const warnStyle = { color: 'var(--tms-badge-orange)' } as const

/**
 * Owner operators: is Motive (the ELD) connected, and is a fuel card on file? Each is flagged when missing and
 * entered right here. A warning never stops a save (Ryne's rule); only a value that cannot be stored does.
 */
export function OwnerOperatorConnections({ driver, truck, setting, todayIso, canEditFuel, onSaveMotive, onSaveFuel, onOpenPay }: Props) {
  const motiveOk = hasMotiveLink(driver, truck)
  const fuelOk = hasFuelCard(canEditFuel ? setting : undefined, truck, todayIso)
  const [motive, setMotive] = useState(driver.motiveDriverId != null ? String(driver.motiveDriverId) : '')
  const [card, setCard] = useState('')
  const [busy, setBusy] = useState<'motive' | 'fuel' | null>(null)
  // A failed save is also written into the section itself, not only toasted: the toast sits low on the screen and is easy to miss.
  const [motiveError, setMotiveError] = useState<string | null>(null)
  const [fuelError, setFuelError] = useState<string | null>(null)

  const motiveWarn = motiveIdWarning(motive)
  const cardWarn = fuelCardWarning(card)
  const motiveChanged = motive.trim() !== (driver.motiveDriverId != null ? String(driver.motiveDriverId) : '')
  const motiveStorable = motive.trim() === '' || (/^\d+$/.test(motive.trim()) && Number.isSafeInteger(Number(motive.trim())))
  const ownEld = truck?.eldSource === 'manual'
  const shownCard = setting?.fuelCardNumber?.trim() || (truck?.fuelCardNumbers ?? []).find((c) => c.trim()) || ''

  const saveMotive = async () => {
    setBusy('motive')
    setMotiveError(null)
    try {
      await onSaveMotive(motive.trim() === '' ? null : Number(motive.trim()))
      toast.success(motive.trim() === '' ? 'Motive link cleared' : 'Motive connected')
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not save the Motive id'
      setMotiveError(message)
      toast.error(message)
    } finally { setBusy(null) }
  }
  const saveFuel = async () => {
    setBusy('fuel')
    setFuelError(null)
    try {
      await onSaveFuel(card.trim())
      setCard('')
      toast.success('Fuel card saved')
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not save the fuel card'
      setFuelError(message)
      toast.error(message)
    } finally { setBusy(null) }
  }

  return (
    <ProfileSection title="Motive & fuel card" testId="oo-connections">
      <div style={{ display: 'grid', gap: 14 }}>
        <div style={{ display: 'grid', gap: 6 }} data-testid="oo-motive">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <strong style={{ fontSize: 13 }}>Motive (ELD)</strong>
            <TmsBadge tone={motiveOk ? 'green' : 'orange'}>{motiveOk ? (ownEld && driver.motiveDriverId == null ? 'Own ELD' : 'Connected') : 'Not connected'}</TmsBadge>
          </div>
          {!motiveOk ? <TmsAlert tone="orange" icon={false}>Motive is not connected for {driver.name.split(' ')[0]}. Their GPS pin and hours log stay empty until the Motive driver id is entered.</TmsAlert> : null}
          <TmsField
            label="Motive driver id"
            hint={truck
              ? ownEld ? `Truck ${truck.unitNumber} has its own ELD, so no Motive vehicle is expected.` : `Truck ${truck.unitNumber} is matched to Motive by its unit number${truck.motiveVehicleNumber ? ` (Motive vehicle #${truck.motiveVehicleNumber})` : ''}. Find the driver id in Motive under the driver.`
              : 'No truck is assigned yet. Find the driver id in Motive under the driver.'}
          >
            <TmsInput inputMode="numeric" value={motive} onChange={(e) => setMotive(e.target.value)} placeholder="e.g. 3580563" data-testid="oo-motive-input" />
          </TmsField>
          {motiveWarn ? <p style={{ ...warnStyle, fontSize: 12, margin: 0 }} data-testid="oo-motive-warning">{motiveWarn} You can still save it.</p> : null}
          {motiveError ? <TmsAlert tone="red" icon={false}><span data-testid="oo-motive-error">Not saved: {motiveError}</span></TmsAlert> : null}
          <div><TmsButton size="sm" variant="primary" disabled={!motiveChanged || !motiveStorable || busy !== null} onClick={() => void saveMotive()} data-testid="oo-motive-save">Save Motive id</TmsButton></div>
        </div>

        <div style={{ display: 'grid', gap: 6 }} data-testid="oo-fuel">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <strong style={{ fontSize: 13 }}>Fuel card</strong>
            <TmsBadge tone={fuelOk ? 'green' : 'orange'}>{fuelOk ? 'On file' : 'Missing'}</TmsBadge>
          </div>
          {!fuelOk ? <TmsAlert tone="orange" icon={false}>No fuel card is on file for {driver.name.split(' ')[0]}, so no fuel will land on their settlement.</TmsAlert> : null}
          {!canEditFuel ? (
            <span className="tms-muted" style={{ fontSize: 12 }}>The office enters the fuel card.</span>
          ) : shownCard ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13 }}>Card <strong>{shownCard}</strong></span>
              <TmsButton size="sm" onClick={onOpenPay} data-testid="oo-fuel-change">Change in pay settings</TmsButton>
              <span className="tms-muted" style={{ fontSize: 12 }}>A swap is done there so past weeks keep the card they were paid on.</span>
            </div>
          ) : !setting ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13 }}>Set up this driver’s pay first, then the card goes in with it.</span>
              <TmsButton size="sm" variant="primary" onClick={onOpenPay} data-testid="oo-fuel-setup">Set up pay</TmsButton>
            </div>
          ) : (
            <>
              <TmsField label="Fuel card (EFS)" hint="Only the short card number the fuel report carries (for example 00049). No full card numbers are stored.">
                <TmsInput inputMode="numeric" value={card} onChange={(e) => setCard(e.target.value)} placeholder="00049" data-testid="oo-fuel-input" />
              </TmsField>
              {cardWarn ? <p style={{ ...warnStyle, fontSize: 12, margin: 0 }} data-testid="oo-fuel-warning">{cardWarn} You can still save it.</p> : null}
              {fuelError ? <TmsAlert tone="red" icon={false}><span data-testid="oo-fuel-error">Not saved: {fuelError}</span></TmsAlert> : null}
              <div><TmsButton size="sm" variant="primary" disabled={!card.trim() || busy !== null} onClick={() => void saveFuel()} data-testid="oo-fuel-save">Save fuel card</TmsButton></div>
            </>
          )}
        </div>
      </div>
    </ProfileSection>
  )
}
