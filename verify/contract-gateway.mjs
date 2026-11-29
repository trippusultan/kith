// Contract check (gateway). Uses a fake store/auth that implements only the contract subset the gateway may use.
import http from 'node:http';
import { assert, listen, sse, isDispatch } from './lib.mjs';
import { createBus } from '../server/bus.js';
import { createGateway } from '../server/gateway.js';

const users = { u1: { id: 'u1', username: 'alice' }, u2: { id: 'u2', username: 'bob' }, u3: { id: 'u3', username: 'carol' } };
const tokens = { t1: 'u1', t2: 'u2', t3: 'u3' };
const guilds = { g1: { id: 'g1', name: 'One', owner_id: 'u1' }, g2: { id: 'g2', name: 'Two', owner_id: 'u3' } };
const membership = { g1: ['u1', 'u2'], g2: ['u3'] };
const allowed = new Set(['getUser', 'listGuildsForUser', 'listChannels', 'listMembers', 'isMember']);
const store = new Proxy({
  getUser: (id) => users[id] ?? null,
  listGuildsForUser: (uid) => Object.keys(membership).filter((g) => membership[g].includes(uid)).map((g) => guilds[g]),
  listChannels: (gid) => [{ id: gid + '-c', guild_id: gid, name: 'general', position: 0 }],
  listMembers: (gid) => membership[gid].map((u) => ({ user: users[u], joined_at: '2026-01-01T00:00:00.000Z' })),
  isMember: (gid, uid) => !!membership[gid]?.includes(uid),
}, { get(o, k) { if (typeof k === 'string' && !allowed.has(k) && k !== 'then') throw new Error('gateway used non-contract store method ' + k); return o[k]; } });
const auth = { userFromToken: (tok) => (tokens[tok] ? users[tokens[tok]] : null) };

const bus = createBus();
const gw = createGateway({ store, auth, bus });
const server = http.createServer((req, res) => { if (!gw.handle(req, res)) res.writeHead(404).end('fallthrough'); });
const base = await listen(server);
const post = (tok, body) => fetch(base + '/gateway/ops', { method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) });

const open = [];
try {
  assert.equal(await (await fetch(base + '/elsewhere')).text(), 'fallthrough');
  const bad = await fetch(base + '/gateway?token=nope');
  assert.equal(bad.status, 401); await bad.text();

  const a = await sse(base + '/gateway?token=t1'); open.push(a);
  assert.equal(a.status, 200); assert.match(a.headers.get('content-type'), /^text\/event-stream/);
  const hello = await a.next((f) => f.op === 10);
  assert.deepEqual(hello.d, { heartbeat_interval: 25000 }); assert.equal(hello.s, 1);
  const ready = await a.next(isDispatch('READY'));
  assert.equal(ready.s, 2); assert.deepEqual(ready.d.user, users.u1); assert.ok(ready.d.session_id);
  assert.deepEqual(ready.d.guilds.map((g) => g.id), ['g1']);
  assert.equal(ready.d.guilds[0].channels[0].name, 'general'); assert.equal(ready.d.guilds[0].members.length, 2);
  assert.deepEqual(ready.d.presences, [{ user_id: 'u1', status: 'online' }]);
  assert.equal(a.frames[0].id, '1'); assert.equal(a.frames[1].id, '2');
  assert.equal(gw.connectionCount('u1'), 1);

  const b = await sse(base + '/gateway?token=t2'); open.push(b);
  const bReady = await b.next(isDispatch('READY'));
  assert.deepEqual(bReady.d.presences.map((p) => p.user_id).sort(), ['u1', 'u2']);
  const pOn = await a.next(isDispatch('PRESENCE_UPDATE'));
  assert.deepEqual(pOn.d, { user_id: 'u2', status: 'online' });

  const c = await sse(base + '/gateway?token=t3'); open.push(c);
  await c.next(isDispatch('READY'));
  await a.none(isDispatch('PRESENCE_UPDATE')); // carol shares no guild with alice

  // guild-scoped dispatch reaches members only, with increasing seq
  bus.emit('dispatch', { t: 'MESSAGE_CREATE', d: { id: 'm1' }, guild_id: 'g1' });
  const am = await a.next(isDispatch('MESSAGE_CREATE')); const bm = await b.next(isDispatch('MESSAGE_CREATE'));
  assert.equal(am.d.id, 'm1'); assert.equal(bm.d.id, 'm1');
  assert.ok(am.s > pOn.s, 'seq increases');
  await c.none(isDispatch('MESSAGE_CREATE'));

  // user-scoped dispatch
  bus.emit('dispatch', { t: 'GUILD_CREATE', d: { guild: guilds.g2 }, user_ids: ['u3'] });
  assert.equal((await c.next(isDispatch('GUILD_CREATE'))).d.guild.id, 'g2');
  await a.none(isDispatch('GUILD_CREATE'));

  // joins: membership is evaluated at send time, the joiner's presence goes to the guild, the guild's presences go to the joiner
  membership.g1.push('u3');
  bus.emit('dispatch', { t: 'GUILD_MEMBER_ADD', d: { guild_id: 'g1', member: { user: users.u3, joined_at: '2026-01-02T00:00:00.000Z' } }, guild_id: 'g1' });
  await a.next(isDispatch('GUILD_MEMBER_ADD'));
  assert.deepEqual((await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id === 'u3')).d, { user_id: 'u3', status: 'online' });
  bus.emit('dispatch', { t: 'GUILD_CREATE', d: { guild: guilds.g1, channels: [], members: [] }, user_ids: ['u3'] });
  await c.next((f) => f.t === 'GUILD_CREATE' && f.d.guild.id === 'g1');
  const toJoiner = new Set();
  for (let i = 0; i < 2; i++) toJoiner.add((await c.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id !== 'u3' && f.d.status === 'online')).d.user_id);
  assert.deepEqual([...toJoiner].sort(), ['u1', 'u2']);
  await a.none(isDispatch('GUILD_CREATE'));
  bus.emit('dispatch', { t: 'MESSAGE_CREATE', d: { id: 'm2' }, guild_id: 'g1' });
  assert.equal((await c.next(isDispatch('MESSAGE_CREATE'))).d.id, 'm2');

  // presence op
  assert.equal((await post('t2', { op: 3, d: { status: 'idle' } })).status, 204);
  const pIdle = await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.status === 'idle');
  assert.deepEqual(pIdle.d, { user_id: 'u2', status: 'idle' });
  let r = await post('t2', { op: 99, d: {} }); assert.equal(r.status, 400); assert.equal((await r.json()).error, 'unknown_op');
  r = await post(null, { op: 3, d: { status: 'idle' } }); assert.equal(r.status, 401); await r.text();
  r = await post('t2', { op: 3, d: { status: 'sleeping' } }); assert.equal(r.status, 400); assert.equal((await r.json()).error, 'invalid_status');

  // disconnect -> offline
  await b.close(); open.splice(open.indexOf(b), 1);
  const pOff = await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.status === 'offline');
  assert.deepEqual(pOff.d, { user_id: 'u2', status: 'offline' });
  assert.equal(gw.connectionCount('u2'), 0);

  // a second connection for the same user does not re-announce online
  const a2 = await sse(base + '/gateway?token=t1'); open.push(a2);
  await a2.next(isDispatch('READY'));
  assert.equal(gw.connectionCount('u1'), 2);
  await c.none((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id === 'u1' && f.d.status === 'online');

  console.log('gateway contract passed');
} finally {
  gw.close();
  await Promise.all(open.map((s) => s.close()));
  server.close();
}
