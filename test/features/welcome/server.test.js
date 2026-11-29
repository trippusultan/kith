import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { parseScreen } from '../../../server/features/welcome.js';

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'welcome'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, { token, body } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const reg = async (name) => { const r = (await call('POST', '/api/auth/register', { body: { username: name, password: 'password-' + name } })).body; return { token: r.token, id: r.user.id }; };
  const close = () => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { app, call, reg, close };
}
const joinVia = async (t, gid, owner, who) => {
  const inv = (await t.call('POST', `/api/guilds/${gid}/invites`, { token: owner.token })).body.code;
  return t.call('POST', `/api/invites/${inv}`, { token: who.token });
};
const count = (t) => t.app.store.db.prepare('SELECT COUNT(*) AS n FROM system_messages').get().n;

test('parseScreen validates shape, duplicates, types and emoji', () => {
  const lookup = (id) => ({ a: { type: 'text' }, b: { type: 'forum' }, v: { type: 'voice' } })[id] || null;
  const ok = parseScreen({ enabled: true, description: ' hi ', channels: [{ channel_id: 'a', description: ' d ' }, { channel_id: 'b', description: 'e', emoji: '👋' }] }, lookup);
  assert.deepEqual(ok, { enabled: true, description: 'hi', channels: [{ channel_id: 'a', description: 'd', emoji: null }, { channel_id: 'b', description: 'e', emoji: '👋' }] });
  for (const bad of [undefined, null, 'x', [], { enabled: 1 }, { enabled: true, channels: [{ channel_id: 'v', description: 'd' }] },
    { enabled: true, channels: [{ channel_id: 'a', description: 'd' }, { channel_id: 'a', description: 'e' }] }, { enabled: true, channels: [{ channel_id: 'a', description: 'd', emoji: 'ab' }] },
    { enabled: true, channels: [{ channel_id: 'zzz', description: 'd' }] }, { enabled: true, channels: [null] }]) assert.equal(parseScreen(bad, lookup), null);
});

test('a client cannot forge a system message and the creator gets no join message', async () => {
  const t = await boot();
  try {
    const a = await t.reg('ann'); const b = await t.reg('bo');
    const g = (await t.call('POST', '/api/guilds', { token: a.token, body: { name: 'Home' } })).body;
    const ch = (await t.call('GET', `/api/guilds/${g.id}/channels`, { token: a.token })).body[0];
    assert.equal((await t.call('GET', `/api/channels/${ch.id}/messages`, { token: a.token })).body.length, 0, 'creating a guild posts no join message');
    const forged = await t.call('POST', `/api/channels/${ch.id}/messages`, { token: a.token, body: { content: 'hi', system: { type: 'member_join' } } });
    assert.equal(forged.status, 201); assert.equal(forged.body.system, null);
    assert.equal(count(t), 0);
    assert.equal((await joinVia(t, g.id, a, b)).status, 200);
    const sys = (await t.call('GET', `/api/channels/${ch.id}/messages`, { token: a.token })).body.find((m) => m.system);
    assert.ok(sys && sys.content === '' && sys.author.id === b.id && sys.system.user.id === b.id);
  } finally { t.close(); }
});

test('a deleted system channel falls back to the default, and deleting a message sweeps its row', async () => {
  const t = await boot();
  try {
    const a = await t.reg('ann'); const b = await t.reg('bo');
    const g = (await t.call('POST', '/api/guilds', { token: a.token, body: { name: 'Home' } })).body;
    const gen = (await t.call('GET', `/api/guilds/${g.id}/channels`, { token: a.token })).body[0];
    const side = (await t.call('POST', `/api/guilds/${g.id}/channels`, { token: a.token, body: { name: 'side' } })).body;
    assert.equal((await t.call('PATCH', `/api/guilds/${g.id}/system`, { token: a.token, body: { system_channel_id: side.id } })).status, 200);
    await t.call('DELETE', `/api/channels/${side.id}`, { token: a.token });
    assert.equal((await t.call('GET', `/api/guilds/${g.id}/welcome`, { token: a.token })).body.system_channel_id, null, 'a stale id reads as null');
    await joinVia(t, g.id, a, b);
    const msg = (await t.call('GET', `/api/channels/${gen.id}/messages`, { token: a.token })).body.find((m) => m.system);
    assert.ok(msg, 'the join message landed in the default channel');
    assert.equal((await t.call('DELETE', `/api/channels/${gen.id}/messages/${msg.id}`, { token: a.token })).status, 204);
    assert.equal(count(t), 0);
  } finally { t.close(); }
});

test('the bus listener ignores odd dispatches and never throws', async () => {
  const t = await boot();
  try {
    for (const e of [undefined, null, {}, { t: 'GUILD_MEMBER_ADD' }, { t: 'GUILD_MEMBER_ADD', d: {} }, { t: 'GUILD_MEMBER_ADD', d: { guild_id: 'nope', member: { user: { id: 'x', username: 'x' } } } },
      { t: 'GUILD_MEMBER_ADD', d: { guild_id: 5, member: { user: { id: {}, username: 1 } } } }, { t: 'MESSAGE_DELETE', d: { id: 'abc' } }, { t: 'MESSAGE_DELETE' }]) t.app.bus.emit('dispatch', e);
    assert.equal(count(t), 0);
  } finally { t.close(); }
});
