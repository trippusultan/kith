// Bans and timeouts (FEATURES.md 3.15.5). Audit entries go out as bus 'audit' events (see audit.js).
const MAX_WINDOW = 604800; // delete_message_seconds, 7 days
const MAX_TIMEOUT = 2419200; // 28 days

export function setup({ db, store, bus, hooks, helpers, HttpError }) {
  const { dispatch, guildFor, requirePerm } = helpers;

  db.exec(`
CREATE TABLE IF NOT EXISTS bans (
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL DEFAULT '',
  moderator_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS timeouts (
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  until TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);`);

  const q = {
    ban: db.prepare('SELECT * FROM bans WHERE guild_id = ? AND user_id = ?'),
    bans: db.prepare('SELECT * FROM bans WHERE guild_id = ? ORDER BY created_at DESC, rowid DESC'),
    putBan: db.prepare('INSERT OR REPLACE INTO bans (guild_id, user_id, reason, moderator_id, created_at) VALUES (?, ?, ?, ?, ?)'),
    delBan: db.prepare('DELETE FROM bans WHERE guild_id = ? AND user_id = ?'),
    timeout: db.prepare('SELECT until FROM timeouts WHERE guild_id = ? AND user_id = ?'),
    putTimeout: db.prepare('INSERT OR REPLACE INTO timeouts (guild_id, user_id, until) VALUES (?, ?, ?)'),
    delTimeout: db.prepare('DELETE FROM timeouts WHERE guild_id = ? AND user_id = ?'),
    allTimeouts: db.prepare('SELECT t.user_id, t.until FROM timeouts t JOIN members m ON m.guild_id = t.guild_id AND m.user_id = t.user_id WHERE t.guild_id = ?'),
    recent: db.prepare('SELECT CAST(id AS TEXT) AS id, channel_id FROM messages WHERE guild_id = ? AND author_id = ? AND created_at >= ?'),
    hasTable: db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?"),
  };

  const bad = (error, message) => new HttpError(400, error, message);
  const audit = (guild_id, actor_id, action, target_id, details) => bus.emit('audit', { guild_id, actor_id, action, target_id, details });

  // ---- timeouts ----
  // Seconds left on a member's timeout in a guild, 0 when none (an expired row is dropped on sight).
  const remaining = (guildId, userId) => {
    const row = q.timeout.get(guildId, userId);
    if (!row) return 0;
    const ms = Date.parse(row.until) - Date.now();
    if (!(ms > 0)) { q.delTimeout.run(guildId, userId); return 0; }
    return Math.ceil(ms / 1000);
  };
  const assertNotTimedOut = (guildId, userId) => {
    if (!guildId || !userId) return;
    const wait = remaining(guildId, userId);
    if (wait > 0 && store.isMember(guildId, userId)) throw new HttpError(403, 'timed_out', 'You are timed out in this server.', { 'retry-after': String(wait) });
  };

  hooks.validateMessage.push(({ user, guild }) => { if (guild) assertNotTimedOut(guild.id, user.id); });

  // Reacting and starting threads are routes of other features, so they are matched by pattern. The channel id is the fourth path segment.
  const BLOCKED = [['PUT', '/api/channels/:cid/messages/:mid/reactions/:emoji'], ['POST', '/api/channels/:cid/messages/:mid/threads'], ['POST', '/api/channels/:cid/threads']];
  hooks.beforeRoute.push(({ req, user, route }) => {
    if (!user || !BLOCKED.some(([m, p]) => m === route.method && p === route.pattern)) return;
    let channelId;
    try { channelId = decodeURIComponent(new URL(req.url, 'http://parley.local').pathname.split('/')[3]); } catch { return; }
    const channel = store.getChannel(channelId);
    if (channel && channel.guild_id) assertNotTimedOut(channel.guild_id, user.id);
  });

  hooks.guildExtras.push((guild) => {
    const timeouts = {};
    const now = Date.now();
    for (const { user_id, until } of q.allTimeouts.all(guild.id)) if (Date.parse(until) > now) timeouts[user_id] = until;
    return { timeouts };
  });

  // ---- bans: joining ----
  hooks.beforeRoute.push(({ user, route, req }) => {
    if (!user || route.method !== 'POST' || route.pattern !== '/api/invites/:code') return;
    let code;
    try { code = decodeURIComponent(new URL(req.url, 'http://parley.local').pathname.split('/')[3]); } catch { return; }
    const invite = store.getInvite(code);
    if (invite && q.ban.get(invite.guild_id, user.id)) throw new HttpError(403, 'banned', 'You are banned from this server.');
  });

  // Same effect as a kick: the member row and role assignments go, the guild hears about it, the user is told to drop the guild.
  const removeMember = (guild, userId) => {
    const member = store.getUser(userId);
    store.removeMember(guild.id, userId);
    if (q.hasTable.get('member_roles')) db.prepare('DELETE FROM member_roles WHERE guild_id = ? AND user_id = ?').run(guild.id, userId);
    dispatch('GUILD_MEMBER_REMOVE', { guild_id: guild.id, user: member }, { guild_id: guild.id });
    dispatch('GUILD_DELETE', { id: guild.id }, { user_ids: [userId] });
  };

  // ---- bans: routes ----
  const route = (method, pattern, handler) => hooks.routes.push({ method, pattern, opts: method === 'DELETE' ? { noBody: true } : {}, handler });

  route('PUT', '/api/guilds/:id/bans/:userId', ({ user, params, body }) => {
    const guild = guildFor(user, params.id);
    requirePerm(user.id, guild, 'ban_members');
    const target = params.userId;
    if (target === guild.owner_id || target === user.id) throw bad('invalid_target', 'That member cannot be banned.');
    const reason = body.reason === undefined || body.reason === null ? '' : body.reason;
    if (typeof reason !== 'string' || reason.trim().length > 200) throw bad('invalid_ban', 'Reason must be at most 200 characters.');
    const window = body.delete_message_seconds === undefined || body.delete_message_seconds === null ? 0 : body.delete_message_seconds;
    if (!Number.isInteger(window) || window < 0 || window > MAX_WINDOW) throw bad('invalid_ban', `delete_message_seconds must be a whole number from 0 to ${MAX_WINDOW}.`);
    const victim = store.getUser(target);
    if (!victim) throw new HttpError(404, 'not_found', 'Not found.');

    q.putBan.run(guild.id, target, reason.trim(), user.id, new Date().toISOString());
    q.delTimeout.run(guild.id, target);
    if (window > 0) {
      // one MESSAGE_DELETE per message; a bulk event would be kinder to huge cleanups
      for (const m of q.recent.all(guild.id, target, new Date(Date.now() - window * 1000).toISOString())) {
        if (store.deleteMessage(m.id)) dispatch('MESSAGE_DELETE', { id: m.id, channel_id: m.channel_id, guild_id: guild.id }, { guild_id: guild.id });
      }
    }
    if (store.isMember(guild.id, target)) removeMember(guild, target);
    audit(guild.id, user.id, 'member_ban', target, { username: victim.username, reason: reason.trim(), delete_message_seconds: window });
    return [204];
  });

  route('DELETE', '/api/guilds/:id/bans/:userId', ({ user, params }) => {
    const guild = guildFor(user, params.id);
    requirePerm(user.id, guild, 'ban_members');
    const row = q.ban.get(guild.id, params.userId);
    if (!row) throw new HttpError(404, 'not_found', 'Not found.');
    q.delBan.run(guild.id, row.user_id);
    audit(guild.id, user.id, 'member_unban', row.user_id, { username: store.getUser(row.user_id)?.username ?? null });
    return [204];
  });

  route('GET', '/api/guilds/:id/bans', ({ user, params }) => {
    const guild = guildFor(user, params.id);
    requirePerm(user.id, guild, 'ban_members');
    return [200, q.bans.all(guild.id).map((b) => ({ user: store.getUser(b.user_id), reason: b.reason, moderator_id: b.moderator_id, created_at: b.created_at }))];
  });

  // ---- timeouts: routes ----
  route('PUT', '/api/guilds/:id/members/:userId/timeout', ({ user, params, body }) => {
    const guild = guildFor(user, params.id);
    requirePerm(user.id, guild, 'moderate_members');
    const target = params.userId;
    if (target === guild.owner_id || target === user.id) throw bad('invalid_target', 'That member cannot be timed out.');
    const seconds = body.seconds;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT) throw bad('invalid_timeout', `seconds must be a whole number from 1 to ${MAX_TIMEOUT}.`);
    if (!store.isMember(guild.id, target)) throw new HttpError(404, 'not_found', 'Not found.');
    const until = new Date(Date.now() + seconds * 1000).toISOString();
    q.putTimeout.run(guild.id, target, until);
    dispatch('GUILD_MEMBER_UPDATE', { guild_id: guild.id, user_id: target, timeout_until: until }, { guild_id: guild.id });
    audit(guild.id, user.id, 'member_timeout', target, { seconds, until });
    return [204];
  });

  route('DELETE', '/api/guilds/:id/members/:userId/timeout', ({ user, params }) => {
    const guild = guildFor(user, params.id);
    requirePerm(user.id, guild, 'moderate_members');
    const target = params.userId;
    if (q.timeout.get(guild.id, target)) {
      const active = remaining(guild.id, target) > 0;
      q.delTimeout.run(guild.id, target);
      if (active) {
        dispatch('GUILD_MEMBER_UPDATE', { guild_id: guild.id, user_id: target, timeout_until: null }, { guild_id: guild.id });
        audit(guild.id, user.id, 'member_untimeout', target, {});
      }
    }
    return [204];
  });
}
