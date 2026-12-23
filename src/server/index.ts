import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { secureHeaders } from 'hono/secure-headers';
import { describeBuild } from './build-info';
import { buildApp, buildContext, HTTP_SERVER_OPTIONS } from './app';
import { loadEnv } from './env';

const env = loadEnv();
const ctx = buildContext(env);
const app = buildApp(ctx);

// The built web app, when present. In development Vite serves it instead.
const webDir = path.resolve('dist/web');
if (existsSync(path.join(webDir, 'index.html'))) {
  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'blob:', 'data:'],
        mediaSrc: ["'self'", 'blob:'],
        // The video encoder of the web app (Mediabunny) starts its workers from blob: URLs.
        workerSrc: ["'self'", 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
      referrerPolicy: 'no-referrer',
      permissionsPolicy: { microphone: ['self'], camera: [], geolocation: [] },
    }),
  );
  app.use('*', serveStatic({ root: path.relative(process.cwd(), webDir) }));
  // The client routes with the URL fragment, so only the root needs index.html.
  app.get('/', async (c) => c.html(await readFile(path.join(webDir, 'index.html'), 'utf8')));
}

const server = serve({ fetch: app.fetch, hostname: env.host, port: env.port, serverOptions: HTTP_SERVER_OPTIONS }, (info) => {
  console.log(`memories ${describeBuild()} listening on http://${info.address}:${info.port} (${env.nodeEnv})`);
});

function shutdown(): void {
  server.close(() => {
    ctx.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
