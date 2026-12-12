import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { ImmichAsset, ImmichPerson, ImmichSearchResult } from '../shared/api';
import { ApiError } from './context';

// Client for the parts of the Immich API this app reads. Checked against the
// OpenAPI specification of Immich 3.4.2 and 4.0.0-rc:
//   GET  /api/api-keys/me                         (no permission)
//   GET  /api/people                              person.read
//   POST /api/search/metadata, /api/search/smart  asset.read
//   GET  /api/assets/{id}                         asset.read
//   GET  /api/assets/{id}/thumbnail               asset.view
// Search uses `filter`/`orderBy`/`cursor`, which replaced the flat parameters
// (takenAfter, personIds, page...) deprecated in Immich 3.2.0.

export const REQUIRED_PERMISSIONS = ['asset.read', 'asset.view', 'person.read'] as const;

const TIMEOUT_MS = 20_000;
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

// Addresses a user-supplied server URL must not point to, unless the operator
// allows private hosts: this server would otherwise fetch internal services on
// a user's behalf.
const PRIVATE = new BlockList();
PRIVATE.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('::', 127, 'ipv6'); // :: and ::1
PRIVATE.addSubnet('fc00::', 7, 'ipv6');
PRIVATE.addSubnet('fe80::', 10, 'ipv6');

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return PRIVATE.check(address, 'ipv4');
  if (family === 6) {
    // An IPv4-mapped address is judged as the IPv4 address it carries. (A
    // BlockList rule for ::ffff:0:0/96 would match every IPv4 address.)
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return PRIVATE.check(mapped[1]!, 'ipv4');
    // The same, as a URL writes it: ::ffff:a00:1 is 10.0.0.1.
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (hex) {
      const [hi, lo] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)];
      return PRIVATE.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
    }
    return PRIVATE.check(address, 'ipv6');
  }
  return true;
}

/** Normalises what a user typed: `https://photos.example.org/` or `.../api` → origin + path. */
export function normalizeBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new ApiError(400, 'immich_invalid_url');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ApiError(400, 'immich_invalid_url');
  if (url.username || url.password) throw new ApiError(400, 'immich_invalid_url');
  const pathname = url.pathname.replace(/\/+$/, '').replace(/\/api$/, '');
  return `${url.origin}${pathname}`;
}

async function assertPublicHost(baseUrl: string): Promise<void> {
  const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new ApiError(502, 'immich_unreachable');
    }
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new ApiError(400, 'immich_private_host');
  }
}

interface RawAsset {
  id: string;
  type: string;
  localDateTime?: string;
  fileCreatedAt?: string;
}

export interface ImmichSearchParams {
  takenAfter?: string;
  takenBefore?: string;
  personId?: string;
  query?: string;
  cursor?: string;
}

export class ImmichClient {
  constructor(
    readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly allowPrivateHosts: boolean,
  ) {}

  private async request(path: string, init: { method?: string; body?: unknown; accept?: string } = {}): Promise<Response> {
    if (!this.allowPrivateHosts) await assertPublicHost(this.baseUrl);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api${path}`, {
        method: init.method ?? 'GET',
        headers: {
          'x-api-key': this.apiKey,
          accept: init.accept ?? 'application/json',
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        // A redirect could lead to an address that was not checked above.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new ApiError(502, 'immich_unreachable');
    }
    if (res.status === 401) throw new ApiError(502, 'immich_unauthorized');
    if (res.status === 403) throw new ApiError(502, 'immich_forbidden');
    if (res.status === 404) throw new ApiError(404, 'immich_not_found');
    if (!res.ok) throw new ApiError(502, 'immich_error', { status: res.status });
    return res;
  }

  private async json<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
    const res = await this.request(path, init);
    try {
      return (await res.json()) as T;
    } catch {
      // Not JSON: the URL answers, but it is not an Immich server.
      throw new ApiError(502, 'immich_error');
    }
  }

  /** Permissions of the API key that are missing for this app (empty when all is fine). */
  async missingPermissions(): Promise<string[]> {
    const key = await this.json<{ permissions?: string[] }>('/api-keys/me');
    const granted = new Set(key.permissions ?? []);
    if (granted.has('all')) return [];
    return REQUIRED_PERMISSIONS.filter((p) => !granted.has(p));
  }

  async people(): Promise<ImmichPerson[]> {
    const res = await this.json<{ people?: { id: string; name: string }[] }>('/people?size=1000');
    return (res.people ?? [])
      .filter((p) => p.name)
      .map((p) => ({ id: p.id, name: p.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async search(params: ImmichSearchParams): Promise<ImmichSearchResult> {
    const filter: Record<string, unknown> = { type: { eq: 'IMAGE' } };
    if (params.takenAfter || params.takenBefore) {
      filter.takenAt = {
        ...(params.takenAfter ? { gte: params.takenAfter } : {}),
        ...(params.takenBefore ? { lt: params.takenBefore } : {}),
      };
    }
    if (params.personId) filter.personIds = { any: [params.personId] };

    const query = params.query?.trim();
    // Smart search ranks by relevance and has no cursor before Immich 4: one page only.
    const body = query
      ? { query, filter, size: 60 }
      : {
          filter,
          size: 60,
          orderBy: { field: 'fileCreatedAt', direction: 'desc' },
          ...(params.cursor ? { cursor: params.cursor } : {}),
        };
    const res = await this.json<{ assets?: { items?: RawAsset[]; nextCursor?: string | null } }>(
      query ? '/search/smart' : '/search/metadata',
      { method: 'POST', body },
    );
    const items = (res.assets?.items ?? []).map(toAsset);
    return { items, nextPage: query ? null : (res.assets?.nextCursor ?? null) };
  }

  async asset(id: string): Promise<ImmichAsset & { type: string }> {
    const raw = await this.json<RawAsset>(`/assets/${id}`);
    return { ...toAsset(raw), type: raw.type };
  }

  /** The response of an image endpoint, checked to be an image. */
  async thumbnail(id: string, size: 'thumbnail' | 'preview'): Promise<Response> {
    const res = await this.request(`/assets/${id}/thumbnail?size=${size}`, { accept: 'image/*' });
    if (!(res.headers.get('content-type') ?? '').startsWith('image/')) {
      throw new ApiError(502, 'immich_error');
    }
    return res;
  }

  async thumbnailBytes(id: string, size: 'thumbnail' | 'preview'): Promise<Buffer> {
    const res = await this.thumbnail(id, size);
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_IMAGE_BYTES) throw new ApiError(502, 'immich_error');
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > MAX_IMAGE_BYTES) throw new ApiError(502, 'immich_error');
    return data;
  }

  /** Address of a photo in the Immich web app. */
  static webUrl(baseUrl: string, assetId: string): string {
    return `${baseUrl}/photos/${assetId}`;
  }
}

function toAsset(raw: RawAsset): ImmichAsset {
  return { id: raw.id, takenAt: raw.localDateTime ?? raw.fileCreatedAt ?? null };
}
