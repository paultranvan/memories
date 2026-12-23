import { Hono } from 'hono';
import { z } from 'zod';
import { LOCALES, PUSH_PLATFORMS, type PushTokenStatus } from '../../shared/api';
import type { AppContext, HonoEnv } from '../context';
import { parseJson } from '../validate';

// FCM registration tokens are about 160 characters of [A-Za-z0-9_:-].
const token = z
  .string()
  .min(20)
  .max(4096)
  .regex(/^[A-Za-z0-9_:.-]+$/);

const registerSchema = z.object({
  token,
  platform: z.enum(PUSH_PLATFORMS),
  locale: z.enum(LOCALES).optional(),
});

const tokenSchema = z.object({ token });

/** Devices kept per account; the least recently refreshed ones go first. */
const MAX_TOKENS_PER_USER = 20;

export function pushRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  // Registers this device for the current user, or refreshes it. A token is a
  // device's: one registered by another account (same phone, other account)
  // now belongs to this one.
  app.put('/push-tokens', async (c) => {
    const input = await parseJson(c, registerSchema);
    const user = c.get('user');
    const now = Date.now();
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `INSERT INTO push_tokens (token, user_id, platform, locale, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (token) DO UPDATE SET
             user_id = excluded.user_id, platform = excluded.platform, locale = excluded.locale,
             created_at = CASE WHEN push_tokens.user_id = excluded.user_id THEN push_tokens.created_at ELSE excluded.created_at END,
             updated_at = excluded.updated_at`,
        )
        .run(input.token, user.id, input.platform, input.locale ?? null, now, now);
      ctx.db
        .prepare(
          `DELETE FROM push_tokens WHERE user_id = ? AND token NOT IN
             (SELECT token FROM push_tokens WHERE user_id = ? ORDER BY updated_at DESC, token LIMIT ?)`,
        )
        .run(user.id, user.id, MAX_TOKENS_PER_USER);
    })();
    return c.body(null, 204);
  });

  // Forgets this device. Only the user's own tokens can go; the answer is the
  // same either way, so it tells nothing about other accounts.
  app.delete('/push-tokens', async (c) => {
    const input = await parseJson(c, tokenSchema);
    ctx.db.prepare('DELETE FROM push_tokens WHERE token = ? AND user_id = ?').run(input.token, c.get('user').id);
    return c.body(null, 204);
  });

  // Whether the server can send at all, and whether this device is registered
  // for the current user. Another account's token answers like an unknown one.
  app.post('/push-tokens/status', async (c) => {
    const input = await parseJson(c, tokenSchema);
    const row = ctx.db
      .prepare('SELECT 1 FROM push_tokens WHERE token = ? AND user_id = ?')
      .get(input.token, c.get('user').id);
    return c.json({ enabled: ctx.push.enabled, registered: row !== undefined } satisfies PushTokenStatus);
  });

  return app;
}
