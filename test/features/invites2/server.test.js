import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';

async function boot(t, features = ['invites2']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-inv-'));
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
  return { app, call, reg };
}

test('uses count only real joins; used-up and expired invites are 404', async (t) => {
  const { app, call, reg } = await boot(t);
  const [alice, bob, carol, dave] = [await reg('alice'), await reg('bob'), await reg('carol'), await reg('dave')];
  const g = (await call('POST', '/api/guilds', alice.token, { name: 'G' })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites/advanced`, alice.token, { max_age: 3600, max_uses: 1 })).body;
  const row = () => app.store.db.prepare('SELECT * FROM invite_meta WHERE code = ?').get(inv.code);
  assert.equal((await call('POST', `/api/invites/${inv.code}`, bob.token)).status, 200);
  assert.equal(row().uses, 1);
  assert.equal((await call('POST', `/api/invites/${inv.code}`, bob.token)).status, 200, 'member rejoin is fine');
  assert.equal(row().uses, 1);
  assert.equal((await call('POST', `/api/invites/${inv.code}`, carol.token)).body.error, 'not_found');
  const old = (await call('POST', `/api/guilds/${g.id}/invites/advanced`, alice.token, { max_age: 1800 })).body;
  app.store.db.prepare('UPDATE invite_meta SET created_at = ? WHERE code = ?').run(new Date(Date.now() - 3600e3).toISOString(), old.code);
  assert.equal((await call('POST', `/api/invites/${old.code}`, dave.token)).status, 404);
  assert.equal((await call('GET', `/api/guilds/${g.id}`, dave.token)).status, 404);
});

test('plain invites are listed and counted; unknown codes stay 404', async (t) => {
  const { call, reg } = await boot(t);
  const [alice, bob] = [await reg('alice'), await reg('bob')];
  const g = (await call('POST', '/api/guilds', alice.token, { name: 'G' })).body;
  const plain = (await call('POST', `/api/guilds/${g.id}/invites`, alice.token)).body;
  assert.equal((await call('POST', '/api/invites/nosuchcode1', bob.token)).status, 404);
  assert.equal((await call('POST', `/api/invites/${plain.code}`, bob.token)).status, 200);
  const list = (await call('GET', `/api/guilds/${g.id}/invites`, alice.token)).body;
  const r = list.find((x) => x.code === plain.code);
  assert.deepEqual([r.max_age, r.max_uses, r.uses, r.expires_at, r.creator.id], [0, 0, 1, null, alice.id]);
});

test('validation of advanced creation and revoke permissions', async (t) => {
  const { call, reg } = await boot(t);
  const [alice, bob, eve] = [await reg('alice'), await reg('bob'), await reg('eve')];
  const g = (await call('POST', '/api/guilds', alice.token, { name: 'G' })).body;
  await call('POST', `/api/invites/${(await call('POST', `/api/guilds/${g.id}/invites`, alice.token)).body.code}`, bob.token);
  const adv = (token, body) => call('POST', `/api/guilds/${g.id}/invites/advanced`, token, body);
  for (const bad of [{ max_age: 5 }, { max_uses: 101 }, { max_uses: 1.5 }, { max_uses: '3' }]) assert.equal((await adv(alice.token, bad)).status, 400);
  assert.equal((await adv(bob.token, {})).status, 201, 'defaults never expire, unlimited');
  assert.equal((await adv(eve.token, {})).status, 404);
  const mine = (await adv(alice.token, { max_age: 0 })).body;
  assert.equal((await call('DELETE', `/api/invites/${mine.code}`, bob.token)).status, 403);
  assert.equal((await call('DELETE', `/api/invites/${mine.code}`, eve.token)).status, 404);
  assert.equal((await call('GET', `/api/guilds/${g.id}/invites`, bob.token)).status, 403);
  assert.equal((await call('DELETE', `/api/invites/${mine.code}`, alice.token)).status, 204);
});

test('concurrent joins cannot exceed max_uses', async (t) => {
  const { app, call, reg } = await boot(t);
  const alice = await reg('alice');
  const others = await Promise.all(['b1', 'b2', 'b3', 'b4'].map(reg));
  const g = (await call('POST', '/api/guilds', alice.token, { name: 'G' })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites/advanced`, alice.token, { max_uses: 2 })).body;
  const res = await Promise.all(others.map((u) => call('POST', `/api/invites/${inv.code}`, u.token)));
  assert.equal(res.filter((r) => r.status === 200).length, 2);
  assert.equal(app.store.db.prepare('SELECT uses FROM invite_meta WHERE code = ?').get(inv.code).uses, 2);
});
