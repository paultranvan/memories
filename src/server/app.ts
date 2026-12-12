import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ApiErrorBody } from '../shared/api';
import { requireAuth } from './auth';
import { ApiError, type AppContext, type HonoEnv } from './context';
import { openDb } from './db';
import type { Env } from './env';
import { LoginLimiter } from './login-limiter';
import { accountRoutes, publicAuthRoutes } from './routes/auth';
import { immichRoutes } from './routes/immich';
import { mediaRoutes } from './routes/media';
import { memoryRoutes } from './routes/memories';
import { notebookRoutes, publicInviteRoutes } from './routes/notebooks';

export const VERSION = '0.1.0';

const JSON_LIMIT = 64 * 1024;

export function buildContext(env: Env): AppContext {
  mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
  const mediaDir = path.join(env.dataDir, 'media');
  mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  return {
    env,
    db: openDb(path.join(env.dataDir, 'memories.db')),
    mediaDir,
    loginLimiter: new LoginLimiter(),
    version: VERSION,
  };
}

export function buildApi(ctx: AppContext): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();

  // Authentication is a bearer token, never a cookie, so a foreign origin
  // gains nothing from a user's browser; the list only names the app shells.
  api.use(
    '*',
    cors({
      origin: ctx.env.corsOrigins,
      allowHeaders: ['authorization', 'content-type'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      maxAge: 600,
    }),
  );

  // API answers are personal: never cached by a proxy, never sniffed.
  api.use('*', async (c, next) => {
    await next();
    if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
    c.res.headers.set('x-content-type-options', 'nosniff');
  });

  const smallBody = bodyLimit({ maxSize: JSON_LIMIT, onError: () => { throw new ApiError(413, 'too_large'); } });
  const uploadBody = bodyLimit({
    // Room for the multipart envelope around the file.
    maxSize: ctx.env.maxUploadBytes + 64 * 1024,
    onError: () => { throw new ApiError(413, 'too_large'); },
  });
  api.use('*', (c, next) =>
    c.req.method === 'POST' && /\/memories\/[^/]+\/media$/.test(c.req.path) ? uploadBody(c, next) : smallBody(c, next),
  );

  // Public routes first: everything registered after `requireAuth` needs a session.
  api.route('/', publicAuthRoutes(ctx));
  api.route('/', publicInviteRoutes(ctx));
  api.use('*', requireAuth(ctx));
  api.route('/', accountRoutes(ctx));
  api.route('/', notebookRoutes(ctx));
  api.route('/', memoryRoutes(ctx));
  api.route('/', mediaRoutes(ctx));
  api.route('/', immichRoutes(ctx));

  return api;
}

export function buildApp(ctx: AppContext): Hono {
  const app = new Hono();
  app.get('/healthz', (c) => c.text('ok'));
  app.route('/api', buildApi(ctx) as unknown as Hono);

  app.notFound((c) =>
    c.req.path.startsWith('/api/') ? c.json({ error: 'not_found' } satisfies ApiErrorBody, 404) : c.text('Not found', 404),
  );

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      const body: ApiErrorBody = { error: err.code, ...(err.details !== undefined ? { details: err.details } : {}) };
      return c.json(body, err.status as ContentfulStatusCode);
    }
    if (err instanceof HTTPException) return c.json({ error: 'http_error' } satisfies ApiErrorBody, err.status);
    console.error(err);
    return c.json({ error: 'internal_error' } satisfies ApiErrorBody, 500);
  });
  return app;
}
