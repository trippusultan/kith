// Guild settings client (FEATURES.md 3.15.8): server icon in the rail, banner above the channel list, and the Profile section of
// the space settings sheet (client/settings.js): the space as members see it, edited in place.

import { openCropper, isGifFile, EXT } from '../crop.js';

const MEDIA = /^\/api\/guild-media\/[0-9a-f]{32}$/;
export const LIMITS = { description: 300, name: 100 };
// Twice the largest display size, for high-density screens.
export const SIZES = { icon: { w: 256, h: 256, ratio: 1 }, banner: { w: 1200, h: 400, ratio: 3 } };
export const FILE_LIMIT = { icon: 1024 * 1024, banner: 4 * 1024 * 1024 }; // the server's caps (FEATURES 3.15.8)

/* ---------- pure helpers (unit-tested in Node) ---------- */

/** A guild-media URL we are willing to put in an <img>, else null. */
export const safeMedia = (u) => (typeof u === 'string' && MEDIA.test(u) ? u : null);

/** The settings a guild object (READY entry, GUILD_CREATE or GUILD_SETTINGS_UPDATE payload) carries. */
export function settingsOf(g) {
  return { icon_url: safeMedia(g?.icon_url), banner_url: safeMedia(g?.banner_url), description: typeof g?.description === 'string' && g.description ? g.description : null };
}

/** Largest centred rectangle of the given width/height ratio inside a w x h image, in whole pixels. */
export function cropRect(w, h, ratio) {
  if (!(w > 0 && h > 0 && ratio > 0)) return null;
  let sw = w; let sh = w / ratio;
  if (sh > h) { sh = h; sw = h * ratio; }
  sw = Math.max(1, Math.min(w, Math.round(sw))); sh = Math.max(1, Math.min(h, Math.round(sh)));
  return { sx: Math.floor((w - sw) / 2), sy: Math.floor((h - sh) / 2), sw, sh };
}

/** Field errors for the dialog draft ({ name?, description }); `needName` is true when renaming is on offer. */
export function validateDraft(d, needName) {
  const e = {};
  const name = String(d.name ?? '').trim();
  if (needName && (name.length < 1 || name.length > LIMITS.name)) e.name = `Use 1 to ${LIMITS.name} characters.`;
  if (String(d.description ?? '').trim().length > LIMITS.description) e.description = `Use at most ${LIMITS.description} characters.`;
  return e;
}

/** Which dialog field a server error belongs to. */
export const FIELD_OF = { invalid_settings: 'description', invalid_name: 'name', invalid_image: 'icon', payload_too_large: 'icon' };

/* ---------- browser-only helpers ---------- */

// A GIF within the size cap is kept as it is (animated); anything else opens the cropper. Resolves a blob, or null when cancelled.
async function cropToBlob(file, kind, h) {
  if (file.size <= FILE_LIMIT[kind] && await isGifFile(file)) return file;
  const r = await openCropper({
    h, file, title: kind === 'icon' ? 'Position the icon' : 'Position the banner',
    shape: kind === 'icon' ? 'squircle' : 'rect', out: SIZES[kind], limit: FILE_LIMIT[kind],
  });
  return r ? r.blob : null;
}

export function install(app) {
  const { h } = app;
  app.loadStyle('features/guildsettings.css');
  let uid = 0;

  const guildOf = (id) => app.state.guilds.get(id) || null;
  const canManage = (g) => !!g && !!app.state.me && app.can('manage_guild', g, app.state.me.id);

  app.provide('guildIcon', (g) => safeMedia(guildOf(g?.id)?.icon_url ?? g?.icon_url));

  /* ---------- banner above the channel column ---------- */

  const banner = h('div', { class: 'gs-banner', hidden: true });
  const syncBanner = () => {
    const side = document.querySelector('.side');
    if (side && banner.parentElement !== side) side.prepend(banner);
    const url = typeof app.state.guildId === 'string' || typeof app.state.guildId === 'number' ? safeMedia(guildOf(app.state.guildId)?.banner_url) : null;
    if (!url) { banner.hidden = true; banner.replaceChildren(); return; }
    if (banner.firstChild?.getAttribute('src') !== url) {
      const img = h('img', { src: url, alt: '', class: 'gs-banner-img' });
      img.addEventListener('error', () => { banner.hidden = true; });
      banner.replaceChildren(img);
    }
    banner.hidden = false;
  };

  /* ---------- the Profile section: the space as members see it, and the fields that shape it ---------- */

  function renderProfile(body, ctx) {
    const gid = ctx.guild.id;
    const id = 'gs' + (++uid);
    const canRename = app.listGuildMenuItems().some((i) => i.id === 'rename-guild');
    const saved = () => { const g = guildOf(gid) || ctx.guild; return { name: g.name || '', description: settingsOf(g).description || '', icon: settingsOf(g).icon_url, banner: settingsOf(g).banner_url }; };
    const draft = { name: saved().name, description: saved().description };
    const keep = () => ({ kind: 'keep', blob: null, url: null });
    const pics = { icon: keep(), banner: keep() };
    const urls = new Set();
    let closed = false;
    ctx.cleanup(() => { closed = true; for (const u of [...urls]) revoke(u); });

    const revoke = (url) => { if (url) { URL.revokeObjectURL(url); urls.delete(url); } };
    const effective = (kind) => (pics[kind].kind === 'new' ? pics[kind].url : pics[kind].kind === 'remove' ? null : saved()[kind]);

    const errs = {};
    const errEl = (key) => (errs[key] ||= h('p', { class: 'st-err', id: `${id}-err-${key}`, role: 'alert', hidden: true }));
    const showErr = (key, msg) => { const e = errEl(key); e.textContent = msg || ''; e.hidden = !msg; };

    /* the preview: banner, icon, name and description, drawn the way the space list and the channel column show them */
    const pBanner = h('button', { class: 'gp-banner', type: 'button', 'aria-label': 'Choose a banner picture' });
    const pIcon = h('button', { class: 'gp-icon', type: 'button', 'aria-label': 'Choose an icon picture' });
    const pName = h('strong', { class: 'gp-name' });
    const pDesc = h('p', { class: 'gp-desc' });
    const preview = h('figure', { class: 'gp-preview' }, pBanner,
      h('div', { class: 'gp-card' }, pIcon, h('div', { class: 'gp-text' }, pName, pDesc)),
      h('figcaption', { class: 'gp-cap' }, 'as members see it'));

    /* name (only when the moderation feature offers renaming) */
    let nameInput = null; let nameField = null;
    if (canRename) {
      nameInput = h('input', { id: `${id}-name`, class: 'st-input', maxlength: LIMITS.name, autocomplete: 'off', 'aria-describedby': `${id}-err-name` });
      nameInput.value = draft.name;
      nameInput.addEventListener('input', () => { draft.name = nameInput.value; showErr('name', ''); update(); });
      nameField = h('div', { class: 'st-field' }, h('label', { class: 'st-label', for: nameInput.id }, 'name'), nameInput, errEl('name'));
    }

    /* description with counter */
    const desc = h('textarea', { id: `${id}-description`, class: 'st-input', maxlength: LIMITS.description, rows: 3, spellcheck: 'true', placeholder: 'What happens here, in a sentence or two', 'aria-describedby': `${id}-err-description` });
    desc.value = draft.description;
    const count = h('span', { class: 'st-count', 'aria-hidden': 'true' });
    desc.addEventListener('input', () => { draft.description = desc.value; showErr('description', ''); update(); });
    const descField = h('div', { class: 'st-field' }, h('label', { class: 'st-label', for: desc.id }, h('span', null, 'description'), count), desc, errEl('description'));

    /* pictures: the preview is the picker; each picture also has words to choose or remove it */
    const ui = {};
    const picRow = (kind, hint) => {
      const input = h('input', { type: 'file', accept: 'image/*', hidden: true, 'aria-label': kind === 'icon' ? 'Icon picture' : 'Banner picture' });
      const choose = h('button', { class: 'st-word', type: 'button', onclick: () => input.click() }, 'choose');
      const remove = h('button', { class: 'st-word danger', type: 'button', 'aria-label': `Remove ${kind}`, onclick: () => {
        revoke(pics[kind].url);
        pics[kind] = saved()[kind] ? { kind: 'remove', blob: null, url: null } : keep();
        showErr(kind, ''); update();
      } }, 'remove');
      input.addEventListener('change', async () => {
        const f = input.files && input.files[0];
        input.value = '';
        if (!f) return;
        showErr(kind, '');
        choose.disabled = true;
        try {
          if (f.size > 40 * 1024 * 1024) throw new Error('large');
          const blob = await cropToBlob(f, kind, h);
          if (closed || !blob) return;
          revoke(pics[kind].url);
          const url = URL.createObjectURL(blob);
          urls.add(url);
          pics[kind] = { kind: 'new', blob, url };
          update();
        } catch { if (!closed) showErr(kind, 'That file could not be read as a picture. Try a png, jpeg, gif or webp image.'); } finally { choose.disabled = false; }
      });
      const state = h('span', { class: 'gp-state' });
      const field = h('div', { class: 'st-field gp-pic', 'data-pic': kind },
        h('div', { class: 'gp-pic-line' }, h('span', { class: 'st-label' }, kind), state, h('span', { class: 'gp-acts' }, choose, remove), input),
        h('p', { class: 'st-help' }, hint), errEl(kind));
      ui[kind] = { input, remove, state, field };
      return field;
    };
    pBanner.addEventListener('click', () => ui.banner.input.click());
    pIcon.addEventListener('click', () => ui.icon.input.click());
    const pictures = h('div', { class: 'gp-pics' },
      picRow('icon', 'Square, shown in the space list. Drag and zoom to frame it; GIFs up to 1 MB stay animated.'),
      picRow('banner', 'A wide strip, 3 to 1, shown above the channels. GIFs up to 4 MB stay animated.'));

    const isDirty = () => (canRename && draft.name.trim() !== saved().name) || draft.description.trim() !== saved().description
      || pics.icon.kind !== 'keep' || pics.banner.kind !== 'keep';

    function update() {
      const s = saved();
      const name = canRename ? draft.name.trim() || s.name : s.name;
      pName.textContent = name || 'Untitled space';
      pDesc.textContent = draft.description.trim() || 'No description yet.';
      pDesc.classList.toggle('is-empty', !draft.description.trim());
      count.textContent = `${desc.value.length}/${LIMITS.description}`;
      for (const kind of ['icon', 'banner']) {
        const src = effective(kind);
        const el = kind === 'icon' ? pIcon : pBanner;
        el.classList.toggle('is-empty', !src);
        el.replaceChildren(src ? h('img', { src, alt: '' }) : kind === 'icon' ? h('span', { class: 'gp-initials' }, app.initials(name)) : h('span', { class: 'gp-none' }, 'no banner yet'));
        ui[kind].remove.hidden = !src;
        ui[kind].state.textContent = pics[kind].kind === 'new' ? 'new picture, not saved' : pics[kind].kind === 'remove' ? 'removed, not saved' : src ? 'set' : 'none yet';
        ui[kind].field.classList.toggle('is-changed', pics[kind].kind !== 'keep');
      }
      nameField?.classList.toggle('is-changed', draft.name.trim() !== s.name);
      descField.classList.toggle('is-changed', draft.description.trim() !== s.description);
      ctx.dirty(isDirty(), { save, reset });
    }

    function reset() {
      const s = saved();
      draft.name = s.name; draft.description = s.description;
      if (nameInput) nameInput.value = s.name;
      desc.value = s.description;
      for (const kind of ['icon', 'banner']) { revoke(pics[kind].url); pics[kind] = keep(); }
      for (const k of Object.keys(errs)) showErr(k, '');
      update();
    }

    const base = `/api/guilds/${encodeURIComponent(gid)}`;
    const upload = async (kind) => {
      const pic = pics[kind];
      let res;
      if (pic.kind === 'new') {
        const fd = new FormData();
        fd.append('file', pic.blob, kind + '.' + (EXT[pic.blob.type] || 'png'));
        const r = await app.authFetch(`${base}/${kind}`, { method: 'PUT', body: fd });
        let data = null;
        try { data = await r.json(); } catch { data = null; }
        if (!r.ok) throw Object.assign(new Error(data?.message || 'The picture could not be saved.'), { error: data?.error || 'http_' + r.status, status: r.status, picture: kind });
        res = data;
      } else res = await app.request('DELETE', `${base}/${kind}`);
      if (res?.guild_id != null) app.upsertGuild({ id: res.guild_id, icon_url: res.icon_url, banner_url: res.banner_url, description: res.description });
      revoke(pic.url);
      pics[kind] = keep();
    };

    async function save() {
      for (const k of Object.keys(errs)) showErr(k, '');
      const bad = validateDraft(draft, canRename);
      const keys = Object.keys(bad);
      if (keys.length) {
        for (const k of keys) showErr(k, bad[k]);
        (keys[0] === 'name' ? nameInput : desc)?.focus();
        throw new Error('Fix the marked field first.');
      }
      try {
        const now = saved();
        if (canRename && draft.name.trim() !== now.name) app.upsertGuild(await app.request('PATCH', base, { name: draft.name.trim() }));
        const text = draft.description.trim();
        if (text !== now.description) {
          const r = await app.request('PATCH', `${base}/settings`, { description: text });
          if (r?.guild_id != null) app.upsertGuild({ id: r.guild_id, icon_url: r.icon_url, banner_url: r.banner_url, description: r.description });
        }
        for (const kind of ['icon', 'banner']) if (pics[kind].kind !== 'keep') await upload(kind);
      } catch (ex) {
        const f = ex?.picture || FIELD_OF[ex?.error];
        if (f && !closed) showErr(f, ex.message);
        throw ex;
      } finally { syncBanner(); }
      if (closed) return;
      draft.name = saved().name; draft.description = saved().description;
      update();
      app.toast('Space settings saved.');
    }

    // someone else saving while this is open: follow them unless there are edits here
    ctx.cleanup(app.on('dispatch', (t, d) => {
      if ((t === 'GUILD_SETTINGS_UPDATE' || t === 'GUILD_UPDATE') && (d?.guild_id ?? d?.id) === gid && !isDirty()) queueMicrotask(() => { if (!closed) reset(); });
    }));

    body.replaceChildren(preview, h('div', { class: 'gp-fields' }, nameField, descField, pictures));
    update();
  }

  app.addSettingsSection({
    id: 'profile', scope: 'space', label: 'Profile', group: 'the space', order: 10,
    lede: 'The name, words and pictures people meet when they arrive. Nothing changes until you save.',
    when: (ctx) => canManage(ctx.guild), render: renderProfile,
  });

  /* ---------- wiring ---------- */

  const opener = () => document.querySelector('.guild-name') || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  app.addGuildMenuItem({
    id: 'server-settings', label: 'Space settings', when: (g) => app.settingsSections('space', { guild: g }).length > 0,
    run: (g) => app.openSettings('space', { guild: g }, canManage(g) ? 'profile' : null, opener()),
  });

  app.on('ready', () => syncBanner());
  app.on('guild-selected', () => syncBanner());
  app.on('dispatch', (t, d) => {
    if (t === 'GUILD_SETTINGS_UPDATE' && d && guildOf(d.guild_id)) {
      app.upsertGuild({ id: d.guild_id, icon_url: d.icon_url, banner_url: d.banner_url, description: d.description });
      syncBanner();
    } else if (t === 'GUILD_UPDATE' || t === 'GUILD_CREATE' || t === 'GUILD_DELETE') syncBanner();
  });
  app.on('logout', () => { banner.hidden = true; banner.replaceChildren(); });
  syncBanner();
}
