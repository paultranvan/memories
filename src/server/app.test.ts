import { crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import type { InviteCreated, MediaDTO, MemoryDTO, MemoryPage, NotebookDetail, NotebookSummary, OnThisDayItem } from '../shared/api';
import { addressKey } from './client-address';
import { loginLimits, RateLimiter } from './login-limiter';
import { loadEnv } from './env';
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
    expect((await t.call('GET', `/api/media/${media.id}/original`, { token: alex.token })).headers.get('content-type')).toBe('image/jpeg');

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
