// Incoming webhooks (FEATURES.md 3.16.8 and 3.16.13). A webhook posts into one channel as its creator;
// messages are decorated with `webhook` and a webhook-shaped `author`.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const MAX_PER_CHANNEL = 15;
const WINDOW_MS = 2000;
const MAX_PER_WINDOW = 5;
const sha256 = (s) => createHash('sha256').update(String(s)).digest();
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_INT64 = (1n << 63n) - 1n;
const msgKey = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);
const sameHash = (stored, hex) => {
  if (typeof stored !== 'string' || !HEX64.test(stored)) return false;
  return timingSafeEqual(Buffer.from(stored, 'hex'), sha256(hex));
};

/** Sliding-window limiter: `take(key, now)` → 0 when allowed (and recorded), else the wait in ms. */
export function createWindow(max = MAX_PER_WINDOW, windowMs = WINDOW_MS) {
  const hits = new Map();
  return {
    take(key, now = Date.now()) {
      const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (list.length >= max) { hits.set(key, list); return list[0] + windowMs - now; }
      list.push(now);
      hits.set(key, list);
      return 0;
    },
    forget: (key) => hits.delete(key),
    prune(now = Date.now()) { for (const [k, list] of hits) if (!list.some((t) => now - t < windowMs)) hits.delete(k); },
    size: () => hits.size,
  };
}

export function setup({ db, store, bus, hooks, helpers, HttpError, newId }) {
  db.exec(`CREATE TABLE IF NOT EXISTS webhooks (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS webhooks_channel ON webhooks(channel_id)');
  db.exec('CREATE INDEX IF NOT EXISTS webhooks_guild ON webhooks(guild_id)');
  // No foreign key on webhook_id: a deleted webhook leaves its old messages marked (they keep the override name).
  db.exec(`CREATE TABLE IF NOT EXISTS webhook_messages (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    webhook_id TEXT NOT NULL,
    username TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS webhook_messages_hook ON webhook_messages(webhook_id)');

  const q = {
    get: db.prepare('SELECT * FROM webhooks WHERE id = ?'),
    byChannel: db.prepare('SELECT * FROM webhooks WHERE channel_id = ? ORDER BY id'),
    byGuild: db.prepare('SELECT * FROM webhooks WHERE guild_id = ? ORDER BY id'),
    count: db.prepare('SELECT COUNT(*) AS n FROM webhooks WHERE channel_id = ?'),
    ins: db.prepare('INSERT INTO webhooks (id, guild_id, channel_id, name, token_hash, creator_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    upd: db.prepare('UPDATE webhooks SET name = ?, channel_id = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM webhooks WHERE id = ?'),
    mark: db.prepare('INSERT OR REPLACE INTO webhook_messages (message_id, webhook_id, username) VALUES (?, ?, ?)'),
  };
  const notFound = () => new HttpError(404, 'not_found', 'Not found.');
  const invalidChannel = () => new HttpError(400, 'invalid_channel', 'Webhooks need a text or announcement channel.');
  const postable = (channel) => channel.type === 'text' || channel.type === 'announcement';
  const creatorOf = (id) => store.getUser(id) ?? { id, username: 'Unknown user' };
  const shape = (r) => ({ id: r.id, guild_id: r.guild_id, channel_id: r.channel_id, name: r.name, creator: creatorOf(r.creator_id), created_at: r.created_at });

  // ---- decoration ----
  hooks.decorateMessages.push((messages) => {
    const keys = [...new Set(messages.map((m) => msgKey(m.id)).filter((k) => k !== null))];
    const marks = new Map();
    if (keys.length) {
      const rows = db.prepare(`SELECT CAST(wm.message_id AS TEXT) AS mid, wm.webhook_id, wm.username, w.name
        FROM webhook_messages wm LEFT JOIN webhooks w ON w.id = wm.webhook_id
        WHERE wm.message_id IN (${keys.map(() => '?').join(',')})`).all(...keys);
      for (const r of rows) marks.set(r.mid, r);
    }
    for (const m of messages) {
      const r = marks.get(String(m.id));
      if (!r) { m.webhook = null; continue; }
      const name = r.name ?? r.username ?? 'Webhook';
      m.webhook = { id: r.webhook_id, name };
      m.author = { id: r.webhook_id, username: r.username ?? name, bot: true, webhook: true };
    }
  });

  // The webhook_messages row must exist before postMessage decorates and dispatches, so it is written in
  // afterMessageCreate; postMessage is synchronous, so `pending` can only belong to the message being posted.
  let pending = null;
  hooks.afterMessageCreate.push(({ message }) => {
    const p = pending;
    if (!p || message.channel_id !== p.channelId || message.author.id !== p.userId || message.content !== p.content) return;
    pending = null;
    const key = msgKey(message.id);
    if (key !== null) q.mark.run(key, p.webhookId, p.username);
  });

  // ---- execute rate limit ----
  const limiter = createWindow();
  const timer = setInterval(() => limiter.prune(), 30_000);
  timer.unref();
  bus?.once?.('close', () => clearInterval(timer));

  // ---- helpers ----
  const rowFor = (user, id) => {
    const row = q.get.get(String(id));
    if (!row) throw notFound();
    const guild = helpers.guildFor(user, row.guild_id);
    const channel = store.getChannel(row.channel_id);
    if (!channel || !helpers.canView(user.id, channel)) throw notFound();
    helpers.requirePerm(user.id, guild, 'manage_webhooks');
    return row;
  };
  const checkName = (v) => {
    const name = helpers.text(v, 80);
    if (name === null) throw new HttpError(400, 'invalid_name', 'Name must be 1 to 80 characters.');
    return name;
  };
  const room = (channelId) => {
    if (q.count.get(channelId).n >= MAX_PER_CHANNEL) throw new HttpError(400, 'limit_reached', `A channel can have at most ${MAX_PER_CHANNEL} webhooks.`);
  };

  // ---- management routes ----
  hooks.routes.push(
    {
      method: 'POST', pattern: '/api/channels/:id/webhooks', opts: {},
      handler: ({ user, params, body }) => {
        const { channel, guild } = helpers.channelFor(user, params.id);
        if (!guild) throw invalidChannel();
        helpers.requirePerm(user.id, guild, 'manage_webhooks');
        const name = checkName(body.name);
        if (!postable(channel)) throw invalidChannel();
        room(channel.id);
        const id = newId();
        const token = randomBytes(32).toString('hex');
        q.ins.run(id, guild.id, channel.id, name, sha256(token).toString('hex'), user.id, new Date().toISOString());
        return [201, { ...shape(q.get.get(id)), token, url: `/api/webhooks/${id}/${token}` }];
      },
    },
    {
      method: 'GET', pattern: '/api/channels/:id/webhooks', opts: {},
      handler: ({ user, params }) => {
        const { channel, guild } = helpers.channelFor(user, params.id);
        if (!guild) throw notFound();
        helpers.requirePerm(user.id, guild, 'manage_webhooks');
        return [200, q.byChannel.all(channel.id).map(shape)];
      },
    },
    {
      method: 'GET', pattern: '/api/guilds/:id/webhooks', opts: {},
      handler: ({ user, params }) => {
        const guild = helpers.guildFor(user, params.id);
        helpers.requirePerm(user.id, guild, 'manage_webhooks');
        const visible = new Set(helpers.listChannelsFor(guild.id, user.id).map((c) => c.id));
        return [200, q.byGuild.all(guild.id).filter((r) => visible.has(r.channel_id)).map(shape)];
      },
    },
    {
      method: 'PATCH', pattern: '/api/webhooks/:id', opts: {},
      handler: ({ user, params, body }) => {
        const row = rowFor(user, params.id);
        const name = body.name === undefined ? row.name : checkName(body.name);
        let channelId = row.channel_id;
        if (body.channel_id !== undefined) {
          const target = typeof body.channel_id === 'string' ? store.getChannel(body.channel_id) : null;
          if (!target || target.guild_id !== row.guild_id || !helpers.canView(user.id, target)) throw notFound();
          if (!postable(target)) throw invalidChannel();
          if (target.id !== row.channel_id) room(target.id);
          channelId = target.id;
        }
        q.upd.run(name, channelId, row.id);
        return [200, shape(q.get.get(row.id))];
      },
    },
    {
      method: 'DELETE', pattern: '/api/webhooks/:id', opts: { noBody: true },
      handler: ({ user, params }) => {
        const row = rowFor(user, params.id);
        q.del.run(row.id);
        limiter.forget(row.id);
        return [204];
      },
    },
    // ---- execute (public; the token is the credential) ----
    {
      method: 'POST', pattern: '/api/webhooks/:id/:token', opts: { public: true },
      handler: ({ params, body }) => {
        const row = q.get.get(params.id);
        // Hash and compare even when the id is unknown, so the work done does not reveal which ids exist.
        const ok = sameHash(row ? row.token_hash : '0'.repeat(64), params.token) && !!row;
        if (!ok) throw notFound();
        const wait = limiter.take(row.id);
        if (wait > 0) {
          const secs = Math.max(1, Math.ceil(wait / 1000));
          throw new HttpError(429, 'rate_limited', `Slow down. Try again in ${secs} second${secs === 1 ? '' : 's'}.`, { 'retry-after': String(secs) });
        }
        const content = helpers.text(body.content, 2000);
        const username = body.username === undefined || body.username === null ? null : helpers.text(body.username, 80);
        if (content === null || (body.username != null && username === null)) {
          throw new HttpError(400, 'invalid_content', 'Content must be 1 to 2000 characters and username 1 to 80.');
        }
        const channel = store.getChannel(row.channel_id);
        const guild = store.getGuild(row.guild_id);
        const creator = store.getUser(row.creator_id);
        if (!channel || !guild || !creator) throw notFound();
        pending = { channelId: channel.id, userId: creator.id, content, webhookId: row.id, username };
        try {
          return [200, helpers.postMessage({ channel, guild, user: creator, body: { content }, content, validate: false })];
        } finally { pending = null; }
      },
    },
  );
}
