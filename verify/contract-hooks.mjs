// Contract check (server seams, FEATURES.md sections 1 and 2.1).
// Drives a throwaway "probe" feature through every server hook, migrates a revision-2 database, and checks the new core routes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/index.js';
import { HttpError } from '../server/rest.js';
import { assert, listen, client, sse, isDispatch, tap } from './lib.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-hooks-'));
const open = [];
const apps = [];
try {
  // ---- 1. migration of a revision-2 database (schema copied from the revision-2 store) ----
  const oldFile = path.join(dir, 'old.db');
  const old = new DatabaseSync(oldFile);
  old.exec(`
CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE guilds (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE members (guild_id TEXT NOT NULL REFERENCES guilds(id), user_id TEXT NOT NULL REFERENCES users(id), joined_at TEXT NOT NULL, PRIMARY KEY (guild_id, user_id));
CREATE TABLE channels (id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id), name TEXT NOT NULL, position INTEGER NOT NULL);
CREATE TABLE invites (code TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id), creator_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id), guild_id TEXT NOT NULL, author_id TEXT NOT NULL REFERENCES users(id), content TEXT NOT NULL, created_at TEXT NOT NULL, edited_at TEXT);
INSERT INTO users VALUES ('100', 'olduser', 'x:y', '2026-01-01T00:00:00.000Z');
INSERT INTO guilds VALUES ('200', 'Old Guild', '100', '2026-01-01T00:00:00.000Z');
INSERT INTO members VALUES ('200', '100', '2026-01-01T00:00:00.000Z');
INSERT INTO channels VALUES ('300', '200', 'general', 0);
INSERT INTO invites VALUES ('abcdEFGH12', '200', '100', '2026-01-01T00:00:00.000Z');
INSERT INTO messages VALUES (400, '300', '200', '100', 'kept across the migration', '2026-01-01T00:00:00.000Z', NULL);`);
  old.close();
  const migrated = createApp({ dbFile: oldFile, dataDir: path.join(dir, 'd1'), features: [] }); apps.push(migrated);
  assert.deepEqual(migrated.store.getChannel('300'), { id: '300', guild_id: '200', name: 'general', position: 0, type: 'text', parent_id: null });
  assert.equal(migrated.store.getMessage('400').content, 'kept across the migration');
  assert.ok(migrated.store.db.prepare('PRAGMA user_version').get().user_version >= 3, 'user_version records the migration');
  assert.equal(migrated.store.deleteGuild('200'), true);
  assert.equal(migrated.store.getChannel('300'), null, 'channels cascade with the guild');
  assert.equal(migrated.store.getMessage('400'), null, 'messages cascade with the guild');
  assert.equal(migrated.store.getInvite('abcdEFGH12'), null, 'invites cascade with the guild');
  migrated.close(); apps.length = 0;

  // ---- 2. a probe feature exercising every hook ----
  const seen = { after: [], afterUpdate: [], disconnect: [], ops: [] };
  let grantee = null; let dmChannelId = null; const dmUsers = new Set();
  const probe = {
    name: 'probe',
    setup(api) {
      const { hooks, helpers } = api;
      assert.ok(api.db && api.store && api.bus && api.auth && api.dataDir && api.newId && api.HttpError, 'setup api fields');
      assert.deepEqual(api.config, { knob: 7 });
      hooks.routes.push(
        { method: 'GET', pattern: '/api/probe/:x', opts: {}, handler: ({ user, params, query }) => [200, { x: params.x, q: query.get('q'), me: user.id }] },
        { method: 'GET', pattern: '/api/probe-public', opts: { public: true }, handler: ({ user }) => [200, { user }] },
        { method: 'POST', pattern: '/api/probe-raw', opts: { raw: true }, handler: async ({ req, res }) => {
          let n = 0; for await (const c of req) n += c.length;
          res.writeHead(202, { 'content-type': 'text/plain' }); res.end('raw ' + n);
        } },
        { method: 'POST', pattern: '/api/probe-json', opts: { raw: true }, handler: async ({ req }) => [200, await helpers.readJson(req, 1024)] },
        { method: 'POST', pattern: '/api/probe-update/:mid', opts: {}, handler: ({ params }) => { helpers.dispatchMessageUpdate(params.mid); return [204]; } },
        { method: 'POST', pattern: '/api/probe-teapot', opts: {}, handler: () => { throw new HttpError(418, 'teapot', 'short and stout', { 'x-probe': 'yes' }); } },
      );
      hooks.beforeRoute.push(({ req, route }) => { if (req.headers['x-block'] && route.pattern) throw new HttpError(429, 'rate_limited', 'blocked', { 'retry-after': '3' }); });
      hooks.validateMessage.push(({ body, draft }) => {
        if (body.probe_reject) throw new HttpError(400, 'probe_rejected', 'no');
        if (body.probe_empty) draft.allowEmpty = true;
      });
      hooks.afterMessageCreate.push(({ message, body }) => seen.after.push([message.id, body.probe_tag]));
      hooks.afterMessageUpdate.push(({ message }) => seen.afterUpdate.push(message.id));
      hooks.decorateMessages.push((messages) => { for (const m of messages) m.probe = 'decorated'; });
      hooks.channelAccess.push((user, channel) => (channel.id === dmChannelId ? dmUsers.has(user.id) : undefined));
      hooks.channelAudience.push((channel) => (channel.id === dmChannelId ? [...dmUsers] : undefined));
      hooks.guildExtras.push((guild) => ({ probe_extra: 'g' + guild.id }));
      hooks.ready.push((user) => ({ probe_ready: user.id }));
      hooks.ops[9] = ({ user, d }) => { if (d.bad) throw new HttpError(400, 'bad_probe', 'bad'); seen.ops.push([user.id, d.v]); };
      hooks.onDisconnect.push((userId) => seen.disconnect.push(userId));
      hooks.permissions = (userId, guild, perm) => guild.owner_id === userId || (userId === grantee && (perm === 'manage_channels' || perm === 'manage_messages'));
    },
  };
  const app = createApp({ dbFile: ':memory:', dataDir: path.join(dir, 'd2'), features: [probe], config: { probe: { knob: 7 } } }); apps.push(app);
  const base = await listen(app.server); const call = client(base); const t = tap(app.bus);
  const reg = async (u) => (await call('POST', '/api/auth/register', { body: { username: u, password: 'password-' + u } })).body;
  const alice = await reg('alice'); const bob = await reg('bob'); const carol = await reg('carol');

  // routes, public, raw, readJson, 405, beforeRoute, HttpError headers
  assert.deepEqual((await call('GET', '/api/probe/7?q=hi', { token: alice.token })).body, { x: '7', q: 'hi', me: alice.user.id });
  assert.equal((await call('GET', '/api/probe/7')).status, 401);
  assert.deepEqual((await call('GET', '/api/probe-public')).body, { user: null });
  let res = await fetch(base + '/api/probe-raw', { method: 'POST', headers: { authorization: 'Bearer ' + alice.token }, body: 'x'.repeat(100000) });
  assert.equal(res.status, 202); assert.equal(await res.text(), 'raw 100000', 'raw routes get the unread body, beyond the 64 KB JSON cap');
  assert.deepEqual((await call('POST', '/api/probe-json', { token: alice.token, body: { a: 1 } })).body, { a: 1 });
  assert.equal((await call('POST', '/api/probe-json', { token: alice.token, raw: '{"a":"' + 'x'.repeat(2000) + '"}' })).status, 413);
  assert.equal((await call('DELETE', '/api/probe/7', { token: alice.token })).body.error, 'method_not_allowed');
  res = await fetch(base + '/api/probe-teapot', { method: 'POST', headers: { authorization: 'Bearer ' + alice.token } });
  assert.equal(res.status, 418); assert.equal(res.headers.get('x-probe'), 'yes'); assert.equal((await res.json()).error, 'teapot');
  res = await fetch(base + '/api/users/@me', { headers: { authorization: 'Bearer ' + alice.token, 'x-block': '1' } });
  assert.equal(res.status, 429); assert.equal(res.headers.get('retry-after'), '3'); await res.text();

  // guild, READY and GUILD_CREATE extras, channel types and permissions
  const A = await sse(base + '/gateway?token=' + alice.token); open.push(A);
  const ready0 = await A.next(isDispatch('READY'));
  assert.equal(ready0.d.probe_ready, alice.user.id, 'ready hook merged into READY');
  t.clear();
  const guild = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Probe Guild' } })).body;
  assert.equal(t.take('GUILD_CREATE').d.probe_extra, 'g' + guild.id, 'guildExtras merged into GUILD_CREATE d');
  const { code } = (await call('POST', `/api/guilds/${guild.id}/invites`, { token: alice.token })).body;
  await call('POST', `/api/invites/${code}`, { token: bob.token });
  const B = await sse(base + '/gateway?token=' + bob.token); open.push(B);
  const readyB = await B.next(isDispatch('READY'));
  assert.equal(readyB.d.guilds[0].probe_extra, 'g' + guild.id, 'guildExtras merged into READY guilds');
  let chans = (await call('GET', `/api/guilds/${guild.id}/channels`, { token: alice.token })).body;
  assert.deepEqual(chans, [{ id: chans[0].id, guild_id: guild.id, name: 'general', position: 0, type: 'text', parent_id: null }]);
  const general = chans[0];
  assert.equal((await call('POST', `/api/guilds/${guild.id}/channels`, { token: alice.token, body: { name: 'x', type: 'stage' } })).body.error, 'invalid_type');
  assert.equal((await call('POST', `/api/guilds/${guild.id}/channels`, { token: bob.token, body: { name: 'lounge', type: 'voice' } })).status, 403);
  grantee = bob.user.id;
  const voice = (await call('POST', `/api/guilds/${guild.id}/channels`, { token: bob.token, body: { name: 'Lounge', type: 'voice' } })).body;
  assert.equal(voice.type, 'voice'); assert.equal(voice.position, 1); assert.equal(voice.parent_id, null);
  assert.equal((await call('POST', `/api/channels/${voice.id}/messages`, { token: alice.token, body: { content: 'hi' } })).body.error, 'not_text_channel');

  // validateMessage, afterMessageCreate, decorateMessages, dispatchMessageUpdate, afterMessageUpdate
  assert.equal((await call('POST', `/api/channels/${general.id}/messages`, { token: alice.token, body: { content: '' } })).body.error, 'invalid_content');
  assert.equal((await call('POST', `/api/channels/${general.id}/messages`, { token: alice.token, body: { content: 'x', probe_reject: true } })).body.error, 'probe_rejected');
  t.clear();
  let r = await call('POST', `/api/channels/${general.id}/messages`, { token: alice.token, body: { content: '', probe_empty: true, probe_tag: 'T' } });
  assert.equal(r.status, 201); assert.equal(r.body.content, ''); assert.equal(r.body.probe, 'decorated');
  const m1 = r.body;
  assert.deepEqual(seen.after.at(-1), [m1.id, 'T']);
  assert.equal(t.take('MESSAGE_CREATE').d.probe, 'decorated', 'dispatched messages are decorated');
  const listed = (await call('GET', `/api/channels/${general.id}/messages`, { token: bob.token })).body;
  assert.equal(listed[0].probe, 'decorated', 'listed messages are decorated');
  t.clear();
  assert.equal((await call('POST', `/api/probe-update/${m1.id}`, { token: alice.token })).status, 204);
  let upd = t.take('MESSAGE_UPDATE');
  assert.ok(upd && upd.guild_id === guild.id && upd.d.id === m1.id && upd.d.probe === 'decorated' && upd.d.edited_at === null, 'dispatchMessageUpdate keeps edited_at');
  r = await call('PATCH', `/api/channels/${general.id}/messages/${m1.id}`, { token: alice.token, body: { content: 'now with words' } });
  assert.equal(r.body.probe, 'decorated'); assert.deepEqual(seen.afterUpdate, [m1.id]);

  // manage_messages via permissions hook; author-only otherwise
  const m2 = (await call('POST', `/api/channels/${general.id}/messages`, { token: alice.token, body: { content: 'owner words' } })).body;
  assert.equal((await call('DELETE', `/api/channels/${general.id}/messages/${m2.id}`, { token: carol.token })).status, 404);
  assert.equal((await call('DELETE', `/api/channels/${general.id}/messages/${m2.id}`, { token: bob.token })).status, 204, 'manage_messages holder deletes others');

  // after / around paging
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push((await call('POST', `/api/channels/${general.id}/messages`, { token: alice.token, body: { content: 'n' + i } })).body.id);
  let page = (await call('GET', `/api/channels/${general.id}/messages?after=${ids[4]}`, { token: alice.token })).body;
  assert.deepEqual(page.map((m) => m.content), ['n6', 'n5']);
  page = (await call('GET', `/api/channels/${general.id}/messages?around=${ids[3]}&limit=3`, { token: alice.token })).body;
  assert.deepEqual(page.map((m) => m.content), ['n4', 'n3', 'n2']);
  assert.equal((await call('GET', `/api/channels/${general.id}/messages?around=abc`, { token: alice.token })).body.error, 'invalid_query');

  // a guild-less channel reached through channelAccess / channelAudience
  const dm = app.store.createChannel({ guildId: null, name: '', type: 'dm' });
  assert.equal(dm.guild_id, null); assert.equal(dm.type, 'dm');
  dmChannelId = dm.id; dmUsers.add(alice.user.id); dmUsers.add(carol.user.id);
  assert.ok(!app.store.listChannels(guild.id).some((c) => c.id === dm.id));
  assert.equal((await call('GET', `/api/channels/${dm.id}/messages`, { token: bob.token })).status, 404, 'no access without channelAccess');
  t.clear();
  r = await call('POST', `/api/channels/${dm.id}/messages`, { token: carol.token, body: { content: 'psst' } });
  assert.equal(r.status, 201); assert.equal(r.body.guild_id, null);
  const ev = t.take('MESSAGE_CREATE');
  assert.ok(!ev.guild_id && [...ev.user_ids].sort().join() === [alice.user.id, carol.user.id].sort().join(), 'dm dispatch goes to channelAudience');
  assert.equal((await A.next((f) => f.t === 'MESSAGE_CREATE' && f.d.channel_id === dm.id)).d.content, 'psst', 'dm participant receives it live');

  // ops and onDisconnect
  const op = (tok, body) => fetch(base + '/gateway/ops', { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  res = await op(bob.token, { op: 9, d: { v: 42 } }); assert.equal(res.status, 204); await res.text();
  assert.deepEqual(seen.ops, [[bob.user.id, 42]]);
  res = await op(bob.token, { op: 9, d: { bad: true } }); assert.equal(res.status, 400); assert.equal((await res.json()).error, 'bad_probe');
  res = await op(bob.token, { op: 77, d: {} }); assert.equal((await res.json()).error, 'unknown_op');
  await B.close(); open.splice(open.indexOf(B), 1);
  await A.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id === bob.user.id && f.d.status === 'offline');
  assert.deepEqual(seen.disconnect, [bob.user.id]);

  // logout revokes the token everywhere
  assert.equal((await call('POST', '/api/auth/logout', { token: carol.token })).status, 204);
  assert.equal((await call('GET', '/api/users/@me', { token: carol.token })).status, 401);
  res = await fetch(base + '/gateway?token=' + carol.token); assert.equal(res.status, 401); await res.text();

  // features.json and dataDir
  res = await fetch(base + '/features.json'); assert.equal(res.status, 200);
  assert.ok(Array.isArray(await res.json()), 'features.json is a JSON array');
  assert.ok(fs.existsSync(path.join(dir, 'd2')), 'dataDir is created');

  // default feature loading still works with no feature files selected
  const bare = createApp({ dbFile: ':memory:', dataDir: path.join(dir, 'd3'), features: [] }); apps.push(bare);
  assert.equal(typeof bare.store.listMessages, 'function');

  console.log('hooks contract passed');
} finally {
  await Promise.all(open.map((s) => s.close()));
  for (const a of apps) { try { a.close(); } catch { /* already closed */ } }
  fs.rmSync(dir, { recursive: true, force: true });
}
