// In-memory throttle for password attempts. Behind a reverse proxy every
// client shares one address, so attempts are counted per account (email) with
// a global ceiling. An attempt is reserved before the password is checked, so
// parallel requests cannot overshoot the limit.

interface Options {
  perKey: number;
  global: number;
  windowMs: number;
  now?: () => number;
}

export class LoginLimiter {
  private perKey = new Map<string, number[]>();
  private all: number[] = [];
  private readonly opts: Required<Options>;

  constructor(opts: Options = { perKey: 5, global: 50, windowMs: 15 * 60 * 1000 }) {
    this.opts = { now: Date.now, ...opts };
  }

  /** Reserves an attempt. Returns false when the limit is reached. */
  tryReserve(key: string): boolean {
    const now = this.opts.now();
    const cutoff = now - this.opts.windowMs;
    this.all = this.all.filter((t) => t > cutoff);
    const mine = (this.perKey.get(key) ?? []).filter((t) => t > cutoff);
    if (mine.length >= this.opts.perKey || this.all.length >= this.opts.global) {
      this.perKey.set(key, mine);
      return false;
    }
    mine.push(now);
    this.all.push(now);
    this.perKey.set(key, mine);
    if (this.perKey.size > 10_000) this.prune(cutoff);
    return true;
  }

  /** A successful login gives its reservation back. */
  release(key: string): void {
    const mine = this.perKey.get(key);
    const t = mine?.pop();
    if (t === undefined) return;
    const i = this.all.lastIndexOf(t);
    if (i >= 0) this.all.splice(i, 1);
  }

  private prune(cutoff: number): void {
    for (const [k, v] of this.perKey) {
      if (!v.some((t) => t > cutoff)) this.perKey.delete(k);
    }
  }
}
