import { lazy, Suspense } from 'react'
import { Routes, Route, Navigate, useLocation } from 'react-router-dom'
import ProtectedRoute from './components/ProtectedRoute'
import AdminRoute from './components/AdminRoute'
import SiteHeader from './components/SiteHeader'
import FeedbackButton from './components/FeedbackButton'
import WhatsNewCard from './components/WhatsNewCard'
import { useAuth } from './context/AuthContext'

// Dashboard is the landing page — loaded eagerly so first paint is
// as fast as possible and the hero content doesn't briefly flash a
// loading state. Everything else is lazy-loaded so its dependencies
// (recharts for TrackerDetail, canvas-confetti for the celebration
// inside Dashboard's StatCards, etc.) don't inflate the initial bundle.
import Dashboard from './pages/Dashboard'
import Share from './pages/Share'

// Login/Register/Setup are the pre-auth pages. They're small and
// users hit them before anything else, so eager loading avoids a
// flash during the initial login flow.
import Login from './pages/Login'
import Register from './pages/Register'
import Setup from './pages/Setup'
// After an admin reset; bare, like the pages above.
import ChangePassword from './pages/ChangePassword'
// Admin-approved password reset: ask, then the emailed link's page.
import ForgotPassword from './pages/ForgotPassword'
import ResetPassword from './pages/ResetPassword'
// Any address without a page, in the shell or bare.
import NotFound from './pages/NotFound'
// The inactivity reminder's "I don't need my account" link; bare, like the above.
import PauseAccount from './pages/PauseAccount'

// Public product pages — /p/<slug> SEO surface, open to anonymous and signed-in
// users. Eagerly imported since the entire route IS the page; no benefit to a
// chunk split here.
import PublicProduct from './pages/PublicProduct'
import AffiliateDisclosure from './components/AffiliateDisclosure'

// Community deals — public /deals feed, open to anonymous and signed-in users.
// Lazy-loaded since most users hit the dashboard first; the deal feed is a
// secondary entry point.
const CommunityDeals = lazy(() => import('./pages/CommunityDeals'))

// Public anonymous wishlist (/wishlist/:token). Lazy-loaded — most app
// users won't visit it; gift-givers reach it via direct link.
const WishlistPublic = lazy(() => import('./pages/WishlistPublic'))

// Everything else is lazy. Each of these becomes its own chunk that
// the browser only fetches when the user actually navigates there.
const AddTracker = lazy(() => import('./pages/AddTracker'))
const SeveralLinks = lazy(() => import('./pages/SeveralLinks'))
const TrackerDetail = lazy(() => import('./pages/TrackerDetail'))
const Category = lazy(() => import('./pages/Category'))
const Notifications = lazy(() => import('./pages/Notifications'))
const SettingsPage = lazy(() => import('./pages/Settings'))
const Admin = lazy(() => import('./pages/Admin'))
const Projects = lazy(() => import('./pages/Projects'))
const ProjectDetail = lazy(() => import('./pages/ProjectDetail'))
const Purchased = lazy(() => import('./pages/Purchased'))
const Savings = lazy(() => import('./pages/Savings'))
const Wishlist = lazy(() => import('./pages/Wishlist'))
const Buy = lazy(() => import('./pages/Buy'))
const MyFeedback = lazy(() => import('./pages/MyFeedback'))

// Shared loading fallback for lazy routes. Matches the inline "Loading..."
// style the pages themselves use so the transition is visually smooth.
function RouteFallback() {
  return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>
}

// Only the pre-auth pages and the SEO / gift-giver landing pages bypass the
// app shell: they are deliberately chrome-free. Everything else, including the
// pages anonymous visitors may open (/deals, /p/<slug>), renders inside the
// shell, so the header, nav and signed-in state are the same on every page.
// /change-password is bare too: a user who must change their password gets a
// 403 from almost every API, so the shell's own calls must not run there.
const BARE_PATH_PREFIXES = ['/login', '/register', '/setup', '/change-password', '/forgot-password', '/reset-password', '/pause-account', '/wishlist/']

function App() {
  const location = useLocation()
  const { user } = useAuth()

  if (BARE_PATH_PREFIXES.some(p => location.pathname === p || location.pathname.startsWith(p))) {
    return (
      <>
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/register" element={<Register />} />
            <Route path="/setup" element={<Setup />} />
            <Route path="/change-password" element={<ChangePassword />} />
            <Route path="/forgot-password" element={<ForgotPassword />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route path="/pause-account" element={<PauseAccount />} />
            <Route path="/wishlist/:token" element={<WishlistPublic />} />
            {/* /wishlist/ with nothing after it: the owner's own page, in the shell. */}
            <Route path="/wishlist" element={<Navigate to="/wishlist" replace />} />
            {/* Such as /loginn: the prefixes above match more than these pages. */}
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
        <AffiliateDisclosure />
      </>
    )
  }

  // After an admin reset the user must choose their own password before
  // anything else, public pages included: the shell's calls (notifications,
  // What's new, feedback) would only be refused by the server.
  if (user?.must_change_password) {
    return <Navigate to="/change-password" replace />
  }

  return (
    <div className="min-h-screen bg-bg flex flex-col">
      <SiteHeader />
      {/* flex-1: main takes the spare height, so a short page ends exactly at the bottom of the screen. */}
      <main className="w-full max-w-6xl mx-auto px-4 py-6 flex-1">
        <WhatsNewCard />
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            {/* Public: open to anonymous and signed-in users alike. */}
            <Route path="/deals" element={<CommunityDeals />} />
            <Route path="/p/:slug" element={<PublicProduct />} />

            <Route path="/" element={<ProtectedRoute><Dashboard /></ProtectedRoute>} />
            <Route path="/add" element={<ProtectedRoute><AddTracker /></ProtectedRoute>} />
            <Route path="/add/several" element={<ProtectedRoute><SeveralLinks /></ProtectedRoute>} />
            <Route path="/share" element={<ProtectedRoute><Share /></ProtectedRoute>} />
            <Route path="/tracker/:id" element={<ProtectedRoute><TrackerDetail /></ProtectedRoute>} />
            <Route path="/category/:domain" element={<ProtectedRoute><Category /></ProtectedRoute>} />
            <Route path="/below-target" element={<Navigate to="/?filter=below-target" replace />} />
            <Route path="/errors" element={<Navigate to="/?filter=errors" replace />} />
            <Route path="/active" element={<Navigate to="/?filter=active" replace />} />
            <Route path="/notifications" element={<ProtectedRoute><Notifications /></ProtectedRoute>} />
            <Route path="/projects" element={<ProtectedRoute><Projects /></ProtectedRoute>} />
            <Route path="/projects/:id" element={<ProtectedRoute><ProjectDetail /></ProtectedRoute>} />
            <Route path="/wishlist" element={<ProtectedRoute><Wishlist /></ProtectedRoute>} />
            <Route path="/purchased" element={<ProtectedRoute><Purchased /></ProtectedRoute>} />
            <Route path="/savings" element={<ProtectedRoute><Savings /></ProtectedRoute>} />
            <Route path="/buy/:token" element={<ProtectedRoute><Buy /></ProtectedRoute>} />
            <Route path="/settings" element={<ProtectedRoute><SettingsPage /></ProtectedRoute>} />
            <Route path="/feedback" element={<ProtectedRoute><MyFeedback /></ProtectedRoute>} />
            <Route path="/admin" element={<ProtectedRoute><AdminRoute><Admin /></AdminRoute></ProtectedRoute>} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </main>
      <AffiliateDisclosure />
      {/* After the footer: it reserves room below it, so it never covers the footer. */}
      <FeedbackButton />
    </div>
  )
}

export default App
