import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { buildGroups, flatOrder, moveStep, dropOrder, moveCategory, waitLabel } from '../../../client/features/channelsettings.js';

const ch = (id) => ({ id, name: id });
const channels = ['1', '2', '3', '4'].map(ch);
const cats = [{ id: 'b', name: 'B', position: 1 }, { id: 'a', name: 'A', position: 0 }];
const meta = { 2: { category_id: 'a' }, 3: { category_id: 'b' }, 4: { category_id: 'gone' } };

test('groups: uncategorised first, categories by position, unknown category falls back', () => {
  const g = buildGroups(channels, cats, meta);
  assert.deepEqual(g.map((x) => [x.id, x.channels.map((c) => c.id)]), [['', ['1', '4']], ['a', ['2']], ['b', ['3']]]);
  assert.deepEqual(flatOrder(g).map((e) => [e.id, e.position, e.category_id]), [['1', 0, null], ['4', 1, null], ['2', 2, 'a'], ['3', 3, 'b']]);
});

test('move and drop produce full orders, or null when nothing moves', () => {
  const g = buildGroups(channels, cats, meta);
  assert.equal(moveStep(g, '1', -1), null);
  assert.deepEqual(moveStep(g, '1', 1).map((e) => e.id), ['4', '1', '2', '3']);
  assert.deepEqual(dropOrder(g, '1', 'b', '3').map((e) => [e.id, e.category_id]), [['4', null], ['2', 'a'], ['1', 'b'], ['3', 'b']]);
  assert.deepEqual(dropOrder(g, '3', 'a', null).map((e) => [e.id, e.category_id]), [['1', null], ['4', null], ['2', 'a'], ['3', 'a']]);
  assert.equal(dropOrder(g, '1', '', null).map((e) => e.id).join(), '4,1,2,3');
  assert.equal(dropOrder(g, '4', '', null), null, 'already last in place');
  assert.equal(dropOrder(g, '1', 'nope', null), null);
});

test('category moves renumber only what changed', () => {
  assert.deepEqual(moveCategory(cats, 'a', 1), [{ id: 'b', position: 0 }, { id: 'a', position: 1 }]);
  assert.equal(moveCategory(cats, 'a', -1), null);
  assert.equal(waitLabel(1), '1 second');
  assert.equal(waitLabel(125), '2m 05s');
});

test('server: settings, order, slowmode and cascades', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cs-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['channelsettings'] });
  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (method, p, token, body) => {
      const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const t = await res.text();
      return { status: res.status, body: t ? JSON.parse(t) : null };
    };
    const reg = async (u) => (await call('POST', '/api/auth/register', null, { username: u, password: 'password-' + u })).body;
    const owner = await reg('olga'); const guest = await reg('gus');
    const g = (await call('POST', '/api/guilds', owner.token, { name: 'G' })).body;
    const inv = (await call('POST', `/api/guilds/${g.id}/invites`, owner.token)).body;
    await call('POST', `/api/invites/${inv.code}`, guest.token);
    const [a] = (await call('GET', `/api/guilds/${g.id}/channels`, owner.token)).body;
    const b = (await call('POST', `/api/guilds/${g.id}/channels`, owner.token, { name: 'b' })).body;

    // partial update keeps the other values; DMs and non-listed ids are not settings targets
    assert.equal((await call('PATCH', `/api/channels/${a.id}/settings`, owner.token, { topic: ' hi ' })).body.topic, 'hi');
    const r = await call('PATCH', `/api/channels/${a.id}/settings`, owner.token, { slowmode: 5 });
    assert.deepEqual(r.body, { channel_id: a.id, topic: 'hi', slowmode: 5, category_id: null });
    assert.equal((await call('PATCH', `/api/channels/${a.id}/settings`, owner.token, { topic: 5 })).body.error, 'invalid_settings');
    assert.equal((await call('PATCH', `/api/channels/${a.id}/settings`, owner.token, { slowmode: '5' })).status, 400);

    // order: bad entries 400, partial lists keep unlisted channels in relative order, positions are contiguous
    const put = (body) => call('PUT', `/api/guilds/${g.id}/channel-order`, owner.token, body);
    assert.equal((await put([{ id: 'nope', position: 0 }])).body.error, 'invalid_order');
    assert.equal((await put([{ id: a.id, position: 0 }, { id: a.id, position: 1 }])).status, 400, 'duplicates');
    assert.equal((await put({ nope: 1 })).status, 400);
    assert.equal((await put([{ id: b.id, position: 0 }])).status, 200);
    const list = (await call('GET', `/api/guilds/${g.id}/channels`, owner.token)).body;
    assert.deepEqual(list.map((c) => [c.id, c.position]), [[b.id, 0], [a.id, 1]]);

    // slowmode: the member waits, deleting the message does not reset it
    const m = await call('POST', `/api/channels/${a.id}/messages`, guest.token, { content: 'one' });
    assert.equal(m.status, 201);
    await call('DELETE', `/api/channels/${a.id}/messages/${m.body.id}`, guest.token);
    const again = await call('POST', `/api/channels/${a.id}/messages`, guest.token, { content: 'two' });
    assert.equal(again.status, 429);
    assert.equal(again.body.error, 'slowmode');

    // category delete clears assignments; guild delete cascades
    const cat = (await call('POST', `/api/guilds/${g.id}/categories`, owner.token, { name: 'C' })).body;
    await call('PATCH', `/api/channels/${a.id}/settings`, owner.token, { category_id: cat.id });
    assert.equal((await call('DELETE', `/api/categories/${cat.id}`, owner.token)).status, 204);
    const meta = app.store.db.prepare('SELECT category_id FROM channel_meta WHERE channel_id = ?').get(a.id);
    assert.equal(meta.category_id, null);
    assert.equal(app.store.deleteGuild(g.id), true);
    assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM channel_meta').get().n, 0);
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
