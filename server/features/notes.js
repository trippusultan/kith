// Private notes on people (FEATURES.md 3.18.1). A note is seen only by the person who wrote it: it goes out in that
// person's READY and in NOTE_UPDATE to their own sessions, never in profiles or anyone else's payloads.
export const MAX_NOTE = 256;
// The note to store (empty: delete it), or null when the input is not a note.
export const cleanNote = (raw) => (typeof raw === 'string' && raw.length <= MAX_NOTE ? raw.trim() : null);

export function setup({ db, store, hooks, helpers, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS user_notes (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    note TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, target_id))`);
  const put = db.prepare(`INSERT INTO user_notes (owner_id, target_id, note, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(owner_id, target_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at`);
  const drop = db.prepare('DELETE FROM user_notes WHERE owner_id = ? AND target_id = ?');
  const one = db.prepare('SELECT note FROM user_notes WHERE owner_id = ? AND target_id = ?');
  const mine = db.prepare('SELECT target_id, note FROM user_notes WHERE owner_id = ?');
  const mapOf = (userId) => Object.fromEntries(mine.all(userId).map((r) => [r.target_id, r.note]));

  const target = (id) => {
    const u = typeof id === 'string' && /^\d{1,20}$/.test(id) ? store.getUser(id) : null;
    if (!u) throw new HttpError(404, 'not_found', 'No such user.');
    return u;
  };

  hooks.routes.push(
    { method: 'GET', pattern: '/api/users/@me/notes', opts: {}, handler: ({ user }) => [200, mapOf(user.id)] },
    {
      method: 'GET', pattern: '/api/users/@me/notes/:id', opts: {},
      handler: ({ user, params }) => [200, { user_id: target(params.id).id, note: one.get(user.id, params.id)?.note ?? '' }],
    },
    {
      method: 'PUT', pattern: '/api/users/@me/notes/:id', opts: {},
      handler: ({ user, params, body }) => {
        const who = target(params.id);
        const note = cleanNote(body?.note);
        if (note === null) throw new HttpError(400, 'invalid_note', `A note is text of at most ${MAX_NOTE} characters.`);
        if (note) put.run(user.id, who.id, note, Date.now()); else drop.run(user.id, who.id);
        helpers.dispatch('NOTE_UPDATE', { user_id: who.id, note }, { user_ids: [user.id] });
        return [200, { user_id: who.id, note }];
      },
    },
  );

  hooks.ready.push((user) => ({ notes: mapOf(user.id) }));
}
