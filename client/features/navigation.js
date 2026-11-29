// Quick switcher and keyboard shortcuts (FEATURES.md 3.15.10). Client only.
// The matcher, ranking, channel stepping and key mapping are pure and exported; install() wires them to the DOM.

/* ---------- fuzzy matching ---------- */

// One code point per code point, so match indices line up with Array.from(text).
const foldChar = (c) => {
  const f = c.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return f ? Array.from(f)[0] : c;
};
const fold = (s) => Array.from(String(s ?? '')).map(foldChar);
const isWord = (c) => /[\p{L}\p{N}]/u.test(c);

const HIT = 10;
const BOUNDARY = 8; // starts a word
const RUN = 6; // directly follows the previous hit
const GAP = 0.5; // per skipped character between hits
const LEAD = 0.3; // per skipped character before the first hit

/**
 * Subsequence match of `query` (spaces ignored) in `text`, case and accent insensitive.
 * Returns null, or { score, indices } with the best-scoring placement (indices are code point offsets into `text`).
 */
export function fuzzyMatch(query, text) {
  const q = fold(query).filter((c) => !/\s/u.test(c));
  const t = fold(text);
  const n = q.length;
  const m = t.length;
  if (n === 0) return { score: 0, indices: [] };
  if (n > m) return null;
  let at = 0; // cheap rejection: is it a subsequence at all
  for (const c of t) if (c === q[at] && ++at === n) break;
  if (at < n) return null;

  const boundary = (j) => j === 0 || !isWord(t[j - 1]);
  const here = (j) => HIT + (boundary(j) ? BOUNDARY : 0) + (j === 0 ? 4 : 0);
  const NEG = -Infinity;
  let prev = new Array(m).fill(NEG);
  const back = []; // back[i][j] = text index of the previous hit
  for (let j = 0; j < m; j++) if (t[j] === q[0]) prev[j] = here(j) - LEAD * j;
  back.push(new Array(m).fill(-1));
  for (let i = 1; i < n; i++) {
    const cur = new Array(m).fill(NEG);
    const bp = new Array(m).fill(-1);
    let bestFar = NEG; // max over p <= j-2 of prev[p] + GAP * p
    let farAt = -1;
    for (let j = i; j < m; j++) {
      const p = j - 2;
      if (p >= 0 && prev[p] > NEG && prev[p] + GAP * p > bestFar) { bestFar = prev[p] + GAP * p; farAt = p; }
      if (t[j] !== q[i]) continue;
      let best = NEG;
      let from = -1;
      if (prev[j - 1] > NEG) { best = prev[j - 1] + RUN; from = j - 1; }
      if (farAt >= 0) {
        const far = bestFar - GAP * (j - 1);
        if (far > best) { best = far; from = farAt; }
      }
      if (from >= 0) { cur[j] = best + here(j); bp[j] = from; }
    }
    prev = cur;
    back.push(bp);
  }
  let end = -1;
  for (let j = 0; j < m; j++) if (prev[j] > NEG && (end < 0 || prev[j] > prev[end])) end = j;
  if (end < 0) return null;
  const indices = new Array(n);
  for (let i = n - 1, j = end; i >= 0; i--) { indices[i] = j; j = back[i][j]; }
  let score = prev[end];
  if (n === m) score += 20; // the whole text
  return { score, indices };
}

export const queryTokens = (q) => String(q ?? '').split(/\s+/).filter(Boolean);

/**
 * Score an item for a query: every space separated token must match the label (full weight) or the hint (half weight).
 * Returns null, or { score, indices } where indices mark label characters only.
 */
export function scoreItem(query, item) {
  const tokens = queryTokens(query);
  if (!item) return null;
  const label = String(item.label ?? '');
  const hint = String(item.hint ?? '');
  let score = 0;
  const hit = new Set();
  for (const tok of tokens) {
    const a = fuzzyMatch(tok, label);
    if (a) { score += a.score; for (const i of a.indices) hit.add(i); continue; }
    const b = hint ? fuzzyMatch(tok, hint) : null;
    if (!b) return null;
    score += b.score * 0.5;
  }
  score -= Math.min(label.length, 60) * 0.05; // shorter labels win ties
  return { score, indices: [...hit].sort((x, y) => x - y) };
}

/** Most recent first; a key moves to the front, the list is capped. */
export function pushRecent(list, key, max = 20) {
  const k = String(key);
  return [k, ...(Array.isArray(list) ? list : []).filter((x) => x !== k)].slice(0, max);
}

const recencyBoost = (idx) => (idx < 0 ? 0 : Math.max(1, 8 - idx));

/**
 * Rank switcher items for a query. `recent` is a list of item keys, newest first.
 * An empty query lists recent picks first (in recency order), then everything else in the given order.
 * Returns [{ item, score, indices }], at most `limit`.
 */
export function rank(items, query, recent = [], { limit = 50 } = {}) {
  const order = new Map();
  (Array.isArray(recent) ? recent : []).forEach((k, i) => { if (!order.has(k)) order.set(k, i); });
  const list = Array.isArray(items) ? items : [];
  const out = [];
  if (queryTokens(query).length === 0) {
    list.forEach((item, pos) => out.push({ item, score: 0, indices: [], r: order.has(item.key) ? order.get(item.key) : Infinity, pos }));
    out.sort((a, b) => (a.r === b.r ? a.pos - b.pos : a.r - b.r));
  } else {
    list.forEach((item, pos) => {
      const s = scoreItem(query, item);
      if (s) out.push({ item, score: s.score + recencyBoost(order.has(item.key) ? order.get(item.key) : -1), indices: s.indices, pos });
    });
    out.sort((a, b) => b.score - a.score || a.pos - b.pos);
  }
  return out.slice(0, limit).map(({ item, score, indices }) => ({ item, score, indices }));
}

/** Split `text` into [{ text, hit }] runs for the code point offsets in `indices`. */
export function highlightRuns(text, indices) {
  const chars = Array.from(String(text ?? ''));
  const on = new Set(indices || []);
  const runs = [];
  chars.forEach((c, i) => {
    const hit = on.has(i);
    const last = runs[runs.length - 1];
    if (last && last.hit === hit) last.text += c; else runs.push({ text: c, hit });
  });
  return runs;
}

/* ---------- switcher items ---------- */

const QUICK_TYPES = new Set(['text', 'voice']);

/**
 * Everything the switcher can open, in default order: guilds, their channels, DMs, then people (people only when `canDM`).
 * Keys: g:<guild>, c:<channel> (guild channels and DMs), u:<user>.
 * @param {object} o
 * @param {Map|Iterable} o.guilds   guild objects with `channels` and `members`
 * @param {Map|Iterable} o.channels all known channels (for DMs)
 * @param {string} [o.meId]
 * @param {(c: object) => string} [o.titleOf]  DM title
 * @param {(u: object) => string} [o.nameOf]   person's display name
 * @param {boolean} [o.canDM]
 */
export function buildItems({ guilds, channels, meId, titleOf = (c) => c.name, nameOf = (u) => u.username, canDM = false } = {}) {
  const items = [];
  const gl = guilds instanceof Map ? [...guilds.values()] : Array.isArray(guilds) ? guilds : [];
  for (const g of gl) if (g) items.push({ key: 'g:' + g.id, kind: 'guild', id: g.id, label: String(g.name ?? ''), hint: '' });
  for (const g of gl) {
    for (const c of (g && g.channels) || []) {
      if (!c || !QUICK_TYPES.has(c.type)) continue;
      items.push({ key: 'c:' + c.id, kind: 'channel', id: c.id, label: String(c.name ?? ''), hint: String(g.name ?? ''), guildName: String(g.name ?? ''), voice: c.type === 'voice' });
    }
  }
  const cl = channels instanceof Map ? [...channels.values()] : Array.isArray(channels) ? channels : [];
  for (const c of cl) if (c && c.type === 'dm') items.push({ key: 'c:' + c.id, kind: 'dm', id: c.id, label: String(titleOf(c) ?? ''), hint: '' });
  if (canDM) {
    const seen = new Set();
    for (const g of gl) {
      for (const m of (g && g.members) || []) {
        const u = m && m.user;
        if (!u || u.id === meId) continue;
        if (seen.has(u.id)) continue;
        seen.add(u.id);
        const name = String(nameOf(u) ?? u.username ?? '');
        items.push({ key: 'u:' + u.id, kind: 'person', id: u.id, label: name, hint: u.username && u.username !== name ? u.username : '' });
      }
    }
  }
  return items;
}

/* ---------- channel stepping ---------- */

/**
 * The channel id after (dir = 1) or before (dir = -1) `currentId` in `ids`, wrapping around.
 * With `isUnread`, only unread channels qualify. Null when nothing qualifies or the only candidate is the current channel.
 */
export function stepChannel(ids, currentId, dir, isUnread = null) {
  const list = Array.isArray(ids) ? ids : [];
  const n = list.length;
  if (!n) return null;
  const step = dir < 0 ? -1 : 1;
  const cur = list.indexOf(currentId);
  const start = cur >= 0 ? cur : step > 0 ? -1 : n;
  for (let k = 1; k <= n; k++) {
    const id = list[(((start + step * k) % n) + n) % n];
    if (id === currentId) continue;
    if (!isUnread || isUnread(id)) return id;
  }
  return null;
}

/* ---------- shortcuts ---------- */

/** Display table for the help dialog; 'Mod' is Ctrl, or Command on Apple keyboards. */
export const SHORTCUTS = [
  { id: 'switcher', keys: ['Mod', 'K'], label: 'Open the quick switcher' },
  { id: 'prev-channel', keys: ['Alt', '↑'], label: 'Previous channel' },
  { id: 'next-channel', keys: ['Alt', '↓'], label: 'Next channel' },
  { id: 'prev-unread', keys: ['Alt', 'Shift', '↑'], label: 'Previous unread channel' },
  { id: 'next-unread', keys: ['Alt', 'Shift', '↓'], label: 'Next unread channel' },
  { id: 'composer', keys: ['Mod', 'E'], label: 'Focus the message box' },
  { id: 'page-up', keys: ['Page Up'], label: 'Scroll messages up' },
  { id: 'page-down', keys: ['Page Down'], label: 'Scroll messages down' },
  { id: 'close-panel', keys: ['Esc'], label: 'Close the open panel or menu' },
  { id: 'help', keys: ['Mod', '/'], label: 'Show this list' },
];

/** Key names for one SHORTCUTS entry on this platform. */
export function shortcutKeys(entry, mac = false) {
  return entry.keys.map((k) => (k === 'Mod' ? (mac ? '⌘' : 'Ctrl') : mac && k === 'Alt' ? '⌥' : mac && k === 'Shift' ? '⇧' : k));
}

/** True for elements where typing produces text, so plain keys belong to them. */
export function isTypingTarget(el) {
  if (!el || typeof el !== 'object') return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !/^(button|checkbox|radio|submit|reset|image|file|range|color)$/i.test(String(el.type || 'text'));
  return !!el.isContentEditable;
}

/**
 * Map a keydown to an action id, or null to leave it alone.
 * ctx: typing (focus is in a text field), dialogOpen, scrollsItself (focus is in something that scrolls on its own), panelOpen.
 * Only the switcher, the help dialog and the channel steppers work while typing; Ctrl/Cmd+E is for outside fields.
 */
export function keyAction(ev, { typing = false, dialogOpen = false, scrollsItself = false, panelOpen = false } = {}) {
  if (!ev || ev.defaultPrevented || ev.isComposing || dialogOpen) return null;
  const key = String(ev.key ?? '');
  const k = key.length === 1 ? key.toLowerCase() : key;
  const mod = !!(ev.ctrlKey || ev.metaKey);
  if (mod && !ev.altKey) {
    if (k === 'k' && !ev.shiftKey) return 'switcher';
    if (k === '/') return 'help';
    if (k === 'e' && !ev.shiftKey) return typing ? null : 'composer';
    return null;
  }
  if (ev.altKey && !mod) {
    if (k === 'ArrowUp') return ev.shiftKey ? 'prev-unread' : 'prev-channel';
    if (k === 'ArrowDown') return ev.shiftKey ? 'next-unread' : 'next-channel';
    return null;
  }
  if (mod || ev.altKey || ev.shiftKey || typing) return null;
  if (k === 'PageUp') return scrollsItself ? null : 'page-up';
  if (k === 'PageDown') return scrollsItself ? null : 'page-down';
  if (k === 'Escape') return panelOpen ? 'close-panel' : null;
  return null;
}

/* ---------- install ---------- */

const KINDS = { guild: 'Space', channel: 'Channel', dm: 'Message', person: 'Person' };
const NOT_STEPPABLE = new Set(['voice', 'thread', 'category']);

export function install(app) {
  app.loadStyle('features/navigation.css');
  const { h, state } = app;
  const mac = /Mac|iPhone|iPad/.test((typeof navigator !== 'undefined' && (navigator.platform || navigator.userAgent)) || '');
  let uid = 0;
  let recent = [];
  let recentFor = null;
  let openSwitcherDialog = null; // the open <dialog>, to close on logout

  const store = (fn) => { try { return fn(globalThis.localStorage); } catch { return null; } };
  const recentKey = () => 'parley.navigation.recent.' + (state.me?.id ?? '');
  function loadRecent() {
    if (recentFor === state.me?.id) return;
    recentFor = state.me?.id;
    const raw = store((ls) => ls.getItem(recentKey()));
    let list = [];
    try { list = JSON.parse(raw || '[]'); } catch { /* corrupt: start over */ }
    recent = Array.isArray(list) ? list.filter((k) => typeof k === 'string').slice(0, 20) : [];
  }
  function remember(key) {
    loadRecent();
    recent = pushRecent(recent, key);
    store((ls) => ls.setItem(recentKey(), JSON.stringify(recent)));
  }

  const unreadInfo = (c) => {
    const svc = app.use('unreadInfo');
    let r = null;
    if (svc) { try { r = svc(c); } catch { r = null; } }
    if (r && typeof r === 'object') return !!r.unread || Number(r.mentions) > 0;
    return state.unread.has(c.id);
  };
  const muted = (x) => { const svc = app.use('isMuted'); try { return !!(svc && svc(x)); } catch { return false; } };
  const dmChannels = () => [...state.channels.values()].filter((c) => c.type === 'dm');
  const steppable = (list) => list.filter((c) => c && !NOT_STEPPABLE.has(c.type));

  // Channels of the view on screen, in the order the list shows them.
  function viewIds() {
    const g = state.guilds.get(state.guildId);
    if (!g) return dmChannels().map((c) => c.id);
    let list = g.channels;
    const grouper = app.use('channelGroups');
    if (grouper) {
      try {
        const groups = grouper(g, g.channels);
        if (Array.isArray(groups)) list = groups.flatMap((x) => (x && Array.isArray(x.channels) ? x.channels : []));
      } catch { list = g.channels; }
    }
    return steppable(list).map((c) => c.id);
  }
  // Every channel you could read, current view first so "next" stays close to where you are.
  function allIds() {
    const here = viewIds();
    const seen = new Set(here);
    const out = [...here];
    for (const g of state.guilds.values()) for (const c of steppable(g.channels)) if (!seen.has(c.id)) { seen.add(c.id); out.push(c.id); }
    for (const c of dmChannels()) if (!seen.has(c.id)) { seen.add(c.id); out.push(c.id); }
    return out;
  }
  function go(dir, unreadOnly) {
    const ids = unreadOnly ? allIds() : viewIds();
    const isUnread = unreadOnly
      ? (id) => { const c = state.channels.get(id) || findGuildChannel(id); return !!c && !muted(c) && unreadInfo(c); }
      : null;
    const to = stepChannel(ids, state.channelId, dir, isUnread);
    if (to != null) Promise.resolve(app.selectChannel(to)).catch(() => {});
  }
  function findGuildChannel(id) {
    for (const g of state.guilds.values()) { const c = g.channels.find((x) => x.id === id); if (c) return c; }
    return null;
  }

  /* quick switcher */

  function openSwitcher() {
    if (!state.me || openSwitcherDialog) return;
    loadRecent();
    const id = 'qs' + (++uid);
    const items = buildItems({
      guilds: state.guilds,
      channels: state.channels,
      meId: state.me.id,
      titleOf: (c) => app.channelTitle(c),
      nameOf: (u) => app.displayName(u),
      canDM: typeof app.use('openDM') === 'function',
    });
    let results = [];
    let active = 0;
    let picked = null;
    let dlg = null;

    const input = h('input', {
      class: 'qs-input', type: 'text', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': id + '-list', 'aria-autocomplete': 'list',
      'aria-label': 'Jump to a space, channel or person', placeholder: 'Jump to a space, channel or person', autocomplete: 'off', spellcheck: 'false', maxlength: '100',
    });
    const list = h('ul', { class: 'qs-list', role: 'listbox', id: id + '-list', 'aria-label': 'Results' });
    const empty = h('p', { class: 'qs-empty', role: 'status' });

    const setActive = (i, scroll = true) => {
      const rows = list.children;
      if (!rows.length) { active = 0; input.removeAttribute('aria-activedescendant'); return; }
      active = (i + rows.length) % rows.length;
      for (let n = 0; n < rows.length; n++) {
        rows[n].classList.toggle('active', n === active);
        rows[n].setAttribute('aria-selected', n === active ? 'true' : 'false');
      }
      input.setAttribute('aria-activedescendant', rows[active].id);
      if (scroll) rows[active].scrollIntoView?.({ block: 'nearest' });
    };
    const choose = (i) => {
      const r = results[i];
      if (!r) return;
      picked = r.item;
      dlg.close();
    };
    const render = () => {
      results = rank(items, input.value, recent);
      list.replaceChildren(...results.map((r, i) => h('li', {
        id: `${id}-o${i}`, class: 'qs-item', role: 'option', 'aria-selected': 'false',
        onclick: () => choose(i), onpointermove: () => { if (active !== i) setActive(i, false); },
      },
      h('span', { class: 'qs-kind' }, r.item.voice ? 'Voice' : KINDS[r.item.kind]),
      h('span', { class: 'qs-label' }, r.item.kind === 'channel' ? (r.item.voice ? '' : '# ') : '', highlightRuns(r.item.label, r.indices).map((p) => (p.hit ? h('mark', null, p.text) : p.text))),
      r.item.hint ? h('span', { class: 'qs-hint' }, r.item.hint) : null)));
      empty.textContent = results.length ? '' : input.value.trim() ? 'Nothing matches that.' : 'Nothing to jump to yet.';
      setActive(0);
    };
    input.addEventListener('input', render);
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); choose(active); } // also stops the dialog form from submitting
      else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); dlg.close(); }
    });

    const done = app.dialog({
      title: 'Quick switcher', submitLabel: false, cancelLabel: 'Close',
      content: (box, d) => {
        dlg = d;
        d.classList.add('qs');
        openSwitcherDialog = d;
        box.append(input, list, empty);
        render();
        input.focus();
      },
    });
    Promise.resolve(done).then(() => {
      openSwitcherDialog = null;
      if (!picked) return;
      remember(picked.key);
      if (picked.kind === 'guild') return app.selectGuild(picked.id);
      if (picked.kind === 'person') return app.use('openDM')?.(picked.id);
      return app.selectChannel(picked.id);
    }).catch((e) => app.toast((e && e.message) || 'Could not open that.'));
  }

  /* shortcuts help */

  function openHelp() {
    app.dialog({
      title: 'Keyboard shortcuts', submitLabel: false, cancelLabel: 'Close',
      content: (box, d) => {
        d.classList.add('kbd-help');
        box.append(h('dl', { class: 'kbd-list' }, SHORTCUTS.flatMap((s) => [
          h('dt', null, s.label),
          h('dd', null, shortcutKeys(s, mac).map((k, i) => [i ? ' ' : null, h('kbd', null, k)])),
        ])));
      },
    });
  }

  /* global keys */

  const run = {
    switcher: openSwitcher,
    help: openHelp,
    composer: () => app.composer.focus(),
    'prev-channel': () => go(-1, false),
    'next-channel': () => go(1, false),
    'prev-unread': () => go(-1, true),
    'next-unread': () => go(1, true),
    'close-panel': () => app.closePanel(),
    'page-up': () => pageScroll(-1),
    'page-down': () => pageScroll(1),
  };
  function pageScroll(dir) {
    const box = document.querySelector('.messages');
    if (box) box.scrollBy({ top: dir * Math.max(80, box.clientHeight * 0.9), behavior: 'smooth' });
  }

  const onKey = (e) => {
    if (!state.me) return;
    const t = e.target;
    const action = keyAction(e, {
      typing: isTypingTarget(t),
      dialogOpen: !!document.querySelector('dialog[open]'),
      scrollsItself: !!(t && t.closest && t.closest('.messages, .panel, .side, .members, .menu')),
      panelOpen: !!document.querySelector('.panel:not([hidden])'),
    });
    if (!action) return;
    e.preventDefault();
    run[action]();
  };
  document.addEventListener('keydown', onKey); // bubble phase: the composer, menus and dialogs get first refusal

  app.on('logout', () => {
    recent = [];
    recentFor = null;
    if (openSwitcherDialog) { const d = openSwitcherDialog; openSwitcherDialog = null; d.close(); }
  });
}
