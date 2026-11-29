// Threads (FEATURES.md 3.11): start a thread from a message, a chip under the starter, a header
// decorator for thread channels and a panel listing the threads of a channel.

// Pure helpers (unit-tested in Node).
export function defaultName(content) {
  const one = String(content || '').replace(/\s+/g, ' ').trim();
  return one.length > 100 ? one.slice(0, 100).trim() : one;
}

// Dialog prefill: at most the first 40 characters (the dialog selects it, so typing replaces it).
export function prefillName(content) {
  return defaultName(content).slice(0, 40).trim();
}

export function chipLabel(thread) {
  const n = Number(thread && thread.message_count) || 0;
  return n === 0 ? 'Open thread' : n === 1 ? '1 reply' : `${n} replies`;
}

// The channel object for a thread known only from a message decoration.
export function threadChannel(message, channel) {
  const t = message.thread;
  return {
    id: t.id, guild_id: channel.guild_id, name: t.name, position: 0, type: 'thread', parent_id: channel.id,
    starter_message_id: message.id, message_count: t.message_count, last_message_at: t.last_message_at,
  };
}

export function install(app) {
  app.loadStyle('features/threads.css');
  app.addIcon('thread', 'M5 5h14v10H10l-5 4V5zM9 9h6M9 12h3');
  app.addIcon('back', 'M19 12H5M11 6l-6 6 6 6');
  const { h } = app;
  const chan = (id) => app.state.channels.get(id);
  let panel = null; // { parentId, handle, seq, body }

  const closePanel = () => { const p = panel; panel = null; if (p && p.handle) p.handle.close(); };
  const open = (thread) => { app.upsertChannel(thread); return app.selectChannel(thread.id); };

  async function startThread(message, ctx) {
    await app.dialog({
      title: 'Start a thread',
      fields: [{ name: 'name', label: 'Thread name', value: prefillName(message.content), maxlength: 100 }],
      submitLabel: 'Start thread',
      content: (box, dlg) => { queueMicrotask(() => dlg.querySelector('input')?.select()); }, // runs before showModal; select once it has focused
      onSubmit: async ({ name }) => {
        const thread = await app.request('POST', `/api/channels/${ctx.channel.id}/messages/${message.id}/threads`, { name });
        open(thread);
      },
    });
  }

  app.addMessageAction({
    id: 'start-thread', icon: 'thread', label: 'Start thread',
    when: (m, ctx) => !!ctx.guild && !!ctx.channel && ctx.channel.type === 'text' && !m.thread,
    run: startThread,
  });

  app.addMessageDecorator((m, { after }, ctx) => {
    if (!m.thread || !ctx.channel || ctx.channel.type !== 'text') return;
    after.append(h('button', {
      class: 'thread-chip', type: 'button', title: m.thread.name, 'aria-label': `${chipLabel(m.thread)}: ${m.thread.name}`,
      onclick: () => open(threadChannel(m, ctx.channel)),
    }, app.icon('thread'), h('span', { class: 'thread-chip-count' }, chipLabel(m.thread)), h('span', { class: 'thread-chip-name' }, m.thread.name)));
  });

  app.addHeaderDecorator((c, g, header) => {
    if (c.type !== 'thread') return;
    const parent = chan(c.parent_id);
    if (!parent) return;
    header.prepend(h('button', {
      class: 'icon-btn', type: 'button', title: 'Back to channel', 'aria-label': 'Back to channel',
      onclick: () => app.selectChannel(parent.id, c.starter_message_id ? { around: c.starter_message_id } : {}),
    }, app.icon('back')));
    const title = header.querySelector('.chan-title');
    if (title) title.after(h('span', { class: 'thread-parent' }, `in #${parent.name}`));
  });

  async function fillPanel(body, parentId, seq) {
    let list;
    try { list = await app.request('GET', `/api/channels/${parentId}/threads`); } catch {
      if (panel && panel.seq === seq) body.replaceChildren(h('p', { class: 'panel-error' }, 'Threads could not be loaded.'));
      return;
    }
    if (!panel || panel.seq !== seq) return;
    if (!list || !list.length) { body.replaceChildren(h('p', { class: 'thread-empty' }, 'No threads yet. Start one from a message.')); return; }
    body.replaceChildren(h('ul', { class: 'thread-list' }, list.map((t) => h('li', null, h('button', {
      class: 'thread-row', type: 'button', onclick: () => open(t),
    }, h('span', { class: 'thread-row-name' }, t.name),
    h('span', { class: 'thread-row-meta' }, `${chipLabel(t)} · ${new Date(t.last_message_at).toLocaleString()}`))))));
  }

  let seqCounter = 0;
  app.addHeaderAction({
    id: 'threads', icon: 'thread', label: 'Threads',
    when: (c, g) => !!g && c.type === 'text',
    run(c) {
      if (panel && panel.parentId === c.id) { closePanel(); return; }
      const seq = ++seqCounter;
      panel = { parentId: c.id, handle: null, seq, body: null };
      const handle = app.openPanel({
        title: 'Threads',
        render: (body) => { if (panel && panel.seq === seq) { panel.body = body; return fillPanel(body, c.id, seq); } return undefined; },
        onClose: () => { if (panel && panel.seq === seq) panel = null; },
      });
      if (panel && panel.seq === seq) panel.handle = handle;
    },
  });

  app.on('dispatch', (t, d) => {
    if (t !== 'THREAD_CREATE' && t !== 'THREAD_UPDATE') return;
    app.upsertChannel(d);
    if (panel && panel.body && panel.parentId === d.parent_id) fillPanel(panel.body, panel.parentId, panel.seq);
  });
  app.on('channel-selected', (id) => {
    const c = id && chan(id);
    if (panel && !(c && c.type === 'thread' && c.parent_id === panel.parentId)) closePanel();
  });
  app.on('logout', closePanel);
}
