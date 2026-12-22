import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import type { ImmichStatus, MediaDTO } from '../../shared/api';
import { requireMemory } from '../access';
import { ApiError, type AppContext, type HonoEnv } from '../context';
import { decryptSecret, encryptSecret } from '../crypto';
import { ImmichClient, isUuid, normalizeBaseUrl } from '../immich';
import { removeMediaFiles, storePhoto, storeVideo } from '../media-store';
import { Semaphore } from '../semaphore';
import { parse, parseJson } from '../validate';
import { insertMedia, nextPosition } from './media';

const uuid = z.string().refine(isUuid);
const dateTime = z.iso.datetime({ offset: true });

const connectionSchema = z.object({
  baseUrl: z.string().min(1).max(500),
  apiKey: z.string().trim().min(10).max(500),
});

const searchSchema = z.object({
  takenAfter: dateTime.optional(),
  takenBefore: dateTime.optional(),
  personId: uuid.optional(),
  query: z.string().max(200).optional(),
  cursor: z.string().min(1).max(500).optional(),
});

const linkSchema = z.object({ assetIds: z.array(uuid).min(1).max(20) });

// A video is held in memory while it is checked and stored, like an upload.
const MAX_CONCURRENT_VIDEOS = 2;

function clientFor(ctx: AppContext, userId: string): ImmichClient {
  const row = ctx.db.prepare('SELECT base_url, api_key_enc FROM immich_connections WHERE user_id = ?').get(userId) as
    | { base_url: string; api_key_enc: string }
    | undefined;
  if (!row) throw new ApiError(409, 'immich_not_connected');
  let apiKey: string;
  try {
    apiKey = decryptSecret(ctx.env.secretKey, row.api_key_enc);
  } catch {
    // APP_SECRET_KEY changed since the key was stored: it has to be entered again.
    throw new ApiError(409, 'immich_not_connected');
  }
  return new ImmichClient(row.base_url, apiKey, ctx.env.immichAllowPrivateHosts);
}

export function immichRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();
  const videos = new Semaphore(MAX_CONCURRENT_VIDEOS);

  app.get('/immich/connection', (c) => {
    const row = ctx.db.prepare('SELECT base_url FROM immich_connections WHERE user_id = ?').get(c.get('user').id) as
      | { base_url: string }
      | undefined;
    return c.json({ connected: !!row, baseUrl: row?.base_url ?? null } satisfies ImmichStatus);
  });

  // The key is tried against the server before it is stored, and never sent back.
  app.put('/immich/connection', async (c) => {
    const input = await parseJson(c, connectionSchema);
    const baseUrl = normalizeBaseUrl(input.baseUrl, ctx.env.immichAllowPrivateHosts);
    const client = new ImmichClient(baseUrl, input.apiKey, ctx.env.immichAllowPrivateHosts);
    const missing = await client.missingPermissions();
    if (missing.length > 0) throw new ApiError(400, 'immich_missing_permissions', { missing });
    ctx.db
      .prepare(
        `INSERT INTO immich_connections (user_id, base_url, api_key_enc, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET base_url = excluded.base_url,
           api_key_enc = excluded.api_key_enc, updated_at = excluded.updated_at`,
      )
      .run(c.get('user').id, baseUrl, encryptSecret(ctx.env.secretKey, input.apiKey), Date.now());
    return c.json({ connected: true, baseUrl } satisfies ImmichStatus);
  });

  app.delete('/immich/connection', (c) => {
    ctx.db.prepare('DELETE FROM immich_connections WHERE user_id = ?').run(c.get('user').id);
    return c.body(null, 204);
  });

  app.get('/immich/people', async (c) => c.json(await clientFor(ctx, c.get('user').id).people()));

  app.post('/immich/search', async (c) => {
    const input = await parseJson(c, searchSchema);
    return c.json(await clientFor(ctx, c.get('user').id).search(input));
  });

  // Thumbnail of one of the user's own Immich photos, for the picker.
  app.get('/immich/assets/:id/thumbnail', async (c) => {
    const id = parse(uuid, c.req.param('id'));
    const image = await clientFor(ctx, c.get('user').id).thumbnail(id, 'thumbnail');
    return new Response(new Uint8Array(image.data), {
      headers: {
        'content-type': image.contentType,
        'content-length': String(image.data.length),
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      },
    });
  });

  // Links Immich photos and videos to a memory. A photo's preview is copied
  // here so that every member sees it, even without an Immich account or when
  // Immich is offline; the original stays in Immich. A video is copied as
  // Immich plays it (its web transcode when there is one), with the preview
  // as its poster, under the same size limit as an uploaded video.
  app.post('/memories/:id/media/immich', async (c) => {
    const user = c.get('user');
    const memory = requireMemory(ctx, c.req.param('id'), user.id);
    const input = await parseJson(c, linkSchema);
    const client = clientFor(ctx, user.id);
    const linked = new Set(
      (
        ctx.db
          .prepare('SELECT immich_asset_id FROM media WHERE memory_id = ? AND immich_asset_id IS NOT NULL')
          .all(memory.id) as { immich_asset_id: string }[]
      ).map((r) => r.immich_asset_id),
    );
    const assetIds = [...new Set(input.assetIds.map((a) => a.toLowerCase()))].filter((a) => !linked.has(a));
    let position = nextPosition(ctx, memory.id, assetIds.length);

    const created: MediaDTO[] = [];
    for (const assetId of assetIds) {
      const asset = await client.asset(assetId);
      if (asset.type !== 'IMAGE' && asset.type !== 'VIDEO') throw new ApiError(415, 'unsupported_image');
      const id = randomUUID();
      const base = {
        id,
        memory_id: memory.id,
        source: 'immich' as const,
        immich_asset_id: assetId,
        immich_base_url: client.baseUrl,
        taken_at: asset.takenAt,
        position: position++,
      };
      try {
        if (asset.type === 'IMAGE') {
          const { data } = await client.thumbnail(assetId, 'preview');
          const stored = await storePhoto(ctx.mediaDir, id, data);
          created.push(insertMedia(ctx, { ...base, kind: 'photo', ...stored, duration_ms: null }, user.id));
          continue;
        }
        const stored = await videos.run(async () => {
          const video = await client.video(assetId, ctx.env.maxUploadBytes);
          return storeVideo(ctx.mediaDir, id, video.data, video.contentType);
        });
        const poster = await storePhoto(ctx.mediaDir, id, (await client.thumbnail(assetId, 'preview')).data);
        const row = {
          ...base,
          kind: 'video' as const,
          ...stored,
          width: poster.width,
          height: poster.height,
          duration_ms: asset.durationMs,
          has_thumb: 1,
        };
        created.push(insertMedia(ctx, row, user.id));
      } catch (err) {
        await removeMediaFiles(ctx.mediaDir, id);
        throw err;
      }
    }
    return c.json(created, 201);
  });

  return app;
}
