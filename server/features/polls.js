// Polls (FEATURES.md 3.15.13, 3.15.14). Decoration: poll: { question, answers: [{ id, text, votes, voters }], multiselect, expires_at, closed }.
const MAX_INT64 = (1n << 63n) - 1n;
const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);
const MAX_VOTERS = 100;
const HOUR = 3600 * 1000;

/** Validates a create body's `poll`; returns { question, answers, duration_hours, multiselect } or null when it is invalid. */
export function parsePoll(raw, text) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const question = text(raw.question, 300);
  if (question === null || !Array.isArray(raw.answers) || raw.answers.length < 1 || raw.answers.length > 10) return null;
  const answers = raw.answers.map((a) => text(a, 55));
  if (answers.includes(null)) return null;
  const hours = raw.duration_hours === undefined ? 24 : raw.duration_hours;
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) return null;
  const multi = raw.multiselect === undefined ? false : raw.multiselect;
  if (typeof multi !== 'boolean') return null;
  return { question, answers, duration_hours: hours, multiselect: multi };
}

/** Valid vote list for a poll with `count` answers: unique integer indexes (several only with multiselect), else null. */
export function parseVote(ids, count, multiselect) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 10) return null;
  if (!ids.every((n) => Number.isInteger(n) && n >= 0 && n < count)) return null;
  const unique = [...new Set(ids)];
  return unique.length === 1 || (multiselect && unique.length > 1) ? unique : null;
}

export function setup({ db, hooks, helpers, HttpError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS polls (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      question TEXT NOT NULL, answers TEXT NOT NULL, multiselect INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS poll_votes (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      answer_id INTEGER NOT NULL,
      PRIMARY KEY (message_id, user_id, answer_id));`);
  const insertPoll = db.prepare('INSERT OR REPLACE INTO polls (message_id, question, answers, multiselect, expires_at, closed) VALUES (?, ?, ?, ?, ?, 0)');
  const getPoll = db.prepare('SELECT question, answers, multiselect, expires_at, closed FROM polls WHERE message_id = ?');
  const closePoll = db.prepare('UPDATE polls SET closed = 1 WHERE message_id = ?');
  const clearVotes = db.prepare('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ?');
  const addVote = db.prepare('INSERT OR IGNORE INTO poll_votes (message_id, user_id, answer_id) VALUES (?, ?, ?)');

  const pending = new WeakMap(); // create body -> validated poll, from validateMessage to afterMessageCreate

  hooks.validateMessage.push(({ body, draft }) => {
    const raw = body?.poll;
    if (raw === undefined || raw === null) return;
    const poll = parsePoll(raw, helpers.text);
    if (!poll) throw new HttpError(400, 'invalid_poll', 'A poll needs a question (1 to 300 characters), 1 to 10 answers (1 to 55 characters) and 1 to 168 hours.');
    pending.set(body, poll);
    draft.allowEmpty = true;
  });

  hooks.afterMessageCreate.push(({ message, body }) => {
    const poll = pending.get(body);
    if (!poll) return;
    pending.delete(body);
    insertPoll.run(key(message.id), poll.question, JSON.stringify(poll.answers), poll.multiselect ? 1 : 0, Date.now() + poll.duration_hours * HOUR);
  });

  hooks.decorateMessages.push((messages) => {
    const keys = messages.map((m) => key(m.id)).filter((k) => k !== null);
    if (!keys.length) return;
    const marks = keys.map(() => '?').join(',');
    const polls = new Map(db.prepare(`SELECT CAST(message_id AS TEXT) AS id, question, answers, multiselect, expires_at, closed
      FROM polls WHERE message_id IN (${marks})`).all(...keys).map((r) => [r.id, r]));
    if (!polls.size) return;
    const counts = new Map(); // "mid:answer" -> n
    for (const r of db.prepare(`SELECT CAST(message_id AS TEXT) AS id, answer_id, COUNT(*) AS n FROM poll_votes
      WHERE message_id IN (${marks}) GROUP BY message_id, answer_id`).all(...keys)) counts.set(`${r.id}:${r.answer_id}`, r.n);
    const voters = new Map(); // first MAX_VOTERS per answer, oldest vote first
    for (const r of db.prepare(`SELECT id, answer_id, user_id FROM (
        SELECT CAST(message_id AS TEXT) AS id, answer_id, user_id,
          ROW_NUMBER() OVER (PARTITION BY message_id, answer_id ORDER BY rowid) AS rn
        FROM poll_votes WHERE message_id IN (${marks})) WHERE rn <= ${MAX_VOTERS} ORDER BY id, answer_id, rn`).all(...keys)) {
      const k = `${r.id}:${r.answer_id}`;
      if (!voters.has(k)) voters.set(k, []);
      voters.get(k).push(r.user_id);
    }
    const now = Date.now();
    for (const m of messages) {
      const r = polls.get(String(m.id));
      if (!r) continue;
      m.poll = {
        question: r.question,
        answers: JSON.parse(r.answers).map((text, id) => ({ id, text, votes: counts.get(`${m.id}:${id}`) ?? 0, voters: voters.get(`${m.id}:${id}`) ?? [] })),
        multiselect: !!r.multiselect,
        expires_at: new Date(r.expires_at).toISOString(),
        closed: !!r.closed || now >= r.expires_at,
      };
    }
  });

  // Shared by vote, unvote and close: access check, then the poll row (404 for a message without one).
  const open = (user, params) => {
    const { channel } = helpers.channelFor(user, params.cid);
    const message = helpers.messageIn(channel, params.mid);
    const id = key(message.id);
    const row = id === null ? undefined : getPoll.get(id);
    if (!row) throw new HttpError(404, 'not_found', 'Not found.');
    return { message, id, row, over: !!row.closed || Date.now() >= row.expires_at };
  };
  const ensureOpen = (p) => { if (p.over) throw new HttpError(400, 'poll_closed', 'This poll is closed.'); };

  const base = '/api/channels/:cid/messages/:mid/poll';
  hooks.routes.push(
    {
      method: 'PUT', pattern: base + '/votes', opts: {},
      handler({ user, params, body }) {
        const p = open(user, params);
        ensureOpen(p);
        const ids = parseVote(body?.answer_ids, JSON.parse(p.row.answers).length, !!p.row.multiselect);
        if (!ids) throw new HttpError(400, 'invalid_vote', 'Choose valid answers (one, or several only when the poll allows it).');
        db.exec('BEGIN');
        try {
          clearVotes.run(p.id, user.id);
          for (const a of ids) addVote.run(p.id, user.id, a);
          db.exec('COMMIT');
        } catch (err) { try { db.exec('ROLLBACK'); } catch { /* none open */ } throw err; }
        helpers.dispatchMessageUpdate(p.message.id);
        return [204];
      },
    },
    {
      method: 'DELETE', pattern: base + '/votes', opts: { noBody: true },
      handler({ user, params }) {
        const p = open(user, params);
        ensureOpen(p);
        if (clearVotes.run(p.id, user.id).changes > 0) helpers.dispatchMessageUpdate(p.message.id);
        return [204];
      },
    },
    {
      method: 'POST', pattern: base + '/close', opts: { noBody: true },
      handler({ user, params }) {
        const p = open(user, params);
        if (p.message.author.id !== user.id) throw new HttpError(403, 'forbidden', 'Only the author can close a poll.');
        if (!p.over) { closePoll.run(p.id); helpers.dispatchMessageUpdate(p.message.id); }
        return [200, { closed: true }];
      },
    },
  );
}
