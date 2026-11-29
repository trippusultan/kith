import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../../../server/index.js';
import { mergeProfile, cleanUrl } from '../../../server/features/profiles.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const fail = (code) => Object.assign(new Error(code), { code });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pf2-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(opts) {
  const app = createApp({ features: ['profiles'], ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, { token, body } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const put = async (token, kind, bytes, name = 'a.png') => {
    const fd = new FormData(); fd.append('file', new Blob([bytes]), name);
    const res = await fetch(`${base}/api/users/@me/${kind}`, { method: 'PUT', headers: { authorization: 'Bearer ' + token }, body: fd });
    return { status: res.status, body: await res.json() };
  };
  return { app, base, call, put };
}

test('mergeProfile validates the v2 fields', () => {
  const cur = { display_name: null, bio: null, accent_color: null, pronouns: null, status: null, links: [] };
  assert.equal(mergeProfile(cur, { pronouns: ' he/him ' }, fail).pronouns, 'he/him');
  assert.equal(mergeProfile({ ...cur, pronouns: 'x' }, { pronouns: '  ' }, fail).pronouns, null);
  assert.deepEqual(mergeProfile(cur, { status: { text: ' hi ', emoji: '📚' } }, fail).status, { text: 'hi', emoji: '📚' });
  assert.deepEqual(mergeProfile(cur, { status: { emoji: '📚' } }, fail).status, { text: null, emoji: '📚' });
  assert.equal(mergeProfile(cur, { status: { text: ' ', emoji: null } }, fail).status, null);
  assert.equal(mergeProfile({ ...cur, links: [1] }, { bio: 'x' }, fail).links.length, 1, 'omitted keys keep their value');
  const code = (body) => { try { mergeProfile(cur, body, fail); return null; } catch (e) { return e.code; } };
  assert.equal(code({ pronouns: 'x'.repeat(41) }), 'invalid_pronouns');
  assert.equal(code({ pronouns: 3 }), 'invalid_pronouns');
  for (const status of ['busy', [], { text: 'x'.repeat(81) }, { text: 'a', emoji: 'ab' }, { text: 'a', emoji: '' }, { text: 5 }]) assert.equal(code({ status }), 'invalid_status', JSON.stringify(status));
  const links = [
    'x', [null], [{ label: '', url: 'https://a.example' }], [{ label: 'a', url: 'javascript:1' }], [{ label: 'a', url: 'ftp://a.example' }],
    [1, 2, 3, 4].map((i) => ({ label: 'a', url: 'https://a.example/' + i })),
  ];
  for (const l of links) assert.equal(code({ links: l }), 'invalid_links', JSON.stringify(l));
  assert.equal(cleanUrl('https://a.example/x y'), null);
});

test('avatar and banner: store, replace, remove, sniff, limits and headers', async () => {
  const dir = tmp();
  const { app, base, call, put } = await boot({ dbFile: ':memory:', dataDir: dir });
  try {
    const { body: alice } = await call('POST', '/api/auth/register', { body: { username: 'alice', password: 'password-alice' } });
    const t = alice.token;
    let r = await put(t, 'avatar', PNG);
    assert.equal(r.status, 200);
    const first = r.body.avatar_url;
    assert.match(first, /^\/api\/profile-media\/[0-9a-f]{32}$/);
    const media = await fetch(base + first);
    assert.equal(media.headers.get('content-type'), 'image/png');
    assert.equal(media.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(media.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.match(media.headers.get('content-security-policy'), /sandbox/);
    r = await put(t, 'avatar', PNG);
    await sleep(80);
    assert.equal((await fetch(base + first)).status, 404, 'the replaced file is gone');
    assert.equal(fs.readdirSync(path.join(dir, 'profile-media')).length, 1);
    assert.equal((await put(t, 'avatar', Buffer.from('<svg onload=alert(1)>'), 'x.svg')).body.error, 'invalid_image');
    assert.equal((await put(t, 'banner', Buffer.alloc(0))).body.error, 'invalid_image');
    assert.equal((await put(t, 'avatar', Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]))).status, 413);
    await sleep(80);
    assert.equal(fs.readdirSync(path.join(dir, 'profile-media')).filter((n) => n.endsWith('.part')).length, 0, 'no temp files are left behind');
    r = await call('DELETE', '/api/users/@me/avatar', { token: t });
    assert.equal(r.body.avatar_url, null);
    await sleep(80);
    assert.equal(fs.readdirSync(path.join(dir, 'profile-media')).length, 0);
    r = await call('DELETE', '/api/users/@me/banner', { token: t });
    assert.equal(r.status, 200, 'removing a picture that was never set is fine');
    assert.equal((await fetch(base + '/api/profile-media/not-an-id')).status, 404);
  } finally { app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an old profiles table is migrated in place and orphaned files are swept at startup', async () => {
  const dir = tmp();
  const dbFile = path.join(dir, 'p.db');
  let a = await boot({ dbFile, dataDir: dir });
  const { body: reg } = await a.call('POST', '/api/auth/register', { body: { username: 'zed', password: 'password-zed' } });
  await a.call('PATCH', '/api/users/@me/profile', { token: reg.token, body: { display_name: 'Zed', bio: 'old bio', accent_color: '#112233' } });
  a.app.close();
  const db = new DatabaseSync(dbFile);
  db.exec('DROP TABLE profiles');
  db.exec('CREATE TABLE profiles (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, display_name TEXT, bio TEXT, accent_color TEXT, updated_at TEXT NOT NULL)');
  db.prepare('INSERT INTO profiles VALUES (?, ?, ?, ?, ?)').run(reg.user.id, 'Zed', 'old bio', '#112233', '2026-01-01T00:00:00.000Z');
  db.close();
  fs.mkdirSync(path.join(dir, 'profile-media'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile-media', 'a'.repeat(32)), PNG);
  fs.writeFileSync(path.join(dir, 'profile-media', 'stray.part'), 'x');
  a = await boot({ dbFile, dataDir: dir });
  try {
    const check = new DatabaseSync(dbFile);
    const cols = check.prepare('PRAGMA table_info(profiles)').all().map((c) => c.name);
    check.close();
    for (const c of ['pronouns', 'status_text', 'status_emoji', 'links', 'avatar_id', 'banner_id']) assert.ok(cols.includes(c), c);
    const r = await a.call('GET', '/api/users/@me/profile', { token: reg.token });
    assert.equal(r.body.display_name, 'Zed'); assert.equal(r.body.bio, 'old bio'); assert.equal(r.body.accent_color, '#112233');
    await sleep(100);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'profile-media')), [], 'files with no profile row are removed');
    const p = await a.call('PATCH', '/api/users/@me/profile', { token: reg.token, body: { pronouns: 'they/them' } });
    assert.equal(p.body.display_name, 'Zed'); assert.equal(p.body.pronouns, 'they/them'); assert.deepEqual(p.body.links, []);
    const av = await a.put(reg.token, 'avatar', PNG);
    a.app.close();
    a = await boot({ dbFile, dataDir: dir });
    assert.equal((await fetch(a.base + av.body.avatar_url)).status, 200, 'a referenced file survives a restart');
  } finally { a.app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
