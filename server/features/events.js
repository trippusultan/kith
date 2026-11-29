// Scheduled events (FEATURES.md 3.16.4 and the 3.16.13 clarifications).
export const LOCATION_TYPES = ['voice', 'stage', 'external'];
export const MAX_OPEN = 100;
const ISO_START = /^\d{4}-\d{2}-\d{2}/;
// scheduled -> active | canceled, active -> completed; completed and canceled are final.
export const NEXT_STATUS = { scheduled: ['active', 'canceled'], active: ['completed'], completed: [], canceled: [] };

/** A date string as `toISOString()` form, or null when it is not a usable date. */
export function isoOf(v) {
  if (typeof v !== 'string' || !ISO_START.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function setup(api) {
  const { db, store, hooks, helpers, HttpError, newId, config } = api;
  const { dispatch, text, guildFor, requirePerm, can, canView } = helpers;
  const notFound = () => new HttpError(404, 'not_found', 'Not found.');
  const invalid = (msg) => new HttpError(400, 'invalid_event', msg);

  db.exec(`
    CREATE TABLE IF NOT EXISTS guild_events (
      id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', start_at TEXT NOT NULL, end_at TEXT,
      location_type TEXT NOT NULL, channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE, location TEXT,
      creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'scheduled', created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS guild_events_guild ON guild_events(guild_id, status, start_at);
    CREATE TABLE IF NOT EXISTS event_rsvps (
      event_id TEXT NOT NULL REFERENCES guild_events(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY(event_id, user_id));
    CREATE INDEX IF NOT EXISTS event_rsvps_user ON event_rsvps(user_id);`);

  const SELECT = `SELECT e.*, u.username AS creator_name,
      (SELECT COUNT(*) FROM event_rsvps r WHERE r.event_id = e.id) AS interested_count
    FROM guild_events e JOIN users u ON u.id = e.creator_id`;
  const q = {
    one: db.prepare(`${SELECT} WHERE e.id = ?`),
    open: db.prepare(`${SELECT} WHERE e.guild_id = ? AND e.status IN ('scheduled', 'active') ORDER BY e.start_at, e.id`),
    openCount: db.prepare("SELECT COUNT(*) AS n FROM guild_events WHERE guild_id = ? AND status IN ('scheduled', 'active')"),
    ins: db.prepare('INSERT INTO guild_events (id, guild_id, name, description, start_at, end_at, location_type, channel_id, location, creator_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    upd: db.prepare('UPDATE guild_events SET name = ?, description = ?, start_at = ?, end_at = ?, location_type = ?, channel_id = ?, location = ?, status = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM guild_events WHERE id = ?'),
    rsvp: db.prepare('INSERT OR IGNORE INTO event_rsvps (event_id, user_id) VALUES (?, ?)'),
    unrsvp: db.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ?'),
    users: db.prepare('SELECT u.id, u.username FROM event_rsvps r JOIN users u ON u.id = r.user_id WHERE r.event_id = ? ORDER BY r.rowid LIMIT 100'),
    mine: db.prepare(`SELECT e.id, e.guild_id FROM event_rsvps r JOIN guild_events e ON e.id = r.event_id
      WHERE r.user_id = ? AND e.status IN ('scheduled', 'active') ORDER BY e.start_at, e.id`),
    due: db.prepare("SELECT id FROM guild_events WHERE status = 'active' AND end_at IS NOT NULL AND end_at <= ?"),
    finish: db.prepare("UPDATE guild_events SET status = 'completed' WHERE id = ? AND status = 'active'"),
  };
  const shape = (r) => ({
    id: r.id, guild_id: r.guild_id, name: r.name, description: r.description, start_at: r.start_at, end_at: r.end_at,
    location_type: r.location_type, channel_id: r.channel_id, location: r.location, creator: { id: r.creator_id, username: r.creator_name },
    status: r.status, interested_count: r.interested_count, created_at: r.created_at,
  });
  const load = (id) => { const r = q.one.get(String(id)); return r ? shape(r) : null; };
  // Events tied to a voice or stage channel follow that channel's visibility (private channels).
  const seenBy = (userId, ev) => {
    if (!ev.channel_id) return true;
    const ch = store.getChannel(ev.channel_id);
    return !!ch && canView(userId, ch);
  };
  // guildExtras is viewer-independent, so READY/GUILD_CREATE list every open event; REST listings do filter by channel visibility.
  const openEvents = (guildId) => q.open.all(guildId).map(shape);
  const announce = (t, ev) => dispatch(t, ev, { guild_id: ev.guild_id });

  // Validates a complete event candidate. `fresh` = start_at was supplied and must lie in the future; `viewer` checks the channel is visible to them.
  function check(c, { fresh, viewer, guildId }) {
    const name = text(c.name, 100);
    if (name === null) throw invalid('Name must be 1 to 100 characters.');
    const description = c.description === undefined || c.description === null ? '' : c.description;
    if (typeof description !== 'string' || description.trim().length > 1000) throw invalid('Description can be at most 1000 characters.');
    const start = isoOf(c.start_at);
    if (!start) throw invalid('Start must be a date and time.');
    if (fresh && Date.parse(start) <= Date.now()) throw invalid('Start must be in the future.');
    let end = null;
    if (c.end_at !== undefined && c.end_at !== null) {
      end = isoOf(c.end_at);
      if (!end) throw invalid('End must be a date and time.');
      if (Date.parse(end) <= Date.parse(start)) throw invalid('End must be after the start.');
    }
    const type = c.location_type;
    if (!LOCATION_TYPES.includes(type)) throw invalid('Location type must be voice, stage or external.');
    let channelId = null; let location = null;
    if (type === 'external') {
      location = text(c.location, 100);
      if (location === null) throw invalid('Location must be 1 to 100 characters.');
      if (end === null) throw invalid('External events need an end.');
    } else {
      const ch = typeof c.channel_id === 'string' ? store.getChannel(c.channel_id) : null;
      if (!ch || ch.guild_id !== guildId || ch.type !== type || (viewer && !canView(viewer, ch))) throw invalid(`Pick a ${type} channel of this guild.`);
      channelId = ch.id;
    }
    return { name, description: description.trim(), start_at: start, end_at: end, location_type: type, channel_id: channelId, location };
  }

  hooks.guildExtras.push((guild) => ({ events: openEvents(guild.id) }));
  hooks.ready.push((user) => ({ event_rsvps: q.mine.all(user.id).filter((r) => store.isMember(r.guild_id, user.id)).map((r) => r.id) }));

  // Loads an event and proves the caller is a member who may see it (404 otherwise).
  const eventFor = (user, id) => {
    const ev = load(id);
    if (!ev) throw notFound();
    const guild = guildFor(user, ev.guild_id);
    if (!seenBy(user.id, ev)) throw notFound();
    return { ev, guild };
  };
  const canEdit = (user, ev, guild) => ev.creator.id === user.id || can(user.id, guild, 'manage_events');

  hooks.routes.push(
    {
      method: 'POST', pattern: '/api/guilds/:id/events', opts: {},
      handler: ({ user, params, body }) => {
        const guild = guildFor(user, params.id);
        requirePerm(user.id, guild, 'manage_events');
        const c = check(body, { fresh: true, viewer: user.id, guildId: guild.id });
        if (q.openCount.get(guild.id).n >= MAX_OPEN) throw new HttpError(400, 'limit_reached', `A server can have at most ${MAX_OPEN} scheduled or active events.`);
        const id = newId();
        q.ins.run(id, guild.id, c.name, c.description, c.start_at, c.end_at, c.location_type, c.channel_id, c.location, user.id, 'scheduled', new Date().toISOString());
        const ev = load(id);
        announce('GUILD_EVENT_CREATE', ev);
        return [201, ev];
      },
    },
    {
      method: 'GET', pattern: '/api/guilds/:id/events', opts: {},
      handler: ({ user, params }) => [200, openEvents(guildFor(user, params.id).id).filter((e) => seenBy(user.id, e))],
    },
    { method: 'GET', pattern: '/api/events/:id', opts: {}, handler: ({ user, params }) => [200, eventFor(user, params.id).ev] },
    {
      method: 'PATCH', pattern: '/api/events/:id', opts: {},
      handler: ({ user, params, body }) => {
        const { ev, guild } = eventFor(user, params.id);
        if (!canEdit(user, ev, guild)) throw new HttpError(403, 'forbidden', 'Only the creator or an event manager can change this event.');
        let status = ev.status;
        if (body.status !== undefined) {
          if (typeof body.status !== 'string' || !NEXT_STATUS[ev.status]?.includes(body.status)) throw new HttpError(400, 'invalid_status', 'That status change is not allowed.');
          status = body.status;
        }
        const merged = { ...ev };
        for (const k of ['name', 'description', 'start_at', 'end_at', 'location_type', 'channel_id', 'location']) if (body[k] !== undefined) merged[k] = body[k];
        const c = check(merged, { fresh: body.start_at !== undefined, viewer: body.channel_id !== undefined ? user.id : null, guildId: guild.id });
        q.upd.run(c.name, c.description, c.start_at, c.end_at, c.location_type, c.channel_id, c.location, status, ev.id);
        const next = load(ev.id);
        announce('GUILD_EVENT_UPDATE', next);
        return [200, next];
      },
    },
    {
      method: 'DELETE', pattern: '/api/events/:id', opts: { noBody: true },
      handler: ({ user, params }) => {
        const { ev, guild } = eventFor(user, params.id);
        if (!canEdit(user, ev, guild)) throw new HttpError(403, 'forbidden', 'Only the creator or an event manager can delete this event.');
        q.del.run(ev.id);
        dispatch('GUILD_EVENT_DELETE', { id: ev.id, guild_id: ev.guild_id }, { guild_id: ev.guild_id });
        return [204];
      },
    },
    {
      method: 'PUT', pattern: '/api/events/:id/rsvp', opts: { noBody: true },
      handler: ({ user, params }) => rsvp(user, params.id, true),
    },
    {
      method: 'DELETE', pattern: '/api/events/:id/rsvp', opts: { noBody: true },
      handler: ({ user, params }) => rsvp(user, params.id, false),
    },
    {
      method: 'GET', pattern: '/api/events/:id/users', opts: {},
      handler: ({ user, params }) => [200, q.users.all(eventFor(user, params.id).ev.id).map((u) => ({ id: u.id, username: u.username }))],
    },
  );

  function rsvp(user, id, on) {
    const { ev } = eventFor(user, id);
    const changed = (on ? q.rsvp : q.unrsvp).run(ev.id, user.id).changes > 0;
    if (changed) {
      announce('GUILD_EVENT_UPDATE', load(ev.id));
      dispatch('EVENT_RSVP_UPDATE', { event_id: ev.id, guild_id: ev.guild_id, interested: on }, { user_ids: [user.id] });
    }
    return [204];
  }

  // Active events whose end has passed complete themselves. `sweepMs` (config) is for tests.
  const sweep = () => {
    try {
      for (const { id } of q.due.all(new Date().toISOString())) {
        if (q.finish.run(id).changes > 0) { const ev = load(id); if (ev) announce('GUILD_EVENT_UPDATE', ev); }
      }
    } catch (err) { clearInterval(timer); } // the database was closed
  };
  const timer = setInterval(sweep, Number(config.sweepMs) > 0 ? Number(config.sweepMs) : 60000);
  timer.unref();
}
