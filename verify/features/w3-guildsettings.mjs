// Acceptance check for FEATURES.md 3.15.8 (guildsettings).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, PNG, GIF, WEBP } from './_kit.mjs';

const dir = tmpDir('w3-guildsettings');
let app; let w;
const MEDIA = /^\/api\/guild-media\/[0-9a-f]{32}$/;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['guildsettings', 'moderation'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Branding', bob);
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const stewards = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Stewards', permissions: ['manage_guild'] } })).body;
  const A = await w.stream(alice); const B = await w.stream(bob); const E = await w.stream(eve);
  const upload = async (token, kind, data, { type = 'image/png', name = 'pic.png', field = 'file', gid = g.id, method = 'PUT' } = {}) => {
    const fd = new FormData(); if (data) fd.append(field, new Blob([data], { type }), name);
    const res = await fetch(`${w.base}/api/guilds/${gid}/${kind}`, { method, headers: token ? { authorization: 'Bearer ' + token } : {}, body: data ? fd : undefined });
    const text = await res.text(); let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
  };
  const pad = (n) => Buffer.concat([PNG, Buffer.alloc(n - PNG.length, 7)]);

  // ---- READY defaults ----
  const gx0 = A.ready.d.guilds.find((x) => x.id === g.id);
  assert.equal(gx0.icon_url, null); assert.equal(gx0.banner_url, null); assert.ok(!gx0.description, 'READY guild entries carry icon_url, banner_url, description');
  assert.ok('icon_url' in gx0 && 'banner_url' in gx0 && 'description' in gx0);

  // ---- icon upload: permissions, shape, event ----
  assert.equal((await upload(bob.token, 'icon', PNG)).status, 403, 'plain members cannot');
  assert.equal((await upload(eve.token, 'icon', PNG)).status, 404, 'outsiders get 404');
  assert.equal((await upload(null, 'icon', PNG)).status, 401);
  w.bus.clear();
  let r = await upload(alice.token, 'icon', PNG);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['banner_url', 'description', 'guild_id', 'icon_url']);
  assert.equal(r.body.guild_id, g.id); assert.match(r.body.icon_url, MEDIA); assert.equal(r.body.banner_url, null);
  const icon1 = r.body.icon_url;
  const ev = w.seen((p) => p.t === 'GUILD_SETTINGS_UPDATE')[0];
  assert.ok(ev && ev.guild_id === g.id && ev.d.guild_id === g.id && ev.d.icon_url === icon1, 'GUILD_SETTINGS_UPDATE goes to the guild');
  await B.next((f) => f.t === 'GUILD_SETTINGS_UPDATE' && f.d.icon_url === icon1); await E.none((f) => f.t === 'GUILD_SETTINGS_UPDATE', 300);

  // ---- serving media ----
  let res = await fetch(w.base + icon1);
  assert.equal(res.status, 200, 'public, no token needed'); assert.equal(res.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG, 'the bytes round trip');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff'); assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal((await fetch(w.base + '/api/guild-media/' + 'a'.repeat(32))).status, 404, 'unknown id');
  assert.equal((await fetch(w.base + '/api/guild-media/not-hex')).status, 404, 'odd id');

  // ---- replace, validation, limits ----
  r = await upload(alice.token, 'icon', GIF, { type: 'image/gif', name: 'a.gif' });
  assert.equal(r.status, 200); assert.notEqual(r.body.icon_url, icon1);
  assert.equal((await fetch(w.base + icon1)).status, 404, 'the replaced icon is gone');
  assert.equal((await fetch(w.base + r.body.icon_url)).headers.get('content-type'), 'image/gif');
  r = await upload(alice.token, 'icon', Buffer.from('MZ not an image at all'), { type: 'image/png', name: 'evil.png' });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_image', 'bytes are sniffed, not trusted');
  r = await upload(alice.token, 'icon', pad(1048576 + 1));
  assert.equal(r.status, 413); assert.equal(r.body.error, 'payload_too_large', 'icon over 1 MiB');
  assert.equal((await upload(alice.token, 'icon', pad(1048576))).status, 200, 'exactly 1 MiB is fine');
  const big = pad(2 * 1048576);
  assert.equal((await upload(alice.token, 'banner', big, { type: 'image/png' })).status, 200, 'the banner allows more than the icon');
  r = await upload(alice.token, 'banner', pad(4 * 1048576 + 1));
  assert.equal(r.status, 413); assert.equal(r.body.error, 'payload_too_large', 'banner over 4 MiB');
  r = await upload(alice.token, 'banner', WEBP, { type: 'image/webp', name: 'b.webp' });
  assert.equal(r.status, 200); assert.match(r.body.banner_url, MEDIA); assert.match(r.body.icon_url, MEDIA, 'one call reports both urls');

  // ---- manage_guild through a role ----
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${stewards.id}`, { token: alice.token })).status, 204);
  r = await upload(bob.token, 'icon', PNG);
  assert.equal(r.status, 200, 'manage_guild may upload');

  // ---- description ----
  const patch = (u, body) => call('PATCH', `/api/guilds/${g.id}/settings`, { token: u.token, body });
  assert.equal((await patch(carol, { description: 'x' })).status, 404, 'outsiders');
  const plain = await w.reg('plain'); await w.join(g.id, alice, plain);
  assert.equal((await patch(plain, { description: 'x' })).status, 403, 'members without manage_guild');
  w.bus.clear();
  r = await patch(bob, { description: 'A place to talk' });
  assert.equal(r.status, 200); assert.equal(r.body.description, 'A place to talk'); assert.equal(r.body.guild_id, g.id); assert.match(r.body.icon_url, MEDIA);
  const ev2 = w.seen((p) => p.t === 'GUILD_SETTINGS_UPDATE')[0];
  assert.ok(ev2 && ev2.guild_id === g.id && ev2.d.description === 'A place to talk', 'description changes dispatch too');
  assert.equal((await patch(alice, { description: 'd'.repeat(301) })).status, 400, 'over 300');
  assert.equal((await patch(alice, { description: 'd'.repeat(300) })).status, 200, '300 is fine');
  assert.equal((await patch(alice, { description: 'A place to talk' })).status, 200);

  // ---- extras on READY and GUILD_CREATE ----
  const A2 = await w.stream(alice); const gx = A2.ready.d.guilds.find((x) => x.id === g.id);
  assert.match(gx.icon_url, MEDIA); assert.match(gx.banner_url, MEDIA); assert.equal(gx.description, 'A place to talk');
  const C = await w.stream(carol);
  await w.join(g.id, alice, carol);
  const gc = await C.next((f) => f.t === 'GUILD_CREATE' && f.d.guild.id === g.id);
  assert.match(gc.d.icon_url, MEDIA, 'GUILD_CREATE carries the extras'); assert.equal(gc.d.description, 'A place to talk');

  // ---- removal ----
  const bannerUrl = gx.banner_url; const iconUrl = gx.icon_url;
  assert.equal((await upload(bob.token, 'icon', null, { method: 'DELETE' })).status, 200);
  assert.equal((await upload(plain.token, 'banner', null, { method: 'DELETE' })).status, 403, 'deleting needs manage_guild too');
  w.bus.clear();
  r = await upload(alice.token, 'banner', null, { method: 'DELETE' });
  assert.equal(r.status, 200); assert.equal(r.body.banner_url, null); assert.equal(r.body.icon_url, null); assert.equal(r.body.description, 'A place to talk');
  assert.equal((await fetch(w.base + bannerUrl)).status, 404, 'the removed banner is gone');
  assert.equal((await fetch(w.base + iconUrl)).status, 404, 'the removed icon is gone');
  const ev3 = w.seen((p) => p.t === 'GUILD_SETTINGS_UPDATE')[0];
  assert.ok(ev3 && ev3.d.banner_url === null, 'removal dispatches');
  const gx2 = (await w.stream(bob)).ready.d.guilds.find((x) => x.id === g.id);
  assert.equal(gx2.banner_url, null); assert.equal(gx2.icon_url, null);

  // ---- cleanup ----
  assert.equal(count('SELECT COUNT(*) AS n FROM guild_meta WHERE guild_id = ?', g.id), 1);
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM guild_meta WHERE guild_id = ?', g.id), 0, 'deleting the guild removes its meta');

  console.log('w3-guildsettings check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
