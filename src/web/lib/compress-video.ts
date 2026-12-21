import {
  BlobSource,
  BufferTarget,
  Conversion,
  ConversionCanceledError,
  Input,
  MATROSKA,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  Quality,
  WEBM,
  WebMOutputFormat,
} from 'mediabunny';

// Videos are re-encoded here, on the device, before they are sent: the server
// has little disk space and no video encoder. A phone films around 15 Mbit/s;
// what is kept is 720p at 2 Mbit/s, which is several times smaller.
//
// The work is done by Mediabunny on top of the browser's own encoders
// (WebCodecs). A device that cannot encode gets an error, never a silent
// upload of the heavy file.
//
// This module is large: the editor loads it when a video is chosen.

/** Longest side of a stored video, in pixels (720p). */
const MAX_SIDE = 1280;
const VIDEO_BITRATE = 2_000_000;
const AUDIO_BITRATE = 96_000;
const MAX_FRAME_RATE = 30;
/** A file the server accepts and already this light (bits per second, sound included) is sent as it is. */
const LIGHT_ENOUGH_BITRATE = 2_500_000;
/** Containers the server stores; see `sniffVideo` on its side. */
const STORED_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);

/** MP4 with H.264 plays everywhere; WebM is for the browsers that cannot encode it. */
const TARGETS = [
  { type: 'video/mp4', ext: 'mp4', video: 'avc', audio: 'aac' },
  { type: 'video/webm', ext: 'webm', video: 'vp9', audio: 'opus' },
] as const;

export type VideoCompressionFailure =
  /** Not a video this browser can read. */
  | 'unreadable'
  /** This device has no encoder for it, or the encoder failed. */
  | 'unsupported'
  /** Even compressed, it would not fit the upload limit. */
  | 'too_long'
  | 'canceled';

export class VideoCompressionError extends Error {
  constructor(readonly reason: VideoCompressionFailure) {
    super(`video compression: ${reason}`);
  }
}

export interface CompressOptions {
  /** The server's upload limit: a video that cannot fit is refused before any encoding. */
  maxBytes?: number | null;
  /** Called with a number from 0 to 1 while encoding. */
  onProgress?: (ratio: number) => void;
  signal?: AbortSignal;
}

export interface CompressedVideo {
  /** The file to send: the re-encoded video, or the one given when it was light enough. */
  file: File;
  durationMs: number;
}

const renamed = (name: string, ext: string) => `${name.replace(/\.[^.]*$/, '') || 'video'}.${ext}`;

export async function compressVideo(file: File, options: CompressOptions = {}): Promise<CompressedVideo> {
  const { maxBytes, onProgress, signal } = options;
  const canceled = () => new VideoCompressionError('canceled');
  if (signal?.aborted) throw canceled();
  // What phones and browsers film in: MP4, QuickTime, WebM and Matroska.
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF, WEBM, MATROSKA] });
  try {
    let duration: number;
    let frameRate: number;
    let sourceBitrate: number;
    let landscape: boolean;
    let longSide: number;
    let storable: boolean;
    try {
      const track = await input.getPrimaryVideoTrack();
      if (!track) throw new Error('no video track');
      duration = await input.computeDuration();
      const stats = await track.computePacketStats(200);
      frameRate = stats.averagePacketRate;
      sourceBitrate = stats.averageBitrate;
      landscape = track.displayWidth >= track.displayHeight;
      longSide = Math.max(track.displayWidth, track.displayHeight);
      storable = STORED_TYPES.has((await input.getFormat()).mimeType);
    } catch {
      throw new VideoCompressionError('unreadable');
    }
    if (!(duration > 0)) throw new VideoCompressionError('unreadable');
    const durationMs = Math.round(duration * 1000);

    if (storable && (file.size * 8) / duration <= LIGHT_ENOUGH_BITRATE) return { file, durationMs };

    // Never more bits than the source has: a small clip is not inflated.
    const videoBitrate = Number.isFinite(sourceBitrate) && sourceBitrate > 0 ? Math.min(VIDEO_BITRATE, Math.round(sourceBitrate)) : VIDEO_BITRATE;
    if (maxBytes && (duration * videoBitrate) / 8 > maxBytes) throw new VideoCompressionError('too_long');

    for (const target of TARGETS) {
      const output = new Output({
        format: target.ext === 'mp4' ? new Mp4OutputFormat() : new WebMOutputFormat(),
        target: new BufferTarget(),
      });
      const conversion = await Conversion.init({
        input,
        output,
        tracks: 'primary',
        video: {
          ...(longSide > MAX_SIDE ? (landscape ? { width: MAX_SIDE } : { height: MAX_SIDE }) : {}),
          ...(frameRate > MAX_FRAME_RATE + 3 ? { frameRate: MAX_FRAME_RATE } : {}),
          codec: target.video,
          quality: new Quality({ bitrate: videoBitrate }),
          // Without this a video already in the target codec would be copied, as heavy as it came.
          forceTranscode: true,
        },
        // Sound is light: it is copied when the container allows it, re-encoded otherwise.
        audio: { codec: target.audio, quality: new Quality({ bitrate: AUDIO_BITRATE }) },
        showWarnings: false,
      });
      // A track this device cannot decode or encode must not vanish from the result (a video without its sound).
      const lost = conversion.discardedTracks.some(
        (d) => d.reason === 'undecodable_source_codec' || d.reason === 'no_encodable_target_codec' || d.reason === 'unknown_source_codec',
      );
      if (!conversion.isValid || lost) continue;

      if (onProgress) conversion.onProgress = (ratio) => onProgress(Math.min(1, Math.max(0, ratio)));
      const abort = () => void conversion.cancel();
      signal?.addEventListener('abort', abort);
      try {
        if (signal?.aborted) throw canceled();
        await conversion.execute();
      } catch (err) {
        if (signal?.aborted || err instanceof ConversionCanceledError) throw canceled();
        throw new VideoCompressionError('unsupported');
      } finally {
        signal?.removeEventListener('abort', abort);
      }
      const buffer = output.target.buffer;
      if (!buffer || buffer.byteLength === 0) throw new VideoCompressionError('unsupported');
      // An encoder that did worse than the source: the source is kept when the server takes it.
      if (storable && buffer.byteLength >= file.size) return { file, durationMs };
      return { file: new File([buffer], renamed(file.name, target.ext), { type: target.type }), durationMs };
    }
    throw new VideoCompressionError('unsupported');
  } finally {
    input.dispose();
  }
}
