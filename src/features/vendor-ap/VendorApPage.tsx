/**
 * `/tms/vendors` — the vendor AP queue, on the MVMNT list anatomy.
 *
 * One row per bill a vendor sent us, from the mailbox or from a maintenance invoice,
 * with what is still owed opening first. Nothing about the data or the write path
 * changed with the re-skin: the same `useVendorPayables` hook, the same confirmations,
 * the same admin-only delete of a queue row (which never touches the source invoice).
 */
import { useEffect, useMemo, useState, useCallback, useRef } from 'react'
import { Link } from 'react-router-dom'
import {
  Loader2, AlertCircle, Trash2, Check, RotateCcw,
  Mail, Wrench, FileText, ExternalLink, CreditCard, Pencil, Receipt, Search, RefreshCw,
} from 'lucide-react'
import {
  TmsBadge, TmsButton, TmsDialog, TmsField, TmsIconButton, TmsInput, TmsSegmentedTabs,
} from '@/features/tms/kit'
import { TmsAlert, TmsMetaList } from '@/features/tms/kit'
import { DenseGrid } from '@/features/tms/grid/DenseGrid'
import { ClearFiltersButton, ColumnsButton, DensityToggle } from '@/features/tms/grid/DenseControls'
import {
  activeFilterCount, filterRows, nextSort, reorderKeys, sortDenseRows,
  type DenseColumn, type DenseColumnFilter, type DenseFilters,
} from '@/features/tms/grid/denseGridModel'
import { useDenseGridPrefs } from '@/features/tms/grid/useDenseGridPrefs'
import { useVendorPayables } from '@/hooks/useVendorPayables'
import { useVendorProfiles } from '@/hooks/useVendorProfiles'
import { findVendorProfile, sameVendor, vendorKey } from '@/lib/vendorStatement'
import { VendorProfileDialog } from './VendorProfileDialog'
import { VendorQuickEdit } from './VendorQuickEdit'
import { VendorBillPreview } from './VendorBillPreview'
import { missingFields, missingLabels, needsReview } from '@/lib/vendorApMissing'
import './vendorReview.css'
import { rereadVendorPayable, sendVendorRemittance, uploadVendorApFile } from '@/lib/apiClient'
import { findVendorApDuplicates } from '@/lib/vendorApDuplicates'
import { needsDetails } from '@/lib/vendorApBlank'
import {
  groupByVendor, vendorApTotals,
  type VendorGroup,
} from '@/lib/vendorApSources'
import { VendorSourceStrip } from './VendorSourceStrip'
import type { VendorView } from './VendorSourceStrip'
import { useAuth } from '@/hooks/useAuth'
import { useAppStore } from '@/store/useAppStore'
import { toLocalDateString } from '@/lib/payPeriod'
import { chicagoDateStr } from '@/lib/date'
import { toast } from 'sonner'
import { formatCents } from '@/features/maintenance/maintenanceUi'
import { VENDOR_PAYMENT_METHODS, VENDOR_PAY_METHOD_LABEL, type VendorProfile, type VendorPayable, type VendorPayableDetails, type VendorPayment, type VendorApAttachment } from '@/types/vendorAp'

// ── Constants ────────────────────────────────────────────────────────────────

const PAGE_STEP = 50

const STATUS_LABEL: Record<VendorPayable['status'], string> = {
  NEED_TO_PAY: 'Need to pay',
  DONE: 'Done',
  STATEMENT: 'Statement',
}

const SOURCE_LABEL: Record<VendorPayable['source'], string> = {
  MAINTENANCE: 'Maintenance',
  EMAIL: 'Email',
}

type VendorTab = 'NEED_TO_PAY' | 'DONE' | 'REVIEW' | 'STATEMENT'

const TABS = [
  { key: 'NEED_TO_PAY' as const, label: 'Need to pay' },
  { key: 'DONE' as const, label: 'Done' },
  { key: 'REVIEW' as const, label: 'Needs details' },
  { key: 'STATEMENT' as const, label: 'Statements' },
] as const

// ── Helpers ──────────────────────────────────────────────────────────────────

function todayIso(): string {
  return toLocalDateString(new Date())
}

/** The day a bill was paid: the date entered with the payment, else the day it was recorded (Chicago). */
function paidDateOf(i: VendorPayable): string | null {
  return i.paymentDate || (i.paidAt ? chicagoDateStr(new Date(i.paidAt)) : null)
}

function formatReceivedAt(iso: string): string {
  const d = new Date(iso)
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function relativeReceived(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

function formatAmount(cents?: number | null): string {
  if (cents == null) return '—'
  return formatCents(cents)
}

function parseDollars(value: string): number | null | 'invalid' {
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  const cleaned = trimmed.replace(/[$,]/g, '')
  const n = Number(cleaned)
  if (Number.isFinite(n) === false || n < 0) return 'invalid'
  return Math.round(n * 100)
}

function matchesSearch(item: VendorPayable, query: string): boolean {
  if (query.trim().length === 0) return true
  const q = query.toLowerCase().trim()
  return (
    (item.vendor ?? '').toLowerCase().includes(q) ||
    (item.invoiceNumber ?? '').toLowerCase().includes(q) ||
    (item.subject ?? '').toLowerCase().includes(q) ||
    (item.fromEmail ?? '').toLowerCase().includes(q) ||
    (item.description ?? '').toLowerCase().includes(q)
  )
}

// ── Status / source badges ───────────────────────────────────────────────────

function StatusBadge({ status }: { status: VendorPayable['status'] }) {
  return (
    <TmsBadge tone={status === 'DONE' ? 'green' : 'orange'}>{STATUS_LABEL[status]}</TmsBadge>
  )
}

/** The due date, red once it has passed on an unpaid row, with days to go while it has not. */
function dueText(item: VendorPayable, today: string): string {
  if (!item.dueDate) return '—'
  const days = Math.round((Date.parse(`${item.dueDate}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000)
  if (item.status === 'DONE') return item.dueDate
  return `${item.dueDate} · ${days < 0 ? `${-days} day${days === -1 ? '' : 's'} overdue` : days === 0 ? 'due today' : `in ${days} day${days === 1 ? '' : 's'}`}`
}

function DueCell({ item, today }: { item: VendorPayable; today: string }) {
  if (!item.dueDate) return <span className="tms-muted">—</span>
  const days = Math.round((Date.parse(`${item.dueDate}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000)
  const open = item.status !== 'DONE'
  const overdue = open && days < 0
  return (
    <span style={{ whiteSpace: 'nowrap' }}>
      <span style={{ fontWeight: overdue ? 600 : undefined, color: overdue ? 'var(--tms-badge-red)' : undefined }}>{item.dueDate}</span>
      {open ? (
        <span style={{ fontSize: 11, marginLeft: 6, color: overdue ? 'var(--tms-badge-red)' : 'var(--tms-muted)' }}>
          {overdue ? `${-days} day${days === -1 ? '' : 's'} overdue` : days === 0 ? 'due today' : `in ${days} day${days === 1 ? '' : 's'}`}
        </span>
      ) : null}
    </span>
  )
}

function SourceBadge({ source }: { source: VendorPayable['source'] }) {
  const isMaintenance = source === 'MAINTENANCE'
  return (
    <TmsBadge tone={isMaintenance ? 'blue' : 'gray'}>
      {isMaintenance ? <Wrench size={11} /> : <Mail size={11} />}
      {SOURCE_LABEL[source]}
    </TmsBadge>
  )
}

// ── Linked maintenance invoice read-only details ─────────────────────────────

function LinkedInvoiceDetails({ invoiceId, canSeeInvoices }: { invoiceId: string; canSeeInvoices: boolean }) {
  const invoice = useAppStore((s) => s.maintenanceInvoices.find((i) => i.id === invoiceId))
  const equipment = useAppStore((s) => s.equipment.find((e) => e.id === invoice?.equipmentId))

  if (!invoice) {
    return <p className="tms-muted" style={{ fontSize: 13 }}>Linked maintenance invoice not found.</p>
  }

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>{invoice.vendor || 'Unknown vendor'}</span>
        {canSeeInvoices && (
          <Link to="/invoices" className="tms-btn tms-btn-ghost tms-btn-sm">
            <ExternalLink size={12} />
            Open in Invoices
          </Link>
        )}
      </div>
      <TmsMetaList
        columns={2}
        dense
        items={[
          { label: 'Equipment', value: equipment ? `#${equipment.unitNumber}${equipment.nickname ? ` · ${equipment.nickname}` : ''}` : invoice.equipmentId },
          { label: 'Invoice date', value: invoice.date || '—' },
          { label: 'Amount', value: formatCents(invoice.amount) },
          { label: 'Invoice #', value: invoice.invoiceNumber || '—' },
        ]}
      />
      {invoice.description && (
        <div className="tms-muted" style={{ fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
          {invoice.description}
        </div>
      )}
      {(invoice.paymentMethod || invoice.paymentDate) && (
        <div className="tms-muted" style={{ fontSize: 12 }}>
          Recorded payment: {invoice.paymentMethod || '—'}
          {invoice.paymentDate && <span style={{ marginLeft: 6 }}>{invoice.paymentDate}</span>}
        </div>
      )}
    </div>
  )
}

// ── Attachment list ──────────────────────────────────────────────────────────

function AttachmentList({
  attachments,
  getAttachmentUrl,
}: {
  attachments: VendorApAttachment[]
  getAttachmentUrl: (key: string) => Promise<string>
}) {
  const [loadingKey, setLoadingKey] = useState<string | null>(null)

  // Open the tab synchronously inside the click (popup blockers reject a window.open
  // that follows an await), then sign a fresh URL each time so an expired cached
  // link never lands the user on an S3 403.
  const open = async (att: VendorApAttachment) => {
    // No `noopener` in the feature string: it makes window.open return null. Sever
    // the opener by hand so the signed S3 page still can't reach this window.
    const tab = window.open('', '_blank')
    if (tab) tab.opener = null
    setLoadingKey(att.key)
    try {
      const url = await getAttachmentUrl(att.key)
      if (tab) tab.location.href = url
      else window.location.assign(url)
    } catch (err) {
      tab?.close()
      toast.error(err instanceof Error ? err.message : 'Failed to load attachment')
    } finally {
      setLoadingKey(null)
    }
  }

  if (attachments.length === 0) return null

  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <div className="tms-field-label">Attachments</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {attachments.map((att) => (
          <TmsButton key={att.key} size="sm" onClick={() => open(att)} disabled={loadingKey === att.key}>
            {loadingKey === att.key ? <Loader2 size={13} /> : <FileText size={13} />}
            <span style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.name}</span>
            <span className="tms-muted">({(att.size / 1024).toFixed(1)} KB)</span>
          </TmsButton>
        ))}
      </div>
    </div>
  )
}

// ── Files on a bill: add more, replace, remove ──────────────────────────────

const FILE_ACCEPT = 'application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg'

function BillFiles({
  item,
  getAttachmentUrl,
  onSetAttachments,
}: {
  item: VendorPayable
  getAttachmentUrl: (key: string) => Promise<string>
  onSetAttachments: (attachments: VendorApAttachment[]) => Promise<unknown>
}) {
  const [busy, setBusy] = useState(false)
  const [replacing, setReplacing] = useState<string | null>(null)
  const addRef = useRef<HTMLInputElement | null>(null)
  const swapRef = useRef<HTMLInputElement | null>(null)

  const run = async (work: () => Promise<VendorApAttachment[]>, done: string) => {
    setBusy(true)
    try {
      await onSetAttachments(await work())
      toast.success(done)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update the files')
    } finally {
      setBusy(false)
    }
  }
  const upload = (files: File[]) => Promise.all(files.map((f) => uploadVendorApFile(item.id, f)))
  const addFiles = (files: File[]) => {
    if (files.length === 0) return
    void run(async () => [...item.attachments, ...(await upload(files))], files.length === 1 ? 'File added' : `${files.length} files added`)
  }
  const swapFile = (file: File | undefined) => {
    const key = replacing
    setReplacing(null)
    if (!file || !key) return
    void run(async () => {
      const [fresh] = await upload([file])
      return item.attachments.map((a) => (a.key === key ? fresh : a))
    }, 'File replaced')
  }
  const remove = (key: string) => {
    if (!window.confirm('Remove this file from the bill?')) return
    void run(async () => item.attachments.filter((a) => a.key !== key), 'File removed')
  }
  const open = async (att: VendorApAttachment) => {
    const tab = window.open('', '_blank')
    if (tab) tab.opener = null
    try {
      const url = await getAttachmentUrl(att.key)
      if (tab) tab.location.href = url
      else window.location.assign(url)
    } catch (err) {
      tab?.close()
      toast.error(err instanceof Error ? err.message : 'Failed to load attachment')
    }
  }

  return (
    <div style={{ display: 'grid', gap: 6 }} data-testid="bill-files">
      <div className="tms-field-label">Files</div>
      {item.attachments.length === 0 && <p className="tms-muted" style={{ fontSize: 13, margin: 0 }}>No file on this bill yet.</p>}
      {item.attachments.map((att) => (
        <div key={att.key} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="tms-link" onClick={() => void open(att)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: 320 }}>
            <FileText size={13} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.name}</span>
          </button>
          <span className="tms-muted" style={{ fontSize: 12 }}>{(att.size / 1024).toFixed(1)} KB</span>
          <TmsButton size="sm" variant="ghost" disabled={busy} onClick={() => { setReplacing(att.key); swapRef.current?.click() }} aria-label={`Replace ${att.name}`}>Replace</TmsButton>
          <TmsButton size="sm" variant="ghost" disabled={busy} onClick={() => remove(att.key)} aria-label={`Remove ${att.name}`}>Remove</TmsButton>
        </div>
      ))}
      <div>
        <TmsButton size="sm" disabled={busy} onClick={() => addRef.current?.click()}>{busy ? <Loader2 size={13} /> : null} Add files</TmsButton>
      </div>
      <input ref={addRef} type="file" multiple accept={FILE_ACCEPT} hidden data-testid="bill-files-add" onChange={(e) => { addFiles(Array.from(e.target.files ?? [])); e.target.value = '' }} />
      <input ref={swapRef} type="file" accept={FILE_ACCEPT} hidden data-testid="bill-files-replace" onChange={(e) => { swapFile(e.target.files?.[0]); e.target.value = '' }} />
    </div>
  )
}

// ── Details dialog ───────────────────────────────────────────────────────────

function DetailsDialog({
  item,
  loading,
  error,
  pendingIds,
  canDelete,
  canSeeInvoices,
  onClose,
  onSave,
  onPay,
  onReopen,
  onDelete,
  getAttachmentUrl,
  onSetAttachments,
  onReread,
  onSaveNext,
  vendorPanel,
}: {
  item: VendorPayable
  /** The vendor's payment details, editable from the bill. */
  vendorPanel?: React.ReactNode
  /** Read the invoice again and fill the blank columns. */
  onReread?: () => Promise<void> | void
  /** Open the next bill that still needs details; absent when there is none. */
  onSaveNext?: () => void
  loading: boolean
  error: string | null
  pendingIds: Set<string>
  canDelete: boolean
  canSeeInvoices: boolean
  onClose: () => void
  onSave: (patch: VendorPayableDetails) => Promise<void>
  onPay: () => void
  onReopen: () => void
  onDelete: () => void
  getAttachmentUrl: (key: string) => Promise<string>
  onSetAttachments?: (attachments: VendorApAttachment[]) => Promise<unknown>
}) {
  const isEmail = item.source === 'EMAIL'
  const isPending = pendingIds.has(item.id)
  const fullLoaded = loading === false && error === null

  const [vendor, setVendor] = useState(item.vendor ?? '')
  const [invoiceNumber, setInvoiceNumber] = useState(item.invoiceNumber ?? '')
  const [amount, setAmount] = useState(item.amount != null ? (item.amount / 100).toFixed(2) : '')
  const [invoiceDate, setInvoiceDate] = useState(item.invoiceDate ?? '')
  const [dueDate, setDueDate] = useState(item.dueDate ?? '')
  const [vendorEmail, setVendorEmail] = useState(item.vendorEmail ?? '')
  const [description, setDescription] = useState(item.description ?? '')
  const [saving, setSaving] = useState(false)
  const [rereading, setRereading] = useState(false)
  // What is still blank, as typed right now: the highlight clears as each one is filled in.
  const liveMissing = isEmail && item.status === 'NEED_TO_PAY' ? missingFields({ vendor, invoiceNumber, amount, dueDate }) : []

  // A re-read fills the blanks on the row: bring them into the form without touching anything typed.
  /* eslint-disable react-hooks/set-state-in-effect -- the form is local state seeded from the row; a re-read fills blanks after mount */
  useEffect(() => {
    setVendor((cur) => cur || (item.vendor ?? ''))
    setInvoiceNumber((cur) => cur || (item.invoiceNumber ?? ''))
    setAmount((cur) => cur || (item.amount != null ? (item.amount / 100).toFixed(2) : ''))
    setInvoiceDate((cur) => cur || (item.invoiceDate ?? ''))
    setDueDate((cur) => cur || (item.dueDate ?? ''))
  }, [item.vendor, item.invoiceNumber, item.amount, item.invoiceDate, item.dueDate])
  /* eslint-enable react-hooks/set-state-in-effect */

  const locked = fullLoaded === false || isPending || saving

  const submitDetails = async (e: React.FormEvent, thenNext = false) => {
    e.preventDefault()
    const cents = parseDollars(amount)
    if (cents === 'invalid') {
      toast.error('Amount must be a valid dollar amount')
      return
    }
    setSaving(true)
    try {
      await onSave({
        vendor: vendor.trim() || null,
        invoiceNumber: invoiceNumber.trim() || null,
        amount: cents,
        invoiceDate: invoiceDate || null,
        dueDate: dueDate || null,
        vendorEmail: vendorEmail.trim() || null,
        description: description.trim() || null,
      })
      if (thenNext) onSaveNext?.()
    } finally {
      setSaving(false)
    }
  }

  return (
    <TmsDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      className={isEmail ? 'tms-dialog-xl' : 'tms-dialog-wide'}
      title={`${item.payAsap ? 'PAY ASAP · ' : ''}${item.subject || '(no subject)'}`}
      description={`${item.source} · ${formatReceivedAt(item.receivedAt)} · from ${item.fromEmail || 'unknown sender'}`}
      footer={
        <>
          {isEmail && (
            <TmsButton type="submit" form="details-form" variant="primary" disabled={locked} style={{ marginRight: 'auto' }}>
              {saving && <Loader2 size={13} />}
              Save details
            </TmsButton>
          )}
          {isEmail && onSaveNext && (
            <TmsButton data-testid="save-next" onClick={(e) => void submitDetails(e as unknown as React.FormEvent, true)} disabled={locked}>
              Save &amp; next bill needing details
            </TmsButton>
          )}
          {item.status === 'NEED_TO_PAY' ? (
            <TmsButton variant="primary" onClick={onPay} disabled={isPending}>
              <CreditCard size={14} />
              Mark done
            </TmsButton>
          ) : (
            <>
              <TmsButton variant="primary" onClick={onPay} disabled={isPending}>
                <Pencil size={14} />
                Edit payment
              </TmsButton>
              <TmsButton onClick={onReopen} disabled={isPending}>
                <RotateCcw size={14} />
                Reopen
              </TmsButton>
            </>
          )}
          {canDelete && (
            <TmsButton variant="destructive" onClick={onDelete} disabled={isPending}>
              <Trash2 size={14} />
              Delete
            </TmsButton>
          )}
          <TmsButton variant="ghost" onClick={onClose}>Close</TmsButton>
        </>
      }
    >
      <div style={{ display: 'grid', gap: 20 }}>
        {item.source === 'MAINTENANCE' && item.sourceInvoiceId && (
          <Section title="Source invoice">
            <LinkedInvoiceDetails invoiceId={item.sourceInvoiceId} canSeeInvoices={canSeeInvoices} />
          </Section>
        )}

        {vendorPanel}

        {isEmail ? (
          <div className="vendor-review" data-testid="vendor-review">
            <VendorBillPreview
              attachments={item.attachments}
              emailBody={item.emailBody}
              fromEmail={item.fromEmail}
              subject={item.subject}
              receivedLabel={formatReceivedAt(item.receivedAt)}
              loading={loading}
              getAttachmentUrl={getAttachmentUrl}
            />
            <div className="vendor-review-form">
          {liveMissing.length > 0 && (
            <TmsAlert tone="orange" title={`Still needed: ${missingLabels(liveMissing).join(', ')}`}>
              <span data-testid="missing-banner">Find {liveMissing.length === 1 ? 'it' : 'them'} in the invoice on the left and fill {liveMissing.length === 1 ? 'it' : 'them'} in.</span>
              {onReread && <> <button type="button" className="tms-link" data-testid="reread" disabled={rereading || locked} onClick={() => { setRereading(true); void Promise.resolve(onReread()).finally(() => setRereading(false)) }}>{rereading ? 'Reading…' : 'Read it again'}</button></>}
            </TmsAlert>
          )}
          <Section title="Invoice details">
            <form id="details-form" onSubmit={submitDetails} style={{ display: 'grid', gap: 14 }}>
              <div className="tms-grid tms-grid-2">
                <TmsField label="Vendor" htmlFor="ap-vendor" className={liveMissing.includes('vendor') ? 'vendor-review-missing' : undefined} error={liveMissing.includes('vendor') ? 'Missing' : undefined}>
                  <TmsInput id="ap-vendor" value={vendor} onChange={(e) => setVendor(e.target.value)} disabled={locked} />
                </TmsField>
                <TmsField label="Invoice #" htmlFor="ap-invoice" className={liveMissing.includes('invoiceNumber') ? 'vendor-review-missing' : undefined} error={liveMissing.includes('invoiceNumber') ? 'Missing' : undefined}>
                  <TmsInput id="ap-invoice" value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} disabled={locked} />
                </TmsField>
                <TmsField label="Amount ($)" htmlFor="ap-amount" className={liveMissing.includes('amount') ? 'vendor-review-missing' : undefined} error={liveMissing.includes('amount') ? 'Missing' : undefined}>
                  <TmsInput
                    id="ap-amount"
                    inputMode="decimal"
                    placeholder="Leave blank if unknown"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    disabled={locked}
                  />
                </TmsField>
                <TmsField label="Invoice date" htmlFor="ap-date">
                  <TmsInput id="ap-date" type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} disabled={locked} />
                </TmsField>
                <TmsField label="Due date" htmlFor="ap-due" className={liveMissing.includes('dueDate') ? 'vendor-review-missing' : undefined} error={liveMissing.includes('dueDate') ? 'Missing' : undefined}>
                  <TmsInput id="ap-due" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} disabled={locked} />
                </TmsField>
                <TmsField label="Vendor email (payment confirmations)" htmlFor="ap-vendor-email">
                  <TmsInput
                    id="ap-vendor-email"
                    type="email"
                    placeholder={item.fromEmail ?? 'ap@vendor.com'}
                    value={vendorEmail}
                    onChange={(e) => setVendorEmail(e.target.value)}
                    disabled={locked}
                  />
                </TmsField>
              </div>
              <TmsField label="Description" htmlFor="ap-description">
                <TmsInput id="ap-description" value={description} onChange={(e) => setDescription(e.target.value)} disabled={locked} />
              </TmsField>
            </form>
          </Section>
            </div>
          </div>
        ) : (
          <Section title="Invoice details">
            <TmsMetaList
              columns={2}
              dense
              items={[
                { label: 'Vendor', value: item.vendor || '—' },
                { label: 'Invoice #', value: item.invoiceNumber || '—' },
                { label: 'Amount', value: formatAmount(item.amount) },
                { label: 'Invoice date', value: item.invoiceDate || '—' },
                { label: 'Due date', value: item.dueDate || '—' },
                { label: 'Vendor email', value: item.vendorEmail || item.fromEmail || '—' },
                {
                  label: 'Confirmation',
                  value: `Emailed to ${item.confirmationSentTo} · ${item.confirmationSentAt ? formatReceivedAt(item.confirmationSentAt) : ''}`,
                  hidden: !item.confirmationSentAt,
                },
              ]}
            />
            {item.description && <div className="tms-muted" style={{ fontSize: 13, marginTop: 8, whiteSpace: 'pre-wrap' }}>{item.description}</div>}
          </Section>
        )}

        {!isEmail && <Section title="Original message">
          <div style={{ display: 'grid', gap: 6 }}>
            <div className="tms-muted" style={{ fontSize: 12 }}>
              From: {item.fromEmail || '—'} · Received: {formatReceivedAt(item.receivedAt)}
            </div>
            {loading ? (
              <div className="tms-muted" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 12, fontSize: 13 }}>
                <Loader2 size={16} />
                Loading full message…
              </div>
            ) : error ? (
              <TmsAlert tone="red">{error}</TmsAlert>
            ) : item.emailBody ? (
              <pre
                style={{
                  fontFamily: 'inherit',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontSize: 13,
                  lineHeight: 1.5,
                  color: 'var(--tms-muted)',
                  background: 'var(--tms-card)',
                  padding: 12,
                  borderRadius: 'var(--tms-radius)',
                  border: '1px solid var(--tms-border)',
                  margin: 0,
                  maxHeight: 240,
                  overflowY: 'auto',
                }}
              >
                {item.emailBody}
              </pre>
            ) : (
              <p className="tms-muted" style={{ fontSize: 13 }}>No message body available.</p>
            )}
          </div>
        </Section>}

        {onSetAttachments
          ? <BillFiles item={item} getAttachmentUrl={getAttachmentUrl} onSetAttachments={onSetAttachments} />
          : !isEmail && <AttachmentList attachments={item.attachments} getAttachmentUrl={getAttachmentUrl} />}

        {item.apInboxSourceUrl && (
          <p className="tms-muted" style={{ fontSize: 13 }} data-testid="ap-inbox-vendor-source">
            Filled from an AP-inbox e-mail — <a href={item.apInboxSourceUrl} target="_blank" rel="noreferrer">Open e-mail</a>
          </p>
        )}
      </div>
    </TmsDialog>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div className="tms-field-label">{title}</div>
      {children}
    </div>
  )
}

// ── Payment dialog ───────────────────────────────────────────────────────────

function PaymentDialog({
  item,
  open,
  pendingIds,
  onClose,
  onSubmit,
  remitTo,
}: {
  item: VendorPayable | null
  open: boolean
  /** The remittance address saved for this vendor's pay-to; the payment notice goes there instead of the invoice sender. */
  remitTo?: string
  pendingIds: Set<string>
  onClose: () => void
  onSubmit: (id: string, payment: VendorPayment) => Promise<void>
}) {
  const [method, setMethod] = useState(item?.paymentMethod ?? '')
  const [date, setDate] = useState(item?.paymentDate ?? todayIso())
  const [reference, setReference] = useState(item?.paymentReference ?? '')
  const [notify, setNotify] = useState(true)
  const [submitting, setSubmitting] = useState(false)

  if (!item) return null

  const isPending = pendingIds.has(item.id)
  const isCorrection = item.status === 'DONE'
  const vendorEmail = (remitTo || item.vendorEmail || item.fromEmail || '').trim()

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmedMethod = method.trim()
    if (trimmedMethod.length === 0) {
      toast.error('Pick how it was paid')
      return
    }
    setSubmitting(true)
    try {
      await onSubmit(item.id, {
        paymentMethod: trimmedMethod,
        paymentDate: date,
        paymentReference: reference.trim() || null,
        notifyVendor: notify && vendorEmail.length > 0 && isCorrection === false,
      })
      onClose()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <TmsDialog
      open={open}
      onOpenChange={(v) => { if (!v) onClose() }}
      title={isCorrection ? 'Edit payment' : 'Record payment'}
      description={`${item.vendor || 'Unknown vendor'} · ${item.invoiceNumber || 'No invoice #'} · ${formatAmount(item.amount)}`}
      footer={
        <>
          <TmsButton onClick={onClose} disabled={submitting}>Cancel</TmsButton>
          <TmsButton type="submit" form="payment-form" variant="primary" disabled={isPending || submitting}>
            {submitting && <Loader2 size={13} />}
            {isCorrection ? 'Save changes' : 'Save payment'}
          </TmsButton>
        </>
      }
    >
      <form id="payment-form" onSubmit={submit} style={{ display: 'grid', gap: 14 }}>
        <div>
          <div className="tms-field-label">Payment method</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, marginTop: 4 }}>
            {VENDOR_PAYMENT_METHODS.map((m) => (
              <TmsButton
                key={m}
                variant={method === m ? 'primary' : 'secondary'}
                onClick={() => setMethod(m)}
                disabled={isPending || submitting}
              >
                {m}
              </TmsButton>
            ))}
          </div>
        </div>
        <TmsField label="Payment date" htmlFor="pay-date" hint="The day it was paid. Today unless you change it; the time you save it is recorded either way.">
          <TmsInput id="pay-date" type="date" max={todayIso()} value={date} onChange={(e) => setDate(e.target.value)} disabled={isPending || submitting} />
        </TmsField>
        <TmsField label="Reference / check #" htmlFor="pay-reference">
          <TmsInput id="pay-reference" placeholder="Optional" value={reference} onChange={(e) => setReference(e.target.value)} disabled={isPending || submitting} />
        </TmsField>
        {isCorrection === false ? (
          vendorEmail ? (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <input type="checkbox" id="pay-notify" checked={notify} onChange={(e) => setNotify(e.target.checked)} disabled={isPending || submitting} />
              <span>Email a payment confirmation to <span style={{ fontWeight: 600 }}>{vendorEmail}</span></span>
            </label>
          ) : (
            <p className="tms-muted" style={{ fontSize: 12 }}>No vendor email on file, so no confirmation will be sent. Add one under Edit details.</p>
          )
        ) : null}
      </form>
    </TmsDialog>
  )
}

export interface BulkRemittance { payee: string; ids: string[]; to: string[] }

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const splitEmails = (v: string): string[] => v.split(/[,;\s]+/).map((e) => e.trim()).filter(Boolean)

function BulkPaymentDialog({ items, open, onClose, onPay, payeeOf }: {
  items: VendorPayable[]
  open: boolean
  onClose: () => void
  onPay: (items: VendorPayable[], payment: { method: string; reference: string | null; date: string; remittances: BulkRemittance[] }) => Promise<void>
  /** Who a bill is paid to and the addresses on file for them (the pay-to's remittance first, then the vendor's). */
  payeeOf: (item: VendorPayable) => { payee: string; known: string[] }
}) {
  const [method, setMethod] = useState('')
  const [reference, setReference] = useState('')
  const [date, setDate] = useState(todayIso())
  const [submitting, setSubmitting] = useState(false)
  // Per pay-to: whether to send a remittance and where. Typed over the address on file; absent = the default.
  const [sendOverride, setSendOverride] = useState<Record<string, boolean>>({})
  const [emailOverride, setEmailOverride] = useState<Record<string, string>>({})
  const groups = useMemo(() => {
    const m = new Map<string, { payee: string; known: string[]; items: VendorPayable[]; cents: number }>()
    for (const i of items) {
      const { payee, known } = payeeOf(i)
      const g = m.get(payee) ?? { payee, known: [], items: [], cents: 0 }
      for (const k of known) if (!g.known.includes(k)) g.known.push(k)
      g.items.push(i)
      g.cents += i.amount ?? 0
      m.set(payee, g)
    }
    return [...m.values()].sort((x, y) => y.cents - x.cents)
  }, [items, payeeOf])
  if (!open || items.length === 0) return null
  const total = items.reduce((n, i) => n + (i.amount ?? 0), 0)
  const emailOf = (g: { payee: string; known: string[] }) => emailOverride[g.payee] ?? g.known[0] ?? ''
  const sendOf = (g: { payee: string; known: string[] }) => sendOverride[g.payee] ?? (g.known.length > 0)
  const badAddress = groups.some((g) => sendOf(g) && (splitEmails(emailOf(g)).length === 0 || !splitEmails(emailOf(g)).every((e) => EMAIL_RE.test(e))))
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!method) { toast.error('Pick how they were paid'); return }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { toast.error('Pick the date they were paid'); return }
    if (badAddress) { toast.error('Check the remittance e-mail addresses'); return }
    setSubmitting(true)
    try {
      const remittances = groups.filter(sendOf).map((g) => ({ payee: g.payee, ids: g.items.map((i) => i.id), to: splitEmails(emailOf(g)) }))
      await onPay(items, { method, reference: reference.trim() || null, date, remittances })
      onClose()
    } finally { setSubmitting(false) }
  }
  return (
    <TmsDialog
      open={open}
      onOpenChange={(v) => { if (!v && !submitting) onClose() }}
      title={`Mark ${items.length} bill${items.length === 1 ? '' : 's'} paid · ${formatAmount(total)}`}
      description={`${groups.length} pay-to${groups.length === 1 ? '' : 's'}`}
      footer={
        <>
          <TmsButton onClick={onClose} disabled={submitting}>Cancel</TmsButton>
          <TmsButton type="submit" form="bulk-payment-form" variant="primary" data-testid="bulk-pay-save" disabled={submitting}>
            {submitting && <Loader2 size={13} />}
            Mark paid · {formatAmount(total)}
          </TmsButton>
        </>
      }
    >
      <form id="bulk-payment-form" onSubmit={submit} style={{ display: 'grid', gap: 14 }}>
        <div>
          <div className="tms-field-label">Payment method</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, marginTop: 4 }}>
            {VENDOR_PAYMENT_METHODS.map((m) => (
              <TmsButton key={m} variant={method === m ? 'primary' : 'secondary'} onClick={() => setMethod(m)} disabled={submitting}>{m}</TmsButton>
            ))}
          </div>
        </div>
        <TmsField label="Payment date" htmlFor="bulk-pay-date" hint="The day they were paid. Applied to every bill.">
          <TmsInput id="bulk-pay-date" type="date" max={todayIso()} value={date} onChange={(e) => setDate(e.target.value)} disabled={submitting} />
        </TmsField>
        <TmsField label="Reference / check #" htmlFor="bulk-pay-reference">
          <TmsInput id="bulk-pay-reference" placeholder="Optional, applied to every bill" value={reference} onChange={(e) => setReference(e.target.value)} disabled={submitting} />
        </TmsField>
        <div style={{ display: 'grid', gap: 10, maxHeight: 320, overflow: 'auto' }}>
          {groups.map((g) => (
            <div key={g.payee} data-testid="bulk-group" style={{ border: '1px solid var(--tms-border)', borderRadius: 8, padding: 10, display: 'grid', gap: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontWeight: 600 }}>
                <span>{g.payee} · {g.items.length} bill{g.items.length === 1 ? '' : 's'}</span>
                <span>{formatAmount(g.cents)}</span>
              </div>
              <div style={{ fontSize: 12, display: 'grid', gap: 1 }} className="tms-muted">
                {g.items.map((i) => <div key={i.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}><span>{i.vendor !== g.payee ? `${i.vendor || 'Unknown vendor'} · ` : ''}{i.invoiceNumber || 'No invoice #'}</span><span>{formatAmount(i.amount)}</span></div>)}
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <input type="checkbox" aria-label={`Send remittance to ${g.payee}`} checked={sendOf(g)} onChange={(e) => setSendOverride((p) => ({ ...p, [g.payee]: e.target.checked }))} disabled={submitting} />
                <span>Send a remittance e-mail for these {g.items.length} bill{g.items.length === 1 ? '' : 's'}</span>
              </label>
              {sendOf(g) && (
                <div style={{ display: 'grid', gap: 4 }}>
                  <TmsInput aria-label={`Remittance e-mail for ${g.payee}`} value={emailOf(g)} placeholder="type an e-mail address (commas for several)" onChange={(e) => setEmailOverride((p) => ({ ...p, [g.payee]: e.target.value }))} disabled={submitting} />
                  {g.known.length > 0 ? (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
                      <span className="tms-muted">On file:</span>
                      {g.known.map((k) => <button key={k} type="button" className="tms-link" onClick={() => setEmailOverride((p) => ({ ...p, [g.payee]: k }))}>{k}</button>)}
                    </div>
                  ) : <span className="tms-muted" style={{ fontSize: 12 }}>No address on file for {g.payee}: type one.</span>}
                </div>
              )}
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: 15 }}><span>Total</span><span data-testid="bulk-total">{formatAmount(total)}</span></div>
      </form>
    </TmsDialog>
  )
}

// ── Row actions ──────────────────────────────────────────────────────────────

function RowActions({
  item,
  pendingIds,
  canDelete,
  onPay,
  onReopen,
  onDelete,
  onReread,
}: {
  item: VendorPayable
  pendingIds: Set<string>
  canDelete: boolean
  onPay: (item: VendorPayable) => void
  onReopen: (item: VendorPayable) => void
  onDelete: (item: VendorPayable) => void
  onReread: (item: VendorPayable) => void
}) {
  const isPending = pendingIds.has(item.id)
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4 }}>
      {needsDetails(item) && (
        <TmsButton
          variant="ghost"
          size="sm"
          disabled={isPending}
          title="Read the invoice again and fill the blank columns"
          onClick={(e) => { e.stopPropagation(); onReread(item) }}
        >
          <RefreshCw size={13} />
          Re-read
        </TmsButton>
      )}
      {item.status === 'NEED_TO_PAY' ? (
        <TmsButton
          variant="ghost"
          size="sm"
          disabled={isPending}
          onClick={(e) => { e.stopPropagation(); onPay(item) }}
        >
          <Check size={13} />
          Mark done
        </TmsButton>
      ) : (
        <>
          <TmsButton
            variant="ghost"
            size="sm"
            disabled={isPending}
            onClick={(e) => { e.stopPropagation(); onPay(item) }}
          >
            <Pencil size={13} />
            Edit payment
          </TmsButton>
          <TmsButton
            variant="ghost"
            size="sm"
            disabled={isPending}
            onClick={(e) => { e.stopPropagation(); onReopen(item) }}
          >
            <RotateCcw size={13} />
            Reopen
          </TmsButton>
        </>
      )}
      {canDelete && (
        <TmsIconButton
          shape="plain"
          disabled={isPending}
          onClick={(e) => { e.stopPropagation(); onDelete(item) }}
          aria-label={`Delete queue row for ${item.vendor || item.subject}`}
          title="Delete queue row"
        >
          <Trash2 size={14} />
        </TmsIconButton>
      )}
    </div>
  )
}

// ── Main page ─────────────────────────────────────────────────────────────────

export function VendorApPage({ initialView = 'bills' }: { initialView?: VendorView } = {}) {
  const {
    items,
    loading,
    error,
    pendingIds,
    refresh,
    getPayableDetails,
    updateDetails,
    recordPayment,
    reopenPayable,
    removePayable,
    getAttachmentUrl,
    setAttachments,
  } = useVendorPayables()
  const { user, hasPageAccess } = useAuth()

  const [search, setSearch] = useState('')
  const [view, setView] = useState<VendorView>(initialView)
  const vendorProfiles = useVendorProfiles()
  /** The vendor whose profile is open: its name as the bills spell it ('' = a new vendor). */
  const [profileFor, setProfileFor] = useState<string | null>(null)
  // Opens on what is still owed: a paid row leaves this view, which is what "mark done" should look like.
  const [activeTab, setActiveTab] = useState<VendorTab>('NEED_TO_PAY')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detailFull, setDetailFull] = useState<VendorPayable | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const detailIdRef = useRef<string | null>(null)
  const [paymentItem, setPaymentItem] = useState<VendorPayable | null>(null)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set())
  const [bulkPayOpen, setBulkPayOpen] = useState(false)
  const [pageSize, setPageSize] = useState(PAGE_STEP)
  const [billFilters, setBillFilters] = useState<DenseFilters>({})
  const [vendorFilters, setVendorFilters] = useState<DenseFilters>({})
  const [rereading, setRereading] = useState<Set<string>>(new Set())

  const canDelete = user?.groups.includes('ADMIN') ?? false
  const canSeeInvoices = hasPageAccess('invoices')

  const detailListItem = useMemo(() => items.find((i) => i.id === detailId) ?? null, [items, detailId])
  const detailItem = useMemo<VendorPayable | null>(() => {
    if (!detailListItem) return detailFull
    return { ...detailListItem, emailBody: detailFull?.emailBody ?? detailListItem.emailBody }
  }, [detailListItem, detailFull])

  const loadDetails = useCallback(
    async (id: string) => {
      detailIdRef.current = id
      setDetailLoading(true)
      setDetailError(null)
      try {
        const full = await getPayableDetails(id)
        if (detailIdRef.current === id) {
          setDetailFull(full)
        }
      } catch (err) {
        if (detailIdRef.current === id) {
          setDetailError(err instanceof Error ? err.message : 'Failed to load invoice details')
        }
      } finally {
        if (detailIdRef.current === id) {
          setDetailLoading(false)
        }
      }
    },
    [getPayableDetails],
  )

  const openDetails = useCallback(
    (item: VendorPayable) => {
      setDetailId(item.id)
      void loadDetails(item.id)
    },
    [loadDetails],
  )

  // Safety net: with every dialog shut the page must take clicks. A modal that unmounts alongside another can leave
  // `pointer-events: none` on the body, which makes X, Close and the tabs dead until a reload.
  const noDialogOpen = detailId === null && paymentItem === null && !bulkPayOpen && profileFor === null
  useEffect(() => {
    if (!noDialogOpen) return
    const t = window.setTimeout(() => {
      if (document.body.style.pointerEvents === 'none' && !document.querySelector('[role="dialog"]')) document.body.style.pointerEvents = ''
    }, 250)
    return () => window.clearTimeout(t)
  }, [noDialogOpen])

  const openPayment = useCallback((item: VendorPayable) => setPaymentItem(item), [])

  const closeDetails = useCallback(() => {
    detailIdRef.current = null
    setDetailId(null)
    setDetailFull(null)
    setDetailError(null)
    setDetailLoading(false)
  }, [])

  const reloadDetails = useCallback(() => {
    if (detailIdRef.current) {
      void loadDetails(detailIdRef.current)
    }
  }, [loadDetails])

  const counts = useMemo(() => ({
    NEED_TO_PAY: items.filter((i) => i.status === 'NEED_TO_PAY').length,
    DONE: items.filter((i) => i.status === 'DONE').length,
    STATEMENT: items.filter((i) => i.status === 'STATEMENT').length,
    REVIEW: items.filter(needsReview).length,
  }), [items])

  // The same bill twice: later copies go red so an admin can delete them.
  const duplicates = useMemo(() => findVendorApDuplicates(items), [items])

  const today = todayIso()
  const totals = useMemo(() => vendorApTotals(items, today), [items, today])

  const filtered = useMemo(() => {
    return items
      .filter((item) => (activeTab === 'REVIEW' ? needsReview(item) : item.status === activeTab))
      .filter((item) => matchesSearch(item, search))
      // Pay-ASAP bills (quickpay@) float to the top of Need to pay; otherwise the newest first.
      .sort((a, b) => (activeTab === 'NEED_TO_PAY' ? Number(b.payAsap === true) - Number(a.payAsap === true) : 0) || new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime())
  }, [items, activeTab, search])

  // The by-vendor view ignores the status tab: Open bills / Owed already say what is unpaid.
  const vendorGroups = useMemo(() => {
    const groups = groupByVendor(items.filter((item) => matchesSearch(item, search)), today, (v) => findVendorProfile(vendorProfiles.profiles, v)?.name)
    // A vendor with a profile but no bills yet still has a row.
    const extra = search.trim() ? [] : vendorProfiles.profiles
      .filter((p) => !p.archivedAt && !groups.some((g) => sameVendor(g.vendor, p.name)))
      .map((p): VendorGroup => ({ key: `profile:${p.id}`, vendor: p.name, openCount: 0, owedCents: 0, overdueCount: 0, lastBillAt: '' }))
    return [...groups, ...extra]
  }, [items, search, today, vendorProfiles.profiles])
  const profileOf = useCallback((g: VendorGroup): VendorProfile | null => findVendorProfile(vendorProfiles.profiles, g.vendor), [vendorProfiles.profiles])

  const handleSaveDetails = useCallback(
    async (patch: VendorPayableDetails) => {
      if (!detailListItem) return
      try {
        const updated = await updateDetails(detailListItem.id, patch)
        toast.success('Details saved')
        setDetailFull((prev) => (prev ? { ...prev, ...updated, emailBody: prev.emailBody } : updated))
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to save details')
        throw err
      }
    },
    [detailListItem, updateDetails],
  )

  const handlePaymentSubmit = useCallback(
    async (id: string, payment: VendorPayment) => {
      try {
        const updated = await recordPayment(id, payment)
        const wasOpen = detailIdRef.current === id
        if (wasOpen && updated.status === 'DONE') {
          // Paid from the details dialog: the job is finished, so the dialog goes too. A beat after the payment
          // dialog closes, never in the same instant: two dialogs leaving together can leave the page unclickable.
          window.setTimeout(closeDetails, 80)
        } else if (wasOpen) {
          setDetailFull((prev) => (prev ? { ...prev, ...updated, emailBody: prev.emailBody } : updated))
        }
        toast.success(updated.status === 'DONE' ? 'Paid — moved to Done' : 'Payment updated')
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to record payment')
        throw err
      }
    },
    [recordPayment, closeDetails],
  )

  /** The remittance address(es) a bill's payment notice goes to: its pay-to's profile, else the vendor's own. */
  const remitEmailFor = useCallback((vendor: string | null | undefined): string => {
    const own = findVendorProfile(vendorProfiles.profiles, vendor)
    const payee = own?.payableTo ? findVendorProfile(vendorProfiles.profiles, own.payableTo) : null
    return (payee?.remitEmail ?? own?.remitEmail ?? '').trim()
  }, [vendorProfiles.profiles])
  /** Who a bill is paid to, and the addresses on file for them: the pay-to's remittance, the vendor's, the invoice's sender. */
  const payeeOf = useCallback((i: VendorPayable): { payee: string; known: string[] } => {
    const own = findVendorProfile(vendorProfiles.profiles, i.vendor)
    const payeeProfile = own?.payableTo ? findVendorProfile(vendorProfiles.profiles, own.payableTo) : null
    const payee = payeeProfile?.name ?? own?.payableTo ?? own?.name ?? i.vendor ?? 'Unknown vendor'
    const known = [...new Set([...splitEmails(remitEmailFor(i.vendor)), ...splitEmails(i.vendorEmail ?? ''), ...splitEmails(i.fromEmail ?? '')].filter((e) => EMAIL_RE.test(e)))]
    return { payee, known }
  }, [vendorProfiles.profiles, remitEmailFor])

  /** Mark several bills paid at once: one payment (method, reference) recorded on each, then one remittance e-mail per pay-to. A failure on one bill does not stop the rest. */
  const handleBulkPay = useCallback(async (list: VendorPayable[], p: { method: string; reference: string | null; date: string; remittances: BulkRemittance[] }) => {
    const paidIds = new Set<string>()
    const failed: string[] = []
    for (const i of list) {
      try {
        // The remittance goes out once per pay-to below, so the single-bill notice is off.
        await recordPayment(i.id, { paymentMethod: p.method, paymentDate: p.date, paymentReference: p.reference, notifyVendor: false })
        paidIds.add(i.id)
      } catch (err) {
        failed.push(`${i.vendor || 'Unknown'} ${i.invoiceNumber || ''}: ${err instanceof Error ? err.message : 'failed'}`.trim())
      }
    }
    setSelectedIds((prev) => new Set([...prev].filter((id) => !paidIds.has(id))))
    if (paidIds.size > 0) toast.success(`${paidIds.size} bill${paidIds.size === 1 ? '' : 's'} marked paid`)
    if (failed.length > 0) toast.error(`${failed.length} could not be marked paid: ${failed.slice(0, 3).join('; ')}`)
    for (const r of p.remittances) {
      const ids = r.ids.filter((id) => paidIds.has(id))
      if (ids.length === 0) continue
      try {
        await sendVendorRemittance(ids, r.to, r.payee)
        toast.success(`Remittance sent to ${r.to.join(', ')} for ${r.payee}`)
      } catch (err) {
        toast.error(`${r.payee}: paid, but the remittance e-mail was not sent: ${err instanceof Error ? err.message : 'failed'}`)
      }
    }
  }, [recordPayment])

  const handleReopen = useCallback(
    async (item: VendorPayable) => {
      if (
        window.confirm(
          'Reopen this payable?\n\n' +
            'This clears the recorded payment date and method in the linked maintenance invoice and returns the row to Need to pay.',
        ) === false
      ) {
        return
      }
      try {
        const updated = await reopenPayable(item.id)
        toast.success('Payable reopened')
        setDetailFull((prev) => (prev ? { ...prev, ...updated, emailBody: prev.emailBody } : updated))
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to reopen payable')
      }
    },
    [reopenPayable],
  )

  const handleDelete = useCallback(
    async (item: VendorPayable) => {
      if (canDelete === false) return
      const label = [item.vendor, item.invoiceNumber].filter(Boolean).join(' · ') || item.subject || 'this payable'
      if (
        window.confirm(
          `Delete queue row for ${label}?\n\n` +
            'The original email/invoice source and any payment record are retained; only this queue row is removed.',
        ) === false
      ) {
        return
      }
      try {
        await removePayable(item.id)
        toast.success('Queue row deleted')
        closeDetails()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to delete queue row')
      }
    },
    [canDelete, closeDetails, removePayable],
  )

  const centsOf = (item: VendorPayable) => item.amount ?? null
  /** A bill is a maintenance bill when its vendor's profile is tagged, or it came from the maintenance side. */
  const isMaintenanceBill = useCallback((i: VendorPayable): boolean =>
    i.source === 'MAINTENANCE' || findVendorProfile(vendorProfiles.profiles, i.vendor)?.isMaintenance === true, [vendorProfiles.profiles])
  /** Tag or untag a vendor as maintenance from a bill; makes the vendor's profile when it has none. */
  const setMaintenanceTag = useCallback(async (vendor: string, on: boolean) => {
    try {
      const existing = findVendorProfile(vendorProfiles.profiles, vendor)
      if (existing) await vendorProfiles.update(existing.id, { isMaintenance: on })
      else await vendorProfiles.create({ name: vendor, isMaintenance: on })
      toast.success(on ? `${vendor} is a maintenance vendor: its new invoices also go to Fleet > Invoices` : `${vendor} is no longer a maintenance vendor`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not change the vendor tag')
    }
  }, [vendorProfiles])
  /** The vendor as one name: its profile's when it has one, else as the bill spells it. */
  const vendorName = useCallback((i: VendorPayable): string => findVendorProfile(vendorProfiles.profiles, i.vendor)?.name ?? i.vendor ?? '', [vendorProfiles.profiles])
  /** Everyone a payment can be made out to: the vendor profiles and the pay-to names already in use. */
  const payees = useMemo(() => {
    const byKey = new Map<string, string>()
    for (const n of vendorProfiles.profiles.flatMap((p) => [p.name, ...(p.payableTo ? [p.payableTo] : [])])) if (!byKey.has(vendorKey(n))) byKey.set(vendorKey(n), n)
    return [...byKey.values()]
  }, [vendorProfiles.profiles])
  /** The remittance saved on a name's own profile. */
  const remitOf = useCallback((name: string) => {
    const p = findVendorProfile(vendorProfiles.profiles, name)
    return { email: p?.remitEmail ?? '', address: p?.remitAddress ?? '' }
  }, [vendorProfiles.profiles])
  const vendorPanelFor = (item: VendorPayable) => {
    const vendor = (item.vendor ?? '').trim()
    if (!vendor) return null
    const profile = findVendorProfile(vendorProfiles.profiles, vendor)
    const canonical = profile?.name ?? vendor
    // Spellings of this vendor on bills that can be renamed (an e-mailed bill; a maintenance bill is edited at its invoice).
    const renameable = items.filter((i) => i.source === 'EMAIL' && i.vendor && i.vendor.trim() !== canonical && sameVendor(canonical, i.vendor))
    const spellings = [...new Set(renameable.map((i) => i.vendor!.trim()))]
    return (
      <VendorQuickEdit
        key={`${item.id}:${profile?.id ?? ''}`}
        vendor={vendor}
        profile={profile}
        spellings={spellings}
        payees={payees}
        remitOf={remitOf}
        onSaveRemit={async (payee, remit) => {
          const existing = findVendorProfile(vendorProfiles.profiles, payee)
          if (existing) await vendorProfiles.update(existing.id, remit)
          else await vendorProfiles.create({ name: payee, ...remit })
        }}
        onOpenProfile={() => setProfileFor(canonical)}
        onSave={async (raw) => {
          // A pay-to that is already a profile (however spelled) is saved as that profile's name, so it never splits in two.
          const patch = { ...raw, payableTo: raw.payableTo ? (findVendorProfile(vendorProfiles.profiles, raw.payableTo)?.name ?? raw.payableTo) : null }
          if (profile) await vendorProfiles.update(profile.id, patch)
          else await vendorProfiles.create({ name: vendor, ...patch })
          // A new pay-to becomes a profile of its own, so it is in the list next time.
          if (patch.payableTo && !findVendorProfile(vendorProfiles.profiles, patch.payableTo)) await vendorProfiles.create({ name: patch.payableTo })
        }}
        onMerge={async () => {
          const aliases = [...new Set([...(profile?.aliases ?? []), ...spellings])]
          if (profile) await vendorProfiles.update(profile.id, { aliases })
          else await vendorProfiles.create({ name: vendor, aliases })
          for (const i of renameable) await updateDetails(i.id, { vendor: canonical })
          return renameable.length
        }}
      />
    )
  }
  const billCols = useMemo<Array<DenseColumn<VendorPayable>>>(() => [
    {
      key: 'vendor', header: 'Vendor', group: 'Bill', width: 200,
      text: (i) => `${vendorName(i) || (needsDetails(i) ? `Needs details · ${i.subject || ''}` : '—')}${duplicates.has(i.id) ? ` · Duplicate · same ${duplicates.get(i.id)!.reason}` : ''}`,
      sortValue: (i) => vendorName(i).toLowerCase() || null,
    },
    { key: 'invoice', header: 'Invoice #', group: 'Bill', text: (i) => i.invoiceNumber || '—' },
    {
      key: 'amount', header: 'Amount', group: 'Bill', align: 'right', extraPx: 70,
      text: (i) => formatAmount(i.amount),
      sortValue: centsOf, filter: 'number', numberUnit: '$', numberOf: (i) => (i.amount == null ? null : i.amount / 100),
    },
    { key: 'due', header: 'Due', group: 'Bill', extraPx: 90, text: (i) => dueText(i, today), sortValue: (i) => i.dueDate ?? null, filter: 'date', dateOf: (i) => i.dueDate ?? null },
    { key: 'source', header: 'Source', group: 'Bill', text: (i) => SOURCE_LABEL[i.source], filter: 'multi', extraPx: 30 },
    { key: 'payTo', header: 'Pay to', group: 'Bill', text: (i) => findVendorProfile(vendorProfiles.profiles, i.vendor)?.payableTo || '—' },
    { key: 'vendorPay', header: 'How vendor is paid', group: 'Bill', text: (i) => { const m = findVendorProfile(vendorProfiles.profiles, i.vendor)?.paymentMethod; return m ? VENDOR_PAY_METHOD_LABEL[m] : '—' }, filter: 'multi' },
    { key: 'paidFrom', header: 'Paid from', group: 'Bill', text: (i) => findVendorProfile(vendorProfiles.profiles, i.vendor)?.paidBy || '—', filter: 'multi' },
    { key: 'remitEmail', header: 'Remittance e-mail', group: 'Bill', text: (i) => remitEmailFor(i.vendor) || '—', filter: 'multi', extraPx: 40 },
    { key: 'maint', header: 'Maintenance vendor', group: 'Bill', text: (i) => (isMaintenanceBill(i) ? 'Maintenance' : '—'), filter: 'multi', extraPx: 40 },
    {
      key: 'received', header: 'Received', group: 'Bill', text: (i) => relativeReceived(i.receivedAt),
      sortValue: (i) => i.receivedAt, filter: 'date', dateOf: (i) => i.receivedAt,
    },
    { key: 'status', header: 'Status', group: 'Payment', text: (i) => STATUS_LABEL[i.status], filter: 'multi', extraPx: 30 },
    { key: 'method', header: 'Payment method', group: 'Payment', text: (i) => i.paymentMethod || '—', filter: 'multi' },
    {
      key: 'paidDate', header: 'Paid date', group: 'Payment', extraPx: 20,
      text: (i) => paidDateOf(i) ?? '—', sortValue: (i) => paidDateOf(i), filter: 'date', dateOf: (i) => paidDateOf(i),
    },
    {
      key: 'date', header: 'Recorded', group: 'Payment',
      text: (i) => `${i.paidAt ? formatReceivedAt(i.paidAt) : i.paymentDate || '—'}${i.confirmationSentAt ? ' ✉ confirmed' : ''}`,
      sortValue: (i) => i.paidAt ?? i.paymentDate ?? null, filter: 'date', dateOf: (i) => i.paidAt ?? i.paymentDate ?? null,
    },
    { key: 'actions', header: 'Actions', group: 'Payment', text: () => '', fixed: true, filter: false, sortable: false, width: 290 },
  ], [duplicates, today, isMaintenanceBill, vendorName, vendorProfiles.profiles, remitEmailFor])
  const billPrefs = useDenseGridPrefs({
    gridId: 'vendor-ap', email: user?.email, defaultColumns: billCols.map((c) => c.key), validKeys: billCols.map((c) => c.key), defaultSort: null,
    introduce: [{ key: 'payTo', after: 'source' }, { key: 'vendorPay', after: 'payTo' }, { key: 'paidFrom', after: 'vendorPay' }, { key: 'paidDate', after: 'method' }, { key: 'remitEmail', after: 'paidFrom' }],
  })
  const billGridCols = useMemo(
    () => billPrefs.columns.map((k) => billCols.find((c) => c.key === k)).filter((c): c is DenseColumn<VendorPayable> => c != null),
    [billCols, billPrefs.columns],
  )
  const billRows = useMemo(() => sortDenseRows(filterRows(filtered, billCols, billFilters), billCols, billPrefs.sort), [filtered, billCols, billFilters, billPrefs.sort])
  const shownBills = billRows.slice(0, pageSize)
  // Only unpaid bills can be marked paid; a selected bill that is already done (or just left the list) is left out.
  const selectedPayable = useMemo(() => items.filter((i) => selectedIds.has(i.id) && i.status === 'NEED_TO_PAY'), [items, selectedIds])

  const renderBillCell = (item: VendorPayable, key: string): React.ReactNode => {
    switch (key) {
      case 'vendorPay': case 'paidFrom': return <span>{billCols.find((c) => c.key === key)!.text(item)}</span>
      case 'payTo': return <span className={findVendorProfile(vendorProfiles.profiles, item.vendor)?.payableTo ? undefined : 'tms-muted'}>{findVendorProfile(vendorProfiles.profiles, item.vendor)?.payableTo || '—'}</span>
      case 'vendor':
        return (
          <span style={{ whiteSpace: 'nowrap' }}>
            {item.vendor ? (
              <span style={{ fontWeight: 600 }}>{vendorName(item)}</span>
            ) : needsDetails(item) ? (
              <span title={`${item.subject || '(no subject)'}${item.fromEmail ? ` · from ${item.fromEmail}` : ''}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span className="tms-muted" style={{ fontStyle: 'italic', maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.subject || '(no subject)'}</span>
                <TmsBadge tone="orange">Needs details</TmsBadge>
              </span>
            ) : (
              <span style={{ fontWeight: 600 }}>—</span>
            )}
            {item.vendor && isMaintenanceBill(item) ? (
              <span style={{ marginLeft: 6 }} title="Maintenance vendor: the full invoice is in Fleet > Invoices for Jason to allocate to a truck or trailer" data-testid="maintenance-pill">
                <TmsBadge tone="blue"><Wrench size={11} /> Maintenance</TmsBadge>
              </span>
            ) : null}
            {item.vendor && needsReview(item) ? (
              <span style={{ marginLeft: 6 }} title="Open the bill to find these on the invoice"><TmsBadge tone="orange">Missing {missingLabels(missingFields(item)).join(', ')}</TmsBadge></span>
            ) : null}
            {duplicates.has(item.id) ? (
              <span
                style={{ fontSize: 11, fontWeight: 600, marginLeft: 6, color: 'var(--tms-badge-red)' }}
                title={`Same ${duplicates.get(item.id)!.reason} as an earlier row. Delete this one.`}
              >
                Duplicate · same {duplicates.get(item.id)!.reason}
              </span>
            ) : null}
          </span>
        )
      case 'invoice': return <span className="tms-muted">{item.invoiceNumber || '—'}</span>
      case 'amount':
        return (
          <span style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
            {item.amount == null && item.extractedAt ? (
              <span className="tms-muted" style={{ fontSize: 11, marginRight: 6 }} title={item.extractionNote ?? undefined}>not on invoice</span>
            ) : null}
            {formatAmount(item.amount)}
          </span>
        )
      case 'due': return <DueCell item={item} today={today} />
      case 'source': return <SourceBadge source={item.source} />
      case 'maint': {
        const vendor = (item.vendor ?? '').trim()
        if (item.source === 'MAINTENANCE') return <TmsBadge tone="blue">Maintenance</TmsBadge>
        if (!vendor) return <span className="tms-muted">—</span>
        const on = isMaintenanceBill(item)
        return (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }} onClick={(e) => e.stopPropagation()}>
            <input
              type="checkbox"
              aria-label={`Maintenance vendor: ${vendor}`}
              checked={on}
              onChange={(e) => void setMaintenanceTag(vendor, e.target.checked)}
            />
            {on ? <TmsBadge tone="blue">Maintenance</TmsBadge> : <span className="tms-muted">Tag</span>}
          </label>
        )
      }
      case 'received': return <span className="tms-muted" title={formatReceivedAt(item.receivedAt)}>{relativeReceived(item.receivedAt)}</span>
      case 'status':
        return (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <StatusBadge status={item.status} />
            {pendingIds.has(item.id) && <Loader2 size={13} className="tms-muted" />}
          </span>
        )
      case 'method': return <span className="tms-muted">{item.paymentMethod || '—'}</span>
      case 'date':
        return (
          <span className="tms-muted" title={item.paidAt ? formatReceivedAt(item.paidAt) : undefined} style={{ whiteSpace: 'nowrap' }}>
            {item.paidAt ? formatReceivedAt(item.paidAt) : item.paymentDate || '—'}
            {item.confirmationSentAt ? <span style={{ fontSize: 11, marginLeft: 6 }}>✉ confirmed</span> : null}
          </span>
        )
      case 'actions':
        return (
          <RowActions item={item} pendingIds={allPending} canDelete={canDelete} onPay={openPayment} onReopen={handleReopen} onDelete={handleDelete} onReread={(row) => { void handleReread([row]) }} />
        )
      default: return null
    }
  }

  const vendorCols = useMemo<Array<DenseColumn<VendorGroup>>>(() => [
    { key: 'vendor', header: 'Vendor', text: (g) => g.vendor, width: 260 },
    { key: 'open', header: 'Open bills', text: (g) => String(g.openCount), align: 'right', sortValue: (g) => g.openCount, filter: 'number', numberOf: (g) => g.openCount },
    { key: 'owed', header: 'Owed', text: (g) => formatCents(g.owedCents), align: 'right', sortValue: (g) => g.owedCents, filter: 'number', numberUnit: '$', numberOf: (g) => g.owedCents / 100 },
    { key: 'overdue', header: 'Overdue', text: (g) => String(g.overdueCount), align: 'right', sortValue: (g) => g.overdueCount, filter: 'number', numberOf: (g) => g.overdueCount },
    { key: 'last', header: 'Last bill', text: (g) => relativeReceived(g.lastBillAt), sortValue: (g) => g.lastBillAt, filter: 'date', dateOf: (g) => g.lastBillAt },
    { key: 'payMethod', header: 'How paid', text: (g) => { const p = profileOf(g); return p?.paymentMethod ? VENDOR_PAY_METHOD_LABEL[p.paymentMethod] : '—' }, filter: 'multi' },
    { key: 'payableTo', header: 'Payable to', text: (g) => profileOf(g)?.payableTo || '—' },
    { key: 'paidBy', header: 'Paid from', text: (g) => profileOf(g)?.paidBy || '—' },
    { key: 'maintenance', header: 'Maintenance', text: (g) => (profileOf(g)?.isMaintenance ? 'Maintenance' : '—'), filter: 'multi' },
    { key: 'grokbot', header: 'Grokbot', text: (g) => (profileOf(g)?.grokbotAutoSend ? 'Auto-sending' : '—'), filter: 'multi' },
  ], [profileOf])
  const vendorPrefs = useDenseGridPrefs({
    gridId: 'vendor-ap-by-vendor', email: user?.email, defaultColumns: vendorCols.map((c) => c.key), validKeys: vendorCols.map((c) => c.key), defaultSort: null,
  })
  const vendorGridCols = useMemo(
    () => vendorPrefs.columns.map((k) => vendorCols.find((c) => c.key === k)).filter((c): c is DenseColumn<VendorGroup> => c != null),
    [vendorCols, vendorPrefs.columns],
  )
  const vendorRows = useMemo(() => sortDenseRows(filterRows(vendorGroups, vendorCols, vendorFilters), vendorCols, vendorPrefs.sort), [vendorGroups, vendorCols, vendorFilters, vendorPrefs.sort])
  const shownVendors = vendorRows.slice(0, pageSize)
  const renderVendorCell = (g: VendorGroup, key: string): React.ReactNode => {
    switch (key) {
      case 'vendor': return <strong>{g.vendor}</strong>
      case 'owed': return <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatCents(g.owedCents)}</span>
      case 'overdue': return g.overdueCount > 0
        ? <span style={{ color: 'var(--tms-badge-red)', fontWeight: 600 }}>{g.overdueCount}</span>
        : <span className="tms-muted">0</span>
      case 'last': return g.lastBillAt ? <span className="tms-muted" title={formatReceivedAt(g.lastBillAt)}>{relativeReceived(g.lastBillAt)}</span> : <span className="tms-muted">—</span>
      case 'maintenance': return profileOf(g)?.isMaintenance ? <TmsBadge tone="blue">Maintenance</TmsBadge> : <span className="tms-muted">—</span>
      case 'grokbot': return profileOf(g)?.grokbotAutoSend ? <TmsBadge tone="green">Auto-sending</TmsBadge> : <span className="tms-muted">—</span>
      default: return g && vendorCols.find((c) => c.key === key)?.text(g) ? <span>{vendorCols.find((c) => c.key === key)!.text(g)}</span> : null
    }
  }
  const setFilterIn = (set: React.Dispatch<React.SetStateAction<DenseFilters>>) => (key: string, next: DenseColumnFilter | null) => {
    setPageSize(PAGE_STEP)
    set((prev) => { const copy = { ...prev }; if (next) copy[key] = next; else delete copy[key]; return copy })
  }
  const byVendor = view === 'vendors'
  const activePrefs = byVendor ? vendorPrefs : billPrefs
  const filterCount = activeFilterCount(byVendor ? vendorFilters : billFilters) + (search.trim() ? 1 : 0) + (!byVendor && activeTab !== 'NEED_TO_PAY' ? 1 : 0)
  const shownCount = byVendor ? shownVendors.length : shownBills.length
  const totalCount = byVendor ? vendorRows.length : billRows.length

  const blankRows = useMemo(() => items.filter(needsDetails), [items])
  // Save & next: the next bill in view that still has blanks.
  const nextToReview = useMemo(() => (detailItem ? filtered.find((i) => i.id !== detailItem.id && needsReview(i)) ?? null : null), [filtered, detailItem])
  // One at a time: each reading is a model call that answers when it is done, and the page should say which row is being read.
  const handleReread = useCallback(async (targets: VendorPayable[]) => {
    let attempted = 0
    let failed = 0
    for (const target of targets) {
      setRereading((prev) => new Set(prev).add(target.id))
      try {
        await rereadVendorPayable(target.id)
      } catch (err) {
        failed += 1
        toast.error(err instanceof Error ? err.message : 'Could not read that invoice')
      } finally {
        setRereading((prev) => { const next = new Set(prev); next.delete(target.id); return next })
      }
      attempted += 1
    }
    await refresh()
    const read = attempted - failed
    if (read > 0) toast.success(`Read ${read} invoice${read === 1 ? '' : 's'} again`)
  }, [refresh])
  const allPending = new Set([...pendingIds, ...rereading])

  const refreshAll = () => { void (async () => { await refresh(); reloadDetails() })() }
  const queueError = error ? (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 8, color: 'var(--tms-badge-red)' }}>
      <AlertCircle size={14} />
      {error}
    </span>
  ) : null
  const banner = (
    <>
      <VendorSourceStrip
        totals={totals}
        view={view}
        onView={setView}
        statusTabs={byVendor ? null : (
          <TmsSegmentedTabs
            aria-label="Payable status"
            size="sm"
            tabs={TABS.map(({ key, label }) => ({ key, label, count: counts[key] }))}
            active={activeTab}
            onSelect={(key) => { setActiveTab(key as VendorTab); setPageSize(PAGE_STEP) }}
          />
        )}
      />
      <p className="tms-muted" style={{ fontSize: 12 }}>
        Email invoices to vendorpayments@bcatcorp.com. Maintenance invoices are linked from the Invoices page.
        {queueError}
      </p>
    </>
  )
  const emptyText = error
    ? 'Couldn’t load queue. Try refreshing.'
    : loading
      ? 'Loading vendor AP queue…'
      : byVendor ? 'No vendors match the current filters.' : 'No items match the current filters.'

  return (
    <>
      <div className="tms-dense-page">
        <div className="tms-dense-bar">
          <h1 className="tms-dense-title" style={{ margin: 0 }}><Receipt size={18} aria-hidden="true" /> Vendors</h1>
          <Search size={14} className="tms-muted" aria-hidden="true" />
          <TmsInput
            className="tms-dense-search"
            aria-label="Search"
            placeholder="Search vendor, invoice #, subject, or sender…"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPageSize(PAGE_STEP) }}
          />
          <ClearFiltersButton
            count={filterCount}
            onClear={() => { setSearch(''); if (!byVendor) setActiveTab('NEED_TO_PAY'); setBillFilters({}); setVendorFilters({}); setPageSize(PAGE_STEP) }}
          />
          <span className="tms-dense-spacer" />
          {!byVendor && blankRows.length > 0 && (
            <TmsButton
              size="sm"
              variant="secondary"
              disabled={rereading.size > 0}
              title="Read each blank invoice again and fill vendor, invoice #, amount and due date"
              onClick={() => { void handleReread(blankRows) }}
            >
              <RefreshCw size={13} /> Re-read {blankRows.length} blank
            </TmsButton>
          )}
          {byVendor && <TmsButton size="sm" variant="primary" data-testid="add-vendor" onClick={() => setProfileFor('')}>Add vendor</TmsButton>}
          <TmsButton size="sm" variant="secondary" onClick={refreshAll}>Refresh</TmsButton>
          {!byVendor && selectedPayable.length > 0 && (
            <div data-testid="bulk-bar" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <strong>{selectedPayable.length} selected</strong>
              <strong data-testid="bulk-total-bar" style={{ fontSize: 15 }}>Total {formatAmount(selectedPayable.reduce((n, i) => n + (i.amount ?? 0), 0))}</strong>
              <TmsButton size="sm" variant="primary" data-testid="bulk-pay" onClick={() => setBulkPayOpen(true)}>Mark paid · pay &amp; send remittance</TmsButton>
              <TmsButton size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>Clear</TmsButton>
            </div>
          )}
          {byVendor ? (
            <ColumnsButton sharedWithAll={vendorPrefs.layoutSharedWithAll} catalog={vendorCols} columns={vendorPrefs.columns} widths={vendorPrefs.widths} pinned={vendorPrefs.pinned} onApply={(next) => vendorPrefs.applyLayout({ ...next, replaceWidths: true })} />
          ) : (
            <ColumnsButton sharedWithAll={billPrefs.layoutSharedWithAll} catalog={billCols} columns={billPrefs.columns} widths={billPrefs.widths} pinned={billPrefs.pinned} onApply={(next) => billPrefs.applyLayout({ ...next, replaceWidths: true })} />
          )}
          <DensityToggle density={activePrefs.density} onChange={(d) => { billPrefs.setDensity(d); vendorPrefs.setDensity(d) }} />
        </div>
        <div style={{ padding: '4px 8px' }}>{banner}</div>
        <div className="tms-dense-body">
          {byVendor ? (
            <DenseGrid<VendorGroup>
              aria-label="Vendors"
              recentKey={`tms:vendor-ap-by-vendor:recent:${user?.email ?? 'anon'}`}
              resetKey={`${search}|${JSON.stringify(vendorFilters)}|${JSON.stringify(vendorPrefs.sort)}`}
              columns={vendorGridCols}
              rows={shownVendors}
              fitRows={vendorGroups}
              rowKey={(g) => g.key || 'unknown'}
              renderCell={renderVendorCell}
              density={vendorPrefs.density}
              userWidths={vendorPrefs.widths}
              stickyCount={Math.max(1, vendorPrefs.pinned.length)}
              sort={vendorPrefs.sort}
              onSort={(key) => vendorPrefs.setSort(nextSort(vendorPrefs.sort, key))}
              filters={vendorFilters}
              onFilterChange={setFilterIn(setVendorFilters)}
              onReorder={(from, to) => vendorPrefs.setColumns(reorderKeys(vendorPrefs.columns, from, to))}
              onResize={vendorPrefs.setWidth}
              onRowClick={(g) => { if (g.key !== '') setProfileFor(g.vendor) }}
              empty={emptyText}
            />
          ) : (
            <DenseGrid<VendorPayable>
              aria-label="Vendor bills"
              recentKey={`tms:vendor-ap:recent:${user?.email ?? 'anon'}`}
              resetKey={`${activeTab}|${search}|${JSON.stringify(billFilters)}|${JSON.stringify(billPrefs.sort)}`}
              columns={billGridCols}
              rows={shownBills}
              fitRows={filtered}
              rowKey={(item) => item.id}
              renderCell={renderBillCell}
              density={billPrefs.density}
              userWidths={billPrefs.widths}
              stickyCount={Math.max(1, billPrefs.pinned.length)}
              sort={billPrefs.sort}
              onSort={(key) => billPrefs.setSort(nextSort(billPrefs.sort, key))}
              filters={billFilters}
              onFilterChange={setFilterIn(setBillFilters)}
              onReorder={(from, to) => billPrefs.setColumns(reorderKeys(billPrefs.columns, from, to))}
              onResize={billPrefs.setWidth}
              selectable
              selectedIds={selectedIds}
              onToggle={(id) => setSelectedIds((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })}
              onToggleAll={() => setSelectedIds((prev) => (shownBills.every((b) => prev.has(b.id)) ? new Set() : new Set(shownBills.map((b) => b.id))))}
              onRowClick={openDetails}
              empty={emptyText}
            />
          )}
          <div className="tms-dense-bar" data-testid="vendor-count">
            <span className="tms-muted">Showing {shownCount} of {totalCount}</span>
            {totalCount > shownCount && (
              <TmsButton size="sm" variant="secondary" onClick={() => setPageSize((n) => n + PAGE_STEP)}>Show next {PAGE_STEP}</TmsButton>
            )}
          </div>
        </div>
      </div>

      {detailItem && (
        <DetailsDialog
          key={detailItem.id}
          item={detailItem}
          loading={detailLoading}
          error={detailError}
          pendingIds={pendingIds}
          canDelete={canDelete}
          canSeeInvoices={canSeeInvoices}
          onClose={closeDetails}
          onSave={handleSaveDetails}
          onPay={() => {
            setPaymentItem(detailItem)
          }}
          onReopen={() => handleReopen(detailItem)}
          onDelete={() => handleDelete(detailItem)}
          getAttachmentUrl={getAttachmentUrl}
          onSetAttachments={(list) => setAttachments(detailItem.id, list)}
          onReread={detailItem.source === 'EMAIL' && detailItem.status === 'NEED_TO_PAY' ? () => handleReread([detailItem]).then(() => reloadDetails()) : undefined}
          onSaveNext={nextToReview ? () => openDetails(nextToReview) : undefined}
          vendorPanel={vendorPanelFor(detailItem)}
        />
      )}

      {profileFor !== null && (
        <VendorProfileDialog
          key={profileFor}
          profile={profileFor ? findVendorProfile(vendorProfiles.profiles, profileFor) : null}
          vendorName={profileFor}
          payables={items}
          onClose={() => setProfileFor(null)}
          onSave={async (input) => {
            const existing = profileFor ? findVendorProfile(vendorProfiles.profiles, profileFor) : null
            if (existing) await vendorProfiles.update(existing.id, input)
            else await vendorProfiles.create(input)
          }}
          onOpenBills={(vendor) => { setProfileFor(null); setSearch(vendor); setView('bills'); setActiveTab('NEED_TO_PAY') }}
        />
      )}

      <BulkPaymentDialog items={selectedPayable} open={bulkPayOpen} onClose={() => setBulkPayOpen(false)} onPay={handleBulkPay} payeeOf={payeeOf} />
      <PaymentDialog
        key={paymentItem?.id}
        remitTo={paymentItem ? remitEmailFor(paymentItem.vendor) : undefined}
        item={paymentItem}
        open={paymentItem !== null}
        pendingIds={pendingIds}
        onClose={() => setPaymentItem(null)}
        onSubmit={handlePaymentSubmit}
      />
    </>
  )
}
