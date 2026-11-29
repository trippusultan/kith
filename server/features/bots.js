// Applications, bot users, slash commands and interactions (FEATURES.md 3.16.9 and 3.16.13).
import { mergeHooks } from '../rest.js';

const NAME_RE = /^[A-Za-z0-9_.]{2,32}$/; // registration's username rule
const CMD_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_INT64 = (1n << 63n) - 1n;
const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);
const TTL = 15 * 60 * 1000;
const MAX_PENDING = 5000;
const NO_PASSWORD = '!bot'; // never matches the "<salt>:<hash>" form, so verifyPassword always fails

export function setup({ db, store, bus, hooks, helpers, HttpError, newId }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS applications (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL,
      bot_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS applications_owner ON applications(owner_id);
    CREATE INDEX IF NOT EXISTS applications_bot ON applications(bot_user_id);
    CREATE TABLE IF NOT EXISTS app_commands (
      id TEXT PRIMARY KEY, application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      name TEXT NOT NULL, description TEXT NOT NULL, options TEXT NOT NULL DEFAULT '[]', UNIQUE (application_id, name));
    CREATE TABLE IF NOT EXISTS bot_users (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS message_interactions (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      interaction_id TEXT NOT NULL, user_id TEXT NOT NULL, command_name TEXT NOT NULL);`);
  const hasTable = (name) => !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

  const q = {
    insApp: db.prepare('INSERT INTO applications (id, owner_id, name, bot_user_id, created_at) VALUES (?, ?, ?, ?, ?)'),
    insBot: db.prepare('INSERT OR IGNORE INTO bot_users (user_id) VALUES (?)'),
    app: db.prepare('SELECT id, owner_id, name, bot_user_id FROM applications WHERE id = ?'),
    appByBot: db.prepare('SELECT id, owner_id, name, bot_user_id FROM applications WHERE bot_user_id = ?'),
    appsOf: db.prepare('SELECT id, name, bot_user_id FROM applications WHERE owner_id = ? ORDER BY id'),
    delApp: db.prepare('DELETE FROM applications WHERE id = ?'),
    isBot: db.prepare('SELECT 1 AS x FROM bot_users WHERE user_id = ?'),
    botGuilds: db.prepare('SELECT guild_id FROM members WHERE user_id = ?'),
    botIds: db.prepare('SELECT m.user_id FROM members m JOIN bot_users b ON b.user_id = m.user_id WHERE m.guild_id = ? ORDER BY m.rowid'),
    sessions: db.prepare('SELECT token_hash FROM sessions WHERE user_id = ?'),
    delSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    cmd: db.prepare(`SELECT c.id, c.application_id, c.name, c.description, c.options, a.bot_user_id
      FROM app_commands c JOIN applications a ON a.id = c.application_id WHERE c.id = ?`),
    cmds: db.prepare('SELECT id, name FROM app_commands WHERE application_id = ?'),
    cmdsOf: db.prepare('SELECT id, application_id, name, description, options FROM app_commands WHERE application_id = ? ORDER BY rowid'),
    guildCmds: db.prepare(`SELECT c.id, c.application_id, c.name, c.description, c.options, a.bot_user_id
      FROM app_commands c JOIN applications a ON a.id = c.application_id JOIN members m ON m.user_id = a.bot_user_id
      WHERE m.guild_id = ? ORDER BY m.rowid, c.rowid`),
    insCmd: db.prepare('INSERT INTO app_commands (id, application_id, name, description, options) VALUES (?, ?, ?, ?, ?)'),
    updCmd: db.prepare('UPDATE app_commands SET description = ?, options = ? WHERE id = ?'),
    delCmd: db.prepare('DELETE FROM app_commands WHERE id = ?'),
    insInteraction: db.prepare('INSERT OR REPLACE INTO message_interactions (message_id, interaction_id, user_id, command_name) VALUES (?, ?, ?, ?)'),
  };
  const isBot = (id) => q.isBot.get(String(id)) !== undefined;
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); db.exec('COMMIT'); return out; } catch (err) { db.exec('ROLLBACK'); throw err; }
  };
  const bad = (status, error, message) => new HttpError(status, error, message);
  const notFound = () => bad(404, 'not_found', 'Not found.');
  const userOf = (id) => { const u = store.getUser(id); return u ? { id: u.id, username: u.username } : { id: String(id), username: 'unknown' }; };
  const cmdOut = (r) => {
    let options = [];
    try { options = JSON.parse(r.options); } catch { /* stored by us; fall back to none */ }
    return { id: r.id, application_id: r.application_id, name: r.name, description: r.description, options };
  };
  const revoke = (userId) => {
    const hashes = q.sessions.all(userId).map((r) => r.token_hash);
    q.delSessions.run(userId);
    for (const token_hash of hashes) bus.emit('logout', { token_hash }); // ends their gateway streams
  };
  const ownedApp = (user, id) => {
    const app = q.app.get(String(id));
    if (!app) throw notFound();
    if (app.owner_id !== user.id) throw bad(403, 'forbidden', 'Only the owner can do that.');
    return app;
  };
  const appOut = (a) => ({ id: a.id, name: a.name, bot: userOf(a.bot_user_id) });

  // ---- interactions awaiting a reply live in memory (they last 15 minutes); answered ones are stored ----
  // a restart forgets unanswered interactions; persist them in a table if bots must survive restarts mid-command.
  const pending = new Map(); // id -> { id, application_id, bot_id, channel_id, user, command_name, at }
  const prune = () => {
    const cut = Date.now() - TTL;
    for (const [id, p] of pending) { if (p.at < cut || pending.size > MAX_PENDING) pending.delete(id); else break; } // insertion order is age order
  };
  const sweeper = setInterval(prune, 60000);
  sweeper.unref();

  // ---- applications ----
  const route = (method, pattern, handler, opts = {}) => hooks.routes.push({ method, pattern, opts, handler });
  const humanOnly = (user) => { if (isBot(user.id)) throw bad(403, 'forbidden', 'Bots cannot manage applications.'); };

  route('POST', '/api/applications', ({ user, body }) => {
    humanOnly(user);
    const name = helpers.text(body.name, 32);
    if (name === null) throw bad(400, 'invalid_name', 'Name must be 1 to 32 characters.');
    if (typeof body.username !== 'string' || !NAME_RE.test(body.username)) throw bad(400, 'invalid_username', 'Username must be 2 to 32 characters: letters, digits, "_" or ".".');
    const out = tx(() => {
      let bot;
      try { bot = store.createUser({ username: body.username, passwordHash: NO_PASSWORD }); } catch (err) {
        if (err.code === 'USERNAME_TAKEN') throw bad(409, 'username_taken', 'That username is already taken.');
        throw err;
      }
      q.insBot.run(bot.id);
      const id = newId();
      q.insApp.run(id, user.id, name, bot.id, new Date().toISOString());
      return { id, name, bot, token: store.createSession(bot.id) };
    });
    return [201, out];
  });

  route('GET', '/api/applications', ({ user }) => [200, q.appsOf.all(user.id).map(appOut)]);

  route('POST', '/api/applications/:id/reset-token', ({ user, params }) => {
    const app = ownedApp(user, params.id);
    revoke(app.bot_user_id);
    return [200, { token: store.createSession(app.bot_user_id) }];
  }, { noBody: true });

  route('DELETE', '/api/applications/:id', ({ user, params }) => {
    const app = ownedApp(user, params.id);
    const bot = userOf(app.bot_user_id);
    const guildIds = q.botGuilds.all(app.bot_user_id).map((r) => r.guild_id);
    tx(() => {
      for (const gid of guildIds) {
        store.removeMember(gid, bot.id);
        if (hasTable('member_roles')) db.prepare('DELETE FROM member_roles WHERE guild_id = ? AND user_id = ?').run(gid, bot.id);
      }
      revoke(bot.id);
      q.delApp.run(app.id); // cascades to the commands; the user row and old interactions stay
    });
    for (const [id, p] of pending) if (p.application_id === app.id) pending.delete(id);
    for (const gid of guildIds) {
      helpers.dispatch('GUILD_MEMBER_REMOVE', { guild_id: gid, user: bot }, { guild_id: gid });
      helpers.dispatch('GUILD_DELETE', { id: gid }, { user_ids: [bot.id] });
    }
    return [204];
  }, { noBody: true });

  route('POST', '/api/guilds/:id/bots', ({ user, params, body }) => {
    const guild = helpers.guildFor(user, params.id);
    helpers.requirePerm(user.id, guild, 'manage_guild');
    if (typeof body.application_id !== 'string') throw bad(400, 'invalid_application', 'application_id is required.');
    const app = q.app.get(body.application_id);
    if (!app) throw notFound();
    if (app.owner_id !== user.id) throw bad(403, 'forbidden', 'Only the owner of the application can add it.');
    if (store.addMember(guild.id, app.bot_user_id)) {
      helpers.dispatch('GUILD_MEMBER_ADD', { guild_id: guild.id, member: store.getMember(guild.id, app.bot_user_id) }, { guild_id: guild.id });
      helpers.dispatch('GUILD_CREATE', {
        ...mergeHooks(hooks.guildExtras, guild), guild,
        channels: helpers.listChannelsFor(guild.id, app.bot_user_id), members: store.listMembers(guild.id),
      }, { user_ids: [app.bot_user_id] });
    }
    return [204];
  });

  // ---- commands ----
  const text = (v, max) => { if (typeof v !== 'string') return null; const s = v.trim(); return s.length >= 1 && s.length <= max ? s : null; };
  // Returns the cleaned command list or null.
  function parseCommands(list) {
    if (!Array.isArray(list) || list.length > 50) return null;
    const names = new Set();
    const out = [];
    for (const c of list) {
      if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.name !== 'string' || !CMD_RE.test(c.name) || names.has(c.name)) return null;
      names.add(c.name);
      const description = text(c.description, 100);
      const raw = c.options === undefined ? [] : c.options;
      if (description === null || !Array.isArray(raw) || raw.length > 10) return null;
      const seen = new Set();
      const options = [];
      for (const o of raw) {
        if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.name !== 'string' || !CMD_RE.test(o.name) || seen.has(o.name)) return null;
        seen.add(o.name);
        const d = text(o.description, 100);
        if (d === null || (o.required !== undefined && typeof o.required !== 'boolean')) return null;
        options.push({ name: o.name, description: d, required: o.required === true });
      }
      out.push({ name: c.name, description, options });
    }
    return out;
  }
  // The PUT body is a JSON array, which the core JSON reader refuses, so this route (raw) reads its own.
  const readArray = (req, max = 512 * 1024) => new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let over = false;
    req.on('data', (c) => { size += c.length; if (size > max) over = true; else chunks.push(c); });
    req.on('end', () => {
      if (over) return reject(bad(413, 'payload_too_large', 'Request body is too large.'));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); } catch { reject(bad(400, 'invalid_json', 'Body is not valid JSON.')); }
    });
    req.on('error', () => reject(bad(400, 'invalid_request', 'Request could not be read.')));
  });

  route('PUT', '/api/applications/@me/commands', async ({ req, user }) => {
    const body = await readArray(req);
    const app = isBot(user.id) ? q.appByBot.get(user.id) : null;
    if (!app) throw bad(403, 'forbidden', 'Only a bot can register commands.');
    const list = parseCommands(body);
    if (!list) throw bad(400, 'invalid_commands', 'Commands must be an array of up to 50 valid commands.');
    // Same-named commands keep their id, so a client's cached command stays valid across a re-register.
    return [200, tx(() => {
      const old = new Map(q.cmds.all(app.id).map((r) => [r.name, r.id]));
      const keep = new Set(list.map((c) => c.name));
      for (const [n, id] of old) if (!keep.has(n)) q.delCmd.run(id);
      return list.map((c) => {
        const opts = JSON.stringify(c.options);
        let id = old.get(c.name);
        if (id) q.updCmd.run(c.description, opts, id); else { id = newId(); q.insCmd.run(id, app.id, c.name, c.description, opts); }
        return { id, application_id: app.id, name: c.name, description: c.description, options: c.options };
      });
    })];
  }, { raw: true });

  route('GET', '/api/guilds/:id/commands', ({ user, params }) => {
    const guild = helpers.guildFor(user, params.id);
    return [200, q.guildCmds.all(guild.id).map((r) => ({ ...cmdOut(r), bot: userOf(r.bot_user_id) }))];
  });

  // ---- interactions ----
  route('POST', '/api/channels/:id/interactions', ({ user, params, body }) => {
    const { channel, guild } = helpers.channelFor(user, params.id);
    if (!guild) throw notFound();
    if (channel.type === 'voice' || hooks.channelTypes[channel.type]?.text === false) throw bad(400, 'not_text_channel', 'This channel has no text messages.');
    const row = typeof body.command_id === 'string' ? q.cmd.get(body.command_id) : undefined;
    if (!row || !store.isMember(guild.id, row.bot_user_id) || !helpers.canView(row.bot_user_id, channel)) throw notFound();
    const invalid = () => bad(400, 'invalid_options', 'Options do not match the command.');
    const given = body.options === undefined ? {} : body.options;
    if (given === null || typeof given !== 'object' || Array.isArray(given)) throw invalid();
    const defs = cmdOut(row).options;
    const known = new Set(defs.map((o) => o.name));
    const options = {};
    for (const [k, v] of Object.entries(given)) {
      if (!known.has(k) || typeof v !== 'string' || v.length < 1 || v.length > 1000) throw invalid();
      options[k] = v;
    }
    for (const o of defs) if (o.required && !Object.hasOwn(options, o.name)) throw invalid();
    prune();
    const id = newId();
    pending.set(id, { id, application_id: row.application_id, bot_id: row.bot_user_id, channel_id: channel.id, user: userOf(user.id), command_name: row.name, at: Date.now() });
    helpers.dispatch('INTERACTION_CREATE', {
      id, application_id: row.application_id, command: { id: row.id, name: row.name }, options,
      channel_id: channel.id, guild_id: guild.id, user: userOf(user.id),
    }, { user_ids: [row.bot_user_id] });
    return [204];
  });

  // ---- replies: a bot's message carrying interaction_id ----
  const claimed = new WeakMap(); // message body -> interaction, from validateMessage to afterMessageCreate
  hooks.validateMessage.push(({ user, channel, body }) => {
    const iid = body?.interaction_id;
    if (iid === undefined || iid === null) return;
    const p = typeof iid === 'string' ? pending.get(iid) : undefined;
    if (!p || p.bot_id !== user.id || p.channel_id !== channel.id || Date.now() - p.at > TTL) {
      throw bad(400, 'invalid_interaction', 'That interaction cannot be answered here.');
    }
    claimed.set(body, p);
  });
  hooks.afterMessageCreate.push(({ message, body }) => {
    const p = body && claimed.get(body);
    if (!p) return;
    claimed.delete(body);
    pending.delete(p.id);
    q.insInteraction.run(key(message.id), p.id, p.user.id, p.command_name);
  });

  hooks.decorateMessages.push((messages) => {
    const ids = messages.map((m) => key(m.id)).filter((k) => k !== null);
    const by = new Map();
    for (let i = 0; i < ids.length; i += 400) {
      const slice = ids.slice(i, i + 400);
      for (const r of db.prepare(`SELECT CAST(message_id AS TEXT) AS id, interaction_id, user_id, command_name
        FROM message_interactions WHERE message_id IN (${slice.map(() => '?').join(',')})`).all(...slice)) by.set(r.id, r);
    }
    const bots = new Map();
    for (const m of messages) {
      const r = by.get(String(m.id));
      m.interaction = r ? { id: r.interaction_id, user: userOf(r.user_id), command_name: r.command_name } : null;
      const aid = m.author?.id;
      if (aid === undefined) continue;
      if (!bots.has(aid)) bots.set(aid, isBot(aid));
      if (bots.get(aid)) m.author.bot = true;
    }
  });

  hooks.guildExtras.push((guild) => ({ bot_ids: q.botIds.all(guild.id).map((r) => r.user_id) }));
}
