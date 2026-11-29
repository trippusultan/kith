// Friends, requests and blocking (FEATURES.md 3.15.3): the Friends entry in the @me view (service
// 'friendsSection'), a full Friends panel, member actions, isBlocked(userId) and collapsed blocked messages.

export const TABS = [['all', 'All'], ['online', 'Online'], ['pending', 'Pending'], ['blocked', 'Blocked']];

// Relationships belonging to a tab. `presences` is a Map of user id -> status.
export function tabItems(rels, tab, presences = new Map()) {
  const online = (r) => { const s = presences.get(r.user.id); return !!s && s !== 'offline'; };
  const keep = {
    all: (r) => r.type === 'friend',
    online: (r) => r.type === 'friend' && online(r),
    pending: (r) => r.type === 'incoming' || r.type === 'outgoing',
    blocked: (r) => r.type === 'blocked',
  }[tab] || (() => false);
  const rank = (r) => (r.type === 'incoming' ? 0 : 1);
  return rels.filter(keep).sort((a, b) => rank(a) - rank(b) || a.user.username.localeCompare(b.user.username));
}

// A tab's rows under mono section heads: friends split by presence, pending split by direction.
export function sectionsOf(items, tab, presences = new Map()) {
  const split = (heads, pick) => heads.map(([key, head]) => [head, items.filter((r) => pick(r) === key)]).filter(([, rows]) => rows.length > 0);
  if (tab === 'all') return split([['on', 'online'], ['off', 'offline']], (r) => { const st = presences.get(r.user.id); return st && st !== 'offline' ? 'on' : 'off'; });
  if (tab === 'pending') return split([['incoming', 'asking you'], ['outgoing', 'you asked']], (r) => r.type);
  return items.length ? [[tab, items]] : [];
}

export const counts = (rels) => ({
  friends: rels.filter((r) => r.type === 'friend').length,
  incoming: rels.filter((r) => r.type === 'incoming').length,
  blocked: rels.filter((r) => r.type === 'blocked').length,
});

// Applies a RELATIONSHIP_UPDATE `{ user, type }` to a Map keyed by user id.
export function applyUpdate(map, d) {
  if (!d || !d.user || d.user.id == null) return;
  if (d.type == null) map.delete(d.user.id);
  else map.set(d.user.id, { user: d.user, type: d.type, since: (map.get(d.user.id) || {}).since || new Date().toISOString() });
}

export const errorText = (e) => {
  if (!e) return 'Something went wrong.';
  if (e.status === 404) return 'No user with that name';
  if (e.error === 'invalid_target') return "You can't add yourself";
  if (e.error === 'already_friends') return 'You are already friends';
  if (e.status === 403) return 'You cannot send a request to that user';
  return e.message || 'Something went wrong.';
};

export function install(app) {
  app.loadStyle('features/relationships.css');
  app.addIcon('friends', 'M9 11a3 3 0 100-6 3 3 0 000 6zm7 1a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM3 19c0-3 2.7-5 6-5s6 2 6 5H3zm13-4.5c2.6 0 5 1.5 5 4.5h-4c0-1.8-.4-3.3-1-4.5z');
  const { h, state } = app;
  const rels = new Map();
  const revealed = new Set();
  let panel = null; let tab = 'all'; let note = '';

  const REL = '/api/users/@me/relationships';
  const list = () => [...rels.values()];
  const typeOf = (id) => rels.get(id)?.type ?? null;
  const refresh = () => { app.rerender('side'); app.rerender('messages'); app.rerender('members'); if (panel) paint(); };
  const fail = (e) => app.toast(errorText(e));

  async function act(method, id, body) {
    try { await app.request(method, `${REL}/${encodeURIComponent(id)}`, body); } catch (e) { fail(e); }
  }
  async function request(username) {
    try {
      const r = await app.request('POST', REL, { username });
      note = (r && r.type === 'friend' ? 'You are now friends with ' : 'Request sent to ') + username + '.';
      return null;
    } catch (e) { note = ''; return errorText(e); }
  }
  async function block(user) {
    const ok = await app.confirm({ title: `Block ${user.username}?`, text: 'They will no longer be able to send you friend requests or direct messages, and their messages will be collapsed.', confirmLabel: 'Block', danger: true });
    if (ok) await act('PUT', user.id, { type: 'blocked' });
  }

  app.provide('isBlocked', (userId) => typeOf(String(userId)) === 'blocked');

  /* ---------- the full panel ---------- */
  const isOnline = (id) => { const st = state.presences.get(id); return !!st && st !== 'offline'; };
  // a person's face, with their presence beside it for friends, as in the member list
  const face = (u, withPresence) => h('span', { class: 'fr-face' }, app.avatar(u, 'fr-av'),
    withPresence && h('span', { class: 'fr-pres dot dot-' + (state.presences.get(u.id) || 'offline'), 'aria-hidden': 'true' }));

  function row(r) {
    const u = r.user;
    // actions are words in the mono voice; the one that answers the row is marked, the rest stay quiet until the row is hovered or focused
    const btn = (label, fn, cls = '') => h('button', { class: 'fr-act ' + cls, type: 'button', onclick: fn, 'aria-label': `${label} ${u.username}` }, label.toLowerCase());
    const acts = {
      friend: () => [btn('Message', () => app.use('openDM')?.(u.id), 'go'), btn('Remove', () => act('DELETE', u.id), 'quiet'), btn('Block', () => block(u), 'quiet danger')],
      incoming: () => [btn('Accept', () => act('PUT', u.id, { type: 'friend' }), 'go mark'), btn('Decline', () => act('DELETE', u.id)), btn('Block', () => block(u), 'quiet danger')],
      outgoing: () => [btn('Cancel', () => act('DELETE', u.id))],
      blocked: () => [btn('Unblock', () => act('DELETE', u.id))],
    }[r.type]?.() || [];
    const sub = { friend: statusLabel(state.presences.get(u.id)).toLowerCase(), incoming: 'wants to be friends', outgoing: 'waiting for them', blocked: 'blocked' }[r.type];
    return h('li', { class: 'fr-row', 'data-user-id': u.id, 'data-type': r.type },
      face(u, r.type === 'friend'),
      h('div', { class: 'fr-who' }, h('span', { class: 'fr-name' }, app.displayName(u, {})), h('span', { class: 'fr-sub' }, sub)),
      h('div', { class: 'fr-acts' }, acts));
  }

  // an empty tab: a small drawing in the mark's language and a sentence that says what would fill it
  function empty(t) {
    const [glyph, text] = EMPTY[t];
    return h('div', { class: 'fr-empty', 'data-tab': t }, typeof app.markGlyph === 'function' ? app.markGlyph(glyph) : null, h('p', null, text));
  }

  function paint() {
    const body = panel?.body;
    if (!body) return;
    const focus = document.activeElement;
    const keep = focus && body.contains(focus) && focus.id ? focus.id : null;
    const all = list();
    const items = tabItems(all, tab, state.presences);
    const input = h('input', { id: 'fr-add-input', class: 'fr-input', type: 'text', maxlength: '100', placeholder: 'add a friend by username', 'aria-label': 'Add friend by username', autocomplete: 'off', spellcheck: 'false' });
    const err = h('p', { class: 'fr-msg', role: 'status' }, note);
    const add = async (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name) { err.textContent = 'Enter a username'; err.classList.add('bad'); return; }
      const bad = await request(name);
      if (bad) { err.textContent = bad; err.classList.add('bad'); return; }
      err.classList.remove('bad'); err.textContent = note; input.value = '';
    };
    const n = counts(all);
    const sent = all.filter((r) => r.type === 'outgoing').length;
    const tally = { all: n.friends, online: all.filter((r) => r.type === 'friend' && isOnline(r.user.id)).length, pending: n.incoming + sent, blocked: n.blocked };
    body.replaceChildren(
      h('form', { class: 'fr-add', onsubmit: add }, app.icon('friends'), input, h('button', { class: 'fr-send', type: 'submit' }, 'Send request')),
      err,
      h('div', { class: 'fr-tabs', role: 'tablist', 'aria-label': 'Friends' }, TABS.map(([id, label]) => h('button', {
        id: 'fr-tab-' + id, class: 'fr-tab' + (id === tab ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': String(id === tab),
        onclick: () => { tab = id; paint(); document.getElementById('fr-tab-' + id)?.focus(); },
      }, label, ' ', h('span', { class: 'fr-tab-n' + (id === 'pending' && n.incoming ? ' due' : '') }, String(tally[id]))))),
      items.length
        ? h('div', { class: 'fr-lists' }, sectionsOf(items, tab, state.presences).map(([head, rows]) => h('section', { class: 'fr-section' },
          h('h3', { class: 'fr-sect' }, head, h('span', null, String(rows.length))),
          h('ul', { class: 'fr-list' }, rows.map(row)))))
        : empty(tab));
    if (keep) document.getElementById(keep)?.focus();
  }

  function openFriends() {
    const handle = app.openPanel({ title: 'Friends', onClose: () => { if (panel === handle) { panel = null; note = ''; app.rerender('side'); } } });
    panel = handle;
    paint();
    app.rerender('side');
    document.getElementById('fr-add-input')?.focus();
  }
  // services for the direct-messages page: open the panel (optionally on a tab), the counts, and how you relate to someone
  app.provide('openFriends', (t) => { if (TABS.some(([id]) => id === t)) tab = t; openFriends(); });
  app.provide('friendCounts', () => ({ ...counts(list()), outgoing: list().filter((r) => r.type === 'outgoing').length }));
  app.provide('relationOf', (userId) => typeOf(userId));

  /* ---------- the @me entry (provided to the dms view) ---------- */
  app.provide('friendsSection', (container) => {
    const n = counts(list());
    const label = 'Friends' + (n.incoming ? `, ${n.incoming} pending request${n.incoming === 1 ? '' : 's'}` : '');
    container.append(h('div', { class: 'fr-entry' }, h('button', {
      class: 'chan fr-open' + (panel ? ' active' : ''), type: 'button', 'aria-label': label, 'aria-expanded': String(!!panel), onclick: openFriends,
    }, app.icon('friends'), h('span', { class: 'chan-name' }, 'Friends'),
    // waiting requests are marked with the highlighter; otherwise the count of friends, in the gutter voice
    n.incoming ? h('span', { class: 'fr-count', 'aria-hidden': 'true' }, n.incoming + ' new') : h('span', { class: 'fr-total', 'aria-hidden': 'true' }, String(n.friends)))));
  });

  /* ---------- member actions ---------- */
  const other = (m) => !!m && m.user.id !== state.me?.id;
  app.addMemberAction({
    id: 'friend', label: 'Add friend',
    when: (m) => other(m) && !['friend', 'outgoing', 'blocked', 'incoming'].includes(typeOf(m.user.id)),
    run: async (m) => { const bad = await request(m.user.username); app.toast(bad || 'Friend request sent'); },
  });
  app.addMemberAction({
    id: 'friend-accept', label: 'Accept friend request',
    when: (m) => other(m) && typeOf(m.user.id) === 'incoming',
    run: (m) => act('PUT', m.user.id, { type: 'friend' }),
  });
  app.addMemberAction({
    id: 'block', label: 'Block', danger: true,
    when: (m) => other(m) && typeOf(m.user.id) !== 'blocked',
    run: (m) => block(m.user),
  });
  app.addMemberAction({
    id: 'unblock', label: 'Unblock',
    when: (m) => other(m) && typeOf(m.user.id) === 'blocked',
    run: (m) => act('DELETE', m.user.id),
  });

  /* ---------- blocked messages ---------- */
  app.addMessageDecorator((m, { row: msgRow, before, after, text }) => {
    if (!m || !m.author || typeOf(m.author.id) !== 'blocked' || revealed.has(m.id)) return;
    for (const el of [before, after, text]) if (el) el.hidden = true;
    const show = h('button', {
      class: 'link fr-blocked', type: 'button',
      onclick: () => { revealed.add(m.id); app.rerender('messages'); },
    }, 'Blocked message — show');
    msgRow.append(show);
  });

  /* ---------- state ---------- */
  app.on('ready', (d) => {
    rels.clear();
    for (const r of Array.isArray(d && d.relationships) ? d.relationships : []) if (r && r.user) rels.set(r.user.id, r);
    refresh();
  });
  app.on('dispatch', (t, d) => {
    if (t !== 'RELATIONSHIP_UPDATE') return;
    applyUpdate(rels, d);
    if (d && d.type !== 'blocked') revealed.clear();
    refresh();
  });
  app.on('logout', () => { rels.clear(); revealed.clear(); panel?.close(); panel = null; tab = 'all'; note = ''; });
  app.on('guild-selected', () => { if (panel) panel.close(); });
}

function statusLabel(s) {
  return { online: 'Online', idle: 'Idle', dnd: 'Do not disturb' }[s] || 'Offline';
}

// Each empty tab: the glyph to draw and what would fill it.
const EMPTY = {
  all: ['none', 'No friends yet. A friend is common ground without a shared space: you can message each other from anywhere. Add someone by username above.'],
  online: ['friend', 'None of your friends are online right now.'],
  pending: ['start', 'No requests either way. The ones you send and receive wait here until they are answered.'],
  blocked: ['none', 'You have not blocked anyone. Blocked people cannot message you or send requests, and their messages are folded away.'],
};
