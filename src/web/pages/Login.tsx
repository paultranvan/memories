import { useEffect, useState, type FormEvent } from 'react';
import type { ServerMeta } from '../../shared/api';
import { api, ApiError, getServerUrl, isNative, setServerUrl } from '../api';
import { useAuth } from '../auth';
import { ErrorNote, Spinner } from '../components/Page';
import { errorMessage, useI18n } from '../i18n';

interface Props {
  /** Invitation carried through sign-up: the new account joins the notebook at once. */
  inviteToken?: string;
  onDone?: (how: 'login' | 'register') => void;
}

export function Login({ inviteToken, onDone }: Props) {
  const { t, locale } = useI18n();
  const { signIn } = useAuth();
  const [serverInput, setServerInput] = useState(getServerUrl());
  const [meta, setMeta] = useState<ServerMeta | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsServer = isNative && !meta;
  const canRegister = meta?.registration === 'open' || meta?.registration === 'bootstrap' || !!inviteToken;

  async function loadMeta() {
    setMetaError(null);
    try {
      const m = await api.meta();
      if (m.name !== 'memories') throw new ApiError(0, 'not_memories');
      setMeta(m);
      if (m.registration === 'bootstrap' || inviteToken) setMode('register');
    } catch {
      setMeta(null);
      setMetaError(t('login.serverUnreachable'));
    }
  }

  useEffect(() => {
    if (!isNative || getServerUrl()) void loadMeta();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function connect(e: FormEvent) {
    e.preventDefault();
    let url = serverInput.trim();
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
    setServerUrl(url);
    setServerInput(url);
    setBusy(true);
    await loadMeta();
    setBusy(false);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const auth =
        mode === 'login'
          ? await api.login(email, password)
          : await api.register({ email, password, displayName, locale, inviteToken });
      signIn(auth);
      onDone?.(mode);
    } catch (err) {
      setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login-brand">
        <img src="./icon.svg" alt="" width="64" height="64" />
        <h1>Memories</h1>
        <p>{t('login.tagline')}</p>
      </div>

      {needsServer ? (
        <form className="card form" onSubmit={connect}>
          <label className="field">
            <span>{t('login.server')}</span>
            <input
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              required
              value={serverInput}
              onChange={(e) => setServerInput(e.target.value)}
              placeholder="https://memories.example.org"
            />
            <span className="field-hint">{t('login.serverHint')}</span>
          </label>
          {metaError && <ErrorNote>{metaError}</ErrorNote>}
          <button className="button button-primary button-block" disabled={busy}>
            {t('login.connect')}
          </button>
        </form>
      ) : !meta ? (
        metaError ? (
          <div className="card form">
            <ErrorNote>{metaError}</ErrorNote>
            <button type="button" className="button button-soft button-block" onClick={() => void loadMeta()}>
              {t('common.retry')}
            </button>
          </div>
        ) : (
          <Spinner />
        )
      ) : (
        <form className="card form" onSubmit={submit}>
          {meta.registration === 'bootstrap' && <p className="note">{t('login.firstAccount')}</p>}
          {canRegister && meta.registration !== 'bootstrap' && (
            <div className="segmented" role="group">
              <button type="button" className={mode === 'login' ? 'is-active' : ''} onClick={() => setMode('login')}>
                {t('login.signIn')}
              </button>
              <button type="button" className={mode === 'register' ? 'is-active' : ''} onClick={() => setMode('register')}>
                {t('login.createAccount')}
              </button>
            </div>
          )}
          {mode === 'register' && (
            <label className="field">
              <span>{t('login.displayName')}</span>
              <input
                required
                maxLength={60}
                autoComplete="name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t('login.displayNamePlaceholder')}
              />
            </label>
          )}
          <label className="field">
            <span>{t('login.email')}</span>
            <input
              type="email"
              required
              autoComplete="email"
              autoCapitalize="none"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label className="field">
            <span>{t('login.password')}</span>
            <input
              type="password"
              required
              minLength={mode === 'register' ? 8 : 1}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {mode === 'register' && <span className="field-hint">{t('login.passwordHint')}</span>}
          </label>
          {error && <ErrorNote>{error}</ErrorNote>}
          <button className="button button-primary button-block" disabled={busy}>
            {mode === 'login' ? t('login.signIn') : t('login.createAccount')}
          </button>
          {!canRegister && <p className="field-hint">{t('login.inviteOnly')}</p>}
          {isNative && (
            <button type="button" className="link-button" onClick={() => setMeta(null)}>
              {t('login.changeServer', { server: getServerUrl() })}
            </button>
          )}
        </form>
      )}
    </div>
  );
}
