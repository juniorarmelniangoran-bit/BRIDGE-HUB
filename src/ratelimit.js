import net from 'node:net';

const MAX_BUCKETS = 50_000;

/** Reads a number setting. A typo stops the server: silently falling back could mean running without protection. */
export function numberSetting(name, fallback, { min = 0 } = {}) {
  const raw = String(process.env[name] ?? '').trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) throw new Error(`${name} must be a number of at least ${min}.`);
  return value;
}

/** Requests allowed per window, per client and per endpoint. 0 turns a limit off. */
export function rateLimitSettings() {
  return {
    windowMs: numberSetting('SIBIDI_RATE_LIMIT_WINDOW_SECONDS', 60, { min: 1 }) * 1000,
    limits: {
      mcp: numberSetting('SIBIDI_RATE_LIMIT_MCP', 600),
      trust: numberSetting('SIBIDI_RATE_LIMIT_TRUST', 120),
      verify: numberSetting('SIBIDI_RATE_LIMIT_VERIFY', 120),
      ws: numberSetting('SIBIDI_RATE_LIMIT_WS', 30)
    }
  };
}

/**
 * Sliding-window counter: the previous window counts in proportion to how much of it is still in view.
 * A bucket is three numbers whatever the traffic, unlike a log of timestamps.
 */
export class RateLimiter {
  constructor({ limits, windowMs = 60_000, maxBuckets = MAX_BUCKETS, now = () => performance.now() }) {
    this.limits = limits;
    this.windowMs = windowMs;
    this.maxBuckets = maxBuckets;
    this.now = now;
    this.buckets = new Map();
    this._sweepTimer = setInterval(() => this.sweep(), windowMs);
    if (this._sweepTimer.unref) this._sweepTimer.unref();
  }

  /**
   * Counts one request against every given client, or against none if any of them is over its limit.
   * Returns 0 when allowed, otherwise the number of seconds to wait. Refused requests are not counted,
   * so a client that keeps retrying still recovers.
   */
  hit(rule, clients, cost = 1) {
    const limit = this.limits[rule];
    if (!limit) return 0;
    // A batch larger than the limit itself could never pass: it needs a completely free window instead.
    const charge = Math.min(cost, limit);
    const buckets = clients.map((client) => this._bucket(`${rule}|${client}`));
    const waitMs = Math.max(...buckets.map((bucket) => this._waitMs(bucket, limit, charge)));
    if (waitMs > 0) return Math.ceil(waitMs / 1000);
    for (const bucket of buckets) bucket.current += charge;
    return 0;
  }

  _bucket(key) {
    const now = this.now();
    const old = this.buckets.get(key);
    const age = old ? now - old.start : Infinity;
    if (age < this.windowMs) return old;
    const adjacent = age < 2 * this.windowMs;
    const bucket = {
      start: adjacent ? old.start + this.windowMs : now,
      previous: adjacent ? old.current : 0,
      current: 0
    };
    // Re-inserting keeps idle buckets at the front of the map, which is where a full map makes room.
    this.buckets.delete(key);
    if (this.buckets.size >= this.maxBuckets) this.buckets.delete(this.buckets.keys().next().value);
    this.buckets.set(key, bucket);
    return bucket;
  }

  _waitMs({ start, previous, current }, limit, charge) {
    const elapsed = this.now() - start;
    const room = limit - charge;
    if (previous * (1 - elapsed / this.windowMs) + current <= room) return 0;
    // Either enough of the previous window slides out of view before this one ends...
    if (current <= room) return this.windowMs * (1 - (room - current) / previous) - elapsed;
    // ...or this window has to become the previous one and slide out in turn.
    return this.windowMs * (2 - room / current) - elapsed;
  }

  sweep() {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.start >= 2 * this.windowMs) this.buckets.delete(key);
    }
  }

  close() {
    clearInterval(this._sweepTimer);
    this.buckets.clear();
  }
}

const PRIVATE_NETWORKS = new net.BlockList();
for (const [address, prefix] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
  ['100.64.0.0', 10]
]) {
  PRIVATE_NETWORKS.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) {
  PRIVATE_NETWORKS.addSubnet(address, prefix, 'ipv6');
}

function cleanAddress(raw) {
  return String(raw || '')
    .trim()
    .replace(/%.*$/, '')
    .replace(/^::ffff:(?=\d+\.)/i, '');
}

/** One IPv6 customer usually gets a whole /64, so counting single addresses would limit nobody. */
function clientGroup(address) {
  if (!net.isIPv6(address)) return address;
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * The address a request is counted under. X-Forwarded-For is easy to forge, so only the entries written by our
 * own proxies count, read from the right. By default that is one proxy when the connection comes from a private
 * address (Caddy on the same host or Docker network), and none when it comes straight from the internet.
 */
export function clientAddress(req, trustedProxies = null) {
  const peer = cleanAddress(req.socket.remoteAddress);
  const isPrivate = net.isIP(peer) !== 0 && PRIVATE_NETWORKS.check(peer, net.isIPv6(peer) ? 'ipv6' : 'ipv4');
  const hops = trustedProxies ?? (isPrivate ? 1 : 0);
  if (hops > 0) {
    const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(cleanAddress).filter(Boolean);
    const forwarded = chain.at(-hops) ?? chain[0];
    if (net.isIP(forwarded ?? '')) return clientGroup(forwarded);
  }
  return clientGroup(peer) || 'unknown';
}
