import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { z } from 'zod';
import type { MediaDTO } from '../../shared/api';
import { requireMedia, requireMemory, type MediaRow } from '../access';
import { ApiError, type AppContext, type HonoEnv } from '../context';
import { mediaDirOf, removeMediaFiles, storeAudio, storePhoto, variantFile, VARIANTS } from '../media-store';
import { toMediaDTO } from '../memories';
import { parse } from '../validate';

export const MAX_MEDIA_PER_MEMORY = 30;

const uploadFields = z.object({
  kind: z.enum(['photo', 'audio']),
  durationMs: z.coerce.number().int().min(0).max(6 * 3600 * 1000).optional(),
});

/** Position of the next media item of a memory; refuses when the memory is full. */
export function nextPosition(ctx: AppContext, memoryId: string, adding = 1): number {
  const row = ctx.db
    .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS last FROM media WHERE memory_id = ?')
    .get(memoryId) as { n: number; last: number };
  if (row.n + adding > MAX_MEDIA_PER_MEMORY) throw new ApiError(409, 'too_many_media');
  return row.last + 1;
}

export function insertMedia(ctx: AppContext, row: MediaRow, userId: string): MediaDTO {
  ctx.db
    .prepare(
      `INSERT INTO media (id, memory_id, kind, source, mime, ext, bytes, width, height, duration_ms,
         immich_asset_id, immich_base_url, taken_at, position, created_by, created_at)
       VALUES (@id, @memory_id, @kind, @source, @mime, @ext, @bytes, @width, @height, @duration_ms,
         @immich_asset_id, @immich_base_url, @taken_at, @position, @created_by, @created_at)`,
    )
    .run({ ...row, created_by: userId, created_at: Date.now() });
  ctx.db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(Date.now(), row.memory_id);
  return toMediaDTO(row);
}

export function mediaRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  // Multipart upload: `file`, `kind` (photo | audio) and, for audio, `durationMs`.
  app.post('/memories/:id/media', async (c) => {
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
    const fields = parse(uploadFields, { kind: form.kind, durationMs: form.durationMs || undefined });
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
        const stored = await storePhoto(ctx.mediaDir, id, data, true);
        return c.json(insertMedia(ctx, { ...base, kind: 'photo', ...stored, duration_ms: null }, user.id), 201);
      }
      const stored = await storeAudio(ctx.mediaDir, id, data, file.type);
      const row = { ...base, kind: 'audio' as const, ...stored, width: null, height: null, duration_ms: fields.durationMs ?? null };
      return c.json(insertMedia(ctx, row, user.id), 201);
    } catch (err) {
      await removeMediaFiles(ctx.mediaDir, id);
      throw err;
    }
  });

  app.delete('/media/:id', async (c) => {
    const media = requireMedia(ctx, c.req.param('id'), c.get('user').id);
    ctx.db.prepare('DELETE FROM media WHERE id = ?').run(media.id);
    await removeMediaFiles(ctx.mediaDir, media.id);
    return c.body(null, 204);
  });

  app.get('/media/:id/:variant', async (c) => {
    const variant = parse(z.enum(VARIANTS), c.req.param('variant'));
    const media = requireMedia(ctx, c.req.param('id'), c.get('user').id);
    const target = variantFile(media, variant);
    if (!target) throw new ApiError(404, 'not_found');
    const file = path.join(mediaDirOf(ctx.mediaDir, media.id), target.file);
    const info = await stat(file).catch(() => null);
    if (!info) throw new ApiError(404, 'not_found');
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, {
      headers: {
        'content-type': target.mime,
        'content-length': String(info.size),
        // Files never change once written; only members can fetch them.
        'cache-control': 'private, max-age=31536000, immutable',
        // An uploaded file is only ever shown as an image or played as audio.
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'content-disposition': 'inline',
      },
    });
  });

  return app;
}
