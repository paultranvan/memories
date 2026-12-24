import path from 'node:path';
import { Hono, type Context } from 'hono';
import sharp from 'sharp';
import { z } from 'zod';
import { SHARE_DURATIONS_DAYS, type MemoryKind, type PublicShare } from '../../shared/api';
import { requireMemory, type MediaRow } from '../access';
import { requestOrigin } from '../client-address';
import { ApiError, type AppContext, type HonoEnv } from '../context';
import { decryptSecret, encryptSecret, hashToken, newToken } from '../crypto';
import { mediaDirOf, variantFile, VARIANTS } from '../media-store';
import { Semaphore } from '../semaphore';
import { parseJson } from '../validate';
import { mediaFileResponse } from './media';
import { pickLocale, renderInvalidPage, renderSharePage, SHARE_PAGE_HEADERS } from '../share-page';

const DAY_MS = 24 * 3600 * 1000;
const OG_IMAGE_PX = 1200;

interface ShareRow {
  memory_id: string;
  token_enc: string;
  created_at: number;
  expires_at: number | null;
}

const shareInput = z.object({
  expiresInDays: z
    .number()
    .refine((n) => (SHARE_DURATIONS_DAYS as readonly number[]).includes(n), 'not an offered duration')
    .nullable(),
});

// What `newToken()` produces; anything else cannot be a link.
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

/** Routes members use to share a memory publicly or stop sharing it. */
export function shareRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  // Any member may share or stop sharing, as any member may edit the memory.
  app.get('/memories/:id/share', (c) => {
    const memory = requireMemory(ctx, c.req.param('id'), c.get('user').id);
    const row = ctx.db
      .prepare('SELECT memory_id, token_enc, created_at, expires_at FROM memory_shares WHERE memory_id = ?')
      .get(memory.id) as ShareRow | undefined;
    if (!row || (row.expires_at !== null && row.expires_at <= Date.now())) return c.json(null);
    let token: string;
    try {
      token = decryptSecret(ctx.env.secretKey, row.token_enc);
    } catch {
      // APP_SECRET_KEY changed: the link can no longer be shown, so it goes.
      ctx.db.prepare('DELETE FROM memory_shares WHERE memory_id = ?').run(memory.id);
      return c.json(null);
    }
    return c.json({ token, createdAt: row.created_at, expiresAt: row.expires_at } satisfies PublicShare);
  });

  // A new token every time: the previous link, if any, stops working.
  app.put('/memories/:id/share', async (c) => {
    const user = c.get('user');
    const memory = requireMemory(ctx, c.req.param('id'), user.id);
    const { expiresInDays } = await parseJson(c, shareInput);
    const token = newToken();
    const now = Date.now();
    const expiresAt = expiresInDays === null ? null : now + expiresInDays * DAY_MS;
    ctx.db.transaction(() => {
      ctx.db.prepare('DELETE FROM memory_shares WHERE expires_at IS NOT NULL AND expires_at <= ?').run(now);
      ctx.db
        .prepare(
          `INSERT INTO memory_shares (memory_id, token_hash, token_enc, created_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (memory_id) DO UPDATE SET token_hash = excluded.token_hash, token_enc = excluded.token_enc,
             created_by = excluded.created_by, created_at = excluded.created_at, expires_at = excluded.expires_at`,
        )
        .run(memory.id, hashToken(token), encryptSecret(ctx.env.secretKey, token), user.id, now, expiresAt);
    })();
    return c.json({ token, createdAt: now, expiresAt } satisfies PublicShare, 201);
  });

  app.delete('/memories/:id/share', (c) => {
    const memory = requireMemory(ctx, c.req.param('id'), c.get('user').id);
    ctx.db.prepare('DELETE FROM memory_shares WHERE memory_id = ?').run(memory.id);
    return c.body(null, 204);
  });

  return app;
}

interface SharedMemoryRow {
  id: string;
  kind: MemoryKind;
  title: string;
  body: string;
  occurred_on: string;
  expires_at: number | null;
}

/** The memory a token opens, if the link exists and has not expired. */
function sharedMemory(ctx: AppContext, token: string): SharedMemoryRow | null {
  if (!TOKEN.test(token)) return null;
  const row = ctx.db
    .prepare(
      `SELECT m.id, m.kind, m.title, m.body, m.occurred_on, s.expires_at
       FROM memory_shares s JOIN memories m ON m.id = s.memory_id
       WHERE s.token_hash = ? AND (s.expires_at IS NULL OR s.expires_at > ?)`,
    )
    .get(hashToken(token), Date.now()) as SharedMemoryRow | undefined;
  return row ?? null;
}

function mediaOf(ctx: AppContext, memoryId: string): MediaRow[] {
  return ctx.db.prepare('SELECT * FROM media WHERE memory_id = ? ORDER BY position, created_at').all(memoryId) as MediaRow[];
}

function htmlResponse(html: string, status: 200 | 404): Response {
  return new Response(html, { status, headers: SHARE_PAGE_HEADERS });
}

/**
 * Public routes of shared memories, mounted at `/s`, outside `/api`: no
 * session, only the token. An unknown, expired or stopped link is a 404.
 */
export function publicShareRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  // Images are drawn one at a time: the peak memory stays that of one image.
  const drawing = new Semaphore(1);
  const mediaHeaders = {
    'cache-control': 'private, max-age=3600',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow',
  };
  const notFound = (c: Context) => htmlResponse(renderInvalidPage(pickLocale(c.req.header('accept-language'))), 404);

  app.get('/:token', (c) => {
    const token = c.req.param('token');
    const memory = sharedMemory(ctx, token);
    if (!memory) return notFound(c);
    const media = mediaOf(ctx, memory.id);
    const html = renderSharePage({
      locale: pickLocale(c.req.header('accept-language')),
      memory: { kind: memory.kind, title: memory.title, body: memory.body, occurredOn: memory.occurred_on },
      media,
      token,
      origin: requestOrigin(c, ctx.env.publicUrl),
      expiresAt: memory.expires_at,
      hasImage: media.some((m) => m.has_thumb === 1),
    });
    return htmlResponse(html, 200);
  });

  app.get('/:token/preview.jpg', async (c) => {
    const memory = sharedMemory(ctx, c.req.param('token'));
    if (!memory) return notFound(c);
    const first = mediaOf(ctx, memory.id).find((m) => m.has_thumb === 1);
    const target = first && variantFile(first, 'preview');
    if (!first || !target) return notFound(c);
    const file = path.join(mediaDirOf(ctx.mediaDir, first.id), target.file);
    const jpeg = await drawing
      .run(() =>
        sharp(file)
          .rotate()
          .resize(OG_IMAGE_PX, OG_IMAGE_PX, { fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: 82, mozjpeg: true })
          .toBuffer(),
      )
      .catch(() => null);
    if (!jpeg) return notFound(c);
    return new Response(new Uint8Array(jpeg), {
      headers: {
        'content-type': 'image/jpeg',
        'content-length': String(jpeg.length),
        ...mediaHeaders,
        'x-content-type-options': 'nosniff',
      },
    });
  });

  app.get('/:token/media/:mediaId/:variant', async (c) => {
    const memory = sharedMemory(ctx, c.req.param('token'));
    if (!memory) return notFound(c);
    const variant = z.enum(VARIANTS).safeParse(c.req.param('variant'));
    if (!variant.success) return notFound(c);
    // Only a file of the shared memory: a token opens nothing else.
    const media = ctx.db
      .prepare('SELECT * FROM media WHERE id = ? AND memory_id = ?')
      .get(c.req.param('mediaId'), memory.id) as MediaRow | undefined;
    if (!media) return notFound(c);
    try {
      return await mediaFileResponse(ctx, media, variant.data, { headers: mediaHeaders, range: c.req.header('range') ?? null });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return notFound(c);
      throw err;
    }
  });

  return app;
}
