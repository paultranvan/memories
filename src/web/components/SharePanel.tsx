import { useEffect, useState } from 'react';
import { DEFAULT_SHARE_DAYS, SHARE_DURATIONS_DAYS, type PublicShare } from '../../shared/api';
import { api, ApiError, publicOrigin } from '../api';
import { errorMessage, useI18n } from '../i18n';
import type { MessageKey } from '../i18n/fr';
import { Icon } from './Icon';
import { ErrorNote, Spinner } from './Page';

/** Opens one memory to people without an account, through a public link. */
export function SharePanel({ memoryId, title }: { memoryId: string; title: string }) {
  const { t, locale } = useI18n();
  // undefined: still loading; null: not shared.
  const [share, setShare] = useState<PublicShare | null | undefined>(undefined);
  const [temporary, setTemporary] = useState(true);
  const [days, setDays] = useState<number>(DEFAULT_SHARE_DAYS);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fail = (err: unknown) => setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));

  useEffect(() => {
    let current = true;
    api.memoryShare(memoryId).then(
      (s) => current && setShare(s),
      (err) => {
        if (!current) return;
        setShare(null);
        fail(err);
      },
    );
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memoryId]);

  const link = share ? `${publicOrigin()}/s/${share.token}` : '';

  async function create() {
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      setShare(await api.shareMemory(memoryId, temporary ? days : null));
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    setBusy(true);
    setError(null);
    try {
      await api.unshareMemory(memoryId);
      setShare(null);
      setCopied(false);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    try {
      if (navigator.share) await navigator.share({ title: title || undefined, url: link });
      else {
        await navigator.clipboard.writeText(link);
        setCopied(true);
      }
    } catch {
      // Sharing was dismissed, or the clipboard is unavailable: the link stays on screen.
    }
  }

  return (
    <div className="card form share-panel">
      {error && <ErrorNote>{error}</ErrorNote>}
      {share === undefined && <Spinner />}
      {share === null && (
        <>
          <p className="note">{t('share.explain')}</p>
          <label className="checkbox">
            <input type="checkbox" checked={temporary} onChange={(e) => setTemporary(e.target.checked)} />
            <span>{t('share.temporary')}</span>
          </label>
          {temporary && (
            <label className="field">
              <span>{t('share.duration')}</span>
              <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                {SHARE_DURATIONS_DAYS.map((d) => (
                  <option key={d} value={d}>
                    {t(`share.days.${d}` as MessageKey)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button type="button" className="button button-primary" onClick={create} disabled={busy}>
            <Icon name="link" size={18} /> {t('share.create')}
          </button>
        </>
      )}
      {share && (
        <>
          <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label={t('share.link')} />
          <p className="field-hint">
            {share.expiresAt === null
              ? t('share.noEnd')
              : t('share.validUntil', {
                  date: new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(new Date(share.expiresAt)),
                })}
          </p>
          <div className="button-row">
            <button type="button" className="button button-primary" onClick={send}>
              <Icon name="share" size={18} /> {copied ? t('share.copied') : t('share.share')}
            </button>
            <button type="button" className="button button-ghost is-danger" onClick={stop} disabled={busy}>
              {t('share.stop')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
