import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { getMe, login as apiLogin, logout as apiLogout, getSetupStatus } from '../api';
import type { User } from '../types';
import { dropOtherUsersSubscription, unsubscribePush } from '../lib/web-push';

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

  const login = async (email: string, password: string) => {
    const loggedIn = await apiLogin(email, password);
    // A shared browser may still be subscribed for the previous user (they
    // didn't log out, or their session ran out): stop their alerts here.
    // Never blocks sign-in.
    try {
      await dropOtherUsersSubscription();
    } catch (err) {
      console.warn("Couldn't check this browser's push subscription after sign-in", err);
    }
    setUser(loggedIn);
  };

  const logout = async () => {
    // Before the session ends (deleting the device needs it): this browser
    // stops getting this user's alerts once they've logged out. Never
    // blocks logging out.
    try {
      await unsubscribePush();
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
