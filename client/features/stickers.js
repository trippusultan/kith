// Stickers on the client (FEATURES.md 3.16.6): composer picker, sticker rendering under message text, guild menu manager.

export const MAX_BYTES = 512 * 1024;
export const MAX_PER_GUILD = 30;

/** Only our own media route is ever used as an image source. */
export const safeUrl = (url) => (typeof url === 'string' && /^\/api\/sticker-media\/[0-9a-f]{32}$/.test(url) ? url : null);
export const nameOk = (v) => typeof v === 'string' && v.trim().length >= 2 && v.trim().length <= 30;
export const tagsOk = (v) => typeof v === 'string' && v.trim().length <= 50;

/** A name suggested by a file name ("Happy Cat.png" gives "Happy Cat"), clipped to 30 characters. */
export function suggestName(filename) {
  const stem = String(filename ?? '').replace(/\.[^.]*$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 30).trim();
  return stem.length >= 2 ? stem : '';
}

/**
 * Picker groups: [{ guild_id, guild_name, stickers }] for guilds with stickers, kept to those matching `query`
 * (case-insensitive, against name and tags); empty groups are dropped.
 */
export function pickerGroups(guilds, query = '') {
  const needle = String(query).trim().toLowerCase();
  const out = [];
  for (const g of guilds || []) {
    if (!g || !Array.isArray(g.stickers)) continue;
    const stickers = g.stickers.filter((s) => s && safeUrl(s.url)
      && (!needle || String(s.name).toLowerCase().includes(needle) || String(s.tags || '').toLowerCase().includes(needle)));
    if (stickers.length) out.push({ guild_id: g.id, guild_name: g.name, stickers });
  }
  return out;
}

export function install(app) {
  app.loadStyle('features/stickers.css');
  const { h } = app;
  if (!app.icon('sticker').firstChild.getAttribute('d')) app.addIcon('sticker', 'M5 4h14a1 1 0 0 1 1 1v9l-6 6H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM14 20v-5a1 1 0 0 1 1-1h5M9 9h.01M15 9h.01M9 13c1 1 3 1 4 0');

  const img = (s, cls) => h('img', { class: cls, src: safeUrl(s.url) || '', alt: s.name || 'Sticker', title: s.name || '', loading: 'lazy', draggable: 'false' });
  const errMsg = async (res, fallback) => {
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return (data && data.message) || fallback;
  };

  app.on('dispatch', (t, d) => {
    if (t === 'GUILD_STICKERS_UPDATE' && d && app.state.guilds.has(d.guild_id)) {
      app.upsertGuild({ id: d.guild_id, stickers: Array.isArray(d.stickers) ? d.stickers : [] });
    }
  });

  app.addMessageDecorator((m, { after }) => {
    if (!Array.isArray(m.stickers)) return;
    const shown = m.stickers.filter((s) => s && safeUrl(s.url));
    if (shown.length) after.append(h('div', { class: 'stk-row' }, shown.map((s) => img(s, 'stk-msg'))));
  });

  /* ---- picker ---- */
  app.addComposerAction({
    id: 'stickers', icon: 'sticker', label: 'Stickers',
    run: () => {
      const channelId = app.state.channelId;
      if (!channelId) return;
      const search = h('input', { type: 'search', class: 'stk-search', placeholder: 'Search stickers', autocomplete: 'off', 'aria-label': 'Search stickers' });
      const grid = h('div', { class: 'stk-groups' });
      const error = h('p', { class: 'form-error', role: 'alert' });
      let dlgRef = null; let sending = false;
      const send = async (s) => {
        if (sending) return;
        sending = true; error.textContent = '';
        try {
          await app.request('POST', `/api/channels/${encodeURIComponent(channelId)}/messages`, { content: '', sticker_ids: [s.id] });
          dlgRef?.close();
        } catch (e) { error.textContent = e?.message || 'Could not send the sticker.'; } finally { sending = false; }
      };
      const draw = () => {
        const groups = pickerGroups([...app.state.guilds.values()], search.value);
        grid.replaceChildren(...(groups.length ? groups.map((g) => h('section', { class: 'stk-group', 'aria-label': g.guild_name },
          h('h3', { class: 'stk-title' }, g.guild_name),
          h('div', { class: 'stk-grid' }, g.stickers.map((s) => h('button', {
            class: 'stk-pick', type: 'button', title: s.name, 'aria-label': 'Send sticker ' + s.name, onclick: () => send(s),
          }, img(s, 'stk-thumb')))))) : [h('p', { class: 'stk-empty' }, search.value.trim() ? 'No stickers match.' : 'No stickers yet. Ask a moderator to add some from the space menu.')]));
      };
      search.addEventListener('input', draw);
      return app.dialog({
        title: 'Stickers', submitLabel: false, cancelLabel: 'Close',
        content(extra, dlg) { dlgRef = dlg; extra.append(search, error, grid); draw(); search.focus(); },
      });
    },
  });

  /* ---- guild manager ---- */
  app.addGuildMenuItem({
    id: 'stickers', label: 'Stickers',
    when: (guild) => !!guild && app.can('manage_emojis', guild),
    run: (guild) => openManager(guild.id),
  });

  async function openManager(guildId) {
    const base = `/api/guilds/${encodeURIComponent(guildId)}/stickers`;
    const current = () => app.state.guilds.get(guildId)?.stickers ?? [];
    const error = h('p', { class: 'form-error', role: 'alert' });
    const list = h('ul', { class: 'stk-list' });
    const nameInput = h('input', { type: 'text', maxlength: '30', placeholder: 'Happy cat', autocomplete: 'off', 'aria-label': 'Sticker name' });
    const tagsInput = h('input', { type: 'text', maxlength: '50', placeholder: 'Tags, separated by commas (optional)', autocomplete: 'off', 'aria-label': 'Sticker tags' });
    const fileInput = h('input', {
      type: 'file', accept: 'image/png,image/gif,image/webp,image/jpeg', 'aria-label': 'Sticker image',
      onchange: () => { if (!nameInput.value && fileInput.files[0]) nameInput.value = suggestName(fileInput.files[0].name); },
    });
    const addBtn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Add sticker');
    let off = () => {};

    const draw = () => {
      const stickers = current();
      addBtn.disabled = stickers.length >= MAX_PER_GUILD;
      list.replaceChildren(...(stickers.length ? stickers.map((s) => h('li', { class: 'stk-li' },
        img(s, 'stk-li-img'),
        h('span', { class: 'stk-li-text' }, h('span', { class: 'stk-li-name' }, s.name), s.tags ? h('span', { class: 'stk-li-tags' }, s.tags) : null),
        h('button', { class: 'icon-btn', type: 'button', title: 'Rename ' + s.name, 'aria-label': 'Rename ' + s.name, onclick: () => rename(s) }, app.icon('edit')),
        h('button', {
          class: 'icon-btn danger', type: 'button', title: 'Delete ' + s.name, 'aria-label': 'Delete ' + s.name,
          onclick: () => call(() => app.request('DELETE', `${base}/${encodeURIComponent(s.id)}`)),
        }, app.icon('trash')))) : [h('li', { class: 'stk-empty' }, 'No stickers yet.')]));
    };
    const refresh = async () => {
      const stickers = await app.request('GET', base);
      if (Array.isArray(stickers)) app.upsertGuild({ id: guildId, stickers });
      draw();
    };
    async function call(fn) {
      error.textContent = '';
      addBtn.disabled = true;
      try { await fn(); await refresh(); return true; } catch (e) {
        error.textContent = e?.message || 'Something went wrong.';
        return false;
      } finally { draw(); }
    }
    async function rename(s) {
      await app.dialog({
        title: 'Edit sticker', submit: 'Save',
        fields: [
          { name: 'name', label: 'Name', type: 'text', value: s.name, maxlength: 30 },
          { name: 'tags', label: 'Tags', type: 'text', value: s.tags || '', maxlength: 50 },
        ],
        async onSubmit(v) {
          if (!nameOk(v.name)) throw new Error('The name must be 2 to 30 characters.');
          if (!tagsOk(v.tags)) throw new Error('Tags can be at most 50 characters.');
          await app.request('PATCH', `${base}/${encodeURIComponent(s.id)}`, { name: v.name, tags: v.tags });
        },
      });
      refresh().catch(() => {});
    }
    addBtn.addEventListener('click', async () => {
      const file = fileInput.files[0];
      if (!nameOk(nameInput.value)) { error.textContent = 'The name must be 2 to 30 characters.'; nameInput.focus(); return; }
      if (!tagsOk(tagsInput.value)) { error.textContent = 'Tags can be at most 50 characters.'; tagsInput.focus(); return; }
      if (!file) { error.textContent = 'Choose an image.'; fileInput.focus(); return; }
      if (file.size > MAX_BYTES) { error.textContent = 'Stickers can be at most 512 KiB.'; return; }
      await call(async () => {
        const fd = new FormData();
        fd.append('name', nameInput.value.trim());
        fd.append('tags', tagsInput.value.trim());
        fd.append('file', file, file.name);
        const res = await app.authFetch(base, { method: 'POST', body: fd });
        if (!res.ok) throw new Error(await errMsg(res, 'Could not add the sticker.'));
        nameInput.value = ''; tagsInput.value = ''; fileInput.value = '';
      });
    });
    for (const el of [nameInput, tagsInput]) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addBtn.click(); } });

    await app.dialog({
      title: 'Stickers', text: 'Members of any space you share can send these in any channel. Up to 30 per space.', submitLabel: false, cancelLabel: 'Close',
      content(extra, dlg) {
        extra.append(h('div', { class: 'stk-add' }, nameInput, tagsInput, fileInput, addBtn), error, list);
        off = app.on('dispatch', (t, d) => { if (t === 'GUILD_STICKERS_UPDATE' && d?.guild_id === guildId) draw(); });
        dlg.addEventListener('close', () => off());
        draw();
        refresh().catch(() => {});
      },
    });
    off();
  }

  // Nothing is cached outside guild state, so logout needs no reset beyond what the app already clears.
}
