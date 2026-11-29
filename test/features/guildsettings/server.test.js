import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { parseDescription } from '../../../server/features/guildsettings.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (code) => Object.assign(new Error(code), { code });

async function boot(opts) {
  const app = createApp({ features: ['guildsettings'], ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, { token, body } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const put = async (token, gid, kind, bytes) => {
    const fd = new FormData(); fd.append('file', new Blob([bytes]), 'a.png');
    const res = await fetch(`${base}/api/guilds/${gid}/${kind}`, { method: 'PUT', headers: { authorization: 'Bearer ' + token }, body: fd });
    return { status: res.status, body: await res.json() };
  };
  const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'password-' + name } })).body;
  const guild = async (token, name) => { const g = (await call('POST', '/api/guilds', { token, body: { name } })).body; return g.id ?? g.guild?.id; };
  return { app, base, call, put, reg, guild };
}

test('parseDescription trims, nulls empties and rejects long or odd values', () => {
  assert.equal(parseDescription({}, fail), undefined);
  assert.equal(parseDescription(null, fail), undefined);
  assert.equal(parseDescription({ description: ' hi ' }, fail), 'hi');
  assert.equal(parseDescription({ description: '  ' }, fail), null);
  assert.equal(parseDescription({ description: null }, fail), null);
  assert.equal(parseDescription({ description: 'x'.repeat(300) }, fail).length, 300);
  for (const bad of ['x'.repeat(301), 5, [], {}]) assert.throws(() => parseDescription({ description: bad }, fail), { code: 'invalid_settings' });
});

test('icon, banner and description: permissions, replace, remove, cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-'));
  const t = await boot({ dbFile: ':memory:', dataDir: dir });
  try {
    const a = await t.reg('ann'); const b = await t.reg('bo');
    const gid = await t.guild(a.token, 'Home');
    const media = path.join(dir, 'guild-media');
    assert.equal((await t.put(b.token, gid, 'icon', PNG)).status, 404, 'non-members get 404');
    assert.equal((await t.call('PATCH', `/api/guilds/${gid}/settings`, { token: b.token, body: { description: 'x' } })).status, 404);
    const r1 = await t.put(a.token, gid, 'icon', PNG);
    assert.equal(r1.status, 200);
    assert.match(r1.body.icon_url, /^\/api\/guild-media\/[0-9a-f]{32}$/);
    const r2 = await t.put(a.token, gid, 'icon', PNG);
    await sleep(80);
    assert.equal((await fetch(t.base + r1.body.icon_url)).status, 404, 'the replaced file is gone');
    assert.equal(fs.readdirSync(media).length, 1);
    assert.equal((await t.put(a.token, gid, 'banner', Buffer.from('<svg/>'))).body.error, 'invalid_image');
    assert.equal((await t.put(a.token, gid, 'icon', Buffer.alloc(0))).body.error, 'invalid_image');
    await sleep(80);
    assert.equal(fs.readdirSync(media).filter((n) => n.endsWith('.part')).length, 0, 'no temp files are left behind');
    let r = await t.call('PATCH', `/api/guilds/${gid}/settings`, { token: a.token, body: { description: 'x'.repeat(301) } });
    assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_settings');
    r = await t.call('PATCH', `/api/guilds/${gid}/settings`, { token: a.token, body: { description: '  cosy  ' } });
    assert.equal(r.body.description, 'cosy'); assert.equal(r.body.icon_url, r2.body.icon_url, 'a description change keeps the icon');
    r = await t.call('PATCH', `/api/guilds/${gid}/settings`, { token: a.token, body: {} });
    assert.equal(r.status, 200); assert.equal(r.body.description, 'cosy', 'omitted keys keep their value');
    r = await t.call('DELETE', `/api/guilds/${gid}/icon`, { token: a.token });
    assert.equal(r.body.icon_url, null);
    r = await t.call('DELETE', `/api/guilds/${gid}/banner`, { token: a.token });
    assert.equal(r.status, 200, 'removing a picture that was never set is fine');
    await sleep(80);
    assert.deepEqual(fs.readdirSync(media), []);
    assert.equal((await fetch(t.base + '/api/guild-media/not-an-id')).status, 404);
  } finally { t.app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('orphan files are swept at startup; referenced files survive a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-'));
  const dbFile = path.join(dir, 'g.db');
  let t = await boot({ dbFile, dataDir: dir });
  try {
    const a = await t.reg('ann');
    const url = (await t.put(a.token, await t.guild(a.token, 'Home'), 'banner', PNG)).body.banner_url;
    t.app.close();
    fs.writeFileSync(path.join(dir, 'guild-media', 'b'.repeat(32)), PNG);
    t = await boot({ dbFile, dataDir: dir });
    await sleep(100);
    assert.equal((await fetch(t.base + url)).status, 200, 'a referenced file survives a restart');
    assert.equal(fs.existsSync(path.join(dir, 'guild-media', 'b'.repeat(32))), false, 'an orphan is removed at startup');
  } finally { t.app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
