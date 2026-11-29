import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createApp } from '../../../server/index.js';
import { createWindow } from '../../../server/features/webhooks.js';
import { postable, fullUrl, moveOptions, wantsTag, applyHook } from '../../../client/features/webhooks.js';

async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-webhooks-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'webhooks'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };
  const reg = async (name) => { const r = await call('POST', '/api/auth/register', null, { username: name, password: 'password-' + name }); return { token: r.body.token, id: r.body.user.id }; };
  const owner = await reg('owner'); const guest = await reg('guest');
  const g = (await call('POST', '/api/guilds', owner.token, { name: 'G' })).body;
  const ch = (await call('GET', `/api/guilds/${g.id}/channels`, owner.token)).body[0];
  return { app, call, owner, guest, g, ch };
}

test('window limiter slides and forgets', () => {
  const w = createWindow(2, 1000);
  assert.equal(w.take('a', 0), 0);
  assert.equal(w.take('a', 100), 0);
  assert.equal(w.take('a', 200), 800, 'wait until the oldest hit leaves');
  assert.equal(w.take('b', 200), 0, 'keys are independent');
  assert.equal(w.take('a', 1000), 0, 'the first hit expired');
  w.prune(5000);
  assert.equal(w.size(), 0);
});

test('token is hashed, execute works, extra keys and wrong tokens are rejected', async (t) => {
  const { app, call, owner, g, ch } = await boot(t);
  const made = await call('POST', `/api/channels/${ch.id}/webhooks`, owner.token, { name: ' CI ' });
  assert.equal(made.status, 201);
  const row = app.store.db.prepare('SELECT token_hash FROM webhooks WHERE id = ?').get(made.body.id);
  assert.equal(row.token_hash, createHash('sha256').update(made.body.token).digest('hex'));
  const ok = await call('POST', made.body.url, null, { content: ' hello ', username: 'Robot' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.content, 'hello');
  assert.equal(ok.body.author.username, 'Robot');
  assert.equal(ok.body.webhook.name, 'CI');
  const uppercase = await call('POST', `/api/webhooks/${made.body.id}/${made.body.token.toUpperCase()}`, null, { content: 'x' });
  assert.equal(uppercase.status, 404, 'tokens are lowercase hex');
  assert.equal((await call('POST', `/api/webhooks/${made.body.id}/${'0'.repeat(64)}`, null, { content: 'x' })).status, 404);
  assert.equal((await call('POST', made.body.url, null, { content: 'x', username: null })).status, 200, 'null username is absent');
  assert.equal((await call('POST', made.body.url, null, { content: 'x', username: 4 })).status, 400);
  // deleting the webhook keeps its old message marked
  assert.equal((await call('DELETE', `/api/webhooks/${made.body.id}`, owner.token)).status, 204);
  const history = (await call('GET', `/api/channels/${ch.id}/messages`, owner.token)).body;
  const old = history.find((m) => m.id === ok.body.id);
  assert.equal(old.webhook.id, made.body.id);
  assert.equal(old.author.webhook, true);
  assert.equal(g.id, ch.guild_id);
});

test('patch is partial, respects the 15 limit on moves and hides nothing for members', async (t) => {
  const { call, owner, guest, g, ch } = await boot(t);
  const other = (await call('POST', `/api/guilds/${g.id}/channels`, owner.token, { name: 'other' })).body;
  const a = (await call('POST', `/api/channels/${ch.id}/webhooks`, owner.token, { name: 'a' })).body;
  for (let i = 0; i < 15; i++) assert.equal((await call('POST', `/api/channels/${other.id}/webhooks`, owner.token, { name: 'o' + i })).status, 201);
  const move = await call('PATCH', `/api/webhooks/${a.id}`, owner.token, { channel_id: other.id });
  assert.equal(move.status, 400);
  assert.equal(move.body.error, 'limit_reached');
  const same = await call('PATCH', `/api/webhooks/${a.id}`, owner.token, { channel_id: ch.id });
  assert.equal(same.status, 200, 'staying put is not a move');
  assert.equal((await call('PATCH', `/api/webhooks/${a.id}`, owner.token, {})).body.name, 'a');
  assert.equal((await call('PATCH', `/api/webhooks/${a.id}`, guest.token, { name: 'z' })).status, 404, 'non-members get 404');
});

test('client helpers', () => {
  assert.equal(postable({ type: 'text' }), true);
  assert.equal(postable({ type: 'announcement' }), true);
  assert.equal(postable({ type: 'voice' }), false);
  assert.equal(postable(null), false);
  assert.equal(fullUrl('http://x.test/', { url: '/api/webhooks/1/abc' }), 'http://x.test/api/webhooks/1/abc');
  const channels = [
    { id: '3', guild_id: 'g', name: 'b', position: 2, type: 'text' }, { id: '2', guild_id: 'g', name: 'a', position: 1, type: 'announcement' },
    { id: '1', guild_id: 'g', name: 'here', position: 0, type: 'text' }, { id: '4', guild_id: 'g', name: 'v', position: 3, type: 'voice' },
    { id: '5', guild_id: 'h', name: 'far', position: 0, type: 'text' },
  ];
  assert.deepEqual(moveOptions(channels, { guild_id: 'g', channel_id: '1' }), [{ value: '2', label: '#a' }, { value: '3', label: '#b' }]);
  const msg = { webhook: { id: '1', name: 'n' }, author: { webhook: true } };
  const cont = { classList: { contains: (c) => c === 'cont' } };
  assert.equal(wantsTag(msg, { classList: { contains: () => false } }), true);
  assert.equal(wantsTag(msg, cont), false, 'continuation rows have no header');
  assert.equal(wantsTag({ webhook: null, author: {} }, null), false);
  const list = applyHook(applyHook([], { id: '20' }), { id: '3' });
  assert.deepEqual(list.map((x) => x.id), ['3', '20'], 'numeric order');
  assert.deepEqual(applyHook(list, { id: '3' }, true).map((x) => x.id), ['20']);
});
