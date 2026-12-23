import { describe, expect, it } from 'vitest'
import { jsPDF } from 'jspdf'
import { debtBlockShown, drawDebtBlock } from './payPdfDebt'

const wk = (o: Partial<{ opening: number; charges: number; fromCheck: number; manual: number; closing: number }>) =>
  ({ periodStart: '2026-12-20', opening: 0, charges: 0, fromCheck: 0, manual: 0, closing: 0, ...o })

describe('settlement PDF debt block', () => {
  it('shows only when something is owed or moved', () => {
    expect(debtBlockShown(null)).toBe(false)
    expect(debtBlockShown(wk({}))).toBe(false)
    expect(debtBlockShown(wk({ opening: 500, closing: 500 }))).toBe(true)
    expect(debtBlockShown(wk({ opening: 500, fromCheck: 500 }))).toBe(true)
  })
  it('draws the balance and leaves y alone when there is no debt', () => {
    const doc = new jsPDF({ unit: 'pt', format: 'letter' })
    expect(drawDebtBlock(doc, wk({}), 400, 40, 612)).toBe(400)
    const y = drawDebtBlock(doc, wk({ opening: 3000, fromCheck: 500, closing: 2500 }), 400, 40, 612)
    expect(y).toBeGreaterThan(400)
    const text = doc.output() as string
    expect(text.length).toBeGreaterThan(0)
  })
})
