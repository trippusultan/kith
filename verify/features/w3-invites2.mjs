// Acceptance check for FEATURES.md 3.15.6 (invites2).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep } from './_kit.mjs';

const dir = tmpDir('w3-invites2');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['invites2', 'moderation'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const erin = await w.reg('erin'); const eve = await w.reg('eve'); const fay = await w.reg('fay');
  const g = await w.guild(alice, 'Gate', bob);
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const adv = (u, body, gid = g.id) => call('POST', `/api/guilds/${gid}/invites/advanced`, { token: u.token, body });
  const list = (u, gid = g.id) => call('GET', `/api/guilds/${gid}/invites`, { token: u.token });
  const join = (u, code) => call('POST', `/api/invites/${code}`, { token: u.token });
  const toMs = (v) => (typeof v === 'number' ? v : Date.parse(v));

  // ---- plain invites keep working ----
  let r = await call('POST', `/api/guilds/${g.id}/invites`, { token: bob.token });
  assert.equal(r.status, 201); assert.match(r.body.code, /^[A-Za-z0-9]{8,12}$/); assert.equal(r.body.guild_id, g.id);
  const plain = r.body.code;

  // ---- advanced creation ----
  const t0 = Date.now();
  r = await adv(bob, { max_age: 3600, max_uses: 5 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['code', 'expires_at', 'guild_id', 'max_age', 'max_uses', 'uses']);
  assert.match(r.body.code, /^[A-Za-z0-9]{8,12}$/); assert.equal(r.body.guild_id, g.id);
  assert.equal(r.body.max_age, 3600); assert.equal(r.body.max_uses, 5); assert.equal(r.body.uses, 0);
  assert.ok(Math.abs(toMs(r.body.expires_at) - (t0 + 3600 * 1000)) < 120000, 'expires_at is now plus max_age');
  const five = r.body;
  r = await adv(alice, { max_age: 0, max_uses: 0 });
  assert.equal(r.status, 201); assert.equal(r.body.expires_at, null, 'max_age 0 never expires'); assert.equal(r.body.max_uses, 0);
  const forever = r.body;
  for (const age of [1800, 21600, 43200, 86400, 604800]) assert.equal((await adv(alice, { max_age: age, max_uses: 1 })).status, 201, 'allowed max_age ' + age);
  assert.equal((await adv(alice, { max_age: 3600, max_uses: 100 })).status, 201, 'max_uses 100');
  assert.equal((await adv(alice, { max_age: 100, max_uses: 0 })).status, 400, 'max_age not in the list');
  assert.equal((await adv(alice, { max_age: 0, max_uses: 101 })).status, 400, 'max_uses over 100');
  assert.equal((await adv(alice, { max_age: 0, max_uses: -1 })).status, 400, 'negative max_uses');
  assert.equal((await adv(alice, { max_age: 0, max_uses: 2.5 })).status, 400, 'fractional max_uses');
  assert.equal((await adv(eve, { max_age: 0, max_uses: 0 })).status, 404, 'non-members get 404');
  assert.equal((await call('POST', `/api/guilds/${g.id}/invites/advanced`, { body: { max_age: 0, max_uses: 0 } })).status, 401);

  // ---- listing ----
  r = await list(alice);
  assert.equal(r.status, 200);
  const row = r.body.find((x) => x.code === five.code);
  assert.ok(row, 'created invites are listed'); assert.equal(row.max_uses, 5); assert.equal(row.max_age, 3600); assert.equal(row.uses, 0);
  assert.ok(JSON.stringify(row).includes(bob.id), 'the creator is part of each row');
  assert.ok(r.body.some((x) => x.code === plain), 'plain invites are listed too');
  assert.equal((await list(bob)).status, 403, 'a plain member may not list');
  assert.equal((await list(eve)).status, 404);
  const role = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Stewards', permissions: ['manage_guild'] } })).body;
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${role.id}`, { token: alice.token })).status, 204);
  assert.equal((await list(bob)).status, 200, 'manage_guild through a role can list');

  // ---- single-use invite ----
  const one = (await adv(alice, { max_age: 3600, max_uses: 1 })).body;
  assert.equal((await join(carol, one.code)).status, 200, 'the first join works');
  assert.equal((await call('GET', `/api/guilds/${g.id}`, { token: carol.token })).status, 200);
  assert.equal((await list(alice)).body.find((x) => x.code === one.code).uses, 1, 'a new join counts');
  assert.equal((await join(carol, one.code)).status, 200, 'carol rejoining is idempotent');
  assert.equal((await list(alice)).body.find((x) => x.code === one.code).uses, 1, 'and does not count again');
  r = await join(dave, one.code);
  assert.equal(r.status, 404); assert.equal(r.body.error, 'not_found', 'a used-up invite is like an unknown code');
  assert.equal((await call('GET', `/api/guilds/${g.id}`, { token: dave.token })).status, 404, 'dave is not in');

  // ---- limited invite counts every new member ----
  const two = (await adv(alice, { max_age: 3600, max_uses: 2 })).body;
  assert.equal((await join(dave, two.code)).status, 200); assert.equal((await join(erin, two.code)).status, 200);
  assert.equal((await list(alice)).body.find((x) => x.code === two.code).uses, 2);
  assert.equal((await join(fay, two.code)).status, 404, 'limit reached');
  assert.equal((await join(fay, plain)).status, 200, 'the plain invite has no limit'); assert.equal((await join(fay, forever.code)).status, 200, 'idempotent for a member');

  // ---- expiry (max_age is stored in seconds; shrink it directly) ----
  const soon = (await adv(alice, { max_age: 1800, max_uses: 0 })).body;
  app.store.db.prepare('UPDATE invite_meta SET max_age = 1 WHERE code = ?').run(soon.code);
  await sleep(2500);
  const eve2 = await join(eve, soon.code);
  assert.equal(eve2.status, 404); assert.equal(eve2.body.error, 'not_found', 'expired invites behave like unknown ones');
  assert.equal((await call('GET', `/api/guilds/${g.id}`, { token: eve.token })).status, 404);

  // ---- revoking ----
  assert.equal((await call('DELETE', `/api/invites/${five.code}`, { token: carol.token })).status, 403, 'a member who is neither creator nor manager');
  assert.equal(count('SELECT COUNT(*) AS n FROM invite_meta WHERE code = ?', five.code), 1);
  assert.equal((await call('DELETE', `/api/invites/${five.code}`, { token: eve.token })).status === 204, false, 'outsiders cannot delete');
  assert.equal((await call('DELETE', `/api/invites/${five.code}`, { token: bob.token })).status, 204, 'the creator may');
  assert.equal(count('SELECT COUNT(*) AS n FROM invite_meta WHERE code = ?', five.code), 0, 'meta goes with the invite');
  assert.equal((await join(eve, five.code)).status, 404, 'a revoked code is unknown');
  const mine = (await adv(carol, { max_age: 0, max_uses: 0 })).body;
  assert.equal((await call('DELETE', `/api/invites/${mine.code}`, { token: bob.token })).status, 204, 'manage_guild holders may delete any invite');
  const mine2 = (await adv(carol, { max_age: 0, max_uses: 0 })).body;
  assert.equal((await call('DELETE', `/api/invites/${mine2.code}`, { token: alice.token })).status, 204, 'so may the owner');
  assert.equal((await call('DELETE', '/api/invites/doesnotexist1', { token: alice.token })).status, 404, 'unknown code');
  assert.ok(!(await list(alice)).body.some((x) => x.code === five.code || x.code === mine.code));

  // ---- cleanup ----
  assert.ok(count('SELECT COUNT(*) AS n FROM invite_meta') > 0);
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM invite_meta'), 0, 'deleting the guild removes every invite_meta row');

  console.log('w3-invites2 check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
