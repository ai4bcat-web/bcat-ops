import type { VendorPayable } from '@/types/vendorAp'

/** What a bill needs before it can be paid, in the order a person looks for it on the invoice. */
export const REQUIRED_BILL_FIELDS = [
  { key: 'vendor', label: 'vendor' },
  { key: 'invoiceNumber', label: 'invoice #' },
  { key: 'amount', label: 'amount' },
  { key: 'dueDate', label: 'due date' },
] as const

export type RequiredBillField = (typeof REQUIRED_BILL_FIELDS)[number]['key']

type Fields = { vendor?: string | null; invoiceNumber?: string | null; amount?: number | string | null; dueDate?: string | null }

/** The required fields still blank, as the words a person would say ("amount", "due date"). */
export function missingFields(f: Fields): RequiredBillField[] {
  const blank = (v: unknown) => v == null || (typeof v === 'string' && !v.trim())
  return REQUIRED_BILL_FIELDS.filter(({ key }) => blank(f[key])).map(({ key }) => key)
}

export function missingLabels(keys: readonly RequiredBillField[]): string[] {
  return keys.map((k) => REQUIRED_BILL_FIELDS.find((f) => f.key === k)!.label)
}

/** An unpaid e-mailed bill the reader left blanks on: it needs a person to find them. */
export function needsReview(item: VendorPayable): boolean {
  return item.source === 'EMAIL' && item.status === 'NEED_TO_PAY' && missingFields(item).length > 0
}
