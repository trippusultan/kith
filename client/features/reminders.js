// Message reminders (FEATURES.md 3.20): "Remind me" on any message. A due reminder pops up as a card (Jump, Snooze,
// Done), and a header button lists them all, due ones first. Only you ever see your reminders.
import { toLocalInput, fromLocalInput } from './events.js';
import { whenText } from './scheduled.js';

export const PRESETS = [
  { value: '20m', label: 'In 20 minutes' },
  { value: '1h', label: 'In 1 hour' },
  { value: '3h', label: 'In 3 hours' },
  { value: 'tomorrow', label: 'Tomorrow at 9:00' },
  { value: 'custom', label: 'Pick a time' },
];

/** The time a preset stands for, in ms, or null for 'custom' and anything unknown. */
export function presetTime(choice, now = Date.now()) {
  const min = 60000;
  if (choice === '20m') return now + 20 * min;
  if (choice === '1h') return now + 60 * min;
  if (choice === '3h') return now + 180 * min;
  if (choice === 'tomorrow') { const d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9, 0).getTime(); }
  return null;
}

export function install(app) {
  app.loadStyle('features/reminders.css');
  const { h } = app;
  app.addIcon('alarm', 'M12 5a8 8 0 1 0 0 16a8 8 0 1 0 0-16zM12 9v4l2.5 1.5M4 4l3 2.5M20 4l-3 2.5');

  const items = new Map(); // message id -> reminder
  const enc = encodeURIComponent;
  const fail = (what) => (e) => { if (!e || !e.toasted) app.toast((e && e.message) || what); };
  const problem = (message) => Object.assign(new Error(message), { status: 400, error: 'client' }); // worded in the dialog
  const ordered = () => [...items.values()].sort((a, b) => (a.due !== b.due ? (a.due ? -1 : 1) : a.remind_at < b.remind_at ? -1 : a.remind_at > b.remind_at ? 1 : 0));
  // the answer is applied at once, so the list is right even before (or without) the event
  const put = (channelId, messageId, at) => app.request('PUT', `/api/users/@me/reminders/${enc(channelId)}/${enc(messageId)}`, { remind_at: new Date(at).toISOString() })
    .then((it) => { if (it?.message_id) { items.set(it.message_id, it); redraw(it.message_id); } return it; });
  const done = (messageId) => app.request('DELETE', `/api/users/@me/reminders/${enc(messageId)}`)
    .then(() => { items.delete(String(messageId)); redraw(String(messageId)); });
  const reload = () => app.request('GET', '/api/users/@me/reminders').then((list) => { items.clear(); for (const it of list) items.set(it.message_id, it); redraw(); }, () => {});
  const snooze = (it) => put(it.channel_id, it.message_id, Date.now() + 3600000);

  /* ---- setting one ---- */
  function choose(m) {
    const existing = items.get(m.id);
    return app.dialog({
      title: existing ? 'Change reminder' : 'Remind me about this message',
      fields: [
        { name: 'preset', label: 'When', type: 'choice', style: 'rows', options: PRESETS, value: existing && !existing.due ? 'custom' : '1h' },
        {
          name: 'at', label: 'Pick a time', type: 'datetime-local',
          value: toLocalInput(existing && !existing.due ? existing.remind_at : new Date(Date.now() + 3600000).toISOString()), min: toLocalInput(new Date(Date.now() + 60000).toISOString()),
          hint: 'Used with "Pick a time". Only you will know about this reminder.',
        },
      ],
      submit: existing ? 'Save' : 'Remind me',
      onSubmit: async ({ preset, at }) => {
        const ms = preset === 'custom' ? Date.parse(fromLocalInput(at) || '') : presetTime(preset);
        if (!Number.isFinite(ms)) throw problem('Pick a day and a time.');
        await put(m.channel_id, m.id, ms);
      },
    }).then((v) => {
      if (!v) return;
      const it = items.get(m.id);
      if (it) app.toast(`I'll remind you ${whenText(it.remind_at)}.`);
    });
  }
  const real = (m) => /^\d+$/.test(String(m.id));
  app.addMessageAction({ id: 'remind', icon: 'alarm', label: 'Remind me', when: (m) => real(m) && !items.has(m.id), run: (m) => choose(m) });
  app.addMessageAction({ id: 'remind-change', icon: 'alarm', label: 'Change reminder', when: (m) => items.has(m.id), run: (m) => choose(m) });
  app.addMessageAction({ id: 'remind-remove', icon: 'alarm', label: 'Remove reminder', when: (m) => items.has(m.id), run: (m) => done(m.id).catch(fail('Could not remove the reminder.')) });

  /* ---- shared bits ---- */
  const where = (it) => {
    const channel = app.state.channels.get(it.channel_id);
    const guild = channel?.guild_id ? app.state.guilds.get(channel.guild_id) : null;
    let label = channel?.name || 'a conversation';
    try { if (channel) label = app.channelTitle(channel); } catch { /* keep the name */ }
    return { channel, guild, label: guild ? `${guild.name} · ${label}` : label };
  };
  const textOf = (it, cls) => {
    const { channel, guild } = where(it);
    const el = h('div', { class: cls });
    try { el.append(...app.renderText(it.message.content, { message: it.message, channel, guild })); } catch { el.textContent = it.message.content; }
    return el;
  };
  const authorOf = (it) => { const { channel, guild } = where(it); try { return app.displayName(it.message.author, { guild, channel }); } catch { return it.message.author?.username || 'someone'; } };
  const jump = (it) => {
    closePanel(); closeCard();
    if (app.scrollToMessage(it.message_id)) return;
    Promise.resolve(app.selectChannel(it.channel_id, { around: it.message_id })).catch(() => app.toast('That conversation is not open on this device.'));
  };
  const act = (btn, run, what) => { btn.disabled = true; Promise.resolve(run()).catch(fail(what)).finally(() => { btn.disabled = false; }); };

  /* ---- the list ---- */
  let open = null; // { handle, body }
  const entry = (it) => h('li', { class: 'rm-item' + (it.due ? ' due' : ''), 'data-message-id': it.message_id },
    h('div', { class: 'rm-where' }, where(it).label),
    h('div', { class: 'rm-meta' }, h('strong', null, authorOf(it)), ' · ',
      it.due ? h('span', { class: 'rm-due' }, 'Due') : h('time', { datetime: it.remind_at, title: new Date(it.remind_at).toLocaleString() }, whenText(it.remind_at))),
    textOf(it, 'rm-text'),
    h('div', { class: 'rm-buttons' },
      h('button', { class: 'btn', type: 'button', onclick: () => jump(it) }, 'Jump'),
      it.due
        ? h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, () => snooze(it), 'Could not snooze it.') }, 'Snooze 1 h')
        : h('button', { class: 'btn', type: 'button', onclick: () => choose({ id: it.message_id, channel_id: it.channel_id }) }, 'Change'),
      h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, () => done(it.message_id), 'Could not update the reminder.') }, it.due ? 'Done' : 'Remove')));
  const paintPanel = () => {
    if (!open) return;
    const list = ordered();
    open.body.replaceChildren(list.length
      ? h('ul', { class: 'rm-list' }, list.map(entry))
      : h('p', { class: 'rm-empty' }, 'No reminders. Use Remind me on any message to come back to it later.'));
  };
  const showPanel = () => {
    if (open) return;
    const rec = { handle: null, body: null };
    open = rec;
    rec.handle = app.openPanel({
      title: 'Reminders',
      render: (container) => { rec.body = container; paintPanel(); },
      onClose: () => { if (open === rec) open = null; },
    });
  };
  const closePanel = () => { if (open) open.handle.close(); };
  app.addHeaderAction({ id: 'reminders', icon: 'alarm', label: 'Reminders', when: () => items.size > 0, run: () => (open ? closePanel() : showPanel()) });

  /* ---- the card for what is due ---- */
  let card = null;
  const seen = new Set(); // "id@time" of due reminders already shown here, so a reconnect does not show them again
  const closeCard = () => { card?.remove(); card = null; };
  const showCard = (due) => {
    closeCard();
    if (!due.length) return;
    const close = h('button', { class: 'icon-btn rm-card-close', type: 'button', title: 'Close', 'aria-label': 'Close', onclick: closeCard }, app.icon('close'));
    if (due.length === 1) {
      const it = due[0];
      card = h('div', { class: 'rm-card', role: 'alertdialog', 'aria-label': 'Reminder', 'data-message-id': it.message_id },
        h('span', { class: 'rm-card-icon', 'aria-hidden': 'true' }, app.icon('alarm')),
        h('div', { class: 'rm-card-text' }, h('strong', null, 'Reminder'), h('span', null, `${authorOf(it)} in ${where(it).label}`)),
        close,
        textOf(it, 'rm-card-msg'),
        h('div', { class: 'rm-card-buttons' },
          h('button', { class: 'btn btn-primary', type: 'button', onclick: () => jump(it) }, 'Jump'),
          h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, () => snooze(it).then(closeCard), 'Could not snooze it.') }, 'Snooze 1 h'),
          h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, () => done(it.message_id).then(closeCard), 'Could not update the reminder.') }, 'Done')));
    } else {
      card = h('div', { class: 'rm-card', role: 'alertdialog', 'aria-label': 'Reminders' },
        h('span', { class: 'rm-card-icon', 'aria-hidden': 'true' }, app.icon('alarm')),
        h('div', { class: 'rm-card-text' }, h('strong', null, `${due.length} reminders are due`), h('span', null, 'Open the list to go through them.')),
        close,
        h('div', { class: 'rm-card-buttons' }, h('button', { class: 'btn btn-primary', type: 'button', onclick: () => { closeCard(); showPanel(); } }, 'Open reminders')));
    }
    document.body.append(card);
  };
  const tag = (it) => `${it.message_id}@${it.remind_at}`;
  const announce = () => {
    const fresh = ordered().filter((it) => it.due && !seen.has(tag(it)));
    if (!fresh.length) return;
    for (const it of fresh) seen.add(tag(it));
    showCard(ordered().filter((it) => it.due));
  };

  /* ---- keeping up ---- */
  let wasEmpty = true;
  const redraw = (messageId) => {
    paintPanel();
    if (card && messageId && card.dataset.messageId === messageId && !items.get(messageId)?.due) closeCard();
    if (card && !card.dataset.messageId) { const due = ordered().filter((it) => it.due); if (due.length) showCard(due); else closeCard(); } // the "N are due" card follows the count
    if (wasEmpty !== (items.size === 0)) { wasEmpty = items.size === 0; try { app.rerender('header'); } catch { /* shell not ready */ } }
    if (!messageId || app.state.messages.some((m) => m.id === messageId)) { try { app.rerender('messages'); } catch { /* shell not ready */ } }
  };
  setInterval(() => { if (open && items.size) paintPanel(); }, 60000); // "in 5 min" goes stale

  app.on('ready', (d) => { items.clear(); for (const it of d?.reminders || []) items.set(it.message_id, it); redraw(); announce(); });
  app.on('logout', () => { items.clear(); seen.clear(); closePanel(); closeCard(); redraw(); });
  app.on('dispatch', (t, d) => {
    if (!d || !d.message_id) return;
    if (t === 'REMINDER_UPDATE' || t === 'REMINDER_DUE') {
      items.set(d.message_id, d);
      redraw(d.message_id);
      if (t === 'REMINDER_DUE') announce();
    } else if (t === 'REMINDER_DELETE') {
      items.delete(d.message_id);
      redraw(d.message_id);
      if (card?.dataset.messageId === d.message_id) closeCard();
    }
  });
  app.on('dispatch', (t, d) => { // a deleted message takes its reminders with it, with no event of their own
    if (t !== 'MESSAGE_DELETE' || !d?.id || !items.has(String(d.id))) return;
    items.delete(String(d.id));
    if (card?.dataset.messageId === String(d.id)) closeCard();
    redraw();
  });
  // A channel or space gone from view (deleted, left, removed from it) hides its reminders; the server's list says which.
  app.on('dispatch', (t, d) => {
    if ((t !== 'CHANNEL_DELETE' && t !== 'GUILD_DELETE') || !d?.id) return;
    if ([...items.values()].some((it) => it.channel_id === String(d.id) || !app.state.channels.has(it.channel_id) || app.state.channels.get(it.channel_id)?.guild_id === String(d.id))) reload();
  });
}
