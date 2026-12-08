/**
 * A vendor's profile (Ryne 2026-12-08): how it is paid, who pays it, who the money goes to, whether Grokbot is auto-sending, whether it is
 * a maintenance vendor (its invoices also land in Fleet > Invoices for Jason), and the record of every invoice and payment to it.
 */
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { TmsBadge, TmsButton, TmsDialog, TmsField, TmsInput, TmsSegmentedTabs, TmsSelect, TmsTextarea } from '@/features/tms/kit'
import { formatCents } from '@/features/maintenance/maintenanceUi'
import { sameVendor, vendorKey } from '@/lib/vendorStatement'
import { VENDOR_PAY_METHOD_LABEL, type VendorPayMethod, type VendorPayable, type VendorProfile } from '@/types/vendorAp'
import type { VendorProfileInput } from '@/lib/apiClient'
import { draftOf, inputFromDraft, type Draft } from '@/lib/vendorProfileDraft'

type Tab = 'profile' | 'payableTo' | 'history'

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'profile', label: 'Profile' },
  { key: 'payableTo', label: 'Payable to' },
  { key: 'history', label: 'Invoices & payments' },
]

export function VendorProfileDialog({ profile, vendorName, payables, onSave, onClose, onOpenBills }: {
  /** The saved profile, or null when this vendor has none yet. */
  profile: VendorProfile | null
  /** The name to start a new profile from (the vendor as its bills spell it). */
  vendorName: string
  payables: readonly VendorPayable[]
  onSave: (input: VendorProfileInput) => Promise<void>
  onClose: () => void
  onOpenBills: (vendor: string) => void
}) {
  const [tab, setTab] = useState<Tab>('profile')
  const [draft, setDraft] = useState<Draft>(() => draftOf(profile, vendorName))
  const [saving, setSaving] = useState(false)
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }))

  const history = useMemo(() => {
    const names = [profile?.name ?? vendorName, ...(profile?.aliases ?? [])]
    return payables
      .filter((p) => p.status !== 'STATEMENT' && (names.some((n) => sameVendor(n, p.vendor)) || (profile?.nameKey && vendorKey(p.vendor) === profile.nameKey)))
      .sort((a, b) => (b.invoiceDate ?? b.receivedAt).localeCompare(a.invoiceDate ?? a.receivedAt))
  }, [payables, profile, vendorName])
  const paidCents = history.filter((p) => p.status === 'DONE').reduce((sum, p) => sum + (p.amount ?? 0), 0)
  const owedCents = history.filter((p) => p.status === 'NEED_TO_PAY').reduce((sum, p) => sum + (p.amount ?? 0), 0)

  const save = async () => {
    let input: VendorProfileInput
    try { input = inputFromDraft(draft) } catch (err) { toast.error(err instanceof Error ? err.message : 'Check the fields'); return }
    setSaving(true)
    try {
      await onSave(input)
      toast.success('Vendor profile saved')
      onClose()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save the profile')
    } finally {
      setSaving(false)
    }
  }

  return (
    <TmsDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      className="tms-dialog-wide"
      title={profile?.name ?? vendorName ?? 'New vendor'}
      description={profile ? 'Vendor profile' : 'No profile yet: fill it in and save to create one'}
      footer={
        <>
          <TmsButton variant="ghost" onClick={onClose} disabled={saving}>Close</TmsButton>
          <TmsButton variant="primary" data-testid="vendor-profile-save" onClick={() => void save()} disabled={saving}>Save profile</TmsButton>
        </>
      }
    >
      <div style={{ display: 'grid', gap: 12 }}>
        <TmsSegmentedTabs size="sm" aria-label="Vendor profile" tabs={TABS} active={tab} onSelect={(key) => setTab(key as Tab)} />

        {tab === 'profile' && (
          <div style={{ display: 'grid', gap: 10 }}>
            <TmsField label="Vendor name"><TmsInput aria-label="Vendor name" value={draft.name} onChange={(e) => set('name', e.target.value)} /></TmsField>
            <TmsField label="Other spellings" hint="Comma separated. Invoices that name the vendor any of these match this profile.">
              <TmsInput aria-label="Other spellings" value={draft.aliases} onChange={(e) => set('aliases', e.target.value)} />
            </TmsField>
            <TmsField label="How they get paid">
              <TmsSelect aria-label="How they get paid" value={draft.paymentMethod} onChange={(e) => set('paymentMethod', e.target.value as VendorPayMethod | '')}>
                <option value="">Not set</option>
                {(Object.keys(VENDOR_PAY_METHOD_LABEL) as VendorPayMethod[]).map((m) => <option key={m} value={m}>{VENDOR_PAY_METHOD_LABEL[m]}</option>)}
              </TmsSelect>
            </TmsField>
            {draft.paymentMethod === 'AUTOPAY_FIXED' && (
              <div style={{ display: 'flex', gap: 10 }}>
                <TmsField label="Fixed monthly amount ($)"><TmsInput aria-label="Fixed monthly amount" inputMode="decimal" value={draft.autopayAmount} onChange={(e) => set('autopayAmount', e.target.value)} /></TmsField>
                <TmsField label="Day of the month"><TmsInput aria-label="Auto pay day" inputMode="numeric" value={draft.autopayDay} onChange={(e) => set('autopayDay', e.target.value)} /></TmsField>
              </div>
            )}
            <TmsField label="Who pays them" hint="The person, or the card or account the payment comes from.">
              <TmsInput aria-label="Who pays them" value={draft.paidBy} onChange={(e) => set('paidBy', e.target.value)} />
            </TmsField>
            <TmsField label="Contact e-mail"><TmsInput aria-label="Contact e-mail" value={draft.contactEmail} onChange={(e) => set('contactEmail', e.target.value)} /></TmsField>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" aria-label="Maintenance vendor" checked={draft.isMaintenance} onChange={(e) => set('isMaintenance', e.target.checked)} />
              <span><strong>Maintenance vendor</strong> — its invoices also go to Fleet &gt; Invoices for Jason to allocate to a truck.</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" aria-label="Grokbot auto-sending" checked={draft.grokbotAutoSend} onChange={(e) => set('grokbotAutoSend', e.target.checked)} />
              <span><strong>Grokbot is auto-sending</strong> for this vendor.</span>
            </label>
            <TmsField label="Notes"><TmsTextarea aria-label="Notes" rows={3} value={draft.notes} onChange={(e) => set('notes', e.target.value)} /></TmsField>
          </div>
        )}

        {tab === 'payableTo' && (
          <div style={{ display: 'grid', gap: 10 }}>
            <p className="tms-muted" style={{ margin: 0 }}>When payments for this vendor are made out to someone else (a billing service or a parent company), say who.</p>
            <TmsField label="Payable to" hint="For example: Interstate Billing Service">
              <TmsInput aria-label="Payable to" value={draft.payableTo} onChange={(e) => set('payableTo', e.target.value)} />
            </TmsField>
            <TmsField label="Remit details"><TmsTextarea aria-label="Remit details" rows={4} value={draft.payableToNote} onChange={(e) => set('payableToNote', e.target.value)} /></TmsField>
          </div>
        )}

        {tab === 'history' && (
          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              <span>Owed <strong>{formatCents(owedCents)}</strong></span>
              <span>Paid <strong>{formatCents(paidCents)}</strong></span>
              <span>{history.length} invoice{history.length === 1 ? '' : 's'}</span>
              <TmsButton size="sm" variant="secondary" onClick={() => onOpenBills(profile?.name ?? vendorName)}>Open in Bills</TmsButton>
            </div>
            {history.length === 0 ? <p className="tms-muted">No invoices for this vendor yet.</p> : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead><tr style={{ textAlign: 'left' }}><th>Invoice #</th><th>Date</th><th style={{ textAlign: 'right' }}>Amount</th><th>Status</th><th>Paid</th></tr></thead>
                <tbody>
                  {history.map((p) => (
                    <tr key={p.id} data-testid="vendor-history-row">
                      <td>{p.invoiceNumber || '—'}</td>
                      <td>{p.invoiceDate || '—'}</td>
                      <td style={{ textAlign: 'right' }}>{p.amount != null ? formatCents(p.amount) : '—'}</td>
                      <td><TmsBadge tone={p.status === 'DONE' ? 'green' : 'orange'}>{p.status === 'DONE' ? 'Paid' : 'Need to pay'}</TmsBadge></td>
                      <td>{p.status === 'DONE' ? `${p.paymentDate ?? ''} · ${p.paymentMethod ?? ''}${p.paymentReference ? ` · ${p.paymentReference}` : ''}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </TmsDialog>
  )
}
