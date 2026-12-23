import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Hono } from 'hono';
import type { AuthResponse } from '../shared/api';
import { buildApp, buildContext } from './app';
import type { AppContext } from './context';
import { loadEnv, type Env } from './env';
import type { PushSender } from './push';

export interface TestApp {
  app: Hono;
  ctx: AppContext;
  /** Sends a JSON request, optionally as a signed-in user. */
  call: (method: string, url: string, opts?: { token?: string; body?: unknown }) => Promise<Response>;
  register: (name: string, inviteToken?: string) => Promise<AuthResponse>;
  close: () => void;
}

export function createTestApp(overrides: Partial<Env> = {}, opts: { push?: PushSender; log?: (message: string) => void } = {}): TestApp {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'memories-test-'));
  const env = { ...loadEnv({ NODE_ENV: 'test', DATA_DIR: dataDir, REGISTRATION: 'open' }), ...overrides };
  // Server lines are kept out of the test output unless a test listens to them.
  const ctx = buildContext(env, { log: opts.log ?? (() => {}) });
  if (opts.push) ctx.push.setSender(opts.push);
  const app = buildApp(ctx);

  const call: TestApp['call'] = async (method, url, opts = {}) =>
    app.request(url, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

  return {
    app,
    ctx,
    call,
    async register(name, inviteToken) {
      const res = await call('POST', '/api/auth/register', {
        body: { email: `${name}@example.test`, password: `password-${name}`, displayName: name, inviteToken },
      });
      if (res.status !== 201) throw new Error(`register ${name}: ${res.status} ${await res.text()}`);
      return (await res.json()) as AuthResponse;
    },
    close() {
      ctx.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
