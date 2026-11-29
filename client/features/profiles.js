// Profiles (FEATURES.md 3.10, 3.14): pictures, banner, pronouns, status, links, a quick card, a full profile and a live-preview editor.
import { initials, hue, statusOf } from '../state.js';
import { openCropper, isGifFile, EXT } from '../crop.js';

const HEX = /^#[0-9a-f]{6}$/i;
const MEDIA = /^\/api\/profile-media\/[0-9a-f]{32}$/;
export const LIMITS = { name: 32, pronouns: 40, status: 80, bio: 190, label: 30, url: 300, links: 3 };
// Output sizes are twice the largest display size, so pictures stay sharp on high-density screens.
export const SIZES = { avatar: { w: 512, h: 512, ratio: 1 }, banner: { w: 1200, h: 400, ratio: 3 } };
export const FILE_LIMIT = { avatar: 2 * 1024 * 1024, banner: 4 * 1024 * 1024 }; // the server's caps (FEATURES 3.14)

/** "#rrggbb" for an average [r, g, b], darkened and softened so it sits behind light text like the other tones. */
export function bannerTone([r, g, b]) {
  const mix = (c) => Math.round(c * 0.62 + 34 * 0.38); // towards the ground colour
  return '#' + [r, g, b].map((c) => mix(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('');
}
export const STATUS_SUGGESTIONS = ['💬', '📚', '🎧', '☕', '🌙', '🍃', '🔥', '✨'];

/* ---------- pure helpers (unit-tested in Node) ---------- */

export const nameFor = (cache, user) => (user && (cache.get(user.id)?.display_name || user.username)) || '';
export const safeAccent = (c) => (typeof c === 'string' && HEX.test(c) ? c : null);
export const safeMedia = (u) => (typeof u === 'string' && MEDIA.test(u) ? u : null);
const str = (v) => (typeof v === 'string' && v ? v : null);

const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
/** Exactly one emoji: one grapheme, pictographic or a regional-indicator pair, at most 32 bytes (the server's rule, FEATURES 3.7). */
export function validEmoji(v) {
  if (typeof v !== 'string' || v === '' || new TextEncoder().encode(v).length > 32) return false;
  const count = segmenter ? [...segmenter.segment(v)].length : 1;
  return count === 1 && (/\p{Extended_Pictographic}/u.test(v) || /^\p{Regional_Indicator}{2}$/u.test(v));
}

/** An absolute http(s) URL of at most 300 characters without spaces or control characters, or null. */
export function cleanUrl(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > LIMITS.url || /[\u0000- \u007f]/.test(s)) return null;
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' ? s : null; } catch { return null; }
}
/** What someone typed into a URL box: "example.com" becomes https://example.com, "javascript:x" stays rejected. */
export const typedUrl = (v) => { const s = String(v ?? '').trim(); return s && !/^[a-z][a-z0-9+.-]*:/i.test(s) ? 'https://' + s : s; };
export function hostOf(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } }

/** A complete profile with every v2 key (an older server omits the ones it never wrote). */
export function normalize(p) {
  const s = p && p.status && typeof p.status === 'object' ? { text: str(p.status.text), emoji: str(p.status.emoji) } : null;
  return {
    user: p?.user || null, display_name: str(p?.display_name), bio: str(p?.bio), accent_color: safeAccent(p?.accent_color), pronouns: str(p?.pronouns),
    status: s && (s.text || s.emoji) ? s : null,
    links: (Array.isArray(p?.links) ? p.links : []).filter((l) => l && typeof l.label === 'string' && typeof l.url === 'string').slice(0, LIMITS.links).map((l) => ({ label: l.label, url: l.url })),
    avatar_url: safeMedia(p?.avatar_url), banner_url: safeMedia(p?.banner_url),
  };
}
/** The cache entry after `next` arrives: a full replacement (the server always sends the whole profile), keeping the user object. */
export function mergeProfile(prev, next) {
  if (!next || !next.user || next.user.id == null) return prev || null;
  return normalize({ ...next, user: { ...(prev?.user || {}), ...next.user } });
}

/** Largest centred rectangle of the given width/height ratio inside a w x h image, in whole pixels. */
export function cropRect(w, h, ratio) {
  if (!(w > 0 && h > 0 && ratio > 0)) return null;
  let sw = w; let sh = w / ratio;
  if (sh > h) { sh = h; sw = h * ratio; }
  sw = Math.max(1, Math.min(w, Math.round(sw))); sh = Math.max(1, Math.min(h, Math.round(sh)));
  return { sx: Math.floor((w - sw) / 2), sy: Math.floor((h - sh) / 2), sw, sh };
}

export const statusText = (s) => (s ? [s.emoji, s.text].filter(Boolean).join(' ') : '');

/** The editable form values of a profile. */
export function draftFrom(p) {
  const n = normalize(p);
  return {
    display_name: n.display_name || '', pronouns: n.pronouns || '', status_emoji: n.status?.emoji || '', status_text: n.status?.text || '',
    bio: n.bio || '', accent: n.accent_color, links: n.links.map((l) => ({ ...l })),
  };
}

/** Field errors for a draft, keyed display_name, pronouns, status, bio, links, link_<row> (empty object when valid). Blank link rows are ignored. */
export function validateDraft(d) {
  const e = {};
  const len = (s) => String(s ?? '').trim().length;
  if (len(d.display_name) > LIMITS.name) e.display_name = `Use at most ${LIMITS.name} characters.`;
  if (len(d.pronouns) > LIMITS.pronouns) e.pronouns = `Use at most ${LIMITS.pronouns} characters.`;
  const emoji = String(d.status_emoji ?? '').trim();
  if (emoji && !validEmoji(emoji)) e.status = 'Use a single emoji.';
  else if (len(d.status_text) > LIMITS.status) e.status = `Use at most ${LIMITS.status} characters.`;
  if (len(d.bio) > LIMITS.bio) e.bio = `Use at most ${LIMITS.bio} characters.`;
  const rows = (d.links || []).filter((l) => len(l.label) || len(l.url));
  if (rows.length > LIMITS.links) e.links = 'You can add up to 3 links.';
  rows.forEach((l, i) => {
    const label = String(l.label ?? '').trim();
    if (!label) e['link_' + i] = 'Give this link a label.';
    else if (label.length > LIMITS.label) e['link_' + i] = `Keep the label to ${LIMITS.label} characters.`;
    else if (!cleanUrl(typedUrl(l.url))) e['link_' + i] = 'Enter a web address starting with http:// or https://.';
  });
  return e;
}

/** The cleaned values of a draft, as the server stores them. */
export function cleanDraft(d) {
  const t = (s) => String(s ?? '').trim() || null;
  const emoji = t(d.status_emoji); const text = t(d.status_text);
  return {
    display_name: t(d.display_name), pronouns: t(d.pronouns), bio: t(d.bio), accent_color: safeAccent(d.accent) ? d.accent.toLowerCase() : null,
    status: emoji || text ? { text, emoji } : null,
    links: (d.links || []).filter((l) => t(l.label) || t(l.url)).map((l) => ({ label: t(l.label) || '', url: cleanUrl(typedUrl(l.url)) || typedUrl(l.url) })),
  };
}

/** PATCH body holding only what differs from the saved profile. */
export function patchFrom(saved, d) {
  const base = normalize(saved); const next = cleanDraft(d); const body = {};
  for (const k of ['display_name', 'pronouns', 'bio', 'accent_color']) if (base[k] !== next[k]) body[k] = next[k];
  if (JSON.stringify(base.status) !== JSON.stringify(next.status)) body.status = next.status;
  if (JSON.stringify(base.links) !== JSON.stringify(next.links)) body.links = next.links;
  return body;
}

/** Which form field a server error code belongs to. */
export const FIELD_OF = {
  invalid_display_name: 'display_name', invalid_pronouns: 'pronouns', invalid_status: 'status', invalid_bio: 'bio',
  invalid_accent_color: 'accent', invalid_links: 'links', invalid_image: 'picture', payload_too_large: 'picture',
};

// Only a message's author name or avatar opens a card (not DM rows, voice lists or buttons).
export function isCardSource(el) {
  if (!el || el.dataset?.userId == null) return false;
  const has = (n, c) => !!n && typeof n.className === 'string' && n.className.split(/\s+/).includes(c);
  const p = el.parentElement;
  return (has(el, 'msg-author') && has(p, 'msg-head')) || (has(el, 'avatar') && (has(p, 'group') || has(p, 'msg-head')));
}

/* ---------- browser-only helpers ---------- */

// The average colour of a loaded picture (same-origin or blob: URLs only), or null.
const toneCache = new Map();
function averageColour(img) {
  if (toneCache.has(img.src)) return toneCache.get(img.src);
  let rgb = null;
  try {
    const c = document.createElement('canvas'); c.width = 12; c.height = 12;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, 12, 12);
    const d = ctx.getImageData(0, 0, 12, 12).data;
    let r = 0; let g = 0; let b = 0; let a = 0;
    for (let i = 0; i < d.length; i += 4) { const w = d[i + 3] / 255; r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; a += w; }
    if (a > 0) rgb = [r / a, g / a, b / a];
  } catch { rgb = null; }
  if (toneCache.size > 200) toneCache.clear();
  toneCache.set(img.src, rgb);
  return rgb;
}

const PRESENCE = { online: 'Online', idle: 'Idle', dnd: 'Do not disturb', offline: 'Offline' };

export function install(app) {
  app.loadStyle('features/profiles.css');
  const { h } = app;
  const cache = new Map(); // user id -> normalised profile
  let card = null; // { el, user, opener, off, render }
  let layer = null; // the one open modal: { dlg, opener, finish }
  let seq = 0;
  let uid = 0;

  const put = (p) => { const m = mergeProfile(cache.get(p?.user?.id), p); if (m) cache.set(m.user.id, m); return m; };
  const meId = () => app.state.me?.id;
  const profileOf = (user) => cache.get(user.id) || normalize({ user });
  app.setDisplayName((user) => nameFor(cache, user));
  app.setAvatarUrl((user) => (user ? cache.get(user.id)?.avatar_url || null : null));

  async function profileFor(user) {
    const known = cache.get(user.id);
    if (known) return known;
    try {
      const p = await app.request('GET', `/api/users/${encodeURIComponent(user.id)}/profile`);
      if (p) return put(p);
    } catch { /* not visible */ }
    return normalize({ user });
  }

  function userFromState(id) {
    for (const g of app.state.guilds.values()) {
      const m = g.members?.find((x) => x.user.id === id);
      if (m) return m.user;
    }
    for (const c of app.state.channels.values()) {
      const r = c.recipients?.find?.((x) => x.id === id);
      if (r) return r;
    }
    return app.state.me?.id === id ? app.state.me : null;
  }

  const imgOf = (src, cls) => {
    const img = h('img', { class: cls, src, alt: '', draggable: 'false' });
    img.addEventListener('error', () => img.remove());
    return img;
  };

  /* ---------- the profile as a card (quick card, full profile and editor preview share it) ---------- */

  // o: { size: 'card' | 'modal' | 'preview', avatarSrc, bannerSrc (undefined = the saved picture), nameId, actions }
  function profileView(p, o = {}) {
    const user = p.user;
    const name = p.display_name || user.username;
    const modal = o.size === 'modal';
    const accent = safeAccent(p.accent_color);
    const bsrc = o.bannerSrc !== undefined ? o.bannerSrc : p.banner_url;
    const asrc = o.avatarSrc !== undefined ? o.avatarSrc : p.avatar_url;

    // Banner: the picture, else the accent colour, else a tone taken from the avatar, else a gradient in the person's own hue (CSS).
    const banner = h('div', { class: 'pf-banner' + (bsrc ? ' has-img' : ''), 'aria-hidden': 'true' }, bsrc && imgOf(bsrc, 'pf-banner-img'));
    if (accent) banner.style.background = accent;
    const avImg = asrc && imgOf(asrc);
    if (avImg && !accent) {
      const tint = () => { const rgb = averageColour(avImg); if (rgb) banner.style.background = bannerTone(rgb); };
      if (avImg.complete && avImg.naturalWidth) tint(); else avImg.addEventListener('load', tint, { once: true });
    }
    const av = h('span', { class: 'avatar pf-av', 'aria-hidden': 'true' }, initials(name), avImg);
    const st = statusOf(app.state.presences, user.id);
    const dot = h('span', { class: 'dot dot-' + st, role: 'img', 'aria-label': PRESENCE[st] || st, title: PRESENCE[st] || st });

    // a 'nameBadge' service (hearth) may add a badge after the name
    let badge = null; try { badge = app.use('nameBadge')?.(user) ?? null; } catch (e) { console.error('[parley]', e); }
    const nameEl = h(modal ? 'h2' : 'div', { class: 'pf-name', id: o.nameId }, name, badge);
    const sub = h('div', { class: 'pf-sub' }, h('span', { class: 'pf-user' }, '@' + user.username), p.pronouns && h('span', { class: 'pf-pron' }, p.pronouns));
    const status = p.status && h('p', { class: 'pf-status' }, p.status.emoji && h('span', { class: 'pf-emoji' }, p.status.emoji), p.status.text && h('span', null, p.status.text));
    const bio = p.bio && h('div', { class: 'pf-bio' }, modal && h('h3', { class: 'pf-label' }, 'About'), h('div', { class: 'pf-bio-text' }, bioNodes(p.bio)));
    const links = p.links.length > 0 && h('div', { class: 'pf-linkbox' }, modal && h('h3', { class: 'pf-label' }, 'Links'), h('ul', { class: 'pf-links' }, p.links.map((l) => {
      const url = cleanUrl(l.url);
      return h('li', null, url
        ? h('a', { class: 'pf-link', href: url, target: '_blank', rel: 'noopener noreferrer' }, h('span', { class: 'pf-link-label' }, l.label), h('span', { class: 'pf-host' }, hostOf(url)))
        : h('span', { class: 'pf-link' }, h('span', { class: 'pf-link-label' }, l.label)));
    })));
    // a 'profileNote' service (notes) may add your private note about someone else
    let note = null;
    if (o.size !== 'preview' && user.id !== meId()) { try { note = app.use('profileNote')?.(user, { modal }) ?? null; } catch (e) { console.error('[parley]', e); } }
    const body = h('div', { class: 'pf-body' }, nameEl, sub, status, bio, links, note, o.actions);
    const root = h('div', { class: 'pf-view pf-' + (o.size || 'card') },
      h('div', { class: 'pf-head' }, banner, h('div', { class: 'pf-avwrap' }, av, dot)), body);
    root.style.setProperty('--h', hue(user.id)); // the avatar's initials and the fallback banner share the person's hue
    if (o.size === 'preview') root.setAttribute('inert', '');
    return root;
  }

  function bioNodes(text) {
    try { return app.renderText(text, {}); } catch { return [text]; }
  }

  const actionButtons = (p, modal, done) => {
    const mine = p.user.id === meId();
    const openDM = app.use('openDM');
    const btn = (label, cls, run, ic) => h('button', { class: 'btn ' + cls, type: 'button', onclick: run }, ic && app.icon(ic), label);
    const out = [];
    if (!mine && openDM) out.push(btn('Message', 'btn-primary', () => { done(false); Promise.resolve(openDM(p.user.id)).catch((e) => app.toast(String(e?.message || e))); }));
    if (modal) {
      if (mine) out.push(btn('Edit profile', 'btn-primary', () => openEditor(layer?.opener || null), 'edit'));
      out.push(btn('Copy username', 'btn-quiet', async () => {
        try { await navigator.clipboard.writeText(p.user.username); app.toast('Username copied.'); } catch { app.toast('Could not copy. Select the name and copy it yourself.'); }
      }, 'copy'));
    } else out.push(btn('View profile', '', () => { const o = card?.opener || null; closeCard(false); openFull(p.user, o); }));
    return h('div', { class: 'pf-actions' }, out);
  };

  /* ---------- quick card ---------- */

  function closeCard(restore = true) {
    if (!card) return;
    const c = card; card = null;
    c.off(); c.el.remove();
    if (restore && c.opener && c.opener.isConnected) c.opener.focus();
  }

  async function openCard(user, anchor) {
    closeCard();
    const mine = ++seq;
    await profileFor(user);
    if (mine !== seq) return; // a newer open (or close) superseded this one
    const el = h('div', { class: 'pf-card', role: 'dialog', tabindex: '-1', popover: 'manual' });
    const render = () => {
      const p = profileOf(user);
      el.setAttribute('aria-label', 'Profile of ' + (p.display_name || user.username));
      const hadFocus = el.contains(document.activeElement);
      el.replaceChildren(profileView(p, { size: 'card', actions: actionButtons(p, false, (restore) => closeCard(restore)) }));
      if (hadFocus) el.focus();
    };
    render();
    document.body.append(el);
    try { el.showPopover(); } catch { /* popover API unavailable */ }
    const r = anchor?.getBoundingClientRect?.() || { right: 16, top: 16 };
    el.style.left = Math.max(8, Math.min(r.right + 8, innerWidth - el.offsetWidth - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(r.top, innerHeight - el.offsetHeight - 8)) + 'px';
    const onDown = (e) => { if (!el.contains(e.target)) closeCard(false); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); closeCard(); } };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    card = {
      el, user, render, opener: anchor instanceof HTMLElement ? anchor : null,
      off: () => { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey, true); },
    };
    el.focus();
  }

  /* ---------- modal layer shared by the full profile and the editor ---------- */

  function closeLayer(restore = true) {
    if (!layer) return;
    const l = layer;
    layer = null;
    l.finish(restore);
  }

  // Shows `dlg` as the one open modal; `onEnd` runs once when it goes away (Escape, buttons or another layer replacing it).
  function showLayer(dlg, opener, onEnd) {
    closeLayer(false);
    let ended = false;
    const finish = (restore) => {
      if (ended) return;
      ended = true;
      if (layer === me) layer = null;
      try { onEnd?.(); } finally {
        if (dlg.open) dlg.close();
        dlg.remove();
        if (restore && opener && opener.isConnected) opener.focus();
      }
    };
    const me = { dlg, opener, finish };
    layer = me;
    dlg.addEventListener('close', () => finish(true));
    document.body.append(dlg);
    dlg.showModal();
    return me;
  }

  /* ---------- full profile ---------- */

  async function openFull(user, opener) {
    closeCard(false);
    const mine = ++seq;
    await profileFor(user);
    if (mine !== seq) return;
    const nameId = 'pf-name-' + (++uid);
    const dlg = h('dialog', { class: 'pf-modal', 'aria-labelledby': nameId });
    const render = () => {
      const p = profileOf(user);
      const hadFocus = dlg.contains(document.activeElement);
      const close = h('button', { class: 'icon-btn pf-close', type: 'button', 'aria-label': 'Close profile', onclick: () => closeLayer(true) }, app.icon('close'));
      dlg.replaceChildren(close, profileView(p, { size: 'modal', nameId, actions: actionButtons(p, true, (restore) => closeLayer(restore)) }));
      if (hadFocus) close.focus();
    };
    render();
    // A click that both starts and ends on the backdrop closes it.
    let down = false;
    const onBackdrop = (e) => { const r = dlg.getBoundingClientRect(); return e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom); };
    dlg.addEventListener('pointerdown', (e) => { down = onBackdrop(e); });
    dlg.addEventListener('click', (e) => { if (down && onBackdrop(e)) closeLayer(true); down = false; });
    const l = showLayer(dlg, opener);
    l.user = user; l.render = render;
    // focus the profile itself, not its close button, so it does not open wearing a focus ring; Tab still reaches every control
    dlg.setAttribute('tabindex', '-1');
    dlg.focus();
  }

  /* ---------- editor ---------- */

  function openEditor(opener) {
    const me = app.state.me;
    if (!me) return;
    closeCard(false);
    seq++;
    const saved = () => profileOf(me);
    const draft = draftFrom(saved());
    const pics = { avatar: { kind: 'keep', blob: null, url: null }, banner: { kind: 'keep', blob: null, url: null } };
    const urls = new Set();
    let saving = false; let closed = false; let raf = 0;
    const id = 'pfe' + (++uid);

    const revoke = (url) => { if (url) { URL.revokeObjectURL(url); urls.delete(url); } };
    const effective = (kind) => (pics[kind].kind === 'new' ? pics[kind].url : pics[kind].kind === 'remove' ? null : saved()[kind + '_url']);

    /* preview */
    const holder = h('div', { class: 'pf-preview-holder' });
    const renderPreview = () => {
      raf = 0;
      if (closed) return;
      const c = cleanDraft(draft);
      const links = c.links.filter((l) => cleanUrl(l.url));
      const p = normalize({ user: me, ...c, links, status: validEmoji(c.status?.emoji) || !c.status?.emoji ? c.status : { text: c.status.text, emoji: null } });
      holder.replaceChildren(profileView(p, { size: 'preview', avatarSrc: effective('avatar'), bannerSrc: effective('banner') }));
    };
    const schedulePreview = () => { if (!raf) raf = requestAnimationFrame(renderPreview); };

    /* field helpers */
    const errs = {};
    const errEl = (key) => (errs[key] ||= h('p', { class: 'pf-err', id: `${id}-err-${key}`, role: 'alert', hidden: true }));
    const showErr = (key, msg) => { const e = errEl(key); e.textContent = msg || ''; e.hidden = !msg; };
    const clearErrs = () => { for (const k of Object.keys(errs)) showErr(k, ''); };
    const counter = (input, max) => {
      const c = h('span', { class: 'pf-count', 'aria-hidden': 'true' });
      const upd = () => { c.textContent = `${input.value.length}/${max}`; };
      input.addEventListener('input', upd); upd();
      return c;
    };
    const textField = (key, label, max, extra = {}) => {
      const input = h(extra.tag || 'input', { id: `${id}-${key}`, maxlength: max, autocomplete: 'off', spellcheck: extra.spell ? 'true' : 'false', placeholder: extra.placeholder, rows: extra.rows, 'aria-describedby': `${id}-err-${key}` });
      input.value = draft[key];
      input.addEventListener('input', () => { draft[key] = input.value; showErr(key, ''); schedulePreview(); });
      return { input, node: h('div', { class: 'pf-field' }, h('label', { class: 'field', for: input.id }, h('span', { class: 'pf-lab' }, label, counter(input, max)), input), errEl(key)) };
    };

    const name = textField('display_name', 'Display name', LIMITS.name, { placeholder: me.username });
    const pron = textField('pronouns', 'Pronouns', LIMITS.pronouns, { placeholder: 'they/them' });
    const bio = textField('bio', 'Bio', LIMITS.bio, { tag: 'textarea', rows: 4, spell: true });

    /* status: emoji, text, clear, suggestions */
    const sEmoji = h('input', { class: 'pf-emoji-in', id: id + '-status-emoji', 'aria-label': 'Status emoji', maxlength: 16, autocomplete: 'off', placeholder: '🙂', 'aria-describedby': `${id}-err-status` });
    const sText = h('input', { id: id + '-status-text', 'aria-label': 'Status text', maxlength: LIMITS.status, autocomplete: 'off', placeholder: 'What are you up to?', 'aria-describedby': `${id}-err-status` });
    sEmoji.value = draft.status_emoji; sText.value = draft.status_text;
    const onStatus = () => { draft.status_emoji = sEmoji.value.trim(); draft.status_text = sText.value; showErr('status', ''); schedulePreview(); };
    sEmoji.addEventListener('input', () => {
      onStatus();
      if (draft.status_emoji && !validEmoji(draft.status_emoji)) showErr('status', 'Use a single emoji.');
    });
    sText.addEventListener('input', onStatus);
    const clearStatus = h('button', { class: 'btn pf-small', type: 'button', onclick: () => { sEmoji.value = ''; sText.value = ''; onStatus(); sText.focus(); } }, 'Clear status');
    const suggest = h('div', { class: 'pf-suggest', role: 'group', 'aria-label': 'Suggested status emoji' }, STATUS_SUGGESTIONS.map((e) => h('button', {
      class: 'pf-sug', type: 'button', title: 'Use ' + e, 'aria-label': 'Use ' + e, onclick: () => { sEmoji.value = e; onStatus(); sText.focus(); },
    }, e)));
    const statusBox = h('fieldset', { class: 'pf-set' }, h('legend', null, 'Status'),
      h('div', { class: 'pf-status-row' }, sEmoji, sText, clearStatus), suggest, errEl('status'));

    /* accent colour */
    const colour = h('input', { type: 'color', id: id + '-accent', 'aria-label': 'Accent colour' });
    colour.value = draft.accent || '#dcd56a';
    const colourNote = h('span', { class: 'pf-note' });
    const syncColour = () => { colourNote.textContent = draft.accent ? draft.accent : 'Default colour'; };
    colour.addEventListener('input', () => { draft.accent = colour.value; syncColour(); showErr('accent', ''); schedulePreview(); });
    const noColour = h('button', { class: 'btn pf-small', type: 'button', onclick: () => { draft.accent = null; colour.value = '#dcd56a'; syncColour(); schedulePreview(); } }, 'No colour');
    syncColour();
    const colourBox = h('fieldset', { class: 'pf-set' }, h('legend', null, 'Accent colour'), h('div', { class: 'pf-colour-row' }, colour, colourNote, noColour), errEl('accent'));

    /* pictures: the thumbnail is a button and a drop target; still pictures open the cropper, GIFs within the size cap stay animated */
    const picUi = {};
    const takeFile = async (kind, f, prevView) => {
      if (!f) return;
      showErr(kind, '');
      picUi[kind].busy(true);
      try {
        if (f.size > 40 * 1024 * 1024) throw new Error('large');
        let next;
        if (f.size <= FILE_LIMIT[kind] && !prevView && await isGifFile(f)) next = { kind: 'new', blob: f, gif: true, file: f, view: null };
        else {
          const r = await openCropper({
            h, file: f, title: kind === 'avatar' ? 'Position your avatar' : 'Position your banner',
            shape: kind === 'avatar' ? 'circle' : 'rect', out: SIZES[kind], limit: FILE_LIMIT[kind], view: prevView,
          });
          if (!r || closed) return;
          next = { kind: 'new', blob: r.blob, gif: false, file: f, view: r.view };
        }
        revoke(pics[kind].url);
        const url = URL.createObjectURL(next.blob);
        urls.add(url);
        pics[kind] = { ...next, url };
        syncPics(); schedulePreview();
      } catch { if (!closed) showErr(kind, 'That file could not be read as a picture. Try a png, jpeg, gif or webp image.'); } finally { picUi[kind].busy(false); }
    };
    const picBox = (kind, legend, hint) => {
      const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', hidden: true, 'aria-label': legend });
      const thumb = h('button', { class: 'pf-thumb pf-thumb-' + kind, type: 'button', 'aria-label': `Change ${legend.toLowerCase()}`, title: 'Choose a picture, or drop one here', onclick: () => input.click() });
      const choose = h('button', { class: 'btn pf-small', type: 'button', onclick: () => input.click() }, 'Choose picture');
      const adjust = h('button', { class: 'btn pf-small', type: 'button', hidden: true, onclick: () => takeFile(kind, pics[kind].file, pics[kind].view) }, 'Adjust');
      const remove = h('button', { class: 'btn pf-small', type: 'button', 'aria-label': `Remove ${legend.toLowerCase()}`, onclick: () => {
        revoke(pics[kind].url);
        pics[kind] = saved()[kind + '_url'] ? { kind: 'remove', blob: null, url: null } : { kind: 'keep', blob: null, url: null };
        showErr(kind, ''); syncPics(); schedulePreview();
      } }, 'Remove');
      const note = h('span', { class: 'pf-note' }, hint);
      input.addEventListener('change', () => { const f = input.files && input.files[0]; input.value = ''; takeFile(kind, f); });
      const box = h('fieldset', { class: 'pf-set pf-pic-set' }, h('legend', null, legend),
        h('div', { class: 'pf-pic-row' }, thumb, h('div', { class: 'pf-pic-side' }, h('div', { class: 'pf-btns' }, choose, adjust, remove, input), note)), errEl(kind));
      // Drop a file anywhere on the box.
      const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
      box.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; box.classList.add('drop'); });
      box.addEventListener('dragleave', (e) => { if (!box.contains(e.relatedTarget)) box.classList.remove('drop'); });
      box.addEventListener('drop', (e) => { if (!hasFiles(e)) return; e.preventDefault(); box.classList.remove('drop'); takeFile(kind, e.dataTransfer.files[0]); });
      picUi[kind] = { thumb, remove, adjust, note, hint, busy: (v) => { choose.disabled = v; thumb.disabled = v; box.classList.toggle('busy', v); } };
      return box;
    };
    const syncPics = () => {
      for (const kind of ['avatar', 'banner']) {
        const src = effective(kind);
        const ui = picUi[kind];
        ui.thumb.replaceChildren(src ? imgOf(src) : h('span', { class: 'pf-thumb-empty' }, 'Add'));
        ui.thumb.classList.toggle('is-empty', !src);
        ui.remove.disabled = !src || saving;
        ui.adjust.hidden = !(pics[kind].kind === 'new' && pics[kind].file && !pics[kind].gif);
        ui.note.textContent = pics[kind].gif ? 'Animated GIF, used as it is (centred).' : ui.hint;
      }
    };
    const avatarBox = picBox('avatar', 'Avatar', 'Shown as a circle. Drag and zoom to frame it; GIFs up to 2 MB stay animated.');
    const bannerBox = picBox('banner', 'Banner', 'A wide strip, 3 to 1. GIFs up to 4 MB stay animated.');

    /* links */
    const linkList = h('div', { class: 'pf-linkrows' });
    const addLink = h('button', { class: 'btn pf-small', type: 'button', onclick: () => { draft.links.push({ label: '', url: '' }); renderLinks(); linkList.querySelector(`[data-row="${draft.links.length - 1}"] input`)?.focus(); schedulePreview(); } }, 'Add link');
    function renderLinks(focusRow) {
      for (let i = 0; i < LIMITS.links; i++) showErr('link_' + i, '');
      linkList.replaceChildren(...draft.links.map((l, i) => {
        const label = h('input', { 'aria-label': `Link ${i + 1} label`, maxlength: LIMITS.label, placeholder: 'Label', autocomplete: 'off', value: l.label });
        const url = h('input', { 'aria-label': `Link ${i + 1} address`, maxlength: LIMITS.url, placeholder: 'https://', autocomplete: 'off', inputmode: 'url', value: l.url });
        label.value = l.label; url.value = l.url;
        const changed = () => { l.label = label.value; l.url = url.value; showErr('link_' + i, ''); showErr('links', ''); schedulePreview(); };
        label.addEventListener('input', changed); url.addEventListener('input', changed);
        const rm = h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Remove link ${i + 1}`, onclick: () => { draft.links.splice(i, 1); renderLinks(Math.min(i, draft.links.length - 1)); schedulePreview(); } }, app.icon('close'));
        return h('div', { class: 'pf-linkrow', 'data-row': i }, h('div', { class: 'pf-linkline' }, label, url, rm), errEl('link_' + i));
      }));
      addLink.hidden = draft.links.length >= LIMITS.links;
      if (focusRow !== undefined) (linkList.querySelector(`[data-row="${focusRow}"] input`) || addLink).focus();
    }
    renderLinks();
    const linksBox = h('fieldset', { class: 'pf-set' }, h('legend', null, 'Links'), linkList, errEl('links'), addLink);

    /* actions */
    const formErr = h('p', { class: 'form-error', role: 'alert' });
    const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save');
    const cancel = h('button', { class: 'btn', type: 'button', onclick: () => closeLayer(true) }, 'Cancel');
    const setSaving = (v) => { saving = v; save.disabled = v; save.textContent = v ? 'Saving…' : 'Save'; syncPics(); };

    const fieldOf = (code) => FIELD_OF[code];
    const upload = async (kind) => {
      const pic = pics[kind];
      let p;
      if (pic.kind === 'new') {
        const fd = new FormData();
        fd.append('file', pic.blob, kind + '.' + (EXT[pic.blob.type] || 'png'));
        const res = await app.authFetch(`/api/users/@me/${kind}`, { method: 'PUT', body: fd });
        let data = null;
        try { data = await res.json(); } catch { data = null; }
        if (!res.ok) throw Object.assign(new Error(data?.message || 'The picture could not be saved.'), { error: data?.error || 'http_' + res.status, status: res.status, picture: kind });
        p = data;
      } else p = await app.request('DELETE', `/api/users/@me/${kind}`);
      put(p);
      revoke(pic.url);
      pics[kind] = { kind: 'keep', blob: null, url: null };
    };

    async function submit(e) {
      e.preventDefault();
      if (saving) return;
      clearErrs(); formErr.textContent = '';
      const bad = validateDraft(draft);
      const keys = Object.keys(bad);
      if (keys.length) {
        for (const k of keys) showErr(k, bad[k]);
        const first = keys[0];
        const target = first.startsWith('link_') ? linkList.querySelector(`[data-row="${first.slice(5)}"] input`) : first === 'status' ? sText : first === 'links' ? addLink : dlg.querySelector('#' + id + '-' + first);
        target?.focus();
        return;
      }
      setSaving(true);
      let step = 'profile';
      try {
        const body = patchFrom(saved(), draft);
        if (Object.keys(body).length) put(await app.request('PATCH', '/api/users/@me/profile', body));
        for (const kind of ['avatar', 'banner']) {
          if (pics[kind].kind === 'keep') continue;
          step = kind;
          await upload(kind);
        }
        app.rerender('all');
        if (!closed) closeLayer(true);
        app.toast('Profile saved.');
      } catch (ex) {
        app.rerender('all');
        if (closed) { app.toast(ex?.message || 'Your profile could not be saved.'); return; }
        const msg = ex && ex.status ? ex.message : 'Cannot reach the server. Check your connection.';
        const f = ex?.picture ? 'picture' : fieldOf(ex?.error);
        if (f === 'picture') showErr(ex.picture || step, msg);
        else if (f) showErr(f, msg);
        else formErr.textContent = msg;
        setSaving(false); syncPics(); schedulePreview();
        errs[f === 'picture' ? (ex.picture || step) : f]?.scrollIntoView?.({ block: 'nearest' });
      }
    }

    // pictures and the plain fields get ruled section headings; the fieldsets' own legends are drawn the same way
    const section = (t) => h('h3', { class: 'dlg-section' }, t);
    const form = h('form', { class: 'pf-form', novalidate: true, onsubmit: submit },
      avatarBox, bannerBox, section('Name'), name.node, pron.node, statusBox, section('About you'), bio.node, linksBox, colourBox);
    const dlg = h('dialog', { class: 'dlg pf-dlg', 'aria-labelledby': id + '-title' },
      h('div', { class: 'pf-dlg-grid' },
        h('h2', { id: id + '-title', class: 'pf-dlg-title' }, 'Edit profile'),
        h('div', { class: 'pf-dlg-scroll' }, form,
          h('aside', { class: 'pf-preview', 'aria-label': 'Live preview' }, h('p', { class: 'pf-label' }, 'Preview'), holder)),
        h('div', { class: 'pf-dlg-foot' }, formErr, h('div', { class: 'dlg-actions' }, cancel, save))));
    form.id = id + '-form';
    save.setAttribute('form', form.id); // the button sits outside the form element

    syncPics(); renderPreview();
    showLayer(dlg, opener, () => {
      closed = true;
      if (raf) cancelAnimationFrame(raf);
      for (const u of [...urls]) revoke(u);
    });
    name.input.focus();
  }

  /* ---------- wiring ---------- */

  // Author names and avatars (anything with data-user-id outside the member list, which opens its own menu).
  document.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target.closest('[data-user-id]') : null;
    if (!t || !isCardSource(t) || t.closest('.member, .pf-card, dialog')) return;
    const id = t.getAttribute('data-user-id');
    const user = cache.get(id)?.user || userFromState(id);
    if (user && !user.webhook) openCard(user, t); // webhook authors (FEATURES.md 3.16.8) have no profile
  });

  const memberRow = (userId) => [...document.querySelectorAll('.member')].find((n) => n.dataset.userId === userId);
  const activeOpener = () => (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : document.querySelector('.me button'));

  app.addMemberAction({ id: 'profile', label: 'Profile', run: (member) => openFull(member.user, memberRow(member.user.id) || activeOpener()) });
  app.addUserMenuItem({ id: 'view-profile', label: 'View profile', run: () => { const o = activeOpener(); if (app.state.me) return openFull(app.state.me, o); return undefined; } });
  app.addUserMenuItem({ id: 'edit-profile', label: 'Edit profile', run: () => openEditor(activeOpener()) });

  // The custom status goes under the member's name, one truncated line.
  app.addMemberDecorator((member, li) => {
    const s = cache.get(member.user.id)?.status;
    const nameEl = li.querySelector('.member-name');
    if (!s || !nameEl) return;
    const col = h('span', { class: 'pf-mcol' });
    nameEl.replaceWith(col);
    col.append(nameEl, h('span', { class: 'pf-mstatus', title: statusText(s) }, statusText(s)));
  });

  const refreshOpen = (userId) => {
    if (card && card.user.id === userId) card.render();
    if (layer && layer.user && layer.user.id === userId) layer.render();
  };
  app.on('ready', (d) => { for (const p of d?.profiles || []) put(p); app.rerender('all'); });
  app.on('dispatch', (t, d) => {
    if (t !== 'USER_UPDATE' || !d?.user) return;
    put(d); refreshOpen(d.user.id); app.rerender('all');
  });
  app.on('logout', () => { cache.clear(); seq++; closeCard(false); closeLayer(false); });
  app.on('channel-selected', () => { seq++; closeCard(false); });
}
