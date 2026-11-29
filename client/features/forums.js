// Forums (FEATURES.md 3.16.3): a forum channel view with guidelines, a new-post form, tag filters and post cards.
// A post is a thread channel; opening a card selects it and the threads client supplies the way back.

// ---- pure helpers (unit-tested in Node) ----

/** Pinned first, then by the chosen key (newest first), ties by numeric id descending. */
export function sortPosts(posts, sort) {
  const key = sort === 'created' ? 'created_at' : 'last_message_at';
  return [...posts].sort((a, b) => (b.pinned - a.pinned)
    || (Date.parse(b[key]) - Date.parse(a[key]))
    || (BigInt(b.id) > BigInt(a.id) ? 1 : BigInt(b.id) < BigInt(a.id) ? -1 : 0));
}

/** The list after one forum dispatch (t, d) for forum `forumId`; the tag filter is applied to inserts. */
export function applyPostEvent(posts, t, d, forumId, tagFilter = null) {
  if (t === 'FORUM_POST_DELETE') return d.forum_id === forumId ? posts.filter((p) => p.id !== d.id) : posts;
  if (t !== 'FORUM_POST_CREATE' && t !== 'FORUM_POST_UPDATE') return posts;
  const post = d && d.post;
  if (!post || post.forum_id !== forumId) return posts;
  const rest = posts.filter((p) => p.id !== post.id);
  if (tagFilter && !post.tag_ids.includes(tagFilter)) return rest;
  return [...rest, post];
}

export function replyLabel(n) {
  const c = Number(n) || 0;
  return c === 0 ? 'No replies' : c === 1 ? '1 reply' : `${c} replies`;
}

export function ago(iso, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60); if (m < 60) return `${m} min ago`;
  const hr = Math.floor(m / 60); if (hr < 24) return `${hr} h ago`;
  const d = Math.floor(hr / 24); return d < 30 ? `${d} d ago` : new Date(iso).toLocaleDateString();
}

/** Toggle a tag id in a selection (max 5); returns the new array. */
export function toggleTag(selected, id, max = 5) {
  if (selected.includes(id)) return selected.filter((t) => t !== id);
  return selected.length >= max ? selected : [...selected, id];
}

export function install(app) {
  app.loadStyle('features/forums.css');
  app.addIcon('forum', 'M4 5h16v10H9l-5 4V5zM8 9h8M8 12h5');
  app.addChannelType({ type: 'forum', label: 'Forum', icon: 'forum' });
  const { h } = app;
  const enc = encodeURIComponent;
  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Something went wrong.'); };
  const myId = () => app.state.me && app.state.me.id;

  const EMPTY = { guidelines: '', default_sort: 'activity', require_tag: false, tags: [] };
  const cache = new Map(); // forum id -> settings, kept current by FORUM_SETTINGS_UPDATE
  const settingsOf = (forumId, guild) => cache.get(forumId) || (guild && guild.forum_settings && guild.forum_settings[forumId]) || EMPTY;
  let view = null; // the live forum view: { channel, guild, seq, redraw(), reload(), settingsChanged() }

  const chip = (tag, extra) => h('span', { class: 'fo-tag' + (extra ? ' ' + extra : '') }, tag.emoji ? `${tag.emoji} ${tag.name}` : tag.name);

  /* ---- post menu ---- */
  function editPost(post, forum) {
    const tags = settingsOf(forum.id, view && view.guild).tags;
    const fields = [{ name: 'name', label: 'Title', value: post.name, maxlength: 100 },
      ...tags.map((t) => ({ name: 'tag_' + t.id, label: t.emoji ? `${t.emoji} ${t.name}` : t.name, type: 'checkbox', value: post.tag_ids.includes(t.id) }))];
    return app.dialog({
      title: 'Edit post', submitLabel: 'Save', fields,
      onSubmit: async (v) => {
        const body = { tag_ids: tags.filter((t) => v['tag_' + t.id]).map((t) => t.id) };
        if (v.name && v.name !== post.name) body.name = v.name;
        await app.request('PATCH', `/api/posts/${enc(post.id)}`, body);
      },
    });
  }
  function postMenu(anchor, post, forum, guild) {
    const mod = !!app.can('manage_threads', guild);
    const own = post.creator.id === myId();
    const items = [];
    if (mod || own) items.push({ label: 'Edit', run: () => editPost(post, forum).catch(fail) });
    if (mod) items.push({ label: post.pinned ? 'Unpin' : 'Pin', run: () => app.request('PATCH', `/api/posts/${enc(post.id)}`, { pinned: !post.pinned }).catch(fail) });
    if (mod || own) {
      items.push({
        label: 'Delete', danger: true,
        run: async () => {
          if (await app.confirm({ kicker: 'delete the post', tile: 'trash', title: `Delete “${post.name}”?`, text: 'Its replies go with it, for everyone.', confirmLabel: 'Delete post', danger: true })) {
            await app.request('DELETE', `/api/posts/${enc(post.id)}`).catch(fail);
          }
        },
      });
    }
    if (items.length) app.menu(anchor, items);
  }

  function openPost(post, forum) {
    app.upsertChannel({ id: post.id, guild_id: forum.guild_id, name: post.name, position: 0, type: 'thread', parent_id: forum.id });
    app.selectChannel(post.id);
  }

  /* ---- the view ---- */
  function render(container, channel, guild) {
    const seq = (view ? view.seq : 0) + 1;
    const st = { posts: [], sort: null, tag: null, loaded: false, error: false, formOpen: false, selected: [] };
    const tagsOf = () => settingsOf(channel.id, guild).tags;
    const sortNow = () => st.sort || settingsOf(channel.id, guild).default_sort;

    const guidelines = h('div', { class: 'fo-guidelines' });
    const toolbar = h('div', { class: 'fo-toolbar' });
    const formHost = h('div', { class: 'fo-form-host' });
    const list = h('div', { class: 'fo-list', role: 'list', 'aria-live': 'polite' });
    const listHead = h('div', { class: 'st-sub fo-sub' }, 'posts');
    container.classList.add('fo-view');
    container.replaceChildren(guidelines, toolbar, formHost, listHead, list);

    const drawGuidelines = () => {
      const g = settingsOf(channel.id, guild).guidelines;
      guidelines.hidden = !g;
      guidelines.replaceChildren(g ? h('h3', null, 'Guidelines') : '', g ? h('p', null, g) : '');
    };

    let newBtn;
    const drawToolbar = () => {
      const tags = tagsOf();
      if (st.tag && !tags.some((t) => t.id === st.tag)) st.tag = null;
      newBtn = h('button', { class: 'st-make fo-new', type: 'button', onclick: () => toggleForm(true) }, app.icon('plus'), 'New post');
      const sortSel = h('select', { id: 'fo-sort-' + channel.id, 'aria-label': 'Sort posts', onchange: (e) => { st.sort = e.target.value; reload(); } },
        h('option', { value: 'activity' }, 'Recent activity'), h('option', { value: 'created' }, 'Newest first'));
      sortSel.value = sortNow();
      toolbar.replaceChildren(newBtn, h('label', { class: 'fo-sort' }, h('span', null, 'sort'), h('span', { class: 'select' }, sortSel)),
        h('div', { class: 'fo-filters', role: 'group', 'aria-label': 'Filter by tag' }, tags.map((t) => h('button', {
          class: 'fo-tag fo-filter', type: 'button', 'aria-pressed': String(st.tag === t.id),
          onclick: () => { st.tag = st.tag === t.id ? null : t.id; drawToolbar(); reload(); },
        }, t.emoji ? `${t.emoji} ${t.name}` : t.name))));
    };

    function toggleForm(open) {
      st.formOpen = open;
      formHost.replaceChildren();
      if (!open) { newBtn && newBtn.focus(); return; }
      const settings = settingsOf(channel.id, guild);
      st.selected = [];
      const title = h('input', { id: 'fo-title', type: 'text', maxlength: 100, autocomplete: 'off', required: true });
      const body = h('textarea', { id: 'fo-body', rows: 5, maxlength: 2000, required: true });
      const err = h('p', { class: 'form-error', role: 'alert' });
      const tagBox = h('div', { class: 'fo-filters', role: 'group', 'aria-label': 'Tags' });
      const drawTags = () => tagBox.replaceChildren(...settings.tags.map((t) => h('button', {
        class: 'fo-tag fo-filter', type: 'button', 'aria-pressed': String(st.selected.includes(t.id)),
        onclick: () => { st.selected = toggleTag(st.selected, t.id); drawTags(); },
      }, t.emoji ? `${t.emoji} ${t.name}` : t.name)));
      drawTags();
      const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Post');
      const head = h('div', { class: 'fo-form-head' }, h('span', { class: 'st-kicker' }, 'new post · #' + channel.name));
      const form = h('form', {
        class: 'fo-form', onkeydown: (e) => { if (e.key === 'Escape') { e.stopPropagation(); toggleForm(false); } },
        onsubmit: async (e) => {
          e.preventDefault();
          if (settings.require_tag && !st.selected.length) { err.textContent = 'Pick at least one tag.'; return; }
          submit.disabled = true; err.textContent = '';
          try {
            const post = await app.request('POST', `/api/channels/${enc(channel.id)}/posts`, { name: title.value, content: body.value, tag_ids: st.selected });
            st.formOpen = false; formHost.replaceChildren();
            if (post) openPost(post, channel);
          } catch (ex) { err.textContent = (ex && ex.message) || 'Could not create the post.'; submit.disabled = false; }
        },
      },
      head,
      h('label', { class: 'field', for: 'fo-title' }, h('span', null, 'Title'), title),
      h('label', { class: 'field', for: 'fo-body' }, h('span', null, 'Message'), body),
      settings.tags.length ? h('div', { class: 'field' }, h('span', null, settings.require_tag ? 'Tags (pick at least one, up to 5)' : 'Tags (up to 5)'), tagBox) : '',
      err,
      h('div', { class: 'fo-form-actions' }, h('button', { class: 'st-word', type: 'button', onclick: () => toggleForm(false) }, 'Cancel'), submit));
      formHost.append(form);
      title.focus();
    }

    const card = (post) => {
      const tagMap = new Map(tagsOf().map((t) => [t.id, t]));
      const mine = post.tag_ids.map((id) => tagMap.get(id)).filter(Boolean);
      const more = app.can('manage_threads', guild) || post.creator.id === myId();
      return h('div', { class: 'fo-card' + (post.pinned ? ' pinned' : ''), role: 'listitem' },
        h('button', { class: 'fo-card-main', type: 'button', onclick: () => openPost(post, channel) },
          h('span', { class: 'fo-card-title' }, post.pinned ? h('span', { class: 'fo-pin' }, 'Pinned') : '', post.name),
          mine.length ? h('span', { class: 'fo-card-tags' }, mine.map((t) => chip(t))) : '',
          post.first_message ? h('span', { class: 'fo-card-preview' }, post.first_message.content) : '',
          h('span', { class: 'fo-card-meta' }, `${post.creator.username} · ${replyLabel(post.message_count)} · active ${ago(post.last_message_at)}`)),
        more ? h('button', { class: 'icon-btn fo-card-menu', type: 'button', title: 'Post options', 'aria-label': `Options for ${post.name}`, onclick: (e) => postMenu(e.currentTarget, post, channel, guild) }, '⋯') : '');
    };

    const drawList = () => {
      listHead.textContent = 'posts';
      if (!st.loaded) { list.replaceChildren(app.ruled('rows', 'Loading posts')); return; }
      if (st.error) { list.replaceChildren(h('p', { class: 'slot-empty fo-empty' }, 'Posts could not be loaded.')); return; }
      const posts = sortPosts(st.posts, sortNow());
      if (posts.length) listHead.textContent = 'posts · ' + posts.length;
      list.replaceChildren(...(posts.length ? posts.map(card) : [h('p', { class: 'slot-empty fo-empty' }, st.tag ? 'No posts with this tag.' : 'No posts yet. Start the first one with New post.')]));
    };

    async function reload() {
      const mine = ++st.req;
      const q = new URLSearchParams({ sort: sortNow(), limit: '50' });
      if (st.tag) q.set('tag_id', st.tag);
      try {
        const r = await app.request('GET', `/api/channels/${enc(channel.id)}/posts?${q}`);
        if (view && view.seq === seq && mine === st.req) { st.posts = (r && r.posts) || []; st.loaded = true; st.error = false; drawList(); }
      } catch { if (view && view.seq === seq && mine === st.req) { st.loaded = true; st.error = true; drawList(); } }
    }
    st.req = 0;

    async function loadSettings() {
      try {
        const s = await app.request('GET', `/api/channels/${enc(channel.id)}/forum`);
        if (s && view && view.seq === seq) { cache.set(channel.id, s); drawGuidelines(); drawToolbar(); drawList(); }
      } catch { /* the guild payload settings stay in use */ }
    }

    view = {
      seq, channel, guild,
      onDispatch(t, d) {
        if (t === 'FORUM_SETTINGS_UPDATE') {
          if (d.forum_id !== channel.id) return;
          cache.set(channel.id, { guidelines: d.guidelines, default_sort: d.default_sort, require_tag: d.require_tag, tags: d.tags });
          drawGuidelines(); drawToolbar(); drawList();
        } else if (/^FORUM_POST_/.test(t)) {
          st.posts = applyPostEvent(st.posts, t, d, channel.id, st.tag);
          if (st.loaded) drawList();
        }
      },
    };
    drawGuidelines(); drawToolbar(); drawList();
    loadSettings().then(reload);
    return () => { if (view && view.seq === seq) view = null; container.classList.remove('fo-view'); };
  }
  app.addChannelView('forum', { render });

  app.on('dispatch', (t, d) => {
    if (!view || !d) return;
    if (t === 'FORUM_SETTINGS_UPDATE' || /^FORUM_POST_/.test(t)) view.onDispatch(t, d);
  });
  app.on('dispatch', (t, d) => { // drop cached settings of a deleted forum
    if (t === 'CHANNEL_DELETE' && d && cache.has(d.id)) cache.delete(d.id);
  });

  /* ---- forum settings dialog ---- */
  async function forumSettings(channel, guild) {
    let cur;
    try { cur = await app.request('GET', `/api/channels/${enc(channel.id)}/forum`); } catch (e) { fail(e); return; }
    cur = cur || EMPTY;
    const rows = cur.tags.map((t) => ({ id: t.id, emoji: t.emoji || '', name: t.name }));
    const fields = [
      { name: 'guidelines', label: 'Guidelines', type: 'textarea', value: cur.guidelines, maxlength: 1000, rows: 4 },
      { name: 'default_sort', label: 'Default sort', type: 'select', value: cur.default_sort, options: [{ value: 'activity', label: 'Recent activity' }, { value: 'created', label: 'Newest first' }] },
      { name: 'require_tag', label: 'Require a tag on new posts', type: 'checkbox', value: cur.require_tag },
    ];
    await app.dialog({
      title: `Forum settings for ${channel.name}`, submitLabel: 'Save', fields,
      content: (box) => {
        const wrap = h('div', { class: 'fo-tag-editor' });
        const draw = () => {
          wrap.replaceChildren(h('span', { class: 'fo-tag-editor-title' }, 'Tags (up to 20)'),
            ...rows.map((r, i) => h('div', { class: 'fo-tag-row' },
              h('input', { type: 'text', value: r.emoji, maxlength: 8, size: 3, 'aria-label': `Tag ${i + 1} emoji`, oninput: (e) => { r.emoji = e.target.value.trim(); } }),
              h('input', { type: 'text', value: r.name, maxlength: 20, 'aria-label': `Tag ${i + 1} name`, oninput: (e) => { r.name = e.target.value; } }),
              h('button', { class: 'btn', type: 'button', 'aria-label': `Remove tag ${i + 1}`, onclick: () => { rows.splice(i, 1); draw(); } }, 'Remove'))),
            rows.length < 20 ? h('button', { class: 'btn', type: 'button', onclick: () => { rows.push({ id: null, emoji: '', name: '' }); draw(); wrap.querySelectorAll('.fo-tag-row')[rows.length - 1]?.querySelectorAll('input')[1]?.focus(); } }, 'Add tag') : '');
        };
        draw(); box.append(wrap);
      },
      onSubmit: async (v) => {
        const tags = rows.filter((r) => r.name.trim()).map((r) => ({ ...(r.id ? { id: r.id } : {}), name: r.name.trim(), emoji: r.emoji || null }));
        await app.request('PUT', `/api/channels/${enc(channel.id)}/forum`, { guidelines: v.guidelines, default_sort: v.default_sort, require_tag: !!v.require_tag, tags });
      },
    });
  }
  app.addChannelMenuItem({
    id: 'forum-settings', label: 'Forum settings…',
    when: (c, g) => c.type === 'forum' && !!g && !!app.can('manage_channels', g),
    run: (c, g) => forumSettings(c, g),
  });

  app.on('logout', () => { view = null; cache.clear(); });
}
