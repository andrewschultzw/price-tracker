import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { BarChart3, Gift, Plus, Settings as SettingsIcon, Shield, Menu, X, Inbox, Package, TrendingUp, ShoppingBag, MessageSquarePlus } from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import NotificationBell from './NotificationBell'
import UserMenu from './UserMenu'
import LogoutButton from './LogoutButton'
import useNotificationCount from '../useNotificationCount'

// The one site header. Every page that isn't a bare pre-auth/SEO page renders
// it (see App.tsx), and it reads auth state from AuthContext, so signed-in vs
// anonymous is decided in exactly one place.

// "You are here" test shared by every nav link. Exact match for the root so
// Dashboard isn't active everywhere; section match for the rest so
// /projects/3 still lights up Projects.
function isActivePath(pathname: string, to: string): boolean {
  if (to === '/') return pathname === '/'
  return pathname === to || pathname.startsWith(`${to}/`)
}

// The active nav item is a location marker, not a button: bolder, brighter
// text and an accent underline (a left rule in the stacked mobile drawer).
// Filled backgrounds are reserved for action buttons such as "Add item".
const BAR_BASE = 'flex items-center gap-2 px-3 py-2 border-b-2 text-sm no-underline transition-colors'
const BAR_ACTIVE = 'border-primary text-text font-semibold'
const BAR_IDLE = 'border-transparent text-text-muted font-medium hover:text-text hover:bg-surface-hover rounded-t-lg'
const DRAWER_BASE = 'flex items-center gap-2 pl-3 pr-4 py-2 border-l-2 text-sm no-underline transition-colors'
const DRAWER_ACTIVE = 'border-primary text-text font-semibold'
const DRAWER_IDLE = 'border-transparent text-text-muted font-medium hover:text-text hover:bg-surface-hover rounded-r-lg'

function NavItem({ to, label, icon, layout, crowded = false }: {
  to: string
  label: string
  icon: React.ReactNode
  layout: 'bar' | 'drawer'
  /** A bar that only has room for the icon on a wide screen. */
  crowded?: boolean
}) {
  const { pathname } = useLocation()
  const active = isActivePath(pathname, to)
  const base = layout === 'bar' ? BAR_BASE : DRAWER_BASE
  const state = layout === 'bar'
    ? (active ? BAR_ACTIVE : BAR_IDLE)
    : (active ? DRAWER_ACTIVE : DRAWER_IDLE)
  return (
    <Link to={to} aria-current={active ? 'page' : undefined} className={`${base} ${state}`}>
      {(layout === 'bar' && crowded ? <span className="hidden xl:inline">{icon}</span> : icon)}
      {label}
    </Link>
  )
}

// The drawer's Notifications entry — a component so the notification-count
// hook only runs while the drawer is actually open, and never for anonymous
// visitors where the authed history endpoint would 401. Mirrors
// NotificationBell's badge, same 9+ cap.
function DrawerNotificationsLink() {
  const count = useNotificationCount()
  const { pathname } = useLocation()
  const active = isActivePath(pathname, '/notifications')
  return (
    <Link
      to="/notifications"
      aria-current={active ? 'page' : undefined}
      className={`${DRAWER_BASE} ${active ? DRAWER_ACTIVE : DRAWER_IDLE}`}
    >
      <Inbox className="w-4 h-4" />
      Notifications
      {count > 0 && (
        <span className="ml-auto min-w-[18px] h-[18px] px-1 rounded-full bg-danger text-white text-[10px] font-bold flex items-center justify-center">
          {count > 9 ? '9+' : count}
        </span>
      )}
    </Link>
  )
}

function Brand() {
  return (
    <Link to="/" className="text-lg font-bold text-text no-underline flex items-center gap-2">
      <BarChart3 className="w-6 h-6 text-primary" />
      Price Tracker
    </Link>
  )
}

// Anonymous visitors (e.g. on the public /deals page): same bar,
// same brand and Deals link, but only a Sign in action on the right.
function AnonymousHeader({ loading }: { loading: boolean }) {
  const { pathname, search } = useLocation()
  return (
    <nav className="border-b border-border bg-surface">
      <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between gap-2">
        <Brand />
        <div className="flex items-center gap-2">
          <NavItem to="/deals" label="Deals" icon={<TrendingUp className="w-4 h-4" />} layout="bar" />
          {/* While /api/auth/me is in flight we don't know yet; showing "Sign in"
              to a signed-in user for a moment is the bug this header exists to avoid. */}
          {!loading && (
            <Link
              to="/login"
              state={{ from: pathname + search }}
              className="flex items-center px-4 py-2 ml-1 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors no-underline"
            >
              Sign in
            </Link>
          )}
        </div>
      </div>
    </nav>
  )
}

export default function SiteHeader() {
  const { pathname } = useLocation()
  const { user, loading } = useAuth()
  const [menuOpen, setMenuOpen] = useState(false)

  // Auto-close the mobile menu whenever the route changes
  // Same accepted pattern as UserMenu / the old App.tsx; see UserMenu's note.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { setMenuOpen(false) }, [pathname])

  if (!user) return <AnonymousHeader loading={loading} />

  return (
    <nav className="border-b border-border bg-surface">
      <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between">
        <Brand />

        {/* Desktop nav */}
        <div className="hidden md:flex items-center gap-2">
          <NavItem to="/" label="Dashboard" icon={<BarChart3 className="w-4 h-4" />} layout="bar" crowded />
          <NavItem to="/deals" label="Deals" icon={<TrendingUp className="w-4 h-4" />} layout="bar" crowded />
          <NavItem to="/projects" label="Projects" icon={<Package className="w-4 h-4" />} layout="bar" crowded />
          <NavItem to="/wishlist" label="Wishlist" icon={<Gift className="w-4 h-4" />} layout="bar" crowded />
          <Link
            to="/add"
            className="flex items-center gap-2 px-4 py-2 ml-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors no-underline"
          >
            <Plus className="w-4 h-4" />
            Add item
          </Link>
          <NotificationBell />
          <UserMenu />
        </div>

        {/* Mobile hamburger toggle */}
        <button
          onClick={() => setMenuOpen(o => !o)}
          className="md:hidden flex items-center justify-center p-2 rounded-lg text-text-muted hover:text-text hover:bg-surface-hover transition-colors"
          aria-label={menuOpen ? 'Close menu' : 'Open menu'}
          aria-expanded={menuOpen}
        >
          {menuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
        </button>
      </div>

      {/* Mobile dropdown panel */}
      {menuOpen && (
        <div className="md:hidden border-t border-border bg-surface">
          <div className="max-w-6xl mx-auto px-4 py-3 flex flex-col gap-1">
            <NavItem to="/" label="Dashboard" icon={<BarChart3 className="w-4 h-4" />} layout="drawer" />
            <NavItem to="/deals" label="Deals" icon={<TrendingUp className="w-4 h-4" />} layout="drawer" />
            <NavItem to="/projects" label="Projects" icon={<Package className="w-4 h-4" />} layout="drawer" />
            <NavItem to="/wishlist" label="Wishlist" icon={<Gift className="w-4 h-4" />} layout="drawer" />
            <Link
              to="/add"
              className="flex items-center justify-center gap-2 px-4 py-2 my-1 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors no-underline"
            >
              <Plus className="w-4 h-4" />
              Add item
            </Link>

            <div className="my-2 border-t border-border" />

            <DrawerNotificationsLink />
            <NavItem to="/purchased" label="Purchased" icon={<ShoppingBag className="w-4 h-4" />} layout="drawer" />
            <NavItem to="/settings" label="Settings" icon={<SettingsIcon className="w-4 h-4" />} layout="drawer" />
            <NavItem to="/feedback" label="My feedback" icon={<MessageSquarePlus className="w-4 h-4" />} layout="drawer" />
            {user.role === 'admin' && (
              <NavItem to="/admin" label="Admin" icon={<Shield className="w-4 h-4" />} layout="drawer" />
            )}

            <div className="flex items-center justify-between mt-2 pt-3 border-t border-border">
              <span className="text-sm text-text-muted px-4">{user.display_name}</span>
              <div className="flex flex-col items-end">
                <LogoutButton className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm text-text-muted hover:text-text hover:bg-surface-hover transition-colors" />
              </div>
            </div>
          </div>
        </div>
      )}
    </nav>
  )
}
