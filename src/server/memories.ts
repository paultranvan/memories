import type { MediaDTO, MemoryDTO, MemoryKind } from '../shared/api';
import type { MediaRow, MemoryRow } from './access';
import type { AppContext } from './context';
import { ImmichClient } from './immich';

export function toMediaDTO(row: MediaRow): MediaDTO {
  return {
    id: row.id,
    kind: row.kind,
    source: row.source,
    mime: row.mime,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    immichUrl:
      row.immich_asset_id && row.immich_base_url
        ? ImmichClient.webUrl(row.immich_base_url, row.immich_asset_id)
        : null,
    takenAt: row.taken_at,
  };
}

/** Builds the DTOs of a list of memories with two extra queries (tags, media). */
export function toMemoryDTOs(ctx: AppContext, rows: MemoryRow[]): MemoryDTO[] {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const marks = ids.map(() => '?').join(',');
  const tags = new Map<string, string[]>();
  for (const t of ctx.db
    .prepare(`SELECT memory_id, tag FROM memory_tags WHERE memory_id IN (${marks}) ORDER BY tag`)
    .all(...ids) as { memory_id: string; tag: string }[]) {
    const list = tags.get(t.memory_id) ?? [];
    list.push(t.tag);
    tags.set(t.memory_id, list);
  }
  const media = new Map<string, MediaDTO[]>();
  for (const x of ctx.db
    .prepare(`SELECT * FROM media WHERE memory_id IN (${marks}) ORDER BY position, created_at`)
    .all(...ids) as MediaRow[]) {
    const list = media.get(x.memory_id) ?? [];
    list.push(toMediaDTO(x));
    media.set(x.memory_id, list);
  }
  return rows.map((r) => ({
    id: r.id,
    notebookId: r.notebook_id,
    kind: r.kind as MemoryKind,
    title: r.title,
    body: r.body,
    occurredOn: r.occurred_on,
    tags: tags.get(r.id) ?? [],
    media: media.get(r.id) ?? [],
    author: { id: r.author_id, displayName: r.author_name },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

/** Rewrites the full-text row of a memory. Call inside the transaction that changed it. */
export function reindexMemory(ctx: AppContext, seq: number, title: string, body: string, tags: string[]): void {
  ctx.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(seq);
  ctx.db
    .prepare('INSERT INTO memories_fts (rowid, title, body, tags) VALUES (?, ?, ?, ?)')
    .run(seq, title, body, tags.join(' '));
}

/**
 * Turns what a user typed into an FTS5 query: every word must be present, the
 * last one as a prefix. Returns null when nothing searchable is left.
 */
export function toFtsQuery(input: string): string | null {
  const words = input
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 8);
  if (words.length === 0) return null;
  return words.map((w, i) => (i === words.length - 1 ? `"${w}"*` : `"${w}"`)).join(' ');
}

/** Trims tags, drops empty ones and case-insensitive duplicates. */
export function cleanTags(tags: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim().replace(/\s+/g, ' ');
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}
