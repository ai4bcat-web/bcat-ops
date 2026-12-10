/**
 * The vendor behind a bill, editable from the bill itself (Ryne 2026-12-10): how the vendor is paid and who the payment is made out to,
 * saved on the vendor's profile (made on the spot when it has none), and the several spellings of one vendor made into one.
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { TmsButton, TmsField, TmsInput, TmsSelect } from '@/features/tms/kit'
import { VENDOR_PAY_METHOD_LABEL, type VendorPayMethod, type VendorProfile } from '@/types/vendorAp'

const NEW = '__new__'

export function VendorQuickEdit({ vendor, profile, spellings, payees, onSave, onMerge, onOpenProfile }: {
  /** The vendor as this bill spells it. */
  vendor: string
  profile: VendorProfile | null
  /** Everyone a payment can be made out to (the other vendor profiles and the pay-to names already in use). */
  payees: readonly string[]
  /** Other ways the same vendor is written on bills (different from the name shown here). */
  spellings: readonly string[]
  onSave: (patch: { paymentMethod: VendorPayMethod | null; payableTo: string | null; paidBy: string | null; isMaintenance: boolean }) => Promise<void>
  /** Make every spelling this one vendor; resolves with how many bills were renamed. */
  onMerge: () => Promise<number>
  onOpenProfile: () => void
}) {
  const [method, setMethod] = useState<VendorPayMethod | ''>(profile?.paymentMethod ?? '')
  const [payTo, setPayTo] = useState(profile?.payableTo ?? '')
  const [paidBy, setPaidBy] = useState(profile?.paidBy ?? '')
  const [maint, setMaint] = useState(profile?.isMaintenance ?? false)
  const [newPayee, setNewPayee] = useState(false)
  const [saving, setSaving] = useState(false)
  const [merging, setMerging] = useState(false)
  const name = profile?.name ?? vendor
  const payeeOptions = [...new Set([...payees, ...(profile?.payableTo ? [profile.payableTo] : [])])].filter((n) => n !== name).sort((a, b) => a.localeCompare(b))
  const dirty = method !== (profile?.paymentMethod ?? '') || payTo.trim() !== (profile?.payableTo ?? '') || paidBy !== (profile?.paidBy ?? '') || maint !== (profile?.isMaintenance ?? false)

  const save = async () => {
    setSaving(true)
    try {
      await onSave({ paymentMethod: method || null, payableTo: payTo.trim() || null, paidBy: paidBy || null, isMaintenance: maint })
      toast.success(`${name}: payment details saved for every bill from this vendor`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save the vendor')
    } finally { setSaving(false) }
  }
  const merge = async () => {
    setMerging(true)
    try {
      const renamed = await onMerge()
      toast.success(`${name} is now one vendor${renamed ? ` (${renamed} bill${renamed === 1 ? '' : 's'} renamed)` : ''}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not merge the vendor names')
    } finally { setMerging(false) }
  }

  return (
    <div data-testid="vendor-quick-edit" style={{ display: 'grid', gap: 10, padding: 12, borderRadius: 8, border: '1px solid var(--tms-border)', background: 'var(--tms-bg)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
        <div className="tms-field-label">Vendor · {name}</div>
        <button type="button" className="tms-link" onClick={onOpenProfile}>Full profile</button>
      </div>
      <div className="tms-grid tms-grid-2">
        <TmsField label="How they get paid" hint={method === 'AUTOPAY_FIXED' ? 'Set the amount and day in the full profile.' : undefined}>
          <TmsSelect aria-label="How they get paid" value={method} onChange={(e) => setMethod(e.target.value as VendorPayMethod | '')}>
            <option value="">Not set</option>
            {(Object.keys(VENDOR_PAY_METHOD_LABEL) as VendorPayMethod[]).map((m) => <option key={m} value={m}>{VENDOR_PAY_METHOD_LABEL[m]}</option>)}
          </TmsSelect>
        </TmsField>
        <TmsField label="Paid from">
          <TmsSelect aria-label="Paid from" value={paidBy} onChange={(e) => setPaidBy(e.target.value)}>
            <option value="">Not set</option>
            <option value="Ivan">Ivan</option>
            <option value="BCAT">BCAT</option>
            {paidBy && paidBy !== 'Ivan' && paidBy !== 'BCAT' && <option value={paidBy}>{paidBy}</option>}
          </TmsSelect>
        </TmsField>
        <TmsField label="Pay to" hint="Only when payments are made out to someone else.">
          {newPayee ? (
            <div style={{ display: 'flex', gap: 6 }}>
              <TmsInput aria-label="New pay to" autoFocus value={payTo} placeholder="Name to make payments out to" onChange={(e) => setPayTo(e.target.value)} />
              <TmsButton size="sm" variant="secondary" onClick={() => { setNewPayee(false); setPayTo(profile?.payableTo ?? '') }}>Cancel</TmsButton>
            </div>
          ) : (
            <TmsSelect aria-label="Pay to" value={payTo} onChange={(e) => { if (e.target.value === NEW) { setNewPayee(true); setPayTo('') } else setPayTo(e.target.value) }}>
              <option value="">Same as the vendor</option>
              {payeeOptions.map((n) => <option key={n} value={n}>{n}</option>)}
              <option value={NEW}>+ New pay-to…</option>
            </TmsSelect>
          )}
        </TmsField>
      </div>
      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13 }}>
        <input type="checkbox" data-testid="vendor-maintenance" aria-label="Maintenance vendor" checked={maint} onChange={(e) => setMaint(e.target.checked)} style={{ marginTop: 3 }} />
        <span><strong>Maintenance vendor</strong>: the full invoice also goes to Fleet &gt; Invoices, where Jason allocates it to the truck or trailer that had the work done.</span>
      </label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <TmsButton size="sm" variant="primary" data-testid="vendor-quick-save" disabled={saving || !dirty} onClick={() => void save()}>Save vendor</TmsButton>
        <span className="tms-muted" style={{ fontSize: 12 }}>Applies to every bill from this vendor.</span>
      </div>
      {spellings.length > 0 && (
        <div data-testid="vendor-spellings" style={{ display: 'grid', gap: 6, paddingTop: 8, borderTop: '1px solid var(--tms-border)' }}>
          <span style={{ fontSize: 12.5 }}>Also written as: {spellings.map((s) => <strong key={s} style={{ marginRight: 8 }}>{s}</strong>)}</span>
          <div>
            <TmsButton size="sm" variant="secondary" data-testid="vendor-merge" disabled={merging} onClick={() => void merge()}>Make these one vendor: {name}</TmsButton>
          </div>
        </div>
      )}
    </div>
  )
}
