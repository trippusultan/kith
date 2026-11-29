import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { effectivePerms, choiceOf, withChoice, isPrivate, editorRows } from '../../../client/features/overwrites.js';

const ch = { id: 'c', guild_id: 'g', type: 'text' };
const guild = { id: 'g', owner_id: 'owner' };
const row = (type, target_id, allow = [], deny = []) => ({ channel_id: 'c', target_id, type, allow, deny });

test('effectivePerms: resolution order', () => {
  const rows = [row('everyone', 'g', [], ['view_channel', 'send_messages']), row('role', 'r1', ['view_channel']), row('role', 'r2', [], ['view_channel']), row('member', 'u', ['send_messages'])];
  assert.deepEqual(effectivePerms(ch, guild, 'x', rows, {}), { view_channel: false, send_messages: false });
  assert.deepEqual(effectivePerms(ch, guild, 'u', rows, { u: ['r1'] }), { view_channel: true, send_messages: true });
  assert.equal(effectivePerms(ch, guild, 'u', rows, { u: ['r1', 'r2'] }).view_channel, true, 'role allows come after role denies');
  assert.deepEqual(effectivePerms(ch, guild, 'owner', rows, {}), { view_channel: true, send_messages: true });
  assert.equal(effectivePerms(ch, guild, 'u', rows, ['r2']).view_channel, false, 'role id list accepted');
});

test('effectivePerms: threads use the parent, maps are keyed by channel id', () => {
  const th = { id: 't', guild_id: 'g', type: 'thread', parent_id: 'c' };
  const map = { c: [row('everyone', 'g', [], ['view_channel'])] };
  assert.equal(effectivePerms(th, guild, 'x', map, {}).view_channel, false);
  assert.equal(effectivePerms(ch, guild, 'x', new Map(), {}).view_channel, true);
  assert.equal(isPrivate(ch, map), true);
  assert.equal(isPrivate(th, map), false);
});

test('choices', () => {
  const o = row('member', 'u', ['view_channel'], ['send_messages']);
  assert.deepEqual(['view_channel', 'send_messages'].map((p) => choiceOf(o, p)), ['allow', 'deny']);
  assert.equal(choiceOf(null, 'view_channel'), 'inherit');
  assert.deepEqual(withChoice(o, 'view_channel', 'deny'), { allow: [], deny: ['send_messages', 'view_channel'] });
  assert.deepEqual(withChoice(o, 'send_messages', 'inherit'), { allow: ['view_channel'], deny: [] });
  assert.deepEqual(withChoice(null, 'send_messages', 'allow'), { allow: ['send_messages'], deny: [] });
});

test('editorRows: everyone first, roles by position, members by name', () => {
  const rows = [row('member', 'u2'), row('member', 'u1'), row('role', 'r1'), row('role', 'r2'), row('role', 'gone')];
  const out = editorRows(guild, rows, [{ id: 'r1', name: 'Low', position: 1 }, { id: 'r2', name: 'High', position: 5 }], (id) => (id === 'u1' ? 'ann' : 'bob'));
  assert.deepEqual(out.map((r) => r.name), ['@everyone', 'High', 'Low', 'Deleted role', 'ann', 'bob']);
});

async function world(features) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-ow-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  const reg = async (name) => { const r = await call('POST', '/api/auth/register', null, { username: name, password: 'password-' + name }); return { token: r.body.token, id: r.body.user.id }; };
  const close = () => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { app, call, reg, close };
}

test('without moderation: roles are refused, everyone and members work', async () => {
  const w = await world(['overwrites']);
  try {
    const alice = await w.reg('alice'); const bob = await w.reg('bob');
    const g = (await w.call('POST', '/api/guilds', alice.token, { name: 'G' })).body;
    const inv = (await w.call('POST', `/api/guilds/${g.id}/invites`, alice.token)).body;
    await w.call('POST', `/api/invites/${inv.code}`, bob.token);
    const c = (await w.call('POST', `/api/guilds/${g.id}/channels`, alice.token, { name: 'x' })).body;
    const url = (t) => `/api/channels/${c.id}/overwrites/${t}`;
    assert.equal((await w.call('PUT', url('1'), alice.token, { type: 'role' })).body.error, 'invalid_overwrite');
    assert.equal((await w.call('PUT', url(g.id), alice.token, { type: 'everyone', deny: ['view_channel'] })).status, 200);
    assert.equal((await w.call('GET', `/api/channels/${c.id}/messages`, bob.token)).status, 404);
    assert.equal((await w.call('PUT', url(g.id), alice.token, { type: 'everyone', allow: [1] })).status, 400);
    assert.equal((await w.call('PUT', url(g.id), alice.token, {})).status, 400, 'missing type');
    assert.equal((await w.call('DELETE', url(g.id), alice.token)).status, 204);
    assert.equal((await w.call('DELETE', url(g.id), alice.token)).status, 204, 'idempotent');
    assert.equal((await w.call('GET', `/api/channels/${c.id}/messages`, bob.token)).status, 200);
  } finally { w.close(); }
});

test('with moderation: role changes move members in and out of a private channel', async () => {
  const w = await world(['moderation', 'overwrites']);
  try {
    const alice = await w.reg('alice'); const bob = await w.reg('bob');
    const g = (await w.call('POST', '/api/guilds', alice.token, { name: 'G' })).body;
    const inv = (await w.call('POST', `/api/guilds/${g.id}/invites`, alice.token)).body;
    await w.call('POST', `/api/invites/${inv.code}`, bob.token);
    const c = (await w.call('POST', `/api/guilds/${g.id}/channels`, alice.token, { name: 'x' })).body;
    const role = (await w.call('POST', `/api/guilds/${g.id}/roles`, alice.token, { name: 'R', permissions: [] })).body;
    await w.call('PUT', `/api/channels/${c.id}/overwrites/${g.id}`, alice.token, { type: 'everyone', deny: ['view_channel'] });
    await w.call('PUT', `/api/channels/${c.id}/overwrites/${role.id}`, alice.token, { type: 'role', allow: ['view_channel'] });
    const seen = [];
    w.app.bus.on('dispatch', (p) => seen.push(p));
    await w.call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${role.id}`, alice.token);
    assert.ok(seen.some((p) => p.t === 'CHANNEL_CREATE' && p.d.id === c.id && p.user_ids?.[0] === bob.id), 'assigning the role reveals the channel');
    assert.equal((await w.call('GET', `/api/channels/${c.id}/messages`, bob.token)).status, 200);
    seen.length = 0;
    await w.call('DELETE', `/api/guilds/${g.id}/members/${bob.id}/roles/${role.id}`, alice.token);
    assert.ok(seen.some((p) => p.t === 'CHANNEL_DELETE' && p.d.id === c.id && p.user_ids?.[0] === bob.id), 'removing it hides the channel');
    await w.call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${role.id}`, alice.token);
    await w.call('DELETE', `/api/guilds/${g.id}/roles/${role.id}`, alice.token);
    assert.equal(w.app.store.db.prepare('SELECT COUNT(*) AS n FROM channel_overwrites WHERE target_id = ?').get(role.id).n, 0, 'a deleted role drops its overwrites');
    assert.equal((await w.call('GET', `/api/channels/${c.id}/messages`, bob.token)).status, 404);
  } finally { w.close(); }
});
