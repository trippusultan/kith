// Welcome screen and join messages client (FEATURES.md 3.16.12): greeting dialog, system row and the editor.

export const LIMITS = { description: 140, entries: 5, entryDescription: 50 };
const SCREEN_TYPES = ['text', 'announcement', 'forum'];
const SYSTEM_TYPES = ['text', 'announcement'];

/** Five friendly phrasings; `{name}` is replaced by the member's name. */
export const PHRASES = [
  '{name} just arrived. Say hello.',
  'A warm welcome to {name}.',
  '{name} has joined the conversation.',
  'Look who turned up: {name}.',
  '{name} pulled up a chair.',
];

/** Phrase picked by message id (a decimal string, so no float rounding) as [before, name, after] parts. */
export function joinPhrase(id, name) {
  let i = 0;
  try { i = Number(BigInt(String(id)) % BigInt(PHRASES.length)); } catch { i = 0; }
  const [a, b = ''] = PHRASES[i].split('{name}');
  return { before: a, name: String(name ?? ''), after: b };
}

/** The welcome screen a guild object (READY entry, GUILD_CREATE or GUILD_WELCOME_UPDATE) carries, always well-formed. */
export function screenOf(g) {
  const s = g && typeof g.welcome_screen === 'object' && g.welcome_screen ? g.welcome_screen : {};
  const channels = Array.isArray(s.channels) ? s.channels.filter((e) => e && typeof e.channel_id === 'string' && typeof e.description === 'string') : [];
  return {
    enabled: s.enabled === true,
    description: typeof s.description === 'string' ? s.description : '',
    channels: channels.map((e) => ({ channel_id: e.channel_id, description: e.description, emoji: typeof e.emoji === 'string' && e.emoji ? e.emoji : null })),
  };
}

/** True when a GUILD_CREATE `d` should open the greeting: a guild new to this client, screen on, and you are not its owner. */
export function shouldGreet(d, meId, known) {
  const g = d && d.guild;
  if (!g || g.id === undefined || known.has(g.id) || g.owner_id === meId) return false;
  return screenOf(d).enabled;
}

/** Channels of a guild that can be picked, in channel-list order. */
export function choices(channels, guildId, types) {
  return [...channels].filter((c) => c && c.guild_id === guildId && types.includes(c.type)).sort((a, b) => (a.position - b.position) || String(a.name).localeCompare(String(b.name)));
}
export const screenChoices = (channels, guildId) => choices(channels, guildId, SCREEN_TYPES);
export const systemChoices = (channels, guildId) => choices(channels, guildId, SYSTEM_TYPES);

/** Field errors of an editor draft ({ description, channels: [{ channel_id, description, emoji }] }). */
export function validateDraft(d) {
  const e = {};
  if (String(d.description ?? '').trim().length > LIMITS.description) e.description = `Use at most ${LIMITS.description} characters.`;
  const seen = new Set();
  (d.channels || []).forEach((c, i) => {
    const len = String(c.description ?? '').trim().length;
    if (!c.channel_id) e['channel' + i] = 'Choose a channel.';
    else if (seen.has(c.channel_id)) e['channel' + i] = 'This channel is already listed.';
    else if (len < 1 || len > LIMITS.entryDescription) e['channel' + i] = `Describe it in 1 to ${LIMITS.entryDescription} characters.`;
    seen.add(c.channel_id);
  });
  if ((d.channels || []).length > LIMITS.entries) e.channels = `Add at most ${LIMITS.entries} channels.`;
  return e;
}

/** The PUT body for a draft. */
export function toBody(d) {
  return { welcome_screen: {
    enabled: !!d.enabled,
    description: String(d.description ?? '').trim(),
    channels: (d.channels || []).map((c) => ({ channel_id: c.channel_id, description: String(c.description).trim(), emoji: String(c.emoji ?? '').trim() || null })),
  } };
}

export function install(app) {
  const { h } = app;
  app.loadStyle('features/welcome.css');
  let uid = 0;
  let greeting = null; // { dlg, finish }
  let editor = null;
  const known = new Set();

  const me = () => app.state.me;
  const guildOf = (id) => app.state.guilds.get(id) || null;
  const canManage = (g) => !!g && !!me() && app.can('manage_guild', g, me().id);
  const allChannels = () => [...app.state.channels.values()];
  const nameOf = (c) => (c ? c.name : '');
  const syncKnown = () => { known.clear(); for (const id of app.state.guilds.keys()) known.add(id); };

  function modal(dlg, { opener, onClose }) {
    let ended = false;
    const finish = (restore = true) => {
      if (ended) return;
      ended = true;
      if (dlg.open) dlg.close();
      dlg.remove();
      onClose?.();
      if (restore && opener && opener.isConnected) opener.focus();
    };
    dlg.addEventListener('close', () => finish(true));
    document.body.append(dlg);
    dlg.showModal();
    return finish;
  }

  /* ---------- greeting for a new member ---------- */

  function greet(d) {
    greeting?.finish(false);
    const g = d.guild;
    const screen = screenOf(d);
    const id = 'wl' + (++uid);
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const rows = screen.channels.map((e) => ({ e, c: app.state.channels.get(e.channel_id) })).filter((r) => r.c);
    const list = h('ul', { class: 'wl-list' }, rows.map(({ e, c }) => h('li', null,
      h('button', { class: 'wl-ch', type: 'button', onclick: () => { greeting?.finish(false); app.selectChannel(c.id); } },
        h('span', { class: 'wl-ch-emoji', 'aria-hidden': 'true' }, e.emoji || '#'),
        h('span', { class: 'wl-ch-body' }, h('span', { class: 'wl-ch-name' }, '#' + nameOf(c)), h('span', { class: 'wl-ch-desc' }, e.description))))));
    const close = h('button', { class: 'btn', type: 'button', onclick: () => greeting?.finish(true) }, 'Got it');
    const dlg = h('dialog', { class: 'dlg wl-dlg', 'aria-labelledby': id + '-title' },
      h('h2', { id: id + '-title' }, `Welcome to ${g.name}`),
      screen.description && h('p', { class: 'dlg-text wl-desc' }, screen.description),
      rows.length ? h('p', { class: 'wl-lead' }, 'A few places to start') : null,
      rows.length ? list : null,
      h('div', { class: 'dlg-actions' }, close));
    const finish = modal(dlg, { opener, onClose: () => { if (greeting && greeting.dlg === dlg) greeting = null; } });
    greeting = { dlg, finish };
    (dlg.querySelector('.wl-ch') || close).focus();
  }

  /* ---------- system row ---------- */

  app.addMessageDecorator((m, { row, text }, ctx) => {
    if (!m.system || m.system.type !== 'member_join') return;
    row.classList.add('wl-system');
    const p = joinPhrase(m.id, app.displayName(m.system.user, ctx));
    text.replaceChildren(h('span', { class: 'wl-sys' }, h('span', { class: 'wl-sys-mark', 'aria-hidden': 'true' }, '+'), p.before, h('strong', null, p.name), p.after));
  });

  /* ---------- editor ---------- */

  function openEditor(g, opener) {
    editor?.finish(false);
    const gid = g.id;
    const id = 'we' + (++uid);
    const base = `/api/guilds/${encodeURIComponent(gid)}`;
    const draft = { enabled: false, description: '', channels: [], system_channel_id: '', join_messages: true };
    let saving = false; let closed = false;

    const errs = {};
    const errEl = (key) => (errs[key] ||= h('p', { class: 'wl-err', role: 'alert', hidden: true }));
    const showErr = (key, msg) => { const e = errEl(key); e.textContent = msg || ''; e.hidden = !msg; };
    const formErr = h('p', { class: 'form-error', role: 'alert' });

    const enabled = h('input', { type: 'checkbox', role: 'switch', id: id + '-enabled' });
    enabled.addEventListener('change', () => { draft.enabled = enabled.checked; });
    const desc = h('textarea', { id: id + '-desc', maxlength: LIMITS.description, rows: 3 });
    desc.addEventListener('input', () => { draft.description = desc.value; showErr('description', ''); });
    const system = h('select', { id: id + '-system' });
    system.addEventListener('change', () => { draft.system_channel_id = system.value; });
    const join = h('input', { type: 'checkbox', role: 'switch', id: id + '-join' });
    join.addEventListener('change', () => { draft.join_messages = join.checked; });

    const rowsBox = h('div', { class: 'wl-rows' });
    const addBtn = h('button', { class: 'btn wl-small', type: 'button', onclick: () => { addRow(); } }, 'Add channel');
    const options = () => screenChoices(allChannels(), gid);
    const renderRows = () => {
      rowsBox.replaceChildren(...draft.channels.map((c, i) => {
        const sel = h('select', { 'aria-label': `Channel ${i + 1}` }, h('option', { value: '' }, 'Choose a channel…'),
          ...options().map((o) => h('option', { value: o.id }, '#' + o.name)));
        sel.value = c.channel_id;
        sel.addEventListener('change', () => { c.channel_id = sel.value; showErr('channel' + i, ''); });
        const emoji = h('input', { class: 'wl-emoji', maxlength: 8, 'aria-label': `Emoji ${i + 1}`, placeholder: '🙂', autocomplete: 'off' });
        emoji.value = c.emoji || '';
        emoji.addEventListener('input', () => { c.emoji = emoji.value; });
        const text = h('input', { 'aria-label': `Description ${i + 1}`, maxlength: LIMITS.entryDescription, placeholder: 'What happens here', autocomplete: 'off' });
        text.value = c.description || '';
        text.addEventListener('input', () => { c.description = text.value; showErr('channel' + i, ''); });
        const del = h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Remove channel ${i + 1}`, title: 'Remove', onclick: () => { draft.channels.splice(i, 1); renderRows(); addBtn.focus(); } }, '×');
        return h('div', { class: 'wl-row' }, h('div', { class: 'wl-row-line' }, sel, emoji, text, del), errEl('channel' + i));
      }));
      addBtn.disabled = draft.channels.length >= LIMITS.entries || saving;
    };
    function addRow() {
      if (draft.channels.length >= LIMITS.entries) return;
      draft.channels.push({ channel_id: '', description: '', emoji: '' });
      renderRows();
      rowsBox.lastElementChild?.querySelector('select')?.focus();
    }
    const fillSystem = () => {
      system.replaceChildren(h('option', { value: '' }, 'First text channel'), ...systemChoices(allChannels(), gid).map((o) => h('option', { value: o.id }, '#' + o.name)));
      system.value = draft.system_channel_id || '';
    };
    const load = (s) => {
      const sc = screenOf({ welcome_screen: s.welcome_screen });
      Object.assign(draft, { enabled: sc.enabled, description: sc.description, channels: sc.channels.map((c) => ({ ...c, emoji: c.emoji || '' })), system_channel_id: s.system_channel_id || '', join_messages: s.join_messages !== false });
      enabled.checked = draft.enabled; desc.value = draft.description; join.checked = draft.join_messages;
      fillSystem(); renderRows();
    };

    const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save');
    const cancel = h('button', { class: 'btn', type: 'button', onclick: () => editor?.finish(true) }, 'Cancel');
    const setSaving = (v) => { saving = v; save.disabled = v; save.textContent = v ? 'Saving…' : 'Save'; renderRows(); };

    async function submit(e) {
      e.preventDefault();
      if (saving) return;
      formErr.textContent = '';
      for (const k of Object.keys(errs)) showErr(k, '');
      const bad = validateDraft(draft);
      const keys = Object.keys(bad);
      if (keys.length) {
        for (const k of keys) showErr(k, bad[k]);
        const first = keys.find((k) => k !== 'channels');
        if (first === 'description') desc.focus(); else if (first) rowsBox.children[Number(first.slice(7))]?.querySelector('select, input')?.focus();
        return;
      }
      setSaving(true);
      try {
        let res = await app.request('PUT', `${base}/welcome`, toBody(draft));
        const sysNow = res?.system_channel_id || ''; const joinNow = res?.join_messages !== false;
        if (draft.system_channel_id !== sysNow || draft.join_messages !== joinNow) {
          res = await app.request('PATCH', `${base}/system`, { system_channel_id: draft.system_channel_id || null, join_messages: draft.join_messages });
        }
        if (res?.guild_id != null) app.upsertGuild({ id: res.guild_id, welcome_screen: res.welcome_screen, system_channel_id: res.system_channel_id, join_messages: res.join_messages });
        if (!closed) editor?.finish(true);
        app.toast('Welcome screen saved.');
      } catch (ex) {
        if (closed) { app.toast(ex?.message || 'The welcome screen could not be saved.'); return; }
        formErr.textContent = ex && ex.status ? ex.message : 'Cannot reach the server. Check your connection.';
        setSaving(false);
      }
    }

    const form = h('form', { class: 'wl-form', novalidate: true, onsubmit: submit },
      h('div', { class: 'field field-check' }, enabled, h('label', { for: enabled.id }, 'Show a welcome screen to new members')),
      h('div', { class: 'field' }, h('label', { for: desc.id }, h('span', null, 'Description')), desc, errEl('description')),
      h('fieldset', { class: 'wl-set' }, h('legend', null, 'Suggested channels'), rowsBox, errEl('channels'), addBtn),
      h('div', { class: 'field' }, h('label', { for: system.id }, h('span', null, 'Join messages go to')), system),
      h('div', { class: 'field field-check' }, join, h('label', { for: join.id }, 'Post a message when someone joins')));
    form.id = id + '-form';
    save.setAttribute('form', form.id);
    const dlg = h('dialog', { class: 'dlg wl-dlg wl-editor', 'aria-labelledby': id + '-title' },
      h('h2', { id: id + '-title' }, 'Welcome screen'),
      h('div', { class: 'wl-scroll' }, form),
      formErr,
      h('div', { class: 'dlg-actions' }, cancel, save));
    const finish = modal(dlg, { opener, onClose: () => { closed = true; if (editor && editor.dlg === dlg) editor = null; } });
    editor = { dlg, finish, gid };
    save.disabled = true;
    // Show the saved values at once, then replace them with the server's answer.
    load({ welcome_screen: guildOf(gid)?.welcome_screen, system_channel_id: guildOf(gid)?.system_channel_id, join_messages: guildOf(gid)?.join_messages });
    enabled.focus();
    app.request('GET', `${base}/welcome`).then((s) => {
      if (closed) return;
      if (s) load(s);
      save.disabled = false;
    }, (ex) => {
      if (closed) return;
      formErr.textContent = ex && ex.status ? ex.message : 'Cannot reach the server. Check your connection.';
      save.disabled = false;
    });
  }

  /* ---------- wiring ---------- */

  app.addGuildMenuItem({
    id: 'welcome-screen', label: 'Welcome screen…', when: (g) => canManage(g),
    run: (g) => openEditor(g, document.querySelector('.guild-name') || (document.activeElement instanceof HTMLElement ? document.activeElement : null)),
  });

  app.on('dispatch', (t, d) => {
    try {
      if (t === 'GUILD_CREATE') {
        const greetNow = me() && shouldGreet(d, me().id, known);
        if (d && d.guild && d.guild.id !== undefined) known.add(d.guild.id);
        if (greetNow) greet(d);
      } else if (t === 'GUILD_WELCOME_UPDATE' && d && guildOf(d.guild_id)) {
        app.upsertGuild({ id: d.guild_id, welcome_screen: d.welcome_screen, system_channel_id: d.system_channel_id, join_messages: d.join_messages });
      } else if (t === 'GUILD_DELETE' && d) {
        known.delete(d.id);
        if (editor && editor.gid === d.id) editor.finish(false);
      }
    } catch (err) { console.error('[parley] welcome', err); }
  });
  app.on('ready', syncKnown);
  app.on('logout', () => { greeting?.finish(false); editor?.finish(false); known.clear(); });
  syncKnown();
}
