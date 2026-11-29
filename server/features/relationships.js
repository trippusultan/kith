// Friends, requests and blocking (FEATURES.md 3.15.3). Each pair has up to two rows, one per side.
export function setup({ db, store, hooks, helpers, HttpError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relationships (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      other_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('friend','outgoing','incoming','blocked')),
      since TEXT NOT NULL,
      PRIMARY KEY (user_id, other_id));
    CREATE INDEX IF NOT EXISTS relationships_other ON relationships(other_id);`);

  const q = {
    get: db.prepare('SELECT type FROM relationships WHERE user_id = ? AND other_id = ?'),
    set: db.prepare(`INSERT INTO relationships (user_id, other_id, type, since) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, other_id) DO UPDATE SET type = excluded.type, since = excluded.since`),
    del: db.prepare('DELETE FROM relationships WHERE user_id = ? AND other_id = ?'),
    all: db.prepare('SELECT other_id, type, since FROM relationships WHERE user_id = ? ORDER BY since, other_id'),
  };
  const typeOf = (a, b) => q.get.get(a, b)?.type ?? null;
  const list = (userId) => q.all.all(String(userId))
    .map((r) => ({ user: store.getUser(r.other_id), type: r.type, since: r.since })).filter((r) => r.user);
  const tell = (to, other, type) => helpers.dispatch('RELATIONSHIP_UPDATE', { user: store.getUser(other), type }, { user_ids: [to] });
  const tx = (fn) => {
    db.exec('BEGIN');
    try { fn(); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch { /* none open */ } throw e; }
  };
  // Writes both sides (types are for `a` and `b` respectively) and tells each.
  const pair = (a, b, ta, tb) => {
    const now = new Date().toISOString();
    tx(() => { q.set.run(a, b, ta, now); q.set.run(b, a, tb, now); });
    tell(a, b, ta); tell(b, a, tb);
  };

  hooks.ready.push((user) => ({ relationships: list(user.id) }));

  const base = '/api/users/@me/relationships';
  hooks.routes.push({ method: 'GET', pattern: base, opts: {}, handler: ({ user }) => [200, list(user.id)] });

  hooks.routes.push({
    method: 'POST', pattern: base, opts: {},
    handler: ({ user, body }) => {
      const name = helpers.text(body.username, 100);
      if (name === null) throw new HttpError(400, 'invalid_target', 'Enter a username.');
      const found = store.getUserByUsername(name);
      if (!found) throw new HttpError(404, 'not_found', 'No such user.');
      if (found.id === user.id) throw new HttpError(400, 'invalid_target', 'You cannot add yourself.');
      const mine = typeOf(user.id, found.id); const theirs = typeOf(found.id, user.id);
      if (mine === 'blocked' || theirs === 'blocked') throw new HttpError(403, 'forbidden', 'You cannot send a request to that user.');
      if (mine === 'friend') throw new HttpError(409, 'already_friends', 'You are already friends.');
      if (mine === 'outgoing') return [200, { user: store.getUser(found.id), type: 'outgoing' }];
      if (mine === 'incoming') { pair(user.id, found.id, 'friend', 'friend'); return [200, { user: store.getUser(found.id), type: 'friend' }]; }
      pair(user.id, found.id, 'outgoing', 'incoming');
      return [200, { user: store.getUser(found.id), type: 'outgoing' }];
    },
  });

  hooks.routes.push({
    method: 'PUT', pattern: base + '/:id', opts: {},
    handler: ({ user, params, body }) => {
      const other = /^\d{1,19}$/.test(params.id) ? store.getUser(params.id) : null;
      if (!other) throw new HttpError(404, 'not_found', 'No such user.');
      if (other.id === user.id) throw new HttpError(400, 'invalid_target', 'You cannot do that to yourself.');
      if (body.type === 'friend') {
        if (typeOf(user.id, other.id) !== 'incoming') throw new HttpError(400, 'invalid_state', 'There is no request to accept.');
        pair(user.id, other.id, 'friend', 'friend');
        return [200, { user: other, type: 'friend' }];
      }
      if (body.type !== 'blocked') throw new HttpError(400, 'invalid_type', 'Type must be "friend" or "blocked".');
      const hadRow = typeOf(other.id, user.id) !== null;
      const now = new Date().toISOString();
      tx(() => { q.del.run(other.id, user.id); q.set.run(user.id, other.id, 'blocked', now); });
      tell(user.id, other.id, 'blocked');
      if (hadRow) tell(other.id, user.id, null);
      return [200, { user: other, type: 'blocked' }];
    },
  });

  hooks.routes.push({
    method: 'DELETE', pattern: base + '/:id', opts: {},
    handler: ({ user, params }) => {
      const id = String(params.id);
      const mine = typeOf(user.id, id);
      if (mine === null) return [204];
      if (mine === 'blocked') { q.del.run(user.id, id); tell(user.id, id, null); return [204]; }
      tx(() => { q.del.run(user.id, id); q.del.run(id, user.id); });
      tell(user.id, id, null); tell(id, user.id, null);
      return [204];
    },
  });
}
