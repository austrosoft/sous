import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

export const MAX_FAILURES = 10;
export const LOCKOUT_MS = 15 * 60_000;
const MAX_ENTRIES = 10_000;

/**
 * Brute-force guard: after too many wrong keys from one address, that address
 * is refused for a while, even with the right key.
 */
export class Lockout {
  /** Always ordered by `first`, so the oldest entries are at the front. */
  private failures = new Map<string, { count: number; first: number }>();

  constructor(private readonly maxEntries = MAX_ENTRIES) {}

  get size(): number {
    return this.failures.size;
  }

  locked(address: string, now = Date.now()): boolean {
    this.prune(now);
    return (this.failures.get(address)?.count ?? 0) >= MAX_FAILURES;
  }

  fail(address: string, now = Date.now()): void {
    this.prune(now);
    const f = this.failures.get(address);
    if (f) {
      f.count++;
      return;
    }
    if (this.failures.size >= this.maxEntries) this.failures.delete(this.failures.keys().next().value!);
    this.failures.set(address, { count: 1, first: now });
  }

  private prune(now: number): void {
    for (const [address, f] of this.failures) {
      if (now - f.first <= LOCKOUT_MS) break;
      this.failures.delete(address);
    }
  }
}

/**
 * Where to find the caller's address:
 * - "railway": the leftmost X-Forwarded-For entry. Railway's edge replaces any
 *   header the caller sent with "<caller>, <Railway's own CDN hop>", so the
 *   leftmost entry can't be faked, and the rightmost one is shared by everybody.
 * - a number: that many proxies which each append to X-Forwarded-For, so count
 *   from the right.
 * - 0: no proxy, so the header is the caller's own claim and is ignored.
 */
export type ProxyTrust = "railway" | number;

export function proxyTrust(env: NodeJS.ProcessEnv): ProxyTrust {
  if (env.TRUST_PROXY) {
    const hops = Number(env.TRUST_PROXY);
    if (Number.isInteger(hops) && hops >= 0) return hops;
    console.warn("TRUST_PROXY must be a number of proxies (0, 1, ...). Ignoring it.");
  }
  return env.RAILWAY_ENVIRONMENT || env.RAILWAY_PUBLIC_DOMAIN ? "railway" : 0;
}

export function clientAddress(req: IncomingMessage, trust: ProxyTrust): string {
  const socket = req.socket.remoteAddress ?? "?";
  if (trust === 0) return lockoutKey(socket);
  const chain = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((s) => s.trim());
  const forwarded = trust === "railway" ? chain[0] : chain.at(-trust);
  return lockoutKey(forwarded && isIP(forwarded) ? forwarded : socket);
}

/** One IPv6 connection usually owns a whole /64, so those count as one address. */
function lockoutKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}
