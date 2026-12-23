import { useEffect, useState, useSyncExternalStore } from 'react';
import { Navigate, useNavigate } from 'react-router';
import type { NotebookSummary } from '../../shared/api';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { NotebookList } from '../components/NotebookList';
import { ErrorNote, Page, Spinner } from '../components/Page';
import { errorMessage, useI18n } from '../i18n';
import { dropSharedFiles, sharedFiles, subscribeToSharedFiles } from '../lib/share-target';

/** Route /share: audio files shared from another app wait for a notebook to be chosen. */
export function Share() {
  const { t, tn } = useI18n();
  const navigate = useNavigate();
  const files = useSyncExternalStore(subscribeToSharedFiles, sharedFiles);
  const [notebooks, setNotebooks] = useState<NotebookSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const waiting = files.length > 0;

  useEffect(() => {
    if (!waiting) return;
    // A late answer must not act once the page is left (Cancel, back, another link).
    let active = true;
    api.notebooks().then(
      (list) => {
        if (!active) return;
        // Only one place to go: straight to its form.
        if (list.length === 1) navigate(`/n/${list[0]!.id}/new`, { replace: true });
        else setNotebooks(list);
      },
      (err) => {
        if (active) setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));
      },
    );
    return () => {
      active = false;
    };
  }, [waiting, navigate, t]);

  if (!waiting) return <Navigate to="/" replace />;

  function cancel() {
    dropSharedFiles();
    navigate('/', { replace: true });
  }

  return (
    <Page title={t('share.title')} back={cancel}>
      <section className="section">
        <h2 className="section-title">{tn('share.received', files.length)}</h2>
        <ul className="share-files">
          {files.map((file, i) => (
            <li key={`${i}-${file.name}`}>
              <Icon name="mic" size={16} /> {file.name || t('audio.recording')}
            </li>
          ))}
        </ul>
      </section>
      <section className="section">
        <h2 className="section-title">{t('share.pick')}</h2>
        {error && <ErrorNote>{error}</ErrorNote>}
        {!notebooks && !error && <Spinner />}
        {notebooks?.length === 0 && <p className="empty">{t('share.noNotebook')}</p>}
        {notebooks && <NotebookList notebooks={notebooks} linkTo={(id) => `/n/${id}/new`} />}
        <div className="button-row">
          <button type="button" className="button button-ghost" onClick={cancel}>
            {t('common.cancel')}
          </button>
        </div>
      </section>
    </Page>
  );
}
