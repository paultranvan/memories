// Types shared by the server and the web/Android client: the API contract.

export const MEMORY_KINDS = ['first_time', 'quote', 'milestone', 'moment'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const LOCALES = ['fr', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

/**
 * Look of a notebook, shared by its members. `paper` is the default; the others
 * also change some words of the interface. Every theme follows the system's
 * dark mode with a night version of its own.
 */
export const NOTEBOOK_THEMES = ['paper', 'polaroid', 'travel', 'arcade', 'comic', 'school', 'mission'] as const;
export type NotebookTheme = (typeof NOTEBOOK_THEMES)[number];

export type MediaKind = 'photo' | 'audio' | 'video';
export type MediaSource = 'upload' | 'immich';
export type MemberRole = 'owner' | 'member';

export interface ServerMeta {
  name: 'memories';
  /** Kept for compatibility: not the deployed code, see `commit`. */
  version: string;
  /**
   * Short hash of the commit the server was built from, or `dev` outside a release archive.
   * Absent from servers older than this field: the client must not rely on it.
   */
  commit?: string;
  /** Date of that commit, `YYYY-MM-DD`, or null when `commit` is `dev`. Absent from older servers. */
  committedOn?: string | null;
  /** bootstrap: no account exists yet, the first one can be created freely. */
  registration: 'open' | 'invite' | 'bootstrap';
  /** Largest file the server accepts in one upload, in bytes (for a video, with its poster). */
  maxUploadBytes: number;
}

export interface UserDTO {
  id: string;
  email: string;
  displayName: string;
  locale: Locale | null;
}

export interface AuthResponse {
  token: string;
  user: UserDTO;
}

export interface NotebookSummary {
  id: string;
  name: string;
  emoji: string | null;
  role: MemberRole;
  memberCount: number;
  memoryCount: number;
  lastOccurredOn: string | null;
  /** Date of the oldest memory: the mission theme counts days from it. */
  firstOccurredOn: string | null;
  coverMediaId: string | null;
  theme: NotebookTheme;
}

export interface MemberDTO {
  userId: string;
  displayName: string;
  role: MemberRole;
  joinedAt: number;
}

export interface NotebookDetail extends NotebookSummary {
  members: MemberDTO[];
  tags: { tag: string; count: number }[];
  kinds: Record<MemoryKind, number>;
}

export interface MediaDTO {
  id: string;
  kind: MediaKind;
  source: MediaSource;
  mime: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  /** Link to the photo in the Immich web app, when the photo comes from Immich. */
  immichUrl: string | null;
  takenAt: string | null;
}

export interface MemoryDTO {
  id: string;
  notebookId: string;
  kind: MemoryKind;
  title: string;
  body: string;
  /** Calendar date of the moment, YYYY-MM-DD. */
  occurredOn: string;
  tags: string[];
  media: MediaDTO[];
  author: { id: string; displayName: string };
  createdAt: number;
  updatedAt: number;
}

export interface MemoryInput {
  kind: MemoryKind;
  title?: string;
  body?: string;
  occurredOn: string;
  tags?: string[];
}

export interface MemoryPage {
  items: MemoryDTO[];
  nextCursor: string | null;
}

export interface OnThisDayItem {
  memory: MemoryDTO;
  notebookName: string;
  yearsAgo: number;
}

export interface InviteCreated {
  token: string;
  expiresAt: number;
}

export interface InviteInfo {
  notebookName: string;
  inviterName: string;
  expiresAt: number;
}

export interface ImmichStatus {
  connected: boolean;
  baseUrl: string | null;
}

export interface ImmichAsset {
  id: string;
  kind: 'photo' | 'video';
  takenAt: string | null;
  /** Length of a video, when Immich knows it. */
  durationMs: number | null;
}

export interface ImmichPerson {
  id: string;
  name: string;
}

export interface ImmichSearchResult {
  items: ImmichAsset[];
  nextPage: string | null;
}

export interface ApiErrorBody {
  error: string;
  details?: unknown;
}

export const PUSH_PLATFORMS = ['android'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

/**
 * Body of `PUT /api/push-tokens`: registers this device for the current user,
 * or refreshes it. The locale is the language the notifications are written in.
 */
export interface PushTokenInput {
  token: string;
  platform: PushPlatform;
  locale?: Locale;
}

/** Body of `DELETE /api/push-tokens`: forgets this device, if it is the user's. */
export interface PushTokenRemoval {
  token: string;
}

/** Body of `POST /api/push-tokens/status`: the token stays out of URLs and proxy logs. */
export interface PushTokenStatusQuery {
  token: string;
}

/**
 * Answer of `POST /api/push-tokens/status`: whether the server can send
 * notifications at all, and whether this token is registered for the
 * current user (another account's token answers `false`).
 */
export interface PushTokenStatus {
  enabled: boolean;
  registered: boolean;
}

/** `data` of the push notification sent when a memory is added. */
export interface MemoryAddedPushData {
  memoryId: string;
  notebookId: string;
}

/** Durations, in days, a public link to a memory can be valid for. */
export const SHARE_DURATIONS_DAYS = [1, 7, 30] as const;
export const DEFAULT_SHARE_DAYS = 7;

/** Body of `PUT /api/memories/:id/share`: null makes a link with no end date. */
export interface PublicShareInput {
  expiresInDays: number | null;
}

/** The public link of a memory, opened at `<server>/s/<token>` without an account. */
export interface PublicShare {
  token: string;
  createdAt: number;
  /** null: valid until sharing is stopped. */
  expiresAt: number | null;
}
