import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MemoryDTO, NotebookDetail, ServerMeta } from '../shared/api';
import { HTTP_SERVER_OPTIONS } from './app';
import { createTestApp, type TestApp } from './test-helpers';

// Uploads through a real HTTP server and socket, the way a browser or an
// Android WebView sends them: the whole body first, the answer read after.
// Such clients report a connection reset as a network error, not as a 413.

const LIMIT = 1024 * 1024;

interface RawResult {
  status: number | null;
  body: string;
  error: string | null;
}

/** Sends a POST whose body is written in slow chunks; the answer is only looked at once everything is sent. */
function rawUpload(
  port: number,
  path: string,
  headers: Record<string, string>,
  parts: { size: number; chunk: number; pauseMs: number; prefix?: Buffer; suffix?: Buffer; chunked?: boolean },
): Promise<RawResult> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    const received: Buffer[] = [];
    let error: string | null = null;
    socket.on('data', (d: Buffer) => received.push(d));
    socket.on('error', (e: NodeJS.ErrnoException) => {
      error ??= e.code ?? e.message;
    });
    const finish = () => {
      const text = Buffer.concat(received).toString('latin1');
      const match = /^HTTP\/1\.1 (\d{3})/.exec(text);
      const body = text.split('\r\n\r\n').slice(1).join('\r\n\r\n');
      // A reset loses what was received, as it does in a browser.
      resolve({ status: error ? null : match ? Number(match[1]) : null, body, error });
    };
    socket.on('close', finish);
    socket.on('connect', async () => {
      const prefix = parts.prefix ?? Buffer.alloc(0);
      const suffix = parts.suffix ?? Buffer.alloc(0);
      const total = prefix.length + parts.size + suffix.length;
      const head = Object.entries({
        host: '127.0.0.1',
        ...headers,
        ...(parts.chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(total) }),
      })
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      const write = (b: Buffer) =>
        new Promise<void>((res) => {
          if (socket.destroyed) return res();
          const data = parts.chunked ? Buffer.concat([Buffer.from(`${b.length.toString(16)}\r\n`), b, Buffer.from('\r\n')]) : b;
          socket.write(data, () => res());
        });
      socket.write(`POST ${path} HTTP/1.1\r\n${head}\r\n\r\n`);
      await write(prefix);
      for (let sent = 0; sent < parts.size && !socket.destroyed; sent += parts.chunk) {
        await write(Buffer.alloc(Math.min(parts.chunk, parts.size - sent)));
        await delay(parts.pauseMs);
      }
      await write(suffix);
      if (parts.chunked && !socket.destroyed) socket.write('0\r\n\r\n');
      // Like a browser: done sending, now wait for the answer.
      if (!socket.destroyed) setTimeout(() => socket.end(), 1000);
    });
  });
}

describe('uploads over a real socket', () => {
  let t: TestApp;
  let server: Server;
  let port: number;
  let token: string;
  let memoryId: string;

  beforeEach(async () => {
    t = createTestApp({ maxUploadBytes: LIMIT });
    server = serve({ fetch: t.app.fetch, hostname: '127.0.0.1', port: 0, serverOptions: HTTP_SERVER_OPTIONS }) as Server;
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
    ({ token } = await t.register('alex'));
    const nb = (await (await t.call('POST', '/api/notebooks', { token, body: { name: 'n', emoji: null } })).json()) as NotebookDetail;
    const res = await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
      token,
      body: { kind: 'moment', title: 'x', body: '', occurredOn: '2026-01-01', tags: [] },
    });
    memoryId = ((await res.json()) as MemoryDTO).id;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    t.close();
  });

  const boundary = 'xBOUNDARYx';
  const headers = () => ({ authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` });
  // A WebM file: an EBML header naming the webm DocType, then `size` bytes.
  const multipart = (size: number) => ({
    prefix: Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nvideo\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="v.webm"\r\nContent-Type: video/webm\r\n\r\n` +
        '\x1a\x45\xdf\xa3\x9f\x42\x82\x84webm',
      'latin1',
    ),
    size,
    suffix: Buffer.from(`\r\n--${boundary}--\r\n`),
  });

  it('answers a readable 413 to an oversized upload sent slowly', async () => {
    const res = await rawUpload(port, `/api/memories/${memoryId}/media`, headers(), {
      ...multipart(3 * LIMIT),
      chunk: 64 * 1024,
      pauseMs: 20,
    });
    expect(res.error).toBeNull();
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: 'too_large' });
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 });
  });

  it('answers a readable 413 to an oversized upload of undeclared length', async () => {
    const res = await rawUpload(port, `/api/memories/${memoryId}/media`, headers(), {
      ...multipart(3 * LIMIT),
      chunk: 64 * 1024,
      pauseMs: 20,
      chunked: true,
    });
    expect(res.error).toBeNull();
    expect(res.status).toBe(413);
    expect(res.body).toContain('{"error":"too_large"}');
  });

  it('stores a video just under the limit sent slowly', async () => {
    const res = await rawUpload(port, `/api/memories/${memoryId}/media`, headers(), {
      ...multipart(LIMIT - 1024),
      chunk: 64 * 1024,
      pauseMs: 20,
    });
    expect(res.error).toBeNull();
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toMatchObject({ kind: 'video', mime: 'video/webm' });
  });

  it('gives a slow upload more than Node’s default five minutes', () => {
    expect(server.requestTimeout).toBeGreaterThanOrEqual(30 * 60 * 1000);
  });

  it('tells clients the upload limit', async () => {
    const meta = (await (await fetch(`http://127.0.0.1:${port}/api/meta`)).json()) as ServerMeta;
    expect(meta.maxUploadBytes).toBe(LIMIT);
  });
});
