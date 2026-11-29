// Pin and unpin actions, a "Pinned" marker, and a header action opening the channel's pins (FEATURES.md 3.7).

/** Whether the viewer may pin in this context: manage_messages in guilds, either participant in DMs. */
export const canPin = (can, ctx) => (ctx?.guild ? !!can('manage_messages', ctx.guild) : ctx?.channel?.type === 'dm');

export function install(app) {
  app.loadStyle('features/pins.css');
  const { h } = app;
  app.addIcon('pin', 'M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7');

  const path = (cid, mid) => `/api/channels/${encodeURIComponent(cid)}/pins${mid == null ? '' : '/' + encodeURIComponent(mid)}`;
  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Could not update the pin.'); };
  const allowed = (ctx) => canPin((perm, guild) => app.can(perm, guild), ctx);

  app.addMessageAction({
    id: 'pin', icon: 'pin', label: 'Pin message',
    when: (m, ctx) => !m.pinned && ctx?.channel?.type !== 'voice' && allowed(ctx),
    run: (m) => app.request('PUT', path(m.channel_id, m.id)).catch(fail),
  });
  app.addMessageAction({
    id: 'unpin', icon: 'pin', label: 'Unpin message',
    when: (m, ctx) => !!m.pinned && allowed(ctx),
    run: (m) => app.request('DELETE', path(m.channel_id, m.id)).catch(fail),
  });

  app.addMessageDecorator((m, { before }) => {
    if (m.pinned) before.append(h('div', { class: 'pin-mark' }, app.icon('pin'), 'Pinned'));
  });

  /* ---- the pins panel ---- */
  let open = null; // { handle, channelId, body, timer, seq }

  const entry = (m, channel, guild) => {
    const ctx = { message: m, channel, guild };
    const text = h('div', { class: 'pin-text' });
    try { text.append(...app.renderText(m.content, ctx)); } catch { text.textContent = m.content; }
    const buttons = [h('button', {
      class: 'btn', type: 'button',
      onclick: () => { if (!app.scrollToMessage(m.id)) app.selectChannel(channel.id, { around: m.id }); },
    }, 'Jump')];
    if (allowed(ctx)) buttons.push(h('button', { class: 'btn', type: 'button', onclick: () => app.request('DELETE', path(channel.id, m.id)).catch(fail) }, 'Unpin'));
    return h('li', { class: 'pin-item' },
      h('div', { class: 'pin-meta' }, h('strong', null, app.displayName(m.author, { guild, channel })), ' ',
        h('time', { datetime: m.created_at }, new Date(m.created_at).toLocaleString())),
      text, h('div', { class: 'pin-buttons' }, buttons));
  };

  async function load(rec, channel, guild) {
    const seq = ++rec.seq;
    let messages;
    try { messages = await app.request('GET', path(channel.id)); } catch (e) {
      if (open === rec && seq === rec.seq) rec.body.replaceChildren(h('p', { class: 'panel-error' }, (e && e.message) || 'Could not load pinned messages.'));
      return;
    }
    if (open !== rec || seq !== rec.seq) return; // closed or superseded meanwhile
    rec.body.replaceChildren(messages.length
      ? h('ul', { class: 'pin-list' }, messages.map((m) => entry(m, channel, guild)))
      : h('p', { class: 'pin-empty' }, 'No pinned messages yet.'));
  }

  const closeOwn = () => { if (open) open.handle.close(); };

  app.addHeaderAction({
    id: 'pins', icon: 'pin', label: 'Pinned',
    when: (channel) => !!channel && channel.type !== 'voice',
    run: (channel, guild) => {
      if (open && open.channelId === channel.id) { closeOwn(); return; }
      const rec = { handle: null, channelId: channel.id, channel, guild, body: null, timer: 0, seq: 0 };
      open = rec; // set first: opening replaces any earlier panel, whose onClose must not clear this record
      rec.handle = app.openPanel({
        title: 'Pinned messages',
        render: (body) => {
          rec.body = body;
          body.replaceChildren(app.waiting('loading pinned messages'));
          return load(rec, channel, guild);
        },
        onClose: () => { clearTimeout(rec.timer); if (open === rec) open = null; },
      });
    },
  });

  app.on('dispatch', (t, d) => {
    if (!open || !d) return;
    const channelId = t === 'CHANNEL_PINS_UPDATE' || t === 'MESSAGE_DELETE' || t === 'MESSAGE_UPDATE' ? d.channel_id : null;
    if (channelId !== open.channelId) return;
    if (t === 'MESSAGE_UPDATE' && !d.pinned) return;
    clearTimeout(open.timer);
    const rec = open;
    rec.timer = setTimeout(() => load(rec, rec.channel, rec.guild), 250);
  });

  app.on('logout', closeOwn);
  app.on('channel-selected', closeOwn);
}
