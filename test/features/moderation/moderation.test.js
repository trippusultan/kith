import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { hasPermission, roleColor, rolesEntry } from '../../../client/features/moderation.js';

async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-mod-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const reg = async (name) => { const r = await call('POST', '/api/auth/register', null, { username: name, password: 'password-' + name }); return { token: r.body.token, id: r.body.user.id }; };
  return { app, call, reg };
}

test('only the owner hands out manage_roles, even through an existing role', async (t) => {
  const { call, reg } = await boot(t);
  const [owner, bob, carol] = [await reg('owner'), await reg('bob'), await reg('carol')];
  const g = (await call('POST', '/api/guilds', owner.token, { name: 'G' })).body;
  for (const u of [bob, carol]) {
    const inv = (await call('POST', `/api/guilds/${g.id}/invites`, owner.token)).body;
    await call('POST', `/api/invites/${inv.code}`, u.token);
  }
  const admin = (await call('POST', `/api/guilds/${g.id}/roles`, owner.token, { name: 'Admin', permissions: ['manage_roles'] })).body;
  await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${admin.id}`, owner.token);
  const put = (rid, uid) => call('PUT', `/api/guilds/${g.id}/members/${uid}/roles/${rid}`, bob.token);
  assert.equal((await put(admin.id, carol.id)).status, 403, 'bob cannot copy Admin to carol');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/roles/${admin.id}`, bob.token)).status, 403, 'nor delete it');
  assert.equal((await call('PATCH', `/api/guilds/${g.id}/roles/${admin.id}`, bob.token, { permissions: [] })).status, 403, 'nor strip it');
  const plain = (await call('POST', `/api/guilds/${g.id}/roles`, bob.token, { name: 'Plain' })).body;
  assert.deepEqual(plain.permissions, []);
  assert.equal((await put(plain.id, carol.id)).status, 204);
  assert.equal((await put(plain.id, 'nobody')).status, 404, 'unknown member');
  assert.equal((await call('PATCH', `/api/guilds/${g.id}/roles/${plain.id}`, bob.token, { color: 'blue' })).body.error, 'invalid_color');
  assert.equal((await call('PATCH', `/api/guilds/${g.id}/roles/${plain.id}`, bob.token, { color: '#ABCDEF' })).body.color, '#abcdef');
});

test('kick drops role assignments and deleting a text channel takes its threads', async (t) => {
  const { app, call, reg } = await boot(t);
  const [owner, bob] = [await reg('owner'), await reg('bob')];
  const g = (await call('POST', '/api/guilds', owner.token, { name: 'G' })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, owner.token)).body;
  await call('POST', `/api/invites/${inv.code}`, bob.token);
  const role = (await call('POST', `/api/guilds/${g.id}/roles`, owner.token, { name: 'R' })).body;
  await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${role.id}`, owner.token);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${bob.id}`, owner.token)).status, 204);
  assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM member_roles').get().n, 0);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${bob.id}`, owner.token)).status, 404, 'already gone');

  const extra = (await call('POST', `/api/guilds/${g.id}/channels`, owner.token, { name: 'two' })).body;
  const thread = app.store.createChannel({ guildId: g.id, name: 't', type: 'thread', parentId: extra.id });
  assert.equal((await call('DELETE', `/api/channels/${extra.id}`, owner.token)).status, 204);
  assert.equal(app.store.getChannel(thread.id), null);
  assert.equal((await call('PATCH', `/api/channels/${thread.id}`, owner.token, { name: 'x' })).status, 404);
});

test('client permission logic', () => {
  const guild = { id: 'g', owner_id: 'o' };
  const entry = rolesEntry({ roles: [
    { id: 'r1', color: '#111111', permissions: ['kick_members'], position: 0 },
    { id: 'r2', color: '#222222', permissions: [], position: 1 },
    { id: 'r3', color: null, permissions: [], position: 2 },
  ], member_roles: { u: ['r1', 'r2', 'r3'] } });
  assert.equal(hasPermission(entry, guild, 'o', 'manage_guild'), true);
  assert.equal(hasPermission(entry, guild, 'u', 'kick_members'), true);
  assert.equal(hasPermission(entry, guild, 'u', 'manage_guild'), false);
  assert.equal(hasPermission(null, guild, 'u', 'kick_members'), false);
  assert.equal(roleColor(entry, 'u'), '#222222', 'highest coloured role wins');
  assert.equal(roleColor(entry, 'x'), null);
  assert.equal(rolesEntry({}), null);
});

test('B3: permission checkboxes get the permission title as accessible name', async () => {
  const { PERMS, permName } = await import('../../../client/features/moderation.js');
  for (const [key, title] of PERMS) assert.equal(permName(key), title);
  assert.equal(permName('unknown_perm'), 'unknown_perm');
});

test('the ban, time out and audit permissions are known to the server and the role editor', async (t) => {
  const { call, reg } = await boot(t);
  const owner = await reg('owner');
  const g = (await call('POST', '/api/guilds', owner.token, { name: 'G' })).body;
  const perms = ['ban_members', 'moderate_members', 'view_audit_log'];
  const r = await call('POST', `/api/guilds/${g.id}/roles`, owner.token, { name: 'Mods', permissions: perms });
  assert.equal(r.status, 201); assert.deepEqual(r.body.permissions, perms);
  const { PERMS } = await import('../../../client/features/moderation.js');
  for (const p of perms) assert.ok(PERMS.some(([key]) => key === p), p);
});
