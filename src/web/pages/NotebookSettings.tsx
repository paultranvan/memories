import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router';
import { NOTEBOOK_THEMES, type InviteCreated, type NotebookDetail, type NotebookTheme } from '../../shared/api';
import { api, ApiError, publicOrigin } from '../api';
import { useAuth } from '../auth';
import { Icon } from '../components/Icon';
import { ErrorNote, Page, Spinner } from '../components/Page';
import { errorMessage, useI18n } from '../i18n';
import { loadThemeFonts, useNotebookTheme } from '../lib/theme';
import { invalidateTimeline } from './Timeline';

export function NotebookSettings() {
  const { id = '' } = useParams();
  const { t } = useI18n();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [notebook, setNotebook] = useState<NotebookDetail | null>(null);
  const [name, setName] = useState('');
  const [emoji, setEmoji] = useState('');
  const [invite, setInvite] = useState<InviteCreated | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirming, setConfirming] = useState<'none' | 'leave' | 'delete'>('none');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The theme the server last confirmed, the one shown but not saved yet, and
  // whether a save is under way: saves run one at a time, the latest choice wins.
  const savedTheme = useRef<NotebookTheme>('paper');
  const wantedTheme = useRef<NotebookTheme | null>(null);
  const savingTheme = useRef(false);

  useNotebookTheme(id, notebook);

  // Every tile shows its theme's own lettering.
  useEffect(() => {
    for (const theme of NOTEBOOK_THEMES) loadThemeFonts(theme);
  }, []);

  const fail = (err: unknown) => setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));

  useEffect(() => {
    api.notebook(id).then((nb) => {
      savedTheme.current = nb.theme;
      setNotebook(nb);
      setName(nb.name);
      setEmoji(nb.emoji ?? '');
    }, fail);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const isOwner = notebook?.role === 'owner';
  const inviteLink = invite ? `${publicOrigin()}/#/invite/${invite.token}` : '';

  async function rename(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const nb = await api.updateNotebook(id, name.trim(), emoji.trim() || null);
      // The theme is chosen and saved on its own: the one shown is either being
      // saved or the latest confirmed, possibly newer than this answer's.
      setNotebook((current) => ({ ...nb, theme: current?.theme ?? nb.theme }));
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  // Applied at once, then saved. A choice made while a save is under way is
  // saved after it; a failure shows the theme the server last confirmed again.
  async function chooseTheme(theme: NotebookTheme) {
    if (!notebook || theme === notebook.theme) return;
    wantedTheme.current = theme;
    setNotebook((nb) => nb && { ...nb, theme });
    setError(null);
    if (savingTheme.current) return;
    savingTheme.current = true;
    try {
      while (wantedTheme.current && wantedTheme.current !== savedTheme.current) {
        const target: NotebookTheme = wantedTheme.current;
        try {
          const nb = await api.setNotebookTheme(id, target);
          savedTheme.current = nb.theme;
          invalidateTimeline();
          setNotebook({ ...nb, theme: wantedTheme.current ?? nb.theme });
        } catch (err) {
          // A newer choice is still saved; otherwise this one is given up.
          if (wantedTheme.current !== target) continue;
          wantedTheme.current = null;
          setNotebook((nb) => nb && { ...nb, theme: savedTheme.current });
          fail(err);
        }
      }
    } finally {
      wantedTheme.current = null;
      savingTheme.current = false;
    }
  }

  async function createInvite() {
    setError(null);
    setCopied(false);
    try {
      setInvite(await api.createInvite(id));
    } catch (err) {
      fail(err);
    }
  }

  async function share() {
    const text = t('invite.shareText', { notebook: notebook?.name ?? '' });
    try {
      if (navigator.share) await navigator.share({ text, url: inviteLink });
      else {
        await navigator.clipboard.writeText(inviteLink);
        setCopied(true);
      }
    } catch {
      // Sharing was dismissed, or the clipboard is unavailable: the link stays on screen.
    }
  }

  async function removeMember(userId: string) {
    setError(null);
    try {
      await api.removeMember(id, userId);
      if (userId === user?.id) {
        invalidateTimeline();
        navigate('/', { replace: true });
      } else {
        setNotebook(await api.notebook(id));
      }
    } catch (err) {
      fail(err);
    }
  }

  async function removeNotebook() {
    setBusy(true);
    try {
      await api.deleteNotebook(id);
      invalidateTimeline();
      navigate('/', { replace: true });
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  }

  return (
    <Page title={t('notebook.settings')} back={`/n/${id}`}>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!notebook && !error && <Spinner />}
      {notebook && (
        <>
          {isOwner && (
            <section className="section">
              <h2 className="section-title">{t('notebook.details')}</h2>
              <form className="card form" onSubmit={rename}>
                <div className="field-row">
                  <label className="field field-emoji">
                    <span>{t('notebook.emoji')}</span>
                    <input value={emoji} onChange={(e) => setEmoji(e.target.value)} maxLength={8} placeholder="🧸" />
                  </label>
                  <label className="field field-grow">
                    <span>{t('notebook.name')}</span>
                    <input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
                  </label>
                </div>
                <button className="button button-soft" disabled={busy || (name === notebook.name && emoji === (notebook.emoji ?? ''))}>
                  {t('common.save')}
                </button>
              </form>
            </section>
          )}

          <section className="section">
            <h2 className="section-title">{t('theme.title')}</h2>
            <div className="theme-picker" role="radiogroup" aria-label={t('theme.title')}>
              {NOTEBOOK_THEMES.map((theme) => (
                <button
                  key={theme}
                  type="button"
                  role="radio"
                  aria-checked={notebook.theme === theme}
                  className="theme-tile"
                  data-theme={theme}
                  onClick={() => void chooseTheme(theme)}
                >
                  <span className="theme-tile-page" aria-hidden="true">
                    <span className="theme-tile-card">
                      <span className="theme-tile-sample">Aa</span>
                      <span className="theme-tile-kinds">
                        <i className="kind-first_time" />
                        <i className="kind-quote" />
                        <i className="kind-milestone" />
                        <i className="kind-moment" />
                      </span>
                    </span>
                  </span>
                  <span className="theme-tile-name">{t(`theme.name.${theme}`)}</span>
                </button>
              ))}
            </div>
            <p className="field-hint">{t('theme.explain')}</p>
          </section>

          <section className="section">
            <h2 className="section-title">{t('notebook.members')}</h2>
            <ul className="card list">
              {notebook.members.map((m) => (
                <li key={m.userId}>
                  <span className="avatar">{m.displayName.slice(0, 1).toUpperCase()}</span>
                  <span className="list-main">
                    {m.displayName}
                    {m.userId === user?.id && <span className="muted"> · {t('notebook.you')}</span>}
                  </span>
                  <span className="muted">{t(`role.${m.role}`)}</span>
                  {isOwner && m.role !== 'owner' && (
                    <button type="button" className="icon-button" aria-label={t('notebook.removeMember', { name: m.displayName })} onClick={() => removeMember(m.userId)}>
                      <Icon name="close" size={18} />
                    </button>
                  )}
                </li>
              ))}
            </ul>

            {isOwner ? (
              <div className="card form">
                <p className="note">{t('invite.explain')}</p>
                {invite ? (
                  <>
                    <input readOnly value={inviteLink} onFocus={(e) => e.target.select()} aria-label={t('invite.link')} />
                    <div className="button-row">
                      <button type="button" className="button button-primary" onClick={share}>
                        <Icon name="share" size={18} /> {copied ? t('invite.copied') : t('invite.share')}
                      </button>
                      <button type="button" className="button button-ghost" onClick={createInvite}>
                        {t('invite.another')}
                      </button>
                    </div>
                  </>
                ) : (
                  <button type="button" className="button button-primary" onClick={createInvite}>
                    <Icon name="users" size={18} /> {t('invite.create')}
                  </button>
                )}
              </div>
            ) : (
              <p className="field-hint">{t('invite.ownerOnly')}</p>
            )}
          </section>

          <section className="section">
            {confirming === 'none' &&
              (isOwner ? (
                <button type="button" className="button button-ghost is-danger" onClick={() => setConfirming('delete')}>
                  <Icon name="trash" size={18} /> {t('notebook.delete')}
                </button>
              ) : (
                <button type="button" className="button button-ghost is-danger" onClick={() => setConfirming('leave')}>
                  {t('notebook.leave')}
                </button>
              ))}
            {confirming !== 'none' && (
              <div className="card confirm">
                <p>
                  {confirming === 'delete'
                    ? t('notebook.deleteConfirm', { name: notebook.name, n: notebook.memoryCount })
                    : t('notebook.leaveConfirm', { name: notebook.name })}
                </p>
                <div className="button-row">
                  <button
                    type="button"
                    className="button button-danger"
                    disabled={busy}
                    onClick={() => (confirming === 'delete' ? removeNotebook() : user && removeMember(user.id))}
                  >
                    {confirming === 'delete' ? t('notebook.delete') : t('notebook.leave')}
                  </button>
                  <button type="button" className="button button-ghost" onClick={() => setConfirming('none')}>
                    {t('common.cancel')}
                  </button>
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </Page>
  );
}
