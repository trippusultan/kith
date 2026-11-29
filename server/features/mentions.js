// Decoration `mentions: [user_id]` (FEATURES.md 3.8 and 3.12): `@username` of a guild member or DM participant,
// not preceded or followed by a letter, digit or `_`; the longest matching username wins; each user once.

const WORD = /[\p{L}\p{N}_]/u;
const RUN = /[A-Za-z0-9_.]/;
const MAX_NAME = 32;

const isWord = (ch) => ch !== undefined && ch !== '' && WORD.test(ch);

/**
 * Pure matcher. `byName` maps lowercase username to user id. Returns the mentioned ids in order of first appearance.
 * Cost is linear in the content length times the longest username.
 */
export function findMentions(content, byName) {
  const found = [];
  if (typeof content !== 'string' || byName.size === 0) return found;
  const seen = new Set();
  for (let at = content.indexOf('@'); at !== -1; at = content.indexOf('@', at + 1)) {
    if (at > 0 && isWord(prevChar(content, at))) continue;
    let end = at + 1;
    while (end < content.length && end - at - 1 < MAX_NAME && RUN.test(content[end])) end++;
    for (let stop = end; stop > at + 1; stop--) { // longest first
      const id = byName.get(content.slice(at + 1, stop).toLowerCase());
      if (id === undefined) continue;
      if (isWord(nextChar(content, stop))) continue; // followed by a word character: not this username
      if (!seen.has(id)) { seen.add(id); found.push(id); }
      break;
    }
  }
  return found;
}

// Code-point aware neighbours so an astral letter before `@` counts as a letter.
function prevChar(s, i) {
  const lo = s.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) return s.slice(i - 2, i);
  return s[i - 1];
}
function nextChar(s, i) {
  if (i >= s.length) return undefined;
  const cp = s.codePointAt(i);
  return String.fromCodePoint(cp);
}

const EVERYONE = /(?<![\p{L}\p{N}_])@(?:everyone|here)(?![\p{L}\p{N}_])/iu;
const ROLE = /<@&([A-Za-z0-9_-]{1,40})>/g;
const MAX_ROLES = 25; // distinct role mentions looked at per message

/** Whether the text has a guild-wide @everyone or @here. */
export const hasEveryone = (content) => typeof content === 'string' && content.includes('@') && EVERYONE.test(content);

/** Distinct `<@&id>` ids in order of first appearance (at most MAX_ROLES). */
export function roleTokens(content) {
  const ids = [];
  if (typeof content !== 'string' || !content.includes('<@&')) return ids;
  for (const m of content.matchAll(ROLE)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
    if (ids.length >= MAX_ROLES) break;
  }
  return ids;
}

export function setup(api) {
  const { store, db, hooks, helpers } = api;
  let roleStmt = null; // moderation's roles table may be set up after this feature
  const roleExists = (guildId, id) => {
    if (!roleStmt) {
      try { roleStmt = db.prepare('SELECT 1 FROM roles WHERE id = ? AND guild_id = ?'); } catch { return false; }
    }
    return !!roleStmt.get(id, guildId);
  };

  let dmMembers = null;
  try { dmMembers = db.prepare('SELECT user_id FROM dm_members WHERE channel_id = ?'); } catch { dmMembers = null; } // dms feature absent
  const dmTable = () => {
    if (dmMembers) return dmMembers;
    try { dmMembers = db.prepare('SELECT user_id FROM dm_members WHERE channel_id = ?'); } catch { /* still absent */ }
    return dmMembers;
  };

  // One lookup per channel (and per guild) for a whole batch.
  function namesFor(channelId, cache) {
    if (cache.has(channelId)) return cache.get(channelId);
    const byName = new Map();
    const channel = store.getChannel(channelId);
    if (channel && channel.guild_id) {
      const key = 'g' + channel.guild_id;
      if (!cache.has(key)) {
        const m = new Map();
        for (const member of store.listMembers(channel.guild_id)) m.set(member.user.username.toLowerCase(), member.user.id);
        cache.set(key, m);
      }
      cache.set(channelId, cache.get(key));
      return cache.get(key);
    }
    if (channel && channel.type === 'dm') {
      const stmt = dmTable();
      if (stmt) {
        for (const row of stmt.all(channelId)) {
          const u = store.getUser(row.user_id);
          if (u) byName.set(u.username.toLowerCase(), u.id);
        }
      }
    }
    cache.set(channelId, byName);
    return byName;
  }

  // @everyone/@here need manage_messages (owner included); role mentions need an existing role of this guild.
  function guildWide(m, cache) {
    if (!m.guild_id || typeof m.content !== 'string' || !m.content.includes('@')) return;
    if (hasEveryone(m.content)) {
      const key = 'p' + m.guild_id + ':' + m.author?.id;
      if (!cache.has(key)) {
        const guild = store.getGuild(m.guild_id);
        cache.set(key, !!guild && !!helpers.can(m.author?.id, guild, 'manage_messages'));
      }
      m.mention_everyone = cache.get(key);
    }
    m.mention_roles = roleTokens(m.content).filter((id) => roleExists(m.guild_id, id));
  }

  hooks.decorateMessages.push((messages) => {
    const cache = new Map();
    for (const m of messages) {
      try { m.mentions = findMentions(m.content, namesFor(m.channel_id, cache)); } catch { m.mentions = []; }
      m.mention_everyone = false;
      m.mention_roles = [];
      try { guildWide(m, cache); } catch { /* odd data: leave the defaults */ }
    }
  });
}
