import { LogOut } from 'lucide-react'
import { useAuth } from '../context/AuthContext'

/**
 * The Logout button (user menu, mobile drawer, and the change-password
 * page's "Sign out"). Logging out can take a few seconds and can fail,
 * leaving the user signed in. The state comes from AuthContext, so it
 * survives the menu closing and reopening: the button stays inactive while
 * a logout is under way, and a failure is shown. aria-disabled (not
 * disabled) keeps keyboard focus on the button. Nothing navigates here: on
 * success the signed-in view goes away by itself.
 */
export default function LogoutButton({ className, role, label = 'Logout', busyLabel = 'Logging out…' }: {
  className: string;
  role?: 'menuitem';
  label?: string;
  busyLabel?: string;
}) {
  const { logout, loggingOut, logoutFailed } = useAuth()

  const onClick = () => {
    if (loggingOut) return
    logout().catch(err => console.error('Logout failed', err))
  }

  return (
    <>
      <button role={role} type="button" onClick={onClick} aria-disabled={loggingOut} aria-busy={loggingOut} className={className}>
        <LogOut className="w-4 h-4" />
        {loggingOut ? busyLabel : label}
      </button>
      {logoutFailed && !loggingOut && (
        <p role="alert" className="px-4 py-1 text-xs text-danger">
          Couldn't log out. Please try again.
        </p>
      )}
    </>
  )
}
