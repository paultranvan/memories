import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { MEMORY_KINDS, type ImmichAsset, type MediaDTO, type MemoryKind } from '../../shared/api';
import { api, ApiError, isNative, type VideoMeta } from '../api';
import { AudioRecorder, canRecord, type Recording } from '../components/AudioRecorder';
import { Icon, PlayIcon } from '../components/Icon';
import { ImmichPicker, ImmichVideoBadge } from '../components/ImmichPicker';
import { AudioPlayer, AuthedImage, VideoThumb } from '../components/Media';
import { ErrorNote, Page, Spinner } from '../components/Page';
import { errorMessage, useI18n } from '../i18n';
import { probeAudioDuration, withAudioType } from '../lib/audio-files';
import { formatDuration, today } from '../lib/dates';
import type { VideoCompressionFailure } from '../lib/compress-video';
import { takeSharedFiles } from '../lib/share-target';
import { useNotebookTheme, useThemeText } from '../lib/theme';
import { probeVideo } from '../lib/video';
import { invalidateTimeline } from './Timeline';

// Media chosen in the form but not sent yet: everything is saved in one go.
type Pending =
  | { key: string; type: 'photo'; file: File; url: string }
  | { key: string; type: 'audio'; blob: Blob; url: string; durationMs: number | undefined }
  // `url` is the poster's local preview, empty when none could be drawn.
  | { key: string; type: 'video'; file: File; url: string; meta: VideoMeta }
  | { key: string; type: 'immich'; asset: ImmichAsset };

// A camera button only makes sense on a phone or a tablet.
const canTakePhoto = isNative || window.matchMedia?.('(pointer: coarse)').matches === true;

let pendingCounter = 0;
const nextKey = () => `p${++pendingCounter}`;

/** Creates a memory in notebook `:id` (route /n/:id/new) or edits memory `:id` (route /m/:id/edit). */
export function MemoryEditor({ mode }: { mode: 'create' | 'edit' }) {
  const { id = '' } = useParams();
  const { t } = useI18n();
  const tt = useThemeText();
  const navigate = useNavigate();

  const [notebookId, setNotebookId] = useState(mode === 'create' ? id : '');
  const [ready, setReady] = useState(mode === 'create');
  const [kind, setKind] = useState<MemoryKind>('moment');
  const [occurredOn, setOccurredOn] = useState(today());
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [knownTags, setKnownTags] = useState<string[]>([]);
  const [existing, setExisting] = useState<MediaDTO[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [immichConnected, setImmichConnected] = useState(false);
  const [picking, setPicking] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const photoInput = useRef<HTMLInputElement | null>(null);
  const cameraInput = useRef<HTMLInputElement | null>(null);
  const audioInput = useRef<HTMLInputElement | null>(null);
  const videoInput = useRef<HTMLInputElement | null>(null);
  const [probing, setProbing] = useState(0);
  // The video being compressed before it joins the form, and how far along it is.
  const [compressing, setCompressing] = useState<{ name: string; percent: number } | null>(null);
  const compression = useRef<AbortController | null>(null);
  const savedId = useRef<string | null>(mode === 'edit' ? id : null);
  useNotebookTheme(notebookId || undefined);
  // The server's upload limit: a larger file is refused when chosen, never sent.
  const [maxUploadBytes, setMaxUploadBytes] = useState<number | null>(null);

  useEffect(() => {
    api.meta().then((m) => setMaxUploadBytes(m.maxUploadBytes), () => {});
  }, []);

  /** Whether a chosen file can be sent; says why not when it cannot. */
  function fits(file: Blob): boolean {
    if (maxUploadBytes === null || file.size <= maxUploadBytes) return true;
    const name = file instanceof File && file.name ? file.name : t('audio.recording');
    setError(t('error.fileTooLarge', { name, max: Math.floor(maxUploadBytes / (1024 * 1024)) }));
    return false;
  }

  useEffect(() => {
    if (mode !== 'edit') return;
    api.memory(id).then(
      (m) => {
        setNotebookId(m.notebookId);
        setKind(m.kind);
        setOccurredOn(m.occurredOn);
        setTitle(m.title);
        setBody(m.body);
        setTags(m.tags);
        setExisting(m.media);
        setReady(true);
      },
      (err) => setError(errorMessage(t, err instanceof ApiError ? err.code : 'generic')),
    );
  }, [mode, id, t]);

  useEffect(() => {
    if (!notebookId) return;
    api.notebook(notebookId).then((nb) => setKnownTags(nb.tags.map((x) => x.tag)), () => {});
  }, [notebookId]);

  useEffect(() => {
    api.immichStatus().then((s) => setImmichConnected(s.connected), () => {});
  }, []);

  // Local previews are released when the form goes away, and a compression under way is stopped.
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  useEffect(
    () => () => {
      compression.current?.abort();
      for (const p of pendingRef.current) if (p.type !== 'immich' && p.url) URL.revokeObjectURL(p.url);
    },
    [],
  );

  const suggestions = useMemo(() => {
    const taken = new Set(tags.map((x) => x.toLowerCase()));
    const typed = tagInput.trim().toLowerCase();
    return knownTags.filter((x) => !taken.has(x.toLowerCase()) && (!typed || x.toLowerCase().includes(typed))).slice(0, 8);
  }, [knownTags, tags, tagInput]);

  function addTag(raw: string) {
    const tag = raw.trim().replace(/\s+/g, ' ').slice(0, 40);
    if (tag && tags.length < 12 && !tags.some((x) => x.toLowerCase() === tag.toLowerCase())) setTags([...tags, tag]);
    setTagInput('');
  }

  function addPhotos(files: FileList | null) {
    // A FileList is live: the input is reset right after this call, which empties
    // it before React runs the updater below. Copy the files and build the items now.
    const added = Array.from(files ?? []).filter(fits).map((file) => ({
      key: nextKey(),
      type: 'photo' as const,
      file,
      url: URL.createObjectURL(file),
    }));
    if (added.length > 0) setPending((prev) => [...prev, ...added]);
  }

  function addRecording({ blob, durationMs }: Recording) {
    if (!fits(blob)) return;
    setPending((prev) => [...prev, { key: nextKey(), type: 'audio', blob, url: URL.createObjectURL(blob), durationMs }]);
  }

  // Imported or shared files join the form at once; their duration, unknown,
  // is read on the side and filled in when known (it never holds the form).
  function addAudioFiles(files: File[]) {
    const added = files.map(withAudioType).filter(fits).map((blob) => ({
      key: nextKey(),
      type: 'audio' as const,
      blob,
      url: URL.createObjectURL(blob),
      durationMs: undefined,
    }));
    if (added.length === 0) return;
    setPending((prev) => [...prev, ...added]);
    for (const item of added) {
      void probeAudioDuration(item.url).then((durationMs) => {
        if (durationMs === undefined) return;
        setPending((prev) => prev.map((p) => (p.key === item.key && p.type === 'audio' ? { ...p, durationMs } : p)));
      });
    }
  }

  // Audio shared from another app (route /share) is taken once, when the form opens.
  useEffect(() => {
    if (mode !== 'create') return;
    const shared = takeSharedFiles();
    if (shared.length > 0) addAudioFiles(shared);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Each video is compressed on the device, then read (duration, size, poster
  // frame) before it joins the form. One that the device cannot compress is
  // refused; one whose poster cannot be drawn is still added, without it.
  async function addVideos(files: File[]) {
    if (files.length === 0) return;
    const { signal } = (compression.current = new AbortController());
    setProbing((n) => n + 1);
    try {
      // The encoder is a large module, fetched the first time a video is chosen.
      const { compressVideo } = await import('../lib/compress-video').catch(() => ({ compressVideo: null }));
      if (!compressVideo) {
        setError(t('error.network'));
        return;
      }
      for (const file of files) {
        if (signal.aborted) return;
        const name = file.name || t('video.label');
        setCompressing({ name, percent: 0 });
        try {
          const light = await compressVideo(file, {
            maxBytes: maxUploadBytes,
            signal,
            onProgress: (ratio) => {
              const percent = Math.floor(ratio * 100);
              setCompressing((now) => (now && now.percent === percent ? now : { name, percent }));
            },
          });
          if (!fits(light.file)) continue;
          const meta = await probeVideo(light.file);
          meta.durationMs ??= light.durationMs;
          if (signal.aborted) return;
          const url = meta.poster ? URL.createObjectURL(meta.poster) : '';
          setPending((prev) => [...prev, { key: nextKey(), type: 'video', file: light.file, url, meta }]);
        } catch (err) {
          const reason: VideoCompressionFailure = (err as { reason?: VideoCompressionFailure }).reason ?? 'unsupported';
          if (reason === 'canceled') return;
          if (reason === 'too_long') setError(t('error.videoTooLong', { name, max: Math.floor((maxUploadBytes ?? 0) / (1024 * 1024)) }));
          else setError(t(reason === 'unreadable' ? 'error.videoUnreadable' : 'error.videoNotCompressed', { name }));
        }
      }
    } finally {
      setProbing((n) => n - 1);
      setCompressing(null);
      if (compression.current?.signal === signal) compression.current = null;
    }
  }

  function cancelCompression() {
    compression.current?.abort();
    compression.current = null;
    setCompressing(null);
  }

  function dropPending(key: string) {
    setPending((prev) => {
      const item = prev.find((p) => p.key === key);
      if (item && item.type !== 'immich' && item.url) URL.revokeObjectURL(item.url);
      return prev.filter((p) => p.key !== key);
    });
  }

  const keptMedia = existing.filter((m) => !removed.includes(m.id));
  const isEmpty = !title.trim() && !body.trim() && keptMedia.length === 0 && pending.length === 0;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (isEmpty) {
      setError(t('memory.emptyError'));
      return;
    }
    setError(null);
    setProgress(t('memory.saving'));
    let sending = false;
    const input = { kind, title: title.trim(), body: body.trim(), occurredOn, tags: tagInput.trim() ? [...tags, tagInput.trim()] : tags };
    try {
      // If a first attempt created the memory and then failed on a file, a
      // retry updates that memory instead of creating a second one.
      const memory = savedId.current
        ? await api.updateMemory(savedId.current, input)
        : await api.createMemory(notebookId, input);
      savedId.current = memory.id;
      invalidateTimeline();

      for (const mediaId of removed) await api.deleteMedia(mediaId);
      setExisting((prev) => prev.filter((m) => !removed.includes(m.id)));
      setRemoved([]);

      const uploads = pending.filter((p) => p.type !== 'immich');
      const links = pending.filter((p) => p.type === 'immich');
      let done = 0;
      for (const item of uploads) {
        setProgress(t('memory.uploading', { done: ++done, total: uploads.length }));
        sending = true;
        if (item.type === 'photo') await api.uploadMedia(memory.id, item.file, 'photo');
        else if (item.type === 'audio') await api.uploadMedia(memory.id, item.blob, 'audio', item.durationMs);
        else if (item.type === 'video') await api.uploadVideo(memory.id, item.file, item.meta);
        // Sent: a retry must not send it twice.
        setPending((prev) => prev.filter((p) => p.key !== item.key));
        sending = false;
      }
      if (links.length > 0) {
        setProgress(t('memory.linking'));
        await api.linkImmich(memory.id, links.map((l) => l.asset.id));
        setPending((prev) => prev.filter((p) => p.type !== 'immich'));
      }
      navigate(`/m/${memory.id}`, { replace: true });
    } catch (err) {
      setProgress(null);
      const code = err instanceof ApiError ? err.code : 'generic';
      // The memory itself was saved, so the server answers: a file that could
      // not be sent (too large for a proxy, a cut connection) is not "server down".
      setError(sending && code === 'network' ? t('error.uploadFailed') : errorMessage(t, code));
    }
  }

  const backTo = mode === 'edit' ? `/m/${id}` : `/n/${id}`;
  if (!ready) {
    return (
      <Page title={t('memory.edit')} back={backTo}>
        {error ? <ErrorNote>{error}</ErrorNote> : <Spinner />}
      </Page>
    );
  }

  const pendingAssetIds = pending.flatMap((p) => (p.type === 'immich' ? [p.asset.id] : []));

  return (
    <Page title={mode === 'create' ? t('memory.new') : t('memory.edit')} back={backTo}>
      <form className="form editor" onSubmit={save}>
        <div className="kind-picker" role="radiogroup" aria-label={t('memory.kind')}>
          {MEMORY_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={kind === k}
              className={`kind-option kind-${k} ${kind === k ? 'is-active' : ''}`}
              onClick={() => setKind(k)}
            >
              <Icon name={k} size={20} />
              <span>{tt(`kind.${k}`)}</span>
            </button>
          ))}
        </div>

        <label className="field">
          <span>{t('memory.date')}</span>
          <input type="date" required max="9999-12-31" value={occurredOn} onChange={(e) => setOccurredOn(e.target.value)} />
        </label>

        <label className="field">
          <span>{t('memory.title')}</span>
          <input maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t(`memory.titlePlaceholder.${kind}`)} />
        </label>

        <label className="field">
          <span>{kind === 'quote' ? t('memory.quoteLabel') : t('memory.body')}</span>
          <textarea
            rows={kind === 'quote' ? 3 : 5}
            maxLength={20000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={t(`memory.bodyPlaceholder.${kind}`)}
            className={kind === 'quote' ? 'is-quote' : ''}
          />
        </label>

        <div className="field">
          <span>{t('memory.media')}</span>
          {(keptMedia.length > 0 || pending.length > 0) && (
            <div className="editor-media">
              <div className="editor-photos">
                {keptMedia
                  .filter((m) => m.kind === 'photo' || m.kind === 'video')
                  .map((m) => (
                    <div key={m.id} className="editor-photo">
                      {m.kind === 'video' ? <VideoThumb media={m} /> : <AuthedImage path={`/media/${m.id}/thumb`} />}
                      <button type="button" className="remove" aria-label={t('common.remove')} onClick={() => setRemoved([...removed, m.id])}>
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  ))}
                {pending.map((p) =>
                  p.type === 'audio' ? null : (
                    <div key={p.key} className="editor-photo">
                      {p.type === 'photo' ? (
                        <div className="authed-image is-loaded">
                          <img src={p.url} alt="" />
                        </div>
                      ) : p.type === 'video' ? (
                        <div className="video-thumb" role="img" aria-label={t('video.label')}>
                          <span className="video-generic" aria-hidden="true">
                            <Icon name="video" size={28} />
                          </span>
                          {p.url && (
                            <div className="authed-image is-loaded">
                              <img src={p.url} alt="" />
                            </div>
                          )}
                          <span className="video-badge" aria-hidden="true">
                            <PlayIcon playing={false} />
                            {p.meta.durationMs !== undefined && <span>{formatDuration(p.meta.durationMs)}</span>}
                          </span>
                        </div>
                      ) : (
                        <>
                          <AuthedImage path={`/immich/assets/${p.asset.id}/thumbnail`} />
                          {p.asset.kind === 'video' && <ImmichVideoBadge durationMs={p.asset.durationMs} />}
                        </>
                      )}
                      <button type="button" className="remove" aria-label={t('common.remove')} onClick={() => dropPending(p.key)}>
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  ),
                )}
              </div>
              {keptMedia
                .filter((m) => m.kind === 'audio')
                .map((m) => (
                  <div key={m.id} className="editor-audio">
                    <AudioPlayer src={{ path: `/media/${m.id}/audio` }} durationMs={m.durationMs} />
                    <button type="button" className="icon-button" aria-label={t('common.remove')} onClick={() => setRemoved([...removed, m.id])}>
                      <Icon name="trash" size={18} />
                    </button>
                  </div>
                ))}
              {pending.map((p) =>
                p.type !== 'audio' ? null : (
                  <div key={p.key} className="editor-audio">
                    <AudioPlayer src={{ url: p.url }} durationMs={p.durationMs ?? null} />
                    <button type="button" className="icon-button" aria-label={t('common.remove')} onClick={() => dropPending(p.key)}>
                      <Icon name="trash" size={18} />
                    </button>
                  </div>
                ),
              )}
            </div>
          )}
          {compressing && (
            <div className="editor-compressing" role="status">
              <span>{t('video.compressing', compressing)}</span>
              <progress max={100} value={compressing.percent} />
              <button type="button" className="link-button" onClick={cancelCompression}>
                {t('common.cancel')}
              </button>
            </div>
          )}
          <div className="button-row">
            {canTakePhoto && (
              <button type="button" className="button button-soft" onClick={() => cameraInput.current?.click()}>
                <Icon name="camera" size={18} /> {t('memory.takePhoto')}
              </button>
            )}
            <button type="button" className="button button-soft" onClick={() => photoInput.current?.click()}>
              <Icon name="photo" size={18} /> {t('memory.addPhoto')}
            </button>
            <button type="button" className="button button-soft" disabled={compressing !== null} onClick={() => videoInput.current?.click()}>
              <Icon name="video" size={18} /> {t('memory.addVideo')}
            </button>
            {immichConnected && (
              <button type="button" className="button button-soft" onClick={() => setPicking(true)}>
                <Icon name="link" size={18} /> Immich
              </button>
            )}
            {canRecord() && <AudioRecorder onRecorded={addRecording} />}
            {/* Voice notes from other apps (WhatsApp, a recorder), recorder or not. */}
            <button type="button" className="button button-soft" onClick={() => audioInput.current?.click()}>
              <Icon name="mic" size={18} /> {t('audio.import')}
            </button>
          </div>
          {!immichConnected && (
            <span className="field-hint">
              <Link to="/settings">{t('memory.connectImmich')}</Link>
            </span>
          )}
          <input
            ref={photoInput}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              addPhotos(e.target.files);
              e.target.value = '';
            }}
          />
          {/* `capture` opens the camera app directly on a phone. */}
          <input
            ref={cameraInput}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(e) => {
              addPhotos(e.target.files);
              e.target.value = '';
            }}
          />
          {/* On Android this opens the gallery or the camera; nothing native is needed. */}
          <input
            ref={videoInput}
            type="file"
            accept="video/*"
            multiple
            hidden
            onChange={(e) => {
              // Copied first: clearing the input empties its list.
              void addVideos([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
          <input
            ref={audioInput}
            type="file"
            accept="audio/*,.opus,.ogg,.oga,.m4a,.aac,.amr,.3gp"
            multiple
            hidden
            onChange={(e) => {
              // Copied first: clearing the input empties its list.
              addAudioFiles([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
        </div>

        <div className="field">
          <span>{t('memory.tags')}</span>
          <div className="tag-editor">
            {tags.map((tag) => (
              <button key={tag} type="button" className="tag tag-removable" onClick={() => setTags(tags.filter((x) => x !== tag))}>
                {tag} <Icon name="close" size={12} />
              </button>
            ))}
            <input
              value={tagInput}
              maxLength={40}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',') {
                  e.preventDefault();
                  addTag(tagInput);
                } else if (e.key === 'Backspace' && !tagInput && tags.length > 0) {
                  setTags(tags.slice(0, -1));
                }
              }}
              onBlur={() => addTag(tagInput)}
              placeholder={tags.length === 0 ? t('memory.tagsPlaceholder') : ''}
              enterKeyHint="done"
            />
          </div>
          {suggestions.length > 0 && (
            <div className="chips">
              {suggestions.map((tag) => (
                <button key={tag} type="button" className="chip chip-tag" onMouseDown={(e) => e.preventDefault()} onClick={() => addTag(tag)}>
                  <Icon name="plus" size={12} /> {tag}
                </button>
              ))}
            </div>
          )}
        </div>

        {error && <ErrorNote>{error}</ErrorNote>}
        <div className="editor-actions">
          <button className="button button-primary button-block" disabled={progress !== null || probing > 0}>
            {progress ?? t('common.save')}
          </button>
        </div>
      </form>

      {picking && (
        <ImmichPicker
          date={occurredOn}
          selected={[...pendingAssetIds]}
          onClose={() => setPicking(false)}
          onPick={(assets) => {
            setPending((prev) => [...prev, ...assets.map((asset) => ({ key: nextKey(), type: 'immich' as const, asset }))]);
            setPicking(false);
          }}
        />
      )}
    </Page>
  );
}
