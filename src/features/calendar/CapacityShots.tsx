import { useEffect, useRef, useState } from 'react'
import { Image as ImageIcon, ImagePlus, Trash2, Upload, ExternalLink } from 'lucide-react'
import { toast } from 'sonner'
import { TmsDialog } from '@/features/tms/kit/TmsDialog'
import { TmsButton } from '@/features/tms/kit/TmsButton'
import { getCapacityShotUrl } from '@/lib/apiClient'
import { CAPACITY_SHOTS_MAX, CAPACITY_SHOT_CAPTION_MAX, readCapacityShots, type CapacityCard, type CapacityShot } from '@/lib/capacityBoard'
import { displayName } from '@/lib/roles'
import { imagesFrom, prepareShot, rejectedCount } from './shotImages'

/** Picture links are good for an hour; keep each one for 50 minutes so scrolling the board does not ask again. */
const URL_TTL_MS = 50 * 60 * 1000
const urlCache = new Map<string, { url: string; at: number }>()

/** The viewing link for a stored screenshot, '' until it arrives (or when it cannot be read). */
function useShotUrl(key: string): string {
  const [state, setState] = useState<{ key: string; url: string } | null>(() => {
    const hit = urlCache.get(key)
    return hit && Date.now() - hit.at < URL_TTL_MS ? { key, url: hit.url } : null
  })
  useEffect(() => {
    if (state?.key === key) return
    let alive = true
    getCapacityShotUrl(key)
      .then((url) => { urlCache.set(key, { url, at: Date.now() }); if (alive) setState({ key, url }) })
      .catch(() => undefined)
    return () => { alive = false }
  }, [key, state])
  return state?.key === key ? state.url : ''
}

const WHEN = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' })

function Thumb({ shot, onClick, selected }: { shot: CapacityShot; onClick: () => void; selected?: boolean }) {
  const url = useShotUrl(shot.key)
  return (
    <button
      type="button" className="cap-thumb" onClick={onClick} aria-pressed={selected} data-testid="capacity-shot-thumb"
      aria-label={`Screenshot ${shot.caption || shot.name}`} title={shot.caption || shot.name}
    >
      {url ? <img src={url} alt="" loading="lazy" /> : <ImageIcon size={16} aria-hidden="true" />}
    </button>
  )
}

/** On a card: the first few thumbnails and a button that opens the screenshots. */
export function CapacityShotStrip({ card, onOpen }: { card: CapacityCard; onOpen: () => void }) {
  const shots = readCapacityShots(card)
  const show = shots.slice(-3)
  return (
    <div className="cap-shots" data-testid="card-shots">
      {show.map((s) => <Thumb key={s.key} shot={s} onClick={onOpen} />)}
      <button type="button" className="cap-btn cap-shots-btn" onClick={onOpen} aria-label={shots.length ? `Screenshots (${shots.length})` : 'Add screenshots'} title="Add or see screenshots of the options found for this truck">
        <ImagePlus size={13} aria-hidden="true" /> {shots.length ? `Screenshots (${shots.length})` : 'Add screenshots'}
      </button>
    </div>
  )
}

/**
 * Everything about a card's screenshots in one place: an upload button, a paste-and-drop zone, the pictures, and a big view of the one
 * picked with its caption and a delete. Paste works anywhere inside the panel (click the zone, then Ctrl/Cmd+V).
 */
export function CapacityShotsPanel({ card, onAdd, onCaption, onRemove }: {
  card: CapacityCard
  onAdd: (files: { blob: Blob; name: string }[]) => Promise<number>
  onCaption: (key: string, caption: string) => Promise<unknown>
  onRemove: (key: string) => Promise<boolean>
}) {
  const shots = readCapacityShots(card)
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const zoneRef = useRef<HTMLDivElement>(null)
  const selected = shots.find((s) => s.key === picked) ?? null
  const full = shots.length >= CAPACITY_SHOTS_MAX

  async function take(list: ArrayLike<File> | null | undefined) {
    const bad = rejectedCount(list)
    const images = imagesFrom(list)
    if (bad > 0) toast.error(images.length ? 'Some files were skipped: only PNG, JPG and WebP pictures can be added.' : 'Only PNG, JPG and WebP pictures can be added.')
    if (images.length === 0) return
    const room = CAPACITY_SHOTS_MAX - shots.length
    if (room <= 0) { toast.error(`A card holds ${CAPACITY_SHOTS_MAX} screenshots at most. Remove one first.`); return }
    if (images.length > room) toast.error(`Only ${room} more fit on this card; the rest were skipped.`)
    setBusy(true)
    try {
      const ready: { blob: Blob; name: string }[] = []
      for (const f of images.slice(0, room)) {
        try { ready.push({ blob: await prepareShot(f), name: f.name && f.name !== 'image.png' ? f.name : 'Pasted screenshot' }) } catch (err) {
          toast.error(err instanceof Error ? err.message : 'That picture could not be read')
        }
      }
      if (ready.length) {
        const added = await onAdd(ready)
        if (added > 0) toast.success(added === 1 ? 'Screenshot added' : `${added} screenshots added`)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="cap-shots-panel" data-testid="capacity-shots-panel"
      onPaste={(e) => {
        // Only a pasted picture is ours; pasted text (into the caption box, say) goes where the person put it.
        const images = imagesFrom(e.clipboardData?.files)
        if (images.length === 0) return
        e.preventDefault()
        void take(images)
      }}
    >
      <div
        ref={zoneRef} role="button" tabIndex={0} className="cap-drop" data-testid="capacity-shot-drop"
        aria-label="Click here, then paste a screenshot with Ctrl+V or Command+V"
        onClick={() => zoneRef.current?.focus()}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click() } }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); void take(e.dataTransfer.files) }}
      >
        <ImagePlus size={20} aria-hidden="true" />
        <div className="cap-drop-text">
          {busy ? 'Adding…' : <><strong>Click here, then paste</strong> (Ctrl+V or ⌘V) a screenshot, or drop pictures here</>}
        </div>
        <TmsButton variant="secondary" disabled={busy || full} onClick={(e) => { e.stopPropagation(); fileRef.current?.click() }}>
          <Upload size={14} aria-hidden="true" /> Upload
        </TmsButton>
        <input
          ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden data-testid="capacity-shot-input"
          onChange={(e) => { void take(e.target.files); e.target.value = '' }}
        />
      </div>
      <div className="cap-shots-count">{shots.length} of {CAPACITY_SHOTS_MAX} screenshots · PNG, JPG or WebP</div>

      {shots.length > 0 && (
        <div className="cap-thumbs">{shots.map((s) => <Thumb key={s.key} shot={s} selected={s.key === picked} onClick={() => { setPicked(s.key === picked ? null : s.key); setConfirmKey(null) }} />)}</div>
      )}

      {selected && (
        <ShotViewer
          key={selected.key} shot={selected} confirming={confirmKey === selected.key}
          onCaption={(c) => onCaption(selected.key, c)}
          onAskDelete={() => setConfirmKey(selected.key)} onKeep={() => setConfirmKey(null)}
          onDelete={async () => { if (await onRemove(selected.key)) { setPicked(null); setConfirmKey(null) } }}
        />
      )}
    </div>
  )
}

function ShotViewer({ shot, confirming, onCaption, onAskDelete, onKeep, onDelete }: {
  shot: CapacityShot
  confirming: boolean
  onCaption: (caption: string) => Promise<unknown>
  onAskDelete: () => void
  onKeep: () => void
  onDelete: () => Promise<void>
}) {
  const url = useShotUrl(shot.key)
  const [caption, setCaption] = useState(shot.caption ?? '')
  const save = () => { if (caption.trim() !== (shot.caption ?? '')) void onCaption(caption) }
  return (
    <div className="cap-viewer" data-testid="capacity-shot-viewer">
      {url
        ? <a href={url} target="_blank" rel="noreferrer" title="Open full size in a new tab"><img src={url} alt={shot.caption || shot.name} className="cap-viewer-img" /></a>
        : <div className="cap-viewer-img cap-viewer-wait">Loading…</div>}
      <label className="cap-viewer-label" htmlFor={`cap-shot-caption-${shot.key}`}>Note</label>
      <input
        id={`cap-shot-caption-${shot.key}`} className="cap-viewer-caption" value={caption} maxLength={CAPACITY_SHOT_CAPTION_MAX}
        placeholder="What is this? (DAT load, rate, broker…)" onChange={(e) => setCaption(e.target.value)} onBlur={save}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save() } }}
      />
      <div className="cap-viewer-meta">Added by {displayName(shot.by)} · {WHEN.format(new Date(shot.at))}</div>
      <div className="cap-viewer-actions">
        {url && <a className="cap-btn" href={url} target="_blank" rel="noreferrer"><ExternalLink size={13} aria-hidden="true" /> Open full size</a>}
        {confirming ? (
          <>
            <span className="cap-viewer-ask">Delete this screenshot?</span>
            <button type="button" className="cap-btn cap-btn--danger" onClick={() => void onDelete()}><Trash2 size={13} aria-hidden="true" /> Yes, delete</button>
            <button type="button" className="cap-btn" onClick={onKeep}>Keep it</button>
          </>
        ) : (
          <button type="button" className="cap-btn cap-btn--danger" onClick={onAskDelete} aria-label="Delete screenshot"><Trash2 size={13} aria-hidden="true" /> Delete</button>
        )}
      </div>
    </div>
  )
}

/** The screenshots opened from a card, in their own dialog. */
export function CapacityShotsDialog({ card, onAdd, onCaption, onRemove, onClose }: {
  card: CapacityCard
  onAdd: (files: { blob: Blob; name: string }[]) => Promise<number>
  onCaption: (key: string, caption: string) => Promise<unknown>
  onRemove: (key: string) => Promise<boolean>
  onClose: () => void
}) {
  return (
    <TmsDialog
      open onOpenChange={(o) => { if (!o) onClose() }} className="cap-shots-dialog"
      title={`Screenshots · ${card.origin}${card.destination ? ` → ${card.destination}` : ''}`}
      description="The options found for this truck. Anyone on the capacity board can see them."
      footer={<TmsButton variant="primary" onClick={onClose}>Done</TmsButton>}
    >
      <CapacityShotsPanel card={card} onAdd={onAdd} onCaption={onCaption} onRemove={onRemove} />
    </TmsDialog>
  )
}
