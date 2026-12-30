import type { jsPDF } from 'jspdf'
import type { DebtItem, DebtWeekDetail } from './ownerOperatorDebt'

const money = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n)

/** Show the block when something is owed or the week moved the balance; a driver who never owed anything gets nothing. */
export const debtBlockShown = (d: DebtWeekDetail | null | undefined): d is DebtWeekDetail =>
  !!d && (d.closing > 0.004 || d.opening > 0.004 || d.charges > 0 || d.fromCheck > 0 || d.manual > 0)

/**
 * "What you owe Ivan Cartage" box under a settlement's totals: owed going in, added, paid this week (off the check and
 * by hand), and what is still owed and carries into next week. Returns the new y.
 */
export function drawDebtBlock(doc: jsPDF, debt: DebtWeekDetail | null | undefined, y: number, M: number, W: number): number {
  if (!debtBlockShown(debt)) return y
  const pageH = doc.internal.pageSize.getHeight()
  const lines: [string, string][] = [['Owed at the start of the week', money(debt.opening)]]
  if (debt.charges > 0) lines.push(['Added this week', `+${money(debt.charges)}`])
  if (debt.fromCheck > 0) lines.push(['Paid from this check', `(${money(debt.fromCheck)})`])
  if (debt.manual > 0) lines.push(['Paid another way', `(${money(debt.manual)})`])
  // The debts behind the balance: what each is for, what is paid, and each payment with its date.
  const items: DebtItem[] = (debt.items ?? []).filter((i) => i.remaining > 0.004 || i.payments.some((p) => p.periodStart === debt.periodStart))
  const itemRows = items.reduce((n, i) => n + 1 + i.payments.length, 0)
  const itemsHeight = items.length ? 30 + itemRows * 13 : 0
  const height = 36 + lines.length * 15 + 24 + itemsHeight
  if (y + height > pageH - 40) { doc.addPage(); y = 50 }
  y += 14
  doc.setFillColor(254, 242, 242)
  doc.setDrawColor(252, 165, 165)
  doc.roundedRect(M, y, W - 2 * M, height - 10, 6, 6, 'FD')
  let ty = y + 20
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(10)
  doc.setTextColor(153, 27, 27)
  doc.text('OUTSTANDING BALANCE OWED TO IVAN CARTAGE', M + 14, ty)
  ty += 18
  doc.setFont('helvetica', 'normal')
  for (const [label, value] of lines) {
    doc.setFontSize(10)
    doc.setTextColor(55, 65, 81)
    doc.text(label, M + 14, ty)
    doc.text(value, W - M - 14, ty, { align: 'right' })
    ty += 15
  }
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(11)
  doc.setTextColor(153, 27, 27)
  doc.text('Still owed (carries to next week)', M + 14, ty + 4)
  doc.text(money(debt.closing), W - M - 14, ty + 4, { align: 'right' })
  if (items.length) {
    ty += 24
    doc.setFontSize(9)
    doc.setTextColor(107, 114, 128)
    doc.text('WHAT IT IS FOR', M + 14, ty)
    ty += 13
    for (const it of items) {
      doc.setFont('helvetica', 'bold')
      doc.setFontSize(9)
      doc.setTextColor(55, 65, 81)
      doc.text(`${it.reason} (${it.date})`.slice(0, 70), M + 14, ty)
      doc.text(`${money(it.amount)} · paid ${money(it.paid)} · ${it.remaining > 0.004 ? `${money(it.remaining)} left` : 'paid off'}`, W - M - 14, ty, { align: 'right' })
      ty += 13
      doc.setFont('helvetica', 'normal')
      doc.setTextColor(107, 114, 128)
      for (const p of it.payments) {
        doc.text(`${p.date}  ${p.source === 'CHECK' ? 'from settlement check' : 'paid directly'}`, M + 26, ty)
        doc.text(`(${money(p.amount)})`, W - M - 14, ty, { align: 'right' })
        ty += 13
      }
    }
  }
  return y + height
}
