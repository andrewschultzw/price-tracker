import { createContext, useContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { getMe, isSessionUnknown, login as apiLogin, logout as apiLogout, getSetupStatus, settleSessionChanges, LOGOUT_SETTLE_WAIT_MS } from '../api';
import type { User } from '../types';
import { dropOtherUsersSubscription, unsubscribePush, LOGOUT_DEVICE_DELETE_TIMEOUT_MS } from '../lib/web-push';

interface AuthState {
  user: User | null;
  loading: boolean;
  needsSetup: boolean;
  /**
   * The page-load check couldn't tell whether anyone is signed in (no
   * network, a 5xx, a rate limit). `user` is null, but the session may be
   * fine: offer retryAuth rather than the login page.
   */
  serverUnreachable: boolean;
  /** Run the page-load sign-in check again. */
  retryAuth: () => void;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  /** A logout is under way (any caller's). */
  loggingOut: boolean;
  /** The last logout failed and the user is still signed in. */
  logoutFailed: boolean;
  setUser: (user: User) => void;
  /**
   * The signed-in user has chosen their own password. Does nothing once
   * nobody is signed in: a change that finishes after a logout must not
   * bring the user back.
   */
  clearMustChangePassword: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [serverUnreachable, setServerUnreachable] = useState(false);

  // Bumped by every page-load check and every sign-in or sign-up here
  // (login, setUser). A check whose number is no longer current has been
  // overtaken: its result is dropped, so a slow check can't undo a sign-in
  // made meanwhile. (A logout needs no bump: nobody can be signed in while
  // a check runs except by a sign-in, which already made it stale.)
  const authGeneration = useRef(0);
  const settled = () => {
    authGeneration.current += 1;
    setLoading(false);
  };

  const checkAuth = useCallback(async () => {
    const generation = ++authGeneration.current;
    const current = () => generation === authGeneration.current;
    try {
      const status = await getSetupStatus();
      if (!current()) return;
      if (status.needsSetup) {
        setNeedsSetup(true);
        setLoading(false);
        return;
      }

      const me = await getMe();
      if (!current()) return;
      setUser(me);
    } catch (err) {
      if (!current()) return;
      setUser(null);
      // No network, a 5xx or a rate limit says nothing about the session:
      // signed-in pages offer to try again instead of the login page.
      if (isSessionUnknown(err)) {
        console.error("Couldn't check who is signed in", err);
        setServerUnreachable(true);
      }
    } finally {
      if (current()) setLoading(false);
    }
  }, []);

  useEffect(() => { checkAuth(); }, [checkAuth]);

  const retryAuth = () => {
    setServerUnreachable(false);
    setLoading(true);
    void checkAuth();
  };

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

  // Logging out can take several seconds. Its state lives here, not in a
  // button, so closing the menu meanwhile loses neither the "logging out"
  // lock nor a failure; a second call joins the one under way.
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const logoutRun = useRef<Promise<void> | null>(null);

  const login = async (email: string, password: string) => {
    const loggedIn = await apiLogin(email, password);
    settled();
    setLogoutFailed(false);
    setServerUnreachable(false);
    setUser(loggedIn);
  };

  const runLogout = async () => {
    // Before the session ends (deleting the device needs it): this browser
    // stops getting this user's alerts once they've logged out. Never
    // blocks logging out.
    try {
      await unsubscribePush({ timeoutMs: LOGOUT_DEVICE_DELETE_TIMEOUT_MS });
    } catch (err) {
      console.warn("Couldn't turn off push on this browser while logging out", err);
    }
    // A renewal (perhaps started by the device delete above) or password
    // change still under way must land before the logout request, or its
    // reply would sign this browser back in.
    await settleSessionChanges(LOGOUT_SETTLE_WAIT_MS);
    // Fails after a time limit; the user then stays signed in on screen
    // (logoutFailed is set), since the session may not have ended.
    await apiLogout();
    setUser(null);
  };

  const logout = () => {
    if (!logoutRun.current) {
      setLoggingOut(true);
      setLogoutFailed(false);
      logoutRun.current = runLogout()
        .catch((err: unknown) => {
          setLogoutFailed(true);
          throw err;
        })
        .finally(() => {
          logoutRun.current = null;
          setLoggingOut(false);
        });
    }
    return logoutRun.current;
  };

  const handleSetUser = (u: User) => {
    settled();
    setLogoutFailed(false);
    setServerUnreachable(false);
    setUser(u);
    setNeedsSetup(false);
  };

  const clearMustChangePassword = () => {
    setUser(prev => (prev ? { ...prev, must_change_password: false } : prev));
  };

  return (
    <AuthContext.Provider value={{
      user, loading, needsSetup, serverUnreachable, retryAuth, login, logout, loggingOut, logoutFailed, setUser: handleSetUser, clearMustChangePassword,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
