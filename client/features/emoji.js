// Custom emoji on the client (FEATURES.md 3.3): the `:name:` inline rule and the guild menu "Emoji" dialog.
// Self-contained: it does not need uploads.js on the client.

export const NAME_RE = /^[a-z0-9_]{2,32}$/;
export const MAX_BYTES = 256 * 1024;

/** The emoji named `name` in a list, or undefined. */
export const findEmoji = (emojis, name) => (Array.isArray(emojis) ? emojis.find((e) => e && e.name === name) : undefined);

/** A valid emoji name suggested by a file name ("Party Blob.png" gives "party_blob"). */
export function suggestName(filename) {
  const stem = String(filename ?? '').replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
  return stem.length >= 2 ? stem : '';
}

const safeUrl = (url) => (typeof url === 'string' && url.startsWith('/api/attachments/') ? url : null);

export function install(app) {
  app.loadStyle('features/emoji.css');
  const { h } = app;

  const guildOf = (ctx) => (ctx?.guild?.id ? app.state.guilds.get(ctx.guild.id) ?? ctx.guild : app.state.guilds.get(ctx?.message?.guild_id ?? ctx?.channel?.guild_id));

  app.addInlineRule({
    id: 'custom-emoji',
    pattern: /:[a-z0-9_]{2,32}:/g,
    render(match, ctx) {
      const emoji = findEmoji(guildOf(ctx)?.emojis, match[0].slice(1, -1));
      const url = emoji && safeUrl(emoji.url);
      if (!url) return null;
      return h('img', { class: 'custom-emoji', src: url, alt: match[0], title: match[0], width: '22', height: '22', draggable: 'false' });
    },
  });

  app.on('dispatch', (t, d) => {
    if (t === 'GUILD_EMOJIS_UPDATE' && d && app.state.guilds.has(d.guild_id)) app.upsertGuild({ id: d.guild_id, emojis: Array.isArray(d.emojis) ? d.emojis : [] });
  });

  app.addGuildMenuItem({
    id: 'emoji', label: 'Emoji',
    when: (guild) => !!guild && app.can('manage_emojis', guild),
    run: (guild) => openDialog(guild.id),
  });

  async function openDialog(guildId) {
    const current = () => app.state.guilds.get(guildId)?.emojis ?? [];
    const error = h('p', { class: 'form-error', role: 'alert' });
    const list = h('ul', { class: 'em-list' });
    const nameInput = h('input', { type: 'text', maxlength: '32', placeholder: 'party_blob', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Emoji name' });
    const fileInput = h('input', {
      type: 'file', accept: 'image/png,image/gif,image/webp,image/jpeg', 'aria-label': 'Emoji image',
      onchange: () => { if (!nameInput.value && fileInput.files[0]) nameInput.value = suggestName(fileInput.files[0].name); },
    });
    const addBtn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Add emoji');
    let off = () => {};

    const draw = () => {
      const emojis = current();
      list.replaceChildren(...(emojis.length ? emojis.map((e) => h('li', { class: 'em-row' },
        h('img', { class: 'em-img', src: safeUrl(e.url) || '', alt: '' }),
        h('span', { class: 'em-name' }, ':' + e.name + ':'),
        h('button', {
          class: 'icon-btn danger', type: 'button', title: 'Delete :' + e.name + ':', 'aria-label': 'Delete :' + e.name + ':',
          onclick: () => call(() => app.request('DELETE', `/api/guilds/${encodeURIComponent(guildId)}/emojis/${encodeURIComponent(e.id)}`)),
        }, app.icon('trash')))) : [h('li', { class: 'em-empty' }, 'No custom emoji yet.')]));
    };
    const refresh = async () => {
      const emojis = await app.request('GET', `/api/guilds/${encodeURIComponent(guildId)}/emojis`);
      if (Array.isArray(emojis)) app.upsertGuild({ id: guildId, emojis });
      draw();
    };
    async function call(fn) {
      error.textContent = '';
      addBtn.disabled = true;
      try { await fn(); await refresh(); return true; } catch (e) {
        error.textContent = e?.message || 'Something went wrong.';
        return false;
      } finally { addBtn.disabled = false; }
    }
    addBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim();
      const file = fileInput.files[0];
      if (!NAME_RE.test(name)) { error.textContent = 'Use 2 to 32 characters: a-z, 0-9 and _.'; nameInput.focus(); return; }
      if (!file) { error.textContent = 'Choose an image.'; fileInput.focus(); return; }
      if (file.size > MAX_BYTES) { error.textContent = 'Emoji images can be at most 256 KB.'; return; }
      await call(async () => {
        const fd = new FormData();
        fd.append('name', name);
        fd.append('file', file, file.name);
        const res = await app.authFetch(`/api/guilds/${encodeURIComponent(guildId)}/emojis`, { method: 'POST', body: fd });
        if (!res.ok) {
          let data = null;
          try { data = await res.json(); } catch { data = null; }
          throw new Error((data && data.message) || 'Could not add the emoji.');
        }
        nameInput.value = ''; fileInput.value = '';
      });
    });
    nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addBtn.click(); } }); // Enter must not submit (and close) the dialog

    await app.dialog({
      title: 'Custom emoji', text: 'Members can type :name: to use these in this space.', submitLabel: false, cancelLabel: 'Close',
      content(extra, dlg) {
        extra.append(
          h('div', { class: 'em-add' }, nameInput, fileInput, addBtn),
          error, list);
        off = app.on('dispatch', (t, d) => { if (t === 'GUILD_EMOJIS_UPDATE' && d?.guild_id === guildId) draw(); });
        dlg.addEventListener('close', () => off());
        draw();
        refresh().catch(() => {});
      },
    });
    off();
  }
}
