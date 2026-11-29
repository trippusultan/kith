// Audit log (FEATURES.md 3.15.5, 3.15.14). Other features emit bus 'audit' events ({ guild_id, actor_id, action, target_id, details });
// this file also derives entries from dispatches, using the request's actor remembered by a beforeRoute hook.
import { AsyncLocalStorage } from 'node:async_hooks';

export const ACTIONS = ['member_ban', 'member_unban', 'member_timeout', 'member_untimeout', 'member_kick', 'member_leave', 'channel_create', 'channel_update', 'channel_delete',
  'role_create', 'role_update', 'role_delete', 'member_role_add', 'member_role_remove', 'guild_update', 'invite_create', 'invite_delete', 'message_delete'];

export function setup({ db, store, bus, hooks, helpers, HttpError, newId }) {
  const { guildFor, requirePerm } = helpers;
  db.exec(`
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  actor_id TEXT,
  action TEXT NOT NULL,
  target_id TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_by_guild ON audit_log(guild_id, id);`);
  const ins = db.prepare('INSERT INTO audit_log (id, guild_id, actor_id, action, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');

  const write = (e) => {
    try {
      if (!e || !e.guild_id || !ACTIONS.includes(e.action)) return;
      ins.run(newId(), String(e.guild_id), e.actor_id == null ? null : String(e.actor_id), e.action, e.target_id == null ? null : String(e.target_id),
        JSON.stringify(e.details && typeof e.details === 'object' ? e.details : {}), new Date().toISOString());
    } catch (err) { console.error('parley audit error:', err && err.message); }
  };
  bus.on('audit', write);

  // ---- who is acting: remembered per request, read by the dispatch listener below (dispatches are emitted synchronously) ----
  const als = new AsyncLocalStorage();
  const inviteRow = db.prepare('SELECT code, guild_id, creator_id FROM invites WHERE code = ?');
  const newestInvite = db.prepare('SELECT code FROM invites WHERE guild_id = ? AND creator_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1');

  // Invites have no dispatch, so the outcome is read when the response finishes (a 2xx on the invite create/delete routes).
  function watchInvite(req, user, method, parts) {
    const res = req.socket && req.socket._httpMessage; // the response currently being written on this socket
    if (!res || typeof res.once !== 'function') return;
    if (method === 'DELETE') {
      const code = parts[parts.length - 1];
      const before = inviteRow.get(code);
      if (!before) return;
      res.once('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300 && !inviteRow.get(code)) {
          write({ guild_id: before.guild_id, actor_id: user.id, action: 'invite_delete', target_id: code, details: { code, creator_id: before.creator_id } });
        }
      });
    } else {
      const guildId = parts[3];
      res.once('finish', () => {
        if (res.statusCode !== 201) return;
        const inv = newestInvite.get(guildId, user.id);
        if (inv) write({ guild_id: guildId, actor_id: user.id, action: 'invite_create', target_id: inv.code, details: { code: inv.code } });
      });
    }
  }

  hooks.beforeRoute.push(({ req, user, route }) => {
    const ctx = { user, msg: null };
    try {
      const parts = new URL(req.url, 'http://parley.local').pathname.split('/').map(decodeURIComponent); // ['', 'api', ...]
      if (user && route.method === 'DELETE' && route.pattern === '/api/channels/:id/messages/:mid') {
        const msg = store.getMessage(parts[5]);
        if (msg) ctx.msg = { id: String(msg.id), author_id: msg.author.id, channel_id: msg.channel_id };
      }
      if (user && route.method === 'POST' && /^\/api\/guilds\/:id\/invites(\/advanced)?$/.test(route.pattern)) watchInvite(req, user, 'POST', parts);
      if (user && route.method === 'DELETE' && route.pattern === '/api/invites/:code') watchInvite(req, user, 'DELETE', parts);
    } catch { /* odd data never blocks a request */ }
    // the store can outlive the request on a kept-alive socket, but every route re-sets it before any handler runs
    als.enterWith(ctx);
  });

  const fromDispatch = {
    CHANNEL_CREATE: (d, a) => d.guild_id && (d.type === 'text' || d.type === 'voice') && { guild_id: d.guild_id, actor_id: a.user.id, action: 'channel_create', target_id: d.id, details: { name: d.name, type: d.type } },
    CHANNEL_UPDATE: (d, a) => d.guild_id && (d.type === 'text' || d.type === 'voice') && { guild_id: d.guild_id, actor_id: a.user.id, action: 'channel_update', target_id: d.id, details: { name: d.name } },
    GUILD_UPDATE: (d, a) => d.id && { guild_id: d.id, actor_id: a.user.id, action: 'guild_update', target_id: d.id, details: { name: d.name } },
    GUILD_SETTINGS_UPDATE: (d, a) => d.guild_id && { guild_id: d.guild_id, actor_id: a.user.id, action: 'guild_update', target_id: d.guild_id, details: { settings: true } },
    MESSAGE_DELETE: (d, a) => a.msg && a.msg.id === String(d.id) && d.guild_id && a.msg.author_id !== a.user.id
      && { guild_id: d.guild_id, actor_id: a.user.id, action: 'message_delete', target_id: a.msg.author_id, details: { message_id: a.msg.id, channel_id: a.msg.channel_id } },
  };
  bus.on('dispatch', (p) => {
    try {
      const make = p && fromDispatch[p.t];
      const a = make && als.getStore();
      if (!a || !a.user || !p.d) return;
      const entry = make(p.d, a);
      if (entry) write(entry);
    } catch { /* never break the dispatch */ }
  });

  // ---- read ----
  const toEntry = (r) => {
    let details = {};
    try { const v = JSON.parse(r.details); if (v && typeof v === 'object') details = v; } catch { /* keep {} */ }
    const actor = r.actor_id == null ? null : (store.getUser(r.actor_id) ?? { id: r.actor_id, username: 'Deleted user' });
    return { id: r.id, actor, action: r.action, target_id: r.target_id, details, created_at: r.created_at };
  };
  hooks.routes.push({
    method: 'GET', pattern: '/api/guilds/:id/audit-log',
    handler({ user, params, query }) {
      const guild = guildFor(user, params.id);
      requirePerm(user.id, guild, 'view_audit_log');
      const before = query.get('before'); const limit = query.get('limit'); const action = query.get('action');
      if ((before !== null && !/^\d{1,19}$/.test(before)) || (limit !== null && !/^\d{1,9}$/.test(limit))) {
        throw new HttpError(400, 'invalid_query', '"before" and "limit" must be non-negative integers.');
      }
      const n = Math.min(100, Math.max(1, limit === null ? 50 : Number(limit)));
      // ids are decimal strings of growing length, so order by length then text
      const sql = `SELECT * FROM audit_log WHERE guild_id = ?${before !== null ? ' AND (LENGTH(id) < LENGTH(?) OR (LENGTH(id) = LENGTH(?) AND id < ?))' : ''}${action ? ' AND action = ?' : ''} ORDER BY LENGTH(id) DESC, id DESC LIMIT ?`;
      const args = [guild.id, ...(before !== null ? [before, before, before] : []), ...(action ? [action] : []), n];
      return [200, db.prepare(sql).all(...args).map(toEntry)];
    },
  });
}
