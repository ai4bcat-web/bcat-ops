export type VendorPayableStatus = 'NEED_TO_PAY' | 'DONE' | 'STATEMENT'
export type VendorPayableSource = 'MAINTENANCE' | 'EMAIL'

export interface VendorApAttachment {
  key: string
  name: string
  contentType: string
  size: number
}

export interface VendorPayable {
  id: string
  /** Came in through quickpay@: pay as soon as possible. */
  payAsap?: boolean | null
  status: VendorPayableStatus
  source: VendorPayableSource
  /** The statement e-mail this row was split out of. */
  statementPayableId?: string | null
  sourceInvoiceId?: string | null
  sourceMessageId?: string | null
  subject: string
  vendor?: string | null
  invoiceNumber?: string | null
  amount?: number | null // cents; unknown for unreviewed email invoices
  invoiceDate?: string | null
  /** From the invoice: when payment is due. */
  dueDate?: string | null
  /** Where the payment confirmation goes; blank means the email's sender. */
  vendorEmail?: string | null
  confirmationSentAt?: string | null
  confirmationSentTo?: string | null
  extractedAt?: string | null
  extractionNote?: string | null
  description?: string | null
  fromEmail?: string | null
  emailBody?: string | null
  attachments: VendorApAttachment[]
  /** Step AG: the AP-inbox e-mail that filled this row. */
  apInboxItemId?: string | null
  apInboxSourceUrl?: string | null
  receivedAt: string
  paymentMethod?: string | null
  paymentDate?: string | null
  paymentReference?: string | null
  paidBy?: string | null
  paidAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface VendorPayableDetails {
  vendor?: string | null
  invoiceNumber?: string | null
  amount?: number | null
  invoiceDate?: string | null
  dueDate?: string | null
  vendorEmail?: string | null
  description?: string | null
}

export type VendorPaymentMethod = 'ACH' | 'Check' | 'Credit card' | 'Credit card (over the phone)' | 'Zelle' | 'Auto pay (fixed monthly)'
/** What Record payment offers: the same as a vendor's "How they get paid" (their labels), plus Check. */
export const VENDOR_PAYMENT_METHODS: VendorPaymentMethod[] = ['ACH', 'Check', 'Credit card', 'Credit card (over the phone)', 'Zelle', 'Auto pay (fixed monthly)']

export interface VendorPayment {
  paymentMethod: VendorPaymentMethod | string
  /** Defaults to today in Chicago when omitted; the server stamps paidAt with the exact time. */
  paymentDate?: string
  paymentReference?: string | null
  /** Email the vendor a confirmation (when an address is on file). Default true. */
  notifyVendor?: boolean
}

export type VendorPayMethod = 'ACH' | 'CREDIT_CARD' | 'CREDIT_CARD_PHONE' | 'ZELLE' | 'AUTOPAY_FIXED'
export const VENDOR_PAY_METHOD_LABEL: Record<VendorPayMethod, string> = {
  ACH: 'ACH',
  CREDIT_CARD: 'Credit card',
  CREDIT_CARD_PHONE: 'Credit card (over the phone)',
  ZELLE: 'Zelle',
  AUTOPAY_FIXED: 'Auto pay (fixed monthly)',
}

/** A vendor's profile: how it is paid, who pays it, who the money goes to (Ryne 2026-12-08). */
export interface VendorProfile {
  id: string
  name: string
  nameKey: string
  aliases?: string[] | null
  paymentMethod?: VendorPayMethod | null
  autopayAmountCents?: number | null
  autopayDay?: number | null
  paidBy?: string | null
  payableTo?: string | null
  payableToNote?: string | null
  grokbotAutoSend?: boolean | null
  isMaintenance?: boolean | null
  contactEmail?: string | null
  /** Where the payment notice goes when a bill paid to this name is paid (comma-separated addresses). */
  remitEmail?: string | null
  remitAddress?: string | null
  /** Our account number with this vendor; printed on the remittance and payment e-mails. */
  accountNumber?: string | null
  notes?: string | null
  archivedAt?: string | null
  createdAt: string
  updatedAt: string
}
