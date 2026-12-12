import { createServer, type Server } from 'node:http';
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

let immich: Server;
let immichUrl: string;
let permissions: string[];
let lastSearch: { path: string; body: any } | null;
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
      if (req.headers['x-api-key'] !== KEY) return json(401, { message: 'Invalid API key' });
      const url = new URL(req.url!, 'http://x');
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      if (url.pathname === '/api/api-keys/me') return json(200, { id: 'k', name: 'memories', permissions });
      if (url.pathname === '/api/people') {
        return json(200, { people: [{ id: PERSON, name: 'Lou' }, { id: 'x', name: '' }], total: 2, hidden: 0 });
      }
      if (url.pathname === '/api/search/metadata' || url.pathname === '/api/search/smart') {
        lastSearch = { path: url.pathname, body };
        return json(200, {
          albums: { items: [] },
          assets: {
            items: [{ id: ASSET, type: 'IMAGE', localDateTime: '2026-06-01T10:30:00.000Z' }],
            nextCursor: 'next-1',
          },
        });
      }
      if (url.pathname === `/api/assets/${ASSET}`) {
        return json(200, { id: ASSET, type: 'IMAGE', localDateTime: '2026-06-01T10:30:00.000Z' });
      }
      if (url.pathname === `/api/assets/${VIDEO}`) return json(200, { id: VIDEO, type: 'VIDEO' });
      if (url.pathname === `/api/assets/${ASSET}/thumbnail`) {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(jpeg);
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
  t = createTestApp({ immichAllowPrivateHosts: true });
  permissions = ['asset.read', 'asset.view', 'person.read'];
  lastSearch = null;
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
    const res = await connect(token);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'immich_private_host' });
    expect((await connect(token, KEY, 'file:///etc/passwd')).status).toBe(400);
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
      items: [{ id: ASSET, takenAt: '2026-06-01T10:30:00.000Z' }],
      nextPage: 'next-1',
    });
    expect(lastSearch).toEqual({
      path: '/api/search/metadata',
      body: {
        filter: {
          type: { eq: 'IMAGE' },
          takenAt: { gte: '2026-05-31T22:00:00.000Z', lt: '2026-06-01T22:00:00.000Z' },
          personIds: { any: [PERSON] },
        },
        size: 60,
        orderBy: { field: 'fileCreatedAt', direction: 'desc' },
      },
    });

    await t.call('POST', '/api/immich/search', { token, body: { query: 'plage' } });
    expect(lastSearch).toEqual({ path: '/api/search/smart', body: { query: 'plage', filter: { type: { eq: 'IMAGE' } }, size: 60 } });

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
    await t.call('POST', `/api/invites/${invite.token}/accept`, { token: sam.token });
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
    // No original is kept for an Immich photo.
    expect((await t.call('GET', `/api/media/${media!.id}/original`, { token: sam.token })).status).toBe(404);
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
    expect(() => normalizeBaseUrl('ftp://example.org')).toThrow();
    expect(() => normalizeBaseUrl('https://user:pw@example.org')).toThrow();
    expect(() => normalizeBaseUrl('example')).toThrow();
  });
});
