import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { LOCALES, type AuthResponse, type ServerMeta, type UserDTO } from '../../shared/api';
import { createSession } from '../auth';
import { BUILD_INFO } from '../build-info';
import { clientAddress } from '../client-address';
import { ApiError, type AppContext, type HonoEnv } from '../context';
import { DUMMY_PASSWORD_HASH, hashPassword, hashToken, verifyPassword } from '../crypto';
import { loginLimits, registerLimits } from '../login-limiter';
import { parseJson } from '../validate';

const email = z.string().trim().toLowerCase().pipe(z.email().max(200));
const password = z.string().min(8).max(200);

const registerSchema = z.object({
  email,
  password,
  displayName: z.string().trim().min(1).max(60),
  locale: z.enum(LOCALES).optional(),
  inviteToken: z.string().min(20).max(200).optional(),
});

const loginSchema = z.object({ email, password: z.string().min(1).max(200) });

const profileSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  locale: z.enum(LOCALES).optional(),
});

const passwordSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword: password });

function userCount(ctx: AppContext): number {
  return (ctx.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
}

export function publicAuthRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  app.get('/meta', (c) => {
    const meta: ServerMeta = {
      name: 'memories',
      version: ctx.version,
      commit: BUILD_INFO.commit,
      committedOn: BUILD_INFO.committedOn,
      registration: userCount(ctx) === 0 ? 'bootstrap' : ctx.env.registration,
      maxUploadBytes: ctx.env.maxUploadBytes,
    };
    return c.json(meta);
  });

  app.post('/auth/register', async (c) => {
    const input = await parseJson(c, registerSchema);
    const inviteHash = input.inviteToken ? hashToken(input.inviteToken) : null;
    const now = Date.now();
    const findInvite = (): string | null => {
      if (!inviteHash) return null;
      const invite = ctx.db
        .prepare('SELECT notebook_id FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
        .get(inviteHash, now) as { notebook_id: string } | undefined;
      return invite?.notebook_id ?? null;
    };
    // Whether this account may be created, and the notebook it joins. Checked
    // before the (deliberately slow) password hash, and again in the
    // transaction: the server may have got its first account in between.
    const admit = (): string | null => {
      const notebookId = findInvite();
      if (userCount(ctx) === 0) {
        const only = ctx.env.firstAccountEmail;
        if (only && input.email !== only) throw new ApiError(403, 'invite_required');
        return notebookId;
      }
      if (ctx.env.registration === 'open' || notebookId) return notebookId;
      throw new ApiError(403, inviteHash ? 'invite_invalid' : 'invite_required');
    };
    admit();

    const limits = registerLimits(clientAddress(c));
    if (!ctx.registerLimiter.tryReserve(limits)) throw new ApiError(429, 'too_many_attempts');
    const passwordHash = await hashPassword(input.password);
    const id = randomUUID();
    ctx.db.transaction(() => {
      const notebookId = admit();
      if (ctx.db.prepare('SELECT 1 FROM users WHERE email = ?').get(input.email)) {
        throw new ApiError(409, 'email_taken');
      }
      ctx.db
        .prepare('INSERT INTO users (id, email, display_name, password_hash, locale, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, input.email, input.displayName, passwordHash, input.locale ?? null, now);
      if (notebookId) {
        ctx.db
          .prepare("INSERT INTO notebook_members (notebook_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)")
          .run(notebookId, id, now);
        ctx.db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE token_hash = ?').run(id, now, inviteHash);
      }
    })();

    const user: UserDTO = { id, email: input.email, displayName: input.displayName, locale: input.locale ?? null };
    const body: AuthResponse = { token: createSession(ctx, id), user };
    return c.json(body, 201);
  });

  app.post('/auth/login', async (c) => {
    const input = await parseJson(c, loginSchema);
    const limits = loginLimits(input.email, clientAddress(c));
    if (!ctx.loginLimiter.tryReserve(limits)) throw new ApiError(429, 'too_many_attempts');
    const row = ctx.db
      .prepare('SELECT id, email, display_name, password_hash, locale FROM users WHERE email = ?')
      .get(input.email) as
      | { id: string; email: string; display_name: string; password_hash: string; locale: UserDTO['locale'] }
      | undefined;
    const ok = await verifyPassword(input.password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!row || !ok) throw new ApiError(401, 'invalid_credentials');
    ctx.loginLimiter.release(limits);
    const body: AuthResponse = {
      token: createSession(ctx, row.id),
      user: { id: row.id, email: row.email, displayName: row.display_name, locale: row.locale },
    };
    return c.json(body);
  });

  return app;
}

export function accountRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  app.post('/auth/logout', (c) => {
    ctx.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(c.get('sessionHash'));
    return c.body(null, 204);
  });

  app.get('/me', (c) => c.json(c.get('user') satisfies UserDTO));

  app.patch('/me', async (c) => {
    const input = await parseJson(c, profileSchema);
    const user = c.get('user');
    const next: UserDTO = {
      ...user,
      displayName: input.displayName ?? user.displayName,
      locale: input.locale ?? user.locale,
    };
    ctx.db.prepare('UPDATE users SET display_name = ?, locale = ? WHERE id = ?').run(next.displayName, next.locale, user.id);
    return c.json(next);
  });

  // Changing the password signs every other device out.
  app.post('/me/password', async (c) => {
    const input = await parseJson(c, passwordSchema);
    const user = c.get('user');
    const limits = loginLimits(user.email, clientAddress(c));
    if (!ctx.loginLimiter.tryReserve(limits)) throw new ApiError(429, 'too_many_attempts');
    const row = ctx.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id) as { password_hash: string };
    if (!(await verifyPassword(input.currentPassword, row.password_hash))) {
      throw new ApiError(403, 'invalid_credentials');
    }
    ctx.loginLimiter.release(limits);
    const hash = await hashPassword(input.newPassword);
    ctx.db.transaction(() => {
      ctx.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
      ctx.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(user.id, c.get('sessionHash'));
    })();
    return c.body(null, 204);
  });

  return app;
}
