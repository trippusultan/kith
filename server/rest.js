// `headers` (optional) are written on the error response, e.g. { 'retry-after': '3' }.
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
export const tokenHash = (t) => createHash('sha256').update(String(t)).digest('hex');

export class HttpError extends Error {
  constructor(status, error, message, headers) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.error = error;
    this.headers = headers;
  }
}

// The registry features push into (FEATURES.md 2.1). Core reads it at request time, so order of registration is free.
export function createHooks() {
  return {
    routes: [], beforeRoute: [], validateMessage: [], afterMessageCreate: [], afterMessageUpdate: [],
    decorateMessages: [], channelAccess: [], channelAudience: [], guildExtras: [], ready: [],
    ops: {}, onDisconnect: [], permissions: null,
    // channel type and visibility seams (FEATURES.md 3.16.0)
    channelTypes: {}, // type -> { text: boolean } for feature channel types; text false means no message routes
    channelVisible: [], // fn(userId, channel) -> false hides a guild channel from that member
    loginChecks: [], // async fn({ user, body }) after the password matched, before a session exists; may throw
    limits: [], // fn(user, key) -> number or undefined: raises a per-user limit; helpers.limitFor takes the largest
  };
}

// Runs hooks that must not break the request they observe: a failing feature is logged, the core carries on.
export function eachHook(list, fn) {
  for (const hook of list) {
    try { fn(hook); } catch (err) { console.error('parley hook error:', err && err.message); }
  }
}

// Merges the objects returned by every hook in `list` (earlier keys are overwritten by later ones).
export function mergeHooks(list, arg) {
  const out = {};
  eachHook(list ?? [], (fn) => Object.assign(out, fn(arg)));
  return out;
}

const MAX_BODY = 64 * 1024;
const notFound = () => new HttpError(404, 'not_found', 'Not found.');

export function errorBody(err) {
  const body = { ...err.extra, error: err.error, message: err.message };
  const wait = err.headers && Number(err.headers['retry-after']);
  if (wait >= 0) body.retry_after = wait; // clients show the wait time from the body
  return body;
}

function send(res, status, body, headers) {
  if (res.headersSent) { res.end(); return; }
  const base = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers };
  if (status === 204) { res.writeHead(204, base).end(); return; }
  const json = JSON.stringify(body);
  res.writeHead(status, { ...base, 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

// Reads at most `max` bytes and parses a JSON object ({} when empty). Uses events rather than for-await
// so an oversized body does not destroy the socket before the 413 is written.
function readJson(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const tooBig = () => new HttpError(413, 'payload_too_large', 'Request body is too large.');
    const declared = Number(req.headers['content-length']);
    if (declared > max) return reject(tooBig());
    const chunks = [];
    let size = 0;
    const onData = (chunk) => {
      size += chunk.length;
      if (size > max) {
        req.off('data', onData);
        req.resume();
        reject(tooBig());
      } else chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      let parsed;
      try { parsed = JSON.parse(text); } catch { return reject(new HttpError(400, 'invalid_json', 'Body is not valid JSON.')); }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new HttpError(400, 'invalid_json', 'Body must be a JSON object.'));
      }
      resolve(parsed);
    });
    req.on('error', () => reject(new HttpError(400, 'invalid_request', 'Request could not be read.')));
  });
}

function bearer(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  return m ? m[1] : null;
}

// Trimmed string with length 1..max, or null.
function text(value, max) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s.length >= 1 && s.length <= max ? s : null;
}

const compile = ({ method, pattern, opts = {}, handler }) => ({
  method, pattern, opts, handler,
  names: [...pattern.matchAll(/:(\w+)/g)].map((m) => m[1]),
  re: new RegExp('^' + pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:\w+/g, '([^/]+)') + '$'),
});

/**
 * The client's address. Behind a reverse proxy every socket comes from the proxy, so with trustProxy on,
 * a loopback connection's address is taken from the last X-Forwarded-For entry (the one the proxy wrote).
 * A connection that did not come through a local proxy keeps its socket address, so it cannot claim another.
 */
export function clientIp(req, trustProxy = false) {
  const sock = req.socket?.remoteAddress ?? '';
  if (!trustProxy || !/^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/.test(sock)) return sock;
  const last = String(req.headers?.['x-forwarded-for'] ?? '').split(',').pop().trim();
  return isIP(last) ? last : sock;
}

export function createRestHandler({ store, auth, bus, hooks = createHooks(), trustProxy = false }) {
  const dispatch = (t, d, target) => bus.emit('dispatch', { t, d, ...target });

  // ---- helpers handed to features (FEATURES.md 2.1) ----
  // Non-members must not learn that a guild or channel exists, hence 404 for both.
  const guildFor = (user, id) => {
    const guild = store.getGuild(id);
    if (!guild || !store.isMember(guild.id, user.id)) throw notFound();
    return guild;
  };
  const channelFor = (user, id) => {
    const channel = store.getChannel(id);
    if (!channel) throw notFound();
    if (channel.guild_id !== null) {
      const guild = guildFor(user, channel.guild_id);
      if (!canView(user.id, channel)) throw notFound();
      return { channel, guild };
    }
    for (const hook of hooks.channelAccess) {
      const ok = hook(user, channel);
      if (ok === true) return { channel, guild: null };
      if (ok === false) break;
    }
    throw notFound();
  };
  // Guild channels are visible unless a channelVisible hook says false (a throwing hook hides: fail closed).
  let visibleLoggedAt = 0; // a broken visibility hook would otherwise log on every check
  function canView(userId, channel) {
    if (!channel || channel.guild_id === null) return true;
    for (const hook of hooks.channelVisible) {
      try { if (hook(userId, channel) === false) return false; } catch (err) {
        if (Date.now() - visibleLoggedAt > 60000) { visibleLoggedAt = Date.now(); console.error('parley hook error:', err && err.message); }
        return false;
      }
    }
    return true;
  }
  const listChannelsFor = (guildId, userId) => store.listChannels(guildId).filter((c) => canView(userId, c));
  const messageIn = (channel, id) => {
    const message = store.getMessage(id);
    if (!message || message.channel_id !== channel.id) throw notFound();
    return message;
  };
  const can = (userId, guild, perm) => (hooks.permissions ? !!hooks.permissions(userId, guild, perm) : guild.owner_id === userId);
  const requirePerm = (userId, guild, perm) => {
    if (!can(userId, guild, perm)) throw new HttpError(403, 'forbidden', `Missing permission ${perm}.`);
  };
  const audienceFor = (channel) => {
    if (channel.guild_id !== null) return { guild_id: channel.guild_id, channel_id: channel.id };
    for (const hook of hooks.channelAudience) {
      const ids = hook(channel);
      if (Array.isArray(ids)) return { user_ids: ids };
    }
    return { user_ids: [] };
  };
  const decorate = (messages) => {
    eachHook(hooks.decorateMessages, (hook) => hook(messages));
    return messages;
  };
  const getMessage = (id) => {
    const message = store.getMessage(id);
    return message ? decorate([message])[0] : null;
  };
  const dispatchMessageUpdate = (id) => {
    const message = getMessage(id);
    const channel = message && store.getChannel(message.channel_id);
    if (channel) dispatch('MESSAGE_UPDATE', message, audienceFor(channel));
  };
  // The base value, or the largest finite number a limits hook returns for this user (a throwing hook is skipped).
  const limitFor = (user, key, base) => {
    let n = base;
    if (user) eachHook(hooks.limits, (fn) => { const v = fn(user, key); if (Number.isFinite(v) && v > n) n = v; });
    return n;
  };
  const checkContent = (draft, user) => {
    const max = limitFor(user, 'messageLength', 2000);
    if (draft.content.length > max || (draft.content === '' && !draft.allowEmpty)) {
      throw new HttpError(400, 'invalid_content', `Content must be 1 to ${max} characters.`);
    }
  };
  // The one way a message is created: core POST, webhooks, crossposts, system messages and bot replies all come here.
  // validate false skips validateMessage (the caller vouches for it); allowEmpty lets a system message carry no text.
  const postMessage = ({ channel, guild = null, user, body = {}, content, validate = true, allowEmpty = false }) => {
    const raw = content ?? body.content;
    const draft = { content: typeof raw === 'string' ? raw.trim() : '', allowEmpty };
    if (validate) for (const hook of hooks.validateMessage) hook({ user, channel, guild, body, draft });
    checkContent(draft, user);
    const message = store.createMessage({ channelId: channel.id, authorId: user.id, content: draft.content });
    if (!message) throw notFound();
    eachHook(hooks.afterMessageCreate, (hook) => hook({ message, user, channel, guild, body }));
    decorate([message]);
    dispatch('MESSAGE_CREATE', message, audienceFor(channel));
    return message;
  };
  const helpers = {
    dispatch, text, guildFor, channelFor, messageIn, can, requirePerm, audienceFor, decorate,
    getMessage, dispatchMessageUpdate, readJson, canView, listChannelsFor, postMessage, limitFor,
    isConnected: () => false, // index.js replaces this once the gateway exists
  };

  // ---- core-only helpers ----
  const textChannelFor = (user, id) => {
    const found = channelFor(user, id);
    const t = found.channel.type;
    if (t === 'voice' || hooks.channelTypes[t]?.text === false) throw new HttpError(400, 'not_text_channel', 'This channel has no text messages.');
    return found;
  };
  // GUILD_CREATE goes to one user, so it carries only the channels that user can see.
  const guildPayload = (guild, userId) => ({
    ...mergeHooks(hooks.guildExtras, guild), // core keys win over feature keys
    guild, channels: listChannelsFor(guild.id, userId), members: store.listMembers(guild.id),
  });

  // [method, pattern, options, handler]; a handler returns [status, body] or nothing for 204.
  const core = [
    ['POST', '/api/auth/register', { public: true }, async ({ body }) => [201, await auth.register(body.username, body.password)]],
    ['POST', '/api/auth/login', { public: true }, async ({ body }) => [200, await auth.login(body.username, body.password, async (user) => { for (const hook of hooks.loginChecks) await hook({ user, body }); })]],
    ['POST', '/api/auth/logout', { noBody: true }, ({ req }) => { const token = bearer(req); auth.logout(token); bus.emit('logout', { token_hash: tokenHash(token) }); return [204]; }],
    ['GET', '/api/users/@me', {}, ({ user }) => [200, user]],
    ['GET', '/api/guilds', {}, ({ user }) => [200, store.listGuildsForUser(user.id)]],
    ['POST', '/api/guilds', {}, ({ user, body }) => {
      const name = text(body.name, 100);
      if (name === null) throw new HttpError(400, 'invalid_name', 'Name must be 1 to 100 characters.');
      const guild = store.createGuild({ name, ownerId: user.id });
      dispatch('GUILD_CREATE', guildPayload(guild, user.id), { user_ids: [user.id] });
      return [201, guild];
    }],
    ['GET', '/api/guilds/:id', {}, ({ user, params }) => [200, guildFor(user, params.id)]],
    ['GET', '/api/guilds/:id/channels', {}, ({ user, params }) => [200, listChannelsFor(guildFor(user, params.id).id, user.id)]],
    ['POST', '/api/guilds/:id/channels', {}, ({ user, params, body }) => {
      const guild = guildFor(user, params.id);
      requirePerm(user.id, guild, 'manage_channels');
      const type = body.type === undefined ? 'text' : body.type;
      if (type !== 'text' && type !== 'voice' && !Object.hasOwn(hooks.channelTypes, type)) throw new HttpError(400, 'invalid_type', 'Unknown channel type.');
      const name = text(body.name, 100)?.toLowerCase().replace(/\s+/g, '-');
      if (!name) throw new HttpError(400, 'invalid_name', 'Name must be 1 to 100 characters.');
      const channel = store.createChannel({ guildId: guild.id, name, type });
      dispatch('CHANNEL_CREATE', channel, { guild_id: guild.id });
      return [201, channel];
    }],
    ['GET', '/api/guilds/:id/members', {}, ({ user, params }) => [200, store.listMembers(guildFor(user, params.id).id)]],
    ['POST', '/api/guilds/:id/invites', {}, ({ user, params }) => {
      const guild = guildFor(user, params.id);
      return [201, store.createInvite({ guildId: guild.id, creatorId: user.id })];
    }],
    ['POST', '/api/invites/:code', {}, ({ user, params }) => {
      const invite = store.getInvite(params.code);
      const guild = invite && store.getGuild(invite.guild_id);
      if (!guild) throw notFound();
      if (store.addMember(guild.id, user.id)) {
        dispatch('GUILD_MEMBER_ADD', { guild_id: guild.id, member: store.getMember(guild.id, user.id) }, { guild_id: guild.id });
        dispatch('GUILD_CREATE', guildPayload(guild, user.id), { user_ids: [user.id] });
      }
      return [200, guild];
    }],
    ['GET', '/api/channels/:id/messages', {}, ({ user, params, query }) => {
      const { channel } = textChannelFor(user, params.id);
      const page = {};
      for (const key of ['before', 'after', 'around', 'limit']) {
        const v = query.get(key);
        if (v !== null && !(key === 'limit' ? /^\d{1,9}$/ : /^\d{1,19}$/).test(v)) {
          throw new HttpError(400, 'invalid_query', '"before", "after", "around" and "limit" must be non-negative integers.');
        }
        page[key] = v ?? undefined;
      }
      return [200, decorate(store.listMessages(channel.id, page))];
    }],
    ['POST', '/api/channels/:id/messages', {}, ({ user, params, body }) => {
      const { channel, guild } = textChannelFor(user, params.id);
      return [201, postMessage({ channel, guild, user, body })];
    }],
    ['PATCH', '/api/channels/:id/messages/:mid', {}, ({ user, params, body }) => {
      const { channel, guild } = textChannelFor(user, params.id);
      const existing = messageIn(channel, params.mid);
      if (existing.author.id !== user.id) throw new HttpError(403, 'forbidden', 'Only the author can edit a message.');
      // edits never run validateMessage (it would re-claim attachments etc.), so an edit cannot empty a message.
      const draft = { content: typeof body.content === 'string' ? body.content.trim() : '', allowEmpty: false };
      checkContent(draft, user);
      const message = store.updateMessage(existing.id, draft.content);
      if (!message) throw notFound();
      eachHook(hooks.afterMessageUpdate, (hook) => hook({ message, user, channel, guild }));
      decorate([message]);
      dispatch('MESSAGE_UPDATE', message, audienceFor(channel));
      return [200, message];
    }],
    ['DELETE', '/api/channels/:id/messages/:mid', { noBody: true }, ({ user, params }) => {
      const { channel, guild } = textChannelFor(user, params.id);
      const existing = messageIn(channel, params.mid);
      if (existing.author.id !== user.id && !(guild && can(user.id, guild, 'manage_messages'))) {
        throw new HttpError(403, 'forbidden', 'Only the author or a moderator can delete a message.');
      }
      if (!store.deleteMessage(existing.id)) throw notFound();
      dispatch('MESSAGE_DELETE', { id: existing.id, channel_id: channel.id, guild_id: channel.guild_id }, audienceFor(channel));
      return [204];
    }],
    ['POST', '/api/channels/:id/typing', { noBody: true }, ({ user, params }) => {
      const { channel } = textChannelFor(user, params.id);
      dispatch('TYPING_START', { channel_id: channel.id, guild_id: channel.guild_id, user_id: user.id, timestamp: Date.now() }, audienceFor(channel));
      return [204];
    }],
  ].map(([method, pattern, opts, handler]) => compile({ method, pattern, opts, handler }));

  const compiled = new WeakMap(); // feature routes are compiled the first time they are seen
  const featureRoutes = () => hooks.routes.map((r) => compiled.get(r) ?? (compiled.set(r, compile(r)), compiled.get(r)));

  async function handleRest(req, res) {
    if (!req.url || !req.url.startsWith('/api/')) return false;
    try {
      const url = new URL(req.url, 'http://parley.local');
      const matches = [...core, ...featureRoutes()].map((r) => ({ r, m: r.re.exec(url.pathname) })).filter((x) => x.m);
      if (!matches.length) throw notFound();
      const hit = matches.find((x) => x.r.method === req.method);
      if (!hit) {
        res.setHeader('allow', [...new Set(matches.map((x) => x.r.method))].join(', '));
        throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      }
      const { r, m } = hit;
      let user = null;
      if (!r.opts.public) {
        const token = bearer(req);
        user = token && auth.userFromToken(token);
        if (!user) throw new HttpError(401, 'unauthorized', 'Missing or invalid token.');
      }
      const ip = clientIp(req, trustProxy);
      for (const hook of hooks.beforeRoute) await hook({ req, user, route: { method: r.method, pattern: r.pattern }, ip });
      const params = {};
      try { r.names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]); }); } catch { throw notFound(); }
      const body = r.opts.raw || r.opts.noBody ? {} : await readJson(req);
      const out = await r.handler({ req, res, user, params, body, query: url.searchParams, ip });
      if (r.opts.raw && res.headersSent) return true; // the raw handler wrote (and ends) the response itself
      const [status, payload] = out || [204];
      send(res, status, payload);
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 413 && !res.headersSent) res.setHeader('connection', 'close');
        send(res, err.status, errorBody(err), err.headers);
      } else {
        console.error('parley rest error:', err && err.message);
        send(res, 500, { error: 'internal', message: 'Internal error.' });
      }
    }
    return true;
  }
  handleRest.hooks = hooks;
  handleRest.helpers = helpers;
  return handleRest;
}
