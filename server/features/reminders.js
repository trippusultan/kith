// Message reminders (FEATURES.md 3.20): "remind me about this message at …". Only the owner knows of a reminder. When it
// comes due it fires once (live to the owner's sessions, and through READY for whoever was away) and stays listed as due
// until it is done (removed) or snoozed (set again). One whose message the owner can no longer see is dropped when due.
export const MAX_REMINDERS = 100; // per person
export const MAX_ROWS = 5 * MAX_REMINDERS; // with those out of reach, so every read stays small
export const MAX_AHEAD_MS = 365 * 86400 * 1000; // at most a year ahead

const MAX_INT64 = (1n << 63n) - 1n;
// A message id as a BigInt, or null when it is not one.
export const messageKey = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);

// When to remind, in ms since the epoch, from an ISO date or a number of ms; null when it is not a time in the window.
export function parseRemindAt(value, now, { minLeadMs = 60000, maxAheadMs = MAX_AHEAD_MS } = {}) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return null;
  const at = Math.round(ms);
  return at >= now + minLeadMs && at <= now + maxAheadMs ? at : null;
}

export function setup({ db, store, hooks, helpers, config, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS message_reminders (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL,
    remind_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    due INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, message_id));
    CREATE INDEX IF NOT EXISTS reminders_pending ON message_reminders (remind_at) WHERE due = 0;`);
  const COLS = 'user_id, CAST(message_id AS TEXT) AS message_id, channel_id, remind_at, created_at, due';
  const q = {
    set: db.prepare(`INSERT INTO message_reminders (user_id, message_id, channel_id, remind_at, created_at, due) VALUES (?, ?, ?, ?, ?, 0)
      ON CONFLICT (user_id, message_id) DO UPDATE SET remind_at = excluded.remind_at, due = 0`),
    one: db.prepare(`SELECT ${COLS} FROM message_reminders WHERE user_id = ? AND message_id = ?`),
    mine: db.prepare(`SELECT ${COLS} FROM message_reminders WHERE user_id = ? ORDER BY due DESC, remind_at, message_id`),
    count: db.prepare('SELECT COUNT(*) AS n FROM message_reminders WHERE user_id = ?'),
    drop: db.prepare('DELETE FROM message_reminders WHERE user_id = ? AND message_id = ?'),
    fire: db.prepare('UPDATE message_reminders SET due = 1 WHERE user_id = ? AND message_id = ? AND due = 0'),
    pending: db.prepare(`SELECT ${COLS} FROM message_reminders WHERE due = 0 AND remind_at <= ? ORDER BY remind_at LIMIT 200`),
  };
  const minLeadMs = Number.isFinite(Number(config.minLeadSeconds)) && config.minLeadSeconds !== null ? Math.max(0, Number(config.minLeadSeconds)) * 1000 : 60000;
  const sweepMs = Number(config.sweepMs) > 0 ? Number(config.sweepMs) : 5000;

  const tell = (userId, t, d) => helpers.dispatch(t, d, { user_ids: [userId] }); // the owner's sessions only
  // The message as the owner may see it now, or null.
  const reach = (user, r) => {
    try { return helpers.messageIn(helpers.channelFor(user, r.channel_id).channel, r.message_id); } catch { return null; }
  };
  const visibleMessage = (user, r) => { const m = reach(user, r); return m && helpers.decorate([m])[0]; };
  const shape = (r, message) => ({
    message_id: r.message_id, channel_id: r.channel_id, remind_at: new Date(r.remind_at).toISOString(),
    created_at: new Date(r.created_at).toISOString(), due: !!r.due, message,
  });
  // the owner's reminders on messages they can still see
  const listFor = (user) => q.mine.all(user.id).map((r) => { const m = visibleMessage(user, r); return m && shape(r, m); }).filter(Boolean);
  const keyOr404 = (raw) => {
    const k = messageKey(raw);
    if (k === null) throw new HttpError(404, 'not_found', 'No such message.');
    return k;
  };

  hooks.routes.push(
    { method: 'GET', pattern: '/api/users/@me/reminders', opts: {}, handler: ({ user }) => [200, listFor(user)] },
    {
      method: 'PUT', pattern: '/api/users/@me/reminders/:cid/:mid', opts: {},
      handler: ({ user, params, body }) => {
        const { channel } = helpers.channelFor(user, params.cid);
        const message = helpers.messageIn(channel, params.mid);
        const at = parseRemindAt(body?.remind_at, Date.now(), { minLeadMs });
        if (at === null) throw new HttpError(400, 'invalid_remind_at', 'Pick a time from a minute to a year from now.');
        const k = keyOr404(message.id);
        // only reminders the owner can see count: one out of reach cannot be seen or removed from the app
        if (!q.one.get(user.id, k) && q.count.get(user.id).n >= MAX_ROWS) { // rows out of reach are kept, but never past a ceiling
          for (const r of q.mine.all(user.id)) if (!reach(user, r)) q.drop.run(user.id, BigInt(r.message_id));
        }
        if (!q.one.get(user.id, k) && (q.count.get(user.id).n >= MAX_ROWS || q.mine.all(user.id).filter((r) => reach(user, r)).length >= MAX_REMINDERS)) {
          throw new HttpError(400, 'limit_reached', `You can have at most ${MAX_REMINDERS} reminders.`);
        }
        q.set.run(user.id, k, channel.id, at, Date.now());
        const out = shape(q.one.get(user.id, k), helpers.decorate([message])[0]);
        tell(user.id, 'REMINDER_UPDATE', out);
        return [200, out];
      },
    },
    {
      method: 'DELETE', pattern: '/api/users/@me/reminders/:mid', opts: { noBody: true },
      handler: ({ user, params }) => {
        const k = keyOr404(params.mid);
        const r = q.one.get(user.id, k);
        if (!r) throw new HttpError(404, 'not_found', 'No such reminder.');
        q.drop.run(user.id, k);
        tell(user.id, 'REMINDER_DELETE', { message_id: r.message_id, channel_id: r.channel_id });
        return [204];
      },
    },
  );

  hooks.ready.push((user) => ({ reminders: listFor(user) }));

  // Every few seconds, fire what is due; this also fires, at start, what came due while the server was down.
  const sweep = () => {
    let rows;
    try { rows = q.pending.all(Date.now()); } catch { clearInterval(timer); return; } // the database was closed
    for (const r of rows) {
      try {
        const user = store.getUser(r.user_id);
        const message = user && visibleMessage(user, r);
        if (!message) { // the message is out of reach now: say nothing about it, just drop the reminder
          q.drop.run(r.user_id, BigInt(r.message_id));
          tell(r.user_id, 'REMINDER_DELETE', { message_id: r.message_id, channel_id: r.channel_id });
          continue;
        }
        if (!q.fire.run(r.user_id, BigInt(r.message_id)).changes) continue;
        tell(r.user_id, 'REMINDER_DUE', shape({ ...r, due: 1 }, message));
      } catch { /* database closed mid-sweep */ }
    }
  };
  const timer = setInterval(sweep, sweepMs);
  timer.unref();
  setTimeout(sweep, 0).unref();
}
