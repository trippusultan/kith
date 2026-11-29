import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';

async function boot(features) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-rs-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, url, token, body) => {
    const res = await fetch(base + url, { method, headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  const reg = async (n) => { const r = await call('POST', '/api/auth/register', null, { username: n, password: 'password-' + n }); return { token: r.body.token, id: r.body.user.id }; };
  const events = [];
  app.bus.on('dispatch', (e) => events.push(e));
  const ready = async (u) => {
    const ctl = new AbortController();
    const res = await fetch(`${base}/gateway?token=${u.token}`, { signal: ctl.signal });
    const reader = res.body.getReader(); let buf = '';
    const line = () => buf.split('\n').find((l) => l.startsWith('data:') && l.includes('"READY"'));
    while (!line() || !buf.endsWith('\n\n')) { const { value } = await reader.read(); buf += Buffer.from(value).toString(); }
    ctl.abort();
    return JSON.parse(line().slice(5)).d;
  };
  return { app, call, reg, ready, events, done() { app.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

async function world(k) {
  const a = await k.reg('alice'); const b = await k.reg('bob');
  const g = (await k.call('POST', '/api/guilds', a.token, { name: 'G' })).body;
  const ch = (await k.call('GET', `/api/guilds/${g.id}/channels`, a.token)).body[0].id;
  const inv = (await k.call('POST', `/api/guilds/${g.id}/invites`, a.token)).body.code;
  await k.call('POST', `/api/invites/${inv}`, b.token);
  return { a, b, g, ch };
}

test('read marks: validation, forward only, event audience, cascade', async () => {
  const k = await boot(['readstate', 'mentions']);
  try {
    const { a, b, g, ch } = await world(k);
    const send = (u, content) => k.call('POST', `/api/channels/${ch}/messages`, u.token, { content }).then((r) => r.body);
    const m1 = await send(b, 'hi @alice'); const m2 = await send(b, 'two');
    const put = (u, body, cid = ch) => k.call('PUT', `/api/channels/${cid}/read`, u.token, body);

    assert.equal((await put(a, { message_id: 'x' })).body.error, 'invalid_message');
    assert.equal((await put(a, { message_id: 12.5 })).body.error, 'invalid_message');
    assert.equal((await put(a, null)).body.error, 'invalid_message');
    const stranger = await k.reg('carol');
    assert.equal((await put(stranger, { message_id: m1.id })).status, 404);

    k.events.length = 0;
    assert.equal((await put(a, { message_id: m2.id })).status, 204);
    const ev = k.events.find((e) => e.t === 'READ_STATE_UPDATE');
    assert.deepEqual(ev.user_ids, [a.id]);
    assert.deepEqual(ev.d, { channel_id: ch, last_read_id: m2.id, mention_count: 0 });
    k.events.length = 0;
    await put(a, { message_id: m1.id });
    assert.equal(k.events.find((e) => e.t === 'READ_STATE_UPDATE').d.last_read_id, m2.id, 'stays at the newer id');

    const count = (u) => k.app.store.db.prepare('SELECT mention_count FROM read_states WHERE user_id = ?').get(u.id);
    assert.equal(count(b), undefined, 'the author gets no row from posting');
    await send(b, '@alice and again');
    assert.equal(count(a).mention_count, 1);

    k.app.store.deleteGuild(g.id);
    assert.equal(k.app.store.db.prepare('SELECT COUNT(*) AS n FROM read_states').get().n, 0);
  } finally { k.done(); }
});

test('without the mentions feature only DMs count; ready carries heads', async () => {
  const k = await boot(['readstate', 'dms']);
  try {
    const { a, b, ch } = await world(k);
    const m = (await k.call('POST', `/api/channels/${ch}/messages`, b.token, { content: 'hey @alice' })).body;
    const dm = (await k.call('POST', '/api/dms', b.token, { user_id: a.id })).body;
    const d1 = (await k.call('POST', `/api/channels/${dm.id}/messages`, b.token, { content: 'psst' })).body;
    const d = await k.ready(a);
    assert.deepEqual(d.read_states.map((r) => [r.channel_id, r.mention_count]), [[dm.id, 1]], 'channel message did not count without mentions');
    assert.equal(d.channel_heads[ch], m.id);
    assert.equal(d.channel_heads[dm.id], d1.id);
  } finally { k.done(); }
});
