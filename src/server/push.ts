// Push notifications to the Android app, through Firebase Cloud Messaging.
//
// Only the notebook's name and the author's display name leave the server:
// the memory's title, text and media never reach Google.

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Locale, MemoryAddedPushData } from '../shared/api';
import type { Db } from './db';

export interface PushMessage {
  token: string;
  title: string;
  body: string;
  data: Record<string, string>;
}

/**
 * `invalid_token`: FCM no longer knows this device (app removed, token
 * replaced, another Firebase project): the token is to be forgotten.
 * `reason` describes FCM's refusal for the log (see `describeFcmError`),
 * e.g. `403 PERMISSION_DENIED SENDER_ID_MISMATCH`: never the token. Any
 * other failure is thrown.
 */
export type PushResult = 'sent' | { result: 'invalid_token'; reason: string };

export interface PushSender {
  send(message: PushMessage): Promise<PushResult>;
}

/** Android notification channel created by the app (src/web/lib/push.ts). */
export const PUSH_CHANNEL_ID = 'memories';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const REQUEST_TIMEOUT_MS = 15_000;

const serviceAccountSchema = z.object({
  project_id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  client_email: z.email(),
  private_key: z.string().includes('PRIVATE KEY'),
});

export type ServiceAccount = z.infer<typeof serviceAccountSchema>;

/** Reads a Firebase service-account JSON file; a wrong file stops the start. */
export function readServiceAccount(file: string): ServiceAccount {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`FCM_SERVICE_ACCOUNT_FILE: cannot read ${file}: ${(err as Error).message}`);
  }
  const parsed = serviceAccountSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`FCM_SERVICE_ACCOUNT_FILE: ${file} is not a service-account key`);
  return parsed.data;
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** The signed JWT exchanged for an access token (OAuth 2.0 JWT bearer grant). */
export function signAssertion(account: ServiceAccount, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: FCM_SCOPE,
      aud: OAUTH_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(account.private_key);
  return `${header}.${claims}.${base64url(signature)}`;
}

const tokenAnswer = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });

/** Google's OAuth error answer, e.g. `{ "error": "invalid_grant" }`. */
const oauthError = z.object({ error: z.string() });

const fcmError = z.object({
  error: z.object({
    status: z.string().optional(),
    message: z.string().optional(),
    details: z.array(z.object({ errorCode: z.string().optional() }).loose()).optional(),
  }),
});

/** Only short upper-case codes from Google reach the log: nothing else from its answer. */
const safeCode = (value: string | undefined): string | null =>
  value && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : null;

/**
 * What an FCM refusal says about itself, for the log: its HTTP status, then
 * its `status` and `errorCode` when given, e.g. `403 PERMISSION_DENIED
 * SENDER_ID_MISMATCH`. That is what tells a wrong key from a wrong project.
 */
export function describeFcmError(status: number, body: unknown): string {
  const parsed = fcmError.safeParse(body);
  if (!parsed.success) return String(status);
  const codes = [parsed.data.error.status, ...(parsed.data.error.details ?? []).map((d) => d.errorCode)];
  const safe = codes.map(safeCode).filter((c): c is string => c !== null);
  return [String(status), ...new Set(safe)].join(' ');
}

async function jsonOrNull(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null; // Not JSON: an outage page or a proxy.
  }
}

/** Tells a dead or foreign device token from any other FCM refusal. */
export function isInvalidTokenError(status: number, body: unknown): boolean {
  const parsed = fcmError.safeParse(body);
  const codes = parsed.success ? (parsed.data.error.details ?? []).map((d) => d.errorCode) : [];
  if (status === 404 || codes.includes('UNREGISTERED')) return true;
  if (status === 403 && codes.includes('SENDER_ID_MISMATCH')) return true;
  // A 400 is also what a malformed message gets: only a refused token counts.
  const message = parsed.success ? (parsed.data.error.message ?? '') : '';
  return status === 400 && /registration token/i.test(message);
}

/**
 * Sender over the FCM HTTP v1 API. The access token is obtained with the
 * service account's key and kept until shortly before it expires.
 */
export function createFcmSender(
  account: ServiceAccount,
  deps: { fetch?: typeof fetch; now?: () => number } = {},
): PushSender {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | null = null;
  let pending: Promise<string> | null = null;

  async function fetchAccessToken(): Promise<string> {
    const res = await doFetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signAssertion(account, Math.floor(now() / 1000)),
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const refused = oauthError.safeParse(await jsonOrNull(res));
      const code = refused.success ? safeCode(refused.data.error) : null;
      throw new Error(`FCM: access token refused (${res.status}${code ? ` ${code}` : ''})`);
    }
    const answer = tokenAnswer.parse(await res.json());
    // A minute of margin, so that a token is never used as it expires.
    cached = { token: answer.access_token, expiresAt: now() + (answer.expires_in - 60) * 1000 };
    return answer.access_token;
  }

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt > now()) return cached.token;
    pending ??= fetchAccessToken().finally(() => {
      pending = null;
    });
    return pending;
  }

  return {
    async send(message) {
      const res = await doFetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: message.token,
            notification: { title: message.title, body: message.body },
            data: message.data,
            android: { priority: 'high', notification: { channel_id: PUSH_CHANNEL_ID } },
          },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) return 'sent';
      const body = await jsonOrNull(res);
      if (res.status === 401) cached = null;
      if (isInvalidTokenError(res.status, body)) {
        return { result: 'invalid_token', reason: describeFcmError(res.status, body) };
      }
      throw new Error(`FCM: message refused (${describeFcmError(res.status, body)})`);
    },
  };
}

const TEXTS: Record<Locale, (author: string) => string> = {
  fr: (author) => `${author} a ajouté un souvenir`,
  en: (author) => `${author} added a memory`,
};

/** The startup line that says whether this server can send notifications. */
export function pushStartupLine(account: ServiceAccount | null): string {
  return account
    ? `push: enabled (Firebase project ${account.project_id})`
    : 'push: disabled (FCM_SERVICE_ACCOUNT_FILE not set)';
}

/**
 * Sends notifications in the background: the request that triggers them
 * never waits for FCM, and a failure is only logged. Each added memory gets
 * one summary line, with counts only: never a token, a name or any content.
 */
export class PushNotifier {
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly db: Db,
    private sender: PushSender | null,
    private readonly log: (message: string) => void = (m) => console.error(m),
  ) {}

  get enabled(): boolean {
    return this.sender !== null;
  }

  /** Replaces the sender (tests inject a fake one). */
  setSender(sender: PushSender | null): void {
    this.sender = sender;
  }

  /** Tells every device of the other members of the notebook. Returns at once. */
  memoryAdded(memoryId: string, notebookId: string, authorId: string): void {
    const sender = this.sender;
    if (!sender) return;
    const task = Promise.resolve()
      .then(() => this.deliver(sender, memoryId, notebookId, authorId))
      .catch((err: unknown) => this.log(`push: ${(err as Error).message}`))
      .finally(() => this.inFlight.delete(task));
    this.inFlight.add(task);
  }

  /** Resolves once every notification started so far is settled. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  private async deliver(sender: PushSender, memoryId: string, notebookId: string, authorId: string): Promise<void> {
    const about = this.db
      .prepare('SELECT n.name AS notebook, u.display_name AS author FROM notebooks n, users u WHERE n.id = ? AND u.id = ?')
      .get(notebookId, authorId) as { notebook: string; author: string } | undefined;
    if (!about) {
      this.log(`push: memory ${memoryId}: no device to notify`);
      return;
    }
    const devices = this.db
      .prepare(
        `SELECT p.token, COALESCE(p.locale, u.locale, 'fr') AS locale
         FROM push_tokens p
         JOIN notebook_members nm ON nm.user_id = p.user_id AND nm.notebook_id = ?
         JOIN users u ON u.id = p.user_id
         WHERE p.user_id <> ?`,
      )
      .all(notebookId, authorId) as { token: string; locale: Locale }[];
    if (devices.length === 0) {
      this.log(`push: memory ${memoryId}: no device to notify`);
      return;
    }
    const data: MemoryAddedPushData = { memoryId, notebookId };
    const counts = { sent: 0, forgotten: 0, failed: 0 };
    await Promise.all(
      devices.map(async (d) => {
        try {
          const text = (TEXTS[d.locale] ?? TEXTS.fr)(about.author);
          const result = await sender.send({ token: d.token, title: about.notebook, body: text, data: { ...data } });
          if (result === 'sent') counts.sent++;
          else {
            this.db.prepare('DELETE FROM push_tokens WHERE token = ?').run(d.token);
            counts.forgotten++;
            this.log(`push: FCM: device forgotten (${result.reason})`);
          }
        } catch (err) {
          counts.failed++;
          this.log(`push: ${(err as Error).message}`);
        }
      }),
    );
    const n = devices.length;
    this.log(
      `push: memory ${memoryId}: ${n} device${n === 1 ? '' : 's'}, ` +
        `${counts.sent} sent, ${counts.forgotten} forgotten, ${counts.failed} failed`,
    );
  }
}
