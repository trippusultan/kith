// Welcome screen and join messages (FEATURES.md 3.16.12 and 3.16.13).
// Tables guild_welcome and system_messages; decoration `system: { type: 'member_join', user } | null`.
import { validEmoji } from './reactions.js';

export const LIMITS = { description: 140, entries: 5, entryDescription: 50 };
const SCREEN_TYPES = new Set(['text', 'announcement', 'forum']); // channel types a welcome screen may point at
const SYSTEM_TYPES = new Set(['text', 'announcement']); // channel types join messages may go to
const DEFAULT_SCREEN = () => ({ enabled: false, description: '', channels: [] });
const JOIN = Symbol('member_join'); // private marker: a JSON request body can never carry it, so users cannot forge system messages
const MAX_INT64 = (1n << 63n) - 1n;

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Pure validation of a welcome_screen body. `lookup(id)` returns { type } for a channel of this guild (visible to the editor) or null.
 * Returns the normalised screen, or null when anything is off.
 */
export function parseScreen(input, lookup) {
  if (!plain(input) || typeof input.enabled !== 'boolean') return null;
  const description = input.description === undefined ? '' : input.description;
  if (typeof description !== 'string' || description.trim().length > LIMITS.description) return null;
  const list = input.channels === undefined ? [] : input.channels;
  if (!Array.isArray(list) || list.length > LIMITS.entries) return null;
  const seen = new Set();
  const channels = [];
  for (const e of list) {
    if (!plain(e) || typeof e.channel_id !== 'string' || seen.has(e.channel_id)) return null;
    const d = typeof e.description === 'string' ? e.description.trim() : '';
    if (d.length < 1 || d.length > LIMITS.entryDescription) return null;
    if (e.emoji !== undefined && e.emoji !== null && !validEmoji(e.emoji)) return null;
    const ch = lookup(e.channel_id);
    if (!ch || !SCREEN_TYPES.has(ch.type)) return null;
    seen.add(e.channel_id);
    channels.push({ channel_id: e.channel_id, description: d, emoji: e.emoji ?? null });
  }
  return { enabled: input.enabled, description: description.trim(), channels };
}

export function setup(api) {
  const { db, hooks, bus, helpers, store, HttpError } = api;
  db.exec(`CREATE TABLE IF NOT EXISTS guild_welcome (
    guild_id TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 0, description TEXT NOT NULL DEFAULT '', channels TEXT NOT NULL DEFAULT '[]',
    system_channel_id TEXT, join_messages INTEGER NOT NULL DEFAULT 1)`);
  // message_id has no foreign key on purpose: the welcome checks expect these rows to outlive a deleted channel but go with the guild,
  // so the guild cascades and rows of deleted messages are swept (at start and on MESSAGE_DELETE).
  db.exec(`CREATE TABLE IF NOT EXISTS system_messages (
    message_id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
    type TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE)`);
  db.exec('DELETE FROM system_messages WHERE message_id NOT IN (SELECT id FROM messages)');

  const q = {
    get: db.prepare('SELECT enabled, description, channels, system_channel_id, join_messages FROM guild_welcome WHERE guild_id = ?'),
    touch: db.prepare('INSERT OR IGNORE INTO guild_welcome (guild_id) VALUES (?)'),
    setScreen: db.prepare('UPDATE guild_welcome SET enabled = ?, description = ?, channels = ? WHERE guild_id = ?'),
    setSystem: db.prepare('UPDATE guild_welcome SET system_channel_id = ?, join_messages = ? WHERE guild_id = ?'),
    insSystem: db.prepare('INSERT OR IGNORE INTO system_messages (message_id, guild_id, type, user_id) VALUES (?, ?, ?, ?)'),
    delSystem: db.prepare('DELETE FROM system_messages WHERE message_id = ?'),
  };

  const inGuild = (guildId, id) => {
    if (typeof id !== 'string') return null;
    const ch = store.getChannel(id);
    return ch && ch.guild_id === guildId ? ch : null;
  };
  // The first text channel by position (voice and feature types do not count).
  const defaultChannel = (guildId) => store.listChannels(guildId).find((c) => c.type === 'text') || null;
  const systemChannel = (guildId, configured) => {
    const ch = configured ? inGuild(guildId, configured) : null;
    return ch && SYSTEM_TYPES.has(ch.type) ? ch : defaultChannel(guildId);
  };

  const stateOf = (guildId) => {
    const r = q.get.get(guildId);
    if (!r) return { guild_id: guildId, welcome_screen: DEFAULT_SCREEN(), system_channel_id: null, join_messages: true };
    let channels = [];
    try { channels = JSON.parse(r.channels); } catch { /* corrupt row: show no channels */ }
    channels = (Array.isArray(channels) ? channels : []).filter((e) => { const ch = inGuild(guildId, e?.channel_id); return ch && SCREEN_TYPES.has(ch.type); });
    const sc = r.system_channel_id ? inGuild(guildId, r.system_channel_id) : null;
    return {
      guild_id: guildId,
      welcome_screen: { enabled: !!r.enabled, description: r.description, channels },
      system_channel_id: sc && SYSTEM_TYPES.has(sc.type) ? sc.id : null, // a deleted channel falls back to the default
      join_messages: !!r.join_messages,
    };
  };
  const announce = (guildId) => {
    const s = stateOf(guildId);
    helpers.dispatch('GUILD_WELCOME_UPDATE', s, { guild_id: guildId });
    return s;
  };
  const bad = (code, message) => new HttpError(400, code, message);

  hooks.guildExtras.push((guild) => { const { guild_id, ...extras } = stateOf(guild.id); return extras; });

  hooks.routes.push({
    method: 'GET', pattern: '/api/guilds/:id/welcome', opts: {},
    handler({ user, params }) { return [200, stateOf(helpers.guildFor(user, params.id).id)]; },
  });
  hooks.routes.push({
    method: 'PUT', pattern: '/api/guilds/:id/welcome', opts: {},
    handler({ user, params, body }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_guild');
      const lookup = (id) => { const ch = inGuild(guild.id, id); return ch && helpers.canView(user.id, ch) ? ch : null; };
      const screen = parseScreen(plain(body) ? body.welcome_screen : undefined, lookup);
      if (!screen) throw bad('invalid_welcome', 'The welcome screen needs enabled, a description of at most 140 characters and up to 5 distinct text, announcement or forum channels with a 1 to 50 character description and optional emoji.');
      q.touch.run(guild.id);
      q.setScreen.run(screen.enabled ? 1 : 0, screen.description, JSON.stringify(screen.channels), guild.id);
      return [200, announce(guild.id)];
    },
  });
  hooks.routes.push({
    method: 'PATCH', pattern: '/api/guilds/:id/system', opts: {},
    handler({ user, params, body }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_guild');
      const fail = () => bad('invalid_settings', 'system_channel_id must be a text or announcement channel of this guild or null, and join_messages a boolean.');
      if (!plain(body)) throw fail();
      const cur = q.get.get(guild.id);
      let channel = cur ? cur.system_channel_id : null;
      let join = cur ? cur.join_messages : 1;
      if (body.system_channel_id !== undefined) {
        const id = body.system_channel_id;
        if (id !== null) {
          const ch = inGuild(guild.id, id);
          if (!ch || !SYSTEM_TYPES.has(ch.type) || !helpers.canView(user.id, ch)) throw fail();
        }
        channel = id;
      }
      if (body.join_messages !== undefined) {
        if (typeof body.join_messages !== 'boolean') throw fail();
        join = body.join_messages ? 1 : 0;
      }
      q.touch.run(guild.id);
      q.setSystem.run(channel, join, guild.id);
      return [200, announce(guild.id)];
    },
  });

  // ---- join messages ----
  hooks.afterMessageCreate.push(({ message, guild, body }) => {
    if (body && body[JOIN] && guild) q.insSystem.run(BigInt(message.id), guild.id, 'member_join', body[JOIN]);
  });
  hooks.decorateMessages.push((messages) => {
    const keys = [];
    for (const m of messages) {
      m.system = null;
      if (/^\d{1,19}$/.test(String(m.id)) && BigInt(m.id) <= MAX_INT64) keys.push(BigInt(m.id));
    }
    if (!keys.length) return;
    const rows = db.prepare(`SELECT CAST(s.message_id AS TEXT) AS id, s.type, u.id AS uid, u.username
      FROM system_messages s JOIN users u ON u.id = s.user_id WHERE s.message_id IN (${keys.map(() => '?').join(',')})`).all(...keys);
    if (!rows.length) return;
    const by = new Map(rows.map((r) => [r.id, { type: r.type, user: { id: r.uid, username: r.username } }]));
    for (const m of messages) m.system = by.get(String(m.id)) || null;
  });

  bus.on('dispatch', (e) => {
    try { if (e && e.t === 'MESSAGE_DELETE' && e.d && /^\d{1,19}$/.test(String(e.d.id))) q.delSystem.run(BigInt(e.d.id)); } catch { /* best effort */ }
  });

  const joining = new Set(); // guard against re-entrancy (a feature reacting to our message could re-dispatch a join)
  bus.on('dispatch', (e) => {
    let key = null;
    try {
      if (!e || e.t !== 'GUILD_MEMBER_ADD') return;
      const guildId = e.d && e.d.guild_id !== undefined ? e.d.guild_id : e.guild_id;
      const member = e.d && e.d.member && e.d.member.user;
      if (guildId === undefined || !member || member.id === undefined) return;
      key = `${guildId}:${member.id}`;
      if (joining.has(key)) { key = null; return; }
      joining.add(key);
      const guild = store.getGuild(guildId);
      if (!guild) return;
      const r = q.get.get(guild.id);
      if (r && !r.join_messages) return;
      const channel = systemChannel(guild.id, r && r.system_channel_id);
      if (!channel) return;
      helpers.postMessage({ channel, guild, user: member, body: { [JOIN]: String(member.id) }, content: '', validate: false, allowEmpty: true });
    } catch (err) {
      console.error('parley welcome:', err && err.message);
    } finally {
      if (key) joining.delete(key);
    }
  });
}
