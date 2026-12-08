/**
 * The e-mail as it came in, shown beside the bill's details so the missing ones can be found without leaving the screen
 * (Ryne 2026-12-08, same idea as the Intake review): the attachment inline, and the message text under it.
 */
import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { TmsDocumentFrame } from '@/features/tms/kit/TmsDocumentFrame'
import type { VendorApAttachment } from '@/types/vendorAp'

export function VendorBillPreview({ attachments, emailBody, fromEmail, subject, receivedLabel, loading, getAttachmentUrl }: {
  attachments: readonly VendorApAttachment[]
  emailBody?: string | null
  fromEmail?: string | null
  subject?: string | null
  /** When it came in, already formatted. */
  receivedLabel: string
  /** The full message is still loading. */
  loading: boolean
  getAttachmentUrl: (key: string) => Promise<string>
}) {
  const viewable = attachments.filter((a) => /^(application\/pdf|image\/)/.test(a.contentType) || /\.(pdf|png|jpe?g|webp)$/i.test(a.name))
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const active = viewable.find((a) => a.key === activeKey) ?? viewable[0] ?? null
  const activeFile = active?.key ?? null
  const [loaded, setLoaded] = useState<{ key: string; url?: string; error?: string } | null>(null)

  useEffect(() => {
    if (!activeFile) return undefined
    let live = true
    getAttachmentUrl(activeFile)
      .then((url) => { if (live) setLoaded({ key: activeFile, url }) })
      .catch((e: unknown) => { if (live) setLoaded({ key: activeFile, error: e instanceof Error ? e.message : 'Could not load the file' }) })
    return () => { live = false }
  }, [activeFile, getAttachmentUrl])

  const shown = loaded && loaded.key === activeFile ? loaded : null
  return (
    <div className="vendor-review-preview" data-testid="vendor-bill-preview">
      {active ? (
        <>
          {viewable.length > 1 && (
            <div className="vendor-review-tabs" role="tablist" aria-label="Attachments">
              {viewable.map((a) => (
                <button key={a.key} type="button" role="tab" aria-selected={a.key === active.key} className="tms-empty-action" onClick={() => setActiveKey(a.key)}>{a.name}</button>
              ))}
            </div>
          )}
          <TmsDocumentFrame url={shown?.url ?? null} fileKey={active.key} title={active.name} error={shown?.error ?? null} height="56vh" />
        </>
      ) : (
        <p className="tms-muted" style={{ fontSize: 13 }}>No readable attachment (PDF or picture) came with this e-mail. Everything the sender wrote is below.</p>
      )}
      <div className="tms-muted" style={{ fontSize: 12 }}>
        {subject ? <strong>{subject}</strong> : null}{subject ? ' · ' : ''}From {fromEmail || '—'} · {receivedLabel}
      </div>
      {loading ? (
        <div className="tms-muted" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}><Loader2 size={14} /> Loading the message…</div>
      ) : emailBody ? (
        <pre className="vendor-review-body">{emailBody}</pre>
      ) : null}
    </div>
  )
}
