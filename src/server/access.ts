import type { MemberRole } from '../shared/api';
import { ApiError, type AppContext } from './context';

// Every access check answers 404 rather than 403: a non-member must not learn
// that a notebook, a memory or a media item exists.

export function requireMember(ctx: AppContext, notebookId: string, userId: string): MemberRole {
  const row = ctx.db
    .prepare('SELECT role FROM notebook_members WHERE notebook_id = ? AND user_id = ?')
    .get(notebookId, userId) as { role: MemberRole } | undefined;
  if (!row) throw new ApiError(404, 'not_found');
  return row.role;
}

export function requireOwner(ctx: AppContext, notebookId: string, userId: string): void {
  if (requireMember(ctx, notebookId, userId) !== 'owner') throw new ApiError(403, 'owner_only');
}

export interface MemoryRow {
  seq: number;
  id: string;
  notebook_id: string;
  author_id: string;
  author_name: string;
  kind: string;
  title: string;
  body: string;
  occurred_on: string;
  created_at: number;
  updated_at: number;
}

export const MEMORY_COLUMNS = `m.seq, m.id, m.notebook_id, m.author_id, u.display_name AS author_name,
  m.kind, m.title, m.body, m.occurred_on, m.created_at, m.updated_at`;

/** The memory, if it exists and the user is a member of its notebook. */
export function requireMemory(ctx: AppContext, memoryId: string, userId: string): MemoryRow {
  const row = ctx.db
    .prepare(
      `SELECT ${MEMORY_COLUMNS}
       FROM memories m
       JOIN users u ON u.id = m.author_id
       JOIN notebook_members nm ON nm.notebook_id = m.notebook_id AND nm.user_id = ?
       WHERE m.id = ?`,
    )
    .get(userId, memoryId) as MemoryRow | undefined;
  if (!row) throw new ApiError(404, 'not_found');
  return row;
}

export interface MediaRow {
  id: string;
  memory_id: string;
  kind: 'photo' | 'audio' | 'video';
  source: 'upload' | 'immich';
  mime: string;
  ext: string;
  bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  immich_asset_id: string | null;
  immich_base_url: string | null;
  taken_at: string | null;
  position: number;
  /** 1 when thumb and preview images exist (photos, videos with a poster). */
  has_thumb: number;
}

/** The media item, if it exists and the user is a member of its notebook. */
export function requireMedia(ctx: AppContext, mediaId: string, userId: string): MediaRow {
  const row = ctx.db
    .prepare(
      `SELECT x.* FROM media x
       JOIN memories m ON m.id = x.memory_id
       JOIN notebook_members nm ON nm.notebook_id = m.notebook_id AND nm.user_id = ?
       WHERE x.id = ?`,
    )
    .get(userId, mediaId) as MediaRow | undefined;
  if (!row) throw new ApiError(404, 'not_found');
  return row;
}
