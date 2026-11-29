// Read states (FEATURES.md 3.15.1, 3.15.14): server-backed unread dots and mention badges, a "New messages" divider,
// a "Jump to unread" pill, Escape and a channel menu item to mark a channel read. Ids are decimal strings.

const ID = /^\d{1,19}$/;

/** Compare two decimal-string message ids; junk sorts as 0. */
export function cmpId(a, b) {
  const x = ID.test(String(a)) ? BigInt(a) : 0n;
  const y = ID.test(String(b)) ? BigInt(b) : 0n;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Read state and newest message id per channel. DOM-free. */
export function createReadStore() {
  const states = new Map(); // channel id -> { last, mentions }
  const heads = new Map(); // channel id -> newest known message id
  const st = (cid) => states.get(cid) || { last: '0', mentions: 0 };
  const put = (cid, patch) => states.set(cid, { ...st(cid), ...patch });
  const raiseHead = (cid, id) => { if (ID.test(String(id)) && cmpId(id, heads.get(cid) ?? '0') > 0) heads.set(cid, String(id)); };
  return {
    load(d) {
      states.clear(); heads.clear();
      for (const r of Array.isArray(d?.read_states) ? d.read_states : []) {
        if (r && typeof r.channel_id === 'string' && ID.test(String(r.last_read_id))) states.set(r.channel_id, { last: String(r.last_read_id), mentions: Math.max(0, Number(r.mention_count) || 0) });
      }
      for (const [cid, id] of Object.entries(d?.channel_heads && typeof d.channel_heads === 'object' ? d.channel_heads : {})) if (ID.test(String(id))) heads.set(cid, String(id));
    },
    reset() { states.clear(); heads.clear(); },
    lastRead: (cid) => st(cid).last,
    head: (cid) => heads.get(cid) ?? null,
    mentions: (cid) => st(cid).mentions,
    /** `muted` channels report unread false and keep their mentions. */
    info(cid, muted = false) {
      const head = heads.get(cid);
      return { unread: !muted && !!head && cmpId(head, st(cid).last) > 0, mentions: st(cid).mentions };
    },
    /** Server echo (READ_STATE_UPDATE): last_read_id only moves forward. */
    applyUpdate(d) {
      if (!d || typeof d.channel_id !== 'string' || !ID.test(String(d.last_read_id))) return;
      const cur = st(d.channel_id);
      put(d.channel_id, { last: cmpId(d.last_read_id, cur.last) > 0 ? String(d.last_read_id) : cur.last, mentions: Math.max(0, Number(d.mention_count) || 0) });
    },
    /** Local mark: forward only, clears mentions. Returns whether anything changed. */
    markLocal(cid, id) {
      if (!ID.test(String(id))) return false;
      const cur = st(cid);
      const last = cmpId(id, cur.last) > 0 ? String(id) : cur.last;
      if (last === cur.last && cur.mentions === 0) return false;
      put(cid, { last, mentions: 0 });
      return true;
    },
    setHead(cid, id) { if (ID.test(String(id))) heads.set(cid, String(id)); },
    /** A created message. Own messages count as read; others add a mention in DMs or when they mention me. */
    onCreate(m, meId, isDm) {
      if (!m || typeof m.channel_id !== 'string' || !ID.test(String(m.id))) return false;
      raiseHead(m.channel_id, m.id);
      const cur = st(m.channel_id);
      if (m.author && m.author.id === meId) {
        if (cmpId(m.id, cur.last) > 0) put(m.channel_id, { last: String(m.id) });
        return true;
      }
      if (isDm || (Array.isArray(m.mentions) && m.mentions.includes(meId))) put(m.channel_id, { mentions: cur.mentions + 1 });
      return true;
    },
    /** A deleted newest message must not leave a channel unread for good. */
    onDelete(d) {
      if (!d || heads.get(d.channel_id) !== String(d.id)) return false;
      const last = st(d.channel_id).last;
      if (last === '0') heads.delete(d.channel_id); else heads.set(d.channel_id, last);
      return true;
    },
    removeChannel(cid) { states.delete(cid); heads.delete(cid); },
  };
}

/**
 * The first message after `anchor` written by someone else, or null. When the oldest loaded message is already
 * newer than the anchor and older history exists (`complete` false), the true first unread is not loaded.
 */
export function firstUnread(messages, anchor, meId, complete) {
  if (!Array.isArray(messages) || !ID.test(String(anchor)) || anchor === '0') return null;
  if (!complete && !messages.some((m) => cmpId(m.id, anchor) <= 0)) return null;
  return messages.find((m) => cmpId(m.id, anchor) > 0 && !(m.author && m.author.id === meId)) || null;
}

/** Whether the open channel should be marked read now. */
export function shouldMark({ open, focused, atBottom, newest, lastRead }) {
  return !!(open && focused && atBottom && newest && cmpId(newest, lastRead) > 0);
}

export function install(app) {
  app.loadStyle('features/readstate.css');
  const { h } = app;
  const store = createReadStore();
  let view = { cid: null, anchor: '0', hadUnread: false, dismissed: false };
  let timer = null;
  let observed = null;
  let placing = false;

  const me = () => app.state.me?.id ?? null;
  const scroller = () => document.querySelector('.messages');
  const muted = (c) => { try { const f = app.use('isMuted'); return typeof f === 'function' ? !!f(c) : false; } catch { return false; } };
  const sig = (cid) => { const i = store.info(cid, false); return `${i.unread}|${i.mentions}|${store.lastRead(cid)}`; };
  const refresh = () => { app.rerender('rail'); app.rerender('side'); };

  app.provide('unreadInfo', (channel) => {
    if (!channel || channel.id == null) return { unread: false, mentions: 0 };
    return store.info(String(channel.id), muted(channel));
  });

  /* ---- marking read ---- */
  const path = (cid) => `/api/channels/${encodeURIComponent(cid)}/read`;
  async function markRead(cid, id) {
    if (store.markLocal(cid, id)) refresh();
    try { await app.request('PUT', path(cid), { message_id: id }); } catch {
      try { // the id may be a deleted message: fall back to the newest one that exists
        const [m] = (await app.request('GET', `/api/channels/${encodeURIComponent(cid)}/messages?limit=1`)) || [];
        if (m) { store.setHead(cid, m.id); store.markLocal(cid, m.id); await app.request('PUT', path(cid), { message_id: m.id }); refresh(); }
      } catch { /* the next READY resyncs */ }
    }
  }
  const newestOf = (cid) => {
    if (cid === app.state.channelId) { const ms = app.state.messages; if (ms.length) return ms[ms.length - 1].id; }
    return store.head(cid);
  };
  function markChannel(cid) {
    const id = newestOf(cid);
    if (id && (cmpId(id, store.lastRead(cid)) > 0 || store.mentions(cid) > 0)) markRead(cid, id);
    if (cid === view.cid) { view.dismissed = true; updatePill(); }
  }

  const focused = () => document.visibilityState === 'visible' && document.hasFocus();
  const atBottom = (sc) => sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
  function check() {
    timer = null;
    try {
      const cid = app.state.channelId;
      const sc = scroller();
      if (!cid || cid !== view.cid || !sc || !app.state.me) return;
      const ms = app.state.messages;
      const newest = ms.length ? ms[ms.length - 1].id : null;
      if (shouldMark({ open: true, focused: focused(), atBottom: atBottom(sc), newest, lastRead: store.lastRead(cid) })) markRead(cid, newest);
      updatePill();
    } catch (e) { console.error('[parley] readstate', e); }
  }
  const schedule = () => { if (timer === null) timer = setTimeout(check, 250); };

  /* ---- divider and pill ---- */
  const dividerEl = () => scroller()?.querySelector('.rs-divider') ?? null;
  function place() {
    const sc = scroller();
    if (!sc) return;
    placing = true;
    try {
      sc.querySelectorAll('.rs-divider').forEach((el) => el.remove());
      if (!view.cid || view.cid !== app.state.channelId) return;
      const first = firstUnread(app.state.messages, view.anchor, me(), !!sc.querySelector('.start'));
      const row = first && [...sc.querySelectorAll('.msg')].find((el) => el.dataset.id === first.id);
      if (!row) return;
      const mark = h('div', { class: 'rs-divider', role: 'separator', 'aria-label': 'New messages' }, h('span', null, 'New messages'));
      const lead = row.previousElementSibling && row.previousElementSibling.classList.contains('msg-head') ? row.closest('.group') : null;
      (lead || row).before(mark);
    } finally { observer?.takeRecords(); placing = false; }
  }

  const pill = h('button', { class: 'rs-pill', type: 'button', hidden: true, onclick: () => jumpToUnread() }, app.icon('down'), ' Jump to unread');
  function updatePill() {
    const sc = scroller();
    let show = !!(view.cid && view.cid === app.state.channelId && view.hadUnread && !view.dismissed && sc);
    const mark = show ? dividerEl() : null;
    if (show && mark) {
      const r = mark.getBoundingClientRect(); const b = sc.getBoundingClientRect();
      if (r.top >= b.top && r.top <= b.bottom - 24) { view.dismissed = true; show = false; } // seen
    }
    if (pill.parentNode !== sc?.parentNode && sc?.parentNode) sc.parentNode.append(pill);
    pill.hidden = !show;
  }
  async function jumpToUnread() {
    const cid = view.cid;
    pill.hidden = true;
    const sc = scroller();
    const first = firstUnread(app.state.messages, view.anchor, me(), !!sc?.querySelector('.start'));
    try {
      if (first && app.scrollToMessage(first.id)) { view.dismissed = true; sc?.focus(); return; }
      const [m] = (await app.request('GET', `/api/channels/${encodeURIComponent(cid)}/messages?after=${encodeURIComponent(view.anchor)}&limit=1`)) || [];
      if (m && cid === app.state.channelId) { view.dismissed = true; await app.selectChannel(cid, { around: m.id }); scroller()?.focus(); }
    } catch { updatePill(); }
  }

  let observer = null;
  function attach() {
    const sc = scroller();
    if (!sc || observed === sc) return;
    observer?.disconnect();
    observed = sc;
    observer = new MutationObserver(() => { if (placing) return; place(); updatePill(); schedule(); });
    observer.observe(sc, { childList: true });
    sc.addEventListener('scroll', () => { updatePill(); schedule(); }, { passive: true });
  }

  function openView() {
    const cid = app.state.channelId;
    if (cid === view.cid) return;
    const anchor = cid ? store.lastRead(cid) : '0';
    const head = cid ? store.head(cid) : null;
    view = { cid, anchor, hadUnread: !!cid && anchor !== '0' && !!head && cmpId(head, anchor) > 0, dismissed: false };
    attach();
    place();
    updatePill();
    schedule();
  }

  /* ---- events ---- */
  const touch = (cid, fn) => {
    const before = sig(cid);
    const changed = fn();
    if (changed !== false && sig(cid) !== before) refresh();
    schedule();
  };

  app.on('ready', (d) => {
    store.load(d);
    attach();
    refresh();
    openView();
    schedule();
  });
  app.on('channel-selected', () => openView());
  app.on('dispatch', (t, d) => {
    try {
      if (t === 'READ_STATE_UPDATE' && d) touch(d.channel_id, () => store.applyUpdate(d));
      else if (t === 'MESSAGE_CREATE' && d) touch(d.channel_id, () => store.onCreate(d, me(), app.state.channels.get(d.channel_id)?.type === 'dm'));
      else if (t === 'MESSAGE_DELETE' && d) touch(d.channel_id, () => store.onDelete(d));
      else if (t === 'CHANNEL_DELETE' && d) { store.removeChannel(d.id); refresh(); }
    } catch (e) { console.error('[parley] readstate', e); }
  });
  app.on('logout', () => {
    store.reset();
    view = { cid: null, anchor: '0', hadUnread: false, dismissed: false };
    clearTimeout(timer); timer = null;
    pill.hidden = true;
    scroller()?.querySelectorAll('.rs-divider').forEach((el) => el.remove());
  });

  window.addEventListener('focus', schedule);
  document.addEventListener('visibilitychange', schedule);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || !app.state.me) return;
    if (document.querySelector('dialog[open]') || (e.target.closest && e.target.closest('.edit-input'))) return;
    if (app.state.channelId) markChannel(app.state.channelId);
  });

  app.addChannelMenuItem({
    id: 'mark-read', label: 'Mark as read',
    when: (c) => { const i = store.info(c.id, false); return i.unread || i.mentions > 0; },
    run: (c) => markChannel(c.id),
  });
}
