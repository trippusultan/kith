// In-memory token buckets, checked in beforeRoute (FEATURES.md 3.6 and 3.12).
const DEFAULTS = { messages: [5, 5], login: [10, 60], register: [10, 60], uploads: [10, 60], default: [120, 60] };

const pair = (v, d) => (Array.isArray(v) && v.length === 2 && v[0] > 0 && v[1] > 0 && Number.isFinite(v[0]) && Number.isFinite(v[1]) ? [v[0], v[1]] : d);

// Which specific bucket a route uses: [name, key owner] or null.
function specific(method, pattern) {
  if (method !== 'POST') return null;
  if (pattern === '/api/channels/:id/messages' || pattern === '/api/users/@me/scheduled/:id/send') return ['messages', 'user'];
  if (pattern === '/api/channels/:id/attachments' || pattern === '/api/channels/:id/attachments/chunked') return ['uploads', 'user'];
  if (pattern === '/api/auth/login') return ['login', 'ip'];
  if (pattern === '/api/auth/register') return ['register', 'ip'];
  return null;
}

export function createLimiter(limits, now = () => Date.now()) {
  const buckets = new Map(); // key -> { tokens, at, cap, rate }
  const refill = (key, [cap, secs]) => {
    const t = now();
    let b = buckets.get(key);
    if (!b) { b = { tokens: cap, at: t, cap, rate: cap / secs }; buckets.set(key, b); }
    else { b.tokens = Math.min(b.cap, b.tokens + ((t - b.at) / 1000) * b.rate); b.at = t; }
    return b;
  };
  return {
    // Returns 0 when allowed (and consumes from every bucket), else seconds to wait.
    take(entries) { // entries: [[key, [count, seconds]], ...]
      const bs = entries.map(([k, lim]) => refill(k, lim));
      let wait = 0;
      for (const b of bs) if (b.tokens < 1) wait = Math.max(wait, (1 - b.tokens) / b.rate);
      if (wait === 0) for (const b of bs) b.tokens -= 1;
      return wait;
    },
    // A bucket idle long enough to be full again is the same as no bucket.
    prune() {
      const t = now();
      for (const [k, b] of buckets) if (b.tokens + ((t - b.at) / 1000) * b.rate >= b.cap) buckets.delete(k);
    },
    size: () => buckets.size,
  };
}

export function setup(api) {
  const cfg = api.config || {};
  if (cfg.enabled === false) return;
  const given = cfg.limits && typeof cfg.limits === 'object' ? cfg.limits : {};
  const limits = Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, pair(given[k], DEFAULTS[k])]));
  const limiter = createLimiter(limits);
  api.hooks.beforeRoute.push(({ user, route, ip }) => {
    // Public GETs (attachment downloads) are not charged: a channel of images would otherwise exhaust the per-IP default
    // bucket shared with login and register. Public routes have no user.
    if (route.method === 'GET' && !user) return;
    const entries = [];
    const spec = specific(route.method, route.pattern);
    const owner = (kind) => (kind === 'user' && user ? 'u:' + user.id : 'ip:' + ip);
    if (spec) entries.push([spec[0] + ':' + owner(spec[1]), limits[spec[0]]]);
    entries.push(['default:' + owner('user'), limits.default]);
    const wait = limiter.take(entries);
    if (wait > 0) {
      const secs = Math.max(1, Math.ceil(wait));
      throw new api.HttpError(429, 'rate_limited', `Slow down. Try again in ${secs} second${secs === 1 ? '' : 's'}.`, { 'retry-after': String(secs) });
    }
  });
  // sweep every 30 s; a bucket is dropped once it would be full again, so the map holds only recently active keys.
  const timer = setInterval(() => limiter.prune(), 30_000);
  timer.unref();
  api.bus?.once?.('close', () => clearInterval(timer));
}
