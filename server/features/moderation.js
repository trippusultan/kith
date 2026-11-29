// Moderation (FEATURES.md 3.5): roles and permissions, guild and channel rename/delete, leave and kick.
const PERMS = ['manage_guild', 'manage_channels', 'manage_messages', 'manage_roles', 'manage_emojis', 'kick_members', 'ban_members', 'moderate_members', 'view_audit_log', 'manage_webhooks', 'manage_events', 'manage_threads'];
const COLOR = /^#[0-9a-fA-F]{6}$/;

export function setup({ db, store, bus, hooks, helpers, HttpError, newId }) {
  const { dispatch, text, guildFor, channelFor, requirePerm } = helpers;

  db.exec(`
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT,
  permissions TEXT NOT NULL DEFAULT '[]',
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS roles_by_guild ON roles(guild_id);
CREATE TABLE IF NOT EXISTS member_roles (
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (guild_id, user_id, role_id)
);
CREATE INDEX IF NOT EXISTS member_roles_by_role ON member_roles(role_id);`);

  const q = {
    roles: db.prepare('SELECT * FROM roles WHERE guild_id = ? ORDER BY position, LENGTH(id), id'),
    role: db.prepare('SELECT * FROM roles WHERE id = ? AND guild_id = ?'),
    nextPos: db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM roles WHERE guild_id = ?'),
    insRole: db.prepare('INSERT INTO roles (id, guild_id, name, color, permissions, position) VALUES (?, ?, ?, ?, ?, ?)'),
    updRole: db.prepare('UPDATE roles SET name = ?, color = ?, permissions = ? WHERE id = ?'),
    delRole: db.prepare('DELETE FROM roles WHERE id = ?'),
    assigned: db.prepare('SELECT user_id, role_id FROM member_roles WHERE guild_id = ?'),
    mine: db.prepare('SELECT r.permissions FROM member_roles mr JOIN roles r ON r.id = mr.role_id WHERE mr.guild_id = ? AND mr.user_id = ?'),
    give: db.prepare('INSERT OR IGNORE INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)'),
    take: db.prepare('DELETE FROM member_roles WHERE guild_id = ? AND user_id = ? AND role_id = ?'),
    dropMember: db.prepare('DELETE FROM member_roles WHERE guild_id = ? AND user_id = ?'),
    rename: db.prepare('UPDATE guilds SET name = ? WHERE id = ?'),
    renameChannel: db.prepare('UPDATE channels SET name = ? WHERE id = ?'),
    textCount: db.prepare("SELECT COUNT(*) AS n FROM channels WHERE guild_id = ? AND type = 'text'"),
    children: db.prepare('SELECT id FROM channels WHERE parent_id = ?'),
  };

  const parsePerms = (json) => { try { const a = JSON.parse(json); return Array.isArray(a) ? a.filter((p) => PERMS.includes(p)) : []; } catch { return []; } };
  const toRole = (r) => ({ id: r.id, guild_id: r.guild_id, name: r.name, color: r.color, permissions: parsePerms(r.permissions), position: r.position });
  const rolesOf = (guildId) => q.roles.all(guildId).map(toRole);
  const memberRolesOf = (guildId) => {
    const out = {};
    for (const { user_id, role_id } of q.assigned.all(guildId)) (out[user_id] ??= []).push(role_id);
    return out;
  };
  const announce = (guildId) => dispatch('GUILD_ROLES_UPDATE', { guild_id: guildId, roles: rolesOf(guildId), member_roles: memberRolesOf(guildId) }, { guild_id: guildId });

  hooks.permissions = (userId, guild, perm) => {
    if (guild.owner_id === userId) return true;
    for (const { permissions } of q.mine.all(guild.id, userId)) if (parsePerms(permissions).includes(perm)) return true;
    return false;
  };
  hooks.guildExtras.push((guild) => ({ roles: rolesOf(guild.id), member_roles: memberRolesOf(guild.id) }));

  const audit = (guildId, actorId, action, targetId, details) => bus.emit('audit', { guild_id: guildId, actor_id: actorId, action, target_id: targetId, details });
  const bad = (error, message) => new HttpError(400, error, message);
  const notFound = () => new HttpError(404, 'not_found', 'Not found.');

  // Returns a clean permission list; throws on anything that is not a known permission name.
  const checkPerms = (value) => {
    if (!Array.isArray(value) || value.some((p) => !PERMS.includes(p))) throw bad('invalid_permission', `Permissions must be a list of: ${PERMS.join(', ')}.`);
    return [...new Set(value)];
  };
  const checkColor = (value) => {
    if (value !== null && !(typeof value === 'string' && COLOR.test(value))) throw bad('invalid_color', 'Color must be #rrggbb or null.');
    return value === null ? null : value.toLowerCase();
  };
  // Escalation rule: roles holding manage_roles are the owner's to create, edit, delete and hand out.
  const ownerOnly = (guild, user, perms) => {
    if (user.id !== guild.owner_id && perms.includes('manage_roles')) throw new HttpError(403, 'forbidden', 'Only the owner can manage roles that hold manage_roles.');
  };
  const roleFor = (guild, id) => { const r = q.role.get(id, guild.id); if (!r) throw notFound(); return toRole(r); };
  const manageRoles = (user, id) => { const guild = guildFor(user, id); requirePerm(user.id, guild, 'manage_roles'); return guild; };

  const route = (method, pattern, handler) => hooks.routes.push({ method, pattern, opts: method === 'DELETE' ? { noBody: true } : {}, handler });

  // ---- roles ----
  route('GET', '/api/guilds/:id/roles', ({ user, params }) => [200, rolesOf(guildFor(user, params.id).id)]);

  route('POST', '/api/guilds/:id/roles', ({ user, params, body }) => {
    const guild = manageRoles(user, params.id);
    const name = text(body.name, 32);
    if (name === null) throw bad('invalid_name', 'Name must be 1 to 32 characters.');
    const color = checkColor(body.color === undefined ? null : body.color);
    const permissions = checkPerms(body.permissions === undefined ? [] : body.permissions);
    ownerOnly(guild, user, permissions);
    const id = newId();
    q.insRole.run(id, guild.id, name, color, JSON.stringify(permissions), q.nextPos.get(guild.id).n);
    announce(guild.id);
    audit(guild.id, user.id, 'role_create', id, { name, color, permissions });
    return [201, toRole(q.role.get(id, guild.id))];
  });

  route('PATCH', '/api/guilds/:id/roles/:rid', ({ user, params, body }) => {
    const guild = manageRoles(user, params.id);
    const role = roleFor(guild, params.rid);
    const name = body.name === undefined ? role.name : text(body.name, 32);
    if (name === null) throw bad('invalid_name', 'Name must be 1 to 32 characters.');
    const color = body.color === undefined ? role.color : checkColor(body.color);
    const permissions = body.permissions === undefined ? role.permissions : checkPerms(body.permissions);
    ownerOnly(guild, user, role.permissions);
    ownerOnly(guild, user, permissions);
    q.updRole.run(name, color, JSON.stringify(permissions), role.id);
    announce(guild.id);
    audit(guild.id, user.id, 'role_update', role.id, { name, color, permissions, was: { name: role.name, color: role.color, permissions: role.permissions } });
    return [200, toRole(q.role.get(role.id, guild.id))];
  });

  route('DELETE', '/api/guilds/:id/roles/:rid', ({ user, params }) => {
    const guild = manageRoles(user, params.id);
    const role = roleFor(guild, params.rid);
    ownerOnly(guild, user, role.permissions);
    q.delRole.run(role.id); // member_roles rows cascade
    announce(guild.id);
    audit(guild.id, user.id, 'role_delete', role.id, { name: role.name });
    return [204];
  });

  const assignment = (give) => ({ user, params }) => {
    const guild = manageRoles(user, params.id);
    const role = roleFor(guild, params.rid);
    ownerOnly(guild, user, role.permissions);
    if (!store.isMember(guild.id, params.uid)) throw notFound();
    const { changes } = (give ? q.give : q.take).run(guild.id, params.uid, role.id);
    announce(guild.id);
    if (changes) audit(guild.id, user.id, give ? 'member_role_add' : 'member_role_remove', params.uid, { role_id: role.id, role_name: role.name });
    return [204];
  };
  route('PUT', '/api/guilds/:id/members/:uid/roles/:rid', assignment(true));
  route('DELETE', '/api/guilds/:id/members/:uid/roles/:rid', assignment(false));

  // ---- guild ----
  route('PATCH', '/api/guilds/:id', ({ user, params, body }) => {
    const guild = guildFor(user, params.id);
    requirePerm(user.id, guild, 'manage_guild');
    const name = text(body.name, 100);
    if (name === null) throw bad('invalid_name', 'Name must be 1 to 100 characters.');
    q.rename.run(name, guild.id);
    const next = store.getGuild(guild.id);
    dispatch('GUILD_UPDATE', next, { guild_id: guild.id });
    return [200, next];
  });

  route('DELETE', '/api/guilds/:id', ({ user, params }) => {
    const guild = guildFor(user, params.id);
    if (guild.owner_id !== user.id) throw new HttpError(403, 'forbidden', 'Only the owner can delete a space.');
    const members = store.listMembers(guild.id).map((m) => m.user.id);
    store.deleteGuild(guild.id);
    dispatch('GUILD_DELETE', { id: guild.id }, { user_ids: members });
    return [204];
  });

  // ---- channels ----
  route('PATCH', '/api/channels/:id', ({ user, params, body }) => {
    const { channel, guild } = channelFor(user, params.id);
    if (!guild) throw notFound(); // DMs have no moderators
    requirePerm(user.id, guild, 'manage_channels');
    const name = text(body.name, 100)?.toLowerCase().replace(/\s+/g, '-');
    if (!name) throw bad('invalid_name', 'Name must be 1 to 100 characters.');
    q.renameChannel.run(name, channel.id);
    const next = store.getChannel(channel.id);
    dispatch('CHANNEL_UPDATE', next, { guild_id: guild.id });
    return [200, next];
  });

  route('DELETE', '/api/channels/:id', ({ user, params }) => {
    const { channel, guild } = channelFor(user, params.id);
    if (!guild) throw notFound();
    requirePerm(user.id, guild, 'manage_channels');
    if (channel.type === 'text' && q.textCount.get(guild.id).n <= 1) throw bad('last_channel', 'A guild needs at least one text channel.');
    const gone = { name: channel.name, type: channel.type };
    for (const { id } of q.children.all(channel.id)) { // threads of the channel go with it
      if (store.deleteChannel(id)) dispatch('CHANNEL_DELETE', { id, guild_id: guild.id }, { guild_id: guild.id });
    }
    store.deleteChannel(channel.id);
    dispatch('CHANNEL_DELETE', { id: channel.id, guild_id: guild.id }, { guild_id: guild.id });
    audit(guild.id, user.id, 'channel_delete', channel.id, gone);
    return [204];
  });

  // ---- leave and kick ----
  const remove = (guild, userId, actor, action) => {
    const user = store.getUser(userId);
    store.removeMember(guild.id, userId);
    q.dropMember.run(guild.id, userId);
    dispatch('GUILD_MEMBER_REMOVE', { guild_id: guild.id, user }, { guild_id: guild.id });
    dispatch('GUILD_DELETE', { id: guild.id }, { user_ids: [userId] });
    audit(guild.id, actor, action, userId, { username: user?.username ?? null });
  };
  route('DELETE', '/api/guilds/:id/members/:uid', ({ user, params }) => {
    const guild = guildFor(user, params.id);
    if (params.uid === '@me') {
      if (guild.owner_id === user.id) throw bad('owner_cannot_leave', 'The owner cannot leave; delete the guild instead.');
      remove(guild, user.id, user.id, 'member_leave');
      return [204];
    }
    requirePerm(user.id, guild, 'kick_members');
    if (params.uid === guild.owner_id || params.uid === user.id) throw bad('invalid_target', 'That member cannot be kicked.');
    if (!store.isMember(guild.id, params.uid)) throw notFound();
    remove(guild, params.uid, user.id, 'member_kick');
    return [204];
  });
}
