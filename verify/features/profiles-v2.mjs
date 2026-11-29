// Check for FEATURES.md 3.14 (profiles v2, server side).
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, PNG, sleep } from './_kit.mjs';

const dir = tmpDir('profiles-v2');
let app; let w;
const put = async (token, kind, data, type = 'image/png', name = 'pic.png', field = 'file') => {
  const fd = new FormData(); fd.append(field, new Blob([data], { type }), name);
  const res = await fetch(`${w.base}/api/users/@me/${kind}`, { method: 'PUT', headers: { authorization: 'Bearer ' + token }, body: fd });
  const text = await res.text(); let body = null; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
};
const MEDIA = /^\/api\/profile-media\/[0-9a-f]{32}$/;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['profiles'] });
  w = await world(app);
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  await w.guild(alice, 'Readers', bob);
  const B = await w.stream(bob);
  const patch = (u, body) => w.call('PATCH', '/api/users/@me/profile', { token: u.token, body });

  // ---- new text fields ----
  let r = await patch(alice, { pronouns: ' she/her ', status: { text: ' Reading ', emoji: '📚' }, links: [{ label: ' Site ', url: 'https://example.com/me' }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.pronouns, 'she/her');
  assert.deepEqual(r.body.status, { text: 'Reading', emoji: '📚' });
  assert.deepEqual(r.body.links, [{ label: 'Site', url: 'https://example.com/me' }]);
  assert.equal(r.body.avatar_url, null); assert.equal(r.body.banner_url, null);
  const upd = await B.next((f) => f.t === 'USER_UPDATE' && f.d.user.id === alice.id && f.d.pronouns === 'she/her');
  assert.deepEqual(upd.d.status, { text: 'Reading', emoji: '📚' }, 'USER_UPDATE carries the new fields');
  // partial: other keys keep their value
  r = await patch(alice, { bio: 'Hello' });
  assert.equal(r.body.pronouns, 'she/her'); assert.equal(r.body.links.length, 1); assert.equal(r.body.bio, 'Hello');
  // clearing
  assert.equal((await patch(alice, { pronouns: '' })).body.pronouns, null, 'empty pronouns clear');
  assert.equal((await patch(alice, { status: { text: '', emoji: null } })).body.status, null, 'empty status is null');
  assert.equal((await patch(alice, { status: { text: 'Back soon', emoji: null } })).body.status.text, 'Back soon');
  assert.equal((await patch(alice, { status: null })).body.status, null);
  // validation
  const bad = async (body, code) => { const x = await patch(alice, body); assert.equal(x.status, 400, JSON.stringify(body)); assert.equal(x.body.error, code, JSON.stringify(body)); };
  await bad({ pronouns: 'x'.repeat(41) }, 'invalid_pronouns');
  await bad({ pronouns: 5 }, 'invalid_pronouns');
  await bad({ status: { text: 'x'.repeat(81), emoji: null } }, 'invalid_status');
  await bad({ status: { text: 'ok', emoji: 'ab' } }, 'invalid_status');
  await bad({ status: 'busy' }, 'invalid_status');
  await bad({ links: [1, 2, 3, 4].map((i) => ({ label: 'L' + i, url: 'https://a.example/' + i })) }, 'invalid_links');
  await bad({ links: [{ label: 'x', url: 'javascript:alert(1)' }] }, 'invalid_links');
  await bad({ links: [{ label: 'x', url: 'ftp://a.example/' }] }, 'invalid_links');
  await bad({ links: [{ label: '   ', url: 'https://a.example/' }] }, 'invalid_links');
  await bad({ links: [{ label: 'x', url: 'https://a.example/' + 'p'.repeat(300) }] }, 'invalid_links');
  await bad({ links: 'https://a.example/' }, 'invalid_links');
  assert.equal((await patch(alice, { links: [] })).body.links.length, 0, 'links can be emptied');

  // ---- avatar ----
  r = await put(alice.token, 'avatar', PNG);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.match(r.body.avatar_url, MEDIA);
  const first = r.body.avatar_url;
  let res = await fetch(w.base + first);
  assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy') || '', /sandbox/);
  assert.match(res.headers.get('cache-control') || '', /immutable/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG, 'the stored bytes come back');
  await B.next((f) => f.t === 'USER_UPDATE' && f.d.user.id === alice.id && f.d.avatar_url === first);
  r = await put(alice.token, 'avatar', PNG);
  assert.notEqual(r.body.avatar_url, first, 'a new upload gets a new URL');
  await sleep(100);
  assert.equal((await fetch(w.base + first)).status, 404, 'the replaced file is gone');
  assert.equal((await put(alice.token, 'avatar', Buffer.from('not an image at all'), 'image/png', 'fake.png')).body.error, 'invalid_image');
  r = await put(alice.token, 'avatar', Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]));
  assert.equal(r.status, 413); assert.equal(r.body.error, 'payload_too_large');
  assert.equal((await fetch(`${w.base}/api/users/@me/avatar`, { method: 'PUT' })).status, 401, 'needs auth');
  const second = (await w.call('GET', '/api/users/@me/profile', { token: alice.token })).body.avatar_url;
  r = await w.call('DELETE', '/api/users/@me/avatar', { token: alice.token });
  assert.equal(r.status, 200); assert.equal(r.body.avatar_url, null);
  await sleep(100);
  assert.equal((await fetch(w.base + second)).status, 404, 'a removed avatar is gone');

  // ---- banner ----
  r = await put(alice.token, 'banner', Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]));
  assert.equal(r.status, 200, 'a 3 MiB banner fits the 4 MiB limit'); assert.match(r.body.banner_url, MEDIA);
  r = await put(alice.token, 'banner', Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024 + 1)]));
  assert.equal(r.status, 413);
  r = await w.call('DELETE', '/api/users/@me/banner', { token: alice.token });
  assert.equal(r.body.banner_url, null);

  // ---- media ids and visibility ----
  assert.equal((await fetch(`${w.base}/api/profile-media/${'0'.repeat(32)}`)).status, 404);
  assert.equal((await fetch(`${w.base}/api/profile-media/..%2f..%2fpackage.json`)).status, 404);
  const pic = (await put(alice.token, 'avatar', PNG)).body.avatar_url;
  assert.equal((await w.call('GET', `/api/users/${alice.id}/profile`, { token: carol.token })).status, 404, 'profile visibility is unchanged');
  const viaGet = (await w.call('GET', `/api/users/${alice.id}/profile`, { token: bob.token })).body;
  assert.equal(viaGet.avatar_url, pic); assert.equal(viaGet.links.length, 0);
  const B2 = await w.stream(bob);
  const inReady = B2.ready.d.profiles.find((p) => p.user.id === alice.id);
  assert.equal(inReady.avatar_url, pic, 'READY profiles carry the picture');
  assert.ok('pronouns' in inReady && 'status' in inReady && 'links' in inReady && 'banner_url' in inReady, 'READY profiles carry every field');
  assert.ok(fs.readdirSync(path.join(dir, 'profile-media')).length >= 1, 'files live in <dataDir>/profile-media');

  console.log('profiles v2 check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
