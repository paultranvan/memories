import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import type { InviteCreated, MediaDTO, MemoryDTO, MemoryPage, NotebookDetail, NotebookSummary, OnThisDayItem, PublicShare } from '../shared/api';
import { addressKey } from './client-address';
import { loginLimits, RateLimiter } from './login-limiter';
import { loadEnv } from './env';
import { openDb } from './db';
import { MIGRATIONS } from './migrations';
import { pruneOriginals } from './prune-originals';
import { createTestApp, type TestApp } from './test-helpers';

let t: TestApp;
beforeEach(() => {
  t = createTestApp();
});
afterEach(() => t.close());

async function notebook(token: string, name = 'Lou'): Promise<NotebookDetail> {
  const res = await t.call('POST', '/api/notebooks', { token, body: { name } });
  expect(res.status).toBe(201);
  return (await res.json()) as NotebookDetail;
}

async function memory(token: string, notebookId: string, input: Record<string, unknown>): Promise<MemoryDTO> {
  const res = await t.call('POST', `/api/notebooks/${notebookId}/memories`, {
    token,
    body: { kind: 'moment', occurredOn: '2026-06-01', ...input },
  });
  expect(res.status).toBe(201);
  return (await res.json()) as MemoryDTO;
}

async function list(token: string, notebookId: string, query = ''): Promise<MemoryPage> {
  const res = await t.call('GET', `/api/notebooks/${notebookId}/memories${query}`, { token });
  expect(res.status).toBe(200);
  return (await res.json()) as MemoryPage;
}

async function upload(token: string, memoryId: string, file: File, fields: Record<string, string>): Promise<Response> {
  const form = new FormData();
  form.set('file', file);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return t.app.request(`/api/memories/${memoryId}/media`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
}

describe('accounts', () => {
  it('registers, logs in, reads the profile and logs out', async () => {
    const { token, user } = await t.register('alex');
    expect(user.email).toBe('alex@example.test');

    const login = await t.call('POST', '/api/auth/login', {
      body: { email: 'ALEX@example.test', password: 'password-alex' },
    });
    expect(login.status).toBe(200);

    expect((await t.call('GET', '/api/me', { token })).status).toBe(200);
    expect((await t.call('POST', '/api/auth/logout', { token })).status).toBe(204);
    expect((await t.call('GET', '/api/me', { token })).status).toBe(401);
  });

  it('stores neither the password nor the session token in clear', async () => {
    const { token } = await t.register('alex');
    const dump = JSON.stringify([
      t.ctx.db.prepare('SELECT * FROM users').all(),
      t.ctx.db.prepare('SELECT * FROM sessions').all(),
    ]);
    expect(dump).not.toContain('password-alex');
    expect(dump).not.toContain(token);
  });

  it('rejects a wrong password and throttles repeated failures', async () => {
    await t.register('alex');
    const attempt = (password = 'wrong-password') =>
      t.call('POST', '/api/auth/login', { body: { email: 'alex@example.test', password } });
    for (let i = 0; i < 5; i++) expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
    expect((await attempt('password-alex')).status).toBe(429);
  });

  it('does not let one address lock an account out for everybody', () => {
    let now = 0;
    const limiter = new RateLimiter({ global: 200, windowMs: 1000, now: () => now });
    const from = (client: string, email = 'alex@example.test') => limiter.tryReserve(loginLimits(email, client));
    for (let i = 0; i < 5; i++) expect(from('203.0.113.9')).toBe(true);
    expect(from('203.0.113.9')).toBe(false);
    // The owner, elsewhere, still gets in; a success gives its attempt back.
    expect(from('198.51.100.7')).toBe(true);
    limiter.release(loginLimits('alex@example.test', '198.51.100.7'));
    // The same address cannot move on to many other accounts either.
    for (let i = 0; i < 5; i++) expect(from('203.0.113.9', `other${i}@example.test`)).toBe(true);
    expect(from('203.0.113.9', 'one-more@example.test')).toBe(false);
    // Refused attempts leave nothing behind, and the window passes.
    for (let i = 0; i < 1000; i++) from('203.0.113.9', `spray${i}@example.test`);
    expect((limiter as unknown as { byKey: Map<string, unknown> }).byKey.size).toBeLessThan(20);
    now = 2000;
    expect(from('203.0.113.9')).toBe(true);
  });

  it('counts an IPv6 network as one client', () => {
    expect(addressKey('2001:db8:1:2:aaaa::1')).toBe(addressKey('2001:db8:1:2::ffff'));
    expect(addressKey('2001:db8:1:2::1')).not.toBe(addressKey('2001:db8:1:3::1'));
    expect(addressKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(addressKey('203.0.113.9')).toBe('203.0.113.9');
  });

  it('refuses a duplicate email and requests without a session', async () => {
    await t.register('alex');
    const again = await t.call('POST', '/api/auth/register', {
      body: { email: 'alex@example.test', password: 'another-password', displayName: 'Other' },
    });
    expect(again.status).toBe(409);
    expect((await t.call('GET', '/api/notebooks')).status).toBe(401);
  });

  it('signs other devices out when the password changes', async () => {
    const first = await t.register('alex');
    const second = (await (
      await t.call('POST', '/api/auth/login', { body: { email: 'alex@example.test', password: 'password-alex' } })
    ).json()) as { token: string };
    const res = await t.call('POST', '/api/me/password', {
      token: first.token,
      body: { currentPassword: 'password-alex', newPassword: 'a-new-password' },
    });
    expect(res.status).toBe(204);
    expect((await t.call('GET', '/api/me', { token: first.token })).status).toBe(200);
    expect((await t.call('GET', '/api/me', { token: second.token })).status).toBe(401);
  });
});

describe('environment', () => {
  it('never falls back to the public development key by omission', () => {
    expect(() => loadEnv({})).toThrow(/APP_SECRET_KEY/);
    expect(() => loadEnv({ NODE_ENV: 'production' })).toThrow(/APP_SECRET_KEY/);
    expect(loadEnv({ APP_SECRET_KEY: 'ab'.repeat(32) }).nodeEnv).toBe('production');
    expect(loadEnv({ NODE_ENV: 'development' }).secretKey).toHaveLength(32);
  });

  it('accepts an origin only as PUBLIC_URL', () => {
    const env = (PUBLIC_URL: string) => loadEnv({ NODE_ENV: 'test', PUBLIC_URL });
    expect(env('https://memories.example.org/').publicUrl).toBe('https://memories.example.org');
    expect(env('').publicUrl).toBeNull();
    for (const bad of ['memories.example.org', 'https://memories.example.org/app', 'ftp://example.org', 'https://example.org/?a=1']) {
      expect(() => env(bad)).toThrow(/PUBLIC_URL/);
    }
  });
});

describe('registration by invitation', () => {
  beforeEach(() => {
    t.close();
    t = createTestApp({ registration: 'invite' });
  });

  it('lets the first account in, then requires a valid invitation', async () => {
    const meta = async () => ((await (await t.call('GET', '/api/meta')).json()) as { registration: string }).registration;
    expect(await meta()).toBe('bootstrap');
    const alex = await t.register('alex');
    expect(await meta()).toBe('invite');

    const refused = await t.call('POST', '/api/auth/register', {
      body: { email: 'eve@example.test', password: 'password-eve', displayName: 'Eve' },
    });
    expect(refused.status).toBe(403);

    const nb = await notebook(alex.token);
    const invite = (await (
      await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: alex.token })
    ).json()) as InviteCreated;

    const info = await t.call('POST', '/api/invites/lookup', { body: { token: invite.token } });
    expect(await info.json()).toMatchObject({ notebookName: 'Lou', inviterName: 'alex' });

    const sam = await t.register('sam', invite.token);
    const mine = (await (await t.call('GET', '/api/notebooks', { token: sam.token })).json()) as NotebookSummary[];
    expect(mine.map((n) => n.id)).toEqual([nb.id]);
    expect(mine[0]!.role).toBe('member');

    // The invitation worked once only.
    expect((await t.call('POST', '/api/invites/lookup', { body: { token: invite.token } })).status).toBe(404);
    const reuse = await t.call('POST', '/api/auth/register', {
      body: { email: 'eve@example.test', password: 'password-eve', displayName: 'Eve', inviteToken: invite.token },
    });
    expect(reuse.status).toBe(403);
  });

  it('gives the free first account to one person only, even when two ask at once', async () => {
    const ask = (name: string) =>
      t.call('POST', '/api/auth/register', {
        body: { email: `${name}@example.test`, password: `password-${name}`, displayName: name },
      });
    const statuses = (await Promise.all([ask('alex'), ask('eve')])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 403]);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
  });

  it('can reserve the first account for one email', async () => {
    t.close();
    t = createTestApp({ registration: 'invite', firstAccountEmail: 'alex@example.test' });
    const eve = await t.call('POST', '/api/auth/register', {
      body: { email: 'eve@example.test', password: 'password-eve', displayName: 'Eve' },
    });
    expect(eve.status).toBe(403);
    await t.register('alex');
  });

  it('limits how many accounts one address creates', async () => {
    t.close();
    t = createTestApp({ registration: 'open' });
    for (let i = 0; i < 5; i++) await t.register(`user${i}`);
    const sixth = await t.call('POST', '/api/auth/register', {
      body: { email: 'user6@example.test', password: 'password-user6', displayName: 'Six' },
    });
    expect(sixth.status).toBe(429);
  });
});

describe('notebooks and sharing', () => {
  it('hides a notebook and its memories from non-members', async () => {
    const alex = await t.register('alex');
    const eve = await t.register('eve');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, { title: 'First steps' });

    expect((await t.call('GET', `/api/notebooks/${nb.id}`, { token: eve.token })).status).toBe(404);
    expect((await t.call('GET', `/api/notebooks/${nb.id}/memories`, { token: eve.token })).status).toBe(404);
    expect((await t.call('GET', `/api/memories/${m.id}`, { token: eve.token })).status).toBe(404);
    expect((await t.call('DELETE', `/api/memories/${m.id}`, { token: eve.token })).status).toBe(404);
    expect(
      (await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
        token: eve.token,
        body: { kind: 'moment', occurredOn: '2026-06-01' },
      })).status,
    ).toBe(404);
    expect((await t.call('GET', '/api/notebooks', { token: eve.token })).status).toBe(200);
  });

  it('shares a notebook with an existing account through an invitation', async () => {
    const alex = await t.register('alex');
    const sam = await t.register('sam');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, { title: 'First steps' });

    // Only the owner invites.
    const invite = (await (
      await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: alex.token })
    ).json()) as InviteCreated;

    // Opening one's own invitation does not consume it.
    expect((await t.call('POST', '/api/invites/accept', { token: alex.token, body: { token: invite.token } })).status).toBe(200);
    expect((await t.call('POST', '/api/invites/accept', { token: sam.token, body: { token: invite.token } })).status).toBe(200);
    expect((await t.call('POST', '/api/invites/accept', { token: sam.token, body: { token: invite.token } })).status).toBe(404);

    // Both parents read and edit the same memories.
    const edited = await t.call('PUT', `/api/memories/${m.id}`, {
      token: sam.token,
      body: { kind: 'first_time', title: 'First steps!', occurredOn: '2026-06-01', tags: ['walk'] },
    });
    expect(edited.status).toBe(200);
    const seen = (await list(alex.token, nb.id)).items[0]!;
    expect(seen).toMatchObject({ title: 'First steps!', kind: 'first_time', tags: ['walk'], author: { displayName: 'alex' } });

    // A member cannot invite, rename or delete the notebook, but can leave.
    expect((await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: sam.token })).status).toBe(403);
    expect((await t.call('PATCH', `/api/notebooks/${nb.id}`, { token: sam.token, body: { name: 'x' } })).status).toBe(403);
    expect((await t.call('DELETE', `/api/notebooks/${nb.id}`, { token: sam.token })).status).toBe(403);
    expect(
      (await t.call('DELETE', `/api/notebooks/${nb.id}/members/${alex.user.id}`, { token: alex.token })).status,
    ).toBe(409);
    expect(
      (await t.call('DELETE', `/api/notebooks/${nb.id}/members/${sam.user.id}`, { token: sam.token })).status,
    ).toBe(204);
    expect((await t.call('GET', `/api/notebooks/${nb.id}`, { token: sam.token })).status).toBe(404);
  });

  it('lets any member choose the theme of a notebook, shared by all', async () => {
    const alex = await t.register('alex');
    const sam = await t.register('sam');
    const eve = await t.register('eve');
    const nb = await notebook(alex.token);
    expect(nb).toMatchObject({ theme: 'paper', firstOccurredOn: null });
    await memory(alex.token, nb.id, { title: 'Later', occurredOn: '2026-03-02' });
    await memory(alex.token, nb.id, { title: 'Earlier', occurredOn: '2025-12-12' });
    const invite = (await (
      await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: alex.token })
    ).json()) as InviteCreated;
    await t.call('POST', '/api/invites/accept', { token: sam.token, body: { token: invite.token } });

    // A member who is not the owner may change it.
    const set = await t.call('PUT', `/api/notebooks/${nb.id}/theme`, { token: sam.token, body: { theme: 'arcade' } });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ theme: 'arcade', firstOccurredOn: '2025-12-12' });
    const mine = (await (await t.call('GET', '/api/notebooks', { token: alex.token })).json()) as NotebookSummary[];
    expect(mine[0]).toMatchObject({ theme: 'arcade' });

    expect((await t.call('PUT', `/api/notebooks/${nb.id}/theme`, { token: sam.token, body: { theme: 'dark' } })).status).toBe(400);
    expect((await t.call('PUT', `/api/notebooks/${nb.id}/theme`, { token: eve.token, body: { theme: 'comic' } })).status).toBe(404);
  });
});

describe('memories', () => {
  it('lists newest first and filters by kind, tag, date and text', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    await memory(token, nb.id, { kind: 'first_time', title: 'Premiers pas', body: 'Dans le salon', occurredOn: '2025-03-10', tags: ['Lou'] });
    await memory(token, nb.id, { kind: 'quote', body: 'Papa, la lune elle me suit', occurredOn: '2026-01-05', tags: ['lou', 'Lune'] });
    await memory(token, nb.id, { kind: 'milestone', title: 'Première dent', occurredOn: '2024-11-20' });

    const all = await list(token, nb.id);
    expect(all.items.map((m) => m.occurredOn)).toEqual(['2026-01-05', '2025-03-10', '2024-11-20']);

    expect((await list(token, nb.id, '?kind=first_time')).items.map((m) => m.title)).toEqual(['Premiers pas']);
    // Tags match whatever the case.
    expect((await list(token, nb.id, '?tag=LOU')).items).toHaveLength(2);
    expect((await list(token, nb.id, '?from=2025-01-01&to=2025-12-31')).items.map((m) => m.title)).toEqual(['Premiers pas']);
    // Full text: accents and case are ignored, the last word is a prefix, tags are searched too.
    expect((await list(token, nb.id, '?q=premiere')).items.map((m) => m.title)).toEqual(['Première dent']);
    expect((await list(token, nb.id, '?q=lune sui')).items).toHaveLength(1);
    expect((await list(token, nb.id, '?q=salon')).items.map((m) => m.title)).toEqual(['Premiers pas']);
    expect((await list(token, nb.id, `?q=${encodeURIComponent('"*) OR x')}`)).items).toHaveLength(0);

    const detail = (await (await t.call('GET', `/api/notebooks/${nb.id}`, { token })).json()) as NotebookDetail;
    expect(detail.kinds).toEqual({ first_time: 1, quote: 1, milestone: 1, moment: 0 });
    expect(detail.tags[0]).toMatchObject({ count: 2 });
    expect(detail.memoryCount).toBe(3);
  });

  it('pages through the timeline with a cursor', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    for (let i = 1; i <= 5; i++) await memory(token, nb.id, { title: `m${i}`, occurredOn: i <= 3 ? '2026-02-01' : '2026-02-02' });
    const first = await list(token, nb.id, '?limit=2');
    expect(first.items.map((m) => m.title)).toEqual(['m5', 'm4']);
    const second = await list(token, nb.id, `?limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((m) => m.title)).toEqual(['m3', 'm2']);
    const third = await list(token, nb.id, `?limit=2&cursor=${second.nextCursor}`);
    expect(third.items.map((m) => m.title)).toEqual(['m1']);
    expect(third.nextCursor).toBeNull();
  });

  it('keeps the search index in step with edits and deletions', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, { title: 'Girafe' });
    await t.call('PUT', `/api/memories/${m.id}`, { token, body: { kind: 'moment', title: 'Zèbre', occurredOn: '2026-06-01' } });
    expect((await list(token, nb.id, '?q=girafe')).items).toHaveLength(0);
    expect((await list(token, nb.id, '?q=zebre')).items).toHaveLength(1);
    expect((await t.call('DELETE', `/api/memories/${m.id}`, { token })).status).toBe(204);
    expect((await list(token, nb.id, '?q=zebre')).items).toHaveLength(0);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM memories_fts').get()).toEqual({ n: 0 });
  });

  it('rejects an impossible date and an unknown kind', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const post = (body: unknown) => t.call('POST', `/api/notebooks/${nb.id}/memories`, { token, body });
    expect((await post({ kind: 'moment', occurredOn: '2026-02-30' })).status).toBe(400);
    expect((await post({ kind: 'party', occurredOn: '2026-02-01' })).status).toBe(400);
  });

  it('recalls the memories of the same day in earlier years', async () => {
    const alex = await t.register('alex');
    const eve = await t.register('eve');
    const nb = await notebook(alex.token);
    await memory(alex.token, nb.id, { title: 'one year ago', occurredOn: '2025-12-12' });
    await memory(alex.token, nb.id, { title: 'three years ago', occurredOn: '2023-12-12' });
    await memory(alex.token, nb.id, { title: 'today', occurredOn: '2026-12-12' });
    await memory(alex.token, nb.id, { title: 'another day', occurredOn: '2025-12-13' });

    const items = (await (
      await t.call('GET', '/api/on-this-day?date=2026-12-12', { token: alex.token })
    ).json()) as OnThisDayItem[];
    expect(items.map((i) => [i.memory.title, i.yearsAgo, i.notebookName])).toEqual([
      ['one year ago', 1, 'Lou'],
      ['three years ago', 3, 'Lou'],
    ]);
    expect(await (await t.call('GET', '/api/on-this-day?date=2026-12-12', { token: eve.token })).json()).toEqual([]);
  });
});

describe('media', () => {
  const jpeg = async () =>
    new File(
      [new Uint8Array(await sharp({ create: { width: 800, height: 600, channels: 3, background: '#c96' } }).jpeg().toBuffer())],
      'photo.jpg',
      { type: 'image/jpeg' },
    );

  it('stores a photo with a thumbnail and a preview, served to members only', async () => {
    const alex = await t.register('alex');
    const eve = await t.register('eve');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, {});

    const res = await upload(alex.token, m.id, await jpeg(), { kind: 'photo' });
    expect(res.status).toBe(201);
    const media = (await res.json()) as MediaDTO;
    expect(media).toMatchObject({ kind: 'photo', source: 'upload', mime: 'image/jpeg', width: 800, height: 600 });

    const thumb = await t.call('GET', `/api/media/${media.id}/thumb`, { token: alex.token });
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get('content-type')).toBe('image/webp');
    expect(thumb.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()).width).toBe(480);
    // The file received is not kept: only the thumbnail and the preview are on disk.
    expect(readdirSync(path.join(t.ctx.mediaDir, media.id)).sort()).toEqual(['preview.webp', 'thumb.webp']);
    expect((await t.call('GET', `/api/media/${media.id}/original`, { token: alex.token })).status).toBe(400);

    expect((await t.call('GET', `/api/media/${media.id}/thumb`, { token: eve.token })).status).toBe(404);
    expect((await t.call('GET', `/api/media/${media.id}/thumb`)).status).toBe(401);
    expect((await t.call('DELETE', `/api/media/${media.id}`, { token: eve.token })).status).toBe(404);

    const listed = (await list(alex.token, nb.id)).items[0]!;
    expect(listed.media.map((x) => x.id)).toEqual([media.id]);
    const summary = (await (await t.call('GET', '/api/notebooks', { token: alex.token })).json()) as NotebookSummary[];
    expect(summary[0]!.coverMediaId).toBe(media.id);
    expect((await list(alex.token, nb.id, '?media=photo')).items).toHaveLength(1);
    expect((await list(alex.token, nb.id, '?media=audio')).items).toHaveLength(0);
  });

  it('reports, then deletes on request, the originals kept by earlier versions', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const photos: MediaDTO[] = [];
    for (let i = 0; i < 3; i++) photos.push((await (await upload(token, m.id, await jpeg(), { kind: 'photo' })).json()) as MediaDTO);
    const [a, b, c] = photos.map((p) => path.join(t.ctx.mediaDir, p.id));
    // As an earlier version left them: the file received, and its size in the row.
    writeFileSync(path.join(a!, 'original.jpg'), new Uint8Array(5000));
    writeFileSync(path.join(b!, 'original.heic'), new Uint8Array(3000));
    t.ctx.db.prepare('UPDATE media SET bytes = 5000 WHERE id = ?').run(photos[0]!.id);
    // A photo whose preview is gone keeps its original, its only copy.
    writeFileSync(path.join(c!, 'original.png'), new Uint8Array(700));
    rmSync(path.join(c!, 'preview.webp'));
    const dataDir = path.dirname(t.ctx.mediaDir);

    expect(pruneOriginals(dataDir, false)).toEqual({ photos: 2, bytes: 8000, skipped: 1, deleted: false });
    expect(existsSync(path.join(a!, 'original.jpg'))).toBe(true);

    expect(pruneOriginals(dataDir, true)).toEqual({ photos: 2, bytes: 8000, skipped: 1, deleted: true });
    expect(readdirSync(a!).sort()).toEqual(['preview.webp', 'thumb.webp']);
    expect(readdirSync(b!).sort()).toEqual(['preview.webp', 'thumb.webp']);
    expect(readdirSync(c!).sort()).toEqual(['original.png', 'thumb.webp']);
    const preview = await t.call('GET', `/api/media/${photos[0]!.id}/preview`, { token });
    expect(preview.status).toBe(200);
    expect(t.ctx.db.prepare('SELECT bytes FROM media WHERE id = ?').get(photos[0]!.id)).toEqual({
      bytes: (await preview.arrayBuffer()).byteLength,
    });
    expect(pruneOriginals(dataDir, true)).toEqual({ photos: 0, bytes: 0, skipped: 1, deleted: true });
  });

  it('stores an audio recording with its duration', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const clip = new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])], 'voice.webm', { type: 'audio/webm;codecs=opus' });
    const res = await upload(token, m.id, clip, { kind: 'audio', durationMs: '4200' });
    expect(res.status).toBe(201);
    const media = (await res.json()) as MediaDTO;
    expect(media).toMatchObject({ kind: 'audio', mime: 'audio/webm', durationMs: 4200 });
    const audio = await t.call('GET', `/api/media/${media.id}/audio`, { token });
    expect(audio.headers.get('content-type')).toBe('audio/webm');
    expect((await audio.arrayBuffer()).byteLength).toBe(7);
    expect((await t.call('GET', `/api/media/${media.id}/thumb`, { token })).status).toBe(404);
  });

  it('stores voice notes typed with the aliases of messaging apps under a canonical type', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const cases: Array<[string, string, string]> = [
      ['audio/opus', 'PTT-1.opus', 'audio/ogg'],
      ['application/ogg', 'note.ogg', 'audio/ogg'],
      ['audio/x-aac', 'note.aac', 'audio/aac'],
      ['audio/m4a', 'note.m4a', 'audio/mp4'],
    ];
    for (const [declared, name, stored] of cases) {
      const res = await upload(token, m.id, new File([new Uint8Array([1, 2, 3])], name, { type: declared }), { kind: 'audio' });
      expect(res.status).toBe(201);
      const media = (await res.json()) as MediaDTO;
      expect(media.mime).toBe(stored);
      const audio = await t.call('GET', `/api/media/${media.id}/audio`, { token });
      expect(audio.headers.get('content-type')).toBe(stored);
    }
  });

  it('refuses files that are not what they claim to be', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const html = new File(['<script>alert(1)</script>'], 'x.jpg', { type: 'image/jpeg' });
    expect((await upload(token, m.id, html, { kind: 'photo' })).status).toBe(415);
    const script = new File(['<script>'], 'x.html', { type: 'text/html' });
    expect((await upload(token, m.id, script, { kind: 'audio' })).status).toBe(415);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 });
  });

  it('refuses an image whose declared size would exhaust the memory', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    // A valid one-pixel PNG whose header is rewritten to announce 9000 x 9000 (81 megapixels).
    const png = Buffer.from(await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } }).png().toBuffer());
    png.writeUInt32BE(9000, 16);
    png.writeUInt32BE(9000, 20);
    png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
    expect((await sharp(png).metadata()).width).toBe(9000);
    const bomb = new File([new Uint8Array(png)], 'bomb.png', { type: 'image/png' });
    expect((await upload(token, m.id, bomb, { kind: 'photo' })).status).toBe(415);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 });
  });

  it('does not read an upload before knowing who sends it', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const eve = await t.register('eve');
    // A body of undeclared length: reading it is the only way to measure it.
    const send = async (path: string, headers: Record<string, string>) => {
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          if (pulled > 200) controller.close();
          else controller.enqueue(new Uint8Array(64 * 1024));
        },
      });
      const res = await t.app.request(path, { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
      return { status: res.status, pulled };
    };
    const multipart = { 'content-type': 'multipart/form-data; boundary=x' };
    const anonymous = await send(`/api/memories/${m.id}/media`, multipart);
    expect(anonymous.status).toBe(401);
    expect(anonymous.pulled).toBeLessThan(3);
    const stranger = await send(`/api/memories/${m.id}/media`, { ...multipart, authorization: `Bearer ${eve.token}` });
    expect(stranger.status).toBe(404);
    expect(stranger.pulled).toBeLessThan(3);
    // Elsewhere, a body of undeclared length is cut at the small limit.
    const elsewhere = await send('/api/auth/login', { 'content-type': 'application/json' });
    expect(elsewhere.status).toBe(413);
    expect(elsewhere.pulled).toBeLessThan(10);
  });

  it('refuses an upload above the size limit', async () => {
    t.close();
    t = createTestApp({ maxUploadBytes: 100 * 1024 });
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const big = new File([new Uint8Array(300 * 1024)], 'big.webm', { type: 'audio/webm' });
    expect((await upload(token, m.id, big, { kind: 'audio' })).status).toBe(413);
  });

  it('removes the files with the media, the memory and the notebook', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const { existsSync } = await import('node:fs');
    const path = await import('node:path');
    const a = (await (await upload(token, m.id, await jpeg(), { kind: 'photo' })).json()) as MediaDTO;
    const b = (await (await upload(token, m.id, await jpeg(), { kind: 'photo' })).json()) as MediaDTO;
    const dir = (id: string) => path.join(t.ctx.mediaDir, id);
    expect(existsSync(dir(a.id))).toBe(true);
    expect((await t.call('DELETE', `/api/media/${a.id}`, { token })).status).toBe(204);
    expect(existsSync(dir(a.id))).toBe(false);
    expect((await t.call('DELETE', `/api/notebooks/${nb.id}`, { token })).status).toBe(204);
    expect(existsSync(dir(b.id))).toBe(false);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 });
  });
});

describe('videos', () => {
  // Tiny containers: only their headers matter to the server, which never decodes a video.
  const mp4Bytes = () =>
    new Uint8Array([
      ...[0, 0, 0, 0x18], ...Buffer.from('ftypisom'), ...[0, 0, 2, 0], ...Buffer.from('isomiso2'),
      ...[0, 0, 0, 0x10], ...Buffer.from('mdat'), ...[1, 2, 3, 4, 5, 6, 7, 8],
    ]);
  const webmBytes = () =>
    new Uint8Array([
      // EBML header: EBMLVersion 1, DocType "webm", then a Segment.
      0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, ...Buffer.from('webm'),
      0x18, 0x53, 0x80, 0x67, 0x84, 1, 2, 3, 4,
    ]);
  const mp4 = () => new File([mp4Bytes()], 'clip.mp4', { type: 'video/mp4' });
  const webm = () => new File([webmBytes()], 'clip.webm', { type: 'video/webm' });
  const poster = async () =>
    new File(
      [new Uint8Array(await sharp({ create: { width: 640, height: 360, channels: 3, background: '#69c' } }).jpeg().toBuffer())],
      'poster.jpg',
      { type: 'image/jpeg' },
    );

  async function uploadVideo(token: string, memoryId: string, file: File, fields: Record<string, string>, frame?: File) {
    const form = new FormData();
    form.set('file', file);
    form.set('kind', 'video');
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    if (frame) form.set('poster', frame);
    return t.app.request(`/api/memories/${memoryId}/media`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
  }

  it('stores an MP4 and a WebM video with their poster, served to members only', async () => {
    const alex = await t.register('alex');
    const eve = await t.register('eve');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, {});

    for (const [file, mime] of [[mp4(), 'video/mp4'], [webm(), 'video/webm']] as const) {
      const res = await uploadVideo(alex.token, m.id, file, { durationMs: '3200', width: '1280', height: '720' }, await poster());
      expect(res.status).toBe(201);
      const media = (await res.json()) as MediaDTO;
      expect(media).toMatchObject({ kind: 'video', source: 'upload', mime, durationMs: 3200, width: 1280, height: 720 });

      const video = await t.call('GET', `/api/media/${media.id}/video`, { token: alex.token });
      expect(video.status).toBe(200);
      expect(video.headers.get('content-type')).toBe(mime);
      expect(video.headers.get('x-content-type-options')).toBe('nosniff');
      expect(video.headers.get('content-security-policy')).toContain('sandbox');
      expect(video.headers.get('cache-control')).toContain('private');
      expect(video.headers.get('vary')).toContain('Authorization');
      expect(new Uint8Array(await video.arrayBuffer())).toEqual(new Uint8Array(await file.arrayBuffer()));

      const thumb = await t.call('GET', `/api/media/${media.id}/thumb`, { token: alex.token });
      expect(thumb.status).toBe(200);
      expect(thumb.headers.get('content-type')).toBe('image/webp');
      expect((await t.call('GET', `/api/media/${media.id}/preview`, { token: alex.token })).status).toBe(200);

      expect((await t.call('GET', `/api/media/${media.id}/video`, { token: eve.token })).status).toBe(404);
      expect((await t.call('GET', `/api/media/${media.id}/video`)).status).toBe(401);
    }
    expect((await uploadVideo(eve.token, m.id, mp4(), {}, await poster())).status).toBe(404);
    expect((await list(alex.token, nb.id, '?media=video')).items).toHaveLength(1);
    const summary = (await (await t.call('GET', '/api/notebooks', { token: alex.token })).json()) as NotebookSummary[];
    expect(summary[0]!.coverMediaId).not.toBeNull();
  });

  it('accepts a video without poster or metadata, which then has no thumbnail', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const res = await uploadVideo(token, m.id, new File([mp4Bytes()], 'clip.mov', { type: 'video/quicktime' }), {});
    expect(res.status).toBe(201);
    const media = (await res.json()) as MediaDTO;
    expect(media).toMatchObject({ kind: 'video', mime: 'video/mp4', width: null, height: null, durationMs: null });
    expect((await t.call('GET', `/api/media/${media.id}/thumb`, { token })).status).toBe(404);
    expect((await t.call('GET', `/api/media/${media.id}/video`, { token })).status).toBe(200);
    // A notebook whose only media is such a video has no cover.
    const summary = (await (await t.call('GET', '/api/notebooks', { token })).json()) as NotebookSummary[];
    expect(summary[0]!.coverMediaId).toBeNull();
  });

  it('refuses a file that is not an MP4, QuickTime or WebM video', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const png = Buffer.from(await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } }).png().toBuffer());
    const heic = new Uint8Array([0, 0, 0, 0x18, ...Buffer.from('ftypheic'), 0, 0, 0, 0, ...Buffer.from('mif1heic')]);
    const cases = [
      new File([new Uint8Array(png)], 'x.mp4', { type: 'video/mp4' }),
      new File([new Uint8Array(512).map((_, i) => (i * 37) % 251)], 'x.webm', { type: 'video/webm' }),
      new File([heic], 'x.mov', { type: 'video/quicktime' }),
      // A real container under a type outside the list.
      new File([mp4Bytes()], 'x.avi', { type: 'video/x-msvideo' }),
    ];
    for (const file of cases) {
      const res = await uploadVideo(token, m.id, file, {});
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ error: 'unsupported_video' });
    }
    // A poster that is not an image is refused too, and leaves nothing behind.
    const bad = new File(['<svg/>'], 'p.jpg', { type: 'image/jpeg' });
    expect((await uploadVideo(token, m.id, mp4(), {}, bad)).status).toBe(415);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 });
  });

  it('counts the poster in the size limit', async () => {
    t.close();
    t = createTestApp({ maxUploadBytes: 100 * 1024 });
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    // Each part fits alone, both together do not.
    const video = new File([mp4Bytes(), new Uint8Array(60 * 1024)], 'clip.mp4', { type: 'video/mp4' });
    const frame = new File([new Uint8Array(60 * 1024)], 'poster.jpg', { type: 'image/jpeg' });
    const res = await uploadVideo(token, m.id, video, {}, frame);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too_large' });
    const huge = new File([mp4Bytes(), new Uint8Array(300 * 1024)], 'clip.mp4', { type: 'video/mp4' });
    expect((await uploadVideo(token, m.id, huge, {})).status).toBe(413);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 });
  });

  it('removes the video files with the media and the memory', async () => {
    const { token } = await t.register('alex');
    const nb = await notebook(token);
    const m = await memory(token, nb.id, {});
    const a = (await (await uploadVideo(token, m.id, mp4(), {}, await poster())).json()) as MediaDTO;
    const b = (await (await uploadVideo(token, m.id, webm(), {})).json()) as MediaDTO;
    const dir = (id: string) => path.join(t.ctx.mediaDir, id);
    expect(existsSync(path.join(dir(a.id), 'video.mp4'))).toBe(true);
    expect((await t.call('DELETE', `/api/media/${a.id}`, { token })).status).toBe(204);
    expect(existsSync(dir(a.id))).toBe(false);
    expect((await t.call('DELETE', `/api/memories/${m.id}`, { token })).status).toBe(204);
    expect(existsSync(dir(b.id))).toBe(false);
  });

  it('migrates a database that holds photos and audio', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'memories-migration-'));
    try {
      const file = path.join(dir, 'memories.db');
      const old = new Database(file);
      old.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
      old.exec(MIGRATIONS[0]!.sql);
      old.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(MIGRATIONS[0]!.id, 1);
      old.exec(`
        INSERT INTO users VALUES ('u1', 'a@example.test', 'A', 'x', NULL, 1);
        INSERT INTO notebooks VALUES ('n1', 'Lou', NULL, 'u1', 1);
        INSERT INTO memories (id, notebook_id, author_id, kind, occurred_on, created_at, updated_at)
          VALUES ('m1', 'n1', 'u1', 'moment', '2026-01-01', 1, 1);
        INSERT INTO media VALUES
          ('p1', 'm1', 'photo', 'upload', 'image/jpeg', 'jpg', 10, 800, 600, NULL, NULL, NULL, NULL, 0, 'u1', 1),
          ('a1', 'm1', 'audio', 'upload', 'audio/webm', 'webm', 7, NULL, NULL, 4200, NULL, NULL, NULL, 1, 'u1', 2);
      `);
      expect(() =>
        old.exec(`INSERT INTO media VALUES ('v0', 'm1', 'video', 'upload', 'video/mp4', 'mp4', 1, NULL, NULL, NULL, NULL, NULL, NULL, 2, 'u1', 3)`),
      ).toThrow(/CHECK/);
      old.close();

      const db = openDb(file);
      expect(db.prepare('SELECT id, kind, mime, width, duration_ms, position, has_thumb FROM media ORDER BY position').all()).toEqual([
        { id: 'p1', kind: 'photo', mime: 'image/jpeg', width: 800, duration_ms: null, position: 0, has_thumb: 1 },
        { id: 'a1', kind: 'audio', mime: 'audio/webm', width: null, duration_ms: 4200, position: 1, has_thumb: 0 },
      ]);
      db.exec(`INSERT INTO media (id, memory_id, kind, source, mime, ext, bytes, position, created_by, created_at)
               VALUES ('v1', 'm1', 'video', 'upload', 'video/mp4', 'mp4', 1, 2, 'u1', 3)`);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'media_memory'").get()).toBeTruthy();
      expect(db.pragma('foreign_key_check')).toEqual([]);
      // Foreign keys still hold: deleting the memory takes its media along.
      db.exec("DELETE FROM memories WHERE id = 'm1'");
      expect(db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('public links', () => {
  const photo = async () =>
    new File(
      [new Uint8Array(await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#6a9' } }).jpeg().toBuffer())],
      'photo.jpg',
      { type: 'image/jpeg' },
    );

  async function share(token: string, memoryId: string, expiresInDays: number | null = 7): Promise<PublicShare> {
    const res = await t.call('PUT', `/api/memories/${memoryId}/share`, { token, body: { expiresInDays } });
    expect(res.status).toBe(201);
    return (await res.json()) as PublicShare;
  }

  const open = (url: string, headers: Record<string, string> = {}) => t.app.request(url, { headers });

  it('opens a shared memory without a session, with its preview tags, photo and preview image', async () => {
    const alex = await t.register('alex');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, {
      kind: 'first_time',
      title: 'Premiers <pas> & "rires"',
      body: 'Dans le salon,\nvers la table basse.',
      occurredOn: '2026-05-02',
      tags: ['secret-tag'],
    });
    const media = (await (await upload(alex.token, m.id, await photo(), { kind: 'photo' })).json()) as MediaDTO;
    const link = await share(alex.token, m.id);
    expect(link.expiresAt! - link.createdAt).toBe(7 * 24 * 3600 * 1000);

    const res = await open(`/s/${link.token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await res.text();
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain('<title>Premiers &lt;pas&gt; &amp; &quot;rires&quot;</title>');
    expect(html).toContain('<meta property="og:title" content="Premiers &lt;pas&gt; &amp; &quot;rires&quot;">');
    expect(html).toContain('<meta property="og:description" content="samedi 2 mai 2026 · Dans le salon, vers la table basse.">');
    expect(html).toContain(`<meta property="og:image" content="http://localhost/s/${link.token}/preview.jpg">`);
    expect(html).toContain(`<meta property="og:url" content="http://localhost/s/${link.token}">`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain('Dans le salon,\nvers la table basse.');
    expect(html).toContain('Première fois');
    expect(html).toContain('Partagé depuis Memories');
    expect(html).toContain('Lien valable jusqu');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<pas>');
    // Neither the author, the notebook nor the tags are shown.
    expect(html).not.toContain('alex');
    expect(html).not.toContain('Lou');
    expect(html).not.toContain('secret-tag');

    const file = await open(`/s/${link.token}/media/${media.id}/preview`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/webp');
    expect(file.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(html).toContain(`/s/${link.token}/media/${media.id}/preview`);

    const og = await open(`/s/${link.token}/preview.jpg`);
    expect(og.status).toBe(200);
    expect(og.headers.get('content-type')).toBe('image/jpeg');
    const meta = await sharp(Buffer.from(await og.arrayBuffer())).metadata();
    expect(meta.format).toBe('jpeg');
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(1200);

    const english = await (await open(`/s/${link.token}`, { 'accept-language': 'en-GB,en;q=0.9,fr;q=0.5' })).text();
    expect(english).toContain('<html lang="en">');
    expect(english).toContain('Saturday, May 2, 2026');
    expect(english).toContain('First time');
    expect(english).toContain('Shared from Memories');
    expect(english).toContain('<meta property="og:locale" content="en_US">');
  });

  it('uses PUBLIC_URL for absolute addresses, and the quote as title of an untitled quote', async () => {
    t.close();
    t = createTestApp({ publicUrl: 'https://memories.example.org' });
    const alex = await t.register('alex');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, { kind: 'quote', body: 'La lune, elle nous suit !' });
    await upload(alex.token, m.id, await photo(), { kind: 'photo' });
    const link = await share(alex.token, m.id, null);
    expect(link.expiresAt).toBeNull();

    const html = await (await open(`/s/${link.token}`)).text();
    expect(html).toContain(`<meta property="og:image" content="https://memories.example.org/s/${link.token}/preview.jpg">`);
    expect(html).toContain('<title>La lune, elle nous suit !</title>');
    expect(html).toContain('class="quote"');
    expect(html).not.toContain('Lien valable jusqu');
  });

  it('reads the public address from a local proxy only', async () => {
    const { requestOrigin } = await import('./client-address');
    const { Hono } = await import('hono');
    const app = new Hono();
    app.get('/', (c) => c.text(requestOrigin(c, null)));
    const headers = { 'x-forwarded-host': 'evil.test, memories.example.org', 'x-forwarded-proto': 'https' };
    // In process there is no peer address: the request's own origin is used.
    expect(await (await app.request('http://127.0.0.1:3000/', { headers })).text()).toBe('http://127.0.0.1:3000');
    const viaProxy = await app.request('http://127.0.0.1:3000/', { headers }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } });
    expect(await viaProxy.text()).toBe('https://memories.example.org');
    const direct = await app.request('http://127.0.0.1:3000/', { headers }, { incoming: { socket: { remoteAddress: '203.0.113.9' } } });
    expect(await direct.text()).toBe('http://127.0.0.1:3000');
  });

  it('stops working once expired, stopped, replaced or deleted, and opens nothing else', async () => {
    const alex = await t.register('alex');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, { title: 'Un' });
    const other = await memory(alex.token, nb.id, { title: 'Deux' });
    const otherMedia = (await (await upload(alex.token, other.id, await photo(), { kind: 'photo' })).json()) as MediaDTO;

    const first = await share(alex.token, m.id);
    expect((await open(`/s/${first.token}`)).status).toBe(200);
    // A token cannot open another memory's media.
    expect((await open(`/s/${first.token}/media/${otherMedia.id}/preview`)).status).toBe(404);
    // No photo: no preview image, and a small card.
    expect((await open(`/s/${first.token}/preview.jpg`)).status).toBe(404);
    expect(await (await open(`/s/${first.token}`)).text()).toContain('<meta name="twitter:card" content="summary">');

    const current = (await (await t.call('GET', `/api/memories/${m.id}/share`, { token: alex.token })).json()) as PublicShare;
    expect(current).toEqual(first);

    // Replaced: the old link stops working.
    const second = await share(alex.token, m.id, 30);
    expect(second.token).not.toBe(first.token);
    const gone = await open(`/s/${first.token}`);
    expect(gone.status).toBe(404);
    expect(gone.headers.get('cache-control')).toBe('no-store');
    const gonePage = await gone.text();
    expect(gonePage).toContain("Ce lien n&#39;est plus valable");
    expect(gonePage).not.toContain('<script');
    expect(await (await open(`/s/${first.token}`, { 'accept-language': 'en' })).text()).toContain('This link is no longer valid');
    expect((await open(`/s/${second.token}`)).status).toBe(200);

    // Expired.
    t.ctx.db.prepare('UPDATE memory_shares SET expires_at = ? WHERE memory_id = ?').run(Date.now() - 1, m.id);
    expect((await open(`/s/${second.token}`)).status).toBe(404);
    expect(await (await t.call('GET', `/api/memories/${m.id}/share`, { token: alex.token })).json()).toBeNull();

    // Stopped.
    const third = await share(alex.token, m.id);
    expect((await t.call('DELETE', `/api/memories/${m.id}/share`, { token: alex.token })).status).toBe(204);
    expect((await open(`/s/${third.token}`)).status).toBe(404);
    expect(await (await t.call('GET', `/api/memories/${m.id}/share`, { token: alex.token })).json()).toBeNull();

    // Deleted with the memory.
    const fourth = await share(alex.token, other.id);
    expect((await open(`/s/${fourth.token}/media/${otherMedia.id}/preview`)).status).toBe(200);
    expect((await t.call('DELETE', `/api/memories/${other.id}`, { token: alex.token })).status).toBe(204);
    expect((await open(`/s/${fourth.token}`)).status).toBe(404);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM memory_shares WHERE memory_id = ?').get(other.id)).toEqual({ n: 0 });
  });

  it('is for members only, offers fixed durations and never stores the clear token', async () => {
    const alex = await t.register('alex');
    const eve = await t.register('eve');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, {});

    expect((await t.call('PUT', `/api/memories/${m.id}/share`, { token: eve.token, body: { expiresInDays: 7 } })).status).toBe(404);
    expect((await t.call('GET', `/api/memories/${m.id}/share`, { token: eve.token })).status).toBe(404);
    expect((await t.call('DELETE', `/api/memories/${m.id}/share`, { token: eve.token })).status).toBe(404);
    expect((await t.call('PUT', `/api/memories/${m.id}/share`, { body: { expiresInDays: 7 } })).status).toBe(401);
    expect((await t.call('GET', `/api/memories/${m.id}/share`)).status).toBe(401);
    for (const expiresInDays of [2, 0, 365, '7', undefined]) {
      expect((await t.call('PUT', `/api/memories/${m.id}/share`, { token: alex.token, body: { expiresInDays } })).status).toBe(400);
    }

    const link = await share(alex.token, m.id, 1);
    expect(link.expiresAt! - link.createdAt).toBe(24 * 3600 * 1000);
    const dump = JSON.stringify(t.ctx.db.prepare('SELECT * FROM memory_shares').all());
    expect(dump).not.toContain(link.token);
  });

  it('forgets a link whose token can no longer be decrypted', async () => {
    const alex = await t.register('alex');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, {});
    await share(alex.token, m.id);
    t.ctx.env.secretKey = Buffer.alloc(32, 7);
    expect(await (await t.call('GET', `/api/memories/${m.id}/share`, { token: alex.token })).json()).toBeNull();
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM memory_shares').get()).toEqual({ n: 0 });
  });

  it('streams a shared video by byte ranges', async () => {
    const alex = await t.register('alex');
    const nb = await notebook(alex.token);
    const m = await memory(alex.token, nb.id, {});
    const mp4 = Buffer.from([0, 0, 0, 0x10, ...Buffer.from('ftypisom'), 0, 0, 2, 0]);
    const res = await upload(alex.token, m.id, new File([new Uint8Array(mp4)], 'v.mp4', { type: 'video/mp4' }), { kind: 'video' });
    expect(res.status).toBe(201);
    const video = (await res.json()) as MediaDTO;
    const link = await share(alex.token, m.id);
    const html = await (await open(`/s/${link.token}`)).text();
    expect(html).toContain(`<video controls playsinline preload="none" src="/s/${link.token}/media/${video.id}/video"></video>`);

    const part = await open(`/s/${link.token}/media/${video.id}/video`, { range: 'bytes=4-11' });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 4-11/${mp4.length}`);
    expect(Buffer.from(await part.arrayBuffer()).toString()).toBe('ftypisom');
    expect((await open(`/s/${link.token}/media/${video.id}/video`, { range: 'bytes=99-' })).status).toBe(416);
    // The members' route keeps its own headers.
    const own = await t.call('GET', `/api/media/${video.id}/video`, { token: alex.token });
    expect(own.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(own.headers.get('vary')).toMatch(/^Authorization\b/);
    expect(own.headers.get('accept-ranges')).toBeNull();
  });
});
