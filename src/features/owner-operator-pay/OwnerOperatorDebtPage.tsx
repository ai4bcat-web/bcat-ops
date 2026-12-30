import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Scale } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useAuth } from '@/hooks/useAuth'
import {
  listOwnerOperatorDebtEntries, createOwnerOperatorDebtEntry, deleteOwnerOperatorDebtEntry, listDriverPayCredits,
  type OwnerOperatorDebtEntry, type DriverPayCredit,
} from '@/lib/apiClient'
import { driverGroupOf } from '@/lib/driverFilter'
import { currentBalance, debtInputsFor, debtItems, debtWeeks, isDebtPaymentDebit, type DebtItem, type DebtWeek } from '@/lib/ownerOperatorDebt'
import { sundayOf, shiftWeek, weekLabel, weekStartOfISO } from '@/features/driver-pay/week'
import { TmsScrollPage } from '@/features/tms/kit/TmsScrollPage'
import { TmsButton } from '@/features/tms/kit/TmsButton'
import { TmsDialog } from '@/features/tms/kit/TmsDialog'
import { TmsInput } from '@/features/tms/kit/TmsInput'

const money = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n)
const TH: React.CSSProperties = { padding: '8px 12px', fontSize: 11, fontWeight: 600, color: 'var(--tms-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', textAlign: 'right', whiteSpace: 'nowrap' }
const TD: React.CSSProperties = { padding: '8px 12px', fontSize: 13, textAlign: 'right', fontVariantNumeric: 'tabular-nums', borderTop: '1px solid var(--tms-border)' }
const CARD: React.CSSProperties = { background: 'var(--tms-card)', border: '1px solid var(--tms-border)', borderRadius: 12, overflow: 'hidden' }

/**
 * Owner Operator Settlements › Debts. What each owner operator owes the company, week over week: charges add to the balance,
 * contributions (a "Debt payment" debit on the settlement check, or a payment recorded here) take it down, and the rest carries
 * into the next week.
 */
export function OwnerOperatorDebtPage({ viewSwitch }: { viewSwitch?: React.ReactNode }) {
  const drivers = useAppStore((s) => s.drivers)
  const { user } = useAuth()
  const [entries, setEntries] = useState<OwnerOperatorDebtEntry[] | null>(null)
  const [credits, setCredits] = useState<DriverPayCredit[]>([])
  const [picked, setPicked] = useState<string | null>(null)
  const [form, setForm] = useState<{ driverId: string; kind: 'CHARGE' | 'PAYMENT' } | null>(null)
  const thisWeek = sundayOf()

  const load = useCallback(async () => {
    try {
      const [e, c] = await Promise.all([listOwnerOperatorDebtEntries(), listDriverPayCredits()])
      setEntries(e)
      setCredits(c)
    } catch (err) {
      setEntries([])
      toast.error(`Couldn't load debts: ${err instanceof Error ? err.message : 'unknown error'}`)
    }
  }, [])
  useEffect(() => { void load() }, [load])

  const owners = useMemo(
    () => drivers.filter((d) => d.type !== 'broker' && d.active !== false && driverGroupOf(d) === 'OWNER_OP')
      .sort((a, b) => a.name.localeCompare(b.name)),
    [drivers],
  )
  const rows = useMemo(() => {
    const next = (w: string) => shiftWeek(w, 1)
    return owners.map((d) => {
      const mine = (entries ?? []).filter((e) => e.driverId === d.id).map((e) => ({ id: e.id, driverId: e.driverId, periodStart: e.periodStart, kind: e.kind, amount: e.amount }))
      const fromCheck = credits.filter((c) => c.driverId === d.id && isDebtPaymentDebit(c)).map((c) => ({ periodStart: c.periodStart, amount: c.amount }))
      const weeks = debtWeeks(mine, fromCheck, thisWeek, next)
      return { driver: d, weeks, balance: currentBalance(weeks), thisWeekPaid: weeks.find((w) => w.periodStart === thisWeek) }
    })
  }, [owners, entries, credits, thisWeek])

  const owing = rows.filter((r) => r.balance > 0.004 || r.weeks.length > 0)
  const total = owing.reduce((s, r) => s + Math.max(0, r.balance), 0)
  const sel = rows.find((r) => r.driver.id === picked) ?? null
  const selEntries = (entries ?? []).filter((e) => e.driverId === picked).sort((a, b) => b.periodStart.localeCompare(a.periodStart) || b.createdAt.localeCompare(a.createdAt))
  const breakdown = useMemo(() => {
    if (!picked) return null
    const { charges, payments } = debtInputsFor(entries ?? [], credits, picked)
    return debtItems(charges, payments)
  }, [picked, entries, credits])

  const remove = async (e: OwnerOperatorDebtEntry) => {
    try {
      await deleteOwnerOperatorDebtEntry(e.id)
      setEntries((p) => (p ?? []).filter((x) => x.id !== e.id))
    } catch (err) {
      toast.error(`Couldn't remove it: ${err instanceof Error ? err.message : 'unknown error'}`)
    }
  }

  return (
    <TmsScrollPage
      title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Scale size={20} /> Owner Operator Settlements</span>}
      subtitle={<>Debts owed to the company · carried week over week{viewSwitch}</>}
    >
      {entries === null ? (
        <div style={{ padding: 24, color: 'var(--tms-muted)', fontSize: 13 }}>Loading…</div>
      ) : (
        <div style={{ display: 'grid', gap: 16 }} data-testid="debts-page">
          <div style={{ fontSize: 12.5, color: 'var(--tms-muted)', maxWidth: 760 }}>
            A charge adds to what a driver owes; a contribution takes it down and the rest carries into the next week. To take a contribution
            off a check, add a <b>Debt payment</b> debit on the driver's settlement (Standard or Amazon weeks); it lowers the balance here on its own.
            Payments made outside a check (cash, Zelle) are recorded here.
          </div>
          <div style={CARD}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }} aria-label="Debts by owner operator">
              <thead><tr>
                <th style={{ ...TH, textAlign: 'left' }}>Owner operator</th><th style={TH}>Owed now</th><th style={TH}>Paid this week</th><th style={TH}>Last week</th><th style={TH} />
              </tr></thead>
              <tbody>
                {owners.map((d) => {
                  const r = rows.find((x) => x.driver.id === d.id)!
                  const last = r.weeks.find((w) => w.periodStart === shiftWeek(thisWeek, -1))
                  const paid = r.thisWeekPaid ? r.thisWeekPaid.fromCheck + r.thisWeekPaid.manual : 0
                  const lastPaid = last ? last.fromCheck + last.manual : 0
                  return (
                    <tr key={d.id} onClick={() => setPicked(d.id === picked ? null : d.id)} style={{ cursor: 'pointer', background: d.id === picked ? 'var(--tms-primary-tint)' : undefined }} data-testid={`debt-row-${d.id}`}>
                      <td style={{ ...TD, textAlign: 'left', fontWeight: 600 }}>{d.name}</td>
                      <td style={{ ...TD, fontWeight: 700, color: r.balance > 0.004 ? 'var(--tms-badge-red)' : 'var(--tms-muted)' }}>{r.weeks.length ? money(r.balance) : '—'}</td>
                      <td style={TD}>{paid ? money(paid) : '—'}</td>
                      <td style={TD}>{lastPaid ? money(lastPaid) : '—'}</td>
                      <td style={TD}>
                        <TmsButton onClick={(e) => { e.stopPropagation(); setForm({ driverId: d.id, kind: 'CHARGE' }) }}>Add debt</TmsButton>
                      </td>
                    </tr>
                  )
                })}
                {owners.length === 0 && <tr><td colSpan={5} style={{ ...TD, textAlign: 'left', color: 'var(--tms-muted)' }}>No owner operators.</td></tr>}
                <tr style={{ fontWeight: 700 }}>
                  <td style={{ ...TD, textAlign: 'left' }}>All owner operators</td>
                  <td style={TD} data-testid="debts-total">{money(total)}</td><td style={TD} /><td style={TD} /><td style={TD} />
                </tr>
              </tbody>
            </table>
          </div>

          {sel && (
            <div style={CARD} data-testid="debt-ledger">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', flexWrap: 'wrap' }}>
                <div style={{ fontSize: 15, fontWeight: 700 }}>{sel.driver.name}</div>
                <div style={{ fontSize: 13, color: 'var(--tms-muted)' }}>owes {money(sel.balance)}</div>
                <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                  <TmsButton onClick={() => setForm({ driverId: sel.driver.id, kind: 'CHARGE' })}>Add debt</TmsButton>
                  <TmsButton variant="primary" onClick={() => setForm({ driverId: sel.driver.id, kind: 'PAYMENT' })}>Record payment</TmsButton>
                </div>
              </div>
              {sel.weeks.length === 0 ? (
                <div style={{ padding: '0 14px 14px', fontSize: 13, color: 'var(--tms-muted)' }}>Nothing owed or paid yet.</div>
              ) : (
                <table style={{ width: '100%', borderCollapse: 'collapse' }} aria-label="Week by week">
                  <thead><tr>
                    <th style={{ ...TH, textAlign: 'left' }}>Week</th><th style={TH}>Owed going in</th><th style={TH}>Added</th><th style={TH}>From the check</th><th style={TH}>Paid by hand</th><th style={TH}>Owed after</th>
                  </tr></thead>
                  <tbody>
                    {[...sel.weeks].reverse().map((w: DebtWeek) => (
                      <tr key={w.periodStart} data-testid={`debt-week-${w.periodStart}`}>
                        <td style={{ ...TD, textAlign: 'left' }}>{weekLabel(w.periodStart)}{w.periodStart === thisWeek ? ' (this week)' : ''}</td>
                        <td style={TD}>{money(w.opening)}</td>
                        <td style={TD}>{w.charges ? `+${money(w.charges)}` : '—'}</td>
                        <td style={TD}>{w.fromCheck ? `−${money(w.fromCheck)}` : '—'}</td>
                        <td style={TD}>{w.manual ? `−${money(w.manual)}` : '—'}</td>
                        <td style={{ ...TD, fontWeight: 700 }}>{money(w.closing)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {breakdown && breakdown.items.length > 0 && (
                <div style={{ padding: '10px 14px 14px', borderTop: '1px solid var(--tms-border)', display: 'grid', gap: 8 }} data-testid="debt-items">
                  <div style={{ ...TH, textAlign: 'left', padding: 0 }}>What it is for · paid so far</div>
                  {[...breakdown.items].reverse().map((it) => (
                    <DebtItemCard key={it.id} item={it} onRemove={() => { const e = selEntries.find((x) => x.id === it.id); if (e) void remove(e) }} />
                  ))}
                  {breakdown.unapplied > 0.004 && (
                    <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>{money(breakdown.unapplied)} was paid beyond everything currently owed.</div>
                  )}
                </div>
              )}
              {selEntries.some((e) => e.kind === 'PAYMENT') && (
                <div style={{ padding: '10px 14px 14px', borderTop: '1px solid var(--tms-border)', display: 'grid', gap: 4 }}>
                  <div style={{ ...TH, textAlign: 'left', padding: 0 }}>Payments recorded by hand</div>
                  {selEntries.filter((e) => e.kind === 'PAYMENT').map((e) => (
                    <div key={e.id} style={{ display: 'flex', gap: 10, fontSize: 12.5, alignItems: 'baseline' }}>
                      <span style={{ color: 'var(--tms-muted)', minWidth: 90 }}>{e.date ?? e.periodStart}</span>
                      <span style={{ fontWeight: 600, color: 'var(--tms-badge-green)' }}>−{money(e.amount)}</span>
                      <span style={{ flex: 1 }}>{e.reason || 'Payment'}{e.notes ? ` · ${e.notes}` : ''}</span>
                      <button type="button" onClick={() => void remove(e)} style={{ border: 'none', background: 'none', color: 'var(--tms-muted)', cursor: 'pointer', fontSize: 12 }}>Remove</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {form && (
        <EntryDialog
          kind={form.kind}
          driverName={owners.find((d) => d.id === form.driverId)?.name ?? ''}
          onClose={() => setForm(null)}
          onSave={async (v) => {
            const created = await createOwnerOperatorDebtEntry({
              driverId: form.driverId, kind: form.kind, amount: v.amount, reason: v.reason || null, notes: v.notes || null,
              date: v.date, periodStart: weekStartOfISO(v.date), createdBy: user?.email ?? null,
            })
            setEntries((p) => [...(p ?? []), created])
            setPicked(form.driverId)
            setForm(null)
          }}
        />
      )}
    </TmsScrollPage>
  )
}

/** One debt: what it is for, how much, and each payment that went against it. */
function DebtItemCard({ item, onRemove }: { item: DebtItem; onRemove: () => void }) {
  const cleared = item.remaining < 0.005
  return (
    <div style={{ border: '1px solid var(--tms-border)', borderRadius: 10, padding: '10px 12px', display: 'grid', gap: 6 }} data-testid={`debt-item-${item.id}`}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 700, fontSize: 13.5 }}>{item.reason}</span>
        <span style={{ color: 'var(--tms-muted)', fontSize: 12 }}>added {item.date}</span>
        <span style={{ marginLeft: 'auto', fontSize: 12.5 }}>
          {money(item.amount)} total · <b style={{ color: 'var(--tms-badge-green)' }}>{money(item.paid)} paid</b> ·{' '}
          <b style={{ color: cleared ? 'var(--tms-muted)' : 'var(--tms-badge-red)' }}>{cleared ? 'paid off' : `${money(item.remaining)} left`}</b>
        </span>
        {item.payments.length === 0 && <button type="button" onClick={onRemove} style={{ border: 'none', background: 'none', color: 'var(--tms-muted)', cursor: 'pointer', fontSize: 12 }}>Remove</button>}
      </div>
      {item.notes && <div style={{ fontSize: 12, color: 'var(--tms-muted)' }}>{item.notes}</div>}
      {item.payments.map((p, i) => (
        <div key={`${p.paymentId}-${i}`} style={{ display: 'flex', gap: 10, fontSize: 12, paddingLeft: 10, borderLeft: '2px solid var(--tms-border)' }}>
          <span style={{ color: 'var(--tms-muted)', minWidth: 90 }}>{p.date}</span>
          <span style={{ fontWeight: 600, color: 'var(--tms-badge-green)' }}>−{money(p.amount)}</span>
          <span style={{ color: 'var(--tms-muted)' }}>{p.source === 'CHECK' ? 'from settlement check' : 'paid directly'}{p.label && !/^(Taken from settlement check|Paid directly)$/.test(p.label) ? ` · ${p.label}` : ''}</span>
        </div>
      ))}
    </div>
  )
}

function EntryDialog({ kind, driverName, onSave, onClose }: {
  kind: 'CHARGE' | 'PAYMENT'; driverName: string
  onSave: (v: { amount: number; date: string; reason: string; notes: string }) => Promise<void>; onClose: () => void
}) {
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState(new Date().toLocaleDateString('en-CA'))
  const [reason, setReason] = useState('')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const n = parseFloat(amount.replace(/[$,\s]/g, ''))
  const bad = !isFinite(n) || n <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)
  const save = async () => {
    setBusy(true)
    try { await onSave({ amount: Math.round(n * 100) / 100, date, reason: reason.trim(), notes: notes.trim() }) }
    catch (err) { toast.error(`Couldn't save: ${err instanceof Error ? err.message : 'unknown error'}`); setBusy(false) }
  }
  return (
    <TmsDialog
      open
      onOpenChange={(o) => { if (!o && !busy) onClose() }}
      title={kind === 'CHARGE' ? `Add debt · ${driverName}` : `Record payment · ${driverName}`}
      description={kind === 'CHARGE' ? 'Adds to what they owe the company.' : 'Paid outside a settlement check (cash, Zelle). Contributions taken off a check are Debt payment debits on the settlement.'}
      footer={<>
        <TmsButton onClick={onClose} disabled={busy}>Cancel</TmsButton>
        <TmsButton variant="primary" onClick={save} disabled={busy || bad} data-testid="debt-save">{busy ? 'Saving…' : 'Save'}</TmsButton>
      </>}
    >
      <div style={{ display: 'grid', gap: 10, fontSize: 12.5 }}>
        <label style={{ display: 'grid', gap: 4 }}>Amount<TmsInput value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" inputMode="decimal" data-testid="debt-amount" /></label>
        <label style={{ display: 'grid', gap: 4 }}>Date<TmsInput type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label style={{ display: 'grid', gap: 4 }}>What for<TmsInput value={reason} onChange={(e) => setReason(e.target.value)} placeholder={kind === 'CHARGE' ? 'Cash advance, repair, claim…' : 'Cash, Zelle…'} /></label>
        <label style={{ display: 'grid', gap: 4 }}>Note<TmsInput value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
      </div>
    </TmsDialog>
  )
}
