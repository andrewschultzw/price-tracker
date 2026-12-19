import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { AuthProvider, useAuth } from '../context/AuthContext'
import LogoutButton from './LogoutButton'
import * as api from '../api'
import type { User } from '../types'

// The button inside a menu that can close and reopen while logging out.
// Made-up user only.

vi.mock('../api', () => ({
  getSetupStatus: vi.fn(async () => ({ needsSetup: false })),
  getMe: vi.fn(),
  // A rejected getMe here means signed out (App.session-unknown.test covers the rest).
  isSessionUnknown: vi.fn(() => false),
  login: vi.fn(),
  logout: vi.fn(),
  settleSessionChanges: vi.fn(async () => {}),
  LOGOUT_SETTLE_WAIT_MS: 4000,
}))
vi.mock('../lib/web-push', () => ({
  dropOtherUsersSubscription: vi.fn(async () => false),
  unsubscribePush: vi.fn(async () => {}),
  LOGOUT_DEVICE_DELETE_TIMEOUT_MS: 4000,
}))

const PAT: User = {
  id: 1, email: 'pat@example.test', display_name: 'Pat', role: 'user', is_active: 1,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
}

let auth: ReturnType<typeof useAuth> | null = null
/** A "menu" holding the button, with a toggle that unmounts it. */
function Menu() {
  auth = useAuth()
  const [open, setOpen] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setOpen(o => !o)}>toggle menu</button>
      {open && auth.user && <div role="menu"><LogoutButton role="menuitem" className="x" /></div>}
    </>
  )
}

function deferred() {
  let resolve!: (v: { success: boolean }) => void
  let reject!: (err: Error) => void
  const promise = new Promise<{ success: boolean }>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function renderSignedIn() {
  vi.mocked(api.getMe).mockResolvedValue(PAT)
  render(<AuthProvider><Menu /></AuthProvider>)
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Logout' })).toBeInTheDocument())
}
const toggle = () => fireEvent.click(screen.getByRole('button', { name: 'toggle menu' }))

beforeEach(() => { auth = null })
afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('LogoutButton', () => {
  it('stays inactive while logging out, even after the menu closes and reopens; one logout runs', async () => {
    const d = deferred()
    vi.mocked(api.logout).mockReturnValueOnce(d.promise)
    await renderSignedIn()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Logout' }))
    await waitFor(() => expect(api.logout).toHaveBeenCalledTimes(1))
    toggle(); toggle() // close and reopen the menu mid-logout

    const item = screen.getByRole('menuitem', { name: 'Logging out…' })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(item)
    // Another caller (the change-password page) joins the logout under way.
    const joined = auth!.logout()
    await act(async () => { await Promise.resolve() })
    expect(api.logout).toHaveBeenCalledTimes(1)

    await act(async () => { d.resolve({ success: true }); await joined })
    expect(auth!.user).toBeNull()
  })

  it('a logout that fails after the menu closed still shows the failure when it reopens, and can be retried', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const d = deferred()
    vi.mocked(api.logout).mockReturnValueOnce(d.promise)
    await renderSignedIn()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Logout' }))
    await waitFor(() => expect(api.logout).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Logging out…' })) // ignored
    toggle() // closed while logging out
    const cause = Object.assign(new Error('made-up abort'), { name: 'AbortError' })
    await act(async () => { d.reject(cause); await d.promise.catch(() => undefined) })
    toggle() // reopened

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't log out. Please try again.")
    expect(screen.getByRole('alert')).not.toHaveTextContent('made-up abort')
    expect(error).toHaveBeenCalledWith('Logout failed', cause)
    expect(error).toHaveBeenCalledTimes(1) // the ignored click added nothing
    expect(auth!.user).toEqual(PAT)

    const again = screen.getByRole('menuitem', { name: 'Logout' })
    expect(again).toHaveAttribute('aria-disabled', 'false')
    vi.mocked(api.logout).mockResolvedValueOnce({ success: true })
    await act(async () => { fireEvent.click(again) })
    await waitFor(() => expect(auth!.user).toBeNull())
    expect(api.logout).toHaveBeenCalledTimes(2)
  })

  it.each(['login', 'setUser'] as const)(
    'after a failed logout, someone signing in (%s) without a reload sees no stale failure',
    async (how) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.mocked(api.logout).mockRejectedValueOnce(new Error('made-up failure'))
      await renderSignedIn()
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Logout' })) })
      await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())

      const SAM: User = { ...PAT, id: 2, email: 'sam@example.test', display_name: 'Sam' }
      if (how === 'login') {
        vi.mocked(api.login).mockResolvedValueOnce(SAM)
        await act(async () => { await auth!.login(SAM.email, 'made-up-password') })
      } else {
        act(() => { auth!.setUser(SAM) })
      }
      expect(auth!.user).toEqual(SAM)
      expect(screen.getByRole('menuitem', { name: 'Logout' })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).toBeNull()
    },
  )

  it('keeps keyboard focus on the item while logging out', async () => {
    const d = deferred()
    vi.mocked(api.logout).mockReturnValueOnce(d.promise)
    await renderSignedIn()
    const item = screen.getByRole('menuitem', { name: 'Logout' })
    item.focus()
    fireEvent.click(item)
    await waitFor(() => expect(item).toHaveAttribute('aria-disabled', 'true'))
    // Not `disabled`: a browser moves focus off a disabled button (jsdom doesn't).
    expect(item).not.toBeDisabled()
    expect(document.activeElement).toBe(item)
    await act(async () => { d.resolve({ success: true }); await d.promise })
  })
})
