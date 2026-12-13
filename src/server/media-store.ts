import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp, { type OutputInfo } from 'sharp';
import { ApiError } from './context';
import { Semaphore } from './semaphore';

// Files of one media item live in `<mediaDir>/<mediaId>/`:
//   photo: thumb.webp, preview.webp and, for an upload, original.<ext>
//   audio: audio.<ext>
// The id is a server-generated UUID, so the path never contains user input.

export const VARIANTS = ['thumb', 'preview', 'original', 'audio'] as const;
export type Variant = (typeof VARIANTS)[number];

const THUMB_PX = 480;
const PREVIEW_PX = 2048;

// A small file can declare enormous dimensions, and decoding costs memory in
// proportion to the pixels, not to the bytes. 60 megapixels covers the 50 MP
// sensors of phones, which produce JPEG; the other formats, costlier to decode
// and never that large in practice, get half. (sharp's own default, 268 MP,
// would cost over a gigabyte.) Measured peaks at these limits: about 300 MB
// for a progressive JPEG, 390 MB for an interlaced 16-bit PNG.
const MAX_PIXELS = 60_000_000;
const MAX_PIXELS_NOT_JPEG = 30_000_000;
const DECODE_TIMEOUT_S = 30;
// One image is decoded at a time: the peak memory of the server is then that
// of a single image, however many uploads arrive together.
const decoding = new Semaphore(1);

const IMAGE_FORMATS: Record<string, { mime: string; ext: string }> = {
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  png: { mime: 'image/png', ext: 'png' },
  webp: { mime: 'image/webp', ext: 'webp' },
  gif: { mime: 'image/gif', ext: 'gif' },
  avif: { mime: 'image/avif', ext: 'avif' },
  heif: { mime: 'image/heic', ext: 'heic' },
};

// Recorded or imported audio. The browser decides the container: Chrome and
// the Android WebView record WebM/Opus, Safari records MP4/AAC.
const AUDIO_TYPES: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/3gpp': '3gp',
  'audio/amr': 'amr',
  'audio/flac': 'flac',
  // Some browsers label an audio-only WebM/MP4 recording as video.
  'video/webm': 'webm',
  'video/mp4': 'm4a',
};

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  '3gp': 'audio/3gpp',
  amr: 'audio/amr',
  flac: 'audio/flac',
};

export interface StoredPhoto {
  mime: string;
  ext: string;
  bytes: number;
  width: number;
  height: number;
}

export interface StoredAudio {
  mime: string;
  ext: string;
  bytes: number;
}

export function audioExtFor(mime: string): string | undefined {
  return AUDIO_TYPES[mime.split(';')[0]!.trim().toLowerCase()];
}

export function mediaDirOf(mediaDir: string, mediaId: string): string {
  return path.join(mediaDir, mediaId);
}

/** File name and content type of a variant, or null when the item has no such variant. */
export function variantFile(
  media: { kind: string; source: string; mime: string; ext: string },
  variant: Variant,
): { file: string; mime: string } | null {
  if (media.kind === 'photo') {
    if (variant === 'thumb' || variant === 'preview') return { file: `${variant}.webp`, mime: 'image/webp' };
    if (variant === 'original' && media.source === 'upload') {
      return { file: `original.${media.ext}`, mime: media.mime };
    }
    return null;
  }
  if (variant === 'audio') return { file: `audio.${media.ext}`, mime: media.mime };
  return null;
}

/**
 * Decodes an image, writes a thumbnail and a preview (EXIF orientation applied)
 * and, when `keepOriginal`, the untouched file.
 */
export async function storePhoto(
  mediaDir: string,
  mediaId: string,
  data: Buffer,
  keepOriginal: boolean,
): Promise<StoredPhoto> {
  let format: { mime: string; ext: string } | undefined;
  let thumb: Buffer;
  let preview: { data: Buffer; info: OutputInfo };
  try {
    // Reads the header only; refuses on the declared size before any decoding.
    const meta = await sharp(data, { limitInputPixels: MAX_PIXELS }).metadata();
    format = meta.format ? IMAGE_FORMATS[meta.format] : undefined;
    if (!format) throw new Error(`unsupported format ${meta.format}`);
    const limit = meta.format === 'jpeg' ? MAX_PIXELS : MAX_PIXELS_NOT_JPEG;
    if ((meta.width ?? 0) * (meta.height ?? 0) > limit) throw new Error('too many pixels');
    [preview, thumb] = await decoding.run(async () => {
      const large = await sharp(data, { animated: false, limitInputPixels: MAX_PIXELS })
        .rotate()
        .resize(PREVIEW_PX, PREVIEW_PX, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .timeout({ seconds: DECODE_TIMEOUT_S })
        .toBuffer({ resolveWithObject: true });
      // The thumbnail comes from the preview: the original is decoded once.
      const small = await sharp(large.data)
        .resize(THUMB_PX, THUMB_PX, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 72 })
        .toBuffer();
      return [large, small] as const;
    });
  } catch {
    throw new ApiError(415, 'unsupported_image');
  }
  const dir = mediaDirOf(mediaDir, mediaId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'thumb.webp'), thumb);
  await writeFile(path.join(dir, 'preview.webp'), preview.data);
  if (keepOriginal) await writeFile(path.join(dir, `original.${format.ext}`), data);
  return {
    mime: format.mime,
    ext: format.ext,
    bytes: keepOriginal ? data.length : preview.data.length,
    width: preview.info.width,
    height: preview.info.height,
  };
}

export async function storeAudio(
  mediaDir: string,
  mediaId: string,
  data: Buffer,
  declaredMime: string,
): Promise<StoredAudio> {
  const ext = audioExtFor(declaredMime);
  if (!ext) throw new ApiError(415, 'unsupported_audio');
  const dir = mediaDirOf(mediaDir, mediaId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `audio.${ext}`), data);
  return { mime: AUDIO_MIME_BY_EXT[ext]!, ext, bytes: data.length };
}

export async function removeMediaFiles(mediaDir: string, mediaId: string): Promise<void> {
  await rm(mediaDirOf(mediaDir, mediaId), { recursive: true, force: true });
}
