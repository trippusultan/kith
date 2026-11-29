// Inbox (FEATURES.md 3.18.2): a header button opening a panel with your recent mentions and your saved messages,
// and a Save / Unsave action on every message.

export function install(app) {
  app.loadStyle('features/inbox.css');
  const { h } = app;
  app.addIcon('inbox', 'M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 2h4l1-2h5');
  app.addIcon('bookmark', 'M7 4h10v16l-5-4-5 4z');

  let saved = new Set();
  const fail = (what) => (e) => { if (!e || !e.toasted) app.toast((e && e.message) || what); };
  const enc = encodeURIComponent;

  const redraw = () => { try { app.rerender('messages'); } catch { /* shell not ready */ } };
  app.on('ready', (d) => { saved = new Set(d?.saved_ids || []); redraw(); });
  app.on('logout', () => { saved = new Set(); closeOwn(); });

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
    const drop = tab === 'saved'
      ? h('button', { class: 'btn', type: 'button', onclick: () => app.request('DELETE', `/api/users/@me/saved/${enc(m.id)}`).catch(fail('Could not update your saved messages.')) }, 'Remove')
      : h('button', {
        class: 'btn', type: 'button', title: 'Clear this mention from the list',
        onclick: () => app.request('DELETE', `/api/users/@me/mentions/${enc(m.id)}`).then(() => li.remove()).catch(fail('Could not clear the mention.')),
      }, 'Clear');
    li.append(
      h('div', { class: 'ib-where' }, label),
      h('div', { class: 'ib-meta' }, h('strong', null, app.displayName(m.author, { guild, channel })), ' ',
        h('time', { datetime: m.created_at }, new Date(m.created_at).toLocaleString())),
      text,
      h('div', { class: 'ib-buttons' }, h('button', { class: 'btn', type: 'button', onclick: () => jump(m) }, 'Jump'), drop));
    return li;
  };

  const EMPTY = { mentions: 'Nobody has mentioned you lately.', saved: 'Nothing saved yet. Use Save on any message to keep it here.' };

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
    const rec = { handle: null, tab, body: null, tabs: null, list: null, seq: 0, next: null, timer: 0 };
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
    if (t === 'SAVED_UPDATE' && d) {
      if (d.saved) saved.add(d.message_id); else saved.delete(d.message_id);
      if (app.state.messages.some((m) => m.id === d.message_id)) redraw();
      if (open?.tab === 'saved') { clearTimeout(open.timer); const rec = open; rec.timer = setTimeout(() => load(rec), 150); }
    }
    if (t === 'MESSAGE_DELETE' && d && open) open.body?.querySelector(`[data-message-id="${CSS.escape(String(d.id))}"]`)?.remove();
  });
}
