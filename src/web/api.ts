import { Capacitor } from '@capacitor/core';
import type {
  ApiErrorBody,
  AuthResponse,
  ImmichPerson,
  ImmichSearchResult,
  ImmichStatus,
  InviteCreated,
  InviteInfo,
  Locale,
  MediaDTO,
  MemoryDTO,
  MemoryInput,
  MemoryPage,
  NotebookDetail,
  NotebookSummary,
  NotebookTheme,
  OnThisDayItem,
  PublicShare,
  PublicShareInput,
  PushTokenInput,
  PushTokenRemoval,
  PushTokenStatus,
  PushTokenStatusQuery,
  ServerMeta,
  UserDTO,
} from '../shared/api';

const TOKEN_KEY = 'memories.token';
const SERVER_KEY = 'memories.server';

/** True inside the Android app, where the server lives at another address. */
export const isNative = Capacitor.isNativePlatform();

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the session lasts until the page closes.
  }
}

let token = read(TOKEN_KEY);
let server = isNative ? (read(SERVER_KEY) ?? import.meta.env.VITE_DEFAULT_SERVER ?? '') : '';

export function getToken(): string | null {
  return token;
}

export function setToken(value: string | null): void {
  token = value;
  write(TOKEN_KEY, value);
}

/** Address of the server; empty on the web, where the app is served by it. */
export function getServerUrl(): string {
  return server;
}

export function setServerUrl(value: string): void {
  server = value.trim().replace(/\/+$/, '');
  write(SERVER_KEY, server);
}

/** Public address of the server, for links meant to be shared. */
export function publicOrigin(): string {
  return server || window.location.origin;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(code);
  }
}

export const SIGNED_OUT_EVENT = 'memories:signed-out';

async function send(method: string, path: string, body?: unknown, auth = true): Promise<Response> {
  const headers: Record<string, string> = {};
  if (auth && token) headers.authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(`${server}/api${path}`, { method, headers, body: payload });
  } catch {
    throw new ApiError(0, 'network');
  }
  if (res.ok) return res;
  let parsed: ApiErrorBody | null = null;
  try {
    parsed = (await res.json()) as ApiErrorBody;
  } catch {
    // Not a JSON answer (proxy error page, wrong address).
  }
  if (res.status === 401 && auth && parsed?.error === 'unauthenticated') {
    setToken(null);
    window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
  }
  throw new ApiError(res.status, parsed?.error ?? 'generic', parsed?.details);
}

async function json<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
  const res = await send(method, path, body, auth);
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

/** What the client could read from a video before sending it; every part is optional. */
export interface VideoMeta {
  durationMs?: number;
  width?: number;
  height?: number;
  poster?: Blob;
}

export interface MemoryFilters {
  kind?: string;
  tag?: string;
  q?: string;
  media?: 'photo' | 'audio' | 'video';
  cursor?: string;
}

export const api = {
  meta: () => json<ServerMeta>('GET', '/meta', undefined, false),
  register: (input: { email: string; password: string; displayName: string; locale?: Locale; inviteToken?: string }) =>
    json<AuthResponse>('POST', '/auth/register', input, false),
  login: (email: string, password: string) => json<AuthResponse>('POST', '/auth/login', { email, password }, false),
  logout: () => json<void>('POST', '/auth/logout'),
  me: () => json<UserDTO>('GET', '/me'),
  updateMe: (input: { displayName?: string; locale?: Locale }) => json<UserDTO>('PATCH', '/me', input),
  changePassword: (currentPassword: string, newPassword: string) =>
    json<void>('POST', '/me/password', { currentPassword, newPassword }),

  notebooks: () => json<NotebookSummary[]>('GET', '/notebooks'),
  createNotebook: (name: string, emoji: string | null) => json<NotebookDetail>('POST', '/notebooks', { name, emoji }),
  notebook: (id: string) => json<NotebookDetail>('GET', `/notebooks/${id}`),
  updateNotebook: (id: string, name: string, emoji: string | null) =>
    json<NotebookDetail>('PATCH', `/notebooks/${id}`, { name, emoji }),
  setNotebookTheme: (id: string, theme: NotebookTheme) => json<NotebookDetail>('PUT', `/notebooks/${id}/theme`, { theme }),
  deleteNotebook: (id: string) => json<void>('DELETE', `/notebooks/${id}`),
  removeMember: (id: string, userId: string) => json<void>('DELETE', `/notebooks/${id}/members/${userId}`),
  createInvite: (id: string) => json<InviteCreated>('POST', `/notebooks/${id}/invites`),
  inviteInfo: (inviteToken: string) => json<InviteInfo>('POST', '/invites/lookup', { token: inviteToken }, false),
  acceptInvite: (inviteToken: string) => json<{ notebookId: string }>('POST', '/invites/accept', { token: inviteToken }),

  memories: (notebookId: string, filters: MemoryFilters) => {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) query.set(k, v);
    return json<MemoryPage>('GET', `/notebooks/${notebookId}/memories?${query}`);
  },
  createMemory: (notebookId: string, input: MemoryInput) =>
    json<MemoryDTO>('POST', `/notebooks/${notebookId}/memories`, input),
  memory: (id: string) => json<MemoryDTO>('GET', `/memories/${id}`),
  updateMemory: (id: string, input: MemoryInput) => json<MemoryDTO>('PUT', `/memories/${id}`, input),
  deleteMemory: (id: string) => json<void>('DELETE', `/memories/${id}`),
  memoryShare: (id: string) => json<PublicShare | null>('GET', `/memories/${id}/share`),
  shareMemory: (id: string, expiresInDays: number | null) =>
    json<PublicShare>('PUT', `/memories/${id}/share`, { expiresInDays } satisfies PublicShareInput),
  unshareMemory: (id: string) => json<void>('DELETE', `/memories/${id}/share`),
  onThisDay: (date: string) => json<OnThisDayItem[]>('GET', `/on-this-day?date=${date}`),

  uploadMedia: (memoryId: string, file: Blob, kind: 'photo' | 'audio', durationMs?: number) => {
    const form = new FormData();
    form.set('file', file, file instanceof File ? file.name : 'recording');
    form.set('kind', kind);
    if (durationMs !== undefined) form.set('durationMs', String(Math.round(durationMs)));
    return json<MediaDTO>('POST', `/memories/${memoryId}/media`, form);
  },
  uploadVideo: (memoryId: string, file: File, meta: VideoMeta) => {
    const form = new FormData();
    form.set('file', file, file.name || 'video');
    form.set('kind', 'video');
    if (meta.durationMs !== undefined) form.set('durationMs', String(Math.round(meta.durationMs)));
    if (meta.width) form.set('width', String(meta.width));
    if (meta.height) form.set('height', String(meta.height));
    if (meta.poster) form.set('poster', meta.poster, 'poster.jpg');
    return json<MediaDTO>('POST', `/memories/${memoryId}/media`, form);
  },
  deleteMedia: (id: string) => json<void>('DELETE', `/media/${id}`),

  immichStatus: () => json<ImmichStatus>('GET', '/immich/connection'),
  immichConnect: (baseUrl: string, apiKey: string) => json<ImmichStatus>('PUT', '/immich/connection', { baseUrl, apiKey }),
  immichDisconnect: () => json<void>('DELETE', '/immich/connection'),
  immichPeople: () => json<ImmichPerson[]>('GET', '/immich/people'),
  immichSearch: (params: { takenAfter?: string; takenBefore?: string; personId?: string; query?: string; cursor?: string }) =>
    json<ImmichSearchResult>('POST', '/immich/search', params),
  linkImmich: (memoryId: string, assetIds: string[]) =>
    json<MediaDTO[]>('POST', `/memories/${memoryId}/media/immich`, { assetIds }),

  registerPushToken: (input: PushTokenInput) => json<void>('PUT', '/push-tokens', input),
  unregisterPushToken: (token: string) => json<void>('DELETE', '/push-tokens', { token } satisfies PushTokenRemoval),
  pushTokenStatus: (token: string) =>
    json<PushTokenStatus>('POST', '/push-tokens/status', { token } satisfies PushTokenStatusQuery),

  /** Fetches a protected file (image, audio) with the session. */
  blob: async (path: string) => (await send('GET', path)).blob(),
};
