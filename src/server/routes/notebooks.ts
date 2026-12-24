import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  MEMORY_KINDS,
  NOTEBOOK_THEMES,
  type InviteCreated,
  type InviteInfo,
  type MemberDTO,
  type MemoryKind,
  type NotebookDetail,
  type NotebookSummary,
  type NotebookTheme,
} from '../../shared/api';
import { requireMember, requireOwner } from '../access';
import { ApiError, type AppContext, type HonoEnv } from '../context';
import { hashToken, newToken } from '../crypto';
import { removeMediaFiles } from '../media-store';
import { parseJson } from '../validate';

const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

// An invitation token travels in the body, never in the path: paths end up in
// the access log of the server and of any proxy in front of it.
const inviteTokenSchema = z.object({ token: z.string().min(20).max(200) });

const notebookSchema = z.object({
  name: z.string().trim().min(1).max(80),
  emoji: z.string().trim().max(16).nullable().optional(),
});

const themeSchema = z.object({ theme: z.enum(NOTEBOOK_THEMES) });

function isTheme(value: string): value is NotebookTheme {
  return (NOTEBOOK_THEMES as readonly string[]).includes(value);
}

interface SummaryRow {
  id: string;
  name: string;
  emoji: string | null;
  role: NotebookSummary['role'];
  member_count: number;
  memory_count: number;
  last_occurred_on: string | null;
  first_occurred_on: string | null;
  cover_media_id: string | null;
  theme: string;
}

const SUMMARY_SQL = `
  SELECT n.id, n.name, n.emoji, n.theme, nm.role,
    (SELECT COUNT(*) FROM notebook_members WHERE notebook_id = n.id) AS member_count,
    (SELECT COUNT(*) FROM memories WHERE notebook_id = n.id) AS memory_count,
    (SELECT MAX(occurred_on) FROM memories WHERE notebook_id = n.id) AS last_occurred_on,
    (SELECT MIN(occurred_on) FROM memories WHERE notebook_id = n.id) AS first_occurred_on,
    (SELECT x.id FROM media x JOIN memories m ON m.id = x.memory_id
      WHERE m.notebook_id = n.id AND x.has_thumb = 1
      ORDER BY m.occurred_on DESC, m.seq DESC, x.position LIMIT 1) AS cover_media_id
  FROM notebooks n
  JOIN notebook_members nm ON nm.notebook_id = n.id AND nm.user_id = ?`;

function toSummary(r: SummaryRow): NotebookSummary {
  return {
    id: r.id,
    name: r.name,
    emoji: r.emoji,
    role: r.role,
    memberCount: r.member_count,
    memoryCount: r.memory_count,
    lastOccurredOn: r.last_occurred_on,
    firstOccurredOn: r.first_occurred_on,
    coverMediaId: r.cover_media_id,
    theme: isTheme(r.theme) ? r.theme : 'paper',
  };
}

function notebookDetail(ctx: AppContext, notebookId: string, userId: string): NotebookDetail {
  const row = ctx.db.prepare(`${SUMMARY_SQL} WHERE n.id = ?`).get(userId, notebookId) as SummaryRow | undefined;
  if (!row) throw new ApiError(404, 'not_found');
  const members = (
    ctx.db
      .prepare(
        `SELECT nm.user_id, u.display_name, nm.role, nm.joined_at
         FROM notebook_members nm JOIN users u ON u.id = nm.user_id
         WHERE nm.notebook_id = ? ORDER BY nm.joined_at`,
      )
      .all(notebookId) as { user_id: string; display_name: string; role: MemberDTO['role']; joined_at: number }[]
  ).map((m) => ({ userId: m.user_id, displayName: m.display_name, role: m.role, joinedAt: m.joined_at }));
  const tags = ctx.db
    .prepare(
      `SELECT MIN(t.tag) AS tag, COUNT(*) AS count
       FROM memory_tags t JOIN memories m ON m.id = t.memory_id
       WHERE m.notebook_id = ? GROUP BY t.tag COLLATE NOCASE ORDER BY count DESC, tag LIMIT 100`,
    )
    .all(notebookId) as { tag: string; count: number }[];
  const kinds = Object.fromEntries(MEMORY_KINDS.map((k) => [k, 0])) as Record<MemoryKind, number>;
  for (const k of ctx.db
    .prepare('SELECT kind, COUNT(*) AS n FROM memories WHERE notebook_id = ? GROUP BY kind')
    .all(notebookId) as { kind: MemoryKind; n: number }[]) {
    if (k.kind in kinds) kinds[k.kind] = k.n;
  }
  return { ...toSummary(row), members, tags, kinds };
}

/** Invitation lookup: public, the token is the secret. */
export function publicInviteRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();
  app.post('/invites/lookup', async (c) => {
    const { token } = await parseJson(c, inviteTokenSchema);
    const row = ctx.db
      .prepare(
        `SELECT n.name AS notebook_name, u.display_name AS inviter_name, i.expires_at
         FROM invites i JOIN notebooks n ON n.id = i.notebook_id JOIN users u ON u.id = i.created_by
         WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ?`,
      )
      .get(hashToken(token), Date.now()) as
      | { notebook_name: string; inviter_name: string; expires_at: number }
      | undefined;
    if (!row) throw new ApiError(404, 'invite_invalid');
    const info: InviteInfo = { notebookName: row.notebook_name, inviterName: row.inviter_name, expiresAt: row.expires_at };
    return c.json(info);
  });
  return app;
}

export function notebookRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  app.get('/notebooks', (c) => {
    const rows = ctx.db
      .prepare(`${SUMMARY_SQL} ORDER BY last_occurred_on IS NULL, last_occurred_on DESC, n.created_at DESC`)
      .all(c.get('user').id) as SummaryRow[];
    return c.json(rows.map(toSummary));
  });

  app.post('/notebooks', async (c) => {
    const input = await parseJson(c, notebookSchema);
    const user = c.get('user');
    const id = randomUUID();
    const now = Date.now();
    ctx.db.transaction(() => {
      ctx.db
        .prepare('INSERT INTO notebooks (id, name, emoji, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, input.name, input.emoji || null, user.id, now);
      ctx.db
        .prepare("INSERT INTO notebook_members (notebook_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
        .run(id, user.id, now);
    })();
    return c.json(notebookDetail(ctx, id, user.id), 201);
  });

  app.get('/notebooks/:id', (c) => c.json(notebookDetail(ctx, c.req.param('id'), c.get('user').id)));

  app.patch('/notebooks/:id', async (c) => {
    const input = await parseJson(c, notebookSchema);
    const id = c.req.param('id');
    requireOwner(ctx, id, c.get('user').id);
    ctx.db.prepare('UPDATE notebooks SET name = ?, emoji = ? WHERE id = ?').run(input.name, input.emoji || null, id);
    return c.json(notebookDetail(ctx, id, c.get('user').id));
  });

  // The theme is shared decoration: any member may change it, not only the owner.
  app.put('/notebooks/:id/theme', async (c) => {
    const { theme } = await parseJson(c, themeSchema);
    const id = c.req.param('id');
    requireMember(ctx, id, c.get('user').id);
    ctx.db.prepare('UPDATE notebooks SET theme = ? WHERE id = ?').run(theme, id);
    return c.json(notebookDetail(ctx, id, c.get('user').id));
  });

  app.delete('/notebooks/:id', async (c) => {
    const id = c.req.param('id');
    requireOwner(ctx, id, c.get('user').id);
    const mediaIds = (
      ctx.db
        .prepare('SELECT x.id FROM media x JOIN memories m ON m.id = x.memory_id WHERE m.notebook_id = ?')
        .all(id) as { id: string }[]
    ).map((r) => r.id);
    ctx.db.transaction(() => {
      ctx.db.prepare('DELETE FROM memories_fts WHERE rowid IN (SELECT seq FROM memories WHERE notebook_id = ?)').run(id);
      ctx.db.prepare('DELETE FROM notebooks WHERE id = ?').run(id);
    })();
    await Promise.all(mediaIds.map((m) => removeMediaFiles(ctx.mediaDir, m)));
    return c.body(null, 204);
  });

  // A member leaves, or the owner removes a member. The owner cannot leave:
  // a notebook always keeps its owner.
  app.delete('/notebooks/:id/members/:userId', (c) => {
    const id = c.req.param('id');
    const target = c.req.param('userId');
    const me = c.get('user').id;
    const myRole = requireMember(ctx, id, me);
    if (target !== me && myRole !== 'owner') throw new ApiError(403, 'owner_only');
    const row = ctx.db
      .prepare('SELECT role FROM notebook_members WHERE notebook_id = ? AND user_id = ?')
      .get(id, target) as { role: string } | undefined;
    if (!row) throw new ApiError(404, 'not_found');
    if (row.role === 'owner') throw new ApiError(409, 'owner_cannot_leave');
    ctx.db.prepare('DELETE FROM notebook_members WHERE notebook_id = ? AND user_id = ?').run(id, target);
    return c.body(null, 204);
  });

  // One-time invitation, valid for a week. Only its hash is stored.
  app.post('/notebooks/:id/invites', (c) => {
    const id = c.req.param('id');
    const user = c.get('user');
    requireOwner(ctx, id, user.id);
    const token = newToken();
    const now = Date.now();
    ctx.db.prepare('DELETE FROM invites WHERE expires_at <= ?').run(now);
    ctx.db
      .prepare('INSERT INTO invites (token_hash, notebook_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(token), id, user.id, now, now + INVITE_TTL_MS);
    const body: InviteCreated = { token, expiresAt: now + INVITE_TTL_MS };
    return c.json(body, 201);
  });

  app.post('/invites/accept', async (c) => {
    const user = c.get('user');
    const hash = hashToken((await parseJson(c, inviteTokenSchema)).token);
    const now = Date.now();
    const notebookId = ctx.db.transaction(() => {
      const invite = ctx.db
        .prepare('SELECT notebook_id FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
        .get(hash, now) as { notebook_id: string } | undefined;
      if (!invite) throw new ApiError(404, 'invite_invalid');
      const already = ctx.db
        .prepare('SELECT 1 FROM notebook_members WHERE notebook_id = ? AND user_id = ?')
        .get(invite.notebook_id, user.id);
      // Opening one's own invitation must not burn it.
      if (!already) {
        ctx.db
          .prepare("INSERT INTO notebook_members (notebook_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)")
          .run(invite.notebook_id, user.id, now);
        ctx.db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE token_hash = ?').run(user.id, now, hash);
      }
      return invite.notebook_id;
    })();
    return c.json({ notebookId });
  });

  return app;
}
