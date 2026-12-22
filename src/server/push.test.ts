import { generateKeyPairSync, createVerify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InviteCreated, MemoryDTO, NotebookDetail } from '../shared/api';
import { loadEnv } from './env';
import {
  createFcmSender,
  isInvalidTokenError,
  readServiceAccount,
  signAssertion,
  type PushMessage,
  type PushResult,
  type PushSender,
  type ServiceAccount,
} from './push';
import { createTestApp, type TestApp } from './test-helpers';

const TOKEN_A = `tok-alex-${'a'.repeat(40)}`;
const TOKEN_S1 = `tok-sam-1-${'s'.repeat(40)}`;
const TOKEN_S2 = `tok-sam-2-${'s'.repeat(40)}`;

class FakeSender implements PushSender {
  sent: PushMessage[] = [];
  reply: (m: PushMessage) => Promise<PushResult> = async () => 'sent';
  send(message: PushMessage): Promise<PushResult> {
    this.sent.push(message);
    return this.reply(message);
  }
}

let t: TestApp;
let fake: FakeSender;
afterEach(() => t.close());

function start(withSender = true): void {
  fake = new FakeSender();
  t = createTestApp({}, withSender ? { push: fake } : {});
}

const tokensOf = (userId: string) =>
  (t.ctx.db.prepare('SELECT token, locale FROM push_tokens WHERE user_id = ? ORDER BY token').all(userId) as {
    token: string;
    locale: string | null;
  }[]);

async function putToken(sessionToken: string, token: string, locale?: string): Promise<Response> {
  return t.call('PUT', '/api/push-tokens', { token: sessionToken, body: { token, platform: 'android', locale } });
}

async function notebook(token: string, name = 'Lou'): Promise<NotebookDetail> {
  return (await (await t.call('POST', '/api/notebooks', { token, body: { name } })).json()) as NotebookDetail;
}

async function addMemory(token: string, notebookId: string): Promise<{ res: Response; memory: MemoryDTO }> {
  const res = await t.call('POST', `/api/notebooks/${notebookId}/memories`, {
    token,
    body: { kind: 'quote', title: 'Secret title', body: 'Secret words', occurredOn: '2026-06-01' },
  });
  return { res, memory: (await res.clone().json()) as MemoryDTO };
}

/** Alex and Sam share a notebook; Alex has one phone, Sam two. */
async function sharedNotebook() {
  const alex = await t.register('alex');
  const sam = await t.register('sam');
  const nb = await notebook(alex.token);
  const invite = (await (await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: alex.token })).json()) as InviteCreated;
  expect((await t.call('POST', '/api/invites/accept', { token: sam.token, body: { token: invite.token } })).status).toBe(200);
  expect((await putToken(alex.token, TOKEN_A, 'fr')).status).toBe(204);
  expect((await putToken(sam.token, TOKEN_S1, 'en')).status).toBe(204);
  expect((await putToken(sam.token, TOKEN_S2)).status).toBe(204);
  return { alex, sam, nb };
}

describe('push tokens', () => {
  it('registers, refreshes, moves and forgets a device token', async () => {
    start();
    const alex = await t.register('alex');
    const sam = await t.register('sam');

    expect((await putToken(alex.token, TOKEN_A, 'fr')).status).toBe(204);
    expect(tokensOf(alex.user.id)).toEqual([{ token: TOKEN_A, locale: 'fr' }]);

    // Registering it again refreshes it, without a second row.
    expect((await putToken(alex.token, TOKEN_A, 'en')).status).toBe(204);
    expect(tokensOf(alex.user.id)).toEqual([{ token: TOKEN_A, locale: 'en' }]);

    // Same phone, another account: the token moves.
    expect((await putToken(sam.token, TOKEN_A)).status).toBe(204);
    expect(tokensOf(alex.user.id)).toEqual([]);
    expect(tokensOf(sam.user.id)).toEqual([{ token: TOKEN_A, locale: null }]);

    // Someone else's token cannot be removed, and the answer does not say so.
    expect((await t.call('DELETE', '/api/push-tokens', { token: alex.token, body: { token: TOKEN_A } })).status).toBe(204);
    expect(tokensOf(sam.user.id)).toHaveLength(1);
    expect((await t.call('DELETE', '/api/push-tokens', { token: sam.token, body: { token: TOKEN_A } })).status).toBe(204);
    expect(tokensOf(sam.user.id)).toEqual([]);
  });

  it('needs a session and a well-formed token', async () => {
    start();
    const alex = await t.register('alex');
    expect((await t.call('PUT', '/api/push-tokens', { body: { token: TOKEN_A, platform: 'android' } })).status).toBe(401);
    expect((await t.call('DELETE', '/api/push-tokens', { body: { token: TOKEN_A } })).status).toBe(401);
    expect((await putToken(alex.token, 'short')).status).toBe(400);
    expect((await putToken(alex.token, `${TOKEN_A} <script>`)).status).toBe(400);
    expect(
      (await t.call('PUT', '/api/push-tokens', { token: alex.token, body: { token: TOKEN_A, platform: 'ios' } })).status,
    ).toBe(400);
  });

  it('forgets the tokens of a deleted account', async () => {
    start();
    const alex = await t.register('alex');
    await putToken(alex.token, TOKEN_A);
    t.ctx.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(alex.user.id);
    t.ctx.db.prepare('DELETE FROM users WHERE id = ?').run(alex.user.id);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM push_tokens').get()).toEqual({ n: 0 });
  });
});

describe('notifications when a memory is added', () => {
  it('tells every device of the other members, never the author, without the memory itself', async () => {
    start();
    const { alex, nb } = await sharedNotebook();
    const { res, memory } = await addMemory(alex.token, nb.id);
    expect(res.status).toBe(201);
    await t.ctx.push.idle();

    expect(fake.sent.map((m) => m.token).sort()).toEqual([TOKEN_S1, TOKEN_S2]);
    for (const m of fake.sent) {
      expect(m.title).toBe('Lou');
      expect(m.data).toEqual({ memoryId: memory.id, notebookId: nb.id });
      expect(JSON.stringify(m)).not.toMatch(/Secret/);
    }
    // In the language of each device, then of the account, then French.
    expect(fake.sent.find((m) => m.token === TOKEN_S1)!.body).toBe('alex added a memory');
    expect(fake.sent.find((m) => m.token === TOKEN_S2)!.body).toBe('alex a ajouté un souvenir');
  });

  it('sends nothing for an edit, a deletion, or a notebook with a single member', async () => {
    start();
    const { alex, nb } = await sharedNotebook();
    const { memory } = await addMemory(alex.token, nb.id);
    await t.ctx.push.idle();
    fake.sent = [];

    const edit = await t.call('PUT', `/api/memories/${memory.id}`, {
      token: alex.token,
      body: { kind: 'quote', title: 'Edited', occurredOn: '2026-06-02' },
    });
    expect(edit.status).toBe(200);
    expect((await t.call('DELETE', `/api/memories/${memory.id}`, { token: alex.token })).status).toBe(204);

    const alone = await notebook(alex.token, 'Mine');
    expect((await addMemory(alex.token, alone.id)).res.status).toBe(201);
    await t.ctx.push.idle();
    expect(fake.sent).toEqual([]);
  });

  it('answers 201 whatever FCM does, and forgets the tokens it reports dead', async () => {
    start();
    const { alex, sam, nb } = await sharedNotebook();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fake.reply = async (m) => {
      await gate;
      if (m.token === TOKEN_S1) throw new Error('FCM down');
      return 'invalid_token';
    };

    // The answer comes while FCM has not answered yet.
    const { res } = await addMemory(alex.token, nb.id);
    expect(res.status).toBe(201);
    release();
    await t.ctx.push.idle();

    expect(fake.sent).toHaveLength(2);
    expect(tokensOf(sam.user.id).map((r) => r.token)).toEqual([TOKEN_S1]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('FCM down'));
    log.mockRestore();
  });

  it('works without FCM configured, and sends nothing', async () => {
    start(false);
    expect(t.ctx.push.enabled).toBe(false);
    const { alex, nb } = await sharedNotebook();
    expect((await addMemory(alex.token, nb.id)).res.status).toBe(201);
    await t.ctx.push.idle();
    expect(fake.sent).toEqual([]);
  });

  it('lets no outsider add to a notebook, nor be told about it', async () => {
    start();
    const { alex, nb } = await sharedNotebook();
    const eve = await t.register('eve');
    await putToken(eve.token, `tok-eve-${'e'.repeat(40)}`);

    const res = await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
      token: eve.token,
      body: { kind: 'moment', occurredOn: '2026-06-01' },
    });
    expect(res.status).toBe(404);
    await addMemory(alex.token, nb.id);
    await t.ctx.push.idle();
    expect(fake.sent.map((m) => m.token).sort()).toEqual([TOKEN_S1, TOKEN_S2]);
  });
});

describe('FCM client', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account: ServiceAccount = {
    project_id: 'memories-test',
    client_email: 'push@memories-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };

  it('signs a JWT bearer assertion for the messaging scope', () => {
    const jwt = signAssertion(account, 1_000);
    const [header, claims, signature] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_000,
      exp: 4_600,
    });
    const ok = createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature, 'base64url'));
    expect(ok).toBe(true);
  });

  it('gets an access token once, keeps it until it expires, and builds the v1 request', async () => {
    let clock = 1_000_000;
    const calls: { url: string; init: RequestInit }[] = [];
    let issued = 0;
    const fetchStub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      if (String(url) === 'https://oauth2.googleapis.com/token') {
        issued += 1;
        return Response.json({ access_token: `at-${issued}`, expires_in: 3600, token_type: 'Bearer' });
      }
      return Response.json({ name: 'projects/memories-test/messages/1' });
    });
    const sender = createFcmSender(account, { fetch: fetchStub as typeof fetch, now: () => clock });
    const message = { token: 'device-1', title: 'Lou', body: 'alex added a memory', data: { memoryId: 'm', notebookId: 'n' } };

    expect(await sender.send(message)).toBe('sent');
    expect(await sender.send(message)).toBe('sent');
    expect(issued).toBe(1);
    clock += 3600 * 1000;
    expect(await sender.send(message)).toBe('sent');
    expect(issued).toBe(2);

    const oauth = calls[0]!;
    expect(oauth.init.method).toBe('POST');
    const form = new URLSearchParams(String(oauth.init.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(form.get('assertion')!.split('.')).toHaveLength(3);

    const send = calls[1]!;
    expect(send.url).toBe('https://fcm.googleapis.com/v1/projects/memories-test/messages:send');
    expect(new Headers(send.init.headers).get('authorization')).toBe('Bearer at-1');
    expect(JSON.parse(String(send.init.body))).toEqual({
      message: {
        token: 'device-1',
        notification: { title: 'Lou', body: 'alex added a memory' },
        data: { memoryId: 'm', notebookId: 'n' },
        android: { priority: 'high', notification: { channel_id: 'memories' } },
      },
    });
    expect(calls.at(-1)!.init.headers).toMatchObject({ authorization: 'Bearer at-2' });
  });

  it('tells a dead token from any other refusal', async () => {
    const reply = (status: number, body: unknown) => async (url: string | URL | Request) =>
      String(url).includes('oauth2')
        ? Response.json({ access_token: 'at', expires_in: 3600 })
        : Response.json(body, { status });
    const message = { token: 'device-1', title: 'Lou', body: 'x', data: {} };
    const unregistered = { error: { status: 'NOT_FOUND', details: [{ '@type': 'x', errorCode: 'UNREGISTERED' }] } };
    expect(await createFcmSender(account, { fetch: reply(404, unregistered) as typeof fetch }).send(message)).toBe('invalid_token');
    const badToken = { error: { status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' } };
    expect(await createFcmSender(account, { fetch: reply(400, badToken) as typeof fetch }).send(message)).toBe('invalid_token');
    const badPayload = { error: { status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload received.' } };
    await expect(createFcmSender(account, { fetch: reply(400, badPayload) as typeof fetch }).send(message)).rejects.toThrow(/400/);
    await expect(createFcmSender(account, { fetch: reply(503, {}) as typeof fetch }).send(message)).rejects.toThrow(/503/);
    expect(isInvalidTokenError(403, { error: { details: [{ errorCode: 'SENDER_ID_MISMATCH' }] } })).toBe(true);
    expect(isInvalidTokenError(403, { error: { details: [{ errorCode: 'THIRD_PARTY_AUTH_ERROR' }] } })).toBe(false);
  });

  it('reads the service-account file named by FCM_SERVICE_ACCOUNT_FILE', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'memories-fcm-'));
    try {
      const file = path.join(dir, 'sa.json');
      writeFileSync(file, JSON.stringify({ type: 'service_account', ...account }));
      expect(readServiceAccount(file)).toEqual(account);
      expect(loadEnv({ NODE_ENV: 'test', FCM_SERVICE_ACCOUNT_FILE: file }).fcmServiceAccountFile).toBe(file);
      expect(loadEnv({ NODE_ENV: 'test', FCM_SERVICE_ACCOUNT_FILE: '' }).fcmServiceAccountFile).toBeNull();
      writeFileSync(file, '{"project_id":"x"}');
      expect(() => readServiceAccount(file)).toThrow(/not a service-account key/);
      expect(() => readServiceAccount(path.join(dir, 'missing.json'))).toThrow(/cannot read/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
