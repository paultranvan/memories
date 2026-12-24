import { isIP } from 'node:net';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { isPrivateAddress } from './immich';

function peerAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // No socket: the app is called in-process (tests).
    return undefined;
  }
}

const MAPPED_V4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;

/** An IPv6 client owns a whole /64: it is counted as one. */
export function addressKey(address: string): string {
  const mapped = MAPPED_V4.exec(address);
  if (mapped) return mapped[1]!;
  if (isIP(address) !== 6) return address;
  const [head = '', tail] = address.split('%')[0]!.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * The address a request comes from, to count attempts. `X-Forwarded-For` is
 * believed only when the peer has a loopback or private address, that is a
 * reverse proxy on this machine or next to it; its last entry is the one that
 * proxy wrote, whatever the client put before it.
 */
export function clientAddress(c: Context): string {
  let peer = peerAddress(c);
  if (!peer) return 'local';
  if (isPrivateAddress(peer)) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    if (forwarded && isIP(forwarded)) peer = forwarded;
  }
  return addressKey(peer);
}

const FORWARDED_HOST = /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * The origin clients reach this server at, for absolute links: `PUBLIC_URL`
 * when set; behind a local reverse proxy (same rule as `clientAddress`), the
 * last `X-Forwarded-Host` and `X-Forwarded-Proto` (https by default);
 * otherwise the request's own origin.
 */
export function requestOrigin(c: Context, publicUrl: string | null): string {
  if (publicUrl) return publicUrl;
  const peer = peerAddress(c);
  if (peer && isPrivateAddress(peer)) {
    const host = c.req.header('x-forwarded-host')?.split(',').at(-1)?.trim();
    if (host && FORWARDED_HOST.test(host)) {
      const proto = c.req.header('x-forwarded-proto')?.split(',').at(-1)?.trim().toLowerCase();
      return `${proto === 'http' ? 'http' : 'https'}://${host.toLowerCase()}`;
    }
  }
  return new URL(c.req.url).origin;
}
