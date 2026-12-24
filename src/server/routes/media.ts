import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { MediaDTO } from '../../shared/api';
import { requireMedia, requireMemory, type MediaRow } from '../access';
import { ApiError, type AppContext, type HonoEnv } from '../context';
import { mediaDirOf, removeMediaFiles, storeAudio, storePhoto, storeVideo, variantFile, VARIANTS, type Variant } from '../media-store';
import { toMediaDTO } from '../memories';
import { Semaphore } from '../semaphore';
import { parse } from '../validate';

export const MAX_MEDIA_PER_MEMORY = 30;

// An upload is held in memory while it is checked and stored.
const MAX_CONCURRENT_UPLOADS = 3;

/** The one route that takes a large body; it sets its own limit, after the session check. */
export function isUpload(method: string, path: string): boolean {
  return method === 'POST' && /\/memories\/[^/]+\/media$/.test(path);
}

const dimension = z.coerce.number().int().min(1).max(16384).optional();
const uploadFields = z.object({
  kind: z.enum(['photo', 'audio', 'video']),
  durationMs: z.coerce.number().int().min(0).max(6 * 3600 * 1000).optional(),
  width: dimension,
  height: dimension,
});

type NewMediaRow = Omit<MediaRow, 'has_thumb'> & { has_thumb?: number };

/** Position of the next media item of a memory; refuses when the memory is full. */
export function nextPosition(ctx: AppContext, memoryId: string, adding = 1): number {
  const row = ctx.db
    .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS last FROM media WHERE memory_id = ?')
    .get(memoryId) as { n: number; last: number };
  if (row.n + adding > MAX_MEDIA_PER_MEMORY) throw new ApiError(409, 'too_many_media');
  return row.last + 1;
}

export function insertMedia(ctx: AppContext, input: NewMediaRow, userId: string): MediaDTO {
  const row: MediaRow = { ...input, has_thumb: input.has_thumb ?? (input.kind === 'photo' ? 1 : 0) };
  ctx.db.transaction(() => {
    // Counted again here: other uploads may have landed while this file was processed.
    const { n } = ctx.db.prepare('SELECT COUNT(*) AS n FROM media WHERE memory_id = ?').get(row.memory_id) as { n: number };
    if (n >= MAX_MEDIA_PER_MEMORY) throw new ApiError(409, 'too_many_media');
    ctx.db
      .prepare(
        `INSERT INTO media (id, memory_id, kind, source, mime, ext, bytes, width, height, duration_ms,
           immich_asset_id, immich_base_url, taken_at, position, created_by, created_at, has_thumb)
         VALUES (@id, @memory_id, @kind, @source, @mime, @ext, @bytes, @width, @height, @duration_ms,
           @immich_asset_id, @immich_base_url, @taken_at, @position, @created_by, @created_at, @has_thumb)`,
      )
      .run({ ...row, created_by: userId, created_at: Date.now() });
    ctx.db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(Date.now(), row.memory_id);
  })();
  return toMediaDTO(row);
}

/**
 * Streams one file of a media item, or 404 when that variant does not exist.
 * `headers` adds the caching rules of the caller. With `range` (the request's
 * `Range` header, possibly null), a single byte range is honoured, as players
 * that stream a video straight from its address need.
 */
export async function mediaFileResponse(
  ctx: AppContext,
  media: MediaRow,
  variant: Variant,
  opts: { headers: Record<string, string>; range?: string | null },
): Promise<Response> {
  const target = variantFile(media, variant);
  if (!target) throw new ApiError(404, 'not_found');
  const file = path.join(mediaDirOf(ctx.mediaDir, media.id), target.file);
  const info = await stat(file).catch(() => null);
  if (!info) throw new ApiError(404, 'not_found');
  const headers: Record<string, string> = {
    'content-type': target.mime,
    ...opts.headers,
    // An uploaded file is only ever shown as an image or played as audio or video.
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'content-disposition': 'inline',
  };
  let start = 0;
  let end = info.size - 1;
  let status = 200;
  if (opts.range !== undefined) {
    headers['accept-ranges'] = 'bytes';
    if (opts.range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(opts.range.trim());
      if (m && (m[1] || m[2])) {
        if (m[1]) {
          start = Number(m[1]);
          if (m[2]) end = Math.min(Number(m[2]), info.size - 1);
        } else {
          start = Math.max(0, info.size - Number(m[2]));
        }
        if (start > end || start >= info.size) {
          return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${info.size}` } });
        }
        status = 206;
        headers['content-range'] = `bytes ${start}-${end}/${info.size}`;
      }
    }
  }
  headers['content-length'] = String(info.size === 0 ? 0 : end - start + 1);
  const stream = info.size === 0 ? null : (Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream);
  return new Response(stream, { status, headers });
}

export function mediaRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();
  const uploads = new Semaphore(MAX_CONCURRENT_UPLOADS);
  const uploadBody = bodyLimit({
    // Room for the multipart envelope around the file.
    maxSize: ctx.env.maxUploadBytes + 64 * 1024,
    onError: () => { throw new ApiError(413, 'too_large'); },
  });

  // Multipart upload: `file`, `kind` (photo | audio | video) and, for audio and
  // video, `durationMs`. A video may come with `width`, `height` and a `poster`
  // image, a frame drawn by the client (there is no video decoder here).
  // The body is read only once the user is known to be a member, and a few at a time;
  // the size limit covers the whole body, poster included.
  app.post(
    '/memories/:id/media',
    async (c, next) => {
      requireMemory(ctx, c.req.param('id'), c.get('user').id);
      await uploads.run(() => uploadBody(c, next) as Promise<void>);
    },
    async (c) => {
      const user = c.get('user');
      const memory = requireMemory(ctx, c.req.param('id'), user.id);
      let form: Record<string, string | File | (string | File)[]>;
      try {
        form = await c.req.parseBody();
      } catch {
        throw new ApiError(400, 'invalid_request');
      }
      const file = form.file;
      if (!(file instanceof File) || file.size === 0) throw new ApiError(400, 'invalid_request');
      const fields = parse(uploadFields, {
        kind: form.kind,
        durationMs: form.durationMs || undefined,
        width: form.width || undefined,
        height: form.height || undefined,
      });
      const poster = form.poster;
      if (poster !== undefined && !(poster instanceof File && poster.size > 0)) throw new ApiError(400, 'invalid_request');
      // The body limit leaves room for the multipart envelope: a video and its poster together get the exact limit.
      if (fields.kind === 'video' && file.size + (poster?.size ?? 0) > ctx.env.maxUploadBytes) {
        throw new ApiError(413, 'too_large');
      }
      const position = nextPosition(ctx, memory.id);
      const data = Buffer.from(await file.arrayBuffer());
      const id = randomUUID();
      const base = {
        id,
        memory_id: memory.id,
        source: 'upload' as const,
        immich_asset_id: null,
        immich_base_url: null,
        taken_at: null,
        position,
      };
      try {
        if (fields.kind === 'photo') {
          const stored = await storePhoto(ctx.mediaDir, id, data);
          return c.json(insertMedia(ctx, { ...base, kind: 'photo', ...stored, duration_ms: null }, user.id), 201);
        }
        if (fields.kind === 'video') {
          const stored = await storeVideo(ctx.mediaDir, id, data, file.type);
          const frame = poster ? await storePhoto(ctx.mediaDir, id, Buffer.from(await poster.arrayBuffer())) : null;
          const row = {
            ...base,
            kind: 'video' as const,
            ...stored,
            width: fields.width ?? frame?.width ?? null,
            height: fields.height ?? frame?.height ?? null,
            duration_ms: fields.durationMs ?? null,
            has_thumb: frame ? 1 : 0,
          };
          return c.json(insertMedia(ctx, row, user.id), 201);
        }
        const stored = await storeAudio(ctx.mediaDir, id, data, file.type);
        const row = { ...base, kind: 'audio' as const, ...stored, width: null, height: null, duration_ms: fields.durationMs ?? null };
        return c.json(insertMedia(ctx, row, user.id), 201);
      } catch (err) {
        await removeMediaFiles(ctx.mediaDir, id);
        throw err;
      }
    },
  );

  app.delete('/media/:id', async (c) => {
    const media = requireMedia(ctx, c.req.param('id'), c.get('user').id);
    ctx.db.prepare('DELETE FROM media WHERE id = ?').run(media.id);
    await removeMediaFiles(ctx.mediaDir, media.id);
    return c.body(null, 204);
  });

  app.get('/media/:id/:variant', async (c) => {
    const variant = parse(z.enum(VARIANTS), c.req.param('variant'));
    const media = requireMedia(ctx, c.req.param('id'), c.get('user').id);
    return mediaFileResponse(ctx, media, variant, {
      headers: {
        // Files never change once written; only members can fetch them, and a
        // browser must not hand a cached copy to another session.
        'cache-control': 'private, max-age=31536000, immutable',
        vary: 'Authorization',
      },
    });
  });

  return app;
}
