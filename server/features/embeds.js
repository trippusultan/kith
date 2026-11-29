// Link previews (FEATURES.md 3.4). Server-side request forgery is the threat: every hop resolves the host,
// refuses non-public addresses, then connects to that exact checked address (no second lookup).
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

const MAX_URLS = 3;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 5000;
const MAX_BYTES = 512 * 1024;
const TTL_OK = 24 * 3600 * 1000;
const TTL_FAIL = 10 * 60 * 1000; // failures are cached briefly so a flaky site is retried sooner than 24 h
const MAX_URL_LEN = 2048;
const MAX_INFLIGHT = 8;
const MAX_QUEUE = 200;
const MAX_CACHE = 10000;
const MAX_INT64 = 9223372036854775807n;

// ---- address policy ----
function blockedV4(a, b, c) {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113);
}

function parseV6(ip) {
  let s = ip;
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (tail) {
    const [x, y, z, w] = tail.slice(1).map(Number);
    s = s.slice(0, tail.index) + ((x << 8) | y).toString(16) + ':' + ((z << 8) | w).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  const bytes = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    bytes.push(n >> 8, n & 255);
  }
  return bytes.length === 16 ? bytes : null;
}

// True when `ip` must not be fetched. Anything unparseable counts as blocked.
export function isBlockedAddress(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) return true;
  const v = isIP(ip);
  if (v === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return blockedV4(a, b, c);
  }
  if (v !== 6) return true;
  const x = parseV6(ip);
  if (!x) return true;
  if (x.slice(0, 10).every((n) => n === 0)) {
    if (x[10] === 0xff && x[11] === 0xff) return blockedV4(x[12], x[13], x[14]); // IPv4-mapped
    return true; // ::, ::1 and the deprecated IPv4-compatible block
  }
  if (x[0] === 0 && x[1] === 0x64 && x[2] === 0xff && x[3] === 0x9b) { // 64:ff9b::/96 NAT64 embeds an IPv4
    return x.slice(4, 12).some((n) => n !== 0) || blockedV4(x[12], x[13], x[14]);
  }
  if ((x[0] & 0xe0) !== 0x20) return true; // only global unicast 2000::/3 is public (drops fc00::/7, fe80::/10, ff00::/8, ...)
  if (x[0] === 0x20 && x[1] === 0x02) return blockedV4(x[2], x[3], x[4]); // 6to4
  if (x[0] === 0x20 && x[1] === 0x01 && x[2] === 0 && x[3] === 0) return true; // Teredo
  if (x[0] === 0x20 && x[1] === 0x01 && x[2] === 0x0d && x[3] === 0xb8) return true; // documentation
  return false;
}

// ---- parsing ----
export function extractUrls(content) {
  const out = [];
  for (const m of String(content ?? '').matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const u = m[0].replace(/[.,;:!?'")\]}>*_~]+$/, '');
    if (u.length > MAX_URL_LEN) continue;
    try { new URL(u); } catch { continue; }
    if (!out.includes(u)) out.push(u);
    if (out.length >= MAX_URLS) break;
  }
  return out;
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) => {
  if (name) return NAMED[name.toLowerCase()] ?? all;
  const cp = dec ? Number(dec) : parseInt(hex, 16);
  try { return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : all; } catch { return all; }
});
const clean = (s, max) => {
  if (typeof s !== 'string') return null;
  const t = [...decode(s).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()].slice(0, max).join('').trim();
  return t || null;
};

// Returns { title, description, site_name } (each string or null) or null when nothing useful was found.
// Linear time: one left-to-right indexOf walk over at most 64 KB; no regex ever scans the unbounded body.
const MAX_PARSE = 64 * 1024;
const MAX_TAG = 2000;
const MAX_TITLE_RAW = 4000;
const ATTR = /(?<![a-zA-Z:_-])([a-zA-Z:_-]+)s*=s*(?:"([^"]*)"|'([^']*)'|([^s"'>]+))/g;
const isWord = (c) => /[A-Za-z0-9_]/.test(c ?? '');
const startsTag = (src, i, name) => src.slice(i + 1, i + 1 + name.length).toLowerCase() === name && !isWord(src[i + 1 + name.length]);

export function parseHtml(html) {
  const src = String(html).slice(0, MAX_PARSE);
  const meta = {};
  let rawTitle = null;
  let noClose = false; // once a </title was not found, none exists further on either
  let pos = 0;
  for (;;) {
    const i = src.indexOf('<', pos);
    if (i < 0) break;
    if (src.startsWith('<!--', i)) { // a comment runs to --> or, unclosed, to the end
      const j = src.indexOf('-->', i + 4);
      if (j < 0) break;
      pos = j + 3;
    } else if (startsTag(src, i, 'meta')) {
      const end = src.indexOf('>', i);
      if (end < 0) break;
      pos = end + 1;
      const attrs = {};
      for (const a of src.slice(i, Math.min(pos, i + MAX_TAG)).matchAll(ATTR)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4];
      const key = String(attrs.property ?? attrs.name ?? '').toLowerCase();
      if (key && typeof attrs.content === 'string' && !(key in meta)) meta[key] = attrs.content;
    } else if (startsTag(src, i, 'title')) {
      const end = src.indexOf('>', i);
      if (end < 0) break;
      pos = end + 1;
      if (rawTitle === null && !noClose) {
        let k = pos;
        for (;;) {
          k = src.indexOf('</', k);
          if (k < 0) { noClose = true; break; }
          if (startsTag(src, k, '/title')) { rawTitle = src.slice(pos, Math.min(k, pos + MAX_TITLE_RAW)); break; }
          k += 2;
        }
      }
    } else pos = i + 1;
  }
  const title = clean(meta['og:title'], 200) ?? clean(rawTitle, 200);
  const description = clean(meta['og:description'], 400) ?? clean(meta.description, 400);
  const site_name = clean(meta['og:site_name'], 100);
  return title || description ? { title, description, site_name } : null;
}

// ---- fetching ----
async function resolveSafe(host, allowPrivate) {
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new Error('no address');
  if (!allowPrivate && addrs.some((a) => isBlockedAddress(a.address))) throw new Error('blocked address');
  return addrs[0];
}

function hop(u, addr, host, signal) {
  return new Promise((resolve, reject) => {
    const tls = u.protocol === 'https:';
    const opts = {
      hostname: host, port: u.port || (tls ? 443 : 80), path: u.pathname + u.search, method: 'GET', agent: false, signal,
      headers: { 'user-agent': 'KithLinkPreview/1.0', accept: 'text/html', 'accept-encoding': 'identity' },
      // the only name resolution: always answers with the address that passed the check
      lookup: (_h, o, cb) => (o && o.all ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family)),
    };
    if (tls && !isIP(host)) opts.servername = host;
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
    const req = (tls ? https : http).request(opts, (res) => {
      const status = res.statusCode;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) { res.resume(); return finish(resolve, { redirect: String(res.headers.location) }); }
      const type = String(res.headers['content-type'] ?? '');
      const enc = String(res.headers['content-encoding'] ?? 'identity').toLowerCase();
      if (status !== 200 || !/^text\/html\s*(;|$)/i.test(type) || (enc !== 'identity' && enc !== '')) { res.resume(); return finish(resolve, { body: null }); }
      const chunks = []; let size = 0;
      res.on('data', (c) => {
        chunks.push(c); size += c.length;
        if (size >= MAX_BYTES) { finish(resolve, { body: Buffer.concat(chunks).subarray(0, MAX_BYTES).toString('utf8') }); res.destroy(); }
      });
      res.on('end', () => finish(resolve, { body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => finish(reject, e));
      res.on('close', () => finish(reject, new Error('closed')));
    });
    req.on('error', (e) => finish(reject, e));
    req.end();
  });
}

async function fetchEmbed(url, allowPrivate) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  timer.unref();
  const expired = new Promise((_, rej) => ac.signal.addEventListener('abort', () => rej(new Error('timeout')), { once: true }));
  expired.catch(() => {});
  try {
    let current = url;
    for (let hops = 0; ; hops++) {
      const u = new URL(current);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (u.username || u.password) return null;
      const tls = u.protocol === 'https:';
      if (u.port && Number(u.port) !== (tls ? 443 : 80) && Number(u.port) < 1024) return null;
      const host = u.hostname.replace(/^\[|\]$/g, '');
      const addr = await Promise.race([resolveSafe(host, allowPrivate), expired]);
      const r = await Promise.race([hop(u, addr, host, ac.signal), expired]);
      if (r.redirect !== undefined) {
        if (hops >= MAX_REDIRECTS) return null;
        current = new URL(r.redirect, u).href;
        continue;
      }
      const parsed = r.body === null ? null : parseHtml(r.body);
      return parsed && { url, title: parsed.title, description: parsed.description, site_name: parsed.site_name };
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

// ---- feature ----
export function setup(api) {
  const { db, hooks, helpers, config } = api;
  const enabled = config.enabled !== false;
  const allowPrivate = config.allowPrivateNetworks === true;
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_embeds (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      embeds TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS embed_cache (url TEXT PRIMARY KEY, embed TEXT, expires_at INTEGER NOT NULL);
  `);
  const q = {
    get: db.prepare('SELECT embeds FROM message_embeds WHERE message_id = ?'),
    put: db.prepare('INSERT INTO message_embeds (message_id, embeds) VALUES (?, ?) ON CONFLICT(message_id) DO UPDATE SET embeds = excluded.embeds'),
    del: db.prepare('DELETE FROM message_embeds WHERE message_id = ?'),
    cacheGet: db.prepare('SELECT embed FROM embed_cache WHERE url = ? AND expires_at > ?'),
    cachePut: db.prepare('INSERT INTO embed_cache (url, embed, expires_at) VALUES (?, ?, ?) ON CONFLICT(url) DO UPDATE SET embed = excluded.embed, expires_at = excluded.expires_at'),
    prune: db.prepare('DELETE FROM embed_cache WHERE expires_at <= ?'),
    // oldest inserted rows (lowest rowid) go first; LIMIT 0 when under the cap
    evict: db.prepare('DELETE FROM embed_cache WHERE rowid IN (SELECT rowid FROM embed_cache ORDER BY rowid LIMIT max(0, (SELECT count(*) FROM embed_cache) - ?))'),
  };
  q.prune.run(Date.now());
  setInterval(() => { try { q.prune.run(Date.now()); } catch { /* database closed */ } }, 3600 * 1000).unref();

  const bigId = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);
  const load = (id) => {
    const b = bigId(id);
    const row = b === null ? null : q.get.get(b);
    try { return row ? JSON.parse(row.embeds) : []; } catch { return []; }
  };
  const inflight = new Map();
  // At most MAX_INFLIGHT outbound fetches run; up to MAX_QUEUE wait. Resolves undefined (not cached) when the queue is full.
  let active = 0;
  const queue = [];
  const limited = (url) => new Promise((resolve) => {
    const go = () => {
      active++;
      fetchEmbed(url, allowPrivate).catch(() => null).then((r) => { active--; resolve(r); const next = queue.shift(); if (next) next(); });
    };
    if (active < MAX_INFLIGHT) go();
    else if (queue.length < MAX_QUEUE) queue.push(go);
    else resolve(undefined);
  });

  const lookup = (url) => {
    const hit = q.cacheGet.get(url, Date.now());
    if (hit) { try { return Promise.resolve(hit.embed ? JSON.parse(hit.embed) : null); } catch { /* refetch */ } }
    if (!inflight.has(url)) {
      const p = limited(url).then((embed) => {
        if (embed === undefined) return null; // dropped: no preview, nothing cached
        try { q.cachePut.run(url, embed ? JSON.stringify(embed) : null, Date.now() + (embed ? TTL_OK : TTL_FAIL)); q.evict.run(MAX_CACHE); } catch { /* database closed */ }
        return embed;
      }).finally(() => inflight.delete(url));
      inflight.set(url, p);
    }
    return inflight.get(url);
  };

  async function preview(messageId, url) {
    const embed = await lookup(url);
    if (!embed) return;
    const msg = api.store.getMessage(messageId);
    if (!msg) return; // deleted meanwhile
    const urls = extractUrls(msg.content);
    if (!urls.includes(url)) return; // edited away meanwhile
    const kept = load(messageId).filter((e) => e.url !== url);
    kept.push({ url: embed.url, title: embed.title, description: embed.description, site_name: embed.site_name });
    kept.sort((a, b) => urls.indexOf(a.url) - urls.indexOf(b.url));
    q.put.run(bigId(messageId), JSON.stringify(kept));
    helpers.dispatchMessageUpdate(messageId);
  }

  function start(message, isEdit) {
    if (!enabled || !message) return;
    const id = bigId(message.id);
    if (id === null) return;
    const urls = extractUrls(message.content);
    if (isEdit) {
      const kept = load(message.id).filter((e) => urls.includes(e.url));
      if (kept.length) q.put.run(id, JSON.stringify(kept)); else q.del.run(id);
    }
    const have = new Set(isEdit ? load(message.id).map((e) => e.url) : []);
    for (const url of urls) if (!have.has(url)) preview(message.id, url).catch(() => {});
  }

  hooks.afterMessageCreate.push(({ message }) => start(message, false));
  hooks.afterMessageUpdate.push(({ message }) => start(message, true));
  hooks.decorateMessages.push((messages) => {
    const byId = new Map();
    for (const m of messages) { m.embeds = []; if (bigId(m.id) !== null) byId.set(String(m.id), m); }
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const rows = db.prepare(`SELECT CAST(message_id AS TEXT) AS id, embeds FROM message_embeds WHERE message_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk.map(BigInt));
      for (const r of rows) { try { byId.get(r.id).embeds = JSON.parse(r.embeds); } catch { /* keep [] */ } }
    }
  });
}
