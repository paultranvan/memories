import { useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import type { NotebookSummary, OnThisDayItem } from '../../shared/api';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { MemoryCard } from '../components/MemoryCard';
import { NotebookList } from '../components/NotebookList';
import { ErrorNote, Page, Spinner } from '../components/Page';
import { errorMessage, useI18n } from '../i18n';
import { today } from '../lib/dates';
import { sharedFiles } from '../lib/share-target';
import { rememberNotebooks } from '../lib/theme';

/** Extracts the token from a pasted invitation link (or a bare token). */
export function inviteTokenFrom(input: string): string | null {
  const match = /(?:invite\/)?([A-Za-z0-9_-]{20,200})\s*$/.exec(input.trim());
  return match ? match[1]! : null;
}

export function Home() {
  const { t, tn } = useI18n();
  const navigate = useNavigate();
  const [notebooks, setNotebooks] = useState<NotebookSummary[] | null>(null);
  const [recalls, setRecalls] = useState<OnThisDayItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [panel, setPanel] = useState<'none' | 'create' | 'join'>('none');
  const [name, setName] = useState('');
  const [emoji, setEmoji] = useState('');
  const [invite, setInvite] = useState('');
  const [busy, setBusy] = useState(false);

  // Files shared from another app while signed out wait for the sign-in, which lands here.
  const shared = sharedFiles().length > 0;

  useEffect(() => {
    if (shared) return;
    api.notebooks().then((list) => {
      rememberNotebooks(list);
      setNotebooks(list);
    }, (err) => setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic')));
    api.onThisDay(today()).then(setRecalls, () => setRecalls([]));
  }, [t, shared]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const nb = await api.createNotebook(name.trim(), emoji.trim() || null);
      navigate(`/n/${nb.id}`);
    } catch (err) {
      setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));
      setBusy(false);
    }
  }

  function join(e: FormEvent) {
    e.preventDefault();
    const token = inviteTokenFrom(invite);
    if (token) navigate(`/invite/${token}`);
    else setError(t('error.invite_invalid'));
  }

  if (shared) return <Navigate to="/share" replace />;

  return (
    <Page
      title={<span className="brand">Memories</span>}
      actions={
        <Link to="/settings" className="icon-button" aria-label={t('settings.title')}>
          <Icon name="settings" />
        </Link>
      }
    >
      {error && <ErrorNote>{error}</ErrorNote>}

      {recalls.length > 0 && (
        <section className="section">
          <h2 className="section-title">{t('home.onThisDay')}</h2>
          <div className="timeline">
            {recalls.map((r) => (
              <MemoryCard
                key={r.memory.id}
                memory={r.memory}
                caption={`${tn('home.yearsAgo', r.yearsAgo)} · ${r.notebookName}`}
              />
            ))}
          </div>
        </section>
      )}

      <section className="section">
        <h2 className="section-title">{t('home.notebooks')}</h2>
        {!notebooks && !error && <Spinner />}
        {notebooks?.length === 0 && <p className="empty">{t('home.empty')}</p>}
        {notebooks && <NotebookList notebooks={notebooks} />}

        {panel === 'none' && (
          <div className="button-row">
            <button type="button" className="button button-primary" onClick={() => setPanel('create')}>
              <Icon name="plus" size={18} /> {t('home.newNotebook')}
            </button>
            <button type="button" className="button button-soft" onClick={() => setPanel('join')}>
              <Icon name="link" size={18} /> {t('home.join')}
            </button>
          </div>
        )}
        {panel === 'create' && (
          <form className="card form" onSubmit={create}>
            <div className="field-row">
              <label className="field field-emoji">
                <span>{t('notebook.emoji')}</span>
                <input value={emoji} onChange={(e) => setEmoji(e.target.value)} maxLength={8} placeholder="🧸" />
              </label>
              <label className="field field-grow">
                <span>{t('notebook.name')}</span>
                <input
                  required
                  autoFocus
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('notebook.namePlaceholder')}
                />
              </label>
            </div>
            <div className="button-row">
              <button className="button button-primary" disabled={busy}>
                {t('common.create')}
              </button>
              <button type="button" className="button button-ghost" onClick={() => setPanel('none')}>
                {t('common.cancel')}
              </button>
            </div>
          </form>
        )}
        {panel === 'join' && (
          <form className="card form" onSubmit={join}>
            <label className="field">
              <span>{t('home.joinLabel')}</span>
              <input required autoFocus value={invite} onChange={(e) => setInvite(e.target.value)} autoCapitalize="none" />
            </label>
            <div className="button-row">
              <button className="button button-primary">{t('home.joinAction')}</button>
              <button type="button" className="button button-ghost" onClick={() => setPanel('none')}>
                {t('common.cancel')}
              </button>
            </div>
          </form>
        )}
      </section>
    </Page>
  );
}
