// Scheduled messages (FEATURES.md 3.19): write now, send later. A composer button opens the schedule dialog; a chip over
// the composer counts what is waiting for the open channel, and a header button opens the list of all of them, where each
// can be edited, sent now or deleted. Only the author ever sees any of this.
import { toLocalInput, fromLocalInput } from './events.js';

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** A short "when" for a send time: "in 5 min", "today at 18:30", "tomorrow at 09:00", or a date. */
export function whenText(iso, now = Date.now()) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const ms = at.getTime() - now;
  if (ms < 60000) return 'any moment now';
  if (ms < 3600000) return `in ${Math.round(ms / 60000)} min`;
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const today = new Date(now);
  if (dayKey(at) === dayKey(today)) return `today at ${time}`;
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (dayKey(at) === dayKey(tomorrow)) return `tomorrow at ${time}`;
  return `${at.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} at ${time}`;
}

/** The default send time: an hour from now, on the next five minutes. */
export function defaultSendAt(now = Date.now()) {
  const step = 5 * 60000;
  return new Date(Math.ceil((now + 3600000) / step) * step).toISOString();
}

export function install(app) {
  app.loadStyle('features/scheduled.css');
  const { h } = app;
  app.addIcon('clock', 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7v5l3 2');

  const items = new Map(); // id -> scheduled message
  const enc = encodeURIComponent;
  const fail = (what) => (e) => { if (!e || !e.toasted) app.toast((e && e.message) || what); };
  const problem = (message) => Object.assign(new Error(message), { status: 400, error: 'client' }); // worded in the dialog
  const sorted = () => [...items.values()].sort((a, b) => (a.send_at < b.send_at ? -1 : a.send_at > b.send_at ? 1 : 0));

  /* ---- the dialog ---- */
  // Resolves once saved; null when cancelled.
  function edit({ channelId, existing, content = '' }) {
    const isNew = !existing;
    return app.dialog({
      title: isNew ? 'Schedule message' : 'Edit scheduled message',
      fields: [
        { name: 'content', label: 'Message', type: 'textarea', value: existing ? existing.content : content, maxlength: app.composer.input.maxLength > 0 ? app.composer.input.maxLength : 2000, rows: 4 },
        {
          name: 'when', label: 'Send at', type: 'datetime-local', required: true,
          value: toLocalInput(existing && !existing.failed ? existing.send_at : defaultSendAt()), min: toLocalInput(new Date(Date.now() + 60000).toISOString()),
          hint: 'Up to 30 days ahead. Until then only you can see it.',
        },
      ],
      submit: isNew ? 'Schedule' : 'Save',
      onSubmit: async ({ content: text, when }) => {
        if (!text) throw problem('Write the message first.');
        const sendAt = fromLocalInput(when);
        if (!sendAt) throw problem('Pick a day and a time.');
        if (isNew) await app.request('POST', `/api/channels/${enc(channelId)}/scheduled`, { content: text, send_at: sendAt });
        else await app.request('PATCH', `/api/users/@me/scheduled/${enc(existing.id)}`, { content: text, send_at: sendAt });
      },
    });
  }

  app.addComposerAction({
    id: 'schedule', icon: 'clock', label: 'Schedule message',
    run: async () => {
      const channelId = app.state.channelId;
      if (!channelId) return;
      const input = app.composer.input;
      const saved = await edit({ channelId, content: input.value.trim() });
      if (!saved) return;
      if (input.value.trim() === saved.content) { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); }
      app.toast(`Scheduled for ${whenText(fromLocalInput(saved.when))}.`);
    },
  });

  /* ---- the list ---- */
  let open = null; // { handle, body }
  const where = (it) => {
    const channel = app.state.channels.get(it.channel_id);
    if (!channel) return 'a channel';
    const guild = channel.guild_id ? app.state.guilds.get(channel.guild_id) : null;
    let label = channel.name || 'a channel';
    try { label = app.channelTitle(channel); } catch { /* keep the name */ }
    return guild ? `${guild.name} · ${label}` : label;
  };
  const act = (btn, run, what) => { btn.disabled = true; Promise.resolve(run()).catch(fail(what)).finally(() => { btn.disabled = false; }); };

  const entry = (it) => h('li', { class: 'sch-item' + (it.failed ? ' failed' : ''), 'data-scheduled-id': it.id },
    h('div', { class: 'sch-where' }, where(it)),
    h('div', { class: 'sch-when' }, it.failed ? 'Not sent' : h('time', { datetime: it.send_at, title: new Date(it.send_at).toLocaleString() }, whenText(it.send_at))),
    h('div', { class: 'sch-text' }, it.content),
    it.failed && h('p', { class: 'sch-failed', role: 'note' }, it.failed),
    h('div', { class: 'sch-buttons' },
      h('button', { class: 'btn', type: 'button', onclick: () => edit({ existing: it }) }, it.failed ? 'Reschedule' : 'Edit'),
      h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, () => app.request('POST', `/api/users/@me/scheduled/${enc(it.id)}/send`), 'Could not send it.') }, 'Send now'),
      h('button', { class: 'btn btn-danger', type: 'button', onclick: (e) => act(e.currentTarget, () => app.request('DELETE', `/api/users/@me/scheduled/${enc(it.id)}`), 'Could not delete it.') }, 'Delete')));

  const paintPanel = () => {
    if (!open) return;
    const list = sorted();
    open.body.replaceChildren(list.length
      ? h('ul', { class: 'sch-list' }, list.map(entry))
      : h('p', { class: 'sch-empty' }, 'Nothing scheduled. Use the clock by the message box to send something later.'));
  };
  const show = () => {
    if (open) return;
    const rec = { handle: null, body: null };
    open = rec;
    rec.handle = app.openPanel({
      title: 'Scheduled messages',
      render: (container) => { rec.body = container; paintPanel(); },
      onClose: () => { if (open === rec) open = null; },
    });
  };
  const toggle = () => { if (open) open.handle.close(); else show(); };

  app.addHeaderAction({ id: 'scheduled', icon: 'clock', label: 'Scheduled messages', when: () => items.size > 0, run: toggle });

  /* ---- the chip over the composer ---- */
  const chip = h('button', { class: 'sch-chip', type: 'button', hidden: true, onclick: toggle });
  app.composer.tray.append(chip);
  const paintChip = () => {
    const here = sorted().filter((it) => it.channel_id === app.state.channelId);
    chip.hidden = here.length === 0;
    if (!here.length) return;
    const failed = here.filter((it) => it.failed).length;
    const next = here.find((it) => !it.failed);
    chip.classList.toggle('failed', failed > 0);
    chip.replaceChildren(app.icon('clock'), h('span', null,
      failed ? `${failed} scheduled message${failed > 1 ? 's' : ''} not sent` : `${here.length} scheduled here`,
      next && !failed ? ` · next ${whenText(next.send_at)}` : ''));
  };

  let wasEmpty = true;
  const paint = () => {
    paintChip(); paintPanel();
    if (wasEmpty !== (items.size === 0)) { wasEmpty = items.size === 0; try { app.rerender('header'); } catch { /* shell not ready */ } }
  };
  // "in 5 min" goes stale; a minute's tick keeps it honest
  setInterval(() => { if (items.size) { paintChip(); paintPanel(); } }, 60000);

  app.on('ready', (d) => { items.clear(); for (const it of d?.scheduled_messages || []) items.set(it.id, it); paint(); });
  app.on('logout', () => { items.clear(); if (open) open.handle.close(); paint(); });
  app.on('channel-selected', paintChip);
  app.on('guild-selected', paintChip);
  app.on('dispatch', (t, d) => {
    if (!d || !d.id) return;
    // A deleted channel or space takes its scheduled messages with it, with no event for each; leaving keeps them.
    // Either way the server's list is the truth, so ask for it again.
    if ((t === 'CHANNEL_DELETE' || t === 'GUILD_DELETE') && [...items.values()].some((it) => it.channel_id === d.id || app.state.channels.get(it.channel_id)?.guild_id === d.id || !app.state.channels.has(it.channel_id))) {
      app.request('GET', '/api/users/@me/scheduled').then((list) => { items.clear(); for (const it of list) items.set(it.id, it); paint(); }, () => {});
      return;
    }
    if (t === 'SCHEDULED_MESSAGE_CREATE' || t === 'SCHEDULED_MESSAGE_UPDATE') {
      const before = items.get(d.id);
      items.set(d.id, d);
      if (d.failed && !before?.failed) app.toast(`A scheduled message was not sent: ${d.failed}`);
      paint();
    } else if (t === 'SCHEDULED_MESSAGE_DELETE') {
      items.delete(d.id);
      paint();
    }
  });
}
