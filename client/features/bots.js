// Bots (FEATURES.md 3.16.9): the Developer portal (user menu), slash commands in the composer, a "<name> used /<command>"
// line above bot replies, and a "Bot" tag after bot author names and in the member list.

const NAME = /^[A-Za-z0-9_.]{2,32}$/;

// "/ec" -> "ec" (the first word being typed after a leading slash); anything else -> null.
export const slashQuery = (text) => {
  const m = /^\/([a-z0-9_-]*)$/i.exec(String(text ?? ''));
  return m ? m[1].toLowerCase() : null;
};

// Commands whose name starts with the query first, then those that contain it; at most `limit`.
export function matchCommands(list, query, limit = 8) {
  const q = String(query ?? '').toLowerCase();
  const rank = (c) => (c.name.startsWith(q) ? 0 : c.name.includes(q) ? 1 : 2);
  return (Array.isArray(list) ? list : []).filter((c) => c && typeof c.name === 'string' && rank(c) < 2)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, limit);
}

// Dialog values -> the options object for an interaction. Empty optional values are left out; throws an Error with a sentence.
export function collectOptions(command, values) {
  const out = {};
  for (const o of command?.options || []) {
    const v = String(values?.[o.name] ?? '').trim();
    if (v === '') {
      if (o.required) throw new Error(`Enter a value for ${o.name}.`);
      continue;
    }
    if (v.length > 1000) throw new Error(`${o.name} can be at most 1000 characters.`);
    out[o.name] = v;
  }
  return out;
}

export function checkAppForm({ name, username }) {
  const n = String(name ?? '').trim();
  if (n.length < 1 || n.length > 32) return 'The name must be 1 to 32 characters.';
  if (!NAME.test(String(username ?? ''))) return 'The bot username must be 2 to 32 letters, digits, "_" or ".".';
  return null;
}

export function errorText(e) {
  if (!e) return 'Something went wrong.';
  if (e.error === 'username_taken') return 'That bot username is already taken.';
  if (e.error === 'invalid_username') return 'The bot username must be 2 to 32 letters, digits, "_" or ".".';
  if (e.error === 'invalid_name') return 'The name must be 1 to 32 characters.';
  if (e.error === 'invalid_options') return 'Those options do not fit the command.';
  if (e.status === 403) return 'You do not have permission to do that.';
  if (e.status === 404) return 'That no longer exists.';
  return e.message || 'Something went wrong.';
}

// Guilds where the caller may add a bot.
export const addableGuilds = (guilds, can) => [...guilds].filter((g) => can('manage_guild', g));

export const usedText = (name, command) => `${name} used /${command}`;

export function install(app) {
  app.loadStyle('features/bots.css');
  const { h } = app;
  const knownBots = new Set(); // user ids known to be bots (guild bot_ids, message authors, apps added here)
  const cache = new Map(); // guild id -> { at, list }
  const inflight = new Map(); // guild id -> promise
  let box = null; // suggestion list { el, items, index }
  let epoch = 0; // bumped on logout so late answers are dropped

  const input = app.composer?.input;
  const tray = app.composer?.tray;
  const guildOfChannel = () => {
    const c = app.state.channels.get(app.state.channelId);
    return c && c.guild_id ? c.guild_id : null;
  };
  const seed = () => { for (const g of app.state.guilds.values()) for (const id of g.bot_ids || []) knownBots.add(id); };
  const isBot = (id, g) => knownBots.has(id) || !!(g && Array.isArray(g.bot_ids) && g.bot_ids.includes(id));
  const fail = (e) => app.toast(errorText(e));

  // ---- commands of the current guild ----
  function load(gid, force = false) {
    const hit = cache.get(gid);
    if (!force && hit && Date.now() - hit.at < 20000) return Promise.resolve(hit.list);
    if (inflight.has(gid)) return inflight.get(gid);
    const mine = epoch;
    const p = app.request('GET', `/api/guilds/${encodeURIComponent(gid)}/commands`).then((list) => {
      if (mine !== epoch) return [];
      const ok = Array.isArray(list) ? list : [];
      for (const c of ok) if (c.bot) knownBots.add(c.bot.id);
      cache.set(gid, { at: Date.now(), list: ok });
      return ok;
    }, () => []).finally(() => inflight.delete(gid));
    inflight.set(gid, p);
    return p;
  }

  // ---- suggestions above the composer ----
  function closeBox() {
    if (!box) return;
    box.el.remove();
    box = null;
    for (const a of ['aria-expanded', 'aria-controls', 'aria-activedescendant', 'aria-autocomplete']) input.removeAttribute(a);
  }
  function paintBox() {
    if (!box) return;
    box.el.replaceChildren(...box.items.map((c, i) => h('div', {
      id: 'bots-opt-' + i, class: 'bots-opt' + (i === box.index ? ' active' : ''), role: 'option', 'aria-selected': i === box.index ? 'true' : 'false',
      onmousedown: (e) => { e.preventDefault(); pick(c); },
    }, h('span', { class: 'bots-opt-name' }, '/' + c.name), h('span', { class: 'bots-opt-by' }, c.bot ? c.bot.username : ''), h('span', { class: 'bots-opt-desc' }, c.description))));
    input.setAttribute('aria-activedescendant', 'bots-opt-' + box.index);
  }
  async function refresh() {
    const gid = guildOfChannel();
    const q = slashQuery(input.value);
    if (q === null || !gid) { closeBox(); return; }
    const mine = epoch;
    const list = await load(gid);
    if (mine !== epoch || slashQuery(input.value) !== q || guildOfChannel() !== gid) return;
    const items = matchCommands(list, q);
    if (!items.length) { closeBox(); return; }
    if (!box) {
      box = { el: h('div', { id: 'bots-suggest', class: 'bots-suggest', role: 'listbox', 'aria-label': 'Commands' }), items, index: 0 };
      tray.append(box.el);
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-controls', 'bots-suggest');
      input.setAttribute('aria-autocomplete', 'list');
    } else {
      box.items = items;
      box.index = Math.min(box.index, items.length - 1);
    }
    paintBox();
  }
  function onKey(e) {
    if (!box) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      box.index = (box.index + (e.key === 'ArrowDown' ? 1 : -1) + box.items.length) % box.items.length;
      paintBox();
    } else if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.isComposing) {
      e.preventDefault(); e.stopPropagation();
      pick(box.items[box.index]);
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      closeBox();
    }
  }

  // ---- using a command ----
  const invoke = (channelId, command, options) => app.request('POST', `/api/channels/${encodeURIComponent(channelId)}/interactions`, { command_id: command.id, options });
  async function pick(command) {
    const channelId = app.state.channelId;
    closeBox();
    if (!command || !channelId) return;
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const by = command.bot ? command.bot.username : 'the bot';
    if (!(command.options || []).length) {
      try { await invoke(channelId, command, {}); } catch (e) { fail(e); }
      input.focus();
      return;
    }
    await app.dialog({
      title: '/' + command.name, text: `${command.description} (${by})`, submitLabel: 'Send',
      fields: command.options.map((o) => ({ name: o.name, label: `${o.name}${o.required ? '' : ' (optional)'}: ${o.description}`, maxlength: 1000 })),
      onSubmit: async (values) => {
        const options = collectOptions(command, values);
        try { await invoke(channelId, command, options); } catch (e) { throw new Error(errorText(e)); }
      },
    });
    input.focus();
  }

  if (input && tray) {
    input.addEventListener('keydown', onKey, true);
    input.addEventListener('input', () => { refresh(); });
    input.addEventListener('blur', () => { setTimeout(() => { if (document.activeElement !== input) closeBox(); }, 150); });
  }

  // ---- Developer portal ----
  async function showToken(title, token) {
    await app.dialog({
      title, text: 'Copy this token now. It is shown only once; resetting it makes a new one.', submitLabel: 'Copy', cancelLabel: 'Close',
      fields: [{ name: 'token', label: 'Bot token', value: token, readonly: true }],
      onSubmit: async () => {
        try { await navigator.clipboard.writeText(token); } catch { throw new Error('Copying failed. Select the token and copy it by hand.'); }
      },
    });
  }

  async function createApplication() {
    let made = null;
    await app.dialog({
      title: 'Create an application', text: 'Each application gets a bot user. The bot username is how it appears in chat.', submitLabel: 'Create',
      fields: [{ name: 'name', label: 'Application name', maxlength: 32, placeholder: 'Echo' }, { name: 'username', label: 'Bot username', maxlength: 32, placeholder: 'echobot' }],
      onSubmit: async (v) => {
        const bad = checkAppForm(v);
        if (bad) throw new Error(bad);
        try { made = await app.request('POST', '/api/applications', { name: v.name, username: v.username }); } catch (e) { throw new Error(errorText(e)); }
      },
    });
    if (made) {
      knownBots.add(made.bot.id);
      await showToken('Application created', made.token);
    }
    return !!made;
  }

  function openPortal() {
    let list = []; let note = ''; let host = null; let busy = false;
    const guarded = async (fn) => {
      if (busy) return;
      busy = true; note = '';
      try { await fn(); } catch (e) { note = errorText(e); paint(); } finally { busy = false; }
    };
    const reload = async () => { const r = await app.request('GET', '/api/applications'); list = Array.isArray(r) ? r : []; paint(); };
    const addTo = (a, btn) => {
      const guilds = addableGuilds(app.state.guilds.values(), app.can);
      if (!guilds.length) { app.toast('You need the Manage space permission in a space to add a bot.'); return; }
      app.menu(btn, guilds.map((g) => ({
        label: g.name,
        run: () => guarded(async () => {
          await app.request('POST', `/api/guilds/${encodeURIComponent(g.id)}/bots`, { application_id: a.id });
          knownBots.add(a.bot.id); cache.delete(g.id);
          app.toast(`${a.name} was added to ${g.name}.`);
        }),
      })));
    };
    const reset = (a) => guarded(async () => {
      if (!(await app.confirm({ title: 'Reset token?', text: `The current token of ${a.name} stops working and the bot is disconnected.`, confirmLabel: 'Reset', danger: true }))) return;
      const r = await app.request('POST', `/api/applications/${encodeURIComponent(a.id)}/reset-token`);
      await showToken('New token', r.token);
    });
    const remove = (a) => guarded(async () => {
      if (!(await app.confirm({ title: 'Delete application?', text: `${a.name} leaves every space and its commands are removed. This cannot be undone.`, confirmLabel: 'Delete', danger: true }))) return;
      await app.request('DELETE', `/api/applications/${encodeURIComponent(a.id)}`);
      cache.clear();
      await reload();
    });
    const initials = (name) => String(name).trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
    const row = (a) => h('li', { class: 'bots-app' },
      h('span', { class: 'bots-app-av', 'aria-hidden': 'true' }, initials(a.name)),
      h('div', { class: 'bots-app-id' },
        h('span', { class: 'bots-app-name' }, a.name, h('span', { class: 'bots-tag' }, 'Bot')),
        h('span', { class: 'bots-app-user' }, '@' + a.bot.username)),
      h('div', { class: 'bots-app-actions' },
        h('button', { class: 'btn', type: 'button', 'aria-label': `Add ${a.name} to a space`, 'aria-haspopup': 'menu', onclick: (e) => addTo(a, e.currentTarget) }, app.icon('plus'), 'Add to space'),
        h('button', { class: 'btn btn-quiet', type: 'button', 'aria-label': `Reset the token of ${a.name}`, onclick: () => reset(a) }, 'Reset token'),
        h('button', { class: 'icon-btn danger', type: 'button', title: 'Delete', 'aria-label': `Delete ${a.name}`, onclick: () => remove(a) }, app.icon('trash'))));
    const create = (cls, label) => h('button', { class: 'btn ' + cls, type: 'button', onclick: () => guarded(async () => { if (await createApplication()) await reload(); }) }, app.icon('plus'), label);
    // With nothing made yet, the portal shows what an application is for: a command typed in a channel and the bot's reply.
    const empty = () => h('div', { class: 'bots-empty' },
      h('div', { class: 'bots-demo', 'aria-hidden': 'true' },
        h('p', null, h('time', null, '21:04'), h('b', null, 'you'), h('span', null, h('span', { class: 'bots-slash' }, '/roll'), ' 2d6')),
        h('p', null, h('time', null, '21:04'), h('b', null, 'dicebot'), h('span', null, 'rolled 4 and 5: ', h('span', { class: 'hl' }, '9')))),
      h('ol', { class: 'bots-howto' },
        h('li', null, 'Create an application. It comes with its own bot user and a secret token.'),
        h('li', null, 'Run your bot program with the token. It answers the slash commands it registers.'),
        h('li', null, 'Add the bot to any space you manage.')),
      create('btn-primary', 'Create application'));
    function paint() {
      if (!host) return;
      host.replaceChildren(
        note && h('p', { class: 'form-error', role: 'alert' }, note),
        list.length
          ? h('div', { class: 'bots-portal' },
            h('div', { class: 'bots-bar' }, h('h3', { class: 'dlg-section' }, list.length === 1 ? '1 application' : `${list.length} applications`), create('btn-quiet', 'New')),
            h('ul', { class: 'bots-apps', 'aria-label': 'Your applications' }, list.map(row)))
          : empty());
    }
    return app.dialog({
      title: 'Developer portal', text: 'Applications are bots that answer slash commands in your spaces.', submitLabel: false, cancelLabel: 'Close',
      content: (el, dlg) => {
        dlg.classList.add('bots-dlg');
        host = el;
        paint();
        reload().catch((e) => { note = errorText(e); paint(); });
      },
    }).then(() => { host = null; });
  }
  app.addUserMenuItem({ id: 'bots-portal', label: 'Developer portal', run: () => openPortal() });

  // ---- decorations ----
  app.addMessageDecorator((m, { row, before }) => {
    if (m.author && m.author.bot && !m.author.webhook) knownBots.add(m.author.id);
    if (m.interaction) {
      before.append(h('div', { class: 'bots-used' }, `${app.displayName(m.interaction.user, {})} used `, h('code', null, '/' + m.interaction.command_name)));
    }
    if (m.author && m.author.bot && !m.author.webhook && !row.classList.contains('cont')) {
      // The group header is built before the rows are attached, so look for it once the render has finished.
      queueMicrotask(() => {
        const head = row.closest ? row.closest('.group')?.querySelector('.msg-head') : null;
        const author = head?.querySelector('.msg-author');
        if (!author || head.querySelector('.bots-tag')) return;
        author.after(h('span', { class: 'bots-tag' }, 'Bot'));
      });
    }
  });
  app.addMemberDecorator((m, li, g) => {
    if (!isBot(m.user.id, g)) return;
    li.querySelector('.member-name')?.after(h('span', { class: 'bots-tag' }, 'Bot'));
  });

  // ---- lifecycle ----
  app.on('ready', () => { seed(); });
  app.on('channel-selected', () => {
    closeBox();
    const gid = guildOfChannel();
    if (gid) { seed(); load(gid); }
  });
  app.on('dispatch', (t, d) => {
    if (!d) return;
    if ((t === 'GUILD_MEMBER_ADD' || t === 'GUILD_MEMBER_REMOVE') && d.guild_id) {
      cache.delete(d.guild_id);
      if (t === 'GUILD_MEMBER_ADD' && d.guild_id === guildOfChannel()) load(d.guild_id, true).then(() => app.rerender('members'));
    } else if (t === 'GUILD_CREATE' && Array.isArray(d.bot_ids)) {
      for (const id of d.bot_ids) knownBots.add(id);
    }
  });
  app.on('logout', () => {
    epoch++; closeBox(); cache.clear(); inflight.clear(); knownBots.clear();
    for (const el of document.querySelectorAll('dialog.dlg')) el.close();
  });
}
