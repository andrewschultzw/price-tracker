import { LogOut } from 'lucide-react'
import { useAuth } from '../context/AuthContext'

/**
 * The Logout button (user menu and mobile drawer). Logging out can take a
 * few seconds and can fail, leaving the user signed in. The state comes
 * from AuthContext, so it survives the menu closing and reopening: the
 * button stays inactive while a logout is under way, and a failure is shown.
 * aria-disabled (not disabled) keeps keyboard focus on the button.
 */
export default function LogoutButton({ className, role }: { className: string; role?: 'menuitem' }) {
  const { logout, loggingOut, logoutFailed } = useAuth()

  const onClick = () => {
    if (loggingOut) return
    logout().catch(err => console.error('Logout failed', err))
  }

  return (
    <>
      <button role={role} type="button" onClick={onClick} aria-disabled={loggingOut} aria-busy={loggingOut} className={className}>
        <LogOut className="w-4 h-4" />
        {loggingOut ? 'Logging out…' : 'Logout'}
      </button>
      {logoutFailed && !loggingOut && (
        <p role="alert" className="px-4 py-1 text-xs text-danger">
          Couldn't log out. Please try again.
        </p>
      )}
    </>
  )
}
