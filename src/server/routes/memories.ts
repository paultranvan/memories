import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { MEMORY_KINDS, type MemoryPage, type OnThisDayItem } from '../../shared/api';
import { MEMORY_COLUMNS, requireMember, requireMemory, type MemoryRow } from '../access';
import type { AppContext, HonoEnv } from '../context';
import { removeMediaFiles } from '../media-store';
import { cleanTags, reindexMemory, toFtsQuery, toMemoryDTOs } from '../memories';
import { parse, parseJson } from '../validate';

// A real calendar date, YYYY-MM-DD.
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  });

const memorySchema = z.object({
  kind: z.enum(MEMORY_KINDS),
  title: z.string().trim().max(200).default(''),
  body: z.string().trim().max(20_000).default(''),
  occurredOn: isoDate,
  tags: z.array(z.string().max(40)).max(12).default([]),
});

const listSchema = z.object({
  kind: z.enum(MEMORY_KINDS).optional(),
  tag: z.string().max(40).optional(),
  q: z.string().max(200).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  media: z.enum(['photo', 'audio', 'video']).optional(),
  cursor: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}_\d+$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

function setTags(ctx: AppContext, memoryId: string, tags: string[]): void {
  ctx.db.prepare('DELETE FROM memory_tags WHERE memory_id = ?').run(memoryId);
  const insert = ctx.db.prepare('INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)');
  for (const tag of tags) insert.run(memoryId, tag);
}

export function memoryRoutes(ctx: AppContext): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  // Timeline of a notebook, newest moment first, with optional filters.
  app.get('/notebooks/:id/memories', (c) => {
    const notebookId = c.req.param('id');
    requireMember(ctx, notebookId, c.get('user').id);
    const f = parse(listSchema, c.req.query());

    const where = ['m.notebook_id = @notebookId'];
    const params: Record<string, unknown> = { notebookId, limit: f.limit + 1 };
    if (f.kind) {
      where.push('m.kind = @kind');
      params.kind = f.kind;
    }
    if (f.tag) {
      where.push('EXISTS (SELECT 1 FROM memory_tags t WHERE t.memory_id = m.id AND t.tag = @tag)');
      params.tag = f.tag.trim();
    }
    if (f.from) {
      where.push('m.occurred_on >= @from');
      params.from = f.from;
    }
    if (f.to) {
      where.push('m.occurred_on <= @to');
      params.to = f.to;
    }
    if (f.media) {
      where.push('EXISTS (SELECT 1 FROM media x WHERE x.memory_id = m.id AND x.kind = @media)');
      params.media = f.media;
    }
    if (f.q?.trim()) {
      const fts = toFtsQuery(f.q);
      if (!fts) return c.json({ items: [], nextCursor: null } satisfies MemoryPage);
      where.push('m.seq IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH @fts)');
      params.fts = fts;
    }
    if (f.cursor) {
      const [on, seq] = f.cursor.split('_');
      where.push('(m.occurred_on < @cursorOn OR (m.occurred_on = @cursorOn AND m.seq < @cursorSeq))');
      params.cursorOn = on;
      params.cursorSeq = Number(seq);
    }

    const rows = ctx.db
      .prepare(
        `SELECT ${MEMORY_COLUMNS} FROM memories m JOIN users u ON u.id = m.author_id
         WHERE ${where.join(' AND ')}
         ORDER BY m.occurred_on DESC, m.seq DESC LIMIT @limit`,
      )
      .all(params) as MemoryRow[];
    const page = rows.slice(0, f.limit);
    const last = page.at(-1);
    const body: MemoryPage = {
      items: toMemoryDTOs(ctx, page),
      nextCursor: rows.length > f.limit && last ? `${last.occurred_on}_${last.seq}` : null,
    };
    return c.json(body);
  });

  app.post('/notebooks/:id/memories', async (c) => {
    const notebookId = c.req.param('id');
    const user = c.get('user');
    requireMember(ctx, notebookId, user.id);
    const input = await parseJson(c, memorySchema);
    const tags = cleanTags(input.tags);
    const id = randomUUID();
    const now = Date.now();
    ctx.db.transaction(() => {
      const res = ctx.db
        .prepare(
          `INSERT INTO memories (id, notebook_id, author_id, kind, title, body, occurred_on, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, notebookId, user.id, input.kind, input.title, input.body, input.occurredOn, now, now);
      setTags(ctx, id, tags);
      reindexMemory(ctx, Number(res.lastInsertRowid), input.title, input.body, tags);
    })();
    // After the commit, and without waiting: FCM never slows down or fails the creation.
    ctx.push.memoryAdded(id, notebookId, user.id);
    return c.json(toMemoryDTOs(ctx, [requireMemory(ctx, id, user.id)])[0], 201);
  });

  app.get('/memories/:id', (c) => {
    const row = requireMemory(ctx, c.req.param('id'), c.get('user').id);
    return c.json(toMemoryDTOs(ctx, [row])[0]);
  });

  // Any member can edit any memory of the notebook: it is a shared journal.
  app.put('/memories/:id', async (c) => {
    const user = c.get('user');
    const row = requireMemory(ctx, c.req.param('id'), user.id);
    const input = await parseJson(c, memorySchema);
    const tags = cleanTags(input.tags);
    ctx.db.transaction(() => {
      ctx.db
        .prepare('UPDATE memories SET kind = ?, title = ?, body = ?, occurred_on = ?, updated_at = ? WHERE id = ?')
        .run(input.kind, input.title, input.body, input.occurredOn, Date.now(), row.id);
      setTags(ctx, row.id, tags);
      reindexMemory(ctx, row.seq, input.title, input.body, tags);
    })();
    return c.json(toMemoryDTOs(ctx, [requireMemory(ctx, row.id, user.id)])[0]);
  });

  app.delete('/memories/:id', async (c) => {
    const row = requireMemory(ctx, c.req.param('id'), c.get('user').id);
    const mediaIds = (ctx.db.prepare('SELECT id FROM media WHERE memory_id = ?').all(row.id) as { id: string }[]).map(
      (r) => r.id,
    );
    ctx.db.transaction(() => {
      ctx.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(row.seq);
      ctx.db.prepare('DELETE FROM memories WHERE id = ?').run(row.id);
    })();
    await Promise.all(mediaIds.map((m) => removeMediaFiles(ctx.mediaDir, m)));
    return c.body(null, 204);
  });

  // Memories of the same day in earlier years, across the user's notebooks.
  app.get('/on-this-day', (c) => {
    const date = parse(isoDate, c.req.query('date'));
    const rows = ctx.db
      .prepare(
        `SELECT ${MEMORY_COLUMNS}, n.name AS notebook_name
         FROM memories m
         JOIN users u ON u.id = m.author_id
         JOIN notebooks n ON n.id = m.notebook_id
         JOIN notebook_members nm ON nm.notebook_id = m.notebook_id AND nm.user_id = ?
         WHERE substr(m.occurred_on, 6) = ? AND m.occurred_on < ?
         ORDER BY m.occurred_on DESC, m.seq DESC LIMIT 20`,
      )
      .all(c.get('user').id, date.slice(5), date) as (MemoryRow & { notebook_name: string })[];
    const year = Number(date.slice(0, 4));
    const dtos = toMemoryDTOs(ctx, rows);
    const body: OnThisDayItem[] = rows.map((r, i) => ({
      memory: dtos[i]!,
      notebookName: r.notebook_name,
      yearsAgo: year - Number(r.occurred_on.slice(0, 4)),
    }));
    return c.json(body);
  });

  return app;
}

