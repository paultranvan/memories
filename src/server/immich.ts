import { lookup as dnsLookup } from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { networkInterfaces } from 'node:os';
import { z } from 'zod';
import type { ImmichAsset, ImmichPerson, ImmichSearchResult } from '../shared/api';
import { ApiError } from './context';

// Client for the parts of the Immich API this app reads. Checked against the
// OpenAPI specification of Immich 3.4.2 and 4.0.0-rc:
//   GET  /api/api-keys/me                         (no permission)
//   GET  /api/people                              person.read
//   POST /api/search/metadata, /api/search/smart  asset.read
//   GET  /api/assets/{id}                         asset.read
//   GET  /api/assets/{id}/thumbnail               asset.view
//   GET  /api/assets/{id}/video/playback          asset.view
// Playback serves the video Immich transcoded for the web (H.264 MP4 by
// default), or the original when it has not transcoded it; `duration` is in
// milliseconds since Immich 3, a "H:MM:SS.ffffff" string before.
// Search uses `filter`/`orderBy`/`cursor`, which replaced the flat parameters
// (takenAfter, personIds, page...) deprecated in Immich 3.2.0.
//
// The server behind the address is chosen by a user and is not trusted: every
// answer is read up to a size limit and checked for its shape before use.

export const REQUIRED_PERMISSIONS = ['asset.read', 'asset.view', 'person.read'] as const;

const TIMEOUT_MS = 20_000;
// A video can take a while to come from a home server.
const VIDEO_TIMEOUT_MS = 10 * 60_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/webp', 'image/png', 'image/avif']);
// Content types Immich gives a video file (from its extension); the content
// itself is checked again when it is stored.
const VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'application/octet-stream']);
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
PRIVATE.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE.addSubnet('224.0.0.0', 3, 'ipv4'); // multicast, reserved, broadcast
PRIVATE.addSubnet('::', 127, 'ipv6'); // :: and ::1
PRIVATE.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64: an IPv4 address in disguise
PRIVATE.addSubnet('fc00::', 7, 'ipv6');
PRIVATE.addSubnet('fe80::', 10, 'ipv6');
PRIVATE.addSubnet('ff00::', 8, 'ipv6');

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

/** Private, or one of this machine's own addresses: its public address leads to itself too. */
function isForbiddenAddress(address: string): boolean {
  if (isPrivateAddress(address)) return true;
  for (const list of Object.values(networkInterfaces())) {
    if (list?.some((a) => a.address === address)) return true;
  }
  return false;
}

/**
 * Normalises what a user typed: `https://photos.example.org/` or `.../api` →
 * origin + path. Plain HTTP would send the API key in the clear: it is only
 * accepted where the operator allows private hosts (a home network).
 */
export function normalizeBaseUrl(input: string, allowHttp = false): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new ApiError(400, 'immich_invalid_url');
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) throw new ApiError(400, 'immich_invalid_url');
  if (url.username || url.password) throw new ApiError(400, 'immich_invalid_url');
  const pathname = url.pathname.replace(/\/+$/, '').replace(/\/api$/, '');
  return `${url.origin}${pathname}`;
}

const PRIVATE_HOST = 'EPRIVATEHOST';

/**
 * Name resolution for the connection itself: the addresses that are checked
 * are the ones the socket connects to. Checking the name beforehand and
 * letting the HTTP client resolve it again would let a DNS server answer
 * differently the second time.
 */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err, []);
    if (found.length === 0 || found.some((a) => isForbiddenAddress(a.address))) {
      return callback(Object.assign(new Error(`${hostname} is a private address`), { code: PRIVATE_HOST }), []);
    }
    if (options.all) callback(null, found);
    else callback(null, found[0]!.address, found[0]!.family);
  });
};

/** Reads a response body, giving up beyond `max` bytes. */
async function readBody(res: IncomingMessage, max: number, tooLarge = () => new ApiError(502, 'immich_error')): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > max) throw tooLarge();
      chunks.push(chunk);
    }
  } catch (err) {
    res.destroy();
    throw err instanceof ApiError ? err : new ApiError(502, 'immich_unreachable');
  }
  return Buffer.concat(chunks);
}

// What is used of an answer, and nothing else. A date that does not look like
// one is dropped rather than stored: it ends up in every member's timeline.
const takenAt = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/)
  .optional()
  .catch(undefined);
const MAX_DURATION_MS = 24 * 3600 * 1000;
const duration = z
  .union([
    z.number().int().min(0).max(MAX_DURATION_MS),
    z
      .string()
      .regex(/^\d{1,2}:\d{2}:\d{2}(\.\d{1,9})?$/)
      .transform((v) => {
        const [h, m, sec] = v.split(':').map(Number) as [number, number, number];
        return Math.round(((h * 60 + m) * 60 + sec) * 1000);
      }),
  ])
  .nullish()
  // Nothing (or a zero) is no duration; anything odd is dropped like a bad date.
  .transform((v) => (v ? v : null))
  .catch(null);
const rawAsset = z.object({
  id: z.string().refine(isUuid),
  type: z.string().max(20),
  localDateTime: takenAt,
  fileCreatedAt: takenAt,
  duration,
});
type RawAsset = z.infer<typeof rawAsset>;
const keySchema = z.object({ permissions: z.array(z.string().max(100)).max(1000).optional() });
const personSchema = z.object({ id: z.string().refine(isUuid), name: z.string().trim().min(1).max(200) });
const peopleSchema = z.object({ people: z.array(z.unknown()).max(5000).optional() });
const searchSchema = z.object({
  assets: z
    .object({ items: z.array(rawAsset).max(1000).optional(), nextCursor: z.string().max(500).nullish() })
    .optional(),
});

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

  /** Sends a request; the answer is returned with its body still to be read. */
  private async request(
    path: string,
    init: { method?: string; body?: unknown; accept?: string; timeoutMs?: number } = {},
  ): Promise<IncomingMessage> {
    const url = new URL(`${this.baseUrl}/api${path}`);
    if (!this.allowPrivateHosts) {
      if (url.protocol !== 'https:') throw new ApiError(400, 'immich_invalid_url');
      // A literal address is never resolved, so the lookup below would not see it.
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host) && isForbiddenAddress(host)) throw new ApiError(400, 'immich_private_host');
    }
    const body = init.body !== undefined ? Buffer.from(JSON.stringify(init.body)) : undefined;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http).request(
        url,
        {
          method: init.method ?? 'GET',
          headers: {
            'x-api-key': this.apiKey,
            accept: init.accept ?? 'application/json',
            // No compression: a small compressed answer could expand without limit.
            'accept-encoding': 'identity',
            ...(body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}),
          },
          // One connection per request: none is reused under a name resolved earlier.
          agent: false,
          // Covers the whole exchange, the reading of the answer included.
          signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS),
          ...(this.allowPrivateHosts ? {} : { lookup: guardedLookup }),
        },
        resolve,
      );
      req.on('error', (err: NodeJS.ErrnoException) =>
        reject(err.code === PRIVATE_HOST ? new ApiError(400, 'immich_private_host') : new ApiError(502, 'immich_unreachable')),
      );
      req.end(body);
    });
    const status = res.statusCode ?? 0;
    const encoding = res.headers['content-encoding'];
    // Redirects are not followed: they could lead to an address that was not checked.
    if (status < 200 || status >= 300 || (encoding && encoding !== 'identity')) {
      res.destroy();
      if (status === 401) throw new ApiError(502, 'immich_unauthorized');
      if (status === 403) throw new ApiError(502, 'immich_forbidden');
      if (status === 404) throw new ApiError(404, 'immich_not_found');
      throw new ApiError(502, 'immich_error');
    }
    return res;
  }

  private async json<S extends z.ZodType>(schema: S, path: string, init?: { method?: string; body?: unknown }): Promise<z.infer<S>> {
    const data = await readBody(await this.request(path, init), MAX_JSON_BYTES);
    let raw: unknown;
    try {
      raw = JSON.parse(data.toString('utf8'));
    } catch {
      // Not JSON: the URL answers, but it is not an Immich server.
      throw new ApiError(502, 'immich_error');
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new ApiError(502, 'immich_error');
    return parsed.data;
  }

  /** Permissions of the API key that are missing for this app (empty when all is fine). */
  async missingPermissions(): Promise<string[]> {
    const key = await this.json(keySchema, '/api-keys/me');
    const granted = new Set(key.permissions ?? []);
    if (granted.has('all')) return [];
    return REQUIRED_PERMISSIONS.filter((p) => !granted.has(p));
  }

  async people(): Promise<ImmichPerson[]> {
    const res = await this.json(peopleSchema, '/people?size=1000');
    // Unnamed people (and anything malformed) are left out.
    return (res.people ?? [])
      .map((p) => personSchema.safeParse(p))
      .flatMap((p) => (p.success ? [p.data] : []))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async search(params: ImmichSearchParams): Promise<ImmichSearchResult> {
    const filter: Record<string, unknown> = { type: { in: ['IMAGE', 'VIDEO'] } };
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
    const res = await this.json(searchSchema, query ? '/search/smart' : '/search/metadata', { method: 'POST', body });
    const items = (res.assets?.items ?? []).filter((a) => a.type === 'IMAGE' || a.type === 'VIDEO').map(toAsset);
    return { items, nextPage: query ? null : (res.assets?.nextCursor ?? null) };
  }

  async asset(id: string): Promise<ImmichAsset & { type: string }> {
    const raw = await this.json(rawAsset, `/assets/${id}`);
    return { ...toAsset(raw), type: raw.type };
  }

  /** An image of an asset, checked to be one and read up to a size limit. */
  async thumbnail(id: string, size: 'thumbnail' | 'preview'): Promise<{ data: Buffer; contentType: string }> {
    const res = await this.request(`/assets/${id}/thumbnail?size=${size}`, { accept: 'image/*' });
    const contentType = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!IMAGE_TYPES.has(contentType)) {
      res.destroy();
      throw new ApiError(502, 'immich_error');
    }
    return { data: await readBody(res, size === 'preview' ? MAX_IMAGE_BYTES : MAX_THUMBNAIL_BYTES), contentType };
  }

  /**
   * The playable file of a video asset, read up to `maxBytes`. Beyond it, or
   * when it is not served as a video, it is refused without being kept.
   */
  async video(id: string, maxBytes: number): Promise<{ data: Buffer; contentType: string }> {
    const res = await this.request(`/assets/${id}/video/playback`, { accept: 'video/*', timeoutMs: VIDEO_TIMEOUT_MS });
    const contentType = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!VIDEO_TYPES.has(contentType)) {
      res.destroy();
      throw new ApiError(415, 'unsupported_video');
    }
    const tooLarge = () => new ApiError(413, 'immich_video_too_large');
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      res.destroy();
      throw tooLarge();
    }
    return { data: await readBody(res, maxBytes, tooLarge), contentType };
  }

  /** Address of a photo or a video in the Immich web app (its asset viewer serves both). */
  static webUrl(baseUrl: string, assetId: string): string {
    return `${baseUrl}/photos/${assetId}`;
  }
}

function toAsset(raw: RawAsset): ImmichAsset {
  const video = raw.type === 'VIDEO';
  return {
    id: raw.id,
    kind: video ? 'video' : 'photo',
    takenAt: raw.localDateTime ?? raw.fileCreatedAt ?? null,
    durationMs: video ? raw.duration : null,
  };
}
