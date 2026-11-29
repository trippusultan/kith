// AutoMod (FEATURES.md 3.16.11 and 3.16.13): per-guild rules that block, flag or time out messages.
// Matching is plain string scanning (indexOf plus boundary checks): no keyword ever reaches a RegExp, so there is nothing to backtrack.
import { findMentions } from './mentions.js';

export const TRIGGERS = ['keyword', 'mention_spam', 'links'];
export const MAX_RULES = 10;
export const DEFAULT_BLOCK_TEXT = "Your message was blocked by this guild's rules.";
const MAX_LIST = 50;
const MAX_WORD = 60;
const MAX_EXEMPT = 100;
const MAX_ID = 64;
const MAX_INT64 = (1n << 63n) - 1n;

// ---------------------------------------------------------------- pure matching

const WORD = /[\p{L}\p{N}_]/u;
const isWord = (ch) => ch !== '' && WORD.test(ch);
// Code-point aware neighbours, so an astral letter next to a keyword still counts as a letter.
const charBefore = (s, i) => {
  if (i <= 0) return '';
  const lo = s.charCodeAt(i - 1);
  return lo >= 0xdc00 && lo <= 0xdfff && i >= 2 ? s.slice(i - 2, i) : s[i - 1];
};
const charAfter = (s, i) => (i >= s.length ? '' : String.fromCodePoint(s.codePointAt(i)));

/** Index of the first occurrence of `term` in `hay` at or after `from` (whole word when asked), else -1. Both must already be lowercase. */
export function indexOfTerm(hay, term, wholeWord, from = 0) {
  if (!term) return -1;
  for (let i = hay.indexOf(term, from); i !== -1; i = hay.indexOf(term, i + 1)) {
    if (!wholeWord || (!isWord(charBefore(hay, i)) && !isWord(charAfter(hay, i + term.length)))) return i;
  }
  return -1;
}

/** `*` at either end means substring; otherwise a whole word. Returns { term, substring } (term lowercase) or null when nothing is left. */
export function parseKeyword(raw) {
  if (typeof raw !== 'string') return null;
  let t = raw.trim().toLowerCase();
  const substring = t.startsWith('*') || t.endsWith('*');
  while (t.startsWith('*')) t = t.slice(1);
  while (t.endsWith('*')) t = t.slice(0, -1);
  t = t.trim();
  return t ? { term: t, substring } : null;
}

/** Lowercase `text` with every whole-word occurrence of an allow-list entry replaced by a space. */
export function removeAllowed(text, allowList) {
  let hay = String(text).toLowerCase();
  const terms = [...new Set((allowList || []).filter((w) => typeof w === 'string').map((w) => w.trim().toLowerCase()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  for (const term of terms) {
    let out = '';
    let pos = 0;
    for (let i = indexOfTerm(hay, term, true, pos); i !== -1; i = indexOfTerm(hay, term, true, pos)) {
      out += hay.slice(pos, i) + ' ';
      pos = i + term.length;
    }
    if (pos > 0) hay = out + hay.slice(pos);
  }
  return hay;
}

/** Whether `content` contains one of `keywords` once allow-listed words are removed. */
export function matchKeywords(content, keywords, allowList = []) {
  if (typeof content !== 'string' || !Array.isArray(keywords) || keywords.length === 0) return false;
  const hay = removeAllowed(content, allowList);
  for (const raw of keywords) {
    const k = parseKeyword(raw);
    if (k && indexOfTerm(hay, k.term, !k.substring) !== -1) return true;
  }
  return false;
}

const URL_STOP = /[\s/?#<>"'`\\|^{}]/;
const HOST_TAIL = /[.,;:!?)\]}]/;

function hostOf(authority) {
  let a = authority.slice(authority.lastIndexOf('@') + 1); // drop user:pass@
  if (a.startsWith('[')) { const end = a.indexOf(']'); a = end === -1 ? a : a.slice(0, end + 1); } else { const colon = a.indexOf(':'); if (colon !== -1) a = a.slice(0, colon); }
  while (a.length && HOST_TAIL.test(a[a.length - 1]) && !a.endsWith(']')) a = a.slice(0, -1);
  return a;
}

/** Lowercase hosts of every http:// or https:// URL in `content` (scheme case-insensitive, port, path and credentials dropped). */
export function linkHosts(content) {
  const hosts = [];
  if (typeof content !== 'string') return hosts;
  const s = content.toLowerCase();
  let pos = 0;
  for (let i = s.indexOf('http', pos); i !== -1; i = s.indexOf('http', pos)) {
    let j = i + 4;
    if (s[j] === 's') j++;
    if (!s.startsWith('://', j)) { pos = i + 4; continue; }
    j += 3;
    let k = j;
    while (k < s.length && !URL_STOP.test(s[k])) k++;
    const host = hostOf(s.slice(j, k));
    if (host) hosts.push(host);
    pos = Math.max(k, i + 4);
  }
  return hosts;
}

/** Normalised allow-list host: lowercase, no scheme, path, port or leading `*.` / dot. */
export function normalizeHost(raw) {
  let h = String(raw).trim().toLowerCase();
  const scheme = h.indexOf('://');
  if (scheme !== -1) h = h.slice(scheme + 3);
  h = h.split(/[/?#]/, 1)[0];
  h = hostOf(h);
  while (h.startsWith('*') || h.startsWith('.')) h = h.slice(1);
  return h;
}

/** The host itself or a real subdomain of an allowed host (`example.com.evil.org` and `notexample.com` are neither). */
export function hostAllowed(host, allowList) {
  for (const raw of allowList || []) {
    const a = normalizeHost(raw);
    if (a && (host === a || host.endsWith('.' + a))) return true;
  }
  return false;
}

/** Whether `content` has a URL whose host is not on the allow list. */
export function matchLinks(content, allowList = []) {
  return linkHosts(content).some((host) => !hostAllowed(host, allowList));
}

const ROLE_TOKEN = /<@&([A-Za-z0-9_-]{1,40})>/g;
const EVERYONE_TOKEN = /(?<![\p{L}\p{N}_])@(everyone|here)(?![\p{L}\p{N}_])/giu;

/**
 * Distinct mentions in `content`: guild members by `@username` (`byName` maps lowercase username to user id, or is a function
 * returning that map), plus `@everyone`, `@here` and each `<@&roleId>`; everyone and here count separately.
 */
export function countMentions(content, byName) {
  if (typeof content !== 'string' || !content.includes('@')) return 0;
  const seen = new Set();
  const names = typeof byName === 'function' ? byName() : byName;
  if (names && names.size) for (const id of findMentions(content, names)) seen.add('u:' + id);
  for (const m of content.matchAll(EVERYONE_TOKEN)) seen.add('e:' + m[1].toLowerCase());
  for (const m of content.matchAll(ROLE_TOKEN)) seen.add('r:' + m[1]);
  return seen.size;
}

/** Does `rule` (enabled or not) fire for `content`? `byName` as for countMentions. */
export function ruleMatches(rule, content, byName) {
  if (!rule || typeof content !== 'string') return false;
  if (rule.trigger === 'keyword') return matchKeywords(content, rule.keywords, rule.allow_list);
  if (rule.trigger === 'links') return matchLinks(content, rule.allow_list);
  if (rule.trigger === 'mention_spam') return Number.isInteger(rule.mention_limit) && countMentions(content, byName) > rule.mention_limit;
  return false;
}

// ---------------------------------------------------------------- pure validation

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function wordList(v) {
  if (!Array.isArray(v) || v.length > MAX_LIST) return null;
  const out = [];
  for (const w of v) {
    if (typeof w !== 'string') return null;
    const t = w.trim();
    if (t.length < 1 || t.length > MAX_WORD) return null;
    out.push(t);
  }
  return out;
}

function idList(v) {
  if (!Array.isArray(v) || v.length > MAX_EXEMPT) return null;
  const out = [];
  for (const id of v) {
    if (typeof id !== 'string' || id.length < 1 || id.length > MAX_ID) return null;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Validates an actions list; `channelOk(id)` says whether an alert channel is a text channel of the guild. Returns the clean list or null. */
export function parseActions(v, channelOk) {
  if (!Array.isArray(v) || v.length < 1 || v.length > 3) return null;
  const out = [];
  for (const a of v) {
    if (!isObj(a)) return null;
    if (a.type === 'block') {
      const message = a.message === undefined || a.message === null ? '' : a.message;
      if (typeof message !== 'string' || message.trim().length > 150) return null;
      out.push({ type: 'block', message: message.trim() });
    } else if (a.type === 'alert') {
      if (typeof a.channel_id !== 'string' || !a.channel_id || !channelOk(a.channel_id)) return null;
      out.push({ type: 'alert', channel_id: a.channel_id });
    } else if (a.type === 'timeout') {
      if (!Number.isInteger(a.seconds) || a.seconds < 60 || a.seconds > 604800) return null;
      out.push({ type: 'timeout', seconds: a.seconds });
    } else return null;
  }
  return out;
}

/**
 * Builds the stored fields of a rule from a request body. `current` is the existing rule for a PATCH (only the fields sent are
 * checked) or null for a create (name, trigger and actions are required). Returns the fields or null when anything is invalid.
 */
export function parseRule(body, current, channelOk = () => false) {
  if (!isObj(body)) return null;
  const has = (k) => body[k] !== undefined;
  const out = current
    ? { name: current.name, enabled: current.enabled, trigger: current.trigger, keywords: current.keywords, allow_list: current.allow_list, mention_limit: current.mention_limit, actions: current.actions, exempt_roles: current.exempt_roles, exempt_channels: current.exempt_channels }
    : { name: null, enabled: true, trigger: null, keywords: [], allow_list: [], mention_limit: null, actions: null, exempt_roles: [], exempt_channels: [] };
  if (has('name') || !current) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (name.length < 1 || name.length > 100) return null;
    out.name = name;
  }
  if (has('enabled')) { if (typeof body.enabled !== 'boolean') return null; out.enabled = body.enabled; }
  if (has('trigger') || !current) { if (!TRIGGERS.includes(body.trigger)) return null; out.trigger = body.trigger; }
  if (has('keywords')) { out.keywords = wordList(body.keywords); if (!out.keywords) return null; }
  if (has('allow_list')) { out.allow_list = wordList(body.allow_list); if (!out.allow_list) return null; }
  if (has('exempt_roles')) { out.exempt_roles = idList(body.exempt_roles); if (!out.exempt_roles) return null; }
  if (has('exempt_channels')) { out.exempt_channels = idList(body.exempt_channels); if (!out.exempt_channels) return null; }
  if (has('actions') || !current) { out.actions = parseActions(body.actions, channelOk); if (!out.actions) return null; }
  if (out.trigger === 'mention_spam') {
    const limit = has('mention_limit') ? body.mention_limit : out.mention_limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return null;
    out.mention_limit = limit;
  } else out.mention_limit = null;
  return out;
}

// ---------------------------------------------------------------- server

const parseJson = (s, fallback) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : fallback; } catch { return fallback; } };
const toRule = (r) => ({
  id: r.id, guild_id: r.guild_id, name: r.name, enabled: !!r.enabled, trigger: r.trigger,
  keywords: parseJson(r.keywords, []), allow_list: parseJson(r.allow_list, []), mention_limit: r.mention_limit ?? null,
  actions: parseJson(r.actions, []), exempt_roles: parseJson(r.exempt_roles, []), exempt_channels: parseJson(r.exempt_channels, []),
});
const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);

export function setup({ db, store, hooks, helpers, HttpError, newId }) {
  const { dispatch, guildFor, requirePerm, can, postMessage } = helpers;

  db.exec(`
CREATE TABLE IF NOT EXISTS automod_rules (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  trigger TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  allow_list TEXT NOT NULL DEFAULT '[]',
  mention_limit INTEGER,
  actions TEXT NOT NULL DEFAULT '[]',
  exempt_roles TEXT NOT NULL DEFAULT '[]',
  exempt_channels TEXT NOT NULL DEFAULT '[]',
  creator_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS automod_rules_by_guild ON automod_rules(guild_id);
CREATE TABLE IF NOT EXISTS automod_alerts (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  guild_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  rule_name TEXT NOT NULL,
  user_id TEXT NOT NULL,
  source_channel_id TEXT NOT NULL,
  content TEXT NOT NULL,
  blocked INTEGER NOT NULL DEFAULT 0
);`);

  const q = {
    list: db.prepare('SELECT * FROM automod_rules WHERE guild_id = ? ORDER BY rowid'),
    get: db.prepare('SELECT * FROM automod_rules WHERE id = ? AND guild_id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM automod_rules WHERE guild_id = ?'),
    insert: db.prepare('INSERT INTO automod_rules (id, guild_id, name, enabled, trigger, keywords, allow_list, mention_limit, actions, exempt_roles, exempt_channels, creator_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    update: db.prepare('UPDATE automod_rules SET name = ?, enabled = ?, trigger = ?, keywords = ?, allow_list = ?, mention_limit = ?, actions = ?, exempt_roles = ?, exempt_channels = ?  WHERE id = ?'),
    remove: db.prepare('DELETE FROM automod_rules WHERE id = ?'),
    putAlert: db.prepare('INSERT OR REPLACE INTO automod_alerts (message_id, guild_id, rule_id, rule_name, user_id, source_channel_id, content, blocked) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  };
  // Tables of optional neighbours (moderation, bans) may be created after this feature: prepare on first use, never cache a miss.
  const lazy = (sql) => { let stmt = null; return () => { if (!stmt) { try { stmt = db.prepare(sql); } catch { return null; } } return stmt; }; };
  const memberRoleStmt = lazy('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?');
  const timeoutGet = lazy('SELECT until FROM timeouts WHERE guild_id = ? AND user_id = ?');
  const timeoutPut = lazy('INSERT OR REPLACE INTO timeouts (guild_id, user_id, until) VALUES (?, ?, ?)');

  const bad = (message) => new HttpError(400, 'invalid_rule', message);
  const rulesOf = (guildId) => q.list.all(guildId).map(toRule);
  const channelOkFor = (guildId) => (id) => { const c = store.getChannel(id); return !!c && c.guild_id === guildId && c.type === 'text'; };

  // ---- routes ----
  const route = (method, pattern, handler) => hooks.routes.push({ method, pattern, opts: method === 'DELETE' ? { noBody: true } : {}, handler });
  const manage = (user, id) => { const guild = guildFor(user, id); requirePerm(user.id, guild, 'manage_guild'); return guild; };

  // The rule list is for people who can edit it: the owner and every member whose roles grant manage_guild.
  const announce = (guild) => {
    const ids = store.listMembers(guild.id).map((m) => m.user.id).filter((id) => can(id, guild, 'manage_guild'));
    dispatch('AUTOMOD_RULES_UPDATE', { guild_id: guild.id, rules: rulesOf(guild.id) }, { user_ids: ids });
  };
  const ruleFor = (guild, id) => { const row = q.get.get(id, guild.id); if (!row) throw new HttpError(404, 'not_found', 'Not found.'); return toRule(row); };
  const columns = (f) => [f.name, f.enabled ? 1 : 0, f.trigger, JSON.stringify(f.keywords), JSON.stringify(f.allow_list), f.mention_limit, JSON.stringify(f.actions), JSON.stringify(f.exempt_roles), JSON.stringify(f.exempt_channels)];

  route('GET', '/api/guilds/:id/automod/rules', ({ user, params }) => [200, rulesOf(manage(user, params.id).id)]);

  route('POST', '/api/guilds/:id/automod/rules', ({ user, params, body }) => {
    const guild = manage(user, params.id);
    const fields = parseRule(body, null, channelOkFor(guild.id));
    if (!fields) throw bad('The rule needs a name (1 to 100 characters), a trigger, up to 50 keywords and allowed words of 1 to 60 characters, a mention limit of 1 to 50 for mention spam, and 1 to 3 valid actions.');
    if (q.count.get(guild.id).n >= MAX_RULES) throw new HttpError(400, 'limit_reached', `A space can have at most ${MAX_RULES} AutoMod rules.`);
    const id = newId();
    q.insert.run(id, guild.id, ...columns(fields), user.id, new Date().toISOString());
    announce(guild);
    return [201, toRule(q.get.get(id, guild.id))];
  });

  route('PATCH', '/api/guilds/:id/automod/rules/:rid', ({ user, params, body }) => {
    const guild = manage(user, params.id);
    const current = ruleFor(guild, params.rid);
    const fields = parseRule(body, current, channelOkFor(guild.id));
    if (!fields) throw bad('Those rule settings are not valid.');
    q.update.run(...columns(fields), current.id);
    announce(guild);
    return [200, toRule(q.get.get(current.id, guild.id))];
  });

  route('DELETE', '/api/guilds/:id/automod/rules/:rid', ({ user, params }) => {
    const guild = manage(user, params.id);
    q.remove.run(ruleFor(guild, params.rid).id);
    announce(guild);
    return [204];
  });

  // ---- enforcement ----
  const alertPending = new WeakMap(); // alert message body -> what to record once the message exists
  const deferred = new WeakMap(); // original message body -> { hits, content }: alerts and timeouts of messages that go through

  const namesOf = (guildId) => {
    const map = new Map();
    for (const m of store.listMembers(guildId)) map.set(m.user.username.toLowerCase(), m.user.id);
    return map;
  };

  const exemptEverywhere = (guild, user) => guild.owner_id === user.id || can(user.id, guild, 'manage_guild');
  const exemptHere = (rule, channel, roleIds) => {
    if (rule.exempt_channels.includes(channel.id) || (channel.parent_id && rule.exempt_channels.includes(channel.parent_id))) return true;
    return rule.exempt_roles.length > 0 && roleIds().some((r) => rule.exempt_roles.includes(r));
  };

  function timeoutMember(guild, user, seconds) {
    const get = timeoutGet(); const put = timeoutPut();
    if (!get || !put || !store.isMember(guild.id, user.id)) return; // no bans feature: nothing can enforce a timeout
    let until = Date.now() + seconds * 1000;
    const row = get.get(guild.id, user.id);
    const existing = row ? Date.parse(row.until) : NaN;
    if (existing >= until) return; // never shorten an existing timeout
    until = Math.max(until, Number.isFinite(existing) ? existing : 0);
    const iso = new Date(until).toISOString();
    put.run(guild.id, user.id, iso);
    dispatch('GUILD_MEMBER_UPDATE', { guild_id: guild.id, user_id: user.id, timeout_until: iso }, { guild_id: guild.id });
  }

  function postAlert(rule, action, { guild, channel, user, content, blocked }) {
    const target = store.getChannel(action.channel_id);
    if (!target || target.guild_id !== guild.id || target.type !== 'text') return;
    const body = {};
    alertPending.set(body, { rule, source: channel.id, user_id: user.id, content, blocked, guild_id: guild.id });
    try { postMessage({ channel: target, guild, user, body, content: '', validate: false, allowEmpty: true }); } finally { alertPending.delete(body); }
  }

  // Alerts first (in rule order), then timeouts. One failing action never stops the others.
  function perform(hits, ctx) {
    for (const rule of hits) {
      for (const action of rule.actions) {
        try {
          if (action.type === 'alert') postAlert(rule, action, ctx);
          else if (action.type === 'timeout') timeoutMember(ctx.guild, ctx.user, action.seconds);
        } catch (err) { console.error('parley automod action failed:', err && err.message); }
      }
    }
  }

  hooks.validateMessage.push(({ user, channel, guild, body, draft }) => {
    if (!guild || !channel || !user || !draft) return;
    let hits; let blocker;
    try {
      const rules = rulesOf(guild.id).filter((r) => r.enabled);
      if (!rules.length) return;
      let names = null;
      const byName = () => (names ??= namesOf(guild.id));
      hits = rules.filter((r) => ruleMatches(r, draft.content, byName));
      if (!hits.length || exemptEverywhere(guild, user)) return;
      let roleIds = null;
      const mine = () => (roleIds ??= (memberRoleStmt()?.all(guild.id, user.id) ?? []).map((r) => r.role_id));
      hits = hits.filter((r) => !exemptHere(r, channel, mine));
      if (!hits.length) return;
      blocker = hits.find((r) => r.actions.some((a) => a.type === 'block'));
    } catch (err) { console.error('parley automod check failed:', err && err.message); return; }
    const ctx = { guild, channel, user, content: draft.content, blocked: !!blocker };
    if (blocker) {
      perform(hits, ctx);
      const text = blocker.actions.find((a) => a.type === 'block').message || DEFAULT_BLOCK_TEXT;
      throw new HttpError(400, 'automod_blocked', text);
    }
    if (body !== null && typeof body === 'object') deferred.set(body, { hits, ctx }); // acts once the message really exists
    else perform(hits, ctx);
  });

  hooks.afterMessageCreate.push(({ message, user, channel, guild, body }) => {
    if (body === null || typeof body !== 'object') return;
    const alert = alertPending.get(body);
    if (alert) {
      const id = key(message.id);
      if (id !== null) q.putAlert.run(id, alert.guild_id, alert.rule.id, alert.rule.name, alert.user_id, alert.source, alert.content, alert.blocked ? 1 : 0);
      return;
    }
    const todo = deferred.get(body);
    if (!todo) return;
    deferred.delete(body);
    perform(todo.hits, { ...todo.ctx, guild, channel, user, content: message.content });
  });

  hooks.decorateMessages.push((messages) => {
    const keys = [];
    for (const m of messages) { m.automod_alert = null; const k = key(m.id); if (k !== null) keys.push(k); }
    if (!keys.length) return;
    const rows = db.prepare(`SELECT CAST(message_id AS TEXT) AS id, rule_id, rule_name, user_id, source_channel_id, content, blocked FROM automod_alerts WHERE message_id IN (${keys.map(() => '?').join(',')})`).all(...keys);
    if (!rows.length) return;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const users = new Map();
    for (const m of messages) {
      const r = byId.get(String(m.id));
      if (!r) continue;
      if (!users.has(r.user_id)) users.set(r.user_id, store.getUser(r.user_id));
      m.automod_alert = { rule_id: r.rule_id, rule_name: r.rule_name, user: users.get(r.user_id) ?? { id: r.user_id, username: 'Unknown user' }, channel_id: r.source_channel_id, content: r.content, blocked: !!r.blocked };
    }
  });
}
