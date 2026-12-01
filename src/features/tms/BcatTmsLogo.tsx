import bcatLogo from '@/assets/bcat-logo.png'

/**
 * The BCAT mark (blue letters, road through the A) with a bold white TMS beside it, as at the top of the dashboard
 * mock. The PNG carries a LOGISTICS plate under the letters; the wrapper crops it off (see .tms-brand-mark).
 */
export function BcatTmsLogo() {
  return (
    <span className="tms-brand-logo" role="img" aria-label="BCAT TMS">
      <span className="tms-brand-mark" aria-hidden="true"><img src={bcatLogo} alt="" draggable={false} /></span>
      <span className="tms-brand-tms" aria-hidden="true">TMS</span>
    </span>
  )
}
