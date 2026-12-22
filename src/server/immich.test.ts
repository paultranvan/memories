import { existsSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import type { ImmichSearchResult, InviteCreated, MediaDTO, MemoryDTO, NotebookDetail } from '../shared/api';
import { isPrivateAddress, normalizeBaseUrl } from './immich';
import { createTestApp, type TestApp } from './test-helpers';

// A stand-in for an Immich server, shaped after its OpenAPI specification.
const KEY = 'immich-test-key-0123456789';
const ASSET = '11111111-1111-4111-8111-111111111111';
const VIDEO = '22222222-2222-4222-8222-222222222222';
const PERSON = '33333333-3333-4333-8333-333333333333';
const ODD = '44444444-4444-4444-8444-444444444444';
// Videos that play: Immich 3+ (duration in ms) and older (duration as text).
const CLIP = '55555555-5555-4555-8555-555555555555';
const OLD_CLIP = '66666666-6666-4666-8666-666666666666';
// A video larger than the limit, sent without a declared length, and one that is a web page.
const BIG = '77777777-7777-4777-8777-777777777777';
const FAKE = '88888888-8888-4888-8888-888888888888';
const VIDEO_LIMIT = 256 * 1024;
// The first bytes of an MP4 file: what the server checks.
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64 * 1024, 1)]);

let immich: Server;
let immichUrl: string;
let permissions: string[];
let lastSearch: { path: string; body: any } | null;
// What a hostile or broken server would answer, when set.
let hostile: 'huge-json' | 'compressed' | 'odd-people' | 'fake-video' | null;
// Immich is offline: every request fails.
let down: boolean;
let jpeg: Buffer;

beforeAll(async () => {
  jpeg = await sharp({ create: { width: 1440, height: 1080, channels: 3, background: '#48a' } }).jpeg().toBuffer();
  immich = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (down) return json(503, { message: 'Down' });
      if (req.headers['x-api-key'] !== KEY) return json(401, { message: 'Invalid API key' });
      const url = new URL(req.url!, 'http://x');
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      if (url.pathname === '/api/api-keys/me') return json(200, { id: 'k', name: 'memories', permissions });
      if (hostile === 'huge-json') return json(200, { people: [], padding: 'x'.repeat(9 * 1024 * 1024) });
      if (hostile === 'compressed') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        return res.end(gzipSync(JSON.stringify({ people: [] })));
      }
      if (hostile === 'odd-people') return json(200, { people: 'nobody' });
      if (url.pathname === '/api/people') {
        return json(200, { people: [{ id: PERSON, name: 'Lou' }, { id: 'x', name: '' }], total: 2, hidden: 0 });
      }
      if (url.pathname === '/api/search/metadata' || url.pathname === '/api/search/smart') {
        lastSearch = { path: url.pathname, body };
        return json(200, {
          albums: { items: [] },
          assets: {
            items: [
              { id: ASSET, type: 'IMAGE', localDateTime: '2026-06-01T10:30:00.000Z', duration: null },
              { id: CLIP, type: 'VIDEO', localDateTime: '2026-06-01T11:00:00.000Z', duration: 12_345 },
              { id: OLD_CLIP, type: 'VIDEO', localDateTime: '2026-06-01T12:00:00.000Z', duration: 'not a duration' },
              { id: ODD, type: 'AUDIO' },
            ],
            nextCursor: 'next-1',
          },
        });
      }
      if (url.pathname === `/api/assets/${ASSET}`) {
        return json(200, { id: ASSET, type: 'IMAGE', localDateTime: '2026-06-01T10:30:00.000Z' });
      }
      if (url.pathname === `/api/assets/${VIDEO}`) return json(200, { id: VIDEO, type: 'VIDEO' });
      if (url.pathname === `/api/assets/${CLIP}`) {
        return json(200, { id: CLIP, type: 'VIDEO', localDateTime: '2026-06-01T11:00:00.000Z', duration: 12_345 });
      }
      if (url.pathname === `/api/assets/${OLD_CLIP}`) return json(200, { id: OLD_CLIP, type: 'VIDEO', duration: '0:01:02.500000' });
      if (url.pathname === `/api/assets/${BIG}` || url.pathname === `/api/assets/${FAKE}`) {
        return json(200, { id: url.pathname.split('/').pop(), type: 'VIDEO' });
      }
      if ([CLIP, OLD_CLIP, BIG, FAKE].some((v) => url.pathname === `/api/assets/${v}/thumbnail`)) {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(jpeg);
      }
      if ([CLIP, OLD_CLIP, VIDEO].some((v) => url.pathname === `/api/assets/${v}/video/playback`)) {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mp4.length) });
        return res.end(mp4);
      }
      if (url.pathname === `/api/assets/${BIG}/video/playback`) {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        for (let i = 0; i < 8; i++) res.write(mp4);
        return res.end();
      }
      if (url.pathname === `/api/assets/${FAKE}/video/playback`) {
        // Says it is a video when hostile === 'fake-video', otherwise admits it is a page.
        res.writeHead(200, { 'content-type': hostile === 'fake-video' ? 'video/mp4' : 'text/html' });
        return res.end('<html><script>alert(1)</script></html>');
      }
      if (url.pathname === `/api/assets/${ODD}`) {
        return json(200, { id: ODD, type: 'IMAGE', localDateTime: 'x'.repeat(200_000), fileCreatedAt: { not: 'a date' } });
      }
      if (url.pathname === `/api/assets/${ASSET}/thumbnail` || (url.pathname === `/api/assets/${ODD}/thumbnail` && url.searchParams.get('size') === 'preview')) {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(jpeg);
      }
      if (url.pathname === `/api/assets/${ODD}/thumbnail`) {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        return res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      }
      if (url.pathname === `/api/assets/${VIDEO}/thumbnail`) {
        // Says it is an image, then never stops (no declared length).
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        for (let i = 0; i < 7; i++) res.write(Buffer.alloc(1024 * 1024));
        return res.end();
      }
      return json(404, { message: 'Not found' });
    });
  });
  await new Promise<void>((resolve) => immich.listen(0, '127.0.0.1', resolve));
  immichUrl = `http://127.0.0.1:${(immich.address() as AddressInfo).port}`;
});
afterAll(() => immich.close());

let t: TestApp;
beforeEach(() => {
  t = createTestApp({ immichAllowPrivateHosts: true, maxUploadBytes: VIDEO_LIMIT });
  permissions = ['asset.read', 'asset.view', 'person.read'];
  lastSearch = null;
  hostile = null;
  down = false;
});
afterEach(() => t.close());

const connect = (token: string, apiKey = KEY, baseUrl = immichUrl) =>
  t.call('PUT', '/api/immich/connection', { token, body: { baseUrl, apiKey } });

describe('immich connection', () => {
  it('checks the key before storing it, encrypted', async () => {
    const { token } = await t.register('alex');
    expect(await (await t.call('GET', '/api/immich/connection', { token })).json()).toEqual({ connected: false, baseUrl: null });

    const wrong = await connect(token, 'not-the-right-key');
    expect(wrong.status).toBe(502);
    expect(await wrong.json()).toEqual({ error: 'immich_unauthorized' });

    const ok = await connect(token, KEY, `${immichUrl}/api/`);
    expect(await ok.json()).toEqual({ connected: true, baseUrl: immichUrl });
    const stored = JSON.stringify(t.ctx.db.prepare('SELECT * FROM immich_connections').all());
    expect(stored).not.toContain(KEY);

    expect((await t.call('DELETE', '/api/immich/connection', { token })).status).toBe(204);
    expect((await t.call('GET', '/api/immich/people', { token })).status).toBe(409);
  });

  it('names the permissions a key lacks', async () => {
    const { token } = await t.register('alex');
    permissions = ['asset.read'];
    const res = await connect(token);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'immich_missing_permissions',
      details: { missing: ['asset.view', 'person.read'] },
    });
    permissions = ['all'];
    expect((await connect(token)).status).toBe(200);
  });

  it('refuses a private address unless the operator allows it', async () => {
    t.close();
    t = createTestApp({ immichAllowPrivateHosts: false });
    const { token } = await t.register('alex');
    const port = new URL(immichUrl).port;
    // Written as an address, and as a name that resolves to one.
    for (const url of [`https://127.0.0.1:${port}`, `https://[::1]:${port}`, `https://localhost:${port}`]) {
      const res = await connect(token, KEY, url);
      expect(res.status, url).toBe(400);
      expect(await res.json(), url).toEqual({ error: 'immich_private_host' });
    }
    // Plain HTTP would carry the key in the clear.
    const clear = await connect(token, KEY, 'http://photos.example.org');
    expect(await clear.json()).toEqual({ error: 'immich_invalid_url' });
    expect((await connect(token, KEY, 'file:///etc/passwd')).status).toBe(400);
  });

  it('does not trust what the server answers', async () => {
    const { token } = await t.register('alex');
    await connect(token);
    const people = () => t.call('GET', '/api/immich/people', { token });
    for (const mode of ['huge-json', 'compressed', 'odd-people'] as const) {
      hostile = mode;
      const res = await people();
      expect(res.status, mode).toBe(502);
      expect(await res.json(), mode).toEqual({ error: 'immich_error' });
    }
    hostile = null;
    expect((await people()).status).toBe(200);

    // A thumbnail that is not a plain image, or that never ends.
    expect((await t.call('GET', `/api/immich/assets/${ODD}/thumbnail`, { token })).status).toBe(502);
    expect((await t.call('GET', `/api/immich/assets/${VIDEO}/thumbnail`, { token })).status).toBe(502);

    // A date that is not one is dropped, not stored for every member to load.
    const nb = (await (await t.call('POST', '/api/notebooks', { token, body: { name: 'Lou' } })).json()) as NotebookDetail;
    const m = (await (
      await t.call('POST', `/api/notebooks/${nb.id}/memories`, { token, body: { kind: 'moment', occurredOn: '2026-06-01' } })
    ).json()) as MemoryDTO;
    const linked = await t.call('POST', `/api/memories/${m.id}/media/immich`, { token, body: { assetIds: [ODD] } });
    expect(linked.status).toBe(201);
    expect(((await linked.json()) as MediaDTO[])[0]!.takenAt).toBeNull();
  });

  it('asks for the key again when it can no longer be decrypted', async () => {
    const { token } = await t.register('alex');
    await connect(token);
    t.ctx.env.secretKey = Buffer.alloc(32, 7);
    const res = await t.call('GET', '/api/immich/people', { token });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'immich_not_connected' });
  });
});

describe('immich videos', () => {
  async function memoryOf(token: string): Promise<MemoryDTO> {
    const nb = (await (await t.call('POST', '/api/notebooks', { token, body: { name: 'Lou' } })).json()) as NotebookDetail;
    return (await (
      await t.call('POST', `/api/notebooks/${nb.id}/memories`, { token, body: { kind: 'moment', occurredOn: '2026-06-01' } })
    ).json()) as MemoryDTO;
  }
  const mediaRows = () => (t.ctx.db.prepare('SELECT COUNT(*) AS n FROM media').get() as { n: number }).n;
  const mediaFiles = () => (existsSync(t.ctx.mediaDir) ? readdirSync(t.ctx.mediaDir) : []);

  it('links a video with its poster and duration, playable by a member without Immich', async () => {
    const alex = await t.register('alex');
    const sam = await t.register('sam');
    await connect(alex.token);
    const m = await memoryOf(alex.token);
    const nb = (await (await t.call('GET', `/api/memories/${m.id}`, { token: alex.token })).json()) as MemoryDTO;
    const invite = (await (await t.call('POST', `/api/notebooks/${nb.notebookId}/invites`, { token: alex.token })).json()) as InviteCreated;
    await t.call('POST', '/api/invites/accept', { token: sam.token, body: { token: invite.token } });

    const res = await t.call('POST', `/api/memories/${m.id}/media/immich`, { token: alex.token, body: { assetIds: [CLIP, OLD_CLIP] } });
    expect(res.status).toBe(201);
    const [clip, old] = (await res.json()) as MediaDTO[];
    expect(clip).toMatchObject({
      kind: 'video',
      source: 'immich',
      width: 1440,
      height: 1080,
      durationMs: 12_345,
      immichUrl: `${immichUrl}/photos/${CLIP}`,
      takenAt: '2026-06-01T11:00:00.000Z',
    });
    // The duration as older Immich versions write it.
    expect(old).toMatchObject({ kind: 'video', durationMs: 62_500, takenAt: null });
    const row = t.ctx.db.prepare('SELECT has_thumb, mime, bytes FROM media WHERE id = ?').get(clip!.id);
    expect(row).toEqual({ has_thumb: 1, mime: 'video/mp4', bytes: mp4.length });

    // Copied here: Sam plays it, and sees its poster, while Immich is offline.
    down = true;
    const video = await t.call('GET', `/api/media/${clip!.id}/video`, { token: sam.token });
    expect(video.status).toBe(200);
    expect(video.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await video.arrayBuffer()).equals(mp4)).toBe(true);
    expect((await t.call('GET', `/api/media/${clip!.id}/thumb`, { token: sam.token })).status).toBe(200);
  });

  it('refuses a video above the upload limit and keeps nothing of it', async () => {
    const { token } = await t.register('alex');
    await connect(token);
    const m = await memoryOf(token);
    const res = await t.call('POST', `/api/memories/${m.id}/media/immich`, { token, body: { assetIds: [BIG] } });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'immich_video_too_large' });
    expect(mediaRows()).toBe(0);
    expect(mediaFiles()).toEqual([]);

    // Stored, then its poster turns out not to be an image: the video goes too.
    const res2 = await t.call('POST', `/api/memories/${m.id}/media/immich`, { token, body: { assetIds: [VIDEO] } });
    expect(await res2.json()).toEqual({ error: 'unsupported_image' });
    expect(mediaRows()).toBe(0);
    expect(mediaFiles()).toEqual([]);
  });

  it('refuses what is not a video', async () => {
    const { token } = await t.register('alex');
    await connect(token);
    const m = await memoryOf(token);
    for (const mode of [null, 'fake-video'] as const) {
      hostile = mode;
      const res = await t.call('POST', `/api/memories/${m.id}/media/immich`, { token, body: { assetIds: [FAKE] } });
      expect(res.status, String(mode)).toBe(415);
      expect(await res.json(), String(mode)).toEqual({ error: 'unsupported_video' });
    }
    expect(mediaRows()).toBe(0);
    expect(mediaFiles()).toEqual([]);
  });
});

describe('immich photos', () => {
  it('searches with the filter syntax and lists named people', async () => {
    const { token } = await t.register('alex');
    await connect(token);

    const people = await (await t.call('GET', '/api/immich/people', { token })).json();
    expect(people).toEqual([{ id: PERSON, name: 'Lou' }]);

    const res = await t.call('POST', '/api/immich/search', {
      token,
      body: { takenAfter: '2026-05-31T22:00:00.000Z', takenBefore: '2026-06-01T22:00:00.000Z', personId: PERSON },
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as ImmichSearchResult).toEqual({
      items: [
        { id: ASSET, kind: 'photo', takenAt: '2026-06-01T10:30:00.000Z', durationMs: null },
        { id: CLIP, kind: 'video', takenAt: '2026-06-01T11:00:00.000Z', durationMs: 12_345 },
        // A duration that is not one is dropped; an asset that is neither is left out.
        { id: OLD_CLIP, kind: 'video', takenAt: '2026-06-01T12:00:00.000Z', durationMs: null },
      ],
      nextPage: 'next-1',
    });
    expect(lastSearch).toEqual({
      path: '/api/search/metadata',
      body: {
        filter: {
          type: { in: ['IMAGE', 'VIDEO'] },
          takenAt: { gte: '2026-05-31T22:00:00.000Z', lt: '2026-06-01T22:00:00.000Z' },
          personIds: { any: [PERSON] },
        },
        size: 60,
        orderBy: { field: 'fileCreatedAt', direction: 'desc' },
      },
    });

    await t.call('POST', '/api/immich/search', { token, body: { query: 'plage' } });
    expect(lastSearch).toEqual({ path: '/api/search/smart', body: { query: 'plage', filter: { type: { in: ['IMAGE', 'VIDEO'] } }, size: 60 } });

    const thumb = await t.call('GET', `/api/immich/assets/${ASSET}/thumbnail`, { token });
    expect(thumb.headers.get('content-type')).toBe('image/jpeg');
    expect((await t.call('GET', '/api/immich/assets/not-a-uuid/thumbnail', { token })).status).toBe(400);
  });

  it('links a photo to a memory and shows it to a member without Immich', async () => {
    const alex = await t.register('alex');
    const sam = await t.register('sam');
    await connect(alex.token);
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as NotebookDetail;
    const invite = (await (await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: alex.token })).json()) as InviteCreated;
    await t.call('POST', '/api/invites/accept', { token: sam.token, body: { token: invite.token } });
    const m = (await (
      await t.call('POST', `/api/notebooks/${nb.id}/memories`, { token: alex.token, body: { kind: 'moment', occurredOn: '2026-06-01' } })
    ).json()) as MemoryDTO;

    const res = await t.call('POST', `/api/memories/${m.id}/media/immich`, { token: alex.token, body: { assetIds: [ASSET] } });
    expect(res.status).toBe(201);
    const [media] = (await res.json()) as MediaDTO[];
    expect(media).toMatchObject({
      kind: 'photo',
      source: 'immich',
      width: 1440,
      height: 1080,
      immichUrl: `${immichUrl}/photos/${ASSET}`,
      takenAt: '2026-06-01T10:30:00.000Z',
    });

    // The preview was copied: it is served without asking Immich again.
    immich.close();
    const preview = await t.call('GET', `/api/media/${media!.id}/preview`, { token: sam.token });
    expect(preview.status).toBe(200);
    expect((await sharp(Buffer.from(await preview.arrayBuffer())).metadata()).width).toBe(1440);
    // Sam has no Immich connection of her own.
    expect((await t.call('POST', `/api/memories/${m.id}/media/immich`, { token: sam.token, body: { assetIds: [ASSET] } })).status).toBe(409);
  });
});

describe('immich helpers', () => {
  it('recognises private and loopback addresses', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '192.168.1.80', '172.20.0.1', '169.254.169.254', '100.64.1.2', '::1', 'fd7a:115c:a1e0::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:a00:1', '::ffff:7f00:1', '0.0.0.0', 'nonsense']) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '::ffff:808:808']) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });

  it('normalises the server address', () => {
    expect(normalizeBaseUrl(' https://immich.example.org/ ')).toBe('https://immich.example.org');
    expect(normalizeBaseUrl('https://example.org/immich/api')).toBe('https://example.org/immich');
    expect(() => normalizeBaseUrl('http://nas.lan:2283')).toThrow();
    expect(normalizeBaseUrl('http://nas.lan:2283', true)).toBe('http://nas.lan:2283');
    expect(() => normalizeBaseUrl('ftp://example.org')).toThrow();
    expect(() => normalizeBaseUrl('https://user:pw@example.org')).toThrow();
    expect(() => normalizeBaseUrl('example')).toThrow();
  });
});
