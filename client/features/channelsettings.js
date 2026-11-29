// Channel topics, slowmode, categories and ordering (FEATURES.md 3.15.7), and the Overview section of the channel settings sheet.

export const SLOW_OPTIONS = [[0, 'Off'], [5, '5 seconds'], [10, '10 seconds'], [15, '15 seconds'], [30, '30 seconds'], [60, '1 minute'], [120, '2 minutes'],
  [300, '5 minutes'], [600, '10 minutes'], [900, '15 minutes'], [1800, '30 minutes'], [3600, '1 hour'], [7200, '2 hours'], [21600, '6 hours']];

const cmpId = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
const byPos = (a, b) => a.position - b.position || cmpId(String(a.id), String(b.id));

/** Categories in display order. */
export const sortCategories = (categories) => [...(categories || [])].sort(byPos);

/** Groups in display order: uncategorised channels (id '') first, then each category. `channels` must already be in position order. */
export function buildGroups(channels, categories, meta) {
  const cats = sortCategories(categories);
  const map = new Map(cats.map((c) => [c.id, []]));
  const loose = [];
  for (const c of channels || []) {
    const bucket = map.get(meta?.[c.id]?.category_id ?? null);
    (bucket || loose).push(c);
  }
  return [{ id: '', category: null, channels: loose }, ...cats.map((c) => ({ id: c.id, category: c, channels: map.get(c.id) }))];
}

/** The PUT /channel-order body that reproduces the visual order of `groups`. */
export function flatOrder(groups) {
  const out = [];
  for (const g of groups) for (const c of g.channels) out.push({ id: c.id, position: out.length, category_id: g.category ? g.category.id : null });
  return out;
}

/** Order after moving a channel one step within its group, or null at the edge. */
export function moveStep(groups, id, delta) {
  const gi = groups.findIndex((g) => g.channels.some((c) => c.id === id));
  if (gi < 0) return null;
  const list = groups[gi].channels.slice();
  const i = list.findIndex((c) => c.id === id);
  const j = i + delta;
  if (j < 0 || j >= list.length) return null;
  [list[i], list[j]] = [list[j], list[i]];
  return flatOrder(groups.map((g, k) => (k === gi ? { ...g, channels: list } : g)));
}

/** Order after dropping channel `id` into group `groupId` before channel `beforeId` (null = at the end), or null when nothing moves. */
export function dropOrder(groups, id, groupId, beforeId) {
  const moving = groups.flatMap((g) => g.channels).find((c) => c.id === id);
  if (!moving || !groups.some((g) => g.id === groupId) || beforeId === id) return null;
  const next = groups.map((g) => ({ ...g, channels: g.channels.filter((c) => c.id !== id) }));
  const target = next.find((g) => g.id === groupId);
  const at = beforeId == null ? -1 : target.channels.findIndex((c) => c.id === beforeId);
  if (at < 0) target.channels.push(moving); else target.channels.splice(at, 0, moving);
  const before = JSON.stringify(flatOrder(groups));
  const after = flatOrder(next);
  return JSON.stringify(after) === before ? null : after;
}

/** Category position patches after moving `id` one step, or null at the edge: [{ id, position }]. */
export function moveCategory(categories, id, delta) {
  const list = sortCategories(categories);
  const old = new Map(list.map((c) => [c.id, c.position]));
  const i = list.findIndex((c) => c.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return null;
  [list[i], list[j]] = [list[j], list[i]];
  return list.map((c, k) => ({ id: c.id, position: k })).filter((p) => old.get(p.id) !== p.position);
}

/** "1 hour", "45 seconds" ... for a countdown. */
export function waitLabel(secs) {
  const s = Math.max(0, Math.ceil(secs));
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const COLLAPSE_KEY = 'parley.channelsettings.collapsed';
const readCollapsed = () => { try { return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]')); } catch { return new Set(); } };
const writeCollapsed = (set) => { try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...set].slice(-500))); } catch { /* storage unavailable */ } };

export function install(app) {
  app.loadStyle('features/channelsettings.css');
  const { h } = app;
  const collapsed = readCollapsed();
  const until = new Map(); // channel id -> ms when slowmode ends for me
  let timer = null;
  let slowEl = null;
  let drag = null;

  const guildNow = () => app.state.guilds.get(app.state.guildId) || null;
  const canManage = (g) => !!g && !!app.can('manage_channels', g);
  const metaOf = (g, cid) => g?.channel_meta?.[cid] || { topic: '', slowmode: 0, category_id: null };
  const groupsOf = (g) => buildGroups(g.channels, g.categories, g.channel_meta);
  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Could not save that change.'); };
  const enc = encodeURIComponent;
  const listed = (c) => !!c && (c.type === 'text' || c.type === 'voice');

  /* ---- grouping service ---- */
  app.provide('channelGroups', (guild, channels) => {
    if (!guild || !guild.categories || !guild.categories.length) return null;
    return buildGroups(channels, guild.categories, guild.channel_meta).map((grp) => {
      const key = `${guild.id}:${grp.id}`;
      return {
        id: grp.id, name: grp.category ? grp.category.name : null, collapsed: !!grp.category && collapsed.has(key), channels: grp.channels,
        toggle: () => { if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key); writeCollapsed(collapsed); app.rerender('side'); },
      };
    });
  });

  /* ---- live updates ---- */
  app.on('dispatch', (t, d) => {
    if (t !== 'GUILD_CHANNEL_META_UPDATE' || !d || !app.state.guilds.has(d.guild_id)) return;
    for (const [id, position] of Object.entries(d.positions || {})) {
      const c = app.state.channels.get(id);
      if (c && c.position !== position) app.upsertChannel({ ...c, position });
    }
    app.upsertGuild({ id: d.guild_id, categories: d.categories || [], channel_meta: d.channel_meta || {} });
  });

  /* ---- topic in the header ---- */
  app.addHeaderDecorator((channel, guild, header) => {
    const topic = guild && listed(channel) ? metaOf(guild, channel.id).topic : '';
    if (!topic) return;
    const btn = h('button', {
      class: 'cs-topic', type: 'button', title: 'Show the full topic', 'aria-label': 'Channel topic: ' + topic,
      onclick: () => app.dialog({ title: `#${channel.name}`, submitLabel: false, cancelLabel: 'Close', content: h('p', { class: 'cs-topic-full' }, topic) }),
    }, topic);
    const actions = header.querySelector('.head-actions');
    if (actions) header.insertBefore(btn, actions); else header.append(btn);
  });

  /* ---- the Overview section of the channel sheet ---- */
  let csUid = 0;
  function renderOverview(body, ctx) {
    const c = ctx.channel; const g = ctx.guild;
    const id = 'cs' + (++csUid);
    const cats = sortCategories(g.categories);
    const renamable = app.listChannelMenuItems().some((i) => i.id === 'rename-channel');
    const meta = metaOf(g, c.id);
    let first = { name: c.name, topic: meta.topic || '', slow: Number(meta.slowmode) || 0, category: meta.category_id || '' };
    const field = (label, input, extra) => h('div', { class: 'st-field' }, h('label', { class: 'st-label', for: input.id }, label, extra || null), input);

    const name = renamable && h('input', { id: id + '-name', class: 'st-input', maxlength: 100, autocomplete: 'off', spellcheck: 'false' });
    if (name) name.value = first.name;
    const topic = h('textarea', { id: id + '-topic', class: 'st-input', rows: 3, maxlength: 1024, placeholder: 'What is this channel for?' });
    topic.value = first.topic;
    const count = h('span', { class: 'st-count', 'aria-hidden': 'true' });

    // slowmode: a stepped scale over the allowed waits, spoken as its words
    const slowAt = (secs) => Math.max(0, SLOW_OPTIONS.findIndex(([v]) => v === secs));
    const slow = c.type === 'text' && h('input', { id: id + '-slow', class: 'cs-range', type: 'range', min: 0, max: SLOW_OPTIONS.length - 1, step: 1 });
    const slowOut = h('output', { class: 'cs-slow-val', for: id + '-slow' });
    if (slow) slow.value = String(slowAt(first.slow));
    const slowSecs = () => (slow ? SLOW_OPTIONS[Number(slow.value)][0] : first.slow);

    const cat = h('select', { id: id + '-cat', class: 'st-input' }, h('option', { value: '' }, 'no category'), cats.map((x) => h('option', { value: x.id }, x.name)));
    cat.value = first.category;

    const fields = {
      name: name && field('name', name),
      topic: field('topic', topic, count),
      slow: slow && h('div', { class: 'st-field cs-slow-field' }, h('label', { class: 'st-label', for: slow.id }, 'slowmode', slowOut), slow,
        h('div', { class: 'cs-scale', 'aria-hidden': 'true' }, [[0, 'off'], [60, '1 min'], [3600, '1 h'], [21600, '6 h']].map(([v, t]) => h('span', { style: `--at:${slowAt(v) / (SLOW_OPTIONS.length - 1)}` }, t))),
        h('p', { class: 'st-help' }, 'How long each person waits between messages. People who manage channels or messages never wait.')),
      cat: h('div', { class: 'st-field' }, h('label', { class: 'st-label', for: cat.id }, 'category'), h('span', { class: 'select' }, cat)),
    };
    const now = () => ({ name: name ? name.value.trim() : first.name, topic: topic.value, slow: slowSecs(), category: cat.value });
    const sync = () => {
      const v = now();
      count.textContent = `${topic.value.length}/1024`;
      if (slow) {
        const label = SLOW_OPTIONS[Number(slow.value)][1];
        slowOut.textContent = label.toLowerCase();
        slow.setAttribute('aria-valuetext', label);
        slow.style.setProperty('--at', String(Number(slow.value) / (SLOW_OPTIONS.length - 1)));
      }
      const changed = { name: v.name !== first.name, topic: v.topic !== first.topic, slow: v.slow !== first.slow, cat: v.category !== first.category };
      for (const k of Object.keys(fields)) fields[k]?.classList.toggle('is-changed', changed[k]);
      ctx.dirty(Object.values(changed).some(Boolean), { save, reset });
    };
    const reset = () => {
      if (name) name.value = first.name;
      topic.value = first.topic; cat.value = first.category;
      if (slow) slow.value = String(slowAt(first.slow));
      sync();
    };
    const save = async () => {
      const v = now();
      if (name && !v.name) { name.focus(); throw new Error('A channel needs a name.'); }
      const body = { topic: v.topic, category_id: v.category || null };
      if (slow) body.slowmode = v.slow;
      await app.request('PATCH', `/api/channels/${enc(c.id)}/settings`, body);
      if (name && v.name !== c.name) app.upsertChannel(await app.request('PATCH', `/api/channels/${enc(c.id)}`, { name: v.name }));
      first = { ...v, name: name ? name.value.trim() : first.name };
      if (ctx.alive()) { sync(); app.toast('Channel saved.'); }
    };
    for (const el of [name, topic, slow, cat].filter(Boolean)) el.addEventListener(el === cat ? 'change' : 'input', sync);
    body.replaceChildren(h('div', { class: 'cs-fields' }, fields.name, fields.topic, fields.slow, fields.cat));
    sync();
  }

  app.addSettingsSection({
    id: 'overview', scope: 'channel', label: 'Overview', group: 'the channel', order: 10,
    lede: (ctx) => (ctx.channel?.type === 'voice' ? 'Its name, what it is for and where it sits in the list.' : 'Its name, what it is for, how fast people may write and where it sits in the list.'),
    when: (ctx) => !!ctx.guild && listed(ctx.channel) && canManage(ctx.guild), render: renderOverview,
  });

  /* ---- channel menu ---- */
  const putOrder = (g, order) => (order ? app.request('PUT', `/api/guilds/${enc(g.id)}/channel-order`, order).catch(fail) : null);
  const stepOk = (c, g, delta) => !!g && listed(c) && canManage(g) && !!moveStep(groupsOf(g), c.id, delta);

  app.addChannelMenuItem({ id: 'edit-channel', label: 'Edit channel', when: (c, g) => !!g && listed(c) && canManage(g), run: (c, g) => app.openSettings('channel', { guild: g, channel: c }, 'overview') });
  app.addChannelMenuItem({ id: 'move-channel-up', label: 'Move up', when: (c, g) => stepOk(c, g, -1), run: (c, g) => putOrder(g, moveStep(groupsOf(g), c.id, -1)) });
  app.addChannelMenuItem({ id: 'move-channel-down', label: 'Move down', when: (c, g) => stepOk(c, g, 1), run: (c, g) => putOrder(g, moveStep(groupsOf(g), c.id, 1)) });

  /* ---- categories ---- */
  app.addGuildMenuItem({
    id: 'create-category', label: 'Create category', when: (g) => canManage(g),
    run: (g) => app.dialog({
      kicker: 'new category · ' + g.name, tile: 'folder', title: 'Create category', submitLabel: 'Create',
      text: 'A category groups channels under one heading in the list.',
      fields: [{ name: 'name', label: 'Name', maxlength: 100, placeholder: 'Reading rooms' }],
      onSubmit: async ({ name }) => { if (!name) throw new Error('Enter a name.'); await app.request('POST', `/api/guilds/${enc(g.id)}/categories`, { name }); },
    }),
  });

  const categoryMenu = (anchor, g, cat) => {
    const step = (delta) => async () => {
      for (const p of moveCategory(g.categories, cat.id, delta) || []) await app.request('PATCH', `/api/categories/${enc(p.id)}`, { position: p.position });
    };
    const items = [
      { label: 'Rename category', run: () => app.dialog({
        title: 'Rename category', submitLabel: 'Save', fields: [{ name: 'name', label: 'Name', value: cat.name, maxlength: 100 }],
        onSubmit: async ({ name }) => { if (!name) throw new Error('Enter a name.'); await app.request('PATCH', `/api/categories/${enc(cat.id)}`, { name }); },
      }) },
      moveCategory(g.categories, cat.id, -1) && { label: 'Move up', run: () => step(-1)().catch(fail) },
      moveCategory(g.categories, cat.id, 1) && { label: 'Move down', run: () => step(1)().catch(fail) },
      { label: 'Delete category', danger: true, run: async () => {
        if (!await app.confirm({ title: `Delete ${cat.name}?`, text: 'Its channels are kept and become uncategorised.', confirmLabel: 'Delete', danger: true })) return;
        await app.request('DELETE', `/api/categories/${enc(cat.id)}`).catch(fail);
      } },
    ].filter(Boolean);
    app.menu(anchor, items);
  };
  const catOfHeader = (li) => {
    const g = guildNow();
    return g && canManage(g) ? { g, cat: (g.categories || []).find((c) => c.id === li.dataset.groupId) } : null;
  };

  /* ---- drag and drop (delegated on the core channel list) ---- */
  const clearMarks = (ul) => ul.querySelectorAll('.cs-drop-before, .cs-drop-after, .cs-drop-into').forEach((n) => n.classList.remove('cs-drop-before', 'cs-drop-after', 'cs-drop-into'));
  function dropTarget(ul, e) {
    const item = e.target.closest?.('li.chan-item');
    if (item) return item.dataset.channelId === drag.id ? null : { kind: 'item', el: item, before: e.clientY < item.getBoundingClientRect().top + item.offsetHeight / 2 };
    const head = e.target.closest?.('li.chan-group');
    if (head) return { kind: 'group', el: head };
    return ul.contains(e.target) ? { kind: 'end' } : null;
  }
  function wire() {
    const ul = document.querySelector('ul.channels');
    if (!ul) return;
    if (ul.dataset.csWired) return;
    ul.dataset.csWired = '1';
    const decorate = () => {
      const g = guildNow();
      const can = canManage(g);
      for (const li of ul.children) {
        if (li.matches('li.chan-item')) { if (can) li.setAttribute('draggable', 'true'); else li.removeAttribute('draggable'); }
        if (li.matches('li.chan-group') && can && !li.querySelector('.cs-cat-more')) {
          const name = li.textContent;
          li.append(h('button', {
            class: 'icon-btn cs-cat-more', type: 'button', title: 'Category options', 'aria-label': `Options for category ${name}`, 'aria-haspopup': 'menu',
            onclick: (e) => { const c = catOfHeader(li); if (c?.cat) categoryMenu(e.currentTarget, c.g, c.cat); },
          }, app.icon('more')));
        }
      }
    };
    new MutationObserver(decorate).observe(ul, { childList: true });
    decorate();
    ul.addEventListener('contextmenu', (e) => {
      const li = e.target.closest?.('li.chan-group');
      const c = li && catOfHeader(li);
      if (!c?.cat) return;
      e.preventDefault();
      categoryMenu(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : li, c.g, c.cat);
    });
    ul.addEventListener('dragstart', (e) => {
      const li = e.target.closest?.('li.chan-item');
      if (!li || !canManage(guildNow())) return;
      drag = { id: li.dataset.channelId };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', drag.id);
      li.classList.add('cs-dragging');
    });
    ul.addEventListener('dragover', (e) => {
      if (!drag) return;
      const t = dropTarget(ul, e);
      if (!t) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearMarks(ul);
      if (t.kind === 'item') t.el.classList.add(t.before ? 'cs-drop-before' : 'cs-drop-after');
      else if (t.kind === 'group') t.el.classList.add('cs-drop-into');
    });
    ul.addEventListener('dragleave', (e) => { if (!ul.contains(e.relatedTarget)) clearMarks(ul); });
    ul.addEventListener('drop', (e) => {
      if (!drag) return;
      e.preventDefault();
      const t = dropTarget(ul, e);
      const g = guildNow();
      const id = drag.id;
      endDrag(ul);
      if (!t || !g) return;
      const groups = groupsOf(g);
      let groupId = ''; let beforeId = null;
      if (t.kind === 'group') groupId = t.el.dataset.groupId || '';
      else if (t.kind === 'item') {
        const tid = t.el.dataset.channelId;
        const grp = groups.find((x) => x.channels.some((c) => c.id === tid));
        if (!grp) return;
        groupId = grp.id;
        if (t.before) beforeId = tid;
        else { const list = grp.channels.filter((c) => c.id !== id); const k = list.findIndex((c) => c.id === tid); beforeId = list[k + 1]?.id ?? null; }
      }
      putOrder(g, dropOrder(groups, id, groupId, beforeId));
    });
    ul.addEventListener('dragend', () => endDrag(ul));
  }
  function endDrag(ul) {
    drag = null;
    clearMarks(ul);
    ul.querySelectorAll('.cs-dragging').forEach((n) => n.classList.remove('cs-dragging'));
  }
  wire();
  app.on('ready', wire);

  /* ---- slowmode countdown above the composer ---- */
  function stopTimer() { if (timer !== null) { clearInterval(timer); timer = null; } }
  function paint() {
    const cid = app.state.channelId;
    const end = until.get(cid);
    const left = end ? Math.ceil((end - Date.now()) / 1000) : 0;
    if (left <= 0) {
      until.delete(cid);
      slowEl?.remove(); slowEl = null;
      if (![...until.values()].some((t) => t > Date.now())) stopTimer();
      return;
    }
    if (!slowEl || !slowEl.isConnected) { slowEl = h('div', { class: 'cs-slow' }); app.composer.tray.append(slowEl); }
    slowEl.textContent = `Slowmode is on. You can send again in ${waitLabel(left)}.`;
    if (timer === null) timer = setInterval(paint, 1000);
  }
  function startWait(cid, secs) {
    if (!cid || !(secs > 0)) return;
    until.set(cid, Date.now() + secs * 1000);
    if (cid === app.state.channelId) paint(); else if (timer === null) timer = setInterval(paint, 1000);
  }
  app.on('message-sent', (m) => {
    const c = m && app.state.channels.get(m.channel_id);
    const g = c && c.guild_id ? app.state.guilds.get(c.guild_id) : null;
    const secs = g ? metaOf(g, c.id).slowmode : 0;
    if (secs > 0 && !app.can('manage_channels', g) && !app.can('manage_messages', g)) startWait(c.id, secs);
  });
  app.on('send-failed', (err, draft) => { if (err && err.error === 'slowmode') startWait(draft?.channelId ?? app.state.channelId, err.retry_after || 1); });
  app.on('channel-selected', () => { slowEl?.remove(); slowEl = null; paint(); });
  app.on('logout', () => { until.clear(); stopTimer(); slowEl?.remove(); slowEl = null; drag = null; });
}
