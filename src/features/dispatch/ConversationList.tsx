import { Phone, Voicemail, Image as ImageIcon, StickyNote, MapPin } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useDrivers } from '@/hooks/useDrivers'
import { conversationColor, initialsOf } from './conversationColor'
import { groupByFleet } from './fleetSections'
import { unitTypeOf, unitKindLabel } from '@/lib/unitType'
import { conversationTitle, prettyPhone, type DispatchConversation, signatureName } from '@/lib/dispatch'
import { listTime, staffName } from './dispatchUi'

interface Props {
  rows: DispatchConversation[]
  selectedId: string | null
  onSelect: (id: string) => void
  now: Date
  /** Where the driver is and when they are due, when known. */
  subline?: (c: DispatchConversation) => string | null
  /** The driver's last app status update, when known. */
  statusOf?: (c: DispatchConversation) => string | null
  /** "Off today" or "Off Dec 3" when the driver has an approved day off, else null. */
  dayOff?: (c: DispatchConversation) => string | null
}

function KindIcon({ kind }: { kind: string | null | undefined }) {
  const cls = 'size-3.5 shrink-0'
  if (kind === 'CALL') return <Phone className={cls} />
  if (kind === 'VOICEMAIL') return <Voicemail className={cls} />
  if (kind === 'MMS') return <ImageIcon className={cls} />
  if (kind === 'NOTE') return <StickyNote className={cls} />
  if (kind === 'STATUS') return <MapPin className={cls} style={{ color: 'var(--tms-badge-green)' }} />
  return null
}

export function ConversationList({ rows, selectedId, onSelect, now, subline, statusOf, dayOff }: Props) {
  const { drivers } = useDrivers()
  if (rows.length === 0) {
    return <div style={{ padding: 24, fontSize: 13, color: 'var(--tms-muted)', textAlign: 'center' }}>No conversations here.</div>
  }
  const sections = groupByFleet(rows, drivers)
  return (
    <div>
      {sections.map((section) => (
        <section key={section.key} aria-label={section.label}>
          <div style={{ position: 'sticky', top: 0, zIndex: 1, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 12px', fontSize: 11, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--tms-muted)', background: 'var(--tms-surface)', borderBottom: '1px solid var(--tms-border)' }}>
            <span>{section.label} <span style={{ fontWeight: 500 }}>· {section.rows.length}</span></span>
            {section.unread ? <span style={{ color: 'var(--tms-primary)' }}>{section.unread} unread</span> : null}
          </div>
    <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {section.rows.map((c) => {
        const unread = (c.unreadCount ?? 0) > 0
        const active = c.id === selectedId
        const title = conversationTitle(c)
        const isDriver = !!c.driverId
        const color = conversationColor(c, drivers)
        return (
          <li key={c.id}>
            <button
              type="button"
              onClick={() => onSelect(c.id)}
              aria-current={active ? 'true' : undefined}
              className={cn('w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tms-primary)]')}
              style={{
                display: 'grid', gridTemplateColumns: 'auto 1fr auto', gridTemplateRows: 'auto auto', gap: '2px 10px', padding: '10px 12px 10px 10px',
                background: active ? color.bg : unread ? 'var(--tms-primary-tint)' : 'transparent',
                borderBottom: '1px solid var(--tms-border)', borderLeft: `4px solid ${color.border}`,
                cursor: 'pointer',
              }}
            >
              <span aria-hidden="true" style={{ gridRow: '1 / span 2', alignSelf: 'center', width: 34, height: 34, borderRadius: 17, background: color.avatarBg, color: 'var(--tms-on-primary)', fontSize: 12, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', boxShadow: unread ? `0 0 0 2px ${color.border}` : 'none' }}>{initialsOf(title)}</span>
              {/* overflow hidden: the name shrinks with an ellipsis, the badges keep their size, and nothing paints under the time in the next column. */}
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden' }}>
                <span style={{ fontSize: 14, fontWeight: unread ? 700 : 600, color: color.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: '0 1 auto' }}>{title}</span>
                {unread ? <span aria-label={`${c.unreadCount} unread`} style={{ fontSize: 10, fontWeight: 800, letterSpacing: '0.06em', background: 'var(--tms-primary)', color: 'var(--tms-on-primary)', borderRadius: 4, padding: '1px 5px', flexShrink: 0 }}>NEW</span> : null}
                {isDriver ? <span style={{ fontSize: 11, color: 'var(--tms-muted)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', flexShrink: 0 }}>{prettyPhone(c.phone)}</span> : null}
                {isDriver ? (() => { const k = unitTypeOf(drivers.find((d) => d.id === c.driverId)); return <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: k ? 'var(--tms-text-2)' : 'var(--tms-badge-orange)', background: 'var(--tms-surface)', borderRadius: 4, padding: '1px 5px', whiteSpace: 'nowrap' }}>{unitKindLabel(k)}</span> })() : null}
                {isDriver && dayOff?.(c) ? <span data-testid="day-off-badge" style={{ flexShrink: 0, fontSize: 10, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: 'var(--tms-badge-red)', border: '1px solid var(--tms-badge-red)', borderRadius: 4, padding: '0 4px', whiteSpace: 'nowrap' }}>{dayOff(c)}</span> : null}
                {c.status === 'ARCHIVED' ? <span style={{ fontSize: 10, color: 'var(--tms-muted)', border: '1px solid var(--tms-border)', borderRadius: 4, padding: '0 4px' }}>Archived</span> : null}
              </span>
              <span style={{ fontSize: 11, color: unread ? color.border : 'var(--tms-muted)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', alignSelf: 'center', justifySelf: 'end' }}>{listTime(c.lastMessageAt, now)}</span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, fontSize: 12, color: unread ? 'var(--tms-text)' : 'var(--tms-muted)' }}>
                <KindIcon kind={c.lastKind} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {c.lastDirection === 'OUT' && c.lastKind !== 'NOTE' ? `${staffName(c.lastSentBy) || 'Sent'}: ` : ''}{c.lastPreview ?? (isDriver ? prettyPhone(c.phone) : 'New conversation')}
                </span>
              </span>
              {statusOf?.(c) ? <span style={{ gridColumn: '2 / span 2', fontSize: 11, color: 'var(--tms-text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title="Last status update from the driver app"><MapPin className="size-3 inline-block align-[-2px]" style={{ color: 'var(--tms-badge-green)' }} /> {statusOf(c)}</span> : null}
              {subline?.(c) ? <span style={{ gridColumn: '2 / span 2', fontSize: 11, color: 'var(--tms-badge-green)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>📍 {subline(c)}</span> : null}
              {/* Pinned beside the preview: left to auto-placement it fell under the avatar once the status and location lines were on the row. */}
              <span style={{ gridColumn: 3, gridRow: 2, display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'flex-end', alignSelf: 'center' }}>
                {c.assignedTo ? <span title={`Dispatcher: ${c.assignedTo}`} style={{ fontSize: 10, color: 'var(--tms-muted)', background: 'var(--tms-surface)', borderRadius: 4, padding: '1px 5px', whiteSpace: 'nowrap', maxWidth: 72, overflow: 'hidden', textOverflow: 'ellipsis' }}>{signatureName(c.assignedTo) ?? staffName(c.assignedTo)}</span> : null}
                {unread ? <span style={{ minWidth: 18, height: 18, borderRadius: 9, background: color.border, color: 'var(--tms-on-primary)', fontSize: 11, fontWeight: 600, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: '0 5px' }}>{c.unreadCount}</span> : null}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
        </section>
      ))}
    </div>
  )
}
