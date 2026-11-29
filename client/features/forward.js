// Forwarding (styles live in polls.css): a "Forward" message action with a channel picker, and a "Forwarded from" quote under the copy (FEATURES.md 3.15.13).

/**
 * Channels a message can be forwarded to, filtered by `query`: DMs, then the current guild, then other guilds (text channels only).
 * Returns [{ id, label, group }] where `group` is "Direct messages" or the guild name.
 */
export function forwardTargets({ channels, guilds, guildId, query = '', titleOf }) {
  const q = String(query).trim().toLowerCase();
  const rank = (c) => (c.type === 'dm' ? 0 : c.guild_id === guildId ? 1 : 2);
  return [...channels.values()]
    .filter((c) => c.type === 'dm' || (c.type === 'text' && guilds.has(c.guild_id)))
    .map((c) => ({ id: c.id, rank: rank(c), group: c.type === 'dm' ? 'Direct messages' : guilds.get(c.guild_id).name, label: (c.type === 'dm' ? '' : '#') + titleOf(c), pos: c.position ?? 0 }))
    .filter((t) => !q || `${t.label} ${t.group}`.toLowerCase().includes(q))
    .sort((a, b) => a.rank - b.rank || a.group.localeCompare(b.group) || a.pos - b.pos || a.label.localeCompare(b.label))
    .map(({ id, label, group }) => ({ id, label, group }));
}

/** "Forwarded from #general" (or the DM's title); a channel the viewer cannot see stays vague. */
export function forwardedLabel(ff, channels, titleOf) {
  const c = ff && channels.get(ff.channel_id);
  if (!c) return 'Forwarded message';
  return 'Forwarded from ' + (c.type === 'dm' ? titleOf(c) : '#' + titleOf(c));
}

export function install(app) {
  app.loadStyle('features/polls.css');
  const { h } = app;
  app.addIcon('forward', 'M15 5l6 6-6 6M21 11H10a7 7 0 0 0-7 7v1');

  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Could not forward the message.'); };

  async function pick(message) {
    await app.dialog({
      title: 'Forward message', submitLabel: false, cancelLabel: 'Cancel',
      content: (box, dlg) => {
        const search = h('input', { type: 'text', 'aria-label': 'Search channels', placeholder: 'Search channels', autocomplete: 'off', class: 'fwd-search' });
        const list = h('ul', { class: 'fwd-list' });
        let sending = false;
        const send = async (target) => {
          if (sending) return;
          sending = true;
          list.setAttribute('aria-busy', 'true');
          try {
            const created = await app.request('POST', `/api/channels/${encodeURIComponent(target.id)}/messages`,
              { content: '', forward: { channel_id: message.channel_id, message_id: message.id } });
            if (created) app.upsertMessage(created);
            app.toast('Forwarded to ' + target.label);
            dlg.close();
          } catch (e) { sending = false; list.removeAttribute('aria-busy'); fail(e); }
        };
        const render = () => {
          const targets = forwardTargets({ channels: app.state.channels, guilds: app.state.guilds, guildId: app.state.guildId, query: search.value, titleOf: app.channelTitle });
          let group = null;
          const nodes = [];
          for (const t of targets) {
            if (t.group !== group) { group = t.group; nodes.push(h('li', { class: 'fwd-group', role: 'presentation' }, group)); }
            nodes.push(h('li', null, h('button', { class: 'fwd-item', type: 'button', onclick: () => send(t) }, t.label)));
          }
          if (!targets.length) nodes.push(h('li', { class: 'fwd-empty' }, 'No matching channels.'));
          list.replaceChildren(...nodes);
        };
        search.addEventListener('input', render);
        search.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); list.querySelector('.fwd-item')?.click(); }
          else if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.fwd-item')?.focus(); }
        });
        list.addEventListener('keydown', (e) => {
          const items = [...list.querySelectorAll('.fwd-item')];
          const i = items.indexOf(document.activeElement);
          if (e.key === 'ArrowDown' && i < items.length - 1) { e.preventDefault(); items[i + 1].focus(); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); (i > 0 ? items[i - 1] : search).focus(); }
        });
        render();
        box.append(h('div', { class: 'fwd-preview' }, (message.content || 'Attachment').slice(0, 140)), search, list);
        queueMicrotask(() => search.focus());
      },
    });
  }

  app.addMessageAction({
    id: 'forward', icon: 'forward', label: 'Forward',
    when: (m, ctx) => !!m && ctx?.channel?.type !== 'voice' && (!!m.content || (Array.isArray(m.attachments) && m.attachments.length > 0)),
    run: (m) => pick(m),
  });

  app.addMessageDecorator((m, { after }) => {
    const ff = m.forwarded_from;
    if (!ff) return;
    const label = forwardedLabel(ff, app.state.channels, app.channelTitle);
    const who = ff.author ? app.displayName(ff.author, { channel: app.state.channels.get(ff.channel_id) }) : '';
    const known = app.state.channels.has(ff.channel_id);
    const body = [h('span', { class: 'fwd-mark', 'aria-hidden': 'true' }, app.icon('forward')), h('span', null, label), who && h('span', { class: 'fwd-author' }, ' · ' + who)];
    after.append(known
      ? h('button', { class: 'fwd-quote', type: 'button', title: 'Show the original message', onclick: () => { if (!app.scrollToMessage(ff.message_id)) app.selectChannel(ff.channel_id, { around: ff.message_id }); } }, body)
      : h('div', { class: 'fwd-quote' }, body));
  });
}
