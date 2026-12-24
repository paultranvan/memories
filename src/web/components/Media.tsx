import { useEffect, useRef, useState } from 'react';
import type { MediaDTO } from '../../shared/api';
import { useI18n } from '../i18n';
import { formatDuration } from '../lib/dates';
import { mediaUrl, useMediaUrl, useNearViewport } from '../lib/media';
import { useScrollLock } from '../lib/scroll-lock';
import { Icon, PlayIcon } from './Icon';
import { ZoomableImage } from './ZoomableImage';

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

/**
 * Image of a video: its poster when the client sent one, over a generic tile
 * that shows through when there is none. A play badge and the duration sit on top.
 */
export function VideoThumb({ media, variant = 'thumb' }: { media: MediaDTO; variant?: 'thumb' | 'preview' }) {
  const { t } = useI18n();
  return (
    <div className="video-thumb" role="img" aria-label={t('video.label')}>
      <span className="video-generic" aria-hidden="true">
        <Icon name="video" size={28} />
      </span>
      <AuthedImage path={`/media/${media.id}/${variant}`} />
      <span className="video-badge" aria-hidden="true">
        <PlayIcon playing={false} />
        {media.durationMs !== null && <span>{formatDuration(media.durationMs)}</span>}
      </span>
    </div>
  );
}

/** Thumbnails of a memory's photos and videos: up to four tiles, the rest counted. */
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
          {p.kind === 'video' ? (
            <VideoThumb media={p} variant={shown.length === 1 ? 'preview' : 'thumb'} />
          ) : (
            <AuthedImage path={`/media/${p.id}/${shown.length === 1 ? 'preview' : 'thumb'}`} />
          )}
          {extra > 0 && i === shown.length - 1 && <span className="photo-more">+{extra}</span>}
        </div>
      ))}
    </div>
  );
}

/** Full-width photos with a full-screen view on tap, where they can be zoomed. */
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
      {open && <Lightbox key={open.id} photo={open} onClose={() => setOpen(null)} />}
    </>
  );
}

/** Full-screen view of one photo; the page behind is locked while it is open. */
function Lightbox({ photo, onClose }: { photo: MediaDTO; onClose: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useScrollLock(ref);
  // Keyboard focus moves into the dialog, so that keys reach neither the page nor the photo button behind, and comes back on close.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus({ preventScroll: true });
    return () => previous?.focus({ preventScroll: true });
  }, []);
  return (
    <div ref={ref} className="lightbox" role="dialog" aria-modal="true" tabIndex={-1}>
      <ZoomableImage
        path={`/media/${photo.id}/preview`}
        natural={photo.width && photo.height ? { width: photo.width, height: photo.height } : null}
        onDismiss={onClose}
      />
      <button type="button" className="icon-button lightbox-close" aria-label={t('common.close')} onClick={onClose}>
        <Icon name="close" />
      </button>
    </div>
  );
}

/**
 * A video shown by its poster. The file is fetched only when the user asks to
 * play it: it is protected by the session header, so it goes through an object
 * URL like audio, never a plain `src` to the API.
 */
export function VideoPlayer({ media }: { media: MediaDTO }) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  async function load() {
    setLoading(true);
    setFailed(false);
    try {
      setUrl(await mediaUrl(`/media/${media.id}/video`));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className={`video-player ${failed ? 'is-failed' : ''}`} style={{ aspectRatio: aspectRatio(media) ?? '16 / 9' }}>
      {url && !failed ? (
        <video src={url} controls playsInline autoPlay onError={() => setFailed(true)} />
      ) : (
        <button type="button" className="video-start" onClick={load} disabled={loading} aria-label={t('video.play')}>
          <span className="video-generic" aria-hidden="true">
            <Icon name="video" size={36} />
          </span>
          <AuthedImage path={`/media/${media.id}/preview`} />
          <span className="video-play" aria-hidden="true">
            <PlayIcon playing={false} />
          </span>
          {failed ? (
            <span className="video-status">{t('video.unplayable')}</span>
          ) : (
            media.durationMs !== null && <span className="video-status">{formatDuration(media.durationMs)}</span>
          )}
        </button>
      )}
    </div>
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
