// Scheduled messages (FEATURES.md 3.19): write now, send later. Only the author knows of a scheduled message until it
// is sent; then it is an ordinary message, made through postMessage so every send rule (permissions, slow mode,
// timeouts, blocks, AutoMod) applies at send time. One that cannot be sent is kept as failed, with the reason.
export const MAX_SCHEDULED = 50; // pending per person
export const MAX_AHEAD_MS = 30 * 86400 * 1000; // at most 30 days ahead

// When to send, in ms since the epoch, from an ISO date or a number of ms; null when it is not a time in the window.
export function parseSendAt(value, now, { minLeadMs = 60000, maxAheadMs = MAX_AHEAD_MS } = {}) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return null;
  const at = Math.round(ms);
  return at >= now + minLeadMs && at <= now + maxAheadMs ? at : null;
}

export function setup({ db, store, hooks, helpers, config, newId, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    send_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    failed TEXT);
    CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_messages (send_at) WHERE failed IS NULL;
    CREATE INDEX IF NOT EXISTS scheduled_user ON scheduled_messages (user_id);`);
  const q = {
    add: db.prepare('INSERT INTO scheduled_messages (id, user_id, channel_id, content, send_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    one: db.prepare('SELECT * FROM scheduled_messages WHERE id = ? AND user_id = ?'),
    mine: db.prepare('SELECT * FROM scheduled_messages WHERE user_id = ? ORDER BY send_at, created_at'),
    count: db.prepare('SELECT COUNT(*) AS n FROM scheduled_messages WHERE user_id = ?'),
    edit: db.prepare('UPDATE scheduled_messages SET content = ?, send_at = ?, failed = NULL WHERE id = ?'),
    fail: db.prepare('UPDATE scheduled_messages SET failed = ? WHERE id = ?'),
    drop: db.prepare('DELETE FROM scheduled_messages WHERE id = ?'),
    due: db.prepare('SELECT * FROM scheduled_messages WHERE failed IS NULL AND send_at <= ? ORDER BY send_at, created_at LIMIT 100'),
  };
  const minLeadMs = Number.isFinite(Number(config.minLeadSeconds)) ? Math.max(0, Number(config.minLeadSeconds)) * 1000 : 60000;
  const sweepMs = Number(config.sweepMs) > 0 ? Number(config.sweepMs) : 5000;

  const shape = (r) => ({
    id: r.id, channel_id: r.channel_id, content: r.content,
    send_at: new Date(r.send_at).toISOString(), created_at: new Date(r.created_at).toISOString(), failed: r.failed ?? null,
  });
  const tell = (userId, t, d) => helpers.dispatch(t, d, { user_ids: [userId] }); // the author's sessions only
  const textChannel = (user, id) => {
    const found = helpers.channelFor(user, id);
    const t = found.channel.type;
    if (t === 'voice' || hooks.channelTypes?.[t]?.text === false) throw new HttpError(400, 'not_text_channel', 'This channel has no text messages.');
    return found;
  };
  const cleanContent = (user, raw) => {
    const max = helpers.limitFor(user, 'messageLength', 2000);
    const content = typeof raw === 'string' ? raw.trim() : '';
    if (!content || content.length > max) throw new HttpError(400, 'invalid_content', `Content must be 1 to ${max} characters.`);
    return content;
  };
  const sendAtOf = (raw) => {
    const at = parseSendAt(raw, Date.now(), { minLeadMs });
    if (at === null) {
      const lead = minLeadMs >= 60000 ? `${Math.round(minLeadMs / 60000)} minute${minLeadMs >= 120000 ? 's' : ''}` : 'a moment';
      throw new HttpError(400, 'invalid_send_at', `Pick a time at least ${lead} from now and at most 30 days ahead.`);
    }
    return at;
  };
  const mineOr404 = (user, id) => {
    const r = typeof id === 'string' ? q.one.get(id, user.id) : null;
    if (!r) throw new HttpError(404, 'not_found', 'No such scheduled message.');
    return r;
  };

  // Send one now, as its author. Throws what postMessage throws (the reason it cannot be sent).
  const deliver = (r) => {
    const user = store.getUser(r.user_id);
    if (!user) throw new HttpError(404, 'not_found', 'The author is gone.');
    const { channel, guild } = textChannel(user, r.channel_id);
    const message = helpers.postMessage({ channel, guild, user, content: r.content });
    q.drop.run(r.id);
    tell(r.user_id, 'SCHEDULED_MESSAGE_DELETE', { id: r.id, channel_id: r.channel_id, sent: true, message_id: message.id });
    return message;
  };
  const failWith = (r, err) => {
    const reason = (err && err.message) || 'It could not be sent.';
    q.fail.run(reason, r.id);
    tell(r.user_id, 'SCHEDULED_MESSAGE_UPDATE', shape({ ...r, failed: reason }));
  };

  hooks.routes.push(
    {
      method: 'POST', pattern: '/api/channels/:id/scheduled', opts: {},
      handler: ({ user, params, body }) => {
        const { channel } = textChannel(user, params.id);
        const content = cleanContent(user, body?.content);
        const sendAt = sendAtOf(body?.send_at);
        if (q.count.get(user.id).n >= MAX_SCHEDULED) throw new HttpError(400, 'limit_reached', `You can have at most ${MAX_SCHEDULED} scheduled messages.`);
        const id = newId();
        q.add.run(id, user.id, channel.id, content, sendAt, Date.now());
        const out = shape(q.one.get(id, user.id));
        tell(user.id, 'SCHEDULED_MESSAGE_CREATE', out);
        return [201, out];
      },
    },
    { method: 'GET', pattern: '/api/users/@me/scheduled', opts: {}, handler: ({ user }) => [200, q.mine.all(user.id).map(shape)] },
    {
      method: 'PATCH', pattern: '/api/users/@me/scheduled/:id', opts: {},
      handler: ({ user, params, body }) => {
        const r = mineOr404(user, params.id);
        const content = body?.content === undefined ? r.content : cleanContent(user, body.content);
        // a failed one keeps its time unless given a new one, and is due again at once when that time has passed
        const sendAt = body?.send_at === undefined ? (r.failed ? Math.max(r.send_at, Date.now() + minLeadMs) : r.send_at) : sendAtOf(body.send_at);
        q.edit.run(content, sendAt, r.id);
        const out = shape(q.one.get(r.id, user.id));
        tell(user.id, 'SCHEDULED_MESSAGE_UPDATE', out);
        return [200, out];
      },
    },
    {
      method: 'DELETE', pattern: '/api/users/@me/scheduled/:id', opts: { noBody: true },
      handler: ({ user, params }) => {
        const r = mineOr404(user, params.id);
        q.drop.run(r.id);
        tell(user.id, 'SCHEDULED_MESSAGE_DELETE', { id: r.id, channel_id: r.channel_id, sent: false });
        return [204];
      },
    },
    {
      method: 'POST', pattern: '/api/users/@me/scheduled/:id/send', opts: { noBody: true },
      handler: ({ user, params }) => {
        const r = mineOr404(user, params.id);
        try { return [201, deliver(r)]; } catch (err) { failWith(r, err); throw err; }
      },
    },
  );

  hooks.ready.push((user) => ({ scheduled_messages: q.mine.all(user.id).map(shape) }));

  // Every few seconds, send what is due; this also sends, at start, what came due while the server was down.
  const sweep = () => {
    let rows;
    try { rows = q.due.all(Date.now()); } catch { clearInterval(timer); return; } // the database was closed
    for (const r of rows) {
      try { deliver(r); } catch (err) { try { failWith(r, err); } catch { /* database closed */ } }
    }
  };
  const timer = setInterval(sweep, sweepMs);
  timer.unref();
  setTimeout(sweep, 0).unref();
}
