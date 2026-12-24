import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { MemoryDTO } from '../../shared/api';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { AudioPlayer, PhotoList, VideoPlayer } from '../components/Media';
import { KindBadge } from '../components/MemoryCard';
import { ErrorNote, Page, Spinner } from '../components/Page';
import { SharePanel } from '../components/SharePanel';
import { errorMessage, useI18n } from '../i18n';
import { formatLongDate } from '../lib/dates';
import { useNotebookTheme } from '../lib/theme';
import { invalidateTimeline } from './Timeline';

export function MemoryDetail() {
  const { id = '' } = useParams();
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const [memory, setMemory] = useState<MemoryDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sharing, setSharing] = useState(false);
  useNotebookTheme(memory?.notebookId);

  useEffect(() => {
    api.memory(id).then(setMemory, (err) => setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic')));
  }, [id, t]);

  async function remove() {
    if (!memory) return;
    setBusy(true);
    try {
      await api.deleteMemory(memory.id);
      invalidateTimeline();
      navigate(`/n/${memory.notebookId}`, { replace: true });
    } catch (err) {
      setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic'));
      setBusy(false);
    }
  }

  const photos = memory?.media.filter((m) => m.kind === 'photo') ?? [];
  const audio = memory?.media.filter((m) => m.kind === 'audio') ?? [];
  const videos = memory?.media.filter((m) => m.kind === 'video') ?? [];

  return (
    <Page
      title=""
      back={() => (window.history.length > 1 ? navigate(-1) : navigate(memory ? `/n/${memory.notebookId}` : '/'))}
      actions={
        memory && (
          <>
            <button
              type="button"
              className={`icon-button${sharing ? ' is-active' : ''}`}
              aria-label={t('share.button')}
              aria-expanded={sharing}
              onClick={() => setSharing((v) => !v)}
            >
              <Icon name="share" />
            </button>
            <button type="button" className="icon-button" aria-label={t('common.delete')} onClick={() => setConfirming(true)}>
              <Icon name="trash" />
            </button>
            <Link to={`/m/${memory.id}/edit`} className="icon-button" aria-label={t('common.edit')}>
              <Icon name="edit" />
            </Link>
          </>
        )
      }
    >
      {error && <ErrorNote>{error}</ErrorNote>}
      {!memory && !error && <Spinner />}
      {memory && (
        <article className={`detail kind-${memory.kind}`}>
          {confirming && (
            <div className="card confirm">
              <p>{t('memory.deleteConfirm')}</p>
              <div className="button-row">
                <button type="button" className="button button-danger" onClick={remove} disabled={busy}>
                  {t('common.delete')}
                </button>
                <button type="button" className="button button-ghost" onClick={() => setConfirming(false)}>
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          )}
          {sharing && <SharePanel memoryId={memory.id} title={memory.title} />}
          <p className="detail-date">{formatLongDate(memory.occurredOn, locale)}</p>
          <KindBadge kind={memory.kind} />
          {memory.title && <h2 className="detail-title">{memory.title}</h2>}
          {memory.body && <p className={memory.kind === 'quote' ? 'detail-quote' : 'detail-body'}>{memory.body}</p>}
          {audio.map((a) => (
            <AudioPlayer key={a.id} src={{ path: `/media/${a.id}/audio` }} durationMs={a.durationMs} />
          ))}
          {videos.map((v) => (
            <VideoPlayer key={v.id} media={v} />
          ))}
          <PhotoList photos={photos} />
          <footer className="detail-footer">
            {memory.tags.map((tag) => (
              <span key={tag} className="tag">
                {tag}
              </span>
            ))}
            <span className="memory-author">{t('memory.writtenBy', { name: memory.author.displayName })}</span>
          </footer>
        </article>
      )}
    </Page>
  );
}
