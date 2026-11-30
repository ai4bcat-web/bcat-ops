import { useState, type FormEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { Eye, EyeOff, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useDriverAuth, NewPasswordRequiredError, isPasswordResetRequired } from './useDriverAuth'
import { InstallHintSection } from './InstallHintSection'
import { TmsAlert } from '@/features/tms/kit/TmsAlert'
import { useTmsTheme } from '@/features/tms/tmsTheme'

type Mode = 'signin' | 'forgot' | 'reset' | 'newpass'

function humanizeLoginError(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower.includes('user does not exist')) {
    return 'No account for that email. Use the email your invite was sent to.'
  }
  if (lower.includes('not authorized')) {
    return "We don't recognize that email or password. Use the email dispatch has on file, or tap Forgot password."
  }
  if (lower.includes('incorrect username or password')) {
    return "Email or password didn't match. Try again, or tap Forgot password."
  }
  if (lower.includes('user is not confirmed') || lower.includes('not confirmed')) {
    return "This email isn't verified yet. Check your inbox or sign up again."
  }
  if (lower.includes('limit exceeded')) {
    return "Too many tries. Wait a few minutes and try again."
  }
  if (lower.includes('network') || lower.includes('fetch') || lower.includes('failed to fetch')) {
    return "Could not connect. Check your signal and try again."
  }
  return "Something went wrong. Text dispatch for help."
}

function humanizeForgotError(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower.includes('user does not exist')) {
    return "We don't recognize that email. Use the email dispatch has on file."
  }
  if (lower.includes('limit exceeded')) {
    return "Too many tries. Wait a few minutes and try again."
  }
  if (lower.includes('network') || lower.includes('fetch') || lower.includes('failed to fetch')) {
    return "Could not connect. Check your signal and try again."
  }
  return "Could not send reset code. Text dispatch for help."
}

function humanizeResetError(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower.includes('password does not conform') || lower.includes('password not long enough') || lower.includes('password must')) {
    return "That password is too simple. Use at least 8 characters with a lowercase letter and a number."
  }
  if (lower.includes('code mismatch') || lower.includes('invalid code')) {
    return "That code didn't match. Check your email and try again."
  }
  if (lower.includes('limit exceeded')) {
    return "Too many tries. Wait a few minutes and try again."
  }
  if (lower.includes('network') || lower.includes('fetch') || lower.includes('failed to fetch')) {
    return "Could not connect. Check your signal and try again."
  }
  return "Could not reset password. Text dispatch for help."
}

export default function DriverLoginPage() {
  useTmsTheme()
  const navigate = useNavigate()
  const [search] = useSearchParams()
  const { signIn, forgotPassword, confirmForgotPassword, completeNewPassword } = useDriverAuth()

  // Arriving from sign-up after the password was set but the automatic sign-in failed.
  const [email, setEmail] = useState(() => (search.get('email') ?? '').trim().toLowerCase())
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [mode, setMode] = useState<Mode>('signin')
  const [code, setCode] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(() =>
    search.get('passwordSet') ? 'Your password is set. Sign in to continue.' : null,
  )
  // Set when dispatch gave this driver a temporary password: the challenge session to answer.
  const [challengeSession, setChallengeSession] = useState<string | null>(null)
  const [confirmPassword, setConfirmPassword] = useState('')

  async function handleSignIn(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (!email.trim() || !password) {
      setError('Enter your email and password.')
      return
    }
    setLoading(true)
    try {
      await signIn(email.trim(), password)
      // /driver, not /driver/settlement: the landing route sends each program to its own
      // home. An Ivan driver sent straight to the settlement got a 409 and a Retry button.
      navigate('/driver')
    } catch (err) {
      if (err instanceof NewPasswordRequiredError) {
        setChallengeSession(err.session)
        setMessage('Dispatch gave you a temporary password. Choose your own to finish signing in.')
        setNewPassword('')
        setConfirmPassword('')
        setMode('newpass')
      } else if (isPasswordResetRequired(err)) {
        setMessage('Dispatch reset your password. Enter the code we emailed you and choose a new password.')
        setMode('reset')
      } else {
        setError(humanizeLoginError(err instanceof Error ? err.message : 'Sign in failed.'))
      }
    } finally {
      setLoading(false)
    }
  }

  async function handleForgot(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setMessage(null)
    if (!email.trim()) {
      setError('Enter your email.')
      return
    }
    setLoading(true)
    try {
      await forgotPassword(email.trim())
      setMessage('A verification code was sent to your email.')
      setMode('reset')
    } catch (err) {
      setError(humanizeForgotError(err instanceof Error ? err.message : 'Could not send reset code.'))
    } finally {
      setLoading(false)
    }
  }

  async function handleReset(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (!code.trim() || !newPassword) {
      setError('Enter the code and a new password.')
      return
    }
    setLoading(true)
    try {
      await confirmForgotPassword(email.trim(), code.trim(), newPassword)
      setMessage('Password reset. Sign in with your new password.')
      setMode('signin')
      setCode('')
      setNewPassword('')
      setPassword('')
    } catch (err) {
      setError(humanizeResetError(err instanceof Error ? err.message : 'Could not reset password.'))
    } finally {
      setLoading(false)
    }
  }

  async function handleNewPassword(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (!newPassword || newPassword !== confirmPassword) {
      setError(newPassword ? "The two passwords don't match." : 'Choose a new password.')
      return
    }
    if (!challengeSession) {
      setError('Sign in again with the temporary password.')
      setMode('signin')
      return
    }
    setLoading(true)
    try {
      await completeNewPassword(email.trim(), challengeSession, newPassword)
      navigate('/driver')
    } catch (err) {
      const raw = err instanceof Error ? err.message : ''
      // A stale or expired challenge: the temporary password still works, so start over.
      if (/session|expired|invalid session/i.test(raw)) {
        setChallengeSession(null)
        setMode('signin')
        setPassword('')
        setError('That took too long. Sign in again with the temporary password.')
      } else {
        setError(humanizeResetError(raw || 'Could not set the password.'))
      }
    } finally {
      setLoading(false)
    }
  }

  const onSubmit = mode === 'signin' ? handleSignIn : mode === 'forgot' ? handleForgot : mode === 'newpass' ? handleNewPassword : handleReset

  return (
    <div className="tms-driver tms-driver-inset flex flex-col justify-center px-6 py-12">
      <div className="mx-auto w-full max-w-sm">
        <div className="mb-10 text-center">
          <div className="mx-auto mb-4 inline-flex h-16 w-16 items-center justify-center rounded-2xl bg-[color:var(--tms-primary)]">
            <span className="text-2xl font-bold text-[color:var(--tms-on-primary)]">BCAT</span>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {mode === 'signin' && 'Driver sign in'}
            {mode === 'forgot' && 'Reset password'}
            {(mode === 'reset' || mode === 'newpass') && 'Choose a new password'}
          </h1>
        </div>

        {error && (
          <TmsAlert tone="red" className="mb-6">{error}</TmsAlert>
        )}
        {message && (
          <TmsAlert tone="green" className="mb-6">{message}</TmsAlert>
        )}

        <form onSubmit={onSubmit} className="space-y-5">
          <div className="space-y-2">
            <Label htmlFor="driver-email" className="text-sm font-medium text-foreground">
              Email
            </Label>
            <Input
              id="driver-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              disabled={loading}
              className="h-14 rounded-xl px-4 text-base"
            />
            <p className="text-xs text-muted-foreground">Use the same email dispatch has on file.</p>
          </div>

          {mode === 'signin' && (
            <div className="space-y-2">
              <Label htmlFor="driver-password" className="text-sm font-medium text-foreground">
                Password
              </Label>
              <div className="relative">
                <Input
                  id="driver-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  disabled={loading}
                  className="h-14 rounded-xl px-4 pr-12 text-base"
                />
                <button
                  type="button"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 p-2 text-muted-foreground"
                >
                  {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                </button>
              </div>
            </div>
          )}

          {mode === 'reset' && (
            <>
              <div className="space-y-2">
                <Label htmlFor="driver-code" className="text-sm font-medium text-foreground">
                  Verification code
                </Label>
                <Input
                  id="driver-code"
                  type="text"
                  inputMode="numeric"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="123456"
                  disabled={loading}
                  className="h-14 rounded-xl px-4 text-center text-lg tracking-[0.5em]"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="driver-new-password" className="text-sm font-medium text-foreground">
                  New password
                </Label>
                <Input
                  id="driver-new-password"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="••••••••"
                  disabled={loading}
                  className="h-14 rounded-xl px-4 text-base"
                />
              </div>
            </>
          )}

          {mode === 'newpass' && (
            <>
              <div className="space-y-2">
                <Label htmlFor="driver-choose-password" className="text-sm font-medium text-foreground">
                  New password
                </Label>
                <Input
                  id="driver-choose-password"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="••••••••"
                  disabled={loading}
                  className="h-14 rounded-xl px-4 text-base"
                />
                <p className="text-xs text-muted-foreground">At least 8 characters, with a lowercase letter and a number.</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="driver-confirm-password" className="text-sm font-medium text-foreground">
                  Type it again
                </Label>
                <Input
                  id="driver-confirm-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••••"
                  disabled={loading}
                  className="h-14 rounded-xl px-4 text-base"
                />
              </div>
            </>
          )}

          <Button
            type="submit"
            disabled={loading}
            className="h-14 w-full rounded-xl text-base font-semibold"
          >
            {loading && <Loader2 className="mr-2 h-5 w-5 animate-spin" />}
            {mode === 'signin' && 'Sign in'}
            {mode === 'forgot' && 'Send reset code'}
            {mode === 'reset' && 'Reset password'}
            {mode === 'newpass' && 'Save password and sign in'}
          </Button>
        </form>

        {mode === 'signin' && <InstallHintSection />}

        {mode === 'signin' && (
          <div className="mt-6 flex flex-col gap-4 text-center text-sm text-muted-foreground">
            <button
              type="button"
              onClick={() => { setMode('forgot'); setError(null); setMessage(null) }}
              className="mx-auto font-medium text-[color:var(--tms-primary)] hover:underline"
            >
              Forgot password?
            </button>
            <p>
              Need an account?{' '}
              <Link to="/driver/signup" className="font-semibold text-[color:var(--tms-primary)] hover:underline">
                Sign up
              </Link>
            </p>
          </div>
        )}

        {mode !== 'signin' && (
          <div className="mt-8 text-center text-sm text-muted-foreground">
            <button
              type="button"
              onClick={() => { setMode('signin'); setError(null); setMessage(null) }}
              className="font-medium text-[color:var(--tms-primary)] hover:underline"
            >
              Back to sign in
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
