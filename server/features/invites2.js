// Invite management (FEATURES.md 3.15.6): expiry, use limits, listing and revoking. Plain invites have no
// invite_meta row until their first counted join; they read as max_age 0, max_uses 0, uses 0.
export const MAX_AGES = [0, 1800, 3600, 21600, 43200, 86400, 604800];
const PENDING_MS = 15000;

export function setup({ db, store, bus, hooks, helpers, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS invite_meta (
    code TEXT PRIMARY KEY REFERENCES invites(code) ON DELETE CASCADE,
    max_age INTEGER NOT NULL DEFAULT 0, max_uses INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, temporary INTEGER NOT NULL DEFAULT 0)`);

  const SELECT = `SELECT i.code, i.guild_id, i.creator_id, COALESCE(m.created_at, i.created_at) AS created_at, COALESCE(m.max_age, 0) AS max_age,
    COALESCE(m.max_uses, 0) AS max_uses, COALESCE(m.uses, 0) AS uses FROM invites i LEFT JOIN invite_meta m ON m.code = i.code`;
  const one = db.prepare(`${SELECT} WHERE i.code = ?`);
  const all = db.prepare(`${SELECT} WHERE i.guild_id = ? ORDER BY i.created_at DESC, i.rowid DESC`);
  const insMeta = db.prepare('INSERT INTO invite_meta (code, max_age, max_uses, uses, created_at) VALUES (?, ?, ?, 0, ?)');
  const ensureMeta = db.prepare(`INSERT OR IGNORE INTO invite_meta (code, created_at) SELECT code, created_at FROM invites WHERE code = ?`);
  const bump = db.prepare('UPDATE invite_meta SET uses = uses + 1 WHERE code = ?');
  const del = db.prepare('DELETE FROM invites WHERE code = ?');

  const expiresAt = (r) => (r.max_age > 0 ? new Date(Date.parse(r.created_at) + r.max_age * 1000).toISOString() : null);
  const dead = (r, reserved = 0) => (r.max_age > 0 && Date.parse(r.created_at) + r.max_age * 1000 <= Date.now())
    || (r.max_uses > 0 && r.uses + reserved >= r.max_uses);
  const shape = (r) => ({ code: r.code, guild_id: r.guild_id, max_age: r.max_age, max_uses: r.max_uses, uses: r.uses, expires_at: expiresAt(r) });

  const intIn = (v, ok) => (v === undefined ? 0 : Number.isInteger(v) && ok(v) ? v : null);

  hooks.routes.push(
    {
      method: 'POST', pattern: '/api/guilds/:id/invites/advanced', opts: {},
      handler: ({ user, params, body }) => {
        const guild = helpers.guildFor(user, params.id);
        const max_age = intIn(body.max_age, (n) => MAX_AGES.includes(n));
        const max_uses = intIn(body.max_uses, (n) => n >= 0 && n <= 100);
        if (max_age === null || max_uses === null) {
          throw new HttpError(400, 'invalid_invite', 'max_age must be 0, 1800, 3600, 21600, 43200, 86400 or 604800 and max_uses 0 to 100.');
        }
        const { code } = store.createInvite({ guildId: guild.id, creatorId: user.id });
        insMeta.run(code, max_age, max_uses, one.get(code).created_at);
        return [201, shape(one.get(code))];
      },
    },
    {
      method: 'GET', pattern: '/api/guilds/:id/invites', opts: {},
      handler: ({ user, params }) => {
        const guild = helpers.guildFor(user, params.id);
        helpers.requirePerm(user.id, guild, 'manage_guild');
        return [200, all.all(guild.id).map((r) => ({ ...shape(r), creator: store.getUser(r.creator_id) }))];
      },
    },
    {
      method: 'DELETE', pattern: '/api/invites/:code', opts: { noBody: true },
      handler: ({ user, params }) => {
        const row = one.get(params.code);
        if (!row) throw new HttpError(404, 'not_found', 'Not found.');
        const guild = helpers.guildFor(user, row.guild_id); // non-members get 404
        if (row.creator_id !== user.id) helpers.requirePerm(user.id, guild, 'manage_guild');
        del.run(row.code);
        helpers.dispatch('INVITE_DELETE', { guild_id: guild.id, code: row.code, actor_id: user.id }, { user_ids: [user.id] });
        return [204];
      },
    },
  );

  // Joins seen in beforeRoute and not yet completed, keyed "guild:user" -> { code, at }. A reservation counts
  // toward max_uses so concurrent joins cannot overshoot; it is consumed when GUILD_MEMBER_ADD fires.
  const pending = new Map();
  const prune = () => { const cut = Date.now() - PENDING_MS; for (const [k, v] of pending) if (v.at < cut) pending.delete(k); };

  hooks.beforeRoute.push(({ req, user, route }) => {
    if (!user || route.method !== 'POST' || route.pattern !== '/api/invites/:code') return;
    let code;
    try { code = decodeURIComponent(new URL(req.url, 'http://parley.local').pathname.split('/').pop()); } catch { return; }
    const row = one.get(code);
    if (!row || store.isMember(row.guild_id, user.id)) return; // unknown: core answers 404; member: rejoin is idempotent
    prune();
    let reserved = 0;
    for (const [k, v] of pending) if (v.code === code && k !== `${row.guild_id}:${user.id}`) reserved++;
    if (dead(row, reserved)) throw new HttpError(404, 'not_found', 'Not found.');
    pending.set(`${row.guild_id}:${user.id}`, { code, at: Date.now() });
  });

  bus.on('dispatch', (p) => {
    try {
      if (!p || p.t !== 'GUILD_MEMBER_ADD') return;
      const key = `${p.d?.guild_id ?? p.guild_id}:${p.d?.member?.user?.id}`;
      const hit = pending.get(key);
      if (!hit) return;
      pending.delete(key);
      ensureMeta.run(hit.code);
      bump.run(hit.code);
    } catch (err) { console.error('invites2 count error:', err && err.message); }
  });
}
