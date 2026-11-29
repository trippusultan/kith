// Hearth (FEATURES.md 3.17): Kith's own membership. There are no payments: an admin of this server (config
// `hearth.admins`, a list of usernames) mints single-use codes, and redeeming one starts a membership or extends it by the
// code's days. Members get longer messages, bigger files and more storage (through hooks.limits), custom emoji from any of
// their spaces in every space and DM, and a badge. Emoji are resolved when a message is sent or edited and stored with it,
// so a message keeps its emoji after the membership ends.
import crypto from 'node:crypto';

const MB = 1024 * 1024;
const DAY = 86400000;
export const BASE = { messageLength: 2000, uploadBytes: 67 * MB, uploadQuota: 500 * MB };
export const PERKS = { messageLength: 4000, uploadBytes: 200 * MB, uploadQuota: 1024 * MB };
export const CODE_RE = /^HEARTH-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/;
export const TOKEN_RE = /<:([a-z0-9_]{2,32}):(\d{1,20})>/g;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MAX_FAILS = 10; // wrong codes per user per hour

/** A fresh code, 60 random bits: HEARTH-XXXX-XXXX-XXXX in base32. */
export function newCode() {
  const bytes = crypto.randomBytes(12);
  const chars = [...bytes].map((b) => B32[b & 31]).join('');
  return `HEARTH-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/** What a person typed, as a code: case and spaces do not matter, and the HEARTH- prefix may be left off. */
export function normCode(input) {
  if (typeof input !== 'string') return null;
  let s = input.toUpperCase().replace(/\s+/g, '');
  if (!s.startsWith('HEARTH-')) s = 'HEARTH-' + s;
  return CODE_RE.test(s) ? s : null;
}

/** The new end date: `days` from the current end if it is still ahead, else from now. */
export function extendUntil(until, days, now = Date.now()) {
  const from = until && Date.parse(until) > now ? Date.parse(until) : now;
  return new Date(from + days * DAY).toISOString();
}

/** The distinct `<:name:id>` tokens in a message, in order. */
export function emojiTokens(content) {
  const seen = new Map();
  for (const m of String(content ?? '').matchAll(TOKEN_RE)) if (!seen.has(m[2])) seen.set(m[2], m[1]);
  return [...seen].map(([id, name]) => ({ id, name }));
}

export function setup(api) {
  const { db, store, hooks, helpers, HttpError, config } = api;
  const admins = new Set((Array.isArray(config.admins) ? config.admins : []).filter((n) => typeof n === 'string').map((n) => n.toLowerCase()));
  db.exec(`
    CREATE TABLE IF NOT EXISTS hearth_members (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, since TEXT NOT NULL, until TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hearth_codes (
      code TEXT PRIMARY KEY, days INTEGER NOT NULL, created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL, redeemed_by TEXT REFERENCES users(id) ON DELETE SET NULL, redeemed_at TEXT,
      revoked_at TEXT);
    CREATE TABLE IF NOT EXISTS hearth_message_emojis (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, emojis TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hearth_admin_pins (
      name TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);`);

  const now = () => new Date().toISOString();
  const memberQ = db.prepare('SELECT since, until FROM hearth_members WHERE user_id = ?');
  const status = (userId) => {
    const row = memberQ.get(userId);
    const active = !!row && Date.parse(row.until) > Date.now();
    return { active, since: row?.since ?? null, until: row?.until ?? null };
  };
  // An admin name belongs to the first account seen with it: that account stays an admin if it is renamed, and someone
  // who later takes the old name does not become one. Deleting the account frees the name again.
  const pinQ = db.prepare('SELECT user_id FROM hearth_admin_pins WHERE name = ?');
  const pinIns = db.prepare('INSERT OR IGNORE INTO hearth_admin_pins (name, user_id) VALUES (?, ?)');
  const isAdmin = (user) => {
    if (!user) return false;
    for (const name of admins) {
      const pin = pinQ.get(name);
      if (pin) { if (pin.user_id === user.id) return true; continue; }
      if (String(user.username).toLowerCase() === name) { pinIns.run(name, user.id); return pinQ.get(name)?.user_id === user.id; }
    }
    return false;
  };
  const mine = (user) => {
    const s = status(user.id);
    return { ...s, admin: isAdmin(user), perks: s.active ? PERKS : BASE, base_perks: BASE, member_perks: PERKS };
  };
  const requireAdmin = (user) => { if (!isAdmin(user)) throw new HttpError(403, 'forbidden', 'Only an admin of this server can do that.'); };

  // ---- perks ----
  hooks.limits.push((user, key) => (key in PERKS && status(user.id).active ? PERKS[key] : undefined));

  // ---- who shows a badge ----
  const guildMembersQ = db.prepare(`SELECT h.user_id FROM hearth_members h JOIN members m ON m.user_id = h.user_id
    WHERE m.guild_id = ? AND h.until > ?`);
  const guildsOfQ = db.prepare('SELECT guild_id FROM members WHERE user_id = ?');
  hooks.ready.push((user) => ({ hearth: mine(user) }));
  hooks.guildExtras.push((guild) => ({ hearth_member_ids: guildMembersQ.all(guild.id, now()).map((r) => r.user_id) }));
  // Everyone who shares a space with the user, and the user themself, learns the new state.
  const announce = (userId) => {
    const s = status(userId);
    const d = { user_id: userId, active: s.active, until: s.until };
    for (const { guild_id } of guildsOfQ.all(userId)) helpers.dispatch('HEARTH_MEMBER_UPDATE', d, { guild_id });
    const user = store.getUser(userId);
    if (user) helpers.dispatch('HEARTH_UPDATE', mine(user), { user_ids: [userId] });
  };

  // ---- emoji from any of the author's spaces ----
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  let emojiQ = null;
  const emojiRow = (id) => {
    if (!emojiQ) {
      if (!hasTable('emojis') || !hasTable('attachments')) return null;
      emojiQ = db.prepare(`SELECT e.id, e.guild_id, e.name, e.attachment_id, a.filename FROM emojis e
        JOIN attachments a ON a.id = e.attachment_id WHERE e.id = ?`);
    }
    return emojiQ.get(id) ?? null;
  };
  const saveEmojis = db.prepare('INSERT INTO hearth_message_emojis (message_id, emojis) VALUES (?, ?) ON CONFLICT(message_id) DO UPDATE SET emojis = excluded.emojis');
  const dropEmojis = db.prepare('DELETE FROM hearth_message_emojis WHERE message_id = ?');
  const priorEmojis = db.prepare('SELECT emojis FROM hearth_message_emojis WHERE message_id = ?');
  // An edit keeps emoji already stored for tokens still in the text, so a lapsed member's old messages keep their images.
  const resolve = ({ message, user }) => {
    const tokens = emojiTokens(message.content);
    const still = new Set(tokens.map((t) => t.name + ':' + t.id));
    const found = JSON.parse(priorEmojis.get(Number(message.id))?.emojis ?? '[]').filter((e) => still.has(e.name + ':' + e.id));
    if (tokens.length && status(user.id).active) {
      for (const t of tokens) {
        const row = emojiRow(t.id);
        if (row && row.name === t.name && store.isMember(row.guild_id, user.id) && !found.some((e) => e.id === row.id)) {
          found.push({ id: row.id, name: row.name, url: `/api/attachments/${row.attachment_id}/${encodeURIComponent(row.filename)}` });
        }
      }
    }
    if (found.length) saveEmojis.run(Number(message.id), JSON.stringify(found));
    else dropEmojis.run(Number(message.id));
  };
  hooks.afterMessageCreate.push(resolve);
  hooks.afterMessageUpdate.push(resolve);

  hooks.decorateMessages.push((messages) => {
    if (!messages.length) return;
    const ids = messages.map((m) => Number(m.id));
    const byId = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const rows = db.prepare(`SELECT message_id, emojis FROM hearth_message_emojis WHERE message_id IN (${part.map(() => '?').join(',')})`).all(...part);
      for (const r of rows) byId.set(String(r.message_id), JSON.parse(r.emojis));
    }
    const members = new Map();
    const active = (id) => { if (!members.has(id)) members.set(id, status(id).active); return members.get(id); };
    for (const m of messages) {
      if (byId.has(String(m.id))) m.hearth_emojis = byId.get(String(m.id));
      if (m.author?.id && active(m.author.id)) m.author.hearth = true;
    }
  });

  // ---- routes ----
  const upsertMember = db.prepare(`INSERT INTO hearth_members (user_id, since, until) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET until = excluded.until,
      since = CASE WHEN hearth_members.until > ? THEN hearth_members.since ELSE excluded.since END`);
  const grant = (userId, days) => {
    const t = now();
    upsertMember.run(userId, t, extendUntil(memberQ.get(userId)?.until, days), t);
  };
  const daysOf = (v) => {
    if (!Number.isInteger(v) || v < 1 || v > 3650) throw new HttpError(400, 'invalid_days', '"days" must be a whole number from 1 to 3650.');
    return v;
  };
  const userNamed = (name) => {
    const found = typeof name === 'string' ? store.getUserByUsername(name.trim()) : null;
    if (!found) throw new HttpError(404, 'unknown_user', 'No one has that username.');
    return found;
  };

  const fails = new Map(); // user id -> times of recent wrong codes
  const codeQ = db.prepare('SELECT * FROM hearth_codes WHERE code = ?');
  const useCode = db.prepare('UPDATE hearth_codes SET redeemed_by = ?, redeemed_at = ? WHERE code = ? AND redeemed_by IS NULL AND revoked_at IS NULL');
  const insertCode = db.prepare('INSERT INTO hearth_codes (code, days, created_by, created_at) VALUES (?, ?, ?, ?)');
  const listCodes = db.prepare(`SELECT c.code, c.days, c.created_at, c.redeemed_at, c.revoked_at, u.username AS redeemed_by
    FROM hearth_codes c LEFT JOIN users u ON u.id = c.redeemed_by ORDER BY c.created_at DESC, c.code LIMIT 200`);
  const revokeCode = db.prepare('UPDATE hearth_codes SET revoked_at = ? WHERE code = ? AND redeemed_by IS NULL AND revoked_at IS NULL');
  const endMember = db.prepare('UPDATE hearth_members SET until = ? WHERE user_id = ? AND until > ?');
  const present = (r) => ({ code: r.code, days: r.days, created_at: r.created_at, redeemed_by: r.redeemed_by ?? null,
    redeemed_at: r.redeemed_at ?? null, revoked_at: r.revoked_at ?? null, state: r.revoked_at ? 'revoked' : r.redeemed_at ? 'redeemed' : 'unused' });

  hooks.routes.push(
    { method: 'GET', pattern: '/api/users/@me/hearth', opts: {}, handler: ({ user }) => [200, mine(user)] },
    {
      method: 'POST', pattern: '/api/hearth/redeem', opts: {},
      handler: ({ user, body }) => {
        const recent = (fails.get(user.id) ?? []).filter((t) => Date.now() - t < 3600000);
        if (recent.length >= MAX_FAILS) throw new HttpError(429, 'too_many_attempts', 'Too many wrong codes. Try again in an hour.', { 'retry-after': '3600' });
        const code = normCode(body?.code);
        const row = code && codeQ.get(code);
        // one answer for unknown, used and revoked codes, so the API never says which codes exist
        if (!row || row.redeemed_by || row.revoked_at || useCode.run(user.id, now(), code).changes !== 1) {
          recent.push(Date.now()); fails.set(user.id, recent);
          throw new HttpError(400, 'invalid_code', 'That code does not work. Check it, or ask for a new one.');
        }
        grant(user.id, row.days);
        announce(user.id);
        return [200, mine(user)];
      },
    },
    { method: 'GET', pattern: '/api/hearth/codes', opts: {}, handler: ({ user }) => { requireAdmin(user); return [200, listCodes.all().map(present)]; } },
    {
      method: 'POST', pattern: '/api/hearth/codes', opts: {},
      handler: ({ user, body }) => {
        requireAdmin(user);
        const days = daysOf(body?.days);
        const count = body?.count ?? 1;
        if (!Number.isInteger(count) || count < 1 || count > 20) throw new HttpError(400, 'invalid_count', '"count" must be a whole number from 1 to 20.');
        const t = now();
        const codes = [];
        for (let i = 0; i < count; i++) { const c = newCode(); insertCode.run(c, days, user.id, t); codes.push(present(codeQ.get(c))); }
        return [201, codes];
      },
    },
    {
      method: 'DELETE', pattern: '/api/hearth/codes/:code', opts: { noBody: true },
      handler: ({ user, params }) => {
        requireAdmin(user);
        const code = normCode(params.code);
        if (!code || revokeCode.run(now(), code).changes !== 1) throw new HttpError(404, 'not_found', 'No unused code like that.');
        return [204];
      },
    },
    {
      method: 'POST', pattern: '/api/hearth/grants', opts: {},
      handler: ({ user, body }) => {
        requireAdmin(user);
        const who = userNamed(body?.username);
        grant(who.id, daysOf(body?.days));
        announce(who.id);
        return [200, { username: who.username, ...status(who.id) }];
      },
    },
    {
      method: 'DELETE', pattern: '/api/hearth/members/:username', opts: { noBody: true },
      handler: ({ user, params }) => {
        requireAdmin(user);
        const who = userNamed(params.username);
        const t = now();
        if (endMember.run(t, who.id, t).changes !== 1) throw new HttpError(404, 'not_member', 'That person has no Hearth membership.');
        announce(who.id);
        return [204];
      },
    },
  );
}
