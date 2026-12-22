import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AuthResponse, UserDTO } from '../shared/api';
import { api, ApiError, getToken, setToken, SIGNED_OUT_EVENT } from './api';
import { clearMediaCache } from './lib/media';
import { stopPush } from './lib/push';

interface Auth {
  /** loading: checking the stored session. offline: the server did not answer. */
  status: 'loading' | 'ready' | 'offline';
  user: UserDTO | null;
  signIn: (auth: AuthResponse) => void;
  signOut: () => Promise<void>;
  setUser: (user: UserDTO) => void;
  retry: () => void;
}

const Context = createContext<Auth | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Auth['status']>(getToken() ? 'loading' : 'ready');
  const [user, setUser] = useState<UserDTO | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!getToken()) return;
    let alive = true;
    setStatus('loading');
    api.me().then(
      (me) => {
        if (!alive) return;
        setUser(me);
        setStatus('ready');
      },
      (err) => {
        if (!alive) return;
        // A refused session was already cleared by the API client.
        setStatus(err instanceof ApiError && err.status === 401 ? 'ready' : 'offline');
      },
    );
    return () => {
      alive = false;
    };
  }, [attempt]);

  useEffect(() => {
    const onSignedOut = () => {
      // The session is gone: the server cannot be told, the device still drops its token.
      void stopPush(false);
      clearMediaCache();
      setUser(null);
      setStatus('ready');
    };
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
  }, []);

  const signIn = useCallback((auth: AuthResponse) => {
    setToken(auth.token);
    setUser(auth.user);
    setStatus('ready');
  }, []);

  const signOut = useCallback(async () => {
    await stopPush(true);
    try {
      await api.logout();
    } catch {
      // The session is dropped on this device whatever the server says.
    }
    setToken(null);
    clearMediaCache();
    setUser(null);
  }, []);

  const value = useMemo<Auth>(
    () => ({ status, user, signIn, signOut, setUser, retry: () => setAttempt((n) => n + 1) }),
    [status, user, signIn, signOut],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useAuth(): Auth {
  const value = useContext(Context);
  if (!value) throw new Error('useAuth outside AuthProvider');
  return value;
}
