import { TmsScrollPage } from '@/features/tms/kit/TmsScrollPage'
import { useState, useRef, useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { ChevronLeft, ChevronRight, Plus, Upload, Trash2, Settings, Download, Pencil, FileText, Mail, Boxes, CalendarDays, GripVertical, DownloadCloud, PlusCircle, SkipForward } from 'lucide-react'
import { Avatar } from '@/components/ui/avatar'
import { useAuth } from '@/hooks/useAuth'
import { useBoxTruckPay, type BoxTruckPayRow, type BoxTruckTrip, type DriverPayCredit } from '@/hooks/useBoxTruckPay'
import { tripPayAmount, FACTORING_FEE_LABEL } from '@/lib/driverPay'
import { creditLineLabel } from '@/lib/payCredits'
import { approvalLabel, approvalStatusOf, initialApprovalStatus } from '@/lib/payCreditApproval'
import { persistDragOrder } from '@/lib/calendarOrder'
import { buildBoxTruckPayStatementPdf, boxTruckPdfFilename, pdfToBase64 } from '@/lib/payPdfBoxTruck'
import { sendDriverPayEmail, payCreditsDeployed } from '@/lib/apiClient'
import { getColor } from '@/lib/driverColors'
import { currentPeriodStart, shiftPeriod, periodEnd, periodLabelLong, periodStartOfISO } from '@/lib/biweekly'
import { PayYtdPanel } from '@/features/pay-ytd/PayYtdPanel'
import { periodsBetween, type PayLine } from '@/features/pay-ytd/payYtd'
import type { Driver } from '@/types'
import { TripModal, ImportModal, SettingsModal, CreditModal } from './BoxTruckPayForms'
import { DeductionModal, EmailModal } from '../driver-pay/DriverPayForms'
import { PayrollCadenceBanner } from '@/features/payroll/PayrollCadenceBanner'
import { PAY_EMAIL_CC } from '@/lib/payEmail'

const money = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)
const getInitials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((p) => p[0] ?? '').join('').toUpperCase() || '?'
const pct = (n: number) => `${Math.round(n * 100)}%`
const fmtShort = (iso: string) => (iso ? new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', timeZone: 'UTC' }) : '—')

const navBtn: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, borderRadius: 8, border: '1px solid var(--tms-border)', background: 'var(--tms-card)', color: 'var(--tms-text-2)', cursor: 'pointer' }
const TH: React.CSSProperties = { fontSize: 10, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', padding: '7px 8px', textAlign: 'right', whiteSpace: 'nowrap' }
const TD: React.CSSProperties = { fontSize: 12.5, color: 'var(--tms-text)', padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }

function statementCsv(row: BoxTruckPayRow, periodStart: string): string {
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`
  const L: string[] = []
  L.push(q(`${row.driver.name} — pay period ${periodLabelLong(periodStart)}`)); L.push('')
  L.push(['Source', 'Date', 'Aljex PRO #', 'PU / TMS #', 'Customer', 'Status', 'Gross Profit', 'Driver Amount'].map(q).join(','))
  for (const t of row.trips) {
    L.push([t.loadId ? 'calendar' : 'manual', t.date, t.aljexPro, t.proNumber, t.customer, t.status, t.grossProfit, tripPayAmount(t.grossProfit, row.setting)].map(q).join(','))
  }
  L.push(['', '', '', '', '', q('Gross'), q(row.statement.gross), q(row.statement.driverAmount)].join(','))
  L.push(''); L.push([q('Deductions'), q('Amount')].join(','))
  // Listed even at $0.00 where the fee applies (the statement decides).
  if (row.statement.factoringFeePct > 0) L.push([q(FACTORING_FEE_LABEL), q(row.statement.factoringFee)].join(','))
  for (const d of row.deductions) L.push([q(d.label), q(d.amount)].join(','))
  L.push([q('Total deductions'), q(row.statement.totalDeductions)].join(','))
  if (row.credits.length) {
    L.push(''); L.push([q('Credits'), q('Reason code'), q('Date'), q('Ref'), q('Amount')].join(','))
    for (const c of row.credits) L.push([q(creditLineLabel(c)), q(c.reasonCode), q(c.date), q(c.loadRef), q(c.amount)].join(','))
    L.push([q('Total credits'), '', '', '', q(row.statement.totalCredits)].join(','))
  }
  if (row.fixedDebits.length || row.debits.length) {
    L.push(''); L.push([q('Debits (after net)'), q('Reason code'), q('Date'), q('Ref'), q('Amount')].join(','))
    for (const d of row.fixedDebits) L.push([q(d.label), '', '', '', q(d.amount)].join(','))
    for (const c of row.debits) L.push([q(creditLineLabel(c)), q(c.reasonCode), q(c.date), q(c.loadRef), q(c.amount)].join(','))
    L.push([q('Total debits'), '', '', '', q(row.statement.totalDebits)].join(','))
  }
  L.push(''); L.push([q('CHECK AMOUNT'), q(row.statement.checkAmount)].join(','))
  return L.join('\n')
}
function download(name: string, text: string) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a'); a.href = url; a.download = name; a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function BoxTruckPayPage() {
  const [periodStart, setPeriodStart] = useState(currentPeriodStart)
  const pay = useBoxTruckPay(periodStart)
  const [params, setParams] = useSearchParams()
  const ytd = params.get('view') === 'ytd'
  const setView = (v: 'periods' | 'ytd') => { const p = new URLSearchParams(params); if (v === 'ytd') p.set('view', 'ytd'); else p.delete('view'); setParams(p, { replace: true }) }
  const viewTabs = (
    <nav aria-label="Box truck pay views" style={{ display: 'flex', gap: 8, marginTop: 8 }}>
      {([['periods', 'Pay periods'], ['ytd', 'Year to date']] as const).map(([v, label]) => {
        const on = (v === 'ytd') === ytd
        return <button key={v} type="button" aria-current={on ? 'page' : undefined} onClick={() => setView(v)}
          style={{ display: 'flex', alignItems: 'center', height: 32, padding: '0 14px', borderRadius: 8, cursor: 'pointer', fontFamily: 'inherit', border: `1px solid ${on ? 'var(--tms-primary)' : 'var(--tms-border)'}`, background: on ? 'var(--tms-primary-tint)' : 'var(--tms-card)', color: on ? 'var(--tms-primary)' : 'var(--tms-text-2)', fontSize: 13, fontWeight: 600 }}>{label}</button>
      })}
    </nav>
  )
  const { user, isOwner, isAdmin } = useAuth()
  // Only Ryne (owner) or an ADMIN can put money on a check outright; anyone else's credit
  // waits for approval and pings Ryne on Slack.
  const canApprove = isOwner || isAdmin

  const [tripModal, setTripModal] = useState<{ driverId: string } | null>(null)
  const [editTrip, setEditTrip]   = useState<BoxTruckTrip | null>(null)
  const [importDriver, setImport] = useState<string | null>(null)
  const [dedDriver, setDedDriver] = useState<string | null>(null)
  const [creditFor, setCreditFor] = useState<{ row: BoxTruckPayRow; credit?: DriverPayCredit; kind?: 'CREDIT' | 'DEBIT' } | null>(null)
  const [settingsFor, setSettings] = useState<Driver | null>(null)
  const [emailFor, setEmailFor]   = useState<BoxTruckPayRow | null>(null)
  const [selectedDriverId, setSelectedDriverId] = useState<string | null>(null)

  const isThisPeriod = periodStart === currentPeriodStart()
  const selectedRow = pay.rows.find((r) => r.driver.id === selectedDriverId) ?? pay.rows[0] ?? null

  const handleClearPeriod = async () => {
    if (pay.tripCount === 0) return
    if (!window.confirm(`Delete all ${pay.tripCount} shipment${pay.tripCount !== 1 ? 's' : ''} filed under ${periodLabelLong(periodStart)}?\n\nSettings, fuel and expenses are untouched. You can re-pull from the calendar afterward.`)) return
    try {
      const n = await pay.clearPeriod()
      toast.success(`Cleared ${n} shipment${n !== 1 ? 's' : ''} from ${periodLabelLong(periodStart)}`)
    } catch (e) {
      toast.error(`Couldn't clear the period: ${e instanceof Error ? e.message : 'unknown error'}`)
    }
  }

  const handlePull = async (driverId: string) => {
    try {
      const n = await pay.pullFromCalendar(driverId)
      toast.success(n ? `Pulled ${n} load${n !== 1 ? 's' : ''} from the calendar` : 'No new loads to pull for this period')
    } catch (e) {
      toast.error(`Couldn't pull from the calendar: ${e instanceof Error ? e.message : 'unknown error'}`)
    }
  }

  const handleDecideCredit = async (c: DriverPayCredit, action: 'APPROVE' | 'REJECT') => {
    let reason: string | null = null
    if (action === 'REJECT') {
      reason = window.prompt(`Reject the ${money(c.amount)} ${creditLineLabel(c)} credit? Add a reason for ${c.requestedBy ?? 'the requester'} (optional):`)
      if (reason === null) return
    }
    try {
      await pay.decideCredit(c.id, action, reason)
      toast.success(action === 'APPROVE' ? `Approved — ${money(c.amount)} is on the check` : 'Credit rejected')
    } catch (e) { toast.error(`Couldn't ${action.toLowerCase()} the credit: ${e instanceof Error ? e.message : 'unknown error'}`) }
  }

  const handleRemoveCredit = async (c: DriverPayCredit) => {
    const noun = c.kind === 'DEBIT' ? 'debit' : 'credit'
    if (!window.confirm(`Remove the ${money(c.amount)} ${creditLineLabel(c)} ${noun} from this check?`)) return
    try { await pay.removeCredit(c.id); toast.success(noun === 'debit' ? 'Debit removed' : 'Credit removed') }
    catch (e) { toast.error(`Couldn't remove the ${noun}: ${e instanceof Error ? e.message : 'unknown error'}`) }
  }

  const handlePushTrip = async (t: BoxTruckTrip) => {
    const target = shiftPeriod(t.periodStart, 1)
    const what = t.aljexPro || t.proNumber || 'this shipment'
    if (!window.confirm(`Move ${what} to the next pay period (${periodLabelLong(target)})?\n\nIt comes off this check and lands at the bottom of the next one.`)) return
    try {
      await pay.pushTripToNextPeriod(t.id)
      toast.success(`Moved ${what} to ${periodLabelLong(target)}`)
    } catch (e) {
      toast.error(`Couldn't move the shipment: ${e instanceof Error ? e.message : 'unknown error'}`)
    }
  }

  const handlePdf = async (row: BoxTruckPayRow) => {
    try { (await buildBoxTruckPayStatementPdf(row, periodStart)).save(boxTruckPdfFilename(row, periodStart)) }
    catch (e) { toast.error(`Couldn't build PDF: ${e instanceof Error ? e.message : 'unknown error'}`) }
  }
  const preparePdf = async (row: BoxTruckPayRow) => {
    const doc = await buildBoxTruckPayStatementPdf(row, periodStart)
    return { base64: pdfToBase64(doc), blobUrl: doc.output('bloburl').toString() }
  }
  const handleSendEmail = async (row: BoxTruckPayRow, fields: { to: string; cc: string; subject: string; bodyText: string; pdfBase64: string }) => {
    const res = await sendDriverPayEmail({
      to: fields.to, cc: fields.cc || undefined, subject: fields.subject || undefined, bodyText: fields.bodyText || undefined,
      driverName: row.driver.name, periodLabel: periodLabelLong(periodStart), filename: boxTruckPdfFilename(row, periodStart), pdfBase64: fields.pdfBase64,
    })
    if (!res.sent) throw new Error(res.error || 'The email service rejected the message')
    toast.success(`Sent to ${fields.to}${fields.cc ? ` (cc ${fields.cc})` : ''}`)
    setEmailFor(null)
  }

  if (ytd) {
    const year = new Date().getFullYear()
    const jan1 = `${year}-01-01`
    let first = periodStartOfISO(jan1)
    if (first < jan1) first = shiftPeriod(first, 1)
    const periods = periodsBetween(first, currentPeriodStart(), (s) => shiftPeriod(s, 1))
    const linesFor = (p: string): PayLine[] => pay.rowsFor(p).map((r) => ({ driverId: r.driver.id, name: r.driver.name, statement: r.statement }))
    return (
      <PayYtdPanel
        title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Boxes size={20} /> Driver Pay — Box Trucks</span>}
        subtitle={<>Year to date · gross, deductions and net pay by driver, pay period over pay period{viewTabs}</>}
        periods={periods} periodLabel={periodLabelLong} linesFor={linesFor} loading={pay.loading} periodNoun="Period"
      />
    )
  }

  return (
    <TmsScrollPage
      stickyHead
      title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Boxes size={20} /> Driver Pay — Box Trucks</span>}
      subtitle={<>Biweekly (Wed→Tue) — pull each driver's delivered loads from the calendar, then edit/reorder · % of net after expenses{viewTabs}</>}
      actions={pay.tripCount > 0 ? (
        <button onClick={handleClearPeriod} title="Delete all shipments for this period"
          style={{ display: 'flex', alignItems: 'center', gap: 6, height: 32, padding: '0 12px', borderRadius: 8, border: '1px solid var(--tms-badge-red)', background: 'var(--tms-card)', color: 'var(--tms-badge-red)', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>
          <Trash2 size={15} /> Clear period ({pay.tripCount})
        </button>
      ) : undefined}
      toolbar={
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button style={navBtn} onClick={() => setPeriodStart((p) => shiftPeriod(p, -1))} aria-label="Previous period"><ChevronLeft size={16} /></button>
            <button onClick={() => setPeriodStart(currentPeriodStart())} style={{ height: 32, padding: '0 14px', borderRadius: 8, border: '1px solid var(--tms-border)', background: isThisPeriod ? 'var(--tms-bg)' : 'var(--tms-card)', color: 'var(--tms-text-2)', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>This period</button>
            <button style={{ ...navBtn, opacity: isThisPeriod ? 0.4 : 1 }} onClick={() => !isThisPeriod && setPeriodStart((p) => shiftPeriod(p, 1))} disabled={isThisPeriod} aria-label="Next period"><ChevronRight size={16} /></button>
          </div>
          <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--tms-text)' }}>{periodLabelLong(periodStart)}</span>
        </div>
      }
    >

      <div className="tms-pay-page" style={{ padding: '20px 32px 40px', maxWidth: 1100, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
        <PayrollCadenceBanner />
        {pay.loading && pay.rows.length === 0 && <div style={{ color: 'var(--tms-muted)', fontSize: 14, padding: 40, textAlign: 'center' }}>Loading…</div>}
        {pay.error && <div style={{ color: 'var(--tms-badge-red)', fontSize: 13, padding: 12, border: '1px solid var(--tms-badge-red)', borderRadius: 8, background: 'var(--tms-badge-red-tint)' }}>{pay.error}</div>}

        {!pay.loading && pay.rows.length === 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: '60px 0', color: 'var(--tms-muted)' }}>
            <Boxes size={36} style={{ opacity: 0.2 }} />
            <p style={{ fontSize: 14, fontWeight: 500 }}>No box-truck drivers set up for pay yet.</p>
            <p style={{ fontSize: 12.5 }}>Configure a driver below (e.g. Zak) to start tracking biweekly pay.</p>
          </div>
        )}

        {pay.rows.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {pay.rows.map((r) => {
              const active = selectedRow?.driver.id === r.driver.id
              const color = getColor(r.driver.colorKey)
              return (
                <button key={r.driver.id} onClick={() => setSelectedDriverId(r.driver.id)} title={r.driver.name}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px', borderRadius: 10, border: `1px solid ${active ? 'var(--tms-primary)' : 'var(--tms-border)'}`, background: active ? 'var(--tms-primary-tint)' : 'var(--tms-card)', cursor: 'pointer', fontFamily: 'inherit', boxShadow: active ? 'var(--tms-shadow)' : 'none' }}>
                  <Avatar src={r.driver.photoUrl} initials={getInitials(r.driver.name)} size="xs" style={{ background: color.avatarBg, color: 'var(--tms-on-primary)' }} />
                  <span style={{ fontSize: 13, fontWeight: active ? 700 : 600, color: 'var(--tms-text)' }}>{r.driver.name}</span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: r.statement.checkAmount >= 0 ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums' }}>{money(r.statement.checkAmount)}</span>
                </button>
              )
            })}
          </div>
        )}

        {selectedRow && (
          <StatementCard
            key={selectedRow.driver.id}
            row={selectedRow}
            onPull={() => handlePull(selectedRow.driver.id)}
            onAddTrip={() => setTripModal({ driverId: selectedRow.driver.id })}
            onImport={() => setImport(selectedRow.driver.id)}
            onAddDeduction={() => setDedDriver(selectedRow.driver.id)}
            onAddCredit={() => setCreditFor({ row: selectedRow })}
            onAddDebit={() => setCreditFor({ row: selectedRow, kind: 'DEBIT' })}
            onEditCredit={(c) => setCreditFor({ row: selectedRow, credit: c })}
            onRemoveCredit={handleRemoveCredit}
            canApprove={canApprove}
            onDecideCredit={handleDecideCredit}
            onSettings={() => setSettings(selectedRow.driver)}
            onEditTrip={setEditTrip}
            onRemoveTrip={pay.removeTrip}
            onPushTrip={handlePushTrip}
            onRemoveDeduction={pay.removeDeduction}
            onWaiveDeduction={async (label, amount) => {
              if (!window.confirm(`Waive ${label} (${money(amount)}) for this period only?\n\nAdds an offsetting refund line; every other period keeps the charge.`)) return
              try { await pay.addDeduction({ driverId: selectedRow.driver.id, periodStart, label: `Waived — ${label}`, amount: -amount, date: null }); toast.success(`${label} waived for this period`) }
              catch (e) { toast.error(`Couldn't waive: ${e instanceof Error ? e.message : 'unknown error'}`) }
            }}
            onUpdateTrip={(id, patch) => { void pay.updateTrip(id, patch) }}
            onExport={() => download(`pay-${selectedRow.driver.name.replace(/\s+/g, '-')}-${periodStart}.csv`, statementCsv(selectedRow, periodStart))}
            onPdf={() => handlePdf(selectedRow)}
            onEmail={() => setEmailFor(selectedRow)}
          />
        )}

        {pay.unconfigured.length > 0 && (
          <div style={{ borderRadius: 12, border: '1px dashed var(--tms-border)', padding: '14px 16px', background: 'var(--tms-card)' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 10 }}>Set up a box-truck driver</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {pay.unconfigured.map((d) => (
                <button key={d.id} onClick={() => setSettings(d)}
                  style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '6px 12px', borderRadius: 999, border: '1px solid var(--tms-border)', background: 'var(--tms-bg)', cursor: 'pointer', fontSize: 12.5, color: 'var(--tms-text)', fontFamily: 'inherit' }}>
                  <Avatar initials={getInitials(d.name)} size="xs" style={{ background: getColor(d.colorKey).avatarBg, color: 'var(--tms-on-primary)' }} />
                  {d.name} <Plus size={13} style={{ color: 'var(--tms-primary)' }} />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {tripModal && <TripModal driverId={tripModal.driverId} periodStart={periodStart} onSave={async (input) => { await pay.addTrip(input); setTripModal(null) }} onClose={() => setTripModal(null)} />}
      {editTrip && <TripModal driverId={editTrip.driverId} periodStart={editTrip.periodStart} initial={editTrip} onSave={async (input) => { await pay.updateTrip(editTrip.id, input); setEditTrip(null) }} onClose={() => setEditTrip(null)} />}
      {importDriver && <ImportModal driverId={importDriver} periodStart={periodStart} onImport={async (rows) => { for (const r of rows) await pay.addTrip(r); setImport(null) }} onClose={() => setImport(null)} />}
      {dedDriver && <DeductionModal driverId={dedDriver} periodStart={periodStart} onSave={async (input) => { await pay.addDeduction(input); setDedDriver(null) }} onClose={() => setDedDriver(null)} />}
      {creditFor && (
        <CreditModal
          driverId={creditFor.row.driver.id}
          driverName={creditFor.row.driver.name}
          periodStart={periodStart}
          periodLabel={periodLabelLong(periodStart)}
          initial={creditFor.credit}
          kind={creditFor.credit?.kind === 'DEBIT' ? 'DEBIT' : (creditFor.kind ?? 'CREDIT')}
          createdBy={user?.email ?? null}
          onSave={async (input) => {
            const noun = input.kind === 'DEBIT' ? 'debit' : 'credit'
            // A credit from anyone but Ryne/an ADMIN waits for approval — including an
            // edit to one that was already approved, since the amount may have changed.
            const status = initialApprovalStatus({ kind: input.kind, canApprove })
            const gated = status === 'PENDING'
              ? { approvalStatus: 'PENDING' as const, requestedBy: user?.email ?? null, requestedAt: new Date().toISOString(), approvedBy: null, approvedAt: null, rejectionReason: null }
              : { approvalStatus: 'APPROVED' as const }
            const pending = status === 'PENDING'
            if (creditFor.credit) {
              await pay.updateCredit(creditFor.credit.id, { ...input, ...gated })
              toast.success(pending ? 'Credit updated — sent to Ryne for approval' : `${noun === 'debit' ? 'Debit' : 'Credit'} updated`)
            } else {
              await pay.addCredit({ ...input, ...gated })
              toast.success(pending
                ? `${money(input.amount)} credit for ${creditFor.row.driver.name} sent to Ryne for approval`
                : `Added ${money(input.amount)} ${noun} to ${creditFor.row.driver.name}'s check`)
            }
            setCreditFor(null)
          }}
          onClose={() => setCreditFor(null)}
        />
      )}
      {settingsFor && <SettingsModal driver={settingsFor} existing={pay.rows.find((r) => r.driver.id === settingsFor.id)?.setting} onSave={async (patch, expectedUpdatedAt) => { await pay.saveSetting(settingsFor.id, patch, expectedUpdatedAt); setSettings(null) }} onClose={() => setSettings(null)} />}
      {emailFor && (() => {
        const r = emailFor
        const firstName = r.driver.name.trim().split(/\s+/)[0] || 'there'
        return (
          <EmailModal driverName={r.driver.name} defaultTo={r.setting.email || r.driver.email || ''} defaultCc={PAY_EMAIL_CC}
            defaultSubject={`Settlement — ${periodLabelLong(periodStart)}`}
            defaultBody={`Hi ${firstName},\n\nPlease find your settlement for ${fmtShort(periodStart)} through ${fmtShort(periodEnd(periodStart))} attached.\n\n— Ivan Cartage`}
            filename={boxTruckPdfFilename(r, periodStart)} preparePdf={() => preparePdf(r)} onSend={(fields) => handleSendEmail(r, fields)} onClose={() => setEmailFor(null)} />
        )
      })()}
    </TmsScrollPage>
  )
}

// ── One driver's biweekly statement ─────────────────────────────────────────
function StatementCard({ row, onPull, onAddTrip, onImport, onAddDeduction, onAddCredit, onAddDebit, onEditCredit, onRemoveCredit, canApprove, onDecideCredit, onSettings, onEditTrip, onRemoveTrip, onPushTrip, onRemoveDeduction, onWaiveDeduction, onExport, onPdf, onEmail, onUpdateTrip }: {
  row: BoxTruckPayRow
  onPull: () => void; onAddTrip: () => void; onImport: () => void; onAddDeduction: () => void; onSettings: () => void
  onAddCredit: () => void; onAddDebit: () => void; onEditCredit: (c: DriverPayCredit) => void; onRemoveCredit: (c: DriverPayCredit) => void
  canApprove: boolean; onDecideCredit: (c: DriverPayCredit, action: 'APPROVE' | 'REJECT') => void
  onEditTrip: (t: BoxTruckTrip) => void
  onRemoveTrip: (id: string) => void; onPushTrip: (t: BoxTruckTrip) => void
  onRemoveDeduction: (id: string) => void; onWaiveDeduction: (label: string, amount: number) => void; onExport: () => void
  onPdf: () => void; onEmail: () => void
  onUpdateTrip: (id: string, patch: { sortOrder: number }) => void
}) {
  const { driver, setting, statement, oneOffs } = row
  const { trips: rowTrips } = row
  const pendingCredits = row.pendingCredits ?? []   // rows built before the approval gate carry none
  const dragId = useRef<string | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOrder, setDragOrder] = useState<string[] | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  const trips = useMemo(() => {
    if (!dragOrder) return rowTrips
    const byId = new Map(rowTrips.map((t) => [t.id, t]))
    return dragOrder.map((id) => byId.get(id)).filter(Boolean) as typeof rowTrips
  }, [rowTrips, dragOrder])

  const onTripDragStart = (id: string) => {
    dragId.current = id
    setDraggingId(id)
    setDragOrder(rowTrips.map((t) => t.id))
  }
  const onTripDragEnter = (targetId: string) => {
    const d = dragId.current
    if (!d || d === targetId) return
    setOverId(targetId)
    setDragOrder((prev) => {
      const ids = prev ?? rowTrips.map((t) => t.id)
      const from = ids.indexOf(d), to = ids.indexOf(targetId)
      if (from < 0 || to < 0 || from === to) return ids
      const next = [...ids]; next.splice(from, 1); next.splice(to, 0, d); return next
    })
  }
  const onTripDragEnd = () => {
    if (dragOrder) persistDragOrder(dragOrder, (id) => rowTrips.find((t) => t.id === id)?.sortOrder, onUpdateTrip)
    dragId.current = null
    setDraggingId(null)
    setOverId(null)
    setDragOrder(null)
  }

  const color = getColor(driver.colorKey)
  const modeLabel = setting.expensesBeforePercent ? `${pct(setting.payPercent)} of net (after expenses)` : `${pct(setting.payPercent)} of gross − expenses`
  const iconBtn = (onClick: () => void, Icon: typeof Plus, lbl: string) => (
    <button onClick={onClick} title={lbl} aria-label={lbl} style={{ display: 'flex', alignItems: 'center', gap: 5, height: 30, padding: '0 10px', borderRadius: 8, border: '1px solid var(--tms-border)', background: 'var(--tms-card)', color: 'var(--tms-text-2)', cursor: 'pointer', fontSize: 12, fontWeight: 600, fontFamily: 'inherit' }}><Icon size={13} /> {lbl}</button>
  )

  return (
    <div style={{ borderRadius: 12, border: '1px solid var(--tms-border)', overflow: 'hidden', boxShadow: 'var(--tms-shadow)', background: 'var(--tms-card)' }}>
      <div className="tms-pay-stmt-head" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '14px 16px', borderBottom: '1px solid var(--tms-border)' }}>
        <Avatar src={driver.photoUrl} initials={getInitials(driver.name)} size="lg" style={{ background: color.avatarBg, color: 'var(--tms-on-primary)' }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--tms-text)' }}>{driver.name}</div>
          <div style={{ fontSize: 12, color: 'var(--tms-muted)', marginTop: 1 }}>{modeLabel}{setting.email ? ` · ${setting.email}` : ''}</div>
        </div>
        <div className="tms-pay-stmt-figure" style={{ textAlign: 'right' }}>
          <div style={{ fontSize: 10.5, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Check amount</div>
          <div style={{ fontSize: 22, fontWeight: 700, color: statement.checkAmount >= 0 ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums' }}>{money(statement.checkAmount)}</div>
        </div>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, padding: '10px 16px', borderBottom: '1px solid var(--tms-border)', background: 'var(--tms-bg)' }}>
        <button onClick={onPull} title="Pull this driver's delivered loads for the period"
          style={{ display: 'flex', alignItems: 'center', gap: 5, height: 30, padding: '0 12px', borderRadius: 8, border: 'none', background: 'var(--tms-primary)', color: 'var(--tms-on-primary)', cursor: 'pointer', fontSize: 12, fontWeight: 600, fontFamily: 'inherit' }}>
          <DownloadCloud size={14} /> Pull from calendar{row.unpulledLoadCount ? ` (${row.unpulledLoadCount})` : ''}
        </button>
        {iconBtn(onAddTrip, Plus, 'Add shipment')}
        {iconBtn(onImport, Upload, 'Import')}
        {iconBtn(onAddDeduction, Plus, 'Add expense')}
        <button onClick={onAddCredit} title="Add extra pay to this check (detention, bonus, reimbursement…)"
          style={{ display: 'flex', alignItems: 'center', gap: 5, height: 30, padding: '0 10px', borderRadius: 8, border: '1px solid var(--tms-badge-green)', background: 'var(--tms-card)', color: 'var(--tms-badge-green)', cursor: 'pointer', fontSize: 12, fontWeight: 600, fontFamily: 'inherit' }}>
          <PlusCircle size={13} /> Add credit
        </button>
        <button onClick={onAddDebit} title="Take money off this check after the net (cash advance, damage, escrow…)"
          style={{ display: 'flex', alignItems: 'center', gap: 5, height: 30, padding: '0 10px', borderRadius: 8, border: '1px solid var(--tms-badge-red)', background: 'var(--tms-card)', color: 'var(--tms-badge-red)', cursor: 'pointer', fontSize: 12, fontWeight: 600, fontFamily: 'inherit' }}>
          <PlusCircle size={13} /> Add debit
        </button>
        {iconBtn(onExport, Download, 'CSV')}
        {iconBtn(onPdf, FileText, 'PDF')}
        {iconBtn(onEmail, Mail, 'Email')}
        <div style={{ flex: 1 }} />
        {iconBtn(onSettings, Settings, 'Settings')}
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr style={{ borderBottom: '1px solid var(--tms-border)' }}>
            <th style={{ ...TH, textAlign: 'left' }}>Date</th>
            <th style={{ ...TH, textAlign: 'left' }}>Aljex PRO #</th>
            <th style={{ ...TH, textAlign: 'left' }}>PU / TMS #</th>
            <th style={{ ...TH, textAlign: 'left' }}>Customer</th>
            <th style={{ ...TH, textAlign: 'left' }}>Status</th>
            <th style={TH}>Gross Profit</th>
            <th style={TH}>Amount</th>
            <th style={{ ...TH, width: 84 }}></th>
          </tr></thead>
          <tbody>
            {trips.length === 0 && <tr><td colSpan={8} style={{ ...TD, textAlign: 'center', color: 'var(--tms-muted)', padding: 18 }}>No shipments yet. Click <b>Pull from calendar</b> to load what {driver.name} delivered this period, or add one manually.</td></tr>}
            {trips.map((t) => {
              const fromCal = !!t.loadId
              return (
                <tr key={t.id} onDragEnter={() => onTripDragEnter(t.id)} onDragOver={(e) => e.preventDefault()}
                  style={{ borderBottom: '1px solid var(--tms-border)', background: overId === t.id ? 'var(--tms-primary-tint)' : undefined, opacity: draggingId === t.id && dragOrder ? 0.5 : 1 }}>
                  <td onClick={() => onEditTrip(t)} style={{ ...TD, textAlign: 'left', cursor: 'pointer' }}>
                    {fromCal && <CalendarDays size={11} style={{ color: 'var(--tms-primary)', verticalAlign: '-1px', marginRight: 4 }} aria-label="From calendar" />}
                    {fmtShort(t.date ?? '')}
                  </td>
                  <td onClick={() => onEditTrip(t)} style={{ ...TD, textAlign: 'left', fontFamily: 'var(--font-mono, monospace)', fontWeight: 600, cursor: 'pointer' }}>{t.aljexPro || '—'}</td>
                  <td onClick={() => onEditTrip(t)} style={{ ...TD, textAlign: 'left', fontFamily: 'var(--font-mono, monospace)', color: 'var(--tms-text-2)', cursor: 'pointer' }}>{t.proNumber || '—'}</td>
                  <td onClick={() => onEditTrip(t)} style={{ ...TD, textAlign: 'left', color: 'var(--tms-text-2)', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', cursor: 'pointer' }}>{t.customer || '—'}</td>
                  <td style={{ ...TD, textAlign: 'left', color: t.status === 'COVERED' ? 'var(--tms-badge-orange)' : 'var(--tms-text-2)' }}>{t.status || '—'}</td>
                  {/* The money cells open the same editor: the amount is the gross profit entered there (Ryne 2026-11-11: could not edit it). */}
                  <td onClick={() => onEditTrip(t)} title="Edit amount" data-testid="trip-gross-profit" style={{ ...TD, cursor: 'pointer' }}>{money(t.grossProfit)}</td>
                  <td onClick={() => onEditTrip(t)} title="Edit amount" style={{ ...TD, fontWeight: 600, cursor: 'pointer' }}>{money(tripPayAmount(t.grossProfit, setting))}</td>
                  <td style={{ ...TD, padding: '7px 4px', whiteSpace: 'nowrap' }}>
                    <span draggable onDragStart={() => onTripDragStart(t.id)} onDragEnd={onTripDragEnd} title="Drag to reorder" aria-label="Drag to reorder" style={{ display: 'inline-flex', cursor: 'grab', color: 'var(--tms-muted)', padding: '0 2px', verticalAlign: 'middle' }}><GripVertical size={13} /></span>
                    <button onClick={() => onEditTrip(t)} title="Edit shipment" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', padding: '0 3px' }}><Pencil size={13} /></button>
                    <button onClick={() => onPushTrip(t)} title="Push to next pay period" aria-label="Push to next pay period" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', padding: '0 3px' }}><SkipForward size={13} /></button>
                    <button onClick={() => onRemoveTrip(t.id)} title="Remove shipment" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', padding: '0 3px' }}><Trash2 size={13} /></button>
                  </td>
                </tr>
              )
            })}
            {trips.length > 0 && (
              <tr style={{ borderBottom: '1px solid var(--tms-border)', background: 'var(--tms-bg)', fontWeight: 700 }}>
                <td style={{ ...TD, textAlign: 'left' }} colSpan={5}>Gross profit / driver share ({pct(setting.payPercent)})</td>
                <td style={TD}>{money(statement.gross)}</td>
                <td style={TD}>{money(statement.driverAmount)}</td><td></td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div style={{ padding: '12px 16px', borderTop: '1px solid var(--tms-border)' }}>
        <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 6 }}>Deductions</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          {/* The 2% fee is charged on every statement, so the line is always listed —
              including the $0.00 of a period with no loads, where leaving it out reads
              as "they forgot it". */}
          {statement.factoringFeePct > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
              <span style={{ flex: 1, color: 'var(--tms-text-2)' }}>{FACTORING_FEE_LABEL}</span>
              <span style={{ color: statement.factoringFee > 0 ? 'var(--tms-badge-red)' : 'var(--tms-muted)', fontVariantNumeric: 'tabular-nums' }}>({money(statement.factoringFee)})</span>
              <span style={{ width: 16 }} />
            </div>
          )}
          {row.deductions.length === 0 && (
            <div style={{ fontSize: 12.5, color: 'var(--tms-muted)' }}>No other deductions. Fixed expenses come from Settings; fuel pulls from the card automatically.</div>
          )}
          {row.deductions.map((d, i) => {
            const oneOff = oneOffs.find((o) => o.label === d.label && o.amount === d.amount)
            const refund = d.amount < 0
            const isFixed = !oneOff && !d.label.startsWith('Fuel (card')
            return (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
                <span style={{ flex: 1, color: 'var(--tms-text-2)' }}>{d.label}</span>
                <span style={{ color: refund ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums' }}>
                  {refund ? `+${money(-d.amount)}` : `(${money(d.amount)})`}
                </span>
                {oneOff
                  ? <button onClick={() => onRemoveDeduction(oneOff.id)} title="Remove" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', width: 16 }}><Trash2 size={12} /></button>
                  : isFixed
                    ? <button onClick={() => onWaiveDeduction(d.label, d.amount)} title={`Waive ${d.label} for THIS PERIOD ONLY — adds an offsetting refund line; the charge stays on every other period`} style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', width: 16, fontSize: 11, fontWeight: 700 }}>⃠</button>
                    : <span style={{ width: 16 }} />}
              </div>
            )
          })}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5, fontWeight: 700, borderTop: '1px solid var(--tms-border)', marginTop: 4, paddingTop: 6 }}>
            <span style={{ flex: 1, color: 'var(--tms-text)' }}>Total deductions</span>
            <span style={{ color: 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums' }}>({money(statement.totalDeductions)})</span>
            <span style={{ width: 16 }} />
          </div>
        </div>
      </div>

      <div style={{ padding: '12px 16px', borderTop: '1px solid var(--tms-border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Credits</div>
          <button onClick={onAddCredit} title="Add a credit" style={{ display: 'flex', alignItems: 'center', gap: 3, background: 'none', border: 'none', color: 'var(--tms-badge-green)', fontSize: 11.5, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', padding: 0 }}>
            <PlusCircle size={12} /> Add
          </button>
        </div>
        {!payCreditsDeployed() ? (
          <div style={{ fontSize: 12.5, color: 'var(--tms-badge-orange)' }}>Credits need the latest backend deploy (<code>npx ampx sandbox</code> / pipeline deploy) before they can be saved.</div>
        ) : row.credits.length === 0 && pendingCredits.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--tms-muted)' }}>No credits. Add detention, layover, a bonus or a reimbursement to pay {driver.name} extra on this check.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            {row.credits.map((c) => (
              <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
                <span style={{ flex: 1, color: 'var(--tms-text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {creditLineLabel(c)}
                  {(c.date || c.loadRef) && (
                    <span style={{ color: 'var(--tms-muted)', fontSize: 11.5 }}>
                      {c.date ? ` · ${fmtShort(c.date)}` : ''}{c.loadRef ? ` · ${c.loadRef}` : ''}
                    </span>
                  )}
                </span>
                <span style={{ color: 'var(--tms-badge-green)', fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>+{money(c.amount)}</span>
                <button onClick={() => onEditCredit(c)} title="Edit credit" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', width: 16 }}><Pencil size={12} /></button>
                <button onClick={() => onRemoveCredit(c)} title="Remove credit" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', width: 16 }}><Trash2 size={12} /></button>
              </div>
            ))}
            {pendingCredits.map((c) => {
              const status = approvalStatusOf(c)
              const rejected = status === 'REJECTED'
              return (
                <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5, opacity: rejected ? 0.7 : 1 }}>
                  <span style={{ flex: 1, color: 'var(--tms-text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {creditLineLabel(c)}
                    <span style={{ color: 'var(--tms-muted)', fontSize: 11.5 }}>
                      {c.date ? ` · ${fmtShort(c.date)}` : ''}{c.loadRef ? ` · ${c.loadRef}` : ''}
                      {c.requestedBy ? ` · asked by ${c.requestedBy.split('@')[0]}` : ''}
                      {rejected && c.rejectionReason ? ` · ${c.rejectionReason}` : ''}
                    </span>
                  </span>
                  <span title={rejected ? `Rejected by ${c.approvedBy ?? ''}` : 'Waiting for Ryne — not on the check yet'}
                    style={{ fontSize: 10.5, fontWeight: 700, padding: '1px 7px', borderRadius: 999, border: `1px solid ${rejected ? 'var(--tms-badge-red)' : 'var(--tms-badge-orange)'}`, color: rejected ? 'var(--tms-badge-red)' : 'var(--tms-badge-orange)', background: 'var(--tms-card)', whiteSpace: 'nowrap' }}>
                    {approvalLabel(status)}
                  </span>
                  <span style={{ color: 'var(--tms-muted)', fontVariantNumeric: 'tabular-nums', fontWeight: 600, textDecoration: rejected ? 'line-through' : 'none' }}>+{money(c.amount)}</span>
                  {canApprove && !rejected ? (
                    <>
                      <button onClick={() => onDecideCredit(c, 'APPROVE')} title="Approve — add it to the check" style={{ height: 22, padding: '0 8px', borderRadius: 6, border: '1px solid var(--tms-badge-green)', background: 'var(--tms-card)', color: 'var(--tms-badge-green)', cursor: 'pointer', fontSize: 11, fontWeight: 700, fontFamily: 'inherit' }}>Approve</button>
                      <button onClick={() => onDecideCredit(c, 'REJECT')} title="Reject — keep it off the check" style={{ height: 22, padding: '0 8px', borderRadius: 6, border: '1px solid var(--tms-badge-red)', background: 'var(--tms-card)', color: 'var(--tms-badge-red)', cursor: 'pointer', fontSize: 11, fontWeight: 700, fontFamily: 'inherit' }}>Reject</button>
                    </>
                  ) : (
                    <button onClick={() => onEditCredit(c)} title="Edit credit" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', width: 16 }}><Pencil size={12} /></button>
                  )}
                  <button onClick={() => onRemoveCredit(c)} title="Remove credit" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', width: 16 }}><Trash2 size={12} /></button>
                </div>
              )
            })}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5, fontWeight: 700, borderTop: '1px solid var(--tms-border)', marginTop: 4, paddingTop: 6 }}>
              <span style={{ flex: 1, color: 'var(--tms-text)' }}>Total credits{pendingCredits.some((c) => approvalStatusOf(c) === 'PENDING') ? ' (approved only)' : ''}</span>
              <span style={{ color: 'var(--tms-badge-green)', fontVariantNumeric: 'tabular-nums' }}>+{money(statement.totalCredits)}</span>
              <span style={{ width: 40 }} />
            </div>
          </div>
        )}
      </div>

      {/* Debits — taken off the check at 100%, AFTER the net */}
      {(row.fixedDebits.length > 0 || row.debits.length > 0) && (
        <div style={{ padding: '12px 16px', borderTop: '1px solid var(--tms-border)' }}>
          <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 6 }}>Debits (after net)</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            {row.fixedDebits.map((d, i) => (
              <div key={`fixed-${i}`} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
                <span style={{ flex: 1, color: 'var(--tms-text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.label}</span>
                <span style={{ color: 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>({money(d.amount)})</span>
                <span style={{ width: 40 }} />
              </div>
            ))}
            {row.debits.map((c) => (
              <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
                <span style={{ flex: 1, color: 'var(--tms-text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {creditLineLabel(c)}
                  {(c.date || c.loadRef) && (
                    <span style={{ color: 'var(--tms-muted)', fontSize: 11.5 }}>
                      {c.date ? ` · ${fmtShort(c.date)}` : ''}{c.loadRef ? ` · ${c.loadRef}` : ''}
                    </span>
                  )}
                </span>
                <span style={{ color: 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>−{money(c.amount)}</span>
                <button onClick={() => onEditCredit(c)} title="Edit debit" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', width: 16 }}><Pencil size={12} /></button>
                <button onClick={() => onRemoveCredit(c)} title="Remove debit" style={{ color: 'var(--tms-muted)', background: 'none', border: 'none', cursor: 'pointer', width: 16 }}><Trash2 size={12} /></button>
              </div>
            ))}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5, fontWeight: 700, borderTop: '1px solid var(--tms-border)', marginTop: 4, paddingTop: 6 }}>
              <span style={{ flex: 1, color: 'var(--tms-text)' }}>Total debits</span>
              <span style={{ color: 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums' }}>−{money(statement.totalDebits)}</span>
              <span style={{ width: 40 }} />
            </div>
          </div>
        </div>
      )}

      {(statement.totalCredits > 0 || statement.totalDebits > 0) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, padding: '10px 16px', borderTop: '1px solid var(--tms-border)', background: 'var(--tms-bg)', fontSize: 12.5 }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <span style={{ flex: 1, color: 'var(--tms-text-2)' }}>Pay after {pct(setting.payPercent)} model</span>
            <span style={{ color: 'var(--tms-text)', fontVariantNumeric: 'tabular-nums' }}>{money(statement.payBeforeCredits)}</span>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <span style={{ flex: 1, color: 'var(--tms-text-2)' }}>Credits (paid at 100%)</span>
            <span style={{ color: 'var(--tms-badge-green)', fontVariantNumeric: 'tabular-nums' }}>+{money(statement.totalCredits)}</span>
          </div>
          {statement.totalDebits > 0 && (
            <div style={{ display: 'flex', gap: 10 }}>
              <span style={{ flex: 1, color: 'var(--tms-text-2)' }}>Debits (after net)</span>
              <span style={{ color: 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums' }}>−{money(statement.totalDebits)}</span>
            </div>
          )}
          <div style={{ display: 'flex', gap: 10, fontWeight: 700, borderTop: '1px solid var(--tms-border)', marginTop: 3, paddingTop: 5 }}>
            <span style={{ flex: 1, color: 'var(--tms-text)' }}>Check amount</span>
            <span style={{ color: statement.checkAmount >= 0 ? 'var(--tms-badge-green)' : 'var(--tms-badge-red)', fontVariantNumeric: 'tabular-nums' }}>{money(statement.checkAmount)}</span>
          </div>
        </div>
      )}
    </div>
  )
}
