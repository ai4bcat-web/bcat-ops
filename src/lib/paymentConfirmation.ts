/**
 * The payment confirmation a vendor gets when the office records a payment.
 * Plain text, short, and only facts the vendor can match against their books.
 */
export interface PaymentConfirmationInput {
  vendor: string | null | undefined
  invoiceNumber: string | null | undefined
  amountCents: number | null | undefined
  paymentMethod: string
  paymentDate: string
  paymentReference: string | null | undefined
  payer: string
  /** Our account number with the vendor, when on file. */
  accountNumber?: string | null
}

export function paymentConfirmationEmail(i: PaymentConfirmationInput): { subject: string; text: string } {
  const amount = i.amountCents != null ? `$${(i.amountCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'the invoiced amount'
  const inv = i.invoiceNumber ? `invoice ${i.invoiceNumber}` : 'your invoice'
  const subject = `Payment sent: ${inv}${i.amountCents != null ? ` · ${amount}` : ''} · ${i.payer}`
  const lines = [
    `Hello${i.vendor ? ` ${i.vendor}` : ''},`,
    '',
    `${i.payer} has sent payment for ${inv}.`,
    '',
    ...(i.accountNumber ? [`Account #: ${i.accountNumber}`] : []),
    `Amount: ${amount}`,
    `Method: ${i.paymentMethod}`,
    `Date: ${i.paymentDate}`,
    ...(i.paymentReference ? [`Reference: ${i.paymentReference}`] : []),
    '',
    i.paymentMethod.toLowerCase() === 'check' ? 'Please allow mailing time for the check to arrive.' : 'Please allow 1 to 3 business days for the funds to post.',
    '',
    'Questions: reply to this email or write to vendorpayments@bcatcorp.com.',
    '',
    `${i.payer} Accounts Payable`,
  ]
  return { subject, text: lines.join('\n') }
}

export interface RemittanceLine { vendor: string | null | undefined; invoiceNumber: string | null | undefined; amountCents: number | null | undefined; accountNumber?: string | null }

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** One remittance e-mail for several bills paid together to one pay-to: each invoice, the total, how and when it was paid. */
export function remittanceEmail(i: { payee: string; lines: readonly RemittanceLine[]; paymentMethod: string; paymentDate: string; paymentReference: string | null | undefined; payer: string }): { subject: string; text: string } {
  const total = i.lines.reduce((n, l) => n + (l.amountCents ?? 0), 0)
  const subject = `Remittance: ${i.lines.length} invoice${i.lines.length === 1 ? '' : 's'} · ${usd(total)} · ${i.payer}`
  const rows = i.lines.map((l) => `  ${l.invoiceNumber ? `Invoice ${l.invoiceNumber}` : 'Invoice'}${l.vendor && l.vendor !== i.payee ? ` (${l.vendor})` : ''}${l.accountNumber ? ` · Account # ${l.accountNumber}` : ''}: ${l.amountCents != null ? usd(l.amountCents) : 'amount per invoice'}`)
  const lines = [
    `Hello ${i.payee},`,
    '',
    `${i.payer} has sent payment for the following invoice${i.lines.length === 1 ? '' : 's'}:`,
    '',
    ...rows,
    '',
    `Total: ${usd(total)}`,
    `Method: ${i.paymentMethod}`,
    `Date: ${i.paymentDate}`,
    ...(i.paymentReference ? [`Reference: ${i.paymentReference}`] : []),
    '',
    i.paymentMethod.toLowerCase() === 'check' ? 'Please allow mailing time for the check to arrive.' : 'Please allow 1 to 3 business days for the funds to post.',
    '',
    'Questions: reply to this email or write to vendorpayments@bcatcorp.com.',
    '',
    `${i.payer} Accounts Payable`,
  ]
  return { subject, text: lines.join('\n') }
}
