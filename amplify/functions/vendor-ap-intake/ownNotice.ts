/**
 * The remittance and payment-sent e-mails WE send to vendors. They quote the vendorpayments@ address
 * ("Questions: ... vendorpayments@bcatcorp.com") and are copied or forwarded to it, so they came back in as
 * new bills (a $2,685 "BCAT Corp" bill, a "Remittance: 5 invoices" row). They are never bills.
 */
export function isOwnPaymentNotice(fromEmail: string | null, subject: string, body: string | null): boolean {
  const lead = /^(?:\s*(?:re|fwd?)\s*:)*\s*(?:remittance|payment sent)\s*:/i.test(subject)
  if (!lead) return false
  const ours = /@bcatcorp\.com/i.test(fromEmail ?? '')
  const text = /has sent payment for the following invoice|Accounts Payable\s*$|Please allow (?:mailing time|1 to 3 business days)/i.test(body ?? '')
  return ours || text
}
