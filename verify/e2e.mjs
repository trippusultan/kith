// End-to-end check: the real app (store + auth + REST + gateway + static client) over HTTP and SSE.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';
import { assert, listen, client, sse, isDispatch } from './lib.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-e2e-'));
const dbFile = path.join(dir, 'e2e.db');
let app = createApp({ dbFile, dataDir: path.join(dir, 'data'), features: [] });
let base = await listen(app.server); let call = client(base);
const open = [];
const online = (s, uid, status = 'online') => s.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id === uid && f.d.status === status);

try {
  // static client
  let res = await fetch(base + '/');
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /text\/html/); assert.match(await res.text(), /Kith/);
  for (const f of ['app.js', 'api.js', 'gateway.js', 'style.css']) { res = await fetch(base + '/' + f); assert.equal(res.status, 200, f); await res.text(); }
  res = await fetch(base + '/%2e%2e/package.json'); assert.notEqual(res.status, 200, 'path traversal must fail'); await res.text();

  // two users, alice owns a guild
  const alice = (await call('POST', '/api/auth/register', { body: { username: 'alice', password: 'alicepass1' } })).body;
  const bob = (await call('POST', '/api/auth/register', { body: { username: 'bob', password: 'bobpass12' } })).body;
  const A = await sse(base + '/gateway?token=' + encodeURIComponent(alice.token)); open.push(A);
  assert.equal((await A.next((f) => f.op === 10)).d.heartbeat_interval, 25000);
  assert.deepEqual((await A.next(isDispatch('READY'))).d.guilds, []);
  const guild = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Night Owls' } })).body;
  const gc = await A.next(isDispatch('GUILD_CREATE'));
  assert.equal(gc.d.guild.id, guild.id); const general = gc.d.channels[0]; assert.equal(general.name, 'general');

  // bob connects, joins with an invite; both sides learn about each other live
  const B = await sse(base + '/gateway?token=' + encodeURIComponent(bob.token)); open.push(B);
  await B.next(isDispatch('READY'));
  const { code } = (await call('POST', `/api/guilds/${guild.id}/invites`, { token: alice.token })).body;
  assert.equal((await call('POST', `/api/invites/${code}`, { token: bob.token })).body.id, guild.id);
  assert.equal((await A.next(isDispatch('GUILD_MEMBER_ADD'))).d.member.user.id, bob.user.id);
  await online(A, bob.user.id);
  assert.equal((await B.next(isDispatch('GUILD_CREATE'))).d.guild.id, guild.id);
  await online(B, alice.user.id);

  // channel create reaches both
  const ch = (await call('POST', `/api/guilds/${guild.id}/channels`, { token: alice.token, body: { name: 'Late Night' } })).body;
  assert.equal(ch.name, 'late-night');
  assert.equal((await B.next(isDispatch('CHANNEL_CREATE'))).d.id, ch.id); await A.next(isDispatch('CHANNEL_CREATE'));

  // message lifecycle
  const msg = (await call('POST', `/api/channels/${general.id}/messages`, { token: bob.token, body: { content: 'hi <b>alice</b>' } })).body;
  const seenA = await A.next(isDispatch('MESSAGE_CREATE')); const seenB = await B.next(isDispatch('MESSAGE_CREATE'));
  assert.equal(seenA.d.id, msg.id); assert.equal(seenB.d.id, msg.id); assert.equal(seenA.d.content, 'hi <b>alice</b>'); assert.deepEqual(seenA.d.author, bob.user);
  assert.deepEqual((await call('GET', `/api/channels/${general.id}/messages`, { token: alice.token })).body.map((m) => m.id), [msg.id]);
  await call('PATCH', `/api/channels/${general.id}/messages/${msg.id}`, { token: bob.token, body: { content: 'hi alice' } });
  const upd = await A.next(isDispatch('MESSAGE_UPDATE')); assert.equal(upd.d.content, 'hi alice'); assert.ok(upd.d.edited_at);
  assert.equal((await call('POST', `/api/channels/${general.id}/typing`, { token: bob.token })).status, 204);
  assert.equal((await A.next(isDispatch('TYPING_START'))).d.user_id, bob.user.id);
  assert.equal((await call('DELETE', `/api/channels/${general.id}/messages/${msg.id}`, { token: alice.token })).status, 204);
  assert.deepEqual((await B.next(isDispatch('MESSAGE_DELETE'))).d, { id: msg.id, channel_id: general.id, guild_id: guild.id });

  // presence: idle via ops, offline on disconnect
  assert.equal((await fetch(base + '/gateway/ops', { method: 'POST', headers: { authorization: 'Bearer ' + bob.token, 'content-type': 'application/json' }, body: JSON.stringify({ op: 3, d: { status: 'idle' } }) })).status, 204);
  await online(A, bob.user.id, 'idle');
  await B.close(); open.splice(open.indexOf(B), 1);
  await online(A, bob.user.id, 'offline');

  // persistence across a restart
  await call('POST', `/api/channels/${ch.id}/messages`, { token: alice.token, body: { content: 'still here' } });
  await A.close(); open.length = 0;
  app.close();
  app = createApp({ dbFile, dataDir: path.join(dir, 'data'), features: [] });
  base = await listen(app.server); call = client(base);
  const again = (await call('POST', '/api/auth/login', { body: { username: 'Alice', password: 'alicepass1' } })).body;
  assert.equal(again.user.id, alice.user.id);
  assert.deepEqual((await call('GET', '/api/guilds', { token: again.token })).body.map((g) => g.id), [guild.id]);
  assert.deepEqual((await call('GET', `/api/guilds/${guild.id}/members`, { token: again.token })).body.map((m) => m.user.username), ['alice', 'bob']);
  assert.deepEqual((await call('GET', `/api/channels/${ch.id}/messages`, { token: again.token })).body.map((m) => m.content), ['still here']);
  assert.equal((await call('GET', '/api/users/@me', { token: alice.token })).status, 200, 'sessions survive restart');

  console.log('e2e passed');
} finally {
  await Promise.all(open.map((s) => s.close()));
  app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
