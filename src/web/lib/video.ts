import type { VideoMeta } from '../api';

// The server has no video decoder: duration, size and the poster frame are
// read here, in an off-screen <video>, before the file is sent. Any failure
// only costs the metadata; the video itself is still sent.

const POSTER_MAX_PX = 1280;
const PROBE_TIMEOUT_MS = 15_000;

function once(target: HTMLVideoElement, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      target.removeEventListener(event, done);
      target.removeEventListener('error', failed);
      resolve();
    };
    const failed = () => {
      target.removeEventListener(event, done);
      target.removeEventListener('error', failed);
      reject(new Error('video error'));
    };
    target.addEventListener(event, done);
    target.addEventListener('error', failed);
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}

function drawFrame(video: HTMLVideoElement): Promise<Blob> {
  const scale = Math.min(1, POSTER_MAX_PX / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) return Promise.reject(new Error('no canvas'));
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no poster'))), 'image/jpeg', 0.82),
  );
}

async function probe(video: HTMLVideoElement, meta: VideoMeta): Promise<void> {
  await once(video, 'loadedmetadata');
  // A recording made by a browser may report an infinite duration: left out.
  if (Number.isFinite(video.duration) && video.duration > 0) meta.durationMs = Math.round(video.duration * 1000);
  if (video.videoWidth > 0 && video.videoHeight > 0) {
    meta.width = video.videoWidth;
    meta.height = video.videoHeight;
  } else {
    return;
  }
  // Half a second in skips a black first frame; a very short clip keeps its first one.
  const at = meta.durationMs !== undefined && meta.durationMs > 1000 ? 0.5 : 0;
  if (at > 0) {
    const seeked = once(video, 'seeked');
    video.currentTime = at;
    await seeked;
  } else if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    await once(video, 'loadeddata');
  }
  meta.poster = await drawFrame(video);
}

/** Reads what it can of a video file: duration, dimensions and a poster frame (JPEG). */
export async function probeVideo(file: Blob): Promise<VideoMeta> {
  const meta: VideoMeta = {};
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  try {
    const done = withTimeout(probe(video, meta), PROBE_TIMEOUT_MS);
    video.src = url;
    await done;
  } catch {
    // Whatever was read before the failure is kept; a partial poster is not.
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
  return meta;
}
