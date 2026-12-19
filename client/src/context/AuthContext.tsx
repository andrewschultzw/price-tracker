import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { getMe, login as apiLogin, logout as apiLogout, getSetupStatus } from '../api';
import type { User } from '../types';
import { dropOtherUsersSubscription, unsubscribePush, LOGOUT_DEVICE_DELETE_TIMEOUT_MS } from '../lib/web-push';

interface AuthState {
  user: User | null;
  loading: boolean;
  needsSetup: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  setUser: (user: User) => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);

  const checkAuth = useCallback(async () => {
    try {
      const status = await getSetupStatus();
      if (status.needsSetup) {
        setNeedsSetup(true);
        setLoading(false);
        return;
      }

      const me = await getMe();
      setUser(me);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { checkAuth(); }, [checkAuth]);

  // A shared browser may still be subscribed for a previous user (they
  // didn't log out, or their session ran out): whenever someone is signed
  // in here (sign-in, registration, setup, a page load with a session),
  // turn off a subscription that isn't theirs, so its alerts stop arriving.
  // Skipped while they must change their password (the device list is
  // refused until then); it runs once they have. A failure is logged and
  // tried again on the next page load. Never blocks anything.
  const userId = user?.id;
  const mustChangePassword = user?.must_change_password === true;
  useEffect(() => {
    if (userId === undefined || mustChangePassword) return;
    dropOtherUsersSubscription().catch(err => {
      console.warn("Couldn't check this browser's push subscription for the signed-in user", err);
    });
  }, [userId, mustChangePassword]);

  const login = async (email: string, password: string) => {
    const loggedIn = await apiLogin(email, password);
    setUser(loggedIn);
  };

  const logout = async () => {
    // Before the session ends (deleting the device needs it): this browser
    // stops getting this user's alerts once they've logged out. Never
    // blocks logging out.
    try {
      await unsubscribePush({ timeoutMs: LOGOUT_DEVICE_DELETE_TIMEOUT_MS });
    } catch (err) {
      console.warn("Couldn't turn off push on this browser while logging out", err);
    }
    await apiLogout();
    setUser(null);
  };

  const handleSetUser = (u: User) => {
    setUser(u);
    setNeedsSetup(false);
  };

  return (
    <AuthContext.Provider value={{ user, loading, needsSetup, login, logout, setUser: handleSetUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
