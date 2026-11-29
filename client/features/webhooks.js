// Webhooks client (FEATURES.md 3.16.8): the "Integrations…" channel menu item, a panel to list, create, rename, move and delete
// webhooks, and an "App" tag after the author name of webhook messages.
import { API_BASE } from '../server.js';

// ---- pure logic (tested in Node) ----

export const NAME_MAX = 80;

/** Channels a webhook can post into: text and announcement. */
export const postable = (channel) => !!channel && (channel.type === 'text' || channel.type === 'announcement');

/** The full URL to paste into another service. */
export const fullUrl = (origin, hook) => `${String(origin).replace(/\/+$/, '')}${hook && hook.url ? hook.url : ''}`;

/** Select options for moving a webhook: the guild's other postable channels, in position order. */
export function moveOptions(channels, hook) {
  return [...channels].filter((c) => c && c.guild_id === hook.guild_id && c.id !== hook.channel_id && postable(c))
    .sort((a, b) => (a.position - b.position) || String(a.name).localeCompare(String(b.name)))
    .map((c) => ({ value: c.id, label: '#' + c.name }));
}

/** Whether a message gets an "App" tag: a webhook message that heads its group (continuation rows have no header). */
export const wantsTag = (message, row) => !!(message && message.webhook && message.author && message.author.webhook
  && !(row && row.classList && row.classList.contains('cont')));

/** Applies a create/patch/delete result to a list (sorted by id as the server does). */
export function applyHook(list, hook, removed = false) {
  const rest = list.filter((x) => x.id !== hook.id);
  if (removed) return rest;
  return [...rest, hook].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
}

// ---- install ----

export function install(app) {
  const { h } = app;
  app.loadStyle('features/webhooks.css');

  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Something went wrong.'); };
  const can = (guild) => !!guild && !!app.can('manage_webhooks', guild, app.state.me?.id);
  const base = (cid) => `/api/channels/${encodeURIComponent(cid)}/webhooks`;
  const one = (id) => `/api/webhooks/${encodeURIComponent(id)}`;

  let open = null; // { handle, channel, guild, body, hooks, secret, seq }
  const closeOwn = () => { const o = open; open = null; if (o) o.handle.close(); };
  const mine = (rec) => open === rec;

  // ---- the "App" tag ----
  app.addMessageDecorator((m, { row }) => {
    if (!wantsTag(m, row)) return;
    // The group header is built before the rows are attached to the group, so look for it once the render has finished.
    queueMicrotask(() => {
      const head = row.closest ? row.closest('.group')?.querySelector('.msg-head') : null;
      const author = head?.querySelector('.msg-author');
      if (!author || head.querySelector('.hook-tag')) return;
      author.after(h('span', { class: 'hook-tag' }, 'App'));
    });
  });

  // ---- channel menu ----
  app.addChannelMenuItem({
    id: 'integrations', label: 'Integrations…',
    when: (c, g) => !!g && postable(c) && can(g),
    run: (c, g) => openPanel(c, g),
  });

  function openPanel(channel, guild) {
    closeOwn();
    const rec = { handle: null, channel, guild, body: null, hooks: [], secret: null, seq: 0 };
    open = rec; // set first: opening replaces any earlier panel, whose onClose must not clear this record
    rec.handle = app.openPanel({
      title: 'Integrations · #' + channel.name,
      render: (body) => {
        rec.body = body;
        body.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); closeOwn(); } });
        body.replaceChildren(app.waiting('loading webhooks'));
        return load(rec);
      },
      onClose: () => { if (open === rec) open = null; },
    });
  }

  async function load(rec) {
    const seq = ++rec.seq;
    let list;
    try { list = await app.request('GET', base(rec.channel.id)); } catch (e) {
      if (mine(rec) && seq === rec.seq) rec.body.replaceChildren(h('p', { class: 'panel-error' }, (e && e.message) || 'Could not load webhooks.'));
      return;
    }
    if (!mine(rec) || seq !== rec.seq) return;
    rec.hooks = Array.isArray(list) ? list : [];
    draw(rec);
  }

  function secretBox(rec) {
    const s = rec.secret;
    const input = h('input', { class: 'hook-url', type: 'text', readonly: true, 'aria-label': 'Webhook URL' });
    input.value = s.url;
    return h('div', { class: 'hook-secret', role: 'status' },
      h('div', { class: 'hook-secret-head' }, h('span', { class: 'st-unsaved' }, 'shown once'), h('span', { class: 'hook-secret-name' }, `“${s.name}” is ready`)),
      h('p', { class: 'hook-secret-note' }, 'Copy its URL now. Anyone who has it can post in this channel, and it is not shown again.'),
      h('div', { class: 'hook-secret-row' }, input,
        h('button', {
          class: 'st-word', type: 'button', 'aria-label': 'Copy the webhook URL',
          onclick: async (e) => {
            const btn = e.currentTarget;
            try { await navigator.clipboard.writeText(s.url); app.toast('Webhook URL copied.'); } catch { input.focus(); input.select(); app.toast('Could not copy. Select the URL and copy it yourself.'); }
            if (btn.isConnected && document.activeElement !== input) btn.focus();
          },
        }, 'copy')),
      h('button', { class: 'st-word hook-dismiss', type: 'button', onclick: () => { rec.secret = null; draw(rec); } }, 'I have copied it'));
  }

  function draw(rec) {
    if (!mine(rec)) return;
    const keep = rec.body.contains(document.activeElement) ? document.activeElement.getAttribute('data-keep') : null;
    const list = rec.hooks.length
      ? h('ul', { class: 'st-list hook-list' }, rec.hooks.map((x) => row(rec, x)))
      : h('p', { class: 'hook-empty' }, 'No webhooks in this channel yet.');
    rec.body.replaceChildren(
      h('p', { class: 'hook-intro' }, 'A webhook lets another service post into this channel with a private URL.'),
      rec.secret && secretBox(rec), createForm(rec),
      h('div', { class: 'st-sub hook-sub' }, rec.hooks.length === 1 ? '1 webhook' : rec.hooks.length + ' webhooks'), list);
    if (keep) rec.body.querySelector(`[data-keep="${keep}"]`)?.focus();
  }

  function createForm(rec) {
    const input = h('input', { id: 'hook-new-name', class: 'st-input', type: 'text', maxlength: NAME_MAX, autocomplete: 'off', placeholder: 'Deploy notices', 'data-keep': 'new' });
    const err = h('p', { class: 'form-error', role: 'alert' });
    const go = h('button', { class: 'btn btn-primary hook-go', type: 'submit', 'aria-label': 'Create webhook' }, 'Create');
    return h('form', {
      class: 'hook-create',
      onsubmit: async (e) => {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) { err.textContent = 'Give the webhook a name.'; input.focus(); return; }
        go.disabled = true; err.textContent = '';
        try {
          const made = await app.request('POST', base(rec.channel.id), { name });
          if (!mine(rec) || !made) return;
          const { url, token: _token, ...hook } = made;
          rec.hooks = applyHook(rec.hooks, hook);
          rec.secret = { name: hook.name, url: fullUrl(API_BASE || location.origin, { url }) };
          draw(rec);
          rec.body.querySelector('.hook-url')?.focus();
        } catch (ex) { err.textContent = (ex && ex.message) || 'Could not create the webhook.'; go.disabled = false; }
      },
    }, h('label', { class: 'hook-field', for: 'hook-new-name' }, h('span', { class: 'st-label' }, 'new webhook'), h('span', { class: 'hook-make' }, input, go)), err);
  }

  function row(rec, x) {
    const where = app.state.channels.get(x.channel_id);
    const act = async (fn) => { try { await fn(); } catch (e) { fail(e); } };
    const patch = async (body) => {
      const updated = await app.request('PATCH', one(x.id), body);
      if (!mine(rec) || !updated) return;
      // A moved webhook leaves this channel's list.
      rec.hooks = applyHook(rec.hooks, updated, updated.channel_id !== rec.channel.id);
      draw(rec);
    };
    return h('li', { class: 'st-row hook-row' },
      h('span', { class: 'st-tile hook-tile', 'aria-hidden': 'true' }, app.icon('plug')),
      h('div', { class: 'st-row-main hook-who' },
        h('span', { class: 'st-row-title' }, x.name),
        h('span', { class: 'st-row-meta hook-meta' }, [`by ${x.creator?.username || 'someone'}`, x.created_at && new Date(x.created_at).toLocaleDateString(), where && where.id !== rec.channel.id && '#' + where.name].filter(Boolean).join(' · '))),
      h('div', { class: 'st-row-acts hook-buttons' },
        h('button', {
          class: 'st-word', type: 'button', 'aria-label': `Rename ${x.name}`,
          onclick: (e) => act(async () => {
            const btn = e.currentTarget;
            await app.dialog({
              kicker: 'webhook · #' + rec.channel.name, tile: 'plug', title: 'Rename webhook', fields: [{ name: 'name', label: 'Name', value: x.name, maxlength: NAME_MAX }], submitLabel: 'Save',
              onSubmit: async (v) => { if (!v.name) throw new Error('Give the webhook a name.'); await patch({ name: v.name }); },
            });
            if (btn.isConnected) btn.focus();
          }),
        }, 'rename'),
        h('button', {
          class: 'st-word', type: 'button', 'aria-label': `Move ${x.name} to another channel`,
          onclick: (e) => act(async () => {
            const options = moveOptions([...app.state.channels.values()], x);
            if (!options.length) { app.toast('There is no other text channel to move it to.'); return; }
            const btn = e.currentTarget;
            await app.dialog({
              kicker: 'webhook · ' + x.name, tile: 'plug', title: 'Move webhook', text: `Choose where “${x.name}” posts. Its URL stays the same.`,
              fields: [{ name: 'channel_id', label: 'Channel', type: 'select', options }], submitLabel: 'Move',
              onSubmit: (v) => patch({ channel_id: v.channel_id }),
            });
            if (btn.isConnected) btn.focus();
          }),
        }, 'move'),
        h('button', {
          class: 'st-word danger', type: 'button', 'aria-label': `Delete ${x.name}`,
          onclick: (e) => act(async () => {
            const btn = e.currentTarget;
            const yes = await app.confirm({ title: 'Delete webhook', text: `Delete “${x.name}”? Anything using its URL will stop working. Its old messages stay.`, confirmLabel: 'Delete', danger: true });
            if (!yes) { if (btn.isConnected) btn.focus(); return; }
            await app.request('DELETE', one(x.id));
            if (!mine(rec)) return;
            rec.hooks = applyHook(rec.hooks, x, true);
            draw(rec);
            rec.body.querySelector('[data-keep="new"]')?.focus();
          }),
        }, 'delete')));
  }

  app.on('logout', closeOwn);
  app.on('channel-selected', closeOwn);
  // A deleted channel closes its panel; other admins' changes show on the next open.
  app.on('dispatch', (t, d) => { if (open && t === 'CHANNEL_DELETE' && d && d.id === open.channel.id) closeOwn(); });
}
