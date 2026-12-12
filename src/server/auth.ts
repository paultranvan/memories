import type { MiddlewareHandler } from 'hono';
import type { Locale } from '../shared/api';
import { ApiError, type AppContext, type HonoEnv } from './context';
import { hashToken, newToken } from './crypto';

const SESSION_TTL_MS = 180 * 24 * 3600 * 1000;
const TOUCH_EVERY_MS = 3600 * 1000;

export function createSession(ctx: AppContext, userId: string): string {
  const token = newToken();
  const now = Date.now();
  ctx.db
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(hashToken(token), userId, now, now, now + SESSION_TTL_MS);
  return token;
}

interface SessionRow {
  token_hash: string;
  last_seen_at: number;
  expires_at: number;
  id: string;
  email: string;
  display_name: string;
  locale: Locale | null;
}

/** Requires `Authorization: Bearer <session token>`; a session slides while it is used. */
export function requireAuth(ctx: AppContext): MiddlewareHandler<HonoEnv> {
  return async (c, next) => {
    const match = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(c.req.header('authorization') ?? '');
    if (!match) throw new ApiError(401, 'unauthenticated');
    const hash = hashToken(match[1]!);
    const row = ctx.db
      .prepare(
        `SELECT s.token_hash, s.last_seen_at, s.expires_at, u.id, u.email, u.display_name, u.locale
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      )
      .get(hash) as SessionRow | undefined;
    const now = Date.now();
    if (!row || row.expires_at <= now) {
      if (row) ctx.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
      throw new ApiError(401, 'unauthenticated');
    }
    if (now - row.last_seen_at > TOUCH_EVERY_MS) {
      ctx.db
        .prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?')
        .run(now, now + SESSION_TTL_MS, hash);
    }
    c.set('user', { id: row.id, email: row.email, displayName: row.display_name, locale: row.locale });
    c.set('sessionHash', hash);
    await next();
  };
}
