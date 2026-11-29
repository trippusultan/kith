// Search panel (FEATURES.md 3.9). Results are built from text nodes and <mark> elements only.

// Pure: split `text` into [{ text, hit }] runs, hit = a case-insensitive occurrence of one of `words`.
export function highlightParts(text, words) {
  const ws = [...new Set((words || []).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!ws.length || !text) return text ? [{ text, hit: false }] : [];
  const re = new RegExp(ws.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
  const out = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (!m[0]) continue;
    if (m.index > last) out.push({ text: text.slice(last, m.index), hit: false });
    out.push({ text: m[0], hit: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false });
  return out;
}

// Pure: the words typed in the query box.
export const queryWords = (q) => String(q || '').split(/\s+/).filter(Boolean);

// Pure: REST path for a search; guild channels search their whole guild (or just the channel), DMs the channel.
export function searchPath(channel, q, { thisChannel = false, offset = 0, limit = 25 } = {}) {
  const p = new URLSearchParams({ q, limit: String(limit), offset: String(offset) });
  if (channel.guild_id && !thisChannel) return `/api/guilds/${channel.guild_id}/messages/search?${p}`;
  return `/api/channels/${channel.id}/messages/search?${p}`;
}

export function install(app) {
  app.loadStyle('features/search.css');
  app.addIcon?.('search', 'M10.5 4a6.5 6.5 0 104.1 11.5l4.4 4.4 1.4-1.4-4.4-4.4A6.5 6.5 0 0010.5 4z');
  let handle = null;
  let ticket = 0;

  const reset = () => { ticket++; if (handle) { const x = handle; handle = null; x.close(); } };

  function renderPanel(body, channel) {
    const h = app.h;
    const input = h('input', { class: 'search-input', type: 'search', placeholder: 'Search messages', 'aria-label': 'Search messages', maxlength: '200', autocomplete: 'off' });
    const scope = channel.guild_id ? h('input', { type: 'checkbox', id: 'search-this' }) : null;
    const list = h('div', { class: 'search-results', role: 'list' });
    const more = h('button', { class: 'search-more', type: 'button', hidden: true }, 'Show more');
    const status = h('p', { class: 'search-status', 'aria-live': 'polite' });
    let timer = null;
    let shown = 0;
    let current = '';

    const row = (m, ws) => {
      const ch = app.state.channels.get(m.channel_id);
      const text = h('div', { class: 'search-text' });
      for (const p of highlightParts(m.content, ws)) text.append(p.hit ? h('mark', {}, p.text) : document.createTextNode(p.text));
      const meta = h('div', { class: 'search-meta' },
        h('span', { class: 'search-author' }, app.displayName(m.author, { channel: ch, guild: ch && app.state.guilds.get(ch.guild_id) })),
        ch && ch.guild_id ? h('span', { class: 'search-channel' }, '#' + ch.name) : null,
        h('time', { datetime: m.created_at }, new Date(m.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })));
      return h('button', { class: 'search-result', type: 'button', role: 'listitem', onclick: () => app.selectChannel(m.channel_id, { around: m.id }) }, meta, text);
    };

    async function run(append) {
      const q = input.value.trim();
      const mine = ++ticket;
      if (!q) { list.replaceChildren(); status.textContent = ''; more.hidden = true; return; }
      if (!append) { shown = 0; current = q; }
      try {
        const r = await app.request('GET', searchPath(channel, current, { thisChannel: !!scope?.checked, offset: shown }));
        if (mine !== ticket) return;
        const ws = queryWords(current);
        if (!append) list.replaceChildren();
        for (const m of r.messages) list.append(row(m, ws));
        shown += r.messages.length;
        status.textContent = r.total ? `${r.total} ${r.total === 1 ? 'result' : 'results'}` : 'No messages found.';
        more.hidden = shown >= r.total;
      } catch (e) {
        if (mine === ticket) status.textContent = e?.message || 'Search failed.';
      }
    }
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => run(false), 300); };
    input.addEventListener('input', schedule);
    scope?.addEventListener('change', () => run(false));
    more.addEventListener('click', () => run(true));
    body.append(input, scope ? h('label', { class: 'search-scope', for: 'search-this' }, scope, ' This channel only') : null, status, list, more);
    input.focus();
    return () => clearTimeout(timer);
  }

  app.addHeaderAction({
    id: 'search', icon: 'search', label: 'Search',
    when: (c) => !!c && c.type !== 'voice',
    run(channel) {
      reset();
      let stop = null;
      const mine = app.openPanel({
        title: 'Search',
        render: (body) => { stop = renderPanel(body, channel); },
        onClose: () => { ticket++; stop?.(); if (handle === mine) handle = null; },
      });
      handle = mine;
    },
  });
  app.on('logout', reset);
  app.on('guild-selected', reset); // navigating a result changes the channel, not the guild
}
