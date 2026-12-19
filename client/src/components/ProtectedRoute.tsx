import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import ServerUnreachable from './ServerUnreachable';

export default function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading, needsSetup, serverUnreachable } = useAuth();
  // Preserve the full target (path + query) across the login round-trip.
  // Matters most for the share-target flow (phase 2): /share?url=... arrives
  // from the Android share sheet while logged out, and losing the query
  // string would swallow the shared product.
  const location = useLocation();

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>;
  }

  if (needsSetup) {
    return <Navigate to="/setup" replace />;
  }

  // The check couldn't reach the server: the session may be fine, so no
  // login page (that would look like being signed out).
  if (!user && serverUnreachable) return <ServerUnreachable />;

  if (!user) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }

  return <>{children}</>;
}
