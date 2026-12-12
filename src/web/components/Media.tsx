import { useEffect, useRef, useState } from 'react';
import type { MediaDTO } from '../../shared/api';
import { useI18n } from '../i18n';
import { formatDuration } from '../lib/dates';
import { mediaUrl, useMediaUrl, useNearViewport } from '../lib/media';
import { Icon, PlayIcon } from './Icon';

/** A protected image, fetched when it comes near the viewport. */
export function AuthedImage({ path, alt = '', className }: { path: string; alt?: string; className?: string }) {
  const [ref, near] = useNearViewport<HTMLDivElement>();
  const { url, failed } = useMediaUrl(near ? path : null);
  return (
    <div ref={ref} className={`authed-image ${className ?? ''} ${url ? 'is-loaded' : ''} ${failed ? 'is-failed' : ''}`}>
      {url && <img src={url} alt={alt} draggable={false} />}
    </div>
  );
}

function aspectRatio(media: MediaDTO): string | undefined {
  return media.width && media.height ? `${media.width} / ${media.height}` : undefined;
}

/** Thumbnails of a memory's photos: up to four tiles, the rest counted. */
export function PhotoGrid({ photos }: { photos: MediaDTO[] }) {
  if (photos.length === 0) return null;
  const shown = photos.slice(0, 4);
  const extra = photos.length - shown.length;
  return (
    <div className={`photo-grid count-${shown.length}`}>
      {shown.map((p, i) => (
        <div
          key={p.id}
          className="photo-tile"
          style={shown.length === 1 ? { aspectRatio: aspectRatio(p) } : undefined}
        >
          <AuthedImage path={`/media/${p.id}/${shown.length === 1 ? 'preview' : 'thumb'}`} />
          {extra > 0 && i === shown.length - 1 && <span className="photo-more">+{extra}</span>}
        </div>
      ))}
    </div>
  );
}

/** Full-width photos with a full-screen view on tap. */
export function PhotoList({ photos }: { photos: MediaDTO[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState<MediaDTO | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <>
      <div className="photo-list">
        {photos.map((p) => (
          <figure key={p.id} className="photo-figure">
            <button type="button" className="photo-open" style={{ aspectRatio: aspectRatio(p) }} onClick={() => setOpen(p)}>
              <AuthedImage path={`/media/${p.id}/preview`} />
            </button>
            {p.immichUrl && (
              <figcaption>
                <a href={p.immichUrl} target="_blank" rel="noreferrer noopener">
                  <Icon name="external" size={14} /> {t('media.openInImmich')}
                </a>
              </figcaption>
            )}
          </figure>
        ))}
      </div>
      {open && (
        <div className="lightbox" role="dialog" aria-modal="true" onClick={() => setOpen(null)}>
          <AuthedImage path={`/media/${open.id}/preview`} />
          <button type="button" className="icon-button lightbox-close" aria-label={t('common.close')}>
            <Icon name="close" />
          </button>
        </div>
      )}
    </>
  );
}

/**
 * Plays an audio clip. `src` is either a protected API path (fetched on first
 * play) or a local object URL. The stored duration is shown because recordings
 * made by the browser carry none.
 */
export function AudioPlayer({ src, durationMs }: { src: { path: string } | { url: string }; durationMs: number | null }) {
  const { t } = useI18n();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [url, setUrl] = useState<string | null>('url' in src ? src.url : null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [measured, setMeasured] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const total = durationMs ?? measured;

  async function toggle() {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
      return;
    }
    try {
      if (!url && 'path' in src) {
        const loaded = await mediaUrl(src.path);
        setUrl(loaded);
        audio.src = loaded;
      }
      await audio.play();
    } catch {
      setFailed(true);
    }
  }

  return (
    <div
      className={`audio-player ${failed ? 'is-failed' : ''}`}
      // Inside a memory card the player sits in a link: playing must not open the memory.
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
    >
      <button type="button" className="audio-button" onClick={toggle} aria-label={playing ? t('audio.pause') : t('audio.play')}>
        <PlayIcon playing={playing} />
      </button>
      <div className="audio-track" aria-hidden="true">
        <div className="audio-progress" style={{ width: total ? `${Math.min(100, (position / total) * 100)}%` : '0%' }} />
      </div>
      <span className="audio-time">
        {failed ? t('audio.unplayable') : formatDuration(playing || position > 0 ? position : (total ?? 0))}
      </span>
      <audio
        ref={audioRef}
        src={url ?? undefined}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setPosition(0);
        }}
        onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime * 1000)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d)) setMeasured(d * 1000);
        }}
        onError={() => url && setFailed(true)}
      />
    </div>
  );
}
