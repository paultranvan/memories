import type { Db } from './db';
import type { Env } from './env';
import type { RateLimiter } from './login-limiter';
import type { PushNotifier } from './push';
import type { Locale } from '../shared/api';

export interface AppContext {
  env: Env;
  db: Db;
  mediaDir: string;
  loginLimiter: RateLimiter;
  registerLimiter: RateLimiter;
  version: string;
  /** Push notifications; sends nothing when FCM is not configured. */
  push: PushNotifier;
}

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
  locale: Locale | null;
}

export type HonoEnv = { Variables: { user: SessionUser; sessionHash: string } };

/** An error with a stable machine-readable code, sent as `{ error: code }`. */
export class ApiError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 502,
    public readonly code: string,
    public readonly details?: unknown,
  ) {
    super(code);
  }
}
