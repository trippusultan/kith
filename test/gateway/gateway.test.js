import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBus } from '../../server/bus.js';
import { createGateway } from '../../server/gateway.js';
import { sse, isDispatch } from '../../verify/lib.mjs';
import { HttpError } from '../../server/rest.js';

const users = { u1: { id: 'u1', username: 'alice' }, u2: { id: 'u2', username: 'bob' } };
const tokens = { t1: 'u1', t2: 'u2' };
const membership = { g1: ['u1', 'u2'] };

async function setup(opts = {}) {
  const store = {
    getUser: (id) => users[id] ?? null,
    listGuildsForUser: (uid) => Object.keys(membership).filter((g) => membership[g].includes(uid)).map((g) => ({ id: g, name: g, owner_id: 'u1' })),
    listChannels: (gid) => [{ id: gid + '-c', guild_id: gid, name: 'general', position: 0 }],
    listMembers: (gid) => membership[gid].map((u) => ({ user: users[u], joined_at: '2026-01-01T00:00:00.000Z' })),
    isMember: (gid, uid) => !!membership[gid]?.includes(uid),
  };
  const auth = { userFromToken: (t) => (tokens[t] ? users[tokens[t]] : null) };
  const bus = createBus();
  const gw = createGateway({ store, auth, bus, ...opts });
  const server = http.createServer((req, res) => { if (!gw.handle(req, res)) res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const streams = [];
  return {
    bus, gw, base,
    async open(tok) { const s = await sse(`${base}/gateway?token=${tok}`); streams.push(s); return s; },
    async done() { gw.close(); await Promise.all(streams.map((s) => s.close())); server.close(); server.closeAllConnections(); },
  };
}

test('routing, auth and method errors', async () => {
  const t = await setup();
  try {
    assert.equal((await fetch(t.base + '/other')).status, 404);
    for (const url of ['/gateway', '/gateway?token=nope']) {
      const r = await fetch(t.base + url);
      assert.equal(r.status, 401);
      assert.equal((await r.json()).error, 'unauthorized');
    }
    let r = await fetch(t.base + '/gateway?token=t1', { method: 'POST' });
    assert.equal(r.status, 405); assert.equal((await r.json()).error, 'method_not_allowed');
    r = await fetch(t.base + '/gateway/ops');
    assert.equal(r.status, 405); await r.text();
    r = await fetch(t.base + '/gateway/ops/', { method: 'POST' });
    assert.equal(r.status, 404); await r.text();
  } finally { await t.done(); }
});

test('stream headers, HELLO, READY and seq', async () => {
  const t = await setup();
  try {
    const a = await t.open('t1');
    assert.equal(a.status, 200);
    assert.equal(a.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(a.headers.get('cache-control'), 'no-cache');
    assert.equal(a.headers.get('x-accel-buffering'), 'no');
    const hello = await a.next((f) => f.op === 10);
    assert.deepEqual(hello.d, { heartbeat_interval: 25000 });
    assert.equal(hello.t, undefined);
    const ready = await a.next(isDispatch('READY'));
    assert.deepEqual(ready.d.presences, [{ user_id: 'u1', status: 'online' }]);
    assert.equal(ready.d.guilds[0].members.length, 2);
    t.bus.emit('dispatch', { t: 'MESSAGE_CREATE', d: { id: 'm' }, guild_id: 'g1' });
    await a.next(isDispatch('MESSAGE_CREATE'));
    assert.deepEqual(a.frames.map((f) => f.id), ['1', '2', '3']);
  } finally { await t.done(); }
});

test('fan-out by guild and by user; non-members excluded', async () => {
  const t = await setup();
  try {
    const a = await t.open('t1'); const b = await t.open('t2');
    await b.next(isDispatch('READY'));
    t.bus.emit('dispatch', { t: 'CHANNEL_CREATE', d: { id: 'c' }, user_ids: ['u2'] });
    await b.next(isDispatch('CHANNEL_CREATE'));
    await a.none(isDispatch('CHANNEL_CREATE'), 150);
    t.bus.emit('dispatch', { t: 'MESSAGE_CREATE', d: { id: 'x' }, guild_id: 'other' });
    await a.none(isDispatch('MESSAGE_CREATE'), 150);
    t.bus.emit('dispatch', null); // must not throw
  } finally { await t.done(); }
});

test('presence: first/last connection, ops, persistence, cleanup', async () => {
  const t = await setup();
  try {
    const a = await t.open('t1'); await a.next(isDispatch('READY'));
    const b = await t.open('t2'); await b.next(isDispatch('READY'));
    assert.deepEqual((await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id === 'u2')).d, { user_id: 'u2', status: 'online' });
    const post = (tok, body, raw) => fetch(t.base + '/gateway/ops', { method: 'POST', headers: tok ? { authorization: 'Bearer ' + tok } : {}, body: raw ?? JSON.stringify(body) });
    assert.equal((await post('t2', { op: 3, d: { status: 'dnd' } })).status, 204);
    assert.equal((await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.status === 'dnd')).d.user_id, 'u2');
    // a second connection of u2 reports the persisted status and announces nothing
    const b2 = await t.open('t2');
    const r2 = await b2.next(isDispatch('READY'));
    assert.deepEqual(r2.d.presences.find((p) => p.user_id === 'u2'), { user_id: 'u2', status: 'dnd' });
    await a.none((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id === 'u2' && f.d.status === 'online', 150);
    assert.equal(t.gw.connectionCount('u2'), 2);
    await b.close();
    await a.none((f) => f.t === 'PRESENCE_UPDATE' && f.d.status === 'offline', 150);
    await b2.close();
    assert.deepEqual((await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.status === 'offline')).d, { user_id: 'u2', status: 'offline' });
    assert.equal(t.gw.connectionCount('u2'), 0);
    // status is cleared: reconnecting starts online again
    const b3 = await t.open('t2');
    assert.deepEqual((await b3.next(isDispatch('READY'))).d.presences.find((p) => p.user_id === 'u2'), { user_id: 'u2', status: 'online' });
  } finally { await t.done(); }
});

test('ops errors', async () => {
  const t = await setup();
  try {
    const err = async (tok, body, raw) => {
      const r = await fetch(t.base + '/gateway/ops', { method: 'POST', headers: tok ? { authorization: 'Bearer ' + tok } : {}, body: raw ?? JSON.stringify(body) });
      return [r.status, (await r.json()).error];
    };
    assert.deepEqual(await err(null, { op: 3, d: { status: 'idle' } }), [401, 'unauthorized']);
    assert.deepEqual(await err('bad', { op: 3, d: { status: 'idle' } }), [401, 'unauthorized']);
    assert.deepEqual(await err('t1', undefined, '{nope'), [400, 'invalid_json']);
    assert.deepEqual(await err('t1', { op: 9 }), [400, 'unknown_op']);
    assert.deepEqual(await err('t1', { op: 3, d: { status: 'away' } }), [400, 'invalid_status']);
    assert.deepEqual(await err('t1', { op: 3 }), [400, 'invalid_status']);
    assert.deepEqual(await err('t1', undefined, JSON.stringify({ x: 'a'.repeat(70000) })), [413, 'payload_too_large']);
  } finally { await t.done(); }
});

test('join rules: member add announces joiner; guild create sends online members', async () => {
  const t = await setup();
  try {
    const a = await t.open('t1'); await a.next(isDispatch('READY'));
    const b = await t.open('t2'); await b.next(isDispatch('READY'));
    await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id === 'u2');
    t.bus.emit('dispatch', { t: 'GUILD_MEMBER_ADD', d: { guild_id: 'g1', member: { user: users.u2 } }, guild_id: 'g1' });
    await a.next(isDispatch('GUILD_MEMBER_ADD'));
    assert.equal((await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.user_id === 'u2')).d.status, 'online');
    t.bus.emit('dispatch', { t: 'GUILD_CREATE', d: { guild: { id: 'g1' }, channels: [], members: [] }, user_ids: ['u2'] });
    await b.next(isDispatch('GUILD_CREATE'));
    const got = new Set();
    for (let i = 0; i < 2; i++) got.add((await b.next((f) => f.t === 'PRESENCE_UPDATE' && f.s > 3)).d.user_id);
    assert.deepEqual([...got].sort(), ['u1', 'u2']);
  } finally { await t.done(); }
});

test('keepalive comments and close() ends streams and removes listener', async () => {
  const t = await setup({ heartbeat: 40 });
  try {
    const a = await t.open('t1');
    const hello = await a.next((f) => f.op === 10);
    assert.equal(hello.d.heartbeat_interval, 40);
    const until = Date.now() + 2000;
    while (a.comments < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    assert.ok(a.comments >= 2);
    assert.equal(t.bus.listenerCount('dispatch'), 1);
    t.gw.close();
    assert.equal(t.bus.listenerCount('dispatch'), 0);
    await a.close();
    assert.equal(t.gw.connectionCount('u1'), 0);
    const r = await fetch(t.base + '/gateway?token=t1');
    assert.equal(r.status, 503); await r.text();
  } finally { await t.done(); }
});

test('hooks: ready and guildExtras merge into READY, core keys win', async () => {
  const hooks = {
    ready: [(u) => ({ mine: u.id, user: 'clobber' }), () => { throw new Error('bad ready hook'); }, () => ({ more: 1 })],
    guildExtras: [(g) => ({ tag: 't-' + g.id, name: 'clobber' })],
  };
  const t = await setup({ hooks });
  const log = console.error; console.error = () => {};
  try {
    const a = await t.open('t1');
    const ready = await a.next(isDispatch('READY'));
    assert.deepEqual([ready.d.mine, ready.d.more, ready.d.user], ['u1', 1, users.u1]);
    assert.deepEqual([ready.d.guilds[0].tag, ready.d.guilds[0].name], ['t-g1', 'g1']);
    assert.ok(ready.d.guilds[0].channels && ready.d.guilds[0].members);
  } finally { console.error = log; await t.done(); }
});

test('hooks: ops dispatch to hooks.ops, errors become JSON, unknown stays 400', async () => {
  const got = [];
  const hooks = { ops: {
    9: ({ user, d }) => { got.push([user.id, d]); },
    10: async () => { throw new HttpError(409, 'conflict', 'nope', { 'x-why': 'because' }); },
    11: () => { throw new Error('boom'); },
  } };
  const t = await setup({ hooks });
  const log = console.error; console.error = () => {};
  try {
    const post = (body, tok = 't1') => fetch(t.base + '/gateway/ops', { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: JSON.stringify(body) });
    let r = await post({ op: 9, d: { v: 1 } }); assert.equal(r.status, 204); await r.text();
    r = await post({ op: 9 }); assert.equal(r.status, 204); await r.text();
    assert.deepEqual(got, [['u1', { v: 1 }], ['u1', {}]]);
    r = await post({ op: 10, d: {} });
    assert.deepEqual([r.status, r.headers.get('x-why'), (await r.json()).error], [409, 'because', 'conflict']);
    r = await post({ op: 11 }); assert.deepEqual([r.status, (await r.json()).error], [500, 'internal']);
    for (const op of [12, '9', 9.5, null, 'constructor', '__proto__']) {
      r = await post({ op }); assert.deepEqual([r.status, (await r.json()).error], [400, 'unknown_op'], String(op));
    }
    r = await post({ op: 9 }, 'bad'); assert.equal(r.status, 401); await r.text();
    assert.equal(got.length, 2);
  } finally { console.error = log; await t.done(); }
});

test('hooks: onDisconnect runs on the last close, before the offline presence', async () => {
  const order = [];
  const hooks = { onDisconnect: [(id) => order.push('hook:' + id), () => { throw new Error('bad hook'); }] };
  const t = await setup({ hooks });
  const log = console.error; console.error = () => {};
  try {
    t.bus.on('dispatch', (p) => { if (p.t === 'PRESENCE_UPDATE' && p.d.status === 'offline') order.push('offline:' + p.d.user_id); });
    const a = await t.open('t1'); await a.next(isDispatch('READY'));
    const b1 = await t.open('t2'); const b2 = await t.open('t2');
    await b1.next(isDispatch('READY')); await b2.next(isDispatch('READY'));
    await b1.close();
    await a.none((f) => f.t === 'PRESENCE_UPDATE' && f.d.status === 'offline', 150);
    assert.deepEqual(order, [], 'not while another connection is open');
    await b2.close();
    await a.next((f) => f.t === 'PRESENCE_UPDATE' && f.d.status === 'offline');
    assert.deepEqual(order, ['hook:u2', 'offline:u2']);
  } finally { console.error = log; await t.done(); }
});

test('S2: slow reader is dropped once its buffer passes 1 MB', async () => {
  const t = await setup();
  const { default: net } = await import('node:net');
  const port = new URL(t.base).port;
  const sock = net.connect(port, '127.0.0.1');
  try {
    await new Promise((r) => sock.on('connect', r));
    sock.pause();
    sock.write('GET /gateway?token=t1 HTTP/1.1\r\nhost: x\r\n\r\n');
    await new Promise((r) => setTimeout(r, 100));
    let closed = false;
    sock.on('close', () => { closed = true; });
    const big = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 200 && !closed; i++) {
      t.bus.emit('dispatch', { t: 'MESSAGE_CREATE', d: { big }, user_ids: ['u1'] });
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(t.gw.connectionCount('u1'), 0);
  } finally { sock.destroy(); await t.done(); }
});

test('S3: ops are rate limited per user; sixth stream closes the oldest', async () => {
  const t = await setup();
  try {
    const post = (tok) => fetch(t.base + '/gateway/ops', { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: JSON.stringify({ op: 3, d: { status: 'idle' } }) });
    let last;
    for (let i = 0; i < 40; i++) last = await post('t1');
    assert.equal(last.status, 429);
    assert.equal((await last.json()).error, 'rate_limited');
    assert.ok(Number(last.headers.get('retry-after')) >= 1);
    assert.equal((await post('t2')).status, 204); // other users unaffected
    const s = [];
    for (let i = 0; i < 6; i++) s.push(await t.open('t2'));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.gw.connectionCount('u2'), 5);
  } finally { await t.done(); }
});

test('S6: logout event ends streams opened with that token', async () => {
  const t = await setup();
  try {
    const { tokenHash } = await import('../../server/rest.js');
    const a = await t.open('t1');
    await a.next(isDispatch('READY'));
    t.bus.emit('logout', { token_hash: tokenHash('t1') });
    assert.equal(t.gw.connectionCount('u1'), 0);
  } finally { await t.done(); }
});
