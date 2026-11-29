// richtext (FEATURES.md 3.8, 3.15.12): safe Markdown subset renderer (spoilers, headings, lists, masked links, small text), mention chips
// (users, @everyone/@here, roles) and highlight, composer @-autocomplete, notifications.
// The tokenizer and the other pure helpers are exported and DOM-free so they run under node:test.

const MAX_DEPTH = 8;
const WORD = /[\p{L}\p{N}_]/u;
const ALNUM = /[\p{L}\p{N}]/u;
const SPACE = /\s/u;
const ESCAPABLE = '\\`*_~>#-|[';
const TRAIL = '.,;:!?\'"*~';
const CLOSERS = { ')': '(', ']': '[', '}': '{' };

/* ---------- tokenizer (pure) ---------- */

/**
 * Splits text into blocks: { type: 'text'|'quote'|'small', inline: Token[] }, { type: 'heading', level, inline }, { type: 'list', ordered, start, items: Token[][] }
 * and { type: 'code', lang, text }.
 * Token: { t: 'text', v } | { t: 'code', v } | { t: 'link', v, href } | { t: 'mlink', v, href } | { t: 'b'|'i'|'s'|'sp', c: Token[] } (sp = spoiler).
 * Unclosed markers stay literal; every pass is linear in the input.
 */
export function tokenize(input) {
  const src = String(input ?? '');
  const blocks = [];
  let pos = 0;
  while (pos < src.length) {
    const open = src.indexOf('```', pos);
    const close = open === -1 ? -1 : src.indexOf('```', open + 3);
    if (open === -1 || close === -1) { lineBlocks(src.slice(pos), blocks); break; }
    if (open > pos) lineBlocks(src.slice(pos, open), blocks);
    let body = src.slice(open + 3, close);
    let lang = '';
    const nl = body.indexOf('\n');
    if (nl > 0 && /^[\w+#.-]{1,20}$/.test(body.slice(0, nl))) { lang = body.slice(0, nl); body = body.slice(nl + 1); }
    if (body.startsWith('\n')) body = body.slice(1);
    if (body.endsWith('\n')) body = body.slice(0, -1);
    blocks.push({ type: 'code', lang, text: body });
    pos = close + 3;
    if (src[pos] === '\n') pos++; // the block already ends the line
  }
  // Text next to a code block or quote keeps no boundary newline (pre-wrap would show it as a blank line).
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type !== 'text') continue;
    if (i > 0) trimEdge(b.inline, 0, /^\n+/);
    if (i < blocks.length - 1) trimEdge(b.inline, b.inline.length - 1, /\n+$/);
  }
  return blocks.filter((b) => b.type !== 'text' || b.inline.length);
}

function trimEdge(tokens, at, re) {
  const t = tokens[at];
  if (!t || t.t !== 'text') return;
  t.v = t.v.replace(re, '');
  if (!t.v) tokens.splice(at, 1);
}

const HEADING = /^(#{1,3}) (\S.*)$/;
const SMALL = /^-# (\S.*)$/;
const BULLET = /^- (\S.*)$/;
const ORDERED = /^(\d{1,9})\. (\S.*)$/;

function lineBlocks(text, out) {
  const lines = text.split('\n');
  let para = [];
  let quote = null;
  let list = null;
  const flushPara = () => {
    if (para.length && !(para.length === 1 && para[0] === '' && out.length)) out.push({ type: 'text', inline: inline(para.join('\n')) });
    para = [];
  };
  const flushQuote = () => { if (quote) out.push({ type: 'quote', inline: inline(quote.join('\n')) }); quote = null; };
  const flushList = () => { if (list) out.push({ type: 'list', ordered: list.ordered, start: list.start, items: list.items.map(inline) }); list = null; };
  const item = (ordered, start, body) => {
    flushPara(); flushQuote();
    if (list && list.ordered !== ordered) flushList();
    (list ||= { ordered, start, items: [] }).items.push(body);
  };
  for (const line of lines) {
    let m;
    if (line.startsWith('> ') || line === '>') {
      flushPara(); flushList();
      (quote ||= []).push(line.slice(2));
    } else if ((m = HEADING.exec(line))) {
      flushPara(); flushQuote(); flushList();
      out.push({ type: 'heading', level: m[1].length, inline: inline(m[2]) });
    } else if ((m = SMALL.exec(line))) {
      flushPara(); flushQuote(); flushList();
      out.push({ type: 'small', inline: inline(m[1]) });
    } else if ((m = BULLET.exec(line))) item(false, 1, m[1]);
    else if ((m = ORDERED.exec(line))) item(true, Number(m[1]), m[2]);
    else {
      flushQuote(); flushList();
      para.push(line);
    }
  }
  flushQuote();
  flushList();
  flushPara();
}

// Inline parser: one left-to-right scan, a stack of open delimiter runs, no backtracking.
export function inline(src) {
  const runs = backtickRuns(src);
  const root = { ch: '', n: 0, children: [] };
  const stack = [root];
  const open = { '*': 0, _: 0, '~': 0, '|': 0 };
  const top = () => stack[stack.length - 1];
  const pushText = (v) => { if (v) top().children.push({ t: 'text', v }); };
  const flattenTo = (frame) => { // frame stays open delimiters become literal text
    const parent = stack[stack.length - 2];
    pushLiteral(parent, frame);
  };
  const dropFrame = () => { const f = stack.pop(); open[f.ch]--; return f; };
  const pushLiteral = (parent, f) => {
    if (f.n) parent.children.push({ t: 'text', v: f.ch.repeat(f.n) });
    for (const c of f.children) parent.children.push(c);
  };

  const special = /[\\`*_~|[hH]/g;
  let i = 0;
  while (i < src.length) {
    special.lastIndex = i;
    const m = special.exec(src);
    if (!m) { pushText(src.slice(i)); break; }
    if (m.index > i) pushText(src.slice(i, m.index));
    i = m.index;
    const c = src[i];

    if (c === '\\') {
      if (i + 1 < src.length && ESCAPABLE.includes(src[i + 1])) { pushText(src[i + 1]); i += 2; } else { pushText('\\'); i++; }
    } else if (c === '`') {
      const run = runs.at.get(i);
      const next = run.next;
      if (next !== -1) {
        let v = src.slice(i + run.len, next);
        if (v.length > 2 && v.startsWith(' ') && v.endsWith(' ') && v.trim()) v = v.slice(1, -1);
        top().children.push({ t: 'code', v });
        i = next + run.len;
      } else { pushText('`'.repeat(run.len)); i += run.len; }
    } else if (c === '[') {
      const link = maskedAt(src, i);
      if (link) { top().children.push({ t: 'mlink', v: link.text, href: link.href }); i = link.end; } else { pushText('['); i++; }
    } else if (c === 'h' || c === 'H') {
      const url = i === 0 || !ALNUM.test(src[i - 1]) ? urlAt(src, i) : null;
      if (url) { top().children.push({ t: 'link', v: url, href: url }); i += url.length; } else { pushText(c); i++; }
    } else { // * _ ~
      let j = i;
      while (j < src.length && src[j] === c) j++;
      let n = j - i;
      const prev = i > 0 ? src[i - 1] : '';
      const next = j < src.length ? src[j] : '';
      let canOpen = next !== '' && !SPACE.test(next);
      let canClose = prev !== '' && !SPACE.test(prev);
      if (c === '_') { // snake_case_words are not emphasis
        if (prev && ALNUM.test(prev)) canOpen = false;
        if (next && ALNUM.test(next)) canClose = false;
      }
      if ((c === '~' || c === '|') && n < 2) { canOpen = false; canClose = false; }
      i = j;
      while (n > 0 && canClose && open[c] > 0) {
        let k = stack.length - 1;
        while (stack[k].ch !== c) k--;
        while (stack.length - 1 > k) { flattenTo(top()); dropFrame(); } // openers in between never closed
        const opener = top();
        if (opener.children.length === 0) break; // nothing between: not emphasis
        const use = opener.n >= 2 && n >= 2 ? 2 : (c === '~' || c === '|' ? 0 : 1);
        if (!use) break;
        opener.children = [{ t: use === 2 ? (c === '~' ? 's' : c === '|' ? 'sp' : 'b') : 'i', c: opener.children }];
        opener.n -= use;
        n -= use;
        if (opener.n === 0) { // fully used: it becomes ordinary content of its parent
          const parent = stack[stack.length - 2];
          const f = dropFrame();
          for (const c of f.children) parent.children.push(c);
        }
      }
      if (n > 0) {
        if (canOpen && stack.length <= MAX_DEPTH) { stack.push({ ch: c, n, children: [] }); open[c]++; } else pushText(c.repeat(n));
      }
    }
  }
  while (stack.length > 1) { flattenTo(top()); dropFrame(); }
  return mergeText(root.children);
}

function mergeText(tokens) {
  const out = [];
  for (const t of tokens) {
    if (t.t === 'text') {
      if (!t.v) continue;
      const last = out[out.length - 1];
      if (last && last.t === 'text') { last.v += t.v; continue; }
      out.push({ t: 'text', v: t.v });
    } else if (t.c) out.push({ ...t, c: mergeText(t.c) });
    else out.push(t);
  }
  return out;
}

// Maximal backtick runs and, for each, the start of the next run of the same length (or -1).
function backtickRuns(src) {
  const at = new Map();
  if (!src.includes('`')) return { at };
  const lastOf = new Map();
  const list = [];
  for (let i = src.indexOf('`'); i !== -1;) {
    let j = i;
    while (src[j] === '`') j++;
    const run = { len: j - i, next: -1, pos: i };
    list.push(run);
    at.set(i, run);
    i = src.indexOf('`', j);
  }
  for (let k = list.length - 1; k >= 0; k--) {
    const r = list[k];
    r.next = lastOf.has(r.len) ? lastOf.get(r.len) : -1;
    lastOf.set(r.len, r.pos);
  }
  return { at };
}

// The http(s) URL starting at i, with trailing punctuation left out, or null.
function urlAt(src, i) {
  const head = src.slice(i, i + 8).toLowerCase();
  if (!head.startsWith('http://') && !head.startsWith('https://')) return null;
  let end = i;
  while (end < src.length && !/[\s<>]/.test(src[end])) end++;
  let url = src.slice(i, end);
  for (;;) {
    const last = url[url.length - 1];
    if (TRAIL.includes(last)) { url = url.slice(0, -1); continue; }
    const mate = CLOSERS[last];
    if (mate && count(url, last) > count(url, mate)) { url = url.slice(0, -1); continue; }
    break;
  }
  const scheme = url.toLowerCase().startsWith('https://') ? 8 : 7;
  if (url.length <= scheme || !/^[\p{L}\p{N}[]/u.test(url[scheme])) return null;
  try {
    const u = new URL(url);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return null;
  } catch { return null; }
  return url;
}

// `[text](https://url)` starting at i: { text, href, end } or null. Scans stop at the next bracket, so the work stays linear.
function maskedAt(src, i) {
  let j = i + 1;
  while (j < src.length && src[j] !== ']' && src[j] !== '[' && src[j] !== '\n') j++;
  if (src[j] !== ']' || j === i + 1 || src[j + 1] !== '(') return null;
  let k = j + 2;
  let depth = 0;
  while (k < src.length && k - j < 2050) {
    const ch = src[k];
    if (/[\s<>[\]]/.test(ch)) break;
    if (ch === '(') depth++;
    else if (ch === ')') { if (!depth) break; depth--; }
    k++;
  }
  if (src[k] !== ')') return null;
  const href = src.slice(j + 2, k);
  return validHref(href) ? { text: src.slice(i + 1, j), href, end: k + 1 } : null;
}

function validHref(href) {
  try {
    const u = new URL(href);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname && !u.username && !u.password;
  } catch { return false; }
}

const DOMAINISH = /^(?:https?:\/\/)?[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?::\d+)?(?:[/?#]\S*)?$/iu;
const bareHost = (host) => host.replace(/^www\./, '');

/** Real host of a masked link, and whether its text poses as a different URL (so a click needs confirming). */
export function linkInfo(text, href) {
  let host = '';
  try { host = new URL(href).host.toLowerCase(); } catch { return { host: '', shown: '', confirm: false }; }
  const t = String(text).trim();
  let shown = '';
  if (DOMAINISH.test(t)) { try { shown = new URL(/^https?:\/\//i.test(t) ? t : 'https://' + t).host.toLowerCase(); } catch { shown = ''; } }
  return { host, shown, confirm: !!shown && bareHost(shown) !== bareHost(host) };
}

function count(s, ch) { let n = 0; for (let k = s.indexOf(ch); k !== -1; k = s.indexOf(ch, k + 1)) n++; return n; }

/** Plain text of a message (markers removed), for notification bodies. */
export function plainText(content) {
  const flat = (tokens) => tokens.map((t) => (t.t === 'sp' ? '(spoiler)' : t.c ? flat(t.c) : t.v)).join(''); // a notification must not leak a spoiler
  return tokenize(content).map((b) => (b.type === 'code' ? b.text : b.type === 'list' ? b.items.map(flat).join('\n') : flat(b.inline))).join('\n');
}

/* ---------- mentions (pure) ---------- */

const NAME_RUN = /[A-Za-z0-9_.]/;
const lastChar = (s) => Array.from(s).pop() || '';

/**
 * `at` is the index of '@' in `text`. Returns the longest of `names` (lowercase usernames) matching right after it, or null.
 * Same rule as the server: not preceded or followed by a letter, digit or `_`.
 */
export function mentionAt(text, at, names) {
  if (text[at] !== '@') return null;
  if (at > 0 && WORD.test(lastChar(text.slice(Math.max(0, at - 2), at)))) return null;
  let end = at + 1;
  while (end < text.length && end - at - 1 < 32 && NAME_RUN.test(text[end])) end++;
  for (let stop = end; stop > at + 1; stop--) {
    const name = text.slice(at + 1, stop).toLowerCase();
    if (!names.has(name)) continue;
    if (stop < text.length && WORD.test(String.fromCodePoint(text.codePointAt(stop)))) continue;
    return { name, length: stop - at };
  }
  return null;
}

/** The `@query` being typed at the caret, or null. */
export function mentionQuery(value, caret) {
  const upto = String(value).slice(0, caret);
  const m = /(^|[^\p{L}\p{N}_])@([A-Za-z0-9_.]{0,32})$/u.exec(upto);
  return m ? { start: caret - m[2].length - 1, query: m[2] } : null;
}

/** Users whose username or display name starts with (then contains) the query; at most `max`. */
export function rankCandidates(query, users, displayName = (u) => u.username, max = 8) {
  const q = query.toLowerCase();
  const starts = [];
  const inside = [];
  for (const u of users) {
    const a = u.username.toLowerCase();
    const b = String(displayName(u) || '').toLowerCase();
    if (a.startsWith(q) || b.startsWith(q)) starts.push(u);
    else if (a.includes(q) || b.includes(q)) inside.push(u);
  }
  const byName = (x, y) => x.username.localeCompare(y.username);
  return [...starts.sort(byName), ...inside.sort(byName)].slice(0, max);
}

/** Replaces the typed `@query` (from `start` to `caret`) with `@username ` (or `#name ` when `sigil` is '#'). */
export function insertMention(value, start, caret, username, sigil = '@') {
  const tail = value.slice(caret);
  const space = tail.startsWith(' ');
  const add = sigil + username + (space ? '' : ' ');
  return { value: value.slice(0, start) + add + tail, caret: start + add.length + (space ? 1 : 0) };
}

/* ---------- channel tags (pure) ---------- */
// A tag is typed `#name` and sent as `<#id>`. Channel names are lowercase without spaces (the server makes them so), so a
// tag runs to the next space. It must not follow a letter, digit, `_`, `#` (a heading), `/` or `:` (a URL's fragment),
// `&` (an entity), `<` or `\` (an escape).
const TAG_BEFORE = /(?<![\p{L}\p{N}_#/:&<\\])/u.source;
const TAG_TYPED = /(?<![\p{L}\p{N}_#/:&<\\])#([^\s#<>@`|*~]{0,100})$/u;
// after a whole tag: a space, the end, or punctuation that cannot be part of the name
const TAG_AFTER = /(?![^\s.,!?;:)\]'"|*_~])/u.source;
const CODE_PARTS = /(```[\s\S]*?```|`[^`\n]*`)/;

/** The `#query` being typed at the caret, or null. */
export function channelQuery(value, caret) {
  const m = TAG_TYPED.exec(String(value).slice(0, caret));
  return m ? { start: caret - m[1].length - 1, query: m[1] } : null;
}

/** Channels whose name starts with (then contains) the query, each group in list order; at most `max`. */
export function rankChannels(query, channels, max = 8) {
  const q = String(query).toLowerCase();
  const starts = channels.filter((c) => c.name.toLowerCase().startsWith(q));
  const inside = channels.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
  return [...starts, ...inside].slice(0, max);
}

/** Turns every typed `#name` of a channel in `channels` ({ id, name }) into `<#id>`, outside code spans and blocks. */
export function applyChannelTags(content, channels) {
  if (typeof content !== 'string' || !content.includes('#') || !channels || !channels.length) return content;
  const byName = new Map(channels.map((c) => [String(c.name).toLowerCase(), c.id]));
  const names = [...byName.keys()].filter(Boolean).sort((a, b) => b.length - a.length).map(escapeRe);
  if (!names.length) return content;
  const re = new RegExp(TAG_BEFORE + '#(' + names.join('|') + ')' + TAG_AFTER, 'giu');
  return content.split(CODE_PARTS).map((part, i) => (i % 2 ? part
    : part.replace(re, (all, name) => { const id = byName.get(name.toLowerCase()); return id ? `<#${id}>` : all; }))).join('');
}

const UNTAGGABLE = new Set(['voice', 'category', 'thread', 'dm']);

const EVERYONE_AT = /(everyone|here)(?![\p{L}\p{N}_])/iuy;

/** `@everyone` / `@here` at index `at` (same word-boundary rule as usernames) → { name, length } or null. */
export function everyoneAt(text, at) {
  if (text[at] !== '@') return null;
  if (at > 0 && WORD.test(lastChar(text.slice(Math.max(0, at - 2), at)))) return null;
  EVERYONE_AT.lastIndex = at + 1;
  const m = EVERYONE_AT.exec(text);
  return m ? { name: m[1].toLowerCase(), length: m[0].length + 1 } : null;
}

/**
 * Autocomplete entries for `@query`: @everyone/@here (when `everyone`), then members, then up to three roles.
 * Entry = { kind: 'everyone'|'user'|'role', text (inserted after the @), label, sub, user?, role? }.
 */
export function mentionables(query, { users = [], roles = [], everyone = false, displayName = (u) => u.username } = {}, max = 8) {
  const q = String(query).toLowerCase();
  const special = everyone
    ? [['everyone', 'Notify everyone in this space'], ['here', 'Notify members who are online']].filter(([n]) => n.startsWith(q))
      .map(([n, sub]) => ({ kind: 'everyone', text: n, label: '@' + n, sub }))
    : [];
  const byName = (a, b) => a.name.localeCompare(b.name);
  const starts = roles.filter((r) => r.name.toLowerCase().startsWith(q)).sort(byName);
  const inside = roles.filter((r) => !r.name.toLowerCase().startsWith(q) && r.name.toLowerCase().includes(q)).sort(byName);
  const pickedRoles = [...starts, ...inside].slice(0, 3).map((r) => ({ kind: 'role', text: r.name, label: '@' + r.name, sub: 'Role', role: r }));
  const people = rankCandidates(query, users, displayName, Math.max(0, max - special.length - pickedRoles.length))
    .map((u) => ({ kind: 'user', text: u.username, label: displayName(u), sub: '@' + u.username, user: u }));
  return [...special, ...people, ...pickedRoles].slice(0, max);
}

const escapeRe = (x) => x.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** Turns the `@RoleName` text of roles picked from autocomplete (`picks`: lowercase name → role id) into `<@&id>`. */
export function applyRolePicks(content, picks) {
  if (!picks || !picks.size || typeof content !== 'string') return content;
  const names = [...picks.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
  const re = new RegExp('(?<![\\p{L}\\p{N}_])@(' + names.join('|') + ')(?![\\p{L}\\p{N}_])', 'giu');
  return content.replace(re, (all, name) => { const id = picks.get(name.toLowerCase()); return id ? `<@&${id}>` : all; });
}

/** Does the message ping me: directly, by @everyone/@here, or through one of my roles? Broadcasts by me do not count. */
export function mentionsMe(message, meId, myRoleIds = []) {
  if (!message || meId == null) return false;
  if (Array.isArray(message.mentions) && message.mentions.includes(meId)) return true;
  if (message.author?.id === meId) return false;
  return message.mention_everyone === true || (Array.isArray(message.mention_roles) && message.mention_roles.some((r) => myRoleIds.includes(r)));
}

/** Chip class; not a bare `me`, which the app shell styles as the account panel. */
export const mentionClass = (isMe) => 'rt-mention' + (isMe ? ' rt-me' : '');

/**
 * Whether a message should raise a notification. `muted` and `level` ('all' | 'mentions' | 'none') come from the notification
 * settings when that feature is loaded; `myRoleIds` are my roles in the message's guild.
 */
export function shouldNotify({ message, me, hidden, currentChannelId, myRoleIds = [], muted = false, level = 'all' }) {
  if (!message || !me || !message.author || message.author.id === me.id) return false;
  if (muted || level === 'none') return false;
  const direct = message.guild_id == null;
  if (!direct && !mentionsMe(message, me.id, myRoleIds)) return false;
  return !!hidden || message.channel_id !== currentChannelId;
}

/* ---------- install ---------- */

// One key per account; a missing key (or no signed-in user) means off.
export const storeKey = (userId) => 'parley.notifications.' + userId;
const store = {
  get(userId) { try { return userId != null && localStorage.getItem(storeKey(userId)) === '1'; } catch { return false; } },
  set(userId, on) { try { if (userId != null) localStorage.setItem(storeKey(userId), on ? '1' : '0'); } catch { /* storage unavailable */ } },
};

export function install(app) {
  const { h } = app;
  app.loadStyle('features/richtext.css');
  const disposers = [];

  /* role data (the moderation feature's roles and member_roles, kept current from GUILD_ROLES_UPDATE) */
  const roleData = new Map(); // guild id -> { roles, member_roles }
  const roles = {
    entry(gid) {
      const own = roleData.get(gid);
      if (own) return own;
      const g = app.state.guilds.get(gid);
      return g && Array.isArray(g.roles) ? { roles: g.roles, member_roles: g.member_roles || {} } : null;
    },
    of: (gid) => roles.entry(gid)?.roles || [],
    mine: (gid) => roles.entry(gid)?.member_roles?.[app.state.me?.id] || [],
  };
  disposers.push(app.on('dispatch', (t, d) => {
    if (t === 'GUILD_ROLES_UPDATE' && d && Array.isArray(d.roles)) roleData.set(d.guild_id, { roles: d.roles, member_roles: d.member_roles || {} });
    else if (t === 'GUILD_DELETE' && d) roleData.delete(d.id);
  }), app.on('logout', () => roleData.clear()));

  /* spoilers and masked links */
  const spoiler = (kids) => {
    const body = h('span', { class: 'rt-spoiler-body', 'aria-hidden': 'true' }, kids);
    const el = h('span', { class: 'rt-spoiler', role: 'button', tabindex: '0', 'aria-label': 'Spoiler, press to reveal' }, body);
    const reveal = (e) => {
      if (el.classList.contains('revealed')) return;
      e.preventDefault();
      e.stopPropagation();
      el.classList.add('revealed');
      body.removeAttribute('aria-hidden');
      el.removeAttribute('role');
      el.removeAttribute('aria-label');
      el.setAttribute('tabindex', '-1');
    };
    el.addEventListener('click', reveal, true); // capture: a link inside a hidden spoiler is not followed by the revealing click
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') reveal(e); });
    return el;
  };
  const maskedLink = (t) => {
    const info = linkInfo(t.v, t.href);
    const a = h('a', { class: 'rt-link rt-masked', href: t.href, rel: 'noopener noreferrer', target: '_blank', title: 'Opens ' + info.host }, t.v);
    if (info.confirm) {
      const guard = async (e) => {
        e.preventDefault();
        const ok = await app.confirm({ title: 'Open this link?', text: `The text says ${info.shown}, but the link goes to ${info.host}.`, confirmLabel: 'Open link' });
        if (ok) window.open(t.href, '_blank', 'noopener,noreferrer');
      };
      a.addEventListener('click', guard);
      a.addEventListener('auxclick', guard);
    }
    return a;
  };

  /* renderer */
  const nodesOf = (tokens, ctx) => tokens.flatMap((t) => {
    switch (t.t) {
      case 'text': return app.applyInlineRules(t.v, ctx);
      case 'code': return [h('code', { class: 'rt-code' }, t.v)];
      case 'mlink': return /^https?:\/\//i.test(t.href) ? [maskedLink(t)] : [t.v];
      case 'sp': return [spoiler(nodesOf(t.c, ctx))];
      case 'link': return /^https?:\/\//i.test(t.href) ? [h('a', { class: 'rt-link', href: t.href, rel: 'noopener noreferrer', target: '_blank' }, t.v)] : [t.v];
      case 'b': return [h('strong', null, nodesOf(t.c, ctx))];
      case 'i': return [h('em', null, nodesOf(t.c, ctx))];
      case 's': return [h('s', null, nodesOf(t.c, ctx))];
      default: return [];
    }
  });
  const render = (text, ctx) => tokenize(text).flatMap((b) => {
    if (b.type === 'code') return [h('pre', { class: 'rt-pre' }, h('code', null, b.text))];
    if (b.type === 'quote') return [h('blockquote', { class: 'rt-quote' }, nodesOf(b.inline, ctx))];
    if (b.type === 'heading') return [h('div', { class: 'rt-h rt-h' + b.level, role: 'heading', 'aria-level': String(b.level) }, nodesOf(b.inline, ctx))];
    if (b.type === 'small') return [h('div', { class: 'rt-small' }, nodesOf(b.inline, ctx))];
    if (b.type === 'list') return [h(b.ordered ? 'ol' : 'ul', { class: 'rt-list', start: b.ordered && b.start !== 1 ? String(b.start) : null }, b.items.map((it) => h('li', null, nodesOf(it, ctx))))];
    return nodesOf(b.inline, ctx);
  });
  disposers.push(app.setTextRenderer(render));

  /* mention chips */
  const findUser = (id, ctx) => {
    const m = ctx?.message;
    if (m?.author?.id === id) return m.author;
    if (app.state.me?.id === id) return app.state.me;
    const guild = app.state.guilds.get(m?.guild_id ?? ctx?.guild?.id);
    const member = guild?.members?.find((x) => x.user.id === id);
    if (member) return member.user;
    return app.state.channels.get(m?.channel_id ?? ctx?.channel?.id)?.recipients?.find((u) => u.id === id) || null;
  };
  disposers.push(app.addInlineRule({
    id: 'mention',
    pattern: /@[A-Za-z0-9_.]{1,32}/g,
    render(match, ctx) {
      const ids = ctx?.message?.mentions;
      if (!Array.isArray(ids) || !ids.length) return null;
      const byName = new Map();
      for (const id of ids) { const u = findUser(id, ctx); if (u) byName.set(u.username.toLowerCase(), u); }
      const hit = mentionAt(match.input, match.index, byName);
      if (!hit) return null;
      const user = byName.get(hit.name);
      const chip = h('span', { class: mentionClass(user.id === app.state.me?.id), 'data-user-id': user.id }, '@' + app.displayName(user, ctx));
      const rest = match[0].slice(hit.length);
      if (!rest) return chip;
      const frag = document.createDocumentFragment();
      frag.append(chip, document.createTextNode(rest));
      return frag;
    },
  }));

  disposers.push(app.addInlineRule({
    id: 'mention-everyone',
    pattern: /@(?:everyone|here)(?![\p{L}\p{N}_])/giu,
    render(match, ctx) {
      if (ctx?.message?.mention_everyone !== true) return null; // without the permission it is plain text
      const hit = everyoneAt(match.input, match.index);
      return hit ? h('span', { class: 'rt-mention rt-everyone' }, '@' + hit.name) : null;
    },
  }));

  disposers.push(app.addInlineRule({
    id: 'mention-role',
    pattern: /<@&[A-Za-z0-9_-]{1,40}>/g,
    render(match, ctx) {
      const id = match[0].slice(3, -1);
      const m = ctx?.message;
      if (!Array.isArray(m?.mention_roles) || !m.mention_roles.includes(id)) return null;
      const gid = m.guild_id ?? ctx?.guild?.id;
      const role = roles.of(gid).find((r) => r.id === id);
      const mine = roles.mine(gid).includes(id);
      const chip = h('span', { class: 'rt-mention rt-role' + (mine ? ' rt-me' : '') + (role ? '' : ' rt-gone'), 'data-role-id': id }, role ? '@' + role.name : '@deleted-role');
      if (role && /^#[0-9a-f]{6}$/i.test(role.color || '')) chip.style.setProperty('--rt-role', role.color);
      return chip;
    },
  }));

  /* channel tags: <#id> as a chip that opens the channel; a channel this person cannot see reads as #unknown */
  disposers.push(app.addInlineRule({
    id: 'channel-tag',
    pattern: /<#[A-Za-z0-9_-]{1,40}>/g,
    render(match) {
      const id = match[0].slice(2, -1);
      const ch = app.state.channels.get(id);
      if (!ch || ch.guild_id == null || ch.type === 'dm') return h('span', { class: 'rt-mention rt-channel rt-gone', 'data-channel-id': id }, '#unknown');
      const open = (e) => { e.preventDefault(); e.stopPropagation(); app.selectChannel(id); };
      return h('span', {
        class: 'rt-mention rt-channel', role: 'link', tabindex: '0', 'data-channel-id': id, title: 'Open #' + ch.name,
        onclick: open, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); },
      }, app.icon(ch.type === 'voice' ? 'speaker' : app.listChannelTypes?.().find((t) => t && t.type === ch.type && t.icon)?.icon || 'hash'), ch.name);
    },
  }));

  disposers.push(app.addMessageDecorator((m, parts) => {
    const gid = m.guild_id;
    if (mentionsMe(m, app.state.me?.id, gid ? roles.mine(gid) : [])) parts.row.classList.add('rt-mentioned');
  }));

  installAutocomplete(app, disposers, roles);
  installNotifications(app, disposers, roles);
  return () => { for (const d of disposers.splice(0).reverse()) try { d(); } catch { /* ignore */ } };
}

/* ---------- composer autocomplete ---------- */

function installAutocomplete(app, disposers, roles) {
  const { h } = app;
  const input = app.composer.input;
  const host = app.composer.form || input;
  const list = h('ul', { class: 'rt-ac', role: 'listbox', id: 'rt-ac-list', 'aria-label': 'Mention a member', hidden: '' });
  const head = h('li', { class: 'rt-ac-head', role: 'presentation', 'aria-hidden': 'true' });
  app.composer.tray.append(list);
  let state = null; // { start, caret, items, index }
  const picks = new Map(); // guild id -> Map(lowercase role name -> role id) for roles chosen from the list

  const where = () => {
    const ch = app.state.channels.get(app.state.channelId);
    if (!ch) return { users: [], roles: [], everyone: false, gid: null };
    if (ch.type === 'dm') return { users: Array.isArray(ch.recipients) ? ch.recipients : [], roles: [], everyone: false, gid: null };
    const gid = ch.guild_id ?? app.state.guildId;
    const g = app.state.guilds.get(gid);
    return { users: g?.members?.map((m) => m.user) || [], roles: roles.of(gid), everyone: !!g && !!app.can('manage_messages', g, app.state.me?.id), gid };
  };
  // the channels a tag may name in this space, in list order: not voice rooms, categories or threads
  const taggable = (gid) => (app.state.guilds.get(gid)?.channels || []).filter((c) => c && typeof c.name === 'string' && !UNTAGGABLE.has(c.type));
  const close = () => {
    state = null;
    list.hidden = true;
    list.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', 'false');
  };
  const paint = () => {
    const tags = state.sigil === '#';
    head.textContent = tags ? 'channels' : 'members';
    list.setAttribute('aria-label', tags ? 'Tag a channel' : 'Mention a member');
    list.classList.toggle('rt-ac-tags', tags);
    list.replaceChildren(head, ...state.items.map((it, i) => h('li', {
      class: 'rt-ac-item' + (i === state.index ? ' active' : ''), role: 'option', id: 'rt-ac-' + i, 'aria-selected': i === state.index ? 'true' : 'false',
      onmousedown: (e) => { e.preventDefault(); choose(i); },
    }, it.channel && app.icon(it.icon || 'hash'), h('span', { class: 'rt-ac-name' }, it.label), h('span', { class: 'rt-ac-user' }, it.sub))));
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-activedescendant', 'rt-ac-' + state.index);
  };
  const choose = (i) => {
    const it = state?.items[i];
    if (!it) return;
    if (it.kind === 'role') {
      const gid = where().gid;
      if (!picks.has(gid)) picks.set(gid, new Map());
      picks.get(gid).set(it.role.name.toLowerCase(), it.role.id);
    }
    const r = insertMention(input.value, state.start, state.caret, it.text, state.sigil);
    close();
    input.value = r.value;
    input.setSelectionRange(r.caret, r.caret);
    input.dispatchEvent(new Event('input', { bubbles: true })); // lets the core save the draft and resize
    input.focus();
  };
  const refresh = () => {
    const caret = input.selectionStart ?? 0;
    const at = mentionQuery(input.value, caret);
    const ctx = where();
    const tag = !at && ctx.gid != null ? channelQuery(input.value, caret) : null;
    const q = at || tag;
    if (!q) return close();
    if (!list.isConnected) app.composer.tray.append(list); // another feature may have rebuilt the tray
    const items = at
      ? mentionables(q.query, { ...ctx, displayName: (u) => app.displayName(u, {}) })
      : rankChannels(q.query, taggable(ctx.gid)).map((c) => ({ kind: 'channel', text: c.name, label: c.name, sub: tagNote(c, ctx.gid), channel: c, icon: tagIcon(c) }));
    if (!items.length) return close();
    const sigil = at ? '@' : '#';
    const same = state && state.start === q.start && state.sigil === sigil;
    state = { sigil, start: q.start, caret, items, index: same ? Math.min(state.index, items.length - 1) : 0 };
    paint();
  };
  const tagIcon = (c) => app.listChannelTypes?.().find((t) => t && t.type === c.type && t.icon)?.icon || 'hash';
  // beside a channel: its category, else what kind of channel it is when it is not plain text
  const tagNote = (c, gid) => {
    const cat = c.parent_id && app.state.guilds.get(gid)?.categories?.find?.((x) => x.id === c.parent_id);
    return cat ? cat.name : c.type && c.type !== 'text' ? c.type : '';
  };
  const onKey = (e) => {
    if (!state || e.isComposing) return;
    const n = state.items.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { state.index = (state.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; paint(); }
    else if (e.key === 'Enter' || e.key === 'Tab') choose(state.index);
    else if (e.key === 'Escape') close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', 'rt-ac-list');
  input.setAttribute('aria-expanded', 'false');
  input.addEventListener('input', refresh);
  input.addEventListener('click', refresh);
  input.addEventListener('blur', () => setTimeout(close, 120));
  host.addEventListener('keydown', onKey, true); // capture: runs before the core's Enter-to-send
  disposers.push(
    app.on('channel-selected', close), app.on('logout', () => { close(); picks.clear(); }), app.on('message-sent', () => picks.clear()),
    app.addSendTransform((draft) => {
      const ch = app.state.channels.get(draft.channelId ?? app.state.channelId);
      const chosen = ch && picks.get(ch.guild_id);
      if (chosen) {
        const live = new Map([...chosen].filter(([, id]) => roles.of(ch.guild_id).some((r) => r.id === id)));
        draft.content = applyRolePicks(draft.content, live);
      }
      // a typed #name of a channel in this space is sent as a tag, whether or not it was picked from the list
      if (ch && ch.guild_id != null) draft.content = applyChannelTags(draft.content, taggable(ch.guild_id));
      return draft;
    }),
  );
  disposers.push(() => {
    input.removeEventListener('input', refresh);
    input.removeEventListener('click', refresh);
    host.removeEventListener('keydown', onKey, true);
    list.remove();
  });
}

/* ---------- notifications ---------- */

function installNotifications(app, disposers, roles) {
  const supported = () => typeof Notification !== 'undefined';
  const meId = () => app.state.me?.id;
  const active = () => supported() && store.get(meId()) && Notification.permission === 'granted';

  disposers.push(app.addUserMenuItem({
    id: 'richtext-notifications',
    get label() { return store.get(meId()) && supported() && Notification.permission === 'granted' ? 'Turn off notifications' : 'Turn on notifications'; },
    async run() {
      if (!supported()) return app.toast('This browser does not support notifications.');
      if (active()) { store.set(meId(), false); return app.toast('Notifications are off.'); }
      if (Notification.permission === 'denied') return app.toast('Notifications are blocked. Allow them in the browser’s site settings.');
      let result = Notification.permission;
      if (result !== 'granted') {
        try { result = await Notification.requestPermission(); } catch { result = 'denied'; }
      }
      if (result === 'granted') { store.set(meId(), true); app.toast('Notifications are on.'); } else app.toast('Notifications were not allowed.');
    },
  }));

  disposers.push(app.on('dispatch', (t, d) => {
    if (t !== 'MESSAGE_CREATE' || !active()) return;
    const me = app.state.me;
    const channel = app.state.channels.get(d.channel_id);
    const ask = (name, ...args) => { try { return app.use(name)?.(...args); } catch { return undefined; } };
    const muted = !!channel && !!ask('isMuted', channel);
    const level = (channel && ask('notifyLevel', channel)) || 'all';
    if (!shouldNotify({ message: d, me, hidden: document.hidden, currentChannelId: app.state.channelId, myRoleIds: d.guild_id ? roles.mine(d.guild_id) : [], muted, level })) return;
    const who = app.displayName(d.author, { channel });
    const where = !channel ? '' : channel.type === 'dm' ? 'direct message' : '#' + (app.channelTitle?.(channel) || channel.name);
    const tagged = String(d.content ?? '').replace(/<#([A-Za-z0-9_-]{1,40})>/g, (all, id) => '#' + (app.state.channels.get(id)?.name || 'unknown'));
    const body = plainText(tagged).replace(/\s+/g, ' ').trim().slice(0, 140);
    try {
      const n = new Notification(where ? `${who} · ${where}` : who, { body, tag: 'parley-' + d.channel_id });
      n.onclick = () => { try { window.focus(); if (channel) app.selectChannel(channel.id); n.close(); } catch { /* ignore */ } };
    } catch { /* some browsers only allow notifications from a service worker */ }
  }));
}
