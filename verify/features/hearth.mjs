// Acceptance check for FEATURES.md 3.17 (hearth): codes, membership, perks, emoji from any space, badges.
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, PNG } from './_kit.mjs';

const MB = 1024 * 1024;
const DAY = 86400000;
const CODE_RE = /^HEARTH-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/;
const dir = tmpDir('hearth');
let app; let w; let app2; let app3;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['emoji', 'hearth', 'uploads'], config: { hearth: { admins: ['Alice'] } } });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const g1 = await w.guild(alice, 'Porch', bob, carol);
  const g2 = await w.guild(carol, 'Kitchen', bob); // bob and carol share g2; alice and dave are not in it
  const g3 = await w.guild(dave, 'Shed');
  const me = async (u) => (await call('GET', '/api/users/@me/hearth', { token: u.token })).body;
  const long = (n) => 'x'.repeat(n);

  // ---- before anyone is a member ----
  let s = await me(bob);
  assert.equal(s.active, false, 'bob starts without Hearth');
  assert.equal(s.admin, false, 'bob is not an admin');
  assert.equal(s.perks.messageLength, 2000, 'base message length');
  assert.equal(s.perks.uploadBytes, 67 * MB, 'base file size');
  assert.equal(s.member_perks.messageLength, 4000, 'the page can show what Hearth would give');
  assert.equal((await me(alice)).admin, true, 'admin names match case-insensitively');
  let r = await w.send(bob, g1.general.id, long(2001));
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_content'); assert.match(r.body.message, /2000/);

  // ---- minting is for admins only ----
  r = await call('POST', '/api/hearth/codes', { token: bob.token, body: { days: 30 } });
  assert.equal(r.status, 403, 'a non-admin cannot mint');
  assert.equal((await call('GET', '/api/hearth/codes', { token: bob.token })).status, 403, 'or list codes');
  assert.equal((await call('POST', '/api/hearth/codes', { token: alice.token, body: { days: 0 } })).body.error, 'invalid_days');
  assert.equal((await call('POST', '/api/hearth/codes', { token: alice.token, body: { days: 30, count: 21 } })).body.error, 'invalid_count');
  r = await call('POST', '/api/hearth/codes', { token: alice.token, body: { days: 30, count: 4 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.length, 4);
  const codes = r.body.map((c) => c.code);
  assert.ok(codes.every((c) => CODE_RE.test(c)) && new Set(codes).size === 4, 'four distinct well-formed codes');
  assert.ok(r.body.every((c) => c.state === 'unused' && c.days === 30));

  // ---- redeeming ----
  const before = Date.now();
  r = await call('POST', '/api/hearth/redeem', { token: bob.token, body: { code: ' ' + codes[0].slice(7).toLowerCase() + ' ' } });
  assert.equal(r.status, 200, 'case, spaces and the missing prefix do not matter: ' + JSON.stringify(r.body));
  assert.equal(r.body.active, true);
  assert.equal(r.body.perks.messageLength, 4000);
  const until1 = Date.parse(r.body.until);
  assert.ok(Math.abs(until1 - (before + 30 * DAY)) < 60000, 'thirty days from now');
  const since1 = r.body.since;
  assert.ok(w.seen((p) => p.t === 'HEARTH_UPDATE' && p.user_ids?.includes(bob.id) && p.d.active === true).length >= 1, 'bob hears his own update');
  assert.ok(w.seen((p) => p.t === 'HEARTH_MEMBER_UPDATE' && p.guild_id === g1.id && p.d.user_id === bob.id && p.d.active).length === 1, 'his spaces hear it');
  assert.ok(w.seen((p) => p.t === 'HEARTH_MEMBER_UPDATE' && p.guild_id === g3.id).length === 0, 'a space he is not in does not');

  r = await call('POST', '/api/hearth/redeem', { token: carol.token, body: { code: codes[0] } });
  assert.equal(r.status, 400, 'a code works once'); assert.equal(r.body.error, 'invalid_code');
  const unknown = await call('POST', '/api/hearth/redeem', { token: carol.token, body: { code: 'HEARTH-AAAA-AAAA-AAAA' } });
  assert.deepEqual([unknown.status, unknown.body.message], [r.status, r.body.message], 'used and unknown codes get the same answer');
  assert.equal((await call('POST', '/api/hearth/redeem', { token: carol.token, body: { code: 'nope' } })).status, 400);

  r = await call('POST', '/api/hearth/redeem', { token: bob.token, body: { code: codes[1] } });
  assert.equal(r.status, 200);
  assert.ok(Math.abs(Date.parse(r.body.until) - (until1 + 30 * DAY)) < 60000, 'a second code extends from the current end');
  assert.equal(r.body.since, since1, 'and keeps the start date');

  // ---- perks: message length ----
  r = await w.send(bob, g1.general.id, long(4000));
  assert.equal(r.status, 201, 'a member sends 4000 characters');
  const bobLong = r.body;
  assert.equal(bobLong.author.hearth, true, 'messages mark a member author');
  r = await w.send(bob, g1.general.id, long(4001));
  assert.equal(r.status, 400); assert.match(r.body.message, /4000/);
  const carolMsg = (await w.send(carol, g1.general.id, 'hello')).body;
  assert.equal(carolMsg.author.hearth, undefined, 'a non-member author carries no mark');
  r = await call('PATCH', `/api/channels/${g1.general.id}/messages/${carolMsg.id}`, { token: carol.token, body: { content: long(2500) } });
  assert.equal(r.status, 400, 'a non-member cannot edit past 2000');
  r = await call('PATCH', `/api/channels/${g1.general.id}/messages/${bobLong.id}`, { token: bob.token, body: { content: long(3999) } });
  assert.equal(r.status, 200, 'a member can edit up to 4000');

  // ---- perks: files and storage (chunked begin carries the size) ----
  const begin = (u, size) => call('POST', `/api/channels/${g1.general.id}/attachments/chunked`, { token: u.token, body: { filename: 'big.bin', size } });
  assert.equal((await begin(carol, 100 * MB)).status, 413, 'non-member: 100 MB is over 67 MB');
  assert.equal((await begin(bob, 100 * MB)).status, 201, 'member: 100 MB is fine');
  assert.equal((await begin(bob, 201 * MB)).status, 413, 'member: over 200 MB is not');
  // storage: bob has 100 MB promised; four more of 200 MB reach 900, a fifth passes 1 GB
  for (let i = 0; i < 4; i++) assert.equal((await begin(bob, 200 * MB)).status, 201, 'member storage ' + i);
  r = await begin(bob, 200 * MB);
  assert.equal(r.status, 413); assert.equal(r.body.error, 'quota_exceeded', 'member storage stops at 1 GB');
  for (let i = 0; i < 7; i++) assert.equal((await begin(carol, 66 * MB)).status, 201, 'non-member storage ' + i);
  r = await begin(carol, 66 * MB);
  assert.equal(r.body.error, 'quota_exceeded', 'non-member storage stops at 500 MB');

  // ---- emoji from another space ----
  const fd = new FormData(); fd.append('name', 'kithcat'); fd.append('file', new Blob([PNG], { type: 'image/png' }), 'cat.png');
  const up = await fetch(`${w.base}/api/guilds/${g2.id}/emojis`, { method: 'POST', headers: { authorization: 'Bearer ' + carol.token }, body: fd });
  assert.equal(up.status, 201);
  const cat = await up.json();
  const token = `<:kithcat:${cat.id}>`;
  r = await w.send(bob, g1.general.id, `look ${token} ${token}`);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.hearth_emojis?.map((e) => [e.id, e.name]), [[cat.id, 'kithcat']], 'a member in the emoji\'s space gets it once');
  assert.equal(r.body.hearth_emojis[0].url, cat.url, 'the same image the emoji has in its own space');
  const bobCat = r.body;
  const dm = await w.send(carol, g1.general.id, `me too ${token}`);
  assert.equal(dm.body.hearth_emojis, undefined, 'a non-member does not get it');
  r = await call('POST', '/api/hearth/grants', { token: alice.token, body: { username: 'Dave', days: 7 } });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.active, true);
  await w.join(g1.id, alice, dave);
  assert.equal((await w.send(dave, g1.general.id, `mine ${token}`)).body.hearth_emojis, undefined, 'a member outside the emoji\'s space does not');
  assert.equal((await w.send(bob, g1.general.id, `<:other:${cat.id}>`)).body.hearth_emojis, undefined, 'the name must match');
  const listed = (await call('GET', `/api/channels/${g1.general.id}/messages?limit=50`, { token: carol.token })).body;
  assert.ok(listed.find((m) => m.id === bobCat.id)?.hearth_emojis?.length === 1, 'others see the emoji in history');
  const ready = (await w.stream(carol)).ready.d;
  const entry = ready.guilds.find((x) => x.id === g1.id);
  assert.ok(entry.hearth_member_ids.includes(bob.id) && entry.hearth_member_ids.includes(dave.id) && !entry.hearth_member_ids.includes(carol.id), 'guild payloads list members');
  assert.equal(ready.hearth.active, false, 'READY carries the viewer\'s own state');
  assert.equal((await w.stream(bob)).ready.d.hearth.active, true);
  const edited = await call('PATCH', `/api/channels/${g1.general.id}/messages/${bobCat.id}`, { token: bob.token, body: { content: 'no cat now' } });
  assert.equal(edited.body.hearth_emojis, undefined, 'an edit that drops the token drops the emoji');
  const kept = (await w.send(bob, g1.general.id, `keep ${token}`)).body;

  // ---- grants, ending and expiry ----
  assert.equal((await call('POST', '/api/hearth/grants', { token: bob.token, body: { username: 'carol', days: 7 } })).status, 403);
  assert.equal((await call('POST', '/api/hearth/grants', { token: alice.token, body: { username: 'nobody', days: 7 } })).status, 404);
  assert.equal((await call('DELETE', '/api/hearth/members/dave', { token: alice.token })).status, 204);
  assert.equal((await me(dave)).active, false, 'ending a membership takes effect at once');
  assert.equal((await call('DELETE', '/api/hearth/members/dave', { token: alice.token })).status, 404);
  app.store.db.prepare('UPDATE hearth_members SET until = ? WHERE user_id = ?').run(new Date(Date.now() - 1000).toISOString(), bob.id);
  assert.equal((await me(bob)).active, false, 'an expired membership is inactive');
  assert.equal((await w.send(bob, g1.general.id, long(2001))).status, 400, 'and the longer limit goes with it');
  const after = (await call('GET', `/api/channels/${g1.general.id}/messages?limit=50`, { token: carol.token })).body.find((m) => m.id === kept.id);
  assert.equal(after.hearth_emojis?.length, 1, 'sent emoji stay after the membership ends');
  assert.equal(after.author.hearth, undefined, 'the badge does not');
  const reEdit = await call('PATCH', `/api/channels/${g1.general.id}/messages/${kept.id}`, { token: bob.token, body: { content: `kept ${token} still` } });
  assert.equal(reEdit.body.hearth_emojis?.length, 1, 'an edit after the membership ends keeps the stored emoji');
  assert.equal((await call('PATCH', `/api/channels/${g1.general.id}/messages/${kept.id}`, { token: bob.token, body: { content: 'gone' } })).body.hearth_emojis, undefined, 'and dropping the token still drops it');
  assert.equal((await call('DELETE', '/api/hearth/members/50%25', { token: alice.token })).status, 404, 'a stray % in a name is a plain 404');
  r = await call('POST', '/api/hearth/redeem', { token: bob.token, body: { code: codes[2] } });
  assert.ok(Math.abs(Date.parse(r.body.until) - (Date.now() + 30 * DAY)) < 60000, 'after expiry a code counts from now');
  assert.notEqual(r.body.since, since1, 'and starts a new membership');

  // ---- revoking ----
  assert.equal((await call('DELETE', `/api/hearth/codes/${codes[3]}`, { token: bob.token })).status, 403);
  assert.equal((await call('DELETE', `/api/hearth/codes/${codes[3]}`, { token: alice.token })).status, 204);
  assert.equal((await call('DELETE', `/api/hearth/codes/${codes[0]}`, { token: alice.token })).status, 404, 'a used code cannot be revoked');
  assert.equal((await call('POST', '/api/hearth/redeem', { token: carol.token, body: { code: codes[3] } })).body.error, 'invalid_code');
  const list = (await call('GET', '/api/hearth/codes', { token: alice.token })).body;
  const st = Object.fromEntries(list.map((c) => [c.code, c.state]));
  assert.deepEqual([st[codes[0]], st[codes[3]]], ['redeemed', 'revoked']);
  assert.equal(list.find((c) => c.code === codes[0]).redeemed_by, 'bob');

  // ---- an admin name stays with its first account ----
  app.store.db.prepare('UPDATE users SET username = ? WHERE id = ?').run('alicia', alice.id);
  const mallory = await w.reg('alice');
  assert.equal((await me(mallory)).admin, false, 'taking a renamed admin\'s old name does not make you an admin');
  assert.equal((await call('POST', '/api/hearth/codes', { token: mallory.token, body: { days: 1 } })).status, 403);
  assert.equal((await me(alice)).admin, true, 'the renamed admin keeps the role');

  // ---- guessing is limited ----
  let last;
  for (let i = 0; i < 11; i++) last = await call('POST', '/api/hearth/redeem', { token: dave.token, body: { code: `HEARTH-ZZZZ-ZZZZ-ZZ${'ABCDEFGHIJK'[i]}2` } });
  assert.equal(last.status, 429, 'ten wrong codes an hour, then a wait');

  // ---- negative controls ----
  app2 = createApp({ dbFile: ':memory:', dataDir: tmpDir('hearth-off'), features: ['uploads'] });
  const w2 = await world(app2);
  const x = await w2.reg('xena'); const gx = await w2.guild(x, 'Plain');
  assert.equal((await w2.send(x, gx.general.id, long(2001))).status, 400, 'without the feature the limit is 2000');
  assert.equal((await w2.send(x, gx.general.id, long(2000))).status, 201);
  assert.equal((await w2.call('GET', '/api/users/@me/hearth', { token: x.token })).status, 404, 'and the routes are gone');
  app3 = createApp({ dbFile: ':memory:', dataDir: tmpDir('hearth-noadmin'), features: ['hearth'] });
  const w3 = await world(app3);
  const y = await w3.reg('yusuf');
  assert.equal((await w3.call('POST', '/api/hearth/codes', { token: y.token, body: { days: 1 } })).status, 403, 'with no admins configured nobody mints');

  console.log('hearth check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  if (app2) app2.close();
  if (app3) app3.close();
  rmDir(dir);
}
