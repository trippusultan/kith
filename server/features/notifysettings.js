// Per-user mute and notification level for guilds and channels (FEATURES.md 3.15.2, 3.15.14).
// Setting shape everywhere (PUT answer, READY notify_settings, NOTIFY_SETTINGS_UPDATE d): { target_id, kind, muted, level }.
export const KINDS = ['guild', 'channel'];
export const LEVELS = ['all', 'mentions', 'none'];

/** Validates a PUT body against the stored row (partial updates keep the old values); null when invalid. */
export function parseSettings(body, prev) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const kind = body.kind;
  const muted = body.muted === undefined ? !!prev?.muted : body.muted;
  const level = body.level === undefined ? prev?.level ?? 'all' : body.level;
  if (!KINDS.includes(kind) || typeof muted !== 'boolean' || !LEVELS.includes(level)) return null;
  return { kind, muted, level };
}

export function setup({ db, hooks, helpers, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS notify_settings (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('guild', 'channel')),
    muted INTEGER NOT NULL DEFAULT 0,
    level TEXT NOT NULL DEFAULT 'all' CHECK (level IN ('all', 'mentions', 'none')),
    PRIMARY KEY (user_id, target_id))`);
  // target_id is polymorphic (guild or channel), so it cannot be a foreign key: triggers give the same cascade.
  for (const t of ['guilds', 'channels']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS notify_settings_${t}_gone AFTER DELETE ON ${t}
      BEGIN DELETE FROM notify_settings WHERE target_id = OLD.id; END`);
  }
  const one = db.prepare('SELECT target_id, kind, muted, level FROM notify_settings WHERE user_id = ? AND target_id = ?');
  const all = db.prepare('SELECT target_id, kind, muted, level FROM notify_settings WHERE user_id = ? ORDER BY rowid');
  const upsert = db.prepare(`INSERT INTO notify_settings (user_id, target_id, kind, muted, level) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_id, target_id) DO UPDATE SET kind = excluded.kind, muted = excluded.muted, level = excluded.level`);
  const remove = db.prepare('DELETE FROM notify_settings WHERE user_id = ? AND target_id = ?');
  const shape = (r) => ({ target_id: String(r.target_id), kind: r.kind, muted: !!r.muted, level: r.level });
  const tell = (userId, d) => helpers.dispatch('NOTIFY_SETTINGS_UPDATE', d, { user_ids: [userId] });

  hooks.ready.push((user) => ({ notify_settings: all.all(user.id).map(shape) }));

  hooks.routes.push(
    {
      method: 'PUT', pattern: '/api/users/@me/notify/:targetId', opts: {},
      handler: ({ user, params, body }) => {
        const id = String(params.targetId);
        const s = parseSettings(body, one.get(user.id, id));
        if (!s) throw new HttpError(400, 'invalid_settings', 'Settings need kind guild or channel, muted true or false, and level all, mentions or none.');
        if (s.kind === 'guild') helpers.guildFor(user, id);
        else helpers.channelFor(user, id); // 404 unless the caller can access the channel
        upsert.run(user.id, id, s.kind, s.muted ? 1 : 0, s.level);
        const out = { target_id: id, ...s };
        tell(user.id, out);
        return [200, out];
      },
    },
    {
      method: 'DELETE', pattern: '/api/users/@me/notify/:targetId', opts: { noBody: true },
      handler: ({ user, params }) => {
        const id = String(params.targetId);
        const row = one.get(user.id, id);
        if (row && remove.run(user.id, id).changes > 0) tell(user.id, { target_id: id, kind: row.kind, muted: false, level: 'all' });
        return [204];
      },
    },
  );
}
