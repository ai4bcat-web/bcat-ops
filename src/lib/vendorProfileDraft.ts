/** The vendor profile form: a saved profile as editable text, and the text back to what is saved (Ryne 2026-12-08). */
import type { VendorProfileInput } from '@/lib/apiClient'
import type { VendorPayMethod, VendorProfile } from '@/types/vendorAp'

export interface Draft {
  name: string
  aliases: string
  paymentMethod: VendorPayMethod | ''
  autopayAmount: string
  autopayDay: string
  paidBy: string
  payableTo: string
  payableToNote: string
  grokbotAutoSend: boolean
  isMaintenance: boolean
  contactEmail: string
  notes: string
}

export function draftOf(profile: VendorProfile | null, name: string): Draft {
  return {
    name: profile?.name ?? name,
    aliases: (profile?.aliases ?? []).join(', '),
    paymentMethod: profile?.paymentMethod ?? '',
    autopayAmount: profile?.autopayAmountCents != null ? (profile.autopayAmountCents / 100).toFixed(2) : '',
    autopayDay: profile?.autopayDay != null ? String(profile.autopayDay) : '',
    paidBy: profile?.paidBy ?? '',
    payableTo: profile?.payableTo ?? '',
    payableToNote: profile?.payableToNote ?? '',
    grokbotAutoSend: profile?.grokbotAutoSend === true,
    isMaintenance: profile?.isMaintenance === true,
    contactEmail: profile?.contactEmail ?? '',
    notes: profile?.notes ?? '',
  }
}

/** The input a draft saves. Throws a sentence a person can act on. */
export function inputFromDraft(d: Draft): VendorProfileInput {
  const name = d.name.trim()
  if (!name) throw new Error('Give the vendor a name')
  let autopayAmountCents: number | null = null
  let autopayDay: number | null = null
  if (d.paymentMethod === 'AUTOPAY_FIXED') {
    const dollars = Number(d.autopayAmount.replace(/[$,\s]/g, ''))
    if (!d.autopayAmount.trim() || !Number.isFinite(dollars) || dollars <= 0) throw new Error('Auto pay needs the fixed monthly amount')
    autopayAmountCents = Math.round(dollars * 100)
    if (d.autopayDay.trim()) {
      const day = Number(d.autopayDay)
      if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('The auto pay day is a day of the month, 1 to 31')
      autopayDay = day
    }
  }
  return {
    name,
    aliases: d.aliases.split(',').map((a) => a.trim()).filter(Boolean),
    paymentMethod: d.paymentMethod || null,
    autopayAmountCents,
    autopayDay,
    paidBy: d.paidBy.trim() || null,
    payableTo: d.payableTo.trim() || null,
    payableToNote: d.payableToNote.trim() || null,
    grokbotAutoSend: d.grokbotAutoSend,
    isMaintenance: d.isMaintenance,
    contactEmail: d.contactEmail.trim() || null,
    notes: d.notes.trim() || null,
  }
}

