// Polls: a "Create poll" composer action and a poll card under the message (FEATURES.md 3.15.13).
// The pure helpers are exported for tests; install() wires them to the DOM.

export const MAX_ANSWERS = 10;
export const DURATIONS = [[1, '1 hour'], [4, '4 hours'], [8, '8 hours'], [24, '24 hours'], [72, '3 days'], [168, '1 week']];

/** The create body for the typed form, or { error } when it cannot be sent. Empty answer rows are dropped. */
export function buildPoll({ question, answers, hours, multiselect }) {
  const q = String(question ?? '').trim();
  const list = (answers ?? []).map((a) => String(a ?? '').trim()).filter(Boolean);
  if (!q) return { error: 'Ask a question.' };
  if (q.length > 300) return { error: 'The question can be at most 300 characters.' };
  if (list.length < 2) return { error: 'Add at least two answers.' };
  if (list.length > MAX_ANSWERS) return { error: `Use at most ${MAX_ANSWERS} answers.` };
  if (list.some((a) => a.length > 55)) return { error: 'Each answer can be at most 55 characters.' };
  return { poll: { question: q, answers: list, duration_hours: Number(hours) || 24, multiselect: !!multiselect } };
}

export const isClosed = (poll, now = Date.now()) => !!poll && (poll.closed === true || now >= Date.parse(poll.expires_at));

/** Answer ids the viewer has voted for. `voters` holds the first 100 voters per answer, so a late voter may not see their own vote. */
export const myAnswers = (poll, userId) => poll.answers.filter((a) => a.voters.includes(userId)).map((a) => a.id);

/** The vote list after clicking answer `id`: replaces the vote, or toggles it when the poll allows several. */
export function nextAnswers(poll, current, id) {
  if (!poll.multiselect) return current.includes(id) ? [] : [id];
  return current.includes(id) ? current.filter((x) => x !== id) : [...current, id].sort((a, b) => a - b);
}

export const totalVotes = (poll) => poll.answers.reduce((n, a) => n + a.votes, 0);
export const percent = (poll, answer) => { const t = totalVotes(poll); return t ? Math.round((answer.votes / t) * 100) : 0; };

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export function timeLeft(expiresAt, now = Date.now()) {
  const ms = Date.parse(expiresAt) - now;
  if (!(ms > 0)) return 'Closed';
  if (ms < 60000) return 'Less than a minute left';
  if (ms < 3600000) return plural(Math.ceil(ms / 60000), 'minute') + ' left';
  if (ms < 48 * 3600000) return plural(Math.floor(ms / 3600000), 'hour') + ' left';
  return plural(Math.floor(ms / 86400000), 'day') + ' left';
}

export function install(app) {
  app.loadStyle('features/polls.css');
  const { h } = app;
  app.addIcon('poll', 'M5 20V10M12 20V4M19 20v-7');

  const busy = new Set(); // message ids with a vote in flight
  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Could not update the poll.'); };
  const url = (m) => `/api/channels/${encodeURIComponent(m.channel_id)}/messages/${encodeURIComponent(m.id)}/poll`;

  async function send(m, ids) {
    if (busy.has(m.id)) return;
    busy.add(m.id);
    app.rerender('messages');
    try {
      await (ids.length ? app.request('PUT', url(m) + '/votes', { answer_ids: ids }) : app.request('DELETE', url(m) + '/votes'));
    } catch (e) { fail(e); } finally { busy.delete(m.id); app.rerender('messages'); }
  }

  async function close(m) {
    if (!(await app.confirm({ title: 'Close this poll?', text: 'Nobody can vote after it closes. The results stay.', confirmLabel: 'Close poll' }))) return;
    try { await app.request('POST', url(m) + '/close'); } catch (e) { fail(e); }
  }

  const card = (m) => {
    const poll = m.poll;
    const closed = isClosed(poll);
    const mine = myAnswers(poll, app.state.me?.id);
    const top = Math.max(0, ...poll.answers.map((a) => a.votes));
    const locked = closed || busy.has(m.id);
    const rows = poll.answers.map((a) => {
      const on = mine.includes(a.id);
      const pct = percent(poll, a);
      const bar = h('span', { class: 'poll-bar', 'aria-hidden': 'true' });
      bar.style.width = pct + '%';
      return h('li', null, h('button', {
        class: 'poll-answer' + (on ? ' mine' : '') + (closed && top > 0 && a.votes === top ? ' lead' : ''), type: 'button', disabled: locked,
        'aria-pressed': String(on), 'data-answer': a.id,
        title: closed ? 'Voting has closed' : on ? 'Click to remove your vote' : 'Vote for this answer',
        onclick: () => send(m, nextAnswers(poll, mine, a.id)),
      }, bar,
      h('span', { class: 'poll-mark', 'aria-hidden': 'true' }, poll.multiselect ? (on ? '☑' : '☐') : (on ? '●' : '○')),
      h('span', { class: 'poll-text' }, a.text),
      h('span', { class: 'poll-count' }, plural(a.votes, 'vote') + ' · ' + pct + '%')));
    });
    const total = totalVotes(poll);
    const when = h('span', { class: 'poll-time', 'data-expires': poll.expires_at, 'data-closed': closed ? '1' : '' }, timeLeft(poll.expires_at));
    const foot = h('div', { class: 'poll-foot' }, plural(total, 'vote'), ' · ', when, poll.multiselect && !closed ? ' · pick several' : '');
    if (!closed && m.author.id === app.state.me?.id) {
      foot.append(' ', h('button', { class: 'link', type: 'button', onclick: () => close(m) }, 'Close poll'));
    }
    return h('div', { class: 'poll' + (closed ? ' closed' : ''), role: 'group', 'aria-label': 'Poll: ' + poll.question },
      h('div', { class: 'poll-q' }, h('span', { class: 'poll-icon' }, app.icon('poll')), poll.question),
      h('ul', { class: 'poll-list' }, rows), foot);
  };

  app.addMessageDecorator((m, { after }) => {
    if (m.poll && Array.isArray(m.poll.answers)) after.append(card(m));
  });

  // Time left counts down in place; a poll that just ran out repaints once so its buttons lock.
  setInterval(() => {
    let expired = false;
    for (const el of document.querySelectorAll('.poll-time[data-expires]')) {
      el.textContent = timeLeft(el.dataset.expires);
      if (!el.dataset.closed && el.textContent === 'Closed') expired = true;
    }
    if (expired) app.rerender('messages');
  }, 20000);

  /* ---- create dialog ---- */
  app.addComposerAction({
    id: 'poll', icon: 'poll', label: 'Create poll',
    run: async () => {
      const channelId = app.state.channelId;
      if (!channelId) return;
      const rows = h('div', { class: 'poll-rows' });
      const inputs = [];
      let addBtn;
      const sync = () => {
        inputs.forEach((row, i) => {
          row.input.setAttribute('aria-label', `Answer ${i + 1}`);
          row.drop.disabled = inputs.length <= 2;
          row.drop.setAttribute('aria-label', `Remove answer ${i + 1}`);
        });
        if (addBtn) addBtn.disabled = inputs.length >= MAX_ANSWERS;
      };
      const addRow = (focus) => {
        if (inputs.length >= MAX_ANSWERS) return;
        const input = h('input', {
          type: 'text', maxlength: '55', placeholder: 'Answer', autocomplete: 'off',
          onkeydown: (e) => {
            if (e.key !== 'Enter' || e.isComposing) return;
            e.preventDefault(); // Enter walks to the next answer, never submits by accident
            const i = inputs.findIndex((r) => r.input === input);
            if (i === inputs.length - 1) { if (input.value.trim()) addRow(true); } else inputs[i + 1].input.focus();
          },
        });
        const row = { input };
        row.drop = h('button', {
          class: 'icon-btn', type: 'button',
          onclick: () => {
            const i = inputs.indexOf(row);
            inputs.splice(i, 1);
            row.el.remove();
            sync();
            (inputs[Math.min(i, inputs.length - 1)]?.input ?? addBtn).focus();
          },
        }, app.icon('close'));
        row.el = h('div', { class: 'poll-row' }, input, row.drop);
        inputs.push(row);
        rows.append(row.el);
        sync();
        if (focus) input.focus();
      };
      addRow(false); addRow(false);
      addBtn = h('button', { class: 'btn', type: 'button', onclick: () => addRow(true) }, 'Add answer');
      const result = await app.dialog({
        title: 'Create a poll', submitLabel: 'Post poll',
        fields: [
          { name: 'question', label: 'Question', maxlength: 300 },
          { name: 'hours', label: 'Open for', type: 'select', value: 24, options: DURATIONS.map(([v, label]) => ({ value: v, label })) },
          { name: 'multiselect', label: 'Allow more than one answer', type: 'checkbox' },
        ],
        content: (box) => { box.append(h('div', { class: 'poll-answers-label' }, 'Answers'), rows, addBtn); },
        onSubmit: async (v) => {
          const built = buildPoll({ question: v.question, answers: inputs.map((r) => r.input.value), hours: v.hours, multiselect: v.multiselect });
          if (built.error) throw new Error(built.error);
          const message = await app.request('POST', `/api/channels/${encodeURIComponent(channelId)}/messages`, { content: '', poll: built.poll });
          if (message) app.upsertMessage(message);
        },
      });
      if (result) app.composer.focus();
    },
  });

  app.on('logout', () => busy.clear());
}
