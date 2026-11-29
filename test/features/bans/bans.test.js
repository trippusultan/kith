import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { secondsLeft, formatLeft, timeoutsEntry, applyMemberUpdate, timeoutLeft, DURATIONS } from '../../../client/features/bans.js';
import { describe, queryFor, ACTION_LABELS } from '../../../client/features/audit.js';

async function boot(t, features = ['moderation', 'bans', 'audit', 'reactions', 'threads']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-bans-'));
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
  const world = async (...names) => {
    const users = []; for (const n of names) users.push(await reg(n));
    const [owner, ...rest] = users;
    const g = (await call('POST', '/api/guilds', owner.token, { name: 'G' })).body;
    const ch = (await call('GET', `/api/guilds/${g.id}/channels`, owner.token)).body[0];
    const code = async () => (await call('POST', `/api/guilds/${g.id}/invites`, owner.token)).body.code;
    for (const u of rest) await call('POST', `/api/invites/${await code()}`, u.token);
    return { owner, users: rest, g, ch, code };
  };
  return { app, call, reg, world };
}

test('ban removes the member, blocks invites, lists and unbans', async (t) => {
  const { call, world } = await boot(t);
  const { owner, users: [bob, carol], g, code } = await world('owner', 'bob', 'carol');
  const ban = (u, target, body) => call('PUT', `/api/guilds/${g.id}/bans/${target.id}`, u.token, body ?? {});
  assert.equal((await ban(bob, carol)).status, 403, 'needs ban_members');
  assert.equal((await ban(owner, owner)).body.error, 'invalid_target');
  assert.equal((await ban(owner, carol, { reason: 'x'.repeat(201) })).body.error, 'invalid_ban');
  assert.equal((await ban(owner, carol, { delete_message_seconds: 1.5 })).body.error, 'invalid_ban');
  assert.equal((await ban(owner, carol, { delete_message_seconds: 604801 })).body.error, 'invalid_ban');
  assert.equal((await call('PUT', `/api/guilds/${g.id}/bans/999`, owner.token, {})).status, 404, 'unknown user');
  assert.equal((await ban(owner, carol, { reason: ' spam ' })).status, 204);
  assert.equal((await call('GET', `/api/guilds/${g.id}`, carol.token)).status, 404, 'carol is out');
  const joined = await call('POST', `/api/invites/${await code()}`, carol.token);
  assert.equal(joined.status, 403); assert.equal(joined.body.error, 'banned');
  const list = (await call('GET', `/api/guilds/${g.id}/bans`, owner.token)).body;
  assert.equal(list.length, 1); assert.equal(list[0].reason, 'spam'); assert.equal(list[0].user.id, carol.id); assert.equal(list[0].moderator_id, owner.id);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/bans/${carol.id}`, owner.token)).status, 204);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/bans/${carol.id}`, owner.token)).status, 404, 'already lifted');
  assert.equal((await call('POST', `/api/invites/${await code()}`, carol.token)).status, 200, 'rejoin works after the unban');
});

test('a ban can pre-empt a non-member and deletes only the window in this guild', async (t) => {
  const { app, call, reg, world } = await boot(t);
  const { owner, users: [bob], g, ch } = await world('owner', 'bob');
  const stranger = await reg('stranger');
  assert.equal((await call('PUT', `/api/guilds/${g.id}/bans/${stranger.id}`, owner.token, {})).status, 204, 'banning a non-member is allowed');
  const old = (await call('POST', `/api/channels/${ch.id}/messages`, bob.token, { content: 'old' })).body;
  app.store.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 7200_000).toISOString(), old.id);
  await call('POST', `/api/channels/${ch.id}/messages`, bob.token, { content: 'new' });
  assert.equal((await call('PUT', `/api/guilds/${g.id}/bans/${bob.id}`, owner.token, { delete_message_seconds: 3600 })).status, 204);
  const left = (await call('GET', `/api/channels/${ch.id}/messages`, owner.token)).body.map((m) => m.content);
  assert.deepEqual(left, ['old'], 'only the last hour goes');
});

test('timeouts block sends, reactions and threads, expire, and show in extras', async (t) => {
  const { app, call, world } = await boot(t);
  const { owner, users: [bob, carol], g, ch } = await world('owner', 'bob', 'carol');
  const msg = (await call('POST', `/api/channels/${ch.id}/messages`, owner.token, { content: 'hi' })).body;
  const tmo = (u, target, seconds) => call('PUT', `/api/guilds/${g.id}/members/${target.id}/timeout`, u.token, { seconds });
  assert.equal((await tmo(carol, bob, 60)).status, 403);
  assert.equal((await tmo(owner, owner, 60)).body.error, 'invalid_target');
  assert.equal((await tmo(owner, bob, 0)).body.error, 'invalid_timeout');
  assert.equal((await tmo(owner, bob, 2419201)).body.error, 'invalid_timeout');
  assert.equal((await tmo(owner, bob, 90)).status, 204);
  let r = await call('POST', `/api/channels/${ch.id}/messages`, bob.token, { content: 'no' });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'timed_out'); assert.ok(r.body.retry_after > 0 && r.body.retry_after <= 90);
  r = await call('PUT', `/api/channels/${ch.id}/messages/${msg.id}/reactions/${encodeURIComponent('👍')}`, bob.token);
  assert.equal(r.body.error, 'timed_out');
  r = await call('POST', `/api/channels/${ch.id}/messages/${msg.id}/threads`, bob.token, { name: 'x' });
  assert.equal(r.body.error, 'timed_out');
  assert.equal((await call('GET', `/api/channels/${ch.id}/messages`, bob.token)).status, 200, 'reading still works');
  assert.equal((await call('POST', `/api/channels/${ch.id}/messages`, carol.token, { content: 'fine' })).status, 201, 'others talk');
  const ext = (await call('GET', '/api/guilds', owner.token)).status; assert.equal(ext, 200);
  assert.deepEqual(Object.keys(app.store.db.prepare('SELECT user_id FROM timeouts').all().reduce((o, x) => ({ ...o, [x.user_id]: 1 }), {})), [bob.id]);
  app.store.db.prepare('UPDATE timeouts SET until = ?').run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await call('POST', `/api/channels/${ch.id}/messages`, bob.token, { content: 'back' })).status, 201, 'an expired timeout lets the member talk');
  assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM timeouts').get().n, 0, 'and the row is dropped');
  assert.equal((await tmo(owner, bob, 60)).status, 204);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${bob.id}/timeout`, owner.token)).status, 204);
  assert.equal((await call('POST', `/api/channels/${ch.id}/messages`, bob.token, { content: 'free' })).status, 201);
});

test('audit log records kicks, roles, invites and moderator deletes, but not self deletes', async (t) => {
  const { call, world } = await boot(t);
  const { owner, users: [bob, carol], g, ch } = await world('owner', 'bob', 'carol');
  const log = async (u, q = '') => (await call('GET', `/api/guilds/${g.id}/audit-log${q}`, u.token));
  const role = (await call('POST', `/api/guilds/${g.id}/roles`, owner.token, { name: 'Mod', permissions: ['view_audit_log', 'manage_messages'] })).body;
  await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${role.id}`, owner.token);
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, bob.token)).body;
  const own = (await call('POST', `/api/channels/${ch.id}/messages`, carol.token, { content: 'mine' })).body;
  const other = (await call('POST', `/api/channels/${ch.id}/messages`, carol.token, { content: 'theirs' })).body;
  assert.equal((await call('DELETE', `/api/channels/${ch.id}/messages/${own.id}`, carol.token)).status, 204);
  assert.equal((await call('DELETE', `/api/channels/${ch.id}/messages/${other.id}`, bob.token)).status, 204);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${carol.id}`, owner.token)).status, 204);
  assert.equal((await log(carol)).status, 404);
  assert.equal((await log(owner, '?limit=x')).body.error, 'invalid_query');
  const all = (await log(bob)).body;
  const by = (a) => all.filter((e) => e.action === a);
  assert.equal(by('message_delete').length, 1); assert.equal(by('message_delete')[0].actor.id, bob.id); assert.equal(by('message_delete')[0].target_id, carol.id);
  assert.equal(by('member_kick')[0].target_id, carol.id); assert.equal(by('member_kick')[0].actor.username, 'owner');
  assert.equal(by('role_create')[0].target_id, role.id); assert.equal(by('member_role_add')[0].details.role_id, role.id);
  assert.equal(by('invite_create').find((e) => e.target_id === inv.code).actor.id, bob.id);
  assert.ok(all.every((e) => typeof e.id === 'string' && typeof e.details === 'object'));
  assert.equal((await log(owner, '?action=member_kick')).body.length, 1);
  assert.equal((await log(owner, '?action=nonsense')).body.length, 0);
  const page = (await log(owner, `?limit=2&before=${all[0].id}`)).body.map((e) => e.id);
  assert.deepEqual(page, all.slice(1, 3).map((e) => e.id));
});

test('deleting the guild removes bans, timeouts and the log', async (t) => {
  const { app, call, world } = await boot(t);
  const { owner, users: [bob, carol], g } = await world('owner', 'bob', 'carol');
  await call('PUT', `/api/guilds/${g.id}/bans/${bob.id}`, owner.token, {});
  await call('PUT', `/api/guilds/${g.id}/members/${carol.id}/timeout`, owner.token, { seconds: 60 });
  const n = (tb) => app.store.db.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).get().n;
  assert.ok(n('bans') === 1 && n('timeouts') === 1 && n('audit_log') >= 2);
  app.store.deleteGuild(g.id);
  assert.equal(n('bans') + n('timeouts') + n('audit_log'), 0);
});

test('bans and audit load alone, without moderation', async (t) => {
  const { call, reg } = await boot(t, ['bans', 'audit']);
  const u = await reg('solo');
  const g = (await call('POST', '/api/guilds', u.token, { name: 'S' })).body;
  assert.equal((await call('GET', `/api/guilds/${g.id}/bans`, u.token)).status, 200);
  assert.equal((await call('GET', `/api/guilds/${g.id}/audit-log`, u.token)).status, 200);
});

test('client pure logic: timeouts', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(secondsLeft('2026-01-01T00:01:00Z', now), 60);
  assert.equal(secondsLeft('2026-01-01T00:00:00.400Z', now), 1, 'rounds up');
  assert.equal(secondsLeft('2025-12-31T00:00:00Z', now), 0); assert.equal(secondsLeft(null, now), 0); assert.equal(secondsLeft('nope', now), 0);
  assert.equal(formatLeft(272), '4:32'); assert.equal(formatLeft(3723), '1:02:03'); assert.equal(formatLeft(90000), '1 d 1 h'); assert.equal(formatLeft(-5), '0:00');
  assert.equal(timeoutsEntry({ timeouts: { a: 'x' } }).a, 'x'); assert.equal(timeoutsEntry({}), null); assert.equal(timeoutsEntry({ timeouts: [] }), null);
  const e = applyMemberUpdate(null, { user_id: 'u', timeout_until: '2026-01-01T01:00:00Z' });
  assert.equal(e.u, '2026-01-01T01:00:00Z');
  assert.deepEqual(applyMemberUpdate(e, { user_id: 'u', timeout_until: null }), {});
  assert.deepEqual(applyMemberUpdate({ a: 1 }, { user_id: 'u' }), { a: 1 }, 'ignores payloads without timeout_until');
  assert.equal(timeoutLeft(new Map([['g', { u: '2026-01-01T00:00:30Z' }]]), 'g', 'u', now), 30);
  assert.equal(timeoutLeft(new Map(), 'g', 'u', now), 0);
  assert.deepEqual(DURATIONS.map((d) => d[0]), [60, 300, 600, 3600, 86400, 604800]);
});

test('client pure logic: audit sentences and queries', () => {
  const actor = { id: '1', username: 'ann' };
  assert.equal(describe({ action: 'member_ban', actor, target_id: '2', details: { username: 'bo', reason: 'spam' } }), 'ann banned bo for “spam”');
  assert.equal(describe({ action: 'member_timeout', actor, target_id: '2', details: { seconds: 3600 } }, () => 'bo'), 'ann timed out bo for 1 hour');
  assert.equal(describe({ action: 'member_role_add', actor, target_id: '2', details: { role_name: 'Mod' } }, () => 'bo'), 'ann gave “Mod” to bo');
  assert.equal(describe({ action: 'channel_delete', actor, details: {} }), 'ann deleted the channel');
  assert.match(describe({ action: 'brand_new', actor, details: null }), /ann did brand new/);
  assert.equal(describe(null), 'Someone did something');
  for (const k of Object.keys(ACTION_LABELS)) assert.ok(describe({ action: k, actor, details: {} }).startsWith('ann'));
  assert.equal(queryFor({ limit: 50 }), '?limit=50');
  assert.equal(queryFor({ before: '9', action: 'member_ban' }), '?limit=50&before=9&action=member_ban');
});
