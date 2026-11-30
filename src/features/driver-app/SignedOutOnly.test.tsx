// @vitest-environment jsdom
/**
 * A driver who has just created their password is signed in, which swaps the routes tree
 * to the loading spinner and unmounts the sign-up page. When it came back it showed an empty
 * create-password form. A signed-in session must never see the sign-in or sign-up screens.
 */
import { describe, it, expect } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { SignedOutOnly } from './DriverRoutes'

function renderAt(path: string, signedIn: boolean) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/driver" element={<div>driver home</div>} />
        <Route
          path="/driver/signup"
          element={<SignedOutOnly signedIn={signedIn}><div>create password</div></SignedOutOnly>}
        />
        <Route
          path="/driver/login"
          element={<SignedOutOnly signedIn={signedIn}><div>sign in</div></SignedOutOnly>}
        />
      </Routes>
    </MemoryRouter>,
  )
}

describe('SignedOutOnly', () => {
  it('sends a signed-in driver on /driver/signup to the app', () => {
    renderAt('/driver/signup', true)
    expect(screen.getByText('driver home')).toBeInTheDocument()
    expect(screen.queryByText('create password')).not.toBeInTheDocument()
  })

  it('sends a signed-in driver on /driver/login to the app', () => {
    renderAt('/driver/login', true)
    expect(screen.getByText('driver home')).toBeInTheDocument()
  })

  it('shows the auth screens to a signed-out driver', () => {
    renderAt('/driver/signup', false)
    expect(screen.getByText('create password')).toBeInTheDocument()
  })
})
