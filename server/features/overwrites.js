// Private channels (FEATURES.md 3.16.1): per-channel permission overwrites for everyone, roles and members.
const PERMS = ['view_channel', 'send_messages'];
const TYPES = ['everyone', 'role', 'member'];

export function setup(api) {
  const { db, store, bus, hooks, helpers, HttpError } = api;
  const { dispatch, channelFor, requirePerm } = helpers;

  db.exec(`CREATE TABLE IF NOT EXISTS channel_overwrites (
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL,
    type TEXT NOT NULL,
    allow TEXT NOT NULL DEFAULT '[]',
    deny TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (channel_id, target_id));`);

  const q = {
    forChannel: db.prepare('SELECT * FROM channel_overwrites WHERE channel_id = ?'),
    one: db.prepare('SELECT 1 FROM channel_overwrites WHERE channel_id = ? AND target_id = ?'),
    put: db.prepare(`INSERT INTO channel_overwrites (channel_id, target_id, type, allow, deny) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(channel_id, target_id) DO UPDATE SET type = excluded.type, allow = excluded.allow, deny = excluded.deny`),
    del: db.prepare('DELETE FROM channel_overwrites WHERE channel_id = ? AND target_id = ?'),
    guildChannels: db.prepare('SELECT DISTINCT o.channel_id AS id FROM channel_overwrites o JOIN channels c ON c.id = o.channel_id WHERE c.guild_id = ?'),
    guildRows: db.prepare('SELECT o.* FROM channel_overwrites o JOIN channels c ON c.id = o.channel_id WHERE c.guild_id = ?'),
    guildsWith: db.prepare('SELECT DISTINCT c.guild_id AS id FROM channel_overwrites o JOIN channels c ON c.id = o.channel_id'),
    dropMember: db.prepare("DELETE FROM channel_overwrites WHERE type = 'member' AND target_id = ? AND channel_id IN (SELECT id FROM channels WHERE guild_id = ?)"),
  };

  // moderation's tables may be absent (feature not loaded): degrade to everyone/member overwrites only.
  let rolesKnown = false;
  const hasRoles = () => {
    if (rolesKnown) return true;
    try {
      const n = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('roles', 'member_roles')").get().n;
      rolesKnown = n === 2;
    } catch { rolesKnown = false; }
    return rolesKnown;
  };
  const roleExists = (guildId, roleId) => hasRoles() && !!db.prepare('SELECT 1 FROM roles WHERE id = ? AND guild_id = ?').get(roleId, guildId);
  const rolesOf = (guildId, userId) => (hasRoles()
    ? new Set(db.prepare('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?').all(guildId, userId).map((r) => r.role_id))
    : new Set());

  const list = (json) => { try { const a = JSON.parse(json); return Array.isArray(a) ? a.filter((p) => PERMS.includes(p)) : []; } catch { return []; } };
  const toOverwrite = (r) => ({ channel_id: r.channel_id, target_id: r.target_id, type: r.type, allow: list(r.allow), deny: list(r.deny) });
  const overwritesOf = (channelId) => q.forChannel.all(channelId).map(toOverwrite);

  // A thread takes its parent's overwrites.
  const baseOf = (channel) => (channel.type === 'thread' && channel.parent_id ? store.getChannel(channel.parent_id) : channel);

  // { view_channel, send_messages } for a user in a guild channel. Never throws on odd data.
  function resolve(userId, channel) {
    const all = { view_channel: true, send_messages: true };
    if (!channel || channel.guild_id === null || channel.guild_id === undefined) return all;
    const base = baseOf(channel);
    if (!base) return all;
    const guild = store.getGuild(base.guild_id);
    if (!guild || guild.owner_id === userId) return all;
    const rows = overwritesOf(base.id);
    if (!rows.length) return all;
    const mine = rows.some((o) => o.type === 'role') ? rolesOf(guild.id, userId) : new Set();
    const out = {};
    for (const p of PERMS) {
      let ok = true;
      const every = rows.find((o) => o.type === 'everyone');
      if (every?.deny.includes(p)) ok = false;
      if (every?.allow.includes(p)) ok = true;
      const rs = rows.filter((o) => o.type === 'role' && mine.has(o.target_id));
      if (rs.some((o) => o.deny.includes(p))) ok = false;
      if (rs.some((o) => o.allow.includes(p))) ok = true;
      const me = rows.find((o) => o.type === 'member' && o.target_id === userId);
      if (me?.deny.includes(p)) ok = false;
      if (me?.allow.includes(p)) ok = true;
      out[p] = ok;
    }
    return out;
  }

  hooks.channelVisible.push((userId, channel) => (resolve(userId, channel).view_channel ? undefined : false));
  hooks.validateMessage.push(({ user, channel }) => {
    if (!channel || channel.guild_id === null) return;
    if (!resolve(user.id, channel).send_messages) throw new HttpError(403, 'forbidden', 'You do not have permission to send messages here.');
  });
  hooks.guildExtras.push((guild) => {
    const overwrites = {};
    for (const r of q.guildRows.all(guild.id)) (overwrites[r.channel_id] ??= []).push(toOverwrite(r));
    return { overwrites };
  });

  // ---- who can see which overwritten channel (to tell clients when a channel appears or vanishes) ----
  const snaps = new Map(); // guildId -> Map<channelId, Set<userId>>
  const viewers = (channel) => {
    const out = new Set();
    for (const m of store.listMembers(channel.guild_id)) if (resolve(m.user.id, channel).view_channel) out.add(m.user.id);
    return out;
  };
  const snapshot = (guildId) => {
    const m = new Map();
    for (const { id } of q.guildChannels.all(guildId)) { const c = store.getChannel(id); if (c) m.set(id, viewers(c)); }
    snaps.set(guildId, m);
    return m;
  };
  // Recomputes the guild's snapshot; with `announce`, tells users who lost or gained a channel.
  function refresh(guildId, announce) {
    const old = snaps.get(guildId) ?? new Map();
    const next = snapshot(guildId);
    if (!announce) return;
    // a channel whose last overwrite went is no longer in the snapshot, but its viewers may have changed all the same
    const bare = [];
    for (const id of old.keys()) {
      const c = next.has(id) ? null : store.getChannel(id);
      if (c && c.guild_id === guildId) { next.set(id, viewers(c)); bare.push(id); }
    }
    for (const [id, now] of next) {
      const was = old.get(id);
      if (!was) continue;
      const lost = [...was].filter((u) => !now.has(u));
      const gained = [...now].filter((u) => !was.has(u));
      if (lost.length) dispatch('CHANNEL_DELETE', { id, guild_id: guildId }, { user_ids: lost });
      if (gained.length) dispatch('CHANNEL_CREATE', store.getChannel(id), { user_ids: gained });
    }
    for (const id of bare) next.delete(id); // next is the stored snapshot: it keeps only overwritten channels
  }
  for (const { id } of q.guildsWith.all()) snapshot(id);

  // Role and membership changes move people in and out of private channels.
  bus.on('dispatch', (p) => {
    if (!p || !p.d) return;
    try {
      const gid = p.d.guild_id ?? p.guild_id;
      if (p.t === 'GUILD_ROLES_UPDATE') {
        if (hasRoles()) {
          db.prepare('DELETE FROM channel_overwrites WHERE type = ? AND channel_id IN (SELECT id FROM channels WHERE guild_id = ?) AND target_id NOT IN (SELECT id FROM roles WHERE guild_id = ?)').run('role', gid, gid);
        }
        refresh(gid, true);
      } else if (p.t === 'GUILD_MEMBER_REMOVE') {
        const uid = p.d.user?.id;
        if (uid !== undefined) q.dropMember.run(uid, gid);
        refresh(gid, false);
      } else if (p.t === 'GUILD_MEMBER_ADD') refresh(gid, false);
      else if (p.t === 'GUILD_DELETE') snaps.delete(p.d.id);
      // refresh() also sends CHANNEL_DELETE to users who only lost sight of a channel: forget it only once it is really gone
      else if (p.t === 'CHANNEL_DELETE' && p.d.guild_id && !store.getChannel(p.d.id)) snaps.get(p.d.guild_id)?.delete(p.d.id);
    } catch (err) { console.error('parley overwrites error:', err && err.message); }
  });

  // ---- routes ----
  const invalid = (message) => new HttpError(400, 'invalid_overwrite', message);
  // Managers need no view_channel: permission is checked on the guild first (non-members still get 404).
  const writable = (user, channelId) => {
    const channel = store.getChannel(channelId);
    if (!channel) throw new HttpError(404, 'not_found', 'Not found.');
    if (channel.guild_id === null) { channelFor(user, channelId); throw invalid('Only guild channels other than threads take overwrites.'); }
    const guild = helpers.guildFor(user, channel.guild_id);
    requirePerm(user.id, guild, 'manage_channels');
    if (channel.type === 'thread') throw invalid('Only guild channels other than threads take overwrites.');
    return { channel, guild };
  };
  const perms = (value, name) => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((p) => !PERMS.includes(p))) throw invalid(`"${name}" must be a list of view_channel or send_messages.`);
    return [...new Set(value)];
  };
  const announceChange = (channel, guild, before) => {
    const old = snaps.get(guild.id) ?? new Map();
    old.set(channel.id, before);
    snaps.set(guild.id, old);
    refresh(guild.id, true);
    // refresh() diffs every overwritten channel; only this one changed since the last snapshot.
    dispatch('CHANNEL_OVERWRITES_UPDATE', { guild_id: guild.id, channel_id: channel.id, overwrites: overwritesOf(channel.id) }, { guild_id: guild.id, channel_id: channel.id });
  };

  hooks.routes.push({
    method: 'GET', pattern: '/api/channels/:id/overwrites',
    handler({ user, params }) {
      const { channel } = channelFor(user, params.id);
      return [200, channel.guild_id === null ? [] : overwritesOf(channel.id)];
    },
  }, {
    method: 'PUT', pattern: '/api/channels/:id/overwrites/:target',
    handler({ user, params, body }) {
      const { channel, guild } = writable(user, params.id);
      const target = params.target;
      if (!TYPES.includes(body.type)) throw invalid('Unknown overwrite type.');
      const allow = perms(body.allow, 'allow'); const deny = perms(body.deny, 'deny');
      if (allow.some((p) => deny.includes(p))) throw invalid('A permission cannot be both allowed and denied.');
      if (body.type === 'everyone' && target !== guild.id) throw invalid('The everyone target is the guild id.');
      if (body.type === 'role' && !roleExists(guild.id, target)) throw invalid('Unknown role.');
      if (body.type === 'member' && !store.isMember(guild.id, target)) throw invalid('Not a member of this guild.');
      const before = viewers(channel);
      q.put.run(channel.id, target, body.type, JSON.stringify(allow), JSON.stringify(deny));
      announceChange(channel, guild, before);
      return [200, { channel_id: channel.id, target_id: target, type: body.type, allow, deny }];
    },
  }, {
    method: 'DELETE', pattern: '/api/channels/:id/overwrites/:target', opts: { noBody: true },
    handler({ user, params }) {
      const { channel, guild } = writable(user, params.id);
      if (!q.one.get(channel.id, params.target)) return [204];
      const before = viewers(channel);
      q.del.run(channel.id, params.target);
      announceChange(channel, guild, before);
      return [204];
    },
  });
}
