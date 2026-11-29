import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';

async function boot(t, features) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-automod-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const reg = async (name) => { const r = await call('POST', '/api/auth/register', null, { username: name, password: 'password-' + name }); return { token: r.body.token, id: r.body.user.id }; };
  const owner = await reg('owner'); const bob = await reg('bob');
  const g = (await call('POST', '/api/guilds', owner.token, { name: 'G' })).body;
  const ch = (await call('GET', `/api/guilds/${g.id}/channels`, owner.token)).body[0];
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, owner.token)).body.code;
  await call('POST', `/api/invites/${inv}`, bob.token);
  return { app, call, owner, bob, g, ch };
}

test('works without moderation and bans: owner-only management, block and flag, missing tables tolerated', async (t) => {
  const { app, call, owner, bob, g, ch } = await boot(t, ['automod']);
  const url = `/api/guilds/${g.id}/automod/rules`;
  assert.equal((await call('GET', url, bob.token)).status, 403, 'without roles only the owner manages');
  const block = { name: 'b', trigger: 'keyword', keywords: ['nope'], actions: [{ type: 'block', message: '' }] };
  const r = await call('POST', url, owner.token, block);
  assert.equal(r.status, 201); assert.equal(r.body.enabled, true); assert.equal(r.body.mention_limit, null);
  const send = (token, content) => call('POST', `/api/channels/${ch.id}/messages`, token, { content });
  const denied = await send(bob.token, 'a NOPE');
  assert.equal(denied.status, 400); assert.equal(denied.body.error, 'automod_blocked'); assert.equal(denied.body.message, "Your message was blocked by this guild's rules.");
  assert.equal((await send(owner.token, 'nope')).status, 201, 'owner exempt');
  await call('POST', url, owner.token, { name: 't', trigger: 'keyword', keywords: ['later'], actions: [{ type: 'timeout', seconds: 60 }] });
  assert.equal((await send(bob.token, 'later')).status, 201, 'timeout needs the bans table; without it the message just passes');
  const msgs = (await call('GET', `/api/channels/${ch.id}/messages`, bob.token)).body;
  assert.ok(msgs.every((m) => m.automod_alert === null));
  assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM automod_rules').get().n, 2);
});

test('a flagged message that another hook rejects raises no alert and no timeout', async (t) => {
  const { app, call, owner, bob, g, ch } = await boot(t, ['moderation', 'bans', 'automod']);
  const alerts = (await call('POST', `/api/guilds/${g.id}/channels`, owner.token, { name: 'alerts' })).body;
  await call('POST', `/api/guilds/${g.id}/automod/rules`, owner.token, { name: 'f', trigger: 'keyword', keywords: ['flag'], actions: [{ type: 'alert', channel_id: alerts.id }, { type: 'timeout', seconds: 60 }] });
  await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/timeout`, owner.token, { seconds: 600 });
  const r = await call('POST', `/api/channels/${ch.id}/messages`, bob.token, { content: 'flag' });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'timed_out');
  assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM automod_alerts').get().n, 0);
});

test('rule changes reach only managers and survive a deleted alert channel', async (t) => {
  const { app, call, owner, bob, g, ch } = await boot(t, ['moderation', 'automod']);
  const alerts = (await call('POST', `/api/guilds/${g.id}/channels`, owner.token, { name: 'alerts' })).body;
  const url = `/api/guilds/${g.id}/automod/rules`;
  const rule = (await call('POST', url, owner.token, { name: 'f', trigger: 'keyword', keywords: ['flag'], actions: [{ type: 'alert', channel_id: alerts.id }] })).body;
  assert.equal((await call('DELETE', `/api/channels/${alerts.id}`, owner.token)).status, 204);
  assert.equal((await call('POST', `/api/channels/${ch.id}/messages`, bob.token, { content: 'flag' })).status, 201, 'a vanished alert channel does not break sending');
  assert.equal((await call('PATCH', `${url}/${rule.id}`, owner.token, { name: 'renamed' })).status, 200, 'renaming does not revalidate the stale channel');
  assert.equal((await call('PATCH', `${url}/${rule.id}`, owner.token, { actions: [{ type: 'alert', channel_id: alerts.id }] })).body.error, 'invalid_rule');
  void app;
});
