import { describe, it, expect } from 'vitest'
import { draftOf, inputFromDraft } from './vendorProfileDraft'

describe('vendor profile draft', () => {
  it('starts a new profile from the vendor name', () => {
    expect(draftOf(null, 'Kriete Truck Centers')).toMatchObject({ name: 'Kriete Truck Centers', paymentMethod: '', isMaintenance: false, grokbotAutoSend: false })
  })

  it('needs a name, and a monthly amount for auto pay', () => {
    expect(() => inputFromDraft({ ...draftOf(null, ''), name: ' ' })).toThrow(/name/)
    expect(() => inputFromDraft({ ...draftOf(null, 'Acme'), paymentMethod: 'AUTOPAY_FIXED' })).toThrow(/monthly amount/)
    expect(() => inputFromDraft({ ...draftOf(null, 'Acme'), paymentMethod: 'AUTOPAY_FIXED', autopayAmount: '350', autopayDay: '40' })).toThrow(/1 to 31/)
  })

  it('turns the form into what is saved', () => {
    const input = inputFromDraft({
      ...draftOf(null, 'Kriete Truck Centers'), aliases: 'Kriete, Kriete Milwaukee ,', paymentMethod: 'AUTOPAY_FIXED', autopayAmount: '$1,250.50', autopayDay: '15',
      payableTo: ' Interstate Billing Service ', isMaintenance: true, grokbotAutoSend: true,
    })
    expect(input).toMatchObject({
      name: 'Kriete Truck Centers', aliases: ['Kriete', 'Kriete Milwaukee'], paymentMethod: 'AUTOPAY_FIXED', autopayAmountCents: 125050, autopayDay: 15,
      payableTo: 'Interstate Billing Service', isMaintenance: true, grokbotAutoSend: true, paidBy: null,
    })
  })

  it('drops the auto pay amount when the method is not auto pay', () => {
    const input = inputFromDraft({ ...draftOf(null, 'Acme'), paymentMethod: 'ACH', autopayAmount: '99', autopayDay: '3' })
    expect(input.autopayAmountCents).toBeNull()
    expect(input.autopayDay).toBeNull()
  })

  it('round-trips a saved profile', () => {
    const saved = { id: 'v1', name: 'Acme', nameKey: 'acme', aliases: ['Acme Inc'], paymentMethod: 'CREDIT_CARD' as const, paidBy: 'Amex 1005', createdAt: '', updatedAt: '' }
    expect(inputFromDraft(draftOf(saved, ''))).toMatchObject({ name: 'Acme', aliases: ['Acme Inc'], paymentMethod: 'CREDIT_CARD', paidBy: 'Amex 1005' })
  })
})
