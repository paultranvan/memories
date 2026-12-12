import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { formatDuration } from '../lib/dates';
import { Icon } from './Icon';

export interface Recording {
  blob: Blob;
  durationMs: number;
}

// Containers the server accepts, in order of preference. Chrome and the
// Android WebView record WebM/Opus; Safari records MP4/AAC.
const CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  return CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type));
}

/** True when this browser can record from the microphone (needs a secure page). */
export function canRecord(): boolean {
  return typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
}

const MAX_MS = 30 * 60 * 1000;

export function AudioRecorder({ onRecorded }: { onRecorded: (recording: Recording) => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<'idle' | 'starting' | 'recording'>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const startedAt = useRef(0);

  useEffect(() => {
    if (state !== 'recording') return;
    const timer = window.setInterval(() => {
      const ms = Date.now() - startedAt.current;
      setElapsed(ms);
      if (ms >= MAX_MS) recorder.current?.stop();
    }, 200);
    return () => window.clearInterval(timer);
  }, [state]);

  // Leaving the page releases the microphone; an unfinished take is dropped.
  useEffect(
    () => () => {
      if (recorder.current) recorder.current.onstop = null;
      stream.current?.getTracks().forEach((track) => track.stop());
    },
    [],
  );

  async function start() {
    setError(null);
    setState('starting');
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.current = media;
      const mimeType = pickMimeType();
      const rec = new MediaRecorder(media, mimeType ? { mimeType } : undefined);
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
      rec.onstop = () => {
        const durationMs = Date.now() - startedAt.current;
        media.getTracks().forEach((track) => track.stop());
        stream.current = null;
        recorder.current = null;
        setState('idle');
        setElapsed(0);
        const blob = new Blob(chunks, { type: rec.mimeType || mimeType || 'audio/webm' });
        if (blob.size > 0) onRecorded({ blob, durationMs });
      };
      recorder.current = rec;
      startedAt.current = Date.now();
      rec.start();
      setState('recording');
    } catch (err) {
      setState('idle');
      const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      setError(denied ? t('audio.micDenied') : t('audio.micUnavailable'));
    }
  }

  if (state === 'recording') {
    return (
      <div className="recorder is-recording">
        <span className="recorder-dot" aria-hidden="true" />
        <span className="recorder-time" role="timer">
          {formatDuration(elapsed)}
        </span>
        <button type="button" className="button button-danger" onClick={() => recorder.current?.stop()}>
          {t('audio.stop')}
        </button>
      </div>
    );
  }
  return (
    <div className="recorder">
      <button type="button" className="button button-soft" onClick={start} disabled={state === 'starting'}>
        <Icon name="mic" size={18} /> {t('audio.record')}
      </button>
      {error && <span className="field-hint is-error">{error}</span>}
    </div>
  );
}
