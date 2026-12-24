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
import { newLoginLimiter, newRegisterLimiter } from './login-limiter';
import { createFcmSender, PushNotifier, pushStartupLine, readServiceAccount } from './push';
import { accountRoutes, publicAuthRoutes } from './routes/auth';
import { immichRoutes } from './routes/immich';
import { isUpload, mediaRoutes } from './routes/media';
import { memoryRoutes } from './routes/memories';
import { notebookRoutes, publicInviteRoutes } from './routes/notebooks';
import { pushRoutes } from './routes/push';
import { publicShareRoutes, shareRoutes } from './routes/shares';

export const VERSION = '0.1.0';

const JSON_LIMIT = 64 * 1024;

/**
 * Options of the Node HTTP server. Node cuts a request that takes more than
 * five minutes to arrive (408, then the connection is closed): a phone
 * sending a large video on a slow uplink often takes longer, and the client
 * then sees a dropped connection instead of an answer. Uploads get half an
 * hour; headers must still arrive within Node's default minute.
 */
export const HTTP_SERVER_OPTIONS = { requestTimeout: 30 * 60 * 1000 } as const;

/** `log` receives the server's own lines (push state, push failures); tests capture them. */
export function buildContext(env: Env, opts: { log?: (message: string) => void } = {}): AppContext {
  const log = opts.log ?? ((m: string) => console.error(m));
  mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
  const mediaDir = path.join(env.dataDir, 'media');
  mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  const db = openDb(path.join(env.dataDir, 'memories.db'));
  const account = env.fcmServiceAccountFile ? readServiceAccount(env.fcmServiceAccountFile) : null;
  log(pushStartupLine(account));
  const sender = account ? createFcmSender(account) : null;
  return {
    env,
    db,
    mediaDir,
    loginLimiter: newLoginLimiter(),
    registerLimiter: newRegisterLimiter(),
    version: VERSION,
    push: new PushNotifier(db, sender, log),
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
    c.res.headers.set('strict-transport-security', 'max-age=15552000; includeSubDomains');
  });

  // Hono reads a body of undeclared length (chunked) into memory to measure
  // it, before the next handler runs. So only small bodies are accepted here,
  // where nobody is signed in yet; the upload route sets its own, larger
  // limit after the session check (routes/media.ts).
  const smallBody = bodyLimit({ maxSize: JSON_LIMIT, onError: () => { throw new ApiError(413, 'too_large'); } });
  api.use('*', (c, next) => (isUpload(c.req.method, c.req.path) ? next() : smallBody(c, next)));

  // Public routes first: everything registered after `requireAuth` needs a session.
  api.route('/', publicAuthRoutes(ctx));
  api.route('/', publicInviteRoutes(ctx));
  api.use('*', requireAuth(ctx));
  api.route('/', accountRoutes(ctx));
  api.route('/', notebookRoutes(ctx));
  api.route('/', memoryRoutes(ctx));
  api.route('/', mediaRoutes(ctx));
  api.route('/', immichRoutes(ctx));
  api.route('/', pushRoutes(ctx));
  api.route('/', shareRoutes(ctx));

  return api;
}

export function buildApp(ctx: AppContext): Hono {
  const app = new Hono();
  app.get('/healthz', (c) => c.text('ok'));
  app.route('/api', buildApi(ctx) as unknown as Hono);
  // Public links to one memory: server-rendered pages, opened without a session.
  app.route('/s', publicShareRoutes(ctx));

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
