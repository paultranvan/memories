import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { LOCALES, type ImmichStatus, type Locale, type PushTokenStatus, type ServerMeta } from '../../shared/api';
import { api, ApiError, getServerUrl, isNative } from '../api';
import { useAuth } from '../auth';
import { ErrorNote, Page } from '../components/Page';
import { errorMessage, useI18n } from '../i18n';
import { push, storedPushToken, type PushState } from '../lib/push';

const LANGUAGE_NAMES: Record<Locale, string> = { fr: 'Français', en: 'English' };

export function Settings() {
  const { t, locale, setLocale } = useI18n();
  const { user, setUser, signOut } = useAuth();
  const [displayName, setDisplayName] = useState(user?.displayName ?? '');
  const [profileSaved, setProfileSaved] = useState(false);
  const [immich, setImmich] = useState<ImmichStatus | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [immichError, setImmichError] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [passwordNote, setPasswordNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [meta, setMeta] = useState<ServerMeta | null>(null);

  const message = (err: unknown) => errorMessage(t, err instanceof ApiError ? err.code : 'generic');

  useEffect(() => {
    api.immichStatus().then(setImmich, () => setImmich({ connected: false, baseUrl: null }));
    api.meta().then(setMeta, () => setMeta(null));
  }, []);

  async function saveProfile(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      setUser(await api.updateMe({ displayName: displayName.trim() }));
      setProfileSaved(true);
    } catch (err) {
      setError(message(err));
    }
  }

  async function changeLocale(next: Locale) {
    setLocale(next);
    try {
      setUser(await api.updateMe({ locale: next }));
    } catch {
      // The language is applied on this device anyway.
    }
  }

  async function connectImmich(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setImmichError(null);
    try {
      setImmich(await api.immichConnect(baseUrl, apiKey));
      setApiKey('');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'immich_missing_permissions') {
        const missing = (err.details as { missing?: string[] } | undefined)?.missing ?? [];
        setImmichError(t('error.immich_missing_permissions', { list: missing.join(', ') }));
      } else setImmichError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function disconnectImmich() {
    try {
      await api.immichDisconnect();
      setImmich({ connected: false, baseUrl: null });
    } catch (err) {
      setImmichError(message(err));
    }
  }

  async function changePassword(e: FormEvent) {
    e.preventDefault();
    setPasswordNote(null);
    try {
      await api.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setPasswordNote({ ok: true, text: t('settings.passwordChanged') });
    } catch (err) {
      setPasswordNote({ ok: false, text: message(err) });
    }
  }

  return (
    <Page title={t('settings.title')} back="/">
      {error && <ErrorNote>{error}</ErrorNote>}

      <section className="section">
        <h2 className="section-title">{t('settings.profile')}</h2>
        <form className="card form" onSubmit={saveProfile}>
          <label className="field">
            <span>{t('login.displayName')}</span>
            <input
              required
              maxLength={60}
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value);
                setProfileSaved(false);
              }}
            />
          </label>
          <p className="field-hint">{user?.email}</p>
          <button className="button button-soft" disabled={displayName.trim() === user?.displayName}>
            {profileSaved ? t('common.saved') : t('common.save')}
          </button>
        </form>
        <div className="card form">
          <div className="field">
            <span>{t('settings.language')}</span>
            <div className="segmented" role="group">
              {LOCALES.map((l) => (
                <button key={l} type="button" className={locale === l ? 'is-active' : ''} onClick={() => changeLocale(l)}>
                  {LANGUAGE_NAMES[l]}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="section">
        <h2 className="section-title">Immich</h2>
        {immich?.connected ? (
          <div className="card form">
            <p className="note">{t('immich.connectedTo', { server: immich.baseUrl ?? '' })}</p>
            <button type="button" className="button button-ghost is-danger" onClick={disconnectImmich}>
              {t('immich.disconnect')}
            </button>
          </div>
        ) : (
          <form className="card form" onSubmit={connectImmich}>
            <p className="note">{t('immich.explain')}</p>
            <label className="field">
              <span>{t('immich.serverUrl')}</span>
              <input
                type="url"
                required
                inputMode="url"
                autoCapitalize="none"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://immich.example.org"
              />
            </label>
            <label className="field">
              <span>{t('immich.apiKey')}</span>
              <input type="password" required autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
              <span className="field-hint">{t('immich.apiKeyHint')}</span>
            </label>
            {immichError && <ErrorNote>{immichError}</ErrorNote>}
            <button className="button button-primary" disabled={busy || !immich}>
              {t('immich.connect')}
            </button>
          </form>
        )}
        {immich?.connected && immichError && <ErrorNote>{immichError}</ErrorNote>}
      </section>

      {isNative && <PushSettings />}

      <section className="section">
        <h2 className="section-title">{t('settings.password')}</h2>
        <form className="card form" onSubmit={changePassword}>
          <label className="field">
            <span>{t('settings.currentPassword')}</span>
            <input type="password" required autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
          </label>
          <label className="field">
            <span>{t('settings.newPassword')}</span>
            <input type="password" required minLength={8} autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
            <span className="field-hint">{t('settings.passwordHint')}</span>
          </label>
          {passwordNote && (passwordNote.ok ? <p className="note">{passwordNote.text}</p> : <ErrorNote>{passwordNote.text}</ErrorNote>)}
          <button className="button button-soft">{t('settings.changePassword')}</button>
        </form>
      </section>

      <section className="section">
        <button type="button" className="button button-ghost is-danger" onClick={() => void signOut()}>
          {t('settings.signOut')}
        </button>
        {isNative && <p className="field-hint">{t('settings.server', { server: getServerUrl() })}</p>}
        <p className="field-hint">
          {t('settings.about', {
            app: import.meta.env.VITE_APP_VERSION || 'dev',
            server: meta ? (serverBuild(meta) ?? t('settings.unknownVersion')) : '…',
          })}
        </p>
      </section>
    </Page>
  );
}

/** The state of push notifications on this device, and what the server says of it. */
function PushSettings() {
  const { t, locale } = useI18n();
  const state = useSyncExternalStore(push.subscribe, push.getState);
  const [server, setServer] = useState<PushTokenStatus | { failed: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const registeredAt = state.kind === 'registered' ? state.at : null;

  useEffect(() => {
    setServer(null);
    const token = storedPushToken();
    if (registeredAt === null || !token) return;
    let current = true;
    api.pushTokenStatus(token).then(
      (status) => current && setServer(status),
      (err: unknown) => current && setServer({ failed: errorMessage(t, err instanceof ApiError ? err.code : 'generic') }),
    );
    return () => {
      current = false;
    };
  }, [registeredAt]);

  async function retry() {
    setBusy(true);
    try {
      await push.retry();
    } finally {
      setBusy(false);
    }
  }

  const describe = (s: PushState): string => {
    switch (s.kind) {
      case 'registered':
        return t('push.state.registered', {
          date: new Date(s.at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }),
        });
      case 'error':
        return s.source === 'api'
          ? t('push.state.errorApi', { reason: `${errorMessage(t, s.reason)} (${s.reason})` })
          : t('push.state.errorPlugin', { reason: s.reason });
      default:
        return t(`push.state.${s.kind}`);
    }
  };

  return (
    <section className="section">
      <h2 className="section-title">{t('settings.notifications')}</h2>
      <div className="card form" data-testid="push-settings">
        {state.kind === 'error' ? <ErrorNote>{describe(state)}</ErrorNote> : <p className="note">{describe(state)}</p>}
        {state.kind === 'registered' && (
          <p className="field-hint">
            {server === null
              ? t('push.server.checking')
              : 'failed' in server
                ? t('push.server.failed', { reason: server.failed })
                : `${t(server.registered ? 'push.server.registered' : 'push.server.unknown')} ${t(
                    server.enabled ? 'push.server.enabled' : 'push.server.disabled',
                  )}`}
          </p>
        )}
        {state.kind !== 'unavailable' && (
          <button type="button" className="button button-soft" disabled={busy} onClick={() => void retry()}>
            {t('push.retry')}
          </button>
        )}
      </div>
    </section>
  );
}

/** E.g. `1f23e2a (2026-12-22)`, `dev`, or null for a server too old to say which commit it runs. */
function serverBuild(meta: ServerMeta): string | null {
  if (!meta.commit) return null;
  return meta.committedOn ? `${meta.commit} (${meta.committedOn})` : meta.commit;
}
