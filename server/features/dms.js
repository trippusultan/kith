// Direct messages (FEATURES.md 3.1, 3.15.4): a DM is a `channels` row of type 'dm' with a dm_members row per participant.
// A group DM additionally has a dm_groups row naming its owner; the group name lives in channels.name.
export function setup({ db, store, hooks, helpers, HttpError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dm_members (
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (channel_id, user_id));
    CREATE INDEX IF NOT EXISTS dm_members_user ON dm_members(user_id);
    CREATE TABLE IF NOT EXISTS dm_groups (
      channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);`);

  const q = {
    participants: db.prepare('SELECT user_id FROM dm_members WHERE channel_id = ? ORDER BY user_id'),
    isParticipant: db.prepare('SELECT 1 FROM dm_members WHERE channel_id = ? AND user_id = ?'),
    between: db.prepare(`SELECT a.channel_id AS id FROM dm_members a JOIN dm_members b ON b.channel_id = a.channel_id
      JOIN channels c ON c.id = a.channel_id WHERE c.type = 'dm' AND a.user_id = ? AND b.user_id = ?
      AND a.channel_id NOT IN (SELECT channel_id FROM dm_groups) LIMIT 1`),
    mine: db.prepare(`SELECT d.channel_id AS id, (SELECT CAST(MAX(m.id) AS TEXT) FROM messages m WHERE m.channel_id = d.channel_id) AS last
      FROM dm_members d JOIN channels c ON c.id = d.channel_id WHERE d.user_id = ? AND c.type = 'dm'`),
    last: db.prepare('SELECT CAST(MAX(id) AS TEXT) AS last FROM messages WHERE channel_id = ?'),
    share: db.prepare('SELECT 1 FROM members a JOIN members b ON b.guild_id = a.guild_id WHERE a.user_id = ? AND b.user_id = ? LIMIT 1'),
    add: db.prepare('INSERT INTO dm_members (channel_id, user_id) VALUES (?, ?)'),
    remove: db.prepare('DELETE FROM dm_members WHERE channel_id = ? AND user_id = ?'),
    group: db.prepare('SELECT owner_id FROM dm_groups WHERE channel_id = ?'),
    addGroup: db.prepare('INSERT INTO dm_groups (channel_id, owner_id) VALUES (?, ?)'),
    setOwner: db.prepare('UPDATE dm_groups SET owner_id = ? WHERE channel_id = ?'),
    rename: db.prepare('UPDATE channels SET name = ? WHERE id = ?'),
    hasRel: db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relationships'"),
  };
  const MAX_GROUP = 10;

  // The relationships feature is optional (and may load after us): look for its table on every call.
  const rel = (sql, ...args) => {
    try { return q.hasRel.get() ? db.prepare(sql).get(...args) : undefined; } catch { return undefined; }
  };
  const isFriend = (a, b) => rel("SELECT 1 FROM relationships WHERE user_id = ? AND other_id = ? AND type = 'friend'", a, b) !== undefined;
  const isBlocked = (a, b) => rel(
    "SELECT 1 FROM relationships WHERE type = 'blocked' AND ((user_id = ? AND other_id = ?) OR (user_id = ? AND other_id = ?))", a, b, b, a,
  ) !== undefined;
  const mayGroup = (a, b) => q.share.get(a, b) !== undefined || isFriend(a, b) || isFriend(b, a);
  const groupOwner = (channelId) => q.group.get(String(channelId))?.owner_id ?? null;

  const ids = (channelId) => q.participants.all(String(channelId)).map((r) => r.user_id);
  const payload = (channel, last = null) => ({
    ...channel,
    owner_id: groupOwner(channel.id),
    recipients: ids(channel.id).map((id) => store.getUser(id)).filter(Boolean),
    last_message_id: last,
  });

  // Most recent activity first; an empty DM sorts by its own id (ids share one time-ordered scale).
  function listFor(userId) {
    return q.mine.all(String(userId))
      .map((r) => ({ key: BigInt(r.last ?? r.id), dm: store.getChannel(r.id), last: r.last }))
      .filter((x) => x.dm)
      .sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
      .map((x) => payload(x.dm, x.last));
  }

  hooks.channelAccess.push((user, channel) => (channel.type === 'dm' ? q.isParticipant.get(channel.id, user.id) !== undefined : undefined));
  hooks.channelAudience.push((channel) => (channel.type === 'dm' ? ids(channel.id) : undefined));
  hooks.ready.push((user) => ({ dms: listFor(user.id) }));

  // Blocks apply to one-to-one DMs only.
  hooks.validateMessage.push(({ channel, user }) => {
    if (channel.type !== 'dm' || groupOwner(channel.id) !== null) return;
    const peer = ids(channel.id).find((id) => id !== user.id);
    if (peer && isBlocked(user.id, peer)) throw new HttpError(403, 'blocked', 'You cannot message this person.');
  });

  const idOk = (v) => /^\d{1,19}$/.test(String(v));
  const userFor = (id) => {
    const target = idOk(id) ? store.getUser(String(id)) : null;
    if (!target) throw new HttpError(404, 'not_found', 'No such user.');
    return target;
  };
  // A group DM the caller takes part in; anything else (missing, one-to-one, not a participant) is 404.
  function groupFor(user, id) {
    const channel = idOk(id) ? store.getChannel(id) : null;
    if (!channel || channel.type !== 'dm' || groupOwner(channel.id) === null || !q.isParticipant.get(channel.id, user.id)) {
      throw new HttpError(404, 'not_found', 'Not found.');
    }
    return channel;
  }
  const groupName = (v) => {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string' || v.trim().length > 100) throw new HttpError(400, 'invalid_name', 'A group name has at most 100 characters.');
    return v.trim();
  };
  const notAllowed = () => new HttpError(403, 'forbidden', 'You can only add people you share a space with or are friends with.');

  function createGroup(user, body) {
    const raw = body.user_ids;
    if (!Array.isArray(raw) || raw.length > 50 || raw.some((v) => typeof v !== 'string' && typeof v !== 'number')) {
      throw new HttpError(400, 'invalid_recipient', 'Pick 2 to 9 other people.');
    }
    const others = [...new Set(raw.map(String))].filter((id) => id !== user.id);
    if (others.length < 2 || others.length > MAX_GROUP - 1) throw new HttpError(400, 'invalid_recipient', 'Pick 2 to 9 other people.');
    const name = groupName(body.name);
    const targets = others.map(userFor);
    if (targets.some((t) => !mayGroup(user.id, t.id))) throw notAllowed();
    let channel;
    db.exec('BEGIN');
    try {
      channel = store.createChannel({ guildId: null, name, type: 'dm' });
      q.addGroup.run(channel.id, user.id);
      for (const id of [user.id, ...others]) q.add.run(channel.id, id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* nothing open */ }
      throw err;
    }
    const out = payload(channel);
    helpers.dispatch('CHANNEL_CREATE', out, { user_ids: ids(channel.id) });
    return [201, out];
  }

  hooks.routes.push({
    method: 'GET', pattern: '/api/dms', opts: {},
    handler: ({ user }) => [200, listFor(user.id)],
  });

  hooks.routes.push({
    method: 'POST', pattern: '/api/dms', opts: {},
    handler: ({ user, body }) => {
      if (body.user_ids !== undefined) return createGroup(user, body);
      const invalid = () => new HttpError(400, 'invalid_recipient', 'Pick one other person by user_id or username.');
      let target;
      if (body.user_id !== undefined && body.user_id !== null) {
        if (typeof body.user_id !== 'string' && typeof body.user_id !== 'number') throw invalid();
        const id = String(body.user_id);
        if (id === user.id) throw invalid();
        target = idOk(id) ? store.getUser(id) : null;
      } else {
        const name = helpers.text(body.username, 100);
        if (name === null) throw invalid();
        const found = store.getUserByUsername(name);
        if (found && found.id === user.id) throw invalid();
        target = found && store.getUser(found.id);
      }
      if (!target) throw new HttpError(404, 'not_found', 'No such user.');
      if (isBlocked(user.id, target.id)) throw new HttpError(403, 'blocked', 'You cannot message this person.');

      const existing = q.between.get(user.id, target.id);
      if (existing) return [200, payload(store.getChannel(existing.id), q.last.get(existing.id)?.last ?? null)];
      if (!q.share.get(user.id, target.id)) throw new HttpError(403, 'forbidden', 'You share no space with that person.');

      // Synchronous and single-threaded: no other request can create the same pair between the check above and here.
      let channel;
      db.exec('BEGIN');
      try {
        channel = store.createChannel({ guildId: null, name: '', type: 'dm' });
        q.add.run(channel.id, user.id);
        q.add.run(channel.id, target.id);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* nothing open */ }
        throw err;
      }
      const out = payload(channel);
      helpers.dispatch('CHANNEL_CREATE', out, { user_ids: [user.id, target.id] });
      return [201, out];
    },
  });

  hooks.routes.push({
    method: 'PATCH', pattern: '/api/dms/:id', opts: {},
    handler: ({ user, params, body }) => {
      const channel = groupFor(user, params.id);
      if (body.name === undefined) throw new HttpError(400, 'invalid_name', 'Send a name.');
      q.rename.run(groupName(body.name), channel.id);
      const out = payload(store.getChannel(channel.id));
      helpers.dispatch('CHANNEL_UPDATE', out, { user_ids: ids(channel.id) });
      return [200, out];
    },
  });

  hooks.routes.push({
    method: 'PUT', pattern: '/api/dms/:id/recipients/:userId', opts: { noBody: true },
    handler: ({ user, params }) => {
      const channel = groupFor(user, params.id);
      if (groupOwner(channel.id) !== user.id) throw new HttpError(403, 'forbidden', 'Only the owner can add people.');
      const target = userFor(params.userId);
      if (q.isParticipant.get(channel.id, target.id)) return [204];
      if (ids(channel.id).length >= MAX_GROUP) throw new HttpError(400, 'too_many_recipients', 'A group has at most 10 people.');
      if (!mayGroup(user.id, target.id)) throw notAllowed();
      q.add.run(channel.id, target.id);
      helpers.dispatch('CHANNEL_CREATE', payload(channel), { user_ids: [target.id] }); // the newcomer learns of the channel
      helpers.dispatch('CHANNEL_RECIPIENT_ADD', { channel_id: channel.id, user: target }, { user_ids: ids(channel.id) });
      return [204];
    },
  });

  hooks.routes.push({
    method: 'DELETE', pattern: '/api/dms/:id/recipients/:userId', opts: { noBody: true },
    handler: ({ user, params }) => {
      const channel = groupFor(user, params.id);
      const owner = groupOwner(channel.id);
      const targetId = String(params.userId);
      if (targetId !== user.id && owner !== user.id) throw new HttpError(403, 'forbidden', 'Only the owner can remove others.');
      if (!q.isParticipant.get(channel.id, targetId)) throw new HttpError(404, 'not_found', 'Not in this group.');
      const target = store.getUser(targetId);
      const before = ids(channel.id);
      q.remove.run(channel.id, targetId);
      const left = ids(channel.id);
      helpers.dispatch('CHANNEL_RECIPIENT_REMOVE', { channel_id: channel.id, user: target }, { user_ids: before });
      helpers.dispatch('CHANNEL_DELETE', { id: channel.id, guild_id: null, type: 'dm' }, { user_ids: [targetId] });
      if (left.length === 0) store.deleteChannel(channel.id);
      else if (owner === targetId) { // the owner left: the next person takes over
        q.setOwner.run(left[0], channel.id);
        helpers.dispatch('CHANNEL_UPDATE', payload(store.getChannel(channel.id)), { user_ids: left });
      }
      return [204];
    },
  });
}
