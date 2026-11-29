// Inbox (FEATURES.md 3.18.2): a header button opening a panel with your recent mentions and your saved messages,
// and a Save / Unsave action on every message. Saved messages can be sorted into folders of your own (3.18.6).

/** Saved messages in a view: 'all', 'none' (unfiled) or a folder id. */
export function inFolder(messages, view) {
  if (view === 'all') return messages;
  return messages.filter((m) => (m.saved_folder_id ?? null) === (view === 'none' ? null : view));
}

export function install(app) {
  app.loadStyle('features/inbox.css');
  const { h } = app;
  app.addIcon('inbox', 'M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 2h4l1-2h5');
  app.addIcon('bookmark', 'M7 4h10v16l-5-4-5 4z');

  let saved = new Set();
  let folders = []; // [{ id, name, created_at }]
  const fail = (what) => (e) => { if (!e || !e.toasted) app.toast((e && e.message) || what); };
  const enc = encodeURIComponent;

  const redraw = () => { try { app.rerender('messages'); } catch { /* shell not ready */ } };
  app.on('ready', (d) => { saved = new Set(d?.saved_ids || []); folders = d?.saved_folders || []; redraw(); });
  app.on('logout', () => { saved = new Set(); folders = []; closeOwn(); });

  app.addMessageAction({
    id: 'save', icon: 'bookmark', label: 'Save message',
    when: (m) => !saved.has(m.id) && /^\d+$/.test(String(m.id)),
    run: (m) => app.request('PUT', `/api/users/@me/saved/${enc(m.channel_id)}/${enc(m.id)}`).catch(fail('Could not save the message.')),
  });
  app.addMessageAction({
    id: 'unsave', icon: 'bookmark', label: 'Remove from saved',
    when: (m) => saved.has(m.id),
    run: (m) => app.request('DELETE', `/api/users/@me/saved/${enc(m.id)}`).catch(fail('Could not update your saved messages.')),
  });

  /* ---- the panel ---- */
  let open = null; // { handle, tab, body, list, seq, next }

  const where = (m) => {
    const channel = app.state.channels.get(m.channel_id);
    const guild = m.guild_id ? app.state.guilds.get(m.guild_id) : null;
    let label = 'a thread';
    try { if (channel) label = app.channelTitle(channel); } catch { /* keep the fallback */ }
    return { channel, guild, label: guild ? `${guild.name} · ${label}` : label };
  };
  const jump = (m) => {
    closeOwn();
    if (app.scrollToMessage(m.id)) return;
    Promise.resolve(app.selectChannel(m.channel_id, { around: m.id })).catch(() => app.toast('That channel is not open on this device.'));
  };

  const entry = (m, tab) => {
    const { channel, guild, label } = where(m);
    const text = h('div', { class: 'ib-text' });
    try { text.append(...app.renderText(m.content, { message: m, channel, guild })); } catch { text.textContent = m.content; }
    const li = h('li', { class: 'ib-item', 'data-message-id': m.id });
    const folder = tab === 'saved' && m.saved_folder_id ? folders.find((x) => x.id === m.saved_folder_id) : null;
    const move = tab === 'saved' && h('button', { class: 'btn', type: 'button', onclick: () => moveTo(m) }, 'Move');
    const drop = tab === 'saved'
      ? h('button', { class: 'btn', type: 'button', onclick: () => app.request('DELETE', `/api/users/@me/saved/${enc(m.id)}`).catch(fail('Could not update your saved messages.')) }, 'Remove')
      : h('button', {
        class: 'btn', type: 'button', title: 'Clear this mention from the list',
        onclick: () => app.request('DELETE', `/api/users/@me/mentions/${enc(m.id)}`).then(() => li.remove()).catch(fail('Could not clear the mention.')),
      }, 'Clear');
    li.append(
      h('div', { class: 'ib-where' }, label, folder && open?.folder === 'all' ? h('span', { class: 'ib-folder-tag' }, folder.name) : null),
      h('div', { class: 'ib-meta' }, h('strong', null, app.displayName(m.author, { guild, channel })), ' ',
        h('time', { datetime: m.created_at }, new Date(m.created_at).toLocaleString())),
      text,
      h('div', { class: 'ib-buttons' }, h('button', { class: 'btn', type: 'button', onclick: () => jump(m) }, 'Jump'), move, drop));
    return li;
  };

  const EMPTY = { mentions: 'Nobody has mentioned you lately.', saved: 'Nothing saved yet. Use Save on any message to keep it here.' };
  const EMPTY_VIEW = { none: 'Every saved message is in a folder.', folder: 'Nothing in this folder yet. Use Move on a saved message to put it here.' };

  /* ---- folders ---- */
  const nameField = (value = '') => ({ name: 'name', label: 'Folder name', value, maxlength: 40, placeholder: 'Recipes, To read, Work…' });
  // the new folder is shown at once, without waiting for its event
  const create = async (name) => {
    const f = await app.request('POST', '/api/users/@me/saved-folders', { name });
    if (!folders.some((x) => x.id === f.id)) folders = [...folders, f].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return f;
  };
  const newFolder = () => app.dialog({
    title: 'New folder', fields: [nameField()], submit: 'Create',
    onSubmit: async ({ name }) => { const f = await create(name); if (open?.tab === 'saved' && open.savedAll) { open.folder = f.id; paintSaved(open); } },
  });
  const renameFolder = (f) => app.dialog({
    title: 'Rename folder', fields: [nameField(f.name)], submit: 'Rename',
    onSubmit: ({ name }) => app.request('PATCH', `/api/users/@me/saved-folders/${enc(f.id)}`, { name }),
  });
  const deleteFolder = async (f) => {
    if (!(await app.confirm({ title: 'Delete folder', text: `Delete “${f.name}”? The messages in it stay saved, under Unfiled.`, confirmLabel: 'Delete', danger: true }))) return;
    try { await app.request('DELETE', `/api/users/@me/saved-folders/${enc(f.id)}`); if (open?.folder === f.id) open.folder = 'all'; } catch (e) { fail('Could not delete the folder.')(e); }
  };
  const NEW = '__new';
  const moveTo = (m) => app.dialog({
    title: 'Move to folder',
    fields: [
      { name: 'folder', label: 'Folder', type: 'select', value: m.saved_folder_id || (folders.length ? '' : NEW),
        options: [{ value: '', label: 'Unfiled' }, ...folders.map((x) => ({ value: x.id, label: x.name })), { value: NEW, label: 'New folder…' }] },
      { ...nameField(), name: 'newName', label: 'New folder name', hint: 'Used with “New folder…”.' },
    ],
    submit: 'Move',
    onSubmit: async ({ folder, newName }) => {
      if (folder !== NEW) return file(m, folder || null);
      if (!newName) throw Object.assign(new Error('Name the new folder.'), { status: 400, error: 'client' });
      return file(m, (await create(newName)).id);
    },
  });
  const file = (m, folderId) => app.request('PATCH', `/api/users/@me/saved/${enc(m.id)}`, { folder_id: folderId });
  // All, Unfiled, each folder with its count, and New folder; the picked folder can be renamed or deleted
  const folderBar = (rec, messages) => {
    const count = (view) => inFolder(messages, view).length;
    const chip = (view, label) => h('button', {
      class: 'ib-folder', type: 'button', 'aria-pressed': String(rec.folder === view), 'data-folder': view,
      onclick: () => { if (rec.folder !== view) { rec.folder = view; paintSaved(rec); } },
    }, h('span', { class: 'ib-folder-name' }, label), h('span', { class: 'ib-folder-count' }, String(count(view))));
    const bar = h('div', { class: 'ib-folders', role: 'group', 'aria-label': 'Folders' },
      chip('all', 'All'), chip('none', 'Unfiled'), folders.map((x) => chip(x.id, x.name)),
      h('button', { class: 'ib-folder ib-folder-new', type: 'button', onclick: () => newFolder() }, '+ New folder'));
    const picked = folders.find((x) => x.id === rec.folder);
    const tools = picked && h('div', { class: 'ib-folder-tools' },
      h('button', { class: 'btn', type: 'button', onclick: () => renameFolder(picked) }, 'Rename'),
      h('button', { class: 'btn btn-danger', type: 'button', onclick: () => deleteFolder(picked) }, 'Delete folder'));
    return [bar, tools];
  };
  // the Saved tab from the last fetch, for the picked folder
  function paintSaved(rec) {
    if (rec.folder !== 'all' && rec.folder !== 'none' && !folders.some((x) => x.id === rec.folder)) rec.folder = 'all';
    const all = rec.savedAll || [];
    const shown = inFolder(all, rec.folder);
    const list = h('ul', { class: 'ib-list' }, shown.map((m) => entry(m, 'saved')));
    const empty = !all.length ? EMPTY.saved : rec.folder === 'none' ? EMPTY_VIEW.none : EMPTY_VIEW.folder;
    rec.list = list;
    rec.body.replaceChildren(...folderBar(rec, all).filter(Boolean), shown.length ? list : h('p', { class: 'ib-empty' }, empty));
  }

  async function load(rec, more = false) {
    const seq = ++rec.seq;
    const tab = rec.tab;
    let messages; let next = null;
    try {
      if (tab === 'saved') messages = await app.request('GET', '/api/users/@me/saved');
      else ({ messages, next } = await app.request('GET', '/api/users/@me/mentions' + (more && rec.next ? `?before=${enc(rec.next)}` : '')));
    } catch (e) {
      if (open === rec && seq === rec.seq) rec.body.replaceChildren(h('p', { class: 'panel-error' }, (e && e.message) || 'Could not load your inbox.'));
      return;
    }
    if (open !== rec || seq !== rec.seq || rec.tab !== tab) return;
    if (tab === 'saved') { rec.savedAll = messages; paintSaved(rec); return; }
    rec.next = next;
    if (!more) rec.list = h('ul', { class: 'ib-list' });
    rec.list.append(...messages.map((m) => entry(m, tab)));
    const nodes = [];
    if (rec.list.children.length) nodes.push(rec.list); else nodes.push(h('p', { class: 'ib-empty' }, EMPTY[tab]));
    if (next) nodes.push(h('button', { class: 'btn ib-more', type: 'button', onclick: (e) => { e.currentTarget.disabled = true; load(rec, true); } }, 'Older mentions'));
    rec.body.replaceChildren(...nodes);
  }

  const closeOwn = () => { if (open) open.handle.close(); };

  function show(tab) {
    if (open) { open.tab = tab; paintTabs(open); open.body.replaceChildren(app.waiting('loading')); load(open); return; }
    const rec = { handle: null, tab, body: null, tabs: null, list: null, seq: 0, next: null, timer: 0, folder: 'all', savedAll: null };
    open = rec;
    rec.handle = app.openPanel({
      title: 'Inbox',
      render: (container) => {
        rec.tabs = h('div', { class: 'ib-tabs', role: 'tablist' },
          ['mentions', 'saved'].map((t) => h('button', { class: 'ib-tab', type: 'button', role: 'tab', 'data-tab': t, onclick: () => { if (rec.tab !== t) show(t); } }, t === 'mentions' ? 'Mentions' : 'Saved')));
        rec.body = h('div', { class: 'ib-body', role: 'tabpanel' }, app.waiting('loading'));
        container.replaceChildren(rec.tabs, rec.body);
        paintTabs(rec);
        return load(rec);
      },
      onClose: () => { clearTimeout(rec.timer); if (open === rec) open = null; },
    });
  }
  function paintTabs(rec) {
    for (const b of rec.tabs?.children || []) b.setAttribute('aria-selected', String(b.dataset.tab === rec.tab));
  }

  app.addHeaderAction({
    id: 'inbox', icon: 'inbox', label: 'Inbox',
    when: () => true,
    run: () => { if (open) closeOwn(); else show('mentions'); },
  });

  app.on('dispatch', (t, d) => {
    if (t === 'SAVED_FOLDERS_UPDATE' && d) {
      folders = Array.isArray(d.folders) ? d.folders : [];
      if (open?.tab === 'saved' && open.savedAll) {
        // a deleted folder's messages are unfiled now, as the server has them
        const ids = new Set(folders.map((x) => x.id));
        open.savedAll = open.savedAll.map((m) => (m.saved_folder_id && !ids.has(m.saved_folder_id) ? { ...m, saved_folder_id: null } : m));
        paintSaved(open);
      }
    }
    if (t === 'SAVED_UPDATE' && d) {
      if (d.saved) saved.add(d.message_id); else saved.delete(d.message_id);
      if (app.state.messages.some((m) => m.id === d.message_id)) redraw();
      if (open?.tab === 'saved') { clearTimeout(open.timer); const rec = open; rec.timer = setTimeout(() => load(rec), 150); }
    }
    if (t === 'MESSAGE_DELETE' && d && open) open.body?.querySelector(`[data-message-id="${CSS.escape(String(d.id))}"]`)?.remove();
  });
}
