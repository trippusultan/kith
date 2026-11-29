import { randomUUID } from 'node:crypto';
import { HttpError, eachHook, mergeHooks, errorBody, tokenHash } from './rest.js';

const BODY_CAP = 64 * 1024;
const STATUSES = new Set(['online', 'idle', 'dnd']);
const MAX_BUFFERED = 1024 * 1024; // unsent bytes per stream before it is destroyed
const MAX_STREAMS = 5; // open streams per user
const OPS_BURST = 30, OPS_WINDOW_MS = 10000; // per-user ops bucket

function sendJson(res, status, error, message) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify({ error, message });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function bearer(req) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization || '');
  return m ? m[1] : '';
}

// Realtime gateway over server-sent events. `heartbeat` (ms) is overridable for tests only.
// `hooks` (the registry from rest.js) is optional: without it the gateway behaves exactly as in revision 2.
// `canView(userId, channel)` (optional) hides private guild channels: READY lists and channel-scoped guild dispatches skip users who cannot see them.
export function createGateway({ store, auth, bus, hooks = {}, heartbeat = 25000, canView = () => true }) {
  const conns = new Set();
  const byUser = new Map(); // userId -> Set<conn>
  const statuses = new Map(); // userId -> 'online' | 'idle' | 'dnd' (only while connected)
  let closed = false;

  const userFor = (token) => {
    if (!token) return null;
    try { return auth.userFromToken(token) || null; } catch { return null; }
  };

  function writeRaw(conn, text) {
    const res = conn.res;
    if (res.destroyed || res.writableEnded) return false;
    try { res.write(text); } catch { return false; }
    if (res.writableLength > MAX_BUFFERED) { res.destroy(); return false; } // slow reader: drop it, 'close' runs drop()
    return true;
  }

  function frame(conn, op, d, t) {
    const s = ++conn.seq;
    const f = t === undefined ? { op, d, s } : { op, d, s, t };
    writeRaw(conn, `id: ${s}\ndata: ${JSON.stringify(f)}\n\n`);
  }

  const presence = (user_id) => ({ user_id, status: statuses.get(user_id) || 'offline' });
  // `skip` (a user id) leaves that user's own streams out: their READY already carries their presence.
  const announce = (guildIds, user_id, status, skip) => {
    for (const guild_id of guildIds) bus.emit('dispatch', { t: 'PRESENCE_UPDATE', d: { user_id, status }, guild_id, skip_user: skip });
  };

  function onDispatch(p) {
    if (!p || typeof p.t !== 'string') return;
    const targets = new Set();
    if (p.guild_id !== undefined) {
      // A guild dispatch about one channel (target channel_id, d.channel_id, or a CHANNEL_/THREAD_ event's d.id) goes only to members who can see it.
      const cid = p.channel_id ?? p.d?.channel_id ?? (/^(CHANNEL|THREAD)_/.test(p.t) ? p.d?.id : undefined);
      let channel = null;
      if (cid !== undefined && cid !== null) { try { channel = store.getChannel(cid); } catch { channel = null; } }
      const ok = new Map(); // membership is checked once per user, at send time
      for (const c of conns) {
        const id = c.user.id;
        if (id === p.skip_user) continue;
        if (!ok.has(id)) {
          let m = false;
          try { m = !!store.isMember(p.guild_id, id) && (!channel || canView(id, channel)); } catch { /* treat as non-member */ }
          ok.set(id, m);
        }
        if (ok.get(id)) targets.add(c);
      }
    } else if (Array.isArray(p.user_ids)) {
      for (const id of new Set(p.user_ids)) for (const c of byUser.get(id) || []) targets.add(c);
    }
    for (const c of targets) frame(c, 0, p.d, p.t);

    if (p.t === 'GUILD_MEMBER_ADD') {
      const id = p.d?.member?.user?.id;
      const gid = p.d?.guild_id ?? p.guild_id;
      if (id !== undefined && gid !== undefined && byUser.has(id)) announce([gid], id, statuses.get(id) || 'online');
    } else if (p.t === 'GUILD_CREATE' && p.d?.guild?.id !== undefined && Array.isArray(p.user_ids)) {
      let members = [];
      try { members = store.listMembers(p.d.guild.id); } catch { /* nothing to announce */ }
      const online = members.map((m) => m.user.id).filter((id) => byUser.has(id));
      for (const uid of new Set(p.user_ids)) {
        for (const c of byUser.get(uid) || []) for (const id of online) frame(c, 0, presence(id), 'PRESENCE_UPDATE');
      }
    }
  }

  const listener = (p) => { try { onDispatch(p); } catch { /* never throw into the bus */ } };
  bus.on('dispatch', listener);
  // Logout ends every stream opened with that token.
  const onLogout = (p) => {
    for (const c of [...conns]) if (c.tokenHash === p?.token_hash) { try { c.res.end(); } catch { /* gone */ } drop(c); }
  };
  bus.on('logout', onLogout);
  const buckets = new Map(); // userId -> { n, t } token bucket for /gateway/ops
  const take = (id) => {
    const now = Date.now();
    const b = buckets.get(id) || { n: OPS_BURST, t: now };
    b.n = Math.min(OPS_BURST, b.n + (now - b.t) * OPS_BURST / OPS_WINDOW_MS);
    b.t = now;
    buckets.set(id, b);
    if (buckets.size > 5000) for (const [k, v] of buckets) if (now - v.t > OPS_WINDOW_MS) buckets.delete(k);
    if (b.n >= 1) { b.n -= 1; return 0; }
    return Math.ceil((1 - b.n) * OPS_WINDOW_MS / OPS_BURST / 1000);
  };

  const timer = setInterval(() => { for (const c of conns) writeRaw(c, ': keepalive\n\n'); }, heartbeat);
  timer.unref();

  function connect(req, res, user, token) {
    let guilds;
    let extra;
    try {
      guilds = store.listGuildsForUser(user.id).map((g) => ({
        ...mergeHooks(hooks.guildExtras, g), ...g, channels: store.listChannels(g.id).filter((c) => canView(user.id, c)), members: store.listMembers(g.id),
      }));
      extra = mergeHooks(hooks.ready, user);
    } catch {
      sendJson(res, 500, 'internal', 'Internal error');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();
    res.on('error', () => {});

    const conn = { res, user, seq: 0, tokenHash: tokenHash(token) };
    let set = byUser.get(user.id);
    while (set && set.size >= MAX_STREAMS) { const old = set.values().next().value; try { old.res.end(); } catch { /* gone */ } drop(old); }
    conns.add(conn);
    const first = !set;
    if (first) { set = new Set(); byUser.set(user.id, set); statuses.set(user.id, 'online'); }
    set.add(conn);
    res.on('close', () => drop(conn));

    frame(conn, 10, { heartbeat_interval: heartbeat });
    const seen = new Set();
    const presences = [];
    for (const g of guilds) for (const m of g.members) {
      const id = m.user.id;
      if (!seen.has(id) && byUser.has(id)) { seen.add(id); presences.push(presence(id)); }
    }
    frame(conn, 0, { ...extra, session_id: randomUUID(), user, guilds, presences }, 'READY');
    if (first) announce(guilds.map((g) => g.id), user.id, 'online', user.id);
  }

  function drop(conn) {
    if (!conns.delete(conn)) return;
    const set = byUser.get(conn.user.id);
    set?.delete(conn);
    if (closed || !set || set.size) return;
    byUser.delete(conn.user.id);
    statuses.delete(conn.user.id);
    // skipped while closing, because the store may already be gone.
    eachHook(hooks.onDisconnect ?? [], (fn) => fn(conn.user.id));
    let ids = [];
    try { ids = store.listGuildsForUser(conn.user.id).map((g) => g.id); } catch { /* store gone: nobody to tell */ }
    announce(ids, conn.user.id, 'offline');
  }

  async function ops(req, res) {
    const user = userFor(bearer(req));
    if (!user) { sendJson(res, 401, 'unauthorized', 'Missing or invalid token'); return; }
    const wait = take(user.id);
    if (wait) {
      req.resume();
      const e = new HttpError(429, 'rate_limited', 'Too many requests', { 'retry-after': String(wait) });
      const json = JSON.stringify(errorBody(e));
      res.writeHead(429, { ...e.headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json) });
      res.end(json);
      return;
    }
    const chunks = [];
    let size = 0;
    let over = false;
    for await (const chunk of req) {
      if (over) continue;
      size += chunk.length;
      if (size > BODY_CAP) {
        over = true;
        chunks.length = 0;
        res.setHeader('connection', 'close');
        sendJson(res, 413, 'payload_too_large', 'Request body exceeds 64 KB');
        res.on('finish', () => req.destroy());
        continue;
      }
      chunks.push(chunk);
    }
    if (over) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = undefined; }
    if (body === null || typeof body !== 'object') { sendJson(res, 400, 'invalid_json', 'Body must be a JSON object'); return; }
    if (body.op !== 3) {
      const fn = Number.isInteger(body.op) && hooks.ops && Object.hasOwn(hooks.ops, body.op) ? hooks.ops[body.op] : null;
      if (typeof fn !== 'function') { sendJson(res, 400, 'unknown_op', 'Unknown op'); return; }
      try {
        await fn({ user, d: body.d !== null && typeof body.d === 'object' ? body.d : {} });
      } catch (err) {
        if (!(err instanceof HttpError)) { console.error('parley op error:', err && err.message); sendJson(res, 500, 'internal', 'Internal error'); return; }
        if (res.headersSent || res.writableEnded) return;
        const json = JSON.stringify(errorBody(err));
        res.writeHead(err.status, { ...err.headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json) });
        res.end(json);
        return;
      }
      if (!res.headersSent) res.writeHead(204).end();
      return;
    }
    const status = body.d?.status;
    if (!STATUSES.has(status)) { sendJson(res, 400, 'invalid_status', 'status must be online, idle or dnd'); return; }
    if (byUser.has(user.id)) {
      statuses.set(user.id, status);
      let ids = [];
      try { ids = store.listGuildsForUser(user.id).map((g) => g.id); } catch { /* none */ }
      announce(ids, user.id, status);
    }
    res.writeHead(204).end();
  }

  function handle(req, res) {
    let path;
    try { path = new URL(req.url, 'http://x').pathname; } catch { return false; }
    const isStream = path === '/gateway';
    if (!isStream && path !== '/gateway/ops') return false;
    const method = isStream ? 'GET' : 'POST';
    if (req.method !== method) {
      res.setHeader('allow', method);
      sendJson(res, 405, 'method_not_allowed', `Use ${method}`);
    } else if (closed) {
      sendJson(res, 503, 'unavailable', 'Gateway closed');
    } else if (isStream) {
      const token = new URL(req.url, 'http://x').searchParams.get('token');
      const user = userFor(token);
      if (user) connect(req, res, user, token);
      else sendJson(res, 401, 'unauthorized', 'Missing or invalid token');
    } else {
      ops(req, res).catch(() => sendJson(res, 500, 'internal', 'Internal error'));
    }
    return true;
  }

  return {
    handle,
    connectionCount: (userId) => byUser.get(userId)?.size ?? 0,
    close() {
      if (closed) return;
      closed = true;
      bus.off('dispatch', listener);
      bus.off('logout', onLogout);
      clearInterval(timer);
      for (const c of [...conns]) { conns.delete(c); try { c.res.end(); } catch { /* already gone */ } }
      byUser.clear();
      statuses.clear();
    },
  };
}
