import { useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useAppStore } from '@/store/useAppStore'
import { useAuth } from '@/hooks/useAuth'
import { slotsForAsset, assetExpiryPatch, type FileSlot } from '@/lib/fileHub'
import { TRUCK_DOC_SPECS } from '@/lib/truckDocs'
import { isAcceptedDoc } from '@/lib/complianceClient'
import type { FileHubState } from '@/hooks/useFileHub'
import type { Equipment } from '@/types/equipment'
import { TmsButton } from '@/features/tms/kit/TmsButton'
import { TmsDialog } from '@/features/tms/kit/TmsDialog'
import { TmsInput } from '@/features/tms/kit/TmsInput'

/** Which units one document goes to: every unit on the tab whose own document list has that slot (IFTA skips trailers, I-PASS skips Amazon). */
export function unitsForSlot(units: readonly Equipment[], slotKey: string): Equipment[] {
  return units.filter((u) => slotsForAsset(u.type, u.fleetGroup).some((s) => s.key === slotKey))
}

/** DOT's date lives on the unit record, so it is never asked for here. */
export const slotNeedsDate = (slot: FileSlot) => slot.expires && !TRUCK_DOC_SPECS.find((sp) => sp.key === slot.key)?.dot

/**
 * One file, one expiry, every unit on the tab (Ryne 2026-12-23: the new IFTA license has to go on every truck).
 * Each unit gets its own new document row, exactly like uploading it on that unit's page, and the unit's own
 * insurance / IFTA / IRP date is set to match.
 */
export function BulkAssetDocModal({ units, assetLabel, hub, onClose }: {
  units: readonly Equipment[]
  assetLabel: 'trucks' | 'trailers'
  hub: Pick<FileHubState, 'upload'>
  onClose: () => void
}) {
  const { user } = useAuth()
  const fileRef = useRef<HTMLInputElement>(null)
  // Slots offered: anything at least one unit on the tab carries.
  const slots = useMemo(() => {
    const seen = new Map<string, FileSlot>()
    for (const u of units) for (const s of slotsForAsset(u.type, u.fleetGroup)) if (!seen.has(s.key)) seen.set(s.key, s)
    return [...seen.values()]
  }, [units])
  const [slotKey, setSlotKey] = useState(slots.find((s) => s.key === 'ifta_decals')?.key ?? slots[0]?.key ?? '')
  const [file, setFile] = useState<File | null>(null)
  const [expiration, setExpiration] = useState('')
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)

  const slot = slots.find((s) => s.key === slotKey)
  const targets = useMemo(() => unitsForSlot(units, slotKey), [units, slotKey])
  const dated = slot ? slotNeedsDate(slot) : false
  const problem = !slot ? 'Pick a document.'
    : !file ? 'Choose a file.'
    : !isAcceptedDoc(file) ? 'Use a PDF, JPG, PNG or HEIC under 15MB.'
    : dated && !/^\d{4}-\d{2}-\d{2}$/.test(expiration) ? 'Enter the expiration date.'
    : targets.length === 0 ? `No ${assetLabel} take this document.`
    : null

  const save = async () => {
    if (problem || !slot || !file) return
    setBusy(true)
    setProgress(0)
    const failed: string[] = []
    let done = 0
    for (const u of targets) {
      try {
        await hub.upload({
          entityType: 'TRUCK', entityId: u.id, documentType: slot.key, title: slot.label, file,
          expirationDate: dated ? expiration : null, uploadedByUser: user?.email ?? null,
        })
        const patch = dated ? assetExpiryPatch(slot.key, expiration) : null
        if (patch) await useAppStore.getState().saveEquipmentDates(u.id, patch)
      } catch {
        failed.push(u.unitNumber)
      }
      done += 1
      setProgress(done)
    }
    setBusy(false)
    if (failed.length === 0) {
      toast.success(`${slot.label} added to ${targets.length} ${assetLabel}`)
      onClose()
    } else {
      toast.error(`${slot.label} added to ${targets.length - failed.length} of ${targets.length}. Not saved for: ${failed.join(', ')}. Run it again to retry (units that already have it will get a second copy).`)
    }
  }

  return (
    <TmsDialog
      open
      onOpenChange={(o) => { if (!o && !busy) onClose() }}
      title={`Add a document to all ${assetLabel}`}
      description={`The same file goes on every ${assetLabel === 'trucks' ? 'truck' : 'trailer'} that carries this document.`}
      footer={(
        <>
          <TmsButton onClick={onClose} disabled={busy}>Cancel</TmsButton>
          <TmsButton variant="primary" onClick={save} disabled={busy || !!problem} data-testid="bulk-doc-save">
            {busy ? `Saving ${progress} of ${targets.length}…` : `Add to ${targets.length} ${assetLabel}`}
          </TmsButton>
        </>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
          Document
          <select
            value={slotKey}
            onChange={(e) => setSlotKey(e.target.value)}
            disabled={busy}
            style={{ height: 32, borderRadius: 6, border: '1px solid var(--tms-border)', padding: '0 8px', background: 'var(--tms-surface)', color: 'var(--tms-text)' }}
            data-testid="bulk-doc-type"
          >
            {slots.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
        </label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
          <input ref={fileRef} type="file" accept=".pdf,.jpg,.jpeg,.png,.heic" style={{ display: 'none' }} onChange={(e) => setFile(e.target.files?.[0] ?? null)} data-testid="bulk-doc-file" />
          <TmsButton onClick={() => fileRef.current?.click()} disabled={busy}>Choose file</TmsButton>
          <span style={{ color: file ? 'var(--tms-text)' : 'var(--tms-muted)' }}>{file?.name ?? 'No file chosen'}</span>
        </div>
        {dated && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            Expires
            <TmsInput type="date" value={expiration} onChange={(e) => setExpiration(e.target.value)} disabled={busy} data-testid="bulk-doc-expiry" />
          </label>
        )}
        <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>
          Goes on {targets.length} of {units.length} {assetLabel}
          {targets.length < units.length ? ` (the rest don't carry a ${slot?.label ?? 'this'} document)` : ''}. Each keeps its own copy; an older copy stays on file as history.
        </div>
      </div>
    </TmsDialog>
  )
}
