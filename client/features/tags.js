// Message tags (FEATURES.md 3.21): your own labels on messages. A tagged message shows its tags under it, to you alone;
// a header Tags panel lists your tags with counts and, for a picked tag, its messages.

/** The tags typed in the dialog: separated by commas, spaces or new lines (the server cleans each one). */
export const splitTags = (text) => String(text ?? '').split(/[\s,]+/).filter(Boolean);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** [tag, count] pairs by name, over a map of message id -> { tags }. */
export const tagCounts = (tagged) => {
  const counts = new Map();
  for (const e of tagged.values()) for (const t of e.tags) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts].sort(([a], [b]) => byName(a, b));
};

export function install(app) {
  app.loadStyle('features/tags.css');
  const { h } = app;
  app.addIcon('tag', 'M3 12.6V4a1 1 0 0 1 1-1h8.6l8.4 8.4-9 9zM7.5 7.5h.01');

  const tagged = new Map(); // message id -> { message_id, channel_id, tags }
  const enc = encodeURIComponent;
  const fail = (what) => (e) => { if (!e || !e.toasted) app.toast((e && e.message) || what); };
  const apply = (e) => { if (e.tags?.length) tagged.set(String(e.message_id), { ...e, message_id: String(e.message_id) }); else tagged.delete(String(e.message_id)); };
  // the answer is applied at once, so the message and the panel are right even before (or without) the event
  const put = (m, tags) => app.request('PUT', `/api/users/@me/tags/${enc(m.channel_id)}/${enc(m.id)}`, { tags })
    .then((e) => { if (e?.message_id) { apply(e); redraw(); } return e; });
  const renamed = (from, to) => {
    for (const e of tagged.values()) if (e.tags.includes(from)) e.tags = [...new Set(e.tags.map((t) => (t === from ? to : t)))].sort(byName);
    if (open?.tag === from) { open.tag = to; open.messages = null; }
    redraw();
  };
  const dropped = (name) => {
    for (const e of [...tagged.values()]) if (e.tags.includes(name)) apply({ ...e, tags: e.tags.filter((t) => t !== name) });
    if (open?.tag === name) { open.tag = null; open.messages = null; }
    redraw();
  };

  /* ---- tagging a message ---- */
  const edit = (m) => {
    const mine = tagged.get(String(m.id))?.tags || [];
    const known = tagCounts(tagged).map(([t]) => t).filter((t) => !mine.includes(t)).slice(0, 12);
    return app.dialog({
      title: mine.length ? 'Edit tags' : 'Tag this message',
      fields: [{
        name: 'tags', label: 'Tags', value: mine.join(', '), autocomplete: 'off',
        hint: (known.length ? `Your tags: ${known.join(', ')}. ` : '') + 'Separate tags with commas or spaces. Only you see your tags.',
      }],
      submit: 'Save',
      onSubmit: ({ tags }) => put(m, splitTags(tags)),
    });
  };
  const real = (m) => /^\d+$/.test(String(m.id));
  app.addMessageAction({ id: 'tag', icon: 'tag', label: 'Tag', when: (m) => real(m) && !tagged.has(String(m.id)), run: (m) => edit(m) });
  app.addMessageAction({ id: 'tag-edit', icon: 'tag', label: 'Edit tags', when: (m) => tagged.has(String(m.id)), run: (m) => edit(m) });
  app.addMessageDecorator((m, { after }) => {
    const e = tagged.get(String(m.id));
    if (!e) return;
    after.append(h('div', { class: 'tg-tags', role: 'group', 'aria-label': 'Your tags' }, e.tags.map((t) =>
      h('button', { class: 'tg-tag', type: 'button', title: `Messages you tagged ${t}`, onclick: () => showPanel(t) }, '#' + t))));
  });

  /* ---- shared bits ---- */
  const where = (m) => {
    const channel = app.state.channels.get(m.channel_id);
    const guild = channel?.guild_id ? app.state.guilds.get(channel.guild_id) : null;
    let label = channel?.name || 'a conversation';
    try { if (channel) label = app.channelTitle(channel); } catch { /* keep the name */ }
    return { channel, guild, label: guild ? `${guild.name} · ${label}` : label };
  };
  const textOf = (m) => {
    const { channel, guild } = where(m);
    const el = h('div', { class: 'tg-text' });
    try { el.append(...app.renderText(m.content, { message: m, channel, guild })); } catch { el.textContent = m.content; }
    return el;
  };
  const authorOf = (m) => { const { channel, guild } = where(m); try { return app.displayName(m.author, { guild, channel }); } catch { return m.author?.username || 'someone'; } };
  const jump = (m) => {
    closePanel();
    if (app.scrollToMessage(m.id)) return;
    Promise.resolve(app.selectChannel(m.channel_id, { around: m.id })).catch(() => app.toast('That conversation is not open on this device.'));
  };
  const act = (btn, run, what) => { btn.disabled = true; Promise.resolve(run()).catch(fail(what)).finally(() => { btn.disabled = false; }); };

  /* ---- the panel ---- */
  let open = null; // { handle, body, tag, messages, token }
  const load = (t) => {
    const rec = open;
    const token = (rec.token = {});
    app.request('GET', `/api/users/@me/tags/${enc(t)}`).then(
      (r) => { if (open === rec && rec.token === token && rec.tag === t) { rec.messages = r.messages || []; paint(); } },
      () => { if (open === rec && rec.token === token && rec.tag === t) { rec.messages = []; paint(); } });
  };
  const pick = (t) => { open.tag = t; open.messages = null; paint(); load(t); };
  const rename = (t) => app.dialog({
    title: 'Rename tag', fields: [{ name: 'name', label: 'New name', value: t, autocomplete: 'off', hint: 'A message that has both keeps one.' }], submit: 'Rename',
    onSubmit: async ({ name }) => { const r = await app.request('PATCH', `/api/users/@me/tags/${enc(t)}`, { name }); if (r?.name) renamed(t, r.name); },
  });
  const remove = async (t) => {
    if (!(await app.confirm({ title: 'Delete tag', text: `Take “${t}” off every message you tagged with it? The messages stay.`, confirmLabel: 'Delete tag', danger: true }))) return;
    await app.request('DELETE', `/api/users/@me/tags/${enc(t)}`).then(() => dropped(t), fail('Could not delete the tag.'));
  };
  const entry = (m, t) => h('li', { class: 'tg-item', 'data-message-id': m.id },
    h('div', { class: 'tg-where' }, where(m).label),
    h('div', { class: 'tg-meta' }, h('strong', null, authorOf(m))),
    textOf(m),
    h('div', { class: 'tg-buttons' },
      h('button', { class: 'btn', type: 'button', onclick: () => jump(m) }, 'Jump'),
      h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, () => put(m, (tagged.get(String(m.id))?.tags || []).filter((x) => x !== t)), 'Could not remove the tag.') }, 'Remove tag')));
  const paint = () => {
    if (!open?.body) return;
    const list = tagCounts(tagged);
    const t = open.tag;
    const chips = h('div', { class: 'tg-chips' }, list.map(([name, n]) => h('button', { class: 'tg-chip', type: 'button', 'aria-pressed': String(t === name), onclick: () => pick(name) },
      h('span', { class: 'tg-chip-name' }, '#' + name), h('span', { class: 'tg-chip-count' }, String(n)))));
    let rest;
    if (!list.length) rest = [h('p', { class: 'tg-empty' }, 'No tags yet. Use Tag on any message to label it for yourself.')];
    else if (!t) rest = [h('p', { class: 'tg-empty' }, 'Pick a tag to see its messages.')];
    else {
      rest = [h('div', { class: 'tg-tools' },
        h('button', { class: 'btn', type: 'button', onclick: () => rename(t) }, 'Rename tag'),
        h('button', { class: 'btn danger', type: 'button', onclick: () => remove(t).catch(fail('Could not delete the tag.')) }, 'Delete tag'))];
      rest.push(open.messages ? h('ul', { class: 'tg-list' }, open.messages.map((m) => entry(m, t))) : h('p', { class: 'tg-empty' }, 'Loading…'));
    }
    open.body.replaceChildren(chips, ...rest);
  };
  const showPanel = (t) => {
    if (!open) {
      const rec = { handle: null, body: null, tag: null, messages: null, token: null };
      open = rec;
      rec.handle = app.openPanel({ title: 'Tags', render: (container) => { rec.body = container; paint(); }, onClose: () => { if (open === rec) open = null; } });
    }
    if (t && tagged.size) pick(t); else paint();
  };
  const closePanel = () => { if (open) open.handle.close(); };
  app.addHeaderAction({ id: 'tags', icon: 'tag', label: 'Tags', when: () => tagged.size > 0, run: () => (open ? closePanel() : showPanel()) });

  /* ---- keeping up ---- */
  let wasEmpty = true;
  const redraw = () => {
    if (open?.tag) {
      const n = tagCounts(tagged).find(([name]) => name === open.tag)?.[1] ?? 0;
      if (!n) { open.tag = null; open.messages = null; } else if (open.messages) { // drop what lost the tag; fetch again when some gained it
        open.messages = open.messages.filter((m) => tagged.get(String(m.id))?.tags.includes(open.tag));
        if (open.messages.length !== n) load(open.tag);
      } else load(open.tag);
    }
    paint();
    if (wasEmpty !== (tagged.size === 0)) { wasEmpty = tagged.size === 0; try { app.rerender('header'); } catch { /* shell not ready */ } }
    try { app.rerender('messages'); } catch { /* shell not ready */ }
  };

  app.on('ready', (d) => { tagged.clear(); for (const e of d?.message_tags || []) apply(e); redraw(); });
  app.on('logout', () => { clearTimeout(reloading); tagged.clear(); closePanel(); redraw(); });
  app.on('dispatch', (t, d) => {
    if (!d) return;
    if (t === 'MESSAGE_TAGS_UPDATE' && d.message_id) { apply(d); redraw(); } else if (t === 'TAG_RENAME' && d.from && d.to) renamed(d.from, d.to);
    else if (t === 'TAG_DELETE' && d.name) dropped(d.name);
    else if (t === 'MESSAGE_DELETE' && d.id && tagged.has(String(d.id))) { tagged.delete(String(d.id)); redraw(); } else if (ACCESS.has(t)) reload();
  });
  // A channel or space gone from view (deleted, left, hidden by a permission change) or back in view changes which tagged
  // messages count; the server's list says which, as in READY. Several such events in a row ask once.
  const ACCESS = new Set(['CHANNEL_DELETE', 'GUILD_DELETE', 'CHANNEL_CREATE', 'GUILD_CREATE']);
  let reloading = null;
  const reload = () => {
    clearTimeout(reloading);
    reloading = setTimeout(() => {
      app.request('GET', '/api/users/@me/tagged').then((list) => { tagged.clear(); for (const e of list || []) apply(e); redraw(); }, () => { /* the next READY puts it right */ });
    }, 250);
  };
}
