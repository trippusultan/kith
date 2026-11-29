// Settings sheets: one modal per subject (a space, or a channel) with section navigation, a header naming the subject and a
// save bar for unsaved edits. Features add sections with app.addSettingsSection and open one with app.openSettings.
//
// section: { id, scope: 'space' | 'channel', label, title?, lede?(ctx) | string, group?, order?, danger?, when?(ctx), render(body, ctx) }
// ctx: { scope, guild, channel (fresh getters), go(id), close(), title(text), refresh(), cleanup(fn), alive(), dirty(on, { save, reset }), busy }
// Dashed means "not saved yet" (the save bar's rule, a changed field); the highlighter marks the open section.

export function createSettings({ h, icon, confirm, on, guildOf, channelOf, initials }) {
  const sections = [];
  let cur = null; // the open sheet
  let seq = 0;

  function addSection(def) {
    if (!def || typeof def.id !== 'string' || typeof def.render !== 'function') throw new Error('a settings section needs an id and render()');
    sections.push(def);
    return () => { const i = sections.indexOf(def); if (i >= 0) sections.splice(i, 1); };
  }

  const ok = (def, ctx) => {
    if (typeof def.when !== 'function') return true;
    try { return !!def.when(ctx); } catch (e) { console.error('[parley]', e); return false; }
  };
  const visibleFor = (ctx) => sections.filter((d) => d.scope === ctx.scope && ok(d, ctx))
    .sort((a, b) => (a.danger ? 1 : 0) - (b.danger ? 1 : 0) || (a.order ?? 50) - (b.order ?? 50));
  /** The non-danger sections a subject would show, without opening anything (menus use it to decide whether to offer settings). */
  const available = (scope, { guild, channel } = {}) => visibleFor({ scope, guild, channel }).filter((d) => !d.danger).map((d) => d.id);

  function close() { return cur ? cur.leave(null) : Promise.resolve(true); }

  /** open('space' | 'channel', { guild, channel }, sectionId?, opener?) -> true when a sheet opened. */
  function open(scope, subject, want, opener = document.activeElement) {
    if (cur) cur.finish(false);
    const gid = subject?.guild?.id ?? subject?.channel?.guild_id;
    const cid = scope === 'channel' ? subject?.channel?.id : null;
    const base = {
      scope,
      get guild() { return guildOf(gid) || subject?.guild || null; },
      get channel() { return cid ? channelOf(cid) || null : null; },
    };
    const first = visibleFor(base);
    if (!first.length) return false;
    const id = 'st' + (++seq);

    // header: the subject, named
    const who = scope === 'space'
      ? h('header', { class: 'st-who' }, spaceTile(base.guild), h('div', { class: 'st-who-text' },
        h('span', { class: 'st-kicker' }, 'space settings'), h('strong', { class: 'st-who-name' }, base.guild?.name || 'Space')))
      : h('header', { class: 'st-who' }, h('span', { class: 'st-tile st-tile-hash', 'aria-hidden': 'true' }, icon('hash')), h('div', { class: 'st-who-text' },
        h('span', { class: 'st-kicker' }, 'channel settings'),
        h('strong', { class: 'st-who-name' }, base.channel?.name || 'channel'),
        base.guild ? h('span', { class: 'st-kicker st-in' }, 'in ' + base.guild.name) : null));
    const navList = h('div', { class: 'st-tabs' });
    const nav = h('nav', { class: 'st-nav', 'aria-label': scope === 'space' ? 'Space settings sections' : 'Channel settings sections' }, who, navList);

    const title = h('h2', { class: 'st-title', id: id + '-title' });
    const lede = h('p', { class: 'st-lede' });
    const body = h('div', { class: 'st-body' });
    const unsaved = h('span', { class: 'st-unsaved' }, 'unsaved changes');
    const saveErr = h('p', { class: 'st-saverr', role: 'alert' });
    const resetBtn = h('button', { class: 'st-word', type: 'button', onclick: () => doReset() }, 'reset');
    const saveBtn = h('button', { class: 'btn btn-primary st-save', type: 'button', onclick: () => doSave() }, 'Save');
    const bar = h('div', { class: 'st-savebar', hidden: true }, h('div', { class: 'st-bar-text' }, unsaved, saveErr), resetBtn, saveBtn);
    const closeBtn = h('button', { class: 'icon-btn st-close', type: 'button', title: 'Close settings', 'aria-label': 'Close settings', onclick: () => leave(null) }, icon('close'));
    const pane = h('section', { class: 'st-pane', 'aria-labelledby': id + '-title' },
      h('header', { class: 'st-head' }, h('div', { class: 'st-head-text' }, title, lede), closeBtn), body, bar);
    const dlg = h('dialog', { class: 'dlg st-sheet', 'data-scope': scope, 'aria-labelledby': id + '-title' }, h('div', { class: 'st-frame' }, nav, pane));

    let active = null; // section def
    let teardown = [];
    let dirty = null; // { save, reset } while there are unsaved changes
    let saving = false;
    let ended = false;

    // when names or permissions move underneath the sheet: rename the header, and follow the sections that are still allowed
    const follow = () => {
      if (ended) return;
      const named = who.querySelector('.st-who-name');
      if (named) named.textContent = (scope === 'space' ? base.guild?.name : base.channel?.name) || named.textContent;
      const list = visibleFor(base);
      if (!list.length) finish(true);
      else if (!list.some((d) => d.id === active?.id)) { setDirty(false); show(list[0].id); } else drawNav();
    };
    const sheet = { dlg, finish, leave, follow, get section() { return active?.id; }, gid, cid };
    cur = sheet;

    function setDirty(on, fns) {
      dirty = on ? fns || dirty : null;
      bar.hidden = !dirty;
      dlg.classList.toggle('is-dirty', !!dirty);
      if (!dirty) saveErr.textContent = '';
    }
    async function doSave() {
      if (!dirty || saving) return;
      saving = true; saveBtn.disabled = true; resetBtn.disabled = true; saveBtn.textContent = 'Saving…'; saveErr.textContent = '';
      try {
        const fns = dirty;
        await fns.save();
        if (!ended && dirty === fns) setDirty(false);
      } catch (e) {
        if (!ended) saveErr.textContent = (e && e.status ? e.message : null) || (e && e.message) || 'Could not save. Check your connection.';
      } finally {
        saving = false; saveBtn.disabled = false; resetBtn.disabled = false; saveBtn.textContent = 'Save';
      }
    }
    function doReset() { const fns = dirty; setDirty(false); try { fns?.reset?.(); } catch (e) { console.error('[parley]', e); } }

    // Unsaved edits are never dropped silently: switching section or closing asks first.
    let asking = false; // one question at a time, however often Escape is pressed
    async function leave(next) {
      if (asking) return false;
      if (dirty) {
        asking = true;
        let ok = false;
        try { ok = await confirm({ title: 'Discard unsaved changes?', text: 'What you changed in this section has not been saved.', confirmLabel: 'Discard', danger: true }); } finally { asking = false; }
        if (!ok) return false;
      }
      if (ended) return true;
      setDirty(false);
      if (next) show(next); else finish(true);
      return true;
    }

    function drawNav() {
      const focused = navList.contains(document.activeElement) ? document.activeElement.dataset.section : null;
      const list = visibleFor(base);
      const groups = [];
      for (const d of list) {
        const g = d.danger ? 'danger zone' : d.group || '';
        if (!groups.length || groups[groups.length - 1].name !== g) groups.push({ name: g, items: [] });
        groups[groups.length - 1].items.push(d);
      }
      navList.replaceChildren(...groups.map((g) => h('div', { class: 'st-group' + (g.name === 'danger zone' ? ' is-danger' : '') },
        g.name && h('span', { class: 'st-group-label', 'aria-hidden': 'true' }, g.name),
        g.items.map((d) => h('button', {
          class: 'st-tab' + (d.danger ? ' danger' : ''), type: 'button', 'data-section': d.id, 'aria-current': active?.id === d.id ? 'page' : null,
          onclick: () => { if (active?.id !== d.id) leave(d.id); },
        }, h('span', { class: 'st-tab-label' }, d.label))))));
      if (focused) navList.querySelector(`[data-section="${focused}"]`)?.focus();
      return list;
    }

    function show(sid) {
      for (const f of teardown.splice(0)) { try { f(); } catch (e) { console.error('[parley]', e); } }
      const list = visibleFor(base);
      if (!list.length) { finish(true); return; }
      active = list.find((d) => d.id === sid) || list[0];
      drawNav();
      navList.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      const mine = active;
      const ctx = Object.assign(Object.create(base), {
        go: (to) => leave(to),
        close: () => leave(null),
        title: (t) => { if (active === mine) title.textContent = t; },
        refresh: () => { if (active === mine) show(mine.id); },
        cleanup: (f) => { if (typeof f === 'function') teardown.push(f); },
        alive: () => !ended && active === mine,
        dirty: (on, fns) => { if (active === mine) setDirty(on, fns); },
      });
      title.textContent = active.title || active.label;
      const l = typeof active.lede === 'function' ? active.lede(ctx) : active.lede;
      lede.textContent = l || '';
      lede.hidden = !l;
      dlg.dataset.section = active.id;
      body.scrollTop = 0;
      body.replaceChildren();
      try {
        const out = active.render(body, ctx);
        if (out && typeof out.then === 'function') out.catch((e) => { console.error('[parley]', e); if (ctx.alive()) body.replaceChildren(h('p', { class: 'st-error' }, 'This section could not be shown.')); });
      } catch (e) {
        console.error('[parley]', e);
        body.replaceChildren(h('p', { class: 'st-error' }, 'This section could not be shown.'));
      }
    }

    function finish(restore) {
      if (ended) return;
      ended = true;
      for (const f of teardown.splice(0)) { try { f(); } catch (e) { console.error('[parley]', e); } }
      if (cur === sheet) cur = null;
      if (dlg.open) dlg.close();
      dlg.remove();
      if (restore && opener && opener.isConnected) opener.focus();
    }

    // Ask after this Escape is done: a dialog opened inside the cancel event is closed by the same key press (close-watcher grouping).
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); setTimeout(() => leave(null)); });
    dlg.addEventListener('close', () => finish(true));
    document.body.append(dlg);
    dlg.showModal();
    show(want);
    navList.querySelector('[aria-current="page"]')?.focus();
    return true;
  }

  function spaceTile(g) {
    const url = g?.icon_url;
    const tile = h('span', { class: 'st-tile', 'aria-hidden': 'true' });
    if (typeof url === 'string' && /^\/api\/guild-media\/[0-9a-f]{32}$/.test(url)) {
      const img = h('img', { src: url, alt: '' });
      img.addEventListener('error', () => { img.remove(); tile.textContent = initials(g.name || ''); });
      tile.append(img);
    } else tile.textContent = initials(g?.name || '');
    return tile;
  }

  const FOLLOW = new Set(['GUILD_UPDATE', 'GUILD_ROLES_UPDATE', 'GUILD_SETTINGS_UPDATE', 'CHANNEL_UPDATE']);
  // The sheet follows its subject: it closes when the space or channel goes away, or on logout, and redraws its nav when permissions move.
  on('logout', () => cur?.finish(false));
  on('dispatch', (t, d) => {
    if (!cur || !d) return;
    if (t === 'GUILD_DELETE' && d.id === cur.gid) cur.finish(false);
    else if (t === 'CHANNEL_DELETE' && cur.cid && d.id === cur.cid) cur.finish(false);
    else if (FOLLOW.has(t) && ((d.guild_id ?? d.id) === cur.gid || (cur.cid && d.id === cur.cid))) {
      const s = cur;
      queueMicrotask(() => s.follow()); // after the core and the features have applied the change
    }
  });

  return { addSection, open, close, available, current: () => (cur ? { section: cur.section, guildId: cur.gid, channelId: cur.cid } : null) };
}
