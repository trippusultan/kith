// Pure, DOM-free helpers: ordering, grouping, formatting, typing bookkeeping.

/** Compare two decimal-string ids numerically (ids are time-ordered, may exceed 2^53). */
export function cmpId(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Insert or replace a message by id, keeping ascending id order. Returns a new array. */
export function upsert(list, msg) {
  const i = list.findIndex((m) => m.id === msg.id);
  const out = list.slice();
  if (i >= 0) { out[i] = msg; return out; }
  let at = out.length;
  while (at > 0 && cmpId(out[at - 1].id, msg.id) > 0) at--;
  out.splice(at, 0, msg);
  return out;
}

/** Merge a fetched page into the list; messages already held win (they may be fresher). */
export function mergeHistory(list, page) {
  const have = new Set(list.map((m) => m.id));
  const extra = [];
  for (const m of page) if (!have.has(m.id)) { have.add(m.id); extra.push(m); }
  if (!extra.length) return list;
  return list.concat(extra).sort((a, b) => cmpId(a.id, b.id));
}

/** Merge a page fetched with `after` (newest first) into the window; more newer messages exist only when the page was full. */
export function applyNewer(list, page, limit) {
  return { messages: mergeHistory(list, page), hasNewer: page.length >= limit };
}

/** A live message joins the window only when no newer-than-window gap is open (or it is already held). */
export function liveUpsert(list, msg, hasNewer) {
  return hasNewer && !list.some((m) => m.id === msg.id) ? list : upsert(list, msg);
}

/** Whether to fetch newer messages now: a gap exists, nothing is loading, and the reader is at the bottom. */
export function shouldLoadNewer({ hasNewer, loading, loadingNewer, nearBottom, count }) {
  return !!hasNewer && !loading && !loadingNewer && !!nearBottom && count > 0;
}

/** Put READY's DM channels into the channel map (normalised by `norm`) so a saved DM selection resolves. */
export function mergeDms(channels, dms, norm = (c) => c) {
  for (const c of Array.isArray(dms) ? dms : []) if (c && c.id != null) channels.set(c.id, norm({ ...channels.get(c.id), ...c }));
  return channels;
}

/** C3/C7: 'channel-selected' fires only when the channel id changes. */
export const channelChanged = (prev, next) => prev !== next;

export function removeById(list, id) {
  return list.some((m) => m.id === id) ? list.filter((m) => m.id !== id) : list;
}

function dayKey(t) {
  if (!Number.isFinite(t)) return 'x';
  const d = new Date(t);
  return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
}

/** Group consecutive messages by the same author (within gapMs); flag the first group of each day. */
export function groupMessages(msgs, gapMs = 7 * 60 * 1000) {
  const groups = [];
  let last = null;
  let prevDay = null;
  for (const m of msgs) {
    const t = Date.parse(m.created_at);
    const day = dayKey(t);
    const newDay = day !== prevDay;
    if (!newDay && last && last.author.id === m.author.id && t - last.lastT < gapMs) {
      last.items.push(m);
      last.lastT = t;
    } else {
      last = { author: m.author, items: [m], newDay, firstT: t, lastT: t };
      groups.push(last);
    }
    prevDay = day;
  }
  return groups;
}

export function fmtTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (dayKey(t) === dayKey(now)) return time;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
}

export function fmtDay(t, now = Date.now()) {
  if (!Number.isFinite(t)) return '';
  if (dayKey(t) === dayKey(now)) return 'Today';
  if (dayKey(t) === dayKey(now - 86400000)) return 'Yesterday';
  const d = new Date(t);
  const opts = { weekday: 'long', month: 'long', day: 'numeric' };
  if (d.getFullYear() !== new Date(now).getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString([], opts);
}

export function initials(name) {
  const words = String(name || '').split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  const w = words[0] || String(name || '?');
  return Array.from(w).slice(0, 2).join('').toUpperCase();
}

/** Stable hue 0..359 from a string, for avatar colours. */
export function hue(str) {
  let x = 0;
  for (const c of String(str)) x = (x * 31 + c.codePointAt(0)) >>> 0;
  return x % 360;
}

export function statusOf(presences, userId) {
  return presences.get(userId) || 'offline';
}

/** Split members into present (online/idle/dnd) and offline, each sorted by name. */
export function sortMembers(members, presences) {
  const byName = (a, b) => a.user.username.toLowerCase().localeCompare(b.user.username.toLowerCase());
  const present = [];
  const offline = [];
  for (const m of members) (statusOf(presences, m.user.id) === 'offline' ? offline : present).push(m);
  return { present: present.sort(byName), offline: offline.sort(byName) };
}

export function typingText(names) {
  if (names.length === 0) return '';
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]} are typing…`;
  return 'Several people are typing…';
}

/** Who is typing where; entries expire ttl ms after the last signal. */
export function createTypingTracker(ttl = 10000) {
  const map = new Map(); // "channel\0user" -> expiry
  const key = (c, u) => c + '\0' + u;
  return {
    add(channelId, userId, now = Date.now()) { map.set(key(channelId, userId), now + ttl); },
    remove(channelId, userId) { map.delete(key(channelId, userId)); },
    clear() { map.clear(); },
    users(channelId, now = Date.now(), exceptId = null) {
      const out = [];
      const prefix = channelId + '\0';
      for (const [k, exp] of [...map]) {
        if (exp <= now) { map.delete(k); continue; }
        if (k.startsWith(prefix)) { const u = k.slice(prefix.length); if (u !== exceptId) out.push(u); }
      }
      return out;
    },
  };
}

/** True when a typing() call is due: at most once per interval per channel. */
export function typingDue(last, channelId, now = Date.now(), interval = 8000) {
  return !last || last.channelId !== channelId || now - last.at >= interval;
}

const MESSAGES = {
  invalid_username: 'Usernames are 2 to 32 characters: letters, numbers, _ and .',
  invalid_password: 'Passwords are 8 to 128 characters.',
  username_taken: 'That username is already taken.',
  invalid_credentials: 'Wrong username or password.',
  invalid_name: 'Names must be 1 to 100 characters.',
  invalid_content: 'Messages must be 1 to 2000 characters.',
  forbidden: 'You are not allowed to do that.',
  not_found: 'Not found. Check the code and try again.',
  rate_limited: 'Slow down. Please try again in a moment.',
};

/** Toast text for a 429; `seconds` is the response's retry_after (may be missing). */
export function waitText(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return 'Slow down. Please try again in a moment.';
  const s = Math.ceil(n);
  return `Slow down. Try again in ${s} second${s === 1 ? '' : 's'}.`;
}

/** Human text for a failed request. */
export function errText(err) {
  if (!err) return 'Something went wrong.';
  if (!err.status) return 'Cannot reach the server. Check your connection.';
  return MESSAGES[err.error] || err.message || 'Something went wrong.';
}

// The space menu in a deliberate order: inviting, creating, managing, moderating, your own notifications, then
// destructive actions last. Items not named here keep their place at the end of the managing section.
export const GUILD_MENU_ORDER = [
  ['Invite people…', 'Copy invite code', 'Invites'],
  ['Create channel', 'Create category', 'Create event…', 'Events'],
  ['Space settings', 'Rename space', 'Roles…', 'Emoji', 'Stickers', 'Soundboard', 'Welcome screen…', 'AutoMod'],
  ['Audit log', 'Bans'],
  ['Mute', 'Unmute', 'Notifications…'],
];
// How the server will store a typed channel name: lowercase, runs of spaces as one hyphen.
export const channelSlug = (name) => String(name ?? '').trim().toLowerCase().replace(/\s+/g, '-');
// The code from what someone pastes into Join: a bare code, or a whole invite link (…/#invite=CODE).
export function inviteCodeOf(text) {
  const v = String(text ?? '').trim();
  const m = /[#?&]invite=([A-Za-z0-9]{1,32})/.exec(v);
  return m ? m[1] : v;
}
// The maker of Kith, credited on the sign-in page and in the account menu.
export const MAKER = 'trippusultan';
export const MAKER_URL = 'https://github.com/' + MAKER;
export const MAKER_CREDIT = 'Made by @' + MAKER;
// The account menu: your profile, then settings, then building on Parley, then who made it; Log out (destructive) last.
export const USER_MENU_ORDER = [
  ['View profile', 'Edit profile'],
  ['Appearance', 'Account settings', 'Security', 'Turn on notifications', 'Turn off notifications'],
  ['Developer portal'],
  [MAKER_CREDIT],
];
export const USER_MENU_SECTIONS = ['Profile', 'Settings', 'Build', 'About'];
// The heading each section shows in the menu; destructive items sit last under a rule, without one.
export const GUILD_MENU_SECTIONS = ['People', 'Channels', 'Space', 'Moderation', 'You'];
// The channel menu: the channel itself, then arranging it, then your own reading and notifications; Delete last.
export const CHANNEL_MENU_ORDER = [
  ['Edit channel', 'Rename', 'Permissions…', 'Make private', 'Make public', 'Forum settings…', 'Integrations…'],
  ['Move up', 'Move down'],
  ['Mark as read', 'Mute', 'Unmute', 'Notifications…'],
];
export const CHANNEL_MENU_SECTIONS = ['Channel', 'Arrange', 'You'];
// `rest` is the section that items not named in `order` join.
export function orderMenu(items, order = GUILD_MENU_ORDER, names = GUILD_MENU_SECTIONS, rest = 2) {
  const rank = (it) => {
    if (it.danger) return [order.length, 0];
    for (let s = 0; s < order.length; s++) { const i = order[s].indexOf(it.label); if (i >= 0) return [s, i]; }
    return [rest, 999];
  };
  return items.map((it, n) => ({ it, r: rank(it), n }))
    .sort((a, b) => a.r[0] - b.r[0] || a.r[1] - b.r[1] || a.n - b.n)
    .map(({ it, r }) => ({ ...it, section: r[0], sectionLabel: names[r[0]] }));
}
