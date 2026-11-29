// Parley web client: UI, state and the plugin host (`app`, see FEATURES.md 2.2). All user/server text goes through text nodes (see dom.js).
import { createApi } from './api.js';
import { connectGateway } from './gateway.js';
import { createHooks } from './hooks.js';
import { brandMark } from './brand.js';
import { voicesMark } from './voices.js';
import { installSwipes, tick } from './swipe.js';
import { welcomePage, ghostChannels, quietPage, markArt, markGlyph, ghostList } from './welcome.js';
import { createSettings } from './settings.js';
import { keepDraft, draft, ruled, waiting } from './loading.js';
import { API_BASE, apiUrl } from './server.js';
import { h, icon, iconOf, addIcon, toast, attempt, dialog, confirmDialog, menu, closeMenu, loadStyle } from './dom.js';
import {
  upsert, mergeHistory, applyNewer, liveUpsert, mergeDms, channelChanged, shouldLoadNewer, removeById, cmpId, groupMessages, fmtTime, fmtDay, initials, hue,
  statusOf, sortMembers, typingText, createTypingTracker, typingDue, errText, waitText, orderMenu, USER_MENU_ORDER, USER_MENU_SECTIONS, CHANNEL_MENU_ORDER, CHANNEL_MENU_SECTIONS, channelSlug, inviteCodeOf, MAKER, MAKER_URL, MAKER_CREDIT,
} from './state.js';

const PAGE = 50;
const TOKEN_KEY = 'parley.token';
const SEL_KEY = 'parley.selection';
const STATUSES = ['online', 'idle', 'dnd'];
const STATUS_LABEL = { online: 'Online', idle: 'Idle', dnd: 'Do not disturb', offline: 'Offline' };
const LISTED = { has: (type) => type !== 'dm' && type !== 'thread' }; // every type but dm and thread appears in a guild's channel list

const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

const s = {
  token: ls.get(TOKEN_KEY),
  me: null,
  guilds: new Map(), // guild id -> guild + { channels (text and voice, sorted), members, ...feature extras }
  channels: new Map(), // every known channel of any type
  presences: new Map(),
  guildId: null, // a guild id or a registered view id
  channelId: null,
  lastChannel: new Map(),
  unread: new Set(),
  messages: [],
  hasMore: false,
  loading: false,
  loadError: null,
  loadingOlder: false,
  hasNewer: false,
  loadingNewer: false,
  epoch: 0,
  chanSeq: 0,
  unseen: false,
  editing: null,
  drafts: new Map(),
  typing: createTypingTracker(),
  typingSent: null,
  typingShown: '',
  gen: 0,
  gw: null,
  retry: 0,
  retryTimer: null,
  tick: null,
  pendingGuild: null,
  restored: false,
  panel: null,
  membersPanel: null, // the panel body showing the member list on a narrow screen
  sending: false,
};

/* ---------- small helpers ---------- */

function safe(fn, ...args) {
  try { return fn(...args); } catch (e) { console.error('[parley]', e); return undefined; }
}

const sortChannels = (list) => list.slice().sort((a, b) => a.position - b.position || cmpId(a.id, b.id));
const normChannel = (c) => ({ ...c, type: c.type || 'text', parent_id: c.parent_id ?? null });
const curGuild = () => s.guilds.get(s.guildId) || null;
const curChannel = () => s.channels.get(s.channelId) || null;
const guildOf = (c) => (c && c.guild_id ? s.guilds.get(c.guild_id) || null : null);
const defaultChannel = (g) => g.channels.find((c) => c.type === 'text') || g.channels[0] || null;
// Voice channels and types with a channel view (forum, stage, ...) have no message list or composer of their own.
const canWrite = (c) => !!c && c.type !== 'voice' && (!hooks.channelView(c.type) || !!hooks.channelView(c.type).composer);
const fail = (e) => { if (!e || !e.toasted) toast(errText(e)); };

/** Visible-in-this-context check for registry items with an optional `when(...args)`. */
function visible(item, ...args) {
  if (!item || typeof item !== 'object') return false;
  if (typeof item.when !== 'function') return true;
  try { return !!item.when(...args); } catch (e) { console.error('[parley]', e); return false; }
}

/** Registry items -> { label, danger, run } menu entries; `args` go to both `when` and `run`. */
function menuItems(list, args) {
  return list.filter((it) => visible(it, ...args)).map((it) => ({
    label: it.label, icon: it.icon, danger: it.danger, disabled: it.disabled, run: () => it.run?.(...args),
  }));
}

// Space and account menu rows by label: an icon for each, and no trailing ellipsis (the icon column already says "opens something").
const MENU_ICONS = {
  'Invite people': 'invite', 'Copy invite code': 'copy', Invites: 'link',
  'Create channel': 'hash', 'Create category': 'folder', 'Create event': 'calendar', Events: 'calendar',
  'Space settings': 'settings', 'Rename space': 'edit', Roles: 'shield', Emoji: 'smile', Stickers: 'sticker', Soundboard: 'speaker',
  'Welcome screen': 'door', AutoMod: 'filter', 'Audit log': 'list', Bans: 'ban',
  Mute: 'bell-off', Unmute: 'bell', Notifications: 'bell', 'Leave space': 'leave', 'Delete space': 'trash',
  'View profile': 'user', 'Edit profile': 'edit', Appearance: 'palette', 'Account settings': 'settings', Security: 'lock',
  'Developer portal': 'code', 'Turn on notifications': 'bell', 'Turn off notifications': 'bell-off', 'Log out': 'logout',
  'Edit channel': 'settings', Rename: 'edit', Permissions: 'shield', 'Make private': 'lock', 'Make public': 'unlock', 'Forum settings': 'settings',
  Integrations: 'plug', 'Move up': 'up', 'Move down': 'down', 'Mark as read': 'check', Delete: 'trash',
};
function dressMenu(items) {
  return items.map((it) => {
    if (typeof it.label !== 'string') return it;
    const label = it.label.replace(/\s*(?:…|\.\.\.)$/, '');
    return { ...it, label, icon: it.icon || MENU_ICONS[label] };
  });
}

function channelTitle(c) {
  if (!c) return '';
  if (c.type === 'dm') {
    const people = Array.isArray(c.recipients) ? c.recipients : [];
    const others = people.filter((u) => u.id !== s.me?.id);
    const names = (others.length ? others : people).map((u) => hooks.displayName(u, { channel: c }));
    return (c.name && c.name.trim()) || names.join(', ') || 'Direct message';
  }
  return c.name;
}

const channelIcon = (c) => {
  if (c.type === 'voice') return 'speaker';
  if (c.type === 'dm') return 'at';
  const t = hooks.listChannelTypes().find((x) => x && x.type === c.type && x.icon);
  return t ? t.icon : 'hash';
};

function userName(channel, userId) {
  const g = guildOf(channel);
  const u = g?.members.find((m) => m.user.id === userId)?.user || channel?.recipients?.find?.((r) => r.id === userId);
  return u ? hooks.displayName(u, { channel, guild: g }) : 'Someone';
}

function avatar(user, cls = '') {
  const el = h('span', { class: 'avatar ' + cls, 'aria-hidden': 'true', 'data-user-id': user.id }, initials(hooks.displayName(user, {})));
  el.style.setProperty('--h', hue(user.id));
  // A picture goes on top of the initials; only same-origin profile media is ever used, and a broken image falls back to the initials.
  const src = hooks.avatarUrl(user);
  if (typeof src === 'string' && /^\/api\/profile-media\/[0-9a-f]{32}$/.test(src)) {
    const img = h('img', { src, alt: '', loading: 'lazy', draggable: 'false' });
    img.addEventListener('error', () => img.remove());
    el.append(img);
  }
  return el;
}

function nameEl(user, cls, guild) {
  const el = h('span', { class: cls, 'data-user-id': user.id }, hooks.displayName(user, { guild }));
  const color = hooks.nameColor(user, guild);
  if (color) el.style.color = color;
  const badge = safe(() => hooks.use('nameBadge')?.(user)); // e.g. hearth's member mark
  if (badge) el.append(badge);
  return el;
}

function dot(status) {
  return h('span', { class: 'dot dot-' + status, role: 'img', 'aria-label': STATUS_LABEL[status] || status, title: STATUS_LABEL[status] || status });
}

/* ---------- hooks and the app object ---------- */

// What to repaint when a registry or customisation point changes.
const CHANGE_PART = {
  MessageDecorator: 'messages', MessageAction: 'messages', HeaderAction: 'header', HeaderDecorator: 'header',
  MemberDecorator: 'members', MemberAction: 'members', GuildMenuItem: 'side', ChannelMenuItem: 'side', ChannelRenderer: 'side',
  ComposerAction: 'composer', UserMenuItem: null, View: 'all', text: 'all', name: 'all', color: 'all', avatar: 'all', perm: 'all',
};
let pendingParts = null;
function schedule(part) {
  if (!part) return;
  if (!pendingParts) {
    pendingParts = new Set();
    queueMicrotask(() => {
      const parts = pendingParts;
      pendingParts = null;
      for (const p of parts.has('all') ? ['all'] : parts) rerender(p);
    });
  }
  pendingParts.add(part);
}

const hooks = createHooks({
  textNode: (t) => document.createTextNode(t),
  h,
  onChange: (kind) => schedule(kind in CHANGE_PART ? CHANGE_PART[kind] : 'all'),
});

/* ---------- api with session and rate-limit handling ---------- */

const rawApi = createApi({ baseUrl: API_BASE, getToken: () => s.token });

function noteRateLimit(seconds) { toast(waitText(seconds)); }

// A 401 on a protected call means the token is dead; any 429 gets one toast with the wait.
function guard(promise, { session = true } = {}) {
  return promise.catch((e) => {
    if (e && e.status === 401 && session) endSession('Your session expired. Please sign in again.');
    else if (e && e.status === 429) { e.toasted = true; noteRateLimit(e.retry_after); }
    throw e;
  });
}

const api = Object.fromEntries(Object.entries(rawApi).map(([name, fn]) => [name, (...a) => guard(fn(...a), { session: name !== 'register' && name !== 'login' })]));

async function authFetch(path, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', 'Bearer ' + s.token);
  const res = await fetch(apiUrl(path), { ...init, headers });
  if (res.status === 401) endSession('Your session expired. Please sign in again.');
  else if (res.status === 429) {
    let wait = Number(res.headers.get('retry-after'));
    try { const body = await res.clone().json(); if (typeof body.retry_after === 'number') wait = body.retry_after; } catch { /* keep the header value */ }
    noteRateLimit(wait);
  }
  return res;
}

/* ---------- shell (built once; features keep stable references to its slots) ---------- */

const root = document.getElementById('root');
keepDraft(); // the boot figure in index.html, kept for every later wait before anything replaces #root

addIcon('menu', 'M4 7h16M4 12h16M4 17h10');

const refs = buildShell();

function buildShell() {
  const banner = h('div', { class: 'banner', role: 'status', hidden: true });
  const viewList = h('ul', { class: 'rail-list rail-views' });
  const railSep = h('hr', { class: 'rail-sep', hidden: true });
  const railList = h('ul', { class: 'rail-list' });
  const rail = h('nav', { class: 'rail', 'aria-label': 'Spaces' },
    h('div', { class: 'rail-brand', title: 'Kith' }, brandMark({ stroke: 3.6 })),
    viewList, railSep, railList,
    // an empty slot waiting for a space: dashed, like the bubble on the welcome page that is still to be filled
    h('button', { class: 'rail-btn rail-create', type: 'button', title: 'Create a space', 'aria-label': 'Create a space', onclick: createGuildFlow }, icon('plus')),
    h('button', { class: 'rail-btn', type: 'button', title: 'Join with invite code', 'aria-label': 'Join with invite code', onclick: joinFlow }, icon('link')));

  const guildChev = icon('chev'); guildChev.classList.add('guild-chev');
  const guildBtn = h('button', { class: 'guild-name', type: 'button', 'aria-haspopup': 'menu', onclick: (e) => openGuildMenu(e.currentTarget) },
    h('span', { class: 'guild-label' }), guildChev);
  const inviteBtn = h('button', { class: 'icon-btn', type: 'button', title: 'Copy invite', 'aria-label': 'Copy invite', onclick: inviteFlow }, icon('invite'));
  const channelList = h('ul', { class: 'channels' });
  const addChannel = h('button', { class: 'icon-btn', type: 'button', title: 'Create channel', 'aria-label': 'Create channel', onclick: createChannelFlow }, icon('plus'));
  const channelsHead = h('div', { class: 'section-head' }, h('span', null, 'Channels'), addChannel);
  const ghostSlot = h('div', { class: 'ghost-slot', hidden: true });
  const chanSection = h('div', { class: 'chan-section' }, channelsHead, channelList, ghostSlot);
  const viewSide = h('div', { class: 'view-side', hidden: true });
  const sideBottom = h('div', { class: 'side-bottom' });
  // A button that opens the app's own menu: the native <select> popup ignores the theme.
  const statusChev = icon('chev');
  const status = h('button', {
    class: 'status-btn', type: 'button', 'aria-haspopup': 'menu', 'data-value': 'online', 'aria-label': 'Your status: Online',
    onclick: (e) => openStatusMenu(e.currentTarget),
  }, h('span', { class: 'dot dot-online', 'aria-hidden': 'true' }), h('span', { class: 'status-label' }, STATUS_LABEL.online), statusChev);
  const meName = h('span', { class: 'me-name' });
  const meAvatar = h('span', { class: 'me-avatar' });
  const userBtn = h('button', {
    class: 'icon-btn', type: 'button', title: 'Account menu', 'aria-label': 'Account menu', 'aria-haspopup': 'menu',
    onclick: (e) => menu(e.currentTarget, userMenuItems(), { title: s.me ? hooks.displayName(s.me, {}) : null }),
  }, icon('more'));
  const navClose = h('button', { class: 'icon-btn nav-close', type: 'button', title: 'Close channels', 'aria-label': 'Close channels', onclick: () => setNav(false) }, icon('close'));
  const side = h('aside', { class: 'side', id: 'nav-side', 'aria-label': 'Channels' },
    h('header', { class: 'side-head' }, guildBtn, inviteBtn, navClose),
    chanSection, viewSide, sideBottom,
    h('div', { class: 'me' }, meAvatar, h('div', { class: 'me-text' }, meName, status), userBtn));

  const header = h('header', { class: 'main-head' });
  // Narrow screens only (CSS hides it elsewhere): opens the rail and channel list as one drawer.
  const navBtn = h('button', {
    class: 'icon-btn nav-toggle', type: 'button', title: 'Channels', 'aria-label': 'Open channels', 'aria-expanded': 'false', 'aria-controls': 'nav-side',
    onclick: () => setNav(!refs.app.classList.contains('nav-open')),
  }, icon('menu'), h('span', { class: 'nav-dot', hidden: true }));
  const scrim = h('div', { class: 'nav-scrim', 'aria-hidden': 'true', onclick: () => setNav(false) });
  const scroller = h('div', { class: 'messages', tabindex: '0', role: 'log', 'aria-label': 'Messages', 'aria-live': 'off', onscroll: onScroll });
  // when the list gets shorter (a keyboard opening, the composer growing) a reader at the newest message stays there
  new ResizeObserver(() => { if (pinned) scrollBottom(); }).observe(scroller);
  const pill = h('button', { class: 'pill', type: 'button', hidden: true, onclick: () => { s.unseen = false; scrollBottom(); updatePill(); } }, icon('down'), ' New messages');
  const jump = h('button', { class: 'pill', type: 'button', hidden: true, onclick: () => jumpToPresent() }, icon('down'), ' Jump to present');
  const typingEl = h('div', { class: 'typing', 'aria-live': 'polite' });
  const tray = h('div', { class: 'composer-tray' });
  const actionsEl = h('div', { class: 'composer-actions' });
  const input = h('textarea', {
    class: 'composer-input', rows: '1', maxlength: '2000', 'aria-label': 'Message', placeholder: 'Write a message', onkeydown: onComposerKey, oninput: onComposerInput,
  });
  const sendBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Send');
  const form = h('form', { class: 'composer', onsubmit: (e) => { e.preventDefault(); send(); } },
    tray, h('div', { class: 'composer-row' }, actionsEl, input, sendBtn));
  const main = h('main', { class: 'main' }, banner, header, h('div', { class: 'stage' }, scroller, pill, jump), typingEl, form);

  const membersEl = h('aside', { class: 'members', 'aria-label': 'Members' });
  const panelEl = h('aside', { class: 'panel', 'aria-label': 'Panel', hidden: true, tabindex: '-1', onkeydown: (e) => { if (e.key === 'Escape' && !e.defaultPrevented) closePanel(); } });
  const app = h('div', {
    class: 'app',
    onkeydown: (e) => { if (e.key === 'Escape' && !e.defaultPrevented && app.classList.contains('nav-open')) { e.preventDefault(); setNav(false); } },
  }, rail, side, scrim, main, membersEl, panelEl);
  return {
    app, rail, side, main, navBtn, banner, viewList, railSep, railList, guildBtn, inviteBtn, addChannel, channelsHead, chanSection, channelList, ghostSlot, viewSide, sideBottom, status, meName, meAvatar,
    header, scroller, pill, jump, typingEl, tray, actionsEl, input, sendBtn, form, membersEl, panelEl,
  };
}

function wipeShell() {
  for (const k of ['viewList', 'railList', 'channelList', 'viewSide', 'membersEl', 'scroller', 'header', 'actionsEl', 'meName', 'meAvatar']) refs[k].replaceChildren();
  refs.typingEl.textContent = '';
  refs.input.value = '';
  refs.input.style.height = '';
  refs.railSep.hidden = true;
  refs.pill.hidden = true;
  refs.jump.hidden = true;
  refs.app.classList.remove('has-panel', 'no-members');
  setBanner(null);
}

function setBanner(text) {
  refs.banner.hidden = !text;
  refs.banner.textContent = text || '';
}

/* ---------- dialogs and panels exposed to features ---------- */

function openPanel({ title = '', render, onClose } = {}) {
  closePanel();
  const body = h('div', { class: 'panel-body' });
  const heading = h('h2', { class: 'panel-title' }, title);
  const rec = { onClose, opener: document.activeElement, handle: null };
  rec.handle = {
    body,
    setTitle(t) { heading.textContent = t; },
    close() { if (s.panel === rec) closePanel(); },
  };
  s.panel = rec;
  refs.panelEl.replaceChildren(
    h('header', { class: 'panel-head' }, heading,
      h('button', { class: 'icon-btn', type: 'button', title: 'Close panel', 'aria-label': 'Close panel', onclick: () => closePanel() }, icon('close'))),
    body);
  refs.panelEl.hidden = false;
  refs.app.classList.add('has-panel');
  // a panel opened from the phone drawer (Friends, say) must not sit underneath it
  setNav(false, { restoreFocus: false });
  try {
    const r = render?.(body, rec.handle);
    if (r && typeof r.then === 'function') r.then(undefined, (e) => { console.error('[parley]', e); body.replaceChildren(h('p', { class: 'panel-error' }, errText(e))); });
  } catch (e) {
    console.error('[parley]', e);
    body.replaceChildren(h('p', { class: 'panel-error' }, 'This panel could not be shown.'));
  }
  refs.panelEl.focus({ preventScroll: true });
  return rec.handle;
}

function closePanel() {
  const rec = s.panel;
  if (!rec) return;
  s.panel = null;
  const hadFocus = refs.panelEl.contains(document.activeElement);
  refs.panelEl.hidden = true;
  refs.panelEl.replaceChildren();
  refs.app.classList.remove('has-panel');
  if (rec.onClose) safe(rec.onClose);
  if (hadFocus && rec.opener && rec.opener.isConnected) rec.opener.focus();
}

/* ---------- auth screen ---------- */

function showAuth(message) {
  document.title = 'Kith';
  let mode = 'login';
  const err = h('p', { class: 'form-error', role: 'alert' }, message || '');
  const user = h('input', { id: 'au-user', name: 'username', type: 'text', required: true, maxlength: 32, autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false' });
  const pass = h('input', { id: 'au-pass', name: 'password', type: 'password', required: true, maxlength: 128, autocomplete: 'current-password' });
  const submit = h('button', { class: 'btn btn-primary btn-wide', type: 'submit' }, 'Sign in');
  const code = h('input', { id: 'au-code', name: 'code', type: 'text', inputmode: 'numeric', maxlength: 16, autocomplete: 'one-time-code', autocapitalize: 'off', spellcheck: 'false' });
  const codeField = h('label', { class: 'field', for: 'au-code', hidden: true }, h('span', null, 'Authentication code (or a backup code)'), code);
  const passHint = h('span', { class: 'field-hint', hidden: true }, '8 characters or more. You can change the name people see later.');
  // Sign in / Create account: two halves of one switch, the highlighter sliding to the one chosen
  const modeBtn = (m, label) => h('button', { class: 'auth-mode', type: 'button', 'data-mode': m, 'aria-pressed': String(m === mode), onclick: () => { if (mode !== m) { setMode(m); tick(); } user.focus(); } }, label);
  const modes = h('div', { class: 'auth-modes', role: 'group', 'aria-label': 'Account' }, modeBtn('login', 'Sign in'), modeBtn('register', 'Create account'));
  function setMode(m) {
    mode = m;
    const reg = m === 'register';
    modes.classList.toggle('is-register', reg);
    for (const b of modes.querySelectorAll('.auth-mode')) b.setAttribute('aria-pressed', String(b.dataset.mode === m));
    passHint.hidden = !reg;
    pass.minLength = reg ? 8 : 0;
    submit.textContent = reg ? 'Create account' : 'Sign in';
    pass.setAttribute('autocomplete', reg ? 'new-password' : 'current-password');
    err.textContent = '';
    codeField.hidden = true; code.value = '';
  }
  const form = h('form', {
    class: 'auth-form',
    onsubmit: async (e) => {
      e.preventDefault();
      submit.disabled = true;
      err.textContent = '';
      try {
        const res = mode === 'register' ? await api.register(user.value.trim(), pass.value)
          : await api.login(user.value.trim(), pass.value, codeField.hidden ? undefined : code.value.trim());
        s.token = res.token;
        s.me = res.user;
        ls.set(TOKEN_KEY, res.token);
        startSession();
      } catch (ex) {
        submit.disabled = false;
        if (mode === 'login' && (ex.error === 'mfa_required' || ex.error === 'invalid_code')) {
          const first = codeField.hidden;
          codeField.hidden = false;
          err.textContent = first && ex.error === 'mfa_required' ? 'Enter the code from your authenticator app.' : errText(ex);
          code.focus(); code.select();
          return;
        }
        err.textContent = errText(ex);
        (ex.error === 'invalid_password' ? pass : user).focus();
      }
    },
  },
  modes,
  h('label', { class: 'field', for: 'au-user' }, h('span', null, 'Username'), user),
  h('label', { class: 'field', for: 'au-pass' }, h('span', null, 'Password'), pass, passHint),
  codeField, err, submit);
  root.replaceChildren(authShell(form));
  user.focus();
}

// The boot screen: the mark being drawn, with what it waits for under it. When the connection fails, the two voices stay
// drawn but apart, with no common ground lit, and a way to try again.
function showBoot(text, retry) {
  const node = draft(h, text, { cls: retry ? 'is-stopped' : '' });
  if (retry) {
    node.querySelector('.boot-caption').classList.add('is-error');
    node.append(h('button', { class: 'btn', type: 'button', onclick: retry.onclick }, retry.label));
  }
  root.replaceChildren(node);
}

// The landing: one column on an empty sheet, set like a dictionary entry. The mark as two voices (client/voices.js),
// the word, what it means, and the way in. Compass crosses hold the sheet's corners, as on the boot screen.
function authShell(content) {
  // without WebGL, or if the GPU drops it, the flat mark with its CSS entrance
  const flat = () => brandMark({ cls: 'auth-mark', stroke: 0.7 });
  const figure = h('div', { class: 'auth-figure', 'aria-hidden': 'true' });
  const page = h('main', { class: 'auth' },
    ['tl', 'tr', 'bl', 'br'].map((c) => h('i', { class: 'auth-corner ' + c, 'aria-hidden': 'true' })),
    h('div', { class: 'auth-col' },
      figure,
      h('h1', { class: 'auth-word' }, 'kith'),
      h('p', { class: 'auth-def' }, h('span', { class: 'auth-say' }, '/kɪθ/'), h('i', null, 'noun'),
        h('span', null, 'your friends and neighbours, the people you talk with.')),
      content),
    h('p', { class: 'auth-foot' }, 'Kith is hosted for you: nothing to install, nothing to run.',
      h('span', { class: 'auth-credit' }, 'made by ', h('a', { class: 'link', href: MAKER_URL, target: '_blank', rel: 'noopener noreferrer' }, '@' + MAKER))));
  figure.append(voicesMark(page, { onLost: () => figure.replaceChildren(flat()) }) || flat());
  return page;
}

/* ---------- session lifecycle ---------- */

async function boot() {
  if (!s.token) return showAuth();
  showBoot('connecting');
  try {
    s.me = await rawApi.me();
  } catch (e) {
    if (e && e.status === 401) { clearToken(); return showAuth('Your session expired. Please sign in again.'); }
    return showBoot(errText(e), { label: 'Try again', onclick: boot });
  }
  startSession();
}

function clearToken() { s.token = null; ls.set(TOKEN_KEY, null); }

function startSession() {
  s.syncing = true; // until the first READY: lists draw as skeletons, the reading area as the mark being drawn
  root.replaceChildren(refs.app);
  syncNav();
  renderMe();
  renderSide();
  renderMembers();
  renderMessages();
  connect();
  clearInterval(s.tick);
  s.tick = setInterval(renderTyping, 1000);
}

function connect() {
  const gen = ++s.gen;
  s.gw?.close();
  s.gw = connectGateway({
    baseUrl: API_BASE,
    token: s.token,
    onDispatch: (t, d) => { if (gen === s.gen) dispatch(t, d); },
    onError: (_ev, readyState) => {
      if (gen !== s.gen) return;
      if (readyState === 2) streamClosed(gen);
      else setBanner('Connection lost. Reconnecting…');
    },
  });
}

// The browser gave up on the stream: either the token is dead or the server is unreachable.
async function streamClosed(gen) {
  s.gw?.close();
  setBanner('Connection lost. Retrying…');
  try {
    await rawApi.me();
  } catch (e) {
    if (gen !== s.gen) return;
    if (e && e.status === 401) return endSession('Your session ended. Please sign in again.');
  }
  if (gen !== s.gen) return;
  s.retry = Math.min((s.retry || 1000) * 2, 15000);
  clearTimeout(s.retryTimer);
  s.retryTimer = setTimeout(() => { if (gen === s.gen) connect(); }, s.retry);
}

function resetState() {
  s.gen++;
  s.gw?.close();
  s.gw = null;
  clearTimeout(s.retryTimer);
  clearInterval(s.tick);
  closeMenu();
  closePanel();
  Object.assign(s, {
    me: null, guilds: new Map(), channels: new Map(), presences: new Map(), guildId: null, channelId: null, lastChannel: new Map(),
    syncing: false, unread: new Set(), messages: [], hasMore: false, loading: false, loadError: null, loadingOlder: false, hasNewer: false, loadingNewer: false,
    epoch: s.epoch + 1, chanSeq: s.chanSeq + 1, unseen: false, editing: null, drafts: new Map(), typing: createTypingTracker(),
    typingSent: null, typingShown: '', retry: 0, pendingGuild: null, restored: false, sending: false,
  });
  refs.form.classList.remove('sending');
  wipeShell();
  hooks.emit('logout');
}

function endSession(message) {
  if (!s.token && !s.me) return;
  clearToken();
  document.querySelectorAll('dialog').forEach((d) => d.close());
  resetState();
  showAuth(message);
}

async function logout() {
  if (!s.token) return;
  // Ask the server to revoke the token, but never leave the user stuck on a slow or failed request.
  let timer;
  await Promise.race([rawApi.logout().catch(() => {}), new Promise((r) => { timer = setTimeout(r, 3000); })]);
  clearTimeout(timer);
  document.querySelectorAll('dialog').forEach((d) => d.close());
  clearToken();
  resetState();
  showAuth();
}

/* ---------- gateway events ---------- */

function dispatch(t, d) {
  safe(core, t, d);
  hooks.emit('dispatch', t, d);
}

function core(t, d) {
  switch (t) {
    case 'READY': return onReady(d);
    case 'GUILD_CREATE': return onGuildCreate(d);
    case 'GUILD_UPDATE': return upsertGuild(d);
    case 'GUILD_DELETE': return removeGuild(d.id);
    case 'CHANNEL_CREATE': return onChannelCreate(d);
    case 'CHANNEL_UPDATE': return upsertChannel(d);
    case 'CHANNEL_DELETE': return removeChannel(d.id);
    case 'GUILD_MEMBER_ADD': return onMemberAdd(d);
    case 'GUILD_MEMBER_REMOVE': return onMemberRemove(d);
    case 'MESSAGE_CREATE': return onMessageCreate(d);
    case 'MESSAGE_UPDATE': return onMessageUpdate(d);
    case 'MESSAGE_DELETE': return onMessageDelete(d);
    case 'TYPING_START': return onTyping(d);
    case 'PRESENCE_UPDATE': return onPresence(d);
    default: return undefined;
  }
}

function normGuild(g) {
  const channels = sortChannels((g.channels || []).map(normChannel).filter((c) => LISTED.has(c.type)));
  return { ...g, channels, members: g.members || [] };
}

function onReady(d) {
  const first = !s.restored;
  s.syncing = false;
  const prevChannel = s.channelId;
  const prevGuild = s.guildId;
  s.me = d.user;
  s.guilds = new Map();
  const channels = new Map();
  for (const g of d.guilds || []) {
    const ng = normGuild(g);
    s.guilds.set(g.id, ng);
    for (const c of ng.channels) channels.set(c.id, c);
  }
  // DMs and threads are not part of READY's guild lists: keep what we know; features refresh theirs on 'ready'.
  for (const [id, c] of s.channels) if ((c.type === 'dm' || c.type === 'thread') && (!c.guild_id || s.guilds.has(c.guild_id))) channels.set(id, c);
  // READY carries the user's DM channels: merge them so a saved DM selection resolves.
  mergeDms(channels, d.dms, normChannel);
  s.channels = channels;
  s.presences = new Map((d.presences || []).map((p) => [p.user_id, p.status]));
  s.retry = 0;
  setBanner(null);
  if (first) {
    s.restored = true;
    try {
      const sel = JSON.parse(ls.get(SEL_KEY) || 'null');
      if (sel && (s.guilds.has(sel.guildId) || hooks.view(sel.guildId))) { s.guildId = sel.guildId; s.channelId = sel.channelId; }
    } catch { /* ignore a corrupt saved selection */ }
  }
  if (!s.guilds.has(s.guildId) && !hooks.view(s.guildId)) s.guildId = s.guilds.keys().next().value ?? null;
  const g = curGuild();
  const ch = curChannel();
  if (g) { if (!ch || ch.guild_id !== g.id) s.channelId = defaultChannel(g)?.id ?? null; } else if (!ch || ch.guild_id) s.channelId = null;
  if (s.guildId !== prevGuild) closePanel();
  if (s.channelId !== prevChannel) { s.messages = []; s.chanSeq++; s.loadingOlder = false; s.hasNewer = false; s.loadingNewer = false; }
  if (s.editing && s.editing.channelId !== s.channelId) s.editing = null;
  renderAll();
  if (canWrite(curChannel())) loadChannel(s.channelId, { refresh: true });
  else resetMessages();
  hooks.emit('ready', d);
}

function onGuildCreate(d) {
  if (!d || !d.guild) return;
  const { guild, channels, members, ...extras } = d;
  const known = s.guilds.has(guild.id);
  upsertGuild({ ...extras, ...guild, channels, members });
  if (s.pendingGuild === guild.id || (!known && !s.guildId)) { s.pendingGuild = null; selectGuild(guild.id); }
}

function onChannelCreate(ch) {
  const known = s.channels.has(ch.id);
  const c = upsertChannel(ch);
  if (!known && c && c.type === 'text' && !s.channelId && c.guild_id === s.guildId) selectChannel(c.id);
}

function onMemberAdd(d) {
  const g = s.guilds.get(d.guild_id);
  if (!g || g.members.some((m) => m.user.id === d.member.user.id)) return;
  g.members = g.members.concat(d.member);
  if (g.id === s.guildId) renderMembers();
}

function onMemberRemove(d) {
  const g = s.guilds.get(d.guild_id);
  const uid = d.user?.id ?? d.user_id;
  if (!g || !g.members.some((m) => m.user.id === uid)) return;
  g.members = g.members.filter((m) => m.user.id !== uid);
  if (g.id === s.guildId) renderMembers();
}

function onMessageCreate(m) {
  s.typing.remove(m.channel_id, m.author.id);
  if (m.channel_id === s.channelId) {
    const fresh = !s.messages.some((x) => x.id === m.id);
    const near = nearBottom();
    s.messages = liveUpsert(s.messages, m, s.hasNewer);
    if (!near && fresh && m.author.id !== s.me.id) s.unseen = true;
    renderMessages(m.author.id === s.me.id ? 'bottom' : 'auto');
    renderTyping();
  } else if (m.author.id !== s.me.id) {
    s.unread.add(m.channel_id);
    renderRail();
    renderSide();
  }
}

function onMessageUpdate(m) {
  if (m.channel_id !== s.channelId || !s.messages.some((x) => x.id === m.id)) return;
  if (s.editing && s.editing.id === m.id && !s.editing.dirty) s.editing = null;
  s.messages = upsert(s.messages, m);
  renderMessages('keep');
}

function onMessageDelete(d) {
  if (d.channel_id !== s.channelId) return;
  if (s.editing && s.editing.id === d.id) s.editing = null;
  const next = removeById(s.messages, d.id);
  if (next !== s.messages) { s.messages = next; renderMessages('keep'); }
}

function onTyping(d) {
  if (!s.me || d.user_id === s.me.id) return;
  s.typing.add(d.channel_id, d.user_id);
  renderTyping();
}

function onPresence(d) {
  s.presences.set(d.user_id, d.status);
  renderMembers();
  if (s.me && d.user_id === s.me.id) showStatus(d.status);
  // a view (direct messages) shows presence in its list and the open conversation's header shows the other person's
  else if (hooks.view(s.guildId)) { renderSide(); if (curChannel()?.type === 'dm') renderHeader(); }
}

/* ---------- state mutation API (also used by features) ---------- */

function upsertGuild(patch) {
  if (!patch || patch.id == null) return null;
  const old = s.guilds.get(patch.id);
  const next = normGuild({ ...old, ...patch, channels: patch.channels ?? old?.channels, members: patch.members ?? old?.members });
  if (patch.channels) for (const [id, c] of s.channels) if (c.guild_id === next.id && LISTED.has(c.type) && !next.channels.some((x) => x.id === id)) s.channels.delete(id);
  s.guilds.set(next.id, next);
  for (const c of next.channels) s.channels.set(c.id, { ...s.channels.get(c.id), ...c });
  renderRail();
  if (next.id === s.guildId) { renderSide(); renderHeader(); renderMembers(); renderMessages('keep'); }
  return next;
}

function removeGuild(id) {
  const had = s.guilds.delete(id);
  for (const [cid, c] of s.channels) {
    if (c.guild_id !== id) continue;
    s.channels.delete(cid);
    s.unread.delete(cid);
    s.drafts.delete(cid);
  }
  s.lastChannel.delete(id);
  if (!had) return;
  if (s.guildId === id) {
    const next = s.guilds.keys().next().value ?? hooks.listViews()[0]?.id ?? null;
    if (next != null) selectGuild(next); else go(null, null, { focus: false });
  } else renderRail();
}

function upsertChannel(ch) {
  if (!ch || ch.id == null) return null;
  const c = normChannel({ ...s.channels.get(ch.id), ...ch });
  s.channels.set(c.id, c);
  const g = guildOf(c);
  if (g && LISTED.has(c.type)) g.channels = sortChannels(g.channels.filter((x) => x.id !== c.id).concat(c));
  if (!g || g.id === s.guildId) renderSide();
  if (c.id === s.channelId) renderHeader();
  return c;
}

function removeChannel(id) {
  const c = s.channels.get(id);
  if (!c) return;
  const doomed = [id, ...[...s.channels.values()].filter((x) => x.parent_id === id).map((x) => x.id)];
  const wasCurrent = doomed.includes(s.channelId);
  for (const did of doomed) {
    const x = s.channels.get(did);
    s.channels.delete(did);
    s.unread.delete(did);
    s.drafts.delete(did);
    for (const [k, v] of s.lastChannel) if (v === did) s.lastChannel.delete(k);
    const g = guildOf(x);
    if (g) g.channels = g.channels.filter((y) => y.id !== did);
  }
  if (wasCurrent) {
    const g = curGuild();
    const parent = c.parent_id && s.channels.get(c.parent_id);
    go(s.guildId, parent ? parent.id : g ? defaultChannel(g)?.id ?? null : null, { focus: false });
  } else { renderRail(); renderSide(); }
}

function upsertMessage(m) {
  if (!m || m.channel_id !== s.channelId) return;
  const fresh = !s.messages.some((x) => x.id === m.id);
  s.messages = liveUpsert(s.messages, m, s.hasNewer);
  renderMessages(fresh ? 'auto' : 'keep');
}

/* ---------- selection and loading ---------- */

function selectGuild(id) {
  const g = s.guilds.get(id);
  if (!g && !hooks.view(id)) return Promise.resolve();
  const rc = s.channels.get(s.lastChannel.get(id));
  let ch = null;
  if (rc && (g ? rc.guild_id === id : true)) ch = rc.id;
  else if (g) ch = defaultChannel(g)?.id ?? null;
  return go(id, ch, { focus: false, announceGuild: true });
}

// Selects any channel in state.channels. Options: { focus = true, around } where `around` is a message id to load around and scroll to.
/* ---------- narrow screens: the rail and channel list slide in together as one drawer ---------- */

const narrow = window.matchMedia('(max-width: 760px)');

function setNav(open, { restoreFocus = true } = {}) {
  const was = refs.app.classList.contains('nav-open');
  open = !!open && narrow.matches;
  refs.app.classList.toggle('nav-open', open);
  refs.navBtn.setAttribute('aria-expanded', String(open));
  refs.navBtn.setAttribute('aria-label', open ? 'Close channels' : 'Open channels');
  syncNav();
  if (open && !was) (refs.side.querySelector('.chan.active') || refs.side.querySelector('button:not([disabled]):not([hidden])'))?.focus();
  else if (!open && was && restoreFocus) refs.navBtn.focus();
}

// Off-screen columns must not take focus; while the drawer is open, the conversation behind it must not either.
function syncNav() {
  const open = refs.app.classList.contains('nav-open');
  const n = narrow.matches;
  refs.rail.inert = n && !open;
  refs.side.inert = n && !open;
  refs.main.inert = n && open;
}

narrow.addEventListener('change', () => setNav(false, { restoreFocus: false }));
installSwipes({
  app: refs.app, main: refs.main, rail: refs.rail, side: refs.side, narrow,
  isOpen: () => refs.app.classList.contains('nav-open'), setOpen: (open) => setNav(open, { restoreFocus: false }),
});

// A dot on the menu button when something outside the open channel is unread.
function updateNavDot() {
  const elsewhere = refs.railList.querySelector('.gicon.unread') || refs.viewList.querySelector('.unread') || refs.channelList.querySelector('.chan.unread');
  refs.navBtn.querySelector('.nav-dot').hidden = !elsewhere;
}

function selectChannel(id, opts = {}) {
  setNav(false, { restoreFocus: false });
  if (id == null) return go(s.guildId, null, opts);
  const ch = s.channels.get(id);
  if (!ch) return Promise.resolve();
  let gid = s.guildId;
  if (guildOf(ch)) gid = ch.guild_id;
  else if (ch.type === 'dm' && hooks.view('@me')) gid = '@me'; // the DM list lives in the @me view
  return go(gid, id, opts);
}

function go(guildId, channelId, { focus = true, around = null, announceGuild = false } = {}) {
  const guildChanged = guildId !== s.guildId;
  const changed = channelChanged(s.channelId, channelId);
  if (guildChanged) closePanel();
  s.guildId = guildId;
  s.channelId = channelId;
  s.editing = null;
  s.unseen = false;
  s.loadingOlder = false;
  s.hasNewer = false;
  s.loadingNewer = false;
  s.chanSeq++;
  s.messages = [];
  const ch = channelId ? s.channels.get(channelId) : null;
  if (ch) {
    if (ch.type !== 'thread') s.lastChannel.set(guildId, channelId);
    s.unread.delete(channelId);
  }
  ls.set(SEL_KEY, JSON.stringify({ guildId, channelId }));
  renderAll();
  let loaded = Promise.resolve();
  if (canWrite(ch)) {
    loaded = loadChannel(channelId, { around });
    if (focus) refs.input.focus();
  } else resetMessages();
  if (guildChanged || announceGuild) hooks.emit('guild-selected', guildId);
  if (changed) hooks.emit('channel-selected', channelId);
  return loaded;
}

function resetMessages() {
  s.epoch++;
  s.chanSeq++;
  s.messages = [];
  s.hasNewer = false;
  s.loadingNewer = false;
  s.loading = false;
  s.hasMore = false;
  s.loadError = null;
  renderMessages('bottom');
}

async function loadChannel(id, { refresh = false, around = null } = {}) {
  const soft = refresh && !s.loading && s.messages.length > 0;
  const epoch = ++s.epoch;
  if (!soft) {
    s.loading = true;
    s.loadError = null;
    s.hasMore = false;
    s.hasNewer = false;
    renderMessages('bottom');
  } else if (s.hasNewer) return; // reading an older window: a refresh would splice the latest page onto it
  try {
    const page = (await api.listMessages(id, around ? { around, limit: PAGE } : { limit: PAGE })).slice().reverse();
    if (epoch !== s.epoch || id !== s.channelId) return;
    const newest = s.messages[s.messages.length - 1];
    if (soft && page.length >= PAGE && newest && cmpId(page[0].id, newest.id) > 0) {
      s.messages = page; // gap while disconnected: start over from the latest page
      s.hasMore = true;
    } else {
      s.messages = mergeHistory(s.messages, page);
      if (!soft) { s.hasMore = around ? true : page.length >= PAGE; s.hasNewer = !!around; }
    }
    s.loading = false;
    s.loadError = null;
    renderMessages(around ? 'keep' : soft ? 'auto' : 'bottom');
    if (around) { scrollToMessage(around); checkNewer(); }
  } catch (e) {
    if (epoch !== s.epoch || id !== s.channelId) return;
    s.loading = false;
    if (soft) fail(e); else s.loadError = errText(e);
    renderMessages('keep');
  }
}

async function loadOlder() {
  if (!s.hasMore || s.loadingOlder || s.loading || !s.messages.length || !s.channelId) return;
  const id = s.channelId;
  const seq = s.chanSeq;
  s.loadingOlder = true;
  renderMessages('keep');
  try {
    const page = await api.listMessages(id, { before: s.messages[0].id, limit: PAGE });
    if (seq !== s.chanSeq) return;
    s.hasMore = page.length >= PAGE;
    s.messages = mergeHistory(s.messages, page);
    s.loadingOlder = false;
    renderMessages('prepend');
  } catch (e) {
    if (seq !== s.chanSeq) return;
    s.loadingOlder = false;
    fail(e);
    renderMessages('keep');
  }
}

function checkNewer() {
  if (shouldLoadNewer({ hasNewer: s.hasNewer, loading: s.loading, loadingNewer: s.loadingNewer, nearBottom: nearBottom(), count: s.messages.length })) loadNewer();
}

async function loadNewer() {
  const id = s.channelId;
  const seq = s.chanSeq;
  s.loadingNewer = true;
  try {
    const page = await api.listMessages(id, { after: s.messages[s.messages.length - 1].id, limit: PAGE });
    if (seq !== s.chanSeq) return;
    // a live message dropped while the gap was open and created after this page was cut can be missed; "Jump to present" reloads.
    ({ messages: s.messages, hasNewer: s.hasNewer } = applyNewer(s.messages, page, PAGE));
    s.loadingNewer = false;
    renderMessages('keep');
    checkNewer();
  } catch (e) {
    if (seq !== s.chanSeq) return;
    s.loadingNewer = false;
    fail(e);
  }
}

/** Drop the older window and reload the latest page. */
function jumpToPresent() {
  if (!s.channelId) return Promise.resolve();
  s.chanSeq++;
  s.messages = [];
  s.hasNewer = false;
  s.loadingNewer = false;
  s.unseen = false;
  return loadChannel(s.channelId);
}

/** Scroll a loaded message into the middle of the view and flash it. Returns false when it is not loaded. */
function scrollToMessage(id) {
  const row = [...refs.scroller.querySelectorAll('.msg')].find((el) => el.dataset.id === String(id));
  if (!row) return false;
  row.scrollIntoView({ block: 'center' });
  row.classList.remove('flash');
  void row.offsetWidth; // restart the animation when flashed twice in a row
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 2200);
  return true;
}

/* ---------- rendering ---------- */

function rerender(part = 'all') {
  if (!s.me) return;
  switch (part) {
    case 'rail': return renderRail();
    case 'side': return renderSide();
    case 'header': return renderHeader();
    case 'members': return renderMembers();
    case 'messages': return renderMessages('keep');
    case 'composer': return renderComposer();
    default:
      renderRail(); renderSide(); renderHeader(); renderMembers(); renderComposer(); renderMessages('keep');
      return undefined;
  }
}

function renderAll() {
  if (!s.me) return;
  renderRail();
  renderSide();
  renderHeader();
  renderMembers();
  renderMessages('bottom');
  const draft = s.drafts.get(s.channelId) || '';
  if (refs.input.value !== draft) refs.input.value = draft;
  autosize();
  renderComposer();
  renderTyping();
}

// Composer locks (FEATURES.md 3.16.0): any feature may lock the composer with a reason; the first reason shows as the placeholder.
const composerLocks = new Map();
function setComposerLock(id, reason) {
  if (reason) composerLocks.set(String(id), String(reason)); else composerLocks.delete(String(id));
  renderComposer();
}

function renderComposer() {
  if (!s.me) return;
  const cur = curChannel();
  refs.form.hidden = !!(cur && hooks.channelView(cur.type) && !hooks.channelView(cur.type).composer);
  const lock = composerLocks.size ? [...composerLocks.values()][0] : null;
  // with no channel open there is nothing to write to: say where to go instead of showing controls that do nothing
  const idle = !cur;
  const where = hooks.view(s.guildId) ? 'Pick a conversation to write in.' : s.guilds.size === 0 ? 'Nowhere to write yet. Start or join a space first.' : 'Pick a channel to write in.';
  refs.input.placeholder = lock || (idle ? where : 'Write a message');
  refs.form.classList.toggle('idle', idle);
  refs.sendBtn.hidden = idle;
  const ok = canWrite(cur) && !lock;
  refs.input.disabled = !ok;
  refs.sendBtn.disabled = !ok || s.sending;
  const buttons = hooks.listComposerActions().filter((a) => a && typeof a === 'object').map((a) => h('button', {
    class: 'icon-btn', type: 'button', title: a.label, 'aria-label': a.label, 'data-action': a.id,
    onclick: (e) => attempt(() => a.run?.(e.currentTarget)),
  }, a.icon ? iconOf(a.icon) : a.label));
  refs.actionsEl.replaceChildren(...buttons);
  refs.actionsEl.hidden = buttons.length === 0 || idle;
  refs.actionsEl.toggleAttribute('inert', !ok);
}

function renderMe() {
  if (!s.me) return;
  refs.meName.textContent = hooks.displayName(s.me, {});
  refs.meAvatar.replaceChildren(avatar(s.me));
}

function renderRail() {
  if (!s.me) return;
  const views = hooks.listViews().map(({ id, view }) => {
    const active = id === s.guildId;
    const item = view?.railItem || {};
    const label = item.label || id;
    const badge = typeof item.badge === 'function' && safe(() => item.badge());
    return h('li', null, h('button', {
      class: 'gicon view-btn' + (active ? ' active' : '') + (badge ? ' unread' : ''), type: 'button', title: label, 'data-view': id,
      'aria-label': label + (badge ? ' (unread messages)' : ''), 'aria-current': active ? 'true' : null,
      onclick: () => { if (!active) selectGuild(id); },
    }, item.icon ? iconOf(item.icon) : initials(label)));
  });
  refs.viewList.replaceChildren(...views);
  refs.railSep.hidden = views.length === 0;
  const guildIconOf = hooks.use('guildIcon');
  const isMuted = hooks.use('isMuted');
  const items = [...s.guilds.values()].map((g) => {
    const active = g.id === s.guildId;
    const infos = g.channels.map((c) => unreadOf(c));
    const unread = !active && infos.some((i) => i.unread);
    const mentions = infos.reduce((n, i) => n + i.mentions, 0);
    const url = guildIconOf ? safe(guildIconOf, g) : null;
    const btn = h('button', {
      class: 'gicon' + (active ? ' active' : '') + (unread ? ' unread' : '') + (url ? ' has-icon' : '') + (isMuted && safe(isMuted, g) ? ' muted' : ''), type: 'button', title: g.name,
      'aria-label': g.name + (mentions ? ` (${mentions} mentions)` : unread ? ' (unread messages)' : ''), 'aria-current': active ? 'true' : null, onclick: () => { if (!active) selectGuild(g.id); },
    }, typeof url === 'string' && url.startsWith('/api/') ? h('img', { src: url, alt: '', class: 'gicon-img' }) : initials(g.name),
    mentions > 0 && h('span', { class: 'mention-badge', 'aria-hidden': 'true' }, mentions > 99 ? '99+' : String(mentions)));
    btn.style.setProperty('--h', hue(g.id));
    return h('li', null, btn);
  });
  refs.railList.replaceChildren(...items);
  // the brand's lens is common ground: it stays empty until you belong to a space
  refs.app.classList.toggle('solo', s.guilds.size === 0);
  updateNavDot();
}

function viewTitle(v) {
  return (v && (safe(() => v.title?.()) || v.railItem?.label)) || 'Kith';
}

function renderSide() {
  if (!s.me) return;
  if (s.syncing) {
    refs.chanSection.hidden = false;
    refs.viewSide.hidden = true;
    refs.channelsHead.hidden = true;
    refs.ghostSlot.hidden = true;
    refs.inviteBtn.hidden = true;
    refs.addChannel.hidden = true;
    refs.guildBtn.firstChild.textContent = 'Kith';
    refs.guildBtn.disabled = true;
    refs.channelList.replaceChildren(ruled(h, 'channels', ''));
    return;
  }
  const g = curGuild();
  const v = g ? null : hooks.view(s.guildId);
  refs.chanSection.hidden = !!v;
  refs.viewSide.hidden = !v;
  refs.guildBtn.firstChild.textContent = g ? g.name : v ? viewTitle(v) : 'No space yet';
  refs.guildBtn.title = g ? g.name : '';
  refs.guildBtn.disabled = !g;
  refs.inviteBtn.hidden = !g;
  refs.addChannel.hidden = !g || !hooks.can('manage_channels', g, s.me.id);
  refs.channelsHead.hidden = !g;
  refs.channelList.replaceChildren(...channelListItems(g));
  const alone = !g && !v;
  refs.guildBtn.classList.toggle('is-empty', alone);
  refs.ghostSlot.hidden = !alone;
  if (alone && !refs.ghostSlot.firstChild) refs.ghostSlot.append(ghostChannels());
  updateNavDot();
  refs.viewSide.replaceChildren();
  if (v && typeof v.renderSide === 'function') safe(() => {
    const r = v.renderSide(refs.viewSide);
    if (r && typeof r.then === 'function') r.then(undefined, (e) => console.error('[parley]', e));
  });
  renderMe();
  showStatus(statusOf(s.presences, s.me.id));
}

const channelMenu = (c) => menuItems(hooks.listChannelMenuItems(), [s.channels.get(c.id) || c, guildOf(c)]);
// Titled with the channel, sectioned and iconed like the space and account menus; Delete last.
const openChannelMenu = (anchor, c) => menu(anchor, dressMenu(orderMenu(channelMenu(c), CHANNEL_MENU_ORDER, CHANNEL_MENU_SECTIONS, 0)), { title: '#' + channelTitle(s.channels.get(c.id) || c) });

// Unread state: the 'unreadInfo' service (server-backed read states) wins over the client-side set.
function unreadOf(c) {
  const svc = hooks.use('unreadInfo');
  const r = svc ? safe(svc, c) : null;
  if (r && typeof r === 'object') return { unread: !!r.unread, mentions: Math.max(0, Number(r.mentions) || 0) };
  return { unread: s.unread.has(c.id), mentions: 0 };
}

// Channel list, optionally grouped by the 'channelGroups' service: (guild, channels) → [{ id, name, collapsed, toggle, channels }].
function channelListItems(g) {
  if (!g) return [];
  const grouper = hooks.use('channelGroups');
  const groups = grouper ? safe(grouper, g, g.channels) : null;
  if (!Array.isArray(groups)) return g.channels.map((c) => channelItem(c, g));
  const out = [];
  for (const grp of groups) {
    if (!grp || !Array.isArray(grp.channels)) continue;
    if (grp.name) {
      out.push(h('li', { class: 'chan-group' + (grp.collapsed ? ' collapsed' : ''), 'data-group-id': grp.id ?? '' },
        h('button', { class: 'chan-group-btn', type: 'button', 'aria-expanded': grp.collapsed ? 'false' : 'true', onclick: () => grp.toggle?.() },
          icon('chev'), h('span', null, grp.name))));
    }
    const shown = grp.collapsed ? grp.channels.filter((c) => c.id === s.channelId || unreadOf(c).mentions > 0) : grp.channels;
    for (const c of shown) out.push(channelItem(c, g));
  }
  return out;
}

function channelItem(c, g) {
  const active = c.id === s.channelId;
  const info = unreadOf(c);
  const unread = !active && info.unread;
  const select = () => selectChannel(c.id);
  const custom = hooks.channelRenderer(c.type);
  let body = custom ? safe(custom, c, { guild: g, active, unread, select }) : null;
  if (!(body instanceof Node)) {
    body = h('button', {
      class: 'chan' + (active ? ' active' : '') + (unread ? ' unread' : ''), type: 'button', 'aria-current': active ? 'page' : null,
      onclick: () => { if (!active) select(); },
    }, icon(channelIcon(c)), h('span', { class: 'chan-name' }, c.name),
    !active && info.mentions > 0 ? h('span', { class: 'mention-badge', role: 'img', 'aria-label': `${info.mentions} mentions` }, info.mentions > 99 ? '99+' : String(info.mentions))
      : unread && h('span', { class: 'badge', role: 'img', 'aria-label': 'unread' }));
  }
  const hasMenu = channelMenu(c).length > 0;
  const li = h('li', { class: 'chan-item', 'data-channel-id': c.id }, body,
    hasMenu && h('button', {
      class: 'icon-btn chan-more', type: 'button', title: 'Channel options', 'aria-label': `Options for ${c.name}`, 'aria-haspopup': 'menu',
      onclick: (e) => openChannelMenu(e.currentTarget, c),
    }, icon('more')));
  if (hasMenu) li.addEventListener('contextmenu', (e) => { e.preventDefault(); openChannelMenu({ x: e.clientX, y: e.clientY }, c); });
  return li;
}

// Beside a conversation's name: the other person's presence, or how many people a group holds.
const STATUS_WORD = { online: 'online', idle: 'idle', dnd: 'do not disturb', offline: 'offline' };
function dmNote(c) {
  const people = Array.isArray(c.recipients) ? c.recipients : [];
  if (c.owner_id != null) return h('span', { class: 'head-note' }, people.length + ' people');
  const other = people.find((u) => u.id !== s.me?.id);
  if (!other) return null;
  const st = statusOf(s.presences, other.id);
  return h('span', { class: 'head-note head-presence', 'data-status': st }, h('span', { class: 'dot dot-' + st, 'aria-hidden': 'true' }), STATUS_WORD[st] || st);
}

function renderHeader() {
  if (!s.me) return;
  const c = curChannel();
  const g = curGuild();
  const v = g ? null : hooks.view(s.guildId);
  const alone = !c && !g && !v;
  const title = c ? channelTitle(c) : g ? 'No channel' : v ? viewTitle(v) : 'Welcome, ' + hooks.displayName(s.me, {});
  const actions = h('div', { class: 'head-actions' });
  refs.header.replaceChildren(...[refs.navBtn, c && h('span', { class: 'head-icon' }, icon(channelIcon(c))), h('h2', { class: 'chan-title' }, title), alone && h('span', { class: 'head-note' }, 'no space yet'), c?.type === 'dm' && dmNote(c), actions].filter(Boolean));
  if (c) {
    const cg = guildOf(c);
    for (const a of hooks.listHeaderActions()) {
      if (!visible(a, c, cg)) continue;
      actions.append(h('button', {
        class: 'icon-btn', type: 'button', title: a.label, 'aria-label': a.label, 'data-action': a.id,
        onclick: (e) => attempt(() => a.run?.(c, cg, e.currentTarget)),
      }, a.icon ? iconOf(a.icon) : a.label));
    }
    // the members column is hidden below 1020px; there the header offers it as a panel (CSS hides this button on wide screens)
    if (cg) actions.append(h('button', { class: 'icon-btn head-members', type: 'button', title: 'Members', 'aria-label': 'Members', onclick: () => openMembersPanel() }, icon('members')));
    for (const d of hooks.listHeaderDecorators()) if (typeof d === 'function') safe(d, c, cg, refs.header);
  }
  document.title = c ? (g ? `#${title} · ${g.name} · Kith` : `${title} · Kith`) : 'Kith';
}

/** The space the saved selection points at (not a view such as the DM page), or null. */
function savedSpace() {
  try { const sel = JSON.parse(ls.get(SEL_KEY) || 'null'); return sel && sel.guildId && !hooks.view(sel.guildId) ? sel.guildId : null; } catch { return null; }
}

function renderMembers() {
  if (!s.me) return;
  const g = curGuild();
  if (s.syncing) {
    // a members column only when the space the reader left off in is coming back, so it does not appear just to vanish
    const back = savedSpace();
    refs.app.classList.toggle('no-members', !back);
    refs.membersEl.replaceChildren(back ? ruled(h, 'members', '') : '');
    return;
  }
  refs.app.classList.toggle('no-members', !g);
  if (!g) { refs.membersEl.replaceChildren(); if (s.membersPanel?.isConnected) closePanel(); return; }
  const { present, offline } = sortMembers(g.members, s.presences);
  const focusedUser = refs.membersEl.contains(document.activeElement) ? document.activeElement.dataset?.userId : null;
  const row = (m) => {
    const st = statusOf(s.presences, m.user.id);
    const li = h('li', { class: 'member' + (st === 'offline' ? ' off' : ''), 'data-user-id': m.user.id },
      h('span', { class: 'av-wrap' }, avatar(m.user), dot(st)),
      nameEl(m.user, 'member-name', g),
      m.user.id === g.owner_id && h('span', { class: 'tag tag-owner' }, 'owner'),
      m.user.id === s.me.id && h('span', { class: 'tag' }, 'you'));
    const items = () => menuItems(hooks.listMemberActions(), [m, g]);
    if (items().length > 0) {
      li.tabIndex = 0;
      li.setAttribute('aria-haspopup', 'menu');
      li.classList.add('clickable');
      const open = (e) => { if (!e.target.closest('button, a, input')) menu(li, items()); };
      li.addEventListener('click', open);
      li.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === li) { e.preventDefault(); open(e); } });
    }
    for (const d of hooks.listMemberDecorators()) if (typeof d === 'function') safe(d, m, li, g);
    return li;
  };
  const section = (label, list) => list.length > 0 && [h('h3', { class: 'members-head' }, h('span', null, label), h('span', null, String(list.length))), h('ul', { class: 'member-list' }, list.map(row))];
  const build = () => [section('Online', present), section('Offline', offline)].flat().filter(Boolean);
  refs.membersEl.replaceChildren(...build());
  // on a narrow screen the column is hidden and the same list lives in the side panel
  if (s.membersPanel?.isConnected) s.membersPanel.replaceChildren(...build());
  // A presence change rebuilds the list; keep keyboard focus on the same member.
  if (focusedUser) [...refs.membersEl.querySelectorAll('.member')].find((li) => li.dataset.userId === focusedUser)?.focus();
}

function openMembersPanel() {
  openPanel({
    title: 'Members',
    render: (body) => { body.classList.add('members-panel'); s.membersPanel = body; renderMembers(); },
    onClose: () => { s.membersPanel = null; },
  });
}

function nearBottom() {
  const el = refs.scroller;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}

function scrollBottom() { refs.scroller.scrollTop = refs.scroller.scrollHeight; }

function updatePill() { refs.jump.hidden = !s.hasNewer; refs.pill.hidden = !s.unseen || s.hasNewer; }

// whether the reader was at the newest message before the list last changed size (the phone keyboard opening, say)
let pinned = true;

function onScroll() {
  pinned = nearBottom();
  if (!s.me) return;
  if (nearBottom() && s.unseen) { s.unseen = false; updatePill(); }
  if (refs.scroller.scrollTop < 60) loadOlder();
  // open actions whose message has scrolled out of view would belong to nothing on screen
  const open = touchOpen && refs.scroller.querySelector('.msg.touch-open');
  if (open) {
    const r = open.getBoundingClientRect(); const v = refs.scroller.getBoundingClientRect();
    if (r.bottom < v.top || r.top > v.bottom) closeTouch();
  }
  checkNewer();
}

function emptyState(title, body, actions = []) {
  return h('div', { class: 'empty' }, h('h3', null, title), body && h('p', null, body), actions.length > 0 && h('div', { class: 'empty-actions' }, actions));
}

// mode: 'bottom' stick to the end, 'auto' stick only if already near the end, 'prepend' keep the view while older rows are added, 'keep' leave the scroll position alone.
// A channel view (FEATURES.md 3.16.0) is rendered once per selection and kept; rerenders reuse its node.
function channelViewNode(c) {
  if (s.cview && s.cview.id === c.id && s.cview.type === c.type) return s.cview.node;
  dropChannelView();
  const node = h('div', { class: 'channel-view', 'data-channel-type': c.type });
  const cleanup = safe(() => hooks.channelView(c.type).render(node, c, guildOf(c)));
  s.cview = { id: c.id, type: c.type, node, cleanup: typeof cleanup === 'function' ? cleanup : null };
  return node;
}
function dropChannelView() {
  if (!s.cview) return;
  const { cleanup } = s.cview;
  s.cview = null;
  if (cleanup) safe(cleanup);
}

let touchOpen = null; // the id of the message whose actions a tap opened on a touch screen
function closeTouch() {
  touchOpen = null;
  for (const m of document.querySelectorAll('.msg.touch-open')) m.classList.remove('touch-open');
}
function renderMessages(mode = 'auto') {
  if (!s.me) return;
  const el = refs.scroller;
  if (s.cview && s.cview.id !== s.channelId) dropChannelView();
  if (s.syncing) { el.replaceChildren(draft(h, 'gathering your spaces and conversations', { cls: 'in-app' })); return; }
  const stick = mode === 'bottom' || (mode === 'auto' && nearBottom());
  const prevTop = el.scrollTop;
  const prevHeight = el.scrollHeight;
  // the first message in view and where it sits: the rows are new nodes, so a change above it (a tag, a reaction) would
  // otherwise slide it by that change's height
  const view = el.getBoundingClientRect();
  const anchor = !stick && mode !== 'prepend' ? [...el.querySelectorAll('.msg[data-id]')].find((r) => r.getBoundingClientRect().bottom > view.top) : null;
  const anchorId = anchor?.dataset.id;
  const anchorAt = anchor ? anchor.getBoundingClientRect().top : 0;
  const editFocused = s.editing && el.contains(document.activeElement) && document.activeElement.classList.contains('edit-input');
  const g = curGuild();
  const c = curChannel();
  const v = g ? null : hooks.view(s.guildId);
  let nodes;
  if (!c) {
    if (!g && !v) {
      const who = hooks.displayName(s.me, {});
      nodes = [welcomePage({ who, initials: initials(who), start: createGuildFlow, join: joinFlow })];
    } else if (v) nodes = [(typeof v.renderEmpty === 'function' && safe(() => v.renderEmpty())) || emptyState(viewTitle(v), 'Choose a conversation from the list.')];
    else nodes = [emptyState('No channels here yet', hooks.can('manage_channels', g, s.me.id) ? 'Add the first one with the plus button next to Channels.' : 'Nobody has created a channel here yet.')];
  } else if (hooks.channelView(c.type)) {
    nodes = [channelViewNode(c)];
  } else if (c.type === 'voice') {
    nodes = [emptyState(c.name, 'This is a voice channel. It has no text messages.')];
  } else if (s.loading) {
    nodes = [ruled(h, 'messages', 'Loading messages')];
  } else if (s.loadError) {
    nodes = [emptyState('Could not load messages', s.loadError, [h('button', { class: 'btn', type: 'button', onclick: () => loadChannel(c.id) }, 'Try again')])];
  } else {
    const cg = guildOf(c);
    const label = channelTitle(c);
    nodes = [];
    nodes.push(s.loadingOlder
      ? waiting(h, 'loading older messages')
      : !s.hasMore && ((c.type === 'dm' && safe(() => hooks.use('conversationStart')?.(c, s.messages.length > 0))) || h('div', { class: 'start' }, h('h3', null, c.type === 'dm' || c.type === 'thread' ? label : '#' + label), h('p', null, s.messages.length ? (c.type === 'dm' ? 'Your conversation starts here.' : 'The channel starts here.') : 'No messages yet. Write the first one below.'))));
    for (const grp of groupMessages(s.messages)) {
      if (grp.newDay) nodes.push(h('div', { class: 'day', role: 'separator' }, h('span', null, fmtDay(grp.firstT))));
      nodes.push(renderGroup(grp, c, cg));
    }
  }
  el.replaceChildren(...nodes.filter(Boolean));
  if (touchOpen && !el.querySelector('.msg.touch-open')) touchOpen = null; // gone from view (another channel, deleted): forget it
  // the welcome is a page read from the top, not a conversation that grows at the bottom
  // write scrollTop only when it must change: a write, even of the same value, stops a fling on iOS
  const setTop = (top) => { if (Math.abs(el.scrollTop - top) >= 1) el.scrollTop = top; };
  if (stick && !el.querySelector('.welcome')) setTop(el.scrollHeight - el.clientHeight);
  else if (mode === 'prepend') setTop(prevTop + (el.scrollHeight - prevHeight));
  else {
    const again = anchorId && el.querySelector(`.msg[data-id="${CSS.escape(anchorId)}"]`);
    setTop(again ? el.scrollTop + (again.getBoundingClientRect().top - anchorAt) : prevTop);
  }
  if (editFocused) focusEdit();
  updatePill();
}

function messageActions(m, ctx) {
  const mine = !!s.me && m.author.id === s.me.id;
  const list = hooks.listMessageActions().filter((a) => visible(a, m, ctx)).map((a) => ({ ...a }));
  if (mine) list.push({ id: 'edit', icon: 'edit', label: 'Edit message', run: () => startEdit(m) });
  if (mine || (ctx.guild && hooks.can('manage_messages', ctx.guild, s.me.id))) list.push({ id: 'delete', icon: 'trash', label: 'Delete message', danger: true, run: () => deleteFlow(m) });
  return list;
}

function renderGroup(grp, c, g) {
  const head = h('div', { class: 'msg-head' },
    avatar(grp.author),
    nameEl(grp.author, 'msg-author', g),
    h('time', { class: 'msg-time', datetime: grp.items[0].created_at, title: fmtTime(grp.items[0].created_at) }, shortTime(grp.items[0].created_at)));
  const rows = grp.items.map((m, i) => {
    const ctx = { message: m, channel: c, guild: g };
    const editing = s.editing && s.editing.id === m.id;
    const row = h('div', { class: 'msg' + (i > 0 ? ' cont' : '') + (editing ? ' editing' : '') + (!editing && touchOpen === String(m.id) ? ' touch-open' : ''), 'data-id': m.id, 'data-author': m.author.id },
      i > 0 && h('time', { class: 'cont-time', datetime: m.created_at, title: fmtTime(m.created_at) }, shortTime(m.created_at)));
    if (editing) {
      row.append(editBox(m));
      return row;
    }
    const before = h('div', { class: 'msg-before' });
    const after = h('div', { class: 'msg-after' });
    const text = h('div', { class: 'msg-text' }, renderBody(m.content, ctx), m.edited_at && h('span', { class: 'edited', title: 'Edited ' + fmtTime(m.edited_at) }, ' (edited)'));
    const actions = messageActions(m, ctx);
    row.append(before, text, after);
    if (actions.length) {
      row.append(h('div', { class: 'msg-actions' }, actions.map((a) => h('button', {
        class: 'icon-btn' + (a.danger ? ' danger' : ''), type: 'button', title: a.label, 'aria-label': a.label, 'data-action': a.id,
        // on a touch screen the tray over the composer goes once an action is picked (Reply needs the composer); after the
        // action runs, since the reaction picker places itself by the button, which has no box once the tray is hidden
        onclick: (e) => { attempt(() => a.run?.(m, { ...ctx, button: e.currentTarget, row })); if (noHover.matches) closeTouch(); },
      }, a.icon ? iconOf(a.icon) : a.label))));
    }
    for (const d of hooks.listMessageDecorators()) if (typeof d === 'function') safe(d, m, { row, before, after, text }, ctx);
    return row;
  });
  return h('section', { class: 'group' }, h('div', { class: 'group-body' }, head, rows));
}

function renderBody(content, ctx) {
  try { return hooks.renderText(content, ctx); } catch (e) {
    console.error('[parley]', e);
    return document.createTextNode(content);
  }
}

function shortTime(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
}

/* ---------- editing and deleting ---------- */

// A per-user limit: the base, or what a 'limit' service (hearth) raises it to.
function limitOf(key, base) {
  const v = safe(() => hooks.use('limit')?.(key, base));
  return Number.isFinite(v) && v > base ? v : base;
}

function editBox(m) {
  const ta = h('textarea', {
    class: 'edit-input', rows: '2', maxlength: String(limitOf('messageLength', 2000)), 'aria-label': 'Edit message',
    oninput: (e) => { s.editing.draft = e.target.value; s.editing.dirty = true; },
    onkeydown: (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveEdit(); }
    },
  });
  ta.value = s.editing.draft;
  return h('div', { class: 'edit' }, ta,
    h('div', { class: 'edit-hint' }, 'Enter saves, Escape cancels. ',
      h('button', { class: 'link', type: 'button', onclick: saveEdit }, 'Save'), ' ',
      h('button', { class: 'link', type: 'button', onclick: cancelEdit }, 'Cancel')));
}

function focusEdit() {
  const ta = refs.scroller.querySelector('.edit-input');
  if (!ta) return;
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

function startEdit(m) {
  s.editing = { id: m.id, channelId: m.channel_id, draft: m.content, dirty: false, saving: false };
  renderMessages('keep');
  focusEdit();
}

function cancelEdit() {
  s.editing = null;
  renderMessages('keep');
  refs.input.focus();
}

async function saveEdit() {
  const ed = s.editing;
  if (!ed || ed.saving) return;
  const cur = s.messages.find((m) => m.id === ed.id);
  const text = ed.draft.trim();
  if (!cur || text === cur.content) return cancelEdit();
  if (!text) return toast('A message cannot be empty. Delete it instead.');
  ed.saving = true;
  try {
    const updated = await api.editMessage(ed.channelId, ed.id, text);
    if (s.editing === ed) s.editing = null;
    if (updated.channel_id === s.channelId) s.messages = upsert(s.messages, updated);
    renderMessages('keep');
    refs.input.focus();
  } catch (e) {
    ed.saving = false;
    fail(e);
  }
}

async function deleteFlow(m) {
  const preview = m.content.length > 120 ? m.content.slice(0, 120) + '…' : m.content;
  await dialog({
    title: 'Delete message?', text: preview ? `This cannot be undone. "${preview}"` : 'This cannot be undone.', submitLabel: 'Delete', danger: true,
    onSubmit: async () => {
      await api.deleteMessage(m.channel_id, m.id);
      if (m.channel_id === s.channelId) { s.messages = removeById(s.messages, m.id); renderMessages('keep'); }
    },
  });
}

/* ---------- composer ---------- */

function autosize() {
  const el = refs.input;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 180) + 'px';
}

function onComposerKey(e) {
  // A feature (mention picker) may claim Enter by calling preventDefault in a capture-phase listener.
  if (e.defaultPrevented) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
}

function onComposerInput() {
  autosize();
  const text = refs.input.value;
  if (!s.channelId) return;
  if (text) s.drafts.set(s.channelId, text); else s.drafts.delete(s.channelId);
  if (text.trim() && typingDue(s.typingSent, s.channelId)) {
    s.typingSent = { channelId: s.channelId, at: Date.now() };
    api.typing(s.channelId).catch(() => {});
  }
}

async function send() {
  const ch = s.channelId;
  if (s.sending || !ch || !canWrite(curChannel())) return;
  const text = refs.input.value.trim();
  s.sending = true;
  refs.form.classList.add('sending');
  refs.sendBtn.disabled = true;
  let draft = null;
  try {
    // Transforms may upload files, add reply ids, ...; a throw aborts the send and keeps the draft.
    draft = await hooks.runSendTransforms({ content: text, body: {}, channelId: ch });
    const body = draft && typeof draft.body === 'object' && draft.body ? draft.body : {};
    const content = String(draft?.content ?? '').trim();
    // Empty text is only sendable when a transform attached something (e.g. attachment_ids).
    if (!content && !Object.values(body).some((v) => Array.isArray(v) && v.length)) return;
    if (s.channelId === ch && refs.input.value.trim() === text) { refs.input.value = ''; autosize(); }
    s.drafts.delete(ch);
    s.typingSent = null;
    try {
      const m = await api.sendMessage(ch, content, body);
      if (ch === s.channelId) {
        if (s.hasNewer) jumpToPresent(); // own message is newest: reload the latest page rather than leave a gap
        else { s.messages = upsert(s.messages, m); renderMessages('bottom'); }
      }
      hooks.emit('message-sent', m);
    } catch (e) {
      if (s.channelId === ch && !refs.input.value) { refs.input.value = text; autosize(); }
      if (text) s.drafts.set(ch, text);
      throw e;
    }
  } catch (e) {
    fail(e);
    hooks.emit('send-failed', e, draft);
  } finally {
    s.sending = false;
    refs.form.classList.remove('sending');
    renderComposer();
  }
}

function renderTyping() {
  if (!s.me) return;
  const c = curChannel();
  const names = c ? s.typing.users(c.id, Date.now(), s.me.id).map((id) => userName(c, id)) : [];
  const text = typingText(names);
  if (text === s.typingShown) return;
  s.typingShown = text;
  refs.typingEl.textContent = text;
}

/* ---------- menus ---------- */

function userMenuItems() {
  return dressMenu(orderMenu([...menuItems(hooks.listUserMenuItems(), []), { label: MAKER_CREDIT, icon: 'github', run: () => window.open(MAKER_URL, '_blank', 'noopener,noreferrer') },
    { label: 'Log out', danger: true, run: logout }], USER_MENU_ORDER, USER_MENU_SECTIONS));
}

function showStatus(value) {
  const v = STATUSES.includes(value) ? value : 'online';
  const btn = refs.status;
  btn.dataset.value = v;
  btn.firstChild.className = 'dot dot-' + v;
  btn.children[1].textContent = STATUS_LABEL[v];
  btn.setAttribute('aria-label', 'Your status: ' + STATUS_LABEL[v]);
}

function openStatusMenu(anchor) {
  const current = anchor.dataset.value;
  menu(anchor, STATUSES.map((v) => ({
    label: h('span', { class: 'status-opt' + (v === current ? ' current' : '') }, h('span', { class: 'dot dot-' + v, 'aria-hidden': 'true' }), STATUS_LABEL[v]),
    run: async () => {
      const prev = refs.status.dataset.value;
      if (v === prev) return;
      showStatus(v);
      try { await api.setPresence(v); } catch (ex) { fail(ex); showStatus(prev); }
    },
  })));
}

function openGuildMenu(anchor) {
  const g = curGuild();
  if (!g) return;
  const core = [{ label: 'Copy invite code', run: inviteFlow }];
  if (hooks.can('manage_channels', g, s.me.id)) core.push({ label: 'Create channel', run: createChannelFlow });
  menu(anchor, dressMenu(orderMenu([...core, ...menuItems(hooks.listGuildMenuItems(), [g])])), { title: g.name });
}

/* ---------- guild / channel / invite flows ---------- */

function afterGuildReady(guild) {
  if (s.guilds.has(guild.id)) selectGuild(guild.id); else s.pendingGuild = guild.id;
}

// Sheet-look dialogs: a live line under the fields, redrawn from the dialog's values as they are typed.
const livePreview = (name, draw) => (box, dlg) => {
  const line = h('p', { class: 'dlg-preview', 'aria-live': 'polite' });
  const paint = () => {
    const v = dlg.querySelector(`[name="${name}"]`);
    const parts = [].concat(draw(v ? v.value : '', dlg)).filter(Boolean);
    line.hidden = !parts.length;
    const glyph = parts[0] instanceof SVGElement ? [parts.shift()] : [];
    line.replaceChildren(...glyph, h('span', { class: 'dlg-preview-text' }, ...parts));
  };
  dlg.addEventListener('input', paint);
  dlg.addEventListener('change', paint);
  paint();
  return line;
};

async function createGuildFlow() {
  // the tile is the space as the rail will show it: its initials, drawn as they are typed
  const tile = h('span', { class: 'dlg-initials' }, icon('plus'));
  await dialog({
    kicker: 'new space', tile, title: 'Create a space', text: 'A space holds your community: its channels, voice rooms and members.', submitLabel: 'Create space',
    fields: [{ name: 'name', label: 'Space name', maxlength: 100, placeholder: 'Northside Book Club', hint: 'You can rename it later in space settings.' }],
    content: livePreview('name', (v) => {
      const name = v.trim();
      tile.replaceChildren(name ? initials(name) : icon('plus'));
      return [icon('hash'), 'opens on ', h('b', null, '#general'), ', with you as its owner'];
    }),
    onSubmit: async ({ name }) => { afterGuildReady(await api.createGuild(name)); },
  });
}

async function joinFlow() {
  await dialog({
    kicker: 'invite', tile: 'link', title: 'Join with invite code', submitLabel: 'Join',
    fields: [{ name: 'code', label: 'Invite code', maxlength: 200, placeholder: 'k3Jd9aQz', variant: 'code', inputmode: 'text', autocomplete: 'off', hint: 'A code like k3Jd9aQz, or the whole invite link you were sent.' }],
    content: livePreview('code', (v) => {
      const code = inviteCodeOf(v);
      return code && code !== v.trim() ? [icon('link'), 'from the link: ', h('b', null, code)] : null;
    }),
    onSubmit: async ({ code }) => {
      const c = inviteCodeOf(code);
      if (!c) throw Object.assign(new Error('Enter an invite code.'), { status: 400, error: 'invalid_code' });
      afterGuildReady(await api.joinInvite(c));
    },
  });
}

async function createChannelFlow() {
  const g = curGuild();
  if (!g) return;
  // Types: the legacy 'channelTypes' service (voice) plus every registered ChannelType item; text is always offered first.
  const legacy = safe(() => hooks.use('channelTypes')?.()) || [];
  const extra = hooks.listChannelTypes().filter((t) => t && typeof t.type === 'string');
  const labels = new Map([['text', 'Text'], ['voice', 'Voice']]);
  for (const t of extra) labels.set(t.type, t.label || t.type);
  const types = [...new Set(['text', ...(Array.isArray(legacy) ? legacy : []), ...extra.map((t) => t.type)])];
  const fields = [{ name: 'name', label: 'Channel name', maxlength: 100, placeholder: 'general-chat', prefix: '#' }];
  if (types.length > 1) {
    fields.push({ name: 'type', label: 'Type', type: 'choice', style: 'segments', value: 'text', options: types.map((t) => ({ value: t, label: labels.get(t) || t[0].toUpperCase() + t.slice(1) })) });
  }
  const typeIcon = (t) => (t === 'voice' ? 'speaker' : channelIcon({ type: t }));
  const tile = h('span', { class: 'dlg-glyph' }, icon('hash'));
  await dialog({
    kicker: 'new channel · ' + g.name, tile, title: 'Create a channel', submitLabel: 'Create', fields,
    content: livePreview('name', (v, dlg) => {
      const type = dlg.querySelector('[name="type"]:checked')?.value || 'text';
      const sigil = type === 'voice' ? '' : '#';
      tile.replaceChildren(icon(typeIcon(type)));
      const affix = dlg.querySelector('.field-affix .affix');
      if (affix) affix.textContent = sigil;
      const slug = channelSlug(v);
      return slug ? [icon(typeIcon(type)), 'appears as ', h('b', null, sigil + slug)]
        : [icon(typeIcon(type)), 'lowercase, with hyphens for spaces'];
    }),
    onSubmit: async ({ name, type }) => {
      const ch = upsertChannel(await api.createChannel(g.id, name, type));
      if (ch && g.id === s.guildId && (canWrite(ch) || hooks.channelView(ch.type))) selectChannel(ch.id);
    },
  });
}

async function inviteFlow() {
  const g = curGuild();
  if (!g) return;
  let code;
  try { code = (await api.createInvite(g.id)).code; } catch (e) { return fail(e); }
  try {
    await navigator.clipboard.writeText(code);
    toast(`Invite code ${code} copied to the clipboard.`, { sticky: true });
  } catch {
    await dialog({
      title: 'Invite code', text: 'Copy this code and send it to the person you want to invite.', cancelLabel: 'Close', submitLabel: 'Done',
      fields: [{ name: 'code', label: 'Code', value: code, readonly: true }],
    });
  }
}

/* ---------- the app object handed to features ---------- */

// the space and channel settings sheets (client/settings.js); features add their sections
const settings = createSettings({
  h, icon, confirm: confirmDialog, on: hooks.on, initials,
  guildOf: (id) => s.guilds.get(id), channelOf: (id) => s.channels.get(id),
});

const state = {
  get me() { return s.me; },
  get guilds() { return s.guilds; },
  get channels() { return s.channels; },
  get guildId() { return s.guildId; },
  get channelId() { return s.channelId; },
  get presences() { return s.presences; },
  get messages() { return s.messages; },
  get unread() { return s.unread; },
};

const app = Object.assign({}, hooks, {
  state, h, icon, addIcon, toast,
  dialog,
  confirm: confirmDialog,
  menu, loadStyle, api,
  request: (method, path, body) => api.request(method, path, body),
  authFetch,
  selectGuild, selectChannel, upsertChannel, removeChannel, upsertGuild, removeGuild, upsertMessage, rerender, openPanel, closePanel,
  composer: { tray: refs.tray, input: refs.input, form: refs.form, focus: () => refs.input.focus() },
  // extras beyond the contract: slots and helpers features need
  sideBottom: refs.sideBottom,
  avatar,
  channelTitle,
  // the mark's drawing vocabulary (client/welcome.js), so feature pages speak the same language as the welcome
  page: quietPage, markArt, markGlyph, ghostList, initials,
  statusOf: (userId) => statusOf(s.presences, userId),
  scrollToMessage,
  can: (perm, guild, userId = s.me?.id) => hooks.can(perm, guild, userId),
  setComposerLock,
  addSettingsSection: settings.addSection,
  // waiting, drawn in the mark's language (client/loading.js): ruled skeleton rows, or the miniature for a small wait
  ruled: (kind, label) => ruled(h, kind, label),
  waiting: (label) => waiting(h, label),
  openSettings: settings.open,
  closeSettings: settings.close,
  settingsSections: settings.available,
});

/* ---------- features ---------- */

// Registrations made through this wrapper are undone if the feature's install fails, so a half-installed feature leaves nothing behind.
const RECORDED = /^(add[A-Z]\w*|on|provide|registerView|setTextRenderer|setDisplayName|setNameColor|setAvatarUrl|setPermissionResolver)$/;
function scopedApp() {
  const undo = [];
  const wrappers = new Map();
  const proxy = new Proxy(app, {
    get(target, key) {
      const v = Reflect.get(target, key, target);
      if (typeof key !== 'string' || typeof v !== 'function' || !RECORDED.test(key)) return v;
      if (!wrappers.has(key)) wrappers.set(key, (...a) => { const out = v(...a); if (typeof out === 'function') undo.push(out); return out; });
      return wrappers.get(key);
    },
  });
  return { proxy, rollback() { for (const f of undo.reverse()) safe(f); } };
}

async function within(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(what + ' timed out')), ms); })]);
  } finally { clearTimeout(timer); }
}

// Feature modules are fetched side by side and installed one by one in the listed order, so a far server or CDN edge costs
// about one round trip for all of them, not one each. The list from the last visit is remembered: its modules are
// preloaded (fetched and parsed, not run) while features.json is still on its way.
const FEATURES_KEY = 'parley.features';
const featureNames = (list) => (Array.isArray(list) ? list.filter((n) => typeof n === 'string' && /^[A-Za-z0-9_-]+$/.test(n)) : []);
function preloadFeatures(names) {
  for (const name of names) {
    const href = new URL('./features/' + name + '.js', import.meta.url).href;
    if (document.querySelector(`link[rel="modulepreload"][href="${href}"]`)) continue;
    document.head.append(h('link', { rel: 'modulepreload', href }));
  }
}

async function loadFeatures() {
  try { preloadFeatures(featureNames(JSON.parse(localStorage.getItem(FEATURES_KEY) || '[]'))); } catch { /* no memory of a last visit */ }
  let names = [];
  try {
    const res = await within(fetch(apiUrl('/features.json')), 5000, 'features.json');
    if (res.ok) {
      names = featureNames(await res.json());
      try { localStorage.setItem(FEATURES_KEY, JSON.stringify(names)); } catch { /* private mode */ }
    } // a 404 just means no features
  } catch (e) { console.error('[parley] could not load features.json', e); }
  const modules = names.map((name) => {
    const m = import('./features/' + name + '.js');
    m.catch(() => {}); // reported below, at its turn
    return m;
  });
  for (const [i, name] of names.entries()) {
    const scope = scopedApp();
    try {
      const mod = await modules[i];
      if (typeof mod.install !== 'function') throw new Error('no install(app) export');
      await within(Promise.resolve(mod.install(scope.proxy)), 8000, 'install');
    } catch (e) {
      console.error(`[parley] feature "${name}" failed to install and was skipped`, e);
      scope.rollback();
    }
  }
}

// The phone keyboard. Android Chrome (with interactive-widget=resizes-content) shrinks the page itself; iOS Safari only
// covers it, so --kb carries the height the keyboard hides and the app, dialogs and panels end above it.
if (window.visualViewport) {
  const vv = window.visualViewport;
  let lastKb = null;
  const fit = () => {
    // the height the keyboard takes, whatever iOS has panned; under 80 px it is zoom rounding or a scrollbar, not a keyboard
    const hidden = vv.scale > 1.01 ? 0 : Math.round(innerHeight - vv.height);
    const kb = hidden >= 80 ? hidden : 0;
    // iOS fires this on every frame of a pan; setting the same value again would still restyle the whole app
    if (kb !== lastKb) { lastKb = kb; document.documentElement.style.setProperty('--kb', kb + 'px'); }
    // iOS pans the page up to show the field; the app now fits above the keyboard, so put the page back
    if (kb && (scrollY || vv.offsetTop)) scrollTo(0, 0);
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}

// A touch screen has no hover: a tap on a message opens its actions, a second tap or a tap anywhere else closes them.
// Taps on the message's own links, buttons and fields do what they say instead.
const noHover = matchMedia('(hover: none)');
document.addEventListener('click', (e) => {
  if (!noHover.matches) return;
  const t = e.target instanceof Element ? e.target : null;
  if (t?.closest('a, button, input, textarea, select, summary, [role="button"], [role="link"], .msg-actions')) return;
  const msg = t?.closest('.msg');
  for (const m of document.querySelectorAll('.msg.touch-open')) if (m !== msg) m.classList.remove('touch-open');
  if (msg && !msg.classList.contains('editing')) msg.classList.toggle('touch-open');
  // remembered by id, so the bar stays open when the list is drawn again (a new message, a reaction)
  touchOpen = msg?.classList.contains('touch-open') && msg.dataset.id ? msg.dataset.id : null;
});

loadFeatures().then(boot, boot);
