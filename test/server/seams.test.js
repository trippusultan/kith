import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../server/index.js';
import { HttpError } from '../../server/rest.js';

async function boot(feature, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-seams-'));
  const app = createApp({ dbFile: ':memory:', dataDir: path.join(dir, 'data'), features: feature ? [feature] : [], config });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, { token, body, raw, headers } = {}) => {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    const res = await fetch(base + p, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const t = await res.text();
    return { status: res.status, headers: res.headers, body: t ? JSON.parse(t) : null };
  };
  const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'password123' } })).body;
  const seen = [];
  app.bus.on('dispatch', (p) => seen.push(p));
  return { app, base, call, reg, seen, dir, close() { app.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('createApp: feature names, objects, dataDir and features.json', async () => {
  assert.throws(() => createApp({ dbFile: ':memory:', features: ['nope-not-here'] }), { message: 'unknown feature nope-not-here' });
  assert.throws(() => createApp({ dbFile: ':memory:', features: [{ name: 'x' }] }), /no setup function/);
  const t = await boot({ name: 'cfg', setup(api) { api.store.db_probe = api.config; } }, { cfg: { a: 1 }, other: { b: 2 } });
  try {
    assert.deepEqual(t.app.store.db_probe, { a: 1 });
    assert.ok(fs.statSync(path.join(t.dir, 'data')).isDirectory());
    const res = await fetch(t.base + '/features.json');
    const list = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(list, [...list].sort());
    assert.equal((await fetch(t.base + '/features.json', { method: 'POST' })).status, 405);
    assert.equal((await fetch(t.base + '/%2e%2e/%2e%2e/package.json')).status === 200, false, 'path traversal fails');
    assert.equal((await fetch(t.base + '/index.html%00.js')).status, 400);
  } finally { t.close(); }
});

test('an in-memory app without dataDir uses a temp dir and removes it on close', () => {
  const app = createApp({ dbFile: ':memory:', features: [] });
  assert.ok(fs.existsSync(app.dataDir));
  app.close();
  app.close(); // idempotent
  assert.equal(fs.existsSync(app.dataDir), false);
});

test('a failing setup closes everything and rethrows', () => {
  assert.throws(() => createApp({ dbFile: ':memory:', features: [{ name: 'boom', setup() { throw new Error('setup failed'); } }] }), /setup failed/);
});

test('feature routes: auth, public, raw, readJson, wrong method, HttpError headers and retry_after', async () => {
  const t = await boot({
    name: 'probe',
    setup({ hooks, helpers, HttpError: E }) {
      hooks.routes.push(
        { method: 'GET', pattern: '/api/probe/:x', opts: {}, handler: ({ params, query, user }) => [200, { x: params.x, q: query.get('q'), me: user.username }] },
        { method: 'GET', pattern: '/api/open', opts: { public: true }, handler: ({ user }) => [200, { user }] },
        { method: 'PUT', pattern: '/api/raw', opts: { raw: true }, handler: async ({ req }) => { let n = 0; for await (const c of req) n += c.length; return [200, { n }]; } },
        { method: 'POST', pattern: '/api/json', opts: { raw: true }, handler: async ({ req }) => [200, await helpers.readJson(req, 50)] },
        { method: 'GET', pattern: '/api/stream', opts: { raw: true }, handler: ({ res }) => { res.writeHead(200, { 'content-type': 'text/plain' }); setTimeout(() => res.end('late'), 30); } },
        { method: 'GET', pattern: '/api/limited', opts: {}, handler: () => { throw new E(429, 'rate_limited', 'slow down', { 'retry-after': '7' }); } },
        { method: 'GET', pattern: '/api/crash', opts: {}, handler: () => { throw new Error('secret detail'); } },
      );
    },
  });
  try {
    const a = await t.reg('alice');
    assert.deepEqual((await t.call('GET', '/api/probe/a%20b?q=1', { token: a.token })).body, { x: 'a b', q: '1', me: 'alice' });
    assert.equal((await t.call('GET', '/api/probe/1')).status, 401);
    assert.equal((await t.call('GET', '/api/probe/1', { token: 'bad' })).status, 401);
    assert.deepEqual((await t.call('GET', '/api/open')).body, { user: null });
    const wrong = await t.call('POST', '/api/probe/1', { token: a.token });
    assert.deepEqual([wrong.status, wrong.body.error, wrong.headers.get('allow')], [405, 'method_not_allowed', 'GET']);
    assert.equal((await t.call('PUT', '/api/raw', { token: a.token, raw: 'x'.repeat(70000) })).body.n, 70000, 'raw bodies skip the 64 KB cap');
    assert.equal((await t.call('POST', '/api/json', { token: a.token, raw: '{"k":1}' })).body.k, 1);
    assert.equal((await t.call('POST', '/api/json', { token: a.token, raw: '' })).status, 200);
    assert.equal((await t.call('POST', '/api/json', { token: a.token, raw: '{"k":"' + 'x'.repeat(100) + '"}' })).body.error, 'payload_too_large');
    assert.equal((await t.call('POST', '/api/json', { token: a.token, raw: '{bad' })).body.error, 'invalid_json');
    assert.equal(await (await fetch(t.base + '/api/stream', { headers: { authorization: 'Bearer ' + a.token } })).text(), 'late', 'a raw handler that ends later is not cut off');
    const lim = await t.call('GET', '/api/limited', { token: a.token });
    assert.deepEqual([lim.status, lim.headers.get('retry-after'), lim.body], [429, '7', { error: 'rate_limited', message: 'slow down', retry_after: 7 }]);
    const crash = await t.call('GET', '/api/crash', { token: a.token });
    assert.deepEqual(crash.body, { error: 'internal', message: 'Internal error.' });
  } finally { t.close(); }
});

test('core routes with hooks: channels, messages, permissions, logout', async () => {
  const calls = [];
  let grantee = null;
  const t = await boot({
    name: 'probe',
    setup({ hooks }) {
      hooks.beforeRoute.push(({ route, user }) => calls.push([route.method, route.pattern, user ? user.username : null]));
      hooks.validateMessage.push(({ draft, body }) => { if (body.empty) draft.allowEmpty = true; });
      hooks.decorateMessages.push((ms) => ms.forEach((m) => { m.tag = 'x'; }));
      hooks.guildExtras.push(() => ({ channels: 'must not override core', extra: 1 }));
      hooks.permissions = (uid, guild, perm) => guild.owner_id === uid || (uid === grantee && perm === 'manage_messages');
    },
  });
  try {
    const a = await t.reg('alice'); const b = await t.reg('bob');
    assert.deepEqual(calls.at(-1), ['POST', '/api/auth/register', null]);
    const g = (await t.call('POST', '/api/guilds', { token: a.token, body: { name: 'G' } })).body;
    const gc = t.seen.find((p) => p.t === 'GUILD_CREATE').d;
    assert.equal(gc.extra, 1); assert.ok(Array.isArray(gc.channels), 'core keys beat feature keys');
    const gen = (await t.call('GET', `/api/guilds/${g.id}/channels`, { token: a.token })).body[0];
    const code = (await t.call('POST', `/api/guilds/${g.id}/invites`, { token: a.token })).body.code;
    await t.call('POST', `/api/invites/${code}`, { token: b.token });
    assert.equal((await t.call('POST', `/api/guilds/${g.id}/channels`, { token: b.token, body: { name: 'x' } })).status, 403);
    for (const type of ['stage', null, 5, 'dm']) {
      assert.equal((await t.call('POST', `/api/guilds/${g.id}/channels`, { token: a.token, body: { name: 'x', type } })).body.error, 'invalid_type', String(type));
    }
    const voice = (await t.call('POST', `/api/guilds/${g.id}/channels`, { token: a.token, body: { name: 'Lounge Room', type: 'voice' } })).body;
    assert.deepEqual([voice.name, voice.type, voice.position], ['lounge-room', 'voice', 1]);
    for (const [m, p] of [['GET', 'messages'], ['POST', 'messages'], ['POST', 'typing']]) {
      assert.equal((await t.call(m, `/api/channels/${voice.id}/${p}`, { token: a.token, body: m === 'POST' ? { content: 'hi' } : undefined })).body.error, 'not_text_channel', p);
    }
    // content rules
    const post = (token, body) => t.call('POST', `/api/channels/${gen.id}/messages`, { token, body });
    assert.equal((await post(a.token, { content: '   ' })).body.error, 'invalid_content');
    assert.equal((await post(a.token, { content: 5 })).body.error, 'invalid_content');
    assert.equal((await post(a.token, { content: 'x'.repeat(2001), empty: true })).body.error, 'invalid_content');
    const empty = await post(a.token, { content: '  ', empty: true });
    assert.deepEqual([empty.status, empty.body.content, empty.body.tag], [201, '', 'x']);
    // edit cannot empty a message even when the hook would allow it on create
    assert.equal((await t.call('PATCH', `/api/channels/${gen.id}/messages/${empty.body.id}`, { token: a.token, body: { content: ' ', empty: true } })).body.error, 'invalid_content');
    // delete: default is author or owner; permission hook can widen it
    const mb = (await post(b.token, { content: 'bob says' })).body;
    const ma = (await post(a.token, { content: 'alice says' })).body;
    assert.equal((await t.call('DELETE', `/api/channels/${gen.id}/messages/${ma.id}`, { token: b.token })).status, 403);
    grantee = b.user.id;
    assert.equal((await t.call('DELETE', `/api/channels/${gen.id}/messages/${ma.id}`, { token: b.token })).status, 204);
    assert.equal((await t.call('DELETE', `/api/channels/${gen.id}/messages/${mb.id}`, { token: a.token })).status, 204);
    // paging parameters
    for (const q of ['after=x', 'around=1.5', 'before=', 'limit=-1', 'after=' + '9'.repeat(20)]) {
      assert.equal((await t.call('GET', `/api/channels/${gen.id}/messages?${q}`, { token: a.token })).body.error, 'invalid_query', q);
    }
    // logout revokes only that token
    const a2 = (await t.call('POST', '/api/auth/login', { body: { username: 'alice', password: 'password123' } })).body;
    assert.equal((await t.call('POST', '/api/auth/logout', { token: a2.token })).status, 204);
    assert.equal((await t.call('GET', '/api/users/@me', { token: a2.token })).status, 401);
    assert.equal((await t.call('GET', '/api/users/@me', { token: a.token })).status, 200);
    assert.equal((await t.call('POST', '/api/auth/logout')).status, 401);
    assert.equal((await fetch(t.base + '/gateway?token=' + a2.token)).status, 401);
  } finally { t.close(); }
});

test('a beforeRoute rejection stops the request and failing after-hooks do not lose the message', async () => {
  let block = false;
  const t = await boot({
    name: 'probe',
    setup({ hooks }) {
      hooks.beforeRoute.push(() => { if (block) throw new HttpError(429, 'rate_limited', 'no', { 'retry-after': '2' }); });
      hooks.afterMessageCreate.push(() => { throw new Error('feature bug'); });
      hooks.decorateMessages.push(() => { throw new Error('decorator bug'); });
    },
  });
  const log = console.error; console.error = () => {};
  try {
    const a = await t.reg('alice');
    const g = (await t.call('POST', '/api/guilds', { token: a.token, body: { name: 'G' } })).body;
    const gen = (await t.call('GET', `/api/guilds/${g.id}/channels`, { token: a.token })).body[0];
    const r = await t.call('POST', `/api/channels/${gen.id}/messages`, { token: a.token, body: { content: 'still sent' } });
    assert.equal(r.status, 201);
    assert.equal(t.seen.at(-1).t, 'MESSAGE_CREATE');
    block = true;
    const blocked = await t.call('GET', '/api/users/@me', { token: a.token });
    assert.deepEqual([blocked.status, blocked.headers.get('retry-after'), blocked.body.retry_after], [429, '2', 2]);
    block = false;
    assert.equal((await t.call('GET', `/api/channels/${gen.id}/messages`, { token: a.token })).body.length, 1);
  } finally { console.error = log; t.close(); }
});

test('channels without a guild go through channelAccess and channelAudience', async () => {
  const t0 = await boot(null);
  t0.close();
  let dm = null; const members = new Set();
  const t = await boot({
    name: 'probe',
    setup({ hooks }) {
      hooks.channelAccess.push((user, ch) => (ch.id === dm.id ? members.has(user.id) : undefined));
      hooks.channelAudience.push((ch) => (ch.id === dm.id ? [...members] : undefined));
    },
  });
  try {
    const a = await t.reg('alice'); const b = await t.reg('bob'); const c = await t.reg('carol');
    dm = t.app.store.createChannel({ guildId: null, name: '', type: 'dm' });
    members.add(a.user.id); members.add(b.user.id);
    assert.equal((await t.call('GET', `/api/channels/${dm.id}/messages`, { token: c.token })).status, 404);
    const m = (await t.call('POST', `/api/channels/${dm.id}/messages`, { token: a.token, body: { content: 'hello' } })).body;
    assert.equal(m.guild_id, null);
    assert.deepEqual(t.seen.at(-1).user_ids, [a.user.id, b.user.id]);
    assert.equal(t.seen.at(-1).guild_id, undefined);
    await t.call('PATCH', `/api/channels/${dm.id}/messages/${m.id}`, { token: a.token, body: { content: 'hello!' } });
    assert.equal(t.seen.at(-1).t, 'MESSAGE_UPDATE');
    await t.call('POST', `/api/channels/${dm.id}/typing`, { token: b.token });
    assert.deepEqual([t.seen.at(-1).t, t.seen.at(-1).d.guild_id], ['TYPING_START', null]);
    assert.equal((await t.call('DELETE', `/api/channels/${dm.id}/messages/${m.id}`, { token: b.token })).status, 403, 'dm: author only');
    assert.equal((await t.call('DELETE', `/api/channels/${dm.id}/messages/${m.id}`, { token: a.token })).status, 204);
    assert.deepEqual(t.seen.at(-1).d, { id: m.id, channel_id: dm.id, guild_id: null });
  } finally { t.close(); }
});

test('helpers: can, requirePerm, text, audienceFor, dispatchMessageUpdate', async () => {
  let h;
  const t = await boot({ name: 'probe', setup(api) { h = api.helpers; } });
  try {
    const a = await t.reg('alice'); const b = await t.reg('bob');
    const g = (await t.call('POST', '/api/guilds', { token: a.token, body: { name: 'G' } })).body;
    const gen = t.app.store.listChannels(g.id)[0];
    const guild = t.app.store.getGuild(g.id);
    assert.equal(h.can(a.user.id, guild, 'manage_roles'), true);
    assert.equal(h.can(b.user.id, guild, 'manage_roles'), false);
    assert.throws(() => h.requirePerm(b.user.id, guild, 'kick_members'), { status: 403, error: 'forbidden' });
    assert.equal(h.text('  hi ', 5), 'hi'); assert.equal(h.text('   ', 5), null); assert.equal(h.text('toolong', 3), null); assert.equal(h.text(4, 3), null);
    assert.throws(() => h.guildFor(b.user, g.id), { status: 404 });
    assert.deepEqual(h.channelFor(a.user, gen.id), { channel: gen, guild });
    assert.deepEqual(h.audienceFor(gen), { guild_id: g.id, channel_id: gen.id });
    assert.deepEqual(h.audienceFor({ guild_id: null, id: 'x' }), { user_ids: [] });
    const m = t.app.store.createMessage({ channelId: gen.id, authorId: a.user.id, content: 'x' });
    t.seen.length = 0;
    h.dispatchMessageUpdate(m.id);
    assert.deepEqual([t.seen[0].t, t.seen[0].guild_id, t.seen[0].d.edited_at], ['MESSAGE_UPDATE', g.id, null]);
    h.dispatchMessageUpdate('123'); // unknown id: nothing happens
    assert.equal(t.seen.length, 1);
    assert.equal(h.getMessage('123'), null);
  } finally { t.close(); }
});

import { createApp as _createApp } from '../../server/index.js';
test('S10/S6/isConnected: security headers and logout ends streams', async () => {
  const app = _createApp({ dbFile: ':memory:' });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    for (const p of ['/', '/features.json']) {
      const r = await fetch(base + p); await r.text();
      assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
    }
    const reg = await (await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'zed', password: 'password123' }) })).json();
    const ac = new AbortController();
    const st = await fetch(`${base}/gateway?token=${reg.token}`, { signal: ac.signal });
    const reader = st.body.getReader();
    await reader.read();
    await fetch(base + '/api/auth/logout', { method: 'POST', headers: { authorization: 'Bearer ' + reg.token } });
    let done = false;
    for (let i = 0; i < 10 && !done; i++) done = (await reader.read()).done;
    assert.ok(done, 'stream ended');
  } finally { app.close(); }
});

test('isConnected helper is true only while the user has an open stream', async () => {
  let h;
  const app = createApp({ dbFile: ':memory:', features: [{ name: 'x', setup: (c) => { h = c.helpers; } }] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const reg = await (await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'yan', password: 'password123' }) })).json();
    assert.equal(h.isConnected(reg.user.id), false);
    const ac = new AbortController();
    const st = await fetch(`${base}/gateway?token=${reg.token}`, { signal: ac.signal });
    await st.body.getReader().read();
    assert.equal(h.isConnected(reg.user.id), true);
    ac.abort();
  } finally { app.close(); }
});
