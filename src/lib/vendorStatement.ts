/**
 * Vendor statements and vendor matching (Ryne 2026-12-08).
 *
 * A statement e-mailed to vendorpayments@ lists several invoices; it must never become one lump-sum bill. Each invoice on it that
 * BCAT Ops does not already have becomes its own payable, and the ones it has are left alone. Pure: shared by the workflow agent and
 * the Vendors page.
 */

/** Lowercase letters and digits only: "Kriete Truck Centers, Inc." and "KRIETE TRUCK CENTERS INC" match. */
export function vendorKey(name: string | null | undefined): string {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/** An invoice number compared without punctuation or case ("INV-00123" = "inv00123"). */
export function invoiceKey(num: string | null | undefined): string {
  return String(num ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

const COMPANY_SUFFIX = /(incorporated|inc|llc|co|corp|corporation|company|ltd)$/

function baseKey(key: string): string {
  return key.replace(COMPANY_SUFFIX, '')
}

/** The same vendor, written differently: equal keys, or one is the other plus a company suffix or a branch name. */
export function sameVendor(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = baseKey(vendorKey(a))
  const y = baseKey(vendorKey(b))
  if (!x || !y) return false
  if (x === y) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  return short.length >= 5 && long.startsWith(short)
}

export interface StatementLine {
  invoiceNumber: string | null
  amountDollars: number | null
  invoiceDate: string | null
  dueDate: string | null
  description: string | null
}

export interface KnownInvoice { vendor?: string | null; invoiceNumber?: string | null }

export interface StatementPlan {
  /** Lines to add as their own payable, in statement order. */
  toAdd: StatementLine[]
  /** Invoice numbers BCAT Ops already has. */
  existing: string[]
  /** Lines with no readable invoice number: left for a person. */
  unreadable: StatementLine[]
}

/**
 * Splits a statement's lines into the ones to add and the ones already on file. An invoice is "on file" when any known row has
 * the same invoice number for the same vendor. The same number twice on one statement is added once.
 */
export function planStatement(vendor: string | null | undefined, lines: readonly StatementLine[], known: readonly KnownInvoice[]): StatementPlan {
  const have = new Set<string>()
  for (const k of known) {
    const key = invoiceKey(k.invoiceNumber)
    if (key && sameVendor(k.vendor, vendor)) have.add(key)
  }
  const plan: StatementPlan = { toAdd: [], existing: [], unreadable: [] }
  const listed = new Set<string>()
  for (const line of lines) {
    const key = invoiceKey(line.invoiceNumber)
    if (!key) { plan.unreadable.push(line); continue }
    if (listed.has(key)) continue
    listed.add(key)
    if (have.has(key)) { plan.existing.push(String(line.invoiceNumber).trim()); continue }
    plan.toAdd.push(line)
  }
  return plan
}

/** The profile for a vendor name, by name key or any alias; null when there is none. */
export function findVendorProfile<T extends { name: string; nameKey: string; aliases?: string[] | null; archivedAt?: string | null }>(
  profiles: readonly T[], vendor: string | null | undefined,
): T | null {
  const key = vendorKey(vendor)
  if (!key) return null
  const live = profiles.filter((p) => !p.archivedAt)
  return live.find((p) => p.nameKey === key || (p.aliases ?? []).some((a) => vendorKey(a) === key))
    ?? live.find((p) => sameVendor(p.name, vendor))
    ?? null
}

/** A one-line summary the statement row keeps: "Statement: 5 invoices added, 3 already in BCAT Ops". */
export function statementNote(plan: StatementPlan): string {
  const parts = [`${plan.toAdd.length} invoice${plan.toAdd.length === 1 ? '' : 's'} added`]
  if (plan.existing.length) parts.push(`${plan.existing.length} already in BCAT Ops`)
  if (plan.unreadable.length) parts.push(`${plan.unreadable.length} with no invoice number to check`)
  return `Statement: ${parts.join(', ')}`
}
