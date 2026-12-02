/**
 * "Change division…" for a shipment whose form is locked (delivered, invoiced, closed…): the revenue division can still be
 * corrected after the fact so everything that reads it follows. The change goes through the same SET_REV_TAG the Division card
 * uses, behind a box that makes the person type "update" (Ryne 2026-12-02). Owner, ADMIN or the tms page only, like the server.
 */
import { useContext, useState } from 'react'
import { toast } from 'sonner'
import { AuthContext } from '@/hooks/useAuth'
import { setRevTag } from '@/lib/apiClient'
import { TmsButton } from '@/features/tms/kit'
import { SetTagDialog } from '@/features/shipments/components/DivisionCard'
import type { FormCtx } from '../sectionProps'

export function ChangeDivision({ ctx }: { ctx: FormCtx }) {
  const auth = useContext(AuthContext)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const shipment = ctx.bundle?.shipment
  const allowed = Boolean(auth?.isAdmin || auth?.isOwner || auth?.hasPageAccess('tms'))
  if (!shipment || !allowed) return null

  return (
    <>
      <TmsButton size="sm" variant="ghost" data-testid="change-division" disabled={ctx.busy || busy} onClick={() => setOpen(true)}>
        Change division…
      </TmsButton>
      {open && (
        <SetTagDialog
          divisions={ctx.divisions.map((r) => r.division)}
          currentDivision={shipment.revDivision ?? ''}
          currentSubdivision={shipment.revSubdivision ?? ''}
          busy={busy}
          onClose={() => setOpen(false)}
          onConfirm={async (input) => {
            setBusy(true)
            try {
              await setRevTag({ shipmentId: shipment.id, ...input })
              await ctx.refreshBundle()
              toast.success('Division updated')
              setOpen(false)
            } catch (err) {
              toast.error(err instanceof Error ? err.message : 'The division could not be changed')
            } finally {
              setBusy(false)
            }
          }}
        />
      )}
    </>
  )
}
