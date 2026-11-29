// Direct messages (FEATURES.md 3.1, 3.15.4): the `@me` rail view, "Message" member action, group DMs and provide('openDM').

const idKey = (v) => (/^\d{1,19}$/.test(String(v)) ? BigInt(v) : 0n);

// DM channels, most recent activity first. `last` maps channel id -> latest message id seen live;
// otherwise the channel's own last_message_id, otherwise its id (a new DM counts from its creation).
export function openOrder(dms, last = new Map()) {
  const key = (c) => idKey(last.get(c.id) ?? c.last_message_id ?? c.id);
  return [...dms].sort((a, b) => { const x = key(a); const y = key(b); return x < y ? 1 : x > y ? -1 : 0; });
}

// People who can go in a group: members of your guilds and people you already message, minus yourself and `exclude`.
export function groupCandidates(guilds, dms, meId, exclude = []) {
  const skip = new Set([String(meId), ...exclude.map(String)]);
  const seen = new Map();
  const take = (u) => { if (u && u.id != null && !skip.has(String(u.id)) && !seen.has(u.id)) seen.set(u.id, u); };
  for (const g of guilds) for (const m of g.members || []) take(m.user);
  for (const c of dms) for (const u of c.recipients || []) take(u);
  return [...seen.values()].sort((a, b) => String(a.username).localeCompare(String(b.username)));
}

// A group shows its name, else the people in it (`fallback`, the core title).
export const groupTitle = (c, fallback) => (c && c.name) || fallback;

// Text for a failed group request, or null for the generic message.
export function groupErrorText(e) {
  if (e && e.error === 'too_many_recipients') return 'A group has at most 10 people';
  if (e && e.error === 'invalid_name') return 'Group names have at most 100 characters';
  if (e && e.status === 403 && e.error === 'forbidden') return 'You can only add people you share a space with or are friends with';
  return null;
}

// Text for a failed "new message" request (the generic wording talks about invite codes).
export function dmErrorText(e) {
  if (e && e.status === 403 && e.error === 'blocked') return "You can't message this person";
  if (e && e.status === 404) return 'No user with that name';
  if (e && e.status === 403) return 'You can only message people you share a space with';
  if (e && e.status === 400 && e.error === 'invalid_recipient') return "You can't message yourself";
  return null;
}

export function install(app) {
  app.loadStyle('features/dms.css');
  app.addIcon('dm', 'M4 5h16v11H9l-5 4V5z');
  app.addIcon('group', 'M9 11a3 3 0 100-6 3 3 0 000 6zm7 0a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM3 19c0-3 2.7-5 6-5s6 2 6 5H3zm13-4.5c2.8 0 5 1.6 5 4.5h-4.5c0-1.8-.4-3.3-1.5-4.5z');
  const { h, state } = app;
  const last = new Map();

  const dms = () => [...state.channels.values()].filter((c) => c.type === 'dm');
  const isGroup = (c) => !!c && c.type === 'dm' && c.owner_id != null;
  const other = (c) => {
    const people = Array.isArray(c.recipients) ? c.recipients : [];
    return people.find((u) => u.id !== state.me?.id) || people[0] || null;
  };
  const nameOf = (u) => (typeof app.displayName === 'function' ? app.displayName(u) : u.username);
  const fail = (e) => app.toast((e && e.message) || 'Could not open that conversation.');
  const refresh = () => { app.rerender('side'); app.rerender('header'); };
  const withText = (e) => {
    const t = groupErrorText(e);
    return t ? Object.assign(new Error(t), { status: e.status, error: 'grp_error' }) : e;
  };

  async function post(body) {
    const channel = await app.request('POST', '/api/dms', body);
    if (!channel || channel.id == null) throw new Error('Could not open that conversation.');
    app.upsertChannel(channel);
    return channel;
  }

  async function openDM(userId) {
    try {
      const channel = await post({ user_id: userId });
      await app.selectChannel(channel.id);
    } catch (e) { fail(e); }
  }
  app.provide('openDM', openDM);

  // People you could write to, as ruled rows under a mono head: a press fills the name and opens the conversation.
  const PEOPLE_SHOWN = 5;
  function peopleRows(dlg, input, people) {
    const head = h('div', { class: 'dm-pick-head' });
    const list = h('ul', { class: 'dm-pick' });
    const paint = () => {
      const q = input.value.trim().replace(/^@/, '').toLowerCase();
      const hits = people.filter((u) => !q || String(u.username).toLowerCase().includes(q) || String(nameOf(u)).toLowerCase().includes(q));
      head.textContent = hits.length ? (q ? 'matches' : 'people you can write to') : people.length ? 'no one by that name here' : 'no one to write to yet';
      list.replaceChildren(...hits.slice(0, PEOPLE_SHOWN).map((u) => h('li', null, h('button', {
        class: 'dm-pick-row', type: 'button', 'data-user-id': u.id,
        onclick: () => { input.value = u.username; dlg.querySelector('form').requestSubmit(); },
      }, app.avatar(u, 'dm-pick-av'), h('span', { class: 'dm-pick-name' }, nameOf(u)), nameOf(u) !== u.username && h('span', { class: 'dm-pick-handle' }, '@' + u.username)))));
    };
    input.addEventListener('input', paint);
    paint();
    return h('div', { class: 'dm-pick-wrap' }, head, list);
  }

  async function newMessage() {
    let channel = null;
    const people = groupCandidates([...state.guilds.values()], dms(), state.me?.id, []);
    const values = await app.dialog({
      kicker: 'direct message', tile: 'dm', title: 'New message', text: 'Write to someone you share a space with, or a friend.',
      fields: [{ name: 'username', label: 'Username', maxlength: 100, placeholder: 'username', prefix: '@' }],
      content: (box, dlg) => peopleRows(dlg, dlg.querySelector('input[name="username"]'), people),
      submitLabel: 'Open',
      onSubmit: async (v) => {
        const username = String(v.username ?? '').trim().replace(/^@/, '');
        if (!username) throw Object.assign(new Error('Enter a username'), { status: 400, error: 'dm_username' });
        try { channel = await post({ username }); } catch (e) {
          const text = dmErrorText(e);
          throw text ? Object.assign(new Error(text), { status: e.status, error: 'dm_error' }) : e;
        }
      },
    });
    if (values && channel) app.selectChannel(channel.id).catch(fail);
  }

  // Checklist dialog: pick `min`..`max` people (and optionally name the group); `run(ids, name)` makes the request.
  async function pickPeople({ title, text, exclude = [], min, max, named, submitLabel, run }) {
    const people = groupCandidates([...state.guilds.values()], dms(), state.me?.id, exclude);
    const chosen = new Set();
    const count = h('p', { class: 'grp-count', 'aria-live': 'polite' });
    const showCount = () => { count.textContent = chosen.size + ' of ' + max + ' selected'; };
    const rows = people.map((u) => {
      const box = h('input', { type: 'checkbox', id: 'grp-pick-' + u.id });
      box.addEventListener('change', () => {
        if (box.checked && chosen.size >= max) { box.checked = false; return; }
        if (box.checked) chosen.add(u.id); else chosen.delete(u.id);
        showCount();
      });
      return h('li', { class: 'grp-row', 'data-name': (String(u.username) + ' ' + String(nameOf(u))).toLowerCase() },
        h('label', { for: box.id }, app.avatar(u, 'grp-av'), h('span', { class: 'grp-row-name' }, nameOf(u)),
          nameOf(u) !== u.username && h('span', { class: 'grp-row-handle' }, '@' + u.username), box));
    });
    const filter = h('input', {
      type: 'search', 'aria-label': 'Filter people', placeholder: 'Filter people', class: 'grp-filter',
      oninput: () => {
        const f = filter.value.trim().toLowerCase();
        for (const li of rows) li.hidden = !!f && !li.dataset.name.includes(f);
      },
    });
    showCount();
    const values = await app.dialog({
      kicker: named ? 'group message' : 'add to the group', tile: 'group', title, text, submitLabel,
      fields: named ? [{ name: 'name', label: 'Group name', maxlength: 100, placeholder: 'tea club', hint: 'Optional. Without one, the group is called by its people.' }] : [],
      content: (box) => box.append(
        h('div', { class: 'grp-pick-head' }, h('span', null, 'people'), count),
        ...(people.length ? [filter, h('ul', { class: 'grp-list' }, rows)] : [h('p', { class: 'dm-empty' }, 'No one to pick yet. Join a space or message someone first.')]),
      ),
      onSubmit: async (v) => {
        if (chosen.size < min) throw Object.assign(new Error('Pick at least ' + min + (min === 1 ? ' person' : ' people')), { status: 400, error: 'grp_pick' });
        try { await run([...chosen], v.name || ''); } catch (e) { throw withText(e); }
      },
    });
    return values !== null;
  }

  const newGroup = () => pickPeople({
    title: 'New group', text: 'Two to nine people you share a space with or are friends with, in one conversation.', min: 2, max: 9, named: true, submitLabel: 'Create',
    run: async (user_ids, name) => {
      const channel = await app.request('POST', '/api/dms', name ? { user_ids, name } : { user_ids });
      app.upsertChannel(channel);
      app.selectChannel(channel.id).catch(fail);
    },
  });

  async function addPeople(c) {
    const room = 10 - (c.recipients || []).length;
    if (room < 1) { app.toast('This group is full (10 people)'); return; }
    await pickPeople({
      title: 'Add people', text: 'People you share a space with or are friends with.', exclude: (c.recipients || []).map((u) => u.id), min: 1, max: room, submitLabel: 'Add',
      run: async (ids) => { for (const id of ids) await app.request('PUT', `/api/dms/${c.id}/recipients/${id}`); },
    });
    refresh();
  }

  async function renameGroup(c) {
    const values = await app.dialog({
      title: 'Group name', fields: [{ name: 'name', label: 'Name', maxlength: 100, value: c.name || '' }], submitLabel: 'Save',
      onSubmit: async (v) => {
        try { app.upsertChannel(await app.request('PATCH', `/api/dms/${c.id}`, { name: v.name })); } catch (e) { throw withText(e); }
      },
    });
    if (values) refresh();
  }

  async function removePerson(c, u, self) {
    const ok = await app.confirm({
      title: self ? 'Leave group' : 'Remove from group',
      text: self ? 'You will no longer see this conversation.' : `Remove ${u.username} from this group?`,
      confirmLabel: self ? 'Leave' : 'Remove', danger: true,
    });
    if (!ok) return;
    try { await app.request('DELETE', `/api/dms/${c.id}/recipients/${u.id}`); } catch (e) { fail(e); }
  }

  // Members of the open group DM, with rename / add / remove / leave.
  function groupPanel(c) {
    const me = state.me?.id;
    const owner = c.owner_id === me;
    const people = Array.isArray(c.recipients) ? c.recipients : [];
    // a list with words for actions, in the gutter voice: no wall of buttons
    const act = (label, run, cls = '') => h('button', { class: 'grp-act ' + cls, type: 'button', onclick: run }, label);
    return h('section', { class: 'grp-panel', 'aria-label': 'Group members' },
      h('div', { class: 'grp-head' },
        h('h3', null, groupTitle(c, 'Group')),
        h('span', { class: 'grp-n' }, people.length + ' of 10')),
      h('ul', { class: 'grp-members' }, people.map((u) => h('li', { class: 'grp-member', 'data-user-id': u.id },
        app.avatar(u, 'grp-av'),
        h('span', { class: 'grp-name' }, u.id === me ? nameOf(u) + ' (you)' : nameOf(u)),
        u.id === c.owner_id && h('span', { class: 'tag tag-owner' }, 'owner'),
        owner && u.id !== me && h('button', { class: 'grp-x', type: 'button', title: 'Remove ' + u.username, 'aria-label': 'Remove ' + u.username, onclick: () => removePerson(c, u, false) }, app.icon('close'))))),
      h('div', { class: 'grp-actions' },
        act('rename', () => renameGroup(c)),
        owner && people.length < 10 && act('add people', () => addPeople(c)),
        act('leave group', () => removePerson(c, state.me, true), 'danger')));
  }

  app.registerView('@me', {
    railItem: { label: 'Direct messages', icon: 'dm', badge: () => dms().some((c) => state.unread.has(c.id)) },
    title: () => 'Direct messages',
    renderSide(box) {
      const list = openOrder(dms(), last);
      const friends = app.use('friendsSection'); // the relationships feature plugs its Friends entry in here
      if (typeof friends === 'function') {
        const slot = h('div', { class: 'dm-friends' });
        box.append(slot);
        try { friends(slot); } catch (e) { console.error('[parley]', e); }
      }
      const current = state.channels.get(state.channelId);
      box.append(
        // the two ways to make a conversation, drawn as empty dashed slots like the rail's create button
        h('div', { class: 'dm-head' },
          h('button', { class: 'dm-new', type: 'button', 'aria-label': 'New message', title: 'New message', onclick: newMessage }, app.icon('dm'), h('span', null, 'Message')),
          h('button', { class: 'dm-new', type: 'button', 'aria-label': 'New group', title: 'New group', onclick: newGroup }, app.icon('group'), h('span', null, 'Group'))),
        h('h3', { class: 'dm-label' }, 'conversations', list.length > 0 && h('span', null, String(list.length))),
        list.length === 0 ? emptyList() : h('ul', { class: 'dm-list' }, list.map(rowOf)),
      );
      if (isGroup(current)) box.append(groupPanel(current));
    },
    renderEmpty: () => page(),
  });

  // A person's face with their presence; a group's face is two of its people overlapping, the mark's two voices.
  const presence = (u) => (typeof app.statusOf === 'function' ? app.statusOf(u.id) : state.presences.get(u.id)) || 'offline';
  function faceOf(c) {
    const others = (Array.isArray(c.recipients) ? c.recipients : []).filter((u) => u.id !== state.me?.id);
    if (isGroup(c)) {
      const two = others.slice(0, 2);
      return h('span', { class: 'dm-pair' + (two.length < 2 ? ' one' : '') }, two.map((u) => app.avatar(u, 'dm-av')));
    }
    const who = other(c);
    return who && h('span', { class: 'dm-face' }, app.avatar(who, 'dm-av'),
      h('span', { class: 'dm-pres dot dot-' + presence(who), 'aria-hidden': 'true' }));
  }

  function rowOf(c) {
    const group = isGroup(c);
    const unread = state.unread.has(c.id) && c.id !== state.channelId;
    const active = c.id === state.channelId;
    const name = group ? groupTitle(c, app.channelTitle(c)) : app.channelTitle(c);
    return h('li', null, h('button', {
      class: 'chan dm-item' + (active ? ' active' : '') + (unread ? ' unread' : '') + (group ? ' is-group' : ''), type: 'button', 'data-channel-id': c.id,
      'aria-current': active ? 'page' : null, onclick: () => app.selectChannel(c.id),
    },
    faceOf(c),
    h('span', { class: 'chan-name' }, name),
    group && h('span', { class: 'dm-n', 'aria-label': (c.recipients || []).length + ' people' }, String((c.recipients || []).length)),
    unread && h('span', { class: 'badge', role: 'img', 'aria-label': 'unread' })));
  }

  // No conversations yet: ghosts of who they could be with, and the rule that decides it.
  function emptyList() {
    const note = 'No conversations yet. Kith opens one with anyone you share a space with or have added as a friend.';
    if (typeof app.ghostList !== 'function') return h('p', { class: 'dm-empty' }, note);
    return app.ghostList({
      cls: 'dm-ghost', note,
      rows: [['someone from a space', 'person'], ['a friend', 'person'], ['a small group, named', 'person']],
    });
  }

  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const listText = (names) => (names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]);
  const initialsOf = (u) => (typeof app.initials === 'function' ? app.initials(nameOf(u)) : String(nameOf(u)).slice(0, 2).toUpperCase());

  // The DM page with nothing open, in the welcome's language: with conversations, the pair and a way back into the
  // latest; without, your voice alone and the two ways to find someone.
  function page() {
    if (typeof app.page !== 'function' || !state.me) return null;
    const list = openOrder(dms(), last);
    const fc = app.use('friendCounts')?.() || { friends: 0, incoming: 0 };
    const openFriends = app.use('openFriends');
    const kicker = [plural(list.length, 'conversation', 'conversations'), plural(fc.friends, 'friend', 'friends')];
    if (fc.incoming) kicker.push(plural(fc.incoming, 'request', 'requests'));
    const requests = fc.incoming > 0 && typeof openFriends === 'function' && {
      kind: 'friend', data: 'requests', title: plural(fc.incoming, 'friend request', 'friend requests') + ' waiting',
      desc: 'Answer them in Friends.', run: () => openFriends('pending'),
    };
    const recent = list[0];
    if (recent) {
      const group = isGroup(recent);
      const name = group ? groupTitle(recent, app.channelTitle(recent)) : app.channelTitle(recent);
      const them = group ? (typeof app.initials === 'function' ? app.initials(name) : name.slice(0, 2)) : initialsOf(other(recent) || {});
      return app.page({
        id: 'dm-page-title', cls: 'dm-page',
        art: app.markArt({ you: initialsOf(state.me), them, mode: 'pair', label: `Your speech bubble overlapping with ${name}: the common ground of a conversation.` }),
        kicker, title: 'Pick up where you left off.',
        copy: 'A conversation here is just the two of you, or a small group you named. Nobody else in your spaces can read it.',
        // three ways at most, so the page fits: waiting requests take the place of "new group" (the sidebar keeps both)
        ways: [
          { kind: group ? 'group' : 'resume', data: 'resume', title: (group ? 'Back to ' : 'Continue with ') + name, desc: 'Your most recent conversation.', run: () => app.selectChannel(recent.id).catch(fail) },
          requests,
          { kind: 'start', data: 'message', title: 'New message', desc: 'Write to someone you share a space with, or a friend.', run: newMessage },
          !requests && { kind: 'group', data: 'group', title: 'New group', desc: 'Two to nine people in one conversation, with a name if you like.', run: newGroup },
        ].filter(Boolean),
      });
    }
    return app.page({
      id: 'dm-page-title', cls: 'dm-page',
      art: app.markArt({ you: initialsOf(state.me), label: 'Your speech bubble on its own: no conversation yet.' }),
      kicker, title: 'Conversations start with two.',
      copy: 'A direct message is you and one other person, or a small named group. Kith opens one with anyone you share a space with or have added as a friend.',
      ways: [
        requests,
        { kind: 'start', data: 'message', title: 'New message', desc: state.guilds.size ? 'Write to someone you share a space with.' : 'Write to a friend, once you have one.', run: newMessage },
        typeof openFriends === 'function' && { kind: 'friend', data: 'friend', title: 'Add a friend', desc: 'Send a request by username. Friends can write to each other from anywhere.', run: () => openFriends('all') },
      ].filter(Boolean),
    });
  }

  // The top of a conversation: the two of you drawn as the mark, and what you have in common. A group lists its people.
  app.provide('conversationStart', (c, has) => {
    if (typeof app.markArt !== 'function') return null;
    const others = (Array.isArray(c.recipients) ? c.recipients : []).filter((u) => u.id !== state.me?.id);
    if (isGroup(c)) {
      const title = groupTitle(c, app.channelTitle(c));
      return h('div', { class: 'start dm-start is-group' },
        h('div', { class: 'dm-stack', 'aria-hidden': 'true' }, app.avatar(state.me, 'dm-stack-av'), others.slice(0, 5).map((u) => app.avatar(u, 'dm-stack-av'))),
        h('h3', null, title),
        h('p', null, (has ? 'The start of a conversation between ' : 'Nothing said yet between ') + listText(['you', ...others.map(nameOf)]) + '.'));
    }
    const who = others[0];
    if (!who) return null;
    const theirs = nameOf(who);
    const spaces = [...state.guilds.values()].filter((g) => (g.members || []).some((m) => m.user?.id === who.id)).map((g) => g.name);
    const friend = app.use('relationOf')?.(who.id) === 'friend';
    const chips = [friend && h('span', { class: 'dm-chip is-friend' }, 'friends'), ...spaces.map((n) => h('span', { class: 'dm-chip' }, n))].filter(Boolean);
    return h('div', { class: 'start dm-start' },
      app.markArt({ you: initialsOf(state.me), them: initialsOf(who), mode: 'pair', cls: 'dm-start-art', label: `Your speech bubble and ${theirs}'s, overlapping.` }),
      h('h3', null, theirs),
      h('p', null, has ? `This is the start of your conversation with ${theirs}.` : `Nothing said yet. Write the first line to ${theirs} below.`),
      h('p', { class: 'dm-common' }, h('span', { class: 'dm-common-label' }, 'common ground'),
        chips.length ? chips : h('span', { class: 'dm-chip is-none' }, 'nothing shared yet')));
  });

  app.addMemberAction({
    id: 'dm', label: 'Message',
    when: (member) => !!member && member.user.id !== state.me?.id,
    run: (member) => openDM(member.user.id),
  });

  app.on('ready', (d) => {
    const mine = Array.isArray(d && d.dms) ? d.dms : [];
    const keep = new Set(mine.map((c) => c.id));
    for (const c of dms()) if (!keep.has(c.id)) app.removeChannel(c.id);
    for (const c of mine) { last.delete(c.id); app.upsertChannel(c); }
  });

  app.on('dispatch', (t, d) => {
    if (!d) return;
    if (t === 'CHANNEL_CREATE' && d.type === 'dm') { app.rerender('side'); app.rerender('rail'); }
    else if (t === 'CHANNEL_RECIPIENT_ADD' || t === 'CHANNEL_RECIPIENT_REMOVE') {
      const c = state.channels.get(d.channel_id);
      if (!c || !d.user) return;
      const rest = (c.recipients || []).filter((u) => u.id !== d.user.id);
      app.upsertChannel({ ...c, recipients: t === 'CHANNEL_RECIPIENT_ADD' ? [...rest, d.user] : rest });
      refresh();
    } else if (t === 'MESSAGE_CREATE' && state.channels.get(d.channel_id)?.type === 'dm') {
      last.set(d.channel_id, d.id);
      app.rerender('side');
    }
  });

  app.on('logout', () => last.clear());
}
