// In-memory throttle for password work (logins, password changes, new
// accounts). An attempt is counted under several keys at once, each with its
// own ceiling, plus a ceiling for the whole server. It is reserved before the
// password is checked, so parallel requests cannot overshoot a limit.

interface Options {
  /** Ceiling for the whole server, whatever the keys. */
  global: number;
  windowMs: number;
  now?: () => number;
}

/** Key → largest number of attempts in the window. */
export type Limits = Record<string, number>;

const PRUNE_ABOVE = 5_000;

export class RateLimiter {
  private byKey = new Map<string, number[]>();
  private all: number[] = [];
  private readonly opts: Required<Options>;

  constructor(opts: Options) {
    this.opts = { now: Date.now, ...opts };
  }

  /** Reserves an attempt under every key. Returns false, reserving nothing, when one limit is reached. */
  tryReserve(limits: Limits): boolean {
    const now = this.opts.now();
    const cutoff = now - this.opts.windowMs;
    this.all = this.all.filter((t) => t > cutoff);
    if (this.byKey.size > PRUNE_ABOVE) this.prune(cutoff);

    const fresh = new Map<string, number[]>();
    let refused = this.all.length >= this.opts.global;
    for (const [key, limit] of Object.entries(limits)) {
      const mine = (this.byKey.get(key) ?? []).filter((t) => t > cutoff);
      fresh.set(key, mine);
      if (mine.length >= limit) refused = true;
    }
    if (refused) return false;

    this.all.push(now);
    for (const [key, mine] of fresh) {
      mine.push(now);
      this.byKey.set(key, mine);
    }
    return true;
  }

  /** A successful attempt gives its reservation back. */
  release(limits: Limits): void {
    let released: number | undefined;
    for (const key of Object.keys(limits)) {
      const mine = this.byKey.get(key);
      const t = mine?.pop();
      if (t !== undefined) released = t;
      if (mine && mine.length === 0) this.byKey.delete(key);
    }
    if (released === undefined) return;
    const i = this.all.lastIndexOf(released);
    if (i >= 0) this.all.splice(i, 1);
  }

  private prune(cutoff: number): void {
    for (const [k, v] of this.byKey) {
      if (!v.some((t) => t > cutoff)) this.byKey.delete(k);
    }
  }
}

const WINDOW_MS = 15 * 60 * 1000;

// Counting per account alone would let anyone lock a known email out with five
// requests; counting per address alone would let a botnet guess at leisure. So
// a login is counted three ways: this address on this account (the usual
// wrong-password case), this address on any account, and this account from
// anywhere. Locking an account out takes several addresses, and guessing a
// password stays slow whatever their number.
export function loginLimits(email: string, client: string): Limits {
  return {
    [`pair:${client}|${email}`]: 5,
    [`client:${client}`]: 10,
    [`email:${email}`]: 30,
  };
}

/** New accounts: each one costs a password hash, and nobody creates many. */
export function registerLimits(client: string): Limits {
  return { [`client:${client}`]: 5 };
}

export function newLoginLimiter(): RateLimiter {
  return new RateLimiter({ global: 200, windowMs: WINDOW_MS });
}

export function newRegisterLimiter(): RateLimiter {
  return new RateLimiter({ global: 30, windowMs: WINDOW_MS });
}
