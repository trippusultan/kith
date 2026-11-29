import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { defaultName, chipLabel, threadChannel } from '../../../client/features/threads.js';

test('client helpers', () => {
  assert.equal(defaultName('  hello \n  world '), 'hello world');
  assert.equal(defaultName('x'.repeat(150)).length, 100);
  assert.deepEqual(['Open thread', '1 reply', '3 replies'], [0, 1, 3].map((n) => chipLabel({ message_count: n })));
  const c = threadChannel({ id: 'm', thread: { id: 't', name: 'N', message_count: 2, last_message_at: 'x' } }, { id: 'p', guild_id: 'g' });
  assert.deepEqual([c.type, c.parent_id, c.guild_id, c.starter_message_id], ['thread', 'p', 'g', 'm']);
});

test('threads: case kept, counts follow deletes, deleting the starter removes the thread channel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-threads-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['threads'] });
  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (method, p, token, body) => {
      const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const t = await res.text();
      return { status: res.status, body: t ? JSON.parse(t) : null };
    };
    const { body: reg } = await call('POST', '/api/auth/register', null, { username: 'ann', password: 'password-ann' });
    const g = (await call('POST', '/api/guilds', reg.token, { name: 'G' })).body;
    const ch = (await call('GET', `/api/guilds/${g.id}/channels`, reg.token)).body[0];
    const m = (await call('POST', `/api/channels/${ch.id}/messages`, reg.token, { content: 'start' })).body;
    const t = (await call('POST', `/api/channels/${ch.id}/messages/${m.id}/threads`, reg.token, { name: ' Mixed Case ' })).body;
    assert.equal(t.name, 'Mixed Case');
    const reply = (await call('POST', `/api/channels/${t.id}/messages`, reg.token, { content: 'r' })).body;
    assert.equal((await call('GET', `/api/channels/${ch.id}/threads`, reg.token)).body[0].message_count, 1);
    await call('DELETE', `/api/channels/${t.id}/messages/${reply.id}`, reg.token);
    assert.equal((await call('GET', `/api/channels/${ch.id}/threads`, reg.token)).body[0].message_count, 0);
    await call('DELETE', `/api/channels/${ch.id}/messages/${m.id}`, reg.token);
    assert.equal(app.store.getChannel(t.id), null, 'orphan thread channel removed');
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B2: start-thread dialog prefills at most 40 characters', async () => {
  const { prefillName } = await import('../../../client/features/threads.js');
  assert.equal(prefillName('finish 5 the whole chapter report now please ok'), 'finish 5 the whole chapter report now pl');
  assert.ok(prefillName('x'.repeat(200)).length <= 40);
  assert.equal(prefillName('  short  one '), 'short one');
});

test('S7: renaming or deleting a thread channel re-dispatches the starter message', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-threads-s7-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['threads', 'moderation'] });
  const seen = []; app.bus.on('dispatch', (e) => seen.push(e));
  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (method, p, token, body) => {
      const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const t = await res.text();
      return { status: res.status, body: t ? JSON.parse(t) : null };
    };
    const { body: reg } = await call('POST', '/api/auth/register', null, { username: 'ann', password: 'password-ann' });
    const g = (await call('POST', '/api/guilds', reg.token, { name: 'G' })).body;
    const ch = (await call('GET', `/api/guilds/${g.id}/channels`, reg.token)).body[0];
    const m = (await call('POST', `/api/channels/${ch.id}/messages`, reg.token, { content: 'start' })).body;
    const t = (await call('POST', `/api/channels/${ch.id}/messages/${m.id}/threads`, reg.token, { name: 'old' })).body;
    const updates = () => seen.filter((e) => e.t === 'MESSAGE_UPDATE' && e.d.id === m.id);
    let n = updates().length;
    assert.equal((await call('PATCH', `/api/channels/${t.id}`, reg.token, { name: 'renamed' })).status, 200);
    assert.equal(updates().length, n + 1, 'rename re-dispatches the starter');
    assert.equal(updates().at(-1).d.thread.name, 'renamed');
    n = updates().length;
    assert.equal((await call('DELETE', `/api/channels/${t.id}`, reg.token)).status, 204);
    assert.equal(updates().length, n + 1, 'delete re-dispatches the starter');
    assert.equal(updates().at(-1).d.thread, null);
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
