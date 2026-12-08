/**
 * What happens to a vendor e-mail after the model has read it (Ryne 2026-12-08).
 *
 *  - A STATEMENT is never one bill. Each open invoice on it that BCAT Ops does not already have (a payable or a maintenance
 *    invoice with that number for that vendor) becomes its own payable; the ones it has are left alone. The statement row itself
 *    becomes a STATEMENT record that no queue counts.
 *  - An invoice (or a split-out statement invoice) from a vendor whose profile is tagged maintenance is also put in Fleet > Invoices
 *    as PENDING, so Jason can allocate it to a truck. It is linked both ways: the payable's `sourceInvoiceId` is the maintenance
 *    invoice (so paying it marks the maintenance invoice paid) and the maintenance invoice's `vendorPayableId` is the payable.
 *
 * Every write is a conditional put with a deterministic id, so a retried run never makes a second row or overwrites a person's edit.
 */
import { centsFromDollars } from '../../../../src/lib/workflows/apProposal'
import { findVendorProfile, planStatement, statementNote, type StatementLine } from '../../../../src/lib/vendorStatement'
import { listMaintenanceInvoiceRefs, listVendorPayableRefs, listVendorProfiles, putMaintenanceInvoice, putVendorPayable, updateVendorPayable } from '../store'
import type { Extraction } from './merge'

export interface PayableRow {
  id: string
  subject?: string | null
  fromEmail?: string | null
  vendor?: string | null
  invoiceNumber?: string | null
  amount?: number | null
  invoiceDate?: string | null
  dueDate?: string | null
  description?: string | null
  attachments?: unknown
  receivedAt?: string | null
  sourceMessageId?: string | null
  sourceInvoiceId?: string | null
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 40)

/** Is this vendor tagged maintenance on its profile? */
export async function isMaintenanceVendor(vendor: string | null | undefined): Promise<boolean> {
  if (!vendor) return false
  const profiles = (await listVendorProfiles()) as unknown as Array<{ name: string; nameKey: string; aliases?: string[] | null; archivedAt?: string | null; isMaintenance?: boolean | null }>
  return findVendorProfile(profiles, vendor)?.isMaintenance === true
}

/**
 * Puts a payable's invoice in Fleet > Invoices for review and links the two. Idempotent. Returns the maintenance invoice id, or null
 * when the vendor is not a maintenance vendor (or the invoice has nothing to allocate yet).
 */
export async function routeToMaintenance(payable: PayableRow, now: string): Promise<string | null> {
  if (payable.sourceInvoiceId) return payable.sourceInvoiceId
  // Paying the payable copies the maintenance invoice's amount back onto it, so a maintenance invoice never starts with a made-up amount.
  if (payable.amount == null || payable.amount <= 0) return null
  if (!(await isMaintenanceVendor(payable.vendor))) return null
  const id = `vp:${payable.id}`
  await putMaintenanceInvoice({
    id,
    equipmentId: 'unassigned',
    date: payable.invoiceDate ?? now.slice(0, 10),
    vendor: payable.vendor ?? null,
    description: payable.description ?? payable.subject ?? null,
    amount: payable.amount,
    invoiceNumber: payable.invoiceNumber ?? null,
    source: 'VENDOR_AP',
    status: 'PENDING',
    externalId: `vendorap:${payable.id}`,
    vendorPayableId: payable.id,
    createdAt: now,
    updatedAt: now,
  })
  await updateVendorPayable(payable.id, { sourceInvoiceId: id, updatedAt: now })
  return id
}

export interface StatementResult { added: string[]; existing: string[]; unreadable: number; note: string }

/** Splits a statement into one payable per invoice BCAT Ops does not already have, and turns the statement row into a record. */
export async function splitStatement(payable: PayableRow, extraction: Extraction, now: string): Promise<StatementResult> {
  const vendor = (extraction.vendor ?? payable.vendor ?? '').trim() || null
  const lines: StatementLine[] = (extraction.statementInvoices ?? []).map((l) => ({
    invoiceNumber: l.invoiceNumber, amountDollars: l.amountDollars, invoiceDate: l.invoiceDate, dueDate: l.dueDate, description: l.description,
  }))
  const known = [...(await listVendorPayableRefs()), ...(await listMaintenanceInvoiceRefs())]
    // The statement's own row is not "an invoice we have".
    .filter((r) => r.id !== payable.id)
    .map((r) => ({ vendor: (r.vendor as string | null) ?? null, invoiceNumber: (r.invoiceNumber as string | null) ?? null }))
  const plan = planStatement(vendor, lines, known)

  const added: string[] = []
  for (const line of plan.toAdd) {
    const id = `stmt:${payable.id}:${slug(String(line.invoiceNumber))}`
    const created = await putVendorPayable({
      id,
      status: 'NEED_TO_PAY',
      source: 'EMAIL',
      statementPayableId: payable.id,
      sourceMessageId: payable.sourceMessageId ?? null,
      subject: `${vendor ?? 'Vendor'} invoice ${String(line.invoiceNumber).trim()} (from statement)`,
      vendor,
      invoiceNumber: String(line.invoiceNumber).trim().slice(0, 100),
      amount: centsFromDollars(line.amountDollars),
      invoiceDate: line.invoiceDate ?? null,
      dueDate: line.dueDate ?? null,
      description: line.description ?? null,
      fromEmail: payable.fromEmail ?? null,
      attachments: payable.attachments ?? [],
      receivedAt: payable.receivedAt ?? now,
      extractedAt: now,
      extractionNote: `Added from the ${vendor ?? 'vendor'} statement`,
      createdAt: now,
      updatedAt: now,
    })
    if (created) added.push(String(line.invoiceNumber).trim())
    await routeToMaintenance({
      id, subject: null, fromEmail: payable.fromEmail ?? null, vendor, invoiceNumber: String(line.invoiceNumber).trim(),
      amount: centsFromDollars(line.amountDollars), invoiceDate: line.invoiceDate ?? null, description: line.description ?? null,
    }, now)
  }
  const note = statementNote(plan)
  await updateVendorPayable(payable.id, {
    status: 'STATEMENT',
    vendor: vendor ?? payable.vendor ?? null,
    extractedAt: now,
    extractionNote: note,
    updatedAt: now,
  })
  return { added, existing: plan.existing, unreadable: plan.unreadable.length, note }
}
